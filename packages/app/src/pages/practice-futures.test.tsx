import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_SKIP_TEXT,
  type AutoDecision,
  channels,
  DEFAULT_FUTURES_AUTO_RULES,
  DEFAULT_FUTURES_SETTINGS,
  FUTURES_LABEL,
  FUTURES_LIMITS,
  type FuturesAccountView,
  type FuturesPosition,
  PRACTICE_BANNER,
  type PracticeAccount,
  type PracticeFill,
  type PracticeOrder,
  type PracticeStrategy,
  REFUSAL_TEXT,
} from '@cip/contracts';
import { BTC_BINANCE, BTC_COINBASE, PAXG_BINANCE, ticker } from '../test/fixtures.js';
import { type ApiRequest, json, mockApi, renderApp, signedIn } from '../test/harness.js';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const T = Date.UTC(2026, 10, 26, 10, 0);
const SETUP_ID = '019a7400-0000-7000-8000-000000000001';
const id = (n: number) => `019a7600-0000-7000-8000-${String(n).padStart(12, '0')}`;
const FUTURES_ACCOUNT = id(950);

function futuresAccount(available = '10000', reserved = '0', resetEpoch = 0): PracticeAccount {
  return {
    id: FUTURES_ACCOUNT,
    venue: 'binance',
    kind: 'futures',
    startingBalances: { USDT: '10000' },
    resetEpoch,
    balances: [{ asset: 'USDT', available, reserved }],
  };
}

/** `GET /practice/futures/account`, with the default futures settings (0.02 %/0.05 %, 0.5 % maintenance). */
function view(extra: Partial<FuturesAccountView> = {}): FuturesAccountView {
  return {
    account: futuresAccount(),
    available: '10000',
    reserved: '0',
    marginInUse: '0',
    unrealisedPnl: '0',
    equity: '10000',
    settings: DEFAULT_FUTURES_SETTINGS,
    ...extra,
  };
}

/** A long of 0.5 BTC at 90, 2×: margin 22.5, liquidated at 90 × 0.5 ÷ 0.995. */
function position(n: number, extra: Partial<FuturesPosition> = {}): FuturesPosition {
  return {
    id: id(n),
    accountId: FUTURES_ACCOUNT,
    venue: 'binance',
    instrumentId: BTC_BINANCE.id,
    side: 'long',
    quantity: '0.5',
    entryPrice: '90',
    leverage: 2,
    margin: '22.5',
    liquidationPrice: '45.226130653266',
    status: 'open',
    realisedPnl: '0',
    fees: '0.0225',
    lastPrice: null,
    unrealisedPnl: null,
    openedAt: T + n,
    closedAt: null,
    ...extra,
  };
}

/** A futures order: an opening one carries its leverage, a closing one only reduces. */
function order(n: number, extra: Partial<PracticeOrder> = {}): PracticeOrder {
  return {
    id: id(n),
    clientOrderId: `c-${n}`,
    venue: 'binance',
    instrumentId: BTC_BINANCE.id,
    side: 'buy',
    type: 'limit',
    quantity: '0.5',
    limitPrice: '95',
    stopPrice: null,
    filledQuantity: '0',
    averagePrice: null,
    status: 'open',
    refusalReason: null,
    parentId: null,
    ocoGroup: null,
    source: 'manual',
    setupId: null,
    underlyingClosed: false,
    reduceOnly: false,
    leverage: 2,
    createdAt: T + n,
    updatedAt: T + n,
    ...extra,
  };
}

function fill(n: number, o: PracticeOrder, extra: Partial<PracticeFill> = {}): PracticeFill {
  return {
    id: id(500 + n),
    orderId: o.id,
    venue: o.venue,
    instrumentId: o.instrumentId,
    side: o.side,
    price: '100',
    quantity: o.quantity,
    fee: '0.025',
    feeAsset: 'USDT',
    liquidity: 'taker',
    flags: [],
    basis: {},
    filledAt: T + 10_000 + n,
    ...extra,
  };
}

const STRATEGY: PracticeStrategy = {
  kind: 'futures',
  enabled: false,
  rules: DEFAULT_FUTURES_AUTO_RULES,
  version: 0,
  pausedUntil: null,
  updatedAt: null,
  today: { orders: 0, result: '0', asset: 'USDT' },
  testnet: { enabled: false, available: false, unavailableReason: 'automatic_off' },
};

const decision = (n: number, extra: Partial<AutoDecision> = {}): AutoDecision => ({
  id: id(700 + n),
  setupId: id(800 + n),
  instrumentId: BTC_BINANCE.id,
  pattern: 'htf_order_block',
  outcome: 'skipped',
  reason: 'score',
  orderId: null,
  order: null,
  strategyVersion: 1,
  decidedAt: T + n,
  kind: 'futures',
  direction: 'long',
  testnet: null,
  ...extra,
});

