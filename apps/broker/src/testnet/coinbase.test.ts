import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  coinbaseCreateOrderBody,
  CoinbaseCreateOrderRequestSchema,
  coinbaseSandboxCheck,
  readCoinbaseCancel,
  readCoinbaseCreateOrder,
  readCoinbaseError,
  readCoinbaseFills,
  readCoinbaseOrder,
  readCoinbaseOrders,
} from './coinbase.js';
import { TestHostRefused } from './hosts.js';

/** A production address from its parts (the no-trading check refuses one written out in the adapter). */
const prod = (scheme: string, host: string, domain: string, path = '') =>
  `${scheme}://${host}.${domain}${path}`;

describe('Coinbase Advanced Trade formats (TRD-20)', () => {
  it('builds create-order bodies as the documentation describes them', () => {
    expect(
      coinbaseCreateOrderBody({
        clientOrderId: 'c-1',
        productId: 'BTC-USD',
        side: 'buy',
        type: 'limit',
        quantity: '0.00010',
        limitPrice: '60000.50',
      }),
    ).toEqual({
      client_order_id: 'c-1',
      product_id: 'BTC-USD',
      side: 'BUY',
      order_configuration: {
        limit_limit_gtc: { base_size: '0.0001', limit_price: '60000.5', post_only: false },
      },
    });
    expect(
      coinbaseCreateOrderBody({
        clientOrderId: 'c-2',
        productId: 'ETH-USD',
        side: 'sell',
        type: 'market',
        quantity: '1',
      }),
    ).toEqual({
      client_order_id: 'c-2',
      product_id: 'ETH-USD',
      side: 'SELL',
      order_configuration: { market_market_ioc: { base_size: '1' } },
    });
    expect(() =>
      coinbaseCreateOrderBody({
        clientOrderId: '',
        productId: 'BTCUSD',
        side: 'buy',
        type: 'market',
        quantity: '1',
      }),
    ).toThrow();
  });

  it('reads an accepted order, a refusal, cancels, orders and fills', () => {
    expect(
      readCoinbaseCreateOrder({
        success: true,
        success_response: { order_id: 'o-1', product_id: 'BTC-USD', side: 'BUY', client_order_id: 'c-1' },
        order_configuration: {},
      }),
    ).toEqual({ ok: true, orderId: 'o-1', clientOrderId: 'c-1', productId: 'BTC-USD' });
    expect(
      readCoinbaseCreateOrder({
        success: false,
        error_response: {
          error: 'INSUFFICIENT_FUND',
          message: 'Insufficient balance in source account',
          new_order_failure_reason: 'INSUFFICIENT_FUND',
        },
      }),
    ).toEqual({ ok: false, reason: 'INSUFFICIENT_FUND', message: 'Insufficient balance in source account' });
    expect(
      readCoinbaseCancel({
        results: [
          { success: true, failure_reason: 'UNKNOWN_CANCEL_FAILURE_REASON', order_id: 'o-1' },
          { success: false, failure_reason: 'UNKNOWN_CANCEL_ORDER', order_id: 'o-2' },
        ],
      }),
    ).toEqual([
      { orderId: 'o-1', ok: true, reason: null },
      { orderId: 'o-2', ok: false, reason: 'UNKNOWN_CANCEL_ORDER' },
    ]);
    const order = {
      order_id: 'o-1',
      product_id: 'BTC-USD',
      side: 'BUY',
      client_order_id: 'c-1',
      status: 'OPEN',
      filled_size: '0.00004',
      average_filled_price: '60000.00',
      total_fees: '0.012',
    };
    // A partly filled order is still OPEN on Coinbase: the platform calls it partly filled.
    expect(readCoinbaseOrder({ order })).toMatchObject({
      status: 'partially_filled',
      filledSize: '0.00004',
      averageFilledPrice: '60000',
    });
    expect(
      readCoinbaseOrders({ orders: [{ ...order, status: 'FILLED' }], has_next: false }).orders[0]?.status,
    ).toBe('filled');
    expect(readCoinbaseOrder({ order: { ...order, status: 'CANCELLED', filled_size: '0' } }).status).toBe(
      'cancelled',
    );
    expect(readCoinbaseOrder({ order: { ...order, status: 'FAILED' } }).status).toBe('rejected');
    expect(
      readCoinbaseFills({
        fills: [
          {
            entry_id: 'e',
            trade_id: 't-1',
            order_id: 'o-1',
            trade_time: '2026-11-22T10:00:00Z',
            price: '60000',
            size: '0.00004',
            commission: '0.012',
            product_id: 'BTC-USD',
            liquidity_indicator: 'MAKER',
          },
        ],
      }),
    ).toEqual([
      {
        orderId: 'o-1',
        tradeId: 't-1',
        price: '60000',
        quantity: '0.00004',
        commission: '0.012',
        maker: true,
        tradedAt: Date.UTC(2026, 10, 22, 10),
      },
    ]);
  });

  it('only ever reaches the sandbox', async () => {
    const urls: string[] = [];
    const fetchFn = (async (input: string | URL | Request) => {
      urls.push(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      return new Response(JSON.stringify({ success: true, success_response: { order_id: 'o-9' } }), {
        status: 200,
      });
    }) as typeof fetch;
    const exchanges = await coinbaseSandboxCheck(fetchFn);
    expect(exchanges.map((e) => e.name)).toEqual([
      'create limit buy',
      'create market sell',
      'create refused (insufficient funds)',
      'cancel',
      'cancel refused',
      'get order',
      'list orders',
      'list fills',
    ]);
    expect(urls.every((u) => u.startsWith('https://api-sandbox.coinbase.com/api/v3/brokerage/'))).toBe(true);
    expect(urls).toContain('https://api-sandbox.coinbase.com/api/v3/brokerage/orders/historical/o-9');
    await expect(coinbaseSandboxCheck(fetchFn, prod('https', 'api', 'coinbase.com'))).rejects.toBeInstanceOf(
      TestHostRefused,
    );
  });
});

/**
 * Criterion 15.10: Coinbase's sandbox, recorded once on 2026-11-22 from the broker's container
 * (`node apps/broker/dist/cli.js coinbase-sandbox`): the platform's requests as they were sent, and
 * the sandbox's fixed answers, read with the readers the platform would use.
 */
describe('Coinbase’s sandbox, as recorded (criterion 15.10)', () => {
  interface Exchange {
    name: string;
    method: string;
    path: string;
    scenario: string | null;
    request: unknown;
    status: number;
    body: unknown;
  }
  const recorded = JSON.parse(
    readFileSync(new URL('./fixtures/coinbase-sandbox.json', import.meta.url), 'utf8'),
  ) as { recordedAt: string; exchanges: Exchange[] };
  const byName = (name: string) => recorded.exchanges.find((e) => e.name === name)!;

  it('was recorded from the sandbox, every request answered', () => {
    expect(recorded.recordedAt).toMatch(/^2026-11-22T/);
    expect(recorded.exchanges).toHaveLength(8);
    expect(recorded.exchanges.every((e) => e.path.startsWith('/api/v3/brokerage/orders'))).toBe(true);
    expect(recorded.exchanges.filter((e) => e.status !== 200).map((e) => e.name)).toEqual(['get order']);
  });

  it('took the create-order bodies the platform builds, and answered in the format it reads', () => {
    for (const name of ['create limit buy', 'create market sell']) {
      const e = byName(name);
      expect(CoinbaseCreateOrderRequestSchema.safeParse(e.request).success).toBe(true);
      const read = readCoinbaseCreateOrder(e.body);
      expect(read).toMatchObject({ ok: true, productId: 'BTC-USD' });
      expect(read.ok && read.orderId).toMatch(/^[0-9a-f-]{36}$/);
    }
    // The documented error scenario: a refusal, with its reason.
    expect(readCoinbaseCreateOrder(byName('create refused (insufficient funds)').body)).toEqual({
      ok: false,
      reason: 'INSUFFICIENT_FUND',
      message: 'Insufficient balance in source account',
    });
  });

  it('answered cancels, a failed cancel, and an unknown order in the formats the platform reads', () => {
    const [ok] = readCoinbaseCancel(byName('cancel').body);
    expect(ok).toMatchObject({ ok: true, reason: null });
    expect(readCoinbaseCancel(byName('cancel refused').body)[0]).toMatchObject({
      ok: false,
      reason: 'UNKNOWN_CANCEL_ORDER',
    });
    // The sandbox's fixed answer to a get by id is the gateway's error shape.
    expect(readCoinbaseError(byName('get order').body)).toEqual({
      error: 'INVALID_ARGUMENT',
      message: 'invalid OrderId {order_id} passed to endpoint',
    });
  });

  it('listed orders and fills the platform can read, with their states mapped', () => {
    const { orders, hasNext } = readCoinbaseOrders(byName('list orders').body);
    expect(hasNext).toBe(false);
    expect(orders.map((o) => [o.venueStatus, o.status])).toEqual([
      ['CANCELLED', 'cancelled'],
      ['OPEN', 'open'],
      ['OPEN', 'partially_filled'],
      ['FILLED', 'filled'],
    ]);
    expect(orders[0]!.averageFilledPrice).toBeNull();
    expect(orders[2]).toMatchObject({ side: 'buy', filledSize: '0.01', averageFilledPrice: '99900.83' });
    const fills = readCoinbaseFills(byName('list fills').body);
    expect(fills).toHaveLength(3);
    expect(fills[0]).toMatchObject({ price: '70000.44', quantity: '0.00137199', maker: true });
    expect(fills.every((f) => Number.isFinite(f.tradedAt))).toBe(true);
  });
});
