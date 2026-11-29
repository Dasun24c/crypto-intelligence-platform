import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, inject, it } from 'vitest';
import {
  DEFAULT_AUTO_RULES,
  DEFAULT_FUTURES_AUTO_RULES,
  DEFAULT_FUTURES_SETTINGS,
  DEFAULT_PRACTICE_SETTINGS,
  type FuturesAccountView,
  type FuturesPosition,
  type FuturesSettings,
  type PracticeAccount,
  type PracticeOrder,
  type PracticeStrategy,
  type Role,
} from '@cip/contracts';
import { PRACTICE_COMMANDS_STREAM } from '@cip/contracts/practice-commands';
import { createDb } from '@cip/db';
import { call, createUser, type Harness, startApi, type TestUser, tokenFor } from './harness.ts';

/**
 * Phase 18 (REQUIREMENTS §11 revision 9, ADR 029): the api's side of simulated futures. No broker
 * runs here: where a test needs what the broker writes (positions, fills, a reset, a "Close all"),
 * it writes it as the database owner.
 */
const BTC = '019a6f00-0000-7000-8000-000000000001';
const ETH = '019a6f00-0000-7000-8000-000000000002';
const SOL = '019a6f00-0000-7000-8000-000000000003';
const PAXG = '019a6f00-0000-7000-8000-000000000004';
const BTC_CB = '019a6f00-0000-7000-8000-000000000005';
const USDT_USD = '019a6f00-0000-7000-8000-000000000009';

let h: Harness;
const redis = new Redis(inject('redisUrl'));
const owner = createDb({ connectionString: inject('dbOwnerUrl'), max: 2 });
let alice: TestUser;
let bob: TestUser;
let aliceToken: string;
let bobToken: string;
let adminToken: string;
/** The audit chain's last entry before this file ran (the spot tests share the database). */
let auditFrom = '0';

/** A call as a user; the test clock moves on, as it would between requests (and refills the order bucket). */
function api(method: string, path: string, token: string, body?: unknown) {
  h.clock.advance(250);
  return call(h.base, method, `/api/v1${path}`, { token, ...(body !== undefined ? { body } : {}) });
}

async function fresh(role: Role = 'viewer'): Promise<{ user: TestUser; token: string }> {
  const user = await createUser(h, role);
  return { user, token: await tokenFor(h, user) };
}

const order = (o: Record<string, unknown>) => ({
  clientOrderId: `f-${randomUUID()}`,
  instrumentId: BTC,
  ...o,
});

/** The ingestor's feed status: the pairs' trades and book streaming. */
async function streaming(ids: string[], state = 'connected') {
  await redis.set(
    'feed:status:binance',
    JSON.stringify({
      ts: Date.now(),
      instance: 'test',
      feeds: ids.flatMap((instrumentId) =>
        ['trades', 'depth'].map((stream) => ({
          instrumentId,
          stream,
          state,
          lastMessageAt: Date.now(),
          detail: 'streaming',
        })),
      ),
    }),
    'PX',
    600_000,
  );
}

async function setBook(id: string, bids: [string, string][], asks: [string, string][]) {
  await redis.set(
    `book:${id}`,
    JSON.stringify({ instrumentId: id, ts: Date.now(), bids, asks, coverageBps: 50 }),
  );
}

async function setLast(id: string, last: string) {
  await redis.set(
    `ticker:${id}`,
    JSON.stringify({
      instrumentId: id,
      ts: h.clock.now,
      last,
      bid: last,
      ask: last,
      change24hPct: 0,
      volume24hQuote: '0',
    }),
  );
}

async function lastCommand(): Promise<Record<string, string> | null> {
  const [entry] = await redis.xrevrange(PRACTICE_COMMANDS_STREAM, '+', '-', 'COUNT', 1);
  if (!entry) return null;
  const f: Record<string, string> = {};
  for (let i = 0; i < entry[1].length; i += 2) f[entry[1][i]!] = entry[1][i + 1]!;
  return f;
}

async function commandsFor(orderId: string): Promise<number> {
  const entries = await redis.xrange(PRACTICE_COMMANDS_STREAM, '-', '+');
  return entries.filter(([, fields]) => fields.includes(orderId)).length;
}

const audit = (targetId: string) =>
  owner
    .selectFrom('app.audit_log')
    .select(['action', 'actor_user_id', 'target_type', 'details'])
    .where('target_id', '=', targetId)
    .orderBy('chain_seq')
    .execute();

const storedOrders = (clientOrderId: string) =>
  owner.selectFrom('trading.orders').selectAll().where('client_order_id', '=', clientOrderId).execute();

/** The user's futures account on Binance, opened on first use. */
async function futuresAccount(token: string): Promise<PracticeAccount> {
  const res = await api('GET', '/practice/futures/account', token);
  expect(res.status).toBe(200);
  return (res.body as FuturesAccountView).account;
}

/** A position as the broker writes it. */
async function position(
  accountId: string,
  p: {
    instrumentId?: string;
    side: 'long' | 'short';
    quantity: string;
    entry: string;
    leverage: number;
    margin: string;
    liquidation?: string;
    status?: 'open' | 'closed' | 'liquidated';
    realised?: string;
    fees?: string;
    openedAt?: Date;
    closedAt?: Date | null;
  },
): Promise<string> {
  const id = randomUUID();
  const status = p.status ?? 'open';
  await owner
    .insertInto('trading.positions')
    .values({
      id,
      account_id: accountId,
      instrument_id: p.instrumentId ?? BTC,
      reset_epoch: 0,
      side: p.side,
      quantity: p.quantity,
      entry_price: p.entry,
      leverage: p.leverage,
      margin: p.margin,
      liquidation_price: p.liquidation ?? '0',
      status,
      realised: p.realised ?? '0',
      fees: p.fees ?? '0',
      opened_at: p.openedAt ?? new Date(h.clock.now - 60_000),
      closed_at: status === 'open' ? null : (p.closedAt ?? new Date(h.clock.now - 30_000)),
    })
    .execute();
  return id;
}

/** An order as the broker leaves it (an automatic one, or a filled one), with its fill when filled. */
async function brokerOrder(
  accountId: string,
  o: {
    instrumentId?: string;
    side: 'buy' | 'sell';
    type: 'market' | 'limit' | 'stop' | 'target';
    status: PracticeOrder['status'];
    source?: 'manual' | 'auto';
    quantity?: string;
    limitPrice?: string | null;
    stopPrice?: string | null;
    reduceOnly?: boolean;
    leverage?: number | null;
    parentId?: string | null;
    ocoGroup?: string | null;
    setupId?: string | null;
    fill?: { price: string; at: Date };
  },
): Promise<string> {
  const id = randomUUID();
  const quantity = o.quantity ?? '0.5';
  const filled = o.fill ? quantity : '0';
  await owner
    .insertInto('trading.orders')
    .values({
      id,
      account_id: accountId,
      instrument_id: o.instrumentId ?? BTC,
      client_order_id: `${o.source === 'auto' ? 'auto:' : ''}${id}`,
      side: o.side,
      type: o.type,
      quantity,
      limit_price: o.limitPrice ?? null,
      stop_price: o.stopPrice ?? null,
      status: o.status,
      refusal_reason: null,
      filled_quantity: filled,
      filled_value: o.fill ? String(Number(o.fill.price) * Number(quantity)) : '0',
      parent_id: o.parentId ?? null,
      oco_group: o.ocoGroup ?? null,
      source: o.source ?? 'manual',
      setup_id: o.setupId ?? null,
      reset_epoch: 0,
      reduce_only: o.reduceOnly ?? false,
      leverage: o.leverage ?? null,
    })
    .execute();
  if (o.fill)
    await owner
      .insertInto('trading.fills')
      .values({
        id: randomUUID(),
        order_id: id,
        account_id: accountId,
        instrument_id: o.instrumentId ?? BTC,
        side: o.side,
        price: o.fill.price,
        quantity,
        fee: '0.01',
        fee_asset: 'USDT',
        liquidity: 'maker',
        flags: [],
        basis: { trade: { price: o.fill.price } },
        reset_epoch: 0,
        filled_at: o.fill.at,
      })
      .execute();
  return id;
}

