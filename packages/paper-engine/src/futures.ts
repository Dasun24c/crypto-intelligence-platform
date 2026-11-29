import { type FillFlag, MAX_LEVERAGE, MAX_OPEN_PRACTICE_ORDERS, type RefusalReason } from '@cip/contracts';
import { dec, type Decimal, liquidationPrice } from '@cip/domain';
import { bestPrice, isThin, opposite, type Part, take } from './book.js';
import { checkOrderRules, compareStreamIds } from './rules.js';
import type {
  Book,
  EngineAccount,
  EngineFill,
  EngineOrder,
  EnginePosition,
  FeeRates,
  FuturesConfig,
  Health,
  InstrumentRules,
  LedgerEntry,
  NewOrder,
  Outputs,
  Trade,
} from './types.js';

const LIVE = new Set(['new', 'pending', 'open', 'partially_filled']);

/** Futures practice accounts hold USDT, and trade only pairs quoted in it (ADR 029). */
export const FUTURES_ASSET = 'USDT';

/** Binance's base-tier USDⓈ-M fees and a 0.5 % maintenance margin, until the broker passes the settings. */
export const DEFAULT_FUTURES_CONFIG: FuturesConfig = {
  fees: { maker: '0.0002', taker: '0.0005' },
  maintenanceMarginRate: '0.005',
};

interface AccountState {
  id: string;
  venue: string;
  epoch: number;
  available: Map<string, Decimal>;
  starting: Record<string, string> | null;
}

interface PositionState {
  id: string;
  accountId: string;
  instrumentId: string;
  epoch: number;
  side: 'long' | 'short';
  quantity: Decimal;
  entry: Decimal;
  leverage: number;
  margin: Decimal;
  liquidation: Decimal;
  status: 'open' | 'closed' | 'liquidated';
  realised: Decimal;
  fees: Decimal;
  openedAt: number;
  closedAt: number | null;
}

/** Collects what one input changed; each order and position once, as it ends up. */
class Changes {
  readonly orders = new Map<string, EngineOrder>();
  readonly fills: EngineFill[] = [];
  readonly ledger: LedgerEntry[] = [];
  readonly positions = new Map<string, EnginePosition>();
  touch(order: EngineOrder): void {
    this.orders.set(order.id, order);
  }
  outputs(): Outputs {
    const positions = [...this.positions.values()];
    return {
      orders: [...this.orders.values()].map((o) => ({ ...o })),
      fills: this.fills,
      ledger: this.ledger,
      ...(positions.length ? { positions } : {}),
    };
  }
}

export interface FuturesBookOptions {
  rules: (instrumentId: string) => InstrumentRules | undefined;
  config: () => FuturesConfig;
  fillId: (orderId: string, n: number) => string;
  nameId: (name: string) => string;
  /** The engine's shared arrival counter: the next number, and one seen in loaded orders. */
  nextSeq: () => number;
  seenSeq: (seq: number) => void;
  maxOpenOrders?: number;
}

const keyOf = (accountId: string, instrumentId: string) => `${accountId}|${instrumentId}`;
const openingSide = (side: 'long' | 'short') => (side === 'long' ? 'buy' : 'sell');
const closingSide = (side: 'long' | 'short') => (side === 'long' ? 'sell' : 'buy');
const smaller = (a: Decimal, b: Decimal) => (a.lt(b) ? a : b);
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** What an opening order holds per unit of its value: the margin (1/leverage) and the higher fee. */
export function marginRate(leverage: number, fees: FeeRates): Decimal {
  const maker = dec(fees.maker);
  const taker = dec(fees.taker);
  return dec(1)
    .div(leverage)
    .plus(maker.gt(taker) ? maker : taker);
}

/**
 * The simulated futures accounts (ADR 029): positions on isolated margin, one per account and pair,
 * long or short, with 1×–5× leverage. `PaperEngine` hands it every call for a futures account, so
 * the broker, the auto-trader and replays still see one deterministic engine. It fills with ADR 021's
 * model for both sides and books margin, results and fees in the same ledger as spot. It liquidates
 * a position whose liquidation price a trade reaches, and no close ever takes back more than its
 * margin. It does no I/O.
 */
