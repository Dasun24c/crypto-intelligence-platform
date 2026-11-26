/// <reference lib="dom" />
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import AxeBuilder from '@axe-core/playwright';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { dbQuery, sqlLiteral } from '../support/db.ts';
import { accessToken, adminAccessToken, ensureTestAdmin, signIn, userIdOf } from '../support/session.ts';
import { ANALYST } from '../support/users.ts';

/**
 * Phase 15 (exchange test networks, ADR 027), criteria 15.1–15.9 on a running stack, signed in as the
 * test analyst (never your own accounts).
 *
 * - On a stack whose broker talks to the local stand-in of the test network (the replay stack in CI:
 *   compose.replay.yaml), the spec registers the analyst's public key with the stand-in itself, moves
 *   its market (`/sim/trade`), resets it and checks its own record of every order.
 * - On the live stack, the broker talks to Binance's Spot Test Network. The spec writes the test
 *   analyst's public key to e2e/.auth/testnet-public-key.pem; once you have registered it on
 *   testnet.binance.vision and put the API key it gave in e2e/.auth/testnet-api-key.txt, the spec
 *   trades on the test network with test funds. Without that file, the live parts are skipped,
 *   saying so. Nothing here talks to the venue directly: every order goes through the platform.
 */
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const SIM = process.env.TESTNET_SIM_URL ?? `http://127.0.0.1:${process.env.CIP_TESTNET_SIM_PORT ?? '18090'}`;
const API_KEY_FILE = `${ROOT}e2e/.auth/testnet-api-key.txt`;
const PUBLIC_KEY_FILE = `${ROOT}e2e/.auth/testnet-public-key.pem`;
const BANNER = 'Test network: test funds. Orders go to Binance’s test exchange; no real money.';
const PRACTICE_BANNER = 'Practice trading: simulated orders, no real money.';
const PAGE = '/practice/test-network';
const LIVE_STATUSES = ['new', 'sending', 'unknown', 'open', 'partially_filled'];

interface Order {
  id: string;
  clientOrderId: string;
  symbol: string;
  side: string;
  type: string;
  quantity: string;
  status: string;
  refusalReason: string | null;
  executedQuantity: string;
  cumulativeQuote: string;
  venueOrderId: string | null;
  check: {
    checkedAt: number;
    matches: boolean;
    note: string | null;
    venue: { status: string; executedQuantity: string } | null;
  } | null;
}
interface Pair {
  symbol: string;
  base: string;
  quote: string;
  tickSize: string;
  stepSize: string;
  minQty: string;
  minNotional: string;
}
interface Overview {
  venue: { state: string; standIn: boolean; site: string | null };
  key: { status: string; publicKey: string } | null;
  connection: { state: string; since: number | null; reconciledAt: number | null };
  killSwitch: { on: boolean };
  limits: { maxOrderValue: string; maxOpenOrders: number; dailyLossLimit: string };
}

test.describe.configure({ mode: 'serial' });

let headers: Record<string, string> = {};
let mode: 'stand-in' | 'live' | 'off' = 'off';
let apiKey: string | null = null;
const steps: string[] = [];

const json = async <T>(res: { status(): number; text(): Promise<string> }, ...ok: number[]): Promise<T> => {
  const text = await res.text();
  expect(ok.length ? ok : [200], text).toContain(res.status());
  return (text ? JSON.parse(text) : null) as T;
};

async function overview(request: APIRequestContext): Promise<Overview> {
  return json<Overview>(await request.get('/api/v1/testnet', { headers }));
}

async function order(request: APIRequestContext, id: string): Promise<Order> {
  return json<Order>(await request.get(`/api/v1/testnet/orders/${id}`, { headers }));
}

async function until(
  request: APIRequestContext,
  id: string,
  ok: (o: Order) => boolean,
  ms = 20_000,
): Promise<Order> {
  let last: Order | null = null;
  await expect
    .poll(
      async () => {
        last = await order(request, id);
        return ok(last);
      },
      { timeout: ms, intervals: [250, 500, 1000] },
    )
    .toBe(true);
  return last!;
}

