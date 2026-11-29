import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import type { Kysely } from 'kysely';
import { v7 as uuidv7 } from 'uuid';
import {
  AUTO_TESTNET_UNAVAILABLE_TEXT,
  type AutoDecision,
  type AutoRules,
  AutoRulesSchema,
  type AutoStrategyKind,
  type AutoTestnetUnavailable,
  DEFAULT_AUTO_RULES,
  DEFAULT_FUTURES_AUTO_RULES,
  FUTURES_VENUES,
  futuresSettingsOf,
  type Page,
  type PageQuery,
  type Pattern,
  type PracticeStrategy,
  type UpdateAutoRulesRequest,
} from '@cip/contracts';
import { PRACTICE_COMMANDS_STREAM, type PracticeCommandType } from '@cip/contracts/practice-commands';
import {
  type Database,
  LIVE_ORDER_STATUSES,
  type TradingAutoDecisionRow,
  type TradingStrategyRow,
} from '@cip/db';
import { dec } from '@cip/domain';
import { FUTURES_ASSET, utcDay } from '@cip/paper-engine';
import { type AuditEvent, AuditService } from '../audit/audit.service.js';
import type { AuthenticatedUser } from '../common/access.js';
import { ProblemError } from '../common/problem.js';
import { decodeCursor, encodeCursor } from '../market/market.repository.js';
import { TestnetRepository } from '../testnet/testnet.repository.js';
import { TestnetService } from '../testnet/testnet.service.js';
import { CLOCK, type Clock, DB, REDIS } from '../tokens.js';
import { type FuturesVenue, PracticeRepository } from './practice.repository.js';
import type { RequestMeta } from './practice.service.js';

/** `practice:commands` keeps about this many commands; the broker reads them within seconds. */
const COMMANDS_MAXLEN = '100000';
/** How long a stop or a "Close all" waits for the broker before answering 202. */
const SETTLE_WAIT_MS = 2_000;
const SETTLE_POLL_MS = 50;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const STALE =
  'Your automatic trading changed since you read it (another tab or device). Reload it and try again.';

const isFuturesVenue = (venue: string): venue is FuturesVenue =>
  (FUTURES_VENUES as readonly string[]).includes(venue);

/**
 * Automatic practice trading (REQUIREMENTS §11 revision 5, ADR 022): the signed-in user's own rules,
 * their switch, the stop button and the decision log. The api stores the rules and the switch and
 * tells the broker, in order with everything else on `practice:commands`; the broker decides and
 * places practice orders. Practice balances only: nothing here reaches an exchange.
 *
 * Its copy on the test network (ADR 028) is a second switch beside the rules: the broker then places
 * each automatic buy on the user's test-network account too. The api only stores the switch; the
 * stop button also tells the broker's test-network desk, through the test-network module.
 *
 * Automatic futures trading (ADR 029) is a second strategy of the user's, of kind `futures`, on
 * their futures account: longs on bullish setups and shorts on bearish ones, at the rules' leverage.
 * Every method names the kind it reads or changes (spot unless said), and the commands it appends
 * carry `kind=futures` for it. It never copies to the test network, and adds "Close all".
 */
@Injectable()
export class AutomaticService {
  constructor(
    @Inject(DB) private readonly db: Kysely<Database>,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly repo: PracticeRepository,
    private readonly audit: AuditService,
    private readonly testnetRepo: TestnetRepository,
    private readonly testnet: TestnetService,
  ) {}