export class FuturesBook {
  private readonly accounts = new Map<string, AccountState>();
  private readonly live = new Map<string, EngineOrder>();
  /** Open positions, by account and pair. */
  private readonly positions = new Map<string, PositionState>();

  constructor(private readonly opts: FuturesBookOptions) {}

  loadAccount(a: EngineAccount): void {
    this.accounts.set(a.id, {
      id: a.id,
      venue: a.venue,
      epoch: a.epoch,
      available: new Map(Object.entries(a.available).map(([asset, v]) => [asset, dec(v)])),
      starting: a.starting ? { ...a.starting } : null,
    });
  }

  loadOrder(o: EngineOrder): void {
    if (!LIVE.has(o.status)) return;
    this.live.set(o.id, { ...o });
    this.opts.seenSeq(o.seq);
  }

  loadPositions(positions: readonly EnginePosition[]): void {
    for (const p of positions) {
      if (p.status !== 'open') continue;
      this.positions.set(keyOf(p.accountId, p.instrumentId), {
        id: p.id,
        accountId: p.accountId,
        instrumentId: p.instrumentId,
        epoch: p.epoch,
        side: p.side,
        quantity: dec(p.quantity),
        entry: dec(p.entryPrice),
        leverage: p.leverage,
        margin: dec(p.margin),
        liquidation: dec(p.liquidationPrice),
        status: 'open',
        realised: dec(p.realised),
        fees: dec(p.fees),
        openedAt: p.openedAt,
        closedAt: null,
      });
    }
  }

  hasAccount(id: string): boolean {
    return this.accounts.has(id);
  }

  account(id: string): EngineAccount {
    const a = this.mustAccount(id);
    return {
      id: a.id,
      kind: 'futures',
      venue: a.venue,
      epoch: a.epoch,
      available: Object.fromEntries([...a.available].map(([asset, v]) => [asset, v.toString()])),
      ...(a.starting ? { starting: { ...a.starting } } : {}),
    };
  }

  isLive(orderId: string): boolean {
    return this.live.has(orderId);
  }

  liveOrders(): EngineOrder[] {
    return this.sortedLive().map((o) => ({ ...o }));
  }

  /** A trade may need the book: a position could be liquidated, or a stop trigger. */
  needsBook(instrumentId: string): boolean {
    for (const p of this.positions.values()) if (p.instrumentId === instrumentId) return true;
    for (const o of this.live.values())
      if (o.instrumentId === instrumentId && o.type === 'stop' && o.status === 'open') return true;
    return false;
  }

  /** The account's open position on the pair. */
  position(accountId: string, instrumentId: string): EnginePosition | undefined {
    const p = this.positions.get(keyOf(accountId, instrumentId));
    return p ? this.view(p) : undefined;
  }

  openPositions(): EnginePosition[] {
    return this.sortedPositions().map((p) => this.view(p));
  }

