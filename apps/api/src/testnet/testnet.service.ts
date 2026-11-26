import {
  constants,
  createHash,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  publicEncrypt,
} from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { Kysely } from 'kysely';
import { v7 as uuidv7 } from 'uuid';
import {
  type PlaceTestnetOrderRequest,
  TESTNET_REFUSAL_TEXT,
  type TestnetKey,
  type TestnetKillSwitch,
  type TestnetOrder,
  type TestnetOverview,
  type TestnetRefusalReason,
} from '@cip/contracts';
import { TESTNET_COMMANDS_STREAM, type TestnetCommandType } from '@cip/contracts/testnet-commands';
import {
  type Database,
  type TestnetOrderRow,
  type TestnetSealedKind,
  testnetKeyFromRow,
  testnetLimitRefusal,
  testnetOrderFromRow,
  testnetOrderValue,
  testnetRuleRefusal,
  testnetSealLabel,
} from '@cip/db';
import { dec } from '@cip/domain';
import { type AuditEvent, AuditService } from '../audit/audit.service.js';
import type { AuthenticatedUser } from '../common/access.js';
import { ProblemError } from '../common/problem.js';
import { type BucketSpec, RateLimiter } from '../common/rate-limiter.js';
import type { ApiConfig } from '../config.js';
import { API_CONFIG, CLOCK, type Clock, DB, REDIS } from '../tokens.js';
import { TestnetRepository } from './testnet.repository.js';

/** API contracts §8: 5 orders per second per user, as for practice orders. */
export const TESTNET_ORDER_LIMIT: BucketSpec = { capacity: 5, refillPerSecond: 5 };
const COMMANDS_MAXLEN = '100000';
/** How long a request waits for the broker before answering 202. */
const SETTLE_WAIT_MS = 3_000;
const KEY_WAIT_MS = 6_000;
const SETTLE_POLL_MS = 50;
/** A book older than this is not a price for the ticket's checks. */
const BOOK_FRESH_MS = 15_000;

export interface RequestMeta {
  ip: string | null;
  userAgent: string | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fingerprint = (apiKey: string) =>
  `sha256:${createHash('sha256').update(apiKey).digest('hex').slice(0, 12)}`;

/**
 * Seals a value to the broker's key (RSA-OAEP, SHA-256, a label naming the user, the key pair and the
 * kind). The api has only the public half: it can seal, never open.
 */
export function sealForBroker(
  brokerKey: KeyObject,
  kind: TestnetSealedKind,
  userId: string,
  keyId: string,
  value: Buffer,
): Buffer {
  return publicEncrypt(
    {
      key: brokerKey,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
      oaepLabel: Buffer.from(testnetSealLabel(kind, userId, keyId), 'utf8'),
    },
    value,
  );
}

/**
 * Orders on Binance's Spot Test Network as a person asks for them (REQUIREMENTS §11 revision 7, ADR
 * 027). The api makes each user's key pair and seals its private half to the broker at once; checks
 * an order (the pair, the venue's rules, the limits, the kill switch) and stores it as submitted or
 * refused; and appends a command for the broker's test-network desk, the only part that talks to the
 * venue. Nothing here contacts the test network.
 */
@Injectable()
export class TestnetService {
  private readonly sealingKey: KeyObject | null;

  constructor(
    @Inject(DB) private readonly db: Kysely<Database>,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(API_CONFIG) config: ApiConfig,
    private readonly repo: TestnetRepository,
    private readonly audit: AuditService,
    private readonly limiter: RateLimiter,
  ) {
    this.sealingKey = config.TESTNET_SEALING_PUBLIC_KEY
      ? createPublicKey(config.TESTNET_SEALING_PUBLIC_KEY)
      : null;
  }

  async overview(userId: string): Promise<TestnetOverview> {
    const [venue, key, connection, killSwitch, settings] = await Promise.all([
      this.repo.venueStatus(),
      this.repo.key(userId),
      this.repo.connection(userId),
      this.repo.killSwitch(),
      this.repo.settings(),
    ]);
    return {
      venue,
      key: key ? testnetKeyFromRow(key) : null,
      connection,
      killSwitch,
      limits: settings.limits,
    };
  }

  // ----- keys (TRD-13) -----

