import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { can, ROLES, type Role } from '@cip/contracts';
import type { AccessPolicy } from '../src/common/access.ts';
import { call, createUser, type Harness, startApi, type TestUser, tokenFor } from './harness.ts';

/**
 * Criterion 1.4: every endpoint is called with every role (and anonymously) and the outcome must
 * match the RBAC matrix. The endpoint table below is the expected policy, transcribed from API
 * contracts §2–§3; a separate check proves it lists exactly the routes the app serves, so a new
 * endpoint cannot be added without deciding who may call it.
 */
interface Endpoint {
  method: string;
  path: string;
  policy: AccessPolicy;
  /** A body that passes the guard but is harmless (usually invalid, so nothing changes). */
  body?: unknown;
  /** The route pattern the app registers, when it is not `path` with the id as ":id". */
  route?: string;
}

const NOBODY = randomUUID();
const ENDPOINTS: Endpoint[] = [
  { method: 'POST', path: '/api/v1/auth/login', policy: 'public', body: {} },
  { method: 'POST', path: '/api/v1/auth/mfa', policy: 'public', body: {} },
  { method: 'POST', path: '/api/v1/auth/mfa/enroll', policy: 'public', body: {} },
  // An empty token fails validation (400): proves the guard let the call through without needing a session.
  { method: 'POST', path: '/api/v1/auth/refresh', policy: 'public', body: { refreshToken: '' } },
  { method: 'POST', path: '/api/v1/auth/logout', policy: 'public', body: {} },
  { method: 'GET', path: '/api/v1/me', policy: 'authenticated' },
  {
    method: 'PUT',
    path: '/api/v1/me/preferences',
    policy: 'authenticated',
    body: { displayTimeZone: 'UTC' },
  },
  { method: 'PUT', path: '/api/v1/me/password', policy: 'authenticated', body: {} },
  { method: 'POST', path: '/api/v1/me/mfa/setup', policy: 'authenticated' },
  { method: 'POST', path: '/api/v1/me/mfa/confirm', policy: 'authenticated', body: {} },
  { method: 'GET', path: '/api/v1/admin/users', policy: 'users.manage' },
  { method: 'POST', path: '/api/v1/admin/users', policy: 'users.manage', body: {} },
  { method: 'GET', path: `/api/v1/admin/users/${NOBODY}`, policy: 'users.manage' },
  {
    method: 'PATCH',
    path: `/api/v1/admin/users/${NOBODY}`,
    policy: 'users.manage',
    body: { displayName: 'x' },
  },
  { method: 'POST', path: `/api/v1/admin/users/${NOBODY}/reset-mfa`, policy: 'users.manage' },
  { method: 'GET', path: '/api/v1/admin/audit', policy: 'audit.view' },
  { method: 'GET', path: '/api/v1/admin/audit/verify', policy: 'audit.view' },
  { method: 'GET', path: '/api/v1/system/health', policy: 'dashboards.view' },
  { method: 'GET', path: '/api/v1/system/feeds', policy: 'dashboards.view' },
  // Phase 2: market data (any role) and its administration.
  { method: 'GET', path: '/api/v1/instruments', policy: 'dashboards.view' },
  { method: 'GET', path: '/api/v1/market/gaps', policy: 'dashboards.view' },
  { method: 'GET', path: '/api/v1/market/closures', policy: 'dashboards.view' },
  {
    method: 'GET',
    path: '/api/v1/market/spreads/PAXG',
    policy: 'dashboards.view',
    route: '/api/v1/market/spreads/:baseAsset',
  },
  {
    method: 'GET',
    path: `/api/v1/market/${NOBODY}/candles?tf=1m`,
    policy: 'dashboards.view',
    route: '/api/v1/market/:instrumentId/candles',
  },
  {
    method: 'GET',
    path: `/api/v1/market/${NOBODY}/ticker`,
    policy: 'dashboards.view',
    route: '/api/v1/market/:instrumentId/ticker',
  },
  {
    method: 'GET',
    path: `/api/v1/market/${NOBODY}/book`,
    policy: 'dashboards.view',
    route: '/api/v1/market/:instrumentId/book',
  },
  {
    method: 'GET',
    path: `/api/v1/market/${NOBODY}/book/metrics`,
    policy: 'dashboards.view',
    route: '/api/v1/market/:instrumentId/book/metrics',
  },
  {
    method: 'GET',
    path: `/api/v1/market/${NOBODY}/large-trades`,
    policy: 'dashboards.view',
    route: '/api/v1/market/:instrumentId/large-trades',
  },
  {
    method: 'GET',
    path: `/api/v1/market/${NOBODY}/walls`,
    policy: 'dashboards.view',
    route: '/api/v1/market/:instrumentId/walls',
  },
  {
    method: 'GET',
    path: `/api/v1/indicators/${NOBODY}?tf=1h`,
    policy: 'dashboards.view',
    route: '/api/v1/indicators/:instrumentId',
  },
  {
    method: 'GET',
    path: '/api/v1/system/runs',
    policy: 'dashboards.view',
  },
  {
    method: 'GET',
    path: `/api/v1/smc/${NOBODY}/overlay?tf=1h`,
    policy: 'dashboards.view',
    route: '/api/v1/smc/:instrumentId/overlay',
  },
  {
    method: 'GET',
    path: `/api/v1/smc/${NOBODY}/swings?tf=1h`,
    policy: 'dashboards.view',
    route: '/api/v1/smc/:instrumentId/swings',
  },
  {
    method: 'GET',
    path: `/api/v1/smc/${NOBODY}/structure?tf=1h`,
    policy: 'dashboards.view',
    route: '/api/v1/smc/:instrumentId/structure',
  },
  {
    method: 'GET',
    path: `/api/v1/smc/${NOBODY}/ranges?tf=1h`,
    policy: 'dashboards.view',
    route: '/api/v1/smc/:instrumentId/ranges',
  },
  {
    method: 'GET',
    path: `/api/v1/smc/${NOBODY}/levels?tf=1h`,
    policy: 'dashboards.view',
    route: '/api/v1/smc/:instrumentId/levels',
  },
  {
    method: 'GET',
    path: `/api/v1/smc/${NOBODY}/sweeps?tf=1h`,
    policy: 'dashboards.view',
    route: '/api/v1/smc/:instrumentId/sweeps',
  },
  {
    method: 'GET',
    path: `/api/v1/smc/${NOBODY}/zones?tf=1h`,
    policy: 'dashboards.view',
    route: '/api/v1/smc/:instrumentId/zones',
  },
  { method: 'GET', path: '/api/v1/setups', policy: 'dashboards.view' },
  {
    method: 'GET',
    path: `/api/v1/setups/${NOBODY}`,
    policy: 'dashboards.view',
    route: '/api/v1/setups/:id',
  },
  // An empty body fails validation (400) after the guard.
  { method: 'POST', path: '/api/v1/replays', policy: 'replays.run', body: {} },
  {
    method: 'GET',
    path: `/api/v1/replays/${NOBODY}`,
    policy: 'dashboards.view',
    route: '/api/v1/replays/:runId',
  },
  // Phase 7: the economic calendar; admins enter and correct their own entries and can sync now.
  { method: 'GET', path: '/api/v1/calendar/events', policy: 'dashboards.view' },
  { method: 'GET', path: '/api/v1/calendar/status', policy: 'dashboards.view' },
  { method: 'POST', path: '/api/v1/calendar/events', policy: 'settings.manage', body: {} },
  {
    method: 'PATCH',
    path: `/api/v1/calendar/events/${NOBODY}`,
    policy: 'settings.manage',
    body: {},
    route: '/api/v1/calendar/events/:id',
  },
  {
    method: 'DELETE',
    path: `/api/v1/calendar/events/${NOBODY}`,
    policy: 'settings.manage',
    route: '/api/v1/calendar/events/:id',
  },
  // Allowed: queues a sync on the jobs service's queue (no worker runs in this test).
  { method: 'POST', path: '/api/v1/calendar/sync', policy: 'settings.manage' },
  // Phase 8: every role's own alert rules and inbox (another user's rule reads as not found).
  { method: 'GET', path: '/api/v1/alerts/rules', policy: 'alerts.own' },
  { method: 'POST', path: '/api/v1/alerts/rules', policy: 'alerts.own', body: {} },
  {
    method: 'GET',
    path: `/api/v1/alerts/rules/${NOBODY}`,
    policy: 'alerts.own',
    route: '/api/v1/alerts/rules/:id',
  },
  {
    method: 'PATCH',
    path: `/api/v1/alerts/rules/${NOBODY}`,
    policy: 'alerts.own',
    body: {},
    route: '/api/v1/alerts/rules/:id',
  },
  {
    method: 'DELETE',
    path: `/api/v1/alerts/rules/${NOBODY}`,
    policy: 'alerts.own',
    route: '/api/v1/alerts/rules/:id',
  },
  {
    method: 'POST',
    path: `/api/v1/alerts/rules/${NOBODY}/test`,
    policy: 'alerts.own',
    route: '/api/v1/alerts/rules/:id/test',
  },
  { method: 'GET', path: '/api/v1/alerts/events', policy: 'alerts.own' },
  { method: 'GET', path: '/api/v1/notifications', policy: 'alerts.own' },
  { method: 'POST', path: '/api/v1/notifications/read-all', policy: 'alerts.own', body: {} },
  {
    method: 'POST',
    path: `/api/v1/notifications/${NOBODY}/read`,
    policy: 'alerts.own',
    route: '/api/v1/notifications/:id/read',
  },
  // Phase 14: practice trading on the user's own account (every role), and its settings.
  { method: 'GET', path: '/api/v1/practice/account', policy: 'practice.own' },
  { method: 'POST', path: '/api/v1/practice/account/reset', policy: 'practice.own', body: {} },
  { method: 'GET', path: '/api/v1/practice/orders', policy: 'practice.own' },
  { method: 'POST', path: '/api/v1/practice/orders', policy: 'practice.own', body: {} },
  {
    method: 'GET',
    path: `/api/v1/practice/orders/${NOBODY}`,
    policy: 'practice.own',
    route: '/api/v1/practice/orders/:id',
  },
  {
    method: 'POST',
    path: `/api/v1/practice/orders/${NOBODY}/cancel`,
    policy: 'practice.own',
    route: '/api/v1/practice/orders/:id/cancel',
  },
  { method: 'GET', path: '/api/v1/practice/fills', policy: 'practice.own' },
  { method: 'GET', path: '/api/v1/practice/positions', policy: 'practice.own' },
  // Phase 16: automatic practice trading, on the user's own practice account (every role).
  { method: 'GET', path: '/api/v1/practice/automatic', policy: 'practice.own' },
  { method: 'PUT', path: '/api/v1/practice/automatic', policy: 'practice.own', body: {} },
  { method: 'POST', path: '/api/v1/practice/automatic/on', policy: 'practice.own', body: {} },
  { method: 'POST', path: '/api/v1/practice/automatic/off', policy: 'practice.own' },
  { method: 'POST', path: '/api/v1/practice/automatic/stop', policy: 'practice.own' },
  { method: 'GET', path: '/api/v1/practice/automatic/decisions', policy: 'practice.own' },
  // Phase 17: its copy on the user's own test-network account (every role). An empty body fails
  // validation (400) after the guard; switching off with nothing on changes nothing.
  { method: 'POST', path: '/api/v1/practice/automatic/testnet/on', policy: 'practice.own', body: {} },
  { method: 'POST', path: '/api/v1/practice/automatic/testnet/off', policy: 'practice.own' },
  // Phase 18: simulated futures on the user's own futures account, and automatic futures trading
  // (every role). Empty bodies fail validation (400) after the guard; stopping or closing with
  // nothing automatic changes nothing.
  { method: 'GET', path: '/api/v1/practice/futures/account', policy: 'practice.own' },
  { method: 'POST', path: '/api/v1/practice/futures/account/reset', policy: 'practice.own', body: {} },
  { method: 'GET', path: '/api/v1/practice/futures/positions', policy: 'practice.own' },
  {
    method: 'POST',
    path: `/api/v1/practice/futures/positions/${NOBODY}/close`,
    policy: 'practice.own',
    body: {},
    route: '/api/v1/practice/futures/positions/:id/close',
  },
  { method: 'GET', path: '/api/v1/practice/futures/orders', policy: 'practice.own' },
  { method: 'POST', path: '/api/v1/practice/futures/orders', policy: 'practice.own', body: {} },
  {
    method: 'POST',
    path: `/api/v1/practice/futures/orders/${NOBODY}/cancel`,
    policy: 'practice.own',
    route: '/api/v1/practice/futures/orders/:id/cancel',
  },
  { method: 'GET', path: '/api/v1/practice/futures/fills', policy: 'practice.own' },
  { method: 'GET', path: '/api/v1/practice/automatic/futures', policy: 'practice.own' },
  { method: 'PUT', path: '/api/v1/practice/automatic/futures', policy: 'practice.own', body: {} },
  { method: 'POST', path: '/api/v1/practice/automatic/futures/on', policy: 'practice.own', body: {} },
  { method: 'POST', path: '/api/v1/practice/automatic/futures/off', policy: 'practice.own' },
  { method: 'POST', path: '/api/v1/practice/automatic/futures/stop', policy: 'practice.own' },
  { method: 'POST', path: '/api/v1/practice/automatic/futures/close-all', policy: 'practice.own' },
  { method: 'GET', path: '/api/v1/practice/automatic/futures/decisions', policy: 'practice.own' },
  { method: 'GET', path: '/api/v1/admin/settings/practice', policy: 'settings.manage' },
  { method: 'PUT', path: '/api/v1/admin/settings/practice', policy: 'settings.manage', body: {} },
  // Phase 15: the test network, on the user's own test-network account (every role); its limits and
  // kill switch for admins.
  { method: 'GET', path: '/api/v1/testnet', policy: 'practice.own' },
  { method: 'POST', path: '/api/v1/testnet/key', policy: 'practice.own', body: { replace: 'x' } },
  { method: 'PUT', path: '/api/v1/testnet/key/api-key', policy: 'practice.own', body: {} },
  { method: 'DELETE', path: '/api/v1/testnet/key', policy: 'practice.own' },
  { method: 'GET', path: '/api/v1/testnet/pairs', policy: 'practice.own' },
  {
    method: 'GET',
    path: '/api/v1/testnet/book/BTCUSDT',
    policy: 'practice.own',
    route: '/api/v1/testnet/book/:symbol',
  },
  { method: 'GET', path: '/api/v1/testnet/account', policy: 'practice.own' },
  { method: 'POST', path: '/api/v1/testnet/sync', policy: 'practice.own' },
  { method: 'GET', path: '/api/v1/testnet/orders', policy: 'practice.own' },
  { method: 'POST', path: '/api/v1/testnet/orders', policy: 'practice.own', body: {} },
  {
    method: 'GET',
    path: `/api/v1/testnet/orders/${NOBODY}`,
    policy: 'practice.own',
    route: '/api/v1/testnet/orders/:id',
  },
  {
    method: 'POST',
    path: `/api/v1/testnet/orders/${NOBODY}/cancel`,
    policy: 'practice.own',
    route: '/api/v1/testnet/orders/:id/cancel',
  },
  {
    method: 'POST',
    path: `/api/v1/testnet/orders/${NOBODY}/check`,
    policy: 'practice.own',
    route: '/api/v1/testnet/orders/:id/check',
  },
  { method: 'GET', path: '/api/v1/testnet/fills', policy: 'practice.own' },
  { method: 'GET', path: '/api/v1/admin/settings/testnet', policy: 'settings.manage' },
  { method: 'PUT', path: '/api/v1/admin/settings/testnet', policy: 'settings.manage', body: {} },
  { method: 'GET', path: '/api/v1/admin/testnet/kill-switch', policy: 'settings.manage' },
  { method: 'POST', path: '/api/v1/admin/testnet/kill-switch', policy: 'settings.manage', body: {} },
  // Phase 9: AI analyses (history for every role, requests for analysts and admins) and their settings.
  { method: 'GET', path: '/api/v1/ai/analyses', policy: 'dashboards.view' },
  { method: 'GET', path: `/api/v1/ai/analyses/${NOBODY}`, policy: 'dashboards.view' },
  { method: 'POST', path: '/api/v1/ai/analyses', policy: 'ai.request', body: {} },
  { method: 'GET', path: '/api/v1/ai/usage', policy: 'dashboards.view' },
  { method: 'GET', path: '/api/v1/admin/settings/ai', policy: 'settings.manage' },
  { method: 'PUT', path: '/api/v1/admin/settings/ai', policy: 'settings.manage', body: {} },
  { method: 'GET', path: '/api/v1/admin/instruments', policy: 'instruments.manage' },
  { method: 'POST', path: '/api/v1/admin/instruments', policy: 'instruments.manage', body: {} },
  { method: 'PATCH', path: `/api/v1/admin/instruments/${NOBODY}`, policy: 'instruments.manage', body: {} },
  { method: 'POST', path: '/api/v1/admin/closures', policy: 'settings.manage', body: {} },
  {
    method: 'DELETE',
    path: '/api/v1/admin/closures?from=0',
    policy: 'settings.manage',
    route: '/api/v1/admin/closures',
  },
  // Phase 11: the Whale Tracker for every role; the exchange addresses it labels, for admins.
  { method: 'GET', path: '/api/v1/whales/exchange', policy: 'dashboards.view' },
  { method: 'GET', path: '/api/v1/whales/onchain', policy: 'dashboards.view' },
  { method: 'GET', path: '/api/v1/whales/onchain/status', policy: 'dashboards.view' },
  { method: 'GET', path: '/api/v1/admin/whales/labels', policy: 'settings.manage' },
  { method: 'POST', path: '/api/v1/admin/whales/labels', policy: 'settings.manage', body: {} },
  { method: 'DELETE', path: `/api/v1/admin/whales/labels/${NOBODY}`, policy: 'settings.manage' },
  // Phase 12: outcome statistics, the list of replays and the CSV exports. The exports are asked
  // with a bad query, so an allowed role gets a JSON 400 after the guard rather than a CSV file.
  { method: 'GET', path: '/api/v1/setups/stats', policy: 'dashboards.view' },
  { method: 'GET', path: '/api/v1/replays', policy: 'dashboards.view' },
  {
    method: 'GET',
    path: '/api/v1/replays/settings?instrumentId=x',
    policy: 'dashboards.view',
    route: '/api/v1/replays/settings',
  },
  {
    method: 'GET',
    path: '/api/v1/exports/setup-stats.csv?groupBy=x',
    policy: 'dashboards.view',
    route: '/api/v1/exports/setup-stats.csv',
  },
  {
    method: 'GET',
    path: '/api/v1/exports/setups.csv?found=x',
    policy: 'dashboards.view',
    route: '/api/v1/exports/setups.csv',
  },
  { method: 'GET', path: '/api/v1/exports/run-comparison.csv', policy: 'dashboards.view' },
  { method: 'GET', path: '/healthz', policy: 'public' },
  { method: 'GET', path: '/readyz', policy: 'public' },
];

