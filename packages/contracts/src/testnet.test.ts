import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TESTNET_LIMITS,
  isLiveTestnetStatus,
  PlaceTestnetOrderRequestSchema,
  RegisterTestnetApiKeyRequestSchema,
  TESTNET_AUTO_MAX_GAP_PCT,
  TESTNET_AUTO_REASON_TEXT,
  TESTNET_AUTO_REASONS,
  TESTNET_BANNER,
  TESTNET_NO_EXIT_REASONS,
  TESTNET_NO_EXIT_TEXT,
  TESTNET_REFUSAL_REASONS,
  TESTNET_REFUSAL_TEXT,
  TestnetLimitsSchema,
  TestnetOrderSchema,
  TestnetSettingsSchema,
} from './index.js';

describe('test-network contracts (Phase 15)', () => {
  it('accepts market and limit orders, and nothing else', () => {
    const base = { clientOrderId: 'web-12345678', symbol: 'BTCUSDT', side: 'buy', quantity: '0.001' };
    expect(PlaceTestnetOrderRequestSchema.safeParse({ ...base, type: 'market' }).success).toBe(true);
    expect(
      PlaceTestnetOrderRequestSchema.safeParse({ ...base, type: 'limit', limitPrice: '60000' }).success,
    ).toBe(true);
    // A limit order needs its price, and a market order takes none.
    expect(PlaceTestnetOrderRequestSchema.safeParse({ ...base, type: 'limit' }).success).toBe(false);
    expect(
      PlaceTestnetOrderRequestSchema.safeParse({ ...base, type: 'market', limitPrice: '1' }).success,
    ).toBe(false);
    // No stop or target on the test network (left out of Phase 15), and no other field.
    expect(PlaceTestnetOrderRequestSchema.safeParse({ ...base, type: 'market', stop: '1' }).success).toBe(
      false,
    );
    expect(PlaceTestnetOrderRequestSchema.safeParse({ ...base, type: 'market', quantity: '0' }).success).toBe(
      false,
    );
    expect(
      PlaceTestnetOrderRequestSchema.safeParse({ ...base, type: 'market', symbol: 'btc/usdt' }).success,
    ).toBe(false);
  });

  it('takes an API key of letters and digits only', () => {
    expect(RegisterTestnetApiKeyRequestSchema.safeParse({ apiKey: 'a'.repeat(64) }).success).toBe(true);
    expect(RegisterTestnetApiKeyRequestSchema.safeParse({ apiKey: 'short' }).success).toBe(false);
    expect(RegisterTestnetApiKeyRequestSchema.safeParse({ apiKey: `${'a'.repeat(30)};drop` }).success).toBe(
      false,
    );
  });

  it('has the limits you chose as defaults, and checks changed ones', () => {
    expect(DEFAULT_TESTNET_LIMITS).toEqual({ maxOrderValue: '100', maxOpenOrders: 5, dailyLossLimit: '200' });
    expect(TestnetSettingsSchema.safeParse({ limits: DEFAULT_TESTNET_LIMITS }).success).toBe(true);
    expect(TestnetLimitsSchema.safeParse({ ...DEFAULT_TESTNET_LIMITS, maxOpenOrders: 0 }).success).toBe(
      false,
    );
    expect(TestnetLimitsSchema.safeParse({ ...DEFAULT_TESTNET_LIMITS, maxOrderValue: '0' }).success).toBe(
      false,
    );
  });

  it('explains every refusal, labels every screen, and knows which orders are live', () => {
    for (const r of TESTNET_REFUSAL_REASONS) expect(TESTNET_REFUSAL_TEXT[r].length).toBeGreaterThan(10);
    expect(TESTNET_BANNER).toMatch(/^Test network: test funds\./);
    expect(isLiveTestnetStatus('unknown')).toBe(true);
    expect(isLiveTestnetStatus('reset')).toBe(false);
    expect(
      TestnetOrderSchema.safeParse({
        id: '019a7600-0000-7000-8000-000000000001',
        clientOrderId: 'web-1',
        symbol: 'BTCUSDT',
        side: 'buy',
        type: 'market',
        quantity: '0.001',
        limitPrice: null,
        valueEstimate: '60',
        status: 'filled',
        refusalReason: null,
        venueError: null,
        venueOrderId: '7',
        venueStatus: 'FILLED',
        executedQuantity: '0.001',
        cumulativeQuote: '60.01',
        averagePrice: '60010',
        cancelRequested: false,
        check: { checkedAt: 1, matches: true, venue: null, note: null },
        createdAt: 1,
        sentAt: 1,
        updatedAt: 2,
      }).success,
    ).toBe(true);
  });
});

describe('automatic test-network orders (Phase 17, ADR 028)', () => {
  const manual = {
    id: '0193b2a0-0000-7000-8000-000000000001',
    clientOrderId: 'client-1',
    symbol: 'BTCUSDT',
    side: 'buy',
    type: 'limit',
    quantity: '0.001',
    limitPrice: '60000',
    valueEstimate: '60',
    status: 'open',
    refusalReason: null,
    venueError: null,
    venueOrderId: '1',
    venueStatus: 'NEW',
    executedQuantity: '0',
    cumulativeQuote: '0',
    averagePrice: null,
    cancelRequested: false,
    check: null,
    createdAt: 1,
    sentAt: 1,
    updatedAt: 1,
  };

  it('reads an order from before Phase 17 as a manual buy with no exit', () => {
    expect(TestnetOrderSchema.parse(manual)).toMatchObject({
      source: 'manual',
      role: 'entry',
      setupId: null,
      decisionId: null,
      stopPrice: null,
      orderListId: null,
      exit: null,
      noExit: null,
    });
  });

  it("reads an automatic buy with its exit, and an exit's stop leg", () => {
    const listId = '0193b2a0-0000-7000-8000-0000000000aa';
    const entry = TestnetOrderSchema.parse({
      ...manual,
      source: 'auto',
      setupId: '0193b2a0-0000-7000-8000-000000000002',
      decisionId: '0193b2a0-0000-7000-8000-000000000003',
      exit: {
        listId,
        status: 'done',
        quantity: '0.000999',
        stopPrice: '59000',
        targetPrice: '61000',
        soldBy: 'target',
        venueError: null,
      },
    });
    expect(entry.exit?.soldBy).toBe('target');
    const stop = TestnetOrderSchema.parse({
      ...manual,
      side: 'sell',
      type: 'stop_loss',
      limitPrice: null,
      stopPrice: '59000',
      source: 'auto',
      role: 'exit_stop',
      orderListId: listId,
    });
    expect(stop).toMatchObject({ type: 'stop_loss', role: 'exit_stop', stopPrice: '59000' });
  });

  it('has a sentence for every reason a buy was not sent, and every reason a trade has no exit', () => {
    for (const r of TESTNET_AUTO_REASONS) expect(TESTNET_AUTO_REASON_TEXT[r], r).toMatch(/\.$/);
    for (const r of TESTNET_NO_EXIT_REASONS) expect(TESTNET_NO_EXIT_TEXT[r], r).toMatch(/^No exit: /);
    // Every order refusal can also be why an automatic buy was not sent.
    for (const r of TESTNET_REFUSAL_REASONS) expect(TESTNET_AUTO_REASONS).toContain(r);
    expect(TESTNET_AUTO_MAX_GAP_PCT).toBe(1);
  });
});
