import { z } from 'zod';
import type { TestnetOrderStatus } from '@cip/contracts';
import { dec } from '@cip/domain';
import { assertTestUrl, COINBASE_SANDBOX } from './hosts.js';

/**
 * Coinbase Advanced Trade order formats (TRD-20, criterion 15.10). Coinbase has no test exchange that
 * trades the platform's pairs, so these are only checked against its sandbox, whose answers are fixed
 * and need no key: the requests the platform would build, and readers for the answers it would get.
 * Nothing sends a Coinbase order to a matching engine; the only host this file may reach is the
 * sandbox (`assertTestUrl`).
 */

export const COINBASE_PATHS = {
  createOrder: '/api/v3/brokerage/orders',
  cancelOrders: '/api/v3/brokerage/orders/batch_cancel',
  order: (orderId: string) => `/api/v3/brokerage/orders/historical/${encodeURIComponent(orderId)}`,
  orders: '/api/v3/brokerage/orders/historical/batch',
  fills: '/api/v3/brokerage/orders/historical/fills',
} as const;

export interface CoinbaseOrderIntent {
  clientOrderId: string;
  productId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  quantity: string;
  limitPrice?: string;
}

const Size = z.string().regex(/^\d+(\.\d+)?$/);

/** A create-order body as the documentation describes it (market IOC or limit GTC, sized in the base asset). */
export const CoinbaseCreateOrderRequestSchema = z.strictObject({
  client_order_id: z.string().min(1).max(128),
  product_id: z.string().regex(/^[A-Z0-9]+-[A-Z0-9]+$/),
  side: z.enum(['BUY', 'SELL']),
  order_configuration: z.union([
    z.strictObject({ market_market_ioc: z.strictObject({ base_size: Size }) }),
    z.strictObject({
      limit_limit_gtc: z.strictObject({ base_size: Size, limit_price: Size, post_only: z.boolean() }),
    }),
  ]),
});
export type CoinbaseCreateOrderRequest = z.infer<typeof CoinbaseCreateOrderRequestSchema>;

/** The body of `POST /api/v3/brokerage/orders` for an order the platform would send. */
export function coinbaseCreateOrderBody(o: CoinbaseOrderIntent): CoinbaseCreateOrderRequest {
  const base_size = dec(o.quantity).toString();
  return CoinbaseCreateOrderRequestSchema.parse({
    client_order_id: o.clientOrderId,
    product_id: o.productId,
    side: o.side === 'buy' ? 'BUY' : 'SELL',
    order_configuration:
      o.type === 'market'
        ? { market_market_ioc: { base_size } }
        : {
            limit_limit_gtc: {
              base_size,
              limit_price: dec(o.limitPrice ?? '0').toString(),
              post_only: false,
            },
          },
  });
}

export const CoinbaseCreateOrderResponseSchema = z.object({
  success: z.boolean(),
  success_response: z
    .object({
      order_id: z.string(),
      product_id: z.string().optional(),
      side: z.string().optional(),
      client_order_id: z.string().optional(),
    })
    .optional(),
  error_response: z
    .object({
      error: z.string().optional(),
      message: z.string().optional(),
      error_details: z.string().optional(),
      preview_failure_reason: z.string().optional(),
      new_order_failure_reason: z.string().optional(),
    })
    .optional(),
  order_configuration: z.unknown().optional(),
});

export type CoinbaseCreateResult =
  | { ok: true; orderId: string; clientOrderId: string | null; productId: string | null }
  | { ok: false; reason: string; message: string };

/** Reads a create-order answer: the venue's order id, or why it refused. */
export function readCoinbaseCreateOrder(body: unknown): CoinbaseCreateResult {
  const r = CoinbaseCreateOrderResponseSchema.parse(body);
  if (r.success && r.success_response)
    return {
      ok: true,
      orderId: r.success_response.order_id,
      clientOrderId: r.success_response.client_order_id ?? null,
      productId: r.success_response.product_id ?? null,
    };
  const e = r.error_response ?? {};
  return {
    ok: false,
    reason: e.new_order_failure_reason ?? e.error ?? e.preview_failure_reason ?? 'UNKNOWN_FAILURE_REASON',
    message: e.message ?? e.error_details ?? 'the order was refused',
  };
}