  /**
   * Makes the user's Ed25519 key pair (or returns the one they have): the private half is sealed to
   * the broker at once and never kept anywhere else; only the public half is returned.
   */
  async createKey(
    user: AuthenticatedUser,
    replace: boolean,
    meta: RequestMeta,
  ): Promise<{ key: TestnetKey; created: boolean }> {
    if (!this.sealingKey)
      throw new ProblemError(
        'UNAVAILABLE',
        'The test network is not set up on this server (no sealing key).',
      );
    const existing = await this.repo.key(user.id);
    if (existing && !replace) return { key: testnetKeyFromRow(existing), created: false };
    if (existing && (await this.repo.liveCount(user.id)) > 0)
      throw new ProblemError('CONFLICT', 'Cancel your open test-network orders before replacing the key.');
    const keyId = uuidv7();
    const pair = generateKeyPairSync('ed25519');
    const der = pair.privateKey.export({ type: 'pkcs8', format: 'der' });
    const sealed = sealForBroker(this.sealingKey, 'private_key', user.id, keyId, der);
    der.fill(0);
    const publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const now = new Date(this.clock());
    await this.db.transaction().execute(async (trx) => {
      if (existing)
        await trx
          .updateTable('trading.testnet_keys')
          .set({
            key_id: keyId,
            public_key: publicKey,
            private_key_sealed: sealed,
            api_key_sealed: null,
            api_key_fingerprint: null,
            status: 'created',
            status_reason: null,
            can_trade: null,
            verified_at: null,
            updated_at: now,
          })
          .where('user_id', '=', user.id)
          .execute();
      else
        await trx
          .insertInto('trading.testnet_keys')
          .values({
            user_id: user.id,
            key_id: keyId,
            public_key: publicKey,
            private_key_sealed: sealed,
            api_key_sealed: null,
            api_key_fingerprint: null,
            status: 'created',
            status_reason: null,
            can_trade: null,
            verified_at: null,
            created_at: now,
            updated_at: now,
          })
          .execute();
      await this.audit.record(
        event(user, meta, 'testnet_key.created', user.id, 'testnet_key', {
          keyId,
          replaced: existing !== undefined,
          publicKeySha256: createHash('sha256').update(publicKey).digest('hex').slice(0, 16),
        }),
        trx,
      );
    });
    if (existing) await this.command('key', { user: user.id });
    return { key: testnetKeyFromRow((await this.repo.key(user.id))!), created: true };
  }

