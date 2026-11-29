import { z } from 'zod';
import { PageQuerySchema, TsSchema, UuidSchema } from './common.js';
import { DecimalSchema, VenueSchema } from './market.js';
import { PatternSchema } from './smc.js';
import { PATTERN_NAMES } from './smc-params.js';

/**
 * Practice trading (REQUIREMENTS §11, ADR 021): simulated spot orders on practice balances, filled
 * from the venues' live trades and order books. Nothing here reaches an exchange.
 */

/** Broker → api (and the analyzer's alert service): order, fill and account updates, per user. */
export const PRACTICE_EVENTS_STREAM = 'practice:events';
/** Ingestor → broker: every live trade of an instrument, capped. */
export const tradesStream = (instrumentId: string) => `md:trades:${instrumentId}`;

/** The banner every practice screen carries (TRD-06). */
export const PRACTICE_BANNER = 'Practice trading: simulated orders, no real money.';

export const OrderSideSchema = z.enum(['buy', 'sell']);
export type OrderSide = z.infer<typeof OrderSideSchema>;

/** `stop` and `target` are the sells attached to a buy; they cancel each other (one-cancels-other). */
export const PRACTICE_ORDER_TYPES = ['market', 'limit', 'stop', 'target'] as const;
export const PracticeOrderTypeSchema = z.enum(PRACTICE_ORDER_TYPES);
export type PracticeOrderType = z.infer<typeof PracticeOrderTypeSchema>;

/**
 * `new`: accepted by the api, not yet taken up by the broker. `pending`: an attached stop or target
 * waiting for its buy to fill.
 */
export const PRACTICE_ORDER_STATUSES = [
  'new',
  'pending',
  'open',
  'partially_filled',
  'filled',
  'cancelled',
  'refused',
] as const;
export const PracticeOrderStatusSchema = z.enum(PRACTICE_ORDER_STATUSES);
export type PracticeOrderStatus = z.infer<typeof PracticeOrderStatusSchema>;

/** Why an order was refused (TRD-07 and the venues' order rules). Shown to the user as the reason. */
export const REFUSAL_REASONS = [
  'data_delayed',
  'data_gap',
  'pair_halted',
  'no_market',
  'insufficient_balance',
  'price_step',
  'quantity_step',
  'min_value',
  'not_practice_pair',
  'too_many_open_orders',
  // Simulated futures (Phase 18, ADR 029).
  'leverage',
  'side',
  'no_position',
] as const;
export const RefusalReasonSchema = z.enum(REFUSAL_REASONS);
export type RefusalReason = z.infer<typeof RefusalReasonSchema>;

/** How each refusal is explained to the user. */
export const REFUSAL_TEXT: Readonly<Record<RefusalReason, string>> = {
  data_delayed: 'The pair’s live data is delayed, so the order could not be filled fairly.',
  data_gap: 'The pair’s live data has a gap, so the order could not be filled fairly.',
  pair_halted: 'Trading on the pair is halted or switched off.',
  no_market: 'The order book had nothing to fill the order against.',
  insufficient_balance: 'Not enough practice balance for the order and its fees.',
  price_step: 'A price is not a whole number of the pair’s price steps.',
  quantity_step: 'The quantity is not a whole number of the pair’s quantity steps.',
  min_value: 'The order is worth less than the venue’s minimum order value.',
  not_practice_pair: 'This pair is not available for practice orders.',
  too_many_open_orders: 'The account already has the most open orders allowed (200).',
  leverage: 'The leverage must be 1× to 5×, and the same as the open position’s on this pair.',
  side: 'A position or an opening order on the other side is already on this pair: close it first.',
  no_position: 'There is no open position on this pair for the order to reduce.',
};

/** Open orders allowed per practice account, attached stops and targets included. */
export const MAX_OPEN_PRACTICE_ORDERS = 200;

export const LiquiditySchema = z.enum(['maker', 'taker']);
/**
 * `thin_book`: the order took a large share of a thin book; `underlying_closed`: PAXG while gold was
 * closed; `liquidation`: a simulated futures position closed by liquidation (Phase 18).
 */