beforeAll(async () => {
  const last = await owner
    .selectFrom('app.audit_log')
    .select((eb) => eb.fn.max('chain_seq').as('seq'))
    .executeTakeFirst();
  auditFrom = last?.seq ?? '0';
  h = await startApi();
  alice = await createUser(h, 'viewer');
  bob = await createUser(h, 'analyst');
  const admin = await createUser(h, 'admin');
  aliceToken = await tokenFor(h, alice);
  bobToken = await tokenFor(h, bob);
  adminToken = await tokenFor(h, admin);
  await owner.updateTable('market.instruments').set({ min_notional: '5' }).where('id', '=', BTC).execute();
  await streaming([BTC, ETH, SOL, PAXG]);
  await setBook(
    BTC,
    [['99.99', '2']],
    [
      ['100.00', '1'],
      ['100.50', '2'],
    ],
  );
});

afterAll(async () => {
  await owner.updateTable('market.instruments').set({ min_notional: '0' }).where('id', '=', BTC).execute();
  await redis.del('feed:status:binance', `book:${BTC}`, `ticker:${BTC}`, `ticker:${ETH}`);
  redis.disconnect();
  await owner.destroy();
  await h.close();
});

// A full order bucket for every test: 5 per second.
beforeEach(() => h.clock.advance(1_000));

describe('the futures account (ADR 029)', () => {
  it('opens on first use with 10,000 USDT, once however many requests race, apart from the spot accounts', async () => {
    const results = await Promise.all(
      [1, 2, 3].map(() => api('GET', '/practice/futures/account', aliceToken)),
    );
    for (const r of results) expect(r.status).toBe(200);
    const view = results[0]!.body as FuturesAccountView;
    expect(view).toEqual({
      account: {
        id: expect.any(String),
        venue: 'binance',
        kind: 'futures',
        startingBalances: { USDT: '10000' },
        resetEpoch: 0,
        balances: [{ asset: 'USDT', available: '10000', reserved: '0' }],
      },
      available: '10000',
      reserved: '0',
      marginInUse: '0',
      unrealisedPnl: '0',
      equity: '10000',
      settings: DEFAULT_FUTURES_SETTINGS,
    });
    expect(new Set(results.map((r) => (r.body as FuturesAccountView).account.id)).size).toBe(1);
    const rows = await owner
      .selectFrom('trading.accounts')
      .select(['id', 'venue_id', 'kind'])
      .where('user_id', '=', alice.id)
      .execute();
    expect(rows).toEqual([{ id: view.account.id, venue_id: 'binance', kind: 'futures' }]);
    const ledger = await owner
      .selectFrom('trading.ledger')
      .select(['asset', 'amount', 'reason'])
      .where('account_id', '=', view.account.id)
      .execute();
    expect(ledger).toEqual([{ asset: 'USDT', amount: '10000', reason: 'start' }]);

    // The spot accounts open as before, and never include the futures one.
    const spot = (await api('GET', '/practice/account', aliceToken)).body.accounts as PracticeAccount[];
    expect(spot.map((a) => [a.venue, a.kind])).toEqual([
      ['binance', 'spot'],
      ['coinbase', 'spot'],
      ['replay', 'spot'],
    ]);
    expect(spot.some((a) => a.id === view.account.id)).toBe(false);

    // The replay venue has its own futures account (the end-to-end tests' stand-in); Coinbase none.
    const replay = await api('GET', '/practice/futures/account?venue=replay', aliceToken);
    expect(replay.status).toBe(200);
    expect((replay.body as FuturesAccountView).account).toMatchObject({
      venue: 'replay',
      kind: 'futures',
      startingBalances: { USDT: '10000' },
    });
    expect((await api('GET', '/practice/futures/account?venue=coinbase', aliceToken)).status).toBe(400);
  });

  it('asks the broker to reset it, 202 until it has and 200 after, audited, leaving the spot accounts alone', async () => {
    const { user, token } = await fresh();
    // First use: the account opens, then the reset is asked for.
    const res = await api('POST', '/practice/futures/account/reset', token, { venue: 'binance' });
    expect(res.status).toBe(202);
    const account = (res.body as FuturesAccountView).account;
    expect(account).toMatchObject({ venue: 'binance', kind: 'futures', resetEpoch: 0 });
    expect(await lastCommand()).toEqual({ type: 'reset', accountId: account.id, user: user.id });
    expect((await audit(account.id)).map((e) => [e.action, e.target_type, e.details])).toEqual([
      [
        'practice_account.reset_requested',
        'practice_account',
        { venue: 'binance', resetEpoch: 0, kind: 'futures' },
      ],
    ]);

    const broker = new Promise<void>((resolve) =>
      setTimeout(() => {
        void owner
          .updateTable('trading.accounts')
          .set({ reset_epoch: 1 })
          .where('id', '=', account.id)
          .execute()
          .then(() => resolve());
      }, 300),
    );
    const done = await api('POST', '/practice/futures/account/reset', token, { venue: 'binance' });
    await broker;
    expect(done.status).toBe(200);
    expect((done.body as FuturesAccountView).account.resetEpoch).toBe(1);
    const spot = (await api('GET', '/practice/account', token)).body.accounts as PracticeAccount[];
    expect(spot.every((a) => a.resetEpoch === 0)).toBe(true);
    expect((await api('POST', '/practice/futures/account/reset', token, { venue: 'coinbase' })).status).toBe(
      400,
    );
  });
});

