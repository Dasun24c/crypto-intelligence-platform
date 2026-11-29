import {
  type AutoDecision,
  type FeeRates,
  FUTURES_VENUES,
  type FuturesPosition,
  type Instrument,
  MAX_LEVERAGE,
  type PositionSide,
  type PositionStatus,
  type PracticeFill,
  type PracticeOrder,
  type PracticeOrderStatus,
} from '@cip/contracts';
import { dec, liquidationPrice } from '@cip/domain';
import { formatDecimal, stepDecimals } from './decimal.js';
import { floorToStep, isDecimal, ORDER_STATUS_LABEL, type Quote } from './practice.js';

/**
 * Simulated futures in the app (REQUIREMENTS §11 revision 9, ADR 029): which orders and pairs are
 * futures ones, what an order would put up and where it would be liquidated, and how positions and
 * orders are described. Practice balances only; nothing here reaches an exchange.
 */

/** A venue with a futures practice account: Binance, and the replay venue the end-to-end tests use. */
export type FuturesVenue = (typeof FUTURES_VENUES)[number];

export const isFuturesVenue = (v: string): v is FuturesVenue =>
  (FUTURES_VENUES as readonly string[]).includes(v);

/** The leverages a position may have: 1× to 5×. */
export const LEVERAGES: readonly number[] = Array.from({ length: MAX_LEVERAGE }, (_, i) => i + 1);

/** The asset a futures account holds and settles in. */
export const FUTURES_ASSET = 'USDT';

/**
 * Whether an order belongs to a futures account: an opening order carries its leverage, and a close,
 * a stop, a target or a liquidation only reduces a position. Spot orders have neither.
 */
export function isFuturesOrder(o: Pick<PracticeOrder, 'reduceOnly' | 'leverage' | 'source'>): boolean {
  // Read defensively: an order from an older server has neither field.
  return o.reduceOnly === true || (o.leverage ?? null) !== null || o.source === 'liquidation';
}

/** The pairs futures orders can trade: practice pairs quoted in USDT on a venue with a futures account. */
export function futuresPairs(instruments: readonly Instrument[]): Instrument[] {
  return instruments.filter(
    (i) => i.role === 'monitored' && i.enabled && i.quote === FUTURES_ASSET && isFuturesVenue(i.venue),
  );
}

export const SIDE_LABEL: Readonly<Record<PositionSide, string>> = { long: 'Long', short: 'Short' };

export const POSITION_STATUS_LABEL: Readonly<Record<PositionStatus, string>> = {
  open: 'Open',
  closed: 'Closed',
  liquidated: 'Liquidated',
};

/** As spot's, but an attached stop or target waits for its entry, which may be a sell. */
export const FUTURES_STATUS_LABEL: Readonly<Record<PracticeOrderStatus, string>> = {
  ...ORDER_STATUS_LABEL,
  pending: 'Waits for its entry',
};

/** What the futures ticket holds, as typed. */
export interface FuturesDraft {
  side: PositionSide;
  type: 'market' | 'limit';
  leverage: number;
  /** What the size is typed as: the margin in USDT, or the quantity of the base asset. */
  sizeBy: 'margin' | 'quantity';
  margin: string;
  quantity: string;
  limitPrice: string;
  stop: string;
  target: string;
}

export const EMPTY_FUTURES_DRAFT: FuturesDraft = {
  side: 'long',
  type: 'market',
  leverage: 1,
  sizeBy: 'margin',
  margin: '',
  quantity: '',
  limitPrice: '',
  stop: '',
  target: '',
};

/**
 * The price an order opens at: its limit, or for a market order the best price on the other side of
 * the book now (a long buys at the ask, a short sells at the bid; a large order walks further).
 */
export function futuresPrice(
  d: Pick<FuturesDraft, 'side' | 'type' | 'limitPrice'>,
  quote: Quote,
): string | null {
  if (d.type === 'limit')
    return isDecimal(d.limitPrice) && dec(d.limitPrice).gt(0) ? dec(d.limitPrice).toString() : null;
  const p = d.side === 'long' ? quote.ask : quote.bid;
  return p !== null && isDecimal(p) && dec(p).gt(0) ? p : null;
}