export const FillFlagSchema = z.enum(['thin_book', 'underlying_closed', 'liquidation']);
export type FillFlag = z.infer<typeof FillFlagSchema>;

const PositiveDecimalSchema = DecimalSchema.refine((v) => Number(v) > 0, 'must be above zero');

/** A client's idempotency key: any key but one starting `auto:`, which automatic orders use (ADR 022). */
const ClientOrderIdSchema = z
  .string()
  .trim()
  .min(8)
  .max(64)
  .refine((k) => !k.startsWith('auto:'), 'keys starting "auto:" are kept for automatic orders');

/**
 * `POST /practice/orders`. A market or limit order; a buy may carry a protective `stop` and a
 * `target`, which become sell orders that cancel each other once the buy fills. `clientOrderId`
 * makes a retried submission return the same order.
 */
export const PlacePracticeOrderRequestSchema = z
  .strictObject({
    clientOrderId: ClientOrderIdSchema,
    instrumentId: UuidSchema,
    side: OrderSideSchema,
    type: z.enum(['market', 'limit']),
    quantity: PositiveDecimalSchema,
    limitPrice: PositiveDecimalSchema.optional(),
    stop: PositiveDecimalSchema.optional(),
    target: PositiveDecimalSchema.optional(),
    /** Set when "Practise this setup" filled in the ticket. */
    setupId: UuidSchema.optional(),
  })
  .refine((o) => (o.type === 'limit') === (o.limitPrice !== undefined), {
    message: 'a limit order needs a limit price, and a market order takes none',
    path: ['limitPrice'],
  })
  .refine((o) => o.side === 'buy' || (o.stop === undefined && o.target === undefined), {
    message: 'only a buy can carry a stop or a target',
    path: ['stop'],
  });
export type PlacePracticeOrderRequest = z.infer<typeof PlacePracticeOrderRequestSchema>;

export const PracticeOrderSchema = z.object({
  id: UuidSchema,
  clientOrderId: z.string(),
  venue: VenueSchema,
  instrumentId: UuidSchema,
  side: OrderSideSchema,
  type: PracticeOrderTypeSchema,
  quantity: DecimalSchema,
  limitPrice: DecimalSchema.nullable(),
  stopPrice: DecimalSchema.nullable(),
  filledQuantity: DecimalSchema,
  /** Volume-weighted fill price; null before the first fill. */
  averagePrice: DecimalSchema.nullable(),
  status: PracticeOrderStatusSchema,
  refusalReason: RefusalReasonSchema.nullable(),
  /** The buy a stop or target belongs to, and the pair's shared id. */
  parentId: UuidSchema.nullable(),
  ocoGroup: UuidSchema.nullable(),
  /**
   * `auto`: placed by the user's automatic practice trading (Phase 16, ADR 022); `liquidation`: made by
   * the engine to close a liquidated futures position (Phase 18, ADR 029).
   */
  source: z.enum(['manual', 'setup', 'auto', 'liquidation']),
  setupId: UuidSchema.nullable(),
  /** The gold market was closed when a PAXG order was placed. */
  underlyingClosed: z.boolean(),
  /** Futures only (Phase 18): it only reduces a position (a close, a stop or a target). */
  reduceOnly: z.boolean().default(false),
  /** Futures only: an opening order's leverage, 1–5. */
  leverage: z.number().int().min(1).max(5).nullable().default(null),
  createdAt: TsSchema,
  updatedAt: TsSchema,
});
export type PracticeOrder = z.infer<typeof PracticeOrderSchema>;

export const PracticeFillSchema = z.object({
  id: UuidSchema,
  orderId: UuidSchema,
  venue: VenueSchema,
  instrumentId: UuidSchema,
  side: OrderSideSchema,
  price: DecimalSchema,
  quantity: DecimalSchema,
  fee: DecimalSchema,
  feeAsset: z.string(),
  liquidity: LiquiditySchema,
  flags: z.array(FillFlagSchema),
  /** What the fill was based on: the book levels it walked, or the trade that went through the price. */
  basis: z.record(z.string(), z.unknown()),
  filledAt: TsSchema,
});
export type PracticeFill = z.infer<typeof PracticeFillSchema>;

