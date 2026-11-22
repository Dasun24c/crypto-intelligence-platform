import { describe, expect, it } from 'vitest';
import { closedText, REQUEST_ID_PATTERN, requestId } from './binance-ws.js';

describe('requestId', () => {
  it("keeps to the venue's rule for ids (no dots; at most 36 characters), so it never closes the connection", () => {
    // The first live sign-in sent `session.logon-1` and was refused with -1135 and a close (1008).
    expect(requestId('session.logon', 1)).toBe('session-logon-1');
    expect(requestId('userDataStream.subscribe', 2)).toBe('userDataStream-subscribe-2');
    for (const method of [
      'session.logon',
      'userDataStream.subscribe',
      'a.very.long.method.name.of.the.venue',
    ])
      for (const seq of [1, 99, 123_456_789]) expect(requestId(method, seq)).toMatch(REQUEST_ID_PATTERN);
    expect(requestId('a.very.long.method.name.of.the.venue', 123_456_789)).toHaveLength(36);
    expect(requestId('session.logon', 1)).not.toBe(requestId('session.logon', 2));
  });
});

describe('closedText', () => {
  it('tells the close code alone when the venue gave no reason', () => {
    expect(closedText(1006)).toBe('closed (1006)');
    expect(closedText(1000, Buffer.alloc(0))).toBe('closed (1000)');
  });

  it("adds the venue's reason on one line, at most 120 characters", () => {
    expect(closedText(1008, Buffer.from('Policy\nviolation:\t bad  request'))).toBe(
      'closed (1008: Policy violation: bad request)',
    );
    const long = closedText(1008, 'x'.repeat(500));
    expect(long).toBe(`closed (1008: ${'x'.repeat(120)})`);
  });
});
