import { type AlertSource, type InstrumentRef, testnetAutoSources, testnetNotSentSource } from '@cip/alerts';
import {
  type FeedStatusEvent,
  type GapOpenedEvent,
  type IndicatorPoint,
  type LargeTrade,
  PracticeAutomaticMessageSchema,
  PracticeOrderMessageSchema,
  PracticePositionMessageSchema,
  type SetupTransitionMessage,
  type SmcEventMessage,
  type StructureEvent,
  type Sweep,
  TestnetOrderMessageSchema,
  type Tf,
  type Wall,
  type ZoneStatusChange,
} from '@cip/contracts';
import { dec, TF_MS } from '@cip/domain';

/**
 * Turns what the analyzer published, what the ingestor and jobs put on `md:events`, what the broker
 * puts on `practice:events`, and tickers into the alert evaluator's sources (ADR 020). Anything a
 * rule cannot match becomes nothing.
 */

/** What an actor published, handed to the alert service right after (never warm-up or replays). */
export type Published =
  | { kind: 'indicators'; tf: Tf; point: IndicatorPoint }
  | { kind: 'smc'; message: SmcEventMessage }
  | { kind: 'setup'; message: SetupTransitionMessage };

/** A zone's type, direction and proximal edge, for `poi_entry` (the `zone.status` message has neither). */
export interface ZoneFacts {
  type: 'order_block' | 'fvg' | 'supply' | 'demand';
  direction: 'bullish' | 'bearish';
  top: string;
  bottom: string;
}

export function fromIndicator(
  instrument: InstrumentRef,
  tf: Tf,
  point: IndicatorPoint,
  processedAt: number,
): AlertSource {
  const closedAt = point.t + TF_MS[tf];
  return {
    kind: 'indicator',
    instrument,
    tf,
    candleTime: point.t,
    at: closedAt,
    values: { rsi: point.rsi, macd_hist: point.macdHist, volume_z: point.volumeZ, atr: point.atr },
    decidedAt: closedAt,
    processedAt,
  };
}

/** The SMC detections rules can name: sweeps, false breakouts, structure breaks and first touches of a zone. */
export function fromSmc(
  instrument: InstrumentRef,
  m: SmcEventMessage,
  processedAt: number,
  zone: (id: string) => ZoneFacts | null,
): AlertSource | null {
  const base = {
    kind: 'smc' as const,
    instrument,
    tf: m.tf as Tf,
    at: m.time,
    decidedAt: m.time,
    processedAt,
  };
  switch (m.type) {
    case 'sweep': {
      const s = m.data as Sweep;
      return {
        ...base,
        event: s.kind === 'false_breakout' ? 'false_breakout' : 'sweep',
        id: s.id,
        price: s.levelPrice,
        direction: null,
        levelType: s.levelType,
        zoneType: null,
      };
    }
    case 'structure': {
      const s = m.data as StructureEvent;
      return {
        ...base,
        event: s.type,
        id: s.id,
        price: s.breakPrice,
        direction: s.direction,
        levelType: null,
        zoneType: null,
      };
    }
    case 'zone.status': {
      const z = m.data as ZoneStatusChange;
      // A first touch: the zone was touched by the very candle that decided this message.
      if (z.firstTouchAt !== m.time) return null;
      const facts = zone(z.id);
      if (!facts) return null;
      return {
        ...base,
        event: 'poi_entry',
        id: z.id,
        // Bullish zones are approached from above (their top is proximal), bearish ones from below.
        price: facts.direction === 'bullish' ? facts.top : facts.bottom,
        direction: facts.direction,
        levelType: null,
        zoneType: facts.type,
      };
    }
    default:
      return null;
  }
}

export function fromSetup(instrument: InstrumentRef, m: SetupTransitionMessage): AlertSource {
  return {
    kind: 'setup',
    instrument,
    tf: m.setupTf,
    setupId: m.id,
    pattern: m.pattern,
    direction: m.direction,
    toState: m.transition.to,
    score: m.score,
    at: m.transition.decidedAt,
    decidedAt: m.transition.decidedAt,
    processedAt: m.transition.processedAt,
  };
}

