import {
  AUTO_TESTNET_UNAVAILABLE,
  AUTO_TESTNET_UNAVAILABLE_TEXT,
  type AutoDecisionTestnet,
  type AutoTestnetUnavailable,
  TESTNET_AUTO_REASON_TEXT,
  TESTNET_AUTO_REASONS,
  TESTNET_NO_EXIT_TEXT,
  type TestnetAutoReason,
  type TestnetListStatus,
  type TestnetOrder,
} from '@cip/contracts';
import { dec, isDecimalString } from '@cip/domain';
import { formatDecimal } from './decimal.js';

/**
 * Automatic trading on the test network in the app (Phase 17, ADR 028): how the copy of an automatic
 * practice buy, its exit and the exit's legs are described. Test funds on Binance's test exchange.
 */

const amount = (v: string | null) => (v === null ? '—' : formatDecimal(v));

const TYPE_LABEL: Readonly<Record<TestnetOrder['type'], string>> = {
  market: 'Market',
  limit: 'Limit',
  stop_loss: 'Stop',
  limit_maker: 'Limit maker',
};

/** An exit leg's part in its trade: the stop or the target of the exit, or the market sell. */
export const TESTNET_ROLE_LABEL: Readonly<Record<Exclude<TestnetOrder['role'], 'entry'>, string>> = {
  exit_stop: 'Exit: stop',
  exit_target: 'Exit: target',
  exit_market: 'Exit: market sell',
};

/** "Market" or "Limit", or an exit leg's part ("Exit: stop"). */
export function testnetOrderKind(o: Pick<TestnetOrder, 'type' | 'role'>): string {
  return o.role === 'entry' ? TYPE_LABEL[o.type] : TESTNET_ROLE_LABEL[o.role];
}

/**
 * The two halves of an automatic buy's exit, one order list on the test exchange. Only stopping
 * automatic trading and the admin's kill switch cancel them (proposal 004 §4.3): the api refuses to
 * cancel an order of a list on its own. A market sell that replaced a refused exit is an order like
 * any other.
 */
export const isExitLeg = (o: Pick<TestnetOrder, 'role' | 'orderListId'>): boolean =>
  o.role === 'exit_stop' || o.role === 'exit_target' || o.orderListId !== null;

const ROLE_NOUN: Readonly<Record<Exclude<TestnetOrder['role'], 'entry'>, string>> = {
  exit_stop: 'stop',
  exit_target: 'target',
  exit_market: 'market sell',
};

/** An order in a few words, for its buttons' names: "BTCUSDT buy order", "BTCUSDT automatic stop". */
export function testnetOrderName(o: Pick<TestnetOrder, 'symbol' | 'side' | 'source' | 'role'>): string {
  if (o.source !== 'auto') return `${o.symbol} ${o.side} order`;
  return `${o.symbol} automatic ${o.role === 'entry' ? o.side : ROLE_NOUN[o.role]}`;
}

/** The price column: a limit's price, a stop leg's trigger ("Stop 57,000"), or "Market". */
export function testnetOrderPrice(o: Pick<TestnetOrder, 'type' | 'limitPrice' | 'stopPrice'>): string {
  if (o.type === 'stop_loss') return `Stop ${amount(o.stopPrice)}`;
  if (o.type === 'market') return 'Market';
  return amount(o.limitPrice);
}

/** How an exit's state reads after its prices. */
const EXIT_STATUS: Readonly<Record<TestnetListStatus, string>> = {
  new: 'being placed',
  sending: 'being placed',
  unknown: 'no answer yet: checking with the test network',
  open: 'open',
  done: 'done',
  cancelled: 'cancelled',
  rejected: 'refused by the test network',
  not_placed: 'not placed yet: sending it again',
  reset: 'reset by the venue',
};

/**
 * An automatic buy's exit in one line, "Exit: stop at 57,000, target at 63,000 (open)", with the half
 * that sold once it is done; or why the buy has none. Null for other orders, and for a buy that has
 * neither yet (it has not filled).
 */
export function testnetExitText(o: Pick<TestnetOrder, 'source' | 'role' | 'exit' | 'noExit'>): string | null {
  if (o.source !== 'auto' || o.role !== 'entry') return null;
  if (o.noExit) return TESTNET_NO_EXIT_TEXT[o.noExit];
  const e = o.exit;
  if (!e) return null;
  let status = EXIT_STATUS[e.status];
  if (e.status === 'done' && e.soldBy) status = `done: sold by the ${e.soldBy}`;
  else if (e.status === 'rejected' && e.venueError) status = `${status}: ${e.venueError}`;
  return `Exit: stop at ${formatDecimal(e.stopPrice)}, target at ${formatDecimal(e.targetPrice)} (${status})`;
}

/** Why an automatic buy was not copied to the test network, in words; a reason it does not know, as it came. */
export function testnetAutoReasonText(reason: string | null): string {
  if (reason !== null && (TESTNET_AUTO_REASONS as readonly string[]).includes(reason))
    return TESTNET_AUTO_REASON_TEXT[reason as TestnetAutoReason];
  return reason ?? 'No reason was recorded.';
}

/** A placed decision's test-network part: sent, waiting to be sent, or not sent and why. */
export function decisionTestnetText(t: Pick<AutoDecisionTestnet, 'state' | 'reason'>): string {
  switch (t.state) {
    case 'sent':
      return 'Also sent to the test network';
    case 'pending':
      return 'Waiting to be sent to the test network';
    case 'not_sent':
      return `Not sent to the test network: ${testnetAutoReasonText(t.reason)}`;
  }
}

/**
 * "Price gap 0.01 %": how far the test network's price was from the live market's when the buy was
 * checked, either way, to two decimals.
 */
export function priceGapText(pct: string): string {
  const value = pct.trim();
  if (!isDecimalString(value)) return `Price gap ${pct} %`;
  const gap = dec(value).abs();
  const shown = gap.round(2);
  if (shown.eq(0) && gap.gt(0)) return 'Price gap under 0.01 %';
  return `Price gap ${formatDecimal(shown.toString())} %`;
}

export const isAutoTestnetUnavailable = (v: unknown): v is AutoTestnetUnavailable =>
  typeof v === 'string' && (AUTO_TESTNET_UNAVAILABLE as readonly string[]).includes(v);

/** Why the test-network copy cannot be switched on, in words. */
export function autoTestnetUnavailableText(reason: AutoTestnetUnavailable | null): string {
  return reason ? AUTO_TESTNET_UNAVAILABLE_TEXT[reason] : 'It cannot be switched on right now.';
}
