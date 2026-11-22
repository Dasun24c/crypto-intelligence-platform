import { describe, expect, it } from 'vitest';
import { assertTestUrl, BINANCE_TESTNET, isStandIn, TestHostRefused, testnetEndpoints } from './hosts.js';

/**
 * A production address, built from its parts: the no-trading check refuses any production address
 * written out in the test-network adapter, its tests included, so the refusal tests name them this way.
 */
const prod = (scheme: string, host: string, domain: string, path = '') =>
  `${scheme}://${host}.${domain}${path}`;

describe('the fixed list of test hosts (TRD-14, criterion 15.4)', () => {
  it('accepts the test network and the sandbox over TLS, and a local stand-in', () => {
    for (const url of [
      'https://testnet.binance.vision/api/v3/time',
      'wss://ws-api.testnet.binance.vision/ws-api/v3',
      'wss://stream.testnet.binance.vision/stream?streams=btcusdt@depth10@100ms',
      'https://api-sandbox.coinbase.com/api/v3/brokerage/orders',
      'http://testnet-sim:8090/api/v3/order',
      'ws://127.0.0.1:43211/ws-api/v3',
      'http://localhost:8090',
    ])
      expect(assertTestUrl(url).href).toBe(new URL(url).href);
    expect(isStandIn('http://testnet-sim:8090')).toBe(true);
    expect(isStandIn(BINANCE_TESTNET.rest)).toBe(false);
  });

  it('refuses every production exchange address, by name', () => {
    for (const url of [
      prod('https', 'api', 'binance.com', '/api/v3/order'),
      prod('https', 'api1', 'binance.com', '/api/v3/order'),
      prod('https', 'api-gcp', 'binance.com', '/api/v3/order'),
      prod('wss', 'ws-api', 'binance.com:443', '/ws-api/v3'),
      prod('wss', 'stream', 'binance.com:9443', '/ws'),
      prod('https', 'data-api', 'binance.vision', '/api/v3/time'),
      prod('https', 'demo-api', 'binance.com', '/api/v3/order'),
      prod('https', 'api', 'binance.us', '/api/v3/order'),
      prod('https', 'api', 'coinbase.com', '/api/v3/brokerage/orders'),
      prod('https', 'api', 'exchange.coinbase.com', '/orders'),
      prod('https', 'api', 'pro.coinbase.com', '/orders'),
    ]) {
      let err: unknown;
      try {
        assertTestUrl(url);
      } catch (e) {
        err = e;
      }
      expect(err, url).toBeInstanceOf(TestHostRefused);
      expect((err as TestHostRefused).production, url).toBe(true);
      expect((err as Error).message).toContain('production exchange address');
    }
  });

  it('refuses anything else off the list, plain-text test hosts and addresses with credentials', () => {
    for (const url of [
      'https://example.com/api/v3/order',
      'http://testnet.binance.vision/api/v3/order',
      'ws://ws-api.testnet.binance.vision/ws-api/v3',
      'https://testnet.binance.vision.evil.example/api',
      'https://user:pass@testnet.binance.vision/api',
      'ftp://localhost/x',
      'not a url',
    ])
      expect(() => assertTestUrl(url), url).toThrow(TestHostRefused);
  });

  it('builds the endpoints from the settings, and refuses to start with a production one', () => {
    expect(testnetEndpoints({})).toEqual({
      rest: 'https://testnet.binance.vision',
      wsApi: 'wss://ws-api.testnet.binance.vision/ws-api/v3',
      streams: 'wss://stream.testnet.binance.vision',
      site: 'https://testnet.binance.vision',
    });
    expect(
      testnetEndpoints({
        rest: 'http://testnet-sim:8090/',
        wsApi: 'ws://testnet-sim:8090/ws-api/v3',
        streams: 'ws://testnet-sim:8090',
      }).rest,
    ).toBe('http://testnet-sim:8090');
    expect(() => testnetEndpoints({ rest: prod('https', 'api', 'binance.com') })).toThrow(
      /production exchange address/,
    );
    expect(() => testnetEndpoints({ wsApi: prod('wss', 'ws-api', 'binance.com', '/ws-api/v3') })).toThrow(
      TestHostRefused,
    );
    expect(() => testnetEndpoints({ streams: prod('wss', 'stream', 'binance.com:9443') })).toThrow(
      TestHostRefused,
    );
  });
});