/** Asks the platform to compare the order with the venue's own record; it must match (15.1). */
async function sameAsVenue(request: APIRequestContext, id: string, step: string): Promise<Order> {
  const asked = Date.now();
  await json<Order>(await request.post(`/api/v1/testnet/orders/${id}/check`, { headers }), 200, 202);
  // A fresh comparison: the venue answered after this request.
  const done = await until(request, id, (o) => (o.check?.checkedAt ?? 0) >= asked - 2_000);
  expect(done.check?.matches, `${step}: ${JSON.stringify(done.check)}`).toBe(true);
  steps.push(
    `${step}: platform ${done.status} ${done.executedQuantity} = venue ${done.check?.venue?.status} ${done.check?.venue?.executedQuantity}`,
  );
  return done;
}

async function place(
  request: APIRequestContext,
  o: {
    symbol?: string;
    side?: 'buy' | 'sell';
    type?: 'market' | 'limit';
    quantity: string;
    limitPrice?: string;
  },
  clientOrderId = `e2e-${randomUUID()}`,
  expected: number[] = [201],
): Promise<Order & { problem?: { reason?: string } }> {
  const res = await request.post('/api/v1/testnet/orders', {
    headers,
    data: {
      clientOrderId,
      symbol: o.symbol ?? 'BTCUSDT',
      side: o.side ?? 'buy',
      type: o.type ?? 'limit',
      quantity: o.quantity,
      ...(o.limitPrice ? { limitPrice: o.limitPrice } : {}),
    },
  });
  return json(res, ...expected);
}

async function sim<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${SIM}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    ...(body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  });
  expect(res.ok, `${path}: ${res.status}`).toBe(true);
  return (await res.json()) as T;
}

/** Cancels every open test-network order of the analyst, so each test starts with none. */
async function cancelAll(request: APIRequestContext): Promise<void> {
  const open = await json<{ items: Order[] }>(
    await request.get('/api/v1/testnet/orders?status=open&limit=1000', { headers }),
  );
  // An automatic exit's halves are left alone: only the stop button and the kill switch cancel them (Phase 17).
  const mine = open.items.filter((o) => !(o as Order & { orderListId?: string | null }).orderListId);
  for (const o of mine)
    await json(await request.post(`/api/v1/testnet/orders/${o.id}/cancel`, { headers }), 200, 202);
  for (const o of mine) await until(request, o.id, (x) => !LIVE_STATUSES.includes(x.status));
}

const floorTo = (value: number, step: string) => {
  const s = Number(step);
  const decimals = (step.split('.')[1] ?? '').replace(/0+$/, '').length;
  return (Math.floor(value / s + 1e-9) * s).toFixed(decimals);
};

async function testnetPage(page: Page) {
  await signIn(page, ANALYST);
  await page.goto(PAGE);
  await expect(page.getByRole('heading', { name: 'Your test-network key' })).toBeVisible();
}

test.beforeAll(async ({ request, browser, baseURL }) => {
  await ensureTestAdmin(browser, baseURL);
  headers = await accessToken(request, ANALYST);
  const o = await overview(request);
  mode = o.venue.state === 'off' ? 'off' : o.venue.standIn ? 'stand-in' : 'live';
  if (mode === 'off') return;
  // The analyst's key pair: made once, kept (a new one would need registering again).
  const key = await json<{ publicKey: string; status: string }>(
    await request.post('/api/v1/testnet/key', { headers, data: { replace: false } }),
    200,
    201,
  );
  if (mode === 'stand-in') {
    if (key.status !== 'verified')
      apiKey = (await sim<{ apiKey: string }>('/sim/keys', { publicKey: key.publicKey, canTrade: true }))
        .apiKey;
  } else {
    writeFileSync(PUBLIC_KEY_FILE, key.publicKey);
    apiKey = existsSync(API_KEY_FILE) ? readFileSync(API_KEY_FILE, 'utf8').trim() || null : null;
  }
});