/** One `md:events` entry (its stream id names the occurrence for events that carry no id of their own). */
export function fromMarketEvent(
  entryId: string,
  type: string,
  data: unknown,
  ref: (instrumentId: string) => InstrumentRef | null,
  processedAt: number,
): AlertSource | null {
  // The stream id's first part is when the entry was written (ms).
  const written = Number(entryId.split('-')[0]);
  switch (type) {
    case 'gap.opened': {
      const g = data as GapOpenedEvent;
      const instrument = ref(g.instrumentId);
      if (!instrument) return null;
      return {
        kind: 'feed',
        instrument,
        id: g.gapId,
        at: written,
        event: 'gap',
        detail: `Missing ${g.stream} data from ${new Date(g.from).toISOString().slice(0, 16).replace('T', ' ')} UTC (${g.detectedBy}).`,
        processedAt,
      };
    }
    case 'feed.status': {
      const f = data as FeedStatusEvent;
      const instrument = ref(f.instrumentId);
      if (!instrument) return null;
      // The pair-status job reports halts and delistings in `detail`; the ingestor reports its feed.
      const event =
        f.detail === 'halted' || f.detail === 'delisted'
          ? f.detail
          : f.state === 'disconnected'
            ? 'disconnected'
            : f.state === 'degraded'
              ? 'delayed'
              : null;
      if (!event) return null;
      return {
        kind: 'feed',
        instrument,
        id: `md:${entryId}`,
        at: written,
        event,
        detail: `${instrument.name}: ${f.stream} feed ${f.detail} (was ${f.previous}).`,
        processedAt,
      };
    }
    case 'trade.large': {
      const t = data as LargeTrade;
      const instrument = ref(t.instrumentId);
      if (!instrument) return null;
      return {
        kind: 'large_trade',
        instrument,
        id: t.id,
        at: t.ts,
        side: t.takerSide,
        price: t.avgPrice,
        usd: t.notionalUsd,
        processedAt,
      };
    }
    case 'wall.appeared':
    case 'wall.ended': {
      const w = data as Wall;
      const instrument = ref(w.instrumentId);
      const event = type === 'wall.appeared' ? 'appeared' : w.endedReason;
      if (!instrument || (event !== 'appeared' && event !== 'pulled' && event !== 'filled')) return null;
      return {
        kind: 'wall',
        instrument,
        id: w.id,
        at: event === 'appeared' ? w.firstSeen : w.lastSeen,
        event,
        side: w.side,
        price: w.price,
        usd: w.maxNotionalUsd,
        processedAt,
      };
    }
    default:
      return null;
  }
}

/** Where a `practice:events` entry came from, and how to name the pairs it mentions. */
export interface PracticeEventContext {
  /** The live pair with this id. */
  ref: (instrumentId: string) => InstrumentRef | null;
  /** The live Binance pair with this symbol (the test network's pairs have Binance's symbols). */
  binanceRef: (symbol: string) => InstrumentRef | null;
  /** When the entry was written (its stream id's first part, ms). */
  writtenAt: number;
  processedAt: number;
}

/**
 * A `practice:events` entry (ADR 021) as alert sources for its owner: a buy or sell that ended with
 * fills (filled, or cancelled after filling in part), or a protective stop or target that sold; from
 * automatic practice trading (ADR 022), a buy it placed, or its daily loss limit's pause; and from
 * its copy on the test network (ADR 028), each step of an automatic test-network trade, or a buy
 * that was not sent there. Orders placed by hand or still working, fills of orders still open,
 * skipped setups and balances raise nothing; the rule's dedupe key keeps each outcome to one alert.
 */
