import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { type FormEvent, useId, useState } from 'react';
import {
  type AlertRule,
  AUTO_SKIP_REASONS,
  AUTO_SKIP_TEXT,
  type AutoDecision,
  type AutoDecisionTestnet,
  type AutoRules,
  AutoRulesSchema,
  type AutoSizing,
  type AutoSkipReason,
  DEFAULT_AUTO_RULES,
  type Instrument,
  type Pattern,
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
import { AutoTestnetSwitch } from '../components/auto-testnet-switch.js';
import { PracticeBanner } from '../components/practice-banner.js';
import { TestnetBanner } from '../components/testnet-banner.js';
import { ALERT_RULES_KEY, AUTO_TRADE_ALERTS, missingAutoTradeAlerts } from '../lib/alert-rules.js';
import { formatDecimal } from '../lib/decimal.js';
import { formatInstant } from '../lib/format.js';
import { VENUE_LABEL } from '../lib/market.js';
import { isLiveOrder, signed } from '../lib/practice.js';
import { PATTERN_TITLE, PATTERNS } from '../lib/setups.js';
import { decisionTestnetText, priceGapText } from '../lib/testnet.js';
import { PRACTICE_KEYS, useAutoDecisions, useAutoStrategy } from '../live/practice.js';
import { useDisplayTimeZone, useSession } from '../session.js';

/**
 * Automatic practice trading (Phase 16, REQUIREMENTS §11 revision 5, ADR 022): the user's own rules,
 * the switch, today's figures, the stop button and the decision log. The broker places the orders;
 * this card only changes what the user asked for. Practice balances only. Since 2026-11-16 it also
 * offers notifications of each automatic trade: alert rules of the user's own (ADR 022). Since Phase
 * 17 (ADR 028), a second switch copies its buys to the user's test-network account, and each decision
 * says whether its buy went there.
 */

type NumberField =
  'minScore' | 'minReward' | 'amount' | 'riskPct' | 'maxOpenTrades' | 'maxOrdersPerDay' | 'dailyLossPct';

/** What a fixed amount is counted in: the quote currency of the account's pairs. */
const QUOTE_OF: Record<Venue, string> = { binance: 'USDT', coinbase: 'USD', replay: 'USDT or USD' };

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
    hint: 'Target 1’s distance over the stop’s: 2 means it could win twice what it risks.',
  },
  amount: {
    label: 'Amount per buy',
    min: 1,
    max: 100_000,
    step: '1',
    hint: 'Each buy spends about this much, rounded down to the pair’s quantity step and capped at the free balance.',
  },
  riskPct: {
    label: 'Risk per trade (% of the free balance)',
    min: 0.1,
    max: 2,
    step: '0.1',
    hint: 'The position-size calculator suggests 0.5–1 %. The size is capped at what the free balance buys.',
  },
  maxOpenTrades: { label: 'Open automatic trades at most', min: 1, max: 10, step: '1', whole: true },
  maxOrdersPerDay: { label: 'Automatic orders a day at most', min: 1, max: 50, step: '1', whole: true },
  dailyLossPct: {
    label: 'Daily loss limit (% of the starting balance)',
    min: 1,
    max: 10,
    step: '0.5',
    hint: 'When the day’s closed automatic trades lose this much, it pauses until 00:00 UTC.',
  },
};
/** The fields in the grid; the amount and the risk per trade sit with the size choice. */
const NUMBER_ORDER: readonly NumberField[] = [
  'minScore',
  'minReward',
  'maxOpenTrades',
  'maxOrdersPerDay',
  'dailyLossPct',
];
const ALL_NUMBER_FIELDS = Object.keys(NUMBER_FIELDS) as NumberField[];

interface RulesDraft extends Record<NumberField, string> {
  venue: Venue;
  instrumentIds: string[];
  patterns: Pattern[];
  sizing: AutoSizing;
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
      ALL_NUMBER_FIELDS.map((f) => [f, f === unused && !inBounds(f) ? DEFAULT_AUTO_RULES[f] : num(d[f])]),
    ),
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

const CANCEL_TEXT: Record<string, string> = {
  invalidated: 'The setup was invalidated before the buy filled.',
  expired_no_entry: 'The setup expired before its entry was reached.',
  expired: 'The setup expired.',
  expired_open: 'The setup expired.',
  target_reached: 'The setup reached its target before the buy filled.',
  ambiguous: 'The setup ended without a clear outcome.',
  stopped: 'You stopped automatic trading.',
};