  /** The user's automatic trading: the recommended rules, switched off, until they save their own. */
  async get(userId: string, kind: AutoStrategyKind = 'spot'): Promise<PracticeStrategy> {
    const row = await this.row(this.db, userId, kind);
    const { enabled, rules } = stored(row, kind);
    const now = this.clock();
    // The test network is spot only: automatic futures trading is never copied there. Its reasons
    // keep their order: off first, then another account than Binance's spot one.
    const futuresCopy: AutoTestnetUnavailable = enabled ? 'not_binance' : 'automatic_off';
    const [account, unavailable] = await Promise.all([
      this.db
        .selectFrom('trading.accounts')
        .select(['id', 'starting_balances'])
        .where('user_id', '=', userId)
        .where('venue_id', '=', rules.venue)
        .where('kind', '=', kind)
        .executeTakeFirst(),
      kind === 'spot' ? this.testnetUnavailable(this.db, userId, enabled, rules) : futuresCopy,
    ]);
    const day = account
      ? await this.db
          .selectFrom('trading.auto_days')
          .select(['orders', 'result'])
          .where('account_id', '=', account.id)
          .where('day', '=', utcDay(now))
          .executeTakeFirst()
      : undefined;
    const starting = account?.starting_balances ?? (await this.startingBalances(kind, rules));
    return {
      kind,
      enabled,
      rules,
      version: row?.version ?? 0,
      pausedUntil: row?.paused_until && row.paused_until.getTime() > now ? row.paused_until.getTime() : null,
      updatedAt: row?.updated_at.getTime() ?? null,
      today: {
        orders: day?.orders ?? 0,
        result: dec(day?.result ?? '0').toString(),
        asset: Object.keys(starting ?? {})[0] ?? '',
      },
      testnet: {
        enabled: kind === 'spot' && Boolean(row?.testnet_enabled),
        available: unavailable === null,
        unavailableReason: unavailable,
      },
    };
  }

  /** Saves the rules, against the version they were read at (409 when it moved on). */
  async update(
    user: AuthenticatedUser,
    body: UpdateAutoRulesRequest,
    meta: RequestMeta,
    kind: AutoStrategyKind = 'spot',
  ): Promise<PracticeStrategy> {
    const rules = rulesOfKind(body.rules, kind);
    await this.checkPairs(rules, kind);
    await this.db.transaction().execute(async (trx) => {
      const row = await this.row(trx, user.id, kind, true);
      if ((row?.version ?? 0) !== body.version) throw new ProblemError('CONFLICT', STALE);
      const strategyId = await this.write(trx, user, row, kind, { rules });
      await this.audit.record(
        event(user, meta, 'practice_auto.rules_changed', strategyId, kind, {
          version: body.version + 1,
          rules,
          ...(row ? { before: row.rules } : {}),
        }),
        trx,
      );
    });
    await this.command('strategy', user.id, kind);
    return this.get(user.id, kind);
  }

  /**
   * Switches it on, confirming the rules the user saw at `version`. The practice accounts it trades
   * on are opened first if the user has none yet: every spot account, or the futures account on the
   * rules' venue.
   */
  async switchOn(
    user: AuthenticatedUser,
    version: number,
    meta: RequestMeta,
    kind: AutoStrategyKind = 'spot',
  ): Promise<PracticeStrategy> {
    if (kind === 'spot') await this.repo.accountRows(user.id);
    else {
      const venue = stored(await this.row(this.db, user.id, kind), kind).rules.venue;
      if (isFuturesVenue(venue)) await this.repo.futuresAccountRow(user.id, venue);
    }
    await this.db.transaction().execute(async (trx) => {
      const row = await this.row(trx, user.id, kind, true);
      if ((row?.version ?? 0) !== version) throw new ProblemError('CONFLICT', STALE);
      const parsed = row
        ? AutoRulesSchema.safeParse(row.rules)
        : { success: true as const, data: defaultRules(kind) };
      if (!parsed.success)
        throw new ProblemError('VALIDATION_FAILED', 'Save your rules again before switching on.', {
          errors: [{ path: 'rules', message: 'The stored rules are no longer valid.' }],
        });
      const rules = kind === 'futures' ? rulesOfKind(parsed.data, kind) : parsed.data;
      await this.checkPairs(rules, kind);
      const strategyId = await this.write(trx, user, row, kind, { rules, enabled: true });
      await this.audit.record(
        event(user, meta, 'practice_auto.switched_on', strategyId, kind, { version: version + 1, rules }),
        trx,
      );
    });
    await this.command('strategy', user.id, kind);
    return this.get(user.id, kind);
  }

  /** Switches it off: nothing new is placed; its orders already working stay, with their stops and targets. */
  async switchOff(
    user: AuthenticatedUser,
    meta: RequestMeta,
    kind: AutoStrategyKind = 'spot',
  ): Promise<PracticeStrategy> {
    const changed = await this.db.transaction().execute(async (trx) => {
      const row = await this.row(trx, user.id, kind, true);
      if (!row?.enabled) return false;
      await this.write(trx, user, row, kind, { enabled: false });
      await this.audit.record(
        event(user, meta, 'practice_auto.switched_off', row.id, kind, { version: row.version + 1 }),
        trx,
      );
      return true;
    });
    if (changed) await this.command('strategy', user.id, kind);
    return this.get(user.id, kind);
  }