  /** Takes up an order the api accepted (or the auto-trader made): it opens, adds to or reduces a position. */
  place(o: NewOrder, ctx: { now: number; health: Health; book: Book | null; lastTrade: string }): Outputs {
    const ch = new Changes();
    const account = this.mustAccount(o.accountId);
    const reduceOnly = o.reduceOnly === true;
    const order: EngineOrder = {
      id: o.id,
      accountId: o.accountId,
      instrumentId: o.instrumentId,
      side: o.side,
      type: o.type,
      quantity: o.quantity,
      limitPrice: o.limitPrice,
      stopPrice: null,
      status: 'new',
      filled: '0',
      filledValue: '0',
      reserved: '0',
      parentId: null,
      ocoGroup: null,
      acceptedAfterTrade: ctx.lastTrade,
      seq: this.opts.nextSeq(),
      refusalReason: null,
      underlyingClosed: o.underlyingClosed,
      fillCount: 0,
      reduceOnly,
      leverage: reduceOnly ? null : (o.leverage ?? null),
    };
    const legs: EngineOrder[] = [];
    if (!reduceOnly && o.stop)
      legs.push(
        this.leg(order, o.stop.id, 'stop', { stopPrice: o.stop.price, limitPrice: null }, o.ocoGroup),
      );
    if (!reduceOnly && o.target)
      legs.push(
        this.leg(order, o.target.id, 'target', { stopPrice: null, limitPrice: o.target.price }, o.ocoGroup),
      );
    const refuse = (reason: RefusalReason): Outputs => {
      for (const x of [order, ...legs]) {
        x.status = 'refused';
        x.refusalReason = reason;
        ch.touch(x);
      }
      return ch.outputs();
    };

    const rules = this.opts.rules(o.instrumentId);
    if (!rules || rules.venue !== account.venue || rules.quote !== FUTURES_ASSET)
      return refuse('not_practice_pair');
    if (ctx.health !== 'ok') return refuse(ctx.health);
    const open = [...this.live.values()].filter((x) => x.accountId === o.accountId).length;
    if (open + 1 + legs.length > (this.opts.maxOpenOrders ?? MAX_OPEN_PRACTICE_ORDERS))
      return refuse('too_many_open_orders');
    const position = this.positions.get(keyOf(o.accountId, o.instrumentId));
    const leverage = order.leverage ?? 0;
    if (reduceOnly) {
      if (!position) return refuse('no_position');
      if (o.side !== closingSide(position.side)) return refuse('side');
    } else {
      if (!Number.isInteger(leverage) || leverage < 1 || leverage > MAX_LEVERAGE) return refuse('leverage');
      if (position && openingSide(position.side) !== o.side) return refuse('side');
      if (position && position.leverage !== leverage) return refuse('leverage');
      for (const x of this.live.values()) {
        if (x.accountId !== o.accountId || x.instrumentId !== o.instrumentId || x.reduceOnly) continue;
        if (x.side !== o.side) return refuse('side');
        if (x.leverage !== leverage) return refuse('leverage');
      }
    }
    const reference = o.type === 'limit' ? o.limitPrice : bestPrice(ctx.book, o.side);
    if (reference === null) return refuse('no_market');
    const ruleBreak = checkOrderRules(rules, {
      quantity: o.quantity,
      prices: [o.limitPrice, o.stop?.price ?? null, o.target?.price ?? null],
      // A close may be worth less than the minimum: what is left of a position can always be closed.
      referencePrice: reduceOnly ? null : reference,
    });
    if (ruleBreak) return refuse(ruleBreak);
    const fees = this.opts.config().fees;
    const quantity = dec(o.quantity);
    // A close takes at most what the position holds.
    const wanted = reduceOnly ? smaller(quantity, position!.quantity) : quantity;

    if (o.type === 'market') {
      const levels = opposite(ctx.book!, o.side);
      const taken = take(levels, o.side, wanted, null);
      if (taken.filled.lte(0)) return refuse('no_market');
      if (!reduceOnly && this.available(account).lt(taken.value.times(dec(1).div(leverage).plus(fees.taker))))
        return refuse('insufficient_balance');
      ch.touch(order);
      this.liveAdd(order, legs);
      const flags = this.flags(order, isThin(levels, o.side, wanted, taken.exhausted));
      this.fillTaken(ch, account, rules, fees, order, taken.parts, flags, ctx.now, {
        book: basisBook(ctx.book!, taken.parts),
      });
      // What the book could not fill is cancelled, as on the venues.
      this.finish(ch, order, 'cancelled');
      this.settleLegs(ch, order, legs);
      return ch.outputs();
    }

    const limit = dec(o.limitPrice!);
    const levels = ctx.book ? opposite(ctx.book, o.side) : [];
    const taken = take(levels, o.side, wanted, limit);
    if (!reduceOnly) {
      // What trades at once pays its margin and taker fee; the rest holds its margin and fee at the limit.
      const rest = quantity.minus(taken.filled);
      const need = taken.value
        .times(dec(1).div(leverage).plus(fees.taker))
        .plus(rest.times(limit).times(marginRate(leverage, fees)));
      if (this.available(account).lt(need)) return refuse('insufficient_balance');
    }
    order.status = 'open';
    this.liveAdd(order, legs);
    ch.touch(order);
    if (taken.parts.length) {
      const flags = this.flags(order, isThin(levels, o.side, taken.filled, false));
      this.fillTaken(ch, account, rules, fees, order, taken.parts, flags, ctx.now, {
        book: basisBook(ctx.book!, taken.parts),
      });
    }
    if (!reduceOnly && this.live.has(order.id)) {
      const rest = this.remaining(order);
      if (rest.gt(0)) this.reserve(ch, account, rest.times(limit).times(marginRate(leverage, fees)), order);
    }
    this.settleLegs(ch, order, legs);
    return ch.outputs();
  }

