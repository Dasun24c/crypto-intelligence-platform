import {
  constants,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  privateDecrypt,
  randomUUID,
  sign,
  verify,
} from 'node:crypto';
import { Redis } from 'ioredis';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import {
  DEFAULT_AUTO_RULES,
  DEFAULT_TESTNET_LIMITS,
  TESTNET_PAIRS_KEY,
  TESTNET_STATUS_KEY,
  type TestnetKey,
  type TestnetOrder,
  testnetBookKey,
} from '@cip/contracts';
import { TESTNET_COMMANDS_STREAM } from '@cip/contracts/testnet-commands';
import { createDb, testnetSealLabel, verifyAuditChain } from '@cip/db';
import { call, createUser, type Harness, startApi, type TestUser, tokenFor } from './harness.ts';

/**
 * Phase 15 (REQUIREMENTS §11 revision 7, ADR 027): the api's side of the test network. No broker runs
 * here: the tests play its part where they need to (a verified key, a check's result), through the
 * owner's connection.
 */
const sealing = generateKeyPairSync('rsa', { modulusLength: 3072 });
const sealingPublic = sealing.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const API_KEY = `vmPUZE6mv9SD5VNHk4HlWFsOr6aKE2zvsw0MuIgwCIPy6utIco14y7Ju91duEh8A`.slice(0, 64);

let h: Harness;
const redis = new Redis(inject('redisUrl'));
const owner = createDb({ connectionString: inject('dbOwnerUrl'), max: 2 });
const apiRole = createDb({ connectionString: inject('dbRoleUrls').svc_api, max: 2 });
const brokerRole = createDb({ connectionString: inject('dbRoleUrls').svc_broker, max: 2 });
let alice: TestUser;
let bob: TestUser;
let aliceToken: string;
let bobToken: string;
let adminToken: string;
/** Every response body, to show none of them carries a key (criterion 15.3). */
const bodies: string[] = [];

async function api<T = any>(method: string, path: string, token: string, body?: unknown) {
  h.clock.advance(250);
  const res = await call<T>(h.base, method, `/api/v1${path}`, {
    token,
    ...(body !== undefined ? { body } : {}),
  });
  bodies.push(JSON.stringify(res.body ?? null));
  return res;
}

const PAIRS = [
  {
    symbol: 'BTCUSDT',
    base: 'BTC',
    quote: 'USDT',
    tickSize: '0.01',
    stepSize: '0.00001',
    minQty: '0.00001',
    maxQty: '9000',
    minNotional: '5',
    instrumentId: null,
  },
];

async function venueReady(now: number) {
  await redis.set(TESTNET_PAIRS_KEY, JSON.stringify(PAIRS));
  await redis.set(
    testnetBookKey('BTCUSDT'),
    JSON.stringify({ symbol: 'BTCUSDT', bids: [['59990', '1']], asks: [['60010', '1']], at: now }),
  );
  await redis.set(
    TESTNET_STATUS_KEY,
    JSON.stringify({
      state: 'connected',
      site: 'https://test-network.example',
      standIn: false,
      pairs: ['BTCUSDT'],
      weightUsed: 10,
      weightLimit: 6000,
      lastError: null,
      at: now,
    }),
  );
}

/** What the broker would do once the venue accepted the key. */
async function verified(userId: string) {
  await owner
    .updateTable('trading.testnet_keys')
    .set({ status: 'verified', can_trade: true, verified_at: new Date() })
    .where('user_id', '=', userId)
    .execute();
}

async function commands(): Promise<Record<string, string>[]> {
  const entries = await redis.xrange(TESTNET_COMMANDS_STREAM, '-', '+');
  return entries.map(([, f]) => {
    const o: Record<string, string> = {};
    for (let i = 0; i + 1 < f.length; i += 2) o[f[i]!] = f[i + 1]!;
    return o;
  });
}

const order = (o: Record<string, unknown> = {}) => ({
  clientOrderId: `t-${randomUUID()}`,
  symbol: 'BTCUSDT',
  side: 'buy',
  type: 'limit',
  quantity: '0.001',
  limitPrice: '50000',
  ...o,
});

beforeAll(async () => {
  h = await startApi({ env: { TESTNET_SEALING_PUBLIC_KEY: sealingPublic } });
  alice = await createUser(h, 'viewer');
  bob = await createUser(h, 'analyst');
  const admin = await createUser(h, 'admin');
  aliceToken = await tokenFor(h, alice);
  bobToken = await tokenFor(h, bob);
  adminToken = await tokenFor(h, admin);
});

