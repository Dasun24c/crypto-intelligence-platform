import WebSocket from 'ws';
import { z } from 'zod';
import { assertTestUrl } from './hosts.js';
import { signPayload, type UserKeys, wsSignaturePayload } from './keys.js';

/**
 * Binance's WebSocket API and market streams on the test network (ADR 027).
 *
 * `UserStream`: one connection per user, signed in with `session.logon` (Ed25519) and subscribed to
 * the user-data stream (`userDataStream.subscribe`); it delivers the user's execution reports and
 * balance changes. The venue removed the older listen keys. `MarketStream`: the test network's own
 * books of the pairs, for the ticket's prices. Both check the address against the fixed list of test
 * hosts, and answer the venue's pings (the `ws` library does).
 */

const Num = z.union([z.string(), z.number()]).transform(String);

/** A WebSocket message's text, whatever form the library gives it in. */
function rawText(data: WebSocket.RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

export const ExecutionReportSchema = z.object({
  e: z.literal('executionReport'),
  E: z.number(),
  s: z.string(),
  c: z.string(),
  S: z.string(),
  o: z.string(),
  q: Num,
  p: Num,
  C: z.string().optional().default(''),
  x: z.string(),
  X: z.string(),
  r: z.string().optional(),
  i: z.number(),
  l: Num,
  z: Num,
  L: Num,
  n: Num.optional().default('0'),
  N: z.string().nullable().optional(),
  T: z.number(),
  t: z.number(),
  m: z.boolean().optional().default(false),
  Z: Num,
  Y: Num.optional(),
  /** The order list it belongs to, or -1 (ADR 028). */
  g: z.number().optional().default(-1),
  /** A stop leg's trigger price. */
  P: Num.optional(),
  /** Why it expired: OCO_TRIGGER when the other half of its list started working. */
  eR: z.string().optional(),
});
export type ExecutionReport = z.infer<typeof ExecutionReportSchema>;

/** An order list changed (ADR 028): sent besides the execution reports of its orders. */
export const ListStatusSchema = z.object({
  e: z.literal('listStatus'),
  E: z.number(),
  s: z.string(),
  /** The venue's order list id. */
  g: z.number(),
  c: z.string(),
  /** List status type: RESPONSE, EXEC_STARTED, UPDATED or ALL_DONE. */
  l: z.string(),
  /** List order status: EXECUTING, ALL_DONE or REJECT. */
  L: z.string(),
  r: z.string().optional(),
  /** The list's client id: the platform's id for the exit. */
  C: z.string(),
  T: z.number(),
  O: z.array(z.object({ s: z.string(), i: z.number(), c: z.string() })).default([]),
});
export type ListStatus = z.infer<typeof ListStatusSchema>;

export const AccountPositionSchema = z.object({
  e: z.literal('outboundAccountPosition'),
  E: z.number(),
  u: z.number(),
  B: z.array(z.object({ a: z.string(), f: Num, l: Num })),
});
export type AccountPosition = z.infer<typeof AccountPositionSchema>;

const ResponseSchema = z.object({
  id: z.union([z.string(), z.number()]).nullable(),
  status: z.number(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), msg: z.string() }).optional(),
});

export class WsApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | null,
    readonly venueMessage: string,
  ) {
    super(`test network: ${venueMessage}${code !== null ? ` (${code})` : ''}`);
    this.name = 'WsApiError';
  }
  /** The venue refused the key itself (unknown, malformed, or not allowed). */
  get keyRefused(): boolean {
    return this.code === -2014 || this.code === -2015 || this.code === -1022 || this.status === 401;
  }
}

export interface UserStreamHandlers {
  report(r: ExecutionReport): void;
  balances(p: AccountPosition): void;
  /** An order list changed. */
  list?(l: ListStatus): void;
  /** The connection ended (cut, closed by the venue, or the stream terminated). */
  closed(reason: string): void;
}

const REQUEST_TIMEOUT_MS = 8_000;

/**
 * The venue's rule for a request's id: an integer, or 1–36 letters, digits, `-` or `_`. Anything else
 * (a dot, say) is refused with -1135 and the connection closed (1008).
 */
export const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{1,36}$/;

/** A request's id: the method's name in the allowed characters, then a counter (`session-logon-1`). */
export function requestId(method: string, seq: number): string {
  const tail = `-${seq}`;
  return method.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 36 - tail.length) + tail;
}

/**
 * How a closed connection is told: the close code, and the venue's reason when it gave one (one line,
 * at most 120 characters), so a refusal like a policy violation (1008) says what the venue objected to.
 */
export function closedText(code: number, reason?: Buffer | string): string {
  const text = (Buffer.isBuffer(reason) ? reason.toString('utf8') : (reason ?? ''))
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
  return text ? `closed (${code}: ${text})` : `closed (${code})`;
}