function api(
  opts: {
    account?: FuturesAccountView | (() => FuturesAccountView);
    /** The open positions, or how they stand when read. */
    positions?: FuturesPosition[] | (() => FuturesPosition[]);
    closed?: FuturesPosition[];
    /** The open orders, or how they stand when read. */
    open?: PracticeOrder[] | (() => PracticeOrder[]);
    done?: PracticeOrder[];
    fills?: PracticeFill[];
    strategy?: PracticeStrategy;
    decisions?: AutoDecision[];
    extra?: Record<string, unknown>;
  } = {},
) {
  return mockApi({
    'GET /api/v1/instruments': [BTC_BINANCE, PAXG_BINANCE, BTC_COINBASE],
    'GET /api/v1/practice/futures/account': opts.account ?? view(),
    'GET /api/v1/practice/futures/positions': (r: ApiRequest) => ({
      items:
        r.url.searchParams.get('status') === 'open'
          ? typeof opts.positions === 'function'
            ? opts.positions()
            : (opts.positions ?? [])
          : (opts.closed ?? []),
      nextCursor: null,
    }),
    'GET /api/v1/practice/futures/orders': (r: ApiRequest) => ({
      items:
        r.url.searchParams.get('status') === 'open'
          ? typeof opts.open === 'function'
            ? opts.open()
            : (opts.open ?? [])
          : (opts.done ?? []),
      nextCursor: null,
    }),
    'GET /api/v1/practice/futures/fills': { items: opts.fills ?? [], nextCursor: null },
    'GET /api/v1/practice/automatic/futures': opts.strategy ?? STRATEGY,
    'GET /api/v1/practice/automatic/futures/decisions': { items: opts.decisions ?? [], nextCursor: null },
    ...opts.extra,
  });
}

async function futuresPage(path = '/practice/futures', quote = { bid: '99.99', ask: '100', last: '100' }) {
  const { session, server, user } = await signedIn();
  server.snapshots[channels.ticker(BTC_BINANCE.id)] = ticker(BTC_BINANCE.id, quote.last, {
    bid: quote.bid,
    ask: quote.ask,
  });
  renderApp(path, session, user);
  await screen.findByRole('heading', { name: 'Practice Trading' });
  // The pairs have loaded: the ticket is shown.
  await screen.findByRole('button', { name: 'Review order' });
  return { session, server, user };
}

const ticket = () => within(screen.getByRole('form', { name: 'Futures order' }));
/** The value next to a label in a list of facts (`<dt>`/`<dd>`). */
const factIn = (scope: HTMLElement, label: string) =>
  within(scope).getByText(label, { selector: 'dt' }).nextElementSibling!.textContent;
const estimate = (label: string) =>
  factIn(screen.getByRole('region', { name: 'Estimate, before slippage' }), label);
const account = (label: string) => factIn(screen.getByRole('region', { name: 'Binance' }), label);
const openOrders = () => within(screen.getByRole('table', { name: 'Open futures orders' }));
const positionRow = (p: FuturesPosition) =>
  within(document.querySelector<HTMLElement>(`tr[data-position="${p.id}"]`)!);
const card = () => within(screen.getByRole('region', { name: 'Automatic futures trading (simulated)' }));

