import { useQueryClient } from '@tanstack/react-query';
import { useSearch } from '@tanstack/react-router';
import { type FormEvent, Fragment, type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  channels,
  FUTURES_LABEL,
  FUTURES_VENUES,
  FuturesAccountViewSchema,
  type FuturesPosition,
  type Instrument,
  PracticeAccountSchema,
  type PracticeAutomaticMessage,
  type PracticeFill,
  type PracticeOrder,
  PracticeOrderSchema,
  REFUSAL_TEXT,
  RefusalReasonSchema,
  type Ticker,
} from '@cip/contracts';
import { dec } from '@cip/domain';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Label,
  Select,
  Spinner,
  StatusBadge,
  Table,
  Td,
  Th,
} from '@cip/ui';
import { ApiError } from '../api/client.js';
import { useInstruments } from '../api/queries.js';
import { FuturesLabel } from '../components/futures-label.js';
import { PracticeBanner } from '../components/practice-banner.js';
import { PracticeTabs } from '../components/practice-tabs.js';
import { Segments } from '../components/segments.js';
import { formatDecimal, stepDecimals } from '../lib/decimal.js';
import { formatInstant } from '../lib/format.js';
import {
  amountProblem,
  describeFuturesOrder,
  EMPTY_FUTURES_DRAFT,
  estimateFutures,
  FUTURES_ASSET,
  FUTURES_STATUS_LABEL,
  type FuturesDraft,
  type FuturesEstimate,
  futuresFillText,
  futuresOrderKind,
  futuresPairs,
  type FuturesProblem,
  futuresProblems,
  type FuturesVenue,
  isFuturesVenue,
  LEVERAGES,
  openingLeverage,
  POSITION_STATUS_LABEL,
  priceNow,
  SIDE_LABEL,
  stopBeyondLiquidation,
  unrealisedAt,
  unrealisedNow,
} from '../lib/futures.js';
import { VENUE_LABEL } from '../lib/market.js';
import {
  feePct,
  isLiveOrder,
  newClientOrderId,
  ORDER_TYPE_LABEL,
  type Quote,
  signed,
} from '../lib/practice.js';
import { type FuturesSearch, readFuturesSearch } from '../lib/search.js';
import {
  useApplyFuturesOrder,
  useFuturesAccount,
  useFuturesFills,
  useFuturesOpenOrders,
  useFuturesOrderHistory,
  useFuturesPositionHistory,
  useFuturesPositions,
  useLastPrices,
} from '../live/futures.js';
import { useLatest } from '../live/hooks.js';
import { FUTURES_KEYS, putFuturesAccount, usePracticeChannel } from '../live/practice.js';
import { useDisplayTimeZone, useSession } from '../session.js';
import { AutomaticFuturesCard } from './practice-automatic-futures.js';

const FLAG_LABEL: Record<PracticeFill['flags'][number], string> = {
  thin_book: 'Thin book',
  underlying_closed: 'Gold market closed',
  liquidation: 'Liquidation',
};
const FLAG_HINT: Record<PracticeFill['flags'][number], string> = {
  thin_book:
    'The order took a large share of the order book near the best price; a real fill would be less certain.',
  underlying_closed: 'The gold market was closed: PAXG traded without its reference price.',
  liquidation: 'The position was closed at market because a trade reached its liquidation price.',
};

const EMPTY_POSITIONS: readonly FuturesPosition[] = [];
const EMPTY_ORDERS: readonly PracticeOrder[] = [];

const priceDecimals = (i: Instrument | undefined) => (i ? stepDecimals(i.priceTick) : 0);
/** A price as the venue or the user gave it, on the pair's steps. */
const shownPrice = (v: string | null, i: Instrument | undefined) =>
  v === null ? '—' : formatDecimal(v, priceDecimals(i));
/** A price the server or the page worked out (an average entry, a liquidation price), rounded to the pair's steps. */
const derivedPrice = (v: string | null, i: Instrument | undefined) =>
  v === null ? '—' : formatDecimal(dec(v).round(priceDecimals(i)).toString(), priceDecimals(i));
/** A long at 1× is never liquidated: its liquidation price is 0. */
const liquidationText = (v: string, i: Instrument | undefined) =>
  dec(v).lte(0) ? 'None' : derivedPrice(v, i);
/** An amount of USDT, rounded for reading. */
const usdt = (v: string, dp = 2) => formatDecimal(dec(v).round(dp).toString());
const pairName = (i: Instrument | undefined, fallback: string) => (i ? `${i.base}/${i.quote}` : fallback);
const venueOf = (v: string): FuturesVenue => (isFuturesVenue(v) ? v : 'binance');

/** An order as the api answered it, with the defaults of fields an older server leaves out. */
function readOrder(raw: unknown): PracticeOrder {
  const parsed = PracticeOrderSchema.safeParse(raw);
  return parsed.success ? parsed.data : (raw as PracticeOrder);
}

/** "The leverage must be … (detail)": the refusal's reason in words, and the server's detail if it adds to it. */
function refusalText(err: ApiError): string | undefined {
  const reason = RefusalReasonSchema.safeParse(err.problem?.reason);
  const text = reason.success ? REFUSAL_TEXT[reason.data] : undefined;
  const detail = err.problem?.detail;
  if (!text) return detail;
  return detail && detail !== text ? `${text} ${detail}` : text;
}

interface Outcome {
  tone: 'ok' | 'warn' | 'crit';
  title: string;
  body?: string;
}

/**
 * Practice Trading → Futures (simulated) (Phase 18, REQUIREMENTS §11 revision 9, ADR 029): long and
 * short positions with 1×–5× leverage on isolated margin, on the user's futures practice account. Its
 * orders fill from Binance's live spot trades and order books inside the platform; nothing reaches an
 * exchange. A person places every manual order after a confirmation that shows the side, leverage,
 * margin, value, liquidation price and fees; automatic futures trading places orders only under the
 * user's own rules, once they switch it on. Every part carries the practice banner and the futures
 * label, and states the simulation's limits.
 */
