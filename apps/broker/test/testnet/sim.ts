/**
 * A local stand-in of Binance's Spot Test Network (testnet.binance.vision) for the broker's test-network
 * adapter (Phase 15). Integration tests start it in-process with `startSim`; end-to-end tests run it as a
 * container (`node apps/broker/test/testnet/sim.ts`, env PORT and HOST) and drive it through the `/sim/*`
 * control endpoints.
 *
 * It only listens: it is an HTTP and WebSocket server on this machine and never opens a connection.
 *
 * It follows Binance's documented Spot API for what the adapter uses: signed REST orders and queries with
 * Ed25519 keys, the WebSocket API's session logon and User Data Stream subscription (execution reports and
 * account positions), market streams (bookTicker, partial depth), symbol filters, request-weight and order
 * rate limits, and the venue's faults: dropped requests and responses, -1007 timeouts, 503s, cut user
 * streams, a network black hole and the monthly reset. Amounts are exact (BigInt fixed point at 1e8) and
 * formatted with 8 decimals as Binance does. Everything is kept in memory.
 *
 * Erasable TypeScript only (no enums, namespaces or parameter properties), so Node runs it directly with
 * type stripping; it imports only `node:*` built-ins and `ws`.
 */
import { createPublicKey, randomBytes, verify, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer, type RawData } from 'ws';

// ---------------------------------------------------------------------------------------------------------
// Public API

/** A symbol the stand-in lists: its filters and its resting "market maker" liquidity. */
export interface SimSymbol {
  symbol: string;
  base: string;
  quote: string;
  tickSize: string;
  stepSize: string;
  minQty: string;
  maxQty: string;
  minNotional: string;
  /** Market-maker bids as [price, quantity]. */
  bids: [string, string][];
  /** Market-maker asks as [price, quantity]. */
  asks: [string, string][];
}

export interface SimOptions {
  /** 0 (the default) picks a free port. */
  port?: number;
  /** Default 127.0.0.1. */
  host?: string;
  /** The venue's clock, for every timestamp and rate-limit window. Default `Date.now()`. */
  now?: () => number;
  /** Default DEFAULT_SYMBOLS. */
  symbols?: SimSymbol[];
  /** Default 6000 weight per minute (per IP), 50 orders per 10 s and 160000 per day (per account). */
  rateLimits?: { weightPerMinute: number; ordersPer10s: number; ordersPerDay: number };
  /** The symbols' default self-trade prevention mode. Default 'NONE' (same-account orders may match). */
  selfTradePrevention?: 'NONE' | 'EXPIRE_MAKER';
  /** Every key's balances after registration and after each reset. Default USDT 10000, BTC 1, ETH 10, SOL 100, PAXG 5, BNB 1. */
  startingBalances?: Record<string, string>;
  /** Commission rates, e.g. "0.001" for 0.1 %. Default "0" for both. */
  commission?: { maker: string; taker: string };
  /** How often market streams are pushed besides on every book change. Default 500. */
  marketDataIntervalMs?: number;
  /** How often WebSocket ping frames are sent. Default 20000. */
  pingIntervalMs?: number;
  /** Receives one line per request (REST call, WebSocket upgrade, WebSocket API call). */
  log?: (line: string) => void;
}

export type ChaosMode =
  | { mode: 'drop-request' }
  | { mode: 'drop-response' }
  | { mode: 'timeout-1007' }
  | { mode: 'error-503' }
  | { mode: 'cut-user-streams' }
  | { mode: 'blackhole'; ms: number };

export interface SimOrder {
  orderId: number;
  clientOrderId: string;
  apiKey: string;
  symbol: string;
  side: 'BUY' | 'SELL';
  type: 'LIMIT' | 'MARKET';
  timeInForce: string;
  price: string;
  origQty: string;
  executedQty: string;
  cummulativeQuoteQty: string;
  status: string;
  time: number;
  updateTime: number;
}