describe('opening positions', () => {
  it('stores a long with its stop and target as reduce-only sells that cancel each other, and hands it to the broker', async () => {
    const body = order({
      side: 'long',
      type: 'market',
      quantity: '0.5',
      leverage: 3,
      stop: '95',
      target: '110',
    });
    const res = await api('POST', '/practice/futures/orders', aliceToken, body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const o = res.body as PracticeOrder;
    expect(o).toMatchObject({
      venue: 'binance',
      instrumentId: BTC,
      side: 'buy',
      type: 'market',
      quantity: '0.5',
      limitPrice: null,
      status: 'new',
      filledQuantity: '0',
      refusalReason: null,
      parentId: null,
      source: 'manual',
      reduceOnly: false,
      leverage: 3,
    });
    expect(await lastCommand()).toEqual({ type: 'place', orderId: o.id, user: alice.id });

    const account = await futuresAccount(aliceToken);
    const [entry] = await storedOrders(body.clientOrderId);
    expect(entry).toMatchObject({ account_id: account.id, side: 'buy', reduce_only: false, leverage: 3 });
    const legs = [
      ...(await storedOrders(`${body.clientOrderId}:stop`)),
      ...(await storedOrders(`${body.clientOrderId}:target`)),
    ];
    expect(
      legs.map((l) => [l.type, l.side, l.quantity, l.stop_price, l.limit_price, l.reduce_only, l.leverage]),
    ).toEqual([
      ['stop', 'sell', '0.5', '95', null, true, null],
      ['target', 'sell', '0.5', null, '110', true, null],
    ]);
    expect(legs.every((l) => l.parent_id === o.id && l.status === 'new')).toBe(true);
    expect(legs[0]!.oco_group).not.toBeNull();
    expect(legs[0]!.oco_group).toBe(legs[1]!.oco_group);

    const entries = await audit(o.id);
    expect(entries.map((e) => [e.action, e.actor_user_id])).toEqual([['practice_order.placed', alice.id]]);
    expect(entries[0]!.details).toMatchObject({
      kind: 'futures',
      venue: 'binance',
      side: 'long',
      type: 'market',
      quantity: '0.5',
      leverage: 3,
      reduceOnly: false,
      stop: '95',
      target: '110',
    });

    // The futures orders list has it with its legs; the spot one never shows it.
    const open = await api('GET', `/practice/futures/orders?status=open&instrumentId=${BTC}`, aliceToken);
    const mine = (open.body.items as PracticeOrder[]).filter((x) => x.id === o.id || x.parentId === o.id);
    expect(mine.map((x) => [x.type, x.side, x.reduceOnly, x.leverage]).sort()).toEqual([
      ['market', 'buy', false, 3],
      ['stop', 'sell', true, null],
      ['target', 'sell', true, null],
    ]);
    const spot = await api('GET', '/practice/orders?limit=1000', aliceToken);
    expect((spot.body.items as PracticeOrder[]).some((x) => x.id === o.id || x.parentId === o.id)).toBe(
      false,
    );
  });

  it('stores a short with its stop above and target below as reduce-only buys', async () => {
    const body = order({
      side: 'short',
      type: 'limit',
      quantity: '0.2',
      limitPrice: '101',
      leverage: 2,
      stop: '105',
      target: '95',
    });
    const res = await api('POST', '/practice/futures/orders', bobToken, body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      side: 'sell',
      type: 'limit',
      limitPrice: '101',
      quantity: '0.2',
      reduceOnly: false,
      leverage: 2,
    });
    expect(await lastCommand()).toEqual({ type: 'place', orderId: res.body.id, user: bob.id });
    const legs = [
      ...(await storedOrders(`${body.clientOrderId}:stop`)),
      ...(await storedOrders(`${body.clientOrderId}:target`)),
    ];
    expect(legs.map((l) => [l.type, l.side, l.stop_price, l.limit_price, l.reduce_only])).toEqual([
      ['stop', 'buy', '105', null, true],
      ['target', 'buy', null, '95', true],
    ]);
    // Bob's futures account opened with the order.
    const accounts = await owner
      .selectFrom('trading.accounts')
      .select(['venue_id', 'kind'])
      .where('user_id', '=', bob.id)
      .execute();
    expect(accounts).toEqual([{ venue_id: 'binance', kind: 'futures' }]);
  });

  it('allows five orders per second per user', async () => {
    const { token } = await fresh();
    h.clock.advance(1_000);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await call(h.base, 'POST', '/api/v1/practice/futures/orders', {
        token,
        body: order({ side: 'long', type: 'limit', quantity: '0.1', limitPrice: '90', leverage: 1 }),
      });
      statuses.push(res.status);
      if (res.status === 429) expect(res.headers.get('retry-after')).toBe('1');
    }
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
  });
});

describe('refused futures orders', () => {
  async function refused(token: string, body: ReturnType<typeof order>, reason: string, kept = true) {
    const before = await lastCommand();
    const res = await api('POST', '/practice/futures/orders', token, body);
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect(res.body).toMatchObject({ code: 'ORDER_REFUSED', status: 422, reason });
    expect(res.body.detail).toEqual(expect.any(String));
    expect(await lastCommand()).toEqual(before);
    const rows = await storedOrders(body.clientOrderId);
    if (!kept) {
      expect(rows).toEqual([]);
      return res;
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'refused', refusal_reason: reason });
    const entries = await audit(rows[0]!.id);
    expect(entries.map((e) => e.action)).toEqual(['practice_order.refused']);
    expect(entries[0]!.details).toMatchObject({ reason, by: 'api', kind: 'futures' });
    return res;
  }

  it('answers 400, storing nothing, for a stop or target on the wrong side of the price', async () => {
    const { token } = await fresh();
    // A long buys at the best ask (100.00): its stop must be below and its target above.
    const long = order({
      side: 'long',
      type: 'market',
      quantity: '0.1',
      leverage: 1,
      stop: '100.5',
      target: '99',
    });
    const res = await api('POST', '/practice/futures/orders', token, long);
    expect(res.status).toBe(400);
    expect(res.body.errors.map((e: { path: string }) => e.path)).toEqual(['stop', 'target']);
    // A short sells at its limit: its stop must be above and its target below.
    const short = order({
      side: 'short',
      type: 'limit',
      quantity: '0.1',
      limitPrice: '100',
      leverage: 1,
      stop: '99',
      target: '101',
    });
    const res2 = await api('POST', '/practice/futures/orders', token, short);
    expect(res2.status).toBe(400);
    expect(res2.body.errors.map((e: { path: string }) => e.path)).toEqual(['stop', 'target']);
    expect(await storedOrders(long.clientOrderId)).toEqual([]);
    expect(await storedOrders(short.clientOrderId)).toEqual([]);
    // A limit order needs its price.
    expect(
      (
        await api(
          'POST',
          '/practice/futures/orders',
          token,
          order({ side: 'long', type: 'limit', quantity: '1', leverage: 1 }),
        )
      ).status,
    ).toBe(400);
  });

  it('keeps one position per pair: the other side, or another leverage, is refused (side, leverage)', async () => {
    // A long waiting to fill at 2×.
    const { token } = await fresh();
    const waiting = await api(
      'POST',
      '/practice/futures/orders',
      token,
      order({ side: 'long', type: 'limit', quantity: '0.1', limitPrice: '90', leverage: 2 }),
    );
    expect(waiting.status).toBe(201);
    await refused(token, order({ side: 'short', type: 'market', quantity: '0.1', leverage: 2 }), 'side');
    await refused(
      token,
      order({ side: 'long', type: 'limit', quantity: '0.1', limitPrice: '90', leverage: 3 }),
      'leverage',
    );
    // Another pair is another position.
    expect(
      (
        await api(
          'POST',
          '/practice/futures/orders',
          token,
          order({
            instrumentId: ETH,
            side: 'short',
            type: 'limit',
            quantity: '0.01',
            limitPrice: '2000',
            leverage: 5,
          }),
        )
      ).status,
    ).toBe(201);

    // An open long at 2× (as the broker wrote it).
    const other = await fresh();
    const account = await futuresAccount(other.token);
    await position(account.id, { side: 'long', quantity: '0.5', entry: '100', leverage: 2, margin: '25' });
    const side = await refused(
      other.token,
      order({ side: 'short', type: 'market', quantity: '0.1', leverage: 2 }),
      'side',
    );
    expect(side.body.detail).toContain('long is open');
    await refused(
      other.token,
      order({ side: 'long', type: 'market', quantity: '0.1', leverage: 4 }),
      'leverage',
    );
    const adds = await api(
      'POST',
      '/practice/futures/orders',
      other.token,
      order({ side: 'long', type: 'market', quantity: '0.1', leverage: 2 }),
    );
    expect(adds.status).toBe(201);
  });

  it('refuses what the balance cannot cover: margin and the taker fee at once, margin and the higher fee at the limit', async () => {
    const { token } = await fresh();
    // 150 at 100 at 1×: 15,000 of margin and 7.5 of fees (0.05 %), more than the 10,000 there.
    const res = await refused(
      token,
      order({ side: 'long', type: 'limit', quantity: '150', limitPrice: '100', leverage: 1 }),
      'insufficient_balance',
    );
    expect(res.body.detail).toContain('15007.5 USDT');
    // At 2× it needs half the margin.
    expect(
      (
        await api(
          'POST',
          '/practice/futures/orders',
          token,
          order({ side: 'long', type: 'limit', quantity: '150', limitPrice: '100', leverage: 2 }),
        )
      ).status,
    ).toBe(201);

    // 10 USDT free (margin already in use, as the broker would book it).
    const poor = await fresh();
    const account = await futuresAccount(poor.token);
    await owner
      .insertInto('trading.ledger')
      .values({
        account_id: account.id,
        reset_epoch: 0,
        asset: 'USDT',
        amount: '-9990',
        reason: 'margin',
        order_id: null,
        fill_id: null,
      })
      .execute();
    // A market order is priced on the book: 0.5 at 100.00 is 50, so 50.025 at 1×, 10.025 at 5×.
    expect(
      (
        await refused(
          poor.token,
          order({ side: 'long', type: 'market', quantity: '0.5', leverage: 1 }),
          'insufficient_balance',
        )
      ).body.detail,
    ).toContain('50.025 USDT');
    expect(
      (
        await refused(
          poor.token,
          order({ side: 'long', type: 'market', quantity: '0.5', leverage: 5 }),
          'insufficient_balance',
        )
      ).body.detail,
    ).toContain('10.025 USDT');
    // What trades at once is priced on the book (1 at 100.00, 0.5 at 100.50), not at the limit.
    expect(
      (
        await refused(
          poor.token,
          order({ side: 'long', type: 'limit', quantity: '1.5', limitPrice: '100.5', leverage: 1 }),
          'insufficient_balance',
        )
      ).body.detail,
    ).toContain('150.325125 USDT');
    expect(
      (
        await api(
          'POST',
          '/practice/futures/orders',
          poor.token,
          order({ side: 'long', type: 'market', quantity: '0.4', leverage: 5 }),
        )
      ).status,
    ).toBe(201);
  });

  it('refuses pairs that are not futures pairs, the venue’s rules, and a missing market', async () => {
    const { user, token } = await fresh();
    // Coinbase has no futures account: nothing could keep the order.
    await refused(
      token,
      order({ instrumentId: BTC_CB, side: 'long', type: 'market', quantity: '0.01', leverage: 1 }),
      'not_practice_pair',
      false,
    );
    await refused(
      token,
      order({ instrumentId: USDT_USD, side: 'long', type: 'market', quantity: '10', leverage: 1 }),
      'not_practice_pair',
      false,
    );
    const venues = await owner
      .selectFrom('trading.accounts')
      .select('venue_id')
      .where('user_id', '=', user.id)
      .where('kind', '=', 'futures')
      .execute();
    expect(venues).toEqual([]);
    // A Binance pair that is not a practice pair: refused on the Binance futures account, and kept.
    await owner.updateTable('market.instruments').set({ role: 'reference' }).where('id', '=', SOL).execute();
    try {
      await refused(
        token,
        order({
          instrumentId: SOL,
          side: 'long',
          type: 'limit',
          quantity: '1',
          limitPrice: '150',
          leverage: 1,
        }),
        'not_practice_pair',
      );
    } finally {
      await owner
        .updateTable('market.instruments')
        .set({ role: 'monitored' })
        .where('id', '=', SOL)
        .execute();
    }

    await refused(
      token,
      order({ side: 'long', type: 'limit', quantity: '0.1', limitPrice: '99.995', leverage: 1 }),
      'price_step',
    );
    await refused(
      token,
      order({ side: 'long', type: 'limit', quantity: '0.000001', limitPrice: '99', leverage: 1 }),
      'quantity_step',
    );
    await refused(
      token,
      order({ side: 'long', type: 'limit', quantity: '0.01', limitPrice: '99', leverage: 1 }),
      'min_value',
    );
    // ETH streams but has no book: nothing to fill a market order against.
    await refused(
      token,
      order({ instrumentId: ETH, side: 'short', type: 'market', quantity: '0.1', leverage: 1 }),
      'no_market',
    );
    // The pair's data delayed.
    try {
      await streaming([BTC, ETH, SOL, PAXG], 'degraded');
      await refused(
        token,
        order({ side: 'long', type: 'market', quantity: '0.1', leverage: 1 }),
        'data_delayed',
      );
    } finally {
      await streaming([BTC, ETH, SOL, PAXG]);
    }
  });
});

