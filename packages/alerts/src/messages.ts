import {
  type LevelType,
  type Pattern,
  type SetupState,
  TESTNET_AUTO_REASON_TEXT,
  TESTNET_NO_EXIT_TEXT,
  type ZoneType,
} from '@cip/contracts';
import type { EvaluableRule, Found } from './types.js';
import type { AlertSource } from './sources.js';

const LEVEL: Record<LevelType, string> = {
  eqh: 'equal highs',
  eql: 'equal lows',
  pdh: 'previous day high',
  pdl: 'previous day low',
  pwh: 'previous week high',
  pwl: 'previous week low',
  pmh: 'previous month high',
  pml: 'previous month low',
  session_high: 'session high',
  session_low: 'session low',
  range_high: 'range high',
  range_low: 'range low',
  weekend_high: 'weekend high',
  weekend_low: 'weekend low',
  swing_high: 'swing high',
  swing_low: 'swing low',
  sweep_extreme: 'sweep extreme',
};
const ZONE: Record<ZoneType, string> = {
  order_block: 'order block',
  fvg: 'fair value gap',
  supply: 'supply zone',
  demand: 'demand zone',
};
const PATTERN: Record<Pattern, string> = {
  double_liquidity_trap: 'Pattern 1, double liquidity trap',
  eq_near_poi: 'Pattern 2, equal highs/lows near a POI',
  htf_order_block: 'Pattern 3, higher-timeframe order block',
  sweep_outside_fill_inside: 'Pattern 4, sweep outside, fill inside',
};
const STATE: Record<SetupState, string> = {
  forming: 'watching',
  triggered: 'triggered',
  confirmed: 'confirmed',
  entry_active: 'entry zone active',
  resolved: 'resolved',
};
const INDICATOR = {
  rsi: 'RSI',
  macd_hist: 'MACD histogram',
  volume_z: 'Volume z-score',
  atr: 'ATR',
} as const;
const OP = {
  '>': 'above',
  '<': 'below',
  cross_above: 'crossed above',
  cross_below: 'crossed below',
} as const;
const FEED = {
  gap: 'data gap',
  delayed: 'delayed',
  halted: 'halted',
  delisted: 'delisted',
  disconnected: 'disconnected',
} as const;

/** Up to `dp` decimal places, without trailing zeros. */
const num = (n: number, dp = 2) => String(Math.round(n * 10 ** dp) / 10 ** dp);
/** "1.2M", "850k": for USD amounts in titles; bodies give the exact figure. */
function usdShort(usd: string): string {
  const n = Number(usd);
  if (n >= 1e9) return `$${num(n / 1e9, 1)}B`;
  if (n >= 1e6) return `$${num(n / 1e6, 1)}M`;
  if (n >= 1e3) return `$${num(n / 1e3, 0)}k`;
  return `$${num(n, 0)}`;
}
const utc = (ms: number) => `${new Date(ms).toISOString().slice(11, 16)} UTC`;

/** Every test-network alert ends with the test-network banner's point (TRD-17). */
const TEST_FUNDS = 'Test network: test funds, no real money.';
/** A reason's words from one of the contracts' tables, or the reason itself when it is not listed. */
const said = (table: Readonly<Record<string, string>>, reason: string | null, fallback: string) =>
  reason !== null && Object.hasOwn(table, reason) ? table[reason]! : fallback;
/** A sentence continued after a colon: its first letter in lower case. */
const continued = (sentence: string) => sentence.charAt(0).toLowerCase() + sentence.slice(1);

const FUTURES_NOTE = 'Simulated futures: no real money.';

