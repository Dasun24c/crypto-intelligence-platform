import { describe, expect, it } from 'vitest';
import { DEFAULT_AUTO_RULES, DEFAULT_FUTURES_AUTO_RULES } from '@cip/contracts';
import { dec } from '@cip/domain';
import {
  type AutoContext,
  autoDigestLines,
  type AutoSetup,
  type AutoStrategy,
  type AutoTrade,
  AutoTrader,
  futuresLevels,
  realizedTrade,
} from './auto.js';
import { fillDigestLine } from './digest.js';
import { PaperEngine } from './engine.js';
import { type JournalEntry, type JournalInput, replayJournal } from './replay.js';
import type { Book, EngineOptions, InstrumentRules, Trade } from './types.js';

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
const RULES: Record<string, InstrumentRules> = { btc: BTC, eth: ETH };
const OPTS: EngineOptions = {
  rules: (id) => RULES[id],
  fees: () => ({ maker: '0.001', taker: '0.001' }),
  fillId: (orderId, n) => `${orderId}#${n}`,
  futures: () => ({ fees: { maker: '0.0002', taker: '0.0005' }, maintenanceMarginRate: '0.005' }),
  nameId: (name) => name,
};
const nameId = (name: string) => name;
const T0 = Date.UTC(2026, 10, 26, 10, 0);

/** Asks above a long's entry and bids below a short's: both rest at 100. */
const book = (): Book => ({
  instrumentId: 'btc',
  ts: T0,
  bids: [
    ['94.80', '1000'],
    ['90.00', '1000'],
  ],
  asks: [['101.00', '1000']],
});

const ACCOUNTS = [
  {
    id: 'fut',
    kind: 'futures' as const,
    venue: 'binance',
    epoch: 0,
    available: { USDT: '10000' },
    starting: { USDT: '10000' },
  },
  { id: 'acc', venue: 'binance', epoch: 0, available: { USDT: '10000' }, starting: { USDT: '10000' } },
];

function desk() {
  const engine = new PaperEngine(OPTS);
  engine.load(ACCOUNTS);
  const trader = new AutoTrader(engine, { nameId });
  return { engine, trader };
}

const futures = (over: Partial<AutoStrategy> = {}): AutoStrategy => ({
  id: 'fst',
  userId: 'u1',
  kind: 'futures',
  accountId: 'fut',
  enabled: true,
  rules: { ...DEFAULT_FUTURES_AUTO_RULES, leverage: 5 },
  version: 1,
  pausedUntil: null,
  ...over,
});
const spot = (over: Partial<AutoStrategy> = {}): AutoStrategy => ({
  id: 'sst',
  userId: 'u1',
  accountId: 'acc',
  enabled: true,
  rules: { ...DEFAULT_AUTO_RULES },
  version: 1,
  pausedUntil: null,
  ...over,
});

const bearish = (over: Partial<AutoSetup> = {}): AutoSetup => ({
  id: 'bear1',
  runId: 'run1',
  instrumentId: 'btc',
  pattern: 'htf_order_block',
  direction: 'bearish',
  to: 'confirmed',
  resolution: null,
  entry: '100.00',
  invalidation: '105.00',
  target1: '85.00',
  score: 80,
  mandatoryPassed: true,
  qualityFlags: [],
  flags: [],
  decidedAt: T0,
  processedAt: T0,
  ...over,
});
const bullish = (over: Partial<AutoSetup> = {}): AutoSetup =>
  bearish({ id: 'bull1', direction: 'bullish', invalidation: '95.00', target1: '115.00', ...over });

const ctx = (over: Partial<AutoContext> = {}): AutoContext => ({
  now: T0 + 1_000,
  health: 'ok',
  book: book(),
  lastTrade: '1-0',
  underlyingClosed: false,
  ...over,
});

let n = 10;
const trade = (price: string): Trade => {
  n += 1;
  return { instrumentId: 'btc', id: `t${n}`, streamId: `${n}-0`, ts: T0 + n * 1000, price, quantity: '100' };
};

