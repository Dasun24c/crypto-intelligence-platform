import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket, { type RawData } from 'ws';
import { DEFAULT_SYMBOLS, startSim, type TestnetSim } from './sim.ts';

/**
 * The local stand-in of Binance's Spot Test Network, exercised with a small client built from Binance's
 * rules: REST signatures cover the query string followed directly by the body; a WebSocket API logon is
 * signed over its parameters sorted by name. Everything stays on 127.0.0.1.
 */

let frozen: number | null = null;
/** The venue's clock and the client's: real time, unless a test freezes it to start in a fresh rate-limit window. */
const now = () => frozen ?? Date.now();

interface Creds {
  apiKey: string;
  privateKey: KeyObject;
}

interface Reply {
  status: number;
  headers: Headers;
  body: any;
}

interface CallOptions {
  /** Default: the main test key; null sends an unsigned public request. */
  creds?: Creds | null;
  timestamp?: number;
  badSignature?: boolean;
  /** Default: the shared stand-in. */
  on?: TestnetSim;
}

let sim: TestnetSim;
let main: Creds;

function keyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { pem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), privateKey };
}

function register(target: TestnetSim, canTrade = true): Creds {
  const { pem, privateKey } = keyPair();
  return { apiKey: target.registerKey(pem, { canTrade }), privateKey };
}

function signature(payload: string, key: KeyObject): string {
  return sign(null, Buffer.from(payload), key).toString('base64');
}

async function rest(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  params: Record<string, string | number> = {},
  o: CallOptions = {},
): Promise<Reply> {
  const target = o.on ?? sim;
  const creds = o.creds === undefined ? main : o.creds;
  const query = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  const headers: Record<string, string> = {};
  let encoded = query.toString();
  if (creds !== null) {
    query.set('timestamp', String(o.timestamp ?? now()));
    const payload = query.toString();
    const sig = signature(o.badSignature ? `${payload}&tampered=1` : payload, creds.privateKey);
    encoded = `${payload}&signature=${encodeURIComponent(sig)}`;
    headers['X-MBX-APIKEY'] = creds.apiKey;
  }
  let url = `${target.url}${path}`;
  let body: string | undefined;
  if (method === 'POST') {
    body = encoded;
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
  } else if (encoded !== '') url += `?${encoded}`;
  const res = await fetch(url, { method, headers, body });
  const raw = await res.text();
  return { status: res.status, headers: res.headers, body: raw === '' ? null : JSON.parse(raw) };
}

const order = (params: Record<string, string | number>, o: CallOptions = {}) =>
  rest('POST', '/api/v3/order', params, o);
const publicGet = (path: string, params: Record<string, string | number> = {}, on?: TestnetSim) =>
  rest('GET', path, params, { creds: null, on });

/** A small resting buy well under the market: 0.001 BTC at 59000 locks 59 USDT. */
const LIMIT_BUY = {
  symbol: 'BTCUSDT',
  side: 'BUY',
  type: 'LIMIT',
  timeInForce: 'GTC',
  quantity: '0.001',
  price: '59000',
};

function text(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

interface ApiClient {
  ws: WebSocket;
  events: any[];
  /** Resolves with the close code. */
  closed: Promise<number>;
  pings: () => number;
  call: (method: string, params?: Record<string, unknown>) => Promise<any>;
  /** The first user-data message (`{subscriptionId, event}`) that matches, received already or within the timeout. */
  event: (match: (m: any) => boolean, timeoutMs?: number) => Promise<any>;
}

async function connectApi(target: TestnetSim = sim): Promise<ApiClient> {
  const ws = new WebSocket(`${target.url.replace('http://', 'ws://')}/ws-api/v3`);
  const replies = new Map<string, (m: any) => void>();
  const events: any[] = [];
  const waiting: { match: (m: any) => boolean; done: (m: any) => void }[] = [];
  let pings = 0;
  let next = 0;
  const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
  ws.on('error', () => undefined);
  ws.on('ping', () => {
    pings++;
  });
  ws.on('message', (data) => {
    const m = JSON.parse(text(data));
    if (m.event === undefined) {
      replies.get(String(m.id))?.(m);
      return;
    }
    events.push(m);
    for (const w of [...waiting])
      if (w.match(m)) {
        waiting.splice(waiting.indexOf(w), 1);
        w.done(m);
      }
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return {
    ws,
    events,
    closed,
    pings: () => pings,
    call: (method, params) =>
      new Promise((resolve) => {
        const id = `req-${++next}`;
        replies.set(id, resolve);
        ws.send(JSON.stringify({ id, method, params }));
      }),
    event: (match, timeoutMs = 5000) => {
      const seen = events.find(match);
      if (seen !== undefined) return Promise.resolve(seen);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('No matching user-data event')), timeoutMs);
        waiting.push({
          match,
          done: (m) => {
            clearTimeout(timer);
            resolve(m);
          },
        });
      });
    },
  };
}

function logon(c: ApiClient, creds: Creds = main, extra: Record<string, string | number> = {}) {
  const params: Record<string, string | number> = { apiKey: creds.apiKey, timestamp: now(), ...extra };
  const payload = Object.keys(params)
    .sort()
    .map((k) => `${k}=${String(params[k])}`)
    .join('&');
  return c.call('session.logon', { ...params, signature: signature(payload, creds.privateKey) });
}

async function subscribed(target: TestnetSim, creds: Creds): Promise<ApiClient> {
  const c = await connectApi(target);
  expect((await logon(c, creds)).status).toBe(200);
  expect((await c.call('userDataStream.subscribe')).status).toBe(200);
  return c;
}

const report = (orderId: number, x: string) => (m: any) =>
  m.event.e === 'executionReport' && m.event.i === orderId && m.event.x === x;
const position = (asset: string, locked: string) => (m: any) =>
  m.event.e === 'outboundAccountPosition' &&
  m.event.B.some((b: { a: string; l: string }) => b.a === asset && b.l === locked) === true;

