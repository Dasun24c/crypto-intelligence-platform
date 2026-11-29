import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
import { v7 as uuidv7 } from 'uuid';
import {
  type CloseFuturesPositionRequest,
  type FeeRates,
  FUTURES_VENUES,
  type FuturesAccountView,
  futuresSettingsOf,
  MAX_OPEN_PRACTICE_ORDERS,
  type PlaceFuturesOrderRequest,
  type PositionSide,
  type PracticeOrder,
  REFUSAL_TEXT,
  type RefusalReason,
} from '@cip/contracts';
import { availableBalances, type Database, orderFromRow, type TradingAccountRow } from '@cip/db';
import { dec, type Decimal } from '@cip/domain';
import { bestPrice, checkOrderRules, FUTURES_ASSET, marginRate, opposite, take } from '@cip/paper-engine';
import { AuditService } from '../audit/audit.service.js';
import type { AuthenticatedUser } from '../common/access.js';
import { ProblemError } from '../common/problem.js';
import { CLOCK, type Clock, DB } from '../tokens.js';
import {
  type FuturesVenue,
  type OrderRowWithVenue,
  type PositionRowWithVenue,
  PracticeRepository,
} from './practice.repository.js';
import {
  type InstrumentRow,
  isUniqueViolation,
  orderEvent,
  original,
  PracticeService,
  type Refusal,
  refused,
  type RequestMeta,
  ruleRefusal,
  rulesOf,
} from './practice.service.js';

/** A long opens with buys and closes with sells; a short the other way round (one-way mode). */
const openingSide = (side: PositionSide): 'buy' | 'sell' => (side === 'long' ? 'buy' : 'sell');
const closingSide = (side: PositionSide): 'buy' | 'sell' => (side === 'long' ? 'sell' : 'buy');
const sideOf = (orderSide: 'buy' | 'sell'): PositionSide => (orderSide === 'buy' ? 'long' : 'short');
const isFuturesVenue = (venue: string): venue is FuturesVenue =>
  (FUTURES_VENUES as readonly string[]).includes(venue);

const NOT_FUTURES_PAIR = 'Simulated futures trade only the practice pairs quoted in USDT on Binance.';

/** A futures order to store: an opening order (with its leverage, stop and target) or a close. */
interface FuturesOrderRow {
  account: TradingAccountRow;
  instrument: InstrumentRow;
  clientOrderId: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  quantity: string;
  limitPrice: string | null;
  leverage: number | null;
  reduceOnly: boolean;
  setupId: string | null;
  stop: string | null;
  target: string | null;
  refusal: Refusal | null;
  /** What the audit entry says of it, beside the refusal. */
  details: Record<string, unknown>;
}

/**
 * Simulated futures orders as a person places them (REQUIREMENTS §11 revision 9, ADR 029): orders
 * that open or add to a long or a short on the user's futures account, at 1×–5× leverage, and
 * reduce-only orders that close all or part of a position. As for spot (ADR 021), the api checks an
 * order before accepting it, stores it as submitted or as refused with the reason, and appends a
 * `place` command; the broker's futures book checks it again, fills it from the live spot market and
 * keeps the positions. Nothing here reaches an exchange.
 */
