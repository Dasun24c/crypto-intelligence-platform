import {
  TESTNET_AUTO_MAX_GAP_PCT,
  type TestnetAutoReason,
  type TestnetLimits,
  type TestnetListStatus,
} from '@cip/contracts';
import {
  autoEntryQuantity,
  floorToStep,
  priceGapPct,
  type TestnetOrderRow,
  type TestnetPairRules,
  testnetLimitRefusal,
  testnetRuleRefusal,
} from '@cip/db';
import { dec } from '@cip/domain';
import { AUTO_LIVE_WINDOW_MS } from '@cip/paper-engine';
import { nameId } from '../ids.js';

/**
 * Automatic test-network orders (ADR 028): the pure parts the desk uses, so each can be tested on
 * its own. The checks before an automatic buy leaves, the derived ids that make a second buy or a
 * second exit impossible, and an exit's state from its two halves.
 */

/** Everything the checks read, gathered by the desk when it takes a pending decision up. */
export interface AutoCheckInput {
  now: number;
  /** When the practice trader decided it. */
  decidedAt: number;
  setupEnded: boolean;
  switchedOn: boolean;
  /** A verified key with a signed-in session. */
  connected: boolean;
  pair: TestnetPairRules | null;
  /** The test network's best ask, or null when its book is not fresh. */
  testnetAsk: string | null;
  /** The live market's best ask the decision was made on. */
  livePrice: string;
  killSwitch: boolean;
  /** The practice buy: its quantity and limit price. */
  practice: { quantity: string; price: string };
  limits: TestnetLimits;
  openOrders: number;
  dayLoss: string;
  /** The free test balance of the pair's quote asset, and the taker fee as a fraction. */
  freeQuote: string;
  takerFee: string;
}

export interface AutoCheckResult {
  /** The first check that failed, or null: send it. */
  reason: TestnetAutoReason | null;
  /** The gap between the two prices, in %, when the test network's price is known. */
  gapPct: string | null;
  /** The buy as it would be sent: its price, quantity and value. */
  price: string | null;
  quantity: string | null;
  value: string | null;
}

/** ADR 028's checks, in order; the first that fails is the reason recorded and told. */
export function autoChecks(i: AutoCheckInput): AutoCheckResult {
  const gapPct = i.testnetAsk ? priceGapPct(i.testnetAsk, i.livePrice) : null;
  const result = (
    reason: TestnetAutoReason | null,
    o: Partial<Pick<AutoCheckResult, 'price' | 'quantity' | 'value'>> = {},
  ): AutoCheckResult => ({ reason, gapPct, price: null, quantity: null, value: null, ...o });
  if (i.now - i.decidedAt > AUTO_LIVE_WINDOW_MS) return result('too_late');
  if (i.setupEnded) return result('setup_ended');
  if (!i.switchedOn) return result('switched_off');
  if (!i.connected) return result('not_connected');
  if (!i.pair) return result('not_test_pair');
  if (!i.testnetAsk || gapPct === null) return result('no_price');
  if (dec(gapPct).gt(TESTNET_AUTO_MAX_GAP_PCT)) return result('price_gap');
  if (i.killSwitch) return result('kill_switch');
  const price = floorToStep(i.practice.price, i.pair.tickSize);
  const quantity = autoEntryQuantity(i.practice.quantity, price, i.limits.maxOrderValue, i.pair);
  const value = dec(quantity).times(price).toString();
  const sized = { price, quantity, value };
  const rule = testnetRuleRefusal({ type: 'limit', quantity, limitPrice: price }, i.pair, value);
  if (rule) return result(rule, sized);
  const limit = testnetLimitRefusal(
    { side: 'buy', value },
    { limits: i.limits, openOrders: i.openOrders, dayLoss: i.dayLoss, killSwitch: i.killSwitch },
  );
  if (limit) return result(limit, sized);
  if (dec(i.freeQuote).lt(dec(value).times(dec(1).plus(i.takerFee)))) return result('balance', sized);
  return result(null, sized);
}

/** The automatic buy's id for a decision: one decision can never make two buys. */
export const autoEntryId = (decisionId: string): string => nameId(`testnet-entry:${decisionId}`);

/** An automatic buy's exit ids: its order list, its two halves, and the market sell made instead. */
export function exitIds(entryId: string): { list: string; stop: string; target: string; market: string } {
  return {
    list: nameId(`testnet-exit:${entryId}:list`),
    stop: nameId(`testnet-exit:${entryId}:stop`),
    target: nameId(`testnet-exit:${entryId}:target`),
    market: nameId(`testnet-exit:${entryId}:market`),
  };
}

const FINAL: readonly TestnetOrderRow['status'][] = [
  'filled',
  'cancelled',
  'expired',
  'rejected',
  'refused',
  'not_placed',
  'reset',
];

/**
 * An exit's state from its two halves: open while one is working; done once a half sold something
 * and both have ended (`soldBy` names it); cancelled when both ended without selling; not placed when
 * the venue never had either; reset or rejected as the venue said. While either is still on its way
 * (`sending`, `unknown`), the exit keeps its own state.
 */
export function exitStateOf(
  legs: readonly Pick<TestnetOrderRow, 'role' | 'status' | 'executed_quantity'>[],
  current: TestnetListStatus,
): { status: TestnetListStatus; soldBy: 'stop' | 'target' | null } {
  const sold = legs.find((l) => dec(l.executed_quantity).gt(0));
  const soldBy = sold ? (sold.role === 'exit_stop' ? 'stop' : 'target') : null;
  if (!legs.length) return { status: current, soldBy };
  if (legs.every((l) => FINAL.includes(l.status))) {
    if (soldBy) return { status: 'done', soldBy };
    if (legs.every((l) => l.status === 'not_placed')) return { status: 'not_placed', soldBy };
    if (legs.some((l) => l.status === 'reset')) return { status: 'reset', soldBy };
    if (legs.some((l) => l.status === 'rejected')) return { status: 'rejected', soldBy };
    return { status: 'cancelled', soldBy };
  }
  // Open only once no half is still on its way: the venue's answer is applied one half at a time.
  const inTransit = legs.some((l) => l.status === 'new' || l.status === 'sending' || l.status === 'unknown');
  if (!inTransit && legs.some((l) => l.status === 'open' || l.status === 'partially_filled'))
    return { status: 'open', soldBy };
  return { status: current, soldBy };
}
