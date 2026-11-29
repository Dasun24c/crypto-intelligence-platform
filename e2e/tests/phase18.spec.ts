/// <reference lib="dom" />
import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { Redis } from 'ioredis';
import { LIVE_ONLY, REPLAY_STACK } from '../support/stack.ts';
import { accessToken, adminAccessToken, ensureTestAdmin, signIn, userIdOf } from '../support/session.ts';
import { ANALYST } from '../support/users.ts';

/**
 * Phase 18 (simulated futures, ADR 029), criteria 18.1, 18.4, 18.6, 18.7, 18.8 and 18.10, against a
 * running stack. The test analyst opens and closes a long on the Futures tab, with the label, the
 * limits and the confirmation the requirements ask for. Its automatic futures trading turns a bearish
 * setup (appended to the stack's `an:events` in the analyzer's message shape) into a short, which the
 * stop control cancels. Practice balances only: nothing reaches an exchange.
 *
 * Only bearish setups are appended: automatic spot trading never acts on one, so the spec leaves
 * other accounts' spot trading alone. It runs only when no other account has automatic futures
 * trading on.
 */
const BANNER = 'Practice trading: simulated orders, no real money.';
const FUTURES_LABEL = 'Futures (simulated): leverage multiplies gains and losses.';
const FUTURES_LIMITS =
  'Simulated on Binance’s spot prices and order books: no funding payments, one maintenance margin rate, and the trade price stands in for the mark price.';
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:16379';
const RUN = Date.now().toString(36);

interface Instrument {
  id: string;
  venue: string;
  base: string;
  quote: string;
  displayName: string;
  priceTick: string;
}
interface Position {
  id: string;
  instrumentId: string;
  side: 'long' | 'short';
  status: string;
  leverage: number;
}
interface Strategy {
  kind: string;
  enabled: boolean;
  version: number;
  rules: Record<string, unknown>;
}
interface Decision {
  setupId: string;
  outcome: string;
  reason: string | null;
  orderId: string | null;
  kind: string;
  direction: string | null;
}

/** A price rounded down to the pair's price step, without floats drifting. */
function onTick(value: number, tick: string): string {
  const places = (tick.split('.')[1] ?? '').length;
  return (Math.floor(value / Number(tick) + 1e-9) * Number(tick)).toFixed(places);
}

/**
 * Accounts other than `ownUserId` whose automatic futures trading is on, from the audit log: each
 * account's latest futures switch. A bearish setup the spec appends would make any of them trade.
 */