export function PracticeFuturesPage() {
  const params: unknown = useSearch({ strict: false });
  const search = readFuturesSearch(params);
  const instruments = useInstruments();
  const positions = useFuturesPositions();
  const openOrders = useFuturesOpenOrders();
  const [announcement, setAnnouncement] = useState('');
  const pairs = useMemo(() => futuresPairs(instruments.data ?? []), [instruments.data]);
  const byId = useMemo(() => new Map((instruments.data ?? []).map((i) => [i.id, i])), [instruments.data]);
  const venues = useMemo(() => FUTURES_VENUES.filter((v) => pairs.some((i) => i.venue === v)), [pairs]);
  const open = positions.data ?? EMPTY_POSITIONS;
  const prices = useLastPrices(open.map((p) => p.instrumentId));
  const pairOf = (id: string) => pairName(byId.get(id), 'a pair');
  usePracticeChannel(undefined, undefined, {
    onFill: (fill, order) => setAnnouncement(futuresFillText(fill, order, byId.get(fill.instrumentId))),
    onOrder: (order) => {
      if (order.status === 'refused')
        setAnnouncement(
          `Futures order on ${pairOf(order.instrumentId)} refused: ${order.refusalReason ? REFUSAL_TEXT[order.refusalReason] : 'see Finished futures orders.'}`,
        );
    },
    onPosition: (p) => {
      if (p.status === 'liquidated')
        setAnnouncement(
          `Your ${p.side} on ${pairOf(p.instrumentId)} was liquidated: it lost its margin and no more. Simulated.`,
        );
    },
    onAutomatic: (m) => {
      const text = automaticText(m, pairOf);
      if (text) setAnnouncement(text);
    },
  });

  return (
    <div className="max-w-6xl space-y-6 border-t-4 border-practice pt-4" data-practice="" data-futures="">
      <header className="space-y-2">
        <h1 className="text-xl font-semibold">Practice Trading</h1>
        <PracticeTabs />
        <PracticeBanner />
        <FuturesLabel />
        <p className="text-sm text-fg-muted">
          Open a long, which gains when the price rises, or a short, which gains when it falls, on a simulated
          futures account with a balance of its own. Each position has 1× to 5× leverage on isolated margin,
          so it can lose its margin and no more. Orders fill from Binance&apos;s live spot trades and order
          books inside the platform; nothing reaches an exchange. Simulated results are not a guide to what
          real trading would return.
        </p>
      </header>
      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>
      {instruments.isPending ? (
        <Spinner label="Loading the futures pairs" />
      ) : instruments.isError ? (
        <Alert tone="crit" title="The pairs could not be loaded">
          {instruments.error.message}
        </Alert>
      ) : venues.length === 0 ? (
        <Alert tone="info" title="No pair for futures practice">
          Simulated futures trade Binance&apos;s practice pairs quoted in USDT, and none is enabled now.
        </Alert>
      ) : (
        <>
          <div className="grid gap-6 lg:grid-cols-2">
            <TicketCard pairs={pairs} positions={open} search={search} />
            <AccountCard venues={venues} positions={open} prices={prices} onAnnounce={setAnnouncement} />
          </div>
          <PositionsCard
            positions={open}
            pending={positions.isPending}
            error={positions.isError ? positions.error.message : null}
            byId={byId}
            prices={prices}
            onAnnounce={setAnnouncement}
          />
          <OpenOrdersCard
            orders={openOrders.data ?? EMPTY_ORDERS}
            pending={openOrders.isPending}
            byId={byId}
            onAnnounce={setAnnouncement}
          />
          <AutomaticFuturesCard
            pairs={pairs}
            venues={venues}
            openOrders={openOrders.data ?? EMPTY_ORDERS}
            positions={open}
            onAnnounce={setAnnouncement}
          />
          <HistoryCard byId={byId} />
        </>
      )}
    </div>
  );
}

/** What an automatic futures message says, for the page's announcement. */
function automaticText(m: PracticeAutomaticMessage, pairOf: (id: string) => string): string {
  if (m.event === 'decision')
    return m.decision.outcome === 'placed'
      ? `Automatic futures ${m.decision.direction ?? 'entry'} placed on ${pairOf(m.decision.instrumentId)}. Simulated.`
      : '';
  if (m.event === 'paused')
    return 'Automatic futures trading paused until 00:00 UTC: the daily loss limit was reached.';
  if (m.event === 'stopped')
    return `Automatic futures trading stopped: ${m.cancelled} unfilled ${m.cancelled === 1 ? 'entry' : 'entries'} cancelled. Open positions keep their stops and targets.`;
  return `Close all: ${m.closed} automatic ${m.closed === 1 ? 'position is' : 'positions are'} closing at market. Simulated.`;
}

// ── form parts ───────────────────────────────────────────────────────────────────────────────────