@Injectable()
export class FuturesService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Database>,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly repo: PracticeRepository,
    private readonly practice: PracticeService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Asks the broker to start the futures account's next period: its live orders are cancelled, its
   * open positions close at no cost, and its balance starts again at the futures starting balance.
   */
  async reset(
    user: AuthenticatedUser,
    venue: FuturesVenue,
    meta: RequestMeta,
  ): Promise<{ account: FuturesAccountView; settled: boolean }> {
    const before = await this.repo.futuresAccountRow(user.id, venue);
    const settled = await this.practice.requestReset(user, before, meta);
    return { account: await this.repo.futuresAccount(user.id, venue), settled };
  }

  /**
   * Places an order that opens or adds to a long (a buy) or a short (a sell), with its optional stop
   * and target: reduce-only orders on the other side, one cancelling the other. A retried submission
   * (the same `clientOrderId`) returns the order it created the first time. Throws ORDER_REFUSED,
   * with the reason, for an order the checks refuse; it is kept in the history.
   */
  async place(
    user: AuthenticatedUser,
    body: PlaceFuturesOrderRequest,
    meta: RequestMeta,
  ): Promise<{ order: PracticeOrder; created: boolean }> {
    await this.practice.throttle(user.id);

    const existing = await this.repo.orderByClientId(user.id, body.clientOrderId, 'futures');
    if (existing) return { order: sameOpening(existing, body), created: false };

    const instrument = await this.practice.instrument(body.instrumentId);
    if (body.setupId) await this.practice.checkSetup(body.setupId, instrument.id);
    // Only Binance (and the replay venue) has a futures account: elsewhere nothing could hold the
    // order, so it is refused without being kept.
    if (!isFuturesVenue(instrument.venue_id)) throw refused('not_practice_pair', NOT_FUTURES_PAIR);
    const account = await this.repo.futuresAccountRow(user.id, instrument.venue_id);
    const fees = futuresSettingsOf(await this.repo.settings()).fees;
    const refusal = await this.checkOpening(account, instrument, body, fees);
    return this.store(
      user,
      meta,
      {
        account,
        instrument,
        clientOrderId: body.clientOrderId,
        side: openingSide(body.side),
        type: body.type,
        quantity: body.quantity,
        limitPrice: body.limitPrice ?? null,
        leverage: body.leverage,
        reduceOnly: false,
        setupId: body.setupId ?? null,
        stop: body.stop ?? null,
        target: body.target ?? null,
        refusal,
        details: {
          kind: 'futures',
          venue: instrument.venue_id,
          instrumentId: instrument.id,
          side: body.side,
          type: body.type,
          quantity: body.quantity,
          leverage: body.leverage,
          reduceOnly: false,
          limitPrice: body.limitPrice ?? null,
          stop: body.stop ?? null,
          target: body.target ?? null,
          setupId: body.setupId ?? null,
        },
      },
      (winner) => sameOpening(winner, body),
    );
  }

  /**
   * Closes all of an open position, or part of it, with a reduce-only market or limit order on the
   * other side. 404 for anyone else's position; 409 once it has closed. A retried submission returns
   * the order it created the first time, even after the position closed.
   */
  async close(
    user: AuthenticatedUser,
    positionId: string,
    body: CloseFuturesPositionRequest,
    meta: RequestMeta,
  ): Promise<{ order: PracticeOrder; created: boolean }> {
    await this.practice.throttle(user.id);

    const position = await this.repo.position(user.id, positionId);
    if (!position) throw new ProblemError('NOT_FOUND', 'No such futures position.');
    const existing = await this.repo.orderByClientId(user.id, body.clientOrderId, 'futures');
    if (existing) return { order: sameClose(existing, body, position), created: false };
    if (position.status !== 'open')
      throw new ProblemError(
        'CONFLICT',
        `This position is already ${position.status}; there is nothing left to close.`,
      );
    const held = dec(position.quantity);
    const quantity = body.quantity === undefined ? held : dec(body.quantity);
    if (quantity.gt(held))
      throw new ProblemError('VALIDATION_FAILED', `The position holds ${held.toString()}.`, {
        errors: [{ path: 'quantity', message: `At most what the position holds (${held.toString()}).` }],
      });

    const [account, instrument] = await Promise.all([
      this.repo.accountRow(user.id, position.account_id),
      this.practice.instrument(position.instrument_id),
    ]);
    if (!account) throw new ProblemError('NOT_FOUND', 'No such futures position.');
    const refusal = await this.checkClose(account, instrument, position, quantity, body);
    return this.store(
      user,
      meta,
      {
        account,
        instrument,
        clientOrderId: body.clientOrderId,
        side: closingSide(position.side),
        type: body.type,
        quantity: quantity.toString(),
        limitPrice: body.limitPrice ?? null,
        leverage: null,
        reduceOnly: true,
        setupId: null,
        stop: null,
        target: null,
        refusal,
        details: {
          kind: 'futures',
          venue: position.venue_id,
          instrumentId: instrument.id,
          positionId: position.id,
          side: position.side,
          type: body.type,
          quantity: quantity.toString(),
          leverage: null,
          reduceOnly: true,
          limitPrice: body.limitPrice ?? null,
        },
      },
      (winner) => sameClose(winner, body, position),
    );
  }

  /**
   * The checks the broker's futures book makes again when it takes an opening order up (ADR 029),
   * in the same order, so the reason matches: the pair (a practice pair quoted in USDT), its live
   * data, the open-order limit, one position per pair (the side and the leverage of the open
   * position and of the opening orders still waiting), a market to fill against, the venue's rules,
   * and the balance: what trades at once pays its margin and the taker fee, and what rests holds its
   * margin and the higher fee at its limit. A stop and target on the wrong side of the price are a
   * mistake in the request, not a refusal.
   */
  private async checkOpening(
    account: TradingAccountRow,
    instrument: InstrumentRow,
    body: PlaceFuturesOrderRequest,
    fees: FeeRates,
  ): Promise<Refusal | null> {
    const refuse = (reason: RefusalReason, detail: string = REFUSAL_TEXT[reason]) => ({ reason, detail });
    if (instrument.role !== 'monitored' || instrument.quote_asset !== FUTURES_ASSET)
      return refuse('not_practice_pair', NOT_FUTURES_PAIR);
    const health = await this.practice.health(instrument);
    if (health !== 'ok') return refuse(health);
    const legs = (body.stop ? 1 : 0) + (body.target ? 1 : 0);
    if ((await this.repo.liveOrderCount(account.id)) + 1 + legs > MAX_OPEN_PRACTICE_ORDERS)
      return refuse('too_many_open_orders');

    const side = openingSide(body.side);
    const [position, waiting] = await Promise.all([
      this.repo.openPosition(account.id, instrument.id),
      this.repo.liveOpeningOrders(account.id, instrument.id),
    ]);
    if (position && position.side !== body.side)
      return refuse(
        'side',
        `A ${position.side} is open on this pair: close it before opening a ${body.side}.`,
      );
    if (position && position.leverage !== body.leverage)
      return refuse(
        'leverage',
        `The ${position.side} open on this pair is at ${position.leverage}×: add to it at the same leverage.`,
      );
    for (const o of waiting) {
      if (o.side !== side)
        return refuse(
          'side',
          `An order opening a ${sideOf(o.side)} is waiting on this pair: cancel it before opening a ${body.side}.`,
        );
      if (o.leverage !== body.leverage)
        return refuse(
          'leverage',
          `An order waiting on this pair is at ${o.leverage ?? '?'}×: use the same leverage.`,
        );
    }

    const book = await this.practice.book(instrument.id);
    const reference = body.type === 'limit' ? body.limitPrice! : bestPrice(book, side);
    if (reference === null) return refuse('no_market');
    bracket(body, reference);

    const rules = rulesOf(instrument);
    const ruleBreak = ruleRefusal(
      checkOrderRules(rules, {
        quantity: body.quantity,
        prices: [body.limitPrice ?? null, body.stop ?? null, body.target ?? null],
        referencePrice: reference,
      }),
      rules,
    );
    if (ruleBreak) return ruleBreak;

    const quantity = dec(body.quantity);
    const atOnce = dec(1).div(body.leverage).plus(fees.taker);
    let need: Decimal;
    if (body.type === 'market') {
      const taken = take(opposite(book!, side), side, quantity, null);
      if (taken.filled.lte(0)) return refuse('no_market');
      need = taken.value.times(atOnce);
    } else {
      const limit = dec(body.limitPrice!);
      const taken = book ? take(opposite(book, side), side, quantity, limit) : null;
      const rest = quantity.minus(taken?.filled ?? 0);
      need = (taken?.value ?? dec(0))
        .times(atOnce)
        .plus(rest.times(limit).times(marginRate(body.leverage, fees)));
    }
    const free = dec(
      (await availableBalances(this.db, [account.id])).get(account.id)?.[FUTURES_ASSET] ?? '0',
    );
    if (free.lt(need))
      return refuse(
        'insufficient_balance',
        `The order needs ${need.round(8, 3).toString()} ${FUTURES_ASSET} of margin and fees; the futures balance has ${free.toString()} ${FUTURES_ASSET} free.`,
      );
    return null;
  }

  /**
   * The checks the broker makes again when it takes a close up (ADR 029), in the same order: the
   * pair, its live data, the open-order limit, a market to fill against, and the venue's steps. A
   * close holds nothing, and may be worth less than the minimum order value: what is left of a
   * position can always be closed.
   */
  private async checkClose(
    account: TradingAccountRow,
    instrument: InstrumentRow,
    position: PositionRowWithVenue,
    quantity: Decimal,
    body: CloseFuturesPositionRequest,
  ): Promise<Refusal | null> {
    const refuse = (reason: RefusalReason, detail: string = REFUSAL_TEXT[reason]) => ({ reason, detail });
    if (
      instrument.role !== 'monitored' ||
      instrument.quote_asset !== FUTURES_ASSET ||
      instrument.venue_id !== account.venue_id
    )
      return refuse('not_practice_pair', NOT_FUTURES_PAIR);
    const health = await this.practice.health(instrument);
    if (health !== 'ok') return refuse(health);
    if ((await this.repo.liveOrderCount(account.id)) + 1 > MAX_OPEN_PRACTICE_ORDERS)
      return refuse('too_many_open_orders');

    const side = closingSide(position.side);
    const book = body.type === 'market' ? await this.practice.book(instrument.id) : null;
    const reference = body.type === 'limit' ? body.limitPrice! : bestPrice(book, side);
    if (reference === null) return refuse('no_market');
    const rules = rulesOf(instrument);
    const ruleBreak = ruleRefusal(
      checkOrderRules(rules, {
        quantity: quantity.toString(),
        prices: [body.limitPrice ?? null],
        referencePrice: null,
      }),
      rules,
    );
    if (ruleBreak) return ruleBreak;
    if (body.type === 'market' && take(opposite(book!, side), side, quantity, null).filled.lte(0))
      return refuse('no_market');
    return null;
  }

  /**
   * Stores the order (and an opening order's stop and target) as submitted, or as refused with the
   * reason, audited in the same transaction; then hands a submitted one to the broker. A concurrent
   * retry of the same submission that won the race is answered with its order.
   */
  private async store(
    user: AuthenticatedUser,
    meta: RequestMeta,
    o: FuturesOrderRow,
    retried: (winner: OrderRowWithVenue) => PracticeOrder,
  ): Promise<{ order: PracticeOrder; created: boolean }> {
    const now = this.clock();
    const underlyingClosed = await this.practice.underlyingClosed(o.instrument.underlying_calendar_id, now);
    const id = uuidv7();
    const group = o.stop || o.target ? uuidv7() : null;
    const base = {
      account_id: o.account.id,
      instrument_id: o.instrument.id,
      source: o.setupId ? ('setup' as const) : ('manual' as const),
      setup_id: o.setupId,
      underlying_closed: underlyingClosed,
      reset_epoch: o.account.reset_epoch,
      status: o.refusal ? ('refused' as const) : ('new' as const),
      refusal_reason: o.refusal?.reason ?? null,
      created_at: new Date(now),
      updated_at: new Date(now),
    };
    // The stop and target only reduce the position, on the other side: a long's are sells, a
    // short's buys. They carry no leverage of their own.
    const legs = [
      ...(o.stop ? [{ type: 'stop' as const, stop_price: o.stop, limit_price: null }] : []),
      ...(o.target ? [{ type: 'target' as const, stop_price: null, limit_price: o.target }] : []),
    ];
    try {
      await this.db.transaction().execute(async (trx) => {
        await trx
          .insertInto('trading.orders')
          .values({
            ...base,
            id,
            client_order_id: o.clientOrderId,
            side: o.side,
            type: o.type,
            quantity: o.quantity,
            limit_price: o.limitPrice,
            stop_price: null,
            parent_id: null,
            oco_group: null,
            reduce_only: o.reduceOnly,
            leverage: o.leverage,
          })
          .execute();
        for (const leg of legs)
          await trx
            .insertInto('trading.orders')
            .values({
              ...base,
              ...leg,
              id: uuidv7(),
              client_order_id: `${o.clientOrderId}:${leg.type}`,
              side: o.side === 'buy' ? 'sell' : 'buy',
              quantity: o.quantity,
              parent_id: id,
              oco_group: group,
              reduce_only: true,
              leverage: null,
            })
            .execute();
        await this.audit.record(
          orderEvent(user, meta, o.refusal ? 'practice_order.refused' : 'practice_order.placed', id, {
            ...o.details,
            ...(o.refusal ? { reason: o.refusal.reason, by: 'api' } : {}),
          }),
          trx,
        );
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const winner = await this.repo.orderByClientId(user.id, o.clientOrderId, 'futures');
      if (!winner) throw new ProblemError('CONFLICT', 'This clientOrderId is already used.');
      return { order: retried(winner), created: false };
    }

    if (o.refusal) throw refused(o.refusal.reason, o.refusal.detail);
    await this.practice.command('place', { orderId: id, user: user.id });
    const row = (await this.repo.order(user.id, id, 'futures'))!;
    return { order: orderFromRow(row, row.venue_id), created: true };
  }
}

/** A retried opening order must describe the same order: the same key for another is a client mistake. */
function sameOpening(row: OrderRowWithVenue, body: PlaceFuturesOrderRequest): PracticeOrder {
  const same =
    !row.reduce_only &&
    row.instrument_id === body.instrumentId &&
    row.side === openingSide(body.side) &&
    row.type === body.type &&
    dec(row.quantity).eq(body.quantity) &&
    row.leverage === body.leverage &&
    sameLimit(row, body.limitPrice);
  if (!same) throw new ProblemError('CONFLICT', 'This clientOrderId was used for a different order.');
  return original(row);
}

/** A retried close: the same position's pair and side, and the same order (all of it, when no quantity). */
function sameClose(
  row: OrderRowWithVenue,
  body: CloseFuturesPositionRequest,
  position: PositionRowWithVenue,
): PracticeOrder {
  const same =
    row.reduce_only &&
    row.instrument_id === position.instrument_id &&
    row.side === closingSide(position.side) &&
    row.type === body.type &&
    (body.quantity === undefined || dec(row.quantity).eq(body.quantity)) &&
    sameLimit(row, body.limitPrice);
  if (!same) throw new ProblemError('CONFLICT', 'This clientOrderId was used for a different order.');
  return original(row);
}

function sameLimit(row: OrderRowWithVenue, limitPrice: string | undefined): boolean {
  return row.limit_price === null
    ? limitPrice === undefined
    : limitPrice !== undefined && dec(row.limit_price).eq(limitPrice);
}

/**
 * The stop and target on either side of the price the position opens at (the limit, or the best
 * opposite price): for a long the stop below and the target above, for a short the other way round.
 */
function bracket(body: PlaceFuturesOrderRequest, reference: string): void {
  const errors: { path: string; message: string }[] = [];
  const price = dec(reference);
  const long = body.side === 'long';
  if (body.stop !== undefined && (long ? dec(body.stop).gte(price) : dec(body.stop).lte(price)))
    errors.push({
      path: 'stop',
      message: `A ${body.side}'s stop must be ${long ? 'below' : 'above'} the price it opens at (${price.toString()}).`,
    });
  if (body.target !== undefined && (long ? dec(body.target).lte(price) : dec(body.target).gte(price)))
    errors.push({
      path: 'target',
      message: `A ${body.side}'s target must be ${long ? 'above' : 'below'} the price it opens at (${price.toString()}).`,
    });
  if (errors.length)
    throw new ProblemError('VALIDATION_FAILED', 'The stop and target must be on either side of the price.', {
      errors,
    });
}
