import { z } from 'zod';
import { PageQuerySchema, TsSchema, UuidSchema } from './common.js';
import { DecimalSchema } from './market.js';
import { OrderSideSchema } from './practice.js';

/**
 * Orders on Binance's Spot Test Network (Phase 15, REQUIREMENTS §11 revision 7, ADR 027): real orders
 * on the venue's test exchange, paid for with test funds that are worth nothing. Only the broker's
 * test-network adapter talks to the venue; the api stores what a person asks for and appends a
 * command. No order ever reaches a production exchange.
 */

/** The banner every test-network screen carries (TRD-17), unlike the practice banner. */
export const TESTNET_BANNER =
  'Test network: test funds. Orders go to Binance’s test exchange; no real money.';
/** How the venue is named on every test-network screen and result. */
export const TESTNET_VENUE_NAME = 'Binance Spot Test Network';
/** Limits and values are counted in this asset: every test-network pair is quoted in it. */
export const TESTNET_QUOTE = 'USDT';

/** Broker → api: the test network's state (`testnet:status`), a JSON string kept in Valkey. */
export const TESTNET_STATUS_KEY = 'testnet:status';
/** Broker → api: the test network's pairs and their order rules, as the venue lists them. */
export const TESTNET_PAIRS_KEY = 'testnet:pairs';
/** Broker → api: a pair's book on the test network (its own prices, not the live exchange's). */
export const testnetBookKey = (symbol: string) => `testnet:book:${symbol}`;
/** Broker → api: one user's connection to the venue. */
export const testnetUserKey = (userId: string) => `testnet:user:${userId}`;

// ---------------------------------------------------------------- keys

/**
 * `created`: the server made the key pair and shows its public half; `registered`: the user entered
 * the API key the venue gave for it; `verified`: the broker signed in to the venue with it;
 * `rejected`: the venue refused it (the reason says why).
 */
export const TESTNET_KEY_STATUSES = ['created', 'registered', 'verified', 'rejected'] as const;
export const TestnetKeyStatusSchema = z.enum(TESTNET_KEY_STATUSES);
export type TestnetKeyStatus = z.infer<typeof TestnetKeyStatusSchema>;

/** The venue's API keys are letters and digits (64 on Binance). */
export const TestnetApiKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9]{16,128}$/, 'an API key is 16 to 128 letters and digits');

/** `PUT /testnet/key/api-key`: the API key the venue gave for the public key. Never returned. */
export const RegisterTestnetApiKeyRequestSchema = z.strictObject({ apiKey: TestnetApiKeySchema });
export type RegisterTestnetApiKeyRequest = z.infer<typeof RegisterTestnetApiKeyRequestSchema>;

/** `POST /testnet/key`: make the key pair; `replace` makes a new one in place of the old. */
export const CreateTestnetKeyRequestSchema = z.strictObject({ replace: z.boolean().default(false) });

export const TestnetKeySchema = z.object({
  status: TestnetKeyStatusSchema,
  /** The Ed25519 public key in PEM: the only half that ever leaves the server. */
  publicKey: z.string(),
  /** A short fingerprint of the API key entered (`sha256:` and 12 hex), so the user can recognise it. */
  apiKeyFingerprint: z.string().nullable(),
  /** Why the venue refused the key, in words. */
  statusReason: z.string().nullable(),
  /** The venue allows the key to trade (null until signed in). */
  canTrade: z.boolean().nullable(),
  verifiedAt: TsSchema.nullable(),
  createdAt: TsSchema,
});
export type TestnetKey = z.infer<typeof TestnetKeySchema>;

// ---------------------------------------------------------------- the venue's state

export const TestnetConnectionStateSchema = z.enum(['off', 'connecting', 'connected', 'disconnected']);
export type TestnetConnectionState = z.infer<typeof TestnetConnectionStateSchema>;

/** `testnet:status`: what the broker sees of the venue (refreshed every few seconds). */
export const TestnetVenueStatusSchema = z.object({
  /** `off`: the broker's test-network adapter is switched off on this server. */
  state: TestnetConnectionStateSchema,
  /** Where users register their public key (the venue's own site). */
  site: z.string().nullable(),
  /** A local stand-in of the test network instead of the venue (tests and CI). */
  standIn: z.boolean(),
  pairs: z.array(z.string()),
  /** The venue's request-weight use this minute, and its limit. */
  weightUsed: z.number().int().nonnegative().nullable(),
  weightLimit: z.number().int().nonnegative().nullable(),
  lastError: z.string().nullable(),
  at: TsSchema,
});
export type TestnetVenueStatus = z.infer<typeof TestnetVenueStatusSchema>;

