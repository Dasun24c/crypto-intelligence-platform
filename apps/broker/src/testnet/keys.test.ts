import { constants, generateKeyPairSync, publicEncrypt, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { testnetSealLabel } from '@cip/db';
import { loadSealingKey, openSealed, openUserKeys, signPayload, wsSignaturePayload } from './keys.js';

const sealing = generateKeyPairSync('rsa', { modulusLength: 3072 });
const sealingPem = sealing.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const USER = '019a7600-0000-7000-8000-000000000001';
const KEY = '019a7600-0000-7000-8000-0000000000aa';

/** As the api seals: RSA-OAEP, SHA-256, the label naming the kind, the user and the key pair. */
function seal(kind: 'private_key' | 'api_key', userId: string, keyId: string, value: Buffer): Buffer {
  return publicEncrypt(
    {
      key: sealing.publicKey,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
      oaepLabel: Buffer.from(testnetSealLabel(kind, userId, keyId)),
    },
    value,
  );
}

describe('test-network keys in the broker (TRD-13)', () => {
  it('loads only an RSA sealing key of at least 3072 bits', () => {
    expect(loadSealingKey(sealingPem).asymmetricKeyType).toBe('rsa');
    const small = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    });
    expect(() => loadSealingKey(small.toString())).toThrow(/3072/);
    const ed = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
    expect(() => loadSealingKey(ed.toString())).toThrow();
  });

  it('opens what the api sealed for that user and key pair, and nothing moved to another row', () => {
    const key = loadSealingKey(sealingPem);
    const sealed = seal('api_key', USER, KEY, Buffer.from('A'.repeat(64)));
    expect(openSealed(sealed, 'api_key', USER, KEY, key).toString()).toBe('A'.repeat(64));
    // Another user, another key pair, or the other column: the label differs, so it does not open.
    expect(() => openSealed(sealed, 'api_key', '019a7600-0000-7000-8000-000000000002', KEY, key)).toThrow();
    expect(() => openSealed(sealed, 'api_key', USER, '019a7600-0000-7000-8000-0000000000bb', key)).toThrow();
    expect(() => openSealed(sealed, 'private_key', USER, KEY, key)).toThrow();
  });

  it('opens a user’s Ed25519 key and API key, and signs as the venue verifies', () => {
    const user = generateKeyPairSync('ed25519');
    const der = user.privateKey.export({ type: 'pkcs8', format: 'der' });
    const keys = openUserKeys(
      {
        user_id: USER,
        key_id: KEY,
        private_key_sealed: seal('private_key', USER, KEY, der),
        api_key_sealed: seal('api_key', USER, KEY, Buffer.from('apikey0123456789')),
      },
      loadSealingKey(sealingPem),
    )!;
    expect(keys.apiKey).toBe('apikey0123456789');
    const payload = 'symbol=BTCUSDT&side=BUY&type=MARKET&quantity=0.001&timestamp=1';
    const signature = signPayload(keys.privateKey, payload);
    expect(signature).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(verify(null, Buffer.from(payload), user.publicKey, Buffer.from(signature, 'base64'))).toBe(true);
    // No API key entered yet: nothing to open.
    expect(
      openUserKeys(
        {
          user_id: USER,
          key_id: KEY,
          private_key_sealed: seal('private_key', USER, KEY, der),
          api_key_sealed: null,
        },
        loadSealingKey(sealingPem),
      ),
    ).toBeNull();
  });

  it('builds the WebSocket API payload sorted by name, without the signature, not percent-encoded', () => {
    expect(
      wsSignaturePayload({ timestamp: 1700000000000, apiKey: 'k/ey+', recvWindow: 5000, signature: 'x' }),
    ).toBe('apiKey=k/ey+&recvWindow=5000&timestamp=1700000000000');
  });
});