describe('automatic futures trading (ADR 029)', () => {
  it('turns a bearish setup into a short at the rules’ leverage, with a buy stop above and a buy target below', () => {
    const { trader, engine } = desk();
    trader.setStrategy(futures(), false, T0);
    const r = trader.setup(bearish(), ctx());
    expect(r.decisions).toEqual([
      expect.objectContaining({ outcome: 'placed', reason: null, kind: 'futures', direction: 'short' }),
    ]);
    // The fixed 10 USDT is the margin: at 5× the position is worth 50, so 0.5 at 100.
    expect(
      r.orders.map((o) => [
        o.type,
        o.side,
        o.quantity,
        o.limitPrice ?? o.stopPrice,
        o.reduceOnly,
        o.leverage,
      ]),
    ).toEqual([
      ['limit', 'sell', '0.5', '100', false, 5],
      ['stop', 'buy', '0.5', '105', true, null],
      ['target', 'buy', '0.5', '85', true, null],
    ]);
    expect(autoDigestLines(r).at(-1)).toMatch(/\|placed\|\|.+\|short$/);
    expect(engine.isLive(r.orders[0]!.id)).toBe(true);
    // 0.5 × 100 × (1/5 + 0.0005) is held while the entry waits.
    expect(engine.account('fut').available['USDT']).toBe('9989.975');
  });

  it('a spot strategy never sees a bearish setup; a futures strategy may refuse a side', () => {
    const { trader } = desk();
    trader.setStrategy(spot(), false, T0);
    expect(trader.wants(bearish())).toBe(false);
    expect(trader.setup(bearish(), ctx()).decisions).toEqual([]);
    trader.setStrategy(
      futures({ rules: { ...DEFAULT_FUTURES_AUTO_RULES, directions: ['long'] } }),
      false,
      T0,
    );
    expect(trader.wants(bearish())).toBe(true);
    expect(trader.setup(bearish(), ctx()).decisions).toEqual([
      expect.objectContaining({
        strategyId: 'fst',
        outcome: 'skipped',
        reason: 'direction',
        direction: 'short',
      }),
    ]);
  });

  it('skips a trade whose stop is at or beyond the liquidation price', () => {
    const far = bullish({ invalidation: '79.00', target1: '150.00' });
    const five = desk();
    five.trader.setStrategy(futures(), false, T0);
    expect(five.trader.setup(far, ctx()).decisions[0]).toMatchObject({
      outcome: 'skipped',
      reason: 'liquidation',
    });
    const one = desk();
    one.trader.setStrategy(futures({ rules: { ...DEFAULT_FUTURES_AUTO_RULES, leverage: 1 } }), false, T0);
    expect(one.trader.setup(far, ctx()).decisions[0]).toMatchObject({ outcome: 'placed', direction: 'long' });
  });

  it('the stop cancels unfilled entries but keeps a filled position’s stop and target', () => {
    const { trader, engine } = desk();
    trader.setStrategy(futures(), false, T0);
    const short = trader.setup(bearish(), ctx());
    // One automatic trade per pair: a long on the same pair waits for the short to end.
    expect(trader.setup(bullish(), ctx()).decisions[0]).toMatchObject({
      outcome: 'skipped',
      reason: 'open_limit',
    });
    const long = trader.setup(
      bullish({ id: 'bull-eth', instrumentId: 'eth' }),
      ctx({ book: { ...book(), instrumentId: 'eth' } }),
    );
    expect(long.decisions[0]).toMatchObject({ outcome: 'placed', direction: 'long' });
    // The short's entry fills on a trade above 100; the long's on ETH stays unfilled.
    trader.observe(engine.trade(trade('100.50'), { health: 'ok', book: book() }), T0 + 5_000);
    expect(engine.position('fut', 'btc')).toMatchObject({ side: 'short', quantity: '0.5' });
    const stopped = trader.setStrategy(futures(), true, T0 + 6_000);
    // The ETH entry and its pending stop and target are cancelled; the BTC short keeps its exits.
    expect(stopped.stopped).toEqual({ strategyId: 'fst', userId: 'u1', cancelled: 3, kind: 'futures' });
    expect(stopped.decisions).toEqual([
      expect.objectContaining({ setupId: 'bull-eth', outcome: 'cancelled', reason: 'stopped' }),
    ]);
    for (const o of long.orders) expect(engine.isLive(o.id)).toBe(false);
    expect(engine.isLive(short.orders[1]!.id)).toBe(true);
    expect(engine.isLive(short.orders[2]!.id)).toBe(true);
  });

  it('"Close all" closes an automatic position at market and counts its result for the day', () => {
    const { trader, engine } = desk();
    trader.setStrategy(futures(), false, T0);
    const placed = trader.setup(bearish(), ctx());
    trader.observe(engine.trade(trade('100.50'), { health: 'ok', book: book() }), T0 + 5_000);
    const r = trader.closeAll('fst', { btc: { health: 'ok', book: book(), lastTrade: '20-0' } }, T0 + 9_000);
    expect(r.closed).toEqual({ strategyId: 'fst', userId: 'u1', closed: 1 });
    expect(r.orders).toEqual([
      expect.objectContaining({ type: 'market', side: 'buy', quantity: '0.5', reduceOnly: true }),
    ]);
    expect(r.outputs.fills.map((f) => [f.side, f.price, f.quantity])).toEqual([['buy', '101', '0.5']]);
    // The closed position travels with the result, for the broker to store.
    expect(r.outputs.positions).toEqual([
      expect.objectContaining({ side: 'short', status: 'closed', quantity: '0' }),
    ]);
    expect(engine.position('fut', 'btc')).toBeUndefined();
    expect(engine.isLive(placed.orders[1]!.id)).toBe(false);
    expect(trader.openTrades('fst')).toEqual([]);
    // Sold 0.5 at 100 (fee 0.01), bought back at 101 (fee 0.02525).
    expect(r.days).toEqual([expect.objectContaining({ accountId: 'fut', orders: 1, result: '-0.53525' })]);
  });

  it('a liquidation’s close counts in the day’s result', () => {
    const { trader, engine } = desk();
    trader.setStrategy(futures(), false, T0);
    trader.setup(bullish({ entry: '101.00', invalidation: '96.00', target1: '120.00' }), ctx());
    // The long at 101 takes the ask at once; then a crash past its liquidation price.
    expect(engine.position('fut', 'btc')).toMatchObject({ side: 'long', leverage: 5 });
    const crash = engine.trade(trade('70.00'), {
      health: 'ok',
      book: { instrumentId: 'btc', ts: T0, bids: [['70.00', '1000']], asks: [['71.00', '1000']] },
    });
    const r = trader.observe(crash, T0 + 9_000);
    expect(crash.positions!.at(-1)?.status).toBe('liquidated');
    expect(trader.openTrades('fst')).toEqual([]);
    expect(dec(r.days[0]!.result).lt(-10)).toBe(true);
  });

  it('a short’s realized result counts what was bought back against the sells’ average', () => {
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
      sold: '2',
      proceeds: '200',
      sellFees: '0.04',
      bought: '1',
      cost: '90',
      buyFees: '0.018',
    };
    // Half closed: 100 − 90 on 1, less half the opening fees and the closing fee.
    expect(realizedTrade(t).toString()).toBe('9.962');
    expect(futuresLevels(bearish(), BTC, 'short')).toEqual({ entry: '100', stop: '105', target: '85' });
    expect(futuresLevels(bearish({ target1: '101.00' }), BTC, 'short')).toBeNull();
  });

  it('replays futures decisions, fills, liquidations and "Close all" to the same digests', () => {
    const live = desk();
    const inputs: JournalInput[] = [
      {
        kind: 'load',
        accounts: ACCOUNTS,
        orders: [],
        auto: { strategies: [], trades: [], days: [], decided: [] },
      },
      { kind: 'strategy', strategy: futures(), stop: false, at: T0 },
      { kind: 'setup', setup: bearish(), ctx: ctx() },
      { kind: 'trade', trade: trade('100.50'), ctx: { health: 'ok', book: book() } },
      {
        kind: 'close_all',
        strategyId: 'fst',
        markets: { btc: { health: 'ok', book: book(), lastTrade: '30-0' } },
        at: T0 + 20_000,
      },
      {
        kind: 'setup',
        setup: bullish({ id: 'bull2', entry: '101.00', invalidation: '96.00', target1: '120.00' }),
        ctx: ctx(),
      },
      {
        kind: 'trade',
        trade: trade('70.00'),
        ctx: {
          health: 'ok',
          book: { instrumentId: 'btc', ts: T0, bids: [['70.00', '1000']], asks: [['71.00', '1000']] },
        },
      },
    ];
    const entries: JournalEntry[] = [];
    for (const input of inputs) {
      let fills: string[] = [];
      let decisions: string[] = [];
      if (input.kind === 'load') {
        live.engine.load(input.accounts, input.orders);
      } else if (input.kind === 'strategy') {
        decisions = autoDigestLines(live.trader.setStrategy(input.strategy, input.stop, input.at));
      } else if (input.kind === 'setup') {
        const r = live.trader.setup(input.setup, input.ctx);
        fills = r.outputs.fills.map(fillDigestLine);
        decisions = autoDigestLines(r);
      } else if (input.kind === 'trade') {
        const out = live.engine.trade(input.trade, input.ctx);
        fills = out.fills.map(fillDigestLine);
        decisions = autoDigestLines(live.trader.observe(out, input.trade.ts));
      } else if (input.kind === 'close_all') {
        const r = live.trader.closeAll(input.strategyId, input.markets, input.at);
        fills = r.outputs.fills.map(fillDigestLine);
        decisions = autoDigestLines(r);
      }
      entries.push({ input, fills, decisions });
    }
    expect(entries.some((e) => e.fills.some((l) => l.includes('liquidation')))).toBe(true);
    const replay = replayJournal(entries, { ...OPTS, nameId });
    expect(replay.mismatchAt).toBeNull();
    expect(replay.checked).toBe(inputs.length);
  });
});