/** Margin × leverage ÷ price, rounded down to the pair's quantity step. */
export function quantityFromMargin(margin: string, leverage: number, price: string, qtyStep: string): string {
  return floorToStep(dec(margin).times(leverage).div(price).toString(), qtyStep);
}

const positive = (v: string) => isDecimal(v) && dec(v).gt(0);

/** The quantity the ticket would send: as typed, or from the margin at the price. Null if it can't tell. */
export function draftQuantity(d: FuturesDraft, quote: Quote, instrument: Instrument): string | null {
  if (d.sizeBy === 'quantity') return positive(d.quantity) ? dec(d.quantity).toString() : null;
  const price = futuresPrice(d, quote);
  if (!positive(d.margin) || price === null) return null;
  const q = quantityFromMargin(d.margin.trim(), d.leverage, price, instrument.qtyStep);
  return dec(q).gt(0) ? q : null;
}

/** The fee rate an order may pay to open: the taker rate at market, up to the higher rate for a limit. */
export function openingFeeRate(type: 'market' | 'limit', fees: FeeRates): string {
  if (type === 'market') return dec(fees.taker).toString();
  return (dec(fees.maker).gt(fees.taker) ? dec(fees.maker) : dec(fees.taker)).toString();
}

export interface FuturesEstimate {
  price: string;
  quantity: string;
  /** Quantity × price: the position's value. */
  value: string;
  /** Value ÷ leverage: what the position holds as margin. */
  margin: string;
  /** The fee to open it. */
  fee: string;
  feeRate: string;
  /** What leaves the available balance: the margin and the fee. */
  needed: string;
  liquidationPrice: string;
}

/** The futures settings an estimate needs (from the account). */
export interface FuturesCosts {
  fees: FeeRates;
  maintenanceMarginRate: string;
}

/** What the order would put up and where it would be liquidated, before slippage beyond the best price. */
export function estimateFutures(
  d: FuturesDraft,
  quote: Quote,
  instrument: Instrument,
  costs: FuturesCosts | undefined,
): FuturesEstimate | null {
  const price = futuresPrice(d, quote);
  const quantity = draftQuantity(d, quote, instrument);
  if (!costs || price === null || quantity === null) return null;
  const value = dec(quantity).times(price);
  const margin = value.div(d.leverage);
  const feeRate = openingFeeRate(d.type, costs.fees);
  const fee = value.times(feeRate);
  return {
    price,
    quantity,
    value: value.toString(),
    margin: margin.toString(),
    fee: fee.toString(),
    feeRate,
    needed: margin.plus(fee).toString(),
    liquidationPrice: liquidationPrice(d.side, price, d.leverage, costs.maintenanceMarginRate),
  };
}

/** True when a trade would reach the liquidation price before the stop (a long's stop at or below it). */
export function stopBeyondLiquidation(side: PositionSide, stop: string, liquidation: string): boolean {
  if (!positive(stop)) return false;
  return side === 'long' ? dec(stop).lte(liquidation) : dec(stop).gte(liquidation);
}

export interface FuturesProblem {
  field: keyof FuturesDraft;
  message: string;
}

const onStep = (value: string, step: string) => dec(step).eq(0) || dec(value).mod(step).eq(0);

/** What is wrong with an amount as typed: '' when it is empty, null when it is fine. */
export function amountProblem(value: string, label: string, step: string | null): string | null {
  const v = value.trim();
  if (v === '') return '';
  if (!isDecimal(v) || dec(v).lte(0)) return `The ${label} must be a number above zero.`;
  if (step !== null && !onStep(v, step))
    return `The ${label} must be a whole number of steps of ${dec(step).toString()}.`;
  return null;
}

/**
 * Mistakes the ticket can show before anything is sent, in the order of its fields: amounts that are
 * not positive numbers, prices and quantities off the pair's steps, a margin too small for one quantity
 * step, a stop or target on the wrong side of the entry. The server checks these again, and the
 * balance, the minimum value, the leverage and the side of an open position.
 */