describe('retried submissions', () => {
  it('returns the same order for a retried submission, never makes a second one, and 409 for another order', async () => {
    const { token } = await fresh();
    const body = order({ side: 'long', type: 'limit', quantity: '0.1', limitPrice: '95', leverage: 2 });
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map(() => call(h.base, 'POST', '/api/v1/practice/futures/orders', { token, body })),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(new Set(results.map((r) => (r.body as PracticeOrder).id)).size).toBe(1);
    expect(await storedOrders(body.clientOrderId)).toHaveLength(1);
    const id = (results[0]!.body as PracticeOrder).id;
    expect(await commandsFor(id)).toBe(1);

    h.clock.advance(1_000);
    for (const changed of [
      { leverage: 3 },
      { side: 'short' },
      { quantity: '0.2' },
      { type: 'market', limitPrice: undefined },
    ]) {
      const r = await api('POST', '/practice/futures/orders', token, { ...body, ...changed });
      expect(r.status, JSON.stringify(changed)).toBe(409);
      expect(r.body.code).toBe('CONFLICT');
    }

    // A refused one is refused again, with its reason, without a second order.
    const bad = order({ side: 'long', type: 'limit', quantity: '0.1', limitPrice: '99.995', leverage: 2 });
    expect((await api('POST', '/practice/futures/orders', token, bad)).status).toBe(422);
    const again = await api('POST', '/practice/futures/orders', token, bad);
    expect(again.status).toBe(422);
    expect(again.body.reason).toBe('price_step');
    expect(await storedOrders(bad.clientOrderId)).toHaveLength(1);

    // Spot keys are apart: the same key places a spot order, on the spot account.
    const spot = await api('POST', '/practice/orders', token, {
      clientOrderId: body.clientOrderId,
      instrumentId: BTC,
      side: 'buy',
      type: 'limit',
      quantity: '0.1',
      limitPrice: '95',
    });
    expect(spot.status).toBe(201);
    expect(spot.body).toMatchObject({ reduceOnly: false, leverage: null });
    expect(spot.body.id).not.toBe(id);
  });
});

