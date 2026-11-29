import { describe, expect, it } from 'vitest';
import { liquidationPrice } from './futures.js';

describe('liquidationPrice (ADR 029)', () => {
  it('is where margin plus the unrealised result meets the maintenance margin', () => {
    // Long at 5×: 100 × 0.8 ÷ 0.995; short at 5×: 100 × 1.2 ÷ 1.005.
    expect(liquidationPrice('long', '100', 5, '0.005')).toBe('80.402010050251');
    expect(liquidationPrice('short', '100', 5, '0.005')).toBe('119.402985074627');
    expect(liquidationPrice('long', '100', 2, '0.005')).toBe('50.251256281407');
    // With no maintenance margin a long at 2× goes at half its entry, a short at 1.5 times it.
    expect(liquidationPrice('long', '100', 2, '0')).toBe('50');
    expect(liquidationPrice('short', '100', 2, '0')).toBe('150');
  });

  it('never liquidates a long at 1×, and liquidates a short at 1× only if the price about doubles', () => {
    expect(liquidationPrice('long', '59200.5', 1, '0.005')).toBe('0');
    expect(liquidationPrice('short', '100', 1, '0.005')).toBe('199.004975124378');
  });

  it('refuses a leverage that is not a whole number from 1, and a rate outside [0, 1)', () => {
    expect(() => liquidationPrice('long', '100', 0, '0.005')).toThrow(RangeError);
    expect(() => liquidationPrice('long', '100', 2.5, '0.005')).toThrow(RangeError);
    expect(() => liquidationPrice('long', '100', 2, '1')).toThrow(RangeError);
    expect(() => liquidationPrice('long', '100', 2, '-0.1')).toThrow(RangeError);
  });
});