beforeEach(async () => {
  await venueReady(h.clock.now);
});

afterAll(async () => {
  await h.close();
  redis.disconnect();
  await owner.destroy();
  await apiRole.destroy();
  await brokerRole.destroy();
});

describe('test-network keys (TRD-13, criterion 15.3)', () => {
  it('makes an Ed25519 pair, shows only the public half, and seals the private half to the broker', async () => {
    const created = await api<TestnetKey>('POST', '/testnet/key', aliceToken, {});
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('created');
    expect(created.body.publicKey).toMatch(/^-----BEGIN PUBLIC KEY-----/);
    expect(createPublicKey(created.body.publicKey).asymmetricKeyType).toBe('ed25519');
    expect(JSON.stringify(created.body)).not.toMatch(/PRIVATE KEY/);
    // Asked again: the same key, not a new one.
    const again = await api<TestnetKey>('POST', '/testnet/key', aliceToken, {});
    expect(again.status).toBe(200);
    expect(again.body.publicKey).toBe(created.body.publicKey);

    // The stored private half opens only with the broker's key, under this user's label, and is the
    // private half of the public key shown.
    const row = await owner
      .selectFrom('trading.testnet_keys')
      .selectAll()
      .where('user_id', '=', alice.id)
      .executeTakeFirstOrThrow();
    expect(row.private_key_sealed.toString('utf8')).not.toMatch(/PRIVATE|BEGIN/);
    const der = privateDecrypt(
      {
        key: sealing.privateKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
        oaepLabel: Buffer.from(testnetSealLabel('private_key', alice.id, row.key_id)),
      },
      row.private_key_sealed,
    );
    const priv = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    const sig = sign(null, Buffer.from('x'), priv);
    expect(verify(null, Buffer.from('x'), createPublicKey(created.body.publicKey), sig)).toBe(true);

    // The api's own database role cannot even read the sealed columns.
    await expect(
      sql`SELECT private_key_sealed FROM trading.testnet_keys LIMIT 1`.execute(apiRole),
    ).rejects.toThrow(/permission denied/);
    await expect(
      sql`SELECT api_key_sealed FROM trading.testnet_keys LIMIT 1`.execute(apiRole),
    ).rejects.toThrow(/permission denied/);
  });

  it('lets the api store an order only as submitted or refused, and never change it afterwards', async () => {
    const id = randomUUID();
    const row = {
      id,
      user_id: alice.id,
      key_id: randomUUID(),
      client_order_id: `t-${id}`,
      symbol: 'BTCUSDT',
      side: 'buy' as const,
      type: 'market' as const,
      quantity: '0.001',
      limit_price: null,
      value_estimate: null,
      refusal_reason: null,
      venue_error: null,
      venue_order_id: null,
      venue_status: null,
      cancel_requested_at: null,
      sent_at: null,
      venue_updated_at: null,
      check_result: null,
    };
    // As the venue's state (filled), it is refused by the row policy.
    await expect(
      apiRole
        .insertInto('trading.testnet_orders')
        .values({ ...row, status: 'filled', executed_quantity: '0.001' })
        .execute(),
    ).rejects.toThrow(/row-level security/);
    await apiRole
      .insertInto('trading.testnet_orders')
      .values({ ...row, status: 'new' })
      .execute();
    // Only the broker moves an order on.
    await expect(
      apiRole.updateTable('trading.testnet_orders').set({ status: 'filled' }).where('id', '=', id).execute(),
    ).rejects.toThrow(/permission denied/);
  });

  it('seals the API key, keeps only a fingerprint to show, and asks the broker to sign in', async () => {
    const before = (await commands()).length;
    const put = api<TestnetKey>('PUT', '/testnet/key/api-key', aliceToken, { apiKey: API_KEY });
    // The broker would sign in within moments; here the test says the venue accepted it.
    setTimeout(() => void verified(alice.id), 400);
    const res = await put;
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('verified');
    expect(res.body.apiKeyFingerprint).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect(JSON.stringify(res.body)).not.toContain(API_KEY);
    const sent = (await commands()).slice(before);
    expect(sent).toEqual([{ type: 'key', user: alice.id }]);
    const row = await owner
      .selectFrom('trading.testnet_keys')
      .selectAll()
      .where('user_id', '=', alice.id)
      .executeTakeFirstOrThrow();
    expect(row.api_key_sealed!.toString('latin1')).not.toContain(API_KEY);
    const opened = privateDecrypt(
      {
        key: sealing.privateKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
        oaepLabel: Buffer.from(testnetSealLabel('api_key', alice.id, row.key_id)),
      },
      row.api_key_sealed!,
    );
    expect(opened.toString()).toBe(API_KEY);
    // Nothing in the audit log names the key.
    const audit = await owner
      .selectFrom('app.audit_log')
      .select(['action', 'details'])
      .where('target_id', '=', alice.id)
      .execute();
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['testnet_key.created', 'testnet_key.api_key_entered']),
    );
    expect(JSON.stringify(audit)).not.toContain(API_KEY);
    // An API key that is not letters and digits is refused before anything is stored.
    expect((await api('PUT', '/testnet/key/api-key', aliceToken, { apiKey: 'bad key!' })).status).toBe(400);
  });

  it('answers 202 while the broker has not signed in yet, and refuses without a key pair', async () => {
    const created = await api<TestnetKey>('POST', '/testnet/key', bobToken, {});
    expect(created.status).toBe(201);
    const res = await api<TestnetKey>('PUT', '/testnet/key/api-key', bobToken, {
      apiKey: API_KEY.split('').reverse().join(''),
    });
    expect(res.status).toBe(202);
    expect(res.body.status).toBe('registered');
    const carol = await createUser(h, 'viewer');
    const carolToken = await tokenFor(h, carol);
    expect((await api('PUT', '/testnet/key/api-key', carolToken, { apiKey: API_KEY })).status).toBe(409);
    // Bob's key is only registered: his orders are refused until the venue verifies it.
    const refused = await api('POST', '/testnet/orders', bobToken, order());
    expect(refused.status).toBe(422);
    expect(refused.body.reason).toBe('not_connected');
  });

  it('cannot be set up on a server without the broker’s sealing key', async () => {
    const bare = await startApi();
    try {
      const u = await createUser(bare, 'viewer');
      const res = await call(bare.base, 'POST', '/api/v1/testnet/key', {
        token: await tokenFor(bare, u),
        body: {},
      });
      expect(res.status).toBe(503);
    } finally {
      await bare.close();
    }
  });
});

