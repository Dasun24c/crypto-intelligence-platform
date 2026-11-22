#!/usr/bin/env node
// Architecture §14 "No trading", narrowed in Phase 15 (TRD-14, ADR 027, criterion 15.4).
//
// - Exchange order, account and user-data endpoints, and the headers that sign private requests, may
//   appear only in the broker's test-network adapter (apps/broker/src/testnet/) and its tests and
//   local stand-in (apps/broker/test/testnet/). Anywhere else they fail the build, as before.
// - The test-network hosts may appear only there too.
// - A production exchange's order or account endpoints fail the build everywhere, the adapter
//   included, and the adapter may not name a production exchange address at all.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const ROOTS = process.argv.slice(2).length > 0 ? process.argv.slice(2) : ['apps', 'packages'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '.turbo', 'target', 'gen', 'icons']);
const EXTENSIONS = /\.(ts|tsx|js|mjs|cjs|rs|json)$/;
/** The broker's test-network adapter, its tests and its local stand-in. */
const ADAPTER = [/^apps\/broker\/src\/testnet\//, /^apps\/broker\/test\/testnet\//];

/** Outside the adapter: no private endpoint, no signing header, no test-network host. */
const FORBIDDEN = [
  // Binance spot: orders, account, own trades, user-data streams, signed requests
  {
    label: 'Binance order endpoint',
    pattern: /\/api\/v3\/(order|orderList|openOrders|allOrders|openOrderList|allOrderList|sor\/order)\b/,
  },
  {
    label: 'Binance account endpoint',
    pattern: /\/api\/v3\/(account|myTrades|myPreventedMatches|myAllocations|rateLimit\/order)\b/,
  },
  {
    label: 'Binance user-data stream',
    pattern: /\/api\/v3\/userDataStream|\blistenKey\b|userDataStream\.subscribe/,
  },
  { label: 'Binance WebSocket API sign-in', pattern: /session\.logon/ },
  { label: 'Binance SAPI/futures endpoint', pattern: /\/(sapi|fapi|dapi|papi)\/v\d/ },
  { label: 'Binance API-key header', pattern: /X-MBX-APIKEY/i },
  // Coinbase: Exchange and Advanced Trade private endpoints and signing headers
  { label: 'Coinbase signing header', pattern: /CB-ACCESS-(KEY|SIGN|PASSPHRASE|TIMESTAMP)/i },
  {
    label: 'Coinbase Advanced Trade orders/accounts',
    pattern: /\/api\/v3\/brokerage\/(orders|accounts|portfolios|convert)/,
  },
  {
    label: 'Coinbase Exchange private endpoint',
    pattern: /api\.exchange\.coinbase\.com\/(orders|accounts|fills|transfers|withdrawals|deposits)/,
  },
  // The test networks' hosts: only the adapter reaches them.
  {
    label: 'Test-network host outside the adapter',
    pattern: /testnet\.binance\.vision|api-sandbox\.coinbase\.com/,
  },
];

/** Everywhere, the adapter included: nothing may name a production exchange's order or account API. */
const FORBIDDEN_EVERYWHERE = [
  {
    label: 'Production Binance order or account endpoint',
    pattern:
      /\b(api(\d|-gcp)?\.binance\.(com|us)|www\.binance\.(com|us))(:\d+)?\/(api\/v3\/(order|orderList|openOrders|allOrders|sor\/order|account|myTrades|userDataStream)|sapi\/|fapi\/|dapi\/|papi\/)/,
  },
  { label: 'Production Binance WebSocket API (orders)', pattern: /\bws-api\.binance\.(com|us)\b/ },
  { label: 'Binance Demo Mode (a real account)', pattern: /\bdemo-api\.binance\.com\b/ },
  {
    label: 'Production Coinbase order or account endpoint',
    pattern:
      /\b(api\.coinbase\.com\/api\/v3\/brokerage\/(orders|accounts|portfolios|convert)|api\.exchange\.coinbase\.com\/(orders|accounts|fills|transfers|withdrawals|deposits))/,
  },
];

/** In the adapter only: it may not name a production exchange address at all. */
const FORBIDDEN_IN_ADAPTER = [
  {
    label: 'Production exchange address in the test-network adapter',
    pattern:
      /\b(api(\d|-gcp)?\.binance\.(com|us)|stream\.binance\.(com|us)|data-api\.binance\.vision|data-stream\.binance\.vision|api\.coinbase\.com|api\.exchange\.coinbase\.com|advanced-trade-ws\.coinbase\.com|ws-feed\.exchange\.coinbase\.com)\b/,
  },
];

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIRS.has(name)) continue;
    const path = join(dir, name);
    const stat = statSync(path);
    if (stat.isDirectory()) yield* walk(path);
    else if (EXTENSIONS.test(name)) yield path;
  }
}

const violations = [];
let files = 0;
let adapterFiles = 0;
for (const root of ROOTS) {
  for (const file of walk(root)) {
    files++;
    const rel = relative(process.cwd(), file).split(sep).join('/');
    const inAdapter = ADAPTER.some((re) => re.test(rel));
    if (inAdapter) adapterFiles++;
    const rules = [...FORBIDDEN_EVERYWHERE, ...(inAdapter ? FORBIDDEN_IN_ADAPTER : FORBIDDEN)];
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      for (const rule of rules)
        if (rule.pattern.test(line)) violations.push(`${rel}:${i + 1}  ${rule.label}`);
    });
  }
}

if (violations.length > 0) {
  console.error(`No-trading check FAILED: ${violations.length} reference(s) to exchange private endpoints:`);
  for (const v of violations) console.error(`  ${v}`);
  process.exit(1);
}
console.log(
  `No-trading check passed (${files} files, ${FORBIDDEN.length + FORBIDDEN_EVERYWHERE.length + FORBIDDEN_IN_ADAPTER.length} rules; ` +
    `exchange order endpoints only in the test-network adapter: ${adapterFiles} files).`,
);