  /** Cancels what is left of an order. Cancelling a stop or a target cancels its pair. */
  cancel(orderId: string): Outputs {
    const ch = new Changes();
    const order = this.live.get(orderId);
    if (!order) return ch.outputs();
    if (order.parentId && order.ocoGroup) {
      for (const leg of this.groupLegs(order.ocoGroup)) this.finish(ch, leg, 'cancelled');
      return ch.outputs();
    }
    this.finish(ch, order, 'cancelled');
    // An entry that never filled takes its stop and target with it; once it has filled, they protect the position.
    if (dec(order.filled).eq(0)) for (const leg of this.legsOf(order.id)) this.finish(ch, leg, 'cancelled');
    return ch.outputs();
  }

  /**
   * Starts the account's next period: its live orders are cancelled, its open positions end at no
   * result (their margin comes back), and its balance starts again at `starting`.
   */
  reset(accountId: string, starting: Readonly<Record<string, string>>, at: number): Outputs {
    const ch = new Changes();
    const account = this.mustAccount(accountId);
    for (const o of this.sortedLive()) if (o.accountId === accountId) this.finish(ch, o, 'cancelled');
    for (const p of this.sortedPositions()) {
      if (p.accountId !== accountId) continue;
      this.credit(ch, account, FUTURES_ASSET, p.margin, 'margin', null, null);
      p.margin = dec(0);
      p.quantity = dec(0);
      p.status = 'closed';
      p.closedAt = at;
      this.positions.delete(keyOf(p.accountId, p.instrumentId));
      ch.positions.set(p.id, this.view(p));
    }
    account.epoch += 1;
    account.available = new Map();
    account.starting = { ...starting };
    for (const [asset, amount] of Object.entries(starting)) {
      account.available.set(asset, dec(amount));
      ch.ledger.push(this.entry(account, asset, dec(amount), 'start', null, null));
    }
    return ch.outputs();
  }