  /**
   * Switches the copy on the test network on (ADR 028), confirming the rules the user saw at
   * `version`: 409 when they changed since. It can be on only while automatic practice trading is
   * on, on the Binance account, with a verified test-network key and the test network on (422 with
   * the reason otherwise).
   */
  async testnetOn(user: AuthenticatedUser, version: number, meta: RequestMeta): Promise<PracticeStrategy> {
    await this.db.transaction().execute(async (trx) => {
      const row = await this.row(trx, user.id, 'spot', true);
      if ((row?.version ?? 0) !== version) throw new ProblemError('CONFLICT', STALE);
      const { enabled, rules } = stored(row, 'spot');
      // Without a row, automatic practice trading is off: refused before anything is written.
      const reason = await this.testnetUnavailable(trx, user.id, enabled, rules);
      if (reason) throw new ProblemError('ORDER_REFUSED', AUTO_TESTNET_UNAVAILABLE_TEXT[reason], { reason });
      const strategyId = await this.write(trx, user, row, 'spot', { testnetEnabled: true });
      await this.audit.record(
        event(user, meta, 'practice_auto.testnet_on', strategyId, 'spot', { version: version + 1, rules }),
        trx,
      );
    });
    await this.command('strategy', user.id, 'spot');
    return this.get(user.id);
  }

  /**
   * Switches the copy on the test network off: no new buys are copied there. Its buys already there
   * stay, with their exits, and are still cancelled when their setup ends. Already off changes
   * nothing.
   */
  async testnetOff(user: AuthenticatedUser, meta: RequestMeta): Promise<PracticeStrategy> {
    const changed = await this.db.transaction().execute(async (trx) => {
      const row = await this.row(trx, user.id, 'spot', true);
      if (!row?.testnet_enabled) return false;
      await this.write(trx, user, row, 'spot', { testnetEnabled: false });
      await this.audit.record(
        event(user, meta, 'practice_auto.testnet_off', row.id, 'spot', { version: row.version + 1 }),
        trx,
      );
      return true;
    });
    if (changed) await this.command('strategy', user.id, 'spot');
    return this.get(user.id);
  }

  /**
   * The stop button: switched off, its copy on the test network too, and every automatic order still
   * working cancelled by the broker, on the practice account and on the test network (exits
   * included, ADR 028). What it bought stays in the balances. Waits briefly for the broker:
   * `settled` is false while its orders are not all cancelled yet.
   *
   * For automatic futures trading (ADR 029) the stop cancels only the entries not yet filled: open
   * positions keep their stops and targets, so `settled` waits for those entries alone.
   */
  async stop(
    user: AuthenticatedUser,
    meta: RequestMeta,
    kind: AutoStrategyKind = 'spot',
  ): Promise<{ strategy: PracticeStrategy; settled: boolean }> {
    if (kind === 'futures') return this.stopFutures(user, meta);
    const [working, testnetWorking] = await Promise.all([
      this.liveAutoOrders(user.id, 'spot'),
      this.testnetRepo.liveCount(user.id, 'auto'),
    ]);
    const stopped = await this.db.transaction().execute(async (trx) => {
      const row = await this.row(trx, user.id, 'spot', true);
      if (!row) return false;
      // The copy goes off with it: a buy the test-network desk has not taken up yet is then not sent.
      await this.write(trx, user, row, 'spot', { enabled: false, testnetEnabled: false });
      await this.audit.record(
        event(user, meta, 'practice_auto.stopped', row.id, 'spot', {
          version: row.version + 1,
          liveOrders: working,
          testnetOrders: testnetWorking,
        }),
        trx,
      );
      return true;
    });
    if (!stopped) return { strategy: await this.get(user.id), settled: true };
    await this.command('stop_auto', user.id, 'spot');
    await this.testnet.stopAutomatic(user.id);
    const allCancelled = async () =>
      (await this.liveAutoOrders(user.id, 'spot')) === 0 &&
      (await this.testnetRepo.liveCount(user.id, 'auto')) === 0;
    let settled = working === 0 && testnetWorking === 0;
    for (const end = Date.now() + SETTLE_WAIT_MS; !settled && Date.now() < end;) {
      await sleep(SETTLE_POLL_MS);
      settled = await allCancelled();
    }
    return { strategy: await this.get(user.id), settled };
  }