export function futuresProblems(d: FuturesDraft, instrument: Instrument, quote: Quote): FuturesProblem[] {
  const problems: FuturesProblem[] = [];
  const push = (field: keyof FuturesDraft, message: string) => problems.push({ field, message });
  const limit = d.type === 'limit' ? amountProblem(d.limitPrice, 'limit price', instrument.priceTick) : null;
  const price = limit === null ? futuresPrice(d, quote) : null;
  if (d.sizeBy === 'margin') {
    const m = amountProblem(d.margin, 'margin', null);
    if (m === '') push('margin', 'Enter the margin.');
    else if (m !== null) push('margin', m);
    else if (limit === null && price === null)
      push(
        'margin',
        'There is no live price to size the order from: enter the quantity instead, or a limit price.',
      );
    else if (
      price !== null &&
      dec(quantityFromMargin(d.margin.trim(), d.leverage, price, instrument.qtyStep)).lte(0)
    )
      push(
        'margin',
        `The margin is too small: at ${d.leverage}× it does not reach one quantity step (${dec(instrument.qtyStep).toString()} ${instrument.base}).`,
      );
  } else {
    const q = amountProblem(d.quantity, 'quantity', instrument.qtyStep);
    if (q === '') push('quantity', 'Enter the quantity.');
    else if (q !== null) push('quantity', q);
  }
  if (limit === '') push('limitPrice', 'Enter the limit price.');
  else if (limit !== null) push('limitPrice', limit);
  const long = d.side === 'long';
  const stop = amountProblem(d.stop, 'stop', instrument.priceTick);
  if (stop) push('stop', stop);
  else if (stop === null && price !== null && (long ? dec(d.stop).gte(price) : dec(d.stop).lte(price)))
    push(
      'stop',
      long
        ? `For a long, the stop must be below the entry price (${price}).`
        : `For a short, the stop must be above the entry price (${price}).`,
    );
  const target = amountProblem(d.target, 'target', instrument.priceTick);
  if (target) push('target', target);
  else if (target === null && price !== null && (long ? dec(d.target).lte(price) : dec(d.target).gte(price)))
    push(
      'target',
      long
        ? `For a long, the target must be above the entry price (${price}).`
        : `For a short, the target must be below the entry price (${price}).`,
    );
  return problems;
}

/** A position's result if it closed at `price`, before fees: (price − entry) × quantity for a long. */
export function unrealisedAt(
  p: Pick<FuturesPosition, 'side' | 'entryPrice' | 'quantity'>,
  price: string,
): string {
  const move = p.side === 'long' ? dec(price).minus(p.entryPrice) : dec(p.entryPrice).minus(price);
  return move.times(p.quantity).toString();
}

/** The price an open position is valued at: the live one the page has, else the one the server sent. */
export function priceNow(p: FuturesPosition, live: ReadonlyMap<string, string>): string | null {
  return live.get(p.instrumentId) ?? p.lastPrice;
}

/** The position's result now: at the live price, else as the server valued it, else unknown. */
export function unrealisedNow(p: FuturesPosition, live: ReadonlyMap<string, string>): string | null {
  const price = priceNow(p, live);
  return price !== null ? unrealisedAt(p, price) : p.unrealisedPnl;
}

/** The open positions after an update: replaced or added, or dropped once closed or liquidated. */
export function applyPosition(open: readonly FuturesPosition[], p: FuturesPosition): FuturesPosition[] {
  const held = open.find((x) => x.id === p.id);
  const rest = open.filter((x) => x.id !== p.id);
  if (p.status !== 'open') return rest;
  // The channel sends no price: keep the one last read until the live price takes over.
  const next = p.lastPrice === null && held ? { ...p, lastPrice: held.lastPrice, unrealisedPnl: null } : p;
  return [...rest, next].sort((a, b) => a.openedAt - b.openedAt || (a.id < b.id ? -1 : 1));
}