/** `testnet:user:{id}`: one user's connection (signed in, and receiving their order updates). */
export const TestnetUserConnectionSchema = z.object({
  state: TestnetConnectionStateSchema,
  since: TsSchema.nullable(),
  lastError: z.string().nullable(),
  /** When the last reconciliation with the venue finished. */
  reconciledAt: TsSchema.nullable(),
});
export type TestnetUserConnection = z.infer<typeof TestnetUserConnectionSchema>;

/** A pair on the test network, with the venue's order rules (its `exchangeInfo`). */
export const TestnetPairSchema = z.object({
  symbol: z.string(),
  base: z.string(),
  quote: z.string(),
  tickSize: DecimalSchema,
  stepSize: DecimalSchema,
  minQty: DecimalSchema,
  maxQty: DecimalSchema,
  minNotional: DecimalSchema,
  /** The live pair with the same assets on Binance, for links (null when the platform has none). */
  instrumentId: UuidSchema.nullable(),
});
export type TestnetPair = z.infer<typeof TestnetPairSchema>;

/** A pair's book on the test network: its own prices, which differ from the live exchange's. */
export const TestnetBookSchema = z.object({
  symbol: z.string(),
  bids: z.array(z.tuple([DecimalSchema, DecimalSchema])),
  asks: z.array(z.tuple([DecimalSchema, DecimalSchema])),
  /** When the broker received it from the venue. */
  at: TsSchema,
});
export type TestnetBook = z.infer<typeof TestnetBookSchema>;

// ---------------------------------------------------------------- limits and the kill switch

/** Checked on the server before an order leaves (TRD-16). Values are in USDT. */
export const TestnetLimitsSchema = z.strictObject({
  /** An order's value: quantity × its limit price, or × the venue's best opposite price for a market order. */
  maxOrderValue: DecimalSchema.refine((v) => Number(v) > 0, 'must be above zero'),
  /** Orders open on the venue at once (new, sending, open, partly filled or unknown). */
  maxOpenOrders: z.number().int().min(1).max(200),
  /** The day's realised loss (UTC day, after fees); new buys are refused once it is reached. */
  dailyLossLimit: DecimalSchema.refine((v) => Number(v) > 0, 'must be above zero'),
});
export type TestnetLimits = z.infer<typeof TestnetLimitsSchema>;

/** The defaults you chose (2026-11-22): 100 USDT per order, 5 open orders, 200 USDT of losses a day. */
export const DEFAULT_TESTNET_LIMITS: TestnetLimits = {
  maxOrderValue: '100',
  maxOpenOrders: 5,
  dailyLossLimit: '200',
};

/** `GET/PUT /admin/settings/testnet` (`settings.manage`, audited). */
export const TestnetSettingsSchema = z.strictObject({ limits: TestnetLimitsSchema });
export type TestnetSettings = z.infer<typeof TestnetSettingsSchema>;

export const TestnetKillSwitchSchema = z.object({
  on: z.boolean(),
  changedAt: TsSchema.nullable(),
  changedBy: UuidSchema.nullable(),
});
export type TestnetKillSwitch = z.infer<typeof TestnetKillSwitchSchema>;

/** `POST /admin/testnet/kill-switch`: on cancels every open test order and blocks new ones. */
export const TestnetKillSwitchRequestSchema = z.strictObject({ on: z.boolean() });

// ---------------------------------------------------------------- orders

/**
 * `new`: stored by the api, not yet taken up by the broker. `sending`: on its way to the venue.
 * `unknown`: sent, with no answer (a cut, a timeout): reconciled with the venue, never sent again.
 * `not_placed`: the venue confirmed it never received it. `reset`: lost in a reset of the test
 * network. The rest are the venue's own states.
 */
