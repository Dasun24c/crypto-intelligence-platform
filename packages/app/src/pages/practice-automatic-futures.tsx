import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useId, useState } from 'react';
import {
  AUTO_SKIP_REASONS,
  AUTO_SKIP_TEXT,
  type AutoDecision,
  type AutoRules,
  AutoRulesSchema,
  type AutoSizing,
  type AutoSkipReason,
  DEFAULT_FUTURES_AUTO_RULES,
  type FuturesPosition,
  type Instrument,
  type Pattern,
  type PositionSide,
  type PracticeOrder,
  type PracticeStrategy,
  PracticeStrategySchema,
  REFUSAL_TEXT,
  RefusalReasonSchema,
  type Venue,
} from '@cip/contracts';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Checkbox,
  Input,
  Label,
  Select,
  Spinner,
  StatusBadge,
  Switch,
  Table,
  Td,
  Th,
} from '@cip/ui';
import { ApiError } from '../api/client.js';
import { FuturesLabel } from '../components/futures-label.js';
import { PracticeBanner } from '../components/practice-banner.js';
import { Segments } from '../components/segments.js';
import { formatInstant } from '../lib/format.js';
import {
  decisionOrderText,
  FUTURES_ASSET,
  futuresCancelText,
  type FuturesVenue,
  LEVERAGES,
  SIDE_LABEL,
} from '../lib/futures.js';
import { VENUE_LABEL } from '../lib/market.js';
import { isLiveOrder, signed } from '../lib/practice.js';
import { PATTERN_TITLE, PATTERNS } from '../lib/setups.js';
import { useFuturesDecisions, useFuturesStrategy } from '../live/futures.js';
import { FUTURES_KEYS } from '../live/practice.js';
import { useDisplayTimeZone, useSession } from '../session.js';

/**
 * Automatic futures trading (simulated) (Phase 18, REQUIREMENTS §11 revision 9, ADR 029): the user's own
 * rules for the futures practice account, its switch, today's figures, the stop and "Close all"
 * buttons, and the decision log. It opens a long on a confirmed bullish setup and a short on a
 * confirmed bearish one, as the rules' directions allow, at the rules' leverage. The broker places the
 * orders; this card only changes what the user asked for. It is separate from automatic spot trading,
 * whose card and test-network switch stay on the Practice balances tab.
 */

type NumberField =
  'minScore' | 'minReward' | 'amount' | 'riskPct' | 'maxOpenTrades' | 'maxOrdersPerDay' | 'dailyLossPct';

const NUMBER_FIELDS: Readonly<
  Record<
    NumberField,
    { label: string; min: number; max: number; step: string; whole?: boolean; hint?: string }
  >
> = {
  minScore: { label: 'Lowest checklist score', min: 0, max: 100, step: '1' },
  minReward: {
    label: 'Lowest reward for the risk',
    min: 0.5,
    max: 10,
    step: '0.1',
    hint: 'Target 1’s distance over the stop’s, on the trade’s side: 2 means it could win twice what it risks.',
  },
  amount: {
    label: 'Margin per trade',
    min: 1,
    max: 100_000,
    step: '1',
    hint: 'The trade’s value is this margin times the leverage: 10 USDT at 5× is a 50 USDT position. Rounded down to the pair’s quantity step and capped at the free balance.',
  },
  riskPct: {
    label: 'Risk per trade (% of the free balance)',
    min: 0.1,
    max: 2,
    step: '0.1',
    hint: 'The position-size calculator sizes each trade on the distance from its entry to its stop; its margin is its value divided by the leverage.',
  },
  maxOpenTrades: { label: 'Open automatic positions at most', min: 1, max: 10, step: '1', whole: true },
  maxOrdersPerDay: { label: 'Automatic entries a day at most', min: 1, max: 50, step: '1', whole: true },
  dailyLossPct: {
    label: 'Daily loss limit (% of the starting balance)',
    min: 1,
    max: 10,
    step: '0.5',
    hint: 'When the day’s closed automatic futures trades lose this much of the futures account’s starting balance, it pauses until 00:00 UTC.',
  },
};
/** The fields in the grid; the margin and the risk per trade sit with the size choice. */
const NUMBER_ORDER: readonly NumberField[] = [
  'minScore',
  'minReward',
  'maxOpenTrades',
  'maxOrdersPerDay',
  'dailyLossPct',
];
const ALL_NUMBER_FIELDS = Object.keys(NUMBER_FIELDS) as NumberField[];

