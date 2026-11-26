import { describe, expect, it } from 'vitest';
import {
  AUTO_TESTNET_UNAVAILABLE_TEXT,
  TESTNET_AUTO_REASON_TEXT,
  TESTNET_NO_EXIT_TEXT,
  type TestnetExit,
} from '@cip/contracts';
import {
  autoTestnetUnavailableText,
  decisionTestnetText,
  isAutoTestnetUnavailable,
  isExitLeg,
  priceGapText,
  testnetAutoReasonText,
  testnetExitText,
  testnetOrderKind,
  testnetOrderName,
  testnetOrderPrice,
} from './testnet.js';

const exit = (extra: Partial<TestnetExit> = {}): TestnetExit => ({
  listId: '019a7600-0000-7000-8000-000000000050',
  status: 'open',
  quantity: '0.000999',
  stopPrice: '57000.00',
  targetPrice: '63000.50',
  soldBy: null,
  venueError: null,
  ...extra,
});
const entry = { source: 'auto', role: 'entry', exit: null, noExit: null } as const;

describe('test-network orders, automatic ones included (Phase 17, ADR 028)', () => {
  it('names a manual order by its type, and an exit leg by its part', () => {
    expect(testnetOrderKind({ type: 'limit', role: 'entry' })).toBe('Limit');
    expect(testnetOrderKind({ type: 'market', role: 'entry' })).toBe('Market');
    expect(testnetOrderKind({ type: 'stop_loss', role: 'exit_stop' })).toBe('Exit: stop');
    expect(testnetOrderKind({ type: 'limit_maker', role: 'exit_target' })).toBe('Exit: target');
    expect(testnetOrderKind({ type: 'market', role: 'exit_market' })).toBe('Exit: market sell');
  });

  it('tells the exit’s two halves, which only the stop button and the kill switch cancel, from other orders', () => {
    const list = '019a7600-0000-7000-8000-000000000050';
    expect(isExitLeg({ role: 'exit_stop', orderListId: list })).toBe(true);
    expect(isExitLeg({ role: 'exit_target', orderListId: list })).toBe(true);
    expect(isExitLeg({ role: 'exit_market', orderListId: null })).toBe(false);
    expect(isExitLeg({ role: 'entry', orderListId: null })).toBe(false);
    const o = { symbol: 'BTCUSDT', side: 'buy', source: 'manual', role: 'entry' } as const;
    expect(testnetOrderName(o)).toBe('BTCUSDT buy order');
    expect(testnetOrderName({ ...o, source: 'auto' })).toBe('BTCUSDT automatic buy');
    expect(testnetOrderName({ ...o, source: 'auto', side: 'sell', role: 'exit_stop' })).toBe(
      'BTCUSDT automatic stop',
    );
    expect(testnetOrderName({ ...o, source: 'auto', side: 'sell', role: 'exit_market' })).toBe(
      'BTCUSDT automatic market sell',
    );
  });

  it('prices a limit by its limit, a stop leg by its trigger, and a market order as such', () => {
    expect(testnetOrderPrice({ type: 'limit', limitPrice: '60000.10', stopPrice: null })).toBe('60,000.1');
    expect(testnetOrderPrice({ type: 'limit_maker', limitPrice: '63000.00', stopPrice: null })).toBe(
      '63,000',
    );
    expect(testnetOrderPrice({ type: 'stop_loss', limitPrice: null, stopPrice: '57000.00' })).toBe(
      'Stop 57,000',
    );
    expect(testnetOrderPrice({ type: 'market', limitPrice: null, stopPrice: null })).toBe('Market');
  });

  it('gives an automatic buy’s exit in one line, with the half that sold, or why there is none', () => {
    expect(testnetExitText({ ...entry, exit: exit() })).toBe(
      'Exit: stop at 57,000, target at 63,000.5 (open)',
    );
    expect(testnetExitText({ ...entry, exit: exit({ status: 'done', soldBy: 'stop' }) })).toBe(
      'Exit: stop at 57,000, target at 63,000.5 (done: sold by the stop)',
    );
    expect(testnetExitText({ ...entry, exit: exit({ status: 'cancelled' }) })).toBe(
      'Exit: stop at 57,000, target at 63,000.5 (cancelled)',
    );
    expect(testnetExitText({ ...entry, exit: exit({ status: 'sending' }) })).toMatch(/\(being placed\)$/);
    expect(
      testnetExitText({
        ...entry,
        exit: exit({ status: 'rejected', venueError: 'Order would trigger immediately.' }),
      }),
    ).toBe(
      'Exit: stop at 57,000, target at 63,000.5 (refused by the test network: Order would trigger immediately.)',
    );
    // Why there is none wins over the exit it had.
    expect(testnetExitText({ ...entry, exit: exit({ status: 'cancelled' }), noExit: 'stopped' })).toBe(
      TESTNET_NO_EXIT_TEXT.stopped,
    );
    expect(testnetExitText({ ...entry, noExit: 'too_small' })).toBe(TESTNET_NO_EXIT_TEXT.too_small);
    // Not yet filled, an exit leg, or a manual order: no line.
    expect(testnetExitText(entry)).toBeNull();
    expect(testnetExitText({ ...entry, role: 'exit_stop', exit: exit() })).toBeNull();
    expect(testnetExitText({ ...entry, source: 'manual', exit: exit() })).toBeNull();
  });
});

describe('a decision’s copy on the test network', () => {
  it('says whether it was sent, is waiting, or why it was not', () => {
    expect(decisionTestnetText({ state: 'sent', reason: null })).toBe('Also sent to the test network');
    expect(decisionTestnetText({ state: 'pending', reason: null })).toBe(
      'Waiting to be sent to the test network',
    );
    expect(decisionTestnetText({ state: 'not_sent', reason: 'price_gap' })).toBe(
      `Not sent to the test network: ${TESTNET_AUTO_REASON_TEXT.price_gap}`,
    );
    // The order checks' reasons are among them.
    expect(testnetAutoReasonText('kill_switch')).toBe(TESTNET_AUTO_REASON_TEXT.kill_switch);
    expect(testnetAutoReasonText('something_new')).toBe('something_new');
    expect(testnetAutoReasonText(null)).toBe('No reason was recorded.');
  });

  it('gives the price gap either way, to two decimals', () => {
    expect(priceGapText('0.0123')).toBe('Price gap 0.01 %');
    expect(priceGapText('-0.456')).toBe('Price gap 0.46 %');
    expect(priceGapText('1.4')).toBe('Price gap 1.4 %');
    expect(priceGapText('0')).toBe('Price gap 0 %');
    expect(priceGapText('0.004')).toBe('Price gap under 0.01 %');
    expect(priceGapText('n/a')).toBe('Price gap n/a %');
  });

  it('says why the switch cannot be on', () => {
    expect(isAutoTestnetUnavailable('no_key')).toBe(true);
    expect(isAutoTestnetUnavailable('ORDER_REFUSED')).toBe(false);
    expect(isAutoTestnetUnavailable(undefined)).toBe(false);
    expect(autoTestnetUnavailableText('not_binance')).toBe(AUTO_TESTNET_UNAVAILABLE_TEXT.not_binance);
    expect(autoTestnetUnavailableText(null)).toBe('It cannot be switched on right now.');
  });
});