  /**
   * Stores the API key the venue gave for the public key, sealed to the broker (never returned), and
   * asks the broker to sign in with it. Waits briefly for the venue's verdict.
   */
  async registerApiKey(
    user: AuthenticatedUser,
    apiKey: string,
    meta: RequestMeta,
  ): Promise<{ key: TestnetKey; settled: boolean }> {
    if (!this.sealingKey)
      throw new ProblemError(
        'UNAVAILABLE',
        'The test network is not set up on this server (no sealing key).',
      );
    const existing = await this.repo.key(user.id);
    if (!existing)
      throw new ProblemError('CONFLICT', 'Make your key pair first, then register its public key.');
    const sealed = sealForBroker(
      this.sealingKey,
      'api_key',
      user.id,
      existing.key_id,
      Buffer.from(apiKey, 'utf8'),
    );
    const now = new Date(this.clock());
    const print = fingerprint(apiKey);
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('trading.testnet_keys')
        .set({
          api_key_sealed: sealed,
          api_key_fingerprint: print,
          status: 'registered',
          status_reason: null,
          can_trade: null,
          verified_at: null,
          updated_at: now,
        })
        .where('user_id', '=', user.id)
        .where('key_id', '=', existing.key_id)
        .execute();
      await this.audit.record(
        event(user, meta, 'testnet_key.api_key_entered', user.id, 'testnet_key', {
          keyId: existing.key_id,
          apiKeyFingerprint: print,
        }),
        trx,
      );
    });
    await this.command('key', { user: user.id });
    const settled = await this.waitFor(async () => {
      const row = await this.repo.key(user.id);
      return row && row.status !== 'registered' ? row : null;
    }, KEY_WAIT_MS);
    const row = settled ?? (await this.repo.key(user.id))!;
    return { key: testnetKeyFromRow(row), settled: settled !== null };
  }

  async deleteKey(user: AuthenticatedUser, meta: RequestMeta): Promise<void> {
    const existing = await this.repo.key(user.id);
    if (!existing) return;
    if ((await this.repo.liveCount(user.id)) > 0)
      throw new ProblemError('CONFLICT', 'Cancel your open test-network orders before removing the key.');
    await this.db.transaction().execute(async (trx) => {
      await trx.deleteFrom('trading.testnet_keys').where('user_id', '=', user.id).execute();
      await this.audit.record(
        event(user, meta, 'testnet_key.deleted', user.id, 'testnet_key', { keyId: existing.key_id }),
        trx,
      );
    });
    await this.command('key', { user: user.id });
  }

  // ----- orders (TRD-12, TRD-16) -----

  /**
   * Accepts an order for the broker to send, after the same checks it makes (the broker checks
   * again before the order leaves). A retried submission returns the order it made the first time;
   * a refused order is kept, with its reason, and answered `422 ORDER_REFUSED`. It is always a
   * person's own order: only the broker makes automatic ones (ADR 028).
   */
  async place(
    user: AuthenticatedUser,
    body: PlaceTestnetOrderRequest,
    meta: RequestMeta,
  ): Promise<{ order: TestnetOrder; created: boolean }> {
    const decision = await this.limiter.take(`testnet-orders:${user.id}`, TESTNET_ORDER_LIMIT, this.clock());
    if (!decision.allowed)
      throw new ProblemError('RATE_LIMITED', 'At most 5 test-network orders per second.', {
        headers: { 'retry-after': String(decision.retryAfterSeconds) },
      });
    const existing = await this.repo.orderByClientId(user.id, body.clientOrderId);
    if (existing) return { order: sameOrder(existing, body), created: false };

    const now = this.clock();
    const [key, pairs, kill, settings] = await Promise.all([
      this.repo.key(user.id),
      this.repo.pairs(),
      this.repo.killSwitch(),
      this.repo.settings(),
    ]);
    const pair = pairs.find((p) => p.symbol === body.symbol);
    const book = pair ? await this.repo.book(body.symbol) : null;
    const fresh = book && now - book.at <= BOOK_FRESH_MS ? book : null;
    const best = body.side === 'buy' ? (fresh?.asks[0]?.[0] ?? null) : (fresh?.bids[0]?.[0] ?? null);
    const order = { type: body.type, quantity: body.quantity, limitPrice: body.limitPrice ?? null };
    const value = testnetOrderValue(order, best);
    let refusal: TestnetRefusalReason | null = null;
    if (kill.on) refusal = 'kill_switch';
    else if (!key || key.status !== 'verified') refusal = 'not_connected';
    else if (!pair) refusal = 'not_test_pair';
    if (!refusal && pair) refusal = testnetRuleRefusal(order, pair, value);
    if (!refusal)
      refusal = testnetLimitRefusal(
        { side: body.side, value },
        {
          limits: settings.limits,
          openOrders: await this.repo.openCount(user.id),
          dayLoss: body.side === 'buy' ? await this.repo.dayLoss(user.id, now) : '0',
          killSwitch: kill.on,
        },
      );

    const id = uuidv7();
    try {
      await this.db.transaction().execute(async (trx) => {
        await trx
          .insertInto('trading.testnet_orders')
          .values({
            id,
            user_id: user.id,
            // A refused order may come before any key exists: it records the nil id.
            key_id: key?.key_id ?? '00000000-0000-0000-0000-000000000000',
            source: 'manual',
            role: 'entry',
            client_order_id: body.clientOrderId,
            symbol: body.symbol,
            side: body.side,
            type: body.type,
            quantity: body.quantity,
            limit_price: body.limitPrice ?? null,
            value_estimate: value,
            status: refusal ? 'refused' : 'new',
            refusal_reason: refusal,
            venue_error: null,
            venue_order_id: null,
            venue_status: null,
            cancel_requested_at: null,
            sent_at: null,
            venue_updated_at: null,
            check_result: null,
            created_at: new Date(now),
            updated_at: new Date(now),
          })
          .execute();
        await this.audit.record(
          event(
            user,
            meta,
            refusal ? 'testnet_order.refused' : 'testnet_order.requested',
            id,
            'testnet_order',
            {
              symbol: body.symbol,
              side: body.side,
              type: body.type,
              quantity: body.quantity,
              limitPrice: body.limitPrice ?? null,
              valueEstimate: value,
              ...(refusal ? { reason: refusal, by: 'api' } : {}),
            },
          ),
          trx,
        );
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const winner = await this.repo.orderByClientId(user.id, body.clientOrderId);
      if (!winner) throw new ProblemError('CONFLICT', 'This clientOrderId is already used.');
      return { order: sameOrder(winner, body), created: false };
    }
    if (refusal) throw refused(refusal);
    await this.command('place', { orderId: id, user: user.id });
    return { order: testnetOrderFromRow((await this.repo.order(user.id, id))!), created: true };
  }

  /** Asks the broker to cancel an order; 200 once it is final, or 202 with it as it is. */
  async cancel(
    user: AuthenticatedUser,
    id: string,
    meta: RequestMeta,
  ): Promise<{ order: TestnetOrder; settled: boolean }> {
    const row = await this.repo.order(user.id, id);
    if (!row) throw new ProblemError('NOT_FOUND', 'No such test-network order.');
    if (!LIVE.has(row.status)) return { order: await this.repo.toOrder(row), settled: true };
    // Proposal 004 (§4.3): an automatic exit is cancelled only by "Stop automatic trading" or the
    // admin kill switch, never one half at a time (the venue would cancel both).
    if (row.order_list_id)
      throw new ProblemError(
        'CONFLICT',
        'This is an automatic exit: it is cancelled only by "Stop automatic trading" (or an admin’s kill switch).',
      );
    await this.audit.record(
      event(user, meta, 'testnet_order.cancel_requested', id, 'testnet_order', { status: row.status }),
    );
    await this.command('cancel', { orderId: id, user: user.id });
    const settled = await this.waitFor(async () => {
      const r = await this.repo.order(user.id, id);
      return r && !LIVE.has(r.status) ? r : null;
    });
    const latest = settled ?? (await this.repo.order(user.id, id))!;
    return { order: await this.repo.toOrder(latest), settled: settled !== null };
  }

  /**
   * Asks the broker to compare the order with the venue's (criterion 15.1); 200 with the result, or
   * 202 when the venue has not answered yet.
   */
  async check(
    user: AuthenticatedUser,
    id: string,
    meta: RequestMeta,
  ): Promise<{ order: TestnetOrder; settled: boolean }> {
    const row = await this.repo.order(user.id, id);
    if (!row) throw new ProblemError('NOT_FOUND', 'No such test-network order.');
    const asked = this.clock();
    await this.audit.record(event(user, meta, 'testnet_order.check_requested', id, 'testnet_order', {}));
    await this.command('check', { orderId: id, user: user.id });
    const settled = await this.waitFor(async () => {
      const r = await this.repo.order(user.id, id);
      const checkedAt = (r?.check_result as { checkedAt?: number } | null)?.checkedAt ?? 0;
      return r && checkedAt >= asked - 1_000 ? r : null;
    }, KEY_WAIT_MS);
    const latest = settled ?? (await this.repo.order(user.id, id))!;
    return { order: await this.repo.toOrder(latest), settled: settled !== null };
  }

  /** Asks the broker to reconcile the user's orders and balances with the venue now. */
  async sync(user: AuthenticatedUser): Promise<void> {
    await this.command('sync', { user: user.id });
  }

  /**
   * The user pressed "Stop automatic trading" (ADR 028): the desk cancels their automatic buys and
   * exits on the test network. What was bought stays in their test balance. The practice module
   * calls this after it has stopped automatic practice trading and switched the copy off.
   */
  async stopAutomatic(userId: string): Promise<void> {
    await this.command('stop_auto', { user: userId });
  }

  // ----- the kill switch (TRD-16) -----

  async setKillSwitch(user: AuthenticatedUser, on: boolean, meta: RequestMeta): Promise<TestnetKillSwitch> {
    const now = new Date(this.clock());
    await this.db.transaction().execute(async (trx) => {
      const before = await this.repo.killSwitch(trx);
      await this.repo.setKillSwitch(trx, on, user.id, now);
      await this.audit.record(
        event(user, meta, 'testnet.kill_switch', 'kill_switch', 'testnet', { on, before: before.on }),
        trx,
      );
    });
    await this.command('kill', { user: user.id, on: on ? '1' : '0' });
    return this.repo.killSwitch();
  }

  private async command(type: TestnetCommandType, fields: Record<string, string>): Promise<void> {
    await this.redis.xadd(
      TESTNET_COMMANDS_STREAM,
      'MAXLEN',
      '~',
      COMMANDS_MAXLEN,
      '*',
      'type',
      type,
      ...Object.entries(fields).flat(),
    );
  }

  private async waitFor<T>(check: () => Promise<T | null>, ms = SETTLE_WAIT_MS): Promise<T | null> {
    const end = Date.now() + ms;
    for (;;) {
      const got = await check();
      if (got !== null || Date.now() >= end) return got;
      await sleep(SETTLE_POLL_MS);
    }
  }
}

const LIVE: ReadonlySet<string> = new Set(['new', 'sending', 'unknown', 'open', 'partially_filled']);

function event(
  user: AuthenticatedUser,
  meta: RequestMeta,
  action: string,
  targetId: string,
  targetType: string,
  details: Record<string, unknown>,
): AuditEvent {
  return {
    actorType: 'user',
    actorUserId: user.id,
    action,
    targetType,
    targetId,
    ip: meta.ip,
    userAgent: meta.userAgent,
    details,
  };
}

function refused(reason: TestnetRefusalReason): ProblemError {
  return new ProblemError('ORDER_REFUSED', TESTNET_REFUSAL_TEXT[reason], { reason });
}

/** A retried submission must describe the same order; a refused one is refused again. */
function sameOrder(row: TestnetOrderRow, body: PlaceTestnetOrderRequest): TestnetOrder {
  const same =
    row.symbol === body.symbol &&
    row.side === body.side &&
    row.type === body.type &&
    dec(row.quantity).eq(body.quantity) &&
    (row.limit_price === null
      ? body.limitPrice === undefined
      : body.limitPrice !== undefined && dec(row.limit_price).eq(body.limitPrice));
  if (!same) throw new ProblemError('CONFLICT', 'This clientOrderId was used for a different order.');
  if (row.status === 'refused') throw refused(row.refusal_reason as TestnetRefusalReason);
  return testnetOrderFromRow(row);
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === '23505';
}