const OUTCOME: Record<AutoDecision['outcome'], { label: string; tone: 'ok' | 'warn' | 'neutral' }> = {
  placed: { label: 'Placed', tone: 'ok' },
  skipped: { label: 'Skipped', tone: 'neutral' },
  refused: { label: 'Refused', tone: 'warn' },
  cancelled: { label: 'Cancelled', tone: 'neutral' },
};

/** Why, in words. */
export function decisionText(d: Pick<AutoDecision, 'outcome' | 'reason'>): string {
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
  return CANCEL_TEXT[reason] ?? reason;
}

/** What the last action came to: kept by the card, as a saved change re-creates the form. */
interface Result {
  tone: 'ok' | 'warn' | 'crit';
  title: string;
  body?: string;
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

/**
 * The user's alert rules, and the notifications of automatic trades they do not give yet (changed
 * 2026-11-16; ADR 022). `create` makes the missing rules through the Alert Center's own endpoint, so
 * they are the user's to change or delete there; `ask` asks for desktop or browser notifications, and
 * must be called from the click, as browsers ignore a request made without one.
 */
function useAutoTradeAlerts() {
  const { client, platform } = useSession();
  const queryClient = useQueryClient();
  const rules = useQuery({
    queryKey: ALERT_RULES_KEY,
    queryFn: () => client.request<AlertRule[]>('GET', '/api/v1/alerts/rules'),
  });
  const missing = rules.data ? missingAutoTradeAlerts(rules.data) : null;
  const ask = () => {
    void platform.requestNotificationPermission?.().catch(() => undefined);
  };
  const create = async () => {
    try {
      for (const rule of missing ?? []) await client.request<AlertRule>('POST', '/api/v1/alerts/rules', rule);
    } finally {
      await queryClient.invalidateQueries({ queryKey: ALERT_RULES_KEY });
    }
  };
  return { rules, missing, ask, create };
}
type AutoTradeAlerts = ReturnType<typeof useAutoTradeAlerts>;

export function AutomaticTradingCard({
  instruments,
  venues,
  openOrders,
  onAnnounce,
}: {
  /** The practice pairs (monitored and enabled). */
  instruments: readonly Instrument[];
  /** Venues with a practice account and practice pairs. */
  venues: readonly Venue[];
  openOrders: readonly PracticeOrder[];
  onAnnounce: (t: string) => void;
}) {
  const strategy = useAutoStrategy();
  const [result, setResult] = useState<Result | null>(null);
  return (
    <Card aria-labelledby="auto-title" data-automatic="">
      <CardHeader>
        <CardTitle id="auto-title">Automatic trading (simulated)</CardTitle>
        {strategy.data ? <AutoStatus strategy={strategy.data} /> : null}
      </CardHeader>
      <CardContent className="space-y-4">
        <PracticeBanner />
        <p className="text-sm text-fg-muted">
          When it is on, the platform places practice orders for you: on each confirmed bullish setup that
          matches your rules, a limit buy at the setup&apos;s entry, with a stop at its invalidation and a
          target at its first target. Each buy spends a fixed amount (10 USDT unless you change it), or the
          position-size calculator&apos;s size for your risk per trade. Practice balances only: no real money,
          and nothing reaches an exchange. The AI never decides an order. Simulated results are not a guide to
          what real trading would return.
        </p>
        {strategy.isPending ? (
          <Spinner label="Loading your automatic trading" />
        ) : strategy.isError ? (
          <Alert tone="crit" title="Your automatic trading could not be loaded">
            {strategy.error.message}
          </Alert>
        ) : (
          <AutomaticBody
            key={strategy.data.version}
            strategy={strategy.data}
            instruments={instruments}
            venues={venues}
            liveAutoOrders={openOrders.filter((o) => o.source === 'auto' && isLiveOrder(o)).length}
            onAnnounce={onAnnounce}
            onResult={setResult}
          />
        )}
        {result ? (
          <Alert tone={result.tone} title={result.title}>
            {result.body}
          </Alert>
        ) : null}
        <DecisionLog instruments={instruments} />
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
  instruments,
  venues,
  liveAutoOrders,
  onAnnounce,
  onResult: setResult,
}: {
  strategy: PracticeStrategy;
  instruments: readonly Instrument[];
  venues: readonly Venue[];
  liveAutoOrders: number;
  onAnnounce: (t: string) => void;
  onResult: (r: Result | null) => void;
}) {
  const { client } = useSession();
  const queryClient = useQueryClient();
  const saved = toDraft(s.rules);
  const [draft, setDraft] = useState<RulesDraft>(saved);
  const [errors, setErrors] = useState<Partial<Record<string, string>>>({});
  const [confirming, setConfirming] = useState<'on' | 'stop' | null>(null);
  const [busy, setBusy] = useState<'save' | 'on' | 'off' | 'stop' | null>(null);
  const alerts = useAutoTradeAlerts();
  const offerAlerts = (alerts.missing?.length ?? 0) > 0;
  const [notify, setNotify] = useState(true);
  const ids = useId();
  const dirty = !sameRules(draft, saved);
  const venuePairs = instruments.filter((i) => i.venue === draft.venue);
  const savedPairs = instruments.filter((i) => s.rules.instrumentIds.includes(i.id));

  const settle = (next: PracticeStrategy) => {
    // As the query reads it, with the defaults of fields an older server leaves out; an answer that
    // cannot be read is read again instead.
    const parsed = PracticeStrategySchema.safeParse(next);
    if (parsed.success) queryClient.setQueryData(PRACTICE_KEYS.automatic, parsed.data);
    else void queryClient.invalidateQueries({ queryKey: PRACTICE_KEYS.automatic });
    void queryClient.invalidateQueries({ queryKey: PRACTICE_KEYS.decisions });
  };
  const failed = (err: unknown, title: string) => {
    if (err instanceof ApiError && err.status === 409) {
      setResult({
        tone: 'warn',
        title: 'Changed in another tab or device',
        body: 'Your automatic trading was changed elsewhere and has been loaded again. Check it, then try again.',
      });
      void queryClient.invalidateQueries({ queryKey: PRACTICE_KEYS.automatic });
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
        await client.request<PracticeStrategy>('PUT', '/api/v1/practice/automatic', {
          version: s.version,
          rules: built.rules,
        }),
      );
      onAnnounce('Automatic trading rules saved.');
    } catch (err) {
      failed(err, 'The rules could not be saved');
    } finally {
      setBusy(null);
    }
  };

