import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  channels,
  DEFAULT_TESTNET_LIMITS,
  PRACTICE_BANNER,
  TESTNET_BANNER,
  type TestnetAccount,
  type TestnetKey,
  type TestnetOrder,
  type TestnetOverview,
} from '@cip/contracts';
import { type ApiRequest, json, mockApi, renderApp, signedIn } from '../test/harness.js';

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
    ...extra,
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
  extra?: Record<string, unknown>;
}) {
  return mockApi({
    'GET /api/v1/instruments': [],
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
