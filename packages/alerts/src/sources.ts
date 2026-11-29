import type {
  AlertConditionKind,
  AutoDecision,
  FeedHealthEvent,
  Impact,
  Instrument,
  LevelType,
  Pattern,
  SetupState,
  SmcAlertEvent,
  TestnetOrder,
  Tf,
  ZoneType,
} from '@cip/contracts';
import { dec } from '@cip/domain';

/** The instrument a source concerns, as alert messages name it. */
export interface InstrumentRef {
  id: string;
  venue: Instrument['venue'];
  /** The display name, e.g. "BTC · Binance BTC/USDT". */
  name: string;
}

/**
 * What happened to an automatic trade's copy on the test network (ADR 028): its buy was placed on the
 * test exchange, filled, or not sent there; its exit sold by the stop, the target or at market; or it
 * was left with no exit.
 */
export const TESTNET_AUTO_EVENTS = [
  'placed',
  'filled',
  'exit_stop',
  'exit_target',
  'exit_market',
  'no_exit',
  'not_sent',
] as const;
export type TestnetAutoEvent = (typeof TESTNET_AUTO_EVENTS)[number];

/** What a source event was decided from, for the `late` label (rulebook §8 `late_detection`). */
interface Decided {
  /** When the deciding candle closed (or the event happened). */
  decidedAt: number;
  /** When it was processed. */
  processedAt: number;
}

/**
 * One normalised source event (ADR 020). The analyzer builds these from tickers, `an:events`,
 * `md:events`, the spread, the calendar and the gold-market sessions; the dry run builds them from
 * stored history. Every `at` is epoch ms.
 */
export type AlertSource =
  | { kind: 'price'; instrument: InstrumentRef; at: number; price: string }
  | ({
      kind: 'indicator';
      instrument: InstrumentRef;
      tf: Tf;
      /** Open time of the closed candle. */
      candleTime: number;
      at: number;
      values: Record<'rsi' | 'macd_hist' | 'volume_z' | 'atr', number | null>;
    } & Decided)
  | ({
      kind: 'smc';
      instrument: InstrumentRef;
      tf: Tf;
      event: SmcAlertEvent;
      /** The detection's id (a sweep, a structure event, or the zone for `poi_entry`). */
      id: string;
      at: number;
      price: string;
      direction: 'bullish' | 'bearish' | null;
      levelType: LevelType | null;
      zoneType: ZoneType | null;
    } & Decided)
  | ({
      kind: 'setup';
      instrument: InstrumentRef;
      tf: Tf;
      setupId: string;
      pattern: Pattern;
      direction: 'bullish' | 'bearish';
      toState: SetupState;
      score: number;
      at: number;
    } & Decided)
  /** `bps`: (Coinbase − Binance) / Binance × 10⁴, as the ingestor stores it. */
  | { kind: 'spread'; baseAsset: 'PAXG'; at: number; bps: number }
  | {
      kind: 'economic_event';
      at: number;
      event: { id: string; title: string; scheduledAt: number; impact: Impact; currency: string };
    }
  | { kind: 'gold_session'; at: number; change: 'open' | 'close'; boundaryAt: number }
  | {
      kind: 'large_trade';
      instrument: InstrumentRef;
      id: string;
      at: number;
      side: 'buy' | 'sell';
      price: string;
      usd: string;
      processedAt: number;
    }
  | {
      kind: 'wall';
      instrument: InstrumentRef;
      id: string;
      at: number;
      event: 'appeared' | 'pulled' | 'filled';
      side: 'bid' | 'ask';
      price: string;
      usd: string;
      processedAt: number;
    }
  | {
      kind: 'feed';
      instrument: InstrumentRef;
      id: string;
      at: number;
      event: FeedHealthEvent;
      detail: string;
      processedAt: number;
    }
  /**
   * One of a user's practice orders (ADR 021): a buy or sell that ended with fills (`order_done`), a
   * stop or target that sold, or a buy their automatic practice trading placed (`auto_placed`, ADR
   * 022: what it placed, at its limit price). Only the order's owner's rules may match it.
   */
  | {
      kind: 'practice';
      userId: string;
      instrument: InstrumentRef;
      at: number;
      /**
       * `liquidated` (simulated futures, Phase 18): one of the user's futures positions was
       * liquidated; `orderId` is then the position's id and `price` its liquidation price.
       */
      event: 'order_done' | 'stop_filled' | 'target_filled' | 'auto_placed' | 'liquidated';
      orderId: string;
      side: 'buy' | 'sell';
      /** What it filled, and at what average price. */
      quantity: string;
      price: string;
      /** When the analyzer read it: a fill read long after (a catch-up) is labelled late. */
      processedAt: number;
      /**
       * Simulated futures only (ADR 029): the position's side, whether the order only reduced it,
       * and an opening order's (or the position's) leverage.
       */
      futures?: { position: 'long' | 'short'; reduceOnly: boolean; leverage: number | null };
    }
  /**
   * A user's automatic practice trading paused at their daily loss limit (ADR 022), until `until`
   * (00:00 UTC). Only its owner's rules may match it.
   */
  | {
      kind: 'practice_pause';
      userId: string;
      at: number;
      until: number;
      /** The day's result of its closed trades, in `asset`. */
      result: string;
      asset: string;
      processedAt: number;
    }
  /**
   * The test network's copy of one of a user's automatic practice buys (ADR 028), on test funds: see
   * TESTNET_AUTO_EVENTS. The instrument is the live Binance pair with the order's symbol. Only the
   * order's owner's rules may match it.
   */
  | {
      kind: 'testnet_auto';
      userId: string;
      instrument: InstrumentRef;
      at: number;
      event: TestnetAutoEvent;
      /** The test-network order: the buy, or the exit's leg that sold. Null for `not_sent`. */
      orderId: string | null;
      /** The automatic practice decision it copies, and that decision's setup. */
      decisionId: string | null;
      setupId: string | null;
      side: 'buy' | 'sell';
      /**
       * `placed`: what the buy is for, at its limit price. `not_sent`: the practice buy's size and
       * limit price. Otherwise what was bought or sold, at its average price.
       */
      quantity: string | null;
      price: string | null;
      /** A buy or exit leg that ended after a part fill: the rest was cancelled. */
      partial: boolean;
      /** `not_sent`: a TESTNET_AUTO_REASONS reason. `no_exit`: a TESTNET_NO_EXIT_REASONS one. */
      reason: string | null;
      processedAt: number;
    };