export const CoinbaseCancelResponseSchema = z.object({
  results: z.array(z.object({ success: z.boolean(), failure_reason: z.string(), order_id: z.string() })),
});

export function readCoinbaseCancel(body: unknown): { orderId: string; ok: boolean; reason: string | null }[] {
  return CoinbaseCancelResponseSchema.parse(body).results.map((r) => ({
    orderId: r.order_id,
    ok: r.success,
    reason: r.success ? null : r.failure_reason,
  }));
}

/** Coinbase's order statuses as the platform's (a partly filled order is still `OPEN` there). */
const COINBASE_STATUS: Readonly<Record<string, TestnetOrderStatus>> = {
  PENDING: 'sending',
  QUEUED: 'sending',
  OPEN: 'open',
  CANCEL_QUEUED: 'open',
  EDIT_QUEUED: 'open',
  FILLED: 'filled',
  CANCELLED: 'cancelled',
  EXPIRED: 'expired',
  FAILED: 'rejected',
  UNKNOWN_ORDER_STATUS: 'unknown',
};

const Dec = z.union([z.string(), z.number()]).transform(String);

export const CoinbaseOrderSchema = z.object({
  order_id: z.string(),
  product_id: z.string(),
  user_id: z.string().optional(),
  side: z.enum(['BUY', 'SELL', 'UNKNOWN_ORDER_SIDE']),
  client_order_id: z.string(),
  status: z.string(),
  created_time: z.string().optional(),
  completion_percentage: Dec.optional(),
  filled_size: Dec.optional(),
  average_filled_price: Dec.optional(),
  number_of_fills: Dec.optional(),
  filled_value: Dec.optional(),
  total_fees: Dec.optional(),
  order_type: z.string().optional(),
  order_configuration: z.unknown().optional(),
});

export interface CoinbaseOrderView {
  orderId: string;
  clientOrderId: string;
  productId: string;
  side: 'buy' | 'sell' | null;
  /** The platform's status: an open order with fills is `partially_filled`. */
  status: TestnetOrderStatus;
  venueStatus: string;
  filledSize: string;
  averageFilledPrice: string | null;
  totalFees: string;
}

function view(o: z.infer<typeof CoinbaseOrderSchema>): CoinbaseOrderView {
  const filled = dec(o.filled_size ?? '0');
  const mapped = COINBASE_STATUS[o.status] ?? 'unknown';
  return {
    orderId: o.order_id,
    clientOrderId: o.client_order_id,
    productId: o.product_id,
    side: o.side === 'BUY' ? 'buy' : o.side === 'SELL' ? 'sell' : null,
    status: mapped === 'open' && filled.gt(0) ? 'partially_filled' : mapped,
    venueStatus: o.status,
    filledSize: filled.toString(),
    // Coinbase reports "0" before the first fill (the sandbox's answers show it).
    averageFilledPrice:
      o.average_filled_price && filled.gt(0) ? dec(o.average_filled_price).toString() : null,
    totalFees: dec(o.total_fees ?? '0').toString(),
  };
}

/**
 * An error answer (a 4xx or 5xx): `{ error, error_details, message }`, the gateway's error shape, as
 * the sandbox's answer to an unknown order id shows.
 */
export function readCoinbaseError(body: unknown): { error: string; message: string } {
  const e = z
    .object({ error: z.string(), message: z.string().optional(), error_details: z.string().optional() })
    .parse(body);
  return { error: e.error, message: e.message ?? e.error_details ?? e.error };
}

/** `GET /orders/historical/{order_id}` → `{ order }`. */
export function readCoinbaseOrder(body: unknown): CoinbaseOrderView {
  return view(z.object({ order: CoinbaseOrderSchema }).parse(body).order);
}

/** `GET /orders/historical/batch` → `{ orders, has_next, cursor }`. */
export function readCoinbaseOrders(body: unknown): { orders: CoinbaseOrderView[]; hasNext: boolean } {
  const r = z
    .object({ orders: z.array(CoinbaseOrderSchema), has_next: z.boolean(), cursor: z.string().optional() })
    .parse(body);
  return { orders: r.orders.map(view), hasNext: r.has_next };
}