function Field({
  id,
  label,
  value,
  onChange,
  hint,
  error,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  hint?: string;
  error?: string | undefined;
}) {
  const describedBy = [hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ');
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        inputMode="decimal"
        autoComplete="off"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy || undefined}
      />
      {hint ? (
        <p id={`${id}-hint`} className="text-xs text-fg-muted">
          {hint}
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

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-fg-muted">{label}</dt>
      <dd className="font-mono text-sm">{children}</dd>
    </div>
  );
}

// ── the order ticket ─────────────────────────────────────────────────────────────────────────────

const FIELD_ID: Record<keyof FuturesDraft, string> = {
  side: 'f-side-long',
  type: 'f-type-market',
  leverage: 'f-leverage-1',
  sizeBy: 'f-size-margin',
  margin: 'f-margin',
  quantity: 'f-qty',
  limitPrice: 'f-limit',
  stop: 'f-stop',
  target: 'f-target',
};

const LEVERAGE_OPTIONS = LEVERAGES.map((n) => ({ value: n, label: `${n}×` }));

function TicketCard({
  pairs,
  positions,
  search,
}: {
  pairs: readonly Instrument[];
  positions: readonly FuturesPosition[];
  search: FuturesSearch;
}) {
  const session = useSession();
  const queryClient = useQueryClient();
  const applyOrder = useApplyFuturesOrder();
  const fromSetup = search.setup !== undefined && pairs.some((i) => i.id === search.instrument);
  const [instrumentId, setInstrumentId] = useState(search.instrument ?? '');
  const instrument = pairs.find((i) => i.id === instrumentId) ?? pairs[0]!;
  const [draft, setDraft] = useState<FuturesDraft>(() =>
    fromSetup
      ? {
          ...EMPTY_FUTURES_DRAFT,
          side: search.side ?? 'long',
          type: search.limit ? 'limit' : 'market',
          sizeBy: search.quantity ? 'quantity' : 'margin',
          quantity: search.quantity ?? '',
          limitPrice: search.limit ?? '',
          stop: search.stop ?? '',
          target: search.target ?? '',
        }
      : EMPTY_FUTURES_DRAFT,
  );
  const [step, setStep] = useState<'edit' | 'review'>('edit');
  /** The estimate the confirmation shows, kept as it was when the user asked to review. */
  const [frozen, setFrozen] = useState<FuturesEstimate | null>(null);
  const [problems, setProblems] = useState<FuturesProblem[]>([]);
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const clientOrderId = useRef<string | null>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const backToForm = useRef(false);
  const venue = venueOf(instrument.venue);
  const account = useFuturesAccount(venue);
  const ticker = useLatest<Ticker>(channels.ticker(instrument.id));
  const quote: Quote = { bid: ticker.data?.bid ?? null, ask: ticker.data?.ask ?? null };
  const costs = account.data?.settings;
  const estimate = estimateFutures(draft, quote, instrument, costs);
  const pd = priceDecimals(instrument);
  const held = positions.find((p) => p.instrumentId === instrument.id && p.status === 'open');

  useEffect(() => {
    if (step === 'review') reviewHeading.current?.focus();
    else if (backToForm.current) {
      backToForm.current = false;
      document.getElementById('f-review')?.focus();
    }
  }, [step]);

  const set = (patch: Partial<FuturesDraft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setProblems((ps) => ps.filter((p) => !(p.field in patch)));
    setOutcome(null);
  };
  const errorOf = (field: keyof FuturesDraft) => problems.find((p) => p.field === field)?.message;

  const review = (e: FormEvent) => {
    e.preventDefault();
    const found = futuresProblems(draft, instrument, quote);
    setProblems(found);
    setOutcome(null);
    if (found.length) {
      document.getElementById(FIELD_ID[found[0]!.field])?.focus();
      return;
    }
    if (!estimate) {
      setOutcome({
        tone: 'warn',
        title: 'The order cannot be estimated yet',
        body: account.isError
          ? `The futures account could not be loaded: ${account.error.message}`
          : 'Wait for the futures account and the live price to load, then review the order again.',
      });
      return;
    }
    clientOrderId.current = newClientOrderId();
    setFrozen(estimate);
    setStep('review');
  };

  const back = () => {
    clientOrderId.current = null;
    backToForm.current = true;
    setStep('edit');
  };

  const place = async () => {
    const key = clientOrderId.current;
    if (!key || !frozen) return;
    setSending(true);
    try {
      const order = readOrder(
        await session.client.request<unknown>('POST', '/api/v1/practice/futures/orders', {
          clientOrderId: key,
          instrumentId: instrument.id,
          side: draft.side,
          type: draft.type,
          quantity: frozen.quantity,
          leverage: draft.leverage,
          ...(draft.type === 'limit' ? { limitPrice: draft.limitPrice.trim() } : {}),
          ...(draft.stop.trim() ? { stop: draft.stop.trim() } : {}),
          ...(draft.target.trim() ? { target: draft.target.trim() } : {}),
          ...(fromSetup && instrument.id === search.instrument ? { setupId: search.setup } : {}),
        }),
      );
      applyOrder(order);
      void queryClient.invalidateQueries({ queryKey: FUTURES_KEYS.account(venue) });
      setOutcome({
        tone: 'ok',
        title: 'Futures order submitted',
        body: `${describeFuturesOrder(order, instrument)}. It fills from the live market; its progress shows under Open futures orders.`,
      });
      clientOrderId.current = null;
      setStep('edit');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'ORDER_REFUSED') {
        setOutcome({ tone: 'crit', title: 'The futures order was refused', body: refusalText(err) });
        void queryClient.invalidateQueries({ queryKey: FUTURES_KEYS.done });
        clientOrderId.current = null;
        setStep('edit');
      } else if (err instanceof ApiError && err.code === 'VALIDATION_FAILED' && err.problem?.errors?.length) {
        // The server checks the quantity; the user may have typed a margin instead.
        const fieldOf = (path: string): keyof FuturesDraft | null => {
          const f = path === 'quantity' && draft.sizeBy === 'margin' ? 'margin' : path;
          return f in FIELD_ID ? (f as keyof FuturesDraft) : null;
        };
        setProblems(
          err.problem.errors.flatMap((x) => {
            const field = fieldOf(x.path);
            return field ? [{ field, message: x.message }] : [];
          }),
        );
        setOutcome({ tone: 'crit', title: 'Check the order', body: err.problem.detail });
        clientOrderId.current = null;
        setStep('edit');
      } else {
        // The outcome is unknown (the connection, say): keep the confirmation and its key, so trying
        // again can never place the order twice.
        setOutcome({
          tone: 'warn',
          title: 'The order could not be sent',
          body: `${err instanceof Error ? err.message : 'No answer.'} Try again: the same order is sent, so it is never placed twice.`,
        });
      }
    } finally {
      setSending(false);
    }
  };

  const base = instrument.base;
  const side = SIDE_LABEL[draft.side].toLowerCase();
  const groups = FUTURES_VENUES.map((v) => ({ venue: v, items: pairs.filter((i) => i.venue === v) })).filter(
    (g) => g.items.length,
  );
  const shown = step === 'review' ? frozen : estimate;
  const feeText = (e: FuturesEstimate) =>
    `${usdt(e.fee, 4)} ${FUTURES_ASSET} (${feePct(e.feeRate)} ${draft.type === 'market' ? 'taker' : 'at most'})`;
  const warnings: string[] = [];
  if (held && held.side !== draft.side)
    warnings.push(
      `You have a ${held.side} open on this pair: close it before opening a ${side}. One position per pair.`,
    );
  else if (held && held.leverage !== draft.leverage)
    warnings.push(
      `Your ${held.side} on this pair is at ${held.leverage}×: an order adding to it must use ${held.leverage}× too.`,
    );
  else if (held)
    warnings.push(
      `This adds to your ${held.side} on this pair: its average entry, and so its liquidation price, will change.`,
    );
  if (estimate && stopBeyondLiquidation(draft.side, draft.stop, estimate.liquidationPrice))
    warnings.push(
      `At ${draft.leverage}× the position would be liquidated (about ${liquidationText(estimate.liquidationPrice, instrument)}) before its stop is reached. Lower the leverage or move the stop.`,
    );
  if (estimate && account.data && dec(estimate.needed).gt(account.data.available))
    warnings.push(
      `This needs about ${usdt(estimate.needed)} ${FUTURES_ASSET} with its fee; the futures account has ${usdt(account.data.available)} ${FUTURES_ASSET} available.`,
    );

  return (
    <Card aria-labelledby="f-ticket-title" className="border-practice/40">
      <CardHeader>
        <CardTitle id="f-ticket-title">Open a futures position (simulated)</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {fromSetup ? (
          <Alert tone="info" title="Filled in from a setup">
            The side, the levels and the quantity come from the setup and the position-size calculator, at 1×.
            Check them: nothing is placed until you confirm the order.
          </Alert>
        ) : null}
        {step === 'edit' ? (
          <form onSubmit={review} noValidate className="space-y-4" aria-label="Futures order">
            <div className="space-y-1">
              <Label htmlFor="f-pair">Pair</Label>
              <Select
                id="f-pair"
                value={instrument.id}
                onChange={(e) => {
                  setInstrumentId(e.target.value);
                  set({ limitPrice: '', stop: '', target: '' });
                }}
              >
                {groups.length > 1
                  ? groups.map((g) => (
                      <optgroup key={g.venue} label={VENUE_LABEL[g.venue]}>
                        {g.items.map((i) => (
                          <option key={i.id} value={i.id}>
                            {i.displayName}
                          </option>
                        ))}
                      </optgroup>
                    ))
                  : pairs.map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.displayName}
                      </option>
                    ))}
              </Select>
            </div>
            <div className="flex flex-wrap gap-x-8 gap-y-4">
              <Segments
                legend="Side"
                name="f-side"
                options={[
                  { value: 'long', label: 'Long' },
                  { value: 'short', label: 'Short' },
                ]}
                value={draft.side}
                onChange={(s) => set({ side: s })}
                hint="A long gains when the price rises; a short gains when it falls."
              />
              <Segments
                legend="Order type"
                name="f-type"
                options={[
                  { value: 'market', label: 'Market' },
                  { value: 'limit', label: 'Limit' },
                ]}
                value={draft.type}
                onChange={(type) => set({ type })}
              />
            </div>
            <Segments
              legend="Leverage"
              name="f-leverage"
              options={LEVERAGE_OPTIONS}
              value={draft.leverage}
              onChange={(leverage) => set({ leverage })}
              hint="1× unless you choose more. Leverage multiplies gains and losses, and is fixed once a position opens."
            />
            <Segments
              legend="Size in"
              name="f-size"
              options={[
                { value: 'margin', label: 'Margin' },
                { value: 'quantity', label: 'Quantity' },
              ]}
              value={draft.sizeBy}
              onChange={(sizeBy) => set({ sizeBy, margin: '', quantity: '' })}
            />
            <div className="grid gap-3 sm:grid-cols-2">
              {draft.sizeBy === 'margin' ? (
                <Field
                  id="f-margin"
                  label={`Margin (${FUTURES_ASSET})`}
                  value={draft.margin}
                  onChange={(margin) => set({ margin })}
                  hint={`What the position puts up. Quantity = margin × leverage ÷ price, rounded down to steps of ${formatDecimal(instrument.qtyStep)}.`}
                  error={errorOf('margin')}
                />
              ) : (
                <Field
                  id="f-qty"
                  label={`Quantity (${base})`}
                  value={draft.quantity}
                  onChange={(quantity) => set({ quantity })}
                  hint={`In steps of ${formatDecimal(instrument.qtyStep)}`}
                  error={errorOf('quantity')}
                />
              )}
              {draft.type === 'limit' ? (
                <Field
                  id="f-limit"
                  label={`Limit price (${FUTURES_ASSET})`}
                  value={draft.limitPrice}
                  onChange={(limitPrice) => set({ limitPrice })}
                  hint={
                    draft.side === 'long' ? 'Buys at this price or lower' : 'Sells at this price or higher'
                  }
                  error={errorOf('limitPrice')}
                />
              ) : null}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                id="f-stop"
                label={`Stop (${FUTURES_ASSET}, optional)`}
                value={draft.stop}
                onChange={(stop) => set({ stop })}
                hint={
                  draft.side === 'long'
                    ? 'Closes the long if a trade falls to it: below the entry'
                    : 'Closes the short if a trade rises to it: above the entry'
                }
                error={errorOf('stop')}
              />
              <Field
                id="f-target"
                label={`Target (${FUTURES_ASSET}, optional)`}
                value={draft.target}
                onChange={(target) => set({ target })}
                hint={
                  draft.side === 'long'
                    ? 'Closes the long at this price or higher; the stop and target cancel each other'
                    : 'Closes the short at this price or lower; the stop and target cancel each other'
                }
                error={errorOf('target')}
              />
            </div>
            <dl className="grid grid-cols-2 gap-3 rounded-md bg-surface-2 p-3 sm:grid-cols-4">
              <Fact label="Best bid (live)">{shownPrice(quote.bid, instrument)}</Fact>
              <Fact label="Best ask (live)">{shownPrice(quote.ask, instrument)}</Fact>
              <Fact label={`Available ${FUTURES_ASSET}`}>
                {account.data ? usdt(account.data.available) : '—'}
              </Fact>
              <Fact label="Position on this pair">
                {held
                  ? `${SIDE_LABEL[held.side]} ${formatDecimal(held.quantity)} at ${held.leverage}×`
                  : 'None'}
              </Fact>
            </dl>
            {ticker.status.state !== 'pending' && ticker.data === null ? (
              <p className="text-sm text-warn" role="status">
                No live price for this pair now: a market order would be refused until its data streams again.
              </p>
            ) : null}
            <section aria-labelledby="f-estimate-title" className="space-y-2" data-estimate="">
              <h3 id="f-estimate-title" className="text-sm font-medium">
                Estimate, before slippage
              </h3>
              {estimate ? (
                <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                  <Fact label={`Quantity (${base})`}>{formatDecimal(estimate.quantity)}</Fact>
                  <Fact label={`Position value (${FUTURES_ASSET})`}>{usdt(estimate.value)}</Fact>
                  <Fact label={`Margin (${FUTURES_ASSET})`}>{usdt(estimate.margin)}</Fact>
                  <Fact label="Fee to open">{feeText(estimate)}</Fact>
                  <Fact label="Liquidation price">
                    {liquidationText(estimate.liquidationPrice, instrument)}
                  </Fact>
                  <Fact label={`Needed with the fee (${FUTURES_ASSET})`}>{usdt(estimate.needed)}</Fact>
                </dl>
              ) : (
                <p className="text-sm text-fg-muted">
                  {account.isPending
                    ? 'Loading the futures account…'
                    : account.isError
                      ? `The futures account could not be loaded: ${account.error.message}`
                      : 'Enter the size (and a limit price for a limit order) to see the value, margin, fee and liquidation price.'}
                </p>
              )}
              <p className="text-xs text-fg-muted">
                The liquidation price uses a maintenance margin of{' '}
                {costs ? feePct(costs.maintenanceMarginRate) : '0.5 %'} of the position&apos;s value. A market
                order walks the book, so a large one pays more than the best price.
              </p>
            </section>
            {warnings.length ? (
              <ul className="space-y-1 text-sm text-warn" data-warnings="">
                {warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            ) : null}
            <Button type="submit" id="f-review">
              Review order
            </Button>
          </form>
        ) : (
          <section
            aria-labelledby="f-review-title"
            className="space-y-3 rounded-md border border-practice/60 p-3"
            onKeyDown={(e) => {
              if (e.key === 'Escape' && !sending) back();
            }}
          >
            <h3 id="f-review-title" ref={reviewHeading} tabIndex={-1} className="font-medium">
              Confirm your futures order
            </h3>
            {shown ? (
              <dl className="grid grid-cols-2 gap-3">
                <Fact label="Pair">{instrument.displayName}</Fact>
                <Fact label="Side">{SIDE_LABEL[draft.side]}</Fact>
                <Fact label="Order">
                  {draft.type === 'market' ? 'Market' : `Limit at ${shownPrice(shown.price, instrument)}`}
                </Fact>
                <Fact label="Leverage">{draft.leverage}×</Fact>
                <Fact label={`Quantity (${base})`}>{formatDecimal(shown.quantity)}</Fact>
                <Fact label={draft.type === 'limit' ? 'Limit price' : 'Best price now'}>
                  {shownPrice(shown.price, instrument)}
                </Fact>
                <Fact label={`Margin, about (${FUTURES_ASSET})`}>{usdt(shown.margin)}</Fact>
                <Fact label={`Trade value, about (${FUTURES_ASSET})`}>{usdt(shown.value)}</Fact>
                <Fact label="Liquidation price, about">
                  {liquidationText(shown.liquidationPrice, instrument)}
                </Fact>
                <Fact label="Fee to open, about">{feeText(shown)}</Fact>
                {draft.stop.trim() ? <Fact label="Stop">{formatDecimal(draft.stop.trim(), pd)}</Fact> : null}
                {draft.target.trim() ? (
                  <Fact label="Target">{formatDecimal(draft.target.trim(), pd)}</Fact>
                ) : null}
                <Fact label="Account">{VENUE_LABEL[instrument.venue]} futures practice account</Fact>
              </dl>
            ) : null}
            <p className="text-xs text-fg-muted">
              {FUTURES_LABEL} A market order fills against the order book as it is when it is taken up, so its
              price, margin and liquidation price can differ from these estimates. Closing the position pays a
              fee too. If a trade reaches the liquidation price, the position closes at market and loses its
              margin.
            </p>
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => void place()} busy={sending}>
                Place futures order
              </Button>
              <Button variant="secondary" onClick={back} disabled={sending}>
                Back to edit
              </Button>
            </div>
          </section>
        )}
        {outcome ? (
          <Alert tone={outcome.tone} title={outcome.title}>
            {outcome.body}
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}

// ── the account ──────────────────────────────────────────────────────────────────────────────────

/**
 * The open positions' result at the live prices; null with none open (the server's figures stand) or
 * when one of them has no price yet.
 */
function liveUnrealised(
  positions: readonly FuturesPosition[],
  prices: ReadonlyMap<string, string>,
): string | null {
  if (positions.length === 0) return null;
  let total = dec(0);
  for (const p of positions) {
    const r = unrealisedNow(p, prices);
    if (r === null) return null;
    total = total.plus(r);
  }
  return total.toString();
}

function AccountCard({
  venues,
  positions,
  prices,
  onAnnounce,
}: {
  venues: readonly FuturesVenue[];
  positions: readonly FuturesPosition[];
  prices: ReadonlyMap<string, string>;
  onAnnounce: (text: string) => void;
}) {
  return (
    <Card aria-labelledby="f-account-title" className="border-practice/40">
      <CardHeader>
        <CardTitle id="f-account-title">Futures account (simulated)</CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        {venues.map((v) => (
          <AccountFigures
            key={v}
            venue={v}
            positions={positions.filter((p) => p.venue === v)}
            prices={prices}
            onAnnounce={onAnnounce}
          />
        ))}
        <p className="text-xs text-fg-muted">
          A balance of its own, separate from the spot practice balances. Isolated margin: each position holds
          its own margin and can lose that and no more. Equity is the available balance, what waiting orders
          hold, the margin in use and the open positions&apos; result at the live prices. Practice money only.
        </p>
      </CardContent>
    </Card>
  );
}

function AccountFigures({
  venue,
  positions,
  prices,
  onAnnounce,
}: {
  venue: FuturesVenue;
  positions: readonly FuturesPosition[];
  prices: ReadonlyMap<string, string>;
  onAnnounce: (text: string) => void;
}) {
  const { client } = useSession();
  const queryClient = useQueryClient();
  const view = useFuturesAccount(venue);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const label = VENUE_LABEL[venue];
  const titleId = `f-acct-${venue}`;

  if (view.isPending) return <Spinner label={`Loading the ${label} futures account`} />;
  if (view.isError)
    return (
      <Alert tone="crit" title={`The ${label} futures account could not be loaded`}>
        {view.error.message}
      </Alert>
    );
  const v = view.data;
  const live = liveUnrealised(positions, prices);
  const unrealised = live ?? v.unrealisedPnl;
  const equity =
    live === null ? v.equity : dec(v.available).plus(v.reserved).plus(v.marginInUse).plus(live).toString();
  const resetTo = `${formatDecimal(v.settings.startingBalance)} ${FUTURES_ASSET}`;

  const reset = async () => {
    setBusy(true);
    setError(null);
    try {
      const answer = await client.request<unknown>('POST', '/api/v1/practice/futures/account/reset', {
        venue,
      });
      // The account as it now stands: its figures, or at least its balances.
      const asView = FuturesAccountViewSchema.safeParse(answer);
      const asAccount = PracticeAccountSchema.safeParse(answer);
      if (asView.success) queryClient.setQueryData(FUTURES_KEYS.account(venue), asView.data);
      else if (asAccount.success) putFuturesAccount(queryClient, asAccount.data);
      void queryClient.invalidateQueries({ queryKey: FUTURES_KEYS.all });
      onAnnounce(`${label} futures practice account reset to ${resetTo}.`);
      setConfirming(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The futures account could not be reset.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby={titleId} className="space-y-3" data-futures-account={venue}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={titleId} className="font-medium">
          {label}
          {v.account.resetEpoch > 0 ? <Badge className="ml-2">Reset {v.account.resetEpoch}×</Badge> : null}
        </h3>
        {confirming ? null : (
          <Button size="sm" variant="ghost" onClick={() => setConfirming(true)}>
            Reset {label} futures account
          </Button>
        )}
      </div>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Fact label={`Equity (${FUTURES_ASSET})`}>{usdt(equity)}</Fact>
        <Fact label={`Available (${FUTURES_ASSET})`}>{usdt(v.available)}</Fact>
        <Fact label={`Margin in use (${FUTURES_ASSET})`}>{usdt(v.marginInUse)}</Fact>
        <Fact label={`Unrealised result (${FUTURES_ASSET})`}>
          {signed(dec(unrealised).round(2).toString())}
        </Fact>
        <Fact label={`Held by waiting orders (${FUTURES_ASSET})`}>{usdt(v.reserved)}</Fact>
        <Fact label={`Started with (${FUTURES_ASSET})`}>
          {usdt(v.account.startingBalances[FUTURES_ASSET] ?? v.settings.startingBalance)}
        </Fact>
      </dl>
      <p className="text-xs text-fg-muted">
        Fees: {feePct(v.settings.fees.maker)} maker and {feePct(v.settings.fees.taker)} taker. Maintenance
        margin {feePct(v.settings.maintenanceMarginRate)} of a position&apos;s value. Results are simulated.
      </p>
      {confirming ? (
        <div
          className="space-y-2 rounded-md border border-warn/40 p-3"
          role="group"
          aria-label={`Reset ${label} futures account`}
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !busy) setConfirming(false);
          }}
        >
          <p className="text-sm">
            Reset the {label} futures practice account? Its waiting orders are cancelled, its open positions
            are closed at no cost, and its balance starts again at {resetTo}. Earlier orders and positions
            stay in the history.
          </p>
          <div className="flex gap-2">
            <Button size="sm" variant="danger" busy={busy} onClick={() => void reset()}>
              Reset the futures account
            </Button>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => setConfirming(false)}>
              Keep it
            </Button>
          </div>
        </div>
      ) : null}
      {error ? (
        <Alert tone="crit" title="The futures account could not be reset">
          {error}
        </Alert>
      ) : null}
    </section>
  );
}