/** A user's signed-in WebSocket API connection, subscribed to their user-data stream. */
export class UserStream {
  private ws: WebSocket | null = null;
  private seq = 0;
  private pending = new Map<
    string,
    { method: string; resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();
  /** The venue's last answer that matched no request (it could not read the id), told on close. */
  private unmatched: string | null = null;
  private ended = false;
  private endReason: string | null = null;

  constructor(
    private readonly url: string,
    private readonly keys: UserKeys,
    private readonly timestamp: () => number,
    private readonly handlers: UserStreamHandlers,
  ) {
    assertTestUrl(url);
  }

  /** Connects, signs in and subscribes; resolves once the user-data stream is live. */
  async open(): Promise<void> {
    const ws = new WebSocket(assertTestUrl(this.url), {
      perMessageDeflate: false,
      handshakeTimeout: REQUEST_TIMEOUT_MS,
    });
    this.ws = ws;
    ws.on('message', (data) => this.onMessage(rawText(data)));
    ws.on('close', (code, reason) => this.end(closedText(code, reason)));
    ws.on('error', (err) => this.end(err.message));
    await new Promise<void>((resolve, reject) => {
      const fail = (err: Error) => reject(err);
      ws.once('open', () => {
        ws.off('error', fail);
        resolve();
      });
      ws.once('error', fail);
    });
    const params: Record<string, string | number> = { apiKey: this.keys.apiKey, timestamp: this.timestamp() };
    const signature = signPayload(this.keys.privateKey, wsSignaturePayload(params));
    await this.call('session.logon', { ...params, signature });
    await this.call('userDataStream.subscribe', {});
  }

  /** Signed in and receiving the user-data stream. */
  get live(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && !this.ended;
  }

  close(): void {
    this.ended = true;
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState !== WebSocket.CLOSED) ws.terminate();
    for (const p of this.pending.values()) p.reject(new Error('connection closed'));
    this.pending.clear();
  }

  private end(cause: string): void {
    if (this.ended) return;
    this.ended = true;
    const during = [...this.pending.values()].map((p) => p.method);
    const reason =
      cause +
      (during.length ? ` during ${during.join(', ')}` : '') +
      (this.unmatched ? `; the venue said: ${this.unmatched}` : '');
    this.endReason = reason;
    for (const p of this.pending.values()) p.reject(new Error(reason));
    this.pending.clear();
    this.handlers.closed(reason);
  }

  private call(method: string, params: Record<string, unknown>): Promise<unknown> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN)
      return Promise.reject(new Error(this.endReason ?? 'not connected'));
    const id = requestId(method, ++this.seq);
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: no answer`));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, {
        method,
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  private onMessage(text: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg && typeof msg === 'object' && 'event' in msg) {
      const { event } = msg;
      const type = (event as { e?: unknown } | null)?.e;
      if (type === 'executionReport') {
        const r = ExecutionReportSchema.safeParse(event);
        if (r.success) this.handlers.report(r.data);
      } else if (type === 'outboundAccountPosition') {
        const p = AccountPositionSchema.safeParse(event);
        if (p.success) this.handlers.balances(p.data);
      } else if (type === 'listStatus') {
        const l = ListStatusSchema.safeParse(event);
        if (l.success) this.handlers.list?.(l.data);
      } else if (type === 'eventStreamTerminated') {
        this.close();
        this.handlers.closed('the user-data stream ended');
      }
      return;
    }
    const res = ResponseSchema.safeParse(msg);
    if (!res.success) return;
    const p = res.data.id === null ? undefined : this.pending.get(String(res.data.id));
    if (!p) {
      const e = res.data.error;
      if (e) this.unmatched = `${e.msg.slice(0, 160)} (${e.code})`;
      return;
    }
    this.pending.delete(String(res.data.id));
    if (res.data.status === 200) p.resolve(res.data.result);
    else
      p.reject(
        new WsApiError(
          res.data.status,
          res.data.error?.code ?? null,
          res.data.error?.msg ?? 'request refused',
        ),
      );
  }
}

const BookSchema = z.object({
  lastUpdateId: z.number().optional(),
  bids: z.array(z.tuple([Num, Num])),
  asks: z.array(z.tuple([Num, Num])),
});

/**
 * The test network's books of the pairs (`<symbol>@depth10@100ms`), for the ticket. Reconnects with
 * a back-off; `onBook` gets each pair's top ten levels.
 */
export class MarketStream {
  private ws: WebSocket | null = null;
  private stopped = false;
  private retry = 1_000;
  private timer: NodeJS.Timeout | null = null;
  connected = false;
  lastError: string | null = null;

  constructor(
    private readonly base: string,
    private readonly symbols: readonly string[],
    private readonly onBook: (symbol: string, bids: [string, string][], asks: [string, string][]) => void,
  ) {
    assertTestUrl(base);
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.ws?.terminate();
    this.ws = null;
    this.connected = false;
  }

  private connect(): void {
    if (this.stopped || !this.symbols.length) return;
    const streams = this.symbols.map((s) => `${s.toLowerCase()}@depth10@100ms`).join('/');
    const ws = new WebSocket(assertTestUrl(`${this.base}/stream?streams=${streams}`), {
      perMessageDeflate: false,
      handshakeTimeout: REQUEST_TIMEOUT_MS,
    });
    this.ws = ws;
    ws.on('open', () => {
      this.connected = true;
      this.retry = 1_000;
      this.lastError = null;
    });
    ws.on('message', (data) => {
      let msg: unknown;
      try {
        msg = JSON.parse(rawText(data));
      } catch {
        return;
      }
      const m = msg as { stream?: unknown; data?: unknown };
      if (typeof m.stream !== 'string') return;
      const book = BookSchema.safeParse(m.data);
      if (!book.success) return;
      const symbol = m.stream.split('@')[0]!.toUpperCase();
      this.onBook(symbol, book.data.bids, book.data.asks);
    });
    ws.on('error', (err) => {
      this.lastError = err.message;
    });
    ws.on('close', () => {
      this.connected = false;
      if (this.ws === ws) this.ws = null;
      if (this.stopped) return;
      this.timer = setTimeout(() => this.connect(), this.retry);
      this.retry = Math.min(this.retry * 2, 30_000);
    });
  }
}