  /** Applies one live trade: liquidations first, then resting limits and targets, then stops. */
  trade(t: Trade, ctx: { health: Health; book: Book | null }): Outputs {
    const ch = new Changes();
    if (ctx.health !== 'ok') return ch.outputs();
    const price = dec(t.price);
    const basis = {
      trade: { id: t.id, streamId: t.streamId, ts: t.ts, price: t.price, quantity: t.quantity },
    };
    // A position past its liquidation price closes before anything else on the pair can fill.
    for (const p of this.sortedPositions()) {
      if (p.instrumentId !== t.instrumentId) continue;
      if (p.side === 'long' ? price.lte(p.liquidation) : price.gte(p.liquidation))
        this.liquidate(ch, p, t, ctx.book, basis);
    }
    const candidates = [...this.live.values()].filter(
      (o) =>
        o.instrumentId === t.instrumentId &&
        (o.status === 'open' || o.status === 'partially_filled') &&
        compareStreamIds(t.streamId, o.acceptedAfterTrade) > 0,
    );
    if (!candidates.length) return ch.outputs();
    const fees = this.opts.config().fees;
    const resting = (o: EngineOrder) => o.type === 'limit' || o.type === 'target';
    // Resting buys fill when a trade prints below their limit, sells above it; each side takes at
    // most the traded quantity, best price first, then time.
    const buys = candidates
      .filter((o) => o.side === 'buy' && resting(o) && price.lt(o.limitPrice!))
      .sort((a, b) => dec(b.limitPrice!).cmp(a.limitPrice!) || a.seq - b.seq);
    const sells = candidates
      .filter((o) => o.side === 'sell' && resting(o) && price.gt(o.limitPrice!))
      .sort((a, b) => dec(a.limitPrice!).cmp(b.limitPrice!) || a.seq - b.seq);
    for (const orders of [buys, sells]) {
      let left = dec(t.quantity);
      for (const order of orders) {
        if (left.lte(0)) break;
        if (!this.live.has(order.id)) continue;
        const q = smaller(this.fillable(order), left);
        if (q.lte(0)) continue;
        left = left.minus(q);
        this.fill(
          ch,
          this.mustAccount(order.accountId),
          this.mustRules(order.instrumentId),
          fees,
          order,
          { price: order.limitPrice!, quantity: q.toString() },
          'maker',
          this.flags(order, false),
          t.ts,
          basis,
        );
      }
    }
    // Stops at or through the trade price walk the book: a sell stop at or below it, a buy stop at or above it.
    const stops = candidates
      .filter(
        (o) => o.type === 'stop' && (o.side === 'sell' ? price.lte(o.stopPrice!) : price.gte(o.stopPrice!)),
      )
      .sort((a, b) => a.seq - b.seq);
    for (const stop of stops) {
      if (!ctx.book || !this.live.has(stop.id)) continue;
      const quantity = this.fillable(stop);
      if (quantity.lte(0)) continue;
      const levels = opposite(ctx.book, stop.side);
      const taken = take(levels, stop.side, quantity, null);
      if (taken.filled.lte(0)) continue;
      const flags = this.flags(stop, isThin(levels, stop.side, quantity, taken.exhausted));
      this.fillTaken(
        ch,
        this.mustAccount(stop.accountId),
        this.mustRules(stop.instrumentId),
        fees,
        stop,
        taken.parts,
        flags,
        t.ts,
        { ...basis, book: basisBook(ctx.book, taken.parts) },
      );
      this.finish(ch, stop, 'cancelled');
    }
    return ch.outputs();
  }

  // ----- internals -----

  /**
   * Closes a position whose liquidation price a trade reached: its reduce-only orders are cancelled,
   * and an engine-made market order closes all of it against the book (at the trade's price for what
   * the book cannot fill, or with no book), paying the taker fee. The account gets back what is left
   * of its margin, never less than zero.
   */
  private liquidate(
    ch: Changes,
    p: PositionState,
    t: Trade,
    book: Book | null,
    basis: Record<string, unknown>,
  ): void {
    for (const o of this.sortedLive())
      if (o.accountId === p.accountId && o.instrumentId === p.instrumentId && o.reduceOnly)
        this.finish(ch, o, 'cancelled');
    const side = closingSide(p.side);
    const order: EngineOrder = {
      id: this.opts.nameId(`futures-liquidation:${p.id}`),
      accountId: p.accountId,
      instrumentId: p.instrumentId,
      side,
      type: 'market',
      quantity: p.quantity.toString(),
      limitPrice: null,
      stopPrice: null,
      status: 'open',
      filled: '0',
      filledValue: '0',
      reserved: '0',
      parentId: null,
      ocoGroup: null,
      acceptedAfterTrade: t.streamId,
      seq: this.opts.nextSeq(),
      refusalReason: null,
      underlyingClosed: false,
      fillCount: 0,
      reduceOnly: true,
      leverage: null,
      liquidation: true,
    };
    this.live.set(order.id, order);
    ch.touch(order);
    const levels = book ? opposite(book, side) : [];
    const taken = take(levels, side, p.quantity, null);
    const parts: Part[] = [...taken.parts];
    const rest = p.quantity.minus(taken.filled);
    if (rest.gt(0)) parts.push({ price: dec(t.price).toString(), quantity: rest.toString() });
    const flags = this.flags(order, taken.exhausted);
    this.fillTaken(
      ch,
      this.mustAccount(p.accountId),
      this.mustRules(p.instrumentId),
      this.opts.config().fees,
      order,
      parts,
      flags,
      t.ts,
      { ...basis, ...(book ? { book: basisBook(book, taken.parts) } : {}) },
    );
    this.finish(ch, order, this.remaining(order).lte(0) ? 'filled' : 'cancelled');
  }

