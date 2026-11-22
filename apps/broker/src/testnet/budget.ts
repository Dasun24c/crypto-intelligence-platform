/**
 * Keeps the adapter's requests inside the venue's rate limits (TRD-15, criterion 15.6).
 *
 * The venue counts request weight per IP per minute and new orders per account per 10 seconds and per
 * day, in windows aligned to the clock, and reports its counts in response headers. The budget counts
 * the same windows locally, takes the venue's counts when they are higher, and spends at most a share
 * of each limit (`headroom`), so a burst waits for the next window instead of being refused. A `429`
 * or `418` stops everything until its `Retry-After` has passed.
 */

export interface VenueLimits {
  weightPerMinute: number;
  ordersPer10s: number;
  ordersPerDay: number;
}

/** Binance's published spot limits; the venue's own `exchangeInfo` replaces them when read. */
export const DEFAULT_LIMITS: VenueLimits = { weightPerMinute: 6000, ordersPer10s: 50, ordersPerDay: 160_000 };

export class BudgetExceeded extends Error {
  constructor(readonly waitMs: number) {
    super(`the test network's request limits allow no more requests for ${Math.ceil(waitMs / 1000)} s`);
    this.name = 'BudgetExceeded';
  }
}

interface Window {
  start: number;
  used: number;
}

const MINUTE = 60_000;
const TEN_S = 10_000;
const DAY = 86_400_000;

const windowStart = (at: number, size: number) => at - (at % size);

export class RateBudget {
  private limits: VenueLimits;
  private weight: Window = { start: 0, used: 0 };
  private orders10s = new Map<string, Window>();
  private ordersDay = new Map<string, Window>();
  private blockedUntil = 0;
  /** The most any request waited for the budget (ms), for the report. */
  maxWaitMs = 0;

  constructor(
    limits: VenueLimits = DEFAULT_LIMITS,
    private readonly now: () => number = Date.now,
    private readonly headroom = 0.8,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    this.limits = limits;
  }

  setLimits(limits: VenueLimits): void {
    this.limits = limits;
  }

  get current(): VenueLimits {
    return this.limits;
  }

  /** The weight used in this minute, as far as the budget knows. */
  weightUsed(): number {
    const at = this.now();
    return this.weight.start === windowStart(at, MINUTE) ? this.weight.used : 0;
  }

  /**
   * Waits until `weight` (and, for a new order, one order on `account`) fits in the windows, then
   * counts it. Throws `BudgetExceeded` when that would take longer than `maxWaitMs`.
   */
  async acquire(o: { weight: number; account?: string; order?: boolean }, maxWaitMs = 15_000): Promise<void> {
    const began = this.now();
    for (;;) {
      const at = this.now();
      const wait = this.waitFor(o, at);
      if (wait === 0) {
        this.take(o, at);
        this.maxWaitMs = Math.max(this.maxWaitMs, at - began);
        return;
      }
      if (at - began + wait > maxWaitMs) throw new BudgetExceeded(wait);
      await this.sleep(wait);
    }
  }

  /** How long until `o` fits (0: now). */
  waitFor(o: { weight: number; account?: string; order?: boolean }, at = this.now()): number {
    if (at < this.blockedUntil) return this.blockedUntil - at;
    const w = this.window(this.weight, at, MINUTE);
    if (w.used + o.weight > Math.floor(this.limits.weightPerMinute * this.headroom))
      return windowStart(at, MINUTE) + MINUTE - at;
    if (o.order && o.account) {
      const s = this.window(this.orders10s.get(o.account), at, TEN_S);
      if (s.used + 1 > Math.floor(this.limits.ordersPer10s * this.headroom))
        return windowStart(at, TEN_S) + TEN_S - at;
      const d = this.window(this.ordersDay.get(o.account), at, DAY);
      if (d.used + 1 > Math.floor(this.limits.ordersPerDay * this.headroom))
        return windowStart(at, DAY) + DAY - at;
    }
    return 0;
  }

  private take(o: { weight: number; account?: string; order?: boolean }, at: number): void {
    this.weight = this.window(this.weight, at, MINUTE);
    this.weight.used += o.weight;
    if (o.order && o.account) {
      const s = this.window(this.orders10s.get(o.account), at, TEN_S);
      s.used += 1;
      this.orders10s.set(o.account, s);
      const d = this.window(this.ordersDay.get(o.account), at, DAY);
      d.used += 1;
      this.ordersDay.set(o.account, d);
    }
  }

  private window(w: Window | undefined, at: number, size: number): Window {
    const start = windowStart(at, size);
    return w && w.start === start ? w : { start, used: 0 };
  }

  /**
   * The venue's own counts, from a response's headers (`X-MBX-USED-WEIGHT-1M`, `X-MBX-ORDER-COUNT-10S`,
   * `X-MBX-ORDER-COUNT-1D`): the budget keeps the higher of its count and the venue's.
   */
  observe(headers: { get(name: string): string | null }, account?: string): void {
    const at = this.now();
    const weight = Number(headers.get('x-mbx-used-weight-1m'));
    if (Number.isFinite(weight) && weight > 0) {
      this.weight = this.window(this.weight, at, MINUTE);
      this.weight.used = Math.max(this.weight.used, weight);
    }
    if (!account) return;
    const ten = Number(headers.get('x-mbx-order-count-10s'));
    if (Number.isFinite(ten) && ten > 0) {
      const s = this.window(this.orders10s.get(account), at, TEN_S);
      s.used = Math.max(s.used, ten);
      this.orders10s.set(account, s);
    }
    const day = Number(headers.get('x-mbx-order-count-1d'));
    if (Number.isFinite(day) && day > 0) {
      const d = this.window(this.ordersDay.get(account), at, DAY);
      d.used = Math.max(d.used, day);
      this.ordersDay.set(account, d);
    }
  }

  /** A `429` or `418`: nothing is sent until `Retry-After` (seconds) has passed. */
  block(retryAfterSeconds: number): void {
    const until = this.now() + Math.max(1, retryAfterSeconds) * 1000;
    this.blockedUntil = Math.max(this.blockedUntil, until);
  }

  get blocked(): number {
    return Math.max(0, this.blockedUntil - this.now());
  }
}
