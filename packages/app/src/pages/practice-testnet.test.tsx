import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_TESTNET_UNAVAILABLE_TEXT,
  channels,
  DEFAULT_AUTO_RULES,
  DEFAULT_TESTNET_LIMITS,
  PRACTICE_BANNER,
  type PracticeStrategy,
  TESTNET_BANNER,
  TESTNET_NO_EXIT_TEXT,
  type TestnetAccount,
  type TestnetKey,
  type TestnetOrder,
  type TestnetOverview,
} from '@cip/contracts';
import { type ApiRequest, json, mockApi, problem, renderApp, signedIn } from '../test/harness.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const T = Date.UTC(2026, 10, 22, 10, 0);
const id = (n: number) => `019a7600-0000-7000-8000-${String(n).padStart(12, '0')}`;
const PUBLIC_KEY =
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAq7ufh1nYKXSBDSbUw0mdSu4h8UbXjTRUWS0GvUjkHk0=\n-----END PUBLIC KEY-----\n';

function key(status: TestnetKey['status'], extra: Partial<TestnetKey> = {}): TestnetKey {
  return {
    status,
    publicKey: PUBLIC_KEY,
    apiKeyFingerprint: status === 'created' ? null : 'sha256:0123456789ab',
    statusReason: null,
    canTrade: status === 'verified' ? true : null,
    verifiedAt: status === 'verified' ? T : null,
    createdAt: T,
    ...extra,
  };
}

function overview(k: TestnetKey | null, extra: Partial<TestnetOverview> = {}): TestnetOverview {
  return {
    venue: {
      state: k ? 'connected' : 'disconnected',
      site: 'https://test-network.example',
      standIn: false,
      pairs: ['BTCUSDT'],
      weightUsed: 12,
      weightLimit: 6000,
      lastError: null,
      at: T,
    },
    key: k,
    connection: {
      state: k?.status === 'verified' ? 'connected' : 'disconnected',
      since: T,
      lastError: null,
      reconciledAt: T,
    },
    killSwitch: { on: false, changedAt: null, changedBy: null },
    limits: DEFAULT_TESTNET_LIMITS,
    ...extra,
  };
}

const ACCOUNT: TestnetAccount = {
  balances: [
    { asset: 'BTC', free: '1', locked: '0' },
    { asset: 'USDT', free: '9940', locked: '50' },
  ],
  canTrade: true,
  commission: { maker: '0.001', taker: '0.001' },
  dayLoss: '0',
  openOrders: 1,
  resetDetectedAt: null,
  updatedAt: T,
};

function order(n: number, extra: Partial<TestnetOrder> = {}): TestnetOrder {
  return {
    id: id(n),
    clientOrderId: `web-${n}`,
    symbol: 'BTCUSDT',
    side: 'buy',
    type: 'limit',
    quantity: '0.001',
    limitPrice: '50000',
    valueEstimate: '50',
    status: 'open',
    refusalReason: null,
    venueError: null,
    venueOrderId: '41',
    venueStatus: 'NEW',
    executedQuantity: '0',
    cumulativeQuote: '0',
    averagePrice: null,
    cancelRequested: false,
    check: null,
    createdAt: T + n,
    sentAt: T + n,
    updatedAt: T + n,
    stopPrice: null,
    source: 'manual',
    setupId: null,
    decisionId: null,
    role: 'entry',
    orderListId: null,
    exit: null,
    noExit: null,
    ...extra,
  };
}

/** The user's automatic trading (Phase 16), with the test-network copy (Phase 17) off but available. */
function strategy(testnet: Partial<PracticeStrategy['testnet']> = {}, version = 3): PracticeStrategy {
  return {
    kind: 'spot',
    enabled: true,
    rules: DEFAULT_AUTO_RULES,
    version,
    pausedUntil: null,
    updatedAt: T,
    today: { orders: 0, result: '0', asset: 'USDT' },
    testnet: { enabled: false, available: true, unavailableReason: null, ...testnet },
  };
}

const PAIRS = [
  {
    symbol: 'BTCUSDT',
    base: 'BTC',
    quote: 'USDT',
    tickSize: '0.01',
    stepSize: '0.00001',
    minQty: '0.00001',
    maxQty: '9000',
    minNotional: '5',
    instrumentId: null,
  },
];

