import { z } from 'zod';
import type { RateBudget } from './budget.js';
import { assertTestUrl } from './hosts.js';
import { signPayload, type UserKeys } from './keys.js';

/**
 * Binance's Spot REST API on the test network (ADR 027): the order, cancel, query and account
 * requests of the test-network adapter, signed with the user's Ed25519 key. Every request is checked
 * against the fixed list of test hosts first, waits for the rate budget, and reports the venue's
 * counts back to it.
 */

/** How a request failed, and whether the venue may still have acted on it. */
export type VenueErrorKind =
  /** The venue refused the request before matching (a rule, a balance, a duplicate id). */
  | 'rejected'
  /** No answer, a timeout, a 5xx or `-1007`: the venue may or may not have acted. */
  | 'unknown'
  /** `-2013` or `-2011`: the venue has no such order (or it is no longer open). */
  | 'not_found'
  | 'rate_limited'
  | 'banned'
  /** `-2014` / `-2015`: the key is invalid or may not do this (trading not enabled for it). */
  | 'auth'
  /** `-1021`: the timestamp was outside the receive window. */
  | 'clock'
  | 'signature';

export class VenueError extends Error {
  constructor(
    readonly kind: VenueErrorKind,
    readonly httpStatus: number | null,
    readonly code: number | null,
    readonly venueMessage: string,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(`test network: ${venueMessage}${code !== null ? ` (${code})` : ''}`);
    this.name = 'VenueError';
  }

  /** The venue certainly did not act on the request, so trying again cannot make a second order. */
  get notProcessed(): boolean {
    return this.kind !== 'unknown';
  }

  /** The venue's words, for the user and the audit log. */
  get text(): string {
    return this.code !== null ? `${this.venueMessage} (${this.code})` : this.venueMessage;
  }
}

const Num = z.union([z.string(), z.number()]).transform(String);

export const OrderResponseSchema = z.object({
  symbol: z.string(),
  orderId: z.number(),
  clientOrderId: z.string(),
  transactTime: z.number().optional(),
  price: Num.optional(),
  origQty: Num.optional(),
  executedQty: Num.optional(),
  cummulativeQuoteQty: Num.optional(),
  status: z.string().optional(),
  type: z.string().optional(),
  side: z.string().optional(),
  fills: z
    .array(
      z.object({
        price: Num,
        qty: Num,
        commission: Num,
        commissionAsset: z.string(),
        tradeId: z.number(),
      }),
    )
    .optional(),
});
export type OrderResponse = z.infer<typeof OrderResponseSchema>;

export const CancelResponseSchema = z.object({
  symbol: z.string(),
  origClientOrderId: z.string(),
  orderId: z.number(),
  transactTime: z.number().optional(),
  executedQty: Num,
  cummulativeQuoteQty: Num,
  status: z.string(),
});
export type CancelResponse = z.infer<typeof CancelResponseSchema>;

export const QueriedOrderSchema = z.object({
  symbol: z.string(),
  orderId: z.number(),
  clientOrderId: z.string(),
  price: Num,
  origQty: Num,
  executedQty: Num,
  cummulativeQuoteQty: Num,
  status: z.string(),
  type: z.string(),
  side: z.string(),
  time: z.number(),
  updateTime: z.number(),
});
export type QueriedOrder = z.infer<typeof QueriedOrderSchema>;

export const AccountSchema = z.object({
  canTrade: z.boolean(),
  updateTime: z.number().optional(),
  commissionRates: z.object({ maker: Num, taker: Num }).optional(),
  balances: z.array(z.object({ asset: z.string(), free: Num, locked: Num })),
});
export type Account = z.infer<typeof AccountSchema>;

export const MyTradeSchema = z.object({
  symbol: z.string(),
  id: z.number(),
  orderId: z.number(),
  price: Num,
  qty: Num,
  quoteQty: Num,
  commission: Num,
  commissionAsset: z.string(),
  time: z.number(),
  isBuyer: z.boolean(),
  isMaker: z.boolean(),
});
export type MyTrade = z.infer<typeof MyTradeSchema>;

const FilterSchema = z.looseObject({ filterType: z.string() });
export const ExchangeInfoSchema = z.object({
  rateLimits: z
    .array(
      z.object({
        rateLimitType: z.string(),
        interval: z.string(),
        intervalNum: z.number(),
        limit: z.number(),
      }),
    )
    .default([]),
  symbols: z.array(
    z.object({
      symbol: z.string(),
      status: z.string(),
      baseAsset: z.string(),
      quoteAsset: z.string(),
      filters: z.array(FilterSchema),
    }),
  ),
});
export type ExchangeInfo = z.infer<typeof ExchangeInfoSchema>;

const ErrorBodySchema = z.object({ code: z.number(), msg: z.string() });

