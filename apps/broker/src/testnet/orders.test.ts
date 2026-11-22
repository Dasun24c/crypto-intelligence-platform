import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  advance,
  canMove,
  FINAL_STATUSES,
  type OrderState,
  platformStatus,
  sameAsVenue,
  type VenueReport,
} from './orders.js';

const sending: OrderState = {
  status: 'sending',
  executedQuantity: '0',
  cumulativeQuote: '0',
  venueStatus: null,
  venueOrderId: null,
  venueUpdatedAt: null,
};
const report = (venueStatus: string, executed: string, quote: string, at = 1): VenueReport => ({
  venueStatus,
  executedQuantity: executed,
  cumulativeQuote: quote,
  venueOrderId: '42',
  at,
});

describe('the test-network order state machine (TRD-15)', () => {
  it('maps the venue’s statuses', () => {
    expect(platformStatus('NEW')).toBe('open');
    expect(platformStatus('PARTIALLY_FILLED')).toBe('partially_filled');
    expect(platformStatus('FILLED')).toBe('filled');
    expect(platformStatus('CANCELED')).toBe('cancelled');
    expect(platformStatus('EXPIRED')).toBe('expired');
    expect(platformStatus('EXPIRED_IN_MATCH')).toBe('expired');
    expect(platformStatus('REJECTED')).toBe('rejected');
    expect(platformStatus('PENDING_CANCEL')).toBeNull();
  });

  it('follows an order through its life: placed, partly filled, filled', () => {
    const open = advance(sending, report('NEW', '0', '0'))!;
    expect(open).toMatchObject({ status: 'open', venueOrderId: '42' });
    const partly = advance(open, report('PARTIALLY_FILLED', '0.4', '40', 2))!;
    expect(partly).toMatchObject({
      status: 'partially_filled',
      executedQuantity: '0.4',
      cumulativeQuote: '40',
    });
    const more = advance(partly, report('PARTIALLY_FILLED', '0.7', '70.3', 3))!;
    expect(more.executedQuantity).toBe('0.7');
    const filled = advance(more, report('FILLED', '1', '100.3', 4))!;
    expect(filled.status).toBe('filled');
    // A final order never changes again.
    expect(advance(filled, report('CANCELED', '1', '100.3', 5))).toBeNull();
  });

  it('never moves backwards: a late answer after the stream said more is ignored', () => {
    const partly = advance(sending, report('PARTIALLY_FILLED', '0.4', '40'))!;
    expect(advance(partly, report('NEW', '0', '0'))).toBeNull();
    const cancelled = advance(partly, report('CANCELED', '0.4', '40'))!;
    expect(cancelled.status).toBe('cancelled');
    expect(advance(cancelled, report('PARTIALLY_FILLED', '0.4', '40'))).toBeNull();
    // The same report twice changes nothing the second time.
    expect(advance(partly, report('PARTIALLY_FILLED', '0.4', '40'))).toBeNull();
  });

  it('lets the venue’s word revive an order thought never placed', () => {
    const lost: OrderState = { ...sending, status: 'not_placed' };
    expect(advance(lost, report('FILLED', '1', '100'))?.status).toBe('filled');
  });

  it('delivered in any order, and some twice, the reports end where the venue’s last one says (property)', () => {
    // A life of the order on the venue: fills that only grow, ending filled or cancelled. The three
    // sources (answer, stream, reconciliation) can deliver its reports in any order, some twice.
    const life = fc.array(fc.integer({ min: 1, max: 30 }), { maxLength: 6 }).chain((steps) => {
      const n = steps.length + 2 + 2;
      return fc.tuple(
        fc.constant(steps),
        fc.constantFrom('FILLED', 'CANCELED'),
        fc.shuffledSubarray([...Array(n).keys()], { minLength: n, maxLength: n }),
      );
    });
    fc.assert(
      fc.property(life, ([steps, end, order]) => {
        let filled = 0;
        const reports: VenueReport[] = [report('NEW', '0', '0', 0)];
        for (const s of steps) {
          filled = Math.min(filled + s, 99);
          reports.push(report('PARTIALLY_FILLED', String(filled / 100), String(filled), reports.length));
        }
        const last =
          end === 'FILLED'
            ? report('FILLED', '1', '100', reports.length)
            : report('CANCELED', String(filled / 100), String(filled), reports.length);
        reports.push(last);
        const delivered = [...reports, reports[0]!, reports[reports.length - 1]!];
        let state = sending;
        for (const i of order) {
          const next = advance(state, delivered[i]!);
          if (next) {
            // Never backwards.
            expect(Number(next.executedQuantity)).toBeGreaterThanOrEqual(Number(state.executedQuantity));
            state = next;
          }
        }
        expect(FINAL_STATUSES.has(state.status)).toBe(true);
        expect(state.status).toBe(platformStatus(last.venueStatus));
        expect(state.executedQuantity).toBe(String(Number(last.executedQuantity)));
      }),
      { numRuns: 500 },
    );
  });

  it('allows only the platform’s own transitions, and compares with the venue', () => {
    expect(canMove('new', 'sending')).toBe(true);
    expect(canMove('sending', 'unknown')).toBe(true);
    expect(canMove('unknown', 'not_placed')).toBe(true);
    expect(canMove('open', 'reset')).toBe(true);
    expect(canMove('filled', 'cancelled')).toBe(false);
    expect(canMove('new', 'filled')).toBe(false);
    const state = { status: 'partially_filled' as const, executedQuantity: '0.4', cumulativeQuote: '40.00' };
    expect(
      sameAsVenue(state, {
        venueStatus: 'PARTIALLY_FILLED',
        executedQuantity: '0.40000000',
        cumulativeQuote: '40',
      }),
    ).toBe(true);
    expect(sameAsVenue(state, { venueStatus: 'FILLED', executedQuantity: '1', cumulativeQuote: '100' })).toBe(
      false,
    );
  });
});