export const TESTNET_ORDER_STATUSES = [
  'new',
  'sending',
  'unknown',
  'open',
  'partially_filled',
  'filled',
  'cancelled',
  'expired',
  'rejected',
  'refused',
  'not_placed',
  'reset',
] as const;
export const TestnetOrderStatusSchema = z.enum(TESTNET_ORDER_STATUSES);
export type TestnetOrderStatus = z.infer<typeof TestnetOrderStatusSchema>;

/** Orders that may still change on the venue. */
export const LIVE_TESTNET_STATUSES = ['new', 'sending', 'unknown', 'open', 'partially_filled'] as const;
export const isLiveTestnetStatus = (s: TestnetOrderStatus): boolean =>
  (LIVE_TESTNET_STATUSES as readonly string[]).includes(s);

/** Why the platform refused an order before it left (TRD-16), shown to the user. */
export const TESTNET_REFUSAL_REASONS = [
  'over_order_value',
  'too_many_open_orders',
  'daily_loss',
  'kill_switch',
  'not_connected',
  'not_test_pair',
  'no_price',
  'price_step',
  'quantity_step',
  'min_value',
  'quantity_range',
  'rate_limited',
] as const;
export const TestnetRefusalReasonSchema = z.enum(TESTNET_REFUSAL_REASONS);
export type TestnetRefusalReason = z.infer<typeof TestnetRefusalReasonSchema>;

export const TESTNET_REFUSAL_TEXT: Readonly<Record<TestnetRefusalReason, string>> = {
  over_order_value: 'The order is worth more than the most a test-network order may be.',
  too_many_open_orders: 'You already have the most open test-network orders allowed.',
  daily_loss: 'Today’s test-network losses reached the daily limit: new buys wait until 00:00 UTC.',
  kill_switch: 'An admin has stopped test-network orders (kill switch).',
  not_connected: 'Your test-network key is not connected yet.',
  not_test_pair: 'This pair is not available on the test network.',
  no_price: 'The test network’s price for this pair is not known right now.',
  price_step: 'The price is not a whole number of the pair’s price steps on the test network.',
  quantity_step: 'The quantity is not a whole number of the pair’s quantity steps on the test network.',
  min_value: 'The order is worth less than the test network’s minimum order value.',
  quantity_range: 'The quantity is outside what the test network accepts for this pair.',
  rate_limited: 'The test network’s request limits were reached; try again in a moment.',
};

/**
 * Why an automatic buy was not copied to the test network (ADR 028): too late, its setup ended, the
 * copy was switched off, the gap between the test network's price and the live market's, or the
 * free test balance; or one of the order's own refusal reasons. ADR 028 gives the order they are
 * checked in.
 */
export const TESTNET_AUTO_REASONS = [
  'too_late',
  'setup_ended',
  'switched_off',
  'price_gap',
  'balance',
  ...TESTNET_REFUSAL_REASONS,
] as const;
export const TestnetAutoReasonSchema = z.enum(TESTNET_AUTO_REASONS);
export type TestnetAutoReason = z.infer<typeof TestnetAutoReasonSchema>;

export const TESTNET_AUTO_REASON_TEXT: Readonly<Record<TestnetAutoReason, string>> = {
  ...TESTNET_REFUSAL_TEXT,
  too_late: 'Too late: the platform took it up more than two minutes after the setup was confirmed.',
  setup_ended: 'The setup ended before the buy could be sent.',
  switched_off: 'The test-network copy was switched off.',
  price_gap: 'The test network’s price was more than 1 % from the live market’s.',
  balance: 'Not enough free test USDT for the buy and its fee.',
};

/** The most the test network's price may differ from the live market's for an automatic buy, in %. */
export const TESTNET_AUTO_MAX_GAP_PCT = 1;

/** Why an automatic buy that bought something has no exit on the test exchange (ADR 028). */
export const TESTNET_NO_EXIT_REASONS = ['stopped', 'kill_switch', 'refused', 'too_small'] as const;
export const TestnetNoExitReasonSchema = z.enum(TESTNET_NO_EXIT_REASONS);
export type TestnetNoExitReason = z.infer<typeof TestnetNoExitReasonSchema>;

export const TESTNET_NO_EXIT_TEXT: Readonly<Record<TestnetNoExitReason, string>> = {
  stopped: 'No exit: automatic trading was stopped. What was bought stays in your test balance.',
  kill_switch: 'No exit: an admin stopped test-network orders. What was bought stays in your test balance.',
  refused: 'No exit: the test network refused it. What was bought stays in your test balance.',
  too_small: 'No exit: too little was bought to sell on the test network.',
};