// ── open positions ───────────────────────────────────────────────────────────────────────────────

function PositionsCard({
  positions,
  pending,
  error,
  byId,
  prices,
  onAnnounce,
}: {
  positions: readonly FuturesPosition[];
  pending: boolean;
  error: string | null;
  byId: ReadonlyMap<string, Instrument>;
  prices: ReadonlyMap<string, string>;
  onAnnounce: (text: string) => void;
}) {
  const [closing, setClosing] = useState<{ id: string; mode: 'all' | 'custom' } | null>(null);
  const [result, setResult] = useState<Outcome | null>(null);
  /** The button that opened the closing form, focused again once it closes. */
  const opener = useRef<string | null>(null);
  useEffect(() => {
    if (closing !== null || opener.current === null) return;
    document.getElementById(opener.current)?.focus();
    opener.current = null;
  }, [closing]);
  const open = (id: string, mode: 'all' | 'custom', from: string) => {
    opener.current = from;
    setResult(null);
    setClosing({ id, mode });
  };
  const total = liveUnrealised(positions, prices);

  return (
    <Card aria-labelledby="f-positions-title">
      <CardHeader>
        <CardTitle id="f-positions-title">Open futures positions (simulated)</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {pending ? (
          <Spinner label="Loading open positions" />
        ) : error !== null ? (
          <Alert tone="crit" title="The open positions could not be loaded">
            {error}
          </Alert>
        ) : positions.length === 0 ? (
          <p className="text-sm text-fg-muted">No open futures positions.</p>
        ) : (
          <>
            <Table>
              <caption className="sr-only">Open futures positions, simulated</caption>
              <thead>
                <tr>
                  <Th>Pair</Th>
                  <Th>Side</Th>
                  <Th className="text-right">Size</Th>
                  <Th className="text-right">Entry</Th>
                  <Th className="text-right">Price now</Th>
                  <Th className="text-right">Liquidation</Th>
                  <Th className="text-right">Margin</Th>
                  <Th className="text-right">Unrealised</Th>
                  <Th>
                    <span className="sr-only">Actions</span>
                  </Th>
                </tr>
              </thead>
              <tbody>
                {positions.map((p) => {
                  const i = byId.get(p.instrumentId);
                  const pair = pairName(i, p.instrumentId);
                  const now = priceNow(p, prices);
                  const pnl = unrealisedNow(p, prices);
                  const name = `${p.side} ${pair}`;
                  return (
                    <Fragment key={p.id}>
                      <tr data-position={p.id}>
                        <Td>{i ? `${pair} · ${VENUE_LABEL[i.venue]}` : pair}</Td>
                        <Td>
                          <Badge tone={p.side === 'long' ? 'ok' : 'warn'}>{SIDE_LABEL[p.side]}</Badge>{' '}
                          <span className="font-mono">{p.leverage}×</span>
                        </Td>
                        <Td className="text-right font-mono">
                          {formatDecimal(p.quantity)} {i?.base ?? ''}
                        </Td>
                        <Td className="text-right font-mono">{derivedPrice(p.entryPrice, i)}</Td>
                        <Td className="text-right font-mono">{shownPrice(now, i)}</Td>
                        <Td className="text-right font-mono">{liquidationText(p.liquidationPrice, i)}</Td>
                        <Td className="text-right font-mono">{usdt(p.margin)}</Td>
                        <Td className="text-right font-mono">
                          {pnl === null ? '—' : signed(dec(pnl).round(2).toString())}
                        </Td>
                        <Td>
                          <div className="flex gap-1">
                            <Button
                              id={`f-close-${p.id}`}
                              size="sm"
                              variant="secondary"
                              aria-label={`Close the ${name} position`}
                              aria-expanded={closing?.id === p.id && closing.mode === 'all'}
                              onClick={() => open(p.id, 'all', `f-close-${p.id}`)}
                            >
                              Close
                            </Button>
                            <Button
                              id={`f-close-part-${p.id}`}
                              size="sm"
                              variant="ghost"
                              aria-label={`Part or limit: close the ${name} position in part or with a limit order`}
                              aria-expanded={closing?.id === p.id && closing.mode === 'custom'}
                              onClick={() => open(p.id, 'custom', `f-close-part-${p.id}`)}
                            >
                              Part or limit
                            </Button>
                          </div>
                        </Td>
                      </tr>
                      {closing?.id === p.id && i ? (
                        <tr>
                          <td colSpan={9} className="border-b border-border/60 px-3 py-2">
                            <ClosePanel
                              key={closing.mode}
                              position={p}
                              instrument={i}
                              price={now}
                              mode={closing.mode}
                              onCancel={() => setClosing(null)}
                              onDone={(r) => {
                                setResult(r);
                                setClosing(null);
                              }}
                              onAnnounce={onAnnounce}
                            />
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </Table>
            <p className="text-sm" data-futures-total="">
              Unrealised in total:{' '}
              <span className="font-mono">
                {total === null ? 'unknown' : `${signed(dec(total).round(2).toString())} ${FUTURES_ASSET}`}
              </span>{' '}
              at the live prices (simulated)
            </p>
          </>
        )}
        {result ? (
          <Alert tone={result.tone} title={result.title}>
            {result.body}
          </Alert>
        ) : null}
        <p className="text-xs text-fg-muted">
          Each position is valued at its pair&apos;s last trade price, the live one where the page has it,
          before fees. When a trade reaches the liquidation price, the position closes at market and is marked
          Liquidated: it loses its margin and no more. A closing order only reduces a position; it never opens
          the other side.
        </p>
      </CardContent>
    </Card>
  );
}

/**
 * Closes a position: all of it or part, at market or with a limit, as a reduce-only order. A person
 * confirms it here: the form names the position and shows what closing would realise and pay.
 */
function ClosePanel({
  position: p,
  instrument,
  price,
  mode,
  onCancel,
  onDone,
  onAnnounce,
}: {
  position: FuturesPosition;
  instrument: Instrument;
  price: string | null;
  mode: 'all' | 'custom';
  onCancel: () => void;
  onDone: (result: Outcome) => void;
  onAnnounce: (text: string) => void;
}) {
  const { client } = useSession();
  const queryClient = useQueryClient();
  const applyOrder = useApplyFuturesOrder();
  const account = useFuturesAccount(venueOf(p.venue));
  const ids = useId();
  const [part, setPart] = useState(mode === 'custom');
  const [quantity, setQuantity] = useState('');
  const [type, setType] = useState<'market' | 'limit'>(mode === 'custom' ? 'limit' : 'market');
  const [limit, setLimit] = useState('');
  const [problems, setProblems] = useState<{ quantity?: string; limitPrice?: string }>({});
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const key = useRef<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);

  const side = p.side;
  const pair = pairName(instrument, p.instrumentId);
  const base = instrument.base;
  const q = part ? quantity.trim() : p.quantity;
  const at =
    type === 'limit' ? (amountProblem(limit, 'limit price', null) === null ? limit.trim() : null) : price;
  const fees = account.data?.settings.fees;
  const estimate =
    at !== null && amountProblem(q, 'quantity', null) === null
      ? {
          result: unrealisedAt({ ...p, quantity: q }, at),
          fee: fees
            ? dec(q)
                .times(at)
                .times(type === 'market' ? fees.taker : fees.maker)
                .toString()
            : null,
        }
      : null;
  const fieldIds = {
    all: `${ids}-all`,
    part: `${ids}-part`,
    market: `${ids}-market`,
    limit: `${ids}-limit`,
    quantity: `${ids}-qty`,
    limitPrice: `${ids}-price`,
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const found: { quantity?: string; limitPrice?: string } = {};
    if (part) {
      const m = amountProblem(quantity, 'quantity', instrument.qtyStep);
      if (m === '') found.quantity = 'Enter the quantity to close.';
      else if (m !== null) found.quantity = m;
      else if (dec(quantity).gt(p.quantity))
        found.quantity = `At most the position's ${formatDecimal(p.quantity)} ${base}.`;
    }
    if (type === 'limit') {
      const m = amountProblem(limit, 'limit price', instrument.priceTick);
      if (m === '') found.limitPrice = 'Enter the limit price.';
      else if (m !== null) found.limitPrice = m;
    }
    setProblems(found);
    setOutcome(null);
    if (found.quantity || found.limitPrice) {
      document.getElementById(found.quantity ? fieldIds.quantity : fieldIds.limitPrice)?.focus();
      return;
    }
    key.current ??= newClientOrderId();
    setSending(true);
    try {
      const order = readOrder(
        await client.request<unknown>('POST', `/api/v1/practice/futures/positions/${p.id}/close`, {
          clientOrderId: key.current,
          type,
          ...(part ? { quantity: quantity.trim() } : {}),
          ...(type === 'limit' ? { limitPrice: limit.trim() } : {}),
        }),
      );
      key.current = null;
      applyOrder(order);
      const text = describeFuturesOrder(order, instrument);
      onAnnounce(`${text}: submitted. Simulated.`);
      onDone({
        tone: 'ok',
        title: 'Closing order submitted',
        body: `${text}. It fills from the live market; the position changes as it does.`,
      });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'ORDER_REFUSED') {
        key.current = null;
        void queryClient.invalidateQueries({ queryKey: FUTURES_KEYS.done });
        setOutcome({ tone: 'crit', title: 'The closing order was refused', body: refusalText(err) });
      } else if (err instanceof ApiError && err.status === 400) {
        key.current = null;
        setOutcome({ tone: 'crit', title: 'Check the closing order', body: err.problem?.detail });
      } else
        setOutcome({
          tone: 'warn',
          title: 'The closing order could not be sent',
          body: `${err instanceof Error ? err.message : 'No answer.'} Try again: the same order is sent, so it is never placed twice.`,
        });
    } finally {
      setSending(false);
    }
  };

  return (
    <form
      onSubmit={(e) => void submit(e)}
      noValidate
      aria-labelledby={`${ids}-title`}
      className="space-y-3 rounded-md border border-practice/60 p-3"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && !sending) onCancel();
      }}
    >
      <h3 id={`${ids}-title`} ref={heading} tabIndex={-1} className="font-medium">
        Close the {side} {pair} position
      </h3>
      <div className="flex flex-wrap gap-x-8 gap-y-3">
        <fieldset className="space-y-1">
          <legend className="text-sm text-fg-muted">How much</legend>
          <div className="flex flex-wrap gap-4">
            <label className="flex items-center gap-1.5 text-sm">
              <input
                id={fieldIds.all}
                type="radio"
                name={`${ids}-amount`}
                checked={!part}
                onChange={() => setPart(false)}
                className="accent-practice"
              />
              All of it ({formatDecimal(p.quantity)} {base})
            </label>
            <label className="flex items-center gap-1.5 text-sm">
              <input
                id={fieldIds.part}
                type="radio"
                name={`${ids}-amount`}
                checked={part}
                onChange={() => setPart(true)}
                className="accent-practice"
              />
              Part of it
            </label>
          </div>
        </fieldset>
        <fieldset className="space-y-1">
          <legend className="text-sm text-fg-muted">Closing order</legend>
          <div className="flex flex-wrap gap-4">
            <label className="flex items-center gap-1.5 text-sm">
              <input
                id={fieldIds.market}
                type="radio"
                name={`${ids}-type`}
                checked={type === 'market'}
                onChange={() => setType('market')}
                className="accent-practice"
              />
              At market
            </label>
            <label className="flex items-center gap-1.5 text-sm">
              <input
                id={fieldIds.limit}
                type="radio"
                name={`${ids}-type`}
                checked={type === 'limit'}
                onChange={() => setType('limit')}
                className="accent-practice"
              />
              With a limit
            </label>
          </div>
        </fieldset>
      </div>
      {part || type === 'limit' ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {part ? (
            <Field
              id={fieldIds.quantity}
              label={`Quantity to close (${base})`}
              value={quantity}
              onChange={(v) => {
                setQuantity(v);
                setProblems((x) => ({ ...x, quantity: undefined }));
              }}
              hint={`Up to ${formatDecimal(p.quantity)}, in steps of ${formatDecimal(instrument.qtyStep)}`}
              error={problems.quantity}
            />
          ) : null}
          {type === 'limit' ? (
            <Field
              id={fieldIds.limitPrice}
              label={`Closing limit price (${FUTURES_ASSET})`}
              value={limit}
              onChange={(v) => {
                setLimit(v);
                setProblems((x) => ({ ...x, limitPrice: undefined }));
              }}
              hint={side === 'long' ? 'Sells at this price or higher' : 'Buys at this price or lower'}
              error={problems.limitPrice}
            />
          ) : null}
        </div>
      ) : null}
      <p className="text-sm text-fg-muted" data-close-estimate="">
        {estimate
          ? `At ${shownPrice(at, instrument)}, closing ${formatDecimal(q)} ${base} realises about ${signed(dec(estimate.result).round(2).toString())} ${FUTURES_ASSET} before a fee of about ${estimate.fee === null ? '—' : usdt(estimate.fee, 4)} ${FUTURES_ASSET}.`
          : 'Enter the quantity and price to see what closing would realise.'}{' '}
        A closing order only reduces the position: it never opens the other side. Simulated.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" busy={sending}>
          {!part && type === 'market' ? 'Close at market' : 'Place closing order'}
        </Button>
        <Button type="button" variant="secondary" disabled={sending} onClick={onCancel}>
          Keep it open
        </Button>
      </div>
      {outcome ? (
        <Alert tone={outcome.tone} title={outcome.title}>
          {outcome.body}
        </Alert>
      ) : null}
    </form>
  );
}