export function fromPracticeEvent(
  type: string,
  userId: string,
  data: unknown,
  ctx: PracticeEventContext,
): AlertSource[] {
  if (!userId) return [];
  if (type === 'practice.automatic') return fromAutomatic(userId, data, ctx);
  if (type === 'testnet.order') return fromTestnetOrder(userId, data, ctx);
  if (type === 'practice.position') return fromPosition(userId, data, ctx);
  if (type !== 'practice.order') return [];
  const parsed = PracticeOrderMessageSchema.safeParse(data);
  if (!parsed.success) return [];
  const o = parsed.data.order;
  // A liquidation's own order raises nothing: its position's message does (Phase 18).
  if (o.source === 'liquidation') return [];
  const instrument = ctx.ref(o.instrumentId);
  if (!instrument || o.averagePrice === null || dec(o.filledQuantity).lte(0)) return [];
  // A futures order (ADR 029): an opening order carries its leverage, a close or exit is reduce-only.
  const futures =
    o.reduceOnly || o.leverage !== null
      ? {
          // An opening buy is a long and a reducing buy closes a short; sells the other way round.
          position: (o.side === 'buy') !== o.reduceOnly ? ('long' as const) : ('short' as const),
          reduceOnly: o.reduceOnly,
          leverage: o.leverage,
        }
      : null;
  const event =
    o.type === 'stop'
      ? 'stop_filled'
      : o.type === 'target'
        ? 'target_filled'
        : o.status === 'filled' || o.status === 'cancelled'
          ? 'order_done'
          : null;
  if (!event) return [];
  return [
    {
      kind: 'practice',
      userId,
      instrument,
      at: o.updatedAt,
      event,
      orderId: o.id,
      side: o.side,
      quantity: o.filledQuantity,
      price: o.averagePrice,
      processedAt: ctx.processedAt,
      ...(futures ? { futures } : {}),
    },
  ];
}

/** A futures position that was liquidated (Phase 18): one alert source for its owner. */
function fromPosition(userId: string, data: unknown, ctx: PracticeEventContext): AlertSource[] {
  const parsed = PracticePositionMessageSchema.safeParse(data);
  if (!parsed.success || parsed.data.position.status !== 'liquidated') return [];
  const p = parsed.data.position;
  const instrument = ctx.ref(p.instrumentId);
  if (!instrument) return [];
  return [
    {
      kind: 'practice',
      userId,
      instrument,
      at: p.closedAt ?? p.openedAt,
      event: 'liquidated',
      orderId: p.id,
      side: p.side === 'long' ? 'sell' : 'buy',
      quantity: p.quantity,
      price: p.liquidationPrice,
      processedAt: ctx.processedAt,
      futures: { position: p.side, reduceOnly: true, leverage: p.leverage },
    },
  ];
}

function fromAutomatic(userId: string, data: unknown, ctx: PracticeEventContext): AlertSource[] {
  const parsed = PracticeAutomaticMessageSchema.safeParse(data);
  if (!parsed.success) return [];
  const m = parsed.data;
  if (m.event === 'paused')
    return [
      {
        kind: 'practice_pause',
        userId,
        at: m.at,
        until: m.until,
        result: m.result,
        asset: m.asset,
        processedAt: ctx.processedAt,
      },
    ];
  if (m.event !== 'decision' || m.decision.outcome !== 'placed') return [];
  const { decision } = m;
  const instrument = ctx.ref(decision.instrumentId);
  if (!instrument) return [];
  const sources: AlertSource[] = [];
  // The test-network desk publishes the decision again when it takes the copy up: the buy's own
  // alert is then a repeat, which its dedupe key drops.
  // An automatic futures decision (ADR 029) opens a long with a buy or a short with a sell.
  const short = decision.kind === 'futures' && decision.direction === 'short';
  if (decision.orderId && decision.order)
    sources.push({
      kind: 'practice',
      userId,
      instrument,
      at: decision.decidedAt,
      event: 'auto_placed',
      orderId: decision.orderId,
      side: short ? 'sell' : 'buy',
      quantity: decision.order.quantity,
      price: decision.order.limitPrice,
      processedAt: ctx.processedAt,
      ...(decision.kind === 'futures'
        ? {
            futures: {
              position: short ? ('short' as const) : ('long' as const),
              reduceOnly: false,
              leverage: null,
            },
          }
        : {}),
    });
  const notSent = testnetNotSentSource(userId, decision, instrument, ctx.writtenAt, ctx.processedAt);
  if (notSent) sources.push(notSent);
  return sources;
}

/** An automatic test-network order as it changed (ADR 028): the steps of its trade it shows. */
function fromTestnetOrder(userId: string, data: unknown, ctx: PracticeEventContext): AlertSource[] {
  const parsed = TestnetOrderMessageSchema.safeParse(data);
  if (!parsed.success || parsed.data.order.source !== 'auto') return [];
  const instrument = ctx.binanceRef(parsed.data.order.symbol);
  if (!instrument) return [];
  return testnetAutoSources(userId, parsed.data.order, instrument, ctx.processedAt);
}