/** Which sides it opens: longs on bullish setups, shorts on bearish ones, or both. */
type DirectionChoice = 'both' | 'long' | 'short';
const DIRECTION_OPTIONS: readonly { value: DirectionChoice; label: string }[] = [
  { value: 'both', label: 'Long and short' },
  { value: 'long', label: 'Long only' },
  { value: 'short', label: 'Short only' },
];
const directionsOf = (c: DirectionChoice): PositionSide[] => (c === 'both' ? ['long', 'short'] : [c]);
const choiceOf = (d: readonly PositionSide[] | undefined): DirectionChoice =>
  !d || (d.includes('long') && d.includes('short')) ? 'both' : d.includes('short') ? 'short' : 'long';
const DIRECTION_TEXT: Readonly<Record<DirectionChoice, string>> = {
  both: 'longs on confirmed bullish setups and shorts on confirmed bearish ones',
  long: 'longs on confirmed bullish setups (bearish ones are skipped)',
  short: 'shorts on confirmed bearish setups (bullish ones are skipped)',
};

const LEVERAGE_OPTIONS = LEVERAGES.map((n) => ({ value: n, label: `${n}×` }));

interface RulesDraft extends Record<NumberField, string> {
  venue: Venue;
  instrumentIds: string[];
  patterns: Pattern[];
  sizing: AutoSizing;
  directions: DirectionChoice;
  leverage: number;
}

const toDraft = (r: AutoRules): RulesDraft => ({
  venue: r.venue,
  instrumentIds: [...r.instrumentIds],
  patterns: [...r.patterns],
  minScore: String(r.minScore),
  minReward: String(r.minReward),
  sizing: r.sizing,
  amount: String(r.amount),
  riskPct: String(r.riskPct),
  maxOpenTrades: String(r.maxOpenTrades),
  maxOrdersPerDay: String(r.maxOrdersPerDay),
  dailyLossPct: String(r.dailyLossPct),
  directions: choiceOf(r.directions ?? DEFAULT_FUTURES_AUTO_RULES.directions),
  leverage: r.leverage ?? DEFAULT_FUTURES_AUTO_RULES.leverage ?? 1,
});

const num = (v: string) => (v.trim() === '' ? Number.NaN : Number(v));

/**
 * The rules from the form, or a message per field that is out of bounds. The size setting not in use
 * is hidden, so a value of it the form cannot show falls back to its default instead of blocking a save.
 */
function fromDraft(d: RulesDraft): { rules: AutoRules } | { errors: Partial<Record<string, string>> } {
  const unused: NumberField = d.sizing === 'fixed' ? 'riskPct' : 'amount';
  const inBounds = (f: NumberField) => {
    const v = num(d[f]);
    return Number.isFinite(v) && v >= NUMBER_FIELDS[f].min && v <= NUMBER_FIELDS[f].max;
  };
  const parsed = AutoRulesSchema.safeParse({
    venue: d.venue,
    instrumentIds: d.instrumentIds,
    patterns: d.patterns,
    sizing: d.sizing,
    ...Object.fromEntries(
      ALL_NUMBER_FIELDS.map((f) => [
        f,
        f === unused && !inBounds(f) ? DEFAULT_FUTURES_AUTO_RULES[f] : num(d[f]),
      ]),
    ),
    directions: directionsOf(d.directions),
    leverage: d.leverage,
  });
  if (parsed.success) return { rules: parsed.data };
  const errors: Partial<Record<string, string>> = {};
  for (const issue of parsed.error.issues) {
    const field = String(issue.path[0] ?? '');
    if (field in NUMBER_FIELDS) {
      const f = NUMBER_FIELDS[field as NumberField];
      errors[field] =
        `From ${f.min.toLocaleString('en-GB')} to ${f.max.toLocaleString('en-GB')}${f.whole ? ', a whole number' : ''}.`;
    } else if (field === 'patterns') errors[field] = 'Choose at least one pattern.';
    else errors[field] ??= issue.message;
  }
  return { errors };
}