async function othersTradingFutures(
  request: APIRequestContext,
  admin: Record<string, string>,
  ownUserId: string,
): Promise<string[]> {
  const latest = new Map<string, string>();
  let cursor: string | null = null;
  do {
    const query: string = `action=practice_auto.&limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const res = await request.get(`/api/v1/admin/audit?${query}`, { headers: admin });
    expect(res.status(), await res.text()).toBe(200);
    const page = (await res.json()) as {
      items: { actorUserId: string | null; action: string; details?: Record<string, unknown> }[];
      nextCursor: string | null;
    };
    for (const e of page.items)
      if (
        e.actorUserId &&
        e.details?.['kind'] === 'futures' &&
        ['practice_auto.switched_on', 'practice_auto.switched_off', 'practice_auto.stopped'].includes(
          e.action,
        ) &&
        !latest.has(e.actorUserId)
      )
        latest.set(e.actorUserId, e.action);
    cursor = page.nextCursor;
  } while (cursor);
  return [...latest]
    .filter(([id, action]) => id !== ownUserId && action === 'practice_auto.switched_on')
    .map(([id]) => id);
}

test.describe('Phase 18', () => {
  test.describe.configure({ mode: 'serial' });
  test.setTimeout(5 * 60_000);

  let api: APIRequestContext;
  let headers: Record<string, string>;

  test.beforeAll(async ({ playwright }, testInfo) => {
    api = await playwright.request.newContext({ baseURL: testInfo.project.use.baseURL });
    headers = await accessToken(api, ANALYST);
  });

  async function positions(status: 'open' | 'all' = 'open'): Promise<Position[]> {
    const res = await api.get(`/api/v1/practice/futures/positions?status=${status}&limit=100`, { headers });
    expect(res.ok(), await res.text()).toBe(true);
    return ((await res.json()) as { items: Position[] }).items;
  }

  test('the Futures tab carries the label and the limits, and a long opens at 2× and closes after a confirmation (18.1, 18.8, 18.10)', async ({
    page,
  }) => {
    // From a fresh period: no position and no waiting order on the futures account.
    const venue = REPLAY_STACK ? 'replay' : 'binance';
    const reset = await api.post('/api/v1/practice/futures/account/reset', { headers, data: { venue } });
    expect([200, 202], await reset.text()).toContain(reset.status());
    await expect.poll(async () => (await positions()).length, { timeout: 15_000 }).toBe(0);

    await signIn(page, ANALYST);
    await page.goto('/practice/futures');
    await expect(page.getByText(BANNER).first()).toBeVisible();
    await expect(page.getByText(FUTURES_LABEL).first()).toBeVisible();
    await expect(page.getByText(FUTURES_LIMITS).first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Futures (simulated)' })).toHaveAttribute(
      'aria-current',
      'page',
    );

    // A long at market, 2×, with 20 USDT of margin: the estimate shows the liquidation price.
    const ticket = page.getByRole('form', { name: 'Futures order' });
    await ticket.getByText('Long', { exact: true }).click();
    await ticket.getByText('Market', { exact: true }).click();
    await ticket.getByText('2×', { exact: true }).click();
    await ticket.getByText('Margin', { exact: true }).click();
    await ticket.getByLabel('Margin (USDT)').fill('20');
    await expect(ticket.getByText('Liquidation price', { exact: true })).toBeVisible();

    const axe = await new AxeBuilder({ page }).analyze();
    const serious = axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
    expect(serious.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)).toEqual([]);

    // The keyboard reaches the review button, and the confirmation says what will be placed.
    await page.locator('#f-review').focus();
    await page.keyboard.press('Enter');
    const review = page.getByRole('region', { name: 'Confirm your futures order' });
    await expect(review).toBeVisible();
    for (const fact of [
      'Long',
      '2×',
      'Margin, about (USDT)',
      'Trade value, about (USDT)',
      'Liquidation price, about',
      'Fee to open, about',
    ])
      await expect(review.getByText(fact, { exact: true }).first()).toBeVisible();
    await review.getByRole('button', { name: 'Place futures order' }).click();

    await expect.poll(async () => (await positions()).length, { timeout: 30_000 }).toBe(1);
    const [opened] = await positions();
    expect(opened).toMatchObject({ side: 'long', leverage: 2, status: 'open' });
    const table = page.getByRole('table', { name: 'Open futures positions, simulated' });
    await expect(table.getByRole('row')).toHaveCount(2, { timeout: 15_000 });

    // Closing is a manual order too: it asks once more.
    await table.getByRole('button', { name: /^Close the .* position$/ }).click();
    await page.getByRole('button', { name: 'Close at market' }).click();
    await expect.poll(async () => (await positions()).length, { timeout: 30_000 }).toBe(0);
    const history = await positions('all');
    expect(history.find((p) => p.id === opened!.id)?.status).toBe('closed');
  });

  test('spot stays as it was: no futures account or strategy on the spot routes (18.7)', async () => {
    const accounts = (await (await api.get('/api/v1/practice/account', { headers })).json()) as {
      accounts: { kind: string }[];
    };
    expect(accounts.accounts.length).toBeGreaterThan(0);
    expect(accounts.accounts.every((a) => a.kind === 'spot')).toBe(true);
    const spot = (await (await api.get('/api/v1/practice/automatic', { headers })).json()) as Strategy;
    expect(spot.kind).toBe('spot');
    expect(spot.rules).not.toHaveProperty('directions');
    // Spot rules can't carry a side or a leverage.
    const refused = await api.put('/api/v1/practice/automatic', {
      headers,
      data: { version: spot.version, rules: { ...spot.rules, leverage: 2 } },
    });
    expect(refused.status()).toBe(400);
  });

  test.describe('automatic futures trading', () => {
    test.skip(REPLAY_STACK, LIVE_ONLY);
    let redis: Redis;
    let btc: Instrument;
    let page: Page;
    let changing = false;

    async function strategy(): Promise<Strategy> {
      const res = await api.get('/api/v1/practice/automatic/futures', { headers });
      expect(res.ok(), await res.text()).toBe(true);
      return (await res.json()) as Strategy;
    }
    async function decisions(): Promise<Decision[]> {
      const res = await api.get('/api/v1/practice/automatic/futures/decisions?limit=50', { headers });
      expect(res.ok(), await res.text()).toBe(true);
      return ((await res.json()) as { items: Decision[] }).items;
    }

    test.beforeAll(async ({ browser }, testInfo) => {
      const baseURL = testInfo.project.use.baseURL;
      await ensureTestAdmin(browser, baseURL);
      const others = await othersTradingFutures(
        api,
        await adminAccessToken(api),
        await userIdOf(api, headers),
      );
      test.skip(
        others.length > 0,
        `automatic futures trading is on for ${others.length} other account(s): this spec's setups would trade for them`,
      );
      changing = true;
      redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 2 });
      const instruments = (await (await api.get('/api/v1/instruments', { headers })).json()) as Instrument[];
      btc = instruments.find((i) => i.venue === 'binance' && i.base === 'BTC' && i.quote === 'USDT')!;
      expect(btc, 'Binance BTC/USDT is enabled').toBeTruthy();
      page = await (await browser.newContext({ baseURL })).newPage();
    });

    test.afterAll(async () => {
      if (!changing) return;
      await api.post('/api/v1/practice/automatic/futures/stop', { headers });
      const st = await strategy();
      if (st.enabled) await api.post('/api/v1/practice/automatic/futures/off', { headers });
      redis.disconnect();
    });

    test('a bearish setup becomes an automatic short at the rules’ leverage, logged; the stop cancels its entry (18.4, 18.6)', async () => {
      const current = await strategy();
      expect(current.kind).toBe('futures');
      const saved = await api.put('/api/v1/practice/automatic/futures', {
        headers,
        data: {
          version: current.version,
          rules: {
            venue: 'binance',
            instrumentIds: [btc.id],
            patterns: [
              'double_liquidity_trap',
              'eq_near_poi',
              'htf_order_block',
              'sweep_outside_fill_inside',
            ],
            minScore: 70,
            minReward: 2,
            sizing: 'fixed',
            amount: 10,
            riskPct: 1,
            maxOpenTrades: 3,
            maxOrdersPerDay: 50,
            dailyLossPct: 3,
            directions: ['short'],
            leverage: 2,
          },
        },
      });
      expect(saved.status(), await saved.text()).toBe(200);
      const on = await api.post('/api/v1/practice/automatic/futures/on', {
        headers,
        data: { version: ((await saved.json()) as Strategy).version },
      });
      expect(on.status(), await on.text()).toBe(200);

      // A short at 1.5 times the price: its sell rests for the whole spec. Stop 2 % above, target 6 % below.
      const ticker = (await (await api.get(`/api/v1/market/${btc.id}/ticker`, { headers })).json()) as {
        bid: string;
      };
      const entry = Number(ticker.bid) * 1.5;
      const setupId = randomUUID();
      const now = Date.now();
      await redis.xadd(
        'an:events',
        '*',
        'type',
        'setup',
        'data',
        JSON.stringify({
          id: setupId,
          instrumentId: btc.id,
          runId: randomUUID(),
          pattern: 'htf_order_block',
          variant: null,
          direction: 'bearish',
          contextTf: '1h',
          setupTf: '15m',
          state: 'confirmed',
          resolution: null,
          displayLabel: 'Confirmed',
          levels: {
            entry: onTick(entry, btc.priceTick),
            invalidation: onTick(entry * 1.02, btc.priceTick),
            target1: onTick(entry * 0.94, btc.priceTick),
            target2: null,
            rr: 3,
          },
          score: 85,
          mandatoryPassed: true,
          qualityFlags: [],
          flags: [],
          createdAt: now - 3_600_000,
          updatedAt: now,
          resolvedAt: null,
          disclaimer: 'Educational analysis — not financial advice',
          transition: {
            from: 'triggered',
            to: 'confirmed',
            reason: `e2e ${RUN}`,
            candleTime: now - 900_000,
            decidedAt: now - 500,
            processedAt: now,
            late: false,
            evidence: {},
          },
        }),
      );
      await expect
        .poll(async () => (await decisions()).find((d) => d.setupId === setupId)?.outcome, {
          timeout: 30_000,
        })
        .toBe('placed');
      const decision = (await decisions()).find((d) => d.setupId === setupId)!;
      expect(decision).toMatchObject({ kind: 'futures', direction: 'short' });

      // The decision log on the Futures tab says it was a short.
      await signIn(page, ANALYST);
      await page.goto('/practice/futures');
      const log = page.getByRole('table', { name: 'Automatic futures trading decisions, newest first' });
      await expect(log.getByRole('row').filter({ hasText: /short/i }).first()).toBeVisible({
        timeout: 15_000,
      });

      // The stop cancels the unfilled entry (and its pending stop and target).
      const stopped = await api.post('/api/v1/practice/automatic/futures/stop', { headers });
      expect([200, 202]).toContain(stopped.status());
      await expect
        .poll(
          async () => {
            const res = await api.get(`/api/v1/practice/futures/orders?status=all&limit=50`, { headers });
            const items = ((await res.json()) as { items: { id: string; status: string }[] }).items;
            return items.find((o) => o.id === decision.orderId)?.status;
          },
          { timeout: 15_000 },
        )
        .toBe('cancelled');
    });
  });
});
