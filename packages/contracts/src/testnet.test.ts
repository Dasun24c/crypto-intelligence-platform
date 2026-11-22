import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TESTNET_LIMITS,
  isLiveTestnetStatus,
  PlaceTestnetOrderRequestSchema,
  RegisterTestnetApiKeyRequestSchema,
  TESTNET_BANNER,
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