  const switchOn = async () => {
    setResult(null);
    setBusy('on');
    const withAlerts = notify && offerAlerts;
    if (withAlerts) alerts.ask();
    let next: PracticeStrategy;
    try {
      next = await client.request<PracticeStrategy>('POST', '/api/v1/practice/automatic/on', {
        version: s.version,
      });
    } catch (err) {
      setConfirming(null);
      failed(err, 'Automatic trading could not be switched on');
      setBusy(null);
      return;
    }
    // The notifications before the card shows it on: showing it re-creates this form.
    let alertsError: unknown = null;
    if (withAlerts) {
      try {
        await alerts.create();
      } catch (err) {
        alertsError = err;
      }
    }
    settle(next);
    setBusy(null);
    onAnnounce(
      withAlerts && !alertsError
        ? 'Automatic practice trading is on. You will be notified of each automatic buy and sale.'
        : 'Automatic practice trading is on.',
    );
    if (alertsError)
      setResult({
        tone: 'warn',
        title: 'Automatic trading is on, but its notifications could not be set up',
        body: `${errorText(alertsError, 'Please try again.')} Use “Notify me of automatic trades” to try again.`,
      });
  };

  const switchOff = async () => {
    setResult(null);
    setBusy('off');
    try {
      settle(await client.request<PracticeStrategy>('POST', '/api/v1/practice/automatic/off'));
      onAnnounce(
        'Automatic practice trading is off. Its working orders stay until they fill, or their setups end.',
      );
    } catch (err) {
      failed(err, 'Automatic trading could not be switched off');
    } finally {
      setBusy(null);
    }
  };

  const stop = async () => {
    setResult(null);
    setBusy('stop');
    try {
      const res = await client.requestWithStatus<PracticeStrategy>('POST', '/api/v1/practice/automatic/stop');
      settle(res.body);
      void queryClient.invalidateQueries({ queryKey: PRACTICE_KEYS.open });
      const done = res.status === 200;
      // The stop also switches the test-network copy off and cancels its orders there (ADR 028).
      const testnet = !s.testnet.enabled
        ? ''
        : done
          ? ' On the test network too: it is off, and its orders there are cancelled. What they bought stays in your test balance.'
          : ' On the test network too: it is off, and its orders there are being cancelled. What they bought stays in your test balance.';
      setResult({
        tone: 'ok',
        title: done ? 'Stopped' : 'Stopping',
        body: done
          ? `Automatic trading is off and its orders are cancelled. What it bought stays in your practice balance.${testnet}`
          : `Automatic trading is off; its orders are being cancelled. What it bought stays in your practice balance.${testnet}`,
      });
      onAnnounce(
        done ? 'Automatic trading stopped; its orders are cancelled.' : 'Automatic trading stopping.',
      );
      setConfirming(null);
    } catch (err) {
      failed(err, 'Automatic trading could not be stopped');
    } finally {
      setBusy(null);
    }
  };