function api(o: {
  overview: () => TestnetOverview;
  open?: TestnetOrder[];
  all?: TestnetOrder[];
  strategy?: () => PracticeStrategy;
  extra?: Record<string, unknown>;
}) {
  return mockApi({
    'GET /api/v1/instruments': [],
    'GET /api/v1/practice/automatic': () => (o.strategy ?? (() => strategy()))(),
    'GET /api/v1/testnet': () => o.overview(),
    'GET /api/v1/testnet/account': ACCOUNT,
    'GET /api/v1/testnet/pairs': PAIRS,
    'GET /api/v1/testnet/book/BTCUSDT': {
      symbol: 'BTCUSDT',
      bids: [['59990.00', '0.5']],
      asks: [['60010.00', '0.5']],
      at: Date.now(),
    },
    'GET /api/v1/testnet/orders': (r: ApiRequest) => ({
      items: r.url.searchParams.get('status') === 'open' ? (o.open ?? []) : (o.all ?? o.open ?? []),
      nextCursor: null,
    }),
    'GET /api/v1/testnet/fills': { items: [], nextCursor: null },
    ...o.extra,
  });
}

async function page(role: 'viewer' | 'admin' = 'viewer') {
  const { session, server, user } = await signedIn(role);
  renderApp('/practice/test-network', session, user);
  await screen.findByRole('heading', { name: 'Your test-network key' });
  return { server };
}

