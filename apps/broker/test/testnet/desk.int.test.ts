import { constants, generateKeyPairSync, publicEncrypt, randomUUID } from 'node:crypto';
import net from 'node:net';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  DEFAULT_TESTNET_LIMITS as DEFAULT_LIMITS,
  PRACTICE_EVENTS_STREAM,
  TESTNET_PAIRS_KEY,
  type TestnetUserConnection,
  testnetBookKey,
  testnetUserKey,
} from '@cip/contracts';
import { TESTNET_COMMANDS_STREAM } from '@cip/contracts/testnet-commands';
import { createDb, type TestnetOrderRow, testnetSealLabel, verifyAuditChain } from '@cip/db';
import type { Logger } from '@cip/observability';
import { LeaseLost } from '../../src/store.ts';
import { TestnetDesk } from '../../src/testnet/desk.ts';
import { testnetEndpoints } from '../../src/testnet/hosts.ts';
import { loadSealingKey } from '../../src/testnet/keys.ts';
import { startSim, type TestnetSim } from './sim.ts';

/**
 * Phase 15 (ADR 027): the broker's test-network desk against a local stand-in of Binance's Spot Test
 * Network (test/testnet/sim.ts), with the real database and Valkey. Nothing leaves this computer:
 * every connection the test makes is recorded, and all of them go to loopback.
 */
const connections: string[] = [];
const socketConnect = Object.getOwnPropertyDescriptor(net.Socket.prototype, 'connect')!.value as (
  this: net.Socket,
  ...args: unknown[]
) => net.Socket;
Object.defineProperty(net.Socket.prototype, 'connect', {
  value: function recording(this: net.Socket, ...args: unknown[]): net.Socket {
    const [first, second] = args;
    if (typeof first === 'object' && first !== null && 'port' in first)
      connections.push('host' in first && typeof first.host === 'string' ? first.host : 'localhost');
    else if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first)))
      connections.push(typeof second === 'string' ? second : 'localhost');
    return socketConnect.apply(this, args);
  },
  writable: true,
  configurable: true,
});

const owner = createDb({ connectionString: inject('dbOwnerUrl'), max: 3 });
const brokerDb = createDb({ connectionString: inject('dbRoleUrls').svc_broker, max: 6 });
const redis = new Redis(inject('redisUrl'));
const readers: Redis[] = [];
const sealing = generateKeyPairSync('rsa', { modulusLength: 3072 });
const sealingKey = loadSealingKey(sealing.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());

/** Everything the desk logs, kept to show that no key or signature ever reaches a log (15.3). */
const logged: string[] = [];
function captureLogger(): Logger {
  const write =
    (level: string) =>
    (...args: unknown[]) => {
      logged.push(
        `${level} ${JSON.stringify(args, (_k, v: unknown) => (v instanceof Error ? v.message : v))}`,
      );
    };
  const log = {
    trace: write('trace'),
    debug: write('debug'),
    info: write('info'),
    warn: write('warn'),
    error: write('error'),
    fatal: write('fatal'),
    child: () => log,
  };
  return log as unknown as Logger;
}

let sim: TestnetSim;
let epoch = 0;
const desks: TestnetDesk[] = [];
const apiKeys: string[] = [];
const privatePems: string[] = [];

function desk(): TestnetDesk {
  const reader = new Redis(inject('redisUrl'));
  readers.push(reader);
  const base = sim.url;
  const d = new TestnetDesk({
    db: brokerDb,
    redis,
    reader,
    log: captureLogger(),
    endpoints: testnetEndpoints({
      rest: base,
      wsApi: `${base.replace('http', 'ws')}/ws-api/v3`,
      streams: base.replace('http', 'ws'),
    }),
    sealingKey,
    blockMs: 100,
  });
  desks.push(d);
  return d;
}

const seal = (kind: 'private_key' | 'api_key', userId: string, keyId: string, value: Buffer) =>
  publicEncrypt(
    {
      key: sealing.publicKey,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
      oaepLabel: Buffer.from(testnetSealLabel(kind, userId, keyId)),
    },
    value,
  );