  /**
   * "Close all" (ADR 029): the broker cancels automatic futures trading's working orders and closes
   * each of its open positions with a reduce-only market order. The switch stays as it is. Waits
   * briefly for the broker: `settled` once it has journalled the close (its
   * `practice_auto.closed_all` audit entry) or nothing automatic is left open, false before.
   */
  async closeAll(
    user: AuthenticatedUser,
    meta: RequestMeta,
  ): Promise<{ strategy: PracticeStrategy; settled: boolean }> {
    const [positions, orders] = await Promise.all([
      this.openAutoPositions(user.id),
      this.liveAutoOrders(user.id, 'futures'),
    ]);
    const strategyId = await this.db.transaction().execute(async (trx) => {
      const row = await this.row(trx, user.id, 'futures', true);
      if (!row) return null;
      await this.audit.record(
        event(user, meta, 'practice_auto.close_all_requested', row.id, 'futures', {
          version: row.version,
          openPositions: positions,
          liveOrders: orders,
        }),
        trx,
      );
      return row.id;
    });
    if (!strategyId) return { strategy: await this.get(user.id, 'futures'), settled: true };
    // The broker's audit entries after this point are this close's, or a later one's.
    const since = await this.lastAuditSeq();
    await this.command('close_auto', user.id, 'futures');
    const done = async () =>
      (await this.closedAllSince(strategyId, since)) ||
      ((await this.openAutoPositions(user.id)) === 0 &&
        (await this.liveAutoOrders(user.id, 'futures')) === 0);
    let settled = positions === 0 && orders === 0;
    for (const end = Date.now() + SETTLE_WAIT_MS; !settled && Date.now() < end;) {
      await sleep(SETTLE_POLL_MS);
      settled = await done();
    }
    return { strategy: await this.get(user.id, 'futures'), settled };
  }

  /** Every setup it considered for the user, and what it did, newest first. */
  async decisions(
    userId: string,
    q: PageQuery,
    kind: AutoStrategyKind = 'spot',
  ): Promise<Page<AutoDecision>> {
    let query = this.db
      .selectFrom('trading.auto_decisions as d')
      .innerJoin('trading.strategies as s', 's.id', 'd.strategy_id')
      .selectAll('d')
      .where('d.user_id', '=', userId)
      .where('s.kind', '=', kind);
    if (q.cursor) {
      const c = decodeCursor(q.cursor);
      query = query.where((eb) =>
        eb.or([
          eb('d.decided_at', '<', c.ts),
          eb.and([eb('d.decided_at', '=', c.ts), eb('d.id', '<', c.id)]),
        ]),
      );
    }
    const rows = await query
      .orderBy('d.decided_at', 'desc')
      .orderBy('d.id', 'desc')
      .limit(q.limit + 1)
      .execute();
    const page = rows.slice(0, q.limit);
    const buyIds = page.map((r) => r.order_id).filter((id): id is string => id !== null);
    const orders = buyIds.length
      ? await this.db
          .selectFrom('trading.orders')
          .select(['id', 'parent_id', 'type', 'quantity', 'limit_price', 'stop_price'])
          .where((eb) => eb.or([eb('id', 'in', buyIds), eb('parent_id', 'in', buyIds)]))
          .execute()
      : [];
    const last = page.at(-1);
    return {
      items: page.map((r) => ({
        id: r.id,
        setupId: r.setup_id,
        instrumentId: r.instrument_id,
        pattern: r.pattern as Pattern,
        outcome: r.outcome,
        reason: r.reason,
        orderId: r.order_id,
        order: r.order_id ? orderOf(r.order_id, orders) : null,
        strategyVersion: r.strategy_version,
        decidedAt: r.decided_at.getTime(),
        kind,
        direction: r.direction ?? null,
        testnet: testnetOf(r),
      })),
      nextCursor: rows.length > q.limit && last ? encodeCursor(last.decided_at, last.id) : null,
    };
  }

  // ----- internals -----

  private row(
    db: Kysely<Database>,
    userId: string,
    kind: AutoStrategyKind,
    lock = false,
  ): Promise<TradingStrategyRow | undefined> {
    const q = db
      .selectFrom('trading.strategies')
      .selectAll()
      .where('user_id', '=', userId)
      .where('kind', '=', kind);
    return (lock ? q.forUpdate() : q).executeTakeFirst();
  }

