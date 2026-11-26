/// <reference lib="dom" />
import { randomUUID } from 'node:crypto';
import AxeBuilder from '@axe-core/playwright';
import { type APIRequestContext, expect, type Page, test } from '@playwright/test';
import { Redis } from 'ioredis';
import { dbExec, dbQuery, sqlLiteral, sqlWord } from '../support/db.ts';
import { accessToken, ensureTestAdmin, signIn, userIdOf } from '../support/session.ts';
import { ANALYST } from '../support/users.ts';

/**
 * Phase 17 (automatic trading on the test network, ADR 028), criteria 17.1–17.4, 17.6, 17.7 and 17.10
 * on a running stack, signed in as the test analyst (never your own accounts).
 *
 * - On a stack whose broker talks to the local stand-in of the test network (the replay stack: its
 *   Binance pairs have no market data, so the practice trader cannot decide on them), the spec stores
 *   the decision the practice trader would make for the test analyst, as the broker does in one
 *   transaction: the practice buy with its stop and target, and the decision marked `pending`. Then
 *   it asks the platform to reconcile. Everything after that is the stack's own: the desk's checks,
 *   the buy on the stand-in, its exit held by the stand-in, the page, the decision log and the
 *   alerts. The hand-off from a live decision is covered by the broker's integration test.
 * - On the live stack, the copy needs the test analyst's test-network API key and no other account
 *   trading automatically; until then, only the switch is checked (shown off, with the reason).
 */
const SIM = process.env.TESTNET_SIM_URL ?? `http://127.0.0.1:${process.env.CIP_TESTNET_SIM_PORT ?? '18090'}`;
const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:16379';
const PAGE = '/practice/test-network';
const BANNER = 'Test network: test funds. Orders go to Binance’s test exchange; no real money.';
const RUN = Date.now().toString(36);
const LIVE_WHY =
  'on the live stack the copy needs the test analyst’s test-network API key and no other account trading automatically (carried forward, as 15.1’s live run)';

interface Overview {
  venue: { state: string; standIn: boolean };
  key: { status: string; publicKey: string } | null;
}
interface Strategy {
  enabled: boolean;
  version: number;
  testnet: { enabled: boolean; available: boolean; unavailableReason: string | null };
}
interface Decision {
  id: string;
  testnet: {
    state: string;
    reason: string | null;
    orderId: string | null;
    priceGapPct: string | null;
  } | null;
}
interface TestnetOrder {
  id: string;
  status: string;
  source: string;
  role: string;
  executedQuantity: string;
  exit: { status: string; soldBy: string | null } | null;
  noExit: string | null;
}

test.describe.configure({ mode: 'serial' });

let headers: Record<string, string> = {};
let mode: 'stand-in' | 'live' | 'off' = 'off';
let userId = '';
let btcId = '';
let accountId = '';
let strategyId = '';
let version = 0;
let ruleId: string | null = null;
let redis: Redis | null = null;

const json = async <T>(res: { status(): number; text(): Promise<string> }, ...ok: number[]): Promise<T> => {
  const text = await res.text();
  expect(ok.length ? ok : [200], text).toContain(res.status());
  return (text ? JSON.parse(text) : null) as T;
};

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

const overview = (request: APIRequestContext) =>
  request.get('/api/v1/testnet', { headers }).then((r) => json<Overview>(r));
const strategy = (request: APIRequestContext) =>
  request.get('/api/v1/practice/automatic', { headers }).then((r) => json<Strategy>(r));
const testnetOrder = (request: APIRequestContext, id: string) =>
  request.get(`/api/v1/testnet/orders/${id}`, { headers }).then((r) => json<TestnetOrder>(r));
async function decisionOf(request: APIRequestContext, id: string): Promise<Decision | undefined> {
  const page = await json<{ items: Decision[] }>(
    await request.get('/api/v1/practice/automatic/decisions?limit=100', { headers }),
  );
  return page.items.find((d) => d.id === id);
}

/**
 * What the practice trader leaves for a placed buy (ADR 028's hand-off), for the test analyst: the
 * practice buy with its stop and target (stored as already ended, so the practice engine never
 * takes them up), and the decision, `pending`, with the live market's best ask it was decided on.
 */