describe('closing a position', () => {
  it('stores a reduce-only order for all or part of the position, and reaches only the owner’s', async () => {
    const { user, token } = await fresh();
    const account = await futuresAccount(token);
    const id = await position(account.id, {
      side: 'long',
      quantity: '0.5',
      entry: '100',
      leverage: 2,
      margin: '25',
      liquidation: '50.251256281407',
    });

    const all = { clientOrderId: `c-${randomUUID()}`, type: 'market' };
    const res = await api('POST', `/practice/futures/positions/${id}/close`, token, all);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({
      instrumentId: BTC,
      side: 'sell',
      type: 'market',
      quantity: '0.5',
      status: 'new',
      reduceOnly: true,
      leverage: null,
      parentId: null,
      source: 'manual',
    });
    expect(await lastCommand()).toEqual({ type: 'place', orderId: res.body.id, user: user.id });
    expect(await storedOrders(`${all.clientOrderId}:stop`)).toEqual([]);
    const [entry] = await audit(res.body.id);
    expect(entry).toMatchObject({ action: 'practice_order.placed', actor_user_id: user.id });
    expect(entry!.details).toMatchObject({
      kind: 'futures',
      positionId: id,
      side: 'long',
      quantity: '0.5',
      reduceOnly: true,
      leverage: null,
    });
    // Retried: the same order.
    const retried = await api('POST', `/practice/futures/positions/${id}/close`, token, all);
    expect(retried.status).toBe(200);
    expect(retried.body.id).toBe(res.body.id);

    // Part of it, at a limit; a close may be worth less than the pair's minimum order (5 USDT).
    const part = await api('POST', `/practice/futures/positions/${id}/close`, token, {
      clientOrderId: `c-${randomUUID()}`,
      type: 'limit',
      quantity: '0.2',
      limitPrice: '110',
    });
    expect(part.status).toBe(201);
    expect(part.body).toMatchObject({ side: 'sell', type: 'limit', quantity: '0.2', limitPrice: '110' });
    const small = await api('POST', `/practice/futures/positions/${id}/close`, token, {
      clientOrderId: `c-${randomUUID()}`,
      type: 'limit',
      quantity: '0.01',
      limitPrice: '110',
    });
    expect(small.status).toBe(201);
    // More than the position holds: a mistake in the request.
    const tooMuch = await api('POST', `/practice/futures/positions/${id}/close`, token, {
      clientOrderId: `c-${randomUUID()}`,
      type: 'market',
      quantity: '0.6',
    });
    expect(tooMuch.status).toBe(400);
    // The venue's steps still apply: refused and kept, reduce-only.
    const step = { clientOrderId: `c-${randomUUID()}`, type: 'limit', limitPrice: '110.005' };
    const off = await api('POST', `/practice/futures/positions/${id}/close`, token, step);
    expect(off.status).toBe(422);
    expect(off.body.reason).toBe('price_step');
    expect(await storedOrders(step.clientOrderId)).toMatchObject([
      { status: 'refused', refusal_reason: 'price_step', reduce_only: true, side: 'sell' },
    ]);

    // Nobody else's, admins included; an unknown one is not found either.
    const other = { clientOrderId: `c-${randomUUID()}`, type: 'market' };
    expect((await api('POST', `/practice/futures/positions/${id}/close`, bobToken, other)).status).toBe(404);
    expect((await api('POST', `/practice/futures/positions/${id}/close`, adminToken, other)).status).toBe(
      404,
    );
    expect(
      (await api('POST', `/practice/futures/positions/${randomUUID()}/close`, token, other)).status,
    ).toBe(404);
    expect(await storedOrders(other.clientOrderId)).toEqual([]);

    // A short closes with a buy.
    const short = await position(account.id, {
      instrumentId: ETH,
      side: 'short',
      quantity: '1',
      entry: '2000',
      leverage: 3,
      margin: '666.666666666667',
    });
    const cover = await api('POST', `/practice/futures/positions/${short}/close`, token, {
      clientOrderId: `c-${randomUUID()}`,
      type: 'limit',
      limitPrice: '1900',
    });
    expect(cover.status).toBe(201);
    expect(cover.body).toMatchObject({ instrumentId: ETH, side: 'buy', quantity: '1', reduceOnly: true });

    // Once closed (as the broker leaves it): 409, though a retry still answers with its order.
    await owner
      .updateTable('trading.positions')
      .set({ status: 'closed', quantity: '0', margin: '0', closed_at: new Date() })
      .where('id', '=', id)
      .execute();
    const closed = await api('POST', `/practice/futures/positions/${id}/close`, token, {
      clientOrderId: `c-${randomUUID()}`,
      type: 'market',
    });
    expect(closed.status).toBe(409);
    expect((await api('POST', `/practice/futures/positions/${id}/close`, token, all)).status).toBe(200);
  });
});

describe('cancelling a futures order', () => {
  async function placed(token: string): Promise<PracticeOrder> {
    const res = await api(
      'POST',
      '/practice/futures/orders',
      token,
      order({ side: 'long', type: 'limit', quantity: '0.1', limitPrice: '90', leverage: 1 }),
    );
    expect(res.status).toBe(201);
    return res.body as PracticeOrder;
  }

  it('asks the broker, 202 until it has and 200 after; the spot and futures routes reach only their own orders', async () => {
    const { user, token } = await fresh();
    const o = await placed(token);
    expect((await api('POST', `/practice/orders/${o.id}/cancel`, token)).status).toBe(404);
    expect((await api('GET', `/practice/orders/${o.id}`, token)).status).toBe(404);
    expect((await api('POST', `/practice/futures/orders/${o.id}/cancel`, bobToken)).status).toBe(404);

    const res = await api('POST', `/practice/futures/orders/${o.id}/cancel`, token);
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ id: o.id, status: 'new' });
    expect(await lastCommand()).toEqual({ type: 'cancel', orderId: o.id, user: user.id });
    expect((await audit(o.id)).map((e) => e.action)).toEqual([
      'practice_order.placed',
      'practice_order.cancel_requested',
    ]);

    const second = await placed(token);
    const broker = new Promise<void>((resolve) =>
      setTimeout(() => {
        void owner
          .updateTable('trading.orders')
          .set({ status: 'cancelled', updated_at: new Date() })
          .where('id', '=', second.id)
          .execute()
          .then(() => resolve());
      }, 300),
    );
    const done = await api('POST', `/practice/futures/orders/${second.id}/cancel`, token);
    await broker;
    expect(done.status).toBe(200);
    expect(done.body.status).toBe('cancelled');
    expect((await api('POST', `/practice/futures/orders/${second.id}/cancel`, token)).status).toBe(409);

    // A spot order is not a futures order.
    const spot = await api('POST', '/practice/orders', token, {
      clientOrderId: `s-${randomUUID()}`,
      instrumentId: BTC,
      side: 'buy',
      type: 'limit',
      quantity: '0.1',
      limitPrice: '90',
    });
    expect(spot.status).toBe(201);
    expect((await api('POST', `/practice/futures/orders/${spot.body.id}/cancel`, token)).status).toBe(404);
  });
});

describe('positions and the account’s figures', () => {
  it('values open positions at the last price, lists closed and liquidated ones as history, newest first', async () => {
    const { token } = await fresh();
    const account = await futuresAccount(token);
    const t0 = h.clock.now - 3_600_000;
    const longId = await position(account.id, {
      side: 'long',
      quantity: '0.5',
      entry: '100',
      leverage: 2,
      margin: '25',
      liquidation: '50.251256281407',
      fees: '0.025',
      openedAt: new Date(t0 + 3_000),
    });
    const shortId = await position(account.id, {
      instrumentId: ETH,
      side: 'short',
      quantity: '1',
      entry: '2000',
      leverage: 4,
      margin: '500',
      liquidation: '2487.562189054726',
      openedAt: new Date(t0 + 2_000),
    });
    const closedId = await position(account.id, {
      side: 'long',
      quantity: '0',
      entry: '95',
      leverage: 1,
      margin: '0',
      status: 'closed',
      realised: '5',
      fees: '0.1',
      openedAt: new Date(t0),
      closedAt: new Date(t0 + 1_000),
    });
    const liquidatedId = await position(account.id, {
      instrumentId: PAXG,
      side: 'short',
      quantity: '0',
      entry: '2500',
      leverage: 5,
      margin: '0',
      liquidation: '2985.074626865672',
      status: 'liquidated',
      realised: '-500',
      openedAt: new Date(t0 - 1_000),
      closedAt: new Date(t0 + 500),
    });
    await setLast(BTC, '110');
    await setLast(ETH, '1950');

    const open = await api('GET', '/practice/futures/positions', token);
    expect(open.status).toBe(200);
    expect(open.body.nextCursor).toBeNull();
    const items = open.body.items as FuturesPosition[];
    expect(items.map((p) => p.id)).toEqual([longId, shortId]);
    expect(items[0]).toEqual({
      id: longId,
      accountId: account.id,
      venue: 'binance',
      instrumentId: BTC,
      side: 'long',
      quantity: '0.5',
      entryPrice: '100',
      leverage: 2,
      margin: '25',
      liquidationPrice: '50.251256281407',
      status: 'open',
      realisedPnl: '0',
      fees: '0.025',
      lastPrice: '110',
      unrealisedPnl: '5',
      openedAt: t0 + 3_000,
      closedAt: null,
    });
    // A short gains as the price falls.
    expect(items[1]).toMatchObject({ side: 'short', lastPrice: '1950', unrealisedPnl: '50' });

    const done = await api('GET', '/practice/futures/positions?status=done', token);
    expect(
      (done.body.items as FuturesPosition[]).map((p) => [
        p.id,
        p.status,
        p.lastPrice,
        p.unrealisedPnl,
        p.realisedPnl,
      ]),
    ).toEqual([
      [closedId, 'closed', null, null, '5'],
      [liquidatedId, 'liquidated', null, null, '-500'],
    ]);

    const first = await api('GET', '/practice/futures/positions?status=all&limit=3', token);
    expect((first.body.items as FuturesPosition[]).map((p) => p.id)).toEqual([longId, shortId, closedId]);
    const second = await api(
      'GET',
      `/practice/futures/positions?status=all&limit=3&cursor=${first.body.nextCursor}`,
      token,
    );
    expect(second.body).toMatchObject({ items: [{ id: liquidatedId }], nextCursor: null });

    // Equity: what is free and held, the margin in use and the open positions' result.
    const view = (await api('GET', '/practice/futures/account', token)).body as FuturesAccountView;
    expect(view).toMatchObject({
      available: '10000',
      reserved: '0',
      marginInUse: '525',
      unrealisedPnl: '55',
      equity: '10580',
    });

    // Nobody else's.
    const bobs = await api('GET', '/practice/futures/positions?status=all&limit=1000', bobToken);
    expect((bobs.body.items as FuturesPosition[]).some((p) => p.accountId === account.id)).toBe(false);

    // A futures fill is a futures fill: the spot positions and fills never count it.
    await brokerOrder(account.id, {
      side: 'buy',
      type: 'market',
      status: 'filled',
      leverage: 2,
      fill: { price: '100', at: new Date(t0 + 3_000) },
    });
    expect((await api('GET', '/practice/positions', token)).body).toEqual([]);
    expect((await api('GET', '/practice/fills', token)).body.items).toEqual([]);
    const fills = await api('GET', '/practice/futures/fills', token);
    expect(fills.body.items).toHaveLength(1);
    expect(fills.body.items[0]).toMatchObject({
      venue: 'binance',
      side: 'buy',
      price: '100',
      feeAsset: 'USDT',
    });
  });
});