  const pairsText = savedPairs.length
    ? savedPairs.map((i) => `${i.base}/${i.quote}`).join(', ')
    : `every practice pair on ${VENUE_LABEL[s.rules.venue]}`;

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
        <Label htmlFor={`${ids}-switch`}>Automatic practice trading</Label>
        {!s.enabled && dirty ? (
          <span className="text-xs text-fg-muted">Save or undo your changes to switch it on.</span>
        ) : null}
        {s.enabled || liveAutoOrders > 0 ? (
          <Button
            size="sm"
            variant="danger"
            className="ml-auto"
            disabled={busy !== null}
            onClick={() => setConfirming('stop')}
          >
            Stop and cancel its orders
          </Button>
        ) : null}
      </div>

      {confirming === 'on' ? (
        <div
          className="space-y-2 rounded-md border border-practice/50 p-3"
          role="group"
          aria-label="Switch on automatic practice trading"
        >
          <p className="text-sm">
            Switch on automatic practice trading? On confirmed bullish setups ({pairsText};{' '}
            {s.rules.patterns.length === PATTERNS.length
              ? 'every pattern'
              : s.rules.patterns.map((p) => PATTERN_TITLE[p]).join(', ')}
            ; score {s.rules.minScore} or more; reward at least {s.rules.minReward} times the risk), it places
            practice limit buys on your {VENUE_LABEL[s.rules.venue]} practice account,{' '}
            {s.rules.sizing === 'fixed'
              ? `each spending about ${s.rules.amount} ${QUOTE_OF[s.rules.venue]}`
              : `each risking ${s.rules.riskPct} % of the free balance`}
            , with a stop and a target. At most {s.rules.maxOpenTrades} open at once and{' '}
            {s.rules.maxOrdersPerDay} a day; it pauses until 00:00 UTC once the day&apos;s closed trades lose{' '}
            {s.rules.dailyLossPct} % of the starting balance. You can stop it at any time.
            {s.testnet.enabled
              ? ' “Also on the test network” is on: each buy is also placed on Binance’s test network, with test funds.'
              : null}
          </p>
          {offerAlerts ? (
            <label className="flex items-start gap-2 text-sm">
              <Checkbox className="mt-0.5" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
              Notify me of each automatic buy and sale: in my inbox, and on my desktop or in my browser while
              the app is open
            </label>
          ) : null}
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
          aria-label="Stop automatic practice trading"
        >
          <p className="text-sm">
            Stop automatic practice trading? It switches off, and its{' '}
            {liveAutoOrders === 1 ? 'working order is' : `${liveAutoOrders} working orders are`} cancelled,
            stops and targets included. What it bought stays in your practice balance.
            {s.testnet.enabled
              ? ' It stops on the test network too: the switch goes off, and its orders there are cancelled, exits included. What they bought stays in your test balance.'
              : null}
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

      <div
        className="space-y-2 rounded-md border border-testnet/40 p-3"
        data-auto-testnet={s.testnet.enabled ? 'on' : 'off'}
      >
        <TestnetBanner />
        <AutoTestnetSwitch
          strategy={s}
          blocked={dirty ? 'Save or undo your changes to switch it on.' : null}
          onAnnounce={onAnnounce}
          onResult={setResult}
        />
      </div>

      {s.enabled && s.pausedUntil !== null ? (
        <Alert tone="warn" title="Paused for today">
          Today&apos;s closed automatic trades reached your daily loss limit of {s.rules.dailyLossPct} %. It
          places nothing more until {formatInstant(s.pausedUntil)}.
        </Alert>
      ) : null}
      <p className="text-sm" data-auto-today="">
        Today, since 00:00 UTC: {s.today.orders} automatic {s.today.orders === 1 ? 'buy' : 'buys'} placed; its
        closed trades come to{' '}
        <span className="font-mono">
          {signed(s.today.result)} {s.today.asset}
        </span>{' '}
        (simulated).
      </p>
      <AutoNotifications alerts={alerts} onAnnounce={onAnnounce} onResult={setResult} />

      <form
        onSubmit={(e) => void save(e)}
        className="space-y-4"
        aria-label="Automatic trading rules"
        noValidate
      >
        <div className="grid gap-4 md:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${ids}-venue`}>Practice account</Label>
            <Select
              id={`${ids}-venue`}
              value={draft.venue}
              onChange={(e) => setDraft({ ...draft, venue: e.target.value as Venue, instrumentIds: [] })}
            >
              {venues.map((v) => (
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
            <p className="text-xs text-fg-muted">None ticked: every practice pair on this account.</p>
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
          <legend className="text-sm font-medium">Size of each buy</legend>
          <div className="flex flex-wrap gap-x-6 gap-y-1">
            {(
              [
                ['fixed', 'A fixed amount'],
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
                label={`${NUMBER_FIELDS.amount.label} (${QUOTE_OF[draft.venue]})`}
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

/** Whether the user is notified of automatic trades, and one click to be (changed 2026-11-16). */
function AutoNotifications({
  alerts,
  onAnnounce,
  onResult,
}: {
  alerts: AutoTradeAlerts;
  onAnnounce: (t: string) => void;
  onResult: (r: Result | null) => void;
}) {
  const [busy, setBusy] = useState(false);
  const { rules, missing } = alerts;
  if (rules.isPending) return <p className="text-sm text-fg-muted">Checking your notifications…</p>;
  if (rules.isError)
    return (
      <p className="text-sm text-fg-muted">Your notifications could not be checked: {rules.error.message}</p>
    );
  if (!missing?.length)
    return (
      <p className="text-sm" data-auto-notify="on">
        Notifications are on for each automatic buy placed, each practice order filled, each stop or target
        sold, a pause, and each automatic trade on the test network: in your inbox, and on your desktop or in
        your browser while the app is open, as your alert rules say. Change them in the{' '}
        <Link to="/alerts" className="text-accent underline">
          Alert Center
        </Link>
        .
      </p>
    );
  const notifyMe = async () => {
    onResult(null);
    alerts.ask();
    setBusy(true);
    try {
      await alerts.create();
      onAnnounce('You will be notified of each automatic buy and sale.');
    } catch (err) {
      onResult({
        tone: 'crit',
        title: 'The notifications could not be set up',
        body: errorText(err, 'Please try again.'),
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-3" data-auto-notify="off">
      <p className="text-sm">
        {missing.length === AUTO_TRADE_ALERTS.length
          ? 'You are not notified of automatic trades.'
          : 'You are not notified of every automatic trade.'}
      </p>
      <Button size="sm" variant="secondary" busy={busy} onClick={() => void notifyMe()}>
        Notify me of automatic trades
      </Button>
    </div>
  );
}

/** A placed decision's copy on the test network (ADR 028): sent, waiting, or not sent and why. */
function DecisionTestnet({ testnet: t }: { testnet: AutoDecisionTestnet | null }) {
  if (!t) return <span className="text-fg-muted">—</span>;
  return (
    <span data-testnet-state={t.state}>
      {t.state === 'sent' ? (
        <Link to="/practice/test-network" className="text-testnet underline">
          {decisionTestnetText(t)}
        </Link>
      ) : (
        decisionTestnetText(t)
      )}
      {t.priceGapPct !== null ? (
        <span className="block text-xs text-fg-muted">{priceGapText(t.priceGapPct)}</span>
      ) : null}
    </span>
  );
}

function DecisionLog({ instruments }: { instruments: readonly Instrument[] }) {
  const decisions = useAutoDecisions();
  const timeZone = useDisplayTimeZone();
  const byId = new Map(instruments.map((i) => [i.id, i]));
  const items = decisions.data?.pages.flatMap((p) => p.items) ?? [];
  // The test-network column once any decision listed has a copy there.
  const testnet = items.some((d) => Boolean(d.testnet));
  return (
    <section aria-labelledby="auto-log-title" className="space-y-2">
      <h3 id="auto-log-title" className="font-medium">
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
          No decisions yet. Each confirmed bullish setup it considers while on is listed here, placed or
          skipped, with the reason.
        </p>
      ) : (
        <>
          <Table>
            <caption className="sr-only">Automatic trading decisions, newest first</caption>
            <thead>
              <tr>
                <Th>Time</Th>
                <Th>Pair</Th>
                <Th>Pattern</Th>
                <Th>Outcome</Th>
                <Th>Why</Th>
                <Th>Order</Th>
                {testnet ? <Th>Test network</Th> : null}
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
                    <Td>
                      <Badge tone={o.tone}>{o.label}</Badge>
                    </Td>
                    <Td className="text-sm">{decisionText(d)}</Td>
                    <Td className="font-mono text-sm">
                      {d.order
                        ? `Buy ${formatDecimal(d.order.quantity)} at ${formatDecimal(d.order.limitPrice)}${d.order.stop ? `, stop ${formatDecimal(d.order.stop)}` : ''}${d.order.target ? `, target ${formatDecimal(d.order.target)}` : ''}`
                        : '—'}
                    </Td>
                    {testnet ? (
                      <Td className="text-sm">
                        <DecisionTestnet testnet={d.testnet} />
                      </Td>
                    ) : null}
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