/** The order request as it is sent, without the signature: what the audit log records. */
export interface OrderRequest {
  symbol: string;
  side: 'BUY' | 'SELL';
  type: 'LIMIT' | 'MARKET';
  quantity: string;
  price?: string;
  timeInForce?: 'GTC';
  newClientOrderId: string;
  newOrderRespType: 'FULL';
}

/** Request weights (the venue's documented costs). */
export const WEIGHT = {
  time: 1,
  exchangeInfo: 20,
  order: 1,
  cancel: 1,
  query: 4,
  openOrders: 6,
  account: 20,
  myTrades: 5,
} as const;

/** How long a request may wait for an answer before its outcome is unknown. */
const TIMEOUT_MS = 8_000;
/** The receive window sent with signed requests (ms; the venue allows up to 60 s). */
const RECV_WINDOW = 10_000;

export interface RestOptions {
  base: string;
  budget: RateBudget;
  now?: () => number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Told about every answered request (method, path, HTTP status, duration): never the parameters. */
  onRequest?: (r: { method: string; path: string; status: number | null; ms: number }) => void;
}

type Params = Record<string, string | number>;

export class BinanceRest {
  private offset = 0;
  private readonly now: () => number;
  private readonly fetch: typeof fetch;

  constructor(private readonly o: RestOptions) {
    assertTestUrl(o.base);
    this.now = o.now ?? Date.now;
    this.fetch = o.fetch ?? globalThis.fetch.bind(globalThis);
  }

  /** The venue's clock minus ours (ms), from the last `syncTime`. */
  get clockOffset(): number {
    return this.offset;
  }

  /** The venue's time now, for a signed request (ms). */
  timestamp(): number {
    return this.now() + this.offset;
  }

  /** Measures the venue's clock, so signed requests carry its time (the host's clock drifts). */
  async syncTime(): Promise<number> {
    const t0 = this.now();
    const body = await this.request('GET', '/api/v3/time', {}, { weight: WEIGHT.time });
    const t1 = this.now();
    const server = z.object({ serverTime: z.number() }).parse(body).serverTime;
    this.offset = Math.round(server - (t0 + t1) / 2);
    return this.offset;
  }

  async exchangeInfo(symbols: readonly string[]): Promise<ExchangeInfo> {
    const body = await this.request(
      'GET',
      '/api/v3/exchangeInfo',
      { symbols: JSON.stringify(symbols) },
      { weight: WEIGHT.exchangeInfo },
    );
    return ExchangeInfoSchema.parse(body);
  }

  /** A new order (`FULL` answer, so the fills come with it). */
  async placeOrder(
    keys: UserKeys,
    account: string,
    r: OrderRequest,
    o: { prepaid?: boolean } = {},
  ): Promise<OrderResponse> {
    const params: Params = { ...r };
    const body = await this.request('POST', '/api/v3/order', params, {
      weight: WEIGHT.order,
      signed: keys,
      account,
      order: true,
      prepaid: o.prepaid,
    });
    return OrderResponseSchema.parse(body);
  }

  async cancelOrder(
    keys: UserKeys,
    account: string,
    symbol: string,
    clientOrderId: string,
  ): Promise<CancelResponse> {
    const body = await this.request(
      'DELETE',
      '/api/v3/order',
      { symbol, origClientOrderId: clientOrderId },
      { weight: WEIGHT.cancel, signed: keys, account },
    );
    return CancelResponseSchema.parse(body);
  }

  async getOrder(
    keys: UserKeys,
    account: string,
    symbol: string,
    clientOrderId: string,
  ): Promise<QueriedOrder> {
    const body = await this.request(
      'GET',
      '/api/v3/order',
      { symbol, origClientOrderId: clientOrderId },
      { weight: WEIGHT.query, signed: keys, account },
    );
    return QueriedOrderSchema.parse(body);
  }

  async openOrders(keys: UserKeys, account: string, symbol: string): Promise<QueriedOrder[]> {
    const body = await this.request(
      'GET',
      '/api/v3/openOrders',
      { symbol },
      { weight: WEIGHT.openOrders, signed: keys, account },
    );
    return z.array(QueriedOrderSchema).parse(body);
  }

  async account(keys: UserKeys, account: string): Promise<Account> {
    const body = await this.request(
      'GET',
      '/api/v3/account',
      { omitZeroBalances: 'true' },
      { weight: WEIGHT.account, signed: keys, account },
    );
    return AccountSchema.parse(body);
  }

  async myTrades(keys: UserKeys, account: string, symbol: string, orderId: string): Promise<MyTrade[]> {
    const body = await this.request(
      'GET',
      '/api/v3/myTrades',
      { symbol, orderId },
      { weight: WEIGHT.myTrades, signed: keys, account },
    );
    return z.array(MyTradeSchema).parse(body);
  }

