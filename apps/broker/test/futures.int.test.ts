import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import {
  ANALYSIS_EVENTS_STREAM,
  DEFAULT_FUTURES_AUTO_RULES,
  DEFAULT_FUTURES_SETTINGS,
  DEFAULT_PRACTICE_SETTINGS,
  PRACTICE_EVENTS_STREAM,
  SETUP_DISCLAIMER,
  tradesStream,
} from '@cip/contracts';
import { PRACTICE_COMMANDS_STREAM } from '@cip/contracts/practice-commands';
import { createDb } from '@cip/db';
import { dec, liquidationPrice } from '@cip/domain';
import { createLogger } from '@cip/observability';
import { type JournalEntry, type JournalInput, replayJournal } from '@cip/paper-engine';
import { Broker, fillId, nameId } from '../src/broker.ts';
import { BrokerStore } from '../src/store.ts';

/**
 * Simulated futures in the broker (Phase 18, ADR 029): futures orders taken up from commands,
 * positions stored, liquidations, automatic shorts and "Close all", and replays of it all.
 */
const BTC = '019a6f00-0000-7000-8000-000000000001';
const owner = createDb({ connectionString: inject('dbOwnerUrl'), max: 2 });
const brokerDb = createDb({ connectionString: inject('dbRoleUrls').svc_broker, max: 4 });
const redis = new Redis(inject('redisUrl'));
const reader = new Redis(inject('redisUrl'));
const log = createLogger({ service: 'broker', instance: 'test', level: 'silent' });
const userId = randomUUID();
const futuresId = randomUUID();
const strategyId = randomUUID();
const broker = new Broker({
  db: brokerDb,
  redis,
  reader,
  log,
  instance: 'futures-a',
  blockMs: 100,
  refreshMs: 500,
});

async function feeds() {
  await redis.set(
    'feed:status:binance',
    JSON.stringify({
      ts: Date.now(),
      instance: 'test',
      feeds: ['trades', 'depth'].map((stream) => ({
        instrumentId: BTC,
        stream,
        state: 'connected',
        lastMessageAt: Date.now(),
      })),
    }),
  );
}

async function book(bids: [string, string][], asks: [string, string][]) {
  await redis.set(
    `book:${BTC}`,
    JSON.stringify({ instrumentId: BTC, ts: Date.now(), bids, asks, coverageBps: 50 }),
  );
}

/** Stores a futures order as the api would (status `new`), and sends the command. */
async function place(o: {
  side: 'buy' | 'sell';
  quantity: string;
  leverage?: number;
  reduceOnly?: boolean;
  type?: 'market' | 'limit';
  limitPrice?: string;
}): Promise<string> {
  const id = randomUUID();
  await owner
    .insertInto('trading.orders')
    .values({
      id,
      account_id: futuresId,
      instrument_id: BTC,
      client_order_id: id,
      side: o.side,
      type: o.type ?? 'market',
      quantity: o.quantity,
      limit_price: o.limitPrice ?? null,
      stop_price: null,
      status: 'new',
      refusal_reason: null,
      parent_id: null,
      oco_group: null,
      source: 'manual',
      setup_id: null,
      reset_epoch: 0,
      reduce_only: o.reduceOnly ?? false,
      leverage: o.reduceOnly ? null : (o.leverage ?? 1),
    })
    .execute();
  await redis.xadd(PRACTICE_COMMANDS_STREAM, '*', 'type', 'place', 'orderId', id, 'user', userId);
  return id;
}

const order = (id: string) =>
  owner.selectFrom('trading.orders').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
async function settled(id: string) {
  await expect
    .poll(async () => ['filled', 'cancelled', 'refused', 'open'].includes((await order(id)).status), {
      timeout: 15_000,
      interval: 100,
    })
    .toBe(true);
  return order(id);
}
const positions = () =>
  owner
    .selectFrom('trading.positions')
    .selectAll()
    .where('account_id', '=', futuresId)
    .orderBy('opened_at')
    .execute();
async function free(): Promise<string> {
  const r = await owner
    .selectFrom('trading.ledger as l')
    .innerJoin('trading.accounts as a', (j) =>
      j.onRef('a.id', '=', 'l.account_id').onRef('a.reset_epoch', '=', 'l.reset_epoch'),
    )
    .select(sql<string>`coalesce(sum(l.amount), 0)::text`.as('total'))
    .where('l.account_id', '=', futuresId)
    .executeTakeFirstOrThrow();
  return dec(r.total).toString();
}
async function tradeAt(price: string, qty = '10') {
  await redis.xadd(
    tradesStream(BTC),
    '*',
    'id',
    randomUUID(),
    'ts',
    String(Date.now()),
    'price',
    price,
    'qty',
    qty,
    'side',
    'sell',
  );
}
const events = async (type: string) =>
  (await redis.xrange(PRACTICE_EVENTS_STREAM, '-', '+'))
    .filter(([, f]) => f[1] === type && f[3] === userId)
    .map(([, f]) => JSON.parse(f[5]!) as Record<string, unknown>);