describe('test-network orders (TRD-12, TRD-16)', () => {
  it('stores an order as submitted, sends a place command, and a retried submission makes no second order', async () => {
    const body = order();
    const before = (await commands()).length;
    const first = await api<TestnetOrder>('POST', '/testnet/orders', aliceToken, body);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({
      status: 'new',
      symbol: 'BTCUSDT',
      valueEstimate: '50',
      clientOrderId: body.clientOrderId,
    });
    const retry = await api<TestnetOrder>('POST', '/testnet/orders', aliceToken, body);
    expect(retry.status).toBe(200);
    expect(retry.body.id).toBe(first.body.id);
    expect((await commands()).slice(before)).toEqual([
      { type: 'place', orderId: first.body.id, user: alice.id },
    ]);
    const rows = await owner
      .selectFrom('trading.testnet_orders')
      .select('id')
      .where('client_order_id', '=', body.clientOrderId)
      .execute();
    expect(rows).toHaveLength(1);
    // The same key for another order is a mistake.
    expect((await api('POST', '/testnet/orders', aliceToken, { ...body, quantity: '0.002' })).status).toBe(
      409,
    );
    // Concurrent retries: one order.
    const twin = order();
    const results = await Promise.all(
      [1, 2, 3].map(() => api<TestnetOrder>('POST', '/testnet/orders', aliceToken, twin)),
    );
    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
  });

  it('refuses an order over a limit before it leaves, and keeps it with its reason (15.5)', async () => {
    // A market buy of 0.002 at the test network's ask (60,010): 120 USDT, over the 100 USDT limit.
    const over = await api(
      'POST',
      '/testnet/orders',
      aliceToken,
      order({ type: 'market', limitPrice: undefined, quantity: '0.002' }),
    );
    expect(over.status).toBe(422);
    expect(over.body).toMatchObject({ code: 'ORDER_REFUSED', reason: 'over_order_value' });
    // The venue's steps and minimum, checked on the test network's own rules.
    expect(
      (await api('POST', '/testnet/orders', aliceToken, order({ quantity: '0.000015' }))).body.reason,
    ).toBe('quantity_step');
    expect(
      (await api('POST', '/testnet/orders', aliceToken, order({ limitPrice: '50000.005' }))).body.reason,
    ).toBe('price_step');
    expect(
      (await api('POST', '/testnet/orders', aliceToken, order({ quantity: '0.00001' }))).body.reason,
    ).toBe('min_value');
    expect(
      (await api('POST', '/testnet/orders', aliceToken, order({ symbol: 'DOGEUSDT' }))).body.reason,
    ).toBe('not_test_pair');
    // No fresh test-network price: a market order cannot be valued.
    await redis.del(testnetBookKey('BTCUSDT'));
    expect(
      (await api('POST', '/testnet/orders', aliceToken, order({ type: 'market', limitPrice: undefined })))
        .body.reason,
    ).toBe('no_price');
    const refused = await owner
      .selectFrom('trading.testnet_orders')
      .select(['status', 'refusal_reason'])
      .where('user_id', '=', alice.id)
      .where('status', '=', 'refused')
      .execute();
    expect(refused.map((r) => r.refusal_reason)).toEqual(
      expect.arrayContaining([
        'over_order_value',
        'quantity_step',
        'price_step',
        'min_value',
        'not_test_pair',
        'no_price',
      ]),
    );
    const audit = await owner
      .selectFrom('app.audit_log')
      .select('details')
      .where('action', '=', 'testnet_order.refused')
      .execute();
    expect(audit.some((a) => (a.details as { reason?: string }).reason === 'over_order_value')).toBe(true);
  });

  it('counts open orders and the day’s loss against the limits', async () => {
    const dave = await createUser(h, 'viewer');
    const daveToken = await tokenFor(h, dave);
    await api('POST', '/testnet/key', daveToken, {});
    await owner
      .updateTable('trading.testnet_keys')
      .set({ status: 'verified', api_key_sealed: Buffer.from('x'), api_key_fingerprint: 'sha256:0' })
      .where('user_id', '=', dave.id)
      .execute();
    for (let i = 0; i < DEFAULT_TESTNET_LIMITS.maxOpenOrders; i++)
      expect((await api('POST', '/testnet/orders', daveToken, order())).status).toBe(201);
    const sixth = await api('POST', '/testnet/orders', daveToken, order());
    expect(sixth.body.reason).toBe('too_many_open_orders');
    // Today's realised loss: bought 0.01 at 60,000 yesterday, sold it at 39,000 today (-210 USDT).
    const [first] = await owner
      .selectFrom('trading.testnet_orders')
      .select('id')
      .where('user_id', '=', dave.id)
      .limit(1)
      .execute();
    await owner
      .updateTable('trading.testnet_orders')
      .set({ status: 'filled' })
      .where('user_id', '=', dave.id)
      .where('status', '=', 'new')
      .execute();
    const now = h.clock.now;
    await owner
      .insertInto('trading.testnet_fills')
      .values([
        fillRow(first!.id, dave.id, 1, 'buy', '60000', '0.01', new Date(now - 86_400_000)),
        fillRow(first!.id, dave.id, 2, 'sell', '39000', '0.01', new Date(now - 1_000)),
      ])
      .execute();
    expect((await api('GET', '/testnet/account', daveToken)).body.dayLoss).toBe('210');
    const buy = await api('POST', '/testnet/orders', daveToken, order());
    expect(buy.body.reason).toBe('daily_loss');
    // Selling is still allowed: the user can get out.
    expect((await api('POST', '/testnet/orders', daveToken, order({ side: 'sell' }))).status).toBe(201);
  });

  it('cancels and checks through the broker, and nobody reaches anyone else’s orders', async () => {
    const placed = await api<TestnetOrder>('POST', '/testnet/orders', aliceToken, order());
    const id = placed.body.id;
    // Bob cannot see, cancel or check it.
    expect((await api('GET', `/testnet/orders/${id}`, bobToken)).status).toBe(404);
    expect((await api('POST', `/testnet/orders/${id}/cancel`, bobToken)).status).toBe(404);
    expect((await api('POST', `/testnet/orders/${id}/check`, bobToken)).status).toBe(404);
    const list = await api<{ items: TestnetOrder[] }>('GET', '/testnet/orders?status=all', bobToken);
    expect(list.body.items.some((o) => o.id === id)).toBe(false);

    const before = (await commands()).length;
    setTimeout(
      () =>
        void owner
          .updateTable('trading.testnet_orders')
          .set({ status: 'cancelled', venue_status: 'CANCELED', cancel_requested_at: new Date() })
          .where('id', '=', id)
          .execute(),
      300,
    );
    const cancelled = await api<TestnetOrder>('POST', `/testnet/orders/${id}/cancel`, aliceToken);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('cancelled');
    setTimeout(
      () =>
        void owner
          .updateTable('trading.testnet_orders')
          .set({ check_result: { checkedAt: Date.now() + 5_000, matches: true, venue: null, note: null } })
          .where('id', '=', id)
          .execute(),
      300,
    );
    const checked = await api<TestnetOrder>('POST', `/testnet/orders/${id}/check`, aliceToken);
    expect(checked.status).toBe(200);
    expect(checked.body.check?.matches).toBe(true);
    expect((await commands()).slice(before)).toEqual([
      { type: 'cancel', orderId: id, user: alice.id },
      { type: 'check', orderId: id, user: alice.id },
    ]);
    // A finished order is answered as it is, with no command.
    const again = await api<TestnetOrder>('POST', `/testnet/orders/${id}/cancel`, aliceToken);
    expect(again.status).toBe(200);
    expect((await commands()).length).toBe(before + 2);
  });
});