describe('automatic futures trading', () => {
  const strategyOf = (userId: string, kind: 'spot' | 'futures' = 'futures') =>
    owner
      .selectFrom('trading.strategies')
      .selectAll()
      .where('user_id', '=', userId)
      .where('kind', '=', kind)
      .executeTakeFirst();

  it('starts off with the recommended futures rules, and saves the user’s own against the version read, audited', async () => {
    const { user, token } = await fresh();
    const first = await api('GET', '/practice/automatic/futures', token);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({
      kind: 'futures',
      enabled: false,
      rules: DEFAULT_FUTURES_AUTO_RULES,
      version: 0,
      pausedUntil: null,
      updatedAt: null,
      today: { orders: 0, result: '0', asset: 'USDT' },
      testnet: { enabled: false, available: false, unavailableReason: 'automatic_off' },
    });

    // Rules without directions or leverage get the recommended ones: longs and shorts, at 1×.
    const sent = { ...DEFAULT_AUTO_RULES, instrumentIds: [BTC, ETH], minScore: 80 };
    const saved = await api('PUT', '/practice/automatic/futures', token, { version: 0, rules: sent });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(saved.body).toMatchObject({
      kind: 'futures',
      enabled: false,
      version: 1,
      rules: { ...sent, directions: ['long', 'short'], leverage: 1 },
    });
    expect(await lastCommand()).toEqual({ type: 'strategy', user: user.id, kind: 'futures' });

    const shorts = { ...DEFAULT_FUTURES_AUTO_RULES, directions: ['short'], leverage: 3 };
    const again = await api('PUT', '/practice/automatic/futures', token, { version: 1, rules: shorts });
    expect(again.body).toMatchObject({ version: 2, rules: shorts });
    // Read before that change: refused.
    expect(
      (await api('PUT', '/practice/automatic/futures', token, { version: 1, rules: shorts })).status,
    ).toBe(409);
    for (const bad of [
      { ...shorts, venue: 'coinbase' },
      { ...shorts, instrumentIds: [BTC_CB] },
      { ...shorts, instrumentIds: [USDT_USD] },
      { ...shorts, leverage: 6 },
      { ...shorts, directions: [] },
      { ...shorts, margin: true },
    ]) {
      const r = await api('PUT', '/practice/automatic/futures', token, { version: 2, rules: bad });
      expect(r.status, JSON.stringify(bad)).toBe(400);
    }

    const row = await strategyOf(user.id);
    expect(row).toMatchObject({
      kind: 'futures',
      enabled: false,
      version: 2,
      rules: shorts,
      updated_by: user.id,
    });
    const entries = await audit(row!.id);
    expect(entries.map((a) => [a.action, a.actor_user_id, a.target_type])).toEqual([
      ['practice_auto.rules_changed', user.id, 'practice_strategy'],
      ['practice_auto.rules_changed', user.id, 'practice_strategy'],
    ]);
    expect(entries[1]!.details).toMatchObject({ kind: 'futures', version: 2, rules: shorts });

    // The spot strategy is another: untouched, and it still has no directions or leverage.
    expect(await strategyOf(user.id, 'spot')).toBeUndefined();
    const spot = await api('GET', '/practice/automatic', token);
    expect(spot.body).toMatchObject({ kind: 'spot', version: 0, enabled: false, rules: DEFAULT_AUTO_RULES });
    expect((await api('PUT', '/practice/automatic', token, { version: 0, rules: shorts })).status).toBe(400);
  });

  it('switches on with the rules confirmed, opening the futures account, and off; the stop cancels unfilled entries only', async () => {
    const { user, token } = await fresh('analyst');
    expect((await api('POST', '/practice/automatic/futures/on', token, { version: 1 })).status).toBe(409);
    const on = await api('POST', '/practice/automatic/futures/on', token, { version: 0 });
    expect(on.status).toBe(200);
    expect(on.body).toMatchObject({
      kind: 'futures',
      enabled: true,
      version: 1,
      rules: DEFAULT_FUTURES_AUTO_RULES,
      // Never copied to the test network.
      testnet: { enabled: false, available: false, unavailableReason: 'not_binance' },
    });
    expect(await lastCommand()).toEqual({ type: 'strategy', user: user.id, kind: 'futures' });
    const accounts = await owner
      .selectFrom('trading.accounts')
      .select(['id', 'venue_id', 'kind'])
      .where('user_id', '=', user.id)
      .execute();
    expect(accounts.map((a) => [a.venue_id, a.kind])).toEqual([['binance', 'futures']]);
    const accountId = accounts[0]!.id;

    const off = await api('POST', '/practice/automatic/futures/off', token);
    expect(off.body).toMatchObject({ enabled: false, version: 2 });
    expect(await lastCommand()).toEqual({ type: 'strategy', user: user.id, kind: 'futures' });
    const before = await redis.xlen(PRACTICE_COMMANDS_STREAM);
    expect((await api('POST', '/practice/automatic/futures/off', token)).body).toMatchObject({ version: 2 });
    expect(await redis.xlen(PRACTICE_COMMANDS_STREAM)).toBe(before);

    // A working automatic entry (a short), and an open position's automatic stop.
    const entry = await brokerOrder(accountId, {
      side: 'sell',
      type: 'limit',
      status: 'open',
      source: 'auto',
      limitPrice: '101',
      leverage: 1,
      setupId: randomUUID(),
    });
    await brokerOrder(accountId, {
      side: 'buy',
      type: 'stop',
      status: 'pending',
      source: 'auto',
      stopPrice: '105',
      reduceOnly: true,
      parentId: entry,
      ocoGroup: entry,
      setupId: randomUUID(),
    });
    const filled = await brokerOrder(accountId, {
      instrumentId: ETH,
      side: 'buy',
      type: 'limit',
      status: 'filled',
      source: 'auto',
      limitPrice: '2000',
      leverage: 1,
      setupId: randomUUID(),
    });
    await brokerOrder(accountId, {
      instrumentId: ETH,
      side: 'sell',
      type: 'stop',
      status: 'open',
      source: 'auto',
      stopPrice: '1900',
      reduceOnly: true,
      parentId: filled,
      ocoGroup: filled,
      setupId: randomUUID(),
    });
    const pending = await api('POST', '/practice/automatic/futures/stop', token);
    expect(pending.status).toBe(202);
    expect(pending.body).toMatchObject({ kind: 'futures', enabled: false, version: 3 });
    expect(await lastCommand()).toEqual({ type: 'stop_auto', user: user.id, kind: 'futures' });
    // The broker cancels the entry (and its pending stop); the open position's stop stays.
    await owner.updateTable('trading.orders').set({ status: 'cancelled' }).where('id', '=', entry).execute();
    expect((await api('POST', '/practice/automatic/futures/stop', token)).status).toBe(200);

    const row = await strategyOf(user.id);
    expect((await audit(row!.id)).map((a) => [a.action, a.details])).toEqual([
      ['practice_auto.switched_on', { kind: 'futures', version: 1, rules: DEFAULT_FUTURES_AUTO_RULES }],
      ['practice_auto.switched_off', { kind: 'futures', version: 2 }],
      ['practice_auto.stopped', { kind: 'futures', version: 3, liveOrders: 1 }],
      ['practice_auto.stopped', { kind: 'futures', version: 4, liveOrders: 0 }],
    ]);
    // The spot strategy was never made.
    expect(await strategyOf(user.id, 'spot')).toBeUndefined();
  });

  it('"Close all" has the broker close the automatic positions: 200 once it has, 202 while it has not', async () => {
    // Without automatic futures trading there is nothing to close, and the broker is not told.
    const none = await fresh();
    const n = await redis.xlen(PRACTICE_COMMANDS_STREAM);
    const nothing = await api('POST', '/practice/automatic/futures/close-all', none.token);
    expect(nothing.status).toBe(200);
    expect(nothing.body).toMatchObject({ kind: 'futures', version: 0 });
    expect(await redis.xlen(PRACTICE_COMMANDS_STREAM)).toBe(n);

    const { user, token } = await fresh();
    expect((await api('POST', '/practice/automatic/futures/on', token, { version: 0 })).status).toBe(200);
    const strategy = (await strategyOf(user.id))!;
    // Nothing automatic open: answered at once, though the broker is still told.
    const empty = await api('POST', '/practice/automatic/futures/close-all', token);
    expect(empty.status).toBe(200);
    expect(await lastCommand()).toEqual({ type: 'close_auto', user: user.id, kind: 'futures' });

    // An automatic long, open with its stop and target (as the broker left it).
    const accountId = (await futuresAccount(token)).id;
    const openedAt = new Date(h.clock.now - 60_000);
    const entry = await brokerOrder(accountId, {
      side: 'buy',
      type: 'limit',
      status: 'filled',
      source: 'auto',
      limitPrice: '100',
      leverage: 1,
      setupId: randomUUID(),
      fill: { price: '100', at: openedAt },
    });
    const legs = [
      await brokerOrder(accountId, {
        side: 'sell',
        type: 'stop',
        status: 'open',
        source: 'auto',
        stopPrice: '95',
        reduceOnly: true,
        parentId: entry,
        ocoGroup: entry,
      }),
      await brokerOrder(accountId, {
        side: 'sell',
        type: 'target',
        status: 'open',
        source: 'auto',
        limitPrice: '110',
        reduceOnly: true,
        parentId: entry,
        ocoGroup: entry,
      }),
    ];
    const positionId = await position(accountId, {
      side: 'long',
      quantity: '0.5',
      entry: '100',
      leverage: 1,
      margin: '50',
      openedAt,
    });

    // The broker does not take it up: 202, with the strategy as it is.
    const waiting = await api('POST', '/practice/automatic/futures/close-all', token);
    expect(waiting.status).toBe(202);
    expect(waiting.body).toMatchObject({ kind: 'futures', enabled: true, version: 1 });

    // The broker journals the close (its audit entry), the position not closed yet: 200.
    const journalled = new Promise<void>((resolve) =>
      setTimeout(() => {
        void owner
          .insertInto('app.audit_log')
          .values({
            actor_type: 'system',
            actor_user_id: null,
            action: 'practice_auto.closed_all',
            target_type: 'practice_strategy',
            target_id: strategy.id,
            ip: null,
            user_agent: null,
            details: { userId: user.id, closed: 1 },
          })
          .execute()
          .then(() => resolve());
      }, 500),
    );
    const settled = await api('POST', '/practice/automatic/futures/close-all', token);
    await journalled;
    expect(settled.status).toBe(200);

    // The broker closes the position and cancels its stop and target: 200 as well.
    const closing = new Promise<void>((resolve) =>
      setTimeout(() => {
        void (async () => {
          await owner
            .updateTable('trading.orders')
            .set({ status: 'cancelled' })
            .where('id', 'in', legs)
            .execute();
          await owner
            .updateTable('trading.positions')
            .set({ status: 'closed', quantity: '0', margin: '0', closed_at: new Date() })
            .where('id', '=', positionId)
            .execute();
          resolve();
        })();
      }, 500),
    );
    const closed = await api('POST', '/practice/automatic/futures/close-all', token);
    await closing;
    expect(closed.status).toBe(200);

    const requests = (await audit(strategy.id)).filter(
      (a) => a.action === 'practice_auto.close_all_requested',
    );
    expect(requests.map((a) => [a.actor_user_id, a.details])).toEqual([
      [user.id, { kind: 'futures', version: 1, openPositions: 0, liveOrders: 0 }],
      [user.id, { kind: 'futures', version: 1, openPositions: 1, liveOrders: 2 }],
      [user.id, { kind: 'futures', version: 1, openPositions: 1, liveOrders: 2 }],
      [user.id, { kind: 'futures', version: 1, openPositions: 1, liveOrders: 2 }],
    ]);
  });

  it('shows the futures decision log with each side, apart from the spot one, and only the user’s own', async () => {
    const { user, token } = await fresh();
    await api('PUT', '/practice/automatic', token, { version: 0, rules: DEFAULT_AUTO_RULES });
    await api('PUT', '/practice/automatic/futures', token, { version: 0, rules: DEFAULT_FUTURES_AUTO_RULES });
    const spot = (await strategyOf(user.id, 'spot'))!;
    const futures = (await strategyOf(user.id))!;
    const accountId = (await futuresAccount(token)).id;
    const setupId = randomUUID();
    const entry = await brokerOrder(accountId, {
      side: 'sell',
      type: 'limit',
      status: 'open',
      source: 'auto',
      quantity: '0.3',
      limitPrice: '101',
      leverage: 1,
      setupId,
    });
    for (const leg of [
      { type: 'stop' as const, stopPrice: '104' },
      { type: 'target' as const, limitPrice: '95' },
    ])
      await brokerOrder(accountId, {
        side: 'buy',
        status: 'pending',
        source: 'auto',
        quantity: '0.3',
        reduceOnly: true,
        parentId: entry,
        ocoGroup: entry,
        setupId,
        ...leg,
      });
    const decision = (strategyId: string, minute: number, extra: Record<string, unknown>) => ({
      id: randomUUID(),
      strategy_id: strategyId,
      user_id: user.id,
      setup_id: randomUUID(),
      run_id: randomUUID(),
      instrument_id: BTC,
      pattern: 'htf_order_block',
      outcome: 'skipped' as const,
      reason: 'score',
      order_id: null,
      strategy_version: 1,
      decided_at: new Date(Date.UTC(2026, 10, 26, 9, minute)),
      ...extra,
    });
    await owner
      .insertInto('trading.auto_decisions')
      .values([
        decision(futures.id, 1, { direction: 'long', reason: 'direction' }),
        decision(futures.id, 2, {
          setup_id: setupId,
          outcome: 'placed',
          reason: null,
          order_id: entry,
          direction: 'short',
        }),
        decision(spot.id, 3, {}),
      ])
      .execute();

    const page = await api('GET', '/practice/automatic/futures/decisions?limit=10', token);
    expect(page.status).toBe(200);
    expect(page.body.nextCursor).toBeNull();
    expect(
      page.body.items.map((d: Record<string, unknown>) => [
        d['kind'],
        d['direction'],
        d['outcome'],
        d['reason'],
      ]),
    ).toEqual([
      ['futures', 'short', 'placed', null],
      ['futures', 'long', 'skipped', 'direction'],
    ]);
    expect(page.body.items[0]).toMatchObject({
      setupId,
      orderId: entry,
      order: { quantity: '0.3', limitPrice: '101', stop: '104', target: '95' },
      testnet: null,
    });
    const spotPage = await api('GET', '/practice/automatic/decisions', token);
    expect(
      spotPage.body.items.map((d: Record<string, unknown>) => [d['kind'], d['direction'], d['reason']]),
    ).toEqual([['spot', null, 'score']]);
    expect((await api('GET', '/practice/automatic/futures/decisions', bobToken)).body).toEqual({
      items: [],
      nextCursor: null,
    });
  });
});