test.afterAll(() => {
  if (steps.length) test.info().annotations.push({ type: 'steps', description: steps.join('\n') });
});

test('the test network: connect with a key made on the server; banner, labels, axe and keyboard (TRD-13, 15.3, 15.8)', async ({
  page,
  request,
}) => {
  test.skip(mode === 'off', 'the test network is switched off on this stack');
  const before = await overview(request);
  test.skip(
    mode === 'live' && before.key?.status !== 'verified' && !apiKey,
    `register the public key in ${PUBLIC_KEY_FILE} on testnet.binance.vision (Ed25519, allow TRADE) and put its API key in ${API_KEY_FILE}`,
  );
  await testnetPage(page);
  await expect(page.getByText(BANNER)).toBeVisible();
  await expect(page.getByText(PRACTICE_BANNER)).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Binance test network' })).toHaveAttribute(
    'aria-current',
    'page',
  );
  if (before.key?.status !== 'verified') {
    await expect(page.getByLabel('Your public key (Ed25519)')).toHaveValue(before.key!.publicKey);
    await expect(page.locator('body')).not.toContainText('PRIVATE KEY');
    await page.getByLabel('API key from the test network').fill(apiKey!);
    await page.getByRole('button', { name: 'Connect' }).click();
  }
  await expect(page.getByText(/Your key is registered on the test network/)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole('button', { name: 'Review order' })).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-testnet-price]')).toContainText(/bid [\d,.]+ · ask [\d,.]+/, {
    timeout: 30_000,
  });
  // The page never shows the API key again, nor a private key.
  if (apiKey) await expect(page.locator('body')).not.toContainText(apiKey);
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa']).analyze();
  const serious = axe.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
  expect(serious.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);

  // The confirmation, from the keyboard: Escape goes back and nothing was sent.
  await page.getByLabel('Limit').check();
  await page.getByLabel('Quantity (BTC)').fill('0.01');
  await page.getByLabel('Limit price (USDT)').fill('1000');
  await page.getByLabel('Limit price (USDT)').press('Enter');
  await expect(page.getByRole('heading', { name: 'Confirm your test-network order' })).toBeFocused();
  await expect(page.getByText('Binance Spot Test Network (test funds)')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('button', { name: 'Review order' })).toBeVisible();
});