describe('admin: limits and the kill switch (TRD-16)', () => {
  it('changes the limits, audited; viewers and analysts cannot', async () => {
    const limits = { maxOrderValue: '250', maxOpenOrders: 3, dailyLossLimit: '50' };
    expect((await api('PUT', '/admin/settings/testnet', aliceToken, { limits })).status).toBe(403);
    expect(
      (await api('PUT', '/admin/settings/testnet', adminToken, { limits: { ...limits, maxOpenOrders: 0 } }))
        .status,
    ).toBe(400);
    expect((await api('PUT', '/admin/settings/testnet', adminToken, { limits })).status).toBe(200);
    expect((await api('GET', '/testnet', aliceToken)).body.limits).toEqual(limits);
    const audit = await owner
      .selectFrom('app.audit_log')
      .select('details')
      .where('action', '=', 'settings.updated')
      .where('target_id', '=', 'testnet')
      .execute();
    expect(audit).toHaveLength(1);
    await api('PUT', '/admin/settings/testnet', adminToken, { limits: DEFAULT_TESTNET_LIMITS });
  });

  it('switches the kill switch on: new orders are refused and the broker is told, audited', async () => {
    const before = (await commands()).length;
    const on = await api('POST', '/admin/testnet/kill-switch', adminToken, { on: true });
    expect(on.status).toBe(200);
    expect(on.body.on).toBe(true);
    expect((await commands()).slice(before)).toEqual([expect.objectContaining({ type: 'kill', on: '1' })]);
    expect((await api('POST', '/testnet/orders', aliceToken, order())).body.reason).toBe('kill_switch');
    expect((await api('GET', '/testnet', aliceToken)).body.killSwitch.on).toBe(true);
    expect((await api('POST', '/admin/testnet/kill-switch', bobToken, { on: false })).status).toBe(403);
    const off = await api('POST', '/admin/testnet/kill-switch', adminToken, { on: false });
    expect(off.body.on).toBe(false);
    const audit = await owner
      .selectFrom('app.audit_log')
      .select('details')
      .where('action', '=', 'testnet.kill_switch')
      .execute();
    expect(audit.map((a) => (a.details as { on: boolean }).on)).toEqual([true, false]);
    expect((await verifyAuditChain(owner)).ok).toBe(true);
  });
});