function storeDecision(l: { entry: string; stop: string; target: string; live?: string; quantity?: string }) {
  const setupId = randomUUID();
  const buyId = randomUUID();
  const decisionId = randomUUID();
  const q = sqlWord(l.quantity ?? '0.001');
  const order = (
    id: string,
    o: {
      suffix: string;
      side: string;
      type: string;
      limit: string | null;
      stop: string | null;
      parent: string | null;
    },
  ) =>
    `INSERT INTO trading.orders (id, account_id, instrument_id, client_order_id, side, type, quantity, limit_price, stop_price, parent_id, status, source, reset_epoch, setup_id)
     VALUES (${sqlLiteral(id)}, ${sqlLiteral(accountId)}, ${sqlLiteral(btcId)}, ${sqlWord(`auto:${setupId}${o.suffix}`)}, ${sqlWord(o.side)}, ${sqlWord(o.type)}, ${q},
             ${o.limit ? sqlWord(o.limit) : 'NULL'}, ${o.stop ? sqlWord(o.stop) : 'NULL'}, ${o.parent ? sqlLiteral(o.parent) : 'NULL'}, 'cancelled', 'auto', 0, ${sqlLiteral(setupId)})`;
  dbExec([
    order(buyId, { suffix: '', side: 'buy', type: 'limit', limit: l.entry, stop: null, parent: null }),
    order(randomUUID(), {
      suffix: ':stop',
      side: 'sell',
      type: 'stop',
      limit: null,
      stop: l.stop,
      parent: buyId,
    }),
    order(randomUUID(), {
      suffix: ':target',
      side: 'sell',
      type: 'target',
      limit: l.target,
      stop: null,
      parent: buyId,
    }),
    `INSERT INTO trading.auto_decisions (id, strategy_id, user_id, setup_id, run_id, instrument_id, pattern, outcome, reason, order_id, strategy_version, decided_at, testnet_state, testnet_live_price)
     VALUES (${sqlLiteral(decisionId)}, ${sqlLiteral(strategyId)}, ${sqlLiteral(userId)}, ${sqlLiteral(setupId)}, ${sqlLiteral(randomUUID())}, ${sqlLiteral(btcId)},
             'htf_order_block', 'placed', NULL, ${sqlLiteral(buyId)}, ${sqlLiteral(version)}, now(), 'pending', ${sqlWord(l.live ?? '60010')})`,
  ]);
  return { decisionId, setupId };
}

/** Asks the platform to reconcile the analyst with the test network now: the desk takes the decision up. */
async function handOver(request: APIRequestContext): Promise<void> {
  await json(await request.post('/api/v1/testnet/sync', { headers }), 200, 202);
}

async function sentBuy(request: APIRequestContext, decisionId: string): Promise<string> {
  await expect
    .poll(async () => (await decisionOf(request, decisionId))?.testnet?.state, { timeout: 30_000 })
    .toBe('sent');
  return (await decisionOf(request, decisionId))!.testnet!.orderId!;
}

/** A setup's end, as the analyzer appends it to an:events: the desk cancels its unfilled buys. */
async function resolved(setupId: string): Promise<void> {
  const now = Date.now();
  await redis!.xadd(
    'an:events',
    '*',
    'type',
    'setup',
    'data',
    JSON.stringify({
      id: setupId,
      instrumentId: btcId,
      runId: randomUUID(),
      pattern: 'htf_order_block',
      variant: null,
      direction: 'bullish',
      contextTf: '1h',
      setupTf: '15m',
      state: 'resolved',
      resolution: 'invalidated',
      displayLabel: 'Resolved',
      levels: { entry: '59000', invalidation: '58000', target1: '61000', target2: null, rr: 2 },
      score: 85,
      mandatoryPassed: true,
      qualityFlags: [],
      flags: [],
      createdAt: now - 3_600_000,
      updatedAt: now,
      resolvedAt: now,
      disclaimer: 'Educational analysis — not financial advice',
      transition: {
        from: 'confirmed',
        to: 'resolved',
        reason: `e2e ${RUN}`,
        candleTime: now - 900_000,
        decidedAt: now - 500,
        processedAt: now,
        late: false,
        evidence: {},
      },
    }),
  );
}

async function scan(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  return results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id);
}

