import { type Kysely, sql } from 'kysely';
import type {
  TestnetAccount,
  TestnetExit,
  TestnetFill,
  TestnetKey,
  TestnetLimits,
  TestnetNoExitReason,
  TestnetOrder,
  TestnetRefusalReason,
  TestnetVenueCheck,
} from '@cip/contracts';
import { dec } from '@cip/domain';
import type {
  Database,
  TestnetAccountRow,
  TestnetFillRow,
  TestnetKeyRow,
  TestnetOrderListRow,
  TestnetOrderRow,
} from './types.js';

/**
 * The test network (data model §11, ADR 027): row mappings and the day's loss, shared by the api and
 * the broker so both describe test-network orders, fills and accounts the same way.
 */

/** Statuses of an order that may still change on the venue (counted against the open-order limit). */
export const LIVE_TESTNET_ORDER_STATUSES = ['new', 'sending', 'unknown', 'open', 'partially_filled'] as const;

/**
 * A user's open test-network orders, as the limit counts them: live orders, where an exit (an order
 * list) counts once however many of its halves are still live (ADR 028). `except` leaves one order out.
 */
export async function testnetOpenOrderCount(
  db: Kysely<Database>,
  userId: string,
  except?: string,
): Promise<number> {
  let q = db
    .selectFrom('trading.testnet_orders')
    .select(
      sql<string>`count(*) filter (where order_list_id is null) + count(distinct order_list_id)`.as('n'),
    )
    .where('user_id', '=', userId)
    .where('status', 'in', [...LIVE_TESTNET_ORDER_STATUSES]);
  if (except) q = q.where('id', '<>', except);
  const row = await q.executeTakeFirst();
  return Number(row?.n ?? 0);
}

/** The key's columns the api may read: never the sealed halves. */
export const TESTNET_KEY_PUBLIC_COLUMNS = [
  'user_id',
  'key_id',
  'public_key',
  'api_key_fingerprint',
  'status',
  'status_reason',
  'can_trade',
  'verified_at',
  'created_at',
  'updated_at',
] as const;
export type TestnetKeyPublicRow = Pick<TestnetKeyRow, (typeof TESTNET_KEY_PUBLIC_COLUMNS)[number]>;

const ms = (d: Date) => d.getTime();
const norm = (v: string) => dec(v).toString();

export function testnetKeyFromRow(r: TestnetKeyPublicRow): TestnetKey {
  return {
    status: r.status,
    publicKey: r.public_key,
    apiKeyFingerprint: r.api_key_fingerprint,
    statusReason: r.status_reason,
    canTrade: r.can_trade,
    verifiedAt: r.verified_at ? ms(r.verified_at) : null,
    createdAt: ms(r.created_at),
  };
}

/** An automatic buy's exit, from its order list. */
export function testnetExitFromList(l: TestnetOrderListRow): TestnetExit {
  return {
    listId: l.id,
    status: l.status,
    quantity: norm(l.quantity),
    stopPrice: norm(l.stop_price),
    targetPrice: norm(l.target_price),
    soldBy: l.sold_by,
    venueError: l.venue_error,
  };
}

