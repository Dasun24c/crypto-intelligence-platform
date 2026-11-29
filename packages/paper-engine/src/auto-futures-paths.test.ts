import { describe, expect, it } from 'vitest';
import { DEFAULT_FUTURES_AUTO_RULES } from '@cip/contracts';
import {
  type AutoContext,
  type AutoSetup,
  type AutoStrategy,
  type AutoTrade,
  AutoTrader,
  futuresLevels,
  realizedTrade,
} from './auto.js';
import { PaperEngine } from './engine.js';
import { applyInput, replayJournal } from './replay.js';
import type { Book, EngineOptions, InstrumentRules } from './types.js';

/** The automatic futures decider's less common paths (ADR 029): each skip, and "Close all"'s edges. */
const BTC: InstrumentRules = {
  instrumentId: 'btc',
  venue: 'binance',
  base: 'BTC',
  quote: 'USDT',
  priceTick: '0.01',
  qtyStep: '0.00001',
  minNotional: '5',
};
const ETH: InstrumentRules = { ...BTC, instrumentId: 'eth', base: 'ETH' };
const CB: InstrumentRules = { ...BTC, instrumentId: 'cb', venue: 'coinbase', quote: 'USD' };
const BIG: InstrumentRules = { ...BTC, instrumentId: 'big', minNotional: '100000' };
const RULES: Record<string, InstrumentRules> = { btc: BTC, eth: ETH, cb: CB, big: BIG };
const OPTS: EngineOptions = {
  rules: (id) => RULES[id],
  fees: () => ({ maker: '0.001', taker: '0.001' }),
  fillId: (orderId, n) => `${orderId}#${n}`,
  nameId: (name) => name,
};
const T0 = Date.UTC(2026, 10, 26, 10, 0);
const book = (instrumentId = 'btc'): Book => ({
  instrumentId,
  ts: T0,
  bids: [['94.80', '1000']],
  asks: [['101.00', '1000']],
});

function desk(available = '10000', kind: 'futures' | 'spot' = 'futures') {
  const engine = new PaperEngine(OPTS);
  engine.load([
    {
      id: 'fut',
      ...(kind === 'futures' ? { kind } : {}),
      venue: 'binance',
      epoch: 0,
      available: { USDT: available },
      starting: { USDT: '10000' },
    },
  ]);
  return { engine, trader: new AutoTrader(engine, { nameId: (n) => n }) };
}
const strategy = (over: Partial<AutoStrategy> = {}): AutoStrategy => ({
  id: 'fst',
  userId: 'u1',
  kind: 'futures',
  accountId: 'fut',
  enabled: true,
  rules: { ...DEFAULT_FUTURES_AUTO_RULES },
  version: 1,
  pausedUntil: null,
  ...over,
});
const setup = (over: Partial<AutoSetup> = {}): AutoSetup => ({
  id: 's1',
  runId: 'r',
  instrumentId: 'btc',
  pattern: 'htf_order_block',
  direction: 'bullish',
  to: 'confirmed',
  resolution: null,
  entry: '100.00',
  invalidation: '95.00',
  target1: '115.00',
  score: 80,
  mandatoryPassed: true,
  qualityFlags: [],
  flags: [],
  decidedAt: T0,
  processedAt: T0,
  ...over,
});
const ctx = (over: Partial<AutoContext> = {}): AutoContext => ({
  now: T0 + 1_000,
  health: 'ok',
  book: book(),
  lastTrade: '1-0',
  underlyingClosed: false,
  ...over,
});
const reasonFor = (
  st: Partial<AutoStrategy>,
  s: Partial<AutoSetup>,
  c: Partial<AutoContext> = {},
  available?: string,
) => {
  const { trader } = desk(available);
  trader.setStrategy(strategy(st), false, T0);
  const d = trader.setup(setup(s), ctx(c)).decisions[0];
  return d ? `${d.outcome}:${d.reason ?? ''}` : 'none';
};

