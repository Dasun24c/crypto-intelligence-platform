import { describe, expect, it } from 'vitest';
import { DEFAULT_FUTURES_SETTINGS, type FuturesPosition, type PracticeOrder } from '@cip/contracts';
import { BTC_BINANCE, BTC_COINBASE, BTC_REPLAY, PAXG_BINANCE, USDT_COINBASE } from '../test/fixtures.js';
import {
  applyPosition,
  decisionOrderText,
  describeFuturesOrder,
  EMPTY_FUTURES_DRAFT,
  estimateFutures,
  type FuturesDraft,
  futuresCancelText,
  futuresPairs,
  futuresProblems,
  isFuturesOrder,
  quantityFromMargin,
  stopBeyondLiquidation,
  unrealisedAt,
  unrealisedNow,
} from './futures.js';

const QUOTE = { bid: '99.99', ask: '100' };
const draft = (extra: Partial<FuturesDraft> = {}): FuturesDraft => ({ ...EMPTY_FUTURES_DRAFT, ...extra });

const order = (extra: Partial<PracticeOrder> = {}): PracticeOrder => ({
  id: '019a7600-0000-7000-8000-000000000001',
  clientOrderId: 'c-1',
  venue: 'binance',
  instrumentId: BTC_BINANCE.id,
  side: 'buy',
  type: 'limit',
  quantity: '0.5',
  limitPrice: '95',
  stopPrice: null,
  filledQuantity: '0',
  averagePrice: null,
  status: 'open',
  refusalReason: null,
  parentId: null,
  ocoGroup: null,
  source: 'manual',
  setupId: null,
  underlyingClosed: false,
  reduceOnly: false,
  leverage: null,
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});

const position = (extra: Partial<FuturesPosition> = {}): FuturesPosition => ({
  id: '019a7600-0000-7000-8000-000000000002',
  accountId: '019a7600-0000-7000-8000-000000000950',
  venue: 'binance',
  instrumentId: BTC_BINANCE.id,
  side: 'short',
  quantity: '2',
  entryPrice: '100',
  leverage: 2,
  margin: '100',
  liquidationPrice: '149.253731343284',
  status: 'open',
  realisedPnl: '0',
  fees: '0.1',
  lastPrice: '98',
  unrealisedPnl: '4',
  openedAt: 10,
  closedAt: null,
  ...extra,
});