describe('the spot screens see nothing of the futures account', () => {
  it('leaves /practice/account, the spot orders, fills and automatic trading as they were', async () => {
    const { user, token } = await fresh();
    const futures = await futuresAccount(token);
    const placed = await api(
      'POST',
      '/practice/futures/orders',
      token,
      order({
        side: 'long',
        type: 'limit',
        quantity: '0.1',
        limitPrice: '90',
        leverage: 2,
        stop: '85',
        target: '99',
      }),
    );
    expect(placed.status).toBe(201);
    const auto = await api('PUT', '/practice/automatic/futures', token, {
      version: 0,
      rules: DEFAULT_FUTURES_AUTO_RULES,
    });
    expect(auto.status).toBe(200);

    const accounts = (await api('GET', '/practice/account', token)).body.accounts as PracticeAccount[];
    expect(accounts.map((a) => a.kind)).toEqual(['spot', 'spot', 'spot']);
    expect(accounts.some((a) => a.id === futures.id)).toBe(false);
    expect((await api('GET', '/practice/orders?limit=1000', token)).body.items).toEqual([]);
    expect((await api('GET', '/practice/fills', token)).body.items).toEqual([]);
    expect((await api('GET', `/practice/orders/${placed.body.id}`, token)).status).toBe(404);

    const strategy = (await api('GET', '/practice/automatic', token)).body as PracticeStrategy;
    expect(strategy).toMatchObject({ kind: 'spot', enabled: false, version: 0, rules: DEFAULT_AUTO_RULES });
    expect((await api('GET', '/practice/automatic/decisions', token)).body.items).toEqual([]);
    // The spot switch and stop find no spot strategy: nothing changes, and the broker is not told.
    const n = await redis.xlen(PRACTICE_COMMANDS_STREAM);
    expect((await api('POST', '/practice/automatic/off', token)).body).toMatchObject({
      kind: 'spot',
      version: 0,
    });
    expect((await api('POST', '/practice/automatic/stop', token)).status).toBe(200);
    expect(await redis.xlen(PRACTICE_COMMANDS_STREAM)).toBe(n);
    const rows = await owner
      .selectFrom('trading.strategies')
      .select(['kind', 'version'])
      .where('user_id', '=', user.id)
      .execute();
    expect(rows).toEqual([{ kind: 'futures', version: 1 }]);
  });
});