export const PracticeBalanceSchema = z.object({
  asset: z.string(),
  /** Free to use. */
  available: DecimalSchema,
  /** Held by open orders. */
  reserved: DecimalSchema,
});
export type PracticeBalance = z.infer<typeof PracticeBalanceSchema>;

/** One practice balance per venue: a Binance balance cannot pay for a Coinbase order. */
export const PracticeAccountSchema = z.object({
  id: UuidSchema,
  venue: VenueSchema,
  /** `futures`: the simulated futures account (Phase 18); every other account is `spot`. */
  kind: z.enum(['spot', 'futures']).default('spot'),
  /** The starting balances of the current period, by asset. */
  startingBalances: z.record(z.string(), DecimalSchema),
  /** Raised by each reset; history from earlier periods stays visible. */
  resetEpoch: z.number().int().nonnegative(),
  balances: z.array(PracticeBalanceSchema),
});
export type PracticeAccount = z.infer<typeof PracticeAccountSchema>;

/** Fees as fractions of the traded value: "0.001" is 0.1 %. */
export const FeeRatesSchema = z.strictObject({
  maker: DecimalSchema,
  taker: DecimalSchema,
});
export type FeeRates = z.infer<typeof FeeRatesSchema>;

/** `GET /practice/account`: the user's accounts, and the fees practice orders pay on each venue. */
export const PracticeAccountsSchema = z.object({
  accounts: z.array(PracticeAccountSchema),
  fees: z.record(VenueSchema, FeeRatesSchema),
});
export type PracticeAccounts = z.infer<typeof PracticeAccountsSchema>;

/** A holding of one base asset on one venue, valued at the instrument's last price. */
export const PracticePositionSchema = z.object({
  venue: VenueSchema,
  instrumentId: UuidSchema,
  asset: z.string(),
  quantity: DecimalSchema,
  /** Average cost per unit of what is still held, fees included. */
  averageCost: DecimalSchema,
  lastPrice: DecimalSchema.nullable(),
  marketValue: DecimalSchema.nullable(),
  unrealisedPnl: DecimalSchema.nullable(),
  realisedPnl: DecimalSchema,
  fees: DecimalSchema,
});
export type PracticePosition = z.infer<typeof PracticePositionSchema>;

export const PracticeOrdersQuerySchema = PageQuerySchema.extend({
  status: z.enum(['open', 'done', 'all']).default('all'),
  instrumentId: UuidSchema.optional(),
});
export const PracticeFillsQuerySchema = PageQuerySchema.extend({ orderId: UuidSchema.optional() });

export const PracticeResetRequestSchema = z.strictObject({ venue: VenueSchema });

// ---------------------------------------------------------------------------------------------
// Simulated futures (Phase 18, REQUIREMENTS §11 revision 9, ADR 029)
// ---------------------------------------------------------------------------------------------

/** What every futures screen adds to the practice banner (TRD-26). */
export const FUTURES_LABEL = 'Futures (simulated): leverage multiplies gains and losses.';

/** The simulation's limits, stated on the futures screens (TRD-26). */
export const FUTURES_LIMITS =
  'Simulated on Binance’s spot prices and order books: no funding payments, one maintenance margin rate, and the trade price stands in for the mark price.';

export const PRACTICE_ACCOUNT_KINDS = ['spot', 'futures'] as const;
export const PracticeAccountKindSchema = z.enum(PRACTICE_ACCOUNT_KINDS);
export type PracticeAccountKind = z.infer<typeof PracticeAccountKindSchema>;

/** The venues with a futures practice account: Binance, and the replay venue for tests. */
export const FUTURES_VENUES = ['binance', 'replay'] as const;

/** A futures position's side: a long gains when the price rises, a short when it falls. */
export const POSITION_SIDES = ['long', 'short'] as const;
export const PositionSideSchema = z.enum(POSITION_SIDES);
export type PositionSide = z.infer<typeof PositionSideSchema>;

export const POSITION_STATUSES = ['open', 'closed', 'liquidated'] as const;
export const PositionStatusSchema = z.enum(POSITION_STATUSES);
export type PositionStatus = z.infer<typeof PositionStatusSchema>;