export const TESTNET_ORDER_TYPES = ['market', 'limit', 'stop_loss', 'limit_maker'] as const;
/** `manual`: placed on the page. `auto`: the copy of an automatic practice buy, or its exit (ADR 028). */
export const TESTNET_ORDER_SOURCES = ['manual', 'auto'] as const;
/** An automatic buy is the `entry`; its exit's legs are a stop and a target, or a market sell. */
export const TESTNET_ORDER_ROLES = ['entry', 'exit_stop', 'exit_target', 'exit_market'] as const;
export const TESTNET_LIST_STATUSES = [
  'new',
  'sending',
  'unknown',
  'open',
  'done',
  'cancelled',
  'rejected',
  'not_placed',
  'reset',
] as const;
export const TestnetListStatusSchema = z.enum(TESTNET_LIST_STATUSES);
export type TestnetListStatus = z.infer<typeof TestnetListStatusSchema>;

/** An automatic buy's exit: one order list on the test exchange, its stop and its target. */
export const TestnetExitSchema = z.object({
  listId: UuidSchema,
  status: TestnetListStatusSchema,
  quantity: DecimalSchema,
  stopPrice: DecimalSchema,
  targetPrice: DecimalSchema,
  /** Which half sold, once it is done. */
  soldBy: z.enum(['stop', 'target']).nullable(),
  venueError: z.string().nullable(),
});
export type TestnetExit = z.infer<typeof TestnetExitSchema>;

const PositiveDecimalSchema = DecimalSchema.refine((v) => Number(v) > 0, 'must be above zero');

/**
 * `POST /testnet/orders`: a market or limit order on the test network. `clientOrderId` makes a
 * retried submission return the same order instead of sending a second one.
 */
export const PlaceTestnetOrderRequestSchema = z
  .strictObject({
    clientOrderId: z.string().trim().min(8).max(64),
    symbol: z
      .string()
      .trim()
      .regex(/^[A-Z0-9]{5,20}$/, 'a pair such as BTCUSDT'),
    side: OrderSideSchema,
    type: z.enum(['market', 'limit']),
    quantity: PositiveDecimalSchema,
    limitPrice: PositiveDecimalSchema.optional(),
  })
  .refine((o) => (o.type === 'limit') === (o.limitPrice !== undefined), {
    message: 'a limit order needs a limit price, and a market order takes none',
    path: ['limitPrice'],
  });
export type PlaceTestnetOrderRequest = z.infer<typeof PlaceTestnetOrderRequestSchema>;

/** The last comparison of the platform's order with the venue's (criterion 15.1). */
export const TestnetVenueCheckSchema = z.object({
  checkedAt: TsSchema,
  /** The platform's status, filled quantity and filled value equal the venue's. */
  matches: z.boolean(),
  venue: z
    .object({
      status: z.string(),
      executedQuantity: DecimalSchema,
      cumulativeQuote: DecimalSchema,
      orderId: z.string(),
    })
    .nullable(),
  /** Set when the venue does not know the order. */
  note: z.string().nullable(),
});
export type TestnetVenueCheck = z.infer<typeof TestnetVenueCheckSchema>;

