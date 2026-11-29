import type { KeyObject } from 'node:crypto';
import type { Histogram, Meter } from '@opentelemetry/api';
import type { Redis } from 'ioredis';
import type { Kysely, Updateable } from 'kysely';
import {
  type AutoDecisionInput,
  DEFAULT_TESTNET_LIMITS,
  PRACTICE_EVENTS_STREAM,
  TESTNET_PAIRS_KEY,
  TESTNET_STATUS_KEY,
  type TestnetAutoReason,
  type TestnetLimits,
  TestnetLimitsSchema,
  type TestnetNoExitReason,
  type TestnetPair,
  type TestnetRefusalReason,
  type TestnetUserConnection,
  type TestnetVenueCheck,
  type TestnetVenueStatus,
  testnetBookKey,
  testnetUserKey,
} from '@cip/contracts';
import { TESTNET_COMMANDS_STREAM } from '@cip/contracts/testnet-commands';
import {
  type Database,
  exitQuantity,
  floorToStep,
  type NewTestnetOrder,
  type TestnetKeyRow,
  type TestnetOrderListRow,
  type TestnetOrderListsTable,
  type TestnetOrderRow,
  type TestnetPairRules,
  testnetAccountFromRow,
  testnetDayLoss,
  testnetFillFromRow,
  testnetKeyFromRow,
  testnetLimitRefusal,
  testnetOrderFromRow,
  testnetOrderValue,
  testnetRuleRefusal,
  type TradingAutoDecisionRow,
} from '@cip/db';
import { dec } from '@cip/domain';
import type { Logger } from '@cip/observability';
import { AUTO_LIVE_WINDOW_MS } from '@cip/paper-engine';
import { LeaseLost } from '../store.js';
import { autoChecks, autoEntryId, exitIds, exitStateOf } from './auto.js';
import {
  type Account,
  BinanceRest,
  levelPassed,
  type OcoRequest,
  type OrderList,
  type OrderRequest,
  pairRules,
  type QueriedOrder,
  VenueError,
  venueLimits,
  WEIGHT,
} from './binance-rest.js';
import {
  type AccountPosition,
  type ExecutionReport,
  type ListStatus,
  MarketStream,
  UserStream,
  WsApiError,
} from './binance-ws.js';
import { BudgetExceeded, DEFAULT_LIMITS, RateBudget } from './budget.js';
import { isStandIn, type TestnetEndpoints } from './hosts.js';
import { openUserKeys, type UserKeys } from './keys.js';
import { advance, type OrderState, sameAsVenue, type VenueReport } from './orders.js';
import { type DeskAudit, type NewTestnetFill, type PendingDecision, TestnetStore } from './store.js';

/** The app.settings key of the limits (TRD-16). */
export const TESTNET_SETTINGS_KEY = 'testnet';

/** A book older than this is not a price: market orders are refused rather than valued on it. */
const BOOK_FRESH_MS = 15_000;
/** How long an unanswered order may be missing at the venue before it counts as never placed. */
const NOT_PLACED_GRACE_MS = 3_000;
/**
 * How long after an unanswered automatic order (or exit) was sent before it may be sent again with
 * the same id once the venue said it never had it: past the request's 10 s receive window, so the
 * first request can no longer arrive (ADR 028).
 */
const RESEND_AFTER_MS = 15_000;
const STATUS_EVERY_MS = 5_000;
const KILL_POLL_MS = 1_000;
const RECONCILE_EVERY_MS = 60_000;
const PAIRS_EVERY_MS = 3_600_000;
const BOOK_WRITE_EVERY_MS = 1_000;

interface Pair extends TestnetPairRules {
  instrumentId: string | null;
}

interface Session {
  userId: string;
  keyId: string;
  keyStatus: TestnetKeyRow['status'];
  keys: UserKeys;
  stream: UserStream | null;
  state: TestnetUserConnection['state'];
  since: number | null;
  lastError: string | null;
  reconciledAt: number | null;
  retryMs: number;
  timer: NodeJS.Timeout | null;
  closed: boolean;
  /** When the connection was last lost: reconciliation is timed from the reconnect (15.2). */
  lostAt: number | null;
}

export interface DeskOptions {
  db: Kysely<Database>;
  /** Writes: events, status, books. */
  redis: Redis;
  /** Blocking reads of `testnet:commands` (a connection of its own). */
  reader: Redis;
  log: Logger;
  meter?: Meter;
  endpoints: TestnetEndpoints;
  /** The broker's RSA key that opens the users' sealed keys. */
  sealingKey: KeyObject;
  now?: () => number;
  blockMs?: number;
  fetch?: typeof fetch;
  budget?: RateBudget;
  reconcileEveryMs?: number;
}

/**
 * The test-network desk (TRD-12–19, ADR 027): the only code that sends orders anywhere, and only to
 * Binance's Spot Test Network (or a local stand-in in tests and CI). It runs inside the broker while
 * the broker holds its lease, and does nothing until a user has entered a test-network key.
 *
 * - Commands from the api (`testnet:commands`) are applied in order per user: place, cancel, check
 *   against the venue, a key change, the kill switch.
 * - Before an order leaves: the venue's rules and the limits, checked again here (the api checked
 *   them too), and the rate budget. The order is marked `sending` before the request, so a crash or
 *   a cut can never lead to sending it twice: an order with no answer becomes `unknown`, and only
 *   asking the venue for its id resolves it.
 * - Each user has one signed-in WebSocket API connection for their execution reports and balances;
 *   after any disconnect or restart their orders are reconciled with the venue's REST API.
 * - Every request, answer and change of state is audited; every change is published to the user.
 */
export class TestnetDesk {
  readonly store: TestnetStore;
  readonly budget: RateBudget;
  readonly rest: BinanceRest;
  private readonly now: () => number;
  private epoch: number | null = null;
  private sessions = new Map<string, Session>();
  private queues = new Map<string, Promise<void>>();
  private pairs = new Map<string, Pair>();
  private books = new Map<string, { bids: [string, string][]; asks: [string, string][]; at: number }>();
  private bookWrites = new Map<string, number>();
  private market: MarketStream | null = null;
  private venueReady: Promise<void> | null = null;
  private killed = false;
  private killChangedAt: number | null = null;
  private limits: TestnetLimits = DEFAULT_TESTNET_LIMITS;
  private loop: Promise<void> | null = null;
  /** The last stop, while it finishes: a second stop waits for it. */
  private stopped: Promise<void> = Promise.resolve();
  private cursorChain: Promise<void> = Promise.resolve();
  private timers: NodeJS.Timeout[] = [];
  private lastError: string | null = null;
  private readonly ackLatency: Histogram | undefined;
  private readonly reconcileLatency: Histogram | undefined;
  private readonly autoLatency: Histogram | undefined;
  private readonly exitLatency: Histogram | undefined;
  /** When each pending decision's setup was confirmed (NFR-18), until its buy is sent. */
  private setupAts = new Map<string, number>();

  constructor(private readonly o: DeskOptions) {
    this.now = o.now ?? Date.now;
    this.store = new TestnetStore(o.db);
    this.budget = o.budget ?? new RateBudget(DEFAULT_LIMITS, this.now);
    this.rest = new BinanceRest({
      base: o.endpoints.rest,
      budget: this.budget,
      now: this.now,
      ...(o.fetch ? { fetch: o.fetch } : {}),
    });
    this.ackLatency = o.meter?.createHistogram('cip_testnet_order_ack_ms', {
      description: 'A test-network order sent to the venue, to its answer',
      unit: 'ms',
    });
    this.reconcileLatency = o.meter?.createHistogram('cip_testnet_reconcile_ms', {
      description: 'A user connection back after a cut, to their orders reconciled (criterion 15.2)',
      unit: 'ms',
    });
    this.autoLatency = o.meter?.createHistogram('cip_testnet_auto_latency_ms', {
      description: 'A setup confirmed on an:events, to its automatic test-network buy sent (NFR-18)',
      unit: 'ms',
    });
    this.exitLatency = o.meter?.createHistogram('cip_testnet_exit_latency_ms', {
      description: 'The fill that ended an automatic buy reaching the desk, to its exit sent (NFR-18)',
      unit: 'ms',
    });
  }

  get active(): boolean {
    return this.epoch !== null;
  }

  // ----- starting and stopping with the broker's lease -----

  /** Starts with the lease: opens every entered key's session and reads the commands. */
  async activate(epoch: number): Promise<void> {
    if (this.epoch === epoch) return;
    this.epoch = epoch;
    this.lastError = null;
    try {
      const kill = await this.store.killSwitch();
      this.killed = kill.on;
      this.killChangedAt = kill.changedAt?.getTime() ?? null;
      this.limits = await this.readLimits();
      for (const row of await this.store.keys()) await this.openSession(row);
    } catch (err) {
      this.fail('starting the test-network desk failed', err);
    }
    this.timers.push(
      setInterval(() => void this.writeStatus(), STATUS_EVERY_MS),
      setInterval(() => void this.pollControls(), KILL_POLL_MS),
      setInterval(() => this.reconcileAll(), this.o.reconcileEveryMs ?? RECONCILE_EVERY_MS),
      setInterval(() => void this.refreshPairs(), PAIRS_EVERY_MS),
    );
    await this.writeStatus();
    this.loop = this.run(epoch);
  }