/** An order; for an automatic buy, pass its exit's order list once it has one (ADR 028). */
export function testnetOrderFromRow(r: TestnetOrderRow, list?: TestnetOrderListRow | null): TestnetOrder {
  const executed = dec(r.executed_quantity);
  return {
    id: r.id,
    clientOrderId: r.client_order_id,
    symbol: r.symbol,
    side: r.side,
    type: r.type,
    quantity: norm(r.quantity),
    limitPrice: r.limit_price === null ? null : norm(r.limit_price),
    valueEstimate: r.value_estimate === null ? null : norm(r.value_estimate),
    status: r.status,
    refusalReason: r.refusal_reason as TestnetRefusalReason | null,
    venueError: r.venue_error,
    venueOrderId: r.venue_order_id,
    venueStatus: r.venue_status,
    executedQuantity: executed.toString(),
    cumulativeQuote: norm(r.cumulative_quote),
    averagePrice: executed.gt(0) ? dec(r.cumulative_quote).div(executed).toString() : null,
    cancelRequested: r.cancel_requested_at !== null,
    check: (r.check_result as TestnetVenueCheck | null) ?? null,
    createdAt: ms(r.created_at),
    sentAt: r.sent_at ? ms(r.sent_at) : null,
    updatedAt: ms(r.updated_at),
    stopPrice: r.stop_price === null ? null : norm(r.stop_price),
    source: r.source,
    setupId: r.setup_id,
    decisionId: r.decision_id,
    role: r.role,
    orderListId: r.order_list_id,
    exit: list ? testnetExitFromList(list) : null,
    noExit: (r.exit_note as TestnetNoExitReason | null) ?? null,
  };
}

export function testnetFillFromRow(r: TestnetFillRow): TestnetFill {
  return {
    orderId: r.order_id,
    tradeId: String(r.trade_id),
    symbol: r.symbol,
    side: r.side,
    price: norm(r.price),
    quantity: norm(r.quantity),
    quoteQuantity: norm(r.quote_quantity),
    commission: norm(r.commission),
    commissionAsset: r.commission_asset,
    maker: r.maker,
    tradedAt: ms(r.traded_at),
  };
}

export function testnetAccountFromRow(
  r: TestnetAccountRow | undefined,
  o: { dayLoss: string; openOrders: number },
): TestnetAccount {
  return {
    balances: (r?.balances ?? []).map((b) => ({
      asset: b.asset,
      free: norm(b.free),
      locked: norm(b.locked),
    })),
    canTrade: r?.can_trade ?? null,
    commission: r?.commission ?? null,
    dayLoss: o.dayLoss,
    openOrders: o.openOrders,
    resetDetectedAt: r?.reset_detected_at ? ms(r.reset_detected_at) : null,
    updatedAt: r?.venue_updated_at ? ms(r.venue_updated_at) : r ? ms(r.updated_at) : null,
  };
}

// ---------------------------------------------------------------- the day's loss (TRD-16)

/** A fill as the day's loss reads it: the pair's two assets name the fee's asset. */
export interface LossFill {
  symbol: string;
  base: string;
  quote: string;
  side: 'buy' | 'sell';
  price: string;
  quantity: string;
  quoteQuantity: string;
  commission: string;
  commissionAsset: string;
  tradedAt: number;
}

/** The start of the UTC day holding `at`. */
export const utcDayStart = (at: number): number => at - (at % 86_400_000);

/**
 * The realised loss, in the quote asset, of the sells on or after `from`, by average cost over every
 * earlier fill of the same pair on the platform: what a sell brought, less what the part of the
 * position it sold had cost (buy fees included), less its own fee. A fee paid in the base asset is
 * valued at the fill's price; a fee in any other asset (BNB) cannot be valued and is left out. A sell
 * of more than the platform bought (test funds the venue gave) has no cost to compare with: only the
 * part the platform bought counts, and its fee. Returns the loss as a non-negative decimal string
 * (0 when the day is ahead).
 */