  /** What the account the rules trade on starts each period with, before it is opened. */
  private async startingBalances(kind: AutoStrategyKind, rules: AutoRules): Promise<Record<string, string>> {
    const settings = await this.repo.settings();
    return kind === 'futures'
      ? { [FUTURES_ASSET]: futuresSettingsOf(settings).startingBalance }
      : (settings.startingBalances[rules.venue] ?? {});
  }

  /**
   * Why the copy on the test network cannot be on now (ADR 028), checked in this order: automatic
   * practice trading is off, its rules trade another account than Binance's, the user's
   * test-network key is not verified, or the test network is off on this server (as `GET /testnet`
   * reports the venue). Null when it can be on.
   */
  private async testnetUnavailable(
    ex: Kysely<Database>,
    userId: string,
    enabled: boolean,
    rules: AutoRules,
  ): Promise<AutoTestnetUnavailable | null> {
    if (!enabled) return 'automatic_off';
    if (rules.venue !== 'binance') return 'not_binance';
    const [key, venue] = await Promise.all([
      this.testnetRepo.key(userId, ex),
      this.testnetRepo.venueStatus(),
    ]);
    if (key?.status !== 'verified') return 'no_key';
    if (venue.state === 'off') return 'test_network_off';
    return null;
  }

  /**
   * Creates the user's row of that kind on first use, or changes it; every change raises the
   * version. Returns its id.
   */
  private async write(
    trx: Kysely<Database>,
    user: AuthenticatedUser,
    row: TradingStrategyRow | undefined,
    kind: AutoStrategyKind,
    change: { rules?: AutoRules; enabled?: boolean; testnetEnabled?: boolean },
  ): Promise<string> {
    const now = new Date(this.clock());
    if (!row) {
      const id = uuidv7();
      await trx
        .insertInto('trading.strategies')
        .values({
          id,
          user_id: user.id,
          kind,
          enabled: change.enabled ?? false,
          rules: change.rules ?? defaultRules(kind),
          version: 1,
          updated_by: user.id,
          created_at: now,
          updated_at: now,
        })
        .execute();
      return id;
    }
    await trx
      .updateTable('trading.strategies')
      .set({
        ...(change.rules ? { rules: change.rules } : {}),
        ...(change.enabled !== undefined ? { enabled: change.enabled } : {}),
        ...(change.testnetEnabled !== undefined ? { testnet_enabled: change.testnetEnabled } : {}),
        version: row.version + 1,
        updated_by: user.id,
        updated_at: now,
      })
      .where('id', '=', row.id)
      .execute();
    return row.id;
  }

  /**
   * The pairs must be practice pairs on the rules' venue; for automatic futures trading, pairs
   * quoted in USDT, the only asset a futures account holds.
   */
  private async checkPairs(rules: AutoRules, kind: AutoStrategyKind): Promise<void> {
    if (!rules.instrumentIds.length) return;
    let query = this.db
      .selectFrom('market.instruments')
      .select('id')
      .where('id', 'in', rules.instrumentIds)
      .where('venue_id', '=', rules.venue)
      .where('role', '=', 'monitored');
    if (kind === 'futures') query = query.where('quote_asset', '=', FUTURES_ASSET);
    const known = new Set((await query.execute()).map((r) => r.id));
    const unknown = rules.instrumentIds.filter((id) => !known.has(id));
    if (unknown.length)
      throw new ProblemError(
        'VALIDATION_FAILED',
        kind === 'futures'
          ? `Choose practice pairs quoted in ${FUTURES_ASSET} on ${rules.venue}.`
          : `Choose practice pairs on ${rules.venue}.`,
        {
          errors: unknown.map((id) => ({
            path: `rules.instrumentIds.${rules.instrumentIds.indexOf(id)}`,
            message:
              kind === 'futures'
                ? `Not a practice pair quoted in ${FUTURES_ASSET} on this venue.`
                : 'Not a practice pair on this venue.',
          })),
        },
      );
  }

