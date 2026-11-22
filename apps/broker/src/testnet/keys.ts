import { constants, createPrivateKey, type KeyObject, privateDecrypt, sign } from 'node:crypto';
import { type TestnetSealedKind, testnetSealLabel } from '@cip/db';

/**
 * Test-network keys in the broker (TRD-13, ADR 027). The api makes each user's Ed25519 key pair and
 * seals the private key, and later the API key the venue gives, to the broker's RSA key; only the
 * broker holds that key's private half (a secret file no other container mounts), so only the
 * broker can open them, and only in memory. Nothing here logs or returns a key.
 */

/** The broker's sealing key (RSA, at least 3072 bits), from its secret file. */
export function loadSealingKey(pem: string): KeyObject {
  const key = createPrivateKey(pem);
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
  if (key.asymmetricKeyType !== 'rsa' || bits < 3072)
    throw new Error('the test-network sealing key must be an RSA private key of at least 3072 bits');
  return key;
}

/** Opens a value the api sealed for this user's key pair; fails if it was moved to another row. */
export function openSealed(
  sealed: Buffer,
  kind: TestnetSealedKind,
  userId: string,
  keyId: string,
  sealingKey: KeyObject,
): Buffer {
  return privateDecrypt(
    {
      key: sealingKey,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
      oaepLabel: Buffer.from(testnetSealLabel(kind, userId, keyId), 'utf8'),
    },
    sealed,
  );
}

/** A user's keys, opened: kept in the broker's memory only, for as long as their session lasts. */
export interface UserKeys {
  apiKey: string;
  privateKey: KeyObject;
}

export function openUserKeys(
  row: { user_id: string; key_id: string; private_key_sealed: Buffer; api_key_sealed: Buffer | null },
  sealingKey: KeyObject,
): UserKeys | null {
  if (!row.api_key_sealed) return null;
  const der = openSealed(row.private_key_sealed, 'private_key', row.user_id, row.key_id, sealingKey);
  const privateKey = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  der.fill(0);
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('a test-network key must be Ed25519');
  const raw = openSealed(row.api_key_sealed, 'api_key', row.user_id, row.key_id, sealingKey);
  const apiKey = raw.toString('utf8');
  raw.fill(0);
  return { apiKey, privateKey };
}

/** An Ed25519 signature of `payload`, in base64, as the venue expects it. */
export function signPayload(privateKey: KeyObject, payload: string): string {
  return sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64');
}

/**
 * The WebSocket API's signed payload: every parameter but the signature, sorted by name, joined as
 * `name=value` with `&`, not percent-encoded.
 */
export function wsSignaturePayload(params: Readonly<Record<string, string | number | boolean>>): string {
  return Object.keys(params)
    .filter((k) => k !== 'signature')
    .sort()
    .map((k) => `${k}=${String(params[k])}`)
    .join('&');
}
