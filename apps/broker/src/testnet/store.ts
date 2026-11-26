import { type Kysely, type Updateable } from 'kysely';
import {
  type Database,
  LIVE_TESTNET_ORDER_STATUSES,
  type NewTestnetOrder,
  type NewTestnetOrderList,
  type TestnetAccountRow,
  type TestnetFillRow,
  type TestnetKeyRow,
  type TestnetOrderListRow,
  type TestnetOrderListsTable,
  type TestnetOrderRow,
  type TestnetOrdersTable,
  testnetOpenOrderCount,
  type TradingAutoDecisionRow,
  type TradingAutoDecisionsTable,
} from '@cip/db';
import { fence } from '../store.js';

/**
 * The test-network desk's database access (ADR 027). Every write runs in one transaction that first
 * checks the broker's lease (a former holder cannot write), with its audit rows: what was asked of
 * the venue, what it answered, and every change of an order's state (criterion 15.7).
 */

export interface DeskAudit {
  action: string;
  targetType: 'testnet_order' | 'testnet_key' | 'testnet' | 'testnet_order_list' | 'auto_decision';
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

/** A decision waiting for its test-network copy, with what the practice trader placed. */
export interface PendingDecision {
  decision: TradingAutoDecisionRow;
  /** The pair's symbol on Binance (the test network uses the same). */
  symbol: string;
  /** The practice buy's quantity and limit price. */
  quantity: string;
  price: string | null;
  /** The practice stop's trigger and the practice target's price. */
  stop: string | null;
  target: string | null;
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

  /** Open orders as the limit counts them: an exit's two halves are one (ADR 028). */
  openCount(userId: string, except?: string): Promise<number> {
    return testnetOpenOrderCount(this.db, userId, except);
  }

  // ----- automatic orders (ADR 028) -----

  /**
   * Decisions waiting for their test-network copy, oldest first, with what the practice trader
   * placed: the buy's size and price, its stop and its target, and the pair's symbol.
   */
  async pendingDecisions(userId?: string): Promise<PendingDecision[]> {
    let q = this.db
      .selectFrom('trading.auto_decisions as d')
      .innerJoin('trading.orders as b', 'b.id', 'd.order_id')
      .innerJoin('market.instruments as i', 'i.id', 'd.instrument_id')
      .selectAll('d')
      .select(['b.quantity as buy_quantity', 'b.limit_price as buy_price', 'i.venue_symbol as symbol'])
      .where('d.testnet_state', '=', 'pending');
    if (userId) q = q.where('d.user_id', '=', userId);
    const rows = await q.orderBy('d.decided_at').orderBy('d.id').execute();
    if (!rows.length) return [];
    const buyIds = rows.map((r) => r.order_id).filter((id): id is string => id !== null);
    const legs = buyIds.length
      ? await this.db
          .selectFrom('trading.orders')
          .select(['parent_id', 'type', 'limit_price', 'stop_price'])
          .where('parent_id', 'in', buyIds)
          .execute()
      : [];
    return rows.map((r) => {
      const mine = legs.filter((l) => l.parent_id === r.order_id);
      const { buy_quantity, buy_price, symbol, ...decision } = r;
      return {
        decision,
        symbol,
        quantity: buy_quantity,
        price: buy_price,
        stop: mine.find((l) => l.type === 'stop')?.stop_price ?? null,
        target: mine.find((l) => l.type === 'target')?.limit_price ?? null,
      };
    });
  }

  /** A practice buy's size and its three prices, for a decision as the user sees it. */
  async practiceOrder(
    buyId: string,
  ): Promise<{ quantity: string; limitPrice: string; stop: string | null; target: string | null } | null> {
    const rows = await this.db
      .selectFrom('trading.orders')
      .select(['id', 'parent_id', 'type', 'quantity', 'limit_price', 'stop_price'])
      .where((eb) => eb.or([eb('id', '=', buyId), eb('parent_id', '=', buyId)]))
      .execute();
    const buy = rows.find((r) => r.id === buyId);
    if (!buy?.limit_price) return null;
    return {
      quantity: buy.quantity,
      limitPrice: buy.limit_price,
      stop: rows.find((r) => r.parent_id === buyId && r.type === 'stop')?.stop_price ?? null,
      target: rows.find((r) => r.parent_id === buyId && r.type === 'target')?.limit_price ?? null,
    };
  }

  decision(id: string): Promise<TradingAutoDecisionRow | undefined> {
    return this.db.selectFrom('trading.auto_decisions').selectAll().where('id', '=', id).executeTakeFirst();
  }

  /** Whether the user's test-network copy is switched on now. */
  async testnetOn(userId: string): Promise<boolean> {
    const row = await this.db
      .selectFrom('trading.strategies')
      .select('testnet_enabled')
      .where('user_id', '=', userId)
      .executeTakeFirst();
    return row?.testnet_enabled ?? false;
  }

  /** The setups' states, by id (the broker's role reads only these columns). */
  async setupStates(ids: readonly string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    const rows = await this.db
      .selectFrom('analysis.setups')
      .select(['id', 'state'])
      .where('id', 'in', [...ids])
      .execute();
    return new Map(rows.map((r) => [r.id, r.state]));
  }

  /** Automatic buys that may still change (`new` ones included). */
  liveAutoEntries(userId?: string): Promise<TestnetOrderRow[]> {
    let q = this.db
      .selectFrom('trading.testnet_orders')
      .selectAll()
      .where('source', '=', 'auto')
      .where('role', '=', 'entry')
      .where('status', 'in', [...LIVE_TESTNET_ORDER_STATUSES]);
    if (userId) q = q.where('user_id', '=', userId);
    return q.orderBy('created_at').execute();
  }