export function realisedLoss(fills: readonly LossFill[], from: number): string {
  const position = new Map<string, { qty: ReturnType<typeof dec>; cost: ReturnType<typeof dec> }>();
  let result = dec(0);
  const ordered = [...fills].sort((a, b) => a.tradedAt - b.tradedAt);
  for (const f of ordered) {
    const p = position.get(f.symbol) ?? { qty: dec(0), cost: dec(0) };
    const qty = dec(f.quantity);
    const quote = dec(f.quoteQuantity);
    const commission = dec(f.commission);
    const feeInQuote =
      f.commissionAsset === f.quote
        ? commission
        : f.commissionAsset === f.base
          ? commission.times(f.price)
          : dec(0);
    if (f.side === 'buy') {
      // A fee in the base asset arrives as less base; one in the quote asset costs more quote.
      const received = f.commissionAsset === f.base ? qty.minus(commission) : qty;
      const cost = f.commissionAsset === f.quote ? quote.plus(commission) : quote;
      p.qty = p.qty.plus(received.gt(0) ? received : dec(0));
      p.cost = p.cost.plus(cost);
    } else {
      const covered = qty.lt(p.qty) ? qty : p.qty;
      if (covered.gt(0)) {
        const costOfSold = p.cost.times(covered).div(p.qty);
        const proceeds = quote.times(covered).div(qty);
        if (f.tradedAt >= from) result = result.plus(proceeds).minus(costOfSold).minus(feeInQuote);
        p.qty = p.qty.minus(covered);
        p.cost = p.cost.minus(costOfSold);
      } else if (f.tradedAt >= from) result = result.minus(feeInQuote);
    }
    position.set(f.symbol, p);
  }
  return result.lt(0) ? result.neg().toString() : '0';
}

/**
 * A user's realised loss on the test network since 00:00 UTC (`now`'s day), from their stored
 * fills. `assets` gives each pair's base and quote.
 */
export async function testnetDayLoss(
  db: Kysely<Database>,
  userId: string,
  now: number,
  assets: ReadonlyMap<string, { base: string; quote: string }>,
): Promise<string> {
  const rows = await db
    .selectFrom('trading.testnet_fills')
    .select([
      'symbol',
      'side',
      'price',
      'quantity',
      'quote_quantity',
      'commission',
      'commission_asset',
      'traded_at',
    ])
    .where('user_id', '=', userId)
    .where('traded_at', '<', new Date(now + 1))
    .orderBy('traded_at')
    .execute();
  const fills: LossFill[] = rows.map((r) => {
    const a = assets.get(r.symbol) ?? splitSymbol(r.symbol);
    return {
      symbol: r.symbol,
      base: a.base,
      quote: a.quote,
      side: r.side,
      price: r.price,
      quantity: r.quantity,
      quoteQuantity: r.quote_quantity,
      commission: r.commission,
      commissionAsset: r.commission_asset,
      tradedAt: ms(r.traded_at),
    };
  });
  return realisedLoss(fills, utcDayStart(now));
}

/** A symbol's assets when the pair is not known: every test-network pair is quoted in USDT. */
export function splitSymbol(symbol: string): { base: string; quote: string } {
  return symbol.endsWith('USDT')
    ? { base: symbol.slice(0, -4), quote: 'USDT' }
    : { base: symbol, quote: 'USDT' };
}

// ---------------------------------------------------------------- sealed keys (TRD-13)

/** What a sealed value is: the user's private key, or the API key the venue gave for it. */
export type TestnetSealedKind = 'private_key' | 'api_key';

/**
 * The RSA-OAEP label a value is sealed with. It names the kind, the user and the key pair, so a
 * sealed value copied to another row, or to the other column, does not open.
 */
export const testnetSealLabel = (kind: TestnetSealedKind, userId: string, keyId: string): string =>
  `cip-testnet:v1:${kind}:${userId}:${keyId}`;

// ---------------------------------------------------------------- checks before an order leaves (TRD-16)

/** A pair's order rules on the test network (its `exchangeInfo` filters). */
export interface TestnetPairRules {
  symbol: string;
  base: string;
  quote: string;
  tickSize: string;
  stepSize: string;
  minQty: string;
  maxQty: string;
  minNotional: string;
}

const multipleOf = (value: string, step: string) => dec(step).eq(0) || dec(value).mod(step).eq(0);

/**
 * An order's value in the quote asset: quantity × its limit price, or × the venue's best opposite
 * price for a market order (null when that price is not known).
 */
export function testnetOrderValue(
  o: { type: TestnetOrderRow['type']; quantity: string; limitPrice: string | null },
  bestOpposite: string | null,
): string | null {
  const price = o.limitPrice ?? bestOpposite;
  return price === null ? null : dec(o.quantity).times(price).toString();
}