describe('automatic futures trading: every skip, in its order (ADR 029)', () => {
  it('names the first check that fails', () => {
    expect(reasonFor({ pausedUntil: T0 + 3_600_000 }, {})).toBe('skipped:paused');
    expect(reasonFor({}, { instrumentId: 'cb' })).toBe('skipped:pair');
    expect(reasonFor({ rules: { ...DEFAULT_FUTURES_AUTO_RULES, instrumentIds: ['eth'] } }, {})).toBe(
      'skipped:pair',
    );
    expect(reasonFor({ rules: { ...DEFAULT_FUTURES_AUTO_RULES, patterns: ['eq_near_poi'] } }, {})).toBe(
      'skipped:pattern',
    );
    expect(reasonFor({ rules: { ...DEFAULT_FUTURES_AUTO_RULES, directions: ['short'] } }, {})).toBe(
      'skipped:direction',
    );
    expect(reasonFor({}, { flags: ['warmup'] })).toBe('skipped:not_live');
    expect(reasonFor({}, { flags: ['late_detection'] })).toBe('skipped:not_live');
    expect(reasonFor({}, { mandatoryPassed: false })).toBe('skipped:not_live');
    expect(reasonFor({}, { processedAt: T0 - 600_000 })).toBe('skipped:not_live');
    expect(reasonFor({}, { qualityFlags: ['data_gap'] })).toBe('skipped:data_gap');
    expect(reasonFor({}, { score: 10 })).toBe('skipped:score');
    expect(reasonFor({}, { target1: null })).toBe('skipped:reward');
    expect(reasonFor({}, { target1: '101.00' })).toBe('skipped:reward');
    expect(reasonFor({ accountId: null }, {})).toBe('skipped:balance');
    expect(reasonFor({}, { instrumentId: 'big' }, { book: book('big') })).toBe('skipped:size');
    expect(reasonFor({}, {}, {}, '0')).toBe('skipped:balance');
    expect(reasonFor({}, {}, {}, '1')).toBe('skipped:balance');
    expect(reasonFor({ rules: { ...DEFAULT_FUTURES_AUTO_RULES, sizing: 'risk', riskPct: 1 } }, {})).toBe(
      'placed:',
    );
  });

  it('skips a spot account, counts the day, and keeps to the open-trade limit', () => {
    const spotAccount = desk('10000', 'spot');
    spotAccount.trader.setStrategy(strategy(), false, T0);
    expect(spotAccount.trader.setup(setup(), ctx()).decisions[0]).toMatchObject({ reason: 'balance' });
    const { trader } = desk();
    trader.setStrategy(
      strategy({ rules: { ...DEFAULT_FUTURES_AUTO_RULES, maxOpenTrades: 1, maxOrdersPerDay: 1 } }),
      false,
      T0,
    );
    expect(trader.setup(setup(), ctx()).decisions[0]).toMatchObject({ outcome: 'placed' });
    expect(
      trader.setup(setup({ id: 's2', instrumentId: 'eth' }), ctx({ book: book('eth') })).decisions[0],
    ).toMatchObject({
      reason: 'open_limit',
    });
    const busy = desk();
    busy.trader.setStrategy(
      strategy({ rules: { ...DEFAULT_FUTURES_AUTO_RULES, maxOrdersPerDay: 1 } }),
      false,
      T0,
    );
    busy.trader.setup(setup(), ctx());
    expect(
      busy.trader.setup(setup({ id: 's3', instrumentId: 'eth' }), ctx({ book: book('eth') })).decisions[0],
    ).toMatchObject({
      reason: 'daily_orders',
    });
  });

  it('records the engine’s refusal: a manual short already open on the pair', () => {
    const { engine, trader } = desk();
    engine.place(
      {
        id: 'm1',
        accountId: 'fut',
        instrumentId: 'btc',
        side: 'sell',
        type: 'market',
        quantity: '1',
        limitPrice: null,
        underlyingClosed: false,
        stop: null,
        target: null,
        ocoGroup: null,
        leverage: 1,
      },
      { now: T0, health: 'ok', book: book(), lastTrade: '1-0' },
    );
    trader.setStrategy(strategy(), false, T0);
    expect(trader.setup(setup(), ctx()).decisions[0]).toMatchObject({
      outcome: 'refused',
      reason: 'side',
      direction: 'long',
    });
  });

  it('"Close all" leaves spot strategies alone, cancels unfilled entries, and needs a market', () => {
    const { trader, engine } = desk();
    expect(trader.closeAll('nobody', {}, T0).closed).toBeUndefined();
    trader.setStrategy(strategy({ kind: undefined }), false, T0);
    expect(trader.closeAll('fst', {}, T0).closed).toBeUndefined();
    trader.setStrategy(strategy(), false, T0);
    const placed = trader.setup(setup(), ctx());
    const r = trader.closeAll('fst', {}, T0 + 2_000);
    // The entry had not filled: it is cancelled, and there was nothing to close.
    expect(r.closed).toEqual({ strategyId: 'fst', userId: 'u1', closed: 0 });
    expect(engine.isLive(placed.orders[0]!.id)).toBe(false);
    // An entry that filled at once (a long at 101 takes the ask), with no market to close it against.
    trader.setup(setup({ id: 's9', entry: '101.00', invalidation: '96.00', target1: '120.00' }), ctx());
    expect(engine.position('fut', 'btc')).toBeDefined();
    expect(trader.closeAll('fst', {}, T0 + 3_000).closed).toEqual({
      strategyId: 'fst',
      userId: 'u1',
      closed: 0,
    });
    expect(engine.position('fut', 'btc')).toBeDefined();
  });

  it('works out a short with nothing sold, and refuses incomplete long levels', () => {
    const t: AutoTrade = {
      strategyId: 'fst',
      setupId: 's',
      runId: 'r',
      pattern: 'htf_order_block',
      accountId: 'fut',
      instrumentId: 'btc',
      buyId: 'b',
      stopId: 'st',
      targetId: 'tg',
      direction: 'short',
      sold: '0',
      proceeds: '0',
      sellFees: '0',
      bought: '0',
      cost: '0',
      buyFees: '0',
    };
    expect(realizedTrade(t).toString()).toBe('0');
    expect(futuresLevels(setup({ entry: null }), BTC, 'long')).toBeNull();
    expect(futuresLevels(setup({ entry: null, direction: 'bearish' }), BTC, 'short')).toBeNull();
  });

  it('replays leave setups, strategies and "Close all" alone without a trader', () => {
    const engine = new PaperEngine(OPTS);
    const empty = { orders: [], fills: [], ledger: [], auto: null };
    expect(applyInput(engine, { kind: 'close_all', strategyId: 'x', markets: {}, at: 1 })).toEqual(empty);
    expect(applyInput(engine, { kind: 'setup', setup: setup(), ctx: ctx() })).toEqual(empty);
    expect(applyInput(engine, { kind: 'strategy', strategy: strategy(), stop: false, at: 1 })).toEqual(empty);
    // A journal without futures settings falls back to the options' (or the defaults).
    const replay = replayJournal(
      [
        {
          input: {
            kind: 'load',
            accounts: [
              { id: 'fut', kind: 'futures', venue: 'binance', epoch: 0, available: { USDT: '100' } },
            ],
            orders: [],
          },
          fills: [],
        },
        {
          input: {
            kind: 'cancel',
            orderId: 'none',
            at: 1,
            config: { rules: [BTC], fees: { binance: { maker: '0', taker: '0' } } },
          },
          fills: [],
        },
      ],
      OPTS,
    );
    expect(replay).toMatchObject({ checked: 2, mismatchAt: null });
    // A stored fill the replay does not make is a mismatch.
    expect(
      replayJournal(
        [
          { input: { kind: 'load', accounts: [], orders: [] }, fills: [] },
          { input: { kind: 'cancel', orderId: 'none', at: 1 }, fills: ['made-up'] },
        ],
        OPTS,
      ).mismatchAt,
    ).toBe(1);
  });

  it('cancels a short’s unfilled entry when its setup ends first (18.5)', () => {
    const { trader, engine } = desk();
    trader.setStrategy(strategy(), false, T0);
    const bear = setup({
      id: 'bear',
      direction: 'bearish',
      entry: '100.00',
      invalidation: '105.00',
      target1: '85.00',
    });
    const placed = trader.setup(bear, ctx());
    expect(placed.decisions[0]).toMatchObject({ outcome: 'placed', direction: 'short' });
    expect(trader.wants({ ...bear, to: 'resolved', resolution: 'expired_no_entry' })).toBe(true);
    const ended = trader.setup(
      { ...bear, to: 'resolved', resolution: 'expired_no_entry' },
      ctx({ now: T0 + 60_000 }),
    );
    expect(ended.decisions).toEqual([
      expect.objectContaining({
        outcome: 'cancelled',
        reason: 'expired_no_entry',
        kind: 'futures',
        direction: 'short',
      }),
    ]);
    for (const o of placed.orders) expect(engine.isLive(o.id)).toBe(false);
    expect(trader.openTrades('fst')).toEqual([]);
  });

  it('pauses at the daily loss limit, counted on the futures account’s starting balance (18.5)', () => {
    const { trader, engine } = desk();
    // 1 % of the 10,000 USDT starting balance: a liquidated 500 USDT margin goes past it.
    trader.setStrategy(
      strategy({ rules: { ...DEFAULT_FUTURES_AUTO_RULES, leverage: 5, amount: 500, dailyLossPct: 1 } }),
      false,
      T0,
    );
    trader.setup(setup({ entry: '101.00', invalidation: '96.00', target1: '120.00' }), ctx());
    expect(engine.position('fut', 'btc')).toMatchObject({ side: 'long', leverage: 5 });
    const crash = engine.trade(
      {
        instrumentId: 'btc',
        id: 'crash',
        streamId: '50-0',
        ts: T0 + 5_000,
        price: '70.00',
        quantity: '1000',
      },
      {
        health: 'ok',
        book: { instrumentId: 'btc', ts: T0, bids: [['70.00', '1000']], asks: [['71.00', '1000']] },
      },
    );
    const r = trader.observe(crash, T0 + 5_000);
    expect(r.pauses).toEqual([expect.objectContaining({ strategyId: 'fst', asset: 'USDT' })]);
    expect(trader.strategy('fst')?.pausedUntil).toBe(Date.UTC(2026, 10, 27));
    // Paused: the next setup is skipped until 00:00 UTC.
    expect(
      trader.setup(setup({ id: 'later', instrumentId: 'eth' }), ctx({ book: book('eth') })).decisions[0],
    ).toMatchObject({
      reason: 'paused',
    });
  });
});