/** A simulated futures order or position (Phase 18, ADR 029), in words. */
function futuresMessage(
  source: Extract<AlertSource, { kind: 'practice' }>,
  f: NonNullable<Extract<AlertSource, { kind: 'practice' }>['futures']>,
): { title: string; body: string } {
  const name = source.instrument.name;
  const at = f.leverage ? ` at ${f.leverage}×` : '';
  switch (source.event) {
    case 'auto_placed':
      return {
        title: `${name}: automatic futures ${f.position} placed`,
        body: `Your automatic futures trading placed a ${f.position}${at}: a limit ${source.side} of ${source.quantity} at ${source.price}, with its stop and target, on a setup that matched your rules. ${FUTURES_NOTE}`,
      };
    case 'liquidated':
      return {
        title: `${name}: futures ${f.position} liquidated`,
        body: `Your ${f.position}${at} reached its liquidation price, about ${source.price}, and was closed at market. It lost its margin and no more. ${FUTURES_NOTE}`,
      };
    case 'stop_filled':
    case 'target_filled':
      return {
        title: `${name}: futures ${source.event === 'stop_filled' ? 'stop' : 'target'} reached`,
        body: `Your ${f.position}'s ${source.event === 'stop_filled' ? 'stop' : 'target'} closed ${source.quantity} at ${source.price} on average. ${FUTURES_NOTE}`,
      };
    case 'order_done':
      return f.reduceOnly
        ? {
            title: `${name}: futures ${f.position} closed`,
            body: `Closed ${source.quantity} of your ${f.position} at ${source.price} on average. ${FUTURES_NOTE}`,
          }
        : {
            title: `${name}: futures ${f.position} filled`,
            body: `${f.position === 'long' ? 'Bought' : 'Sold'} ${source.quantity}${at} at ${source.price} on average, opening or adding to your ${f.position}. ${FUTURES_NOTE}`,
          };
  }
}

/** An automatic trade's copy on the test network (ADR 028). */
function testnetMessage(source: Extract<AlertSource, { kind: 'testnet_auto' }>): {
  title: string;
  body: string;
} {
  const name = source.instrument.name;
  const amount = `${source.quantity ?? '?'}${source.price !== null ? ` at ${source.price}` : ''}`;
  const rest = source.partial ? '; the rest was cancelled' : '';
  switch (source.event) {
    case 'placed':
      return {
        title: `${name}: automatic test-network buy placed`,
        body: `A limit buy of ${amount} on the test network, the copy of your automatic practice buy. Once it fills, the test exchange holds its stop and target. ${TEST_FUNDS}`,
      };
    case 'filled':
      return {
        title: `${name}: automatic test-network buy filled`,
        body: `Bought ${amount} on average on the test network${rest}. ${TEST_FUNDS}`,
      };
    case 'exit_stop':
    case 'exit_target':
      return {
        title: `${name}: automatic test-network ${source.event === 'exit_stop' ? 'stop' : 'target'} reached`,
        body: `Sold ${amount} on average on the test network${rest}. ${TEST_FUNDS}`,
      };
    case 'exit_market':
      return {
        title: `${name}: automatic test-network exit sold at market`,
        body: `The test network refused the exit because its price had already passed the stop or the target, so it sold at market instead: ${amount} on average${rest}. ${TEST_FUNDS}`,
      };
    case 'no_exit':
      return {
        title: `${name}: automatic test-network buy has no exit`,
        body: `Bought ${amount} on average on the test network. ${said(TESTNET_NO_EXIT_TEXT, source.reason, 'No exit on the test exchange.')} ${TEST_FUNDS}`,
      };
    case 'not_sent':
      return {
        title: `${name}: automatic buy not sent to the test network`,
        body: `Not sent to the test network: ${continued(said(TESTNET_AUTO_REASON_TEXT, source.reason, `${source.reason ?? 'no reason given'}.`))} Your automatic practice buy${source.quantity !== null ? ` of ${amount}` : ''} is on the practice account only. ${TEST_FUNDS}`,
      };
  }
}

/**
 * The alert's title and body. They state facts the platform recorded; setup alerts say their levels
 * are hypothetical (analysis, not advice), as every setup does.
 */
