import {
  type QueryClient,
  type QueryKey,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  type AutoDecision,
  channels,
  type FuturesAccountView,
  type FuturesPosition,
  type Page,
  type PracticeAccount,
  PracticeAccountMessageSchema,
  type PracticeAccounts,
  PracticeAccountsSchema,
  type PracticeAutomaticMessage,
  PracticeAutomaticMessageSchema,
  type PracticeFill,
  PracticeFillMessageSchema,
  type PracticeOrder,
  PracticeOrderMessageSchema,
  type PracticePosition,
  PracticePositionMessageSchema,
  PracticeSnapshotSchema,
  PracticeStrategySchema,
} from '@cip/contracts';
import { applyPosition, FUTURES_ASSET, isFuturesOrder } from '../lib/futures.js';
import { applyAccount, applyOrder, isLiveOrder } from '../lib/practice.js';
import { useSession } from '../session.js';
import { useChannel } from './hooks.js';

/**
 * The signed-in user's practice account (ADR 021): REST for the state, the `practice` channel for
 * every change after. A reconnect that cannot replay what it missed brings the balances and open
 * orders back from the server's snapshot (criterion 14.9).
 */
export const PRACTICE_KEYS = {
  all: ['practice'],
  account: ['practice', 'account'],
  open: ['practice', 'orders', 'open'],
  done: ['practice', 'orders', 'done'],
  fills: ['practice', 'fills'],
  positions: ['practice', 'positions'],
  /** Automatic practice trading (ADR 022); its decision log sits under it. */
  automatic: ['practice', 'automatic'],
  decisions: ['practice', 'automatic', 'decisions'],
} as const;

/**
 * The futures practice account (Phase 18, ADR 029) and its automatic trading, under a prefix of their
 * own: spot's changes never read them again, and theirs never read spot's.
 */
export const FUTURES_KEYS = {
  all: ['practice', 'futures'],
  /** Every venue's account (Binance, or the replay venue in the end-to-end tests). */
  accounts: ['practice', 'futures', 'account'],
  account: (venue: string) => ['practice', 'futures', 'account', venue] as const,
  positions: ['practice', 'futures', 'positions', 'open'],
  closed: ['practice', 'futures', 'positions', 'done'],
  open: ['practice', 'futures', 'orders', 'open'],
  done: ['practice', 'futures', 'orders', 'done'],
  fills: ['practice', 'futures', 'fills'],
  automatic: ['practice', 'futures', 'automatic'],
  decisions: ['practice', 'futures', 'automatic', 'decisions'],
} as const;

const PAGE = 50;

/** Spot accounts only: the futures account has its own tab (an older server may list it here too). */
export function usePracticeAccount() {
  const { client } = useSession();
  return useQuery({
    queryKey: PRACTICE_KEYS.account,
    queryFn: async () => {
      const read = PracticeAccountsSchema.parse(
        await client.request<unknown>('GET', '/api/v1/practice/account'),
      );
      return { ...read, accounts: read.accounts.filter((a) => a.kind !== 'futures') };
    },
  });
}

export function useOpenPracticeOrders() {
  const { client } = useSession();
  return useQuery({
    queryKey: PRACTICE_KEYS.open,
    queryFn: async () =>
      (
        await client.request<Page<PracticeOrder>>('GET', '/api/v1/practice/orders?status=open&limit=1000')
      ).items
        .filter((o) => !isFuturesOrder(o))
        .sort((a, b) => a.createdAt - b.createdAt),
  });
}

/** Valued at the last prices: refreshed every 5 s while shown, and after each fill. */
export function usePracticePositions() {
  const { client } = useSession();
  return useQuery({
    queryKey: PRACTICE_KEYS.positions,
    queryFn: () => client.request<PracticePosition[]>('GET', '/api/v1/practice/positions'),
    refetchInterval: 5_000,
  });
}

export function usePracticeHistory() {
  const { client } = useSession();
  return useInfiniteQuery({
    queryKey: PRACTICE_KEYS.done,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const page = await client.request<Page<PracticeOrder>>(
        'GET',
        `/api/v1/practice/orders?status=done&limit=${PAGE}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`,
      );
      return { ...page, items: page.items.filter((o) => !isFuturesOrder(o)) };
    },
    getNextPageParam: (last) => last.nextCursor,
  });
}

