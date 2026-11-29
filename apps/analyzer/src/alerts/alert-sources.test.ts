import { describe, expect, it } from 'vitest';
import type { InstrumentRef } from '@cip/alerts';
import type { AutoDecision, TestnetOrder } from '@cip/contracts';
import { fromPracticeEvent, type PracticeEventContext } from './alert-sources.js';

const BTC: InstrumentRef = {
  id: '019a6f00-0000-7000-8000-000000000001',
  venue: 'binance',
  name: 'BTC · Binance BTC/USDT',
};
const OWNER = '019a6f00-0000-7000-8000-0000000000aa';
const T = Date.UTC(2026, 10, 22, 9, 0);

const ctx: PracticeEventContext = {
  ref: (id) => (id === BTC.id ? BTC : null),
  binanceRef: (symbol) => (symbol === 'BTCUSDT' ? BTC : null),
  writtenAt: T + 1_500,
  processedAt: T + 2_000,
};

const order = (over: Partial<TestnetOrder> = {}): TestnetOrder => ({
  id: '019a6f00-0000-7000-8000-0000000000b1',
  clientOrderId: '019a6f00-0000-7000-8000-0000000000b1',
  symbol: 'BTCUSDT',
  side: 'buy',
  type: 'limit',
  quantity: '0.00016',
  limitPrice: '59200',
  stopPrice: null,
  valueEstimate: '9.472',
  status: 'filled',
  refusalReason: null,
  venueError: null,
  venueOrderId: '7001',
  venueStatus: 'FILLED',
  executedQuantity: '0.00016',
  cumulativeQuote: '9.4688',
  averagePrice: '59180',
  cancelRequested: false,
  check: null,
  createdAt: T,
  sentAt: T + 100,
  updatedAt: T + 1_000,
  source: 'auto',
  setupId: '019a6f00-0000-7000-8000-0000000000c1',
  decisionId: '019a6f00-0000-7000-8000-0000000000d1',
  role: 'entry',
  orderListId: null,
  exit: null,
  noExit: null,
  ...over,
});

const decision = (over: Partial<AutoDecision> = {}): AutoDecision => ({
  id: '019a6f00-0000-7000-8000-0000000000d1',
  setupId: '019a6f00-0000-7000-8000-0000000000c1',
  instrumentId: BTC.id,
  pattern: 'htf_order_block',
  outcome: 'placed',
  reason: null,
  orderId: '019a6f00-0000-7000-8000-0000000000e1',
  order: { quantity: '0.000168', limitPrice: '59200', stop: '58000', target: '61000' },
  strategyVersion: 3,
  decidedAt: T,
  kind: 'spot',
  direction: null,
  testnet: null,
  ...over,
});

const kinds = (type: string, data: unknown, user = OWNER) =>
  fromPracticeEvent(type, user, data, ctx).map((s) =>
    s.kind === 'testnet_auto' ? `testnet:${s.event}` : s.kind === 'practice' ? `practice:${s.event}` : s.kind,
  );

describe('practice:events entries as alert sources', () => {
  it('reads an automatic test-network order as the steps of its trade, on the Binance pair of its symbol (ADR 028)', () => {
    const [placed, filled] = fromPracticeEvent('testnet.order', OWNER, { order: order() }, ctx);
    expect(placed).toMatchObject({
      kind: 'testnet_auto',
      userId: OWNER,
      instrument: BTC,
      event: 'placed',
      at: T + 100,
      quantity: '0.00016',
      price: '59200',
      processedAt: T + 2_000,
    });
    expect(filled).toMatchObject({ event: 'filled', at: T + 1_000, quantity: '0.00016', price: '59180' });
    expect(kinds('testnet.order', { order: order({ noExit: 'too_small' }) })).toEqual([
      'testnet:placed',
      'testnet:filled',
      'testnet:no_exit',
    ]);
    expect(
      kinds('testnet.order', {
        order: order({
          role: 'exit_stop',
          side: 'sell',
          type: 'stop_loss',
          limitPrice: null,
          stopPrice: '58000',
          orderListId: '019a6f00-0000-7000-8000-0000000000f1',
        }),
      }),
    ).toEqual(['testnet:exit_stop']);
  });

  it('reads nothing from a manual order, a pair it cannot name, someone unknown or a malformed entry', () => {
    expect(
      kinds('testnet.order', { order: order({ source: 'manual', setupId: null, decisionId: null }) }),
    ).toEqual([]);
    expect(kinds('testnet.order', { order: order({ symbol: 'DOGEUSDT' }) })).toEqual([]);
    expect(kinds('testnet.order', { order: order() }, '')).toEqual([]);
    expect(kinds('testnet.order', { order: { id: 'x' } })).toEqual([]);
    expect(kinds('testnet.fill', { fill: {}, order: order() })).toEqual([]);
    expect(kinds('testnet.account', {})).toEqual([]);
  });

  it('reads a decision whose buy was not sent to the test network, beside the practice buy it placed', () => {
    const notSent = {
      event: 'decision',
      decision: decision({
        testnet: { state: 'not_sent', reason: 'price_gap', orderId: null, priceGapPct: '1.25' },
      }),
    };
    const sources = fromPracticeEvent('practice.automatic', OWNER, notSent, ctx);
    expect(sources.map((s) => s.kind)).toEqual(['practice', 'testnet_auto']);
    expect(sources[1]).toMatchObject({
      event: 'not_sent',
      at: T + 1_500,
      decisionId: decision().id,
      reason: 'price_gap',
      quantity: '0.000168',
      price: '59200',
    });
    // Pending, sent, or with the copy off: the practice buy alone.
    for (const testnet of [
      null,
      { state: 'pending' as const, reason: null, orderId: null, priceGapPct: null },
      {
        state: 'sent' as const,
        reason: null,
        orderId: '019a6f00-0000-7000-8000-0000000000b1',
        priceGapPct: '0.01',
      },
    ])
      expect(kinds('practice.automatic', { event: 'decision', decision: decision({ testnet }) })).toEqual([
        'practice:auto_placed',
      ]);
    // Older decisions carry no `testnet` at all.
    const { testnet: _testnet, ...older } = decision();
    expect(kinds('practice.automatic', { event: 'decision', decision: older })).toEqual([
      'practice:auto_placed',
    ]);
    // A skipped setup raises nothing; a pause raises its own alert.
    expect(
      kinds('practice.automatic', {
        event: 'decision',
        decision: decision({ outcome: 'skipped', reason: 'score', orderId: null, order: null }),
      }),
    ).toEqual([]);
    expect(
      kinds('practice.automatic', {
        event: 'paused',
        at: T,
        until: T + 3_600_000,
        result: '-310',
        asset: 'USDT',
      }),
    ).toEqual(['practice_pause']);
  });
});