/** The highest leverage a futures position may have (proposal 005, F4). */
export const MAX_LEVERAGE = 5;
export const LeverageSchema = z.number().int().min(1).max(MAX_LEVERAGE);

/** The futures part of the practice settings (ADR 029). */
export const FuturesSettingsSchema = z.strictObject({
  fees: FeeRatesSchema,
  /** Each futures account's starting balance, in USDT. */
  startingBalance: PositiveDecimalSchema,
  /** The maintenance margin as a fraction of a position's value: "0.005" is 0.5 %. */
  maintenanceMarginRate: DecimalSchema.refine(
    (v) => Number(v) >= 0 && Number(v) < 0.2,
    'must be at least 0 and below 0.2',
  ),
});
export type FuturesSettings = z.infer<typeof FuturesSettingsSchema>;

/**
 * Binance's base-tier USDⓈ-M futures fees, read from its fee page on 2026-11-26 ("Regular User":
 * 0.0200 % maker, 0.0500 % taker), a 10,000 USDT starting balance, and a 0.5 % maintenance margin
 * (proposal 005, F3 and F5).
 */
export const DEFAULT_FUTURES_SETTINGS: FuturesSettings = {
  fees: { maker: '0.0002', taker: '0.0005' },
  startingBalance: '10000',
  maintenanceMarginRate: '0.005',
};

/** A simulated futures position, valued at the pair's last price while it is open. */
export const FuturesPositionSchema = z.object({
  id: UuidSchema,
  accountId: UuidSchema,
  venue: VenueSchema,
  instrumentId: UuidSchema,
  side: PositionSideSchema,
  /** What it still holds: 0 once it is closed. */
  quantity: DecimalSchema,
  /** The average price of its opening fills. */
  entryPrice: DecimalSchema,
  leverage: LeverageSchema,
  /** The margin it holds. */
  margin: DecimalSchema,
  liquidationPrice: DecimalSchema,
  status: PositionStatusSchema,
  /** What its closed parts gained or lost, before fees; a liquidation's loss counts only as far as its margin. */
  realisedPnl: DecimalSchema,
  /** The fees its fills paid. */
  fees: DecimalSchema,
  lastPrice: DecimalSchema.nullable(),
  unrealisedPnl: DecimalSchema.nullable(),
  openedAt: TsSchema,
  closedAt: TsSchema.nullable(),
});
export type FuturesPosition = z.infer<typeof FuturesPositionSchema>;

/** `GET /practice/futures/account`: the futures account (opened on first use) and its figures. */
export const FuturesAccountViewSchema = z.object({
  account: PracticeAccountSchema,
  /** USDT free to use, and held by waiting opening orders. */
  available: DecimalSchema,
  reserved: DecimalSchema,
  /** USDT held as margin by the open positions. */
  marginInUse: DecimalSchema,
  /** The open positions' result at the last prices. */
  unrealisedPnl: DecimalSchema,
  /** Available + reserved + margin + unrealised result. */
  equity: DecimalSchema,
  settings: FuturesSettingsSchema,
});
export type FuturesAccountView = z.infer<typeof FuturesAccountViewSchema>;

const limitPriceRule = <T extends { type: 'market' | 'limit'; limitPrice?: string | undefined }>(o: T) =>
  (o.type === 'limit') === (o.limitPrice !== undefined);

/**
 * `POST /practice/futures/orders`: a market or limit order that opens or adds to a long or a short,
 * at its leverage, with an optional protective `stop` and `target` (reduce-only, one cancelling the
 * other once it fills).
 */
export const PlaceFuturesOrderRequestSchema = z
  .strictObject({
    clientOrderId: ClientOrderIdSchema,
    instrumentId: UuidSchema,
    side: PositionSideSchema,
    type: z.enum(['market', 'limit']),
    quantity: PositiveDecimalSchema,
    leverage: LeverageSchema,
    limitPrice: PositiveDecimalSchema.optional(),
    stop: PositiveDecimalSchema.optional(),
    target: PositiveDecimalSchema.optional(),
    /** Set when "Practise this setup" filled in the ticket. */
    setupId: UuidSchema.optional(),
  })
  .refine(limitPriceRule, {
    message: 'a limit order needs a limit price, and a market order takes none',
    path: ['limitPrice'],
  });
