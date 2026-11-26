import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { Kysely } from 'kysely';
import {
  DEFAULT_TESTNET_LIMITS,
  type Page,
  TESTNET_PAIRS_KEY,
  TESTNET_STATUS_KEY,
  type TestnetAccount,
  type TestnetBook,
  TestnetBookSchema,
  type TestnetFill,
  type TestnetKillSwitch,
  type TestnetOrder,
  type TestnetPair,
  TestnetPairSchema,
  type TestnetSettings,
  TestnetSettingsSchema,
  type TestnetUserConnection,
  TestnetUserConnectionSchema,
  type TestnetVenueStatus,
  TestnetVenueStatusSchema,
  testnetBookKey,
  testnetUserKey,
} from '@cip/contracts';
import {
  type Database,
  LIVE_TESTNET_ORDER_STATUSES,
  TESTNET_KEY_PUBLIC_COLUMNS,
  type TestnetKeyPublicRow,
  type TestnetOrderListRow,
  type TestnetOrderRow,
  testnetAccountFromRow,
  testnetDayLoss,
  testnetFillFromRow,
  testnetOpenOrderCount,
  testnetOrderFromRow,
} from '@cip/db';
import { decodeCursor, encodeCursor } from '../market/market.repository.js';
import { ProblemError } from '../common/problem.js';
import type { Executor } from '../users/users.repository.js';
import { DB, REDIS } from '../tokens.js';

/** A fill's place in the list: `<ms>_<order id>_<trade id>`. */
function decodeFillCursor(cursor: string): { ts: Date; orderId: string; tradeId: string } {
  const match = /^(\d{1,15})_([0-9a-f-]{36})_(\d{1,20})$/.exec(cursor);
  if (!match) throw new ProblemError('VALIDATION_FAILED', 'Invalid cursor.');
  return { ts: new Date(Number(match[1])), orderId: match[2]!, tradeId: match[3]! };
}

/** The app.settings key of the test-network limits (TRD-16). */
export const TESTNET_SETTINGS_KEY = 'testnet';

