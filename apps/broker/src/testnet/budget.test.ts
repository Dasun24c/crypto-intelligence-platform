import { describe, expect, it } from 'vitest';
import { BudgetExceeded, RateBudget } from './budget.js';

/** A clock the test moves, and a sleep that moves it (no real waiting). */
function clock(start: number) {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms: number) => {
      now += ms;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

const headers = (h: Record<string, string>) => ({ get: (name: string) => h[name.toLowerCase()] ?? null });

describe('the rate budget (TRD-15, criterion 15.6)', () => {
  it('spends at most the headroom of each window, and a burst waits for the next window', async () => {
    const c = clock(Date.UTC(2026, 10, 22, 10, 0, 0, 0));
    const budget = new RateBudget(
      { weightPerMinute: 6000, ordersPer10s: 50, ordersPerDay: 160_000 },
      c.now,
      0.8,
      c.sleep,
    );
    const sent: number[] = [];
    for (let i = 0; i < 120; i++) {
      await budget.acquire({ weight: 1, account: 'u1', order: true }, 60_000);
      sent.push(c.now());
    }
    // 40 orders (80 % of 50) per 10-second window, never more.
    const perWindow = new Map<number, number>();
    for (const t of sent) perWindow.set(t - (t % 10_000), (perWindow.get(t - (t % 10_000)) ?? 0) + 1);
    expect(Math.max(...perWindow.values())).toBe(40);
    expect([...perWindow.values()]).toEqual([40, 40, 40]);
    expect(budget.maxWaitMs).toBe(10_000);
  });

  it('counts accounts apart for orders, and request weight together', async () => {
    const c = clock(Date.UTC(2026, 10, 22, 10, 0, 0, 0));
    const budget = new RateBudget(
      { weightPerMinute: 100, ordersPer10s: 5, ordersPerDay: 1000 },
      c.now,
      1,
      c.sleep,
    );
    for (let i = 0; i < 5; i++) await budget.acquire({ weight: 1, account: 'a', order: true });
    expect(budget.waitFor({ weight: 1, account: 'a', order: true })).toBe(10_000);
    expect(budget.waitFor({ weight: 1, account: 'b', order: true })).toBe(0);
    await budget.acquire({ weight: 95 });
    expect(budget.weightUsed()).toBe(100);
    expect(budget.waitFor({ weight: 1 })).toBe(60_000);
  });

  it('takes the venue’s higher counts from its headers', () => {
    const c = clock(Date.UTC(2026, 10, 22, 10, 0, 30, 0));
    const budget = new RateBudget(
      { weightPerMinute: 6000, ordersPer10s: 50, ordersPerDay: 160_000 },
      c.now,
      0.8,
      c.sleep,
    );
    budget.observe(headers({ 'x-mbx-used-weight-1m': '4800', 'x-mbx-order-count-10s': '40' }), 'u1');
    expect(budget.weightUsed()).toBe(4800);
    expect(budget.waitFor({ weight: 1 })).toBe(30_000);
    expect(budget.waitFor({ weight: 0, account: 'u1', order: true })).toBe(10_000);
    // A lower count never lowers what is known.
    budget.observe(headers({ 'x-mbx-used-weight-1m': '10' }));
    expect(budget.weightUsed()).toBe(4800);
  });

  it('stops everything for a Retry-After, and gives up past the longest wait', async () => {
    const c = clock(Date.UTC(2026, 10, 22, 10, 0, 0, 0));
    const budget = new RateBudget(undefined, c.now, 0.8, c.sleep);
    budget.block(30);
    expect(budget.blocked).toBe(30_000);
    await expect(budget.acquire({ weight: 1 }, 5_000)).rejects.toBeInstanceOf(BudgetExceeded);
    c.advance(30_000);
    await budget.acquire({ weight: 1 }, 5_000);
    expect(budget.blocked).toBe(0);
  });
});