describe('practice:events from simulated futures (Phase 18, ADR 029)', () => {
  const sources = (type: string, data: unknown) => fromPracticeEvent(type, OWNER, data, ctx);
  const futuresOrder = (over: Record<string, unknown> = {}) => ({
    order: {
      id: '019a6f00-0000-7000-8000-0000000000f1',
      clientOrderId: 'c-futures-1',
      venue: 'binance',
      instrumentId: BTC.id,
      side: 'sell',
      type: 'market',
      quantity: '0.5',
      limitPrice: null,
      stopPrice: null,
      filledQuantity: '0.5',
      averagePrice: '100',
      status: 'filled',
      refusalReason: null,
      parentId: null,
      ocoGroup: null,
      source: 'manual',
      setupId: null,
      underlyingClosed: false,
      reduceOnly: false,
      leverage: 3,
      createdAt: T,
      updatedAt: T,
      ...over,
    },
  });
  const position = (status: 'open' | 'liquidated') => ({
    position: {
      id: '019a6f00-0000-7000-8000-0000000000f9',
      accountId: '019a6f00-0000-7000-8000-0000000000fa',
      venue: 'binance',
      instrumentId: BTC.id,
      side: 'long',
      quantity: status === 'open' ? '1' : '0',
      entryPrice: '100',
      leverage: 5,
      margin: status === 'open' ? '20' : '0',
      liquidationPrice: '80.402010050251',
      status,
      realisedPnl: '-20',
      fees: '0.09',
      lastPrice: null,
      unrealisedPnl: null,
      openedAt: T,
      closedAt: status === 'open' ? null : T + 60_000,
    },
  });

  it('an opening sell is a short, a reducing buy closes one, and each says its leverage', () => {
    expect(sources('practice.order', futuresOrder())).toEqual([
      expect.objectContaining({
        event: 'order_done',
        side: 'sell',
        futures: { position: 'short', reduceOnly: false, leverage: 3 },
      }),
    ]);
    expect(
      sources('practice.order', futuresOrder({ side: 'buy', reduceOnly: true, leverage: null })),
    ).toEqual([
      expect.objectContaining({
        event: 'order_done',
        futures: { position: 'short', reduceOnly: true, leverage: null },
      }),
    ]);
    // A spot order carries no futures part.
    expect(sources('practice.order', futuresOrder({ side: 'buy', leverage: null }))[0]).not.toHaveProperty(
      'futures',
    );
  });

  it('a liquidated position raises one source; its engine-made order and open positions raise none', () => {
    expect(sources('practice.position', position('liquidated'))).toEqual([
      expect.objectContaining({
        kind: 'practice',
        event: 'liquidated',
        orderId: '019a6f00-0000-7000-8000-0000000000f9',
        side: 'sell',
        price: '80.402010050251',
        futures: { position: 'long', reduceOnly: true, leverage: 5 },
      }),
    ]);
    expect(sources('practice.position', position('open'))).toEqual([]);
    expect(
      sources('practice.order', futuresOrder({ source: 'liquidation', reduceOnly: true, leverage: null })),
    ).toEqual([]);
  });

  it('an automatic futures short is placed with a sell', () => {
    expect(
      sources('practice.automatic', {
        event: 'decision',
        decision: decision({ kind: 'futures', direction: 'short' }),
      }),
    ).toEqual([
      expect.objectContaining({
        event: 'auto_placed',
        side: 'sell',
        futures: { position: 'short', reduceOnly: false, leverage: null },
      }),
    ]);
  });
});
