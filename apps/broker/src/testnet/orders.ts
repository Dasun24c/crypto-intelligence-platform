import type { TestnetOrderStatus } from '@cip/contracts';
import { dec } from '@cip/domain';

/**
 * The test-network order state machine (TRD-15, ADR 027), pure. The venue decides what happens to an
 * order; the platform follows what it reports, from three sources that can arrive in any order (the
 * answer to the request, the user-data stream, and reconciliation): a report is applied only when it
 * is newer than what is known, so a late or repeated report never moves an order backwards.
 */

/** The venue's order statuses (Binance `X` / `status`) as the platform's. */
const VENUE_STATUS: Readonly<Record<string, TestnetOrderStatus>> = {
  NEW: 'open',
  PENDING_NEW: 'open',
  PARTIALLY_FILLED: 'partially_filled',
  FILLED: 'filled',
  CANCELED: 'cancelled',
  REJECTED: 'rejected',
  EXPIRED: 'expired',
  EXPIRED_IN_MATCH: 'expired',
};

export function platformStatus(venueStatus: string): TestnetOrderStatus | null {
  return VENUE_STATUS[venueStatus] ?? null;
}

/** States nothing moves an order out of. `not_placed` is not one: the venue's word overrides it. */
export const FINAL_STATUSES: ReadonlySet<TestnetOrderStatus> = new Set([
  'filled',
  'cancelled',
  'expired',
  'rejected',
  'refused',
  'reset',
]);

const RANK: Readonly<Record<TestnetOrderStatus, number>> = {
  new: 0,
  sending: 0,
  unknown: 0,
  not_placed: 0,
  open: 1,
  partially_filled: 2,
  filled: 3,
  cancelled: 3,
  expired: 3,
  rejected: 3,
  refused: 3,
  reset: 3,
};

/** Which transitions the platform can make, from each state (the venue's reports aside). */
export const TRANSITIONS: Readonly<Record<TestnetOrderStatus, readonly TestnetOrderStatus[]>> = {
  new: ['sending', 'refused', 'cancelled'],
  sending: ['open', 'partially_filled', 'filled', 'cancelled', 'expired', 'rejected', 'unknown'],
  unknown: ['open', 'partially_filled', 'filled', 'cancelled', 'expired', 'rejected', 'not_placed'],
  not_placed: ['open', 'partially_filled', 'filled', 'cancelled', 'expired', 'rejected'],
  open: ['partially_filled', 'filled', 'cancelled', 'expired', 'reset'],
  partially_filled: ['partially_filled', 'filled', 'cancelled', 'expired', 'reset'],
  filled: [],
  cancelled: [],
  expired: [],
  rejected: [],
  refused: [],
  reset: [],
};

export const canMove = (from: TestnetOrderStatus, to: TestnetOrderStatus): boolean =>
  TRANSITIONS[from].includes(to);

export interface OrderState {
  status: TestnetOrderStatus;
  executedQuantity: string;
  cumulativeQuote: string;
  venueStatus: string | null;
  venueOrderId: string | null;
  /** The venue's time of its latest change (ms). */
  venueUpdatedAt: number | null;
}

/** What the venue says about an order, from any of the three sources. */
export interface VenueReport {
  venueStatus: string;
  executedQuantity: string;
  cumulativeQuote: string;
  venueOrderId: string;
  at: number;
}

/**
 * The order after a venue report, or null when the report says nothing newer: a final order stays
 * as it is; the filled quantity never goes down; at the same filled quantity, the status only moves
 * forward (open, then partly filled, then a final state).
 */
export function advance(current: OrderState, report: VenueReport): OrderState | null {
  const next = platformStatus(report.venueStatus);
  if (!next || FINAL_STATUSES.has(current.status)) return null;
  const exec = dec(report.executedQuantity);
  const known = dec(current.executedQuantity);
  if (exec.lt(known)) return null;
  if (exec.eq(known)) {
    if (RANK[next] < RANK[current.status]) return null;
    if (
      next === current.status &&
      current.venueOrderId === report.venueOrderId &&
      dec(report.cumulativeQuote).eq(current.cumulativeQuote)
    )
      return null;
  }
  return {
    status: next,
    executedQuantity: exec.toString(),
    cumulativeQuote: dec(report.cumulativeQuote).toString(),
    venueStatus: report.venueStatus,
    venueOrderId: report.venueOrderId,
    venueUpdatedAt: Math.max(current.venueUpdatedAt ?? 0, report.at),
  };
}

/**
 * Whether the platform's view of an order equals the venue's (criterion 15.1): the same status, the
 * same filled quantity and the same filled value.
 */
export function sameAsVenue(
  platform: Pick<OrderState, 'status' | 'executedQuantity' | 'cumulativeQuote'>,
  venue: { venueStatus: string; executedQuantity: string; cumulativeQuote: string },
): boolean {
  return (
    platformStatus(venue.venueStatus) === platform.status &&
    dec(venue.executedQuantity).eq(platform.executedQuantity) &&
    dec(venue.cumulativeQuote).eq(platform.cumulativeQuote)
  );
}