  /**
   * Automatic buys that ended with something bought and have no exit: no order list (or only one the
   * venue never had), no market sell, and no reason recorded for having none.
   */
  entriesWithoutExit(userId: string): Promise<TestnetOrderRow[]> {
    return this.db
      .selectFrom('trading.testnet_orders as e')
      .selectAll('e')
      .where('e.user_id', '=', userId)
      .where('e.source', '=', 'auto')
      .where('e.role', '=', 'entry')
      .where('e.status', 'in', ['filled', 'cancelled', 'expired'])
      .where('e.executed_quantity', '>', '0')
      .where('e.exit_note', 'is', null)
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('trading.testnet_order_lists as l')
              .select('l.id')
              .whereRef('l.entry_order_id', '=', 'e.id')
              .where('l.status', '!=', 'not_placed'),
          ),
        ),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('trading.testnet_orders as m')
              .select('m.id')
              .whereRef('m.decision_id', '=', 'e.decision_id')
              .where('m.role', '=', 'exit_market'),
          ),
        ),
      )
      .orderBy('e.created_at')
      .execute();
  }

  list(id: string): Promise<TestnetOrderListRow | undefined> {
    return this.db
      .selectFrom('trading.testnet_order_lists')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
  }

  listOf(entryId: string): Promise<TestnetOrderListRow | undefined> {
    return this.db
      .selectFrom('trading.testnet_order_lists')
      .selectAll()
      .where('entry_order_id', '=', entryId)
      .executeTakeFirst();
  }

  /** Order lists that may still change, oldest first. */
  liveLists(userId?: string): Promise<TestnetOrderListRow[]> {
    let q = this.db
      .selectFrom('trading.testnet_order_lists')
      .selectAll()
      .where('status', 'in', ['new', 'sending', 'unknown', 'open']);
    if (userId) q = q.where('user_id', '=', userId);
    return q.orderBy('created_at').execute();
  }

  legsOf(listId: string): Promise<TestnetOrderRow[]> {
    return this.db
      .selectFrom('trading.testnet_orders')
      .selectAll()
      .where('order_list_id', '=', listId)
      .orderBy('role')
      .execute();
  }

  /** The automatic orders made for one decision: its buy, and its exit's legs or market sell. */
  ordersOfDecision(decisionId: string): Promise<TestnetOrderRow[]> {
    return this.db
      .selectFrom('trading.testnet_orders')
      .selectAll()
      .where('decision_id', '=', decisionId)
      .orderBy('created_at')
      .execute();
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
      /** New automatic orders (a buy, an exit's legs, a market sell), stored before anything else. */
      insert?: readonly NewTestnetOrder[];
      /** A new order list (inserted before its legs), or a change to one. */
      list?:
        { insert: NewTestnetOrderList } | { id: string; patch: Updateable<TestnetOrderListsTable> } | null;
      /** The test-network part of a decision. */
      decision?: { id: string; patch: Updateable<TradingAutoDecisionsTable> } | null;
      order?: { id: string; patch: Updateable<TestnetOrdersTable> } | null;
      /** More order changes in the same transaction (an exit's two halves). */
      orders?: readonly { id: string; patch: Updateable<TestnetOrdersTable> }[];
      fills?: readonly NewTestnetFill[];
      account?: { userId: string; write: AccountWrite } | null;
      audit: readonly DeskAudit[];
      now: Date;
    },
  ): Promise<{
    order: TestnetOrderRow | null;
    fills: TestnetFillRow[];
    inserted: TestnetOrderRow[];
    list: TestnetOrderListRow | null;
    /** The orders of `orders`, as stored. */
    changed: TestnetOrderRow[];
  }> {
    return this.db.transaction().execute(async (trx) => {
      await fence(trx, epoch);
      let list: TestnetOrderListRow | null = null;
      const inserted: TestnetOrderRow[] = [];
      const isLeg = (o: NewTestnetOrder) => o.order_list_id !== undefined && o.order_list_id !== null;
      for (const o of (w.insert ?? []).filter((x) => !isLeg(x)))
        inserted.push(
          await trx.insertInto('trading.testnet_orders').values(o).returningAll().executeTakeFirstOrThrow(),
        );
      if (w.list && 'insert' in w.list)
        list = await trx
          .insertInto('trading.testnet_order_lists')
          .values(w.list.insert)
          .returningAll()
          .executeTakeFirstOrThrow();
      for (const o of (w.insert ?? []).filter(isLeg))
        inserted.push(
          await trx.insertInto('trading.testnet_orders').values(o).returningAll().executeTakeFirstOrThrow(),
        );
      if (w.list && 'id' in w.list)
        list =
          (await trx
            .updateTable('trading.testnet_order_lists')
            .set({ ...w.list.patch, updated_at: w.now })
            .where('id', '=', w.list.id)
            .returningAll()
            .executeTakeFirst()) ?? null;
      if (w.decision)
        await trx
          .updateTable('trading.auto_decisions')
          .set(w.decision.patch)
          .where('id', '=', w.decision.id)
          .execute();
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
      const changed: TestnetOrderRow[] = [];
      for (const o of w.orders ?? []) {
        const row = await trx
          .updateTable('trading.testnet_orders')
          .set({ ...o.patch, updated_at: w.now })
          .where('id', '=', o.id)
          .returningAll()
          .executeTakeFirst();
        if (row) changed.push(row);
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
      return { order, fills, inserted, list, changed };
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