test('an order’s whole life on the test network: placed, partly filled, filled, cancelled (15.1)', async ({
  page,
  request,
}) => {
  test.skip(mode === 'off', 'the test network is switched off on this stack');
  test.skip(
    mode === 'live' && (await overview(request)).key?.status !== 'verified',
    'no verified test-network key for the test analyst (see the first test)',
  );
  await cancelAll(request);
  const pairs = await json<Pair[]>(await request.get('/api/v1/testnet/pairs', { headers }));
  const btc = pairs.find((p) => p.symbol === 'BTCUSDT')!;
  const book = await json<{ bids: [string, string][]; asks: [string, string][] }>(
    await request.get('/api/v1/testnet/book/BTCUSDT', { headers }),
  );
  const bid = Number(book.bids[0]![0]);
  const ask = Number(book.asks[0]![0]);
  const limits = (await overview(request)).limits;
  // On the stand-in, a price inside the spread, so the buy rests as the best bid for its traders to
  // sell into; on the test network, 3 % below the best bid, so other people's orders leave it open.
  // A size under the order limit.
  const price =
    mode === 'stand-in'
      ? floorTo(Math.min(ask - Number(btc.tickSize), bid + Number(btc.tickSize)), btc.tickSize)
      : floorTo(bid * 0.97, btc.tickSize);
  const quantity = floorTo(
    Math.min(0.001, (Number(limits.maxOrderValue) * 0.8) / Number(price)),
    btc.stepSize,
  );
  expect(Number(quantity) * Number(price)).toBeGreaterThanOrEqual(Number(btc.minNotional));

  // Placed from the page: ticket, confirmation, send.
  await testnetPage(page);
  await page.getByLabel('Limit').check();
  await page.getByLabel('Quantity (BTC)').fill(quantity);
  await page.getByLabel('Limit price (USDT)').fill(price);
  await page.getByRole('button', { name: 'Review order' }).click();
  await page.getByRole('button', { name: 'Send to the test network' }).click();
  await expect(page.getByText('Order sent to the test network', { exact: true })).toBeVisible();
  const placed = (
    await json<{ items: Order[] }>(
      await request.get('/api/v1/testnet/orders?status=open&limit=10', { headers }),
    )
  ).items[0]!;
  await until(request, placed.id, (o) => o.status === 'open');
  await sameAsVenue(request, placed.id, 'placed');
  await expect(page.getByRole('table', { name: 'Open test-network orders' })).toContainText(
    'Open on the test network',
  );

  if (mode === 'stand-in') {
    // Partly filled, then filled: the stand-in's own traders sell into the resting buy.
    const half = floorTo(Number(quantity) / 2, btc.stepSize);
    const rest = floorTo(Number(quantity) - Number(half), btc.stepSize);
    await sim('/sim/trade', { symbol: 'BTCUSDT', side: 'SELL', quantity: half, price });
    const partly = await until(request, placed.id, (o) => o.status === 'partially_filled');
    await sameAsVenue(request, placed.id, 'partly filled');
    expect(Number(partly.executedQuantity)).toBe(Number(half));
    await sim('/sim/trade', { symbol: 'BTCUSDT', side: 'SELL', quantity: rest, price });
    await until(request, placed.id, (o) => o.status === 'filled');
    await sameAsVenue(request, placed.id, 'filled');
  } else {
    // On the test network, other people's orders are the market. Partly filled: a buy at the best ask
    // for a little more than that price level holds takes the level at once and rests the rest (on
    // the first pair whose best level fits under the order limit). Filled: a small market buy.
    const target = Number(limits.maxOrderValue) * 0.8;
    let partlyId: string | null = null;
    for (const p of pairs) {
      const b = await json<{ asks: [string, string][] }>(
        await request.get(`/api/v1/testnet/book/${p.symbol}`, { headers }),
      );
      const [levelPrice, levelQty] = b.asks[0] ?? ['0', '0'];
      const qty = floorTo(Number(levelQty) + Number(p.stepSize) * 3, p.stepSize);
      const value = Number(qty) * Number(levelPrice);
      if (!(Number(levelPrice) > 0) || value > target || value < Number(p.minNotional)) continue;
      const o = await place(request, { symbol: p.symbol, quantity: qty, limitPrice: levelPrice });
      const after = await until(request, o.id, (x) => !['new', 'sending'].includes(x.status));
      steps.push(`partly filled try on ${p.symbol}: ${qty} at ${levelPrice} → ${after.status}`);
      await sameAsVenue(request, o.id, `partly filled (${after.status}, ${after.executedQuantity})`);
      if (after.status === 'partially_filled') {
        partlyId = o.id;
        break;
      }
      if (LIVE_STATUSES.includes(after.status)) {
        await json(await request.post(`/api/v1/testnet/orders/${o.id}/cancel`, { headers }), 200, 202);
        await until(request, o.id, (x) => !LIVE_STATUSES.includes(x.status));
      }
    }
    test.info().annotations.push({
      type: 'partly filled',
      description: partlyId
        ? 'shown on the test network'
        : 'no best ask on the test network fitted under the order limit at this moment',
    });
    if (partlyId) {
      await json(await request.post(`/api/v1/testnet/orders/${partlyId}/cancel`, { headers }), 200, 202);
      const rest = await until(request, partlyId, (x) => x.status === 'cancelled');
      await sameAsVenue(request, partlyId, `the rest cancelled (${rest.executedQuantity} filled)`);
    }
    const marketQty = floorTo(
      Math.max(Number(btc.minQty), (Number(btc.minNotional) * 1.5) / ask),
      btc.stepSize,
    );
    const bought = await place(request, { type: 'market', quantity: marketQty });
    const filled = await until(request, bought.id, (o) => !LIVE_STATUSES.includes(o.status), 30_000);
    await sameAsVenue(request, bought.id, `market buy ${filled.status}`);
    expect(filled.status).toBe('filled');
  }

  // Cancelled: a buy far below the market, cancelled from the page.
  const low = floorTo(Number(price) * 0.97, btc.tickSize);
  const lowQty = floorTo(Math.min(0.001, (Number(limits.maxOrderValue) * 0.8) / Number(low)), btc.stepSize);
  const resting = await place(request, { quantity: lowQty, limitPrice: low });
  await until(request, resting.id, (o) => o.status === 'open');
  await page.reload();
  const row = page
    .getByRole('table', { name: 'Open test-network orders' })
    .locator(`tr[data-order-id="${resting.id}"]`);
  await row.getByRole('button', { name: /^Cancel / }).click();
  const cancelled = await until(request, resting.id, (o) => o.status === 'cancelled');
  await sameAsVenue(request, resting.id, 'cancelled');
  expect(cancelled.executedQuantity).toBe('0');
  // Every step is in the audit log, and the chain still verifies (15.7).
  const audit = dbQuery<{ action: string }>(
    `SELECT action FROM app.audit_log WHERE target_id = ${sqlLiteral(placed.id)}::text ORDER BY chain_seq`,
  ).map((r) => r.action);
  expect(audit).toEqual(
    expect.arrayContaining([
      'testnet_order.requested',
      'testnet_order.sent',
      'testnet_order.response',
      'testnet_order.state',
      'testnet_order.checked',
    ]),
  );
  const admin = await adminAccessToken(request);
  const verify = await json<{ ok: boolean }>(
    await request.get('/api/v1/admin/audit/verify', { headers: admin }),
  );
  expect(verify.ok).toBe(true);
});