test.beforeAll(async ({ request, browser, baseURL }) => {
  await ensureTestAdmin(browser, baseURL);
  headers = await accessToken(request, ANALYST);
  userId = await userIdOf(request, headers);
  const o = await overview(request);
  mode = o.venue.state === 'off' ? 'off' : o.venue.standIn ? 'stand-in' : 'live';
  if (mode !== 'stand-in') return;
  // The analyst's key, registered with the stand-in itself.
  const key = await json<{ publicKey: string; status: string }>(
    await request.post('/api/v1/testnet/key', { headers, data: { replace: false } }),
    200,
    201,
  );
  if (key.status !== 'verified') {
    const { apiKey } = await sim<{ apiKey: string }>('/sim/keys', {
      publicKey: key.publicKey,
      canTrade: true,
    });
    await json(await request.put('/api/v1/testnet/key/api-key', { headers, data: { apiKey } }), 200, 202);
    await expect
      .poll(async () => (await overview(request)).key?.status, { timeout: 30_000 })
      .toBe('verified');
  }
  // The stand-in's book where the stored decisions were decided (60,010): the gap is 0.
  await sim('/sim/book', { symbol: 'BTCUSDT', bids: [['59990', '5']], asks: [['60010', '5']] });
  btcId = dbQuery<{ id: string }>(
    `SELECT id FROM market.instruments WHERE venue_id = 'binance' AND venue_symbol = 'BTCUSDT'`,
  )[0]!.id;
  // The analyst's Binance practice account and automatic trading on Binance BTC/USDT, as the card
  // would leave them (the replay stack cannot switch them on: its Binance pairs have no data).
  const account = dbQuery<{ id: string }>(
    `SELECT id FROM trading.accounts WHERE user_id = ${sqlLiteral(userId)} AND venue_id = 'binance'`,
  )[0];
  accountId = account?.id ?? randomUUID();
  const rules = JSON.stringify({
    venue: 'binance',
    instrumentIds: [btcId],
    patterns: ['double_liquidity_trap', 'eq_near_poi', 'htf_order_block', 'sweep_outside_fill_inside'],
    minScore: 70,
    minReward: 2,
    sizing: 'fixed',
    amount: 10,
    riskPct: 1,
    maxOpenTrades: 3,
    maxOrdersPerDay: 50,
    dailyLossPct: 3,
  });
  expect(rules).toMatch(/^[\w{}[\]":,.-]+$/);
  dbExec([
    ...(account
      ? []
      : [
          `INSERT INTO trading.accounts (id, user_id, venue_id, starting_balances) VALUES (${sqlLiteral(accountId)}, ${sqlLiteral(userId)}, 'binance', '{"USDT":"10000"}')`,
        ]),
    `INSERT INTO trading.strategies (id, user_id, enabled, rules, version, testnet_enabled, updated_by)
     VALUES (${sqlLiteral(randomUUID())}, ${sqlLiteral(userId)}, true, '${rules}', 1, false, ${sqlLiteral(userId)})
     ON CONFLICT (user_id) DO UPDATE SET enabled = true, rules = EXCLUDED.rules, testnet_enabled = false,
       version = trading.strategies.version + 1, paused_until = NULL, updated_at = now()`,
  ]);
  const s = dbQuery<{ id: string; version: number }>(
    `SELECT id, version FROM trading.strategies WHERE user_id = ${sqlLiteral(userId)}`,
  )[0]!;
  strategyId = s.id;
  version = s.version;
  redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 2 });
  await redis.xadd('practice:commands', '*', 'type', 'strategy', 'user', userId);
  const created = await json<{ id: string }>(
    await request.post('/api/v1/alerts/rules', {
      headers,
      data: {
        name: `e2e automatic test network ${RUN}`,
        condition: { kind: 'testnet_auto_order' },
        channels: ['in_app'],
        cooldownSec: 0,
      },
    }),
    201,
  );
  ruleId = created.id;
});

test.afterAll(async ({ request }) => {
  if (mode === 'stand-in') {
    await request.post('/api/v1/practice/automatic/stop', { headers }).catch(() => undefined);
    await request.post('/api/v1/practice/automatic/testnet/off', { headers }).catch(() => undefined);
    if (ruleId) await request.delete(`/api/v1/alerts/rules/${ruleId}`, { headers }).catch(() => undefined);
  }
  redis?.disconnect();
});

