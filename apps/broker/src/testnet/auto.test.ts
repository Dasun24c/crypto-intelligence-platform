import { DEFAULT_TESTNET_LIMITS } from '@cip/contracts';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { type AutoCheckInput, autoChecks, autoEntryId, exitIds, exitStateOf } from './auto.js';

const NOW = Date.UTC(2026, 10, 22, 8);
const BTC = {
  symbol: 'BTCUSDT',
  base: 'BTC',
  quote: 'USDT',
  tickSize: '0.01',
  stepSize: '0.00001',
  minQty: '0.00001',
  maxQty: '9000',
  minNotional: '5',
};

/** A decision that passes every check: 10 USDT at 59,200, the test network 0.005 % away. */
const ok = (o: Partial<AutoCheckInput> = {}): AutoCheckInput => ({
  now: NOW,
  decidedAt: NOW - 500,
  setupEnded: false,
  switchedOn: true,
  connected: true,
  pair: BTC,
  testnetAsk: '59201.13',
  livePrice: '59203.99',
  killSwitch: false,
  practice: { quantity: '0.000168', price: '59200.005' },
  limits: DEFAULT_TESTNET_LIMITS,
  openOrders: 0,
  dayLoss: '0',
  freeQuote: '10000',
  takerFee: '0.001',
  ...o,
});

describe('the checks before an automatic test-network buy (ADR 028, criterion 17.4)', () => {
  it('sends the practice buy, rounded to the test network’s steps, and records the price gap', () => {
    expect(autoChecks(ok())).toEqual({
      reason: null,
      gapPct: '0.0048',
      price: '59200',
      quantity: '0.00016',
      value: '9.472',
    });
  });

  it('checks in ADR 028’s order: the first that fails is the reason', () => {
    const late = ok({ decidedAt: NOW - 121_000 });
    expect(autoChecks({ ...late, setupEnded: true, killSwitch: true }).reason).toBe('too_late');
    expect(autoChecks(ok({ setupEnded: true, switchedOn: false })).reason).toBe('setup_ended');
    expect(autoChecks(ok({ switchedOn: false, connected: false })).reason).toBe('switched_off');
    expect(autoChecks(ok({ connected: false, pair: null })).reason).toBe('not_connected');
    expect(autoChecks(ok({ pair: null, testnetAsk: null })).reason).toBe('not_test_pair');
    expect(autoChecks(ok({ testnetAsk: null })).reason).toBe('no_price');
    expect(autoChecks(ok({ testnetAsk: '60000', killSwitch: true })).reason).toBe('price_gap');
    expect(autoChecks(ok({ killSwitch: true })).reason).toBe('kill_switch');
    expect(autoChecks(ok({ practice: { quantity: '0.00005', price: '59200' } })).reason).toBe('min_value');
    expect(autoChecks(ok({ openOrders: 5 })).reason).toBe('too_many_open_orders');
    expect(autoChecks(ok({ dayLoss: '200' })).reason).toBe('daily_loss');
    expect(autoChecks(ok({ freeQuote: '9.48' })).reason).toBe('balance');
  });

  it('skips a buy whose test-network price is more than 1 % from the live market’s (N5)', () => {
    // 1 % exactly is allowed; just over is not. The gap is recorded either way.
    expect(autoChecks(ok({ testnetAsk: '100', livePrice: '99.01' })).reason).toBeNull(); // 0.9999 %
    expect(autoChecks(ok({ testnetAsk: '100', livePrice: '98.99' })).reason).toBe('price_gap'); // 1.0203 %
    expect(autoChecks(ok({ testnetAsk: '101', livePrice: '100' })).gapPct).toBe('1');
    expect(autoChecks(ok({ testnetAsk: '101', livePrice: '100' })).reason).not.toBe('price_gap');
    expect(autoChecks(ok({ testnetAsk: '98.9', livePrice: '100' }))).toMatchObject({
      reason: 'price_gap',
      gapPct: '1.1',
    });
  });

  it('caps a risk-sized buy by the order value limit (N4)', () => {
    const r = autoChecks(ok({ practice: { quantity: '0.0084', price: '59200' } }));
    expect(r).toMatchObject({ reason: null, quantity: '0.00168' });
    expect(Number(r.value)).toBeLessThanOrEqual(100);
  });

  it('never sends a buy worth more than the order value limit, whatever the practice buy (property)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5_000_000 }),
        fc.integer({ min: 100, max: 10_000_000 }),
        (qtyUnits, priceCents) => {
          const r = autoChecks(
            ok({
              practice: { quantity: String(qtyUnits / 100_000), price: String(priceCents / 100) },
              testnetAsk: String(priceCents / 100),
              livePrice: String(priceCents / 100),
              freeQuote: '1000000',
            }),
          );
          if (r.reason === null) expect(Number(r.value)).toBeLessThanOrEqual(100);
        },
      ),
    );
  });
});

describe('derived ids: one buy per decision, one exit per buy (criterion 17.5)', () => {
  it('gives the same ids for the same decision or buy, and different ones otherwise', () => {
    const d = '01a2c3d4-0000-7000-8000-000000000001';
    expect(autoEntryId(d)).toBe(autoEntryId(d));
    expect(autoEntryId(d)).not.toBe(autoEntryId(d.replace(/1$/, '2')));
    const a = exitIds(autoEntryId(d));
    expect(new Set([a.list, a.stop, a.target, a.market]).size).toBe(4);
    expect(exitIds(autoEntryId(d))).toEqual(a);
    // Every id is a client order id the venue accepts: a UUID, 36 characters.
    for (const id of [autoEntryId(d), ...Object.values(a)]) expect(id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('an exit’s state from its two halves', () => {
  type Leg = Parameters<typeof exitStateOf>[0][number];
  const stop = (status: Leg['status'], executed = '0'): Leg => ({
    role: 'exit_stop',
    status,
    executed_quantity: executed,
  });
  const target = (status: Leg['status'], executed = '0'): Leg => ({
    role: 'exit_target',
    status,
    executed_quantity: executed,
  });

  it('is open while a half works, and done once a half sold and both ended', () => {
    expect(exitStateOf([stop('open'), target('open')], 'sending')).toEqual({ status: 'open', soldBy: null });
    expect(exitStateOf([stop('expired'), target('filled', '0.00015')], 'open')).toEqual({
      status: 'done',
      soldBy: 'target',
    });
    expect(exitStateOf([stop('filled', '0.00015'), target('expired')], 'open')).toEqual({
      status: 'done',
      soldBy: 'stop',
    });
    // The target part-filled and the stop expired, the target still working: open, sold by the target.
    expect(exitStateOf([stop('expired'), target('partially_filled', '0.00005')], 'open')).toEqual({
      status: 'open',
      soldBy: 'target',
    });
  });

  it('is cancelled, not placed, reset or rejected as its halves say, and keeps its state while they are on their way', () => {
    expect(exitStateOf([stop('cancelled'), target('cancelled')], 'open').status).toBe('cancelled');
    expect(exitStateOf([stop('not_placed'), target('not_placed')], 'unknown').status).toBe('not_placed');
    expect(exitStateOf([stop('reset'), target('reset')], 'open').status).toBe('reset');
    expect(exitStateOf([stop('rejected'), target('rejected')], 'sending').status).toBe('rejected');
    expect(exitStateOf([stop('unknown'), target('unknown')], 'unknown').status).toBe('unknown');
    expect(exitStateOf([], 'new').status).toBe('new');
  });
});