/** The venue's rules the platform checks first, so the order is refused before it leaves. */
export function testnetRuleRefusal(
  o: { type: TestnetOrderRow['type']; quantity: string; limitPrice: string | null },
  rules: TestnetPairRules,
  value: string | null,
): TestnetRefusalReason | null {
  if (!multipleOf(o.quantity, rules.stepSize)) return 'quantity_step';
  if (dec(o.quantity).lt(rules.minQty) || (dec(rules.maxQty).gt(0) && dec(o.quantity).gt(rules.maxQty)))
    return 'quantity_range';
  if (o.limitPrice !== null && !multipleOf(o.limitPrice, rules.tickSize)) return 'price_step';
  if (value === null) return 'no_price';
  if (dec(value).lt(rules.minNotional)) return 'min_value';
  return null;
}

/**
 * The limits (TRD-16), in the order they are checked: the kill switch, the order's value, the open
 * orders, and for a buy the day's loss. Sells and cancels stay possible after a day's loss, so the
 * user can get out.
 */
export function testnetLimitRefusal(
  o: { side: 'buy' | 'sell'; value: string | null },
  ctx: { limits: TestnetLimits; openOrders: number; dayLoss: string; killSwitch: boolean },
): TestnetRefusalReason | null {
  if (ctx.killSwitch) return 'kill_switch';
  if (o.value === null) return 'no_price';
  if (dec(o.value).gt(ctx.limits.maxOrderValue)) return 'over_order_value';
  if (ctx.openOrders >= ctx.limits.maxOpenOrders) return 'too_many_open_orders';
  if (o.side === 'buy' && dec(ctx.dayLoss).gte(ctx.limits.dailyLossLimit)) return 'daily_loss';
  return null;
}

// ---------------------------------------------------------------- automatic orders (ADR 028)

/** `value` rounded down to a whole number of `step`s (unchanged when the step is zero). */
export function floorToStep(value: string, step: string): string {
  const v = dec(value);
  if (dec(step).lte(0)) return v.toString();
  return v.minus(v.mod(step)).toString();
}

/**
 * How far the test network's price is from the live market's, in % of the live price, to four
 * places (N5: an automatic buy is not sent above 1 %).
 */
export function priceGapPct(testnetPrice: string, livePrice: string): string {
  const live = dec(livePrice);
  if (live.lte(0)) return '100';
  return dec(testnetPrice).minus(live).abs().div(live).times(100).round(4).toString();
}

/**
 * An automatic buy's quantity on the test network (N4): the practice buy's, capped by the order
 * value limit at its price, rounded down to the test network's quantity step.
 */
export function autoEntryQuantity(
  practiceQuantity: string,
  price: string,
  maxOrderValue: string,
  rules: Pick<TestnetPairRules, 'stepSize'>,
): string {
  const cap = dec(maxOrderValue).div(price);
  const q = dec(practiceQuantity).lt(cap) ? dec(practiceQuantity) : cap;
  return floorToStep(q.toString(), rules.stepSize);
}

/**
 * An exit's quantity: what the buy bought, less a commission paid in the base asset, rounded down to
 * the quantity step; null when that is too little to sell (below the pair's minimum quantity, or its
 * minimum value at the stop price).
 */
export function exitQuantity(
  bought: string,
  baseCommission: string,
  stopPrice: string,
  rules: Pick<TestnetPairRules, 'stepSize' | 'minQty' | 'minNotional'>,
): string | null {
  const net = dec(bought).minus(baseCommission);
  if (net.lte(0)) return null;
  const q = floorToStep(net.toString(), rules.stepSize);
  if (dec(q).lte(0) || dec(q).lt(rules.minQty)) return null;
  if (dec(q).times(stopPrice).lt(rules.minNotional)) return null;
  return q;
}