  private leg(
    parent: EngineOrder,
    id: string,
    type: 'stop' | 'target',
    prices: { stopPrice: string | null; limitPrice: string | null },
    ocoGroup: string | null,
  ): EngineOrder {
    return {
      ...parent,
      id,
      side: parent.side === 'buy' ? 'sell' : 'buy',
      type,
      quantity: '0',
      limitPrice: prices.limitPrice,
      stopPrice: prices.stopPrice,
      status: 'pending',
      parentId: parent.id,
      ocoGroup,
      seq: this.opts.nextSeq(),
      reduceOnly: true,
      leverage: null,
    };
  }

  private mustAccount(id: string): AccountState {
    const a = this.accounts.get(id);
    if (!a) throw new Error(`futures account ${id} is not loaded`);
    return a;
  }

  private mustRules(instrumentId: string): InstrumentRules {
    const r = this.opts.rules(instrumentId);
    if (!r) throw new Error(`no order rules for instrument ${instrumentId}`);
    return r;
  }

  private available(account: AccountState): Decimal {
    return account.available.get(FUTURES_ASSET) ?? dec(0);
  }

  private remaining(order: EngineOrder): Decimal {
    return dec(order.quantity).minus(order.filled);
  }

  /** What an order can still fill: a reduce-only order at most what its position holds. */
  private fillable(order: EngineOrder): Decimal {
    const rest = this.remaining(order);
    if (!order.reduceOnly) return rest;
    const p = this.positions.get(keyOf(order.accountId, order.instrumentId));
    return p ? smaller(rest, p.quantity) : dec(0);
  }

  private sortedLive(): EngineOrder[] {
    return [...this.live.values()].sort((a, b) => a.seq - b.seq);
  }

  private sortedPositions(): PositionState[] {
    return [...this.positions.values()].sort((a, b) => cmp(a.id, b.id));
  }

  private liveAdd(order: EngineOrder, legs: readonly EngineOrder[]): void {
    this.live.set(order.id, order);
    for (const leg of legs) this.live.set(leg.id, leg);
  }

  /** An entry's live stop and target. */
  private legsOf(parentId: string): EngineOrder[] {
    return [...this.live.values()].filter((o) => o.parentId === parentId).sort((a, b) => a.seq - b.seq);
  }

  /** A pair's live legs. */
  private groupLegs(group: string): EngineOrder[] {
    return [...this.live.values()]
      .filter((o) => o.ocoGroup === group && o.parentId)
      .sort((a, b) => a.seq - b.seq);
  }

  private flags(order: EngineOrder, thin: boolean): FillFlag[] {
    const flags: FillFlag[] = [];
    if (thin) flags.push('thin_book');
    if (order.underlyingClosed) flags.push('underlying_closed');
    if (order.liquidation) flags.push('liquidation');
    return flags;
  }

  private entry(
    account: AccountState,
    asset: string,
    amount: Decimal,
    reason: LedgerEntry['reason'],
    orderId: string | null,
    fillId: string | null,
  ): LedgerEntry {
    return {
      accountId: account.id,
      epoch: account.epoch,
      asset,
      amount: amount.toString(),
      reason,
      orderId,
      fillId,
    };
  }

  private credit(
    ch: Changes,
    account: AccountState,
    asset: string,
    amount: Decimal,
    reason: LedgerEntry['reason'],
    orderId: string | null,
    fillId: string | null,
  ): void {
    if (amount.eq(0)) return;
    account.available.set(asset, (account.available.get(asset) ?? dec(0)).plus(amount));
    ch.ledger.push(this.entry(account, asset, amount, reason, orderId, fillId));
  }

  private reserve(ch: Changes, account: AccountState, amount: Decimal, order: EngineOrder): void {
    order.reserved = dec(order.reserved).plus(amount).toString();
    this.credit(ch, account, FUTURES_ASSET, amount.neg(), 'reserve', order.id, null);
    ch.touch(order);
  }