  private async request(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    params: Params,
    o: { weight: number; signed?: UserKeys; account?: string; order?: boolean; prepaid?: boolean },
  ): Promise<unknown> {
    // A new order's budget is taken before it is marked as sending (`prepaid`), so waiting never
    // leaves an order that may or may not have left.
    if (!o.prepaid) await this.o.budget.acquire({ weight: o.weight, account: o.account, order: o.order });
    const all: Params = o.signed
      ? { ...params, recvWindow: RECV_WINDOW, timestamp: this.now() + this.offset }
      : params;
    // The signed payload is the percent-encoded parameters, exactly as they are sent.
    let encoded = new URLSearchParams(Object.entries(all).map(([k, v]) => [k, String(v)])).toString();
    if (o.signed) encoded += `&signature=${encodeURIComponent(signPayload(o.signed.privateKey, encoded))}`;
    const url = assertTestUrl(`${this.o.base}${path}${method !== 'POST' && encoded ? `?${encoded}` : ''}`);
    const headers: Record<string, string> = {};
    if (o.signed) headers['X-MBX-APIKEY'] = o.signed.apiKey;
    if (method === 'POST') headers['content-type'] = 'application/x-www-form-urlencoded';
    const began = this.now();
    let res: Response;
    try {
      res = await this.fetch(url, {
        method,
        headers,
        ...(method === 'POST' ? { body: encoded } : {}),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? TIMEOUT_MS),
        redirect: 'error',
      });
    } catch (err) {
      this.o.onRequest?.({ method, path, status: null, ms: this.now() - began });
      throw new VenueError('unknown', null, null, `no answer (${(err as Error).name || 'network error'})`);
    }
    this.o.budget.observe(res.headers, o.account);
    this.o.onRequest?.({ method, path, status: res.status, ms: this.now() - began });
    const text = await res.text().catch(() => '');
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (res.ok) return body;
    throw classify(res.status, body, res.headers.get('retry-after'), this.o.budget);
  }
}

/** What a failed answer means (Binance's documented codes and HTTP statuses). */
export function classify(
  status: number,
  body: unknown,
  retryAfter: string | null,
  budget?: RateBudget,
): VenueError {
  const parsed = ErrorBodySchema.safeParse(body);
  const code = parsed.success ? parsed.data.code : null;
  const msg = parsed.success ? parsed.data.msg : `HTTP ${status}`;
  const wait = retryAfter !== null && Number.isFinite(Number(retryAfter)) ? Number(retryAfter) : null;
  if (status === 429 || status === 418) {
    budget?.block(wait ?? 60);
    return new VenueError(status === 418 ? 'banned' : 'rate_limited', status, code, msg, wait);
  }
  if (code === -1007 || status >= 500) return new VenueError('unknown', status, code, msg);
  if (code === -1021) return new VenueError('clock', status, code, msg);
  if (code === -1022) return new VenueError('signature', status, code, msg);
  if (code === -2014 || code === -2015 || status === 401) return new VenueError('auth', status, code, msg);
  if (code === -2013 || code === -2011) return new VenueError('not_found', status, code, msg);
  if (code === -1003 || code === -1015) return new VenueError('rate_limited', status, code, msg, wait);
  return new VenueError('rejected', status, code, msg);
}

/** A pair's rules from `exchangeInfo`: the steps and the minimum value the platform checks first. */
export function pairRules(s: ExchangeInfo['symbols'][number]): {
  tickSize: string;
  stepSize: string;
  minQty: string;
  maxQty: string;
  minNotional: string;
} {
  const f = (type: string) =>
    s.filters.find((x) => x.filterType === type) as Record<string, unknown> | undefined;
  const str = (v: unknown, fallback: string) =>
    typeof v === 'string' || typeof v === 'number' ? String(v) : fallback;
  const price = f('PRICE_FILTER');
  const lot = f('LOT_SIZE');
  const notional = f('NOTIONAL') ?? f('MIN_NOTIONAL');
  return {
    tickSize: str(price?.['tickSize'], '0'),
    stepSize: str(lot?.['stepSize'], '0'),
    minQty: str(lot?.['minQty'], '0'),
    maxQty: str(lot?.['maxQty'], '0'),
    minNotional: str(notional?.['minNotional'], '0'),
  };
}

/** The venue's limits from `exchangeInfo`, where it states them. */
export function venueLimits(
  info: ExchangeInfo,
  fallback: { weightPerMinute: number; ordersPer10s: number; ordersPerDay: number },
): { weightPerMinute: number; ordersPer10s: number; ordersPerDay: number } {
  const find = (type: string, interval: string, num: number) =>
    info.rateLimits.find((r) => r.rateLimitType === type && r.interval === interval && r.intervalNum === num)
      ?.limit;
  return {
    weightPerMinute: find('REQUEST_WEIGHT', 'MINUTE', 1) ?? fallback.weightPerMinute,
    ordersPer10s: find('ORDERS', 'SECOND', 10) ?? fallback.ordersPer10s,
    ordersPerDay: find('ORDERS', 'DAY', 1) ?? fallback.ordersPerDay,
  };
}