export type PlaceFuturesOrderRequest = z.infer<typeof PlaceFuturesOrderRequestSchema>;

/** `POST /practice/futures/positions/{id}/close`: a reduce-only order for all or part of a position. */
export const CloseFuturesPositionRequestSchema = z
  .strictObject({
    clientOrderId: ClientOrderIdSchema,
    type: z.enum(['market', 'limit']),
    /** Omitted: all of it. */
    quantity: PositiveDecimalSchema.optional(),
    limitPrice: PositiveDecimalSchema.optional(),
  })
  .refine(limitPriceRule, {
    message: 'a limit order needs a limit price, and a market order takes none',
    path: ['limitPrice'],
  });
export type CloseFuturesPositionRequest = z.infer<typeof CloseFuturesPositionRequestSchema>;

export const FuturesPositionsQuerySchema = PageQuerySchema.extend({
  status: z.enum(['open', 'done', 'all']).default('open'),
});

/**
 * Which futures account a request means: the one on Binance, or on the replay venue (the stand-in
 * the end-to-end tests trade on). One futures account per user and venue, opened on first use.
 */
export const FuturesVenueQuerySchema = z.object({ venue: z.enum(FUTURES_VENUES).default('binance') });
export const FuturesResetRequestSchema = z.strictObject({ venue: z.enum(FUTURES_VENUES) });

/** `practice.position` on the `practice` channel: a futures position that changed. */
export const PracticePositionMessageSchema = z.object({ position: FuturesPositionSchema });

/** Admin settings (`/admin/settings/practice`): fees per venue, the starting balances, and futures. */
export const PracticeSettingsSchema = z.strictObject({
  fees: z.record(VenueSchema, FeeRatesSchema),
  startingBalances: z.record(VenueSchema, z.record(z.string(), PositiveDecimalSchema)),
  /** Phase 18: absent until an admin sets it, and then DEFAULT_FUTURES_SETTINGS applies. */
  futures: FuturesSettingsSchema.optional(),
});
export type PracticeSettings = z.infer<typeof PracticeSettingsSchema>;

/** The futures settings in force: the stored ones, or the defaults. */
export const futuresSettingsOf = (s: Pick<PracticeSettings, 'futures'> | null | undefined): FuturesSettings =>
  s?.futures ?? DEFAULT_FUTURES_SETTINGS;

/**
 * Defaults until an admin changes them (ADR 021), and 10,000 in each venue's quote currency
 * (decision T4). Fees as reported in November 2026 for the lowest tier: Binance spot 0.1 % maker and
 * taker; Coinbase Advanced 0.5 % maker and 0.9 % taker for US accounts since its September 2026
 * schedule. They vary by region and account.
 */
export const DEFAULT_PRACTICE_SETTINGS: PracticeSettings = {
  fees: {
    binance: { maker: '0.001', taker: '0.001' },
    coinbase: { maker: '0.005', taker: '0.009' },
    replay: { maker: '0.001', taker: '0.001' },
  },
  startingBalances: {
    binance: { USDT: '10000' },
    coinbase: { USD: '10000' },
    replay: { USDT: '10000', USD: '10000' },
  },
};

/** Messages on the per-user `practice` channel. */
export const PracticeOrderMessageSchema = z.object({ order: PracticeOrderSchema });
export const PracticeFillMessageSchema = z.object({ fill: PracticeFillSchema, order: PracticeOrderSchema });
export const PracticeAccountMessageSchema = z.object({ account: PracticeAccountSchema });
export const PracticeSnapshotSchema = z.object({
  accounts: z.array(PracticeAccountSchema),
  openOrders: z.array(PracticeOrderSchema),
});
export type PracticeSnapshot = z.infer<typeof PracticeSnapshotSchema>;

// ---------------------------------------------------------------------------------------------
// Automatic practice trading (Phase 16, REQUIREMENTS §11 revision 5, ADR 022)
// ---------------------------------------------------------------------------------------------

