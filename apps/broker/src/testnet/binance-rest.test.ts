import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { BinanceRest, classify, pairRules, VenueError, venueLimits } from './binance-rest.js';
import { RateBudget } from './budget.js';
import { TestHostRefused } from './hosts.js';

/** A production address from its parts (the no-trading check refuses one written out in the adapter). */
const prod = (scheme: string, host: string, domain: string, path = '') =>
  `${scheme}://${host}.${domain}${path}`;

const user = generateKeyPairSync('ed25519');
const keys = { apiKey: 'K'.repeat(64), privateKey: user.privateKey };
const BASE = 'http://127.0.0.1:18090';

interface Seen {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

function fakeFetch(answer: (s: Seen) => { status: number; body: unknown; headers?: Record<string, string> }) {
  const seen: Seen[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const s: Seen = {
      url: new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : null,
    };
    seen.push(s);
    const a = answer(s);
    return new Response(JSON.stringify(a.body), { status: a.status, headers: a.headers ?? {} });
  }) as typeof fetch;
  return { fetchFn, seen };
}

/** Checks a signed request as the venue does: the signature over the payload as sent, without it. */
function signatureValid(payload: string): boolean {
  const i = payload.lastIndexOf('&signature=');
  const signed = payload.slice(0, i);
  const signature = decodeURIComponent(payload.slice(i + '&signature='.length));
  return verify(null, Buffer.from(signed), user.publicKey, Buffer.from(signature, 'base64'));
}