  /** Releases up to `amount` of what `order` holds back to the available balance. */
  private release(ch: Changes, account: AccountState, amount: Decimal, order: EngineOrder): void {
    const r = amount.gt(order.reserved) ? dec(order.reserved) : amount;
    order.reserved = dec(order.reserved).minus(r).toString();
    this.credit(ch, account, FUTURES_ASSET, r, 'release', order.id, null);
    ch.touch(order);
  }

  /** Book parts (a market order, a limit that trades at once, a triggered stop, a liquidation) as taker fills. */
  private fillTaken(
    ch: Changes,
    account: AccountState,
    rules: InstrumentRules,
    fees: FeeRates,
    order: EngineOrder,
    parts: readonly Part[],
    flags: FillFlag[],
    at: number,
    basis: Record<string, unknown>,
  ): void {
    for (const part of parts) {
      if (!this.live.has(order.id)) break;
      this.fill(ch, account, rules, fees, order, part, 'taker', flags, at, basis);
    }
  }

  /**
   * One fill. An opening fill takes its margin and fee and grows the position (a new one at its first
   * fill); a reducing fill gives back its share of the margin with its result, less its fee, and never
   * less than zero. A position that closes takes its other reduce-only orders with it.
   */
  private fill(
    ch: Changes,
    account: AccountState,
    rules: InstrumentRules,
    fees: FeeRates,
    order: EngineOrder,
    part: Part,
    liquidity: 'maker' | 'taker',
    flags: FillFlag[],
    at: number,
    basis: Record<string, unknown>,
  ): void {
    const key = keyOf(order.accountId, order.instrumentId);
    let position = this.positions.get(key);
    let q = dec(part.quantity);
    if (order.reduceOnly) {
      q = position ? smaller(q, position.quantity) : dec(0);
      if (q.lte(0)) {
        this.finish(ch, order, 'cancelled');
        return;
      }
    }
    const price = dec(part.price);
    const value = q.times(price);
    const fee = value.times(liquidity === 'maker' ? fees.maker : fees.taker);
    order.fillCount += 1;
    const id = this.opts.fillId(order.id, order.fillCount);
    order.filled = dec(order.filled).plus(q).toString();
    order.filledValue = dec(order.filledValue).plus(value).toString();
    const asset = rules.quote;

    if (!order.reduceOnly) {
      const leverage = order.leverage!;
      if (order.type === 'limit')
        this.release(ch, account, q.times(order.limitPrice!).times(marginRate(leverage, fees)), order);
      const margin = value.div(leverage);
      this.credit(ch, account, asset, margin.neg(), 'margin', order.id, id);
      this.credit(ch, account, asset, fee.neg(), 'fee', order.id, id);
      if (!position) {
        position = {
          id: this.opts.nameId(`futures-position:${order.id}`),
          accountId: order.accountId,
          instrumentId: order.instrumentId,
          epoch: account.epoch,
          side: order.side === 'buy' ? 'long' : 'short',
          quantity: dec(0),
          entry: dec(0),
          leverage,
          margin: dec(0),
          liquidation: dec(0),
          status: 'open',
          realised: dec(0),
          fees: dec(0),
          openedAt: at,
          closedAt: null,
        };
        this.positions.set(key, position);
      }
      const quantity = position.quantity.plus(q);
      position.entry = position.entry.times(position.quantity).plus(value).div(quantity).round(12);
      position.quantity = quantity;
      position.margin = position.margin.plus(margin);
      position.fees = position.fees.plus(fee);
      position.liquidation = dec(
        liquidationPrice(
          position.side,
          position.entry.toString(),
          leverage,
          this.opts.config().maintenanceMarginRate,
        ),
      );
      ch.positions.set(position.id, this.view(position));
    } else {
      const p = position!;
      const share = q.eq(p.quantity) ? p.margin : p.margin.times(q).div(p.quantity);
      const result = (p.side === 'long' ? price.minus(p.entry) : p.entry.minus(price)).times(q);
      this.credit(ch, account, asset, share, 'margin', order.id, id);
      this.credit(ch, account, asset, result, 'realised', order.id, id);
      this.credit(ch, account, asset, fee.neg(), 'fee', order.id, id);
      // No close takes back more than its margin: a loss beyond it is credited back. The position's
      // realised result counts the credit too, so it never shows more lost than the account lost.
      const net = share.plus(result).minus(fee);
      const credit = net.lt(0) ? net.neg() : dec(0);
      if (credit.gt(0)) this.credit(ch, account, asset, credit, 'liquidation', order.id, id);
      p.quantity = p.quantity.minus(q);
      p.margin = p.margin.minus(share);
      p.realised = p.realised.plus(result).plus(credit);
      p.fees = p.fees.plus(fee);
      if (p.quantity.lte(0)) {
        p.status = order.liquidation ? 'liquidated' : 'closed';
        p.closedAt = at;
        this.positions.delete(key);
      }
      ch.positions.set(p.id, this.view(p));
    }
    ch.fills.push({
      id,
      orderId: order.id,
      accountId: account.id,
      instrumentId: order.instrumentId,
      side: order.side,
      price: price.toString(),
      quantity: q.toString(),
      fee: fee.toString(),
      feeAsset: asset,
      liquidity,
      flags,
      basis,
      at,
    });
    if (order.status === 'open' || order.status === 'new') order.status = 'partially_filled';
    ch.touch(order);

    if (!order.reduceOnly) {
      this.armLegs(ch, order);
    } else if (order.parentId && order.ocoGroup) {
      // One-cancels-other: when a stop or a target fills, even in part, the other is cancelled.
      for (const other of this.groupLegs(order.ocoGroup))
        if (other.id !== order.id) this.finish(ch, other, 'cancelled');
    }
    if (this.remaining(order).lte(0)) this.finish(ch, order, 'filled');
    // A position that closed takes the rest of its reduce-only orders with it (this one included,
    // when it asked for more than the position held).
    if (order.reduceOnly && !this.positions.has(key))
      for (const x of this.sortedLive())
        if (x.accountId === order.accountId && x.instrumentId === order.instrumentId && x.reduceOnly)
          this.finish(ch, x, 'cancelled');
  }