/**
 * A user's rules for automatic practice trading. On a confirmed bullish setup that matches them it
 * places a practice limit buy at the entry, with a stop at the invalidation and a target at target 1,
 * sized at `riskPct` of the free quote balance. Practice balances only; the AI never decides.
 */
/**
 * How each automatic buy is sized (changed 2026-11-16, at the owner's request): `fixed` spends about
 * a fixed amount of the pair's quote currency; `risk` puts the risk per trade of the free balance at
 * risk, by the position-size calculator.
 */
export const AUTO_SIZINGS = ['fixed', 'risk'] as const;
export const AutoSizingSchema = z.enum(AUTO_SIZINGS);
export type AutoSizing = z.infer<typeof AutoSizingSchema>;

export const AutoRulesSchema = z.strictObject({
  /** The practice account it trades. */
  venue: VenueSchema,
  /** The pairs it may trade; empty: every monitored pair on the venue. */
  instrumentIds: z.array(UuidSchema).max(50),
  patterns: z.array(PatternSchema).min(1),
  /** The setup's checklist score, 0–100. */
  minScore: z.number().min(0).max(100),
  /** Target 1's distance over the stop's, at least. */
  minReward: z.number().min(0.5).max(10),
  /**
   * How each buy is sized. Rules saved before 2026-11-16 have no `sizing`: they keep `risk`, as
   * they were saved. New rules start from DEFAULT_AUTO_RULES (`fixed`).
   */
  sizing: AutoSizingSchema.default('risk'),
  /** With `fixed`: what each buy spends, in the pair's quote currency (USDT on Binance, USD on Coinbase). */
  amount: z.number().min(1).max(100_000).default(10),
  /** With `risk`: percent of the free quote balance put at risk per trade. */
  riskPct: z.number().min(0.1).max(2),
  maxOpenTrades: z.number().int().min(1).max(10),
  maxOrdersPerDay: z.number().int().min(1).max(50),
  /** Percent of the period's starting quote balance lost in a UTC day before it pauses until 00:00. */
  dailyLossPct: z.number().min(1).max(10),
  /**
   * Futures rules only (Phase 18, ADR 029): the sides it opens, longs on bullish setups and shorts on
   * bearish ones. Absent on spot rules, which buy on bullish setups only.
   */
  directions: z.array(PositionSideSchema).min(1).max(2).optional(),
  /** Futures rules only: each position's leverage, 1–5. */
  leverage: LeverageSchema.optional(),
});
export type AutoRules = z.infer<typeof AutoRulesSchema>;

/** The kinds of automatic trading a user may run: one on each kind of practice account. */
export const AUTO_STRATEGY_KINDS = PRACTICE_ACCOUNT_KINDS;
export const AutoStrategyKindSchema = PracticeAccountKindSchema;
export type AutoStrategyKind = PracticeAccountKind;

/**
 * Proposal 002's recommended defaults (decisions A4 and A5), with each buy a fixed 10 of the quote
 * currency since 2026-11-16 (the owner's choice); 1 % risk per trade stays as the other choice.
 */
export const DEFAULT_AUTO_RULES: AutoRules = {
  venue: 'binance',
  instrumentIds: [],
  patterns: [...PATTERN_NAMES],
  minScore: 70,
  minReward: 2,
  sizing: 'fixed',
  amount: 10,
  riskPct: 1,
  maxOpenTrades: 3,
  maxOrdersPerDay: 10,
  dailyLossPct: 3,
};

/**
 * Automatic futures trading's defaults (proposal 005: F6 "up and down", F4 1× by default, F8 the
 * fixed amount as margin): longs and shorts at 1×, on Binance, with the spot defaults otherwise.
 */
export const DEFAULT_FUTURES_AUTO_RULES: AutoRules = {
  ...DEFAULT_AUTO_RULES,
  directions: ['long', 'short'],
  leverage: 1,
};

/**
 * Why a confirmed setup was not traded (ADR 022, checked in this order). `direction` and
 * `liquidation` concern automatic futures trading only (ADR 029).
 */