const parseJson = (text: string | null): unknown => {
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

/**
 * The test network as the api reads it (ADR 027): the user's own key (never its sealed halves: the
 * api's database role cannot read them), orders (with each automatic buy's exit, ADR 028), fills and
 * balances from the database, and what the broker last saw of the venue from Valkey. The api never
 * contacts the test network itself.
 */
@Injectable()
export class TestnetRepository {
  constructor(
    @Inject(DB) private readonly db: Kysely<Database>,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  key(userId: string, ex: Executor = this.db): Promise<TestnetKeyPublicRow | undefined> {
    return ex
      .selectFrom('trading.testnet_keys')
      .select([...TESTNET_KEY_PUBLIC_COLUMNS])
      .where('user_id', '=', userId)
      .executeTakeFirst();
  }

  async venueStatus(): Promise<TestnetVenueStatus> {
    const parsed = TestnetVenueStatusSchema.safeParse(parseJson(await this.redis.get(TESTNET_STATUS_KEY)));
    return parsed.success
      ? parsed.data
      : {
          state: 'off',
          site: null,
          standIn: false,
          pairs: [],
          weightUsed: null,
          weightLimit: null,
          lastError: 'The broker has not reported the test network yet.',
          at: 0,
        };
  }

  async connection(userId: string): Promise<TestnetUserConnection> {
    const parsed = TestnetUserConnectionSchema.safeParse(
      parseJson(await this.redis.get(testnetUserKey(userId))),
    );
    return parsed.success
      ? parsed.data
      : { state: 'disconnected', since: null, lastError: null, reconciledAt: null };
  }

  async pairs(): Promise<TestnetPair[]> {
    const parsed = TestnetPairSchema.array().safeParse(parseJson(await this.redis.get(TESTNET_PAIRS_KEY)));
    return parsed.success ? parsed.data : [];
  }

  async book(symbol: string): Promise<TestnetBook | null> {
    const parsed = TestnetBookSchema.safeParse(parseJson(await this.redis.get(testnetBookKey(symbol))));
    return parsed.success ? parsed.data : null;
  }

  async settings(): Promise<TestnetSettings> {
    const row = await this.db
      .selectFrom('app.settings')
      .select('value')
      .where('key', '=', TESTNET_SETTINGS_KEY)
      .executeTakeFirst();
    const parsed = row ? TestnetSettingsSchema.safeParse(row.value) : null;
    return parsed?.success ? parsed.data : { limits: DEFAULT_TESTNET_LIMITS };
  }

  async saveSettings(ex: Executor, value: TestnetSettings, userId: string, now: Date): Promise<void> {
    await ex
      .insertInto('app.settings')
      .values({
        key: TESTNET_SETTINGS_KEY,
        value: JSON.stringify(value),
        updated_by: userId,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.column('key').doUpdateSet({ value: JSON.stringify(value), updated_by: userId, updated_at: now }),
      )
      .execute();
  }

  async killSwitch(ex: Executor = this.db): Promise<TestnetKillSwitch> {
    const row = await ex
      .selectFrom('trading.testnet_controls')
      .select(['kill_switch', 'changed_at', 'changed_by'])
      .where('id', '=', 1)
      .executeTakeFirst();
    return {
      on: row?.kill_switch ?? false,
      changedAt: row?.changed_at?.getTime() ?? null,
      changedBy: row?.changed_by ?? null,
    };
  }

  async setKillSwitch(ex: Executor, on: boolean, userId: string, now: Date): Promise<void> {
    await ex
      .updateTable('trading.testnet_controls')
      .set({ kill_switch: on, changed_by: userId, changed_at: now })
      .where('id', '=', 1)
      .execute();
  }

  order(userId: string, id: string): Promise<TestnetOrderRow | undefined> {
    return this.db
      .selectFrom('trading.testnet_orders')
      .selectAll()
      .where('user_id', '=', userId)
      .where('id', '=', id)
      .executeTakeFirst();
  }

  async orderOrThrow(userId: string, id: string): Promise<TestnetOrder> {
    const row = await this.order(userId, id);
    if (!row) throw new ProblemError('NOT_FOUND', 'No such test-network order.');
    return this.toOrder(row);
  }

  /** An order as the api returns it: an automatic buy with its exit, once it has one (ADR 028). */
  async toOrder(row: TestnetOrderRow): Promise<TestnetOrder> {
    const [order] = await this.withExits([row]);
    return order!;
  }

  /** Orders as the api returns them, each automatic buy with its exit's order list. */
  async withExits(rows: readonly TestnetOrderRow[]): Promise<TestnetOrder[]> {
    const buys = rows.filter((r) => r.source === 'auto' && r.role === 'entry').map((r) => r.id);
    const lists = buys.length
      ? await this.db
          .selectFrom('trading.testnet_order_lists')
          .selectAll()
          .where('entry_order_id', 'in', buys)
          .execute()
      : [];
    const exitOf = new Map<string, TestnetOrderListRow>(lists.map((l) => [l.entry_order_id, l]));
    return rows.map((r) => testnetOrderFromRow(r, exitOf.get(r.id) ?? null));
  }

  /**
   * The user's order with that idempotency key, among the orders they placed themselves: an
   * automatic order is never the answer to a request (ADR 028).
   */
  orderByClientId(userId: string, clientOrderId: string): Promise<TestnetOrderRow | undefined> {
    return this.db
      .selectFrom('trading.testnet_orders')
      .selectAll()
      .where('user_id', '=', userId)
      .where('client_order_id', '=', clientOrderId)
      .where('source', '=', 'manual')
      .executeTakeFirst();
  }

  /** Open orders as the limits count them: an automatic buy's exit is one order, not two (ADR 028). */
  openCount(userId: string): Promise<number> {
    return testnetOpenOrderCount(this.db, userId);
  }

  /**
   * Every order that may still change on the venue, an exit's two legs included (a key is not
   * replaced or removed under them); with `source`, only the manual or the automatic ones.
   */
  async liveCount(userId: string, source?: 'manual' | 'auto'): Promise<number> {
    let q = this.db
      .selectFrom('trading.testnet_orders')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('user_id', '=', userId)
      .where('status', 'in', [...LIVE_TESTNET_ORDER_STATUSES]);
    if (source) q = q.where('source', '=', source);
    const row = await q.executeTakeFirstOrThrow();
    return Number(row.n);
  }

  async orders(
    userId: string,
    q: { cursor?: string; limit: number; status: 'open' | 'all' },
  ): Promise<Page<TestnetOrder>> {
    let query = this.db.selectFrom('trading.testnet_orders').selectAll().where('user_id', '=', userId);
    if (q.status === 'open') query = query.where('status', 'in', [...LIVE_TESTNET_ORDER_STATUSES]);
    if (q.cursor) {
      const c = decodeCursor(q.cursor);
      query = query.where((eb) =>
        eb.or([eb('created_at', '<', c.ts), eb.and([eb('created_at', '=', c.ts), eb('id', '<', c.id)])]),
      );
    }
    const rows = await query
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(q.limit + 1)
      .execute();
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: await this.withExits(page),
      nextCursor: rows.length > q.limit && last ? encodeCursor(last.created_at, last.id) : null,
    };
  }

  async fills(userId: string, q: { cursor?: string; limit: number }): Promise<Page<TestnetFill>> {
    let query = this.db.selectFrom('trading.testnet_fills').selectAll().where('user_id', '=', userId);
    if (q.cursor) {
      const c = decodeFillCursor(q.cursor);
      query = query.where((eb) =>
        eb.or([
          eb('traded_at', '<', c.ts),
          eb.and([eb('traded_at', '=', c.ts), eb('order_id', '<', c.orderId)]),
          eb.and([
            eb('traded_at', '=', c.ts),
            eb('order_id', '=', c.orderId),
            eb('trade_id', '<', c.tradeId),
          ]),
        ]),
      );
    }
    const rows = await query
      .orderBy('traded_at', 'desc')
      .orderBy('order_id', 'desc')
      .orderBy('trade_id', 'desc')
      .limit(q.limit + 1)
      .execute();
    const page = rows.slice(0, q.limit);
    const last = page.at(-1);
    return {
      items: page.map(testnetFillFromRow),
      nextCursor:
        rows.length > q.limit && last
          ? `${last.traded_at.getTime()}_${last.order_id}_${String(last.trade_id)}`
          : null,
    };
  }

  async account(userId: string, now: number): Promise<TestnetAccount> {
    const [row, openOrders, pairs] = await Promise.all([
      this.db
        .selectFrom('trading.testnet_accounts')
        .selectAll()
        .where('user_id', '=', userId)
        .executeTakeFirst(),
      this.openCount(userId),
      this.pairs(),
    ]);
    const assets = new Map(pairs.map((p) => [p.symbol, { base: p.base, quote: p.quote }]));
    const dayLoss = await testnetDayLoss(this.db, userId, now, assets);
    return testnetAccountFromRow(row, { dayLoss, openOrders });
  }

  /** The day's loss alone, for the check before an order is accepted. */
  async dayLoss(userId: string, now: number): Promise<string> {
    const assets = new Map((await this.pairs()).map((p) => [p.symbol, { base: p.base, quote: p.quote }]));
    return testnetDayLoss(this.db, userId, now, assets);
  }
}