async function until(check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('timed out waiting');
}

beforeAll(async () => {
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
  await owner
    .insertInto('trading.accounts')
    .values({
      id: futuresId,
      user_id: userId,
      venue_id: 'binance',
      kind: 'futures',
      starting_balances: { USDT: '10000' },
    })
    .execute();
  await owner
    .insertInto('trading.ledger')
    .values({
      account_id: futuresId,
      reset_epoch: 0,
      asset: 'USDT',
      amount: '10000',
      reason: 'start',
      order_id: null,
      fill_id: null,
    })
    .execute();
  await feeds();
  await book([['99.90', '5']], [['100.00', '5']]);
  await broker.start();
  await until(() => broker.active);
});

afterAll(async () => {
  await broker.stop();
  reader.disconnect();
  redis.disconnect();
  await brokerDb.destroy();
  await owner.destroy();
});

describe('simulated futures in the broker (ADR 029, Phase 18)', () => {
  it('takes up a long at market: its margin held, its position stored and sent to the owner (18.1, 18.2)', async () => {
    const id = await place({ side: 'buy', quantity: '1', leverage: 2 });
    const o = await settled(id);
    expect(o).toMatchObject({ status: 'filled', reduce_only: false, leverage: 2 });
    const [p] = await positions();
    expect(p).toMatchObject({ side: 'long', leverage: 2, status: 'open' });
    expect(dec(p!.quantity).toString()).toBe('1');
    expect(dec(p!.entry_price).toString()).toBe('100');
    expect(dec(p!.margin).toString()).toBe('50');
    expect(dec(p!.liquidation_price).toString()).toBe(
      liquidationPrice('long', '100', 2, DEFAULT_FUTURES_SETTINGS.maintenanceMarginRate),
    );
    // 10000 − 50 margin − 0.05 taker fee (0.05 % of 100).
    expect(await free()).toBe('9949.95');
    await until(async () => (await events('practice.position')).length > 0);
    expect((await events('practice.position')).at(-1)).toMatchObject({
      position: { side: 'long', status: 'open' },
    });
  });

  it('closes it with a reduce-only order: the margin comes back with the result (18.1)', async () => {
    const id = await place({ side: 'sell', quantity: '1', reduceOnly: true });
    expect(await settled(id)).toMatchObject({ status: 'filled', reduce_only: true });
    const p = (await positions()).at(-1)!;
    expect(p.status).toBe('closed');
    expect(dec(p.realised).toString()).toBe('-0.1');
    // + 50 margin − 0.1 result − 0.04995 fee
    expect(await free()).toBe('9999.80005');
    const reasons = await owner
      .selectFrom('trading.ledger')
      .select('reason')
      .where('order_id', '=', id)
      .orderBy('id')
      .execute();
    expect(reasons.map((r) => r.reason)).toEqual(['margin', 'realised', 'fee']);
  });

  it('liquidates a 5× long when a trade reaches its liquidation price: the engine’s order, the loss capped, audited (18.3)', async () => {
    const before = await free();
    const id = await place({ side: 'buy', quantity: '1', leverage: 5 });
    await settled(id);
    const open = (await positions()).at(-1)!;
    expect(dec(open.liquidation_price).toString()).toBe('80.402010050251');
    await book([['70.00', '5']], [['71.00', '5']]);
    await tradeAt('70.00');
    await until(async () => (await positions()).at(-1)!.status === 'liquidated');
    const liquidation = await owner
      .selectFrom('trading.orders')
      .selectAll()
      .where('account_id', '=', futuresId)
      .where('source', '=', 'liquidation')
      .executeTakeFirstOrThrow();
    expect(liquidation).toMatchObject({ type: 'market', side: 'sell', status: 'filled', reduce_only: true });
    const fill = await owner
      .selectFrom('trading.fills')
      .selectAll()
      .where('order_id', '=', liquidation.id)
      .executeTakeFirstOrThrow();
    expect(fill.flags).toContain('liquidation');
    // It lost its 20 margin and its 0.05 opening fee, and nothing more.
    expect(
      dec(before)
        .minus(await free())
        .toString(),
    ).toBe('20.05');
    const audit = await owner
      .selectFrom('app.audit_log')
      .select(['action', 'details'])
      .where('action', '=', 'practice_position.liquidated')
      .where('target_id', '=', futuresId)
      .execute();
    expect(audit).toHaveLength(1);
    await book([['99.90', '5']], [['100.00', '5']]);
  });

  it('automatic futures trading opens a short on a bearish setup, and "Close all" closes it at market (18.4, 18.6)', async () => {
    await owner
      .insertInto('trading.strategies')
      .values({
        id: strategyId,
        user_id: userId,
        kind: 'futures',
        enabled: true,
        rules: { ...DEFAULT_FUTURES_AUTO_RULES, leverage: 2 },
        version: 1,
        updated_by: userId,
      })
      .execute();
    await redis.xadd(PRACTICE_COMMANDS_STREAM, '*', 'type', 'strategy', 'user', userId, 'kind', 'futures');
    const setupId = randomUUID();
    const now = Date.now();
    await redis.xadd(
      ANALYSIS_EVENTS_STREAM,
      '*',
      'type',
      'setup',
      'data',
      JSON.stringify({
        id: setupId,
        instrumentId: BTC,
        runId: randomUUID(),
        pattern: 'htf_order_block',
        variant: null,
        direction: 'bearish',
        contextTf: '1h',
        setupTf: '15m',
        state: 'confirmed',
        resolution: null,
        displayLabel: 'Confirmed',
        levels: { entry: '101.00', invalidation: '103.00', target1: '95.00', target2: null, rr: 3 },
        score: 80,
        mandatoryPassed: true,
        qualityFlags: [],
        flags: [],
        createdAt: now - 3_600_000,
        updatedAt: now,
        resolvedAt: null,
        disclaimer: SETUP_DISCLAIMER,
        transition: {
          from: 'triggered',
          to: 'confirmed',
          reason: 'test',
          candleTime: now - 900_000,
          decidedAt: now - 1_000,
          processedAt: now,
          late: false,
          evidence: {},
        },
      }),
    );
    const entryId = nameId(`practice-auto:${strategyId}:${setupId}`);
    await until(
      async () =>
        (await owner.selectFrom('trading.orders').select('id').where('id', '=', entryId).execute()).length ===
        1,
    );
    const legs = await owner
      .selectFrom('trading.orders')
      .selectAll()
      .where('parent_id', '=', entryId)
      .orderBy('type')
      .execute();
    expect(await order(entryId)).toMatchObject({
      side: 'sell',
      type: 'limit',
      source: 'auto',
      reduce_only: false,
      leverage: 2,
    });
    expect(legs.map((l) => [l.type, l.side, l.reduce_only])).toEqual([
      ['stop', 'buy', true],
      ['target', 'buy', true],
    ]);
    const decision = await owner
      .selectFrom('trading.auto_decisions')
      .selectAll()
      .where('setup_id', '=', setupId)
      .executeTakeFirstOrThrow();
    expect(decision).toMatchObject({ outcome: 'placed', direction: 'short', strategy_id: strategyId });
    // A trade above 101 fills the short's entry.
    await tradeAt('101.50');
    await until(async () => (await order(entryId)).status === 'filled');
    expect((await positions()).at(-1)).toMatchObject({ side: 'short', status: 'open', leverage: 2 });
    await redis.xadd(PRACTICE_COMMANDS_STREAM, '*', 'type', 'close_auto', 'user', userId, 'kind', 'futures');
    await until(async () => (await positions()).at(-1)!.status === 'closed');
    const close = await owner
      .selectFrom('trading.orders')
      .selectAll()
      .where('account_id', '=', futuresId)
      .where('source', '=', 'auto')
      .where('type', '=', 'market')
      .executeTakeFirstOrThrow();
    expect(close).toMatchObject({ side: 'buy', reduce_only: true, status: 'filled' });
    for (const l of legs) expect((await order(l.id)).status).toBe('cancelled');
    await until(async () => (await events('practice.automatic')).some((e) => e['event'] === 'closed'));
    const audit = await owner
      .selectFrom('app.audit_log')
      .select('action')
      .where('action', '=', 'practice_auto.closed_all')
      .execute();
    expect(audit.length).toBeGreaterThanOrEqual(1);
  });

  it('replays its journal, futures included, with the same fills and decisions (18.2, 18.4)', async () => {
    const rows = await owner
      .selectFrom('trading.journal')
      .select(['kind', 'input', 'fills', 'decisions'])
      .orderBy('seq')
      .execute();
    const instruments = await new BrokerStore(brokerDb).instruments();
    const rules = new Map(instruments.filter((i) => i.role === 'monitored').map((i) => [i.instrumentId, i]));
    const opts = {
      rules: (id: string) => rules.get(id),
      fees: (venue: string) =>
        DEFAULT_PRACTICE_SETTINGS.fees[venue as 'binance'] ?? { maker: '0', taker: '0' },
      fillId,
      nameId,
    };
    const runs: JournalEntry[][] = [];
    for (const r of rows) {
      const entry = { input: r.input as unknown as JournalInput, fills: r.fills, decisions: r.decisions };
      if (r.kind === 'load') runs.push([entry]);
      else runs.at(-1)?.push(entry);
    }
    const mine = runs.at(-1)!;
    expect(mine[0]!.input.config?.futures).toEqual({
      fees: DEFAULT_FUTURES_SETTINGS.fees,
      maintenanceMarginRate: DEFAULT_FUTURES_SETTINGS.maintenanceMarginRate,
    });
    expect(mine.some((e) => e.input.kind === 'close_all')).toBe(true);
    expect(mine.some((e) => e.fills.some((l) => l.includes('liquidation')))).toBe(true);
    for (const run of runs) expect(replayJournal(run, opts)).toMatchObject({ mismatchAt: null });
  });
});