// prettier-ignore
const EXECUTION_REPORT_KEYS = [
  'e', 'E', 's', 'c', 'S', 'o', 'f', 'q', 'p', 'P', 'F', 'g', 'C', 'x', 'X', 'r', 'i',
  'l', 'z', 'L', 'n', 'N', 'T', 't', 'I', 'w', 'm', 'M', 'O', 'Z', 'Y', 'Q', 'W', 'V',
];

/** Settles with 'answered' or 'failed' (the connection was closed without an answer). */
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'answered',
    () => 'failed',
  );

beforeAll(async () => {
  sim = await startSim({ port: 0, now, pingIntervalMs: 100, marketDataIntervalMs: 100 });
  main = register(sim);
});

afterAll(async () => {
  await sim.close();
});

describe('Binance Spot Test Network stand-in', () => {
  it('serves time, exchangeInfo, depth and bookTicker, with the used weight on every answer', async () => {
    sim.reset();
    const time = await publicGet('/api/v3/time');
    expect(time.status).toBe(200);
    expect(Math.abs(time.body.serverTime - Date.now())).toBeLessThan(5_000);
    expect(Number(time.headers.get('x-mbx-used-weight-1m'))).toBeGreaterThan(0);

    const info = await publicGet('/api/v3/exchangeInfo');
    expect(info.body.timezone).toBe('UTC');
    expect(info.body.symbols.map((s: { symbol: string }) => s.symbol)).toEqual([
      'BTCUSDT',
      'ETHUSDT',
      'SOLUSDT',
      'PAXGUSDT',
    ]);
    expect(info.body.rateLimits).toEqual([
      { rateLimitType: 'REQUEST_WEIGHT', interval: 'MINUTE', intervalNum: 1, limit: 6000 },
      { rateLimitType: 'ORDERS', interval: 'SECOND', intervalNum: 10, limit: 50 },
      { rateLimitType: 'ORDERS', interval: 'DAY', intervalNum: 1, limit: 160_000 },
      { rateLimitType: 'RAW_REQUESTS', interval: 'MINUTE', intervalNum: 5, limit: 300_000 },
    ]);
    const btc = info.body.symbols[0];
    expect(btc).toMatchObject({
      status: 'TRADING',
      baseAsset: 'BTC',
      quoteAsset: 'USDT',
      orderTypes: ['LIMIT', 'LIMIT_MAKER', 'MARKET'],
      quoteOrderQtyMarketAllowed: true,
      permissionSets: [['SPOT']],
      defaultSelfTradePreventionMode: 'NONE',
    });
    expect(btc.filters).toContainEqual({
      filterType: 'PRICE_FILTER',
      minPrice: '0.01000000',
      maxPrice: '1000000.00000000',
      tickSize: '0.01000000',
    });
    expect(btc.filters).toContainEqual({
      filterType: 'LOT_SIZE',
      minQty: '0.00001000',
      maxQty: '9000.00000000',
      stepSize: '0.00001000',
    });
    expect(btc.filters).toContainEqual(
      expect.objectContaining({ filterType: 'NOTIONAL', minNotional: '5.00000000', applyMinToMarket: true }),
    );
    const one = await publicGet('/api/v3/exchangeInfo', { symbol: 'ETHUSDT' });
    expect(one.body.symbols.map((s: { symbol: string }) => s.symbol)).toEqual(['ETHUSDT']);
    const two = await publicGet('/api/v3/exchangeInfo', { symbols: '["SOLUSDT","PAXGUSDT"]' });
    expect(two.body.symbols.map((s: { symbol: string }) => s.symbol)).toEqual(['SOLUSDT', 'PAXGUSDT']);
    expect(await publicGet('/api/v3/exchangeInfo', { symbol: 'DOGEUSDT' })).toMatchObject({
      status: 400,
      body: { code: -1121, msg: 'Invalid symbol.' },
    });

    const depth = await publicGet('/api/v3/depth', { symbol: 'BTCUSDT', limit: 5 });
    expect(depth.body.lastUpdateId).toEqual(expect.any(Number));
    expect(depth.body.bids).toHaveLength(5);
    expect(depth.body.bids[0]).toEqual(['59990.00000000', '0.05000000']);
    expect(depth.body.asks[0]).toEqual(['60010.00000000', '0.05000000']);
    expect(depth.body.asks[4]).toEqual(['60050.00000000', '0.25000000']);
    expect((await publicGet('/api/v3/depth', { symbol: 'BTCUSDT' })).body.asks).toHaveLength(10);
    expect((await publicGet('/api/v3/ticker/bookTicker', { symbol: 'BTCUSDT' })).body).toEqual({
      symbol: 'BTCUSDT',
      bidPrice: '59990.00000000',
      bidQty: '0.05000000',
      askPrice: '60010.00000000',
      askQty: '0.05000000',
    });
    expect(DEFAULT_SYMBOLS.every((s) => s.bids.length === 10 && s.asks.length === 10)).toBe(true);
  });

  it('takes a resting limit buy through NEW, a partial fill and a cancel, over REST and the WebSocket API', async () => {
    sim.reset();
    const c = await connectApi();
    const logged = await logon(c);
    expect(logged).toMatchObject({
      status: 200,
      result: { apiKey: main.apiKey, returnRateLimits: true, userDataStream: false },
    });
    expect(logged.rateLimits).toEqual([
      expect.objectContaining({
        rateLimitType: 'REQUEST_WEIGHT',
        interval: 'MINUTE',
        intervalNum: 1,
        limit: 6000,
      }),
    ]);
    expect(await c.call('userDataStream.subscribe')).toMatchObject({
      status: 200,
      result: { subscriptionId: 0 },
    });
    expect((await c.call('session.status')).result.userDataStream).toBe(true);

    const placed = await order({ ...LIMIT_BUY, price: '59995', newClientOrderId: 'life-1' });
    expect(placed.status).toBe(200);
    expect(placed.headers.get('x-mbx-order-count-10s')).toMatch(/^\d+$/);
    expect(placed.headers.get('x-mbx-order-count-1d')).toMatch(/^\d+$/);
    expect(placed.body).toMatchObject({
      symbol: 'BTCUSDT',
      orderListId: -1,
      clientOrderId: 'life-1',
      price: '59995.00000000',
      origQty: '0.00100000',
      executedQty: '0.00000000',
      cummulativeQuoteQty: '0.00000000',
      status: 'NEW',
      timeInForce: 'GTC',
      type: 'LIMIT',
      side: 'BUY',
      selfTradePreventionMode: 'NONE',
      fills: [],
    });
    const id: number = placed.body.orderId;

    const created = await c.event(report(id, 'NEW'));
    expect(Object.keys(created.event).sort()).toEqual([...EXECUTION_REPORT_KEYS].sort());
    expect(created).toMatchObject({
      subscriptionId: 0,
      event: {
        s: 'BTCUSDT',
        c: 'life-1',
        S: 'BUY',
        o: 'LIMIT',
        f: 'GTC',
        q: '0.00100000',
        p: '59995.00000000',
        X: 'NEW',
        l: '0.00000000',
        z: '0.00000000',
        t: -1,
        w: true,
        C: '',
      },
    });
    const locked = await c.event(position('USDT', '59.99500000'));
    expect(locked.event.B).toContainEqual({ a: 'USDT', f: '9940.00500000', l: '59.99500000' });
    expect(c.events.indexOf(locked)).toBeGreaterThan(c.events.indexOf(created));
    expect((await publicGet('/api/v3/ticker/bookTicker', { symbol: 'BTCUSDT' })).body).toMatchObject({
      bidPrice: '59995.00000000',
      bidQty: '0.00100000',
    });

    // A third party sells into the resting order: a partial fill at its price.
    sim.trade('BTCUSDT', 'SELL', '0.0004', '59995');
    const traded = await c.event(report(id, 'TRADE'));
    expect(traded.event).toMatchObject({
      X: 'PARTIALLY_FILLED',
      l: '0.00040000',
      L: '59995.00000000',
      z: '0.00040000',
      Y: '23.99800000',
      Z: '23.99800000',
      n: '0.00000000',
      N: 'BTC',
      m: true,
      w: true,
    });
    expect(traded.event.t).toBeGreaterThan(0);
    const afterFill = await c.event(position('USDT', '35.99700000'));
    expect(afterFill.event.B).toContainEqual({ a: 'BTC', f: '1.00040000', l: '0.00000000' });

    expect((await rest('GET', '/api/v3/order', { symbol: 'BTCUSDT', orderId: id })).body).toMatchObject({
      orderId: id,
      clientOrderId: 'life-1',
      status: 'PARTIALLY_FILLED',
      executedQty: '0.00040000',
      cummulativeQuoteQty: '23.99800000',
      stopPrice: '0.00000000',
      icebergQty: '0.00000000',
      isWorking: true,
      origQuoteOrderQty: '0.00000000',
    });
    const byClientId = await rest('GET', '/api/v3/order', { symbol: 'BTCUSDT', origClientOrderId: 'life-1' });
    expect(byClientId.body.orderId).toBe(id);
    const open = await rest('GET', '/api/v3/openOrders', { symbol: 'BTCUSDT' });
    expect(open.body.map((o: { orderId: number }) => o.orderId)).toEqual([id]);

    const cancelled = await rest('DELETE', '/api/v3/order', {
      symbol: 'BTCUSDT',
      origClientOrderId: 'life-1',
      newClientOrderId: 'cancel-1',
    });
    expect(cancelled).toMatchObject({
      status: 200,
      body: {
        symbol: 'BTCUSDT',
        origClientOrderId: 'life-1',
        orderId: id,
        orderListId: -1,
        clientOrderId: 'cancel-1',
        price: '59995.00000000',
        origQty: '0.00100000',
        executedQty: '0.00040000',
        cummulativeQuoteQty: '23.99800000',
        status: 'CANCELED',
        timeInForce: 'GTC',
        type: 'LIMIT',
        side: 'BUY',
      },
    });
    const gone = await c.event(report(id, 'CANCELED'));
    expect(gone.event).toMatchObject({ c: 'cancel-1', C: 'life-1', X: 'CANCELED', w: false, t: -1 });
    const unlocked = await c.event(position('USDT', '0.00000000'));
    expect(unlocked.event.B).toContainEqual({ a: 'USDT', f: '9976.00200000', l: '0.00000000' });
    expect(c.events.indexOf(unlocked)).toBeGreaterThan(c.events.indexOf(gone));

    // 10000 - 0.0004 x 59995, exactly.
    expect(sim.balances(main.apiKey)).toEqual(
      expect.arrayContaining([
        { asset: 'USDT', free: '9976.00200000', locked: '0.00000000' },
        { asset: 'BTC', free: '1.00040000', locked: '0.00000000' },
      ]),
    );
    expect(await rest('DELETE', '/api/v3/order', { symbol: 'BTCUSDT', orderId: id })).toMatchObject({
      status: 400,
      body: { code: -2011, msg: 'Unknown order sent.' },
    });
    expect(sim.orders(main.apiKey)).toEqual([
      expect.objectContaining({
        orderId: id,
        status: 'CANCELED',
        executedQty: '0.00040000',
        clientOrderId: 'life-1',
      }),
    ]);
    const all = await rest('GET', '/api/v3/allOrders', { symbol: 'BTCUSDT' });
    expect(all.body.map((o: { status: string }) => o.status)).toEqual(['CANCELED']);
    c.ws.close();
  });

  it('walks two levels with a market buy (FULL fills), moves balances exactly and lists the trades', async () => {
    sim.reset();
    const bought = await order({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.1' });
    expect(bought.body).toMatchObject({
      status: 'FILLED',
      type: 'MARKET',
      timeInForce: 'GTC',
      price: '0.00000000',
      origQty: '0.10000000',
      executedQty: '0.10000000',
      cummulativeQuoteQty: '6001.50000000',
    });
    const firstTrade: number = bought.body.fills[0].tradeId;
    expect(bought.body.fills).toEqual([
      {
        price: '60010.00000000',
        qty: '0.05000000',
        commission: '0.00000000',
        commissionAsset: 'BTC',
        tradeId: firstTrade,
      },
      {
        price: '60020.00000000',
        qty: '0.05000000',
        commission: '0.00000000',
        commissionAsset: 'BTC',
        tradeId: firstTrade + 1,
      },
    ]);
    const account = await rest('GET', '/api/v3/account', { omitZeroBalances: 'true' });
    expect(account.body).toMatchObject({
      makerCommission: 0,
      takerCommission: 0,
      commissionRates: {
        maker: '0.00000000',
        taker: '0.00000000',
        buyer: '0.00000000',
        seller: '0.00000000',
      },
      canTrade: true,
      canWithdraw: false,
      accountType: 'SPOT',
      permissions: ['SPOT'],
      uid: expect.any(Number),
    });
    expect(account.body.balances).toEqual(
      expect.arrayContaining([
        { asset: 'USDT', free: '3998.50000000', locked: '0.00000000' },
        { asset: 'BTC', free: '1.10000000', locked: '0.00000000' },
      ]),
    );
    // The first ask level is consumed and not replenished; the second is partly taken.
    expect((await publicGet('/api/v3/depth', { symbol: 'BTCUSDT', limit: 2 })).body.asks).toEqual([
      ['60020.00000000', '0.05000000'],
      ['60030.00000000', '0.15000000'],
    ]);
    const trades = await rest('GET', '/api/v3/myTrades', { symbol: 'BTCUSDT', orderId: bought.body.orderId });
    expect(trades.body).toEqual([
      {
        symbol: 'BTCUSDT',
        id: firstTrade,
        orderId: bought.body.orderId,
        orderListId: -1,
        price: '60010.00000000',
        qty: '0.05000000',
        quoteQty: '3000.50000000',
        commission: '0.00000000',
        commissionAsset: 'BTC',
        time: expect.any(Number),
        isBuyer: true,
        isMaker: false,
        isBestMatch: true,
      },
      expect.objectContaining({ id: firstTrade + 1, price: '60020.00000000', quoteQty: '3001.00000000' }),
    ]);

    // IOC fills what crosses and expires the rest; FOK fills all or nothing.
    const ioc = await order({
      ...LIMIT_BUY,
      side: 'SELL',
      timeInForce: 'IOC',
      quantity: '0.1',
      price: '59990',
    });
    expect(ioc.body).toMatchObject({
      status: 'EXPIRED',
      executedQty: '0.05000000',
      cummulativeQuoteQty: '2999.50000000',
    });
    const fok = await order({
      ...LIMIT_BUY,
      side: 'SELL',
      timeInForce: 'FOK',
      quantity: '0.2',
      price: '59980',
    });
    expect(fok.body).toMatchObject({ status: 'EXPIRED', executedQty: '0.00000000', fills: [] });
    // A market sell for an amount of the quote asset.
    const byQuote = await order({ symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', quoteOrderQty: '599.8' });
    expect(byQuote.body).toMatchObject({
      status: 'FILLED',
      origQty: '0.01000000',
      executedQty: '0.01000000',
      origQuoteOrderQty: '599.80000000',
      cummulativeQuoteQty: '599.80000000',
    });
    // A market buy larger than the book takes what there is and expires the rest.
    sim.setBook('SOLUSDT', [['149', '1']], [['151', '1']]);
    const thin = await order({ symbol: 'SOLUSDT', side: 'BUY', type: 'MARKET', quantity: '2' });
    expect(thin.body).toMatchObject({
      status: 'EXPIRED',
      origQty: '2.00000000',
      executedQty: '1.00000000',
      cummulativeQuoteQty: '151.00000000',
    });
    expect((await publicGet('/api/v3/depth', { symbol: 'SOLUSDT' })).body.asks).toEqual([]);

    // 10000 - 6001.5 + 2999.5 + 599.8 - 151; 1 + 0.1 - 0.05 - 0.01; 100 + 1.
    expect(sim.balances(main.apiKey)).toEqual(
      expect.arrayContaining([
        { asset: 'USDT', free: '7446.80000000', locked: '0.00000000' },
        { asset: 'BTC', free: '1.04000000', locked: '0.00000000' },
        { asset: 'SOL', free: '101.00000000', locked: '0.00000000' },
      ]),
    );
  });

  it('refuses duplicate client order ids, filter failures and orders beyond the free balance', async () => {
    sim.reset();
    expect((await order({ ...LIMIT_BUY, newClientOrderId: 'dup-1' })).status).toBe(200);
    expect(await order({ ...LIMIT_BUY, newClientOrderId: 'dup-1' })).toMatchObject({
      status: 400,
      body: { code: -2010, msg: 'Duplicate order sent.' },
    });
    const failure = (filter: string) => ({
      status: 400,
      body: { code: -1013, msg: `Filter failure: ${filter}` },
    });
    expect(await order({ ...LIMIT_BUY, price: '59000.005' })).toMatchObject(failure('PRICE_FILTER'));
    expect(await order({ ...LIMIT_BUY, quantity: '0.000015' })).toMatchObject(failure('LOT_SIZE'));
    expect(await order({ ...LIMIT_BUY, quantity: '10000' })).toMatchObject(failure('LOT_SIZE'));
    expect(await order({ ...LIMIT_BUY, quantity: '0.00001' })).toMatchObject(failure('NOTIONAL'));
    expect(
      await order({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.00001' }),
    ).toMatchObject(failure('NOTIONAL'));
    const insufficient = {
      status: 400,
      body: { code: -2010, msg: 'Account has insufficient balance for requested action.' },
    };
    // 59 USDT are locked by dup-1, so 0.1694 x 59000 = 9994.6 is more than the 9941 free.
    expect(await order({ ...LIMIT_BUY, quantity: '0.1694' })).toMatchObject(insufficient);
    expect(await order({ symbol: 'BTCUSDT', side: 'SELL', type: 'MARKET', quantity: '2' })).toMatchObject(
      insufficient,
    );
    expect(
      await order({ symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', quantity: '0.001', price: '59000' }),
    ).toMatchObject({
      status: 400,
      body: {
        code: -1102,
        msg: "Mandatory parameter 'timeInForce' was not sent, was empty/null, or malformed.",
      },
    });
    expect(await order({ ...LIMIT_BUY, symbol: 'DOGEUSDT' })).toMatchObject({
      status: 400,
      body: { code: -1121 },
    });
    expect(await order({ ...LIMIT_BUY, quantity: '0.0010000001' })).toMatchObject({
      status: 400,
      body: { code: -1111 },
    });
    expect(sim.orders(main.apiKey)).toHaveLength(1);
    // Once dup-1 is cancelled its client order id may be used again.
    expect(
      (await rest('DELETE', '/api/v3/order', { symbol: 'BTCUSDT', origClientOrderId: 'dup-1' })).status,
    ).toBe(200);
    expect((await order({ ...LIMIT_BUY, newClientOrderId: 'dup-1' })).status).toBe(200);
    expect(
      (await rest('GET', '/api/v3/order', { symbol: 'BTCUSDT', origClientOrderId: 'dup-1' })).body.status,
    ).toBe('NEW');
  });

  it('checks API keys, Ed25519 signatures over the query string and body, and the recvWindow', async () => {
    const account = (o: CallOptions) => rest('GET', '/api/v3/account', {}, o);
    expect(await account({ creds: { apiKey: 'x'.repeat(64), privateKey: main.privateKey } })).toMatchObject({
      status: 401,
      body: { code: -2015, msg: 'Invalid API-key, IP, or permissions for action.' },
    });
    expect(await account({ creds: { apiKey: '', privateKey: main.privateKey } })).toMatchObject({
      status: 401,
      body: { code: -2014 },
    });
    expect(await account({ badSignature: true })).toMatchObject({
      status: 400,
      body: { code: -1022, msg: 'Signature for this request is not valid.' },
    });
    const other = keyPair();
    expect(await account({ creds: { apiKey: main.apiKey, privateKey: other.privateKey } })).toMatchObject({
      status: 400,
      body: { code: -1022 },
    });
    expect(await account({ timestamp: now() - 10_000 })).toMatchObject({
      status: 400,
      body: { code: -1021, msg: 'Timestamp for this request is outside of the recvWindow.' },
    });
    expect(await account({ timestamp: now() + 2_000 })).toMatchObject({ status: 400, body: { code: -1021 } });
    expect(
      (await rest('GET', '/api/v3/account', { recvWindow: 20_000 }, { timestamp: now() - 10_000 })).status,
    ).toBe(200);

    // A key without trading permission reads but may not trade.
    const readOnly = register(sim, false);
    expect((await account({ creds: readOnly })).body.canTrade).toBe(false);
    expect(await order(LIMIT_BUY, { creds: readOnly })).toMatchObject({ status: 401, body: { code: -2015 } });

    expect(await rest('GET', '/api/v3/order', { symbol: 'BTCUSDT', orderId: 999_999 })).toMatchObject({
      status: 400,
      body: { code: -2013, msg: 'Order does not exist.' },
    });
    expect(
      await rest('GET', '/api/v3/order', { symbol: 'BTCUSDT', origClientOrderId: 'never-sent' }),
    ).toMatchObject({ status: 400, body: { code: -2013 } });

    // The signed payload is the query string followed directly by the body, with no separator.
    const query = 'symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=GTC';
    const send = (bodyWithoutSignature: string, signed: string) =>
      fetch(`${sim.url}/api/v3/order?${query}`, {
        method: 'POST',
        headers: { 'X-MBX-APIKEY': main.apiKey, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `${bodyWithoutSignature}&signature=${encodeURIComponent(signature(signed, main.privateKey))}`,
      });
    const split = `quantity=0.001&price=50000&newClientOrderId=split-1&timestamp=${now()}`;
    const accepted = await send(split, query + split);
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ clientOrderId: 'split-1', status: 'NEW' });
    const joined = `quantity=0.001&price=50000&newClientOrderId=split-2&timestamp=${now()}`;
    const refused = await send(joined, `${query}&${joined}`);
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ code: -1022, msg: 'Signature for this request is not valid.' });
  });

  it('logs on to the WebSocket API with Ed25519, refuses bad logons, and sends ping frames', async () => {
    const c = await connectApi();
    expect((await c.call('session.status')).result).toMatchObject({ apiKey: null, userDataStream: false });
    expect(await c.call('userDataStream.subscribe')).toMatchObject({ status: 401, error: { code: -2015 } });
    const forged = await c.call('session.logon', {
      apiKey: main.apiKey,
      timestamp: now(),
      signature: signature('something else', main.privateKey),
    });
    expect(forged).toMatchObject({
      status: 400,
      error: { code: -1022, msg: 'Signature for this request is not valid.' },
    });
    expect(await logon(c, { apiKey: 'y'.repeat(64), privateKey: main.privateKey })).toMatchObject({
      status: 401,
      error: { code: -2015 },
    });
    expect(await logon(c, main, { timestamp: now() - 60_000 })).toMatchObject({
      status: 400,
      error: { code: -1021 },
    });
    // recvWindow is signed too: every parameter but the signature, sorted by name.
    expect(await logon(c, main, { recvWindow: 10_000 })).toMatchObject({
      status: 200,
      result: {
        apiKey: main.apiKey,
        authorizedSince: expect.any(Number),
        connectedSince: expect.any(Number),
      },
    });
    expect(await c.call('time')).toMatchObject({ status: 200, result: { serverTime: expect.any(Number) } });
    expect(await c.call('ping')).toMatchObject({ status: 200, result: {} });
    expect(await c.call('order.place', {})).toMatchObject({ status: 400, error: { code: -1100 } });
    await expect.poll(() => c.pings(), { timeout: 3_000 }).toBeGreaterThan(1);
    expect((await c.call('session.logout')).result).toMatchObject({ apiKey: null, userDataStream: false });
    expect(sim.requests()).toContainEqual(
      expect.objectContaining({ method: 'session.logon', path: '/ws-api/v3' }),
    );
    c.ws.close();
  });

  it('refuses a request id it cannot echo (a dot in it) with -1135, then closes the connection (1008), as the venue does', async () => {
    // Integer ids and 1–36 of [A-Za-z0-9_-] are answered as usual.
    const ok = await connectApi();
    for (const id of [7, 'session-logon-1', 'a_b-C9'.padEnd(36, 'x')]) {
      const answer = new Promise<any>((resolve) =>
        ok.ws.once('message', (d) => resolve(JSON.parse(text(d)))),
      );
      ok.ws.send(JSON.stringify({ id, method: 'ping' }));
      expect(await answer).toMatchObject({ id, status: 200 });
    }
    ok.ws.close();
    for (const id of ['session.logon-1', 'x'.repeat(37), '', 1.5]) {
      const c = await connectApi();
      const answer = new Promise<any>((resolve) => c.ws.once('message', (d) => resolve(JSON.parse(text(d)))));
      c.ws.send(JSON.stringify({ id, method: 'ping' }));
      expect(await answer).toMatchObject({ id: null, status: 400, error: { code: -1135 } });
      expect(await c.closed).toBe(1008);
    }
  });

  it('answers the 51st order in 10 s with 429 -1015 and Retry-After, records it, and does not process it', async () => {
    const burst = register(sim);
    // Just after a 10-second boundary, so the burst sits in one window.
    frozen = Math.ceil(Date.now() / 10_000) * 10_000 + 100;
    try {
      const small = { ...LIMIT_BUY, quantity: '0.0001', price: '50000' };
      for (let i = 1; i <= 50; i++) {
        const r = await order(small, { creds: burst });
        expect(r.status).toBe(200);
        expect(r.headers.get('x-mbx-order-count-10s')).toBe(String(i));
      }
      const refused = await order(small, { creds: burst });
      expect(refused).toMatchObject({
        status: 429,
        body: { code: -1015, msg: 'Too many new orders; current limit is 50 orders per 10 SECOND.' },
      });
      expect(refused.headers.get('retry-after')).toBe('10');
      expect(sim.violations()).toContainEqual({ kind: 'orders10s', at: frozen, apiKey: burst.apiKey });
      expect(sim.orders(burst.apiKey)).toHaveLength(50);
      frozen += 10_000;
      expect((await order(small, { creds: burst })).headers.get('x-mbx-order-count-10s')).toBe('1');
    } finally {
      frozen = null;
    }
  });

  it('answers requests over the weight limit with 429 -1003 and Retry-After, without processing them', async () => {
    const small = await startSim({
      port: 0,
      now,
      rateLimits: { weightPerMinute: 30, ordersPer10s: 50, ordersPerDay: 160_000 },
    });
    frozen = Math.ceil(Date.now() / 60_000) * 60_000 + 500;
    try {
      const first = await publicGet('/api/v3/exchangeInfo', {}, small);
      expect(first.status).toBe(200);
      expect(first.headers.get('x-mbx-used-weight-1m')).toBe('20');
      const second = await publicGet('/api/v3/exchangeInfo', {}, small);
      expect(second).toMatchObject({
        status: 429,
        body: {
          code: -1003,
          msg: 'Too much request weight used; current limit is 30 request weight per 1 MINUTE.',
        },
      });
      expect(second.headers.get('retry-after')).toBe('60');
      expect(second.headers.get('x-mbx-used-weight-1m')).toBe('40');
      expect(small.violations()).toEqual([{ kind: 'weight', at: frozen, apiKey: null }]);
      frozen += 60_000;
      expect((await publicGet('/api/v3/time', {}, small)).headers.get('x-mbx-used-weight-1m')).toBe('1');
    } finally {
      frozen = null;
      await small.close();
    }
  });

  it('chaos drop-request: the connection closes before processing and no order is made', async () => {
    sim.chaos({ mode: 'drop-request' });
    await expect(order({ ...LIMIT_BUY, newClientOrderId: 'chaos-drop-request' })).rejects.toThrow();
    expect(sim.ordersByClientId('chaos-drop-request')).toEqual([]);
    expect(sim.requests()).toContainEqual(
      expect.objectContaining({ method: 'POST', path: '/api/v3/order', status: 0, apiKey: main.apiKey }),
    );
    // One-shot: the next order goes through.
    expect((await order({ ...LIMIT_BUY, newClientOrderId: 'chaos-after-drop' })).status).toBe(200);
  });

  it('chaos drop-response: the order is made but the answer never comes', async () => {
    sim.chaos({ mode: 'drop-response' });
    await expect(order({ ...LIMIT_BUY, newClientOrderId: 'chaos-drop-response' })).rejects.toThrow();
    expect(sim.ordersByClientId('chaos-drop-response')).toEqual([
      expect.objectContaining({ status: 'NEW', apiKey: main.apiKey, origQty: '0.00100000' }),
    ]);
  });

  it('chaos timeout-1007: the order is made and answered 500 with -1007', async () => {
    sim.chaos({ mode: 'timeout-1007' });
    expect(await order({ ...LIMIT_BUY, newClientOrderId: 'chaos-1007' })).toMatchObject({
      status: 500,
      body: {
        code: -1007,
        msg: 'Timeout waiting for response from backend server. Send status unknown; execution status unknown.',
      },
    });
    expect(sim.ordersByClientId('chaos-1007')).toHaveLength(1);
  });

  it('chaos error-503: answered 503 and not processed', async () => {
    sim.chaos({ mode: 'error-503' });
    const r = await order({ ...LIMIT_BUY, newClientOrderId: 'chaos-503' });
    expect(r.status).toBe(503);
    expect(r.body.code).toBe(-1008);
    expect(sim.ordersByClientId('chaos-503')).toEqual([]);
  });

  it('chaos cut-user-streams terminates every WebSocket API connection at once', async () => {
    const c = await subscribed(sim, main);
    const other = await connectApi();
    sim.chaos({ mode: 'cut-user-streams' });
    expect(await c.closed).toBe(1006);
    expect(await other.closed).toBe(1006);
    // A new connection works straight away.
    const again = await subscribed(sim, main);
    again.ws.close();
  });

  it('chaos blackhole: accepts but never answers for its duration, cuts WebSocket API connections, then recovers', async () => {
    const c = await connectApi();
    const started = Date.now();
    sim.chaos({ mode: 'blackhole', ms: 400 });
    expect(await c.closed).toBe(1006);
    const request = outcome(fetch(`${sim.url}/api/v3/time`));
    const upgrade = new Promise<string>((resolve) => {
      const ws = new WebSocket(`${sim.url.replace('http://', 'ws://')}/ws-api/v3`);
      ws.on('open', () => resolve('answered'));
      ws.on('error', () => resolve('failed'));
    });
    // The control endpoints stay available to the test.
    expect((await fetch(`${sim.url}/sim/health`)).status).toBe(200);
    expect(await request).toBe('failed');
    expect(await upgrade).toBe('failed');
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    expect((await publicGet('/api/v3/time')).status).toBe(200);
    expect(sim.requests()).toContainEqual(expect.objectContaining({ path: '/api/v3/time', status: 0 }));
    expect(sim.requests()).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/ws-api/v3', status: 0 }),
    );
  });

  it('reset wipes orders, trades and balances, keeps keys and closes WebSocket API connections', async () => {
    sim.reset();
    const c = await subscribed(sim, main);
    const resting = await order({ ...LIMIT_BUY, newClientOrderId: 'before-reset' });
    expect((await order({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.01' })).status).toBe(
      200,
    );
    sim.reset();
    expect(await c.closed).toBe(1006);
    expect(sim.orders()).toEqual([]);
    expect(sim.balances(main.apiKey)).toEqual([
      { asset: 'USDT', free: '10000.00000000', locked: '0.00000000' },
      { asset: 'BTC', free: '1.00000000', locked: '0.00000000' },
      { asset: 'ETH', free: '10.00000000', locked: '0.00000000' },
      { asset: 'SOL', free: '100.00000000', locked: '0.00000000' },
      { asset: 'PAXG', free: '5.00000000', locked: '0.00000000' },
      { asset: 'BNB', free: '1.00000000', locked: '0.00000000' },
    ]);
    expect(
      await rest('GET', '/api/v3/order', { symbol: 'BTCUSDT', orderId: resting.body.orderId }),
    ).toMatchObject({
      status: 400,
      body: { code: -2013 },
    });
    expect((await rest('GET', '/api/v3/myTrades', { symbol: 'BTCUSDT' })).body).toEqual([]);
    expect((await rest('GET', '/api/v3/openOrders', {})).body).toEqual([]);
    expect((await publicGet('/api/v3/depth', { symbol: 'BTCUSDT', limit: 1 })).body.asks).toEqual([
      ['60010.00000000', '0.05000000'],
    ]);
    // The key survives the reset.
    const after = await order({ ...LIMIT_BUY, newClientOrderId: 'after-reset' });
    expect(after.status).toBe(200);
    expect(after.body.orderId).toBeGreaterThan(resting.body.orderId);
  });

  it('offers its controls over HTTP for a containerised stand-in', async () => {
    const post = async (path: string, body: unknown) => {
      const r = await fetch(`${sim.url}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: (await r.json()) as any };
    };
    const get = async (path: string): Promise<unknown> => (await fetch(`${sim.url}${path}`)).json();
    expect(await get('/sim/health')).toEqual({ ok: true });
    expect(await post('/sim/reset', {})).toEqual({ status: 200, body: { ok: true } });
    const pair = keyPair();
    const registered = await post('/sim/keys', { publicKey: pair.pem });
    expect(registered.body.apiKey).toMatch(/^[A-Za-z0-9]{64}$/);
    const creds: Creds = { apiKey: registered.body.apiKey, privateKey: pair.privateKey };

    expect(
      await post('/sim/book', { symbol: 'ETHUSDT', bids: [['2900', '1']], asks: [['3100', '2']] }),
    ).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect((await publicGet('/api/v3/ticker/bookTicker', { symbol: 'ETHUSDT' })).body).toEqual({
      symbol: 'ETHUSDT',
      bidPrice: '2900.00000000',
      bidQty: '1.00000000',
      askPrice: '3100.00000000',
      askQty: '2.00000000',
    });
    const resting = await order(
      {
        symbol: 'ETHUSDT',
        side: 'SELL',
        type: 'LIMIT',
        timeInForce: 'GTC',
        quantity: '0.5',
        price: '3000',
        newClientOrderId: 'http-1',
      },
      { creds },
    );
    expect(resting.status).toBe(200);
    expect((await post('/sim/trade', { symbol: 'ETHUSDT', side: 'BUY', quantity: '0.2' })).status).toBe(200);
    expect(await get('/sim/orders?clientOrderId=http-1')).toEqual([
      expect.objectContaining({
        orderId: resting.body.orderId,
        apiKey: creds.apiKey,
        status: 'PARTIALLY_FILLED',
        executedQty: '0.20000000',
        cummulativeQuoteQty: '600.00000000',
      }),
    ]);
    expect(await get(`/sim/orders?apiKey=${creds.apiKey}`)).toHaveLength(1);
    expect(await get(`/sim/balances?apiKey=${creds.apiKey}`)).toEqual(
      expect.arrayContaining([
        { asset: 'ETH', free: '9.50000000', locked: '0.30000000' },
        { asset: 'USDT', free: '10600.00000000', locked: '0.00000000' },
      ]),
    );
    expect(await post('/sim/chaos', { mode: 'error-503' })).toEqual({ status: 200, body: { ok: true } });
    expect((await order(LIMIT_BUY, { creds })).status).toBe(503);
    expect((await post('/sim/chaos', { mode: 'sideways' })).status).toBe(400);
    expect((await post('/sim/chaos', { mode: 'blackhole' })).status).toBe(400);
    expect(
      (await post('/sim/book', { symbol: 'ETHUSDT', bids: [['3200', '1']], asks: [['3100', '1']] })).status,
    ).toBe(400);
    expect(await get('/sim/violations')).toEqual(sim.violations());
    expect(await get('/sim/requests')).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: 503 })]),
    );
    expect(await post('/sim/reset', {})).toEqual({ status: 200, body: { ok: true } });
    expect(await get('/sim/orders')).toEqual([]);
  });

  it('pushes bookTicker and partial depth on market streams, and at once on a book change', async () => {
    sim.reset();
    const base = sim.url.replace('http://', 'ws://');
    const combined = new WebSocket(`${base}/stream?streams=btcusdt@bookTicker/btcusdt@depth5@100ms`);
    const messages: any[] = [];
    combined.on('message', (data) => messages.push(JSON.parse(text(data))));
    await expect
      .poll(() => new Set(messages.map((m: { stream: string }) => m.stream)).size, {
        timeout: 3_000,
        interval: 20,
      })
      .toBe(2);
    expect(messages.find((m) => m.stream === 'btcusdt@bookTicker').data).toEqual({
      u: expect.any(Number),
      s: 'BTCUSDT',
      b: '59990.00000000',
      B: '0.05000000',
      a: '60010.00000000',
      A: '0.05000000',
    });
    const depth = messages.find((m) => m.stream === 'btcusdt@depth5@100ms').data;
    expect(depth.lastUpdateId).toEqual(expect.any(Number));
    expect(depth.bids).toHaveLength(5);
    expect(depth.asks[0]).toEqual(['60010.00000000', '0.05000000']);

    sim.setBook('BTCUSDT', [['61000', '1']], [['61010', '2']]);
    await expect
      .poll(() => messages.some((m) => m.stream === 'btcusdt@bookTicker' && m.data.b === '61000.00000000'), {
        timeout: 3_000,
        interval: 10,
      })
      .toBe(true);

    const raw = new WebSocket(`${base}/ws/ethusdt@bookTicker`);
    const first = await new Promise<any>((resolve) =>
      raw.once('message', (data) => resolve(JSON.parse(text(data)))),
    );
    expect(first).toMatchObject({ s: 'ETHUSDT', b: '2999.00000000', a: '3001.00000000' });

    // Streams can also be subscribed to on an open connection.
    const live = new WebSocket(`${base}/ws`);
    const received: any[] = [];
    live.on('message', (data) => received.push(JSON.parse(text(data))));
    await new Promise((resolve) => live.once('open', resolve));
    live.send(JSON.stringify({ method: 'SUBSCRIBE', params: ['solusdt@depth10'], id: 7 }));
    await expect
      .poll(() => received.some((m) => m.bids?.length === 10), { timeout: 3_000, interval: 10 })
      .toBe(true);
    expect(received[0]).toEqual({ result: null, id: 7 });
    live.send(JSON.stringify({ method: 'LIST_SUBSCRIPTIONS', id: 8 }));
    await expect
      .poll((): unknown => received.find((m) => m.id === 8), { timeout: 3_000, interval: 10 })
      .toEqual({ result: ['solusdt@depth10'], id: 8 });
    combined.close();
    raw.close();
    live.close();
    sim.reset();
  });

  it('charges commission exactly and expires the maker on self-trade prevention (EXPIRE_MAKER)', async () => {
    const fees = await startSim({
      port: 0,
      now,
      commission: { maker: '0.001', taker: '0.002' },
      selfTradePrevention: 'EXPIRE_MAKER',
    });
    try {
      const creds = register(fees);
      const c = await subscribed(fees, creds);
      const on = { creds, on: fees };
      const bought = await order({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.1' }, on);
      expect(
        bought.body.fills.map((f: { price: string; commission: string; commissionAsset: string }) => [
          f.price,
          f.commission,
          f.commissionAsset,
        ]),
      ).toEqual([
        ['60010.00000000', '0.00010000', 'BTC'],
        ['60020.00000000', '0.00010000', 'BTC'],
      ]);
      // A maker sell filled by a third party pays 0.1 % of the quote it receives.
      const sell = {
        symbol: 'BTCUSDT',
        side: 'SELL',
        type: 'LIMIT',
        timeInForce: 'GTC',
        quantity: '0.01',
        price: '60015',
      };
      const maker = await order({ ...sell, newClientOrderId: 'maker-1' }, on);
      fees.trade('BTCUSDT', 'BUY', '0.01');
      const makerTrades = await rest(
        'GET',
        '/api/v3/myTrades',
        { symbol: 'BTCUSDT', orderId: maker.body.orderId },
        on,
      );
      expect(makerTrades.body).toEqual([
        expect.objectContaining({
          price: '60015.00000000',
          qty: '0.01000000',
          quoteQty: '600.15000000',
          commission: '0.60015000',
          commissionAsset: 'USDT',
          isBuyer: false,
          isMaker: true,
        }),
      ]);
      // Self-trade prevention: the account's own resting sell expires instead of matching its market buy.
      const own = await order({ ...sell, newClientOrderId: 'maker-2' }, on);
      const taker = await order({ symbol: 'BTCUSDT', side: 'BUY', type: 'MARKET', quantity: '0.01' }, on);
      expect(taker.body).toMatchObject({ status: 'FILLED', selfTradePreventionMode: 'EXPIRE_MAKER' });
      expect(taker.body.fills).toEqual([
        expect.objectContaining({ price: '60020.00000000', qty: '0.01000000', commission: '0.00002000' }),
      ]);
      expect(
        (await rest('GET', '/api/v3/order', { symbol: 'BTCUSDT', orderId: own.body.orderId }, on)).body
          .status,
      ).toBe('EXPIRED_IN_MATCH');
      const prevented = await c.event(report(own.body.orderId, 'TRADE_PREVENTION'));
      expect(prevented.event).toMatchObject({
        X: 'EXPIRED_IN_MATCH',
        V: 'EXPIRE_MAKER',
        U: taker.body.orderId,
      });

      // 10000 - 6001.5 + 600.15 - 0.60015 - 600.2; 1 + 0.1 - 0.0002 - 0.01 - 0.01 + 0.01 + 0.01 - 0.00002.
      expect(fees.balances(creds.apiKey)).toEqual(
        expect.arrayContaining([
          { asset: 'USDT', free: '3997.84985000', locked: '0.00000000' },
          { asset: 'BTC', free: '1.09978000', locked: '0.00000000' },
        ]),
      );
      expect((await rest('GET', '/api/v3/account', {}, on)).body).toMatchObject({
        makerCommission: 10,
        takerCommission: 20,
        commissionRates: { maker: '0.00100000', taker: '0.00200000' },
      });
      const info = await publicGet('/api/v3/exchangeInfo', { symbol: 'BTCUSDT' }, fees);
      expect(info.body.symbols[0].defaultSelfTradePreventionMode).toBe('EXPIRE_MAKER');
      c.ws.close();
    } finally {
      await fees.close();
    }
  });
});
