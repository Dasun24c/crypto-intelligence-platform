import { constants, generateKeyPairSync, publicEncrypt, randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { DEFAULT_TESTNET_LIMITS, PRACTICE_EVENTS_STREAM, testnetBookKey } from '@cip/contracts';
import { TESTNET_COMMANDS_STREAM } from '@cip/contracts/testnet-commands';
import { createDb, testnetSealLabel, verifyAuditChain } from '@cip/db';
import type { Logger } from '@cip/observability';
import { autoEntryId, exitIds } from '../../src/testnet/auto.ts';
import { TestnetDesk } from '../../src/testnet/desk.ts';
import { testnetEndpoints } from '../../src/testnet/hosts.ts';
import { loadSealingKey } from '../../src/testnet/keys.ts';
import { startSim, type TestnetSim } from './sim.ts';

/**
 * Phase 17 (ADR 028): automatic test-network orders, the desk against the local stand-in of Binance's
 * Spot Test Network, with the real database and Valkey. Each test stores what the practice trader
 * leaves (a practice buy with its stop and target, and its decision marked `pending`) and hands it to
 * the desk, as the broker does; everything after that is the desk's and the stand-in's own.
 */
const owner = createDb({ connectionString: inject('dbOwnerUrl'), max: 3 });
const brokerDb = createDb({ connectionString: inject('dbRoleUrls').svc_broker, max: 6 });
const redis = new Redis(inject('redisUrl'));
const readers: Redis[] = [];
const sealing = generateKeyPairSync('rsa', { modulusLength: 3072 });
const sealingKey = loadSealingKey(sealing.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
const silent = (() => {
  const log = {
    trace: () => undefined,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    fatal: () => undefined,
    child: () => log,
  };
  return log as unknown as Logger;
})();

const BTC = '019a6f00-0000-7000-8000-000000000001';
let sim: TestnetSim;
let epoch = 0;
const desks: TestnetDesk[] = [];

function desk(): TestnetDesk {
  const reader = new Redis(inject('redisUrl'));
  readers.push(reader);
  const base = sim.url;
  const d = new TestnetDesk({
    db: brokerDb,
    redis,
    reader,
    log: silent,
    endpoints: testnetEndpoints({
      rest: base,
      wsApi: `${base.replace('http', 'ws')}/ws-api/v3`,
      streams: base.replace('http', 'ws'),
    }),
    sealingKey,
    blockMs: 100,
    reconcileEveryMs: 1_000,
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

interface Trader {
  userId: string;
  keyId: string;
  apiKey: string;
  accountId: string;
  strategyId: string;
}

/** A user with a verified test-network key, a Binance practice account and the copy switched on. */
async function trader(): Promise<Trader> {
  const userId = randomUUID();
  const keyId = randomUUID();
  const accountId = randomUUID();
  const strategyId = randomUUID();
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
  const apiKey = sim.registerKey(publicPem);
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
  await owner
    .insertInto('trading.accounts')
    .values({ id: accountId, user_id: userId, venue_id: 'binance', starting_balances: { USDT: '10000' } })
    .execute();
  await owner
    .insertInto('trading.strategies')
    .values({
      id: strategyId,
      user_id: userId,
      // The desk reads only the copy's switch. Automatic practice trading stays off, so a practice
      // trader running in another test file of this run never decides for these users.
      enabled: false,
      testnet_enabled: true,
      rules: {},
      version: 3,
      updated_by: userId,
    })
    .execute();
  await redis.xadd(TESTNET_COMMANDS_STREAM, '*', 'type', 'key', 'user', userId);
  await until(
    'the key verified',
    () =>
      owner
        .selectFrom('trading.testnet_keys')
        .select('status')
        .where('user_id', '=', userId)
        .executeTakeFirst(),
    (r) => r?.status === 'verified',
  );
  return { userId, keyId, apiKey, accountId, strategyId };
}

interface Levels {
  quantity?: string;
  entry: string;
  stop: string;
  target: string;
  /** The live market's best ask the decision was made on. */
  live?: string;
  /** How long ago the practice trader decided it. */
  ageMs?: number;
}

/** What the practice trader leaves for a placed buy: the buy, its stop and target, and its decision, pending. */
async function decided(
  t: Trader,
  l: Levels,
): Promise<{ decisionId: string; setupId: string; buyId: string }> {
  const setupId = randomUUID();
  const buyId = randomUUID();
  const decisionId = randomUUID();
  const quantity = l.quantity ?? '0.001';
  const base = {
    account_id: t.accountId,
    instrument_id: BTC,
    quantity,
    status: 'open',
    source: 'auto',
    reset_epoch: 0,
    setup_id: setupId,
  } as const;
  await owner
    .insertInto('trading.orders')
    .values([
      {
        ...base,
        id: buyId,
        client_order_id: `auto:${setupId}`,
        side: 'buy',
        type: 'limit',
        limit_price: l.entry,
      },
      {
        ...base,
        id: randomUUID(),
        client_order_id: `auto:${setupId}:stop`,
        side: 'sell',
        type: 'stop',
        stop_price: l.stop,
        parent_id: buyId,
        status: 'pending',
      },
      {
        ...base,
        id: randomUUID(),
        client_order_id: `auto:${setupId}:target`,
        side: 'sell',
        type: 'target',
        limit_price: l.target,
        parent_id: buyId,
        status: 'pending',
      },
    ])
    .execute();
  await owner
    .insertInto('trading.auto_decisions')
    .values({
      id: decisionId,
      strategy_id: t.strategyId,
      user_id: t.userId,
      setup_id: setupId,
      run_id: randomUUID(),
      instrument_id: BTC,
      pattern: 'htf_order_block',
      outcome: 'placed',
      reason: null,
      order_id: buyId,
      strategy_version: 3,
      decided_at: new Date(Date.now() - (l.ageMs ?? 200)),
      testnet_state: 'pending',
      testnet_live_price: l.live ?? '60010',
    })
    .execute();
  return { decisionId, setupId, buyId };
}

const decision = (id: string) =>
  owner.selectFrom('trading.auto_decisions').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const order = (id: string) =>
  owner.selectFrom('trading.testnet_orders').selectAll().where('id', '=', id).executeTakeFirst();
const exitOf = (entryId: string) =>
  owner
    .selectFrom('trading.testnet_order_lists')
    .selectAll()
    .where('entry_order_id', '=', entryId)
    .executeTakeFirst();
const legs = (listId: string) =>
  owner
    .selectFrom('trading.testnet_orders')
    .select(['id', 'role', 'type', 'status', 'quantity', 'limit_price', 'stop_price', 'executed_quantity'])
    .where('order_list_id', '=', listId)
    .orderBy('role')
    .execute();

async function until<T>(what: string, get: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

let active: TestnetDesk;
let alice: Trader;

beforeAll(async () => {
  sim = await startSim({ pingIntervalMs: 2_000, marketDataIntervalMs: 200 });
  const state = await owner
    .selectFrom('trading.broker_state')
    .select('lease_epoch')
    .executeTakeFirstOrThrow();
  epoch = Number(state.lease_epoch) + 200;
  await owner
    .insertInto('app.settings')
    .values({
      key: 'testnet',
      value: JSON.stringify({ limits: { ...DEFAULT_TESTNET_LIMITS, maxOpenOrders: 50 } }),
    })
    .onConflict((oc) =>
      oc
        .column('key')
        .doUpdateSet({ value: JSON.stringify({ limits: { ...DEFAULT_TESTNET_LIMITS, maxOpenOrders: 50 } }) }),
    )
    .execute();
  await owner
    .updateTable('trading.testnet_controls')
    .set({ kill_switch: false })
    .where('id', '=', 1)
    .execute();
  active = desk();
  await active.activate(epoch);
  alice = await trader();
  await until(
    'the stand-in book',
    () => redis.get(testnetBookKey('BTCUSDT')),
    (v) => v !== null,
  );
}, 120_000);

afterAll(async () => {
  for (const d of desks) await d.deactivate();
  for (const r of readers) r.disconnect();
  redis.disconnect();
  await sim.close();
  await owner.destroy();
  await brokerDb.destroy();
});

describe('automatic test-network orders (ADR 028)', () => {
  it('17.1, 17.2, 17.7: the same buy goes out, fills, and the venue holds its exit; the target sells and the stop ends', async () => {
    // A buy above the best ask (60,010) fills at once; its stop 59,000, its target 61,000.
    const d = await decided(alice, { entry: '60020', stop: '59000', target: '61000' });
    active.autoPending([d.decisionId], Date.now());
    const entryId = autoEntryId(d.decisionId);
    const entry = await until(
      'the buy filled',
      () => order(entryId),
      (o) => o?.status === 'filled',
    );
    expect(entry).toMatchObject({
      source: 'auto',
      role: 'entry',
      setup_id: d.setupId,
      decision_id: d.decisionId,
      side: 'buy',
      type: 'limit',
      limit_price: '60020',
      quantity: '0.001',
    });
    expect(await decision(d.decisionId)).toMatchObject({
      testnet_state: 'sent',
      testnet_order_id: entryId,
      testnet_reason: null,
      price_gap_pct: '0',
    });
    // The exit: one list at the venue, a STOP_LOSS and a LIMIT_MAKER for what was bought less the fee.
    const ids = exitIds(entryId);
    const list = await until(
      'the exit open',
      () => exitOf(entryId),
      (l) => l?.status === 'open',
    );
    expect(list).toMatchObject({ id: ids.list, stop_price: '59000', target_price: '61000' });
    const bought = sim.orders(alice.apiKey).filter((o) => o.clientOrderId === entryId);
    expect(bought).toHaveLength(1);
    expect(await legs(ids.list)).toMatchObject([
      { id: ids.stop, role: 'exit_stop', type: 'stop_loss', status: 'open', stop_price: '59000' },
      { id: ids.target, role: 'exit_target', type: 'limit_maker', status: 'open', limit_price: '61000' },
    ]);
    const venueLists = sim.orderLists(alice.apiKey).filter((l) => l.listClientOrderId === ids.list);
    expect(venueLists).toHaveLength(1);
    // The target sells: a trade at 61,000. The stop ends without a fill; the exit is done.
    sim.print('BTCUSDT', '61000');
    const done = await until(
      'the exit done',
      () => exitOf(entryId),
      (l) => l?.status === 'done',
    );
    expect(done?.sold_by).toBe('target');
    const after = await legs(ids.list);
    expect(after.find((l) => l.role === 'exit_target')?.status).toBe('filled');
    expect(['expired', 'cancelled']).toContain(after.find((l) => l.role === 'exit_stop')?.status);
    // Audited: the buy's request with the price gap, the exit sent, and its state.
    const actions = await owner
      .selectFrom('app.audit_log')
      .select(['action', 'details'])
      .where('target_id', 'in', [entryId, ids.list, ids.stop, ids.target])
      .execute();
    const names = actions.map((a) => a.action);
    for (const a of [
      'testnet_order.requested',
      'testnet_order.sent',
      'testnet_order_list.sent',
      'testnet_order_list.state',
    ])
      expect(names).toContain(a);
    expect(actions.find((a) => a.action === 'testnet_order.requested')?.details).toMatchObject({
      source: 'auto',
      decisionId: d.decisionId,
      priceGapPct: '0',
    });
    expect((await verifyAuditChain(owner)).ok).toBe(true);
    // The decision was told with its test-network part.
    const told = (await redis.xrange(PRACTICE_EVENTS_STREAM, '-', '+'))
      .filter(([, f]) => f[1] === 'practice.automatic' && f[3] === alice.userId)
      .map(([, f]) => JSON.parse(f[5]!) as { decision?: { id: string; testnet: { state: string } | null } })
      .filter((m) => m.decision?.id === d.decisionId);
    expect(told.at(-1)?.decision?.testnet).toMatchObject({ state: 'sent', orderId: entryId });
  });

  it('17.2: the stop sells at market once the price falls to it, and the target ends', async () => {
    const d = await decided(alice, { entry: '60020', stop: '59500', target: '61500' });
    active.autoPending([d.decisionId], Date.now());
    const entryId = autoEntryId(d.decisionId);
    await until(
      'the exit open',
      () => exitOf(entryId),
      (l) => l?.status === 'open',
    );
    sim.print('BTCUSDT', '59500');
    const done = await until(
      'the exit done',
      () => exitOf(entryId),
      (l) => l?.status === 'done',
    );
    expect(done?.sold_by).toBe('stop');
    const after = await legs(exitIds(entryId).list);
    expect(after.find((l) => l.role === 'exit_stop')).toMatchObject({ status: 'filled' });
    expect(Number(after.find((l) => l.role === 'exit_stop')?.executed_quantity)).toBeGreaterThan(0);
  });

  it('17.3: a buy whose setup ends before it fills is cancelled, and gets no exit', async () => {
    const d = await decided(alice, { entry: '59000', stop: '58000', target: '61000' });
    active.autoPending([d.decisionId], Date.now());
    const entryId = autoEntryId(d.decisionId);
    await until(
      'the buy resting',
      () => order(entryId),
      (o) => o?.status === 'open',
    );
    active.setupResolved(d.setupId);
    await until(
      'the buy cancelled',
      () => order(entryId),
      (o) => o?.status === 'cancelled',
    );
    await new Promise((r) => setTimeout(r, 1_500));
    expect(await exitOf(entryId)).toBeUndefined();
  });

  it('17.3: a part-filled buy whose setup ends keeps what it bought, and its exit covers that part', async () => {
    // The stand-in's own bids lowered, so the buy at 59,950 is the best bid; a seller takes half of it.
    sim.setBook('BTCUSDT', [['59900', '1']], [['60010', '1']]);
    const d = await decided(alice, { entry: '59950', stop: '59000', target: '61000', quantity: '0.002' });
    active.autoPending([d.decisionId], Date.now());
    const entryId = autoEntryId(d.decisionId);
    await until(
      'the buy resting',
      () => order(entryId),
      (o) => o?.status === 'open',
    );
    sim.trade('BTCUSDT', 'SELL', '0.001', '59950');
    await until(
      'the buy part-filled',
      () => order(entryId),
      (o) => o?.status === 'partially_filled',
    );
    active.setupResolved(d.setupId);
    const entry = await until(
      'the buy cancelled',
      () => order(entryId),
      (o) => o?.status === 'cancelled',
    );
    expect(entry?.executed_quantity).toBe('0.001');
    const list = await until(
      'the exit open',
      () => exitOf(entryId),
      (l) => l?.status === 'open',
    );
    // What was bought less a fee in BTC, rounded down to the step: never more than was bought.
    expect(Number(list?.quantity)).toBeLessThanOrEqual(0.001);
    expect(Number(list?.quantity)).toBeGreaterThan(0.0009);
    sim.setBook('BTCUSDT', [['59990', '1']], [['60010', '1']]);
  });

  it('17.4: each check before a buy leaves is recorded as the reason it was not sent', async () => {
    const cases: {
      levels: Levels;
      reason: string;
      before?: () => Promise<void>;
      after?: () => Promise<void>;
    }[] = [
      { levels: { entry: '60020', stop: '59000', target: '61000', ageMs: 180_000 }, reason: 'too_late' },
      { levels: { entry: '60020', stop: '59000', target: '61000', live: '50000' }, reason: 'price_gap' },
      {
        levels: { entry: '60020', stop: '59000', target: '61000', quantity: '0.00005' },
        reason: 'min_value',
      },
      {
        levels: { entry: '60020', stop: '59000', target: '61000' },
        reason: 'switched_off',
        before: async () => {
          await owner
            .updateTable('trading.strategies')
            .set({ testnet_enabled: false })
            .where('id', '=', alice.strategyId)
            .execute();
        },
        after: async () => {
          await owner
            .updateTable('trading.strategies')
            .set({ testnet_enabled: true })
            .where('id', '=', alice.strategyId)
            .execute();
        },
      },
    ];
    for (const c of cases) {
      await c.before?.();
      const d = await decided(alice, c.levels);
      active.autoPending([d.decisionId], Date.now());
      const row = await until(
        `not sent: ${c.reason}`,
        () => decision(d.decisionId),
        (r) => r.testnet_state === 'not_sent',
      );
      expect(row.testnet_reason).toBe(c.reason);
      expect(await order(autoEntryId(d.decisionId))).toBeUndefined();
      await c.after?.();
    }
    // The gap is recorded with the decision, sent or not.
    const gap = await owner
      .selectFrom('trading.auto_decisions')
      .select('price_gap_pct')
      .where('testnet_reason', '=', 'price_gap')
      .where('user_id', '=', alice.userId)
      .executeTakeFirstOrThrow();
    expect(Number(gap.price_gap_pct)).toBeGreaterThan(1);
    // Taken up twice, sent once: one buy at the venue.
    const d = await decided(alice, { entry: '59000', stop: '58000', target: '61000' });
    active.autoPending([d.decisionId], Date.now());
    active.autoPending([d.decisionId], Date.now());
    await until(
      'the buy resting',
      () => order(autoEntryId(d.decisionId)),
      (o) => o?.status === 'open',
    );
    await new Promise((r) => setTimeout(r, 1_000));
    expect(sim.ordersByClientId(autoEntryId(d.decisionId))).toHaveLength(1);
    active.setupResolved(d.setupId);
  });

  it('a refused exit because a level has passed becomes a market sell', async () => {
    // The target (60,000) is below the price the buy fills at (60,010): the venue refuses the list.
    const d = await decided(alice, { entry: '60020', stop: '59000', target: '60000' });
    active.autoPending([d.decisionId], Date.now());
    const entryId = autoEntryId(d.decisionId);
    const ids = exitIds(entryId);
    const sold = await until(
      'the market sell filled',
      () => order(ids.market),
      (o) => o?.status === 'filled',
    );
    expect(sold).toMatchObject({ role: 'exit_market', type: 'market', side: 'sell', source: 'auto' });
    expect(await exitOf(entryId)).toMatchObject({ status: 'rejected' });
    expect((await exitOf(entryId))?.venue_error).toContain('relationship of the prices');
  });

  it('17.5: an exit whose answer was lost is asked about, never sent twice; a restarted desk places a missing exit once', async () => {
    sim.chaos({ mode: 'drop-response', path: '/api/v3/orderList/oco' });
    const d = await decided(alice, { entry: '60020', stop: '59000', target: '61000' });
    active.autoPending([d.decisionId], Date.now());
    const entryId = autoEntryId(d.decisionId);
    const ids = exitIds(entryId);
    await until(
      'the exit unknown or open',
      () => exitOf(entryId),
      (l) => l?.status === 'unknown' || l?.status === 'open',
    );
    const open = await until(
      'the exit open',
      () => exitOf(entryId),
      (l) => l?.status === 'open',
    );
    expect(open?.id).toBe(ids.list);
    expect(sim.orderLists(alice.apiKey).filter((l) => l.listClientOrderId === ids.list)).toHaveLength(1);

    // A restart between the fill and the exit: the old desk stops before it sends the exit.
    await active.deactivate();
    const d2 = await decided(alice, { entry: '59000', stop: '58000', target: '61000' });
    // The buy as the old desk left it: filled at the venue, no exit yet.
    const next = desk();
    active = next;
    epoch += 1;
    await next.activate(epoch);
    next.autoPending([d2.decisionId], Date.now());
    const entry2 = autoEntryId(d2.decisionId);
    await until(
      'the buy resting',
      () => order(entry2),
      (o) => o?.status === 'open',
    );
    await next.deactivate();
    sim.print('BTCUSDT', '59000');
    const again = desk();
    active = again;
    epoch += 1;
    await again.activate(epoch);
    await until(
      'the restarted desk reconciled the fill',
      () => order(entry2),
      (o) => o?.status === 'filled',
    );
    await until(
      'the missing exit placed',
      () => exitOf(entry2),
      (l) => l?.status === 'open',
    );
    await new Promise((r) => setTimeout(r, 2_000));
    expect(
      sim.orderLists(alice.apiKey).filter((l) => l.listClientOrderId === exitIds(entry2).list),
    ).toHaveLength(1);
    expect(sim.ordersByClientId(entry2)).toHaveLength(1);
  });

  it('17.6: the stop button cancels the user’s automatic buys and exits, and no trade of theirs gets an exit afterwards', async () => {
    const withExit = await decided(alice, { entry: '60020', stop: '59000', target: '61000' });
    const resting = await decided(alice, { entry: '59000', stop: '58000', target: '61000' });
    active.autoPending([withExit.decisionId, resting.decisionId], Date.now());
    const a = autoEntryId(withExit.decisionId);
    const b = autoEntryId(resting.decisionId);
    await until(
      'the exit open',
      () => exitOf(a),
      (l) => l?.status === 'open',
    );
    await until(
      'the buy resting',
      () => order(b),
      (o) => o?.status === 'open',
    );
    const sent = Date.now();
    await redis.xadd(TESTNET_COMMANDS_STREAM, '*', 'type', 'stop_auto', 'user', alice.userId);
    await until(
      'the exit cancelled',
      () => exitOf(a),
      (l) => l?.status === 'cancelled',
      5_000,
    );
    await until(
      'the buy cancelled',
      () => order(b),
      (o) => o?.status === 'cancelled',
      5_000,
    );
    expect(Date.now() - sent).toBeLessThan(5_000);
    expect((await order(a))?.exit_note).toBe('stopped');
    expect((await order(b))?.exit_note).toBe('stopped');
    // What was bought stays: the stand-in still holds the BTC, and nothing sells it.
    expect(sim.orderLists(alice.apiKey).filter((l) => l.listClientOrderId === exitIds(a).list)).toHaveLength(
      1,
    );
  });

  it('17.6: the kill switch cancels exits as lists and blocks new automatic buys', async () => {
    const bob = await trader();
    const d = await decided(bob, { entry: '60020', stop: '59000', target: '61000' });
    active.autoPending([d.decisionId], Date.now());
    const entryId = autoEntryId(d.decisionId);
    await until(
      'the exit open',
      () => exitOf(entryId),
      (l) => l?.status === 'open',
    );
    await owner
      .updateTable('trading.testnet_controls')
      .set({ kill_switch: true, changed_at: new Date() })
      .where('id', '=', 1)
      .execute();
    await until(
      'the exit cancelled',
      () => exitOf(entryId),
      (l) => l?.status === 'cancelled',
      5_000,
    );
    expect((await order(entryId))?.exit_note).toBe('kill_switch');
    const blocked = await decided(bob, { entry: '60020', stop: '59000', target: '61000' });
    active.autoPending([blocked.decisionId], Date.now());
    const row = await until(
      'not sent',
      () => decision(blocked.decisionId),
      (r) => r.testnet_state === 'not_sent',
    );
    expect(row.testnet_reason).toBe('kill_switch');
    await owner
      .updateTable('trading.testnet_controls')
      .set({ kill_switch: false, changed_at: new Date() })
      .where('id', '=', 1)
      .execute();
    // The desk reads the switch each second: off for it too before the next test sends anything.
    await new Promise((r) => setTimeout(r, 1_500));
  });

  it('17.8, NFR-18: a buy is sent p95 ≤ 3 s after its decision is handed over, and its exit p95 ≤ 3 s after the buy filled', async () => {
    const dave = await trader();
    const toBuy: number[] = [];
    const toExit: number[] = [];
    for (let i = 0; i < 20; i++) {
      const d = await decided(dave, { entry: '60020', stop: '59000', target: '61000' });
      const handed = Date.now();
      active.autoPending([d.decisionId], handed);
      const entryId = autoEntryId(d.decisionId);
      const entry = await until(
        'the buy sent',
        () => order(entryId),
        (o) => o?.sent_at != null,
      );
      toBuy.push(entry!.sent_at!.getTime() - handed);
      const list = await until(
        'the exit sent',
        () => exitOf(entryId),
        (l) => l?.sent_at != null,
      );
      const fill = await owner
        .selectFrom('trading.testnet_fills')
        .select((eb) => eb.fn.min('created_at').as('at'))
        .where('order_id', '=', entryId)
        .executeTakeFirstOrThrow();
      toExit.push(list!.sent_at!.getTime() - new Date(fill.at).getTime());
    }
    const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.ceil(xs.length * 0.95) - 1]!;
    expect(p95(toBuy)).toBeLessThanOrEqual(3_000);
    expect(p95(toExit)).toBeLessThanOrEqual(3_000);
    console.info(`NFR-18 on the stand-in: buy p95 ${p95(toBuy)} ms, exit p95 ${p95(toExit)} ms (20 each)`);
  });

  it('17.9: the database lets the broker insert an automatic buy only while the user’s copy is on', async () => {
    const carol = await trader();
    await owner
      .updateTable('trading.strategies')
      .set({ testnet_enabled: false })
      .where('id', '=', carol.strategyId)
      .execute();
    const d = await decided(carol, { entry: '60020', stop: '59000', target: '61000' });
    const id = randomUUID();
    const insert = () =>
      brokerDb
        .insertInto('trading.testnet_orders')
        .values({
          id,
          user_id: carol.userId,
          key_id: carol.keyId,
          client_order_id: id,
          symbol: 'BTCUSDT',
          side: 'buy',
          type: 'limit',
          quantity: '0.001',
          limit_price: '60020',
          status: 'new',
          source: 'auto',
          setup_id: d.setupId,
          decision_id: d.decisionId,
          role: 'entry',
        })
        .execute();
    await expect(insert()).rejects.toThrow(/row-level security/);
    // A manual order from the broker is refused too: only the api stores those.
    await expect(
      brokerDb
        .insertInto('trading.testnet_orders')
        .values({
          id: randomUUID(),
          user_id: carol.userId,
          key_id: carol.keyId,
          client_order_id: randomUUID(),
          symbol: 'BTCUSDT',
          side: 'buy',
          type: 'limit',
          quantity: '0.001',
          limit_price: '60020',
          status: 'new',
        })
        .execute(),
    ).rejects.toThrow(/row-level security/);
  });
});