export function usePracticeFills() {
  const { client } = useSession();
  return useInfiniteQuery({
    queryKey: PRACTICE_KEYS.fills,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      client.request<Page<PracticeFill>>(
        'GET',
        `/api/v1/practice/fills?limit=${PAGE}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`,
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
}

/** The user's automatic practice trading: rules, switch, pause and today's figures. */
export function useAutoStrategy() {
  const { client } = useSession();
  return useQuery({
    queryKey: PRACTICE_KEYS.automatic,
    queryFn: async () =>
      PracticeStrategySchema.parse(await client.request<unknown>('GET', '/api/v1/practice/automatic')),
  });
}

/** Every setup it considered, newest first. */
export function useAutoDecisions() {
  const { client } = useSession();
  return useInfiniteQuery({
    queryKey: PRACTICE_KEYS.decisions,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const page = await client.request<Page<AutoDecision>>(
        'GET',
        `/api/v1/practice/automatic/decisions?limit=20${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`,
      );
      // Automatic futures trading keeps its own log, on the futures tab.
      return { ...page, items: page.items.filter((d) => d.kind !== 'futures') };
    },
    getNextPageParam: (last) => last.nextCursor,
  });
}

/**
 * The newest copy of every order this client has seen, finished ones included. The answer to a
 * request (placing or cancelling) can arrive after the channel has already said how the order ended:
 * a market order often fills before its own answer is read. That older copy must not bring a
 * finished order back into the open orders.
 */
const newestSeen = new WeakMap<QueryClient, Map<string, PracticeOrder>>();

function seenBy(queryClient: QueryClient): Map<string, PracticeOrder> {
  let seen = newestSeen.get(queryClient);
  if (!seen) {
    seen = new Map<string, PracticeOrder>();
    newestSeen.set(queryClient, seen);
  }
  return seen;
}

/** Whether `a` is a later state of the order than `b`. */
function later(a: PracticeOrder, b: PracticeOrder): boolean {
  return a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && !isLiveOrder(a) && isLiveOrder(b));
}

/** Remembers the copies a server snapshot brought, so older ones that arrive later are ignored. */
function remember(queryClient: QueryClient, orders: readonly PracticeOrder[]): void {
  const seen = seenBy(queryClient);
  for (const o of orders) {
    const held = seen.get(o.id);
    if (!held || !later(held, o)) seen.set(o.id, o);
  }
}

/** Where a kind of practice account keeps its open and its finished orders. */
export interface OrderKeys {
  open: QueryKey;
  done: QueryKey;
}
const SPOT_ORDERS: OrderKeys = { open: PRACTICE_KEYS.open, done: PRACTICE_KEYS.done };
export const FUTURES_ORDERS: OrderKeys = { open: FUTURES_KEYS.open, done: FUTURES_KEYS.done };

/** Puts an order into the open orders (or takes it out once finished), unless a newer copy was seen. */
export function putOrder(queryClient: QueryClient, keys: OrderKeys, order: PracticeOrder): void {
  const seen = seenBy(queryClient);
  const held = seen.get(order.id);
  if (held && later(held, order)) return;
  seen.set(order.id, order);
  queryClient.setQueryData<PracticeOrder[]>(keys.open, (prev) => (prev ? applyOrder(prev, order) : prev));
  if (!isLiveOrder(order)) void queryClient.invalidateQueries({ queryKey: keys.done });
}

/** Puts a spot order into the open orders (or takes it out once finished), unless a newer copy was seen. */
export function useApplyOrder() {
  const queryClient = useQueryClient();
  return (order: PracticeOrder) => putOrder(queryClient, SPOT_ORDERS, order);
}

/**
 * A futures position that changed (ADR 029): into the open positions, or out of them and into the
 * history once closed or liquidated. Its margin counts in its account's figures, read again.
 */
export function putPosition(queryClient: QueryClient, position: FuturesPosition): void {
  queryClient.setQueryData<FuturesPosition[]>(FUTURES_KEYS.positions, (prev) =>
    prev ? applyPosition(prev, position) : prev,
  );
  if (position.status !== 'open') void queryClient.invalidateQueries({ queryKey: FUTURES_KEYS.closed });
  void queryClient.invalidateQueries({ queryKey: FUTURES_KEYS.account(position.venue) });
}

/** A futures account's balances, shown at once; its margin, result and equity are read again. */
export function putFuturesAccount(queryClient: QueryClient, account: PracticeAccount): void {
  const usdt = account.balances.find((b) => b.asset === FUTURES_ASSET);
  queryClient.setQueryData<FuturesAccountView>(FUTURES_KEYS.account(account.venue), (prev) =>
    prev
      ? { ...prev, account, ...(usdt ? { available: usdt.available, reserved: usdt.reserved } : {}) }
      : prev,
  );
  void queryClient.invalidateQueries({ queryKey: FUTURES_KEYS.account(account.venue) });
}

/** What the futures tab hears from the channel, for its announcements. */
export interface FuturesChannelEvents {
  onFill?: (fill: PracticeFill, order: PracticeOrder) => void;
  onOrder?: (order: PracticeOrder) => void;
  onPosition?: (position: FuturesPosition) => void;
  onAutomatic?: (message: PracticeAutomaticMessage) => void;
}

/** Which automatic trading a message is about: spot's when it does not say (ADR 029). */
const automaticKind = (m: PracticeAutomaticMessage) => (m.event === 'decision' ? m.decision.kind : m.kind);

/**
 * Follows the `practice` channel for as long as the page is shown. Each message goes to its own kind
 * of account: futures orders (they carry a leverage or only reduce a position), fills, accounts,
 * positions and automatic trading to the futures tab's lists, the rest to spot's, so spot screens
 * never show a futures order. `onFill` hears each new spot fill, and `onAutomatic` each automatic spot
 * trading decision, pause or stop; `futures` the same for the futures tab (none replayed after a
 * reconnect), for an announcement.
 */
export function usePracticeChannel(
  onFill?: (fill: PracticeFill, order: PracticeOrder) => void,
  onAutomatic?: (message: PracticeAutomaticMessage) => void,
  futures: FuturesChannelEvents = {},
): void {
  const queryClient = useQueryClient();
  const refresh = (...keys: QueryKey[]) => {
    for (const key of keys) void queryClient.invalidateQueries({ queryKey: key });
  };
  useChannel(channels.practice, {
    onSnapshot: (raw) => {
      const snap = PracticeSnapshotSchema.safeParse(raw);
      if (!snap.success) return;
      queryClient.setQueryData<PracticeAccounts>(PRACTICE_KEYS.account, (prev) =>
        prev ? { ...prev, accounts: snap.data.accounts.filter((a) => a.kind !== 'futures') } : prev,
      );
      remember(queryClient, snap.data.openOrders);
      queryClient.setQueryData<PracticeOrder[]>(
        PRACTICE_KEYS.open,
        snap.data.openOrders.filter((o) => !isFuturesOrder(o)),
      );
      // The futures tab reads everything again: the snapshot may not carry its account.
      refresh(
        PRACTICE_KEYS.done,
        PRACTICE_KEYS.fills,
        PRACTICE_KEYS.positions,
        PRACTICE_KEYS.automatic,
        FUTURES_KEYS.all,
      );
    },
    onMessage: (message, meta) => {
      if (message.type === 'practice.order') {
        const m = PracticeOrderMessageSchema.safeParse(message.data);
        if (!m.success) return;
        if (!isFuturesOrder(m.data.order)) putOrder(queryClient, SPOT_ORDERS, m.data.order);
        else {
          putOrder(queryClient, FUTURES_ORDERS, m.data.order);
          if (!meta.resync) futures.onOrder?.(m.data.order);
        }
      } else if (message.type === 'practice.fill') {
        const m = PracticeFillMessageSchema.safeParse(message.data);
        if (!m.success) return;
        if (isFuturesOrder(m.data.order)) {
          putOrder(queryClient, FUTURES_ORDERS, m.data.order);
          refresh(FUTURES_KEYS.fills, FUTURES_KEYS.positions, FUTURES_KEYS.accounts);
          if (!meta.resync) futures.onFill?.(m.data.fill, m.data.order);
          return;
        }
        putOrder(queryClient, SPOT_ORDERS, m.data.order);
        refresh(PRACTICE_KEYS.fills, PRACTICE_KEYS.positions);
        if (!meta.resync) onFill?.(m.data.fill, m.data.order);
      } else if (message.type === 'practice.account') {
        const m = PracticeAccountMessageSchema.safeParse(message.data);
        if (!m.success) return;
        if (m.data.account.kind === 'futures') putFuturesAccount(queryClient, m.data.account);
        else
          queryClient.setQueryData<PracticeAccounts>(PRACTICE_KEYS.account, (prev) =>
            prev ? { ...prev, accounts: applyAccount(prev.accounts, m.data.account) } : prev,
          );
      } else if (message.type === 'practice.position') {
        const m = PracticePositionMessageSchema.safeParse(message.data);
        if (!m.success) return;
        putPosition(queryClient, m.data.position);
        if (!meta.resync) futures.onPosition?.(m.data.position);
      } else if (message.type === 'practice.automatic') {
        const m = PracticeAutomaticMessageSchema.safeParse(message.data);
        if (!m.success) return;
        if (automaticKind(m.data) === 'futures') {
          // Its state, today's figures and the decision log: read again.
          refresh(FUTURES_KEYS.automatic);
          if (!meta.resync) futures.onAutomatic?.(m.data);
          return;
        }
        refresh(PRACTICE_KEYS.automatic);
        if (!meta.resync) onAutomatic?.(m.data);
      }
    },
  });
}