export const AUTO_SKIP_REASONS = [
  'paused',
  'pair',
  'pattern',
  'direction',
  'not_live',
  'data_gap',
  'score',
  'reward',
  'liquidation',
  'open_limit',
  'daily_orders',
  'size',
  'balance',
] as const;
export const AutoSkipReasonSchema = z.enum(AUTO_SKIP_REASONS);
export type AutoSkipReason = z.infer<typeof AutoSkipReasonSchema>;

export const AUTO_SKIP_TEXT: Readonly<Record<AutoSkipReason, string>> = {
  paused: 'Paused for the day: the daily loss limit was reached.',
  pair: 'Not one of the pairs in your rules.',
  pattern: 'Not one of the patterns in your rules.',
  direction: 'Your futures rules do not trade this side (long on bullish setups, short on bearish ones).',
  not_live:
    'Not a live decision: found while the analysis was warming up or catching up, or a mandatory checklist item failed.',
  data_gap: 'The setup was decided over a gap in the market data.',
  score: 'Its checklist score is below your minimum.',
  reward: 'Its reward for the risk at target 1 is below your minimum, or its levels are incomplete.',
  liquidation:
    'At your leverage the position would be liquidated before its stop: the stop is at or beyond the liquidation price.',
  open_limit: 'Already at your limit of open automatic trades, or one is open on this pair.',
  daily_orders: 'Already at your limit of automatic orders today.',
  size: 'At your amount or risk per trade, the order is below the pair’s minimum order.',
  balance: 'Not enough free practice balance for the order and its fees.',
};

/**
 * `placed`; `skipped` with an AUTO_SKIP_REASONS reason; `refused` by the order checks (a
 * REFUSAL_REASONS reason); `cancelled`: the setup ended before the buy filled.
 */
export const AUTO_DECISION_OUTCOMES = ['placed', 'skipped', 'refused', 'cancelled'] as const;

export const AUTO_TESTNET_STATES = ['pending', 'sent', 'not_sent'] as const;

export const AutoDecisionTestnetSchema = z.object({
  state: z.enum(AUTO_TESTNET_STATES),
  /** Why it was not sent (TESTNET_AUTO_REASONS in the test-network contracts). */
  reason: z.string().nullable(),
  /** The test-network buy it made. */
  orderId: UuidSchema.nullable(),
  /** How far the test network's price was from the live market's when it was checked, in %. */
  priceGapPct: DecimalSchema.nullable(),
});
export type AutoDecisionTestnet = z.infer<typeof AutoDecisionTestnetSchema>;

export const AutoDecisionSchema = z.object({
  id: UuidSchema,
  setupId: UuidSchema,
  instrumentId: UuidSchema,
  pattern: PatternSchema,
  outcome: z.enum(AUTO_DECISION_OUTCOMES),
  reason: z.string().nullable(),
  orderId: UuidSchema.nullable(),
  /** The buy it placed (or that was refused, or cancelled): its size and its three prices. */
  order: z
    .object({
      quantity: DecimalSchema,
      limitPrice: DecimalSchema,
      stop: DecimalSchema.nullable(),
      target: DecimalSchema.nullable(),
    })
    .nullable(),
  /** The rules' version the decision used. */
  strategyVersion: z.number().int().nonnegative(),
  decidedAt: TsSchema,
  /** The automatic trading that decided: `futures` (Phase 18) or `spot`. */
  kind: AutoStrategyKindSchema.default('spot'),
  /** Futures only: the side it would open, `long` on a bullish setup and `short` on a bearish one. */
  direction: PositionSideSchema.nullable().default(null),
  /**
   * A placed buy's copy on the test network (ADR 028), for a user who switched it on: `pending`
   * until the broker's test-network desk takes it up, then `sent` (with the test-network buy) or
   * `not_sent` (with a reason from TESTNET_AUTO_REASONS). Null when the copy was off.
   */
  testnet: AutoDecisionTestnetSchema.nullable().default(null),
});
export type AutoDecision = z.infer<typeof AutoDecisionSchema>;

/**
 * Why the test-network copy cannot be switched on: automatic practice trading is off, its rules use
 * the Coinbase account, the user has no verified test-network key, or the server has the test
 * network switched off.
 */
