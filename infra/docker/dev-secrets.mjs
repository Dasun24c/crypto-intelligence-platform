// Generates the local stack's secrets on first start (never committed, never reused across clones):
// the JWT signing key, the MFA encryption key and one database password per role, plus ready-made
// connection strings for containers (host "db") and for tools on the host ("localhost").
// Existing files are kept, so restarting the stack does not invalidate sessions or data.
import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2] ?? '/secrets';
mkdirSync(dir, { recursive: true });
// Secrets for the jobs service alone (the Grok key, ADR 023): a folder no other container mounts.
const jobsDir = process.argv[3];
if (jobsDir) mkdirSync(jobsDir, { recursive: true });
// Secrets for the broker alone (the test network's sealing key, ADR 027): a folder no other container mounts.
const brokerDir = process.argv[4];
if (brokerDir) mkdirSync(brokerDir, { recursive: true });

function ensure(name, create) {
  const path = join(dir, name);
  if (!existsSync(path)) writeFileSync(path, create(), { mode: 0o444 });
  return readFileSync(path, 'utf8').trim();
}

ensure('jwt-ed25519.pem', () =>
  generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }),
);
ensure('mfa-key', () => randomBytes(32).toString('base64'));

// The test network's sealing key (Phase 15, ADR 027): the api seals each user's test-network private
// key and API key with the public half (in ./.secrets, readable by every service: it is public); only
// the broker holds the private half (./.secrets-broker), so only the broker can open them.
if (brokerDir) {
  const privatePath = join(brokerDir, 'testnet-sealing-key.pem');
  const publicPath = join(dir, 'testnet-sealing-public.pem');
  if (!existsSync(privatePath)) {
    const pair = generateKeyPairSync('rsa', { modulusLength: 3072 });
    writeFileSync(privatePath, pair.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o444 });
    if (existsSync(publicPath)) rmSync(publicPath, { force: true });
  }
  if (!existsSync(publicPath)) {
    const publicKey = createPublicKey(readFileSync(privatePath, 'utf8'));
    writeFileSync(publicPath, publicKey.export({ type: 'spki', format: 'pem' }), { mode: 0o444 });
  }
}

// Keys the developer supplies: created empty and writable, for the developer to fill in (never generated).
// fred-api-key: the economic calendar's FRED key (fred.stlouisfed.org); empty skips FRED.
for (const name of ['fred-api-key']) {
  const path = join(dir, name);
  if (!existsSync(path)) writeFileSync(path, '', { mode: 0o644 });
}
// grok-api-key: the AI analyses' xAI key (console.x.ai); empty means no AI calls.
// alchemy-api-key: the Whale Tracker's Alchemy key (proposal 003); empty: Ethereum, PAXG and Solana wait.
if (jobsDir) {
  for (const name of ['grok-api-key', 'alchemy-api-key']) {
    const path = join(jobsDir, name);
    if (!existsSync(path)) writeFileSync(path, '', { mode: 0o644 });
  }
}

const roles = {
  cip_owner: 'owner',
  svc_api: 'svc_api',
  svc_ingestor: 'svc_ingestor',
  svc_analyzer: 'svc_analyzer',
  svc_jobs: 'svc_jobs',
  svc_broker: 'svc_broker',
};
for (const [user, name] of Object.entries(roles)) {
  const password = ensure(`db-password-${name}`, () => randomBytes(18).toString('base64url'));
  ensure(`db-url-${name}`, () => `postgres://${user}:${password}@db:5432/cip`);
  ensure(
    `db-url-host-${name}`,
    () => `postgres://${user}:${password}@localhost:${process.env.CIP_DB_PORT ?? 15432}/cip`,
  );
}
console.log(`secrets ready in ${dir}`);
