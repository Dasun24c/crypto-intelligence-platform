/**
 * The only places the broker's test-network adapter may send a request (TRD-14, criterion 15.4).
 *
 * This directory, `apps/broker/src/testnet/`, is the only code allowed to name an exchange's order or
 * account endpoints (`pnpm check:no-trading`), and every request it makes goes through
 * `assertTestUrl`: the venue's public test hosts over TLS, or a local stand-in of the test network
 * (tests and CI) by a name that cannot be a public host. A production exchange address is refused
 * at start-up and again before each request.
 */

/** Binance's Spot Test Network (test funds only) and Coinbase's static Advanced Trade sandbox. */
export const BINANCE_TESTNET = {
  rest: 'https://testnet.binance.vision',
  wsApi: 'wss://ws-api.testnet.binance.vision/ws-api/v3',
  streams: 'wss://stream.testnet.binance.vision',
  /** Where a user registers their public key (sign-in with GitHub). */
  site: 'https://testnet.binance.vision',
} as const;
export const COINBASE_SANDBOX = 'https://api-sandbox.coinbase.com';

const PUBLIC_TEST_HOSTS: ReadonlySet<string> = new Set([
  'testnet.binance.vision',
  'ws-api.testnet.binance.vision',
  'stream.testnet.binance.vision',
  'api-sandbox.coinbase.com',
]);

/** A local stand-in (`apps/broker/test/testnet/sim.ts`): loopback, or the stand-in's compose service. */
const STAND_IN_HOSTS: ReadonlySet<string> = new Set(['testnet-sim', 'localhost', '127.0.0.1', '[::1]']);

/**
 * Production addresses, named so a refusal says what was tried. The allow-list above is what
 * protects: anything not on it is refused, named here or not.
 */
const PRODUCTION_HOSTS: readonly RegExp[] = [
  /(^|\.)binance\.com$/,
  /(^|\.)binance\.us$/,
  /^data-api\.binance\.vision$/,
  /^data-stream\.binance\.vision$/,
  /(^|\.)coinbase\.com$/,
];

export class TestHostRefused extends Error {
  constructor(
    readonly url: string,
    readonly production: boolean,
  ) {
    super(
      production
        ? `refused: ${hostOf(url)} is a production exchange address; the test-network adapter only reaches test hosts`
        : `refused: ${hostOf(url)} is not on the test network's fixed list of hosts`,
    );
    this.name = 'TestHostRefused';
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Is this address a local stand-in of the test network rather than the venue? */
export function isStandIn(url: string): boolean {
  try {
    return STAND_IN_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Throws `TestHostRefused` unless `url` is on the fixed list: a public test host over https or wss, or
 * a local stand-in over http, https, ws or wss. No credentials in the address.
 */
export function assertTestUrl(url: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new TestHostRefused(url, false);
  }
  const host = u.hostname.toLowerCase();
  if (u.username || u.password) throw new TestHostRefused(url, false);
  // The exact test hosts first: the sandbox's name ends in coinbase.com like the production API's.
  if (PUBLIC_TEST_HOSTS.has(host)) {
    if (u.protocol !== 'https:' && u.protocol !== 'wss:') throw new TestHostRefused(url, false);
    return u;
  }
  if (PRODUCTION_HOSTS.some((re) => re.test(host))) throw new TestHostRefused(url, true);
  if (STAND_IN_HOSTS.has(host) && ['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) return u;
  throw new TestHostRefused(url, false);
}

/** Where the adapter sends Binance requests: the test network, or a stand-in in tests and CI. */
export interface TestnetEndpoints {
  rest: string;
  wsApi: string;
  streams: string;
  site: string;
}

/**
 * The endpoints from the broker's settings, checked against the list: the test network's own by
 * default; `TESTNET_REST_URL`, `TESTNET_WS_API_URL` and `TESTNET_STREAMS_URL` may point at a stand-in.
 */
export function testnetEndpoints(o: { rest?: string; wsApi?: string; streams?: string }): TestnetEndpoints {
  const e: TestnetEndpoints = {
    rest: (o.rest ?? BINANCE_TESTNET.rest).replace(/\/+$/, ''),
    wsApi: o.wsApi ?? BINANCE_TESTNET.wsApi,
    streams: (o.streams ?? BINANCE_TESTNET.streams).replace(/\/+$/, ''),
    site: BINANCE_TESTNET.site,
  };
  assertTestUrl(e.rest);
  assertTestUrl(e.wsApi);
  assertTestUrl(e.streams);
  return e;
}