describe('automatic orders and their exits (ADR 028, Phase 17)', () => {
  const BTC = '019a6f00-0000-7000-8000-000000000001';

  /**
   * The user's automatic (spot) trading with its copy on the test network switched on. A user has
   * one strategy of each kind since Phase 18 (migration 0019); only the spot one copies.
   */
  async function strategyWithCopy(userId: string): Promise<string> {
    await owner
      .insertInto('trading.strategies')
      .values({
        id: randomUUID(),
        user_id: userId,
        kind: 'spot',
        enabled: true,
        rules: DEFAULT_AUTO_RULES,
        version: 2,
        testnet_enabled: true,
        updated_by: userId,
      })
      .onConflict((oc) => oc.columns(['user_id', 'kind']).doNothing())
      .execute();
    const row = await owner
      .selectFrom('trading.strategies')
      .select('id')
      .where('user_id', '=', userId)
      .where('kind', '=', 'spot')
      .executeTakeFirstOrThrow();
    return row.id;
  }

  /** A placed practice decision whose copy the test-network desk is about to take up. */
  async function pendingDecision(userId: string): Promise<{ decisionId: string; setupId: string }> {
    const decisionId = randomUUID();
    const setupId = randomUUID();
    await owner
      .insertInto('trading.auto_decisions')
      .values({
        id: decisionId,
        strategy_id: await strategyWithCopy(userId),
        user_id: userId,
        setup_id: setupId,
        run_id: randomUUID(),
        instrument_id: BTC,
        pattern: 'htf_order_block',
        outcome: 'placed',
        reason: null,
        order_id: null,
        strategy_version: 2,
        decided_at: new Date(),
        testnet_state: 'pending',
        testnet_live_price: '59210',
      })
      .execute();
    return { decisionId, setupId };
  }

  /**
   * What the broker stores for an automatic trade (ADR 028): the buy, filled; then its exit, an
   * order list held by the venue with its stop and target legs; or the reason it has none.
   */
  async function automaticTrade(userId: string, opts: { noExit?: 'too_small' } = {}) {
    const { decisionId, setupId } = await pendingDecision(userId);
    const entryId = randomUUID();
    const listId = randomUUID();
    const keyId = randomUUID();
    const auto = {
      user_id: userId,
      key_id: keyId,
      symbol: 'BTCUSDT',
      source: 'auto' as const,
      setup_id: setupId,
      decision_id: decisionId,
    };
    await owner
      .insertInto('trading.testnet_orders')
      .values({
        ...auto,
        id: entryId,
        client_order_id: entryId,
        side: 'buy',
        type: 'limit',
        quantity: '0.00016',
        limit_price: '59200',
        value_estimate: '9.472',
        status: 'filled',
        executed_quantity: '0.00016',
        cumulative_quote: '9.472',
        venue_order_id: '7001',
        venue_status: 'FILLED',
        sent_at: new Date(),
        role: 'entry',
        exit_note: opts.noExit ?? null,
      })
      .execute();
    await owner
      .updateTable('trading.auto_decisions')
      .set({
        testnet_state: 'sent',
        testnet_order_id: entryId,
        price_gap_pct: '0.0169',
        testnet_decided_at: new Date(),
      })
      .where('id', '=', decisionId)
      .execute();
    if (opts.noExit) return { decisionId, setupId, entryId, listId: null };
    await owner
      .insertInto('trading.testnet_order_lists')
      .values({
        id: listId,
        user_id: userId,
        key_id: keyId,
        entry_order_id: entryId,
        symbol: 'BTCUSDT',
        quantity: '0.00015',
        stop_price: '58000',
        target_price: '61000',
        status: 'open',
        venue_order_list_id: '9001',
        list_status: 'EXECUTING',
        sent_at: new Date(),
      })
      .execute();
    const leg = {
      ...auto,
      side: 'sell' as const,
      quantity: '0.00015',
      status: 'open' as const,
      order_list_id: listId,
    };
    const stopId = randomUUID();
    const targetId = randomUUID();
    await owner
      .insertInto('trading.testnet_orders')
      .values([
        {
          ...leg,
          id: stopId,
          client_order_id: stopId,
          type: 'stop_loss',
          stop_price: '58000',
          role: 'exit_stop',
        },
        {
          ...leg,
          id: targetId,
          client_order_id: targetId,
          type: 'limit_maker',
          limit_price: '61000',
          role: 'exit_target',
        },
      ])
      .execute();
    return { decisionId, setupId, entryId, listId };
  }

  it('lists an automatic buy with its exit and its legs, and counts the exit as one open order', async () => {
    const ivy = await createUser(h, 'viewer');
    const ivyToken = await tokenFor(h, ivy);
    await api('POST', '/testnet/key', ivyToken, {});
    await owner
      .updateTable('trading.testnet_keys')
      .set({ status: 'verified', api_key_sealed: Buffer.from('x'), api_key_fingerprint: 'sha256:0' })
      .where('user_id', '=', ivy.id)
      .execute();
    const trade = await automaticTrade(ivy.id);
    const small = await automaticTrade(ivy.id, { noExit: 'too_small' });

    const page = await api<{ items: TestnetOrder[] }>('GET', '/testnet/orders?status=all', ivyToken);
    expect(page.status).toBe(200);
    const buy = page.body.items.find((o) => o.id === trade.entryId);
    expect(buy).toMatchObject({
      source: 'auto',
      role: 'entry',
      side: 'buy',
      status: 'filled',
      setupId: trade.setupId,
      decisionId: trade.decisionId,
      orderListId: null,
      stopPrice: null,
      noExit: null,
      exit: {
        listId: trade.listId,
        status: 'open',
        quantity: '0.00015',
        stopPrice: '58000',
        targetPrice: '61000',
        soldBy: null,
        venueError: null,
      },
    });
    const legs = page.body.items.filter((o) => o.orderListId === trade.listId);
    expect(
      legs.map((o) => [o.role, o.type, o.side, o.source, o.stopPrice, o.limitPrice, o.exit]).sort(),
    ).toEqual([
      ['exit_stop', 'stop_loss', 'sell', 'auto', '58000', null, null],
      ['exit_target', 'limit_maker', 'sell', 'auto', null, '61000', null],
    ]);
    expect(page.body.items.find((o) => o.id === small.entryId)).toMatchObject({
      exit: null,
      noExit: 'too_small',
    });
    // One order, and the open ones (the legs), with the same exit.
    const one = await api<TestnetOrder>('GET', `/testnet/orders/${trade.entryId}`, ivyToken);
    expect(one.body).toEqual(buy);
    const open = await api<{ items: TestnetOrder[] }>('GET', '/testnet/orders?status=open', ivyToken);
    expect(open.body.items.map((o) => o.role).sort()).toEqual(['exit_stop', 'exit_target']);
    // An exit is cancelled only by "Stop automatic trading" or the kill switch, never a half by hand.
    const half = await api<{ title: string }>(
      'POST',
      `/testnet/orders/${open.body.items[0]!.id}/cancel`,
      ivyToken,
    );
    expect(half.status).toBe(409);
    // Nobody else sees them.
    expect((await api('GET', `/testnet/orders/${trade.entryId}`, bobToken)).status).toBe(404);

    // The exit's two legs are one open order: four more fit under the limit of five.
    expect((await api('GET', '/testnet/account', ivyToken)).body.openOrders).toBe(1);
    // The key is not removed from under a live exit.
    expect((await api('DELETE', '/testnet/key', ivyToken)).status).toBe(409);
    for (let i = 1; i < DEFAULT_TESTNET_LIMITS.maxOpenOrders; i++)
      expect((await api('POST', '/testnet/orders', ivyToken, order())).status).toBe(201);
    expect((await api('POST', '/testnet/orders', ivyToken, order())).body.reason).toBe(
      'too_many_open_orders',
    );
    expect((await api('GET', '/testnet/account', ivyToken)).body.openOrders).toBe(5);

    // The rule test (criterion 8.6) lists what a testnet_auto_order rule would have raised: each
    // buy placed and filled, the exit missing, and a buy that was not sent; manual orders raise nothing.
    const { decisionId } = await pendingDecision(ivy.id);
    await owner
      .updateTable('trading.auto_decisions')
      .set({ testnet_state: 'not_sent', testnet_reason: 'kill_switch', testnet_decided_at: new Date() })
      .where('id', '=', decisionId)
      .execute();
    const rule = await api('POST', '/alerts/rules', ivyToken, {
      name: 'Automatic test-network trades',
      condition: { kind: 'testnet_auto_order' },
      cooldownSec: 0,
    });
    expect(rule.status).toBe(201);
    const dry = await api('POST', `/alerts/rules/${rule.body.id}/test?hours=24`, ivyToken);
    expect(dry.status).toBe(200);
    expect(dry.body.wouldHaveFired.map((m: { title: string }) => m.title).sort()).toEqual([
      'BTC · Binance BTC/USDT: automatic buy not sent to the test network',
      'BTC · Binance BTC/USDT: automatic test-network buy filled',
      'BTC · Binance BTC/USDT: automatic test-network buy filled',
      'BTC · Binance BTC/USDT: automatic test-network buy has no exit',
      'BTC · Binance BTC/USDT: automatic test-network buy placed',
      'BTC · Binance BTC/USDT: automatic test-network buy placed',
    ]);
    expect(
      dry.body.wouldHaveFired.find(
        (m: { sourceRefs: { event: string } }) => m.sourceRefs.event === 'not_sent',
      ).body,
    ).toBe(
      'Not sent to the test network: an admin has stopped test-network orders (kill switch). Your automatic practice buy is on the practice account only. Test network: test funds, no real money.',
    );
    // Bob's rule of the same kind sees none of Ivy's trades.
    const bobs = await api('POST', '/alerts/rules', bobToken, {
      name: 'Automatic test-network trades',
      condition: { kind: 'testnet_auto_order' },
      cooldownSec: 0,
    });
    expect(
      (await api('POST', `/alerts/rules/${bobs.body.id}/test?hours=24`, bobToken)).body.wouldHaveFired,
    ).toEqual([]);
  });

  it('lets only the broker store automatic orders: the api’s database role cannot, nor can a request', async () => {
    const { decisionId, setupId } = await pendingDecision(alice.id);
    const row = (o: Record<string, unknown> = {}) => {
      const id = randomUUID();
      return {
        id,
        user_id: alice.id,
        key_id: randomUUID(),
        client_order_id: id,
        symbol: 'BTCUSDT',
        side: 'buy' as const,
        type: 'limit' as const,
        quantity: '0.00016',
        limit_price: '59200',
        status: 'new' as const,
        source: 'auto' as const,
        setup_id: setupId,
        decision_id: decisionId,
        role: 'entry' as const,
        ...o,
      };
    };
    // An automatic buy, or a sell posing as an automatic exit's market sell: refused by the policy.
    await expect(apiRole.insertInto('trading.testnet_orders').values(row()).execute()).rejects.toThrow(
      /row-level security/,
    );
    await expect(
      apiRole
        .insertInto('trading.testnet_orders')
        .values(row({ side: 'sell', type: 'market', limit_price: null, role: 'exit_market' }))
        .execute(),
    ).rejects.toThrow(/row-level security/);
    await expect(
      apiRole
        .insertInto('trading.testnet_orders')
        .values(
          row({
            source: 'manual',
            setup_id: null,
            decision_id: null,
            side: 'sell',
            type: 'market',
            limit_price: null,
            role: 'exit_market',
          }),
        )
        .execute(),
    ).rejects.toThrow(/row-level security/);
    // The same buy is the broker's to store, for a user whose copy is switched on.
    const brokers = row();
    await brokerRole.insertInto('trading.testnet_orders').values(brokers).execute();

    // A request cannot ask for one, nor reach one by its key.
    const asked = await api('POST', '/testnet/orders', aliceToken, { ...order(), source: 'auto' });
    expect(asked.status).toBe(400);
    const sameKey = await api('POST', '/testnet/orders', aliceToken, {
      clientOrderId: brokers.client_order_id,
      symbol: 'BTCUSDT',
      side: 'buy',
      type: 'limit',
      quantity: '0.00016',
      limitPrice: '59200',
    });
    expect(sameKey.status).toBe(409);
    const stored = await owner
      .selectFrom('trading.testnet_orders')
      .select(['source', 'role'])
      .where('user_id', '=', alice.id)
      .where('source', '=', 'auto')
      .execute();
    expect(stored).toEqual([{ source: 'auto', role: 'entry' }]);
    // Every order a request stored is a manual buy or sell.
    const manual = await owner
      .selectFrom('trading.testnet_orders')
      .select(['source', 'role'])
      .where('user_id', '=', alice.id)
      .where('source', '<>', 'auto')
      .execute();
    expect(manual.every((o) => o.source === 'manual' && o.role === 'entry')).toBe(true);
  });
});

describe('no endpoint returns a key (criterion 15.3)', () => {
  it('none of the answers above carried the API key or a private key', async () => {
    await api('GET', '/testnet', aliceToken);
    await api('GET', '/testnet/account', aliceToken);
    await api('GET', '/testnet/orders?status=all', aliceToken);
    await api('GET', '/testnet/fills', aliceToken);
    const all = bodies.join('\n');
    expect(all).not.toContain(API_KEY);
    expect(all).not.toMatch(/PRIVATE KEY/);
    expect(all).not.toMatch(/private_key_sealed|api_key_sealed|privateKeySealed|apiKeySealed/);
  });
});

function fillRow(
  orderId: string,
  userId: string,
  tradeId: number,
  side: 'buy' | 'sell',
  price: string,
  quantity: string,
  at: Date,
) {
  return {
    order_id: orderId,
    trade_id: tradeId,
    user_id: userId,
    symbol: 'BTCUSDT',
    side,
    price,
    quantity,
    quote_quantity: String(Number(price) * Number(quantity)),
    commission: '0',
    commission_asset: 'USDT',
    maker: false,
    traded_at: at,
    source: 'stream' as const,
  };
}