export const TestnetOrderSchema = z.object({
  id: UuidSchema,
  clientOrderId: z.string(),
  symbol: z.string(),
  side: OrderSideSchema,
  type: z.enum(TESTNET_ORDER_TYPES),
  quantity: DecimalSchema,
  limitPrice: DecimalSchema.nullable(),
  /** A stop leg's trigger price. */
  stopPrice: DecimalSchema.nullable().default(null),
  /** The value the limits were checked against, in USDT. */
  valueEstimate: DecimalSchema.nullable(),
  status: TestnetOrderStatusSchema,
  refusalReason: TestnetRefusalReasonSchema.nullable(),
  /** The venue's words when it rejected the order or a request failed. */
  venueError: z.string().nullable(),
  venueOrderId: z.string().nullable(),
  /** The venue's own status word (NEW, PARTIALLY_FILLED, FILLED, CANCELED, ...). */
  venueStatus: z.string().nullable(),
  executedQuantity: DecimalSchema,
  cumulativeQuote: DecimalSchema,
  /** Cumulative quote ÷ executed quantity; null before the first fill. */
  averagePrice: DecimalSchema.nullable(),
  cancelRequested: z.boolean(),
  check: TestnetVenueCheckSchema.nullable(),
  createdAt: TsSchema,
  sentAt: TsSchema.nullable(),
  updatedAt: TsSchema,
  /** ADR 028: who made it; an automatic one's setup, decision and part, and an exit leg's list. */
  source: z.enum(TESTNET_ORDER_SOURCES).default('manual'),
  setupId: UuidSchema.nullable().default(null),
  decisionId: UuidSchema.nullable().default(null),
  role: z.enum(TESTNET_ORDER_ROLES).default('entry'),
  orderListId: UuidSchema.nullable().default(null),
  /** An automatic buy's exit, once it has one. */
  exit: TestnetExitSchema.nullable().default(null),
  /** Why an automatic buy that bought something has no exit. */
  noExit: TestnetNoExitReasonSchema.nullable().default(null),
});
export type TestnetOrder = z.infer<typeof TestnetOrderSchema>;

export const TestnetOrdersQuerySchema = PageQuerySchema.extend({
  status: z.enum(['open', 'all']).default('all'),
});

export const TestnetFillSchema = z.object({
  orderId: UuidSchema,
  /** The venue's trade id on the pair. */
  tradeId: z.string(),
  symbol: z.string(),
  side: OrderSideSchema,
  price: DecimalSchema,
  quantity: DecimalSchema,
  quoteQuantity: DecimalSchema,
  commission: DecimalSchema,
  commissionAsset: z.string(),
  maker: z.boolean(),
  tradedAt: TsSchema,
});
export type TestnetFill = z.infer<typeof TestnetFillSchema>;

export const TestnetFillsQuerySchema = PageQuerySchema;

export const TestnetBalanceSchema = z.object({
  asset: z.string(),
  free: DecimalSchema,
  locked: DecimalSchema,
});

/** `GET /testnet/account`: the venue's balances of the pairs' assets, as last received. */
export const TestnetAccountSchema = z.object({
  balances: z.array(TestnetBalanceSchema),
  canTrade: z.boolean().nullable(),
  /** The venue's commission rates for this account (fractions), when known. */
  commission: z.object({ maker: DecimalSchema, taker: DecimalSchema }).nullable(),
  /** Today's realised loss on the test network after fees, in USDT (0 when ahead). */
  dayLoss: DecimalSchema,
  openOrders: z.number().int().nonnegative(),
  /** When the venue last reset the account's data, if the platform noticed one. */
  resetDetectedAt: TsSchema.nullable(),
  updatedAt: TsSchema.nullable(),
});
export type TestnetAccount = z.infer<typeof TestnetAccountSchema>;

/** `GET /testnet`: everything the test-network screen needs to start. */
export const TestnetOverviewSchema = z.object({
  venue: TestnetVenueStatusSchema,
  key: TestnetKeySchema.nullable(),
  connection: TestnetUserConnectionSchema,
  killSwitch: TestnetKillSwitchSchema,
  limits: TestnetLimitsSchema,
});
export type TestnetOverview = z.infer<typeof TestnetOverviewSchema>;

/** `testnet.order` on the `practice` channel. */
export const TestnetOrderMessageSchema = z.object({ order: TestnetOrderSchema });
/** `testnet.fill`: a fill and its order as it stands after it. */
export const TestnetFillMessageSchema = z.object({ fill: TestnetFillSchema, order: TestnetOrderSchema });
/** `testnet.account`: the balances changed. */
export const TestnetAccountMessageSchema = z.object({ account: TestnetAccountSchema });
/**
 * `testnet.status`: the user's key or connection changed, or the venue was reset (`reset` lists the
 * orders it lost).
 */
export const TestnetStatusMessageSchema = z.object({
  key: TestnetKeySchema.nullable(),
  connection: TestnetUserConnectionSchema,
  reset: z.object({ at: TsSchema, orderIds: z.array(UuidSchema) }).nullable(),
});
export type TestnetStatusMessage = z.infer<typeof TestnetStatusMessageSchema>;