  /** Automatic orders still working on the user's accounts of that kind. */
  private async liveAutoOrders(userId: string, kind: AutoStrategyKind): Promise<number> {
    const r = await this.db
      .selectFrom('trading.orders as o')
      .innerJoin('trading.accounts as a', 'a.id', 'o.account_id')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('a.user_id', '=', userId)
      .where('a.kind', '=', kind)
      .where('o.source', '=', 'auto')
      .where('o.status', 'in', [...LIVE_ORDER_STATUSES])
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /**
   * The stop for automatic futures trading: switched off, and its entries not yet filled cancelled
   * by the broker. Open positions keep their stops and targets.
   */
  private async stopFutures(
    user: AuthenticatedUser,
    meta: RequestMeta,
  ): Promise<{ strategy: PracticeStrategy; settled: boolean }> {
    const working = await this.liveAutoEntries(user.id);
    const stopped = await this.db.transaction().execute(async (trx) => {
      const row = await this.row(trx, user.id, 'futures', true);
      if (!row) return false;
      await this.write(trx, user, row, 'futures', { enabled: false });
      await this.audit.record(
        event(user, meta, 'practice_auto.stopped', row.id, 'futures', {
          version: row.version + 1,
          liveOrders: working,
        }),
        trx,
      );
      return true;
    });
    if (!stopped) return { strategy: await this.get(user.id, 'futures'), settled: true };
    await this.command('stop_auto', user.id, 'futures');
    let settled = working === 0;
    for (const end = Date.now() + SETTLE_WAIT_MS; !settled && Date.now() < end;) {
      await sleep(SETTLE_POLL_MS);
      settled = (await this.liveAutoEntries(user.id)) === 0;
    }
    return { strategy: await this.get(user.id, 'futures'), settled };
  }

  /** Automatic futures entries still working: the orders that open positions, not their stops and targets. */
  private async liveAutoEntries(userId: string): Promise<number> {
    const r = await this.db
      .selectFrom('trading.orders as o')
      .innerJoin('trading.accounts as a', 'a.id', 'o.account_id')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('a.user_id', '=', userId)
      .where('a.kind', '=', 'futures')
      .where('o.source', '=', 'auto')
      .where('o.reduce_only', '=', false)
      .where('o.parent_id', 'is', null)
      .where('o.status', 'in', [...LIVE_ORDER_STATUSES])
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /**
   * The user's open futures positions that automatic trading opened: those with an automatic
   * opening fill since they opened.
   */
  private async openAutoPositions(userId: string): Promise<number> {
    const r = await this.db
      .selectFrom('trading.positions as p')
      .innerJoin('trading.accounts as a', 'a.id', 'p.account_id')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('a.user_id', '=', userId)
      .where('a.kind', '=', 'futures')
      .where('p.status', '=', 'open')
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('trading.fills as f')
            .innerJoin('trading.orders as o', 'o.id', 'f.order_id')
            .select('f.id')
            .whereRef('f.account_id', '=', 'p.account_id')
            .whereRef('f.instrument_id', '=', 'p.instrument_id')
            .whereRef('f.filled_at', '>=', 'p.opened_at')
            .where('o.source', '=', 'auto')
            .where('o.reduce_only', '=', false),
        ),
      )
      .executeTakeFirstOrThrow();
    return Number(r.n);
  }

  /** The newest audit entry's place in the chain ("0" for an empty log). */
  private async lastAuditSeq(): Promise<string> {
    const r = await this.db
      .selectFrom('app.audit_log')
      .select((eb) => eb.fn.max('chain_seq').as('seq'))
      .executeTakeFirst();
    return r?.seq ?? '0';
  }

  /** Whether the broker journalled a "Close all" of the strategy after `since` (ADR 029). */
  private async closedAllSince(strategyId: string, since: string): Promise<boolean> {
    const r = await this.db
      .selectFrom('app.audit_log')
      .select('chain_seq')
      .where('action', '=', 'practice_auto.closed_all')
      .where('target_id', '=', strategyId)
      .where('chain_seq', '>', since)
      .executeTakeFirst();
    return r !== undefined;
  }

  /** Spot commands keep Phase 16's fields; automatic futures trading's carry `kind=futures` (ADR 029). */
  private async command(type: PracticeCommandType, userId: string, kind: AutoStrategyKind): Promise<void> {
    await this.redis.xadd(
      PRACTICE_COMMANDS_STREAM,
      'MAXLEN',
      '~',
      COMMANDS_MAXLEN,
      '*',
      'type',
      type,
      'user',
      userId,
      ...(kind === 'futures' ? ['kind', 'futures'] : []),
    );
  }
}