export interface TestnetSim {
  /** http://127.0.0.1:<port>: REST at `${url}/api/v3/...`, WebSocket API at ws://127.0.0.1:<port>/ws-api/v3, market streams at /stream?streams=... and /ws/<stream>. */
  url: string;
  /** Registers an Ed25519 public key (PEM) and returns its 64-character API key; the key's account starts with the starting balances. */
  registerKey(publicKeyPem: string, o?: { canTrade?: boolean }): string;
  /** The monthly reset: wipes every order, trade and balance (back to the starting balances and default books); keys survive; WebSocket API connections are terminated. */
  reset(): void;
  /** Replaces the market-maker liquidity. New levels that cross accounts' resting orders trade with them first (at the resting price). */
  setBook(symbol: string, bids: [string, string][], asks: [string, string][]): void;
  /** A third party's taker order (a limit IOC at `price`, or a market order) hitting resting liquidity, accounts' resting orders included. */
  trade(symbol: string, side: 'BUY' | 'SELL', quantity: string, price?: string): void;
  chaos(c: ChaosMode): void;
  /** The venue's truth, oldest first. */
  orders(apiKey?: string): SimOrder[];
  ordersByClientId(clientOrderId: string): SimOrder[];
  balances(apiKey: string): { asset: string; free: string; locked: string }[];
  /** Every 429 answered. */
  violations(): { kind: 'weight' | 'orders10s' | 'ordersDay'; at: number; apiKey: string | null }[];
  /** Every REST request, WebSocket upgrade (method GET) and WebSocket API call (method = its method, path /ws-api/v3); status 0 = never answered. */
  requests(): { method: string; path: string; at: number; apiKey: string | null; status: number }[];
  close(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------------------
// Exact decimals: BigInt fixed point at 1e8

const SCALE = 100_000_000n;
const ZERO = '0.00000000';
const MAX_PRICE = 1_000_000n * SCALE;
const MAX_NOTIONAL = 9_000_000n * SCALE;
const MAX_NUM_ORDERS = 200;
const MINUTE = 60_000;
const TEN_SECONDS = 10_000;
const DAY = 86_400_000;
const DECIMAL_RANGE = '^([0-9]{1,20})(\\.[0-9]{1,20})?$';

type Parsed = { ok: true; value: bigint } | { ok: false; precision: boolean };

function parseDecimal(s: string): Parsed {
  const m = /^(\d{1,20})(?:\.(\d{1,20}))?$/.exec(s);
  if (m === null) return { ok: false, precision: false };
  const frac = m[2] ?? '';
  if (/[1-9]/.test(frac.slice(8))) return { ok: false, precision: true };
  return { ok: true, value: BigInt(m[1] ?? '0') * SCALE + BigInt(frac.slice(0, 8).padEnd(8, '0')) };
}

/** Parses a configuration decimal, throwing on malformed input. */
function dec(s: string, what: string): bigint {
  const r = typeof s === 'string' ? parseDecimal(s) : null;
  if (r === null || !r.ok) throw new Error(`Invalid ${what}: ${String(s)}`);
  return r.value;
}

/** 8 decimals, as Binance formats amounts: "0.00100000". */
function fmt(v: bigint): string {
  const abs = v < 0n ? -v : v;
  return `${v < 0n ? '-' : ''}${String(abs / SCALE)}.${String(abs % SCALE).padStart(8, '0')}`;
}

function mul(a: bigint, b: bigint): bigint {
  return (a * b) / SCALE;
}

function minOf(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function compare(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------------------
// Default symbols

function ladder(best: string, step: string, direction: 1n | -1n, lot: string): [string, string][] {
  const b = dec(best, 'price');
  const s = dec(step, 'step');
  const l = dec(lot, 'lot');
  return Array.from({ length: 10 }, (_, i): [string, string] => [
    fmt(b + direction * BigInt(i) * s),
    fmt(l * BigInt(i + 1)),
  ]);
}

/** BTCUSDT, ETHUSDT, SOLUSDT and PAXGUSDT with deterministic books of 10 levels a side. */
export const DEFAULT_SYMBOLS: SimSymbol[] = [
  {
    symbol: 'BTCUSDT',
    base: 'BTC',
    quote: 'USDT',
    tickSize: '0.01',
    stepSize: '0.00001',
    minQty: '0.00001',
    maxQty: '9000',
    minNotional: '5',
    bids: ladder('59990', '10', -1n, '0.05'),
    asks: ladder('60010', '10', 1n, '0.05'),
  },
  {
    symbol: 'ETHUSDT',
    base: 'ETH',
    quote: 'USDT',
    tickSize: '0.01',
    stepSize: '0.0001',
    minQty: '0.0001',
    maxQty: '9000',
    minNotional: '5',
    bids: ladder('2999', '1', -1n, '0.5'),
    asks: ladder('3001', '1', 1n, '0.5'),
  },
  {
    symbol: 'SOLUSDT',
    base: 'SOL',
    quote: 'USDT',
    tickSize: '0.01',
    stepSize: '0.001',
    minQty: '0.001',
    maxQty: '90000',
    minNotional: '5',
    bids: ladder('149.95', '0.05', -1n, '5'),
    asks: ladder('150.05', '0.05', 1n, '5'),
  },
  {
    symbol: 'PAXGUSDT',
    base: 'PAXG',
    quote: 'USDT',
    tickSize: '0.01',
    stepSize: '0.00001',
    minQty: '0.00001',
    maxQty: '9000',
    minNotional: '5',
    bids: ladder('2599', '1', -1n, '0.1'),
    asks: ladder('2601', '1', 1n, '0.1'),
  },
];

const DEFAULT_BALANCES: Record<string, string> = {
  USDT: '10000',
  BTC: '1',
  ETH: '10',
  SOL: '100',
  PAXG: '5',
  BNB: '1',
};

// ---------------------------------------------------------------------------------------------------------
// Errors

const BAD_KEY = 'Invalid API-key, IP, or permissions for action.';
const BAD_SIGNATURE = 'Signature for this request is not valid.';
const INSUFFICIENT = 'Account has insufficient balance for requested action.';
const UNKNOWN_ERROR = 'An unknown error occurred while processing the request.';
const TIMEOUT_1007 =
  'Timeout waiting for response from backend server. Send status unknown; execution status unknown.';
const SERVER_BUSY = 'Server is currently overloaded with other requests. Please try again in a few minutes.';
/** The WebSocket API's answer to a request id it cannot echo; the venue then closes the connection (1008). */
const BAD_REQUEST_ID =
  "Invalid 'id' in JSON request; expected an integer, a string matching '^[a-zA-Z0-9-_]{1,36}$', or null.";
const REQUEST_ID = /^[A-Za-z0-9_-]{1,36}$/;

/** An answer in Binance's error form: HTTP status plus `{code, msg}`. */
class ApiError extends Error {
  readonly status: number;
  readonly code: number;
  readonly headers: Record<string, string>;
  /** For 429s: when the window ends (ms). */
  readonly retryAt: number | null;

  constructor(
    status: number,
    code: number,
    msg: string,
    headers: Record<string, string> = {},
    retryAt?: number,
  ) {
    super(msg);
    this.status = status;
    this.code = code;
    this.headers = headers;
    this.retryAt = retryAt ?? null;
  }
}

const mandatory = (name: string) =>
  new ApiError(400, -1102, `Mandatory parameter '${name}' was not sent, was empty/null, or malformed.`);
const notRequired = (name: string) => new ApiError(400, -1106, `Parameter '${name}' sent when not required.`);
const illegal = (name: string, range: string) =>
  new ApiError(400, -1100, `Illegal characters found in parameter '${name}'; legal range is '${range}'.`);
const filterFailure = (filter: string) => new ApiError(400, -1013, `Filter failure: ${filter}`);
const invalidSymbol = () => new ApiError(400, -1121, 'Invalid symbol.');

// ---------------------------------------------------------------------------------------------------------
// The venue: books, accounts, orders, matching

type Side = 'BUY' | 'SELL';
type Stp = 'NONE' | 'EXPIRE_TAKER' | 'EXPIRE_MAKER' | 'EXPIRE_BOTH';
type TimeInForce = 'GTC' | 'IOC' | 'FOK';
type OrderStatus = 'NEW' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELED' | 'EXPIRED' | 'EXPIRED_IN_MATCH';

const STP_MODES: readonly Stp[] = ['NONE', 'EXPIRE_TAKER', 'EXPIRE_MAKER', 'EXPIRE_BOTH'];

interface Balance {
  free: bigint;
  locked: bigint;
}

interface Account {
  apiKey: string;
  publicKey: KeyObject;
  canTrade: boolean;
  uid: number;
  balances: Map<string, Balance>;
  updateTime: number;
}

/** Resting liquidity: an account's order, or market-maker liquidity (`order` null). */
interface Entry {
  side: Side;
  seq: number;
  price: bigint;
  qty: bigint;
  order: Order | null;
}

interface Order {
  orderId: number;
  clientOrderId: string;
  apiKey: string;
  symbol: string;
  side: Side;
  type: 'LIMIT' | 'MARKET';
  timeInForce: TimeInForce;
  price: bigint;
  origQty: bigint;
  executedQty: bigint;
  cumQuote: bigint;
  origQuoteQty: bigint;
  status: OrderStatus;
  time: number;
  updateTime: number;
  workingTime: number;
  stp: Stp;
  /** GTC limit orders lock their funds and rest; market, IOC and FOK orders pay from the free balance. */
  rests: boolean;
  /** What is still locked for this order (quote for a buy, base for a sell). */
  locked: bigint;
  entry: Entry | null;
}

interface Market {
  symbol: string;
  base: string;
  quote: string;
  tick: bigint;
  step: bigint;
  minQty: bigint;
  maxQty: bigint;
  minNotional: bigint;
  defaults: { bids: [bigint, bigint][]; asks: [bigint, bigint][] };
  /** Best first; equal prices in time order. */
  bids: Entry[];
  asks: Entry[];
  updateId: number;
  nextTradeId: number;
}

interface Trade {
  symbol: string;
  id: number;
  orderId: number;
  apiKey: string;
  price: bigint;
  qty: bigint;
  quoteQty: bigint;
  commission: bigint;
  commissionAsset: string;
  time: number;
  isBuyer: boolean;
  isMaker: boolean;
}

interface Fill {
  price: bigint;
  qty: bigint;
  commission: bigint;
  commissionAsset: string;
  tradeId: number;
}

interface Plan {
  fills: { entry: Entry; qty: bigint }[];
  /** Same-account makers to expire (self-trade prevention). */
  prevented: Entry[];
  executed: bigint;
  quote: bigint;
  /** The taker meets its own order under EXPIRE_TAKER or EXPIRE_BOTH. */
  takerPrevented: boolean;
  /** The opposite side ran out before the taker was satisfied. */
  exhausted: boolean;
}

interface Taker {
  limit: bigint | null;
  qty: bigint | null;
  quote: bigint | null;
  apiKey: string | null;
  stp: Stp;
}

interface UserEvent {
  apiKey: string;
  event: Record<string, unknown>;
}

/** One change to the venue: its user-data events, in order, and the balances it touched. */
interface Op {
  now: number;
  events: UserEvent[];
  touched: Map<string, Set<string>>;
}

interface OrderRequest {
  market: Market;
  side: Side;
  type: 'LIMIT' | 'MARKET';
  timeInForce: TimeInForce;
  price: bigint;
  qty: bigint | null;
  quoteQty: bigint | null;
  clientOrderId: string;
  stp: Stp;
}

interface VenueOptions {
  now: () => number;
  symbols: SimSymbol[];
  startingBalances: Record<string, string>;
  makerRate: bigint;
  takerRate: bigint;
  /** Delivers one change's user-data events to the subscribed WebSocket API connections. */
  deliver: (events: UserEvent[]) => void;
  /** Called after a change with the symbols whose books changed. */
  changed: (symbols: string[]) => void;
}

const isOpen = (s: OrderStatus) => s === 'NEW' || s === 'PARTIALLY_FILLED';

function balanceOf(a: Account, asset: string): Balance {
  let b = a.balances.get(asset);
  if (b === undefined) {
    b = { free: 0n, locked: 0n };
    a.balances.set(asset, b);
  }
  return b;
}

function parseBook(symbol: string, bids: [string, string][], asks: [string, string][]) {
  const parse = (levels: [string, string][]) =>
    levels.map(([p, q]): [bigint, bigint] => {
      const price = dec(p, `${symbol} book price`);
      const qty = dec(q, `${symbol} book quantity`);
      if (price <= 0n || qty <= 0n)
        throw new Error(`${symbol}: book levels need a positive price and quantity`);
      return [price, qty];
    });
  const b = parse(bids).sort((x, y) => compare(y[0], x[0]));
  const a = parse(asks).sort((x, y) => compare(x[0], y[0]));
  const bestBid = b[0]?.[0];
  const bestAsk = a[0]?.[0];
  if (bestBid !== undefined && bestAsk !== undefined && bestBid >= bestAsk)
    throw new Error(`${symbol}: the bids cross the asks`);
  return { bids: b, asks: a };
}

class Venue {
  readonly markets = new Map<string, Market>();
  readonly accounts = new Map<string, Account>();
  readonly orders = new Map<number, Order>();
  trades: Trade[] = [];
  readonly now: () => number;
  readonly makerRate: bigint;
  readonly takerRate: bigint;
  private readonly starting: [string, bigint][];
  private readonly deliver: (events: UserEvent[]) => void;
  private readonly changed: (symbols: string[]) => void;
  private readonly dirty = new Set<string>();
  private nextOrderId = 1;
  private nextSeq = 1;
  private nextExecutionId = 1;
  private nextUid = 1;
  private nextPreventedMatchId = 1;

  constructor(o: VenueOptions) {
    this.now = o.now;
    this.makerRate = o.makerRate;
    this.takerRate = o.takerRate;
    this.deliver = o.deliver;
    this.changed = o.changed;
    this.starting = Object.entries(o.startingBalances).map(([asset, amount]): [string, bigint] => [
      asset,
      dec(amount, `${asset} starting balance`),
    ]);
    for (const cfg of o.symbols) {
      const m: Market = {
        symbol: cfg.symbol,
        base: cfg.base,
        quote: cfg.quote,
        tick: dec(cfg.tickSize, `${cfg.symbol} tickSize`),
        step: dec(cfg.stepSize, `${cfg.symbol} stepSize`),
        minQty: dec(cfg.minQty, `${cfg.symbol} minQty`),
        maxQty: dec(cfg.maxQty, `${cfg.symbol} maxQty`),
        minNotional: dec(cfg.minNotional, `${cfg.symbol} minNotional`),
        defaults: parseBook(cfg.symbol, cfg.bids, cfg.asks),
        bids: [],
        asks: [],
        updateId: 1,
        nextTradeId: 1,
      };
      if (m.tick <= 0n || m.step <= 0n)
        throw new Error(`${cfg.symbol}: tickSize and stepSize must be positive`);
      this.markets.set(m.symbol, m);
      this.loadDefaultBook(m);
    }
    this.dirty.clear();
  }

  market(symbol: string): Market {
    const m = this.markets.get(symbol);
    if (m === undefined) throw new Error(`Unknown symbol ${symbol}`);
    return m;
  }

  account(apiKey: string): Account {
    const a = this.accounts.get(apiKey);
    if (a === undefined) throw new Error('Unknown API key');
    return a;
  }

  registerKey(publicKeyPem: string, canTrade: boolean): string {
    const publicKey = createPublicKey(publicKeyPem);
    if (publicKey.asymmetricKeyType !== 'ed25519') throw new Error('Only Ed25519 public keys are supported');
    let apiKey = randomId(64);
    while (this.accounts.has(apiKey)) apiKey = randomId(64);
    this.accounts.set(apiKey, {
      apiKey,
      publicKey,
      canTrade,
      uid: 100_000_000 + this.nextUid++,
      balances: this.startingBalances(),
      updateTime: this.now(),
    });
    return apiKey;
  }

  /** The monthly reset. Order and trade ids keep increasing. */
  reset(): void {
    this.orders.clear();
    this.trades = [];
    const now = this.now();
    for (const a of this.accounts.values()) {
      a.balances = this.startingBalances();
      a.updateTime = now;
    }
    for (const m of this.markets.values()) {
      this.loadDefaultBook(m);
      m.updateId++;
    }
    this.dirty.clear();
    this.changed([...this.markets.keys()]);
  }

  setBook(symbol: string, bids: [string, string][], asks: [string, string][]): void {
    const m = this.market(symbol);
    const book = parseBook(symbol, bids, asks);
    const op = this.begin();
    m.bids = m.bids.filter((e) => e.order !== null);
    m.asks = m.asks.filter((e) => e.order !== null);
    this.dirty.add(symbol);
    for (const [side, levels] of [
      ['BUY', book.bids],
      ['SELL', book.asks],
    ] as const) {
      for (const [price, qty] of levels) {
        // A new market-maker level that crosses an account's resting order trades with it first.
        const plan = this.plan(m, side, { limit: price, qty, quote: null, apiKey: null, stp: 'NONE' });
        for (const f of plan.fills) this.fill(op, m, f.entry, f.qty, null);
        if (qty > plan.executed)
          this.insert(m, { side, seq: this.nextSeq++, price, qty: qty - plan.executed, order: null });
      }
    }
    this.end(op);
  }

  /** A third party's taker order: a limit IOC at `price`, or a market order. */
  trade(symbol: string, side: Side, quantity: string, price?: string): void {
    const m = this.market(symbol);
    if (side !== 'BUY' && side !== 'SELL') throw new Error(`Invalid side ${String(side)}`);
    const qty = dec(quantity, 'quantity');
    if (qty <= 0n) throw new Error('The quantity must be positive');
    const limit = price === undefined ? null : dec(price, 'price');
    const plan = this.plan(m, side, { limit, qty, quote: null, apiKey: null, stp: 'NONE' });
    const op = this.begin();
    for (const f of plan.fills) this.fill(op, m, f.entry, f.qty, null);
    this.end(op);
  }

  /** Filters, duplicate check and funds; returns the match plan for `place`. */
  check(a: Account, r: OrderRequest, funds = true): Plan {
    const m = r.market;
    if (r.type === 'LIMIT' && (r.price < m.tick || r.price > MAX_PRICE || r.price % m.tick !== 0n))
      throw filterFailure('PRICE_FILTER');
    if (r.qty !== null && (r.qty < m.minQty || r.qty > m.maxQty || (r.qty - m.minQty) % m.step !== 0n))
      throw filterFailure('LOT_SIZE');
    const opposite = (r.side === 'BUY' ? m.asks : m.bids)[0];
    let notional: bigint | null = null;
    if (r.type === 'LIMIT') notional = mul(r.price, r.qty ?? 0n);
    else if (r.quoteQty !== null) notional = r.quoteQty;
    else if (opposite !== undefined) notional = mul(opposite.price, r.qty ?? 0n);
    if (notional !== null && notional < m.minNotional) throw filterFailure('NOTIONAL');
    if (r.type === 'LIMIT' && notional !== null && notional > MAX_NOTIONAL) throw filterFailure('NOTIONAL');
    if (
      r.type === 'LIMIT' &&
      r.timeInForce === 'GTC' &&
      this.openOrders(a.apiKey, m.symbol).length >= MAX_NUM_ORDERS
    )
      throw filterFailure('MAX_NUM_ORDERS');
    for (const o of this.orders.values())
      if (o.apiKey === a.apiKey && o.clientOrderId === r.clientOrderId && isOpen(o.status))
        throw new ApiError(400, -2010, 'Duplicate order sent.');
    const plan = this.plan(m, r.side, {
      limit: r.type === 'LIMIT' ? r.price : null,
      qty: r.qty,
      quote: r.quoteQty,
      apiKey: a.apiKey,
      stp: r.stp,
    });
    if (funds) {
      let need: bigint;
      if (r.side === 'SELL') need = r.qty ?? plan.executed;
      else if (r.type === 'LIMIT') need = mul(r.qty ?? 0n, r.price);
      else need = r.quoteQty ?? plan.quote;
      const free = a.balances.get(r.side === 'BUY' ? m.quote : m.base)?.free ?? 0n;
      if (free < need) throw new ApiError(400, -2010, INSUFFICIENT);
    }
    return plan;
  }

  place(a: Account, r: OrderRequest, plan: Plan): { order: Order; fills: Fill[] } {
    const m = r.market;
    const op = this.begin();
    const quoteMode = r.quoteQty !== null;
    const order: Order = {
      orderId: this.nextOrderId++,
      clientOrderId: r.clientOrderId,
      apiKey: a.apiKey,
      symbol: m.symbol,
      side: r.side,
      type: r.type,
      timeInForce: r.timeInForce,
      price: r.type === 'LIMIT' ? r.price : 0n,
      origQty: r.qty ?? plan.executed,
      executedQty: 0n,
      cumQuote: 0n,
      origQuoteQty: r.quoteQty ?? 0n,
      status: 'NEW',
      time: op.now,
      updateTime: op.now,
      workingTime: op.now,
      stp: r.stp,
      rests: r.type === 'LIMIT' && r.timeInForce === 'GTC',
      locked: 0n,
      entry: null,
    };
    this.orders.set(order.orderId, order);
    if (order.rests) {
      const asset = order.side === 'BUY' ? m.quote : m.base;
      const amount = order.side === 'BUY' ? mul(order.origQty, order.price) : order.origQty;
      const b = balanceOf(a, asset);
      b.free -= amount;
      b.locked += amount;
      order.locked = amount;
      this.touch(op, a.apiKey, asset);
    }
    this.report(op, order, 'NEW');
    const fokFailed = r.timeInForce === 'FOK' && (plan.executed < order.origQty || plan.takerPrevented);
    const fills: Fill[] = [];
    if (!fokFailed) {
      for (const e of plan.prevented) this.prevent(op, m, e, order);
      plan.fills.forEach(({ entry, qty }, i) => {
        const last = i === plan.fills.length - 1;
        const done = quoteMode ? last && !plan.exhausted && !plan.takerPrevented : undefined;
        const fill = this.fill(op, m, entry, qty, order, done);
        if (fill !== null) fills.push(fill);
      });
    }
    if (order.status !== 'FILLED') {
      if (plan.takerPrevented && !fokFailed) this.finish(op, order, 'EXPIRED_IN_MATCH', 'TRADE_PREVENTION');
      else if (order.rests) {
        order.entry = {
          side: order.side,
          seq: this.nextSeq++,
          price: order.price,
          qty: order.origQty - order.executedQty,
          order,
        };
        this.insert(m, order.entry);
      } else this.finish(op, order, 'EXPIRED', 'EXPIRED');
    }
    this.end(op);
    return { order, fills };
  }

  cancel(o: Order, cancelId: string): number {
    if (!isOpen(o.status)) throw new ApiError(400, -2011, 'Unknown order sent.');
    const m = this.market(o.symbol);
    const op = this.begin();
    if (o.entry !== null) this.remove(m, o.entry);
    o.entry = null;
    o.status = 'CANCELED';
    o.updateTime = op.now;
    this.release(op, o);
    this.report(op, o, 'CANCELED', { cancelId });
    this.end(op);
    return op.now;
  }

  /** By order id (and client order id, when both are given), or the newest order with that client order id. */
  find(
    apiKey: string,
    symbol: string,
    orderId: number | null,
    clientOrderId: string | null,
    openOnly = false,
  ) {
    if (orderId !== null) {
      const o = this.orders.get(orderId);
      if (o === undefined || o.apiKey !== apiKey || o.symbol !== symbol) return undefined;
      if (clientOrderId !== null && o.clientOrderId !== clientOrderId) return undefined;
      return o;
    }
    let found: Order | undefined;
    for (const o of this.orders.values())
      if (
        o.apiKey === apiKey &&
        o.symbol === symbol &&
        o.clientOrderId === clientOrderId &&
        (!openOnly || isOpen(o.status))
      )
        found = o;
    return found;
  }

  openOrders(apiKey: string, symbol?: string): Order[] {
    return [...this.orders.values()].filter(
      (o) => o.apiKey === apiKey && isOpen(o.status) && (symbol === undefined || o.symbol === symbol),
    );
  }

  balanceList(apiKey: string): { asset: string; free: string; locked: string }[] {
    return [...this.account(apiKey).balances].map(([asset, b]) => ({
      asset,
      free: fmt(b.free),
      locked: fmt(b.locked),
    }));
  }

  /** Resting liquidity aggregated by price, best first. */
  depth(m: Market, limit: number): { bids: [string, string][]; asks: [string, string][] } {
    const levels = (entries: Entry[]) => {
      const out: [bigint, bigint][] = [];
      for (const e of entries) {
        const last = out[out.length - 1];
        if (last !== undefined && last[0] === e.price) last[1] += e.qty;
        else if (out.length < limit) out.push([e.price, e.qty]);
        else break;
      }
      return out.map(([p, q]): [string, string] => [fmt(p), fmt(q)]);
    };
    return { bids: levels(m.bids), asks: levels(m.asks) };
  }

  private startingBalances(): Map<string, Balance> {
    return new Map(this.starting.map(([asset, amount]) => [asset, { free: amount, locked: 0n }]));
  }

  private loadDefaultBook(m: Market): void {
    m.bids = [];
    m.asks = [];
    for (const [price, qty] of m.defaults.bids)
      this.insert(m, { side: 'BUY', seq: this.nextSeq++, price, qty, order: null });
    for (const [price, qty] of m.defaults.asks)
      this.insert(m, { side: 'SELL', seq: this.nextSeq++, price, qty, order: null });
  }

  /** Walks the opposite side in price-time priority without changing anything. */
  private plan(m: Market, side: Side, t: Taker): Plan {
    const p: Plan = {
      fills: [],
      prevented: [],
      executed: 0n,
      quote: 0n,
      takerPrevented: false,
      exhausted: true,
    };
    for (const e of side === 'BUY' ? m.asks : m.bids) {
      if (t.limit !== null && (side === 'BUY' ? e.price > t.limit : e.price < t.limit)) {
        p.exhausted = false;
        break;
      }
      if (t.apiKey !== null && t.stp !== 'NONE' && e.order !== null && e.order.apiKey === t.apiKey) {
        if (t.stp !== 'EXPIRE_TAKER') p.prevented.push(e);
        if (t.stp !== 'EXPIRE_MAKER') {
          p.takerPrevented = true;
          p.exhausted = false;
          break;
        }
        continue;
      }
      let q: bigint;
      if (t.qty !== null) q = minOf(e.qty, t.qty - p.executed);
      else {
        // quoteOrderQty: as much as the remaining quote buys at this level, in whole steps.
        const raw = (((t.quote ?? 0n) - p.quote) * SCALE) / e.price;
        const affordable = raw < m.minQty ? 0n : raw - ((raw - m.minQty) % m.step);
        q = minOf(e.qty, affordable);
      }
      if (q <= 0n) {
        p.exhausted = false;
        break;
      }
      p.fills.push({ entry: e, qty: q });
      p.executed += q;
      p.quote += mul(q, e.price);
      if (t.qty !== null && p.executed === t.qty) {
        p.exhausted = false;
        break;
      }
    }
    if (t.quote !== null && p.exhausted) {
      // The book ran out, but if what is left of the quote buys less than one step, the order is complete.
      const last = p.fills[p.fills.length - 1];
      if (last !== undefined && ((t.quote - p.quote) * SCALE) / last.entry.price < m.minQty)
        p.exhausted = false;
    }
    return p;
  }

  /** One trade at the resting price; `taker` is null for a third party or the market maker. */
  private fill(op: Op, m: Market, entry: Entry, qty: bigint, taker: Order | null, takerDone?: boolean) {
    const price = entry.price;
    const quote = mul(qty, price);
    const tradeId = m.nextTradeId++;
    entry.qty -= qty;
    if (entry.qty === 0n) this.remove(m, entry);
    this.dirty.add(m.symbol);
    let fill: Fill | null = null;
    if (taker !== null) {
      taker.executedQty += qty;
      taker.cumQuote += quote;
      taker.updateTime = op.now;
      taker.status = (takerDone ?? taker.executedQty === taker.origQty) ? 'FILLED' : 'PARTIALLY_FILLED';
      fill = this.settle(op, m, taker, qty, price, quote, tradeId, false);
    }
    const maker = entry.order;
    if (maker !== null) {
      maker.executedQty += qty;
      maker.cumQuote += quote;
      maker.updateTime = op.now;
      maker.status = maker.executedQty === maker.origQty ? 'FILLED' : 'PARTIALLY_FILLED';
      if (maker.status === 'FILLED') maker.entry = null;
      this.settle(op, m, maker, qty, price, quote, tradeId, true);
      if (maker.status === 'FILLED') this.release(op, maker);
    }
    return fill;
  }

  /** Moves one side's balances for a trade, records it and reports it. The buyer pays commission in the base asset, the seller in the quote asset. */
  private settle(
    op: Op,
    m: Market,
    o: Order,
    qty: bigint,
    price: bigint,
    quote: bigint,
    tradeId: number,
    maker: boolean,
  ): Fill {
    const a = this.account(o.apiKey);
    const rate = maker ? this.makerRate : this.takerRate;
    const base = balanceOf(a, m.base);
    const quoteBalance = balanceOf(a, m.quote);
    const buyer = o.side === 'BUY';
    const commission = buyer ? mul(qty, rate) : mul(quote, rate);
    const commissionAsset = buyer ? m.base : m.quote;
    if (buyer) {
      if (o.rests) {
        // The lock was taken at the order's price; a better fill price frees the difference.
        const part = minOf(mul(qty, o.price), o.locked);
        o.locked -= part;
        quoteBalance.locked -= part;
        quoteBalance.free += part - quote;
      } else quoteBalance.free -= quote;
      base.free += qty - commission;
    } else {
      if (o.rests) {
        const part = minOf(qty, o.locked);
        o.locked -= part;
        base.locked -= part;
        base.free += part - qty;
      } else base.free -= qty;
      quoteBalance.free += quote - commission;
    }
    this.touch(op, a.apiKey, m.base, m.quote);
    this.trades.push({
      symbol: m.symbol,
      id: tradeId,
      orderId: o.orderId,
      apiKey: o.apiKey,
      price,
      qty,
      quoteQty: quote,
      commission,
      commissionAsset,
      time: op.now,
      isBuyer: buyer,
      isMaker: maker,
    });
    const fill: Fill = { price, qty, commission, commissionAsset, tradeId };
    this.report(op, o, 'TRADE', { fill, maker });
    return fill;
  }

  /** Self-trade prevention: the same account's resting order expires instead of matching. */
  private prevent(op: Op, m: Market, e: Entry, taker: Order): void {
    const maker = e.order;
    if (maker === null) return;
    this.remove(m, e);
    maker.entry = null;
    const prevented = maker.origQty - maker.executedQty;
    maker.status = 'EXPIRED_IN_MATCH';
    maker.updateTime = op.now;
    this.release(op, maker);
    this.report(op, maker, 'TRADE_PREVENTION', {
      fields: {
        v: this.nextPreventedMatchId++,
        A: fmt(prevented),
        B: fmt(prevented),
        U: taker.orderId,
        u: -1,
      },
    });
  }

  private finish(op: Op, o: Order, status: OrderStatus, executionType: string): void {
    o.status = status;
    o.updateTime = op.now;
    this.release(op, o);
    this.report(op, o, executionType);
  }

  /** Unlocks what an order that will not trade any more still holds. */
  private release(op: Op, o: Order): void {
    if (o.locked === 0n) return;
    const m = this.market(o.symbol);
    const asset = o.side === 'BUY' ? m.quote : m.base;
    const b = balanceOf(this.account(o.apiKey), asset);
    b.locked -= o.locked;
    b.free += o.locked;
    o.locked = 0n;
    this.touch(op, o.apiKey, asset);
  }

  private insert(m: Market, e: Entry): void {
    const list = e.side === 'BUY' ? m.bids : m.asks;
    const i = list.findIndex((x) => (e.side === 'BUY' ? x.price < e.price : x.price > e.price));
    if (i < 0) list.push(e);
    else list.splice(i, 0, e);
    this.dirty.add(m.symbol);
  }

  private remove(m: Market, e: Entry): void {
    const list = e.side === 'BUY' ? m.bids : m.asks;
    const i = list.indexOf(e);
    if (i >= 0) list.splice(i, 1);
    this.dirty.add(m.symbol);
  }

  private touch(op: Op, apiKey: string, ...assets: string[]): void {
    let set = op.touched.get(apiKey);
    if (set === undefined) {
      set = new Set();
      op.touched.set(apiKey, set);
    }
    for (const asset of assets) set.add(asset);
  }

  private begin(): Op {
    return { now: this.now(), events: [], touched: new Map() };
  }

  /** Adds `outboundAccountPosition` (after the execution reports) for every account whose balances moved, then delivers. */
  private end(op: Op): void {
    for (const [apiKey, assets] of op.touched) {
      const a = this.accounts.get(apiKey);
      if (a === undefined) continue;
      a.updateTime = op.now;
      op.events.push({
        apiKey,
        event: {
          e: 'outboundAccountPosition',
          E: op.now,
          u: op.now,
          B: [...assets].map((asset) => {
            const b = balanceOf(a, asset);
            return { a: asset, f: fmt(b.free), l: fmt(b.locked) };
          }),
        },
      });
    }
    const symbols = [...this.dirty];
    this.dirty.clear();
    for (const s of symbols) {
      const m = this.markets.get(s);
      if (m !== undefined) m.updateId++;
    }
    if (op.events.length > 0) this.deliver(op.events);
    if (symbols.length > 0) this.changed(symbols);
  }

  private report(
    op: Op,
    o: Order,
    executionType: string,
    extra: { fill?: Fill; maker?: boolean; cancelId?: string; fields?: Record<string, unknown> } = {},
  ): void {
    const f = extra.fill;
    op.events.push({
      apiKey: o.apiKey,
      event: {
        e: 'executionReport',
        E: op.now,
        s: o.symbol,
        c: extra.cancelId ?? o.clientOrderId,
        S: o.side,
        o: o.type,
        f: o.timeInForce,
        q: fmt(o.origQty),
        p: fmt(o.price),
        P: ZERO,
        F: ZERO,
        g: -1,
        C: extra.cancelId === undefined ? '' : o.clientOrderId,
        x: executionType,
        X: o.status,
        r: 'NONE',
        i: o.orderId,
        l: fmt(f?.qty ?? 0n),
        z: fmt(o.executedQty),
        L: fmt(f?.price ?? 0n),
        n: f === undefined ? '0' : fmt(f.commission),
        N: f === undefined ? null : f.commissionAsset,
        T: op.now,
        t: f === undefined ? -1 : f.tradeId,
        I: this.nextExecutionId++,
        w: o.rests && isOpen(o.status),
        m: extra.maker ?? false,
        M: false,
        O: o.time,
        Z: fmt(o.cumQuote),
        Y: fmt(f === undefined ? 0n : mul(f.qty, f.price)),
        Q: fmt(o.origQuoteQty),
        W: o.workingTime,
        V: o.stp,
        ...extra.fields,
      },
    });
  }
}

// ---------------------------------------------------------------------------------------------------------
// Response shapes

function simOrder(o: Order): SimOrder {
  return {
    orderId: o.orderId,
    clientOrderId: o.clientOrderId,
    apiKey: o.apiKey,
    symbol: o.symbol,
    side: o.side,
    type: o.type,
    timeInForce: o.timeInForce,
    price: fmt(o.price),
    origQty: fmt(o.origQty),
    executedQty: fmt(o.executedQty),
    cummulativeQuoteQty: fmt(o.cumQuote),
    status: o.status,
    time: o.time,
    updateTime: o.updateTime,
  };
}

function newOrderJson(o: Order, fills: Fill[], respType: string) {
  const ack = {
    symbol: o.symbol,
    orderId: o.orderId,
    orderListId: -1,
    clientOrderId: o.clientOrderId,
    transactTime: o.time,
  };
  if (respType === 'ACK') return ack;
  const result = {
    ...ack,
    price: fmt(o.price),
    origQty: fmt(o.origQty),
    executedQty: fmt(o.executedQty),
    origQuoteOrderQty: fmt(o.origQuoteQty),
    cummulativeQuoteQty: fmt(o.cumQuote),
    status: o.status,
    timeInForce: o.timeInForce,
    type: o.type,
    side: o.side,
    workingTime: o.workingTime,
    selfTradePreventionMode: o.stp,
  };
  if (respType === 'RESULT') return result;
  return {
    ...result,
    fills: fills.map((f) => ({
      price: fmt(f.price),
      qty: fmt(f.qty),
      commission: fmt(f.commission),
      commissionAsset: f.commissionAsset,
      tradeId: f.tradeId,
    })),
  };
}

function queryOrderJson(o: Order) {
  return {
    symbol: o.symbol,
    orderId: o.orderId,
    orderListId: -1,
    clientOrderId: o.clientOrderId,
    price: fmt(o.price),
    origQty: fmt(o.origQty),
    executedQty: fmt(o.executedQty),
    cummulativeQuoteQty: fmt(o.cumQuote),
    status: o.status,
    timeInForce: o.timeInForce,
    type: o.type,
    side: o.side,
    stopPrice: ZERO,
    icebergQty: ZERO,
    time: o.time,
    updateTime: o.updateTime,
    isWorking: true,
    workingTime: o.workingTime,
    origQuoteOrderQty: fmt(o.origQuoteQty),
    selfTradePreventionMode: o.stp,
  };
}

// ---------------------------------------------------------------------------------------------------------
// Request helpers

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

function randomId(length: number): string {
  let out = '';
  for (const b of randomBytes(length)) out += ALNUM.charAt(b % ALNUM.length);
  return out;
}

function decodeComponent(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    throw new ApiError(400, -1100, 'Illegal characters found in a parameter.');
  }
}

/** application/x-www-form-urlencoded parameters of the query string and the body; duplicates are refused. */
function parseParams(rawQuery: string, rawBody: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const raw of [rawQuery, rawBody])
    for (const part of raw.split('&')) {
      if (part === '') continue;
      const eq = part.indexOf('=');
      const name = decodeComponent(eq < 0 ? part : part.slice(0, eq));
      if (out.has(name)) throw new ApiError(400, -1101, 'Duplicate values for a parameter detected.');
      out.set(name, decodeComponent(eq < 0 ? '' : part.slice(eq + 1)));
    }
  return out;
}

/** The raw text with the `signature=` pair removed, exactly as received otherwise. */
function stripSignature(raw: string): string {
  return raw
    .split('&')
    .filter((part) => !part.startsWith('signature='))
    .join('&');
}

function verifySignature(key: KeyObject, payload: string, signature: string): boolean {
  try {
    return verify(null, Buffer.from(payload, 'utf8'), key, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

function checkTimestamp(
  timestamp: string | undefined,
  recvWindow: string | undefined,
  serverTime: number,
): void {
  if (timestamp === undefined || timestamp === '') throw mandatory('timestamp');
  if (!/^\d{1,20}$/.test(timestamp)) throw illegal('timestamp', '^[0-9]{1,20}$');
  let window = 5000;
  if (recvWindow !== undefined && recvWindow !== '') {
    if (!/^\d{1,20}(\.\d{1,3})?$/.test(recvWindow))
      throw illegal('recvWindow', '^[0-9]{1,20}(\\.[0-9]{1,3})?$');
    window = Number(recvWindow);
    if (window > 60_000) throw new ApiError(400, -1131, 'recvWindow must be less than 60000');
  }
  const t = Number(timestamp);
  if (t >= serverTime + 1000)
    throw new ApiError(400, -1021, "Timestamp for this request was 1000ms ahead of the server's time.");
  if (serverTime - t > window)
    throw new ApiError(400, -1021, 'Timestamp for this request is outside of the recvWindow.');
}

function present(p: Map<string, string>, name: string): boolean {
  const v = p.get(name);
  return v !== undefined && v !== '';
}

function need(p: Map<string, string>, name: string): string {
  const v = p.get(name);
  if (v === undefined || v === '') throw mandatory(name);
  return v;
}

function amount(p: Map<string, string>, name: string): bigint {
  const r = parseDecimal(need(p, name));
  if (r.ok) return r.value;
  if (r.precision) throw new ApiError(400, -1111, 'Precision is over the maximum defined for this asset.');
  throw illegal(name, DECIMAL_RANGE);
}

function optionalInt(p: Map<string, string>, name: string): number | null {
  const v = p.get(name);
  if (v === undefined || v === '') return null;
  if (!/^\d{1,20}$/.test(v)) throw illegal(name, '^[0-9]{1,20}$');
  return Number(v);
}

function limitParam(p: Map<string, string>, fallback: number, max: number): number {
  const v = optionalInt(p, 'limit') ?? fallback;
  return Math.max(1, Math.min(max, v));
}

function orderRef(p: Map<string, string>): { orderId: number | null; clientOrderId: string | null } {
  const orderId = optionalInt(p, 'orderId');
  const clientOrderId = p.get('origClientOrderId');
  const hasClientId = clientOrderId !== undefined && clientOrderId !== '';
  if (orderId === null && !hasClientId)
    throw new ApiError(
      400,
      -1102,
      "Param 'origClientOrderId' or 'orderId' must be sent, but both were empty/null!",
    );
  return { orderId, clientOrderId: hasClientId ? clientOrderId : null };
}

function headerOf(req: IncomingMessage, name: string): string | null {
  const v = req.headers[name];
  if (typeof v === 'string') return v;
  return Array.isArray(v) ? (v[0] ?? null) : null;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 1_000_000) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function rawText(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** A WebSocket API parameter as it appears in the signed payload. */
function scalar(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json;charset=UTF-8');
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
}

function sendWs(ws: WebSocket, body: unknown): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(body));
}

interface Counter {
  start: number;
  count: number;
}

/** A fixed window aligned to the clock. */
function counter(map: Map<string, Counter>, key: string, size: number, at: number): Counter {
  const start = Math.floor(at / size) * size;
  let c = map.get(key);
  if (c === undefined || c.start !== start) {
    c = { start, count: 0 };
    map.set(key, c);
  }
  return c;
}

/** Whole seconds to the window's end. */
function retryAfter(c: Counter, size: number, at: number): string {
  return String(Math.max(1, Math.ceil((c.start + size - at) / 1000)));
}

type StreamSpec = { symbol: string; kind: 'bookTicker' } | { symbol: string; kind: 'depth'; levels: number };

function parseStream(name: string): StreamSpec | null {
  const m = /^([a-z0-9]+)@(?:(bookticker)|depth(5|10|20)(?:@(?:100|1000)ms)?)$/i.exec(name);
  if (m === null) return null;
  const symbol = (m[1] ?? '').toUpperCase();
  return m[2] !== undefined
    ? { symbol, kind: 'bookTicker' }
    : { symbol, kind: 'depth', levels: Number(m[3]) };
}

// ---------------------------------------------------------------------------------------------------------
// The server

interface RequestRecord {
  method: string;
  path: string;
  at: number;
  apiKey: string | null;
  status: number;
}

interface Violation {
  kind: 'weight' | 'orders10s' | 'ordersDay';
  at: number;
  apiKey: string | null;
}

interface ApiConnection {
  ws: WebSocket;
  ip: string;
  connectedSince: number;
  apiKey: string | null;
  authorizedSince: number | null;
  subscriptionId: number | null;
  subscriptionKey: string | null;
  nextSubscriptionId: number;
  missedPongs: number;
}

interface StreamConnection {
  ws: WebSocket;
  combined: boolean;
  streams: Set<string>;
  missedPongs: number;
}

interface Ctx {
  params: Map<string, string>;
  rawQuery: string;
  rawBody: string;
  apiKey: string | null;
  headers: Record<string, string>;
  at: number;
}

interface Route {
  weight: (p: Map<string, string>) => number;
  handle: (c: Ctx) => unknown;
}

interface WsMethod {
  weight: number;
  run: (c: ApiConnection, p: Record<string, unknown>, at: number) => unknown;
}

type OneShot = 'drop-request' | 'drop-response' | 'timeout-1007' | 'error-503';

const CHAOS_MODES: readonly ChaosMode['mode'][] = [
  'drop-request',
  'drop-response',
  'timeout-1007',
  'error-503',
  'cut-user-streams',
  'blackhole',
];

export async function startSim(o: SimOptions = {}): Promise<TestnetSim> {
  const now = o.now ?? (() => Date.now());
  const limits = o.rateLimits ?? { weightPerMinute: 6000, ordersPer10s: 50, ordersPerDay: 160_000 };
  const defaultStp: Stp = o.selfTradePrevention ?? 'NONE';
  const pingIntervalMs = o.pingIntervalMs ?? 20_000;
  const marketDataIntervalMs = o.marketDataIntervalMs ?? 500;
  const host = o.host ?? '127.0.0.1';

  const apiConnections = new Set<ApiConnection>();
  const streamConnections = new Set<StreamConnection>();
  const sockets = new Set<Socket>();
  const held = new Set<Duplex>();
  const weights = new Map<string, Counter>();
  const orders10s = new Map<string, Counter>();
  const ordersDay = new Map<string, Counter>();
  const violationLog: Violation[] = [];
  const requestLog: RequestRecord[] = [];
  const dirtySymbols = new Set<string>();
  let flushScheduled = false;
  let oneShot: OneShot | null = null;
  let blackholeTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  const venue = new Venue({
    now,
    symbols: structuredClone(o.symbols ?? DEFAULT_SYMBOLS),
    startingBalances: o.startingBalances ?? DEFAULT_BALANCES,
    makerRate: dec(o.commission?.maker ?? '0', 'maker commission'),
    takerRate: dec(o.commission?.taker ?? '0', 'taker commission'),
    deliver: (events) => {
      for (const { apiKey, event } of events)
        for (const c of apiConnections)
          if (c.subscriptionId !== null && c.subscriptionKey === apiKey)
            sendWs(c.ws, { subscriptionId: c.subscriptionId, event });
    },
    changed: (symbols) => {
      for (const s of symbols) dirtySymbols.add(s);
      if (flushScheduled) return;
      flushScheduled = true;
      setImmediate(() => {
        flushScheduled = false;
        const list = [...dirtySymbols];
        dirtySymbols.clear();
        for (const c of streamConnections) pushStreams(c, list);
      });
    },
  });

  // ----- bookkeeping

  function finish(rec: RequestRecord, status = 0): void {
    rec.status = status;
    requestLog.push(rec);
    if (o.log !== undefined) {
      const key = rec.apiKey === null ? '-' : `${rec.apiKey.slice(0, 8)}...`;
      o.log(
        `${new Date(rec.at).toISOString()} ${rec.method} ${rec.path} ${status === 0 ? 'no-answer' : String(status)} key=${key}`,
      );
    }
  }

  function useWeight(ip: string, weight: number, apiKey: string | null, at: number): void {
    const w = counter(weights, ip, MINUTE, at);
    w.count += weight;
    if (w.count <= limits.weightPerMinute) return;
    violationLog.push({ kind: 'weight', at, apiKey });
    throw new ApiError(
      429,
      -1003,
      `Too much request weight used; current limit is ${limits.weightPerMinute} request weight per 1 MINUTE.`,
      { 'Retry-After': retryAfter(w, MINUTE, at) },
      w.start + MINUTE,
    );
  }

  function useOrder(apiKey: string, at: number): { tenSeconds: Counter; day: Counter } {
    const tenSeconds = counter(orders10s, apiKey, TEN_SECONDS, at);
    const day = counter(ordersDay, apiKey, DAY, at);
    if (tenSeconds.count >= limits.ordersPer10s) {
      violationLog.push({ kind: 'orders10s', at, apiKey });
      throw new ApiError(
        429,
        -1015,
        `Too many new orders; current limit is ${limits.ordersPer10s} orders per 10 SECOND.`,
        { 'Retry-After': retryAfter(tenSeconds, TEN_SECONDS, at) },
        tenSeconds.start + TEN_SECONDS,
      );
    }
    if (day.count >= limits.ordersPerDay) {
      violationLog.push({ kind: 'ordersDay', at, apiKey });
      throw new ApiError(
        429,
        -1015,
        `Too many new orders; current limit is ${limits.ordersPerDay} orders per 1 DAY.`,
        { 'Retry-After': retryAfter(day, DAY, at) },
        day.start + DAY,
      );
    }
    return { tenSeconds, day };
  }

  // ----- REST

  function signed(c: Ctx, trading: boolean): Account {
    if (c.apiKey === null || c.apiKey === '') throw new ApiError(401, -2014, 'API-key format invalid.');
    const a = venue.accounts.get(c.apiKey);
    if (a === undefined || (trading && !a.canTrade)) throw new ApiError(401, -2015, BAD_KEY);
    checkTimestamp(c.params.get('timestamp'), c.params.get('recvWindow'), c.at);
    const signature = c.params.get('signature');
    if (signature === undefined || signature === '') throw mandatory('signature');
    // Binance signs the query string followed directly by the body ("totalParams"), signature removed.
    const payload = stripSignature(c.rawQuery) + stripSignature(c.rawBody);
    if (!verifySignature(a.publicKey, payload, signature)) throw new ApiError(400, -1022, BAD_SIGNATURE);
    return a;
  }

  function marketOf(p: Map<string, string>): Market {
    const m = venue.markets.get(need(p, 'symbol'));
    if (m === undefined) throw invalidSymbol();
    return m;
  }

  function marketsOf(p: Map<string, string>): Market[] {
    if (present(p, 'symbol')) return [marketOf(p)];
    const raw = p.get('symbols');
    if (raw === undefined || raw === '') return [...venue.markets.values()];
    let names: unknown;
    try {
      names = JSON.parse(raw);
    } catch {
      names = null;
    }
    if (!Array.isArray(names) || names.some((n) => typeof n !== 'string'))
      throw illegal('symbols', '^\\[("[A-Z0-9-_.]{1,20}"(,"[A-Z0-9-_.]{1,20}"){0,}){0,1}\\]$');
    return names.map((n) => {
      const m = venue.markets.get(String(n));
      if (m === undefined) throw invalidSymbol();
      return m;
    });
  }

  function parseOrder(p: Map<string, string>): { request: OrderRequest; respType: string } {
    const market = marketOf(p);
    const side = need(p, 'side');
    if (side !== 'BUY' && side !== 'SELL') throw new ApiError(400, -1117, 'Invalid side.');
    const type = need(p, 'type');
    if (type !== 'LIMIT' && type !== 'MARKET') throw new ApiError(400, -1116, 'Invalid orderType.');
    let timeInForce: TimeInForce = 'GTC';
    let price = 0n;
    let qty: bigint | null = null;
    let quoteQty: bigint | null = null;
    if (type === 'LIMIT') {
      const tif = need(p, 'timeInForce');
      if (tif !== 'GTC' && tif !== 'IOC' && tif !== 'FOK')
        throw new ApiError(400, -1115, 'Invalid timeInForce.');
      timeInForce = tif;
      qty = amount(p, 'quantity');
      price = amount(p, 'price');
      if (present(p, 'quoteOrderQty')) throw notRequired('quoteOrderQty');
    } else {
      if (present(p, 'timeInForce')) throw notRequired('timeInForce');
      if (present(p, 'price')) throw notRequired('price');
      const byQty = present(p, 'quantity');
      const byQuote = present(p, 'quoteOrderQty');
      if (!byQty && !byQuote)
        throw new ApiError(
          400,
          -1102,
          "Param 'quantity' or 'quoteOrderQty' must be sent, but both were empty/null!",
        );
      if (byQty && byQuote) throw notRequired('quoteOrderQty');
      if (byQty) qty = amount(p, 'quantity');
      else quoteQty = amount(p, 'quoteOrderQty');
    }
    const clientOrderId = p.get('newClientOrderId') || randomId(22);
    if (!/^[\w-]{1,36}$/.test(clientOrderId)) throw illegal('newClientOrderId', '^[a-zA-Z0-9-_]{1,36}$');
    const stp = p.get('selfTradePreventionMode') || defaultStp;
    if (!STP_MODES.includes(stp as Stp))
      throw new ApiError(400, -2010, 'This symbol does not allow the specified self-trade prevention mode.');
    const respType = p.get('newOrderRespType') || 'FULL';
    if (respType !== 'ACK' && respType !== 'RESULT' && respType !== 'FULL')
      throw illegal('newOrderRespType', 'ACK, RESULT, FULL');
    return {
      request: { market, side, type, timeInForce, price, qty, quoteQty, clientOrderId, stp: stp as Stp },
      respType,
    };
  }

  function newOrder(c: Ctx) {
    const a = signed(c, true);
    const counts = useOrder(a.apiKey, c.at);
    const { request, respType } = parseOrder(c.params);
    const plan = venue.check(a, request);
    const { order, fills } = venue.place(a, request, plan);
    counts.tenSeconds.count++;
    counts.day.count++;
    c.headers['X-MBX-ORDER-COUNT-10S'] = String(counts.tenSeconds.count);
    c.headers['X-MBX-ORDER-COUNT-1D'] = String(counts.day.count);
    return newOrderJson(order, fills, respType);
  }

  function testOrder(c: Ctx) {
    const a = signed(c, true);
    venue.check(a, parseOrder(c.params).request, false);
    return {};
  }

  function cancelOrder(c: Ctx) {
    const a = signed(c, true);
    const m = marketOf(c.params);
    const ref = orderRef(c.params);
    const order =
      (ref.orderId === null ? venue.find(a.apiKey, m.symbol, null, ref.clientOrderId, true) : undefined) ??
      venue.find(a.apiKey, m.symbol, ref.orderId, ref.clientOrderId);
    if (order === undefined) throw new ApiError(400, -2011, 'Unknown order sent.');
    const cancelId = c.params.get('newClientOrderId') || randomId(22);
    const transactTime = venue.cancel(order, cancelId);
    return {
      symbol: order.symbol,
      origClientOrderId: order.clientOrderId,
      orderId: order.orderId,
      orderListId: -1,
      clientOrderId: cancelId,
      transactTime,
      price: fmt(order.price),
      origQty: fmt(order.origQty),
      executedQty: fmt(order.executedQty),
      origQuoteOrderQty: fmt(order.origQuoteQty),
      cummulativeQuoteQty: fmt(order.cumQuote),
      status: order.status,
      timeInForce: order.timeInForce,
      type: order.type,
      side: order.side,
      selfTradePreventionMode: order.stp,
    };
  }

  function queryOrder(c: Ctx) {
    const a = signed(c, false);
    const m = marketOf(c.params);
    const ref = orderRef(c.params);
    const order = venue.find(a.apiKey, m.symbol, ref.orderId, ref.clientOrderId);
    if (order === undefined) throw new ApiError(400, -2013, 'Order does not exist.');
    return queryOrderJson(order);
  }

  function openOrders(c: Ctx) {
    const a = signed(c, false);
    const symbol = present(c.params, 'symbol') ? marketOf(c.params).symbol : undefined;
    return venue.openOrders(a.apiKey, symbol).map(queryOrderJson);
  }

  function allOrders(c: Ctx) {
    const a = signed(c, false);
    const m = marketOf(c.params);
    const fromId = optionalInt(c.params, 'orderId');
    const start = optionalInt(c.params, 'startTime');
    const end = optionalInt(c.params, 'endTime');
    const limit = limitParam(c.params, 500, 1000);
    const list = [...venue.orders.values()].filter(
      (o) =>
        o.apiKey === a.apiKey &&
        o.symbol === m.symbol &&
        (fromId === null || o.orderId >= fromId) &&
        (start === null || o.time >= start) &&
        (end === null || o.time <= end),
    );
    return (fromId !== null || start !== null ? list.slice(0, limit) : list.slice(-limit)).map(
      queryOrderJson,
    );
  }

  function account(c: Ctx) {
    const a = signed(c, false);
    const omitZero = c.params.get('omitZeroBalances') === 'true';
    const bps = (rate: bigint) => Number((rate * 10_000n) / SCALE);
    return {
      makerCommission: bps(venue.makerRate),
      takerCommission: bps(venue.takerRate),
      buyerCommission: 0,
      sellerCommission: 0,
      commissionRates: {
        maker: fmt(venue.makerRate),
        taker: fmt(venue.takerRate),
        buyer: ZERO,
        seller: ZERO,
      },
      canTrade: a.canTrade,
      canWithdraw: false,
      canDeposit: false,
      brokered: false,
      requireSelfTradePrevention: false,
      preventSor: false,
      updateTime: a.updateTime,
      accountType: 'SPOT',
      balances: venue.balanceList(a.apiKey).filter((b) => !omitZero || b.free !== ZERO || b.locked !== ZERO),
      permissions: ['SPOT'],
      uid: a.uid,
    };
  }

  function myTrades(c: Ctx) {
    const a = signed(c, false);
    const m = marketOf(c.params);
    const orderId = optionalInt(c.params, 'orderId');
    const fromId = optionalInt(c.params, 'fromId');
    const start = optionalInt(c.params, 'startTime');
    const end = optionalInt(c.params, 'endTime');
    const limit = limitParam(c.params, 500, 1000);
    const list = venue.trades.filter(
      (t) =>
        t.apiKey === a.apiKey &&
        t.symbol === m.symbol &&
        (orderId === null || t.orderId === orderId) &&
        (fromId === null || t.id >= fromId) &&
        (start === null || t.time >= start) &&
        (end === null || t.time <= end),
    );
    return (fromId !== null || start !== null ? list.slice(0, limit) : list.slice(-limit)).map((t) => ({
      symbol: t.symbol,
      id: t.id,
      orderId: t.orderId,
      orderListId: -1,
      price: fmt(t.price),
      qty: fmt(t.qty),
      quoteQty: fmt(t.quoteQty),
      commission: fmt(t.commission),
      commissionAsset: t.commissionAsset,
      time: t.time,
      isBuyer: t.isBuyer,
      isMaker: t.isMaker,
      isBestMatch: true,
    }));
  }

  function exchangeInfo(c: Ctx) {
    return {
      timezone: 'UTC',
      serverTime: c.at,
      rateLimits: [
        {
          rateLimitType: 'REQUEST_WEIGHT',
          interval: 'MINUTE',
          intervalNum: 1,
          limit: limits.weightPerMinute,
        },
        { rateLimitType: 'ORDERS', interval: 'SECOND', intervalNum: 10, limit: limits.ordersPer10s },
        { rateLimitType: 'ORDERS', interval: 'DAY', intervalNum: 1, limit: limits.ordersPerDay },
        { rateLimitType: 'RAW_REQUESTS', interval: 'MINUTE', intervalNum: 5, limit: 300_000 },
      ],
      exchangeFilters: [],
      symbols: marketsOf(c.params).map((m) => ({
        symbol: m.symbol,
        status: 'TRADING',
        baseAsset: m.base,
        baseAssetPrecision: 8,
        quoteAsset: m.quote,
        quotePrecision: 8,
        quoteAssetPrecision: 8,
        baseCommissionPrecision: 8,
        quoteCommissionPrecision: 8,
        orderTypes: ['LIMIT', 'LIMIT_MAKER', 'MARKET'],
        icebergAllowed: false,
        ocoAllowed: false,
        otoAllowed: false,
        quoteOrderQtyMarketAllowed: true,
        allowTrailingStop: false,
        cancelReplaceAllowed: false,
        amendAllowed: false,
        isSpotTradingAllowed: true,
        isMarginTradingAllowed: false,
        filters: [
          {
            filterType: 'PRICE_FILTER',
            minPrice: fmt(m.tick),
            maxPrice: fmt(MAX_PRICE),
            tickSize: fmt(m.tick),
          },
          { filterType: 'LOT_SIZE', minQty: fmt(m.minQty), maxQty: fmt(m.maxQty), stepSize: fmt(m.step) },
          {
            filterType: 'MARKET_LOT_SIZE',
            minQty: fmt(m.minQty),
            maxQty: fmt(m.maxQty),
            stepSize: fmt(m.step),
          },
          {
            filterType: 'NOTIONAL',
            minNotional: fmt(m.minNotional),
            applyMinToMarket: true,
            maxNotional: fmt(MAX_NOTIONAL),
            applyMaxToMarket: false,
            avgPriceMins: 5,
          },
          { filterType: 'MAX_NUM_ORDERS', maxNumOrders: MAX_NUM_ORDERS },
        ],
        permissions: [],
        permissionSets: [['SPOT']],
        defaultSelfTradePreventionMode: defaultStp,
        allowedSelfTradePreventionModes: STP_MODES,
      })),
    };
  }

  function bookTicker(m: Market) {
    const { bids, asks } = venue.depth(m, 1);
    return {
      symbol: m.symbol,
      bidPrice: bids[0]?.[0] ?? ZERO,
      bidQty: bids[0]?.[1] ?? ZERO,
      askPrice: asks[0]?.[0] ?? ZERO,
      askQty: asks[0]?.[1] ?? ZERO,
    };
  }

  const routes = new Map<string, Route>([
    ['GET /api/v3/ping', { weight: () => 1, handle: () => ({}) }],
    ['GET /api/v3/time', { weight: () => 1, handle: (c) => ({ serverTime: c.at }) }],
    ['GET /api/v3/exchangeInfo', { weight: () => 20, handle: exchangeInfo }],
    [
      'GET /api/v3/depth',
      {
        weight: (p) => {
          const limit = Number(p.get('limit') ?? 100);
          return limit <= 100 ? 5 : limit <= 500 ? 25 : limit <= 1000 ? 50 : 250;
        },
        handle: (c) => ({
          lastUpdateId: marketOf(c.params).updateId,
          ...venue.depth(marketOf(c.params), limitParam(c.params, 100, 5000)),
        }),
      },
    ],
    [
      'GET /api/v3/ticker/bookTicker',
      {
        weight: (p) => (present(p, 'symbol') ? 2 : 4),
        handle: (c) =>
          present(c.params, 'symbol') ? bookTicker(marketOf(c.params)) : marketsOf(c.params).map(bookTicker),
      },
    ],
    ['POST /api/v3/order', { weight: () => 1, handle: newOrder }],
    ['POST /api/v3/order/test', { weight: () => 1, handle: testOrder }],
    ['DELETE /api/v3/order', { weight: () => 1, handle: cancelOrder }],
    ['GET /api/v3/order', { weight: () => 4, handle: queryOrder }],
    ['GET /api/v3/openOrders', { weight: (p) => (present(p, 'symbol') ? 6 : 80), handle: openOrders }],
    ['GET /api/v3/allOrders', { weight: () => 20, handle: allOrders }],
    ['GET /api/v3/account', { weight: () => 20, handle: account }],
    ['GET /api/v3/myTrades', { weight: (p) => (present(p, 'orderId') ? 5 : 20), handle: myTrades }],
  ]);

  function api(
    req: IncomingMessage,
    res: ServerResponse,
    rec: RequestRecord,
    rawQuery: string,
    rawBody: string,
  ) {
    const ip = req.socket.remoteAddress ?? 'unknown';
    let after: 'drop-response' | 'timeout-1007' | null = null;
    if (rec.method === 'POST' && rec.path === '/api/v3/order' && oneShot !== null) {
      const mode = oneShot;
      oneShot = null;
      if (mode === 'drop-request') {
        finish(rec);
        req.socket.destroy();
        return;
      }
      if (mode === 'error-503') {
        reply(res, rec, ip, 503, { code: -1008, msg: SERVER_BUSY });
        return;
      }
      after = mode;
    }
    const headers: Record<string, string> = {};
    let status = 200;
    let body: unknown;
    try {
      const route = routes.get(`${rec.method} ${rec.path}`);
      if (route === undefined) throw new ApiError(404, -1000, `Unknown endpoint ${rec.method} ${rec.path}.`);
      let params: Map<string, string>;
      try {
        params = parseParams(rawQuery, rawBody);
      } catch (e) {
        useWeight(ip, route.weight(new Map()), rec.apiKey, rec.at);
        throw e;
      }
      const at = now();
      useWeight(ip, route.weight(params), rec.apiKey, at);
      body = route.handle({ params, rawQuery, rawBody, apiKey: rec.apiKey, headers, at });
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError(500, -1000, UNKNOWN_ERROR);
      status = err.status;
      body = { code: err.code, msg: err.message };
      Object.assign(headers, err.headers);
    }
    if (after === 'drop-response') {
      finish(rec);
      req.socket.destroy();
      return;
    }
    if (after === 'timeout-1007') {
      status = 500;
      body = { code: -1007, msg: TIMEOUT_1007 };
      delete headers['X-MBX-ORDER-COUNT-10S'];
      delete headers['X-MBX-ORDER-COUNT-1D'];
    }
    reply(res, rec, ip, status, body, headers);
  }

  function reply(
    res: ServerResponse,
    rec: RequestRecord,
    ip: string,
    status: number,
    body: unknown,
    headers: Record<string, string> = {},
  ): void {
    sendJson(res, status, body, {
      'X-MBX-USED-WEIGHT-1M': String(counter(weights, ip, MINUTE, now()).count),
      ...headers,
    });
    finish(rec, status);
  }

  function onRequest(req: IncomingMessage, res: ServerResponse): void {
    const at = now();
    const rawUrl = req.url ?? '/';
    const q = rawUrl.indexOf('?');
    const path = q < 0 ? rawUrl : rawUrl.slice(0, q);
    const rawQuery = q < 0 ? '' : rawUrl.slice(q + 1);
    const method = req.method ?? 'GET';
    if (path.startsWith('/sim/')) {
      void readBody(req)
        .then((body) => control(res, method, path, rawQuery, body))
        .catch((e: unknown) => sendJson(res, 400, { error: e instanceof Error ? e.message : 'Bad request' }));
      return;
    }
    const rec: RequestRecord = { method, path, at, apiKey: headerOf(req, 'x-mbx-apikey'), status: 0 };
    if (blackholeTimer !== null) {
      // Accepted, never answered; the socket is destroyed when the black hole ends.
      held.add(req.socket);
      finish(rec);
      return;
    }
    void readBody(req)
      .then((body) => api(req, res, rec, rawQuery, body))
      .catch(() => {
        finish(rec);
        req.socket.destroy();
      });
  }

  // ----- HTTP control endpoints (no auth), for tests that drive a containerised stand-in

  function control(
    res: ServerResponse,
    method: string,
    path: string,
    rawQuery: string,
    rawBody: string,
  ): void {
    try {
      const query = new URLSearchParams(rawQuery);
      const parsed: unknown = rawBody.trim() === '' ? {} : JSON.parse(rawBody);
      if (!isRecord(parsed)) throw new Error('The body must be a JSON object');
      const body = parsed;
      const text = (name: string): string => {
        const v = body[name];
        if (typeof v !== 'string' || v === '') throw new Error(`${name} must be a non-empty string`);
        return v;
      };
      const levels = (name: string): [string, string][] => {
        const v = body[name] ?? [];
        if (
          !Array.isArray(v) ||
          v.some((l) => !Array.isArray(l) || l.length !== 2 || l.some((x) => typeof x !== 'string'))
        )
          throw new Error(`${name} must be an array of [price, quantity] string pairs`);
        return v as [string, string][];
      };
      let out: unknown = { ok: true };
      switch (`${method} ${path}`) {
        case 'GET /sim/health':
          break;
        case 'POST /sim/keys':
          out = { apiKey: sim.registerKey(text('publicKey'), { canTrade: body.canTrade !== false }) };
          break;
        case 'POST /sim/reset':
          sim.reset();
          break;
        case 'POST /sim/book':
          sim.setBook(text('symbol'), levels('bids'), levels('asks'));
          break;
        case 'POST /sim/trade': {
          const side = text('side');
          if (side !== 'BUY' && side !== 'SELL') throw new Error('side must be BUY or SELL');
          sim.trade(
            text('symbol'),
            side,
            text('quantity'),
            body.price === undefined ? undefined : text('price'),
          );
          break;
        }
        case 'POST /sim/chaos': {
          const mode = text('mode');
          const ms = body.ms;
          if (!CHAOS_MODES.includes(mode as ChaosMode['mode'])) throw new Error(`Unknown chaos mode ${mode}`);
          if (mode === 'blackhole') {
            if (typeof ms !== 'number' || !(ms >= 0)) throw new Error('blackhole needs ms >= 0');
            sim.chaos({ mode, ms });
          } else sim.chaos({ mode } as ChaosMode);
          break;
        }
        case 'GET /sim/orders': {
          const clientOrderId = query.get('clientOrderId');
          out = clientOrderId
            ? sim.ordersByClientId(clientOrderId)
            : sim.orders(query.get('apiKey') ?? undefined);
          break;
        }
        case 'GET /sim/balances':
          out = sim.balances(query.get('apiKey') ?? '');
          break;
        case 'GET /sim/violations':
          out = sim.violations();
          break;
        case 'GET /sim/requests':
          out = sim.requests();
          break;
        default:
          sendJson(res, 404, { error: `Unknown control endpoint ${method} ${path}` });
          return;
      }
      sendJson(res, 200, out);
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : 'Bad request' });
    }
  }

  // ----- WebSocket API

  function session(c: ApiConnection, at: number) {
    return {
      apiKey: c.apiKey,
      authorizedSince: c.authorizedSince,
      connectedSince: c.connectedSince,
      returnRateLimits: true,
      serverTime: at,
      userDataStream: c.subscriptionId !== null,
    };
  }

  function unsubscribe(c: ApiConnection): void {
    c.subscriptionId = null;
    c.subscriptionKey = null;
  }

  const wsMethods = new Map<string, WsMethod>([
    [
      'session.logon',
      {
        weight: 2,
        run: (c, p, at) => {
          const apiKey = p.apiKey;
          if (typeof apiKey !== 'string' || apiKey === '') throw mandatory('apiKey');
          const a = venue.accounts.get(apiKey);
          if (a === undefined) throw new ApiError(401, -2015, BAD_KEY);
          checkTimestamp(scalar(p.timestamp), scalar(p.recvWindow), at);
          const signature = p.signature;
          if (typeof signature !== 'string' || signature === '') throw mandatory('signature');
          // Every parameter but the signature, sorted by name, `name=value` joined with `&`, not encoded.
          const payload = Object.keys(p)
            .filter((k) => k !== 'signature')
            .sort()
            .map((k) => `${k}=${scalar(p[k]) ?? ''}`)
            .join('&');
          if (!verifySignature(a.publicKey, payload, signature))
            throw new ApiError(400, -1022, BAD_SIGNATURE);
          if (c.subscriptionKey !== null && c.subscriptionKey !== apiKey) unsubscribe(c);
          c.apiKey = apiKey;
          c.authorizedSince = at;
          return session(c, at);
        },
      },
    ],
    ['session.status', { weight: 2, run: (c, _p, at) => session(c, at) }],
    [
      'session.logout',
      {
        weight: 2,
        run: (c, _p, at) => {
          c.apiKey = null;
          c.authorizedSince = null;
          unsubscribe(c);
          return session(c, at);
        },
      },
    ],
    [
      'userDataStream.subscribe',
      {
        weight: 2,
        run: (c) => {
          if (c.apiKey === null) throw new ApiError(401, -2015, BAD_KEY);
          if (c.subscriptionId !== null)
            throw new ApiError(400, -2035, 'User Data Stream subscription already active.');
          c.subscriptionId = c.nextSubscriptionId++;
          c.subscriptionKey = c.apiKey;
          return { subscriptionId: c.subscriptionId };
        },
      },
    ],
    [
      'userDataStream.unsubscribe',
      {
        weight: 2,
        run: (c) => {
          unsubscribe(c);
          return {};
        },
      },
    ],
    ['ping', { weight: 1, run: () => ({}) }],
    ['time', { weight: 1, run: (_c, _p, at) => ({ serverTime: at }) }],
  ]);

  function onApiMessage(c: ApiConnection, text: string): void {
    const at = now();
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      msg = null;
    }
    const m = isRecord(msg) ? msg : {};
    const id = typeof m.id === 'string' || typeof m.id === 'number' ? m.id : null;
    const method = typeof m.method === 'string' ? m.method : '';
    const params = isRecord(m.params) ? m.params : {};
    const rec: RequestRecord = {
      method: method || '(none)',
      path: '/ws-api/v3',
      at,
      apiKey: c.apiKey ?? (typeof params.apiKey === 'string' ? params.apiKey : null),
      status: 0,
    };
    // As the venue does (seen 2026-11-22): an id it cannot echo is refused with id null, then the
    // connection is closed as a policy violation.
    const goodId =
      m.id === undefined ||
      m.id === null ||
      Number.isInteger(m.id) ||
      (typeof m.id === 'string' && REQUEST_ID.test(m.id));
    if (!goodId) {
      sendWs(c.ws, { id: null, status: 400, error: { code: -1135, msg: BAD_REQUEST_ID } });
      finish(rec, 400);
      c.ws.close(1008, 'disconnected');
      return;
    }
    let status = 200;
    let answer: Record<string, unknown>;
    try {
      if (!isRecord(msg)) throw new ApiError(400, -1000, 'Malformed request.');
      const handler = wsMethods.get(method);
      useWeight(c.ip, handler?.weight ?? 1, rec.apiKey, at);
      if (handler === undefined) throw new ApiError(400, -1100, `Unknown method '${method}'.`);
      answer = { result: handler.run(c, params, at) };
    } catch (e) {
      const err = e instanceof ApiError ? e : new ApiError(500, -1000, UNKNOWN_ERROR);
      status = err.status;
      const data = err.retryAt === null ? {} : { data: { serverTime: at, retryAfter: err.retryAt } };
      answer = { error: { code: err.code, msg: err.message, ...data } };
    }
    const count = counter(weights, c.ip, MINUTE, at).count;
    sendWs(c.ws, {
      id,
      status,
      ...answer,
      rateLimits: [
        {
          rateLimitType: 'REQUEST_WEIGHT',
          interval: 'MINUTE',
          intervalNum: 1,
          limit: limits.weightPerMinute,
          count,
        },
      ],
    });
    finish(rec, status);
  }

  function openApi(ws: WebSocket, ip: string): void {
    const c: ApiConnection = {
      ws,
      ip,
      connectedSince: now(),
      apiKey: null,
      authorizedSince: null,
      subscriptionId: null,
      subscriptionKey: null,
      nextSubscriptionId: 0,
      missedPongs: 0,
    };
    apiConnections.add(c);
    ws.on('pong', () => {
      c.missedPongs = 0;
    });
    ws.on('message', (data) => onApiMessage(c, rawText(data)));
    ws.on('close', () => {
      apiConnections.delete(c);
    });
    ws.on('error', () => undefined);
  }

  function terminateApiConnections(): void {
    for (const c of apiConnections) c.ws.terminate();
  }

  // ----- Market streams

  function pushStreams(c: StreamConnection, symbols: string[] | null, only?: string[]): void {
    if (c.ws.readyState !== WebSocket.OPEN) return;
    for (const name of only ?? c.streams) {
      const spec = parseStream(name);
      const m = spec === null ? undefined : venue.markets.get(spec.symbol);
      if (spec === null || m === undefined || (symbols !== null && !symbols.includes(m.symbol))) continue;
      let data: unknown;
      if (spec.kind === 'bookTicker') {
        const t = bookTicker(m);
        data = { u: m.updateId, s: m.symbol, b: t.bidPrice, B: t.bidQty, a: t.askPrice, A: t.askQty };
      } else data = { lastUpdateId: m.updateId, ...venue.depth(m, spec.levels) };
      c.ws.send(JSON.stringify(c.combined ? { stream: name, data } : data));
    }
  }

  function onStreamMessage(c: StreamConnection, text: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      msg = null;
    }
    if (!isRecord(msg)) return;
    const id = msg.id ?? null;
    const params = Array.isArray(msg.params)
      ? msg.params.filter((s): s is string => typeof s === 'string')
      : [];
    switch (msg.method) {
      case 'SUBSCRIBE':
        for (const s of params) c.streams.add(s);
        sendWs(c.ws, { result: null, id });
        pushStreams(c, null, params);
        return;
      case 'UNSUBSCRIBE':
        for (const s of params) c.streams.delete(s);
        sendWs(c.ws, { result: null, id });
        return;
      case 'LIST_SUBSCRIPTIONS':
        sendWs(c.ws, { result: [...c.streams], id });
        return;
      default:
        sendWs(c.ws, { error: { code: 2, msg: 'Invalid request: unknown method' }, id });
    }
  }

