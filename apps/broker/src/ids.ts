import { createHash } from 'node:crypto';

/** A name-based UUID (SHA-1, version 5 layout): the same name always gives the same id, so a replay does too. */
export function nameId(name: string): string {
  const h = createHash('sha1').update(name).digest();
  h[6] = (h[6]! & 0x0f) | 0x50;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** A fill's id from its order's id and its number on that order. */
export function fillId(orderId: string, n: number): string {
  return nameId(`practice-fill:${orderId}:${n}`);
}
