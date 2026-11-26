import { describe, expect, it } from 'vitest';
import { DEFAULT_TESTNET_LIMITS } from '@cip/contracts';
import {
  autoEntryQuantity,
  exitQuantity,
  floorToStep,
  type LossFill,
  priceGapPct,
  realisedLoss,
  splitSymbol,
  testnetLimitRefusal,
  testnetOrderValue,
  testnetRuleRefusal,
  testnetSealLabel,
  utcDayStart,
} from './testnet.js';

const DAY = Date.UTC(2026, 10, 22);
const BTC = { symbol: 'BTCUSDT', base: 'BTC', quote: 'USDT' };
const fill = (
  o: Partial<LossFill> & Pick<LossFill, 'side' | 'price' | 'quantity' | 'tradedAt'>,
): LossFill => ({
  ...BTC,
  quoteQuantity: String(Number(o.price) * Number(o.quantity)),
  commission: '0',
  commissionAsset: 'USDT',
  ...o,
});

describe('the day’s loss on the test network (TRD-16)', () => {
  it('is the realised result of today’s sells by average cost, fees included', () => {
    const fills = [
      // Yesterday: bought 2 BTC at 100 and 200 (average 150), fee 1 USDT.
      fill({ side: 'buy', price: '100', quantity: '1', tradedAt: DAY - 3_600_000, commission: '1' }),
      fill({ side: 'buy', price: '200', quantity: '1', tradedAt: DAY - 1_800_000 }),
      // Today: sold 1 at 120 (cost 150.5), fee 0.12.
      fill({ side: 'sell', price: '120', quantity: '1', tradedAt: DAY + 60_000, commission: '0.12' }),
    ];
    // 120 - 150.5 - 0.12 = -30.62
    expect(realisedLoss(fills, utcDayStart(DAY + 60_000))).toBe('30.62');
    // Yesterday's view: nothing was sold yet.
    expect(realisedLoss(fills.slice(0, 2), DAY - 86_400_000)).toBe('0');
  });

  it('is 0 when the day is ahead, and nets gains against losses', () => {
    const fills = [
      fill({ side: 'buy', price: '100', quantity: '2', tradedAt: DAY + 1 }),
      fill({ side: 'sell', price: '90', quantity: '1', tradedAt: DAY + 2 }),
      fill({ side: 'sell', price: '130', quantity: '1', tradedAt: DAY + 3 }),
    ];
    expect(realisedLoss(fills, DAY)).toBe('0');
    expect(realisedLoss(fills.slice(0, 2), DAY)).toBe('10');
  });

  it('values a fee in the base asset at the fill’s price, and leaves a fee in another asset out', () => {
    const fills = [
      // Bought 1 BTC at 100, fee 0.01 BTC: 0.99 BTC for 100 USDT.
      fill({
        side: 'buy',
        price: '100',
        quantity: '1',
        tradedAt: DAY + 1,
        commission: '0.01',
        commissionAsset: 'BTC',
      }),
      // Sold the 0.99 at 100: 99 back, against 100 paid.
      fill({
        side: 'sell',
        price: '100',
        quantity: '0.99',
        tradedAt: DAY + 2,
        commission: '0.5',
        commissionAsset: 'BNB',
      }),
    ];
    expect(realisedLoss(fills, DAY)).toBe('1');
  });

  it('counts only the part of a sell the platform bought, and its fee', () => {
    // The venue gave 1 BTC of test funds: selling it has no cost to compare with.
    const fills = [
      fill({ side: 'buy', price: '100', quantity: '0.5', tradedAt: DAY + 1 }),
      fill({ side: 'sell', price: '80', quantity: '1', tradedAt: DAY + 2, commission: '0.08' }),
    ];
    // Half the sell is covered: 40 - 50 = -10, and the whole fee 0.08.
    expect(realisedLoss(fills, DAY)).toBe('10.08');
    expect(
      realisedLoss(
        [fill({ side: 'sell', price: '80', quantity: '1', tradedAt: DAY + 2, commission: '0.08' })],
        DAY,
      ),
    ).toBe('0.08');
  });

  it('keeps pairs apart', () => {
    const eth = { symbol: 'ETHUSDT', base: 'ETH', quote: 'USDT' };
    const fills = [
      fill({ side: 'buy', price: '100', quantity: '1', tradedAt: DAY + 1 }),
      fill({ ...eth, side: 'buy', price: '10', quantity: '1', tradedAt: DAY + 2 }),
      fill({ ...eth, side: 'sell', price: '5', quantity: '1', tradedAt: DAY + 3 }),
    ];
    expect(realisedLoss(fills, DAY)).toBe('5');
  });
});