const fmtPrice = (v: string | null, i: Instrument | undefined) =>
  v === null ? '—' : formatDecimal(v, i ? stepDecimals(i.priceTick) : 0);

/** The position an order works on: a buy opens a long or reduces a short. */
const sideOf = (o: Pick<PracticeOrder, 'side' | 'reduceOnly' | 'source'>): PositionSide =>
  o.reduceOnly || o.source === 'liquidation'
    ? o.side === 'buy'
      ? 'short'
      : 'long'
    : o.side === 'buy'
      ? 'long'
      : 'short';

/** What the order does, in a word or two: "Long", "Close short", "Stop on long", "Liquidation". */
export function futuresOrderKind(o: PracticeOrder): string {
  const side = sideOf(o);
  if (o.source === 'liquidation') return `Liquidation of ${side}`;
  if (!o.reduceOnly) return SIDE_LABEL[side];
  if (o.type === 'stop') return `Stop on ${side}`;
  if (o.type === 'target') return `Target on ${side}`;
  return `Close ${side}`;
}

/** An opening order's leverage; null for an order that only reduces (or one an older server sent). */
export const openingLeverage = (o: Pick<PracticeOrder, 'reduceOnly' | 'leverage'>): number | null =>
  !o.reduceOnly && typeof o.leverage === 'number' ? o.leverage : null;

/** "Long 0.5 BTC/USDT, 2×, limit 99.50" or "Close short 0.5 BTC/USDT, market". */
export function describeFuturesOrder(o: PracticeOrder, i: Instrument | undefined): string {
  const pair = i ? `${i.base}/${i.quote}` : 'the pair';
  const price =
    o.type === 'stop'
      ? `, stop ${fmtPrice(o.stopPrice, i)}`
      : o.limitPrice !== null
        ? `, ${o.type === 'target' ? 'target' : 'limit'} ${fmtPrice(o.limitPrice, i)}`
        : ', market';
  const leverage = openingLeverage(o);
  return `${futuresOrderKind(o)} ${formatDecimal(o.quantity)} ${pair}${leverage === null ? '' : `, ${leverage}×`}${price}`;
}

/** "Futures long filled: 0.5 BTC at 100. Simulated." for a fill, as it is announced. */
export function futuresFillText(fill: PracticeFill, order: PracticeOrder, i: Instrument | undefined): string {
  const what =
    order.source === 'liquidation'
      ? `liquidation of the ${sideOf(order)}`
      : order.reduceOnly
        ? `close of the ${sideOf(order)}`
        : sideOf(order);
  return `Futures ${what} ${order.status === 'filled' ? 'filled' : 'partly filled'}: ${formatDecimal(fill.quantity)} ${i?.base ?? ''} at ${fmtPrice(fill.price, i)}. Simulated.`;
}

const CANCEL_TEXT: Readonly<Record<string, string>> = {
  invalidated: 'The setup was invalidated before the entry filled.',
  expired_no_entry: 'The setup expired before its entry was reached.',
  expired: 'The setup expired.',
  expired_open: 'The setup expired.',
  target_reached: 'The setup reached its target before the entry filled.',
  ambiguous: 'The setup ended without a clear outcome.',
  stopped: 'You stopped automatic futures trading.',
};

/** Why an automatic futures decision was cancelled, in words. */
export const futuresCancelText = (reason: string | null): string => CANCEL_TEXT[reason ?? ''] ?? reason ?? '';

/** "Long 0.5 at 99, stop 97, target 105": the entry an automatic futures decision made (or would have). */
export function decisionOrderText(d: Pick<AutoDecision, 'order' | 'direction'>): string {
  if (!d.order) return '—';
  const side = d.direction ? SIDE_LABEL[d.direction] : 'Entry';
  const o = d.order;
  return `${side} ${formatDecimal(o.quantity)} at ${formatDecimal(o.limitPrice)}${o.stop ? `, stop ${formatDecimal(o.stop)}` : ''}${o.target ? `, target ${formatDecimal(o.target)}` : ''}`;
}