const sameRules = (a: RulesDraft, b: RulesDraft) => JSON.stringify(a) === JSON.stringify(b);

/** One number rule: its label, the input, its hint and its error. */
function RuleNumber({
  field,
  id,
  label,
  draft,
  error,
  onChange,
}: {
  field: NumberField;
  id: string;
  label?: string;
  draft: RulesDraft;
  error: string | undefined;
  onChange: (d: RulesDraft) => void;
}) {
  const f = NUMBER_FIELDS[field];
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label ?? f.label}</Label>
      <Input
        id={id}
        type="number"
        min={f.min}
        max={f.max}
        step={f.step}
        inputMode="decimal"
        value={draft[field]}
        aria-invalid={error ? true : undefined}
        aria-describedby={
          [error ? `${id}-error` : null, f.hint ? `${id}-hint` : null].filter(Boolean).join(' ') || undefined
        }
        onChange={(e) => onChange({ ...draft, [field]: e.target.value })}
      />
      {f.hint ? (
        <p id={`${id}-hint`} className="text-xs text-fg-muted">
          {f.hint}
        </p>
      ) : null}
      {error ? (
        <p id={`${id}-error`} className="text-xs text-crit">
          {error}
        </p>
      ) : null}
    </div>
  );
}

const OUTCOME: Record<AutoDecision['outcome'], { label: string; tone: 'ok' | 'warn' | 'neutral' }> = {
  placed: { label: 'Placed', tone: 'ok' },
  skipped: { label: 'Skipped', tone: 'neutral' },
  refused: { label: 'Refused', tone: 'warn' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

/** Why, in words: the skip reasons ("direction" and "liquidation" included) and refusals as the user reads them. */
export function futuresDecisionText(d: Pick<AutoDecision, 'outcome' | 'reason'>): string {
  if (d.outcome === 'placed') return 'Matched your rules.';
  const reason = d.reason ?? '';
  if (d.outcome === 'skipped')
    return (AUTO_SKIP_REASONS as readonly string[]).includes(reason)
      ? AUTO_SKIP_TEXT[reason as AutoSkipReason]
      : reason;
  if (d.outcome === 'refused') {
    const r = RefusalReasonSchema.safeParse(reason);
    return r.success ? `The order checks refused it: ${REFUSAL_TEXT[r.data]}` : reason;
  }
  return futuresCancelText(d.reason);
}

/** What the last action came to: kept by the card, as a saved change re-creates the form. */
interface Result {
  tone: 'ok' | 'warn' | 'crit';
  title: string;
  body?: string;
}

const errorText = (err: unknown, fallback: string) => (err instanceof Error ? err.message : fallback);

export function AutomaticFuturesCard({
  pairs,
  venues,
  openOrders,
  positions,
  onAnnounce,
}: {
  /** The futures pairs (practice pairs quoted in USDT on a futures venue). */
  pairs: readonly Instrument[];
  /** Futures venues with pairs. */
  venues: readonly FuturesVenue[];
  /** The open futures orders. */
  openOrders: readonly PracticeOrder[];
  /** The open futures positions. */
  positions: readonly FuturesPosition[];
  onAnnounce: (t: string) => void;
}) {
  const strategy = useFuturesStrategy();
  const [result, setResult] = useState<Result | null>(null);
  const autoOrders = openOrders.filter((o) => o.source === 'auto' && isLiveOrder(o));
  // A position automatic trading opened keeps its automatic stop and target while it is open.
  const autoPositions = positions.filter((p) =>
    autoOrders.some((o) => o.reduceOnly && o.instrumentId === p.instrumentId),
  ).length;
  return (
    <Card aria-labelledby="f-auto-title" data-automatic-futures="">
      <CardHeader>
        <CardTitle id="f-auto-title">Automatic futures trading (simulated)</CardTitle>
        {strategy.data ? <AutoStatus strategy={strategy.data} /> : null}
      </CardHeader>
      <CardContent className="space-y-4">
        <PracticeBanner />
        <FuturesLabel />
        <p className="text-sm text-fg-muted">
          When it is on, the platform opens simulated futures positions for you: a long on each confirmed
          bullish setup and a short on each confirmed bearish one that matches your rules, as a limit order at
          the setup&apos;s entry, with a stop at its invalidation and a target at its first target. Each
          trade&apos;s margin is a fixed amount (10 USDT unless you change it), or the position-size
          calculator&apos;s size for your risk per trade, and its value is the margin times the leverage. It
          skips a trade whose stop lies beyond its liquidation price. Practice balances only: no real money,
          and nothing reaches an exchange or the test network. The AI never decides an order. Your automatic
          spot trading is separate, on the Practice balances tab.
        </p>
        {strategy.isPending ? (
          <Spinner label="Loading your automatic futures trading" />
        ) : strategy.isError ? (
          <Alert tone="crit" title="Your automatic futures trading could not be loaded">
            {strategy.error.message}
          </Alert>
        ) : (
          <AutomaticBody
            key={strategy.data.version}
            strategy={strategy.data}
            pairs={pairs}
            venues={venues}
            liveEntries={autoOrders.filter((o) => !o.reduceOnly).length}
            openPositions={positions.length}
            autoPositions={autoPositions}
            onAnnounce={onAnnounce}
            onResult={setResult}
          />
        )}
        {result ? (
          <Alert tone={result.tone} title={result.title}>
            {result.body}
          </Alert>
        ) : null}
        <DecisionLog pairs={pairs} />
      </CardContent>
    </Card>
  );
}

function AutoStatus({ strategy: s }: { strategy: PracticeStrategy }) {
  if (s.enabled && s.pausedUntil !== null) return <StatusBadge tone="warn" label="Paused for today" />;
  if (s.enabled) return <StatusBadge tone="ok" label="On" />;
  return <Badge>Off</Badge>;
}

function AutomaticBody({
  strategy: s,
  pairs,
  venues,
  liveEntries,
  openPositions,
  autoPositions,
  onAnnounce,
  onResult: setResult,
}: {
  strategy: PracticeStrategy;
  pairs: readonly Instrument[];
  venues: readonly FuturesVenue[];
  /** Its entries not filled yet. */
  liveEntries: number;
  openPositions: number;
  /** Open positions with an automatic stop or target. */
  autoPositions: number;
  onAnnounce: (t: string) => void;
  onResult: (r: Result | null) => void;
}) {
  const { client } = useSession();
  const queryClient = useQueryClient();
  const saved = toDraft(s.rules);
  const [draft, setDraft] = useState<RulesDraft>(saved);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [confirming, setConfirming] = useState<'on' | 'stop' | 'close' | null>(null);
  const [busy, setBusy] = useState<'save' | 'on' | 'off' | 'stop' | 'close' | null>(null);
  const ids = useId();
  const dirty = !sameRules(draft, saved);
  const venueChoices: readonly Venue[] = venues.includes(draft.venue as FuturesVenue)
    ? venues
    : [draft.venue, ...venues];
  const venuePairs = pairs.filter((i) => i.venue === draft.venue);
  const savedPairs = pairs.filter((i) => s.rules.instrumentIds.includes(i.id));
  const savedDirections = choiceOf(s.rules.directions);
  const leverage = s.rules.leverage ?? 1;
  const showCloseAll = openPositions > 0 && (s.enabled || autoPositions > 0);

  const settle = (next: unknown) => {
    // As the query reads it, with the defaults of fields an older server leaves out; an answer that
    // cannot be read is read again instead.
    const parsed = PracticeStrategySchema.safeParse(next);
    if (parsed.success) queryClient.setQueryData(FUTURES_KEYS.automatic, parsed.data);
    else void queryClient.invalidateQueries({ queryKey: FUTURES_KEYS.automatic, exact: true });
    void queryClient.invalidateQueries({ queryKey: FUTURES_KEYS.decisions });
  };
  const failed = (err: unknown, title: string) => {
    if (err instanceof ApiError && err.status === 409) {
      setResult({
        tone: 'warn',
        title: 'Changed in another tab or device',
        body: 'Your automatic futures trading was changed elsewhere and has been loaded again. Check it, then try again.',
      });
      void queryClient.invalidateQueries({ queryKey: FUTURES_KEYS.automatic });
      return;
    }
    setResult({ tone: 'crit', title, body: errorText(err, 'Please try again.') });
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setResult(null);
    const built = fromDraft(draft);
    if ('errors' in built) {
      setErrors(built.errors);
      return;
    }
    setErrors({});
    setBusy('save');
    try {
      settle(
        await client.request<unknown>('PUT', '/api/v1/practice/automatic/futures', {
          version: s.version,
          rules: built.rules,
        }),
      );
      onAnnounce('Automatic futures trading rules saved.');
    } catch (err) {
      failed(err, 'The rules could not be saved');
    } finally {
      setBusy(null);
    }
  };

  const switchOn = async () => {
    setResult(null);
    setBusy('on');
    try {
      settle(
        await client.request<unknown>('POST', '/api/v1/practice/automatic/futures/on', {
          version: s.version,
        }),
      );
      onAnnounce('Automatic futures trading is on.');
    } catch (err) {
      setConfirming(null);
      failed(err, 'Automatic futures trading could not be switched on');
    } finally {
      setBusy(null);
    }
  };

  const switchOff = async () => {
    setResult(null);
    setBusy('off');
    try {
      settle(await client.request<unknown>('POST', '/api/v1/practice/automatic/futures/off'));
      onAnnounce(
        'Automatic futures trading is off. Its working entries stay until they fill or their setups end; open positions keep their stops and targets.',
      );
    } catch (err) {
      failed(err, 'Automatic futures trading could not be switched off');
    } finally {
      setBusy(null);
    }
  };

  const stop = async () => {
    setResult(null);
    setBusy('stop');
    try {
      const res = await client.requestWithStatus<unknown>('POST', '/api/v1/practice/automatic/futures/stop');
      settle(res.body);
      void queryClient.invalidateQueries({ queryKey: FUTURES_KEYS.open });
      const done = res.status === 200;
      setResult({
        tone: 'ok',
        title: done ? 'Stopped' : 'Stopping',
        body: `${done ? 'Automatic futures trading is off and its unfilled entries are cancelled.' : 'Automatic futures trading is off; its unfilled entries are being cancelled.'} Open positions keep their stops and targets: close them yourself, or with “Close all its positions”.`,
      });
      onAnnounce(
        done
          ? 'Automatic futures trading stopped; its unfilled entries are cancelled.'
          : 'Automatic futures trading stopping.',
      );
      setConfirming(null);
    } catch (err) {
      failed(err, 'Automatic futures trading could not be stopped');
    } finally {
      setBusy(null);
    }
  };

  const closeAll = async () => {
    setResult(null);
    setBusy('close');
    try {
      const res = await client.requestWithStatus<unknown>(
        'POST',
        '/api/v1/practice/automatic/futures/close-all',
      );
      settle(res.body);
      for (const key of [FUTURES_KEYS.open, FUTURES_KEYS.positions])
        void queryClient.invalidateQueries({ queryKey: key });
      const done = res.status === 200;
      setResult({
        tone: 'ok',
        title: done ? 'Closing its positions' : 'Close all requested',
        body: done
          ? 'Their stops and targets are cancelled, and each position is closed with a market order. The positions table shows them as they close.'
          : 'The broker has not finished yet: their stops and targets are being cancelled, and each position will close with a market order.',
      });
      onAnnounce('Close all: the automatic futures positions are closing at market.');
      setConfirming(null);
    } catch (err) {
      failed(err, 'The automatic positions could not be closed');
    } finally {
      setBusy(null);
    }
  };

  const pairsText = savedPairs.length
    ? savedPairs.map((i) => `${i.base}/${i.quote}`).join(', ')
    : `every futures pair on ${VENUE_LABEL[s.rules.venue]}`;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Switch
          id={`${ids}-switch`}
          checked={s.enabled}
          disabled={busy !== null || (!s.enabled && dirty)}
          onCheckedChange={(on) => {
            if (on) setConfirming('on');
            else void switchOff();
          }}
        />
        <Label htmlFor={`${ids}-switch`}>Automatic futures trading</Label>
        {!s.enabled && dirty ? (
          <span className="text-xs text-fg-muted">Save or undo your changes to switch it on.</span>
        ) : null}
        <div className="ml-auto flex flex-wrap gap-2">
          {s.enabled || liveEntries > 0 ? (
            <Button size="sm" variant="danger" disabled={busy !== null} onClick={() => setConfirming('stop')}>
              Stop and cancel its entries
            </Button>
          ) : null}
          {showCloseAll ? (
            <Button
              size="sm"
              variant="danger"
              disabled={busy !== null}
              onClick={() => setConfirming('close')}
            >
              Close all its positions
            </Button>
          ) : null}
        </div>
      </div>

      {confirming === 'on' ? (
        <div
          className="space-y-2 rounded-md border border-practice/50 p-3"
          role="group"
          aria-label="Switch on automatic futures trading"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && busy === null) setConfirming(null);
          }}
        >
          <p className="text-sm">
            Switch on automatic futures trading? It opens {DIRECTION_TEXT[savedDirections]} ({pairsText};{' '}
            {s.rules.patterns.length === PATTERNS.length
              ? 'every pattern'
              : s.rules.patterns.map((p) => PATTERN_TITLE[p]).join(', ')}
            ; score {s.rules.minScore} or more; reward at least {s.rules.minReward} times the risk), on your{' '}
            {VENUE_LABEL[s.rules.venue]} futures practice account at {leverage}× leverage,{' '}
            {s.rules.sizing === 'fixed'
              ? `each with a margin of about ${s.rules.amount} ${FUTURES_ASSET} (a position worth about ${s.rules.amount * leverage} ${FUTURES_ASSET})`
              : `each risking ${s.rules.riskPct} % of the free balance`}
            , as a limit order at the setup&apos;s entry with a stop and a target. It skips a trade whose stop
            lies beyond its liquidation price. At most {s.rules.maxOpenTrades} open at once and{' '}
            {s.rules.maxOrdersPerDay} entries a day; it pauses until 00:00 UTC once the day&apos;s closed
            trades lose {s.rules.dailyLossPct} % of the starting balance. You can stop it at any time.
            Simulated: no real money.
          </p>
          <div className="flex gap-2">
            <Button size="sm" busy={busy === 'on'} onClick={() => void switchOn()}>
              Switch on
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              onClick={() => setConfirming(null)}
            >
              Keep it off
            </Button>
          </div>
        </div>
      ) : null}
      {confirming === 'stop' ? (
        <div
          className="space-y-2 rounded-md border border-warn/40 p-3"
          role="group"
          aria-label="Stop automatic futures trading"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && busy === null) setConfirming(null);
          }}
        >
          <p className="text-sm">
            Stop automatic futures trading? It switches off, and its{' '}
            {liveEntries === 1 ? 'entry not yet filled is' : `${liveEntries} entries not yet filled are`}{' '}
            cancelled. Open positions keep their stops and targets, so none is left unprotected: close them
            yourself, or with “Close all its positions”.
          </p>
          <div className="flex gap-2">
            <Button size="sm" variant="danger" busy={busy === 'stop'} onClick={() => void stop()}>
              Stop it
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              onClick={() => setConfirming(null)}
            >
              Keep it running
            </Button>
          </div>
        </div>
      ) : null}
      {confirming === 'close' ? (
        <div
          className="space-y-2 rounded-md border border-warn/40 p-3"
          role="group"
          aria-label="Close all automatic futures positions"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && busy === null) setConfirming(null);
          }}
        >
          <p className="text-sm">
            Close every position automatic futures trading opened, at market? Their stops and targets are
            cancelled first, then each is closed with a market order that only reduces it. Positions you
            opened yourself stay open. Automatic futures trading stays {s.enabled ? 'on' : 'off'}: use “Stop
            and cancel its entries” to switch it off.
          </p>
          <div className="flex gap-2">
            <Button size="sm" variant="danger" busy={busy === 'close'} onClick={() => void closeAll()}>
              Close them at market
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              onClick={() => setConfirming(null)}
            >
              Keep them open
            </Button>
          </div>
        </div>
      ) : null}

      {s.enabled && s.pausedUntil !== null ? (
        <Alert tone="warn" title="Paused for today">
          Today&apos;s closed automatic futures trades reached your daily loss limit of {s.rules.dailyLossPct}{' '}
          %. It opens nothing more until {formatInstant(s.pausedUntil)}.
        </Alert>
      ) : null}
      <p className="text-sm" data-auto-today="">
        Today, since 00:00 UTC: {s.today.orders} automatic {s.today.orders === 1 ? 'entry' : 'entries'}{' '}
        placed; its closed trades come to{' '}
        <span className="font-mono">
          {signed(s.today.result)} {s.today.asset}
        </span>{' '}
        after fees (simulated).
      </p>

      <form
        onSubmit={(e) => void save(e)}
        className="space-y-4"
        aria-label="Automatic futures trading rules"
        noValidate
      >
        <div className="grid gap-4 md:grid-cols-2">
          <Segments
            legend="Directions"
            name={`${ids}-directions`}
            options={DIRECTION_OPTIONS}
            value={draft.directions}
            onChange={(directions) => setDraft({ ...draft, directions })}
            hint="A long on a bullish setup gains when the price rises; a short on a bearish setup gains when it falls. A setup on a side left out is skipped with the reason “direction”."
          />
          <Segments
            legend="Leverage"
            name={`${ids}-leverage`}
            options={LEVERAGE_OPTIONS}
            value={draft.leverage}
            onChange={(n) => setDraft({ ...draft, leverage: n })}
            hint="Each position’s leverage, 1× unless you choose more. The higher it is, the nearer the liquidation price, and the more setups are skipped for “liquidation”."
          />
        </div>
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${ids}-venue`}>Futures account</Label>
            <Select
              id={`${ids}-venue`}
              value={draft.venue}
              onChange={(e) => setDraft({ ...draft, venue: e.target.value as Venue, instrumentIds: [] })}
            >
              {venueChoices.map((v) => (
                <option key={v} value={v}>
                  {VENUE_LABEL[v]}
                </option>
              ))}
            </Select>
          </div>
          <fieldset className="space-y-1">
            <legend className="text-sm font-medium">Pairs</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {venuePairs.map((i) => (
                <label key={i.id} className="flex items-center gap-1.5 text-sm">
                  <Checkbox
                    checked={draft.instrumentIds.includes(i.id)}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        instrumentIds: e.target.checked
                          ? [...draft.instrumentIds, i.id]
                          : draft.instrumentIds.filter((x) => x !== i.id),
                      })
                    }
                  />
                  {i.base}/{i.quote}
                </label>
              ))}
            </div>
            <p className="text-xs text-fg-muted">None ticked: every futures pair on this account.</p>
          </fieldset>
        </div>
        <fieldset
          className="space-y-1"
          aria-describedby={errors['patterns'] ? `${ids}-patterns-error` : undefined}
        >
          <legend className="text-sm font-medium">Patterns</legend>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {PATTERNS.map((p) => (
              <label key={p} className="flex items-center gap-1.5 text-sm">
                <Checkbox
                  checked={draft.patterns.includes(p)}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      patterns: e.target.checked
                        ? PATTERNS.filter((x) => x === p || draft.patterns.includes(x))
                        : draft.patterns.filter((x) => x !== p),
                    })
                  }
                />
                {PATTERN_TITLE[p]}
              </label>
            ))}
          </div>
          {errors['patterns'] ? (
            <p id={`${ids}-patterns-error`} className="text-xs text-crit">
              {errors['patterns']}
            </p>
          ) : null}
        </fieldset>
        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Size of each trade</legend>
          <div className="flex flex-wrap gap-x-6 gap-y-1">
            {(
              [
                ['fixed', 'A fixed margin'],
                ['risk', 'A share of the balance at risk'],
              ] as const
            ).map(([value, label]) => (
              <label key={value} className="flex items-center gap-1.5 text-sm">
                <input
                  type="radio"
                  name={`${ids}-sizing`}
                  value={value}
                  className="size-4 shrink-0 accent-accent"
                  checked={draft.sizing === value}
                  onChange={() => setDraft({ ...draft, sizing: value })}
                />
                {label}
              </label>
            ))}
          </div>
          <div className="max-w-sm">
            {draft.sizing === 'fixed' ? (
              <RuleNumber
                field="amount"
                id={`${ids}-amount`}
                label={`${NUMBER_FIELDS.amount.label} (${FUTURES_ASSET})`}
                draft={draft}
                error={errors['amount']}
                onChange={setDraft}
              />
            ) : (
              <RuleNumber
                field="riskPct"
                id={`${ids}-riskPct`}
                draft={draft}
                error={errors['riskPct']}
                onChange={setDraft}
              />
            )}
          </div>
        </fieldset>
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {NUMBER_ORDER.map((field) => (
            <RuleNumber
              key={field}
              field={field}
              id={`${ids}-${field}`}
              draft={draft}
              error={errors[field]}
              onChange={setDraft}
            />
          ))}
        </div>
        <div className="flex gap-2">
          <Button
            type="submit"
            busy={busy === 'save'}
            disabled={!dirty || (busy !== null && busy !== 'save')}
          >
            Save rules
          </Button>
          {dirty ? (
            <Button
              type="button"
              variant="secondary"
              disabled={busy !== null}
              onClick={() => {
                setDraft(saved);
                setErrors({});
              }}
            >
              Undo changes
            </Button>
          ) : null}
        </div>
        {s.enabled && dirty ? (
          <p className="text-xs text-fg-muted">Saved rules apply to the next setups it decides on.</p>
        ) : null}
      </form>
    </div>
  );
}

function DecisionLog({ pairs }: { pairs: readonly Instrument[] }) {
  const decisions = useFuturesDecisions();
  const timeZone = useDisplayTimeZone();
  const byId = new Map(pairs.map((i) => [i.id, i]));
  const items = decisions.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <section aria-labelledby="f-auto-log-title" className="space-y-2">
      <h3 id="f-auto-log-title" className="font-medium">
        Decisions
      </h3>
      {decisions.isPending ? (
        <Spinner label="Loading the decisions" />
      ) : decisions.isError ? (
        <Alert tone="crit" title="The decisions could not be loaded">
          {decisions.error.message}
        </Alert>
      ) : items.length === 0 ? (
        <p className="text-sm text-fg-muted">
          No decisions yet. Each confirmed setup it considers while on is listed here, bullish ones as longs
          and bearish ones as shorts, placed or skipped, with the reason.
        </p>
      ) : (
        <>
          <Table>
            <caption className="sr-only">Automatic futures trading decisions, newest first</caption>
            <thead>
              <tr>
                <Th>Time</Th>
                <Th>Pair</Th>
                <Th>Pattern</Th>
                <Th>Direction</Th>
                <Th>Outcome</Th>
                <Th>Why</Th>
                <Th>Order</Th>
              </tr>
            </thead>
            <tbody>
              {items.map((d) => {
                const i = byId.get(d.instrumentId);
                const o = OUTCOME[d.outcome];
                return (
                  <tr key={d.id} data-decision={d.outcome}>
                    <Td>{formatInstant(d.decidedAt, timeZone)}</Td>
                    <Td>{i ? `${i.base}/${i.quote}` : d.instrumentId}</Td>
                    <Td>{PATTERN_TITLE[d.pattern]}</Td>
                    <Td>{d.direction ? SIDE_LABEL[d.direction] : '—'}</Td>
                    <Td>
                      <Badge tone={o.tone}>{o.label}</Badge>
                    </Td>
                    <Td className="text-sm">{futuresDecisionText(d)}</Td>
                    <Td className="font-mono text-sm">{decisionOrderText(d)}</Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
          {decisions.hasNextPage ? (
            <Button
              size="sm"
              variant="secondary"
              busy={decisions.isFetchingNextPage}
              onClick={() => void decisions.fetchNextPage()}
            >
              Show older decisions
            </Button>
          ) : null}
        </>
      )}
    </section>
  );
}