describe('the test network REST client (ADR 027)', () => {
  it('refuses a production address before any request', () => {
    expect(
      () => new BinanceRest({ base: prod('https', 'api', 'binance.com'), budget: new RateBudget() }),
    ).toThrow(TestHostRefused);
  });

  it('signs a new order in the body with the user’s key, with the API key header and the venue’s time', async () => {
    const now = 1_763_800_000_000;
    const { fetchFn, seen } = fakeFetch((s) =>
      s.url.pathname === '/api/v3/time'
        ? { status: 200, body: { serverTime: now + 1_500 } }
        : {
            status: 200,
            body: {
              symbol: 'BTCUSDT',
              orderId: 7,
              clientOrderId: 'c',
              transactTime: now,
              executedQty: '0.00100000',
              cummulativeQuoteQty: '60.01000000',
              status: 'FILLED',
              fills: [
                {
                  price: '60010.00000000',
                  qty: '0.00100000',
                  commission: '0',
                  commissionAsset: 'BTC',
                  tradeId: 9,
                },
              ],
            },
            headers: { 'x-mbx-used-weight-1m': '3', 'x-mbx-order-count-10s': '1' },
          },
    );
    const budget = new RateBudget(undefined, () => now);
    const rest = new BinanceRest({ base: BASE, budget, now: () => now, fetch: fetchFn });
    expect(await rest.syncTime()).toBe(1_500);
    const res = await rest.placeOrder(keys, 'user-1', {
      symbol: 'BTCUSDT',
      side: 'BUY',
      type: 'MARKET',
      quantity: '0.001',
      newClientOrderId: '019a7600-0000-7000-8000-000000000001',
      newOrderRespType: 'FULL',
    });
    expect(res.fills).toHaveLength(1);
    const post = seen[1]!;
    expect(post.method).toBe('POST');
    expect(post.url.pathname).toBe('/api/v3/order');
    expect(post.url.search).toBe('');
    expect(post.headers['X-MBX-APIKEY']).toBe(keys.apiKey);
    expect(post.headers['content-type']).toBe('application/x-www-form-urlencoded');
    const params = new URLSearchParams(post.body!);
    expect(Object.fromEntries(params)).toMatchObject({
      symbol: 'BTCUSDT',
      side: 'BUY',
      type: 'MARKET',
      quantity: '0.001',
      newClientOrderId: '019a7600-0000-7000-8000-000000000001',
      newOrderRespType: 'FULL',
      recvWindow: '10000',
      timestamp: String(now + 1_500),
    });
    expect(signatureValid(post.body!)).toBe(true);
    expect(budget.weightUsed()).toBe(3);
  });

  it('signs queries in the address, percent-encoded as sent', async () => {
    const { fetchFn, seen } = fakeFetch(() => ({
      status: 200,
      body: {
        symbol: 'BTCUSDT',
        orderId: 7,
        clientOrderId: 'c',
        price: '1',
        origQty: '1',
        executedQty: '0',
        cummulativeQuoteQty: '0',
        status: 'NEW',
        type: 'LIMIT',
        side: 'BUY',
        time: 1,
        updateTime: 1,
      },
    }));
    const rest = new BinanceRest({ base: BASE, budget: new RateBudget(), fetch: fetchFn });
    await rest.getOrder(keys, 'user-1', 'BTCUSDT', 'id with space');
    const get = seen[0]!;
    expect(get.method).toBe('GET');
    expect(get.body).toBeNull();
    const query = get.url.search.slice(1);
    expect(query).toContain('origClientOrderId=id+with+space');
    expect(signatureValid(query)).toBe(true);
  });

  it('says whether the venue may have acted on a failed request', async () => {
    const cases: [number, unknown, string | null, VenueError['kind'], boolean][] = [
      [
        400,
        { code: -2010, msg: 'Account has insufficient balance for requested action.' },
        null,
        'rejected',
        true,
      ],
      [400, { code: -1013, msg: 'Filter failure: LOT_SIZE' }, null, 'rejected', true],
      [400, { code: -2013, msg: 'Order does not exist.' }, null, 'not_found', true],
      [400, { code: -2011, msg: 'Unknown order sent.' }, null, 'not_found', true],
      [401, { code: -2015, msg: 'Invalid API-key, IP, or permissions for action.' }, null, 'auth', true],
      [
        400,
        { code: -1021, msg: 'Timestamp for this request is outside of the recvWindow.' },
        null,
        'clock',
        true,
      ],
      [400, { code: -1022, msg: 'Signature for this request is not valid.' }, null, 'signature', true],
      [429, { code: -1003, msg: 'Too much request weight used' }, '12', 'rate_limited', true],
      [418, { code: -1003, msg: 'Way too much request weight used; IP banned' }, '120', 'banned', true],
      [
        500,
        { code: -1007, msg: 'Timeout waiting for response from backend server.' },
        null,
        'unknown',
        false,
      ],
      [503, null, null, 'unknown', false],
    ];
    for (const [status, body, retry, kind, notProcessed] of cases) {
      const budget = new RateBudget();
      const e = classify(status, body, retry, budget);
      expect(e.kind, `${status} ${JSON.stringify(body)}`).toBe(kind);
      expect(e.notProcessed).toBe(notProcessed);
      if (retry) expect(budget.blocked).toBeGreaterThan(Number(retry) * 1000 - 1000);
    }
    // No answer at all: unknown, never "not sent".
    const rest = new BinanceRest({
      base: BASE,
      budget: new RateBudget(),
      fetch: () => Promise.reject(new TypeError('fetch failed')),
    });
    const err = await rest.account(keys, 'user-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VenueError);
    expect((err as VenueError).kind).toBe('unknown');
  });

  it('reads the pairs’ rules and the venue’s limits from exchangeInfo', () => {
    const info = {
      rateLimits: [
        { rateLimitType: 'REQUEST_WEIGHT', interval: 'MINUTE', intervalNum: 1, limit: 6000 },
        { rateLimitType: 'ORDERS', interval: 'SECOND', intervalNum: 10, limit: 50 },
        { rateLimitType: 'ORDERS', interval: 'DAY', intervalNum: 1, limit: 160000 },
      ],
      symbols: [
        {
          symbol: 'BTCUSDT',
          status: 'TRADING',
          baseAsset: 'BTC',
          quoteAsset: 'USDT',
          filters: [
            { filterType: 'PRICE_FILTER', minPrice: '0.01', maxPrice: '1000000', tickSize: '0.01' },
            { filterType: 'LOT_SIZE', minQty: '0.00001', maxQty: '9000', stepSize: '0.00001' },
            { filterType: 'NOTIONAL', minNotional: '5.00000000', applyMinToMarket: true },
          ],
        },
      ],
    };
    expect(pairRules(info.symbols[0]!)).toEqual({
      tickSize: '0.01',
      stepSize: '0.00001',
      minQty: '0.00001',
      maxQty: '9000',
      minNotional: '5.00000000',
    });
    expect(venueLimits(info, { weightPerMinute: 1, ordersPer10s: 1, ordersPerDay: 1 })).toEqual({
      weightPerMinute: 6000,
      ordersPer10s: 50,
      ordersPerDay: 160000,
    });
    expect(
      venueLimits({ rateLimits: [], symbols: [] }, { weightPerMinute: 1, ordersPer10s: 2, ordersPerDay: 3 }),
    ).toEqual({
      weightPerMinute: 1,
      ordersPer10s: 2,
      ordersPerDay: 3,
    });
  });
});
