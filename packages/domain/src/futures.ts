import { dec, type DecimalString } from './decimal.js';

/**
 * A simulated futures position's liquidation price (REQUIREMENTS §11 revision 9, ADR 029): the price
 * at which its margin plus its unrealised result equals the maintenance margin.
 *
 * - long: entry × (1 − 1/leverage) ÷ (1 − m)
 * - short: entry × (1 + 1/leverage) ÷ (1 + m)
 *
 * `m` is the maintenance margin rate as a fraction ("0.005" is 0.5 %). Every opening fill of a
 * position uses its one leverage, so the margin is always entry × quantity ÷ leverage and the
 * formula needs no quantity. Rounded half-up to 12 decimals. A long at 1× gives 0: it is never
 * liquidated.
 */
export function liquidationPrice(
  side: 'long' | 'short',
  entry: DecimalString,
  leverage: number,
  maintenanceRate: DecimalString,
): DecimalString {
  if (!Number.isInteger(leverage) || leverage < 1)
    throw new RangeError('leverage must be a whole number from 1');
  const e = dec(entry);
  const m = dec(maintenanceRate);
  if (m.lt(0) || m.gte(1)) throw new RangeError('the maintenance rate must be at least 0 and below 1');
  const inverse = dec(1).div(leverage);
  const price =
    side === 'long'
      ? e.times(dec(1).minus(inverse)).div(dec(1).minus(m))
      : e.times(dec(1).plus(inverse)).div(dec(1).plus(m));
  return price.round(12).toString();
}