describe('Practice Trading → Binance test network (Phase 15)', () => {
  it('carries the test-network banner, not the practice one, and the account tabs (15.8)', async () => {
    api({ overview: () => overview(null) });
    await page();
    expect(screen.getAllByText(TESTNET_BANNER).length).toBe(1);
    expect(screen.queryByText(PRACTICE_BANNER)).toBeNull();
    const tabs = within(screen.getByRole('navigation', { name: 'Practice accounts' }));
    expect(tabs.getByRole('link', { name: 'Binance test network' }).getAttribute('aria-current')).toBe(
      'page',
    );
    expect(
      tabs.getByRole('link', { name: 'Practice balances (simulated)' }).getAttribute('aria-current'),
    ).toBeNull();
    expect(screen.getByText('Connects once you add a key')).toBeTruthy();
  });

  it('makes the key on the server, shows only its public half, and connects with the API key (TRD-13)', async () => {
    let current: TestnetKey | null = null;
    const { find } = api({
      overview: () => overview(current),
      extra: {
        'POST /api/v1/testnet/key': () => {
          current = key('created');
          return json(201, current);
        },
        'PUT /api/v1/testnet/key/api-key': () => {
          current = key('verified');
          return current;
        },
      },
    });
    await page();
    const u = userEvent.setup();
    await u.click(screen.getByRole('button', { name: 'Make my key' }));
    const publicKey = await screen.findByLabelText('Your public key (Ed25519)');
    expect((publicKey as HTMLTextAreaElement).value).toBe(PUBLIC_KEY);
    expect(document.body.textContent).not.toMatch(/PRIVATE KEY/);
    // The registration site comes from the server, not from the page's code.
    expect(screen.getByRole('link', { name: /test-network\.example/ }).getAttribute('href')).toBe(
      'https://test-network.example',
    );
    expect(find('POST', '/api/v1/testnet/key')[0]!.body).toEqual({ replace: false });

    const field = screen.getByLabelText('API key from the test network');
    expect(field.getAttribute('type')).toBe('password');
    await u.type(field, 'not a key');
    await u.click(screen.getByRole('button', { name: 'Connect' }));
    expect(screen.getByText(/16 to 128 letters and digits/)).toBeTruthy();
    expect(find('PUT', '/api/v1/testnet/key/api-key')).toHaveLength(0);
    await u.clear(field);
    await u.type(field, 'A'.repeat(64));
    await u.click(screen.getByRole('button', { name: 'Connect' }));
    await screen.findByText(/Your key is registered on the test network/);
    expect(find('PUT', '/api/v1/testnet/key/api-key')[0]!.body).toEqual({ apiKey: 'A'.repeat(64) });
    // The field is emptied: the key is not kept in the page.
    expect(screen.queryByLabelText('API key from the test network')).toBeNull();
  });

  it('shows the test network’s own price and confirms before sending; nothing leaves before (TRD-17)', async () => {
    const placed = order(7, {
      type: 'market',
      limitPrice: null,
      status: 'new',
      venueOrderId: null,
      venueStatus: null,
    });
    const { find } = api({
      overview: () => overview(key('verified')),
      extra: {
        'POST /api/v1/testnet/orders': (r: ApiRequest) =>
          json(201, { ...placed, clientOrderId: (r.body as { clientOrderId: string }).clientOrderId }),
      },
    });
    await page();
    const ticket = await screen.findByRole('button', { name: 'Review order' });
    await waitFor(() => expect(screen.getByText(/bid 59,990 · ask 60,010 USDT/)).toBeTruthy());
    expect(screen.getByText(/Test-network price \(not the live market/)).toBeTruthy();

    const u = userEvent.setup();
    await u.type(screen.getByLabelText('Quantity (BTC)'), '0.001');
    await waitFor(() => expect(screen.getByText(/Worth about 60.01 USDT, fee about 0.06 USDT/)).toBeTruthy());
    await u.click(ticket);
    const heading = screen.getByRole('heading', { name: 'Confirm your test-network order' });
    expect(document.activeElement).toBe(heading);
    const review = within(heading.closest('section')!);
    expect(review.getByText('Binance Spot Test Network (test funds)')).toBeTruthy();
    expect(review.getByText('Market, about 60,010 USDT')).toBeTruthy();
    expect(review.getByText('60.01 USDT')).toBeTruthy();
    expect(find('POST', '/api/v1/testnet/orders')).toHaveLength(0);
    await u.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Review order' })).toBeTruthy();
    expect(find('POST', '/api/v1/testnet/orders')).toHaveLength(0);

    await u.click(screen.getByRole('button', { name: 'Review order' }));
    await u.click(screen.getByRole('button', { name: 'Send to the test network' }));
    await screen.findByText('Order sent to the test network');
    expect(find('POST', '/api/v1/testnet/orders')[0]!.body).toEqual({
      clientOrderId: expect.stringMatching(/^web-/) as string,
      symbol: 'BTCUSDT',
      side: 'buy',
      type: 'market',
      quantity: '0.001',
    });
  });

  it('checks the order first, and says why the server refused one', async () => {
    const { find } = api({
      overview: () => overview(key('verified')),
      extra: {
        'POST /api/v1/testnet/orders': json(422, {
          type: 'about:blank',
          title: 'Order refused',
          status: 422,
          code: 'ORDER_REFUSED',
          reason: 'too_many_open_orders',
          detail: 'You already have the most open test-network orders allowed.',
        }),
      },
    });
    await page();
    const u = userEvent.setup();
    await u.click(await screen.findByLabelText('Limit'));
    await u.type(screen.getByLabelText('Quantity (BTC)'), '0.000015');
    await u.type(screen.getByLabelText('Limit price (USDT)'), '50000.005');
    await u.click(screen.getByRole('button', { name: 'Review order' }));
    expect(screen.getByText('The quantity must be a whole number of steps of 0.00001.')).toBeTruthy();
    expect(screen.getByText('The limit price must be a whole number of steps of 0.01.')).toBeTruthy();
    await u.clear(screen.getByLabelText('Quantity (BTC)'));
    await u.type(screen.getByLabelText('Quantity (BTC)'), '0.01');
    await u.clear(screen.getByLabelText('Limit price (USDT)'));
    await u.type(screen.getByLabelText('Limit price (USDT)'), '50000');
    await u.click(screen.getByRole('button', { name: 'Review order' }));
    // 500 USDT: over the 100 USDT limit, so the ticket says so before anything is sent.
    expect(screen.getByText('The order is worth more than the limit of 100 USDT.')).toBeTruthy();
    expect(find('POST', '/api/v1/testnet/orders')).toHaveLength(0);
    await u.clear(screen.getByLabelText('Quantity (BTC)'));
    await u.type(screen.getByLabelText('Quantity (BTC)'), '0.001');
    await u.click(screen.getByRole('button', { name: 'Review order' }));
    await u.click(screen.getByRole('button', { name: 'Send to the test network' }));
    await screen.findByText('The order was refused before it left');
    expect(screen.getByText('You already have the most open test-network orders allowed.')).toBeTruthy();
  });

  it('lists open orders with the venue’s state, cancels and checks them against the venue (15.1)', async () => {
    const open = order(3, {
      status: 'partially_filled',
      executedQuantity: '0.0004',
      cumulativeQuote: '20',
      venueStatus: 'PARTIALLY_FILLED',
    });
    const { find } = api({
      overview: () => overview(key('verified')),
      open: [open],
      extra: {
        'POST /api/v1/testnet/orders/019a7600-0000-7000-8000-000000000003/check': {
          ...open,
          check: {
            checkedAt: T,
            matches: true,
            venue: {
              status: 'PARTIALLY_FILLED',
              executedQuantity: '0.0004',
              cumulativeQuote: '20',
              orderId: '41',
            },
            note: null,
          },
        },
        'POST /api/v1/testnet/orders/019a7600-0000-7000-8000-000000000003/cancel': {
          ...open,
          status: 'cancelled',
          venueStatus: 'CANCELED',
        },
      },
    });
    await page();
    const table = within(await screen.findByRole('table', { name: 'Open test-network orders' }));
    expect(table.getByText('Partly filled')).toBeTruthy();
    expect(table.getByText('0.0004')).toBeTruthy();
    const u = userEvent.setup();
    await u.click(table.getByRole('button', { name: 'Check BTCUSDT buy order with the test network' }));
    await screen.findByText('Matches the test network');
    await u.click(table.getByRole('button', { name: 'Cancel BTCUSDT buy order' }));
    await waitFor(() => expect(find('POST', `/api/v1/testnet/orders/${open.id}/cancel`)).toHaveLength(1));
  });

  it('tells the user when the test network was reset', async () => {
    let reset: number | null = null;
    const lost = order(5, {
      status: 'reset',
      venueError: 'Reset by the venue: the test network no longer has this order.',
    });
    api({
      overview: () => overview(key('verified')),
      all: [lost],
      extra: { 'GET /api/v1/testnet/account': () => ({ ...ACCOUNT, resetDetectedAt: reset }) },
    });
    const { server } = await page();
    await screen.findByRole('table', { name: 'Test-network orders' });
    expect(screen.getAllByText('Reset by the venue').length).toBeGreaterThan(0);
    reset = T + 60_000;
    server.push(channels.practice, 'testnet.status', {
      key: key('verified'),
      connection: { state: 'connected', since: T, lastError: null, reconciledAt: T },
      reset: { at: T + 60_000, orderIds: [lost.id] },
    });
    await screen.findByText('The test network was reset');
    await waitFor(() =>
      expect(document.body.textContent).toContain('The test network was reset: 1 open order was lost.'),
    );
  });

  it('gives admins the limits and a kill switch with a confirmation (TRD-16)', async () => {
    let on = false;
    const { find } = api({
      overview: () => overview(key('verified'), { killSwitch: { on, changedAt: null, changedBy: null } }),
      extra: {
        'GET /api/v1/admin/settings/testnet': { limits: DEFAULT_TESTNET_LIMITS },
        'PUT /api/v1/admin/settings/testnet': (r: ApiRequest) => r.body,
        'POST /api/v1/admin/testnet/kill-switch': (r: ApiRequest) => {
          on = (r.body as { on: boolean }).on;
          return { on, changedAt: T, changedBy: 'user-1' };
        },
      },
    });
    await page('admin');
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Kill switch…' }));
    expect(find('POST', '/api/v1/admin/testnet/kill-switch')).toHaveLength(0);
    await u.click(screen.getByRole('button', { name: 'Stop all test-network orders' }));
    await waitFor(() =>
      expect(find('POST', '/api/v1/admin/testnet/kill-switch')[0]!.body).toEqual({ on: true }),
    );
    await screen.findByText('Kill switch on: no test-network orders');
    const value = await screen.findByLabelText('Most an order may be worth (USDT)');
    await u.clear(value);
    await u.type(value, '250');
    await u.click(screen.getByRole('button', { name: 'Save limits' }));
    await screen.findByText('Limits saved: they apply to the next order.');
    expect(find('PUT', '/api/v1/admin/settings/testnet')[0]!.body).toEqual({
      limits: { ...DEFAULT_TESTNET_LIMITS, maxOrderValue: '250' },
    });
  });
});

describe('Automatic trading on the test network (Phase 17)', () => {
  const autoCard = () =>
    within(screen.getByRole('region', { name: 'Automatic trading on the test network' }));
  const toggle = () =>
    autoCard().getByRole<HTMLButtonElement>('switch', { name: 'Also on the test network' });
  const SETUP_ID = '019a7600-0000-7000-8000-0000000000aa';
  /** A row of one of the order tables. */
  const row = (table: string, o: TestnetOrder) =>
    within(
      screen.getByRole('table', { name: table }).querySelector<HTMLElement>(`tr[data-order-id="${o.id}"]`)!,
    );

  it('has its switch near the top, disabled with why until the key is verified, then on after its confirmation and off (17.10)', async () => {
    let current: TestnetKey | null = key('created');
    let copy: PracticeStrategy['testnet'] = { enabled: false, available: false, unavailableReason: 'no_key' };
    let version = 3;
    const ready = () =>
      current?.status === 'verified' && copy.unavailableReason === 'no_key'
        ? { ...copy, available: true, unavailableReason: null }
        : copy;
    const { find } = api({
      overview: () => overview(current),
      strategy: () => strategy(ready(), version),
      extra: {
        'PUT /api/v1/testnet/key/api-key': () => {
          current = key('verified');
          return current;
        },
        'POST /api/v1/practice/automatic/testnet/on': () => {
          copy = { enabled: true, available: true, unavailableReason: null };
          version += 1;
          return strategy(copy, version);
        },
        'POST /api/v1/practice/automatic/testnet/off': () => {
          copy = { enabled: false, available: true, unavailableReason: null };
          version += 1;
          return strategy(copy, version);
        },
      },
    });
    await page();
    const card = await waitFor(() => autoCard());
    // Under the page's banner, above the key: the page's one banner covers it, never the practice one.
    expect(screen.getAllByText(TESTNET_BANNER).length).toBe(1);
    expect(screen.queryByText(PRACTICE_BANNER)).toBeNull();
    const keyCard = screen.getByRole('region', { name: 'Your test-network key' });
    expect(
      screen
        .getByRole('heading', { name: 'Automatic trading on the test network' })
        .compareDocumentPosition(keyCard) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      await card.findByRole('switch', {
        name: 'Also on the test network',
        description: AUTO_TESTNET_UNAVAILABLE_TEXT.no_key,
      }),
    ).toHaveProperty('disabled', true);
    expect(card.getByText('Off')).toBeTruthy();

    // Once the key is verified, it is read again and can be switched on.
    const u = userEvent.setup();
    await u.type(screen.getByLabelText('API key from the test network'), 'A'.repeat(64));
    await u.click(screen.getByRole('button', { name: 'Connect' }));
    await waitFor(() => expect(toggle().disabled).toBe(false));
    expect(card.queryByText(AUTO_TESTNET_UNAVAILABLE_TEXT.no_key)).toBeNull();

    await u.click(toggle());
    const confirm = card.getByRole('group', { name: 'Switch on automatic trading on the test network' });
    expect(
      within(confirm).getByText(
        /with test funds: the same limit buy at the setup's entry, for about 10 USDT\./,
      ),
    ).toBeTruthy();
    expect(find('POST', '/api/v1/practice/automatic/testnet/on')).toHaveLength(0);
    await u.click(within(confirm).getByRole('button', { name: 'Switch on for the test network' }));
    await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('true'));
    expect(find('POST', '/api/v1/practice/automatic/testnet/on')[0]!.body).toEqual({ version: 3 });
    expect(card.getByText('On')).toBeTruthy();
    // Back on the switch, and said aloud.
    await waitFor(() => expect(document.activeElement).toBe(toggle()));
    expect(
      screen.getByText(
        'Automatic trading on the test network is on. Each automatic practice buy is also placed there, with test funds.',
      ),
    ).toBeTruthy();

    // Off at once: it stops new buys only.
    await u.click(toggle());
    await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('false'));
    expect(find('POST', '/api/v1/practice/automatic/testnet/off')).toHaveLength(1);
    expect(
      screen.getByText(
        'Automatic trading on the test network is off. Buys already sent, and their exits, stay.',
      ),
    ).toBeTruthy();
  });

  it('reads the switch again when automatic trading changes elsewhere, and says why nothing is sent', async () => {
    let copy: PracticeStrategy['testnet'] = { enabled: true, available: true, unavailableReason: null };
    let enabled = true;
    api({
      overview: () => overview(key('verified')),
      strategy: () => ({ ...strategy(copy), enabled }),
    });
    const { server } = await page();
    await waitFor(() => expect(toggle().getAttribute('aria-checked')).toBe('true'));
    await waitFor(() => expect(server.subscribed()).toContain(channels.practice));
    // Stopped in another tab: the copy stays on, but automatic trading is off.
    enabled = false;
    copy = { enabled: true, available: false, unavailableReason: 'automatic_off' };
    server.push(channels.practice, 'practice.automatic', { event: 'stopped', cancelled: 2 });
    const note = `Nothing is sent to the test network for now. ${AUTO_TESTNET_UNAVAILABLE_TEXT.automatic_off}`;
    await autoCard().findByText(note);
    // On, so it can still be switched off.
    expect(
      autoCard().getByRole('switch', { name: 'Also on the test network', description: note }),
    ).toHaveProperty('disabled', false);
  });

  it('labels automatic orders and their exit legs, links them to their setup, and shows each buy’s exit or why it has none (17.7)', async () => {
    const auto = { source: 'auto', setupId: SETUP_ID, decisionId: id(90) } as const;
    const exitOf = (status: 'open' | 'done', soldBy: 'stop' | 'target' | null = null) => ({
      listId: id(50),
      status,
      quantity: '0.000999',
      stopPrice: '57000.00',
      targetPrice: '63000.00',
      soldBy,
      venueError: null,
    });
    const stop = order(11, {
      ...auto,
      side: 'sell',
      type: 'stop_loss',
      role: 'exit_stop',
      limitPrice: null,
      stopPrice: '57000.00',
      orderListId: id(50),
    });
    const target = order(12, {
      ...auto,
      side: 'sell',
      type: 'limit_maker',
      role: 'exit_target',
      limitPrice: '63000.00',
      orderListId: id(50),
    });
    const manual = order(13);
    const waiting = order(14, { ...auto, setupId: null, decisionId: id(91) });
    const bought = order(10, { ...auto, status: 'filled', executedQuantity: '0.001', exit: exitOf('open') });
    const sold = order(9, {
      ...auto,
      status: 'filled',
      executedQuantity: '0.001',
      exit: exitOf('done', 'target'),
    });
    const stopped = order(8, { ...auto, status: 'filled', executedQuantity: '0.001', noExit: 'stopped' });
    const market = order(7, {
      ...auto,
      side: 'sell',
      type: 'market',
      role: 'exit_market',
      limitPrice: null,
      status: 'filled',
      executedQuantity: '0.000999',
    });
    const { find } = api({
      overview: () => overview(key('verified')),
      open: [stop, target, manual, waiting],
      all: [stop, target, manual, waiting, bought, sold, stopped, market],
      extra: {
        [`POST /api/v1/testnet/orders/${waiting.id}/cancel`]: { ...waiting, cancelRequested: true },
      },
    });
    await page();
    await screen.findByRole('table', { name: 'Open test-network orders' });
    const OPEN = 'Open test-network orders';

    // The exit's two halves: labelled by their part, the stop with its trigger price. Only stopping
    // automatic trading (or the kill switch) cancels them: no Cancel button.
    const stopRow = row(OPEN, stop);
    expect(stopRow.getByText('Exit: stop')).toBeTruthy();
    expect(stopRow.getByText('Automatic')).toBeTruthy();
    expect(stopRow.getByText('Stop 57,000')).toBeTruthy();
    expect(stopRow.getByRole('link', { name: 'Its setup' }).getAttribute('href')).toBe(`/setups/${SETUP_ID}`);
    expect(stopRow.queryByRole('button', { name: /^Cancel / })).toBeNull();
    expect(stopRow.getByText('Cancelled only by Stop automatic trading')).toBeTruthy();
    expect(
      stopRow.getByRole('button', { name: 'Check BTCUSDT automatic stop with the test network' }),
    ).toBeTruthy();
    const targetRow = row(OPEN, target);
    expect(targetRow.getByText('Exit: target')).toBeTruthy();
    expect(targetRow.getByText('63,000')).toBeTruthy();
    expect(targetRow.queryByRole('button', { name: /^Cancel / })).toBeNull();
    expect(
      screen.getByText(
        /Only stopping automatic trading, on the Practice balances tab, or an admin's kill switch/,
      ),
    ).toBeTruthy();
    // An automatic buy still waiting to fill: labelled, with no setup link when it has none; Check and
    // Cancel as a manual order.
    const waitingRow = row(OPEN, waiting);
    expect(waitingRow.getByText('Automatic')).toBeTruthy();
    expect(waitingRow.queryByRole('link', { name: 'Its setup' })).toBeNull();
    expect(
      waitingRow.getByRole('button', { name: 'Check BTCUSDT automatic buy with the test network' }),
    ).toBeTruthy();
    // A manual order is as before: no label, and it can be checked with the venue.
    const manualRow = row(OPEN, manual);
    expect(manualRow.getByText('Limit')).toBeTruthy();
    expect(manualRow.queryByText('Automatic')).toBeNull();
    expect(
      manualRow.getByRole('button', { name: 'Check BTCUSDT buy order with the test network' }),
    ).toBeTruthy();
    expect(manualRow.getByRole('button', { name: 'Cancel BTCUSDT buy order' })).toBeTruthy();

    const u = userEvent.setup();
    await u.click(waitingRow.getByRole('button', { name: 'Cancel BTCUSDT automatic buy' }));
    await waitFor(() => expect(find('POST', `/api/v1/testnet/orders/${waiting.id}/cancel`)).toHaveLength(1));

    // Each automatic buy's exit: open, which half sold, or why there is none.
    const HISTORY = 'Test-network orders';
    await waitFor(() => expect(row(HISTORY, bought).getByText('Automatic')).toBeTruthy());
    expect(row(HISTORY, bought).getByText('Exit: stop at 57,000, target at 63,000 (open)')).toBeTruthy();
    expect(
      row(HISTORY, sold).getByText('Exit: stop at 57,000, target at 63,000 (done: sold by the target)'),
    ).toBeTruthy();
    expect(row(HISTORY, stopped).getByText(TESTNET_NO_EXIT_TEXT.stopped)).toBeTruthy();
    expect(row(HISTORY, market).getByText('Exit: market sell')).toBeTruthy();
    expect(row(HISTORY, market).getByText('Market')).toBeTruthy();
    expect(row(HISTORY, manual).queryByText(/^Exit/)).toBeNull();
  });

  it('says why an automatic buy could not be switched on: a 422 with its reason', async () => {
    let calls = 0;
    api({
      overview: () => overview(key('verified')),
      strategy: () => {
        calls += 1;
        return calls === 1
          ? strategy()
          : strategy({ available: false, unavailableReason: 'test_network_off' });
      },
      extra: {
        'POST /api/v1/practice/automatic/testnet/on': problem(422, 'The test network is off.', {
          code: 'ORDER_REFUSED',
          reason: 'test_network_off',
        }),
      },
    });
    await page();
    await waitFor(() => expect(toggle().disabled).toBe(false));
    const u = userEvent.setup();
    await u.click(toggle());
    await u.click(autoCard().getByRole('button', { name: 'Switch on for the test network' }));
    const title = await autoCard().findByText(
      'Automatic trading on the test network could not be switched on',
    );
    expect(title.parentElement!.textContent).toContain(AUTO_TESTNET_UNAVAILABLE_TEXT.test_network_off);
    // Read again: the switch says why, too.
    await waitFor(() =>
      expect(
        autoCard().getByRole('switch', {
          name: 'Also on the test network',
          description: AUTO_TESTNET_UNAVAILABLE_TEXT.test_network_off,
        }),
      ).toHaveProperty('disabled', true),
    );
  });
});