describe('the futures settings (admin)', () => {
  it('reads the defaults, saves a change that opens new futures accounts with it, and keeps it when a change leaves it out', async () => {
    const stored = await owner
      .selectFrom('app.settings')
      .select('value')
      .where('key', '=', 'practice')
      .executeTakeFirst();
    const futures: FuturesSettings = {
      fees: { maker: '0.0001', taker: '0.0004' },
      startingBalance: '5000',
      maintenanceMarginRate: '0.01',
    };
    try {
      const before = await api('GET', '/admin/settings/practice', adminToken);
      expect(before.status).toBe(200);
      expect(before.body.futures).toEqual(DEFAULT_FUTURES_SETTINGS);

      const put = await api('PUT', '/admin/settings/practice', adminToken, {
        ...DEFAULT_PRACTICE_SETTINGS,
        futures,
      });
      expect(put.status).toBe(200);
      expect(put.body).toEqual({ ...DEFAULT_PRACTICE_SETTINGS, futures });
      expect((await api('GET', '/admin/settings/practice', adminToken)).body).toEqual({
        ...DEFAULT_PRACTICE_SETTINGS,
        futures,
      });
      const entry = (await audit('practice')).at(-1);
      expect(entry).toMatchObject({ action: 'settings.updated', target_type: 'setting' });
      expect(entry!.details).toMatchObject({ after: { ...DEFAULT_PRACTICE_SETTINGS, futures } });

      const { token } = await fresh();
      const view = (await api('GET', '/practice/futures/account', token)).body as FuturesAccountView;
      expect(view.account.startingBalances).toEqual({ USDT: '5000' });
      expect(view).toMatchObject({ available: '5000', equity: '5000', settings: futures });

      // A change without the futures part keeps it.
      const kept = await api('PUT', '/admin/settings/practice', adminToken, DEFAULT_PRACTICE_SETTINGS);
      expect(kept.body.futures).toEqual(futures);
      for (const bad of [
        { ...futures, maintenanceMarginRate: '0.5' },
        { ...futures, startingBalance: '0' },
        { ...futures, funding: '0.01' },
      ]) {
        const r = await api('PUT', '/admin/settings/practice', adminToken, {
          ...DEFAULT_PRACTICE_SETTINGS,
          futures: bad,
        });
        expect(r.status, JSON.stringify(bad)).toBe(400);
      }
      // Only admins.
      expect((await api('GET', '/admin/settings/practice', aliceToken)).status).toBe(403);
    } finally {
      // As it was before: the spot tests read these settings too.
      if (stored)
        await owner
          .updateTable('app.settings')
          .set({ value: stored.value })
          .where('key', '=', 'practice')
          .execute();
      else await owner.deleteFrom('app.settings').where('key', '=', 'practice').execute();
    }
  });
});

describe('the audit trail', () => {
  it('records every futures action, and the hash chain verifies', async () => {
    const actions = await owner
      .selectFrom('app.audit_log')
      .select('action')
      .distinct()
      .where('action', 'like', 'practice%')
      .where('chain_seq', '>', auditFrom)
      .execute();
    expect(actions.map((a) => a.action).sort()).toEqual([
      'practice_account.reset_requested',
      'practice_auto.close_all_requested',
      // Written here in the broker's stead.
      'practice_auto.closed_all',
      'practice_auto.rules_changed',
      'practice_auto.stopped',
      'practice_auto.switched_off',
      'practice_auto.switched_on',
      'practice_order.cancel_requested',
      'practice_order.placed',
      'practice_order.refused',
    ]);
    const verify = await api('GET', '/admin/audit/verify', adminToken);
    expect(verify.status).toBe(200);
    expect(verify.body).toMatchObject({ ok: true, firstBrokenSeq: null });
  });
});
