import { type Kysely, type Updateable } from 'kysely';
import {
  type Database,
  LIVE_TESTNET_ORDER_STATUSES,
  type TestnetAccountRow,
  type TestnetFillRow,
  type TestnetKeyRow,
  type TestnetOrderRow,
  type TestnetOrdersTable,
} from '@cip/db';
import { fence } from '../store.js';

/**
 * The test-network desk's database access (ADR 027). Every write runs in one transaction that first
 * checks the broker's lease (a former holder cannot write), with its audit rows: what was asked of
 * the venue, what it answered, and every change of an order's state (criterion 15.7).
 */

export interface DeskAudit {
  action: string;
  targetType: 'testnet_order' | 'testnet_key' | 'testnet';
  targetId: string;
  details: Record<string, unknown>;
}

export interface NewTestnetFill {
  order_id: string;
  trade_id: string;
  user_id: string;
  symbol: string;
  side: 'buy' | 'sell';
  price: string;
  quantity: string;
  quote_quantity: string;
  commission: string;
  commission_asset: string;
  maker: boolean;
  traded_at: Date;
  source: 'response' | 'stream' | 'reconcile';
}

export interface AccountWrite {
  balances?: { asset: string; free: string; locked: string }[];
  canTrade?: boolean | null;
  commission?: { maker: string; taker: string } | null;
  venueUpdatedAt?: Date | null;
  resetDetectedAt?: Date | null;
}

export class TestnetStore {
  constructor(private readonly db: Kysely<Database>) {}

  /** Keys with an API key entered (registered, verified or refused), sealed halves included. */
  keys(): Promise<TestnetKeyRow[]> {
    return this.db
      .selectFrom('trading.testnet_keys')
      .selectAll()
      .where('status', 'in', ['registered', 'verified', 'rejected'])
      .execute();
  }

  key(userId: string): Promise<TestnetKeyRow | undefined> {
    return this.db
      .selectFrom('trading.testnet_keys')
      .selectAll()
      .where('user_id', '=', userId)
      .executeTakeFirst();
  }

  order(id: string): Promise<TestnetOrderRow | undefined> {
    return this.db.selectFrom('trading.testnet_orders').selectAll().where('id', '=', id).executeTakeFirst();
  }

  /** Orders that may still change, oldest first; `new` ones are the command loop's, not these. */
  liveOrders(userId?: string, withNew = false): Promise<TestnetOrderRow[]> {
    let q = this.db
      .selectFrom('trading.testnet_orders')
      .selectAll()
      .where(
        'status',
        'in',
        withNew ? [...LIVE_TESTNET_ORDER_STATUSES] : LIVE_TESTNET_ORDER_STATUSES.filter((s) => s !== 'new'),
      );
    if (userId) q = q.where('user_id', '=', userId);
    return q.orderBy('created_at').execute();
  }

  async openCount(userId: string, except?: string): Promise<number> {
    let q = this.db
      .selectFrom('trading.testnet_orders')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('user_id', '=', userId)
      .where('status', 'in', [...LIVE_TESTNET_ORDER_STATUSES]);
    if (except) q = q.where('id', '!=', except);
    const row = await q.executeTakeFirstOrThrow();
    return Number(row.n);
  }

  /** The trade ids already stored for an order, and the quantity they add up to. */
  async fillsOf(orderId: string): Promise<TestnetFillRow[]> {
    return this.db
      .selectFrom('trading.testnet_fills')
      .selectAll()
      .where('order_id', '=', orderId)
      .orderBy('traded_at')
      .execute();
  }

  account(userId: string): Promise<TestnetAccountRow | undefined> {
    return this.db
      .selectFrom('trading.testnet_accounts')
      .selectAll()
      .where('user_id', '=', userId)
      .executeTakeFirst();
  }

  async killSwitch(): Promise<{ on: boolean; changedAt: Date | null }> {
    const row = await this.db
      .selectFrom('trading.testnet_controls')
      .select(['kill_switch', 'changed_at'])
      .where('id', '=', 1)
      .executeTakeFirst();
    return { on: row?.kill_switch ?? false, changedAt: row?.changed_at ?? null };
  }

  async cursor(): Promise<string> {
    const row = await this.db
      .selectFrom('trading.broker_state')
      .select('testnet_cursor')
      .where('id', '=', 1)
      .executeTakeFirstOrThrow();
    return row.testnet_cursor;
  }

  /**
   * The platform's monitored Binance pairs, by symbol, with their live instrument's id. Switched-off
   * pairs count too: the replay stack switches the live pairs off, and still trades on the stand-in.
   */
  async binancePairs(): Promise<Map<string, { instrumentId: string; base: string; quote: string }>> {
    const rows = await this.db
      .selectFrom('market.instruments')
      .select(['id', 'venue_symbol', 'base_asset', 'quote_asset'])
      .where('venue_id', '=', 'binance')
      .where('role', '=', 'monitored')
      .execute();
    return new Map(
      rows.map((r) => [r.venue_symbol, { instrumentId: r.id, base: r.base_asset, quote: r.quote_asset }]),
    );
  }