// ── open orders ──────────────────────────────────────────────────────────────────────────────────

function priceOf(o: PracticeOrder, i: Instrument | undefined): string {
  if (o.type === 'stop') return `Stop ${shownPrice(o.stopPrice, i)}`;
  if (o.limitPrice !== null) return shownPrice(o.limitPrice, i);
  return 'Market';
}

function OpenOrdersCard({
  orders,
  pending,
  byId,
  onAnnounce,
}: {
  orders: readonly PracticeOrder[];
  pending: boolean;
  byId: ReadonlyMap<string, Instrument>;
  onAnnounce: (text: string) => void;
}) {
  const { client } = useSession();
  const queryClient = useQueryClient();
  const applyOrder = useApplyFuturesOrder();
  const timeZone = useDisplayTimeZone();
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const cancel = async (o: PracticeOrder) => {
    setCancelling(o.id);
    setError(null);
    const name = describeFuturesOrder(o, byId.get(o.instrumentId));
    try {
      const after = readOrder(
        await client.request<unknown>('POST', `/api/v1/practice/futures/orders/${o.id}/cancel`),
      );
      applyOrder(after);
      void queryClient.invalidateQueries({ queryKey: FUTURES_KEYS.accounts });
      onAnnounce(
        isLiveOrder(after)
          ? `Cancelling ${name}.`
          : `${name}: ${FUTURES_STATUS_LABEL[after.status].toLowerCase()}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The order could not be cancelled.');
    } finally {
      setCancelling(null);
    }
  };

  return (
    <Card aria-labelledby="f-open-title">
      <CardHeader>
        <CardTitle id="f-open-title">Open futures orders</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        {pending ? (
          <Spinner label="Loading open futures orders" />
        ) : orders.length === 0 ? (
          <p className="text-sm text-fg-muted">No open futures orders.</p>
        ) : (
          <Table>
            <caption className="sr-only">Open futures orders</caption>
            <thead>
              <tr>
                <Th>Placed</Th>
                <Th>Pair</Th>
                <Th>Order</Th>
                <Th>Type</Th>
                <Th className="text-right">Quantity</Th>
                <Th className="text-right">Price</Th>
                <Th className="text-right">Filled</Th>
                <Th>Status</Th>
                <Th>
                  <span className="sr-only">Actions</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => {
                const i = byId.get(o.instrumentId);
                return (
                  <tr key={o.id} data-order={o.id}>
                    <Td>{formatInstant(o.createdAt, timeZone)}</Td>
                    <Td>{i ? `${pairName(i, '')} · ${VENUE_LABEL[i.venue]}` : o.instrumentId}</Td>
                    <Td>
                      {futuresOrderKind(o)}
                      {openingLeverage(o) !== null ? (
                        <span className="font-mono text-fg-muted"> {openingLeverage(o)}×</span>
                      ) : null}
                      {o.parentId ? <span className="text-fg-muted"> (attached)</span> : null}
                      {o.source === 'auto' ? (
                        <Badge tone="info" className="ml-1">
                          Automatic
                        </Badge>
                      ) : null}
                    </Td>
                    <Td>{ORDER_TYPE_LABEL[o.type]}</Td>
                    <Td className="text-right font-mono">{formatDecimal(o.quantity)}</Td>
                    <Td className="text-right font-mono">{priceOf(o, i)}</Td>
                    <Td className="text-right font-mono">{formatDecimal(o.filledQuantity)}</Td>
                    <Td>
                      <Badge tone={o.status === 'partially_filled' ? 'info' : 'neutral'}>
                        {FUTURES_STATUS_LABEL[o.status]}
                      </Badge>
                    </Td>
                    <Td>
                      {o.source === 'liquidation' ? null : (
                        <Button
                          size="sm"
                          variant="ghost"
                          busy={cancelling === o.id}
                          aria-label={`Cancel ${describeFuturesOrder(o, i)}`}
                          onClick={() => void cancel(o)}
                        >
                          Cancel
                        </Button>
                      )}
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        )}
        {error ? (
          <Alert tone="crit" title="The order could not be cancelled">
            {error}
          </Alert>
        ) : null}
        <p className="text-xs text-fg-muted">
          A limit order fills only when a live trade goes through its price. An opening order holds its margin
          and fee from the available balance until it fills or is cancelled. Cancelling a stop or a target
          also cancels its pair.
        </p>
      </CardContent>
    </Card>
  );
}

// ── history ──────────────────────────────────────────────────────────────────────────────────────

function HistoryCard({ byId }: { byId: ReadonlyMap<string, Instrument> }) {
  const positions = useFuturesPositionHistory();
  const orders = useFuturesOrderHistory();
  const fills = useFuturesFills();
  const timeZone = useDisplayTimeZone();
  const closed = positions.data?.pages.flatMap((p) => p.items) ?? [];
  const done = orders.data?.pages.flatMap((p) => p.items) ?? [];
  const fillList = fills.data?.pages.flatMap((p) => p.items) ?? [];
  const pair = (id: string) => {
    const i = byId.get(id);
    return i ? `${pairName(i, '')} · ${VENUE_LABEL[i.venue]}` : id;
  };
  return (
    <Card aria-labelledby="f-history-title">
      <CardHeader>
        <CardTitle id="f-history-title">Futures history (simulated)</CardTitle>
      </CardHeader>
      <CardContent className="space-y-6">
        <section aria-labelledby="f-closed-title" className="space-y-2">
          <h3 id="f-closed-title" className="font-medium">
            Closed positions
          </h3>
          {positions.isPending ? (
            <Spinner label="Loading closed positions" />
          ) : positions.isError ? (
            <Alert tone="crit" title="The closed positions could not be loaded">
              {positions.error.message}
            </Alert>
          ) : closed.length === 0 ? (
            <p className="text-sm text-fg-muted">No closed futures positions yet.</p>
          ) : (
            <Table>
              <caption className="sr-only">Closed and liquidated futures positions, simulated</caption>
              <thead>
                <tr>
                  <Th>Closed</Th>
                  <Th>Pair</Th>
                  <Th>Side</Th>
                  <Th className="text-right">Entry</Th>
                  <Th className="text-right">Result before fees</Th>
                  <Th className="text-right">Fees</Th>
                  <Th className="text-right">Result after fees</Th>
                  <Th>How it ended</Th>
                </tr>
              </thead>
              <tbody>
                {closed.map((p) => {
                  const i = byId.get(p.instrumentId);
                  const liquidated = p.status === 'liquidated';
                  return (
                    <tr key={p.id} data-closed={p.id} data-status={p.status}>
                      <Td>{p.closedAt === null ? '—' : formatInstant(p.closedAt, timeZone)}</Td>
                      <Td>{pair(p.instrumentId)}</Td>
                      <Td>
                        {SIDE_LABEL[p.side]} <span className="font-mono">{p.leverage}×</span>
                      </Td>
                      <Td className="text-right font-mono">{derivedPrice(p.entryPrice, i)}</Td>
                      <Td className="text-right font-mono">
                        {signed(dec(p.realisedPnl).round(2).toString())}
                      </Td>
                      <Td className="text-right font-mono">{usdt(p.fees, 4)}</Td>
                      <Td className="text-right font-mono">
                        {signed(dec(p.realisedPnl).minus(p.fees).round(2).toString())}
                      </Td>
                      <Td>
                        {liquidated ? (
                          <span className="inline-flex flex-wrap items-center gap-1">
                            <StatusBadge tone="crit" label={POSITION_STATUS_LABEL.liquidated} />
                            <span className="text-xs text-fg-muted">Lost its margin</span>
                          </span>
                        ) : (
                          <Badge>{POSITION_STATUS_LABEL[p.status]}</Badge>
                        )}
                      </Td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          )}
          {positions.hasNextPage ? (
            <Button
              size="sm"
              variant="secondary"
              busy={positions.isFetchingNextPage}
              onClick={() => void positions.fetchNextPage()}
            >
              Show older positions
            </Button>
          ) : null}
          <p className="text-xs text-fg-muted">
            A liquidated position was closed at market when a trade reached its liquidation price, and lost
            its margin and no more: when the price gapped past it, the difference was credited back, and its
            result counts that credit. Simulated results, not a forecast of real trading.
          </p>
        </section>
        <section aria-labelledby="f-done-title" className="space-y-2">
          <h3 id="f-done-title" className="font-medium">
            Finished futures orders
          </h3>
          {orders.isPending ? (
            <Spinner label="Loading finished futures orders" />
          ) : done.length === 0 ? (
            <p className="text-sm text-fg-muted">No finished futures orders yet.</p>
          ) : (
            <Table>
              <caption className="sr-only">Finished futures orders</caption>
              <thead>
                <tr>
                  <Th>Placed</Th>
                  <Th>Pair</Th>
                  <Th>Order</Th>
                  <Th className="text-right">Filled</Th>
                  <Th className="text-right">Average price</Th>
                  <Th>Outcome</Th>
                </tr>
              </thead>
              <tbody>
                {done.map((o) => (
                  <tr key={o.id} data-done={o.id}>
                    <Td>{formatInstant(o.createdAt, timeZone)}</Td>
                    <Td>{pair(o.instrumentId)}</Td>
                    <Td>
                      {futuresOrderKind(o)} {formatDecimal(o.quantity)},{' '}
                      {ORDER_TYPE_LABEL[o.type].toLowerCase()}
                      {openingLeverage(o) !== null ? `, ${openingLeverage(o)}×` : ''}
                      {o.source === 'setup' ? <Badge className="ml-1">From a setup</Badge> : null}
                      {o.source === 'auto' ? (
                        <Badge tone="info" className="ml-1">
                          Automatic
                        </Badge>
                      ) : null}
                    </Td>
                    <Td className="text-right font-mono">{formatDecimal(o.filledQuantity)}</Td>
                    <Td className="text-right font-mono">
                      {o.averagePrice === null ? '—' : derivedPrice(o.averagePrice, byId.get(o.instrumentId))}
                    </Td>
                    <Td>
                      <Badge
                        tone={o.status === 'filled' ? 'ok' : o.status === 'refused' ? 'crit' : 'neutral'}
                      >
                        {FUTURES_STATUS_LABEL[o.status]}
                      </Badge>
                      {o.refusalReason ? (
                        <span className="ml-2 text-xs text-fg-muted">{REFUSAL_TEXT[o.refusalReason]}</span>
                      ) : null}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          {orders.hasNextPage ? (
            <Button
              size="sm"
              variant="secondary"
              busy={orders.isFetchingNextPage}
              onClick={() => void orders.fetchNextPage()}
            >
              Show older orders
            </Button>
          ) : null}
        </section>
        <section aria-labelledby="f-fills-title" className="space-y-2">
          <h3 id="f-fills-title" className="font-medium">
            Futures fills (simulated)
          </h3>
          {fills.isPending ? (
            <Spinner label="Loading futures fills" />
          ) : fillList.length === 0 ? (
            <p className="text-sm text-fg-muted">No futures fills yet.</p>
          ) : (
            <Table>
              <caption className="sr-only">Simulated futures fills</caption>
              <thead>
                <tr>
                  <Th>Time</Th>
                  <Th>Pair</Th>
                  <Th>Side</Th>
                  <Th className="text-right">Price</Th>
                  <Th className="text-right">Quantity</Th>
                  <Th className="text-right">Fee</Th>
                  <Th>Filled as</Th>
                </tr>
              </thead>
              <tbody>
                {fillList.map((f) => (
                  <tr key={f.id} data-fill={f.id}>
                    <Td>{formatInstant(f.filledAt, timeZone)}</Td>
                    <Td>{pair(f.instrumentId)}</Td>
                    <Td>{f.side === 'buy' ? 'Buy' : 'Sell'}</Td>
                    <Td className="text-right font-mono">{shownPrice(f.price, byId.get(f.instrumentId))}</Td>
                    <Td className="text-right font-mono">{formatDecimal(f.quantity)}</Td>
                    <Td className="text-right font-mono">
                      {formatDecimal(f.fee)} {f.feeAsset}
                    </Td>
                    <Td>
                      {f.liquidity === 'maker' ? 'Resting (maker)' : 'Taking (taker)'}
                      {f.flags.map((flag) => (
                        <Badge
                          key={flag}
                          tone={flag === 'liquidation' ? 'crit' : 'warn'}
                          className="ml-1"
                          title={FLAG_HINT[flag]}
                        >
                          {FLAG_LABEL[flag]}
                        </Badge>
                      ))}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          {fills.hasNextPage ? (
            <Button
              size="sm"
              variant="secondary"
              busy={fills.isFetchingNextPage}
              onClick={() => void fills.fetchNextPage()}
            >
              Show older fills
            </Button>
          ) : null}
          <p className="text-xs text-fg-muted">
            A buy opens or adds to a long, or closes a short; a sell opens or adds to a short, or closes a
            long.
          </p>
        </section>
      </CardContent>
    </Card>
  );
}