  /** Brings an entry's stop and target up to what the entry has filled. They hold nothing. */
  private armLegs(ch: Changes, parent: EngineOrder): void {
    const filled = dec(parent.filled);
    for (const leg of this.legsOf(parent.id)) {
      if (dec(leg.quantity).lt(filled)) {
        leg.quantity = filled.toString();
        if (leg.status === 'pending') leg.status = 'open';
        ch.touch(leg);
      }
    }
  }

  /** After an entry is taken up: one that ended without any fill takes its pending stop and target with it. */
  private settleLegs(ch: Changes, parent: EngineOrder, legs: readonly EngineOrder[]): void {
    if (!LIVE.has(parent.status) && dec(parent.filled).eq(0))
      for (const leg of legs) this.finish(ch, leg, 'cancelled');
    for (const leg of legs) ch.touch(leg);
  }

  /** Ends an order: releases what it still holds, and drops it from the live set. */
  private finish(ch: Changes, order: EngineOrder, status: 'filled' | 'cancelled'): void {
    if (!this.live.has(order.id)) return;
    if (dec(order.reserved).gt(0))
      this.release(ch, this.mustAccount(order.accountId), dec(order.reserved), order);
    order.status = status;
    this.live.delete(order.id);
    ch.touch(order);
  }

  private view(p: PositionState): EnginePosition {
    return {
      id: p.id,
      accountId: p.accountId,
      instrumentId: p.instrumentId,
      epoch: p.epoch,
      side: p.side,
      quantity: p.quantity.toString(),
      entryPrice: p.entry.toString(),
      leverage: p.leverage,
      margin: p.margin.toString(),
      liquidationPrice: p.liquidation.toString(),
      status: p.status,
      realised: p.realised.toString(),
      fees: p.fees.toString(),
      openedAt: p.openedAt,
      closedAt: p.closedAt,
    };
  }
}

function basisBook(book: Book, parts: readonly Part[]): Record<string, unknown> {
  return { ts: book.ts, levels: parts.map((p) => [p.price, p.quantity]) };
}