describe('Futures (simulated) tab (Phase 18)', () => {
  it('carries the practice banner, the futures label and the simulation’s limits, and shows the account (18.8)', async () => {
    api({
      account: view({
        account: futuresAccount('9900', '50'),
        available: '9900',
        reserved: '50',
        marginInUse: '45',
        unrealisedPnl: '0',
        equity: '9995',
      }),
    });
    await futuresPage();
    expect(screen.getAllByText(PRACTICE_BANNER).length).toBeGreaterThan(0);
    expect(screen.getAllByText(FUTURES_LABEL).length).toBeGreaterThan(0);
    expect(screen.getAllByText(FUTURES_LIMITS).length).toBeGreaterThan(0);
    const tab = screen.getByRole('link', { name: 'Futures (simulated)' });
    expect(tab.getAttribute('aria-current')).toBe('page');
    expect(
      screen.getByRole('link', { name: 'Practice balances (simulated)' }).getAttribute('aria-current'),
    ).toBeNull();
    // Practice pairs quoted in USDT on Binance only: no Coinbase pair.
    const pairs = within(ticket().getByLabelText('Pair'));
    expect(pairs.getAllByRole('option').map((o) => o.textContent)).toEqual([
      BTC_BINANCE.displayName,
      PAXG_BINANCE.displayName,
    ]);
    await waitFor(() => expect(account('Equity (USDT)')).toBe('9,995'));
    expect(account('Available (USDT)')).toBe('9,900');
    expect(account('Margin in use (USDT)')).toBe('45');
    expect(account('Unrealised result (USDT)')).toBe('0');
    expect(account('Held by waiting orders (USDT)')).toBe('50');
    // 1× by default.
    expect(ticket().getByLabelText<HTMLInputElement>('1×').checked).toBe(true);
  });

  it('computes the quantity from margin × leverage ÷ price and shows the liquidation price', async () => {
    api();
    await futuresPage();
    const u = userEvent.setup();
    await u.click(ticket().getByLabelText('3×'));
    await u.type(ticket().getByLabelText('Margin (USDT)'), '50');
    // A long buys at the ask, 100: 50 × 3 ÷ 100 = 1.5 BTC, worth 150.
    await waitFor(() => expect(estimate('Quantity (BTC)')).toBe('1.5'));
    expect(estimate('Position value (USDT)')).toBe('150');
    expect(estimate('Margin (USDT)')).toBe('50');
    expect(estimate('Fee to open')).toBe('0.075 USDT (0.05 % taker)');
    // 100 × (1 − 1/3) ÷ (1 − 0.005) = 67.0017
    expect(estimate('Liquidation price')).toBe('67.00');

    // Rounded down to the pair's step: 10 × 3 ÷ 100.01 = 0.29997…
    await u.click(ticket().getByLabelText('Limit'));
    await u.type(ticket().getByLabelText('Limit price (USDT)'), '100.01');
    await u.clear(ticket().getByLabelText('Margin (USDT)'));
    await u.type(ticket().getByLabelText('Margin (USDT)'), '10');
    await waitFor(() => expect(estimate('Quantity (BTC)')).toBe('0.29997'));

    // A stop beyond the liquidation price is pointed out.
    await u.click(ticket().getByLabelText('5×'));
    await u.type(ticket().getByLabelText('Stop (USDT, optional)'), '70');
    expect(
      screen.getByText(/the position would be liquidated \(about 80\.41\) before its stop/),
    ).toBeTruthy();
  });

  it('confirms the side, leverage, margin, value, liquidation price and fees, then posts the order (18.1)', async () => {
    const placed = order(7, {
      side: 'sell',
      type: 'market',
      quantity: '2',
      limitPrice: null,
      status: 'new',
    });
    const { find } = api({
      extra: {
        'POST /api/v1/practice/futures/orders': (r: ApiRequest) =>
          json(201, { ...placed, clientOrderId: (r.body as { clientOrderId: string }).clientOrderId }),
      },
    });
    await futuresPage('/practice/futures', { bid: '100', ask: '100.01', last: '100' });
    const u = userEvent.setup();
    await u.click(ticket().getByLabelText('Short'));
    await u.click(ticket().getByLabelText('2×'));
    await u.type(ticket().getByLabelText('Margin (USDT)'), '100');
    // A short sells at the bid, 100: 100 × 2 ÷ 100 = 2 BTC.
    await waitFor(() => expect(estimate('Quantity (BTC)')).toBe('2'));
    await u.click(screen.getByRole('button', { name: 'Review order' }));

    const heading = screen.getByRole('heading', { name: 'Confirm your futures order' });
    expect(document.activeElement).toBe(heading);
    const confirm = heading.closest('section')!;
    expect(factIn(confirm, 'Side')).toBe('Short');
    expect(factIn(confirm, 'Leverage')).toBe('2×');
    expect(factIn(confirm, 'Margin, about (USDT)')).toBe('100');
    expect(factIn(confirm, 'Trade value, about (USDT)')).toBe('200');
    // 100 × (1 + 1/2) ÷ (1 + 0.005) = 149.2537
    expect(factIn(confirm, 'Liquidation price, about')).toBe('149.25');
    expect(factIn(confirm, 'Fee to open, about')).toBe('0.1 USDT (0.05 % taker)');
    expect(within(confirm).getByText(new RegExp(FUTURES_LABEL.replace(/[().]/g, '\\$&')))).toBeTruthy();
    expect(find('POST', '/api/v1/practice/futures/orders')).toHaveLength(0);

    // Escape goes back to the form, to its review button, and nothing was sent.
    await u.keyboard('{Escape}');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Review order' }));
    expect(find('POST', '/api/v1/practice/futures/orders')).toHaveLength(0);

    await u.click(screen.getByRole('button', { name: 'Review order' }));
    await u.click(screen.getByRole('button', { name: 'Place futures order' }));
    await screen.findByText('Futures order submitted');
    expect(find('POST', '/api/v1/practice/futures/orders')[0]!.body).toEqual({
      clientOrderId: expect.stringMatching(/^web-/) as string,
      instrumentId: BTC_BINANCE.id,
      side: 'short',
      type: 'market',
      quantity: '2',
      leverage: 2,
    });
    expect(openOrders().getByText('Submitted')).toBeTruthy();
    expect(openOrders().getByText('Short')).toBeTruthy();
  });

  it('works from the keyboard: the leverage control, the size and the confirmation (18.10)', async () => {
    const { find } = api({
      extra: {
        'POST /api/v1/practice/futures/orders': (r: ApiRequest) =>
          json(
            201,
            order(8, { clientOrderId: (r.body as { clientOrderId: string }).clientOrderId, status: 'new' }),
          ),
      },
    });
    await futuresPage();
    const u = userEvent.setup();
    ticket().getByLabelText('1×').focus();
    await u.keyboard('{ArrowRight}');
    expect(ticket().getByLabelText<HTMLInputElement>('2×').checked).toBe(true);
    // On to the size choice, then the margin; Enter reviews the order.
    await u.tab();
    expect(document.activeElement).toBe(ticket().getByLabelText('Margin'));
    await u.tab();
    expect(document.activeElement).toBe(ticket().getByLabelText('Margin (USDT)'));
    await u.keyboard('25');
    await waitFor(() => expect(estimate('Quantity (BTC)')).toBe('0.5'));
    await u.keyboard('{Enter}');
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Confirm your futures order' }));
    await u.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Place futures order' }));
    await u.keyboard('{Enter}');
    await screen.findByText('Futures order submitted');
    expect(find('POST', '/api/v1/practice/futures/orders')[0]!.body).toMatchObject({
      side: 'long',
      type: 'market',
      quantity: '0.5',
      leverage: 2,
    });
  });

  it('checks the ticket before anything is sent, and says why an order was refused', async () => {
    const { find } = api({
      extra: {
        'POST /api/v1/practice/futures/orders': json(422, {
          type: 'about:blank',
          title: 'Order refused',
          status: 422,
          code: 'ORDER_REFUSED',
          reason: 'side',
        }),
      },
    });
    await futuresPage();
    const u = userEvent.setup();
    await u.click(ticket().getByLabelText('Short'));
    await u.click(ticket().getByLabelText('Quantity'));
    await u.type(ticket().getByLabelText('Quantity (BTC)'), '0.000001');
    await u.type(ticket().getByLabelText('Stop (USDT, optional)'), '90');
    await u.click(screen.getByRole('button', { name: 'Review order' }));
    expect(screen.getByText('The quantity must be a whole number of steps of 0.00001.')).toBeTruthy();
    expect(screen.getByText('For a short, the stop must be above the entry price (99.99).')).toBeTruthy();
    expect(document.activeElement).toBe(ticket().getByLabelText('Quantity (BTC)'));
    expect(find('POST', '/api/v1/practice/futures/orders')).toHaveLength(0);

    await u.clear(ticket().getByLabelText('Quantity (BTC)'));
    await u.type(ticket().getByLabelText('Quantity (BTC)'), '0.1');
    await u.clear(ticket().getByLabelText('Stop (USDT, optional)'));
    await u.click(screen.getByRole('button', { name: 'Review order' }));
    await u.click(screen.getByRole('button', { name: 'Place futures order' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The futures order was refused');
    expect(alert.textContent).toContain(REFUSAL_TEXT.side);
  });

  it('fills in a short from a setup and sends it with the setup only once confirmed', async () => {
    const { find } = api({
      extra: {
        'POST /api/v1/practice/futures/orders': (r: ApiRequest) =>
          json(
            201,
            order(9, { clientOrderId: (r.body as { clientOrderId: string }).clientOrderId, status: 'new' }),
          ),
      },
    });
    await futuresPage(
      `/practice/futures?instrument=${BTC_BINANCE.id}&setup=${SETUP_ID}&side=short&quantity=0.25&limit=99.5&stop=104&target=95`,
    );
    expect(screen.getByText('Filled in from a setup')).toBeTruthy();
    expect(ticket().getByLabelText<HTMLInputElement>('Short').checked).toBe(true);
    expect(ticket().getByLabelText<HTMLInputElement>('Limit').checked).toBe(true);
    expect(ticket().getByLabelText<HTMLInputElement>('Quantity (BTC)').value).toBe('0.25');
    expect(find('POST', '/api/v1/practice/futures/orders')).toHaveLength(0);
    const u = userEvent.setup();
    await waitFor(() => expect(estimate('Margin (USDT)')).toBe('24.88'));
    await u.click(screen.getByRole('button', { name: 'Review order' }));
    expect(find('POST', '/api/v1/practice/futures/orders')).toHaveLength(0);
    await u.click(screen.getByRole('button', { name: 'Place futures order' }));
    await screen.findByText('Futures order submitted');
    expect(find('POST', '/api/v1/practice/futures/orders')[0]!.body).toEqual({
      clientOrderId: expect.stringMatching(/^web-/) as string,
      instrumentId: BTC_BINANCE.id,
      side: 'short',
      type: 'limit',
      quantity: '0.25',
      leverage: 1,
      limitPrice: '99.5',
      stop: '104',
      target: '95',
      setupId: SETUP_ID,
    });
  });

  it('values open positions at the live price, and closes one at market or in part with a limit', async () => {
    const p = position(1);
    const closing = (r: ApiRequest) =>
      json(
        201,
        order(20, {
          side: 'sell',
          type: (r.body as { type: 'market' | 'limit' }).type,
          limitPrice: (r.body as { limitPrice?: string }).limitPrice ?? null,
          quantity: (r.body as { quantity?: string }).quantity ?? '0.5',
          reduceOnly: true,
          leverage: null,
          status: 'new',
          clientOrderId: (r.body as { clientOrderId: string }).clientOrderId,
        }),
      );
    const { find } = api({
      positions: [p],
      account: view({ marginInUse: '22.5', available: '9977.45' }),
      extra: { [`POST /api/v1/practice/futures/positions/${p.id}/close`]: closing },
    });
    const { server } = await futuresPage();
    const row = await waitFor(() => positionRow(p));
    // (100 − 90) × 0.5 at the live price.
    await waitFor(() => expect(row.getByText('+5')).toBeTruthy());
    expect(row.getByText('Long')).toBeTruthy();
    expect(row.getByText('2×')).toBeTruthy();
    expect(row.getByText('90.00')).toBeTruthy();
    expect(row.getByText('100.00')).toBeTruthy();
    expect(row.getByText('45.23')).toBeTruthy();
    expect(row.getByText('22.5')).toBeTruthy();
    // The account's result and equity follow the live price too.
    await waitFor(() => expect(account('Unrealised result (USDT)')).toBe('+5'));
    expect(account('Equity (USDT)')).toBe('10,004.95');

    server.push(channels.ticker(BTC_BINANCE.id), 'ticker', ticker(BTC_BINANCE.id, '110'));
    await waitFor(() => expect(row.getByText('+10')).toBeTruthy());
    expect(row.getByText('110.00')).toBeTruthy();

    // Close: a confirmation first, then the whole position at market.
    const u = userEvent.setup();
    await u.click(row.getByRole('button', { name: 'Close the long BTC/USDT position' }));
    let panel = screen.getByRole('form', { name: 'Close the long BTC/USDT position' });
    expect(document.activeElement).toBe(within(panel).getByRole('heading'));
    expect(within(panel).getByText(/closing 0\.5 BTC realises about \+10 USDT/)).toBeTruthy();
    expect(find('POST', `/api/v1/practice/futures/positions/${p.id}/close`)).toHaveLength(0);
    // Escape keeps it open, back on the button.
    await u.keyboard('{Escape}');
    expect(screen.queryByRole('form', { name: 'Close the long BTC/USDT position' })).toBeNull();
    expect(document.activeElement).toBe(
      row.getByRole('button', { name: 'Close the long BTC/USDT position' }),
    );
    await u.keyboard('{Enter}');
    panel = screen.getByRole('form', { name: 'Close the long BTC/USDT position' });
    await u.click(within(panel).getByRole('button', { name: 'Close at market' }));
    await screen.findByText('Closing order submitted');
    expect(find('POST', `/api/v1/practice/futures/positions/${p.id}/close`)[0]!.body).toEqual({
      clientOrderId: expect.stringMatching(/^web-/) as string,
      type: 'market',
    });

    // Part of it, with a limit.
    await u.click(row.getByRole('button', { name: /^Part or limit/ }));
    panel = screen.getByRole('form', { name: 'Close the long BTC/USDT position' });
    await u.click(within(panel).getByRole('button', { name: 'Place closing order' }));
    expect(within(panel).getByText('Enter the quantity to close.')).toBeTruthy();
    await u.type(within(panel).getByLabelText('Quantity to close (BTC)'), '0.6');
    await u.type(within(panel).getByLabelText('Closing limit price (USDT)'), '105');
    await u.click(within(panel).getByRole('button', { name: 'Place closing order' }));
    expect(within(panel).getByText("At most the position's 0.5 BTC.")).toBeTruthy();
    await u.clear(within(panel).getByLabelText('Quantity to close (BTC)'));
    await u.type(within(panel).getByLabelText('Quantity to close (BTC)'), '0.2');
    await u.click(within(panel).getByRole('button', { name: 'Place closing order' }));
    await waitFor(() =>
      expect(find('POST', `/api/v1/practice/futures/positions/${p.id}/close`)).toHaveLength(2),
    );
    expect(find('POST', `/api/v1/practice/futures/positions/${p.id}/close`)[1]!.body).toEqual({
      clientOrderId: expect.stringMatching(/^web-/) as string,
      type: 'limit',
      quantity: '0.2',
      limitPrice: '105',
    });
  });

  it('cancels an open futures order, and resets the account only after confirming', async () => {
    const o = order(3);
    let current = view();
    const { find } = api({
      open: [o],
      account: () => current,
      extra: {
        [`POST /api/v1/practice/futures/orders/${o.id}/cancel`]: {
          ...o,
          status: 'cancelled',
          updatedAt: T + 99,
        },
        'POST /api/v1/practice/futures/account/reset': () => {
          current = view({ account: futuresAccount('10000', '0', 1) });
          return current;
        },
      },
    });
    await futuresPage();
    const u = userEvent.setup();
    await u.click(await screen.findByRole('button', { name: 'Cancel Long 0.5 BTC/USDT, 2×, limit 95.00' }));
    await waitFor(() => expect(screen.getByText('No open futures orders.')).toBeTruthy());
    expect(find('POST', `/api/v1/practice/futures/orders/${o.id}/cancel`)).toHaveLength(1);

    await u.click(screen.getByRole('button', { name: 'Reset Binance futures account' }));
    expect(find('POST', '/api/v1/practice/futures/account/reset')).toHaveLength(0);
    const confirm = within(screen.getByRole('group', { name: 'Reset Binance futures account' }));
    expect(
      confirm.getByText(
        /its open positions are closed at no cost, and its balance starts again at 10,000 USDT/,
      ),
    ).toBeTruthy();
    await u.click(confirm.getByRole('button', { name: 'Reset the futures account' }));
    await waitFor(() => expect(find('POST', '/api/v1/practice/futures/account/reset')).toHaveLength(1));
    expect(find('POST', '/api/v1/practice/futures/account/reset')[0]!.body).toEqual({ venue: 'binance' });
    await waitFor(() => expect(screen.getByText('Reset 1×')).toBeTruthy());
  });

  it('keeps positions, orders and the account current from the practice channel, futures messages only', async () => {
    let current = view();
    let open: FuturesPosition[] = [];
    api({ account: () => current, positions: () => open });
    const { server } = await futuresPage();
    await waitFor(() => expect(server.subscribed()).toContain(channels.practice));
    await waitFor(() => expect(screen.getByText('No open futures orders.')).toBeTruthy());

    // A spot order and a spot account stay on the spot tab.
    server.push(channels.practice, 'practice.order', { order: order(30, { leverage: null }) });
    server.push(channels.practice, 'practice.account', {
      account: { ...futuresAccount('1'), id: id(951), kind: 'spot' },
    });
    // A futures order: opening, at 3×.
    const opening = order(31, { leverage: 3, limitPrice: '99' });
    server.push(channels.practice, 'practice.order', { order: opening });
    await waitFor(() => expect(openOrders().getAllByRole('row')).toHaveLength(2));
    expect(openOrders().getByText('3×')).toBeTruthy();

    // It fills: announced, out of the open orders; the position and the account follow.
    const filled = {
      ...opening,
      status: 'filled' as const,
      filledQuantity: '0.5',
      averagePrice: '99',
      updatedAt: T + 60,
    };
    server.push(channels.practice, 'practice.fill', {
      fill: fill(1, filled, { price: '99' }),
      order: filled,
    });
    await waitFor(() => expect(screen.getByText('No open futures orders.')).toBeTruthy());
    expect(screen.getByText('Futures long filled: 0.5 BTC at 99.00. Simulated.')).toBeTruthy();
    const opened = position(2, {
      entryPrice: '99',
      leverage: 3,
      margin: '16.5',
      liquidationPrice: '66.331658291457',
    });
    open = [opened];
    server.push(channels.practice, 'practice.position', { position: opened });
    await waitFor(() => expect(positionRow(opened).getByText('3×')).toBeTruthy());
    current = view({ account: futuresAccount('9983.4675'), available: '9983.4675', marginInUse: '16.5' });
    server.push(channels.practice, 'practice.account', { account: futuresAccount('9983.4675') });
    await waitFor(() => expect(account('Available (USDT)')).toBe('9,983.47'));
    expect(account('Margin in use (USDT)')).toBe('16.5');

    // Liquidated: announced, and out of the open positions.
    open = [];
    server.push(channels.practice, 'practice.position', {
      position: { ...opened, status: 'liquidated', quantity: '0', margin: '0', closedAt: T + 99 },
    });
    await waitFor(() => expect(screen.getByText('No open futures positions.')).toBeTruthy());
    expect(
      screen.getByText('Your long on BTC/USDT was liquidated: it lost its margin and no more. Simulated.'),
    ).toBeTruthy();
  });

  it('reads its own account, positions and orders again after a reconnect: the snapshot covers spot only', async () => {
    let current = view();
    let positions: FuturesPosition[] = [];
    let orders: PracticeOrder[] = [];
    const { find } = api({ account: () => current, positions: () => positions, open: () => orders });
    const { server } = await futuresPage();
    await waitFor(() => expect(server.subscribed()).toContain(channels.practice));
    await waitFor(() => expect(screen.getByText('No open futures orders.')).toBeTruthy());
    const reads = find('GET', '/api/v1/practice/futures/account').length;

    // Away too long to replay: a position opened, an order was placed and the balance moved meanwhile.
    const opened = position(5);
    positions = [opened];
    orders = [order(6, { limitPrice: '80' })];
    current = view({ account: futuresAccount('9900'), available: '9900', marginInUse: '22.5' });
    server.resyncSnapshots[channels.practice] = { accounts: [], openOrders: [] };
    const socket = server.sockets.last;
    act(() => socket.drop());
    act(() => socket.open());
    await waitFor(() => expect(openOrders().getAllByRole('row')).toHaveLength(2));
    expect(openOrders().getByText('80.00')).toBeTruthy();
    await waitFor(() => expect(positionRow(opened).getByText('Long')).toBeTruthy());
    await waitFor(() => expect(account('Available (USDT)')).toBe('9,900'));
    expect(find('GET', '/api/v1/practice/futures/account').length).toBeGreaterThan(reads);
  });

  it('marks liquidated positions in the history, with each result, and says why orders were refused', async () => {
    api({
      closed: [
        position(4, {
          status: 'closed',
          quantity: '0',
          realisedPnl: '4.5',
          fees: '0.05',
          closedAt: T + 2000,
        }),
        position(3, {
          status: 'liquidated',
          quantity: '0',
          margin: '0',
          realisedPnl: '-23',
          fees: '0.05',
          closedAt: T + 1000,
        }),
      ],
      done: [order(40, { status: 'refused', refusalReason: 'leverage' })],
      fills: [
        fill(2, order(41, { side: 'sell', reduceOnly: true, leverage: null, source: 'liquidation' }), {
          flags: ['liquidation'],
        }),
      ],
    });
    await futuresPage();
    await screen.findByRole('table', { name: 'Closed and liquidated futures positions, simulated' });
    const liquidated = within(document.querySelector<HTMLElement>('tr[data-status="liquidated"]')!);
    expect(liquidated.getByText('Liquidated')).toBeTruthy();
    expect(liquidated.getByText('Lost its margin')).toBeTruthy();
    expect(liquidated.getByText('−23')).toBeTruthy();
    const closed = within(document.querySelector<HTMLElement>('tr[data-status="closed"]')!);
    expect(closed.getByText('Closed')).toBeTruthy();
    expect(closed.getByText('+4.5')).toBeTruthy();
    expect(closed.getByText('+4.45')).toBeTruthy();
    const done = within(await screen.findByRole('table', { name: 'Finished futures orders' }));
    expect(done.getByText(REFUSAL_TEXT.leverage)).toBeTruthy();
    expect(done.getByText('Refused')).toBeTruthy();
    const fills = within(await screen.findByRole('table', { name: 'Simulated futures fills' }));
    expect(fills.getByText('Liquidation')).toBeTruthy();
  });
});

describe('Automatic futures trading (Phase 18)', () => {
  it('starts from the recommended rules, long and short at 1×, and saves directions and leverage against its version (18.4)', async () => {
    let conflict = true;
    const { find } = api({
      extra: {
        'PUT /api/v1/practice/automatic/futures': (r: ApiRequest) =>
          conflict
            ? json(409, {
                type: 'about:blank',
                title: 'Conflict',
                status: 409,
                code: 'CONFLICT',
                detail: 'stale',
              })
            : { ...STRATEGY, version: 1, rules: (r.body as { rules: PracticeStrategy['rules'] }).rules },
      },
    });
    await futuresPage();
    const c = await waitFor(() => card());
    await waitFor(() => expect(c.getByLabelText<HTMLInputElement>('Long and short').checked).toBe(true));
    expect(c.getByText('Off')).toBeTruthy();
    expect(c.getByLabelText<HTMLInputElement>('1×').checked).toBe(true);
    expect(c.getByLabelText<HTMLInputElement>('Margin per trade (USDT)').value).toBe('10');
    expect(c.getByText(PRACTICE_BANNER)).toBeTruthy();
    expect(c.getByText(FUTURES_LABEL)).toBeTruthy();
    expect(c.getByText(/nothing reaches an exchange or the test network/)).toBeTruthy();

    const u = userEvent.setup();
    await u.click(c.getByLabelText('Short only'));
    await u.click(c.getByLabelText('3×'));
    const amount = c.getByLabelText('Margin per trade (USDT)');
    await u.clear(amount);
    await u.type(amount, '0.5');
    // Unsaved changes: it cannot be switched on with them.
    expect(c.getByRole<HTMLButtonElement>('switch', { name: 'Automatic futures trading' }).disabled).toBe(
      true,
    );
    await u.click(c.getByRole('button', { name: 'Save rules' }));
    expect(c.getByText('From 1 to 100,000.')).toBeTruthy();
    expect(find('PUT', '/api/v1/practice/automatic/futures')).toHaveLength(0);
    await u.clear(amount);
    await u.type(amount, '20');
    await u.click(c.getByRole('button', { name: 'Save rules' }));
    await waitFor(() => expect(c.getByText('Changed in another tab or device')).toBeTruthy());

    conflict = false;
    await u.click(c.getByRole('button', { name: 'Save rules' }));
    await waitFor(() => expect(screen.getByText('Automatic futures trading rules saved.')).toBeTruthy());
    expect(find('PUT', '/api/v1/practice/automatic/futures').at(-1)!.body).toEqual({
      version: 0,
      rules: { ...DEFAULT_FUTURES_AUTO_RULES, directions: ['short'], leverage: 3, amount: 20 },
    });
  });

  it('switches on only after the user confirms the saved rules', async () => {
    const { find } = api({
      extra: { 'POST /api/v1/practice/automatic/futures/on': { ...STRATEGY, enabled: true, version: 1 } },
    });
    await futuresPage();
    const c = await waitFor(() => card());
    const u = userEvent.setup();
    await u.click(await c.findByRole('switch', { name: 'Automatic futures trading' }));
    const confirm = within(c.getByRole('group', { name: 'Switch on automatic futures trading' }));
    expect(
      confirm.getByText(
        /It opens longs on confirmed bullish setups and shorts on confirmed bearish ones .* at 1× leverage, each with a margin of about 10 USDT/,
      ),
    ).toBeTruthy();
    expect(confirm.getByText(/It skips a trade whose stop lies beyond its liquidation price/)).toBeTruthy();
    expect(find('POST', '/api/v1/practice/automatic/futures/on')).toHaveLength(0);
    await u.click(confirm.getByRole('button', { name: 'Switch on' }));
    await waitFor(() => expect(c.getByText('On')).toBeTruthy());
    expect(find('POST', '/api/v1/practice/automatic/futures/on')[0]!.body).toEqual({ version: 0 });
    expect(screen.getByText('Automatic futures trading is on.')).toBeTruthy();
  });

  it('closes its positions at market and stops after confirming; open positions keep their stops and targets (18.6)', async () => {
    const p = position(1);
    const stop = order(50, {
      side: 'sell',
      type: 'stop',
      stopPrice: '80',
      limitPrice: null,
      reduceOnly: true,
      leverage: null,
      source: 'auto',
    });
    const entry = order(51, { instrumentId: PAXG_BINANCE.id, source: 'auto', leverage: 1 });
    const { find } = api({
      positions: [p],
      open: [stop, entry],
      strategy: { ...STRATEGY, enabled: true, version: 4 },
      extra: {
        'POST /api/v1/practice/automatic/futures/close-all': { ...STRATEGY, enabled: true, version: 4 },
        'POST /api/v1/practice/automatic/futures/stop': () =>
          json(202, { ...STRATEGY, enabled: false, version: 5 }),
      },
    });
    await futuresPage();
    const c = await waitFor(() => card());
    await waitFor(() => expect(c.getByText('On')).toBeTruthy());
    const u = userEvent.setup();

    await u.click(await c.findByRole('button', { name: 'Close all its positions' }));
    const close = within(c.getByRole('group', { name: 'Close all automatic futures positions' }));
    expect(close.getByText(/Positions you opened yourself stay open/)).toBeTruthy();
    expect(find('POST', '/api/v1/practice/automatic/futures/close-all')).toHaveLength(0);
    await u.click(close.getByRole('button', { name: 'Close them at market' }));
    await waitFor(() => expect(c.getByText('Closing its positions')).toBeTruthy());
    expect(find('POST', '/api/v1/practice/automatic/futures/close-all')).toHaveLength(1);

    await u.click(c.getByRole('button', { name: 'Stop and cancel its entries' }));
    const confirm = within(c.getByRole('group', { name: 'Stop automatic futures trading' }));
    expect(confirm.getByText(/its entry not yet filled is cancelled/)).toBeTruthy();
    expect(confirm.getByText(/Open positions keep their stops and targets/)).toBeTruthy();
    expect(find('POST', '/api/v1/practice/automatic/futures/stop')).toHaveLength(0);
    await u.click(confirm.getByRole('button', { name: 'Stop it' }));
    await waitFor(() => expect(c.getByText('Stopping')).toBeTruthy());
    expect(c.getByText(/Open positions keep their stops and targets/)).toBeTruthy();
    expect(find('POST', '/api/v1/practice/automatic/futures/stop')).toHaveLength(1);
    await waitFor(() => expect(c.getByText('Off')).toBeTruthy());
  });

  it('shows each decision with its direction and reason, and reads its state again on the channel', async () => {
    let calls = 0;
    api({
      extra: {
        'GET /api/v1/practice/automatic/futures': () => {
          calls += 1;
          return {
            ...STRATEGY,
            enabled: true,
            version: 2,
            today: { orders: calls > 1 ? 1 : 0, result: '-1.5', asset: 'USDT' },
          };
        },
      },
      decisions: [
        decision(4, { reason: 'direction', direction: 'short' }),
        decision(3, { reason: 'liquidation', direction: 'long' }),
        decision(2, { outcome: 'refused', reason: 'leverage', orderId: id(70) }),
        decision(1, {
          outcome: 'placed',
          reason: null,
          direction: 'short',
          orderId: id(71),
          order: { quantity: '0.5', limitPrice: '99', stop: '101', target: '95' },
        }),
      ],
    });
    const { server } = await futuresPage();
    const c = await waitFor(() => card());
    const log = within(
      await c.findByRole('table', { name: 'Automatic futures trading decisions, newest first' }),
    );
    expect(log.getByText(AUTO_SKIP_TEXT.direction)).toBeTruthy();
    expect(log.getByText(AUTO_SKIP_TEXT.liquidation)).toBeTruthy();
    expect(log.getByText(`The order checks refused it: ${REFUSAL_TEXT.leverage}`)).toBeTruthy();
    expect(log.getByText('Short 0.5 at 99, stop 101, target 95')).toBeTruthy();
    expect(log.getAllByText('Short')).toHaveLength(2);
    expect(log.getAllByText('Long')).toHaveLength(2);
    await waitFor(() => expect(c.getByText(/0 automatic entries placed/)).toBeTruthy());
    expect(c.getByText('−1.5 USDT')).toBeTruthy();

    await waitFor(() => expect(server.subscribed()).toContain(channels.practice));
    server.push(channels.practice, 'practice.automatic', {
      event: 'decision',
      decision: decision(9, {
        outcome: 'placed',
        reason: null,
        direction: 'short',
        orderId: id(72),
        order: { quantity: '1', limitPrice: '99', stop: '101', target: '95' },
      }),
    });
    await waitFor(() => expect(c.getByText(/1 automatic entry placed/)).toBeTruthy());
    expect(screen.getByText('Automatic futures short placed on BTC/USDT. Simulated.')).toBeTruthy();
    // Spot's messages are not the futures card's.
    server.push(channels.practice, 'practice.automatic', { event: 'stopped', cancelled: 2 });
    expect(screen.queryByText(/Automatic futures trading stopped/)).toBeNull();
    server.push(channels.practice, 'practice.automatic', { event: 'closed', kind: 'futures', closed: 2 });
    await waitFor(() =>
      expect(
        screen.getByText('Close all: 2 automatic positions are closing at market. Simulated.'),
      ).toBeTruthy(),
    );
  });
});