test('17.10 the switch: on the test-network page with the banner, axe-clean, and switched on from the keyboard after its confirmation', async ({
  page,
  request,
}) => {
  test.skip(mode === 'off', 'the test network is switched off on this stack');
  await signIn(page, ANALYST);
  await page.goto(PAGE);
  const card = page.getByRole('region', { name: 'Automatic trading on the test network' });
  await expect(card).toBeVisible();
  await expect(page.getByText(BANNER).first()).toBeVisible();
  const toggle = card.getByRole('switch', { name: 'Also on the test network' });
  expect(await scan(page)).toEqual([]);
  const before = await strategy(request);
  if (!before.testnet.available) {
    // Live, without the test analyst's key (or with its automatic trading off): off, and why.
    await expect(toggle).toBeDisabled();
    await expect(card).toContainText(
      /Connect your test-network key first|Switch on automatic practice trading first/,
    );
    return;
  }
  expect(before.testnet.enabled).toBe(false);
  await toggle.focus();
  await page.keyboard.press('Space');
  const confirm = card.getByRole('group', { name: 'Switch on automatic trading on the test network' });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText("the same limit buy at the setup's entry");
  expect(await scan(page)).toEqual([]);
  expect((await strategy(request)).testnet.enabled).toBe(false);
  await page.keyboard.press('Tab');
  await expect(confirm.getByRole('button', { name: 'Switch on for the test network' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(toggle).toBeChecked();
  const after = await strategy(request);
  expect(after.testnet.enabled).toBe(true);
  // Switching on raised the rules' version: the decisions below name it.
  version = after.version;
});

test('17.1, 17.2, 17.7 the same buy goes to the stand-in, fills, and the stand-in holds its exit; the target sells; labelled, alerted', async ({
  page,
  request,
}) => {
  test.skip(
    mode !== 'stand-in',
    mode === 'live' ? LIVE_WHY : 'the test network is switched off on this stack',
  );
  const d = storeDecision({ entry: '60020', stop: '59000', target: '61000' });
  await handOver(request);
  const entryId = await sentBuy(request, d.decisionId);
  expect((await decisionOf(request, d.decisionId))?.testnet?.priceGapPct).toBe('0');
  await expect
    .poll(async () => (await testnetOrder(request, entryId)).exit?.status, { timeout: 30_000 })
    .toBe('open');
  expect(await testnetOrder(request, entryId)).toMatchObject({
    source: 'auto',
    role: 'entry',
    status: 'filled',
  });
  // The stand-in's own record: one buy, one list.
  expect((await sim<unknown[]>(`/sim/orders?clientOrderId=${entryId}`)).length).toBe(1);

  // On the page: the exit's two halves, labelled Automatic, and the buy with its exit.
  await signIn(page, ANALYST);
  await page.goto(PAGE);
  const open = page.getByRole('table', { name: 'Open test-network orders' });
  await expect(open.getByRole('row').filter({ hasText: 'Exit: stop' })).toHaveCount(1, { timeout: 15_000 });
  await expect(open.getByRole('row').filter({ hasText: 'Exit: target' })).toHaveCount(1);
  await expect(open.getByRole('row').filter({ hasText: 'Exit: stop' })).toContainText('Automatic');
  // An exit's half has no Cancel button: only "Stop automatic trading" and the kill switch cancel it.
  await expect(
    open
      .getByRole('row')
      .filter({ hasText: 'Exit: stop' })
      .getByRole('button', { name: /^Cancel/ }),
  ).toHaveCount(0);
  expect(await scan(page)).toEqual([]);

  // The target sells: a trade at 61,000 on the stand-in. The exit is done, sold by the target.
  await sim('/sim/print', { symbol: 'BTCUSDT', price: '61000' });
  await expect
    .poll(async () => (await testnetOrder(request, entryId)).exit?.soldBy, { timeout: 30_000 })
    .toBe('target');
  await expect(open.getByRole('row').filter({ hasText: 'Exit:' })).toHaveCount(0, { timeout: 15_000 });

  // Alerted (17.7): the buy placed and filled, and the target reached.
  await expect
    .poll(
      async () =>
        (
          (await (await request.get(`/api/v1/alerts/events?ruleId=${ruleId}`, { headers })).json()) as {
            items: { title: string }[];
          }
        ).items.map((e) => e.title),
      { timeout: 60_000 },
    )
    .toEqual(
      expect.arrayContaining([
        'BTC · Binance BTC/USDT: automatic test-network buy placed',
        'BTC · Binance BTC/USDT: automatic test-network buy filled',
        'BTC · Binance BTC/USDT: automatic test-network target reached',
      ]),
    );
  // Audited (17.7): the buy's request with its decision and the price gap.
  const audited = dbQuery<{ details: { decisionId?: string; priceGapPct?: string } }>(
    `SELECT details FROM app.audit_log WHERE action = 'testnet_order.requested' AND target_id = ${sqlLiteral(entryId)}`,
  );
  expect(audited[0]?.details).toMatchObject({ decisionId: d.decisionId, priceGapPct: '0' });
});

test('17.3 a buy whose setup ends before it fills is cancelled, and gets no exit', async ({ request }) => {
  test.skip(
    mode !== 'stand-in',
    mode === 'live' ? LIVE_WHY : 'the test network is switched off on this stack',
  );
  const d = storeDecision({ entry: '59000', stop: '58000', target: '61000' });
  await handOver(request);
  const entryId = await sentBuy(request, d.decisionId);
  await expect
    .poll(async () => (await testnetOrder(request, entryId)).status, { timeout: 30_000 })
    .toBe('open');
  await resolved(d.setupId);
  await expect
    .poll(async () => (await testnetOrder(request, entryId)).status, { timeout: 30_000 })
    .toBe('cancelled');
  expect((await testnetOrder(request, entryId)).exit).toBeNull();
});

test('17.4 a buy the test network’s price is too far from is not sent, and the decision log says why', async ({
  page,
  request,
}) => {
  test.skip(
    mode !== 'stand-in',
    mode === 'live' ? LIVE_WHY : 'the test network is switched off on this stack',
  );
  // Decided at a live price of 50,000; the stand-in asks 60,010: 20 % away.
  const d = storeDecision({ entry: '50000', stop: '49000', target: '52000', live: '50000' });
  await handOver(request);
  await expect
    .poll(async () => (await decisionOf(request, d.decisionId))?.testnet?.reason, { timeout: 30_000 })
    .toBe('price_gap');
  await signIn(page, ANALYST);
  await page.goto('/practice');
  const log = page.getByRole('table', { name: 'Automatic trading decisions, newest first' });
  await expect(log).toContainText(
    'Not sent to the test network: The test network’s price was more than 1 % from the live market’s.',
    {
      timeout: 15_000,
    },
  );
});

test('17.6 the stop button cancels the automatic buys and exits on the test network within 5 s', async ({
  request,
}) => {
  test.skip(
    mode !== 'stand-in',
    mode === 'live' ? LIVE_WHY : 'the test network is switched off on this stack',
  );
  // The copy goes off with the stop: switch it on again for these two (the 17.10 test switched it on once).
  const now = await strategy(request);
  if (!now.testnet.enabled)
    await json(
      await request.post('/api/v1/practice/automatic/testnet/on', {
        headers,
        data: { version: now.version },
      }),
    );
  version = (await strategy(request)).version;
  const filled = storeDecision({ entry: '60020', stop: '59000', target: '61000' });
  const resting = storeDecision({ entry: '59000', stop: '58000', target: '61000' });
  await handOver(request);
  const a = await sentBuy(request, filled.decisionId);
  const b = await sentBuy(request, resting.decisionId);
  await expect
    .poll(async () => (await testnetOrder(request, a)).exit?.status, { timeout: 30_000 })
    .toBe('open');
  await expect.poll(async () => (await testnetOrder(request, b)).status, { timeout: 30_000 }).toBe('open');
  const pressed = Date.now();
  const stopped = await request.post('/api/v1/practice/automatic/stop', { headers });
  expect([200, 202]).toContain(stopped.status());
  await expect
    .poll(async () => (await testnetOrder(request, a)).exit?.status, { timeout: 5_000 })
    .toBe('cancelled');
  await expect
    .poll(async () => (await testnetOrder(request, b)).status, { timeout: 5_000 })
    .toBe('cancelled');
  expect(Date.now() - pressed).toBeLessThan(5_000);
  expect((await testnetOrder(request, a)).noExit).toBe('stopped');
  // The copy is off now, as the stop says.
  expect((await strategy(request)).testnet.enabled).toBe(false);
});
