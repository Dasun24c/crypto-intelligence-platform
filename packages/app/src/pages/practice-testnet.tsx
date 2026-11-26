import { useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Copy, ExternalLink } from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import {
  can,
  TESTNET_REFUSAL_TEXT,
  TESTNET_VENUE_NAME,
  type TestnetAccount,
  type TestnetKey,
  type TestnetKillSwitch,
  type TestnetLimits,
  TestnetLimitsSchema,
  type TestnetOrder,
  type TestnetOrderStatus,
  type TestnetOverview,
  type TestnetPair,
  TestnetRefusalReasonSchema,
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
  type StatusTone,
  Table,
  Td,
  Th,
} from '@cip/ui';
import { ApiError } from '../api/client.js';
import { type AutoTestnetResult, AutoTestnetSwitch } from '../components/auto-testnet-switch.js';
import { PracticeTabs } from '../components/practice-tabs.js';
import { TestnetBanner } from '../components/testnet-banner.js';
import { formatDecimal } from '../lib/decimal.js';
import { formatInstant } from '../lib/format.js';
import {
  isExitLeg,
  testnetExitText,
  testnetOrderKind,
  testnetOrderName,
  testnetOrderPrice,
} from '../lib/testnet.js';
import { PRACTICE_KEYS, useAutoStrategy } from '../live/practice.js';
import {
  TESTNET_KEYS,
  useApplyTestnetOrder,
  useTestnetAccount,
  useTestnetBook,
  useTestnetChannel,
  useTestnetFills,
  useTestnetHistory,
  useTestnetOpenOrders,
  useTestnetOverview,
  useTestnetPairs,
} from '../live/testnet.js';
import { useCurrentUser, useDisplayTimeZone, useSession } from '../session.js';

/** How each state of a test-network order reads (TRD-17: the venue's word, in plain English). */
export const TESTNET_STATUS_LABEL: Readonly<Record<TestnetOrderStatus, string>> = {
  new: 'Waiting to send',
  sending: 'Sending',
  unknown: 'No answer yet: checking with the venue',
  open: 'Open on the test network',
  partially_filled: 'Partly filled',
  filled: 'Filled',
  cancelled: 'Cancelled',
  expired: 'Expired',
  rejected: 'Rejected by the test network',
  refused: 'Refused before sending',
  not_placed: 'Not placed (the venue never received it)',
  reset: 'Reset by the venue',
};

const STATUS_TONE: Readonly<Record<TestnetOrderStatus, StatusTone>> = {
  new: 'info',
  sending: 'info',
  unknown: 'warn',
  open: 'info',
  partially_filled: 'info',
  filled: 'ok',
  cancelled: 'warn',
  expired: 'warn',
  rejected: 'crit',
  refused: 'crit',
  not_placed: 'warn',
  reset: 'crit',
};

const LIVE = new Set<TestnetOrderStatus>(['new', 'sending', 'unknown', 'open', 'partially_filled']);
const amount = (v: string | null) => (v === null ? '—' : formatDecimal(v));
const newClientOrderId = () => `web-${crypto.randomUUID()}`;
const isDecimal = (v: string) => /^\d+(\.\d+)?$/.test(v.trim()) && Number(v) > 0;
const multipleOf = (v: string, step: string) => dec(step).eq(0) || dec(v).mod(step).eq(0);

/**
 * Practice Trading → Binance test network (Phase 15, REQUIREMENTS §11 revision 7): real orders on
 * Binance's Spot Test Network, paid for with test funds. The server makes the user's key pair and
 * keeps its private half; the broker sends the orders and keeps the platform's view equal to the
 * venue's. Every screen carries the test-network banner, never the practice one. Since Phase 17
 * (revision 8, ADR 028) the user can have their automatic practice buys copied here: the switch is
 * near the top, and automatic orders, their exits' legs and each buy's exit are labelled as such.
 */
export function TestNetworkPage() {
  const user = useCurrentUser();
  const overview = useTestnetOverview();
  const keyed = Boolean(overview.data?.key);
  const connected = overview.data?.key?.status === 'verified' && overview.data.venue.state !== 'off';
  const account = useTestnetAccount(keyed);
  const pairs = useTestnetPairs(connected);
  const open = useTestnetOpenOrders(keyed);
  const [announcement, setAnnouncement] = useState('');
  useTestnetChannel(
    (fill, order) =>
      setAnnouncement(
        `Test-network ${fill.side} ${order.status === 'filled' ? 'filled' : 'partly filled'}: ${formatDecimal(fill.quantity)} at ${formatDecimal(fill.price)}. Test funds.`,
      ),
    (ids) =>
      setAnnouncement(
        `The test network was reset: ${ids.length} open order${ids.length === 1 ? ' was' : 's were'} lost.`,
      ),
  );

  return (
    <div className="max-w-6xl space-y-6 border-t-4 border-testnet pt-4" data-testnet="">
      <header className="space-y-2">
        <h1 className="text-xl font-semibold">Practice Trading</h1>
        <PracticeTabs />
        <TestnetBanner />
        <p className="text-sm text-fg-muted">
          Orders on this page are sent to the {TESTNET_VENUE_NAME}, Binance&apos;s test exchange, and matched
          there, with test funds that are worth nothing. Its prices are its own and differ from the live
          market&apos;s. Nothing here reaches a real exchange account, and results are not a guide to real
          trading.
        </p>
      </header>
      <p className="sr-only" role="status" aria-live="polite">
        {announcement}
      </p>
      <AutomaticCard overview={overview.data} onAnnounce={setAnnouncement} />
      {overview.isPending ? (
        <Spinner label="Loading your test-network account" />
      ) : overview.isError ? (
        <Alert tone="crit" title="Your test-network account could not be loaded">
          {overview.error.message}
        </Alert>
      ) : (
        <>
          <VenueLine overview={overview.data} />
          <ConnectCard overview={overview.data} onAnnounce={setAnnouncement} />
          {connected ? (
            <div className="grid gap-6 lg:grid-cols-2">
              <TicketCard
                pairs={pairs.data ?? []}
                pairsPending={pairs.isPending}
                account={account.data ?? null}
                overview={overview.data}
                onAnnounce={setAnnouncement}
              />
              <BalancesCard account={account.data ?? null} limits={overview.data.limits} />
            </div>
          ) : null}
          {keyed ? (
            <>
              <OpenOrdersCard
                orders={open.data ?? []}
                pending={open.isPending}
                onAnnounce={setAnnouncement}
              />
              <HistoryCard />
            </>
          ) : null}
          {can(user.role, 'settings.manage') ? <AdminCard killSwitch={overview.data.killSwitch} /> : null}
        </>
      )}
    </div>
  );
}