export const AUTO_TESTNET_UNAVAILABLE = [
  'automatic_off',
  'not_binance',
  'no_key',
  'test_network_off',
] as const;
export type AutoTestnetUnavailable = (typeof AUTO_TESTNET_UNAVAILABLE)[number];

export const AUTO_TESTNET_UNAVAILABLE_TEXT: Readonly<Record<AutoTestnetUnavailable, string>> = {
  automatic_off: 'Switch on automatic practice trading first: the test network copies its buys.',
  not_binance:
    'The test network has only Binance’s pairs: your automatic trading uses another practice account.',
  no_key: 'Connect your test-network key first, on the Binance test network tab.',
  test_network_off: 'The test network is switched off on this server.',
};

/** `GET /practice/automatic`, and `GET /practice/automatic/futures` (Phase 18). */
export const PracticeStrategySchema = z.object({
  /** `futures`: automatic futures trading, on the futures practice account (ADR 029). */
  kind: AutoStrategyKindSchema.default('spot'),
  enabled: z.boolean(),
  rules: AutoRulesSchema,
  /** Raised by every change; a change names the version it was based on. */
  version: z.number().int().nonnegative(),
  /** Set while the daily loss limit pauses it. */
  pausedUntil: TsSchema.nullable(),
  updatedAt: TsSchema.nullable(),
  /** Since 00:00 UTC: automatic buys placed, and the result of the automatic trades closed. */
  today: z.object({ orders: z.number().int().nonnegative(), result: DecimalSchema, asset: z.string() }),
  /** The copy of its buys on the test network (ADR 028): the second switch, and whether it can be on. */
  testnet: z
    .object({
      enabled: z.boolean(),
      available: z.boolean(),
      unavailableReason: z.enum(AUTO_TESTNET_UNAVAILABLE).nullable(),
    })
    .default({ enabled: false, available: false, unavailableReason: 'automatic_off' }),
});
export type PracticeStrategy = z.infer<typeof PracticeStrategySchema>;

/** `PUT /practice/automatic`: the rules, against the version they were read at. */
export const UpdateAutoRulesRequestSchema = z.strictObject({
  version: z.number().int().nonnegative(),
  rules: AutoRulesSchema,
});
export type UpdateAutoRulesRequest = z.infer<typeof UpdateAutoRulesRequestSchema>;

/** `POST /practice/automatic/on`: switching on confirms the rules the user saw, at their version. */
export const AutoSwitchOnRequestSchema = z.strictObject({ version: z.number().int().nonnegative() });
export type AutoSwitchOnRequest = z.infer<typeof AutoSwitchOnRequestSchema>;

export const AutoDecisionsQuerySchema = PageQuerySchema;

/**
 * `practice.automatic` on the `practice` channel: a decision, a pause, a stop, or (automatic futures
 * trading) its positions closed by "Close all". `kind` says which automatic trading; `spot` when absent.
 */
export const PracticeAutomaticMessageSchema = z.discriminatedUnion('event', [
  z.object({ event: z.literal('decision'), decision: AutoDecisionSchema }),
  /** `at`: when the trade that reached the daily loss limit closed. */
  z.object({
    event: z.literal('paused'),
    at: TsSchema,
    until: TsSchema,
    result: DecimalSchema,
    asset: z.string(),
    kind: AutoStrategyKindSchema.default('spot'),
  }),
  z.object({
    event: z.literal('stopped'),
    cancelled: z.number().int().nonnegative(),
    kind: AutoStrategyKindSchema.default('spot'),
  }),
  z.object({
    event: z.literal('closed'),
    kind: z.literal('futures'),
    /** How many automatic positions "Close all" sent market orders for. */
    closed: z.number().int().nonnegative(),
  }),
]);
export type PracticeAutomaticMessage = z.infer<typeof PracticeAutomaticMessageSchema>;
/**
 * A message or decision as a sender may write it: the defaulted fields (`kind`, `direction`) may be
 * left out, so spot messages keep the shape they had before Phase 18.
 */
export type PracticeAutomaticMessageInput = z.input<typeof PracticeAutomaticMessageSchema>;
export type AutoDecisionInput = z.input<typeof AutoDecisionSchema>;