describe('simulated futures in the app (Phase 18, ADR 029)', () => {
  it('tells a futures order from a spot one, and trades practice pairs quoted in USDT on Binance or replay', () => {
    expect(isFuturesOrder(order())).toBe(false);
    expect(isFuturesOrder(order({ leverage: 3 }))).toBe(true);
    expect(isFuturesOrder(order({ reduceOnly: true }))).toBe(true);
    expect(isFuturesOrder(order({ source: 'liquidation' }))).toBe(true);
    // An older server sends neither field.
    expect(isFuturesOrder({ source: 'manual' } as PracticeOrder)).toBe(false);
    expect(futuresPairs([BTC_BINANCE, PAXG_BINANCE, BTC_COINBASE, USDT_COINBASE, BTC_REPLAY])).toEqual([
      BTC_BINANCE,
      PAXG_BINANCE,
      BTC_REPLAY,
    ]);
    expect(futuresPairs([{ ...BTC_BINANCE, enabled: false }])).toEqual([]);
  });

  it('sizes from the margin: margin × leverage ÷ price, rounded down to the step', () => {
    expect(quantityFromMargin('50', 3, '100', '0.00001')).toBe('1.5');
    expect(quantityFromMargin('10', 3, '100.01', '0.00001')).toBe('0.29997');
    expect(quantityFromMargin('0.0001', 1, '100', '0.00001')).toBe('0');
  });

  it('estimates the value, margin, fee and liquidation price at the price it would open at', () => {
    const long = estimateFutures(
      draft({ leverage: 3, margin: '50' }),
      QUOTE,
      BTC_BINANCE,
      DEFAULT_FUTURES_SETTINGS,
    );
    expect(long).toEqual({
      price: '100',
      quantity: '1.5',
      value: '150',
      margin: '50',
      fee: '0.075',
      feeRate: '0.0005',
      needed: '50.075',
      liquidationPrice: '67.001675041876',
    });
    // A short sells at the bid; a limit pays up to the higher fee; a quantity is taken as typed.
    const short = estimateFutures(
      draft({
        side: 'short',
        type: 'limit',
        limitPrice: '100',
        sizeBy: 'quantity',
        quantity: '2',
        leverage: 2,
      }),
      QUOTE,
      BTC_BINANCE,
      DEFAULT_FUTURES_SETTINGS,
    );
    expect(short).toMatchObject({
      value: '200',
      margin: '100',
      fee: '0.1',
      liquidationPrice: '149.253731343284',
    });
    expect(
      estimateFutures(
        draft({ margin: '50' }),
        { bid: null, ask: null },
        BTC_BINANCE,
        DEFAULT_FUTURES_SETTINGS,
      ),
    ).toBeNull();
    expect(estimateFutures(draft({ margin: '50' }), QUOTE, BTC_BINANCE, undefined)).toBeNull();
    // A long at 1× is never liquidated.
    expect(
      estimateFutures(draft({ margin: '50' }), QUOTE, BTC_BINANCE, DEFAULT_FUTURES_SETTINGS)!
        .liquidationPrice,
    ).toBe('0');
    expect(stopBeyondLiquidation('long', '67', '67.0017')).toBe(true);
    expect(stopBeyondLiquidation('long', '70', '67.0017')).toBe(false);
    expect(stopBeyondLiquidation('short', '150', '149.25')).toBe(true);
    expect(stopBeyondLiquidation('short', '', '149.25')).toBe(false);
  });

  it('checks the ticket in the order of its fields', () => {
    expect(futuresProblems(draft(), BTC_BINANCE, QUOTE)).toEqual([
      { field: 'margin', message: 'Enter the margin.' },
    ]);
    expect(
      futuresProblems(
        draft({ type: 'limit', limitPrice: '100.005', margin: '10', stop: '101', target: '99' }),
        BTC_BINANCE,
        QUOTE,
      ).map((p) => p.field),
    ).toEqual(['limitPrice']);
    expect(futuresProblems(draft({ margin: '0.0001' }), BTC_BINANCE, QUOTE)[0]!.message).toMatch(/too small/);
    expect(
      futuresProblems(draft({ margin: '10' }), BTC_BINANCE, { bid: null, ask: null })[0]!.message,
    ).toMatch(/no live price/);
    expect(
      futuresProblems(draft({ side: 'short', margin: '10', stop: '99', target: '101' }), BTC_BINANCE, QUOTE),
    ).toEqual([
      { field: 'stop', message: 'For a short, the stop must be above the entry price (99.99).' },
      { field: 'target', message: 'For a short, the target must be below the entry price (99.99).' },
    ]);
    expect(futuresProblems(draft({ margin: '10', stop: '99', target: '101' }), BTC_BINANCE, QUOTE)).toEqual(
      [],
    );
  });

  it('values a position at the live price, else the server’s, and keeps the last price across a channel update', () => {
    const p = position();
    expect(unrealisedAt(p, '95')).toBe('10');
    expect(unrealisedAt({ ...p, side: 'long' }, '95')).toBe('-10');
    expect(unrealisedNow(p, new Map([[BTC_BINANCE.id, '101']]))).toBe('-2');
    expect(unrealisedNow(p, new Map())).toBe('4');
    expect(unrealisedNow({ ...p, lastPrice: null, unrealisedPnl: null }, new Map())).toBeNull();

    const moved = applyPosition([p], { ...p, quantity: '1', lastPrice: null, unrealisedPnl: null });
    expect(moved).toEqual([{ ...p, quantity: '1', unrealisedPnl: null }]);
    expect(applyPosition([p], { ...p, status: 'liquidated', quantity: '0' })).toEqual([]);
    const other = position({ id: '019a7600-0000-7000-8000-000000000003', openedAt: 5 });
    expect(applyPosition([p], other).map((x) => x.id)).toEqual([other.id, p.id]);
  });

  it('describes orders and decisions in words', () => {
    expect(describeFuturesOrder(order({ leverage: 2 }), BTC_BINANCE)).toBe(
      'Long 0.5 BTC/USDT, 2×, limit 95.00',
    );
    expect(
      describeFuturesOrder(
        order({ side: 'sell', type: 'market', limitPrice: null, leverage: 1 }),
        BTC_BINANCE,
      ),
    ).toBe('Short 0.5 BTC/USDT, 1×, market');
    expect(
      describeFuturesOrder(
        order({ side: 'sell', reduceOnly: true, type: 'stop', limitPrice: null, stopPrice: '80' }),
        BTC_BINANCE,
      ),
    ).toBe('Stop on long 0.5 BTC/USDT, stop 80.00');
    expect(
      describeFuturesOrder(order({ reduceOnly: true, type: 'target', limitPrice: '90' }), BTC_BINANCE),
    ).toBe('Target on short 0.5 BTC/USDT, target 90.00');
    expect(
      describeFuturesOrder(order({ side: 'sell', reduceOnly: true, limitPrice: '105' }), undefined),
    ).toBe('Close long 0.5 the pair, limit 105');
    expect(
      describeFuturesOrder(
        order({ side: 'sell', source: 'liquidation', type: 'market', limitPrice: null }),
        BTC_BINANCE,
      ),
    ).toBe('Liquidation of long 0.5 BTC/USDT, market');
    expect(
      decisionOrderText({
        direction: 'short',
        order: { quantity: '1', limitPrice: '99', stop: '101', target: null },
      }),
    ).toBe('Short 1 at 99, stop 101');
    expect(decisionOrderText({ direction: null, order: null })).toBe('—');
    expect(futuresCancelText('invalidated')).toBe('The setup was invalidated before the entry filled.');
    expect(futuresCancelText('something_new')).toBe('something_new');
  });
});