// ── automatic trading on the test network ─────────────────────────────────────────────────────────

/**
 * The switch that copies the user's automatic practice buys here (Phase 17, ADR 028), the same one as
 * in the automatic trading card. Whether it can be on depends on the key: once the key's verdict or
 * the venue's state changes, the strategy is read again.
 */
function AutomaticCard({
  overview,
  onAnnounce,
}: {
  overview: TestnetOverview | undefined;
  onAnnounce: (s: string) => void;
}) {
  const strategy = useAutoStrategy();
  const queryClient = useQueryClient();
  const [result, setResult] = useState<AutoTestnetResult | null>(null);
  const keyState = overview ? `${overview.key?.status ?? 'none'}:${overview.venue.state}` : null;
  const seen = useRef<string | null>(null);
  useEffect(() => {
    if (keyState === null) return;
    if (seen.current !== null && seen.current !== keyState)
      void queryClient.invalidateQueries({ queryKey: PRACTICE_KEYS.automatic, exact: true });
    seen.current = keyState;
  }, [keyState, queryClient]);
  const on = strategy.data?.testnet.enabled;

  return (
    <Card aria-labelledby="tn-auto-title" className="border-testnet/40" data-auto-testnet={on ? 'on' : 'off'}>
      <CardHeader>
        <CardTitle id="tn-auto-title">Automatic trading on the test network</CardTitle>
        {!strategy.data ? null : on ? <StatusBadge tone="ok" label="On" /> : <Badge>Off</Badge>}
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-fg-muted">
          When it is on, each buy your automatic practice trading places is also placed here, with test funds,
          and once it fills the test exchange holds its stop and target. Your automatic practice
          trading&apos;s rules decide what is bought; they are on the{' '}
          <Link to="/practice" className="text-testnet underline">
            Practice balances tab
          </Link>
          .
        </p>
        {strategy.isPending ? (
          <Spinner label="Loading your automatic trading" />
        ) : strategy.isError ? (
          <Alert tone="crit" title="Your automatic trading could not be loaded">
            {strategy.error.message}
          </Alert>
        ) : (
          <AutoTestnetSwitch strategy={strategy.data} onAnnounce={onAnnounce} onResult={setResult} />
        )}
        {result ? (
          <Alert tone={result.tone} title={result.title}>
            {result.body}
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}

// ── the venue and the user's connection ───────────────────────────────────────────────────────────

function VenueLine({ overview }: { overview: TestnetOverview }) {
  const { venue, connection, killSwitch } = overview;
  if (venue.state === 'off')
    return (
      <Alert tone="warn" title="The test network is switched off on this server">
        {venue.lastError ?? 'An administrator can switch it on in the server settings.'}
      </Alert>
    );
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm" data-venue-state={venue.state}>
      <span className="text-fg-muted">{TESTNET_VENUE_NAME}:</span>
      <StatusBadge
        tone={venue.state === 'connected' ? 'ok' : venue.state === 'connecting' ? 'info' : 'warn'}
        label={
          venue.state === 'connected'
            ? 'Connected'
            : venue.state === 'connecting'
              ? 'Connecting'
              : overview.key
                ? 'Not connected'
                : 'Connects once you add a key'
        }
      />
      {overview.key ? (
        <StatusBadge
          tone={connection.state === 'connected' ? 'ok' : connection.state === 'connecting' ? 'info' : 'warn'}
          label={
            connection.state === 'connected'
              ? 'Your order updates: live'
              : connection.state === 'connecting'
                ? 'Your order updates: connecting'
                : 'Your order updates: reconnecting'
          }
        />
      ) : null}
      {venue.standIn ? <Badge tone="neutral">Local stand-in of the test network</Badge> : null}
      {killSwitch.on ? <StatusBadge tone="crit" label="Kill switch on: no test-network orders" /> : null}
    </div>
  );
}

function ConnectCard({
  overview,
  onAnnounce,
}: {
  overview: TestnetOverview;
  onAnnounce: (s: string) => void;
}) {
  const session = useSession();
  const queryClient = useQueryClient();
  const key = overview.key;
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [confirmReplace, setConfirmReplace] = useState(false);
  const [copied, setCopied] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: TESTNET_KEYS.all });

  const run = async (what: () => Promise<void>) => {
    setBusy(true);
    setProblem(null);
    try {
      await what();
    } catch (err) {
      setProblem(err instanceof Error ? err.message : 'The request failed.');
    } finally {
      setBusy(false);
      await refresh();
    }
  };

  const makeKey = (replace: boolean) =>
    run(async () => {
      await session.client.request<TestnetKey>('POST', '/api/v1/testnet/key', { replace });
      setConfirmReplace(false);
      onAnnounce(
        replace
          ? 'A new key pair was made. Register its public key on the test network.'
          : 'Your key pair was made.',
      );
    });

  const connect = (e: FormEvent) => {
    e.preventDefault();
    const value = apiKey.trim();
    if (!/^[A-Za-z0-9]{16,128}$/.test(value)) {
      setProblem('An API key is 16 to 128 letters and digits, as the test network shows it.');
      document.getElementById('tn-api-key')?.focus();
      return;
    }
    void run(async () => {
      const k = await session.client.request<TestnetKey>('PUT', '/api/v1/testnet/key/api-key', {
        apiKey: value,
      });
      setApiKey('');
      onAnnounce(
        k.status === 'verified'
          ? 'Connected to the test network.'
          : k.status === 'rejected'
            ? 'The test network refused the key.'
            : 'Checking the key with the test network.',
      );
    });
  };

  const remove = () =>
    run(async () => {
      await session.client.request<void>('DELETE', '/api/v1/testnet/key');
      onAnnounce('Your test-network key was removed.');
    });

  const status = key?.status;
  return (
    <Card aria-labelledby="tn-key-title" className="border-testnet/40" data-key-status={status ?? 'none'}>
      <CardHeader>
        <CardTitle id="tn-key-title">Your test-network key</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {!key ? (
          <>
            <p className="text-fg-muted">
              To trade on the test network you need your own test account there. The server makes a key pair
              for you and shows only its public half; you register that on the test network&apos;s site and
              enter the API key it gives back. The private half never leaves the server.
            </p>
            <Button type="button" busy={busy} onClick={() => void makeKey(false)}>
              Make my key
            </Button>
          </>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge
                tone={status === 'verified' ? 'ok' : status === 'rejected' ? 'crit' : 'info'}
                label={
                  status === 'verified'
                    ? 'Connected'
                    : status === 'rejected'
                      ? 'Refused by the test network'
                      : status === 'registered'
                        ? 'Checking with the test network'
                        : 'Waiting for your API key'
                }
              />
              {key.apiKeyFingerprint ? (
                <span className="font-mono text-xs text-fg-muted">API key {key.apiKeyFingerprint}</span>
              ) : null}
              {key.canTrade === false ? <Badge tone="warn">Trading not allowed for this key</Badge> : null}
            </div>
            {key.statusReason ? <p className="text-crit">{key.statusReason}</p> : null}
            {status !== 'verified' ? (
              <>
                <div className="space-y-1">
                  <Label htmlFor="tn-public-key">Your public key (Ed25519)</Label>
                  <textarea
                    id="tn-public-key"
                    readOnly
                    rows={3}
                    value={key.publicKey}
                    className="w-full rounded-md border border-border-strong bg-surface p-2 font-mono text-xs text-fg"
                  />
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={async () => {
                      await navigator.clipboard.writeText(key.publicKey);
                      setCopied(true);
                    }}
                  >
                    <Copy className="size-3.5" aria-hidden />{' '}
                    {copied ? 'Public key copied' : 'Copy public key'}
                  </Button>
                </div>
                <ol className="list-decimal space-y-1 pl-5 text-fg-muted">
                  <li>
                    Open the test network&apos;s site
                    {overview.venue.site ? (
                      <>
                        {' '}
                        <a
                          href={overview.venue.site}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-testnet underline"
                        >
                          {overview.venue.site.replace(/^https?:\/\//, '')}
                          <ExternalLink className="size-3" aria-hidden />
                          <span className="sr-only">(opens in a new tab)</span>
                        </a>
                      </>
                    ) : null}{' '}
                    and sign in with GitHub.
                  </li>
                  <li>Register an Ed25519 key: paste the public key above, and allow it to trade (TRADE).</li>
                  <li>Copy the API key the site shows, and enter it here.</li>
                </ol>
                <form className="flex flex-wrap items-end gap-2" onSubmit={connect}>
                  <div className="min-w-64 flex-1 space-y-1">
                    <Label htmlFor="tn-api-key">API key from the test network</Label>
                    <Input
                      id="tn-api-key"
                      type="password"
                      autoComplete="off"
                      spellCheck={false}
                      value={apiKey}
                      onChange={(e) => setApiKey(e.target.value)}
                      aria-describedby="tn-api-key-hint"
                    />
                    <p id="tn-api-key-hint" className="text-xs text-fg-muted">
                      Kept on the server, encrypted; it is never shown again.
                    </p>
                  </div>
                  <Button type="submit" busy={busy}>
                    Connect
                  </Button>
                </form>
              </>
            ) : (
              <p className="text-fg-muted">
                Your key is registered on the test network
                {key.verifiedAt ? ` (checked ${formatInstant(key.verifiedAt)})` : ''}. Orders you place below
                are sent with it.
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {confirmReplace ? (
                <div role="group" aria-label="Replace the key" className="flex flex-wrap items-center gap-2">
                  <span>Make a new key pair? You then register its public key again.</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="danger"
                    busy={busy}
                    onClick={() => void makeKey(true)}
                  >
                    Make a new key pair
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => setConfirmReplace(false)}
                  >
                    Keep this one
                  </Button>
                </div>
              ) : (
                <>
                  <Button type="button" size="sm" variant="secondary" onClick={() => setConfirmReplace(true)}>
                    Replace key
                  </Button>
                  <Button type="button" size="sm" variant="ghost" busy={busy} onClick={() => void remove()}>
                    Remove key
                  </Button>
                </>
              )}
            </div>
          </>
        )}
        {problem ? (
          <Alert tone="crit" title="That did not work">
            {problem}
          </Alert>
        ) : null}
      </CardContent>
    </Card>
  );
}

// ── the order ticket ──────────────────────────────────────────────────────────────────────────────

interface Draft {
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  quantity: string;
  limitPrice: string;
}
type Problem = { field: 'quantity' | 'limitPrice'; message: string };
const EMPTY: Draft = { side: 'buy', type: 'market', quantity: '', limitPrice: '' };

function TicketCard({
  pairs,
  pairsPending,
  account,
  overview,
  onAnnounce,
}: {
  pairs: readonly TestnetPair[];
  pairsPending: boolean;
  account: TestnetAccount | null;
  overview: TestnetOverview;
  onAnnounce: (s: string) => void;
}) {
  const session = useSession();
  const queryClient = useQueryClient();
  const applyOrder = useApplyTestnetOrder();
  const [symbol, setSymbol] = useState('');
  const pair = pairs.find((p) => p.symbol === symbol) ?? pairs[0];
  const book = useTestnetBook(pair?.symbol ?? null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [step, setStep] = useState<'edit' | 'review'>('edit');
  const [problems, setProblems] = useState<Problem[]>([]);
  const [sending, setSending] = useState(false);
  const [outcome, setOutcome] = useState<{ tone: StatusTone; title: string; body?: string } | null>(null);
  const clientOrderId = useRef<string | null>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (step === 'review') reviewHeading.current?.focus();
  }, [step]);

  if (pairsPending) return <Spinner label="Loading the test network's pairs" />;
  if (!pair)
    return (
      <Card aria-labelledby="tn-ticket-title" className="border-testnet/40">
        <CardHeader>
          <CardTitle id="tn-ticket-title">Place a test-network order</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-fg-muted">The test network&apos;s pairs are not known yet.</p>
        </CardContent>
      </Card>
    );

  const bid = book.data?.bids[0]?.[0] ?? null;
  const ask = book.data?.asks[0]?.[0] ?? null;
  const price =
    draft.type === 'limit'
      ? isDecimal(draft.limitPrice)
        ? draft.limitPrice.trim()
        : null
      : draft.side === 'buy'
        ? ask
        : bid;
  const value = isDecimal(draft.quantity) && price ? dec(draft.quantity).times(price) : null;
  const rate = account?.commission
    ? draft.type === 'market'
      ? account.commission.taker
      : account.commission.taker
    : null;
  const fee = value && rate !== null ? value.times(rate) : null;
  const limits = overview.limits;

  const set = (patch: Partial<Draft>) => {
    setDraft((d) => ({ ...d, ...patch }));
    setProblems((ps) => ps.filter((p) => !(p.field in patch)));
    setOutcome(null);
  };
  const errorOf = (field: Problem['field']) => problems.find((p) => p.field === field)?.message;

  const check = (): Problem[] => {
    const out: Problem[] = [];
    const q = draft.quantity.trim();
    if (!isDecimal(q)) out.push({ field: 'quantity', message: 'Enter a quantity above zero.' });
    else if (!multipleOf(q, pair.stepSize))
      out.push({
        field: 'quantity',
        message: `The quantity must be a whole number of steps of ${formatDecimal(pair.stepSize)}.`,
      });
    else if (dec(q).lt(pair.minQty))
      out.push({ field: 'quantity', message: `The smallest quantity is ${formatDecimal(pair.minQty)}.` });
    if (draft.type === 'limit') {
      const l = draft.limitPrice.trim();
      if (!isDecimal(l)) out.push({ field: 'limitPrice', message: 'Enter a limit price above zero.' });
      else if (!multipleOf(l, pair.tickSize))
        out.push({
          field: 'limitPrice',
          message: `The limit price must be a whole number of steps of ${formatDecimal(pair.tickSize)}.`,
        });
    } else if (!price)
      out.push({ field: 'quantity', message: 'The test network’s price is not known right now.' });
    if (!out.length && value) {
      if (value.lt(pair.minNotional))
        out.push({
          field: 'quantity',
          message: `The order is worth less than the minimum of ${formatDecimal(pair.minNotional)} ${pair.quote}.`,
        });
      else if (value.gt(limits.maxOrderValue))
        out.push({
          field: 'quantity',
          message: `The order is worth more than the limit of ${formatDecimal(limits.maxOrderValue)} ${pair.quote}.`,
        });
    }
    return out;
  };

  const review = (e: FormEvent) => {
    e.preventDefault();
    const found = check();
    setProblems(found);
    setOutcome(null);
    if (found.length) {
      document.getElementById(found[0]!.field === 'quantity' ? 'tn-qty' : 'tn-limit')?.focus();
      return;
    }
    clientOrderId.current = newClientOrderId();
    setStep('review');
  };

  const back = () => {
    clientOrderId.current = null;
    setStep('edit');
  };

  const send = async () => {
    const key = clientOrderId.current;
    if (!key) return;
    setSending(true);
    try {
      const order = await session.client.request<TestnetOrder>('POST', '/api/v1/testnet/orders', {
        clientOrderId: key,
        symbol: pair.symbol,
        side: draft.side,
        type: draft.type,
        quantity: draft.quantity.trim(),
        ...(draft.type === 'limit' ? { limitPrice: draft.limitPrice.trim() } : {}),
      });
      applyOrder(order);
      setOutcome({
        tone: 'ok',
        title: 'Order sent to the test network',
        body: 'Its progress shows under Open test-network orders. Test funds only.',
      });
      onAnnounce('Order sent to the test network.');
      clientOrderId.current = null;
      setStep('edit');
    } catch (err) {
      if (err instanceof ApiError && err.code === 'ORDER_REFUSED') {
        const reason = TestnetRefusalReasonSchema.safeParse(err.problem?.reason);
        setOutcome({
          tone: 'crit',
          title: 'The order was refused before it left',
          body: reason.success ? TESTNET_REFUSAL_TEXT[reason.data] : (err.problem?.detail ?? undefined),
        });
        void queryClient.invalidateQueries({ queryKey: TESTNET_KEYS.history });
        clientOrderId.current = null;
        setStep('edit');
      } else {
        // The outcome is unknown: keep the confirmation and its key, so sending it again can never
        // place it twice.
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

  return (
    <Card aria-labelledby="tn-ticket-title" className="border-testnet/40">
      <CardHeader>
        <CardTitle id="tn-ticket-title">Place a test-network order</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {overview.killSwitch.on ? (
          <Alert tone="crit" title="Test-network orders are stopped">
            An admin switched on the kill switch: no order is sent until it is switched off.
          </Alert>
        ) : null}
        {step === 'edit' ? (
          <form className="space-y-4" onSubmit={review} noValidate>
            <div className="space-y-1">
              <Label htmlFor="tn-pair">Pair</Label>
              <Select
                id="tn-pair"
                value={pair.symbol}
                onChange={(e) => {
                  setSymbol(e.target.value);
                  setOutcome(null);
                }}
              >
                {pairs.map((p) => (
                  <option key={p.symbol} value={p.symbol}>
                    {p.base}/{p.quote} on the test network
                  </option>
                ))}
              </Select>
            </div>
            <p className="text-sm" data-testnet-price="">
              <span className="text-fg-muted">Test-network price (not the live market&apos;s): </span>
              {bid && ask ? (
                <span className="font-mono">
                  bid {formatDecimal(bid)} · ask {formatDecimal(ask)} {pair.quote}
                </span>
              ) : (
                <span>not known right now</span>
              )}
            </p>
            <Choice
              legend="Side"
              name="side"
              value={draft.side}
              options={[
                { value: 'buy', label: 'Buy' },
                { value: 'sell', label: 'Sell' },
              ]}
              onChange={(side) => set({ side })}
            />
            <Choice
              legend="Order type"
              name="type"
              value={draft.type}
              options={[
                { value: 'market', label: 'Market' },
                { value: 'limit', label: 'Limit' },
              ]}
              onChange={(type) => set({ type })}
            />
            <Field
              id="tn-qty"
              label={`Quantity (${pair.base})`}
              value={draft.quantity}
              onChange={(quantity) => set({ quantity })}
              hint={`Steps of ${formatDecimal(pair.stepSize)}; at least ${formatDecimal(pair.minNotional)} ${pair.quote} of value.`}
              error={errorOf('quantity')}
            />
            {draft.type === 'limit' ? (
              <Field
                id="tn-limit"
                label={`Limit price (${pair.quote})`}
                value={draft.limitPrice}
                onChange={(limitPrice) => set({ limitPrice })}
                hint={`Steps of ${formatDecimal(pair.tickSize)}.`}
                error={errorOf('limitPrice')}
              />
            ) : null}
            <p className="text-sm text-fg-muted" aria-live="polite">
              {value
                ? `Worth about ${formatDecimal(value.toFixed(2))} ${pair.quote}`
                : 'Enter a quantity to see its value'}
              {fee ? `, fee about ${formatDecimal(fee.toFixed(4))} ${pair.quote}` : ''}.
            </p>
            <p className="text-xs text-fg-muted">
              Limits: up to {formatDecimal(limits.maxOrderValue)} {pair.quote} an order;{' '}
              {account?.openOrders ?? 0} of {limits.maxOpenOrders} open orders; today&apos;s loss{' '}
              {formatDecimal(account?.dayLoss ?? '0')} of {formatDecimal(limits.dailyLossLimit)} {pair.quote}.
            </p>
            <Button type="submit" disabled={overview.killSwitch.on}>
              Review order
            </Button>
          </form>
        ) : (
          <section
            aria-labelledby="tn-review-title"
            className="space-y-3"
            onKeyDown={(e) => {
              if (e.key === 'Escape') back();
            }}
          >
            <h3 id="tn-review-title" ref={reviewHeading} tabIndex={-1} className="font-medium">
              Confirm your test-network order
            </h3>
            <dl className="grid grid-cols-2 gap-2">
              <Fact label="Venue">{TESTNET_VENUE_NAME} (test funds)</Fact>
              <Fact label="Pair">
                {pair.base}/{pair.quote}
              </Fact>
              <Fact label="Side">{draft.side === 'buy' ? 'Buy' : 'Sell'}</Fact>
              <Fact label="Type">{draft.type === 'market' ? 'Market' : 'Limit'}</Fact>
              <Fact label="Quantity">
                {formatDecimal(draft.quantity.trim())} {pair.base}
              </Fact>
              <Fact label="Price">
                {draft.type === 'limit'
                  ? `${formatDecimal(draft.limitPrice.trim())} ${pair.quote}`
                  : `Market, about ${price ? formatDecimal(price) : '—'} ${pair.quote}`}
              </Fact>
              <Fact label={draft.side === 'buy' ? 'Estimated cost' : 'Estimated proceeds'}>
                {value ? `${formatDecimal(value.toFixed(2))} ${pair.quote}` : '—'}
              </Fact>
              <Fact label="Estimated fee">
                {fee ? `${formatDecimal(fee.toFixed(4))} ${pair.quote}` : 'As the test network charges'}
              </Fact>
            </dl>
            <p className="text-xs text-fg-muted">
              The order is sent to Binance&apos;s test exchange and matched there; it may fill in part, at
              more than one price.
            </p>
            <div className="flex gap-2">
              <Button type="button" busy={sending} onClick={() => void send()}>
                Send to the test network
              </Button>
              <Button type="button" variant="secondary" onClick={back} disabled={sending}>
                Back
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
  error?: string;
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

function Choice<T extends string>({
  legend,
  name,
  options,
  value,
  onChange,
}: {
  legend: string;
  name: string;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (v: T) => void;
}) {
  return (
    <fieldset className="space-y-1">
      <legend className="text-sm text-fg-muted">{legend}</legend>
      <div className="flex gap-4">
        {options.map((o) => (
          <label key={o.value} className="flex items-center gap-1.5 text-sm">
            <input
              type="radio"
              name={`tn-${name}`}
              value={o.value}
              checked={value === o.value}
              onChange={() => onChange(o.value)}
              className="accent-testnet"
            />
            {o.label}
          </label>
        ))}
      </div>
    </fieldset>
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

// ── balances ──────────────────────────────────────────────────────────────────────────────────────

function BalancesCard({ account, limits }: { account: TestnetAccount | null; limits: TestnetLimits }) {
  const session = useSession();
  const [asked, setAsked] = useState(false);
  return (
    <Card aria-labelledby="tn-balances-title" className="border-testnet/40">
      <CardHeader>
        <CardTitle id="tn-balances-title">Test-network balances</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <p className="text-fg-muted">
          As the test network last reported them: test funds, worth nothing. Only the assets of the pairs are
          shown.
        </p>
        {account?.resetDetectedAt ? (
          <Alert tone="warn" title="The test network was reset">
            On {formatInstant(account.resetDetectedAt)} the test network no longer had your open orders: they
            are marked &ldquo;Reset by the venue&rdquo;. The test network resets its data about once a month.
          </Alert>
        ) : null}
        {!account || !account.balances.length ? (
          <p>No balances received yet.</p>
        ) : (
          <Table>
            <caption className="sr-only">Test-network balances</caption>
            <thead>
              <tr>
                <Th>Asset</Th>
                <Th className="text-right">Free</Th>
                <Th className="text-right">In open orders</Th>
              </tr>
            </thead>
            <tbody>
              {account.balances.map((b) => (
                <tr key={b.asset}>
                  <Td>{b.asset}</Td>
                  <Td className="text-right font-mono">{formatDecimal(b.free)}</Td>
                  <Td className="text-right font-mono">{formatDecimal(b.locked)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        <dl className="grid grid-cols-2 gap-2">
          <Fact label="Today's loss (UTC day, after fees)">
            {formatDecimal(account?.dayLoss ?? '0')} of {formatDecimal(limits.dailyLossLimit)} USDT
          </Fact>
          <Fact label="Fees on the test network">
            {account?.commission
              ? `maker ${formatDecimal(dec(account.commission.maker).times(100).toString())} %, taker ${formatDecimal(dec(account.commission.taker).times(100).toString())} %`
              : '—'}
          </Fact>
        </dl>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={async () => {
            await session.client.request<void>('POST', '/api/v1/testnet/sync');
            setAsked(true);
          }}
        >
          Read again from the test network
        </Button>
        {asked ? <p role="status">Asked the test network; balances and orders update in a moment.</p> : null}
      </CardContent>
    </Card>
  );
}

// ── orders ────────────────────────────────────────────────────────────────────────────────────────

/**
 * An order's type, or an exit leg's part ("Exit: stop"); "Automatic" on the copies of automatic
 * practice buys and their exits (ADR 028), with a link to the setup they came from.
 */
function OrderKind({ o }: { o: TestnetOrder }) {
  return (
    <>
      {testnetOrderKind(o)}
      {o.source === 'auto' ? (
        <>
          {' '}
          <Badge tone="info">Automatic</Badge>
          {o.setupId ? (
            <Link
              to="/setups/$setupId"
              params={{ setupId: o.setupId }}
              className="block text-xs text-testnet underline"
            >
              Its setup
            </Link>
          ) : null}
        </>
      ) : null}
    </>
  );
}

/** An automatic buy's exit, or why it has none (ADR 028). */
function ExitLine({ o }: { o: TestnetOrder }) {
  const text = testnetExitText(o);
  if (!text) return null;
  return (
    <span
      className={o.noExit ? 'block text-xs font-medium text-warn' : 'block text-xs text-fg-muted'}
      data-exit={o.noExit ? 'none' : (o.exit?.status ?? '')}
    >
      {text}
    </span>
  );
}

function OpenOrdersCard({
  orders,
  pending,
  onAnnounce,
}: {
  orders: readonly TestnetOrder[];
  pending: boolean;
  onAnnounce: (s: string) => void;
}) {
  const session = useSession();
  const applyOrder = useApplyTestnetOrder();
  const timeZone = useDisplayTimeZone();
  const [busy, setBusy] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, TestnetOrder>>({});

  const cancel = async (o: TestnetOrder) => {
    setBusy(`cancel:${o.id}`);
    try {
      const after = await session.client.request<TestnetOrder>(
        'POST',
        `/api/v1/testnet/orders/${o.id}/cancel`,
      );
      applyOrder(after);
      onAnnounce(
        after.status === 'cancelled' ? 'Test-network order cancelled.' : 'Cancel sent to the test network.',
      );
    } finally {
      setBusy(null);
    }
  };
  const check = async (o: TestnetOrder) => {
    setBusy(`check:${o.id}`);
    try {
      const after = await session.client.request<TestnetOrder>(
        'POST',
        `/api/v1/testnet/orders/${o.id}/check`,
      );
      applyOrder(after);
      setChecks((c) => ({ ...c, [o.id]: after }));
      onAnnounce(
        after.check?.matches
          ? 'The order matches the test network.'
          : 'The order was updated from the test network.',
      );
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card aria-labelledby="tn-open-title" className="border-testnet/40">
      <CardHeader>
        <CardTitle id="tn-open-title">Open test-network orders</CardTitle>
      </CardHeader>
      <CardContent>
        {pending ? (
          <Spinner label="Loading open test-network orders" />
        ) : !orders.length ? (
          <p className="text-sm text-fg-muted">No open test-network orders.</p>
        ) : (
          <Table>
            <caption className="sr-only">Open test-network orders</caption>
            <thead>
              <tr>
                <Th>Placed</Th>
                <Th>Pair</Th>
                <Th>Side</Th>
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
                const checked = checks[o.id]?.check ?? o.check;
                return (
                  <tr
                    key={o.id}
                    data-order-id={o.id}
                    data-status={o.status}
                    data-source={o.source}
                    data-role={o.role}
                  >
                    <Td>{formatInstant(o.createdAt, timeZone)}</Td>
                    <Td>{o.symbol}</Td>
                    <Td>{o.side === 'buy' ? 'Buy' : 'Sell'}</Td>
                    <Td>
                      <OrderKind o={o} />
                    </Td>
                    <Td className="text-right font-mono">{formatDecimal(o.quantity)}</Td>
                    <Td className="text-right font-mono">{testnetOrderPrice(o)}</Td>
                    <Td className="text-right font-mono">{formatDecimal(o.executedQuantity)}</Td>
                    <Td>
                      <StatusBadge tone={STATUS_TONE[o.status]} label={TESTNET_STATUS_LABEL[o.status]} />
                      {o.cancelRequested ? (
                        <span className="ml-1 text-xs text-fg-muted">cancel asked</span>
                      ) : null}
                      {checked ? (
                        <span
                          className="block text-xs text-fg-muted"
                          data-check={checked.matches ? 'match' : 'differs'}
                        >
                          {checked.matches
                            ? 'Matches the test network'
                            : (checked.note ?? 'Updated from the test network')}
                        </span>
                      ) : null}
                      <ExitLine o={o} />
                    </Td>
                    <Td className="space-x-1 whitespace-nowrap">
                      <Button
                        type="button"
                        size="sm"
                        variant="secondary"
                        busy={busy === `check:${o.id}`}
                        onClick={() => void check(o)}
                        aria-label={`Check ${testnetOrderName(o)} with the test network`}
                      >
                        Check
                      </Button>
                      {isExitLeg(o) ? (
                        <span className="text-xs text-fg-muted">
                          Cancelled only by Stop automatic trading
                        </span>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="danger"
                          busy={busy === `cancel:${o.id}`}
                          disabled={
                            o.cancelRequested && o.status !== 'open' && o.status !== 'partially_filled'
                          }
                          onClick={() => void cancel(o)}
                          aria-label={`Cancel ${testnetOrderName(o)}`}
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
        {orders.some(isExitLeg) ? (
          <p className="mt-3 text-xs text-fg-muted">
            An automatic buy&apos;s exit is one order of two halves on the test exchange: when one sells, the
            other is cancelled. Only stopping automatic trading, on the Practice balances tab, or an
            admin&apos;s kill switch cancels an exit; what was bought then stays in your test balance.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

function HistoryCard() {
  const timeZone = useDisplayTimeZone();
  const history = useTestnetHistory(true);
  const fills = useTestnetFills(true);
  const orders = history.data?.pages.flatMap((p) => p.items) ?? [];
  const fillRows = fills.data?.pages.flatMap((p) => p.items) ?? [];
  return (
    <Card aria-labelledby="tn-history-title" className="border-testnet/40">
      <CardHeader>
        <CardTitle id="tn-history-title">Test-network history</CardTitle>
      </CardHeader>
      <CardContent className="space-y-6">
        {history.isPending ? (
          <Spinner label="Loading test-network orders" />
        ) : !orders.length ? (
          <p className="text-sm text-fg-muted">No test-network orders yet.</p>
        ) : (
          <Table>
            <caption className="sr-only">Test-network orders</caption>
            <thead>
              <tr>
                <Th>Placed</Th>
                <Th>Pair</Th>
                <Th>Side</Th>
                <Th>Type</Th>
                <Th className="text-right">Quantity</Th>
                <Th className="text-right">Price</Th>
                <Th className="text-right">Filled</Th>
                <Th className="text-right">Average price</Th>
                <Th>Status</Th>
              </tr>
            </thead>
            <tbody>
              {orders.map((o) => (
                <tr
                  key={o.id}
                  data-order-id={o.id}
                  data-status={o.status}
                  data-source={o.source}
                  data-role={o.role}
                >
                  <Td>{formatInstant(o.createdAt, timeZone)}</Td>
                  <Td>{o.symbol}</Td>
                  <Td>{o.side === 'buy' ? 'Buy' : 'Sell'}</Td>
                  <Td>
                    <OrderKind o={o} />
                  </Td>
                  <Td className="text-right font-mono">{formatDecimal(o.quantity)}</Td>
                  <Td className="text-right font-mono">{testnetOrderPrice(o)}</Td>
                  <Td className="text-right font-mono">{formatDecimal(o.executedQuantity)}</Td>
                  <Td className="text-right font-mono">{amount(o.averagePrice)}</Td>
                  <Td>
                    <StatusBadge tone={STATUS_TONE[o.status]} label={TESTNET_STATUS_LABEL[o.status]} />
                    {o.refusalReason ? (
                      <span className="block text-xs text-fg-muted">
                        {TESTNET_REFUSAL_TEXT[o.refusalReason]}
                      </span>
                    ) : o.venueError && !LIVE.has(o.status) ? (
                      <span className="block text-xs text-fg-muted">{o.venueError}</span>
                    ) : null}
                    <ExitLine o={o} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {history.hasNextPage ? (
          <Button type="button" variant="secondary" size="sm" onClick={() => void history.fetchNextPage()}>
            Show older orders
          </Button>
        ) : null}
        {fillRows.length ? (
          <Table>
            <caption className="sr-only">Test-network fills</caption>
            <thead>
              <tr>
                <Th>Time</Th>
                <Th>Pair</Th>
                <Th>Side</Th>
                <Th className="text-right">Price</Th>
                <Th className="text-right">Quantity</Th>
                <Th className="text-right">Fee</Th>
                <Th>Liquidity</Th>
              </tr>
            </thead>
            <tbody>
              {fillRows.map((f) => (
                <tr key={`${f.orderId}:${f.tradeId}`}>
                  <Td>{formatInstant(f.tradedAt, timeZone)}</Td>
                  <Td>{f.symbol}</Td>
                  <Td>{f.side === 'buy' ? 'Buy' : 'Sell'}</Td>
                  <Td className="text-right font-mono">{formatDecimal(f.price)}</Td>
                  <Td className="text-right font-mono">{formatDecimal(f.quantity)}</Td>
                  <Td className="text-right font-mono">
                    {formatDecimal(f.commission)} {f.commissionAsset}
                  </Td>
                  <Td>{f.maker ? 'Maker' : 'Taker'}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        ) : null}
        <p className="text-xs text-fg-muted">
          Test-network results use test funds and are not a guide to real trading.
        </p>
      </CardContent>
    </Card>
  );
}

// ── admin: limits and the kill switch ─────────────────────────────────────────────────────────────

function AdminCard({ killSwitch }: { killSwitch: TestnetKillSwitch }) {
  const session = useSession();
  const queryClient = useQueryClient();
  const [limits, setLimits] = useState<{
    maxOrderValue: string;
    maxOpenOrders: string;
    dailyLossLimit: string;
  } | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void session.client
      .request<{ limits: TestnetLimits }>('GET', '/api/v1/admin/settings/testnet')
      .then((s) =>
        setLimits({
          maxOrderValue: s.limits.maxOrderValue,
          maxOpenOrders: String(s.limits.maxOpenOrders),
          dailyLossLimit: s.limits.dailyLossLimit,
        }),
      )
      .catch((err: unknown) => setProblem(err instanceof Error ? err.message : 'Could not read the limits.'));
  }, [session.client]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!limits) return;
    const parsed = TestnetLimitsSchema.safeParse({
      maxOrderValue: limits.maxOrderValue.trim(),
      maxOpenOrders: Number(limits.maxOpenOrders),
      dailyLossLimit: limits.dailyLossLimit.trim(),
    });
    if (!parsed.success) {
      setProblem('Each limit must be a number above zero (open orders: a whole number up to 200).');
      return;
    }
    setProblem(null);
    await session.client.request('PUT', '/api/v1/admin/settings/testnet', { limits: parsed.data });
    setSaved('Limits saved: they apply to the next order.');
    await queryClient.invalidateQueries({ queryKey: TESTNET_KEYS.overview });
  };

  const setKill = async (on: boolean) => {
    setBusy(true);
    try {
      await session.client.request<TestnetKillSwitch>('POST', '/api/v1/admin/testnet/kill-switch', { on });
      setConfirm(false);
      await queryClient.invalidateQueries({ queryKey: TESTNET_KEYS.all });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card aria-labelledby="tn-admin-title" className="border-testnet/40">
      <CardHeader>
        <CardTitle id="tn-admin-title">Test network: limits and kill switch (admin)</CardTitle>
      </CardHeader>
      <CardContent className="space-y-6 text-sm">
        <section aria-labelledby="tn-kill-title" className="space-y-2">
          <h3 id="tn-kill-title" className="font-medium">
            Kill switch
          </h3>
          <p className="text-fg-muted">
            {killSwitch.on
              ? 'On: every open test-network order was cancelled, and no new order is sent, for any user.'
              : 'Off: test-network orders are allowed within the limits.'}
          </p>
          {killSwitch.on ? (
            <Button type="button" variant="secondary" busy={busy} onClick={() => void setKill(false)}>
              Allow test-network orders again
            </Button>
          ) : confirm ? (
            <div
              role="group"
              aria-label="Confirm the kill switch"
              className="flex flex-wrap items-center gap-2"
            >
              <span>Cancel every open test-network order, everyone&apos;s, and block new ones?</span>
              <Button type="button" variant="danger" busy={busy} onClick={() => void setKill(true)}>
                Stop all test-network orders
              </Button>
              <Button type="button" variant="secondary" onClick={() => setConfirm(false)}>
                Keep trading
              </Button>
            </div>
          ) : (
            <Button type="button" variant="danger" onClick={() => setConfirm(true)}>
              Kill switch…
            </Button>
          )}
        </section>
        <form className="space-y-3" onSubmit={(e) => void save(e)} aria-labelledby="tn-limits-title">
          <h3 id="tn-limits-title" className="font-medium">
            Limits per user (checked before an order leaves)
          </h3>
          {limits ? (
            <div className="grid gap-3 sm:grid-cols-3">
              <Field
                id="tn-max-value"
                label="Most an order may be worth (USDT)"
                value={limits.maxOrderValue}
                onChange={(maxOrderValue) => setLimits({ ...limits, maxOrderValue })}
              />
              <Field
                id="tn-max-open"
                label="Most open orders"
                value={limits.maxOpenOrders}
                onChange={(maxOpenOrders) => setLimits({ ...limits, maxOpenOrders })}
              />
              <Field
                id="tn-day-loss"
                label="Daily loss limit (USDT)"
                value={limits.dailyLossLimit}
                onChange={(dailyLossLimit) => setLimits({ ...limits, dailyLossLimit })}
              />
            </div>
          ) : (
            <Spinner label="Loading the limits" />
          )}
          <Button type="submit" variant="secondary" disabled={!limits}>
            Save limits
          </Button>
          {saved ? <p role="status">{saved}</p> : null}
          {problem ? (
            <Alert tone="crit" title="The limits were not saved">
              {problem}
            </Alert>
          ) : null}
        </form>
      </CardContent>
    </Card>
  );
}