test('a retried submission makes no second order, and a broker restart is reconciled within 10 s (15.2)', async ({
  request,
}) => {
  test.skip(mode === 'off', 'the test network is switched off on this stack');
  test.skip(
    mode === 'live' && (await overview(request)).key?.status !== 'verified',
    'no verified test-network key for the test analyst',
  );
  test.setTimeout(180_000);
  await cancelAll(request);
  const pairs = await json<Pair[]>(await request.get('/api/v1/testnet/pairs', { headers }));
  const btc = pairs.find((p) => p.symbol === 'BTCUSDT')!;
  const book = await json<{ bids: [string, string][]; asks: [string, string][] }>(
    await request.get('/api/v1/testnet/book/BTCUSDT', { headers }),
  );
  const bid = Number(book.bids[0]![0]);
  const ask = Number(book.asks[0]![0]);
  // On the stand-in the buy rests as the best bid, so the stand-in's seller reaches it while the
  // broker is down; on the test network, 3 % below the best bid, so it stays open.
  const low =
    mode === 'stand-in'
      ? floorTo(Math.min(ask - Number(btc.tickSize), bid + Number(btc.tickSize)), btc.tickSize)
      : floorTo(bid * 0.97, btc.tickSize);
  const qty = floorTo(Math.min(0.001, 80 / Number(low)), btc.stepSize);
  const key = `e2e-${randomUUID()}`;
  const [a, b] = await Promise.all([
    place(request, { quantity: qty, limitPrice: low }, key, [200, 201]),
    place(request, { quantity: qty, limitPrice: low }, key, [200, 201]),
  ]);
  expect(a.id).toBe(b.id);
  await until(request, a.id, (o) => o.status === 'open');
  await sameAsVenue(request, a.id, 'retried submission');
  if (mode === 'stand-in') expect((await sim<unknown[]>(`/sim/orders?clientOrderId=${a.id}`)).length).toBe(1);

  // The broker restarts while the order rests; on the stand-in, the order fills meanwhile.
  const before = await overview(request);
  execFileSync('docker', ['compose', 'stop', 'broker'], { cwd: ROOT, timeout: 120_000 });
  if (mode === 'stand-in')
    await sim('/sim/trade', { symbol: 'BTCUSDT', side: 'SELL', quantity: qty, price: low });
  execFileSync('docker', ['compose', 'start', 'broker'], { cwd: ROOT, timeout: 120_000 });
  let after = before;
  await expect
    .poll(
      async () => {
        after = await overview(request);
        return (
          after.connection.state === 'connected' &&
          (after.connection.since ?? 0) > (before.connection.since ?? 0) &&
          (after.connection.reconciledAt ?? 0) >= (after.connection.since ?? 0)
        );
      },
      { timeout: 120_000, intervals: [1000, 2000] },
    )
    .toBe(true);
  const ms = after.connection.reconciledAt! - after.connection.since!;
  steps.push(`broker restart: reconciled ${ms} ms after reconnecting`);
  expect(ms).toBeLessThanOrEqual(10_000);
  const settled = await until(
    request,
    a.id,
    (o) => (mode === 'stand-in' ? o.status === 'filled' : o.status === 'open'),
    30_000,
  );
  await sameAsVenue(request, a.id, `after the restart (${settled.status})`);
  await cancelAll(request);
});