  async saveCursor(epoch: number, id: string): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await fence(trx, epoch);
      await trx.updateTable('trading.broker_state').set({ testnet_cursor: id }).where('id', '=', 1).execute();
    });
  }

  /**
   * One change, in one fenced transaction: an order's new state, its new fills (a trade already
   * stored is skipped), the user's balances, and the audit rows. Returns the order as stored and the
   * fills that were new.
   */
  async apply(
    epoch: number,
    w: {
      order?: { id: string; patch: Updateable<TestnetOrdersTable> } | null;
      fills?: readonly NewTestnetFill[];
      account?: { userId: string; write: AccountWrite } | null;
      audit: readonly DeskAudit[];
      now: Date;
    },
  ): Promise<{ order: TestnetOrderRow | null; fills: TestnetFillRow[] }> {
    return this.db.transaction().execute(async (trx) => {
      await fence(trx, epoch);
      let order: TestnetOrderRow | null = null;
      if (w.order) {
        order =
          (await trx
            .updateTable('trading.testnet_orders')
            .set({ ...w.order.patch, updated_at: w.now })
            .where('id', '=', w.order.id)
            .returningAll()
            .executeTakeFirst()) ?? null;
      }
      const fills: TestnetFillRow[] = [];
      for (const f of w.fills ?? []) {
        const row = await trx
          .insertInto('trading.testnet_fills')
          .values(f)
          .onConflict((oc) => oc.columns(['order_id', 'trade_id']).doNothing())
          .returningAll()
          .executeTakeFirst();
        if (row) fills.push(row);
      }
      if (w.account) await writeAccount(trx, w.account.userId, w.account.write, w.now);
      for (const a of w.audit)
        await trx
          .insertInto('app.audit_log')
          .values({
            actor_type: 'system',
            actor_user_id: null,
            action: a.action,
            target_type: a.targetType,
            target_id: a.targetId,
            ip: null,
            user_agent: null,
            details: a.details,
          })
          .execute();
      // Fill audit rows name only the fills that were new: a trade reported twice is audited once.
      for (const f of fills)
        await trx
          .insertInto('app.audit_log')
          .values({
            actor_type: 'system',
            actor_user_id: null,
            action: 'testnet_order.filled',
            target_type: 'testnet_order',
            target_id: f.order_id,
            ip: null,
            user_agent: null,
            details: {
              tradeId: String(f.trade_id),
              price: f.price,
              quantity: f.quantity,
              commission: f.commission,
              commissionAsset: f.commission_asset,
              maker: f.maker,
              source: f.source,
            },
          })
          .execute();
      return { order, fills };
    });
  }

  /** The key's state as the venue showed it (only if it is still the same key pair). */
  async setKey(
    epoch: number,
    userId: string,
    keyId: string,
    patch: { status: 'verified' | 'rejected'; reason: string | null; canTrade: boolean | null },
    audit: readonly DeskAudit[],
    now: Date,
  ): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      await fence(trx, epoch);
      const res = await trx
        .updateTable('trading.testnet_keys')
        .set({
          status: patch.status,
          status_reason: patch.reason,
          can_trade: patch.canTrade,
          ...(patch.status === 'verified' ? { verified_at: now } : {}),
          updated_at: now,
        })
        .where('user_id', '=', userId)
        .where('key_id', '=', keyId)
        .where('status', '!=', 'created')
        .executeTakeFirst();
      if (!Number(res.numUpdatedRows)) return false;
      for (const a of audit)
        await trx
          .insertInto('app.audit_log')
          .values({
            actor_type: 'system',
            actor_user_id: null,
            action: a.action,
            target_type: a.targetType,
            target_id: a.targetId,
            ip: null,
            user_agent: null,
            details: a.details,
          })
          .execute();
      return true;
    });
  }
}

async function writeAccount(
  trx: Kysely<Database>,
  userId: string,
  w: AccountWrite,
  now: Date,
): Promise<void> {
  const values = {
    user_id: userId,
    ...(w.balances !== undefined ? { balances: JSON.stringify(w.balances) } : {}),
    ...(w.canTrade !== undefined ? { can_trade: w.canTrade } : {}),
    ...(w.commission !== undefined ? { commission: w.commission ? JSON.stringify(w.commission) : null } : {}),
    ...(w.venueUpdatedAt !== undefined ? { venue_updated_at: w.venueUpdatedAt } : {}),
    ...(w.resetDetectedAt !== undefined ? { reset_detected_at: w.resetDetectedAt } : {}),
    updated_at: now,
  };
  const { user_id: _user, ...update } = values;
  await trx
    .insertInto('trading.testnet_accounts')
    .values(values)
    .onConflict((oc) => oc.column('user_id').doUpdateSet(update))
    .execute();
}