export type AlertSourceKind = AlertSource['kind'];

/** Which source each condition kind reads. */
export const SOURCE_OF: Readonly<Record<AlertConditionKind, AlertSourceKind>> = {
  price_cross: 'price',
  price_change_pct: 'price',
  indicator_threshold: 'indicator',
  volume_anomaly: 'indicator',
  smc_event: 'smc',
  setup_transition: 'setup',
  spread_threshold: 'spread',
  economic_event_upcoming: 'economic_event',
  gold_market_session: 'gold_session',
  large_trade: 'large_trade',
  wall: 'wall',
  feed_health: 'feed',
  practice_order_filled: 'practice',
  practice_exit: 'practice',
  practice_auto_order: 'practice',
  practice_auto_paused: 'practice_pause',
  testnet_auto_order: 'testnet_auto',
};

/** Rulebook §8 `late_detection`: processed more than 120 s after the deciding candle closed. */
export const LATE_AFTER_MS = 120_000;

/** Whether the source was decided by catch-up processing (criterion 8.5). */
export function isLate(source: AlertSource): boolean {
  switch (source.kind) {
    case 'indicator':
    case 'smc':
    case 'setup':
      return source.processedAt - source.decidedAt > LATE_AFTER_MS;
    case 'large_trade':
    case 'wall':
    case 'feed':
    case 'practice':
    case 'practice_pause':
    case 'testnet_auto':
      return source.processedAt - source.at > LATE_AFTER_MS;
    default:
      // Tickers, the spread and the clock are evaluated as they happen.
      return false;
  }
}

/** A test-network order that ended before it filled in whole: it may have filled in part. */
const ENDED_EARLY = new Set<TestnetOrder['status']>(['cancelled', 'expired']);

/**
 * The sources one automatic test-network order gives, as it stands (ADR 028). Its buy: `placed` once
 * the test exchange has it (open, or filled in part or whole); `filled` once it filled, or ended
 * after a part fill; `no_exit` when it bought something but has no exit. An exit's leg: `exit_stop`,
 * `exit_target` or `exit_market` once it sold (or ended after a part sale). Manual orders give
 * none. The live alerts and the dry run read orders through this one function, and each rule's
 * dedupe key keeps every outcome to one alert however often the order is read.
 */
export function testnetAutoSources(
  userId: string,
  order: TestnetOrder,
  instrument: InstrumentRef,
  processedAt: number,
): AlertSource[] {
  if (order.source !== 'auto') return [];
  const traded = dec(order.executedQuantity).gt(0);
  const ended = order.status === 'filled' || (traded && ENDED_EARLY.has(order.status));
  const base = {
    kind: 'testnet_auto' as const,
    userId,
    instrument,
    orderId: order.id,
    decisionId: order.decisionId,
    setupId: order.setupId,
    side: order.side,
    processedAt,
  };
  const done = {
    at: order.updatedAt,
    quantity: order.executedQuantity,
    price: order.averagePrice,
    partial: order.status !== 'filled',
    reason: null,
  };
  if (order.role !== 'entry') return ended ? [{ ...base, ...done, event: order.role }] : [];
  const sources: AlertSource[] = [];
  if (traded || order.status === 'open' || order.status === 'partially_filled')
    sources.push({
      ...base,
      at: order.sentAt ?? order.updatedAt,
      event: 'placed',
      quantity: order.quantity,
      price: order.limitPrice,
      partial: false,
      reason: null,
    });
  if (ended) sources.push({ ...base, ...done, event: 'filled' });
  if (order.noExit)
    sources.push({ ...base, ...done, event: 'no_exit', partial: false, reason: order.noExit });
  return sources;
}

/**
 * An automatic practice buy whose copy was not sent to the test network (ADR 028), with the reason;
 * null for any other decision. `at` is when that was decided.
 */
export function testnetNotSentSource(
  userId: string,
  decision: Pick<AutoDecision, 'id' | 'setupId' | 'order' | 'testnet'>,
  instrument: InstrumentRef,
  at: number,
  processedAt: number,
): AlertSource | null {
  if (decision.testnet?.state !== 'not_sent') return null;
  return {
    kind: 'testnet_auto',
    userId,
    instrument,
    at,
    event: 'not_sent',
    orderId: null,
    decisionId: decision.id,
    setupId: decision.setupId,
    side: 'buy',
    quantity: decision.order?.quantity ?? null,
    price: decision.order?.limitPrice ?? null,
    partial: false,
    reason: decision.testnet.reason,
    processedAt,
  };
}