export const CoinbaseFillSchema = z.object({
  entry_id: z.string().optional(),
  trade_id: z.string(),
  order_id: z.string(),
  trade_time: z.string(),
  price: Dec,
  size: Dec,
  commission: Dec,
  product_id: z.string(),
  liquidity_indicator: z.string().optional(),
  side: z.string().optional(),
});

/** `GET /orders/historical/fills` → `{ fills, cursor }`, as the platform would store them. */
export function readCoinbaseFills(body: unknown): {
  orderId: string;
  tradeId: string;
  price: string;
  quantity: string;
  commission: string;
  maker: boolean;
  tradedAt: number;
}[] {
  return z
    .object({ fills: z.array(CoinbaseFillSchema), cursor: z.string().optional() })
    .parse(body)
    .fills.map((f) => ({
      orderId: f.order_id,
      tradeId: f.trade_id,
      price: dec(f.price).toString(),
      quantity: dec(f.size).toString(),
      commission: dec(f.commission).toString(),
      maker: f.liquidity_indicator === 'MAKER',
      tradedAt: Date.parse(f.trade_time),
    }));
}

/** One request of the sandbox check and what came back. */
export interface SandboxExchange {
  name: string;
  method: 'GET' | 'POST';
  path: string;
  /** A canned scenario the sandbox answers (the documented `X-Sandbox` header). */
  scenario: string | null;
  request: unknown;
  status: number;
  body: unknown;
}

/**
 * The format check (criterion 15.10): sends the platform's requests to Coinbase's sandbox, without a
 * key, and returns its answers to be recorded and read by the tests. Run once, from the broker's
 * container: `node apps/broker/dist/cli.js coinbase-sandbox`.
 */
export async function coinbaseSandboxCheck(
  fetchFn: typeof fetch = globalThis.fetch.bind(globalThis),
  base: string = COINBASE_SANDBOX,
): Promise<SandboxExchange[]> {
  const out: SandboxExchange[] = [];
  const call = async (
    name: string,
    method: 'GET' | 'POST',
    path: string,
    request: unknown,
    scenario: string | null = null,
  ): Promise<unknown> => {
    const url = assertTestUrl(`${base}${path}`);
    const res = await fetchFn(url, {
      method,
      headers: {
        accept: 'application/json',
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
        ...(scenario ? { 'X-Sandbox': scenario } : {}),
      },
      ...(method === 'POST' ? { body: JSON.stringify(request) } : {}),
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // kept as text
    }
    out.push({ name, method, path, scenario, request, status: res.status, body });
    return body;
  };
  const limit = coinbaseCreateOrderBody({
    clientOrderId: 'cip-format-check-limit',
    productId: 'BTC-USD',
    side: 'buy',
    type: 'limit',
    quantity: '0.0001',
    limitPrice: '10000',
  });
  const created = await call('create limit buy', 'POST', COINBASE_PATHS.createOrder, limit);
  await call(
    'create market sell',
    'POST',
    COINBASE_PATHS.createOrder,
    coinbaseCreateOrderBody({
      clientOrderId: 'cip-format-check-market',
      productId: 'BTC-USD',
      side: 'sell',
      type: 'market',
      quantity: '0.0001',
    }),
  );
  await call(
    'create refused (insufficient funds)',
    'POST',
    COINBASE_PATHS.createOrder,
    limit,
    'PostOrder_insufficient_fund',
  );
  let orderId = 'cip-format-check';
  try {
    const r = readCoinbaseCreateOrder(created);
    if (r.ok) orderId = r.orderId;
  } catch {
    // the order id stays a placeholder; the recorded answer shows why
  }
  await call('cancel', 'POST', COINBASE_PATHS.cancelOrders, { order_ids: [orderId] });
  await call(
    'cancel refused',
    'POST',
    COINBASE_PATHS.cancelOrders,
    { order_ids: [orderId] },
    'CancelOrders_failure',
  );
  await call('get order', 'GET', COINBASE_PATHS.order(orderId), null);
  await call('list orders', 'GET', `${COINBASE_PATHS.orders}?product_ids=BTC-USD&limit=5`, null);
  await call('list fills', 'GET', `${COINBASE_PATHS.fills}?product_ids=BTC-USD&limit=5`, null);
  return out;
}