test('an order over a limit is refused before it leaves; the kill switch cancels and blocks within 5 s (15.5)', async ({
  request,
}) => {
  test.skip(mode === 'off', 'the test network is switched off on this stack');
  test.skip(
    mode === 'live' && (await overview(request)).key?.status !== 'verified',
    'no verified test-network key for the test analyst',
  );
  const o = await overview(request);
  const pairs = await json<Pair[]>(await request.get('/api/v1/testnet/pairs', { headers }));
  const btc = pairs.find((p) => p.symbol === 'BTCUSDT')!;
  const book = await json<{ bids: [string, string][] }>(
    await request.get('/api/v1/testnet/book/BTCUSDT', { headers }),
  );
  const low = floorTo(Number(book.bids[0]![0]) * 0.97, btc.tickSize);
  const over = floorTo((Number(o.limits.maxOrderValue) * 1.5) / Number(low), btc.stepSize);
  const refused = await place(request, { quantity: over, limitPrice: low }, undefined, [422]);
  expect((refused as unknown as { reason: string }).reason).toBe('over_order_value');

  // The kill switch is everyone's: on the live stack it runs only while no other user has an open
  // test-network order (it would cancel theirs).
  const me = await userIdOf(request, headers);
  const others = dbQuery<{ n: number }>(
    `SELECT count(*)::int AS n FROM trading.testnet_orders WHERE user_id <> ${sqlLiteral(me)} AND status IN ('new','sending','unknown','open','partially_filled')`,
  )[0]!.n;
  test.skip(
    mode === 'live' && others > 0,
    `${others} open test-network orders of other users: the kill switch would cancel them`,
  );
  await cancelAll(request);
  const qty = floorTo(Math.min(0.001, 80 / Number(low)), btc.stepSize);
  const ids = [
    (await place(request, { quantity: qty, limitPrice: low })).id,
    (
      await place(request, {
        quantity: qty,
        limitPrice: floorTo(Number(low) - Number(btc.tickSize), btc.tickSize),
      })
    ).id,
  ];
  for (const id of ids) await until(request, id, (x) => x.status === 'open');
  const admin = await adminAccessToken(request);
  const switchedAt = Date.now();
  try {
    await json(
      await request.post('/api/v1/admin/testnet/kill-switch', { headers: admin, data: { on: true } }),
    );
    for (const id of ids) await until(request, id, (x) => x.status === 'cancelled', 5_000);
    const took = Date.now() - switchedAt;
    steps.push(`kill switch: ${ids.length} open orders cancelled in ${took} ms`);
    expect(took).toBeLessThanOrEqual(5_000);
    for (const id of ids) await sameAsVenue(request, id, 'cancelled by the kill switch');
    const blocked = await place(request, { quantity: qty, limitPrice: low }, undefined, [422]);
    expect((blocked as unknown as { reason: string }).reason).toBe('kill_switch');
  } finally {
    await json(
      await request.post('/api/v1/admin/testnet/kill-switch', { headers: admin, data: { on: false } }),
    );
  }
});