  function openStream(ws: WebSocket, combined: boolean, streams: string[]): void {
    const c: StreamConnection = { ws, combined, streams: new Set(streams), missedPongs: 0 };
    streamConnections.add(c);
    ws.on('pong', () => {
      c.missedPongs = 0;
    });
    ws.on('message', (data) => onStreamMessage(c, rawText(data)));
    ws.on('close', () => {
      streamConnections.delete(c);
    });
    ws.on('error', () => undefined);
    pushStreams(c, null);
  }

  // ----- Upgrades, chaos, timers

  const wss = new WebSocketServer({ noServer: true });

  function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => undefined);
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    const rec: RequestRecord = { method: 'GET', path, at: now(), apiKey: null, status: 0 };
    if (blackholeTimer !== null) {
      held.add(socket);
      finish(rec);
      return;
    }
    const ip = req.socket.remoteAddress ?? 'unknown';
    if (path === '/ws-api/v3') {
      wss.handleUpgrade(req, socket, head, (ws) => {
        finish(rec, 101);
        openApi(ws, ip);
      });
      return;
    }
    if (path === '/stream' || path === '/ws' || path.startsWith('/ws/')) {
      const combined = path === '/stream';
      const names = (combined ? (url.searchParams.get('streams') ?? '') : path.slice(4)).split('/');
      wss.handleUpgrade(req, socket, head, (ws) => {
        finish(rec, 101);
        openStream(
          ws,
          combined,
          names.filter((n) => n !== ''),
        );
      });
      return;
    }
    socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    finish(rec, 404);
  }

  function endBlackhole(): void {
    if (blackholeTimer !== null) clearTimeout(blackholeTimer);
    blackholeTimer = null;
    for (const s of held) s.destroy();
    held.clear();
  }

  function chaos(c: ChaosMode): void {
    switch (c.mode) {
      case 'drop-request':
      case 'drop-response':
      case 'timeout-1007':
      case 'error-503':
        oneShot = c.mode;
        return;
      case 'cut-user-streams':
        terminateApiConnections();
        return;
      case 'blackhole':
        endBlackhole();
        terminateApiConnections();
        blackholeTimer = setTimeout(endBlackhole, Math.max(0, c.ms));
        return;
    }
  }

  const server = createServer((req, res) => onRequest(req, res));
  server.on('connection', (s: Socket) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  server.on('upgrade', (req, socket, head) => onUpgrade(req, socket, head));

  const marketTimer = setInterval(() => {
    for (const c of streamConnections) pushStreams(c, null);
  }, marketDataIntervalMs);
  const pingTimer = setInterval(() => {
    // Binance drops a connection that has not answered pings for a minute.
    const maxMissed = Math.max(3, Math.ceil(60_000 / pingIntervalMs));
    for (const c of [...apiConnections, ...streamConnections]) {
      if (c.ws.readyState !== WebSocket.OPEN) continue;
      if (c.missedPongs >= maxMissed) {
        c.ws.terminate();
        continue;
      }
      c.missedPongs++;
      c.ws.ping();
    }
  }, pingIntervalMs);
  marketTimer.unref();
  pingTimer.unref();

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port ?? 0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const urlHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host;

  const sim: TestnetSim = {
    url: `http://${urlHost}:${port}`,
    registerKey: (publicKeyPem, opts) => venue.registerKey(publicKeyPem, opts?.canTrade ?? true),
    reset: () => {
      venue.reset();
      terminateApiConnections();
    },
    setBook: (symbol, bids, asks) => venue.setBook(symbol, bids, asks),
    trade: (symbol, side, quantity, price) => venue.trade(symbol, side, quantity, price),
    chaos,
    orders: (apiKey) =>
      [...venue.orders.values()].filter((x) => apiKey === undefined || x.apiKey === apiKey).map(simOrder),
    ordersByClientId: (clientOrderId) =>
      [...venue.orders.values()].filter((x) => x.clientOrderId === clientOrderId).map(simOrder),
    balances: (apiKey) => venue.balanceList(apiKey),
    violations: () => violationLog.map((v) => ({ ...v })),
    requests: () => requestLog.map((r) => ({ ...r })),
    close: async () => {
      if (closed) return;
      closed = true;
      clearInterval(marketTimer);
      clearInterval(pingTimer);
      endBlackhole();
      for (const ws of wss.clients) ws.terminate();
      wss.close();
      for (const s of sockets) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return sim;
}

// ---------------------------------------------------------------------------------------------------------
// Run directly: `node apps/broker/test/testnet/sim.ts` (env PORT, default 8090; HOST, default 0.0.0.0)

if (import.meta.main) {
  const host = process.env.HOST ?? '0.0.0.0';
  const sim = await startSim({
    host,
    port: Number(process.env.PORT ?? 8090),
    log: (line) => process.stdout.write(`${line}\n`),
  });
  process.stdout.write(
    `Binance Spot Test Network stand-in on ${host}:${new URL(sim.url).port}: REST /api/v3, WebSocket API /ws-api/v3, streams /stream and /ws, control /sim\n`,
  );
  const stop = (): void => {
    void sim.close().finally(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