const defaultRules = (kind: AutoStrategyKind): AutoRules =>
  kind === 'futures' ? DEFAULT_FUTURES_AUTO_RULES : DEFAULT_AUTO_RULES;

/**
 * The rules as a strategy of that kind keeps them. Spot rules have no directions or leverage (400).
 * Futures rules trade a futures account's venue, and get the recommended directions and leverage
 * when they name none (proposal 005: up and down, 1×).
 */
function rulesOfKind(rules: AutoRules, kind: AutoStrategyKind): AutoRules {
  const errors: { path: string; message: string }[] = [];
  if (kind === 'spot') {
    for (const field of ['directions', 'leverage'] as const)
      if (rules[field] !== undefined)
        errors.push({ path: `rules.${field}`, message: 'Only automatic futures trading has this.' });
    if (errors.length)
      throw new ProblemError(
        'VALIDATION_FAILED',
        'Directions and leverage are for automatic futures trading.',
        {
          errors,
        },
      );
    return rules;
  }
  if (!isFuturesVenue(rules.venue))
    throw new ProblemError(
      'VALIDATION_FAILED',
      'Automatic futures trading uses the futures account on Binance.',
      {
        errors: [{ path: 'rules.venue', message: 'Not a venue with a futures account.' }],
      },
    );
  return {
    ...rules,
    directions: [...new Set(rules.directions ?? DEFAULT_FUTURES_AUTO_RULES.directions!)],
    leverage: rules.leverage ?? DEFAULT_FUTURES_AUTO_RULES.leverage!,
  };
}

/** The stored rules, and whether automatic trading is on with them (never while they no longer validate). */
function stored(
  row: TradingStrategyRow | undefined,
  kind: AutoStrategyKind,
): { enabled: boolean; rules: AutoRules } {
  const parsed = row ? AutoRulesSchema.safeParse(row.rules) : null;
  const rules = parsed?.success ? parsed.data : defaultRules(kind);
  return {
    enabled: Boolean(row?.enabled && parsed?.success),
    // A futures strategy always shows its directions and leverage, the recommended ones when absent.
    rules:
      kind === 'futures'
        ? {
            ...rules,
            directions: rules.directions ?? DEFAULT_FUTURES_AUTO_RULES.directions!,
            leverage: rules.leverage ?? DEFAULT_FUTURES_AUTO_RULES.leverage!,
          }
        : rules,
  };
}

/** A placed buy's copy on the test network (ADR 028), from its decision's hand-off columns. */
function testnetOf(r: TradingAutoDecisionRow): AutoDecision['testnet'] {
  if (r.testnet_state === null) return null;
  return {
    state: r.testnet_state,
    reason: r.testnet_reason,
    orderId: r.testnet_order_id,
    priceGapPct: r.price_gap_pct === null ? null : dec(r.price_gap_pct).toString(),
  };
}

/**
 * An audit entry about the user's automatic trading. Automatic futures trading's say so with
 * `kind`; the spot ones keep Phase 16's details.
 */
function event(
  user: AuthenticatedUser,
  meta: RequestMeta,
  action: string,
  targetId: string,
  kind: AutoStrategyKind,
  details: Record<string, unknown>,
): AuditEvent {
  return {
    actorType: 'user',
    actorUserId: user.id,
    action,
    targetType: 'practice_strategy',
    targetId,
    ip: meta.ip,
    userAgent: meta.userAgent,
    details: kind === 'futures' ? { kind, ...details } : details,
  };
}

/** A buy's size and three prices, from it and its legs. */
function orderOf(
  buyId: string,
  rows: readonly {
    id: string;
    parent_id: string | null;
    type: string;
    quantity: string;
    limit_price: string | null;
    stop_price: string | null;
  }[],
): AutoDecision['order'] {
  const buy = rows.find((r) => r.id === buyId);
  if (!buy?.limit_price) return null;
  const leg = (type: string) => rows.find((r) => r.parent_id === buyId && r.type === type);
  const n = (v: string | null | undefined) => (v === null || v === undefined ? null : dec(v).toString());
  return {
    quantity: dec(buy.quantity).toString(),
    limitPrice: dec(buy.limit_price).toString(),
    stop: n(leg('stop')?.stop_price),
    target: n(leg('target')?.limit_price),
  };
}