test('a burst of orders stays within the venue’s limits (15.6, stand-in only)', async ({ request }) => {
  test.skip(
    mode !== 'stand-in',
    'a burst is sent only to the local stand-in, never to the test network itself',
  );
  await cancelAll(request);
  const before = (await sim<unknown[]>('/sim/violations')).length;
  const pairs = await json<Pair[]>(await request.get('/api/v1/testnet/pairs', { headers }));
  const btc = pairs.find((p) => p.symbol === 'BTCUSDT')!;
  const ids: string[] = [];
  for (let i = 0; i < 20; i++) {
    // The api takes 5 orders a second per user; the broker spaces what it sends to the venue.
    if (i && i % 5 === 0) await new Promise((r) => setTimeout(r, 1_100));
    const quantity = floorTo(Math.max(Number(btc.minQty), 0.0001), btc.stepSize);
    ids.push((await place(request, { side: i % 2 ? 'sell' : 'buy', type: 'market', quantity })).id);
  }
  for (const id of ids) await until(request, id, (o) => !LIVE_STATUSES.includes(o.status), 60_000);
  expect((await sim<unknown[]>('/sim/violations')).length).toBe(before);
});

test('a reset of the test network marks the lost orders and tells the user (15.9, stand-in only)', async ({
  page,
  request,
}) => {
  test.skip(mode !== 'stand-in', 'only the local stand-in can be reset on demand');
  await cancelAll(request);
  const pairs = await json<Pair[]>(await request.get('/api/v1/testnet/pairs', { headers }));
  const btc = pairs.find((p) => p.symbol === 'BTCUSDT')!;
  const resting = await place(request, { quantity: floorTo(0.001, btc.stepSize), limitPrice: '40000' });
  await until(request, resting.id, (o) => o.status === 'open');
  await testnetPage(page);
  await sim('/sim/reset', {});
  const lost = await until(request, resting.id, (o) => o.status === 'reset', 30_000);
  expect(lost.status).toBe('reset');
  await expect(page.getByText('The test network was reset', { exact: true })).toBeVisible({
    timeout: 20_000,
  });
  // And said aloud, for screen readers.
  await expect(
    page.getByRole('status').filter({ hasText: 'The test network was reset: 1 open order was lost.' }),
  ).toHaveCount(1);
  // The stand-in kept the key: the analyst is connected again.
  await expect
    .poll(async () => (await overview(request)).connection.state, { timeout: 20_000 })
    .toBe('connected');
});

test('no key in the services’ logs (15.3)', async ({ request }) => {
  test.skip(mode === 'off', 'the test network is switched off on this stack');
  const o = await overview(request);
  test.skip(!apiKey && o.key?.status !== 'verified', 'no key was entered in this run');
  const logs = execFileSync('docker', ['compose', 'logs', '--no-color', '--since', '2h', 'api', 'broker'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 256 * 1024 * 1024,
  });
  expect(logs.length).toBeGreaterThan(0);
  if (apiKey) expect(logs).not.toContain(apiKey);
  expect(logs).not.toMatch(/PRIVATE KEY/);
  expect(logs).not.toMatch(/signature=[A-Za-z0-9%]/);
});
