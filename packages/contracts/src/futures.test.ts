import { describe, expect, it } from 'vitest';
import { AlertConditionSchema } from './alerts.js';
import {
  AutoDecisionSchema,
  CloseFuturesPositionRequestSchema,
  DEFAULT_FUTURES_AUTO_RULES,
  DEFAULT_FUTURES_SETTINGS,
  DEFAULT_PRACTICE_SETTINGS,
  FuturesAccountViewSchema,
  FuturesPositionSchema,
  FuturesResetRequestSchema,
  FuturesSettingsSchema,
  futuresSettingsOf,
  FuturesVenueQuerySchema,
  PlaceFuturesOrderRequestSchema,
  PracticeAccountSchema,
  PracticeAutomaticMessageSchema,
  PracticeOrderSchema,
  PracticePositionMessageSchema,
  PracticeSettingsSchema,
  REFUSAL_REASONS,
  REFUSAL_TEXT,
} from './practice.js';

/** The simulated futures contracts (Phase 18, ADR 029). */
const INSTRUMENT = '019a6f00-0000-7000-8000-000000000001';
const ID = '019a6f00-0000-7000-8000-0000000000f1';

describe('simulated futures contracts (Phase 18)', () => {
  const order = (over: Record<string, unknown> = {}) => ({
    clientOrderId: 'futures-order-1',
    instrumentId: INSTRUMENT,
    side: 'long',
    type: 'market',
    quantity: '0.01',
    leverage: 2,
    ...over,
  });

  it('take a long or short at 1×–5×, with a limit price only on a limit order', () => {
    for (const ok of [
      order(),
      order({ side: 'short', leverage: 5 }),
      order({ type: 'limit', limitPrice: '100.5', stop: '95', target: '120' }),
      order({ setupId: ID, leverage: 1 }),
    ])
      expect(PlaceFuturesOrderRequestSchema.safeParse(ok).success).toBe(true);
    for (const bad of [
      order({ side: 'buy' }),
      order({ leverage: 0 }),
      order({ leverage: 6 }),
      order({ leverage: 1.5 }),
      order({ type: 'limit' }),
      order({ limitPrice: '100' }),
      order({ quantity: '0' }),
      order({ clientOrderId: 'auto:taken' }),
      order({ margin: '10' }),
    ])
      expect(PlaceFuturesOrderRequestSchema.safeParse(bad).success).toBe(false);
  });

  it('close all of a position, or part of it, at market or with a limit', () => {
    const close = (over: Record<string, unknown> = {}) => ({
      clientOrderId: 'close-order-1',
      type: 'market',
      ...over,
    });
    expect(CloseFuturesPositionRequestSchema.safeParse(close()).success).toBe(true);
    expect(CloseFuturesPositionRequestSchema.safeParse(close({ quantity: '0.5' })).success).toBe(true);
    expect(
      CloseFuturesPositionRequestSchema.safeParse(close({ type: 'limit', limitPrice: '101' })).success,
    ).toBe(true);
    expect(CloseFuturesPositionRequestSchema.safeParse(close({ type: 'limit' })).success).toBe(false);
    expect(CloseFuturesPositionRequestSchema.safeParse(close({ limitPrice: '101' })).success).toBe(false);
  });

  it('name a futures venue (Binance by default), and keep the settings in bounds', () => {
    expect(FuturesVenueQuerySchema.parse({})).toEqual({ venue: 'binance' });
    expect(FuturesVenueQuerySchema.parse({ venue: 'replay' })).toEqual({ venue: 'replay' });
    expect(FuturesVenueQuerySchema.safeParse({ venue: 'coinbase' }).success).toBe(false);
    expect(FuturesResetRequestSchema.safeParse({}).success).toBe(false);
    expect(FuturesSettingsSchema.safeParse(DEFAULT_FUTURES_SETTINGS).success).toBe(true);
    expect(
      FuturesSettingsSchema.safeParse({ ...DEFAULT_FUTURES_SETTINGS, maintenanceMarginRate: '0.2' }).success,
    ).toBe(false);
    expect(
      FuturesSettingsSchema.safeParse({ ...DEFAULT_FUTURES_SETTINGS, maintenanceMarginRate: '-0.01' })
        .success,
    ).toBe(false);
    // Settings saved before Phase 18 have no futures part: the defaults stand in.
    const older = PracticeSettingsSchema.parse(DEFAULT_PRACTICE_SETTINGS);
    expect(older.futures).toBeUndefined();
    expect(futuresSettingsOf(older)).toEqual(DEFAULT_FUTURES_SETTINGS);
    expect(futuresSettingsOf(null)).toEqual(DEFAULT_FUTURES_SETTINGS);
    const own = { ...DEFAULT_FUTURES_SETTINGS, startingBalance: '500' };
    expect(futuresSettingsOf({ futures: own })).toEqual(own);
    expect(DEFAULT_FUTURES_AUTO_RULES).toMatchObject({
      directions: ['long', 'short'],
      leverage: 1,
      sizing: 'fixed',
      amount: 10,
    });
  });

  it('give older messages their spot defaults, and carry futures fields when present', () => {
    const decision = {
      id: ID,
      setupId: ID,
      instrumentId: INSTRUMENT,
      pattern: 'htf_order_block',
      outcome: 'placed',
      reason: null,
      orderId: ID,
      order: { quantity: '0.1', limitPrice: '100', stop: '95', target: '115' },
      strategyVersion: 1,
      decidedAt: 1,
    };
    expect(AutoDecisionSchema.parse(decision)).toMatchObject({
      kind: 'spot',
      direction: null,
      testnet: null,
    });
    expect(AutoDecisionSchema.parse({ ...decision, kind: 'futures', direction: 'short' })).toMatchObject({
      kind: 'futures',
      direction: 'short',
    });
    expect(PracticeAutomaticMessageSchema.parse({ event: 'stopped', cancelled: 2 })).toEqual({
      event: 'stopped',
      cancelled: 2,
      kind: 'spot',
    });
    expect(PracticeAutomaticMessageSchema.parse({ event: 'closed', kind: 'futures', closed: 1 })).toEqual({
      event: 'closed',
      kind: 'futures',
      closed: 1,
    });
    expect(
      PracticeAutomaticMessageSchema.safeParse({ event: 'closed', kind: 'spot', closed: 1 }).success,
    ).toBe(false);
    const account = {
      id: ID,
      venue: 'binance',
      startingBalances: { USDT: '10000' },
      resetEpoch: 0,
      balances: [],
    };
    expect(PracticeAccountSchema.parse(account).kind).toBe('spot');
    expect(
      FuturesAccountViewSchema.safeParse({
        account: { ...account, kind: 'futures' },
        available: '9949.95',
        reserved: '0',
        marginInUse: '50',
        unrealisedPnl: '-0.1',
        equity: '9999.85',
        settings: DEFAULT_FUTURES_SETTINGS,
      }).success,
    ).toBe(true);
    const practiceOrder = {
      id: ID,
      clientOrderId: 'c-1',
      venue: 'binance',
      instrumentId: INSTRUMENT,
      side: 'sell',
      type: 'market',
      quantity: '1',
      limitPrice: null,
      stopPrice: null,
      filledQuantity: '1',
      averagePrice: '80',
      status: 'filled',
      refusalReason: null,
      parentId: null,
      ocoGroup: null,
      source: 'liquidation',
      setupId: null,
      underlyingClosed: false,
      createdAt: 1,
      updatedAt: 1,
    };
    expect(PracticeOrderSchema.parse(practiceOrder)).toMatchObject({
      reduceOnly: false,
      leverage: null,
      source: 'liquidation',
    });
    const position = {
      id: ID,
      accountId: ID,
      venue: 'binance',
      instrumentId: INSTRUMENT,
      side: 'long',
      quantity: '0',
      entryPrice: '100',
      leverage: 5,
      margin: '0',
      liquidationPrice: '80.402010050251',
      status: 'liquidated',
      realisedPnl: '-19.965',
      fees: '0.085',
      lastPrice: null,
      unrealisedPnl: null,
      openedAt: 1,
      closedAt: 2,
    };
    expect(PracticePositionMessageSchema.safeParse({ position }).success).toBe(true);
    expect(FuturesPositionSchema.safeParse({ ...position, leverage: 6 }).success).toBe(false);
  });

  it('explain the new refusals, and let an exit alert watch liquidations', () => {
    for (const r of ['leverage', 'side', 'no_position'] as const) {
      expect(REFUSAL_REASONS).toContain(r);
      expect(REFUSAL_TEXT[r].length).toBeGreaterThan(10);
    }
    expect(AlertConditionSchema.safeParse({ kind: 'practice_exit', on: ['liquidation'] }).success).toBe(true);
    expect(AlertConditionSchema.safeParse({ kind: 'practice_exit', on: ['margin_call'] }).success).toBe(
      false,
    );
  });
});