/** A user with a key registered on the stand-in, as the api leaves it (status `registered`). */
async function userWithKey(): Promise<{ userId: string; keyId: string; apiKey: string }> {
  const userId = randomUUID();
  const keyId = randomUUID();
  await owner
    .insertInto('app.users')
    .values({
      id: userId,
      email: `${userId}@cip.test`,
      display_name: 'x',
      role: 'viewer',
      password_hash: 'x',
    })
    .execute();
  const pair = generateKeyPairSync('ed25519');
  const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  privatePems.push(pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
  const apiKey = sim.registerKey(publicPem);
  apiKeys.push(apiKey);
  await owner
    .insertInto('trading.testnet_keys')
    .values({
      user_id: userId,
      key_id: keyId,
      public_key: publicPem,
      private_key_sealed: seal(
        'private_key',
        userId,
        keyId,
        pair.privateKey.export({ type: 'pkcs8', format: 'der' }),
      ),
      api_key_sealed: seal('api_key', userId, keyId, Buffer.from(apiKey)),
      api_key_fingerprint: 'sha256:test',
      status: 'registered',
      status_reason: null,
      can_trade: null,
      verified_at: null,
    })
    .execute();
  return { userId, keyId, apiKey };
}

/** An order as the api stores it, and its command. */
async function place(
  u: { userId: string; keyId: string },
  o: {
    side?: 'buy' | 'sell';
    type?: 'market' | 'limit';
    quantity: string;
    limitPrice?: string;
    symbol?: string;
  },
  times = 1,
): Promise<string> {
  const id = randomUUID();
  await owner
    .insertInto('trading.testnet_orders')
    .values({
      id,
      user_id: u.userId,
      key_id: u.keyId,
      client_order_id: `t-${id}`,
      symbol: o.symbol ?? 'BTCUSDT',
      side: o.side ?? 'buy',
      type: o.type ?? 'limit',
      quantity: o.quantity,
      limit_price: o.limitPrice ?? null,
      value_estimate: null,
      status: 'new',
      refusal_reason: null,
      venue_error: null,
      venue_order_id: null,
      venue_status: null,
      cancel_requested_at: null,
      sent_at: null,
      venue_updated_at: null,
      check_result: null,
    })
    .execute();
  for (let i = 0; i < times; i++) await command('place', { orderId: id, user: u.userId });
  return id;
}

async function command(type: string, fields: Record<string, string>) {
  await redis.xadd(TESTNET_COMMANDS_STREAM, '*', 'type', type, ...Object.entries(fields).flat());
}

const order = (id: string) =>
  owner.selectFrom('trading.testnet_orders').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

async function until<T>(what: string, get: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** The platform's order equals the venue's own record of it (criterion 15.1). */
function sameAsVenue(row: TestnetOrderRow) {
  const venue = sim.ordersByClientId(row.id);
  expect(venue, `the venue has exactly one order ${row.id}`).toHaveLength(1);
  const v = venue[0]!;
  const status: Record<string, string> = {
    NEW: 'open',
    PARTIALLY_FILLED: 'partially_filled',
    FILLED: 'filled',
    CANCELED: 'cancelled',
    EXPIRED: 'expired',
  };
  expect(row.status).toBe(status[v.status]);
  expect(Number(row.executed_quantity)).toBe(Number(v.executedQty));
  expect(Number(row.cumulative_quote)).toBe(Number(v.cummulativeQuoteQty));
  expect(row.venue_order_id).toBe(String(v.orderId));
}

async function connection(userId: string): Promise<TestnetUserConnection | null> {
  const raw = await redis.get(testnetUserKey(userId));
  return raw ? (JSON.parse(raw) as TestnetUserConnection) : null;
}

async function settle(): Promise<void> {
  // The book stream reaches Valkey within a second; market orders need the test network's price.
  await until(
    'the stand-in book',
    () => redis.get(testnetBookKey('BTCUSDT')),
    (v) => v !== null,
  );
}

let alice: { userId: string; keyId: string; apiKey: string };
let active: TestnetDesk;

beforeAll(async () => {
  sim = await startSim({ pingIntervalMs: 2_000, marketDataIntervalMs: 200 });
  const state = await owner
    .selectFrom('trading.broker_state')
    .select('lease_epoch')
    .executeTakeFirstOrThrow();
  epoch = Number(state.lease_epoch) + 100;
  // Room for the earlier tests' resting orders; the value and loss limits stay at your defaults.
  await owner
    .insertInto('app.settings')
    .values({ key: 'testnet', value: JSON.stringify({ limits: { ...DEFAULT_LIMITS, maxOpenOrders: 50 } }) })
    .onConflict((oc) =>
      oc
        .column('key')
        .doUpdateSet({ value: JSON.stringify({ limits: { ...DEFAULT_LIMITS, maxOpenOrders: 50 } }) }),
    )
    .execute();
  alice = await userWithKey();
  active = desk();
  await active.activate(epoch);
  await until(
    'alice’s key verified',
    () =>
      owner
        .selectFrom('trading.testnet_keys')
        .select('status')
        .where('user_id', '=', alice.userId)
        .executeTakeFirst(),
    (r) => r?.status === 'verified',
  );
  await settle();
}, 120_000);

afterAll(async () => {
  for (const d of desks) await d.deactivate();
  for (const r of readers) r.disconnect();
  redis.disconnect();
  await sim.close();
  await owner.destroy();
  await brokerDb.destroy();
});

describe('an order’s whole life on the test network (criterion 15.1)', () => {
  it('connects with the user’s key and lists the pairs with the venue’s rules', async () => {
    const pairs = JSON.parse((await redis.get(TESTNET_PAIRS_KEY))!) as { symbol: string; tickSize: string }[];
    expect(pairs.map((p) => p.symbol).sort()).toEqual(['BTCUSDT', 'ETHUSDT', 'PAXGUSDT', 'SOLUSDT']);
    expect((await connection(alice.userId))?.state).toBe('connected');
    const account = await owner
      .selectFrom('trading.testnet_accounts')
      .selectAll()
      .where('user_id', '=', alice.userId)
      .executeTakeFirstOrThrow();
    expect(account.balances.find((b) => b.asset === 'USDT')?.free).toBeDefined();
  });

  it('placed, partly filled, filled: the platform equals the venue after each step', async () => {
    // A limit buy between the stand-in's best bid (59,990) and ask (60,010): it rests as the best bid.
    const id = await place(alice, { quantity: '0.001', limitPrice: '60000' });
    sameAsVenue(
      await until(
        'open',
        () => order(id),
        (r) => r.status === 'open',
      ),
    );
    await command('check', { orderId: id, user: alice.userId });
    expect(
      (
        await until(
          'checked',
          () => order(id),
          (r) => r.check_result !== null,
        )
      ).check_result,
    ).toMatchObject({ matches: true });

    // Another trader sells 0.0004 into it: partly filled.
    sim.trade('BTCUSDT', 'SELL', '0.0004', '60000');
    sameAsVenue(
      await until(
        'partly filled',
        () => order(id),
        (r) => r.status === 'partially_filled',
      ),
    );
    // And the rest: filled.
    sim.trade('BTCUSDT', 'SELL', '0.0006', '60000');
    const filled = await until(
      'filled',
      () => order(id),
      (r) => r.status === 'filled',
    );
    sameAsVenue(filled);
    const fills = await owner
      .selectFrom('trading.testnet_fills')
      .selectAll()
      .where('order_id', '=', id)
      .execute();
    expect(fills.map((f) => Number(f.quantity)).sort()).toEqual([0.0004, 0.0006]);
    expect(fills.every((f) => f.maker)).toBe(true);
  });

  it('placed, partly filled, cancelled', async () => {
    const id = await place(alice, { quantity: '0.001', limitPrice: '60000.01' });
    await until(
      'open',
      () => order(id),
      (r) => r.status === 'open',
    );
    sim.trade('BTCUSDT', 'SELL', '0.0003', '60000.01');
    await until(
      'partly filled',
      () => order(id),
      (r) => r.status === 'partially_filled',
    );
    await command('cancel', { orderId: id, user: alice.userId });
    const cancelled = await until(
      'cancelled',
      () => order(id),
      (r) => r.status === 'cancelled',
    );
    sameAsVenue(cancelled);
    expect(Number(cancelled.executed_quantity)).toBe(0.0003);
  });

  it('a market order fills at once; its fills arrive twice (answer and stream) and are stored once', async () => {
    const id = await place(alice, { type: 'market', quantity: '0.001' });
    const filled = await until(
      'filled',
      () => order(id),
      (r) => r.status === 'filled',
    );
    sameAsVenue(filled);
    await new Promise((r) => setTimeout(r, 500));
    const fills = await owner
      .selectFrom('trading.testnet_fills')
      .selectAll()
      .where('order_id', '=', id)
      .execute();
    expect(fills.length).toBeGreaterThan(0);
    expect(fills.reduce((s, f) => s + Number(f.quantity), 0)).toBeCloseTo(0.001, 8);
    expect(new Set(fills.map((f) => f.trade_id)).size).toBe(fills.length);
  });
});

describe('no duplicate and no lost order (criterion 15.2)', () => {
  it('a place command delivered twice makes one order on the venue', async () => {
    const id = await place(alice, { quantity: '0.001', limitPrice: '50000' }, 2);
    await until(
      'open',
      () => order(id),
      (r) => r.status === 'open',
    );
    await new Promise((r) => setTimeout(r, 500));
    expect(sim.ordersByClientId(id)).toHaveLength(1);
  });

  it('the request lost on the way: unknown, then “not placed” once the venue confirms it never got it', async () => {
    sim.chaos({ mode: 'drop-request' });
    const id = await place(alice, { quantity: '0.001', limitPrice: '50000' });
    await until(
      'unknown',
      () => order(id),
      (r) => r.status === 'unknown' || r.status === 'not_placed',
    );
    const done = await until(
      'not placed',
      () => order(id),
      (r) => r.status === 'not_placed',
      15_000,
    );
    expect(sim.ordersByClientId(id)).toHaveLength(0);
    expect(done.sent_at).not.toBeNull();
  });

  for (const mode of ['drop-response', 'timeout-1007'] as const) {
    it(`the answer lost (${mode}): reconciled from the venue, never sent twice`, async () => {
      const postsBefore = sim
        .requests()
        .filter((r) => r.method === 'POST' && r.path === '/api/v3/order').length;
      sim.chaos({ mode });
      const id = await place(alice, { type: 'market', quantity: '0.001' });
      const row = await until(
        'reconciled',
        () => order(id),
        (r) => r.status === 'filled',
        15_000,
      );
      sameAsVenue(row);
      const fills = await owner
        .selectFrom('trading.testnet_fills')
        .selectAll()
        .where('order_id', '=', id)
        .execute();
      expect(fills.reduce((s, f) => s + Number(f.quantity), 0)).toBeCloseTo(0.001, 8);
      // The answer never came (or said "unknown"): the order was marked unknown, never sent again,
      // and asked about by its id. The user-data stream may tell the fill first; the reconciliation
      // still runs and agrees.
      const audit = await until(
        'reconciled with the venue',
        async () =>
          (
            await owner
              .selectFrom('app.audit_log')
              .select(['action', 'details'])
              .where('target_id', '=', id)
              .orderBy('chain_seq')
              .execute()
          ).map((a) => ({ action: a.action, to: (a.details as { to?: string }).to })),
        (rows) => rows.some((r) => r.action === 'testnet_order.reconciled'),
        10_000,
      );
      expect(audit.filter((a) => a.action === 'testnet_order.sent')).toHaveLength(1);
      expect(audit).toContainEqual({ action: 'testnet_order.state', to: 'unknown' });
      expect(sim.requests().filter((r) => r.method === 'POST' && r.path === '/api/v3/order').length).toBe(
        postsBefore + 1,
      );
    });
  }

  it('a 5xx answer: status unknown, never resent; the venue’s word settles it', async () => {
    sim.chaos({ mode: 'error-503' });
    const id = await place(alice, { quantity: '0.001', limitPrice: '50000' });
    const row = await until(
      'settled',
      () => order(id),
      (r) => r.status === 'not_placed' || r.status === 'open',
      15_000,
    );
    expect(sim.ordersByClientId(id).length).toBe(row.status === 'open' ? 1 : 0);
  });

  it('the user-data stream cut while an order fills: reconciled within 10 s of reconnecting', async ({
    annotate,
  }) => {
    const id = await place(alice, { quantity: '0.001', limitPrice: '60000.02' });
    await until(
      'open',
      () => order(id),
      (r) => r.status === 'open',
    );
    const before = await connection(alice.userId);
    sim.chaos({ mode: 'cut-user-streams' });
    // While the connection is down, the order fills on the venue.
    sim.trade('BTCUSDT', 'SELL', '0.001', '60000.02');
    const back = await until(
      'reconnected and reconciled',
      () => connection(alice.userId),
      (c) =>
        c?.state === 'connected' &&
        (c.since ?? 0) > (before?.since ?? 0) &&
        (c.reconciledAt ?? 0) >= (c.since ?? 0),
      20_000,
    );
    expect(back!.reconciledAt! - back!.since!).toBeLessThanOrEqual(10_000);
    await annotate(`reconciled ${back!.reconciledAt! - back!.since!} ms after reconnecting`);
    sameAsVenue(
      await until(
        'filled',
        () => order(id),
        (r) => r.status === 'filled',
      ),
    );
  });

  it('a blackout of the venue: requests time out, nothing is lost or doubled', async () => {
    const id = await place(alice, { quantity: '0.001', limitPrice: '50000' });
    await until(
      'open',
      () => order(id),
      (r) => r.status === 'open',
    );
    sim.chaos({ mode: 'blackhole', ms: 3_000 });
    const during = await place(alice, { quantity: '0.001', limitPrice: '50000.01' });
    const row = await until(
      'settled',
      () => order(during),
      (r) => ['open', 'not_placed'].includes(r.status),
      30_000,
    );
    expect(sim.ordersByClientId(during).length).toBe(row.status === 'open' ? 1 : 0);
    sameAsVenue(await order(id));
  }, 60_000);

  it('a broker restart while an order fills: the new desk reconciles it within 10 s of connecting', async ({
    annotate,
  }) => {
    const id = await place(alice, { quantity: '0.001', limitPrice: '60000.03' });
    await until(
      'open',
      () => order(id),
      (r) => r.status === 'open',
    );
    await active.deactivate();
    sim.trade('BTCUSDT', 'SELL', '0.001', '60000.03');
    epoch += 1;
    active = desk();
    const started = Date.now();
    await active.activate(epoch);
    const row = await until(
      'filled after restart',
      () => order(id),
      (r) => r.status === 'filled',
      20_000,
    );
    sameAsVenue(row);
    const c = await connection(alice.userId);
    expect(c!.reconciledAt! - c!.since!).toBeLessThanOrEqual(10_000);
    await annotate(`after the restart: reconciled ${c!.reconciledAt! - c!.since!} ms after connecting`);
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 60_000);

  it('stopped and started again at once under a newer epoch (the broker’s lease lapsed and was taken again): it keeps working, and a write refused under the older epoch never stops it', async () => {
    const id = await place(alice, { quantity: '0.001', limitPrice: '60000.07' });
    await until(
      'open',
      () => order(id),
      (r) => r.status === 'open',
    );
    const stopping = active.deactivate();
    epoch += 1;
    await owner.updateTable('trading.broker_state').set({ lease_epoch: epoch }).where('id', '=', 1).execute();
    await active.activate(epoch);
    await stopping;
    expect(active.active).toBe(true);
    // A write begun under the older epoch reaches the store after the new start, and is refused.
    (active as unknown as { fail(what: string, err: unknown): void }).fail(
      'an older write',
      new LeaseLost(epoch - 1),
    );
    expect(active.active).toBe(true);
    // Its loop and queues are its own: the order's fill is taken up as before.
    sim.trade('BTCUSDT', 'SELL', '0.001', '60000.07');
    sameAsVenue(
      await until(
        'filled after the new start',
        () => order(id),
        (r) => r.status === 'filled',
        20_000,
      ),
    );
  }, 60_000);
});

describe('limits and the kill switch (criterion 15.5)', () => {
  it('refuses an order over a limit in the broker too, before it leaves', async () => {
    // 0.01 × 60,000 = 600 USDT: over the 100 USDT limit (stored as the api would not have).
    const id = await place(alice, { quantity: '0.01', limitPrice: '60000' });
    const row = await until(
      'refused',
      () => order(id),
      (r) => r.status === 'refused',
    );
    expect(row.refusal_reason).toBe('over_order_value');
    expect(sim.ordersByClientId(id)).toHaveLength(0);
  });

  it('the kill switch cancels every open test order, everyone’s, within 5 s, and blocks new ones', async ({
    annotate,
  }) => {
    const bob = await userWithKey();
    await command('key', { user: bob.userId });
    await until(
      'bob’s key verified',
      () =>
        owner
          .selectFrom('trading.testnet_keys')
          .select('status')
          .where('user_id', '=', bob.userId)
          .executeTakeFirst(),
      (r) => r?.status === 'verified',
    );
    // Alice's earlier resting orders count too; make sure each has some open.
    const mine = [await place(alice, { quantity: '0.001', limitPrice: '40000' })];
    const his = [
      await place(bob, { quantity: '0.001', limitPrice: '40000' }),
      await place(bob, { quantity: '0.001', limitPrice: '40000.01' }),
    ];
    for (const id of [...mine, ...his])
      await until(
        'open',
        () => order(id),
        (r) => r.status === 'open',
      );
    const switchedAt = Date.now();
    await owner
      .updateTable('trading.testnet_controls')
      .set({ kill_switch: true, changed_at: new Date(switchedAt) })
      .where('id', '=', 1)
      .execute();
    await command('kill', { user: alice.userId, on: '1' });
    await until(
      'every open order cancelled on the venue',
      async () => sim.orders().filter((o) => o.status === 'NEW' || o.status === 'PARTIALLY_FILLED').length,
      (n) => n === 0,
      5_000,
    );
    expect(Date.now() - switchedAt).toBeLessThanOrEqual(5_000);
    for (const id of [...mine, ...his])
      sameAsVenue(
        await until(
          'cancelled',
          () => order(id),
          (r) => r.status === 'cancelled',
        ),
      );
    const blocked = await place(alice, { quantity: '0.001', limitPrice: '40000' });
    expect(
      (
        await until(
          'refused',
          () => order(blocked),
          (r) => r.status === 'refused',
        )
      ).refusal_reason,
    ).toBe('kill_switch');
    const applied = await until(
      'audited',
      () =>
        owner
          .selectFrom('app.audit_log')
          .select('details')
          .where('action', '=', 'testnet.kill_switch_applied')
          .execute(),
      (rows) => rows.length > 0,
    );
    expect((applied[0]!.details as { ms: number }).ms).toBeLessThanOrEqual(5_000);
    await annotate(`kill switch: ${JSON.stringify(applied[0]!.details)}`);
    await owner
      .updateTable('trading.testnet_controls')
      .set({ kill_switch: false, changed_at: new Date() })
      .where('id', '=', 1)
      .execute();
    await command('kill', { user: alice.userId, on: '0' });
    await new Promise((r) => setTimeout(r, 1_500));
  });
});

describe('a burst of orders (criterion 15.6)', () => {
  it('stays within the venue’s order limits: the burst waits, the venue never answers 429', async ({
    annotate,
  }) => {
    await owner
      .insertInto('app.settings')
      .values({
        key: 'testnet',
        value: JSON.stringify({
          limits: { maxOrderValue: '1000', maxOpenOrders: 200, dailyLossLimit: '100000' },
        }),
      })
      .onConflict((oc) =>
        oc.column('key').doUpdateSet({
          value: JSON.stringify({
            limits: { maxOrderValue: '1000', maxOpenOrders: 200, dailyLossLimit: '100000' },
          }),
        }),
      )
      .execute();
    const before = sim.requests().length;
    const ids: string[] = [];
    for (let i = 0; i < 45; i++)
      ids.push(await place(alice, { side: i % 2 ? 'sell' : 'buy', type: 'market', quantity: '0.0001' }));
    for (const id of ids)
      await until(
        'done',
        () => order(id),
        (r) => ['filled', 'expired', 'rejected', 'refused'].includes(r.status),
        60_000,
      );
    expect(sim.violations()).toEqual([]);
    const posts = sim
      .requests()
      .slice(before)
      .filter((r) => r.method === 'POST' && r.path === '/api/v3/order');
    expect(posts).toHaveLength(45);
    const perWindow = new Map<number, number>();
    for (const p of posts)
      perWindow.set(p.at - (p.at % 10_000), (perWindow.get(p.at - (p.at % 10_000)) ?? 0) + 1);
    expect(Math.max(...perWindow.values())).toBeLessThanOrEqual(40);
    await annotate(
      `burst: ${posts.length} orders, per 10 s window ${JSON.stringify([...perWindow.values()])}, 429s ${sim.violations().length}`,
    );
    expect(perWindow.size).toBeGreaterThanOrEqual(2);
    await owner
      .updateTable('app.settings')
      .set({ value: JSON.stringify({ limits: { ...DEFAULT_LIMITS, maxOpenOrders: 50 } }) })
      .where('key', '=', 'testnet')
      .execute();
  }, 120_000);
});

describe('a reset of the test network (criterion 15.9)', () => {
  it('marks the open orders it lost “reset by the venue”, and tells the user', async () => {
    const id = await place(alice, { quantity: '0.001', limitPrice: '45000' });
    await until(
      'open',
      () => order(id),
      (r) => r.status === 'open',
    );
    const from = (await redis.xrevrange(PRACTICE_EVENTS_STREAM, '+', '-', 'COUNT', 1))[0]?.[0] ?? '0-0';
    sim.reset();
    const row = await until(
      'reset',
      () => order(id),
      (r) => r.status === 'reset',
      20_000,
    );
    expect(row.venue_error).toMatch(/Reset by the venue/);
    // The order is marked first; the account's reset time and the message follow in the same pass.
    await until(
      'the reset recorded on the account',
      () =>
        owner
          .selectFrom('trading.testnet_accounts')
          .select('reset_detected_at')
          .where('user_id', '=', alice.userId)
          .executeTakeFirstOrThrow(),
      (a) => a.reset_detected_at !== null,
      5_000,
    );
    const events = await redis.xrange(PRACTICE_EVENTS_STREAM, from, '+');
    const told = events.some(
      ([, f]) => f.includes('testnet.status') && f.join(' ').includes(id) && f.join(' ').includes('"reset"'),
    );
    expect(told).toBe(true);
  }, 60_000);
});

describe('audit, keys and hosts (criteria 15.3, 15.4, 15.7)', () => {
  it('audits every request, answer and change of state, and the chain verifies', async () => {
    const id = await place(alice, { type: 'market', quantity: '0.0002' });
    await until(
      'filled',
      () => order(id),
      (r) => r.status === 'filled',
    );
    await new Promise((r) => setTimeout(r, 500));
    const rows = await owner
      .selectFrom('app.audit_log')
      .select(['action', 'details'])
      .where('target_id', '=', id)
      .orderBy('chain_seq')
      .execute();
    const actions = rows.map((r) => r.action);
    expect(actions).toEqual(
      expect.arrayContaining([
        'testnet_order.sent',
        'testnet_order.response',
        'testnet_order.state',
        'testnet_order.filled',
      ]),
    );
    const sent = rows.find((r) => r.action === 'testnet_order.sent')!.details as {
      request: Record<string, unknown>;
    };
    expect(sent.request).toMatchObject({
      method: 'POST',
      path: '/api/v3/order',
      symbol: 'BTCUSDT',
      type: 'MARKET',
      newClientOrderId: id,
    });
    expect(JSON.stringify(sent)).not.toMatch(/signature|timestamp/i);
    const states = rows
      .filter((r) => r.action === 'testnet_order.state')
      .map((r) => (r.details as { to: string }).to);
    expect(states[0]).toBe('sending');
    expect(states.at(-1)).toBe('filled');
    expect((await verifyAuditChain(owner)).ok).toBe(true);
  });

  it('never logs, publishes or audits a key or a signature', async () => {
    const events = (await redis.xrange(PRACTICE_EVENTS_STREAM, '-', '+'))
      .map(([, f]) => f.join(' '))
      .join('\n');
    const audit = JSON.stringify(await owner.selectFrom('app.audit_log').select('details').execute());
    const valkey = (
      await Promise.all(
        (await redis.keys('testnet:*')).map((k) =>
          redis.type(k).then((t) => (t === 'string' ? redis.get(k) : '')),
        ),
      )
    ).join('\n');
    for (const text of [logged.join('\n'), events, audit, valkey]) {
      for (const k of apiKeys) expect(text).not.toContain(k);
      for (const p of privatePems) expect(text).not.toContain(p.split('\n')[1]!);
      expect(text).not.toMatch(/PRIVATE KEY/);
      expect(text).not.toMatch(/signature=/);
    }
  });

  it('opened connections to this computer only', () => {
    expect(connections.length).toBeGreaterThan(0);
    const outside = connections.filter((h) => !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(h));
    expect(outside).toEqual([]);
  });
});