function allowed(policy: AccessPolicy, role: Role | null): boolean {
  if (policy === 'public') return true;
  if (role === null) return false;
  return policy === 'authenticated' || can(role, policy);
}

let h: Harness;
const users = {} as Record<Role, TestUser>;
const tokens = {} as Record<Role, string>;

beforeAll(async () => {
  h = await startApi();
  for (const role of ROLES) {
    users[role] = await createUser(h, role);
    tokens[role] = await tokenFor(h, users[role]);
  }
});
afterAll(async () => {
  await h.close();
});

describe('RBAC matrix', () => {
  it('the endpoint table covers exactly the routes the application serves', () => {
    const router = (
      h.app.getHttpAdapter().getInstance() as {
        router: { stack: { route?: { path: string; methods: Record<string, boolean> } }[] };
      }
    ).router;
    const served = router.stack
      // Nest also adds a catch-all layer for paths excluded from the global prefix; it answers 404.
      .filter((layer) => layer.route && Object.keys(layer.route.methods).length < 5)
      .flatMap((layer) =>
        Object.keys(layer.route!.methods).map((m) => `${m.toUpperCase()} ${layer.route!.path}`),
      )
      .filter((r) => !r.startsWith('OPTIONS '))
      .sort();
    const expected = ENDPOINTS.map((e) => `${e.method} ${e.route ?? e.path.replace(NOBODY, ':id')}`).sort();
    expect(served).toEqual(expected);
  });

  for (const endpoint of ENDPOINTS) {
    for (const role of [null, ...ROLES] as (Role | null)[]) {
      const ok = allowed(endpoint.policy, role);
      it(`${endpoint.method} ${endpoint.path.replace(NOBODY, ':id')} as ${role ?? 'anonymous'} → ${ok ? 'allowed' : 'refused'}`, async () => {
        // Keep each user within the REST limit (20/s, burst 60): the table has more endpoints than the burst.
        h.clock.advance(100);
        const res = await call(h.base, endpoint.method, endpoint.path, {
          ...(role ? { token: tokens[role] } : {}),
          ...(endpoint.body !== undefined ? { body: endpoint.body } : {}),
        });
        if (ok) {
          expect([401, 403], `status ${res.status}: ${JSON.stringify(res.body)}`).not.toContain(res.status);
        } else {
          expect(res.status).toBe(role === null ? 401 : 403);
          expect(res.body.code).toBe(role === null ? 'AUTH_REQUIRED' : 'FORBIDDEN');
        }
      });
    }
  }

  it('answers 404 for other methods on the probe paths', async () => {
    for (const path of ['/healthz', '/readyz']) {
      expect((await call(h.base, 'POST', path, { body: {} })).status).toBe(404);
      expect((await call(h.base, 'DELETE', path)).status).toBe(404);
    }
  });
});