export function describe(
  rule: EvaluableRule,
  source: AlertSource,
  found: Found,
): { title: string; body: string } {
  const c = rule.condition;
  const f = found.facts;
  switch (source.kind) {
    case 'price': {
      const name = source.instrument.name;
      if (c.kind === 'price_cross')
        return { title: `${name} crossed ${c.direction} ${c.price}`, body: `Last price ${source.price}.` };
      const change = Number(f['change']);
      const windowMin = c.kind === 'price_change_pct' ? c.windowMin : 0;
      return {
        title: `${name} ${change >= 0 ? 'up' : 'down'} ${num(Math.abs(change))}% in ${windowMin} min`,
        body: `From ${String(f['reference'])} to ${source.price}.`,
      };
    }
    case 'indicator': {
      const name = `${source.instrument.name} ${source.tf}`;
      if (c.kind === 'volume_anomaly')
        return {
          title: `${name}: volume anomaly (z ${num(Number(f['z']))})`,
          body: `Volume z-score ${num(Number(f['z']))} on the latest closed candle (threshold ${c.minZ}).`,
        };
      if (c.kind !== 'indicator_threshold') break;
      return {
        title: `${name}: ${INDICATOR[c.indicator]} ${OP[c.op]} ${c.value}`,
        body: `${INDICATOR[c.indicator]} ${num(Number(f['value']), 4)} on the latest closed candle.`,
      };
    }
    case 'smc': {
      const name = `${source.instrument.name} ${source.tf}`;
      const dir = source.direction ? `${source.direction} ` : '';
      switch (source.event) {
        case 'sweep':
        case 'false_breakout': {
          const level = source.levelType ? LEVEL[source.levelType] : 'liquidity level';
          const what = source.event === 'sweep' ? 'sweep' : 'false breakout';
          return {
            title: `${name}: ${what} of the ${level}`,
            body: `Liquidity at ${source.price} was taken, confirmed on a closed candle.`,
          };
        }
        case 'poi_entry': {
          const zone = source.zoneType ? ZONE[source.zoneType] : 'point of interest';
          return {
            title: `${name}: price entered a ${dir}${zone}`,
            body: `First touch of the zone at ${source.price}.`,
          };
        }
        default:
          return {
            title: `${name}: ${dir}${source.event.toUpperCase()}`,
            body: `Structure broke at ${source.price}, confirmed on a closed candle.`,
          };
      }
    }
    case 'setup':
      return {
        title: `${source.instrument.name} ${source.tf}: ${PATTERN[source.pattern]}, ${source.direction}, ${STATE[source.toState]}`,
        body: `Score ${String(f['score'])}. All levels are hypothetical. Educational analysis — not financial advice.`,
      };
    case 'spread': {
      const bps = Number(f['bps']);
      return {
        title: `PAXG spread ${num(Math.abs(bps), 1)} bps`,
        // The stored spread is (Coinbase − Binance) / Binance: positive when Coinbase is higher.
        body: `${bps >= 0 ? 'Coinbase is above Binance' : 'Binance is above Coinbase'} by ${num(Math.abs(bps), 1)} bps (threshold ${c.kind === 'spread_threshold' ? c.absBps : 0} bps).`,
      };
    }
    case 'economic_event':
      return {
        title: `${source.event.title} in ${String(f['minutes'])} min`,
        body: `${source.event.impact === 'high' ? 'High' : 'Medium'}-impact ${source.event.currency} release at ${utc(source.event.scheduledAt)}.`,
      };
    case 'gold_session':
      return source.change === 'open'
        ? {
            title: 'Gold market open',
            body: 'The underlying gold market reopened; PAXG prices can track it again.',
          }
        : {
            title: 'Gold market closed',
            body: 'The underlying gold market is closed; PAXG keeps trading, usually on thinner books.',
          };
    case 'large_trade':
      return {
        title: `${source.instrument.name}: large ${source.side} ${usdShort(source.usd)}`,
        body: `${source.usd} USD at ${source.price}.`,
      };
    case 'wall':
      return {
        title: `${source.instrument.name}: ${source.side} wall ${source.event} ${usdShort(source.usd)}`,
        body: `${source.usd} USD at ${source.price}.`,
      };
    case 'feed':
      return {
        title: `${source.instrument.name}: feed ${FEED[source.event]}`,
        body: source.detail,
      };
    case 'practice': {
      if (source.futures) return futuresMessage(source, source.futures);
      if (source.event === 'auto_placed')
        return {
          title: `${source.instrument.name}: automatic practice buy placed`,
          body: `Your automatic practice trading placed a limit buy of ${source.quantity} at ${source.price}, with its stop and target, on a setup that matched your rules. Practice trading: simulated, no real money.`,
        };
      const what =
        source.event === 'order_done'
          ? `practice ${source.side} filled`
          : source.event === 'stop_filled'
            ? 'practice stop reached'
            : 'practice target reached';
      return {
        title: `${source.instrument.name}: ${what}`,
        body: `${source.side === 'buy' ? 'Bought' : 'Sold'} ${source.quantity} at ${source.price} on average. Practice trading: simulated, no real money.`,
      };
    }
    case 'practice_pause':
      return {
        title: 'Automatic practice trading paused',
        body: `Today's closed automatic trades come to ${source.result} ${source.asset}, which reaches your daily loss limit. It places nothing more until ${utc(source.until)}. Practice trading: simulated, no real money.`,
      };
    case 'testnet_auto':
      return testnetMessage(source);
  }
  return { title: rule.name, body: '' };
}