describe('checks before a test-network order leaves (TRD-16)', () => {
  const rules = {
    ...BTC,
    tickSize: '0.01',
    stepSize: '0.00001',
    minQty: '0.00001',
    maxQty: '9000',
    minNotional: '5',
  };

  it('values an order at its limit price, or a market order at the best opposite price', () => {
    expect(testnetOrderValue({ type: 'limit', quantity: '0.001', limitPrice: '60000' }, null)).toBe('60');
    expect(testnetOrderValue({ type: 'market', quantity: '0.001', limitPrice: null }, '60010.5')).toBe(
      '60.0105',
    );
    expect(testnetOrderValue({ type: 'market', quantity: '0.001', limitPrice: null }, null)).toBeNull();
  });

  it('checks the venue’s steps, its quantity range and its minimum value', () => {
    const order = (quantity: string, limitPrice: string | null = '60000') => ({
      type: limitPrice ? ('limit' as const) : ('market' as const),
      quantity,
      limitPrice,
    });
    expect(testnetRuleRefusal(order('0.001'), rules, '60')).toBeNull();
    expect(testnetRuleRefusal(order('0.000015'), rules, '0.9')).toBe('quantity_step');
    expect(testnetRuleRefusal(order('10000'), rules, '600000000')).toBe('quantity_range');
    expect(testnetRuleRefusal(order('0.001', '60000.005'), rules, '60')).toBe('price_step');
    expect(testnetRuleRefusal(order('0.00005'), rules, '3')).toBe('min_value');
    expect(testnetRuleRefusal(order('0.001', null), rules, null)).toBe('no_price');
  });

  it('applies the limits: the kill switch, the value, the open orders, and for a buy the day’s loss', () => {
    const ctx = { limits: DEFAULT_TESTNET_LIMITS, openOrders: 0, dayLoss: '0', killSwitch: false };
    expect(testnetLimitRefusal({ side: 'buy', value: '100' }, ctx)).toBeNull();
    expect(testnetLimitRefusal({ side: 'buy', value: '100.01' }, ctx)).toBe('over_order_value');
    expect(testnetLimitRefusal({ side: 'buy', value: '10' }, { ...ctx, openOrders: 5 })).toBe(
      'too_many_open_orders',
    );
    expect(testnetLimitRefusal({ side: 'buy', value: '10' }, { ...ctx, dayLoss: '200' })).toBe('daily_loss');
    // A sell after the day's loss is allowed: the user can get out.
    expect(testnetLimitRefusal({ side: 'sell', value: '10' }, { ...ctx, dayLoss: '250' })).toBeNull();
    expect(testnetLimitRefusal({ side: 'sell', value: '10' }, { ...ctx, killSwitch: true })).toBe(
      'kill_switch',
    );
    expect(testnetLimitRefusal({ side: 'buy', value: null }, ctx)).toBe('no_price');
  });

  it('names sealed values by kind, user and key pair, and splits USDT symbols', () => {
    expect(testnetSealLabel('api_key', 'u', 'k')).toBe('cip-testnet:v1:api_key:u:k');
    expect(splitSymbol('PAXGUSDT')).toEqual({ base: 'PAXG', quote: 'USDT' });
  });
});

describe('automatic test-network orders (ADR 028)', () => {
  const rules = { stepSize: '0.00001', minQty: '0.00001', minNotional: '5' };

  it('rounds down to a whole number of steps', () => {
    expect(floorToStep('0.000168', '0.00001')).toBe('0.00016');
    expect(floorToStep('59201.129', '0.01')).toBe('59201.12');
    expect(floorToStep('3', '0')).toBe('3');
  });

  it('measures the gap between the test network and the live market in % of the live price (N5)', () => {
    expect(priceGapPct('59201.13', '59203.99')).toBe('0.0048');
    expect(priceGapPct('101', '100')).toBe('1');
    expect(priceGapPct('98.5', '100')).toBe('1.5');
    expect(priceGapPct('100', '0')).toBe('100');
  });

  it('sizes the buy as the practice buy, capped by the order value limit at its price (N4)', () => {
    // 10 USDT at 59,200: the practice buy's quantity, rounded down to the test network's step.
    expect(autoEntryQuantity('0.000168', '59200', '100', rules)).toBe('0.00016');
    // A risk-sized practice buy worth 500 USDT: capped at 100 USDT.
    expect(autoEntryQuantity('0.0084', '59200', '100', rules)).toBe('0.00168');
  });

  it('sells what was bought less a base-asset fee, or nothing when that is too little (17.2)', () => {
    // 0.00016 BTC bought, 0.1 % fee taken in BTC: 0.00015984, rounded down to 0.00015.
    expect(exitQuantity('0.00016', '0.00000016', '58000', rules)).toBe('0.00015');
    // A fee in USDT leaves the whole quantity.
    expect(exitQuantity('0.00016', '0', '58000', rules)).toBe('0.00016');
    // 0.00005 BTC at a 58,000 stop is 2.90 USDT, under the 5 USDT minimum: no exit.
    expect(exitQuantity('0.00005', '0', '58000', rules)).toBeNull();
    expect(exitQuantity('0.00001', '0.00001', '58000', rules)).toBeNull();
  });
});