  /**
   * Stops with the lease (or at shutdown): closes every connection; nothing is sent afterwards. A
   * second call waits for the stop under way.
   */
  async deactivate(): Promise<void> {
    if (this.epoch === null) return this.stopped;
    this.epoch = null;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const s of this.sessions.values()) this.closeSession(s);
    this.sessions.clear();
    this.market?.stop();
    this.market = null;
    this.venueReady = null;
    this.stopped = this.drain(this.loop);
    return this.stopped;
  }

  /**
   * Waits for the stopped loop and the queued work to end. The broker may start the desk again
   * before they have (its lease lapsed and was taken again): the newer start's loop and queues are
   * left alone.
   */
  private async drain(loop: Promise<void> | null): Promise<void> {
    await loop?.catch(() => undefined);
    if (this.loop === loop) this.loop = null;
    await Promise.allSettled([...this.queues.values()]);
    if (this.epoch === null) this.queues.clear();
  }

  /** A line for the broker's health probe. */
  describe(): string {
    if (!this.active) return 'test network: standby';
    const connected = [...this.sessions.values()].filter((s) => s.state === 'connected').length;
    return `test network: ${this.sessions.size} keys, ${connected} connected${this.killed ? ', kill switch on' : ''}`;
  }

  private fail(what: string, err: unknown): void {
    if (err instanceof LeaseLost) {
      // A write begun before the broker took its lease again (it lapsed) is refused, as it must be;
      // the desk carries on under the newer epoch.
      if (err.epoch !== null && this.epoch !== null && err.epoch < this.epoch) {
        this.o.log.warn(
          { refused: err.epoch, epoch: this.epoch },
          'a test-network write from an older lease was refused',
        );
        return;
      }
      this.o.log.warn('the test-network desk stands down: a newer broker holds the lease');
      void this.deactivate();
      return;
    }
    this.lastError = `${what}: ${err instanceof Error ? err.message : String(err)}`;
    this.o.log.error({ err }, what);
  }

  // ----- the venue: clock, pairs, books -----

  /** Connects to the venue's public side once (clock, pairs and books), when a first key needs it. */
  private connectVenue(): Promise<void> {
    this.venueReady ??= (async () => {
      await this.rest.syncTime();
      await this.refreshPairs(true);
      this.market = new MarketStream(this.o.endpoints.streams, [...this.pairs.keys()], (symbol, bids, asks) =>
        this.onBook(symbol, bids, asks),
      );
      this.market.start();
    })().catch((err: unknown) => {
      this.venueReady = null;
      throw err;
    });
    return this.venueReady;
  }

  private async refreshPairs(force = false): Promise<void> {
    if (!force && !this.venueReady) return;
    try {
      const platform = await this.store.binancePairs();
      const info = await this.exchangeInfo([...platform.keys()]);
      this.budget.setLimits(venueLimits(info, DEFAULT_LIMITS));
      const pairs = new Map<string, Pair>();
      for (const s of info.symbols) {
        if (s.status !== 'TRADING') continue;
        const p = platform.get(s.symbol);
        if (!p) continue;
        pairs.set(s.symbol, {
          symbol: s.symbol,
          base: s.baseAsset,
          quote: s.quoteAsset,
          ...pairRules(s),
          instrumentId: p.instrumentId,
        });
      }
      this.pairs = pairs;
      const list: TestnetPair[] = [...pairs.values()];
      await this.o.redis.set(TESTNET_PAIRS_KEY, JSON.stringify(list));
    } catch (err) {
      if (force) throw err;
      this.o.log.warn({ err }, 'reading the test network pairs failed');
    }
  }

  /**
   * The venue's rules for the platform's pairs. Asked for together; if the venue no longer lists one
   * of them (`-1121`, "Invalid symbol"), each is asked for alone and the unlisted ones are left out.
   */
  private async exchangeInfo(symbols: string[]): Promise<Awaited<ReturnType<BinanceRest['exchangeInfo']>>> {
    try {
      return await this.rest.exchangeInfo(symbols);
    } catch (err) {
      if (!(err instanceof VenueError) || err.code !== -1121) throw err;
      const found: Awaited<ReturnType<BinanceRest['exchangeInfo']>> = { rateLimits: [], symbols: [] };
      for (const symbol of symbols) {
        try {
          const one = await this.rest.exchangeInfo([symbol]);
          found.rateLimits = one.rateLimits;
          found.symbols.push(...one.symbols);
        } catch (e) {
          if (!(e instanceof VenueError) || e.code !== -1121) throw e;
          this.o.log.warn({ symbol }, 'the test network does not list this pair');
        }
      }
      return found;
    }
  }

  private onBook(symbol: string, bids: [string, string][], asks: [string, string][]): void {
    const at = this.now();
    this.books.set(symbol, { bids, asks, at });
    const last = this.bookWrites.get(symbol) ?? 0;
    if (at - last < BOOK_WRITE_EVERY_MS) return;
    this.bookWrites.set(symbol, at);
    void this.o.redis
      .set(testnetBookKey(symbol), JSON.stringify({ symbol, bids, asks, at }), 'EX', 30)
      .catch(() => undefined);
  }

  /** The best opposite price for a market order on the test network, when the book is fresh. */
  private bestOpposite(symbol: string, side: 'buy' | 'sell'): string | null {
    const book = this.books.get(symbol);
    if (!book || this.now() - book.at > BOOK_FRESH_MS) return null;
    return (side === 'buy' ? book.asks[0]?.[0] : book.bids[0]?.[0]) ?? null;
  }

  private async readLimits(): Promise<TestnetLimits> {
    const row = await this.o.db
      .selectFrom('app.settings')
      .select('value')
      .where('key', '=', TESTNET_SETTINGS_KEY)
      .executeTakeFirst();
    const parsed = TestnetLimitsSchema.safeParse((row?.value as { limits?: unknown } | undefined)?.limits);
    return parsed.success ? parsed.data : DEFAULT_TESTNET_LIMITS;
  }

  // ----- sessions: one signed-in connection per user -----

  private async openSession(row: TestnetKeyRow): Promise<void> {
    const old = this.sessions.get(row.user_id);
    if (old) {
      this.closeSession(old);
      this.sessions.delete(row.user_id);
    }
    if (row.status === 'created' || row.status === 'rejected') {
      await this.publishStatus(row.user_id);
      return;
    }
    let keys: UserKeys | null;
    try {
      keys = openUserKeys(row, this.o.sealingKey);
    } catch (err) {
      this.o.log.error(
        { userId: row.user_id, err: (err as Error).message },
        'a test-network key could not be opened',
      );
      keys = null;
    }
    if (!keys) return;
    const s: Session = {
      userId: row.user_id,
      keyId: row.key_id,
      keyStatus: row.status,
      keys,
      stream: null,
      state: 'connecting',
      since: null,
      lastError: null,
      reconciledAt: null,
      retryMs: 1_000,
      timer: null,
      closed: false,
      lostAt: null,
    };
    this.sessions.set(row.user_id, s);
    void this.connectSession(s);
  }

  private closeSession(s: Session): void {
    s.closed = true;
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    s.stream?.close();
    s.stream = null;
  }

  private async connectSession(s: Session): Promise<void> {
    if (s.closed || !this.active) return;
    s.state = 'connecting';
    await this.publishStatus(s.userId);
    try {
      await this.connectVenue();
      const stream = new UserStream(this.o.endpoints.wsApi, s.keys, () => this.rest.timestamp(), {
        report: (r) => void this.enqueue(s.userId, () => this.onReport(s, r)),
        balances: (p) => void this.enqueue(s.userId, () => this.onBalances(s, p)),
        list: (l) => void this.enqueue(s.userId, () => this.onList(s, l)),
        closed: (reason) => this.onClosed(s, stream, reason),
      });
      await stream.open();
      if (s.closed) {
        stream.close();
        return;
      }
      s.stream = stream;
      s.state = 'connected';
      s.since = this.now();
      s.lastError = null;
      s.retryMs = 1_000;
      await this.publishStatus(s.userId);
      void this.enqueue(s.userId, () => this.reconcile(s, true));
    } catch (err) {
      if (s.closed) return;
      if (err instanceof WsApiError && err.keyRefused) {
        s.state = 'disconnected';
        s.lastError = err.message;
        await this.keyRefused(s, `The test network refused this key: ${err.venueMessage}`);
        return;
      }
      const text = err instanceof Error ? err.message : String(err);
      // Told once per kind of failure, not on every retry.
      if (text !== s.lastError)
        this.o.log.warn({ userId: s.userId, err: text }, 'a test-network sign-in failed; retrying');
      s.state = 'disconnected';
      s.lastError = text;
      s.lostAt ??= this.now();
      await this.publishStatus(s.userId);
      this.retry(s);
    }
  }

  private retry(s: Session): void {
    if (s.closed || !this.active || s.timer) return;
    s.timer = setTimeout(() => {
      s.timer = null;
      void this.connectSession(s);
    }, s.retryMs);
    s.retryMs = Math.min(s.retryMs * 2, 30_000);
  }

  private onClosed(s: Session, stream: UserStream, reason: string): void {
    if (s.closed || s.stream !== stream) return;
    this.o.log.warn({ userId: s.userId, err: reason }, 'a test-network connection ended; reconnecting');
    s.stream = null;
    s.state = 'disconnected';
    s.lastError = reason;
    s.lostAt = this.now();
    void this.publishStatus(s.userId);
    s.retryMs = 1_000;
    this.retry(s);
  }

  private async keyRefused(s: Session, reason: string): Promise<void> {
    if (this.epoch === null) return;
    this.closeSession(s);
    this.sessions.delete(s.userId);
    await this.store
      .setKey(
        this.epoch,
        s.userId,
        s.keyId,
        { status: 'rejected', reason, canTrade: false },
        [
          {
            action: 'testnet_key.rejected',
            targetType: 'testnet_key',
            targetId: s.userId,
            details: { reason },
          },
        ],
        new Date(this.now()),
      )
      .catch((err: unknown) => this.fail('recording a refused key failed', err));
    await this.publishStatus(s.userId);
  }

  /** Runs `task` after the user's earlier tasks: one user's orders change one at a time. */
  private enqueue(userId: string, task: () => Promise<void>): Promise<void> {
    const prev = this.queues.get(userId) ?? Promise.resolve();
    const next = prev.then(async () => {
      if (!this.active) return;
      try {
        await task();
      } catch (err) {
        this.fail('a test-network update failed', err);
      }
    });
    this.queues.set(userId, next);
    void next.finally(() => {
      if (this.queues.get(userId) === next) this.queues.delete(userId);
    });
    return next;
  }

  // ----- commands -----

  private async run(epoch: number): Promise<void> {
    let cursor = '0-0';
    try {
      cursor = await this.store.cursor();
    } catch (err) {
      this.fail('reading the test-network command position failed', err);
    }
    while (this.epoch === epoch) {
      let res: [string, [string, string[]][]][] | null;
      try {
        res = await this.o.reader.xread(
          'COUNT',
          100,
          'BLOCK',
          this.o.blockMs ?? 1_000,
          'STREAMS',
          TESTNET_COMMANDS_STREAM,
          cursor,
        );
      } catch (err) {
        this.o.log.warn({ err }, 'reading test-network commands failed');
        await sleep(1_000);
        continue;
      }
      for (const [, entries] of res ?? []) {
        for (const [id, list] of entries) {
          if (this.epoch !== epoch) return;
          cursor = id;
          const done = this.command(toFields(list));
          // The stored position moves past a command only once it and every earlier one are done.
          this.cursorChain = Promise.all([this.cursorChain, done]).then(async () => {
            if (this.epoch === epoch)
              await this.store
                .saveCursor(epoch, id)
                .catch((err) => this.fail('saving the command position failed', err));
          });
        }
      }
    }
  }

  private command(f: Record<string, string>): Promise<void> {
    const user = f['user'] ?? '';
    const orderId = f['orderId'] ?? '';
    switch (f['type']) {
      case 'place':
        return this.enqueue(user, () => this.place(orderId));
      case 'cancel':
        return this.enqueue(user, () => this.cancel(orderId));
      case 'check':
        return this.enqueue(user, () => this.check(orderId));
      case 'key':
        return this.enqueue(user, () => this.reloadKey(user));
      case 'sync': {
        const s = this.sessions.get(user);
        return s ? this.enqueue(user, () => this.reconcile(s, false)) : Promise.resolve();
      }
      case 'kill':
        return this.pollControls();
      case 'stop_auto':
        return this.enqueue(user, () => this.stopAuto(user));
      default:
        return Promise.resolve();
    }
  }

  private async reloadKey(userId: string): Promise<void> {
    const row = await this.store.key(userId);
    if (!row) {
      const old = this.sessions.get(userId);
      if (old) this.closeSession(old);
      this.sessions.delete(userId);
      await this.publishStatus(userId);
      return;
    }
    await this.openSession(row);
  }

  // ----- placing -----

  private async place(orderId: string): Promise<void> {
    const epoch = this.epoch;
    if (epoch === null) return;
    const row = await this.store.order(orderId);
    if (!row || row.status !== 'new') return;
    const s = this.sessions.get(row.user_id);
    let refusal: TestnetRefusalReason | null = null;
    if (this.killed) refusal = 'kill_switch';
    else if (!s || s.keyStatus !== 'verified' || s.keyId !== row.key_id) refusal = 'not_connected';
    const pair = this.pairs.get(row.symbol);
    if (!refusal && !pair) refusal = 'not_test_pair';
    const value = testnetOrderValue(
      { type: row.type, quantity: row.quantity, limitPrice: row.limit_price },
      this.bestOpposite(row.symbol, row.side),
    );
    if (!refusal && pair)
      refusal = testnetRuleRefusal(
        { type: row.type, quantity: row.quantity, limitPrice: row.limit_price },
        pair,
        value,
      );
    if (!refusal) {
      this.limits = await this.readLimits();
      refusal = testnetLimitRefusal(
        { side: row.side, value },
        {
          limits: this.limits,
          openOrders: await this.store.openCount(row.user_id, row.id),
          dayLoss: row.side === 'buy' ? await this.dayLoss(row.user_id) : '0',
          killSwitch: this.killed,
        },
      );
    }
    if (!refusal) {
      try {
        await this.budget.acquire({ weight: WEIGHT.order, account: row.user_id, order: true });
      } catch (err) {
        if (!(err instanceof BudgetExceeded)) throw err;
        refusal = 'rate_limited';
      }
    }
    if (refusal || !s) {
      await this.refuse(row, refusal ?? 'not_connected', value);
      return;
    }
    const request: OrderRequest = {
      symbol: row.symbol,
      side: row.side === 'buy' ? 'BUY' : 'SELL',
      type: row.type === 'limit' ? 'LIMIT' : 'MARKET',
      quantity: dec(row.quantity).toString(),
      ...(row.type === 'limit'
        ? { price: dec(row.limit_price!).toString(), timeInForce: 'GTC' as const }
        : {}),
      newClientOrderId: row.id,
      newOrderRespType: 'FULL',
    };
    const sentAt = this.now();
    const sending = await this.store.apply(epoch, {
      order: { id: row.id, patch: { status: 'sending', sent_at: new Date(sentAt), value_estimate: value } },
      audit: [
        audit(row.id, 'testnet_order.sent', {
          request: { method: 'POST', path: '/api/v3/order', ...request },
        }),
        stateAudit(row.id, 'new', 'sending', 'placing', '0'),
      ],
      now: new Date(sentAt),
    });
    if (sending.order) await this.publishOrder(sending.order);
    await this.send(s, sending.order ?? row, request, sentAt, true);
  }

  /** Sends a new order once; a request refused for the clock is the only one sent again. */
  private async send(
    s: Session,
    row: TestnetOrderRow,
    request: OrderRequest,
    sentAt: number,
    prepaid: boolean,
  ): Promise<void> {
    const epoch = this.epoch!;
    try {
      const res = await this.rest.placeOrder(s.keys, s.userId, request, { prepaid });
      this.ackLatency?.record(Math.max(0, this.now() - sentAt));
      const at = res.transactTime ?? this.now();
      const fills = (res.fills ?? []).map((f): NewTestnetFill => ({
        order_id: row.id,
        trade_id: String(f.tradeId),
        user_id: row.user_id,
        symbol: row.symbol,
        side: row.side,
        price: f.price,
        quantity: f.qty,
        quote_quantity: dec(f.price).times(f.qty).toString(),
        commission: f.commission,
        commission_asset: f.commissionAsset,
        maker: false,
        traded_at: new Date(at),
        source: 'response',
      }));
      await this.applyReport(
        row,
        {
          venueStatus: res.status ?? 'NEW',
          executedQuantity: res.executedQty ?? '0',
          cumulativeQuote: res.cummulativeQuoteQty ?? '0',
          venueOrderId: String(res.orderId),
          at,
        },
        fills,
        'response',
        [
          audit(row.id, 'testnet_order.response', {
            httpStatus: 200,
            venueStatus: res.status ?? null,
            venueOrderId: String(res.orderId),
            executedQuantity: res.executedQty ?? null,
            cumulativeQuote: res.cummulativeQuoteQty ?? null,
            fills: fills.length,
          }),
        ],
      );
    } catch (err) {
      const e =
        err instanceof VenueError
          ? err
          : new VenueError('unknown', null, null, err instanceof Error ? err.message : String(err));
      const answered = audit(row.id, 'testnet_order.response', {
        httpStatus: e.httpStatus,
        error: { kind: e.kind, code: e.code, message: e.venueMessage },
      });
      if (e.kind === 'clock' && prepaid) {
        // Refused before it reached the matching engine: measure the clock again and send it once more.
        await this.store.apply(epoch, { audit: [answered], now: new Date(this.now()) });
        await this.rest.syncTime().catch(() => undefined);
        await this.send(s, row, request, sentAt, false);
        return;
      }
      if (e.notProcessed) {
        const r = await this.store.apply(epoch, {
          order: { id: row.id, patch: { status: 'rejected', venue_error: e.text } },
          audit: [answered, stateAudit(row.id, row.status, 'rejected', 'response', '0')],
          now: new Date(this.now()),
        });
        if (r.order) await this.publishOrder(r.order);
        if (e.kind === 'auth')
          await this.keyRefused(
            s,
            'The test network refused this key for trading. Enable trading (TRADE) for it on the test network’s site, then enter its API key again.',
          );
        return;
      }
      // No answer: the venue may have it. Never send it again; ask the venue for this id instead.
      const r = await this.store.apply(epoch, {
        order: { id: row.id, patch: { status: 'unknown', venue_error: e.text } },
        audit: [answered, stateAudit(row.id, row.status, 'unknown', 'response', '0')],
        now: new Date(this.now()),
      });
      if (r.order) await this.publishOrder(r.order);
      this.later(s.userId, row.id, 1_000);
    }
  }

  private async refuse(
    row: TestnetOrderRow,
    reason: TestnetRefusalReason,
    value: string | null,
  ): Promise<void> {
    const r = await this.store.apply(this.epoch!, {
      order: { id: row.id, patch: { status: 'refused', refusal_reason: reason, value_estimate: value } },
      audit: [
        audit(row.id, 'testnet_order.refused', { reason, by: 'broker', valueEstimate: value }),
        stateAudit(row.id, row.status, 'refused', 'checks', '0'),
      ],
      now: new Date(this.now()),
    });
    if (r.order) await this.publishOrder(r.order);
  }

  /** Reconciles one order again after `ms` (an unanswered order, or one the venue does not show yet). */
  private later(userId: string, orderId: string, ms: number): void {
    const t = setTimeout(() => {
      const s = this.sessions.get(userId);
      if (!s || !this.active) return;
      void this.enqueue(userId, async () => {
        const row = await this.store.order(orderId);
        if (row) await this.reconcileOrder(s, row);
      });
    }, ms);
    t.unref?.();
  }

  // ----- what the venue says -----

  /**
   * Applies a venue report and its fills, if it says anything new (the state machine decides), with
   * the audit rows, then tells the user.
   */
  private async applyReport(
    row: TestnetOrderRow,
    report: VenueReport,
    fills: readonly NewTestnetFill[],
    cause: 'response' | 'stream' | 'reconcile' | 'check' | 'kill_switch',
    extraAudit: readonly DeskAudit[],
    followCancel = true,
  ): Promise<TestnetOrderRow> {
    const current = stateOf(row);
    const next = advance(current, report);
    const audits: DeskAudit[] = [...extraAudit];
    if (next)
      audits.push(
        stateAudit(row.id, current.status, next.status, cause, next.executedQuantity, report.venueStatus),
      );
    const res = await this.store.apply(this.epoch!, {
      order: next
        ? {
            id: row.id,
            patch: {
              status: next.status,
              executed_quantity: next.executedQuantity,
              cumulative_quote: next.cumulativeQuote,
              venue_status: next.venueStatus,
              venue_order_id: next.venueOrderId,
              venue_updated_at: next.venueUpdatedAt ? new Date(next.venueUpdatedAt) : null,
            },
          }
        : null,
      fills,
      audit: audits,
      now: new Date(this.now()),
    });
    const after = res.order ?? row;
    if (res.order) await this.publishOrder(res.order);
    for (const f of res.fills)
      await this.publish(after.user_id, 'testnet.fill', {
        fill: testnetFillFromRow(f),
        order: testnetOrderFromRow(after),
      });
    if (res.fills.length || (next && next.status !== current.status))
      await this.publishAccount(after.user_id);
    // A cancel asked for while the order's fate was unknown goes out once it is known to be open.
    if (
      followCancel &&
      after.cancel_requested_at &&
      (after.status === 'open' || after.status === 'partially_filled')
    ) {
      const s = this.sessions.get(after.user_id);
      if (s) await this.sendCancel(s, after);
    }
    if (next && after.source === 'auto') await this.afterAutoChange(after);
    return after;
  }

  private async onReport(s: Session, r: ExecutionReport): Promise<void> {
    const id = r.x === 'CANCELED' && r.C ? r.C : r.c;
    if (!UUID.test(id)) return;
    const row = await this.store.order(id);
    if (!row || row.user_id !== s.userId) return;
    const fills: NewTestnetFill[] =
      r.x === 'TRADE' && r.t >= 0
        ? [
            {
              order_id: row.id,
              trade_id: String(r.t),
              user_id: row.user_id,
              symbol: row.symbol,
              side: row.side,
              price: r.L,
              quantity: r.l,
              quote_quantity: r.Y ?? dec(r.L).times(r.l).toString(),
              commission: r.n,
              commission_asset: r.N ?? this.pairs.get(row.symbol)?.quote ?? 'USDT',
              maker: r.m,
              traded_at: new Date(r.T),
              source: 'stream',
            },
          ]
        : [];
    await this.applyReport(
      row,
      {
        venueStatus: r.X,
        executedQuantity: r.z,
        cumulativeQuote: r.Z,
        venueOrderId: String(r.i),
        at: r.T || r.E,
      },
      fills,
      'stream',
      [
        audit(row.id, 'testnet_order.event', {
          executionType: r.x,
          venueStatus: r.X,
          executedQuantity: r.z,
          cumulativeQuote: r.Z,
          ...(r.r && r.r !== 'NONE' ? { rejectReason: r.r } : {}),
          ...(r.x === 'TRADE' ? { tradeId: String(r.t) } : {}),
        }),
      ],
    );
  }

  private async onBalances(s: Session, p: AccountPosition): Promise<void> {
    const assets = this.assets();
    const current = await this.store.account(s.userId);
    const balances = new Map((current?.balances ?? []).map((b) => [b.asset, b]));
    for (const b of p.B) if (assets.has(b.a)) balances.set(b.a, { asset: b.a, free: b.f, locked: b.l });
    await this.store.apply(this.epoch!, {
      account: {
        userId: s.userId,
        write: { balances: [...balances.values()], venueUpdatedAt: new Date(p.u) },
      },
      audit: [],
      now: new Date(this.now()),
    });
    await this.publishAccount(s.userId);
  }

  /** The assets of the pairs: the only balances the platform keeps. */
  private assets(): Set<string> {
    const set = new Set<string>();
    for (const p of this.pairs.values()) {
      set.add(p.base);
      set.add(p.quote);
    }
    return set;
  }

  // ----- cancelling -----

  private async cancel(orderId: string, cause: CancelCause = 'cancel'): Promise<void> {
    const row = await this.store.order(orderId);
    if (!row || this.epoch === null) return;
    // Either half of an automatic exit: the whole exit goes, as the venue cancels both (ADR 028).
    if (row.order_list_id) {
      // Never asked for by a person (the api refuses it): treated as the stop button.
      await this.cancelExit(row.order_list_id, 'stopped');
      return;
    }
    const now = new Date(this.now());
    if (row.status === 'new') {
      // Never sent: nothing to ask the venue.
      const r = await this.store.apply(this.epoch, {
        order: { id: row.id, patch: { status: 'cancelled', cancel_requested_at: now } },
        audit: [stateAudit(row.id, 'new', 'cancelled', 'cancel', '0')],
        now,
      });
      if (r.order) await this.publishOrder(r.order);
      return;
    }
    if (!['sending', 'unknown', 'open', 'partially_filled'].includes(row.status)) {
      await this.publishOrder(row);
      return;
    }
    let current = row;
    if (!row.cancel_requested_at) {
      // Remembered, so it goes out once the order is known to be open if it cannot go now.
      const r = await this.store.apply(this.epoch, {
        order: { id: row.id, patch: { cancel_requested_at: now } },
        audit: [audit(row.id, 'testnet_order.cancel_pending', { status: row.status, cause })],
        now,
      });
      current = r.order ?? row;
      await this.publishOrder(current);
    }
    const s = this.sessions.get(row.user_id);
    if (s && (current.status === 'open' || current.status === 'partially_filled'))
      await this.sendCancel(s, current, cause);
  }

  private async sendCancel(s: Session, row: TestnetOrderRow, cause: CancelCause = 'cancel'): Promise<void> {
    const epoch = this.epoch!;
    await this.store.apply(epoch, {
      audit: [
        audit(row.id, 'testnet_order.cancel_sent', {
          request: { method: 'DELETE', path: '/api/v3/order', symbol: row.symbol, origClientOrderId: row.id },
          cause,
        }),
      ],
      now: new Date(this.now()),
    });
    try {
      const res = await this.rest.cancelOrder(s.keys, s.userId, row.symbol, row.id);
      await this.applyReport(
        row,
        {
          venueStatus: res.status,
          executedQuantity: res.executedQty,
          cumulativeQuote: res.cummulativeQuoteQty,
          venueOrderId: String(res.orderId),
          at: res.transactTime ?? this.now(),
        },
        [],
        cause === 'kill_switch' ? 'kill_switch' : 'response',
        [
          audit(row.id, 'testnet_order.response', {
            httpStatus: 200,
            venueStatus: res.status,
            executedQuantity: res.executedQty,
          }),
        ],
        false,
      );
    } catch (err) {
      const e = err instanceof VenueError ? err : new VenueError('unknown', null, null, String(err));
      await this.store.apply(epoch, {
        audit: [
          audit(row.id, 'testnet_order.response', {
            httpStatus: e.httpStatus,
            error: { kind: e.kind, code: e.code, message: e.venueMessage },
          }),
        ],
        now: new Date(this.now()),
      });
      // Not open at the venue any more (filled, or lost), or no answer: ask the venue what it is.
      const fresh = await this.store.order(row.id);
      if (fresh) await this.reconcileOrder(s, fresh);
    }
  }

  // ----- checking against the venue (criterion 15.1) -----

  private async check(orderId: string): Promise<void> {
    const row = await this.store.order(orderId);
    if (!row || this.epoch === null) return;
    const s = this.sessions.get(row.user_id);
    const checkedAt = this.now();
    let result: TestnetVenueCheck;
    let venue: QueriedOrder | null = null;
    if (!s)
      result = { checkedAt, matches: false, venue: null, note: 'Your test-network key is not connected.' };
    else {
      try {
        venue = await this.rest.getOrder(s.keys, s.userId, row.symbol, row.id);
        result = {
          checkedAt,
          matches: sameAsVenue(stateOf(row), {
            venueStatus: venue.status,
            executedQuantity: venue.executedQty,
            cumulativeQuote: venue.cummulativeQuoteQty,
          }),
          venue: {
            status: venue.status,
            executedQuantity: dec(venue.executedQty).toString(),
            cumulativeQuote: dec(venue.cummulativeQuoteQty).toString(),
            orderId: String(venue.orderId),
          },
          note: null,
        };
      } catch (err) {
        const e = err instanceof VenueError ? err : null;
        const never =
          row.status === 'refused' ||
          row.status === 'rejected' ||
          row.status === 'not_placed' ||
          row.status === 'reset';
        result = {
          checkedAt,
          matches: e?.kind === 'not_found' && never,
          venue: null,
          note:
            e?.kind === 'not_found'
              ? 'The test network does not know this order.'
              : `The test network did not answer: ${e?.text ?? String(err)}`,
        };
      }
    }
    const r = await this.store.apply(this.epoch, {
      order: { id: row.id, patch: { check_result: result } },
      audit: [audit(row.id, 'testnet_order.checked', { ...result })],
      now: new Date(this.now()),
    });
    const after = r.order ?? row;
    if (venue && s && !result.matches) await this.adopt(s, after, venue, 'check');
    else await this.publishOrder(after);
  }

  // ----- reconciliation (TRD-15, criterion 15.2) -----

  /**
   * Brings the user's orders and balances in line with the venue: after a connection comes back
   * (`afterConnect`), every minute, and on request. Orders the venue acknowledged but no longer knows
   * were lost in a reset of the test network (TRD-18).
   */
  private async reconcile(s: Session, afterConnect: boolean): Promise<void> {
    if (s.closed || this.epoch === null) return;
    // ADR 028: automatic buys whose setup has ended go first.
    await this.endedSetups(s.userId);
    const resetIds: string[] = [];
    for (const row of await this.store.liveOrders(s.userId)) {
      const lost = await this.reconcileOrder(s, row);
      if (lost) resetIds.push(row.id);
    }
    // A reset is recorded, and the user told, before the balances are read again.
    if (resetIds.length) await this.resetDetected(s, resetIds);
    try {
      const account = await this.rest.account(s.keys, s.userId);
      await this.saveAccount(s, account);
      if (s.keyStatus !== 'verified') {
        const ok = await this.store.setKey(
          this.epoch,
          s.userId,
          s.keyId,
          {
            status: 'verified',
            reason: account.canTrade ? null : 'The test network says this account cannot trade.',
            canTrade: account.canTrade,
          },
          [audit(s.userId, 'testnet_key.verified', { canTrade: account.canTrade }, 'testnet_key')],
          new Date(this.now()),
        );
        if (ok) s.keyStatus = 'verified';
      }
    } catch (err) {
      if (err instanceof VenueError && err.kind === 'auth') {
        await this.keyRefused(s, `The test network refused this key: ${err.venueMessage}`);
        return;
      }
      if (err instanceof LeaseLost) throw err;
      this.o.log.warn(
        { userId: s.userId, err: (err as Error).message },
        'reading test-network balances failed',
      );
    }
    // ADR 028: exits follow their halves; a buy that bought something and has no exit gets one; the
    // decisions waiting for this user are taken up.
    for (const list of await this.store.liveLists(s.userId)) await this.syncList(list.id);
    for (const entry of await this.store.entriesWithoutExit(s.userId)) await this.placeExit(entry.id, null);
    void this.takeUpPending(s.userId);
    s.reconciledAt = this.now();
    if (afterConnect && s.since !== null)
      this.reconcileLatency?.record(Math.max(0, s.reconciledAt - s.since));
    if (afterConnect) s.lostAt = null;
    await this.publishStatus(s.userId);
  }

  /** Asks the venue for one order and follows its answer; true when the venue lost it in a reset. */
  private async reconcileOrder(s: Session, row: TestnetOrderRow): Promise<boolean> {
    if (row.status === 'new' || this.epoch === null) return false;
    let venue: QueriedOrder;
    try {
      venue = await this.rest.getOrder(s.keys, s.userId, row.symbol, row.id);
    } catch (err) {
      if (!(err instanceof VenueError) || err.kind !== 'not_found') {
        if (err instanceof LeaseLost) throw err;
        return false;
      }
      if (row.venue_order_id) {
        await this.markReset(row);
        return true;
      }
      if (row.status === 'sending' || row.status === 'unknown') {
        const age = this.now() - (row.sent_at?.getTime() ?? 0);
        if (age < NOT_PLACED_GRACE_MS) {
          this.later(s.userId, row.id, NOT_PLACED_GRACE_MS - age + 100);
          return false;
        }
        const r = await this.store.apply(this.epoch, {
          order: { id: row.id, patch: { status: 'not_placed' } },
          audit: [
            audit(row.id, 'testnet_order.reconciled', {
              venue: 'no such order',
              sentAt: row.sent_at?.getTime() ?? null,
            }),
            stateAudit(row.id, row.status, 'not_placed', 'reconcile', '0'),
          ],
          now: new Date(this.now()),
        });
        if (r.order) await this.publishOrder(r.order);
      }
      return false;
    }
    await this.adopt(s, row, venue, 'reconcile');
    return false;
  }

  /** Takes the venue's state of an order, with any fills the platform has not seen (its trades). */
  private async adopt(
    s: Session,
    row: TestnetOrderRow,
    venue: QueriedOrder,
    cause: 'reconcile' | 'check',
  ): Promise<void> {
    const known = (await this.store.fillsOf(row.id)).reduce((sum, f) => sum.plus(f.quantity), dec(0));
    let fills: NewTestnetFill[] = [];
    if (dec(venue.executedQty).gt(known)) {
      const trades = await this.rest.myTrades(s.keys, s.userId, row.symbol, String(venue.orderId));
      fills = trades
        .filter((t) => String(t.orderId) === String(venue.orderId))
        .map((t) => ({
          order_id: row.id,
          trade_id: String(t.id),
          user_id: row.user_id,
          symbol: row.symbol,
          side: row.side,
          price: t.price,
          quantity: t.qty,
          quote_quantity: t.quoteQty,
          commission: t.commission,
          commission_asset: t.commissionAsset,
          maker: t.isMaker,
          traded_at: new Date(t.time),
          source: 'reconcile' as const,
        }));
    }
    await this.applyReport(
      row,
      {
        venueStatus: venue.status,
        executedQuantity: venue.executedQty,
        cumulativeQuote: venue.cummulativeQuoteQty,
        venueOrderId: String(venue.orderId),
        at: venue.updateTime,
      },
      fills,
      cause,
      [
        audit(row.id, 'testnet_order.reconciled', {
          venueStatus: venue.status,
          executedQuantity: venue.executedQty,
          cumulativeQuote: venue.cummulativeQuoteQty,
          cause,
        }),
      ],
    );
  }

  private async markReset(row: TestnetOrderRow): Promise<void> {
    const r = await this.store.apply(this.epoch!, {
      order: {
        id: row.id,
        patch: {
          status: 'reset',
          venue_error: 'Reset by the venue: the test network no longer has this order.',
        },
      },
      audit: [
        audit(row.id, 'testnet_order.reconciled', {
          venue: 'no such order',
          acknowledgedAs: row.venue_order_id,
        }),
        stateAudit(row.id, row.status, 'reset', 'reconcile', dec(row.executed_quantity).toString()),
      ],
      now: new Date(this.now()),
    });
    if (r.order) await this.publishOrder(r.order);
  }

  private async resetDetected(s: Session, orderIds: string[]): Promise<void> {
    const at = this.now();
    await this.store.apply(this.epoch!, {
      account: { userId: s.userId, write: { resetDetectedAt: new Date(at) } },
      audit: [audit(s.userId, 'testnet.reset_detected', { orders: orderIds }, 'testnet')],
      now: new Date(at),
    });
    await this.publishStatus(s.userId, { at, orderIds });
    await this.publishAccount(s.userId);
  }

  private async saveAccount(s: Session, account: Account): Promise<void> {
    const assets = this.assets();
    await this.store.apply(this.epoch!, {
      account: {
        userId: s.userId,
        write: {
          balances: account.balances
            .filter((b) => assets.has(b.asset))
            .map((b) => ({ asset: b.asset, free: b.free, locked: b.locked })),
          canTrade: account.canTrade,
          commission: account.commissionRates
            ? { maker: account.commissionRates.maker, taker: account.commissionRates.taker }
            : null,
          venueUpdatedAt: account.updateTime ? new Date(account.updateTime) : null,
        },
      },
      audit: [],
      now: new Date(this.now()),
    });
    await this.publishAccount(s.userId);
  }

  private reconcileAll(): void {
    for (const s of this.sessions.values())
      if (s.state === 'connected') void this.enqueue(s.userId, () => this.reconcile(s, false));
    // Decisions of users who are not connected are told once they are too late.
    void this.takeUpPending().catch((err: unknown) => this.fail('taking up automatic buys failed', err));
  }

  // ----- the kill switch (criterion 15.5) -----

  private async pollControls(): Promise<void> {
    if (!this.active) return;
    try {
      const kill = await this.store.killSwitch();
      if (kill.on !== this.killed) await this.setKilled(kill.on, kill.changedAt?.getTime() ?? this.now());
    } catch (err) {
      this.o.log.warn({ err }, 'reading the kill switch failed');
    }
  }

  /** On: every open test order is cancelled, and nothing new leaves, until it is switched off. */
  private async setKilled(on: boolean, changedAt: number): Promise<void> {
    this.killed = on;
    this.killChangedAt = changedAt;
    await this.writeStatus();
    if (!on) return;
    const live = await this.store.liveOrders(undefined, true);
    const users = new Set(live.map((o) => o.user_id));
    let cancelled = 0;
    await Promise.all(
      [...users].map((userId) =>
        this.enqueue(userId, async () => {
          const s = this.sessions.get(userId);
          // ADR 028: automatic trades get no exit now or later; each exit goes as one list.
          for (const row of await this.store.liveAutoEntries(userId))
            await this.markNoExit(row, 'kill_switch');
          for (const list of await this.store.liveLists(userId)) {
            await this.cancelExit(list.id, 'kill_switch');
            cancelled++;
          }
          for (const row of await this.store.liveOrders(userId, true)) {
            if (row.order_list_id) continue;
            if (row.status === 'new') await this.refuse(row, 'kill_switch', null);
            else if (s && (row.status === 'open' || row.status === 'partially_filled')) {
              await this.sendCancel(s, row, 'kill_switch');
              cancelled++;
            } else await this.cancel(row.id);
          }
        }),
      ),
    );
    await this.store
      .apply(this.epoch!, {
        audit: [
          audit(
            'kill_switch',
            'testnet.kill_switch_applied',
            {
              cancelled,
              ms: Math.max(0, this.now() - changedAt),
            },
            'testnet',
          ),
        ],
        now: new Date(this.now()),
      })
      .catch((err: unknown) => this.fail('auditing the kill switch failed', err));
  }

  // ----- automatic orders (ADR 028) -----

  /**
   * The broker stored decisions whose buy is to be copied here, marked `pending` in its practice
   * transaction: take them up now. `setupAt` is when their setup was confirmed (NFR-18).
   */
  autoPending(decisionIds: readonly string[], setupAt: number | null): void {
    if (!this.active) return;
    if (setupAt !== null) for (const id of decisionIds) this.setupAts.set(id, setupAt);
    void this.takeUpPending().catch((err: unknown) => this.fail('taking up automatic buys failed', err));
  }

  /** A setup ended: its automatic buys that have not filled are cancelled (a part-filled one keeps what it bought). */
  setupResolved(setupId: string): void {
    if (!this.active) return;
    void (async () => {
      for (const row of await this.store.liveAutoEntries())
        if (row.setup_id === setupId)
          void this.enqueue(row.user_id, () => this.cancel(row.id, 'setup_ended'));
    })().catch((err: unknown) => this.fail('cancelling the buys of an ended setup failed', err));
  }

  /**
   * Takes pending decisions up, in each user's queue. A user whose connection is still coming back
   * keeps theirs until it has (its reconciliation takes them up), unless they are already too late.
   */
  private async takeUpPending(userId?: string): Promise<void> {
    if (!this.active) return;
    for (const p of await this.store.pendingDecisions(userId)) {
      const s = this.sessions.get(p.decision.user_id);
      const fresh = this.now() - p.decision.decided_at.getTime() <= AUTO_LIVE_WINDOW_MS;
      if (s && s.state !== 'connected' && fresh) continue;
      void this.enqueue(p.decision.user_id, () => this.takeUp(p));
    }
  }

  /** One pending decision: its checks, then its buy stored and sent, or the reason it was not. */
  private async takeUp(p: PendingDecision): Promise<void> {
    const epoch = this.epoch;
    if (epoch === null) return;
    const d = await this.store.decision(p.decision.id);
    if (!d || d.testnet_state !== 'pending') return;
    const userId = d.user_id;
    if (!p.price) {
      await this.notSent(d, 'no_price', null);
      return;
    }
    const s = this.sessions.get(userId);
    const pair = this.pairs.get(p.symbol) ?? null;
    const [states, switchedOn, account] = await Promise.all([
      this.store.setupStates([d.setup_id]),
      this.store.testnetOn(userId),
      this.store.account(userId),
    ]);
    this.limits = await this.readLimits();
    const checks = autoChecks({
      now: this.now(),
      decidedAt: d.decided_at.getTime(),
      setupEnded: states.get(d.setup_id) === 'resolved',
      switchedOn,
      connected: !!s && s.keyStatus === 'verified' && s.state === 'connected',
      pair,
      testnetAsk: this.bestOpposite(p.symbol, 'buy'),
      livePrice: d.testnet_live_price ?? '0',
      killSwitch: this.killed,
      practice: { quantity: p.quantity, price: p.price },
      limits: this.limits,
      openOrders: await this.store.openCount(userId),
      dayLoss: await this.dayLoss(userId),
      freeQuote: account?.balances.find((b) => b.asset === (pair?.quote ?? 'USDT'))?.free ?? '0',
      takerFee: account?.commission?.taker ?? '0.001',
    });
    let reason: TestnetAutoReason | null = checks.reason;
    if (!reason) {
      try {
        await this.budget.acquire({ weight: WEIGHT.order, account: userId, order: true });
      } catch (err) {
        if (!(err instanceof BudgetExceeded)) throw err;
        reason = 'rate_limited';
      }
    }
    if (reason || !s || !pair || !checks.price || !checks.quantity) {
      await this.notSent(d, reason ?? 'not_connected', checks.gapPct);
      return;
    }
    const id = autoEntryId(d.id);
    const request: OrderRequest = {
      symbol: p.symbol,
      side: 'BUY',
      type: 'LIMIT',
      quantity: checks.quantity,
      price: checks.price,
      timeInForce: 'GTC',
      newClientOrderId: id,
      newOrderRespType: 'FULL',
    };
    const sentAt = this.now();
    let stored: Awaited<ReturnType<TestnetStore['apply']>>;
    try {
      stored = await this.store.apply(epoch, {
        insert: [
          {
            id,
            user_id: userId,
            key_id: s.keyId,
            client_order_id: id,
            symbol: p.symbol,
            side: 'buy',
            type: 'limit',
            quantity: checks.quantity,
            limit_price: checks.price,
            value_estimate: checks.value,
            status: 'new',
            source: 'auto',
            setup_id: d.setup_id,
            decision_id: d.id,
            role: 'entry',
          },
        ],
        decision: {
          id: d.id,
          patch: {
            testnet_state: 'sent',
            testnet_reason: null,
            testnet_order_id: id,
            price_gap_pct: checks.gapPct,
            testnet_decided_at: new Date(sentAt),
          },
        },
        order: { id, patch: { status: 'sending', sent_at: new Date(sentAt) } },
        audit: [
          audit(id, 'testnet_order.requested', {
            source: 'auto',
            decisionId: d.id,
            setupId: d.setup_id,
            symbol: p.symbol,
            side: 'buy',
            type: 'limit',
            quantity: checks.quantity,
            limitPrice: checks.price,
            valueEstimate: checks.value,
            livePrice: d.testnet_live_price,
            priceGapPct: checks.gapPct,
          }),
          audit(id, 'testnet_order.sent', { request: { method: 'POST', path: '/api/v3/order', ...request } }),
          stateAudit(id, 'new', 'sending', 'placing', '0'),
        ],
        now: new Date(sentAt),
      });
    } catch (err) {
      if (err instanceof LeaseLost) throw err;
      // The database refused the buy: its policy wants the switch on, and it went off just now.
      const again = await this.store.decision(d.id);
      if (again?.testnet_state === 'pending')
        await this.notSent(
          again,
          (await this.store.testnetOn(userId)) ? 'not_connected' : 'switched_off',
          checks.gapPct,
        );
      return;
    }
    const row = stored.order ?? stored.inserted[0]!;
    await this.publishOrder(row);
    await this.publishDecision(d.id);
    const setupAt = this.setupAts.get(d.id);
    this.setupAts.delete(d.id);
    if (setupAt !== undefined) this.autoLatency?.record(Math.max(0, this.now() - setupAt));
    await this.send(s, row, request, sentAt, true);
  }

  private async notSent(
    d: TradingAutoDecisionRow,
    reason: TestnetAutoReason,
    gapPct: string | null,
  ): Promise<void> {
    const at = this.now();
    await this.store.apply(this.epoch!, {
      decision: {
        id: d.id,
        patch: {
          testnet_state: 'not_sent',
          testnet_reason: reason,
          price_gap_pct: gapPct,
          testnet_decided_at: new Date(at),
        },
      },
      audit: [
        audit(
          d.id,
          'testnet_auto.not_sent',
          {
            reason,
            userId: d.user_id,
            setupId: d.setup_id,
            priceGapPct: gapPct,
            livePrice: d.testnet_live_price,
          },
          'auto_decision',
        ),
      ],
      now: new Date(at),
    });
    this.setupAts.delete(d.id);
    await this.publishDecision(d.id);
  }

  /** A decision as the automatic trading card shows it, with its test-network part. */
  private async publishDecision(id: string): Promise<void> {
    const d = await this.store.decision(id);
    if (!d) return;
    const order = d.order_id ? await this.store.practiceOrder(d.order_id) : null;
    const norm = (v: string | null) => (v === null ? null : dec(v).toString());
    const decision: AutoDecisionInput = {
      id: d.id,
      setupId: d.setup_id,
      instrumentId: d.instrument_id,
      pattern: d.pattern as AutoDecisionInput['pattern'],
      outcome: d.outcome,
      reason: d.reason,
      orderId: d.order_id,
      order: order
        ? {
            quantity: dec(order.quantity).toString(),
            limitPrice: dec(order.limitPrice).toString(),
            stop: norm(order.stop),
            target: norm(order.target),
          }
        : null,
      strategyVersion: d.strategy_version,
      decidedAt: d.decided_at.getTime(),
      testnet: d.testnet_state
        ? {
            state: d.testnet_state,
            reason: d.testnet_reason,
            orderId: d.testnet_order_id,
            priceGapPct: norm(d.price_gap_pct),
          }
        : null,
    };
    await this.publish(d.user_id, 'practice.automatic', { event: 'decision', decision });
  }

  /** A user's live automatic buys whose setup has ended are cancelled. */
  private async endedSetups(userId: string): Promise<void> {
    const live = (await this.store.liveAutoEntries(userId)).filter((r) => r.setup_id !== null);
    if (!live.length) return;
    const states = await this.store.setupStates([...new Set(live.map((r) => r.setup_id!))]);
    for (const row of live)
      if (states.get(row.setup_id!) === 'resolved' && !row.cancel_requested_at)
        await this.cancel(row.id, 'setup_ended');
  }

  /** What follows a change of an automatic order: its exit, its list's state, or a buy sent again. */
  private async afterAutoChange(after: TestnetOrderRow): Promise<void> {
    if (after.order_list_id) {
      await this.syncList(after.order_list_id);
      return;
    }
    const ended = ['filled', 'cancelled', 'expired'].includes(after.status);
    if (after.role === 'entry' && ended && dec(after.executed_quantity).gt(0)) {
      const at = this.now();
      void this.enqueue(after.user_id, () => this.placeExit(after.id, at));
      return;
    }
    if (after.role === 'entry' && after.status === 'not_placed') {
      void this.enqueue(after.user_id, () => this.resendEntry(after.id));
      return;
    }
    if (after.role === 'exit_market' && ['rejected', 'refused', 'not_placed'].includes(after.status)) {
      const entry = (await this.store.ordersOfDecision(after.decision_id!)).find((o) => o.role === 'entry');
      if (entry) await this.noExit(entry, 'refused', after.venue_error ?? undefined);
    }
  }

  /**
   * An automatic buy the venue never had (sent, no answer, not there afterwards) is sent once more
   * with the same id, if its setup is still on, once its first request can no longer arrive.
   */
  private async resendEntry(orderId: string): Promise<void> {
    const row = await this.store.order(orderId);
    const epoch = this.epoch;
    if (!row || epoch === null || row.status !== 'not_placed' || row.source !== 'auto' || row.exit_note)
      return;
    const wait = (row.sent_at?.getTime() ?? 0) + RESEND_AFTER_MS - this.now();
    if (wait > 0) {
      const t = setTimeout(() => void this.enqueue(row.user_id, () => this.resendEntry(orderId)), wait);
      t.unref?.();
      return;
    }
    const s = this.sessions.get(row.user_id);
    const states = await this.store.setupStates([row.setup_id!]);
    if (!s || s.state !== 'connected' || this.killed || states.get(row.setup_id!) === 'resolved') return;
    const request: OrderRequest = {
      symbol: row.symbol,
      side: 'BUY',
      type: 'LIMIT',
      quantity: dec(row.quantity).toString(),
      price: dec(row.limit_price!).toString(),
      timeInForce: 'GTC',
      newClientOrderId: row.id,
      newOrderRespType: 'FULL',
    };
    try {
      await this.budget.acquire({ weight: WEIGHT.order, account: row.user_id, order: true });
    } catch (err) {
      if (!(err instanceof BudgetExceeded)) throw err;
      return;
    }
    const sentAt = this.now();
    const r = await this.store.apply(epoch, {
      order: { id: row.id, patch: { status: 'sending', sent_at: new Date(sentAt), venue_error: null } },
      audit: [
        audit(row.id, 'testnet_order.sent', {
          request: { method: 'POST', path: '/api/v3/order', ...request },
          again: 'the venue never had it',
        }),
        stateAudit(row.id, 'not_placed', 'sending', 'placing', '0'),
      ],
      now: new Date(sentAt),
    });
    if (r.order) await this.publishOrder(r.order);
    await this.send(s, r.order ?? row, request, sentAt, true);
  }

  /**
   * An automatic buy that ended with something bought gets its exit: an order list the venue holds,
   * a stop at the setup's invalidation and a target at target 1, for what was bought less the fee.
   * Ids are derived from the buy, so there is never a second exit.
   */
  private async placeExit(entryId: string, reportedAt: number | null): Promise<void> {
    const epoch = this.epoch;
    if (epoch === null) return;
    const entry = await this.store.order(entryId);
    if (!entry || entry.source !== 'auto' || entry.role !== 'entry' || !entry.decision_id) return;
    if (!['filled', 'cancelled', 'expired'].includes(entry.status) || dec(entry.executed_quantity).lte(0))
      return;
    if (entry.exit_note) return;
    const existing = (await this.store.listOf(entry.id)) ?? null;
    if (existing && existing.status !== 'not_placed') return;
    if ((await this.store.ordersOfDecision(entry.decision_id)).some((o) => o.role === 'exit_market')) return;
    if (existing) {
      const wait = (existing.sent_at?.getTime() ?? 0) + RESEND_AFTER_MS - this.now();
      if (wait > 0) {
        const t = setTimeout(
          () => void this.enqueue(entry.user_id, () => this.placeExit(entry.id, null)),
          wait,
        );
        t.unref?.();
        return;
      }
    }
    const s = this.sessions.get(entry.user_id);
    // Not connected: its reconciliation places it after the reconnect.
    if (!s || s.state !== 'connected') return;
    if (this.killed) {
      await this.noExit(entry, 'kill_switch');
      return;
    }
    const pair = this.pairs.get(entry.symbol);
    const decision = await this.store.decision(entry.decision_id);
    const levels = decision?.order_id ? await this.store.practiceOrder(decision.order_id) : null;
    if (!pair || !levels?.stop || !levels.target) {
      await this.noExit(entry, 'refused', 'The exit’s stop and target are not known.');
      return;
    }
    let quantity: string;
    let stop: string;
    let target: string;
    if (existing) {
      quantity = dec(existing.quantity).toString();
      stop = dec(existing.stop_price).toString();
      target = dec(existing.target_price).toString();
    } else {
      stop = floorToStep(levels.stop, pair.tickSize);
      target = floorToStep(levels.target, pair.tickSize);
      const fills = await this.store.fillsOf(entry.id);
      const baseFee = fills
        .filter((x) => x.commission_asset === pair.base)
        .reduce((t, x) => t.plus(x.commission), dec(0));
      const q = exitQuantity(entry.executed_quantity, baseFee.toString(), stop, pair);
      if (!q) {
        await this.noExit(entry, 'too_small');
        return;
      }
      quantity = q;
    }
    try {
      await this.budget.acquire({ weight: WEIGHT.orderList, account: entry.user_id, order: true });
    } catch (err) {
      if (!(err instanceof BudgetExceeded)) throw err;
      const t = setTimeout(
        () => void this.enqueue(entry.user_id, () => this.placeExit(entry.id, null)),
        1_000,
      );
      t.unref?.();
      return;
    }
    const ids = exitIds(entry.id);
    const request: OcoRequest = {
      symbol: entry.symbol,
      side: 'SELL',
      quantity,
      listClientOrderId: ids.list,
      aboveType: 'LIMIT_MAKER',
      aboveClientOrderId: ids.target,
      abovePrice: target,
      belowType: 'STOP_LOSS',
      belowClientOrderId: ids.stop,
      belowStopPrice: stop,
      newOrderRespType: 'RESULT',
    };
    const sentAt = this.now();
    const sending = { status: 'sending' as const, sent_at: new Date(sentAt) };
    const leg = (id: string, role: 'exit_stop' | 'exit_target'): NewTestnetOrder => ({
      id,
      user_id: entry.user_id,
      key_id: s.keyId,
      client_order_id: id,
      symbol: entry.symbol,
      side: 'sell',
      type: role === 'exit_stop' ? 'stop_loss' : 'limit_maker',
      quantity,
      limit_price: role === 'exit_target' ? target : null,
      stop_price: role === 'exit_stop' ? stop : null,
      status: 'new',
      source: 'auto',
      setup_id: entry.setup_id,
      decision_id: entry.decision_id,
      role,
      order_list_id: ids.list,
    });
    const from = existing ? 'not_placed' : 'new';
    const res = await this.store.apply(epoch, {
      ...(existing
        ? { list: { id: existing.id, patch: { ...sending, venue_error: null } } }
        : {
            list: {
              insert: {
                id: ids.list,
                user_id: entry.user_id,
                key_id: s.keyId,
                entry_order_id: entry.id,
                symbol: entry.symbol,
                quantity,
                stop_price: stop,
                target_price: target,
                ...sending,
              },
            },
            insert: [leg(ids.stop, 'exit_stop'), leg(ids.target, 'exit_target')],
          }),
      orders: [
        { id: ids.stop, patch: { ...sending, venue_error: null } },
        { id: ids.target, patch: { ...sending, venue_error: null } },
      ],
      audit: [
        audit(
          ids.list,
          'testnet_order_list.sent',
          {
            entryOrderId: entry.id,
            request: { method: 'POST', path: '/api/v3/orderList/oco', ...request },
            ...(existing ? { again: 'the venue never had it' } : {}),
          },
          'testnet_order_list',
        ),
        stateAudit(ids.stop, from, 'sending', 'placing', '0'),
        stateAudit(ids.target, from, 'sending', 'placing', '0'),
      ],
      now: new Date(sentAt),
    });
    if (reportedAt !== null) this.exitLatency?.record(Math.max(0, this.now() - reportedAt));
    for (const o of res.changed) await this.publishOrder(o);
    await this.publishOrder(entry);
    await this.sendExit(s, entry, res.list!, request, true);
  }

  /** Sends an exit once; refused because a level has passed, it becomes a market sell. */
  private async sendExit(
    s: Session,
    entry: TestnetOrderRow,
    list: TestnetOrderListRow,
    request: OcoRequest,
    prepaid: boolean,
  ): Promise<void> {
    const epoch = this.epoch!;
    try {
      const r = await this.rest.placeOrderList(s.keys, s.userId, request, { prepaid });
      await this.store.apply(epoch, {
        audit: [
          audit(
            list.id,
            'testnet_order_list.response',
            {
              httpStatus: 200,
              orderListId: r.orderListId,
              listStatusType: r.listStatusType,
              listOrderStatus: r.listOrderStatus,
            },
            'testnet_order_list',
          ),
        ],
        now: new Date(this.now()),
      });
      await this.applyList(list.id, r, 'response');
    } catch (err) {
      const e =
        err instanceof VenueError
          ? err
          : new VenueError('unknown', null, null, err instanceof Error ? err.message : String(err));
      const answered = audit(
        list.id,
        'testnet_order_list.response',
        { httpStatus: e.httpStatus, error: { kind: e.kind, code: e.code, message: e.venueMessage } },
        'testnet_order_list',
      );
      if (e.kind === 'clock' && prepaid) {
        await this.store.apply(epoch, { audit: [answered], now: new Date(this.now()) });
        await this.rest.syncTime().catch(() => undefined);
        await this.sendExit(s, entry, list, request, false);
        return;
      }
      const legs = await this.store.legsOf(list.id);
      const to = e.notProcessed ? ('rejected' as const) : ('unknown' as const);
      const r = await this.store.apply(epoch, {
        list: { id: list.id, patch: { status: to, venue_error: e.text } },
        orders: legs.map((l) => ({ id: l.id, patch: { status: to, venue_error: e.text } })),
        audit: [answered, ...legs.map((l) => stateAudit(l.id, l.status, to, 'response', '0'))],
        now: new Date(this.now()),
      });
      for (const o of r.changed) await this.publishOrder(o);
      if (to === 'unknown') {
        // No answer: the venue may have it. Never sent again blindly; its halves are asked about by id.
        for (const l of legs) this.later(s.userId, l.id, 1_000);
        return;
      }
      if (levelPassed(e)) await this.placeMarketExit(s, entry, request.quantity, e.text);
      else await this.noExit(entry, 'refused', e.text);
    }
  }

  /** An exit the venue refused because a level had passed: the same quantity, sold at market. */
  private async placeMarketExit(
    s: Session,
    entry: TestnetOrderRow,
    quantity: string,
    why: string,
  ): Promise<void> {
    const epoch = this.epoch!;
    const id = exitIds(entry.id).market;
    if (await this.store.order(id)) return;
    try {
      await this.budget.acquire({ weight: WEIGHT.order, account: entry.user_id, order: true });
    } catch (err) {
      if (!(err instanceof BudgetExceeded)) throw err;
      await this.noExit(entry, 'refused', 'The test network’s request limits were reached.');
      return;
    }
    const request: OrderRequest = {
      symbol: entry.symbol,
      side: 'SELL',
      type: 'MARKET',
      quantity,
      newClientOrderId: id,
      newOrderRespType: 'FULL',
    };
    const sentAt = this.now();
    const res = await this.store.apply(epoch, {
      insert: [
        {
          id,
          user_id: entry.user_id,
          key_id: s.keyId,
          client_order_id: id,
          symbol: entry.symbol,
          side: 'sell',
          type: 'market',
          quantity,
          limit_price: null,
          status: 'new',
          source: 'auto',
          setup_id: entry.setup_id,
          decision_id: entry.decision_id,
          role: 'exit_market',
        },
      ],
      order: { id, patch: { status: 'sending', sent_at: new Date(sentAt) } },
      audit: [
        audit(id, 'testnet_order.requested', {
          source: 'auto',
          role: 'exit_market',
          entryOrderId: entry.id,
          why,
        }),
        audit(id, 'testnet_order.sent', { request: { method: 'POST', path: '/api/v3/order', ...request } }),
        stateAudit(id, 'new', 'sending', 'placing', '0'),
      ],
      now: new Date(sentAt),
    });
    const row = res.order ?? res.inserted[0]!;
    await this.publishOrder(row);
    await this.publishOrder(entry);
    await this.send(s, row, request, sentAt, true);
  }

  /** Records why an automatic buy has no exit (and that it will not get one), and tells the user. */
  private async noExit(entry: TestnetOrderRow, reason: TestnetNoExitReason, detail?: string): Promise<void> {
    const r = await this.store.apply(this.epoch!, {
      order: { id: entry.id, patch: { exit_note: reason } },
      audit: [audit(entry.id, 'testnet_order.no_exit', { reason, ...(detail ? { detail } : {}) })],
      now: new Date(this.now()),
    });
    if (r.order) await this.publishOrder(r.order);
  }

  /** A live automatic buy will get no exit (the stop button, the kill switch), even if it fills. */
  private async markNoExit(entry: TestnetOrderRow, reason: TestnetNoExitReason): Promise<void> {
    if (!entry.exit_note) await this.noExit(entry, reason);
  }

  /** Applies the venue's answer for an order list: its halves first, then the list's own state. */
  private async applyList(
    listId: string,
    r: OrderList,
    cause: 'response' | 'reconcile' | 'stream',
  ): Promise<void> {
    const legs = await this.store.legsOf(listId);
    for (const report of r.orderReports ?? []) {
      // A cancel's answer names the half by `origClientOrderId`; the venue's order id also identifies it.
      const leg =
        legs.find((l) => l.id === (report.origClientOrderId ?? report.clientOrderId)) ??
        legs.find((l) => l.venue_order_id !== null && l.venue_order_id === String(report.orderId));
      if (!leg) continue;
      await this.applyReport(
        leg,
        {
          venueStatus: report.status,
          executedQuantity: report.executedQty ?? '0',
          cumulativeQuote: report.cummulativeQuoteQty ?? '0',
          venueOrderId: String(report.orderId),
          at: report.transactTime ?? r.transactionTime ?? this.now(),
        },
        [],
        cause,
        [
          audit(leg.id, 'testnet_order.event', {
            venueStatus: report.status,
            executedQuantity: report.executedQty ?? null,
            orderListId: r.orderListId,
          }),
        ],
        false,
      );
    }
    await this.syncList(listId, { venueOrderListId: String(r.orderListId), listStatus: r.listOrderStatus });
  }

  /**
   * An exit's state from its halves (and what the venue said of the list): stored and told when it
   * changed. Then: a cancel asked for while it was unknown goes out; one the venue never had is sent
   * again; one that sold clears any "no exit" note.
   */
  private async syncList(
    listId: string,
    venue?: { venueOrderListId?: string; listStatus?: string },
  ): Promise<void> {
    const list = await this.store.list(listId);
    if (!list || this.epoch === null) return;
    const legs = await this.store.legsOf(listId);
    const next = exitStateOf(legs, list.status);
    const patch: Updateable<TestnetOrderListsTable> = {};
    if (next.status !== list.status) patch.status = next.status;
    if (next.soldBy && next.soldBy !== list.sold_by) patch.sold_by = next.soldBy;
    if (venue?.venueOrderListId && venue.venueOrderListId !== list.venue_order_list_id)
      patch.venue_order_list_id = venue.venueOrderListId;
    if (venue?.listStatus && venue.listStatus !== list.list_status) patch.list_status = venue.listStatus;
    if (!Object.keys(patch).length) return;
    const r = await this.store.apply(this.epoch, {
      list: { id: listId, patch },
      audit: patch.status
        ? [
            audit(
              listId,
              'testnet_order_list.state',
              { from: list.status, to: patch.status, soldBy: next.soldBy },
              'testnet_order_list',
            ),
          ]
        : [],
      now: new Date(this.now()),
    });
    let entry = (await this.store.order(list.entry_order_id)) ?? null;
    if (entry && next.status === 'done' && entry.exit_note) {
      const cleared = await this.store.apply(this.epoch, {
        order: { id: entry.id, patch: { exit_note: null } },
        audit: [audit(entry.id, 'testnet_order.exit_sold', { soldBy: next.soldBy })],
        now: new Date(this.now()),
      });
      entry = cleared.order ?? entry;
    }
    if (entry) await this.publishOrder(entry);
    const after = r.list;
    if (!after) return;
    const s = this.sessions.get(after.user_id);
    if (after.status === 'open' && after.cancel_requested_at && s)
      await this.sendCancelList(s, after.id, 'cancel');
    if (after.status === 'not_placed' && entry)
      void this.enqueue(entry.user_id, () => this.placeExit(entry.id, null));
  }

  private async onList(s: Session, l: ListStatus): Promise<void> {
    if (!UUID.test(l.C)) return;
    const list = await this.store.list(l.C);
    if (!list || list.user_id !== s.userId) return;
    await this.store.apply(this.epoch!, {
      audit: [
        audit(
          list.id,
          'testnet_order_list.event',
          {
            listStatusType: l.l,
            listOrderStatus: l.L,
            orderListId: l.g,
            ...(l.r && l.r !== 'NONE' ? { rejectReason: l.r } : {}),
          },
          'testnet_order_list',
        ),
      ],
      now: new Date(this.now()),
    });
    await this.syncList(list.id, { venueOrderListId: String(l.g), listStatus: l.L });
  }

  /** Cancels an automatic buy's exit, both halves at once, and records why the trade has none. */
  private async cancelExit(listId: string, why: TestnetNoExitReason): Promise<void> {
    const list = await this.store.list(listId);
    if (!list || this.epoch === null) return;
    const entry = await this.store.order(list.entry_order_id);
    if (entry) await this.markNoExit(entry, why);
    if (!['new', 'sending', 'unknown', 'open'].includes(list.status)) return;
    const now = new Date(this.now());
    if (!list.cancel_requested_at)
      await this.store.apply(this.epoch, {
        list: { id: listId, patch: { cancel_requested_at: now } },
        audit: [
          audit(
            listId,
            'testnet_order_list.cancel_pending',
            { status: list.status, cause: why },
            'testnet_order_list',
          ),
        ],
        now,
      });
    const s = this.sessions.get(list.user_id);
    if (s && list.status === 'open') await this.sendCancelList(s, listId, why);
  }

  private async sendCancelList(s: Session, listId: string, cause: string): Promise<void> {
    const list = await this.store.list(listId);
    if (!list || this.epoch === null) return;
    await this.store.apply(this.epoch, {
      audit: [
        audit(
          listId,
          'testnet_order_list.cancel_sent',
          {
            request: {
              method: 'DELETE',
              path: '/api/v3/orderList',
              symbol: list.symbol,
              listClientOrderId: listId,
            },
            cause,
          },
          'testnet_order_list',
        ),
      ],
      now: new Date(this.now()),
    });
    try {
      const r = await this.rest.cancelOrderList(s.keys, s.userId, list.symbol, listId);
      await this.applyList(listId, r, 'response');
    } catch (err) {
      const e = err instanceof VenueError ? err : new VenueError('unknown', null, null, String(err));
      await this.store.apply(this.epoch, {
        audit: [
          audit(
            listId,
            'testnet_order_list.response',
            { httpStatus: e.httpStatus, error: { kind: e.kind, code: e.code, message: e.venueMessage } },
            'testnet_order_list',
          ),
        ],
        now: new Date(this.now()),
      });
      // Not open any more (a half sold), or no answer: ask the venue about each half.
      for (const leg of await this.store.legsOf(listId)) await this.reconcileOrder(s, leg);
      await this.syncList(listId);
    }
  }

  /**
   * The stop button: decisions still waiting are not sent, live automatic buys are cancelled, exits
   * go, and no trade of the user's gets an exit afterwards. What was bought stays in the balance.
   */
  private async stopAuto(userId: string): Promise<void> {
    for (const p of await this.store.pendingDecisions(userId))
      await this.notSent(p.decision, 'switched_off', null);
    for (const row of await this.store.liveAutoEntries(userId)) {
      await this.markNoExit(row, 'stopped');
      await this.cancel(row.id, 'stopped');
    }
    for (const list of await this.store.liveLists(userId)) await this.cancelExit(list.id, 'stopped');
    for (const entry of await this.store.entriesWithoutExit(userId)) await this.noExit(entry, 'stopped');
    await this.store.apply(this.epoch!, {
      audit: [audit(userId, 'testnet_auto.stopped', { userId }, 'testnet')],
      now: new Date(this.now()),
    });
  }

  // ----- the day's loss -----

  private async dayLoss(userId: string): Promise<string> {
    const assets = new Map([...this.pairs.values()].map((p) => [p.symbol, { base: p.base, quote: p.quote }]));
    return testnetDayLoss(this.o.db, userId, this.now(), assets);
  }

  // ----- telling the user and the api -----

  private async publish(userId: string, type: string, data: unknown): Promise<void> {
    await this.o.redis.xadd(
      PRACTICE_EVENTS_STREAM,
      'MAXLEN',
      '~',
      '100000',
      '*',
      'type',
      type,
      'user',
      userId,
      'data',
      JSON.stringify(data),
    );
  }

  private async publishOrder(row: TestnetOrderRow): Promise<void> {
    const list =
      row.source === 'auto' && row.role === 'entry' ? ((await this.store.listOf(row.id)) ?? null) : null;
    await this.publish(row.user_id, 'testnet.order', { order: testnetOrderFromRow(row, list) });
  }

  private async publishAccount(userId: string): Promise<void> {
    const [row, openOrders, dayLoss] = await Promise.all([
      this.store.account(userId),
      this.store.openCount(userId),
      this.dayLoss(userId),
    ]);
    await this.publish(userId, 'testnet.account', {
      account: testnetAccountFromRow(row, { dayLoss, openOrders }),
    });
  }

  private connectionOf(userId: string): TestnetUserConnection {
    const s = this.sessions.get(userId);
    return s
      ? { state: s.state, since: s.since, lastError: s.lastError, reconciledAt: s.reconciledAt }
      : { state: 'disconnected', since: null, lastError: null, reconciledAt: null };
  }

  private async publishStatus(
    userId: string,
    reset: { at: number; orderIds: string[] } | null = null,
  ): Promise<void> {
    const connection = this.connectionOf(userId);
    await this.o.redis
      .set(testnetUserKey(userId), JSON.stringify(connection), 'EX', 3600)
      .catch(() => undefined);
    const row = await this.store.key(userId).catch(() => undefined);
    await this.publish(userId, 'testnet.status', {
      key: row ? testnetKeyFromRow(row) : null,
      connection,
      reset,
    }).catch(() => undefined);
  }

  private async writeStatus(): Promise<void> {
    if (!this.active) return;
    const status: TestnetVenueStatus = {
      state: !this.venueReady
        ? this.sessions.size
          ? 'connecting'
          : 'disconnected'
        : this.market?.connected
          ? 'connected'
          : 'disconnected',
      site: this.o.endpoints.site,
      standIn: isStandIn(this.o.endpoints.rest),
      pairs: [...this.pairs.keys()],
      weightUsed: this.budget.weightUsed(),
      weightLimit: this.budget.current.weightPerMinute,
      lastError: this.lastError ?? this.market?.lastError ?? null,
      at: this.now(),
    };
    await this.o.redis.set(TESTNET_STATUS_KEY, JSON.stringify(status), 'EX', 60).catch(() => undefined);
    for (const s of this.sessions.values())
      await this.o.redis
        .set(testnetUserKey(s.userId), JSON.stringify(this.connectionOf(s.userId)), 'EX', 3600)
        .catch(() => undefined);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Why an order is cancelled: the user, the kill switch, its setup ending, or the stop button (ADR 028). */
type CancelCause = 'cancel' | 'kill_switch' | 'setup_ended' | 'stopped';

function stateOf(row: TestnetOrderRow): OrderState {
  return {
    status: row.status,
    executedQuantity: dec(row.executed_quantity).toString(),
    cumulativeQuote: dec(row.cumulative_quote).toString(),
    venueStatus: row.venue_status,
    venueOrderId: row.venue_order_id,
    venueUpdatedAt: row.venue_updated_at?.getTime() ?? null,
  };
}

function audit(
  targetId: string,
  action: string,
  details: Record<string, unknown>,
  targetType: DeskAudit['targetType'] = 'testnet_order',
): DeskAudit {
  return { action, targetType, targetId, details };
}

function stateAudit(
  orderId: string,
  from: string,
  to: string,
  cause: string,
  executedQuantity: string,
  venueStatus?: string,
): DeskAudit {
  return audit(orderId, 'testnet_order.state', {
    from,
    to,
    cause,
    executedQuantity,
    ...(venueStatus ? { venueStatus } : {}),
  });
}

function toFields(list: string[]): Record<string, string> {
  const f: Record<string, string> = {};
  for (let i = 0; i + 1 < list.length; i += 2) f[list[i]!] = list[i + 1]!;
  return f;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
