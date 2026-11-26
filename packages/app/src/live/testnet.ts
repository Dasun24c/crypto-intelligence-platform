import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  channels,
  type Page,
  type TestnetAccount,
  TestnetAccountSchema,
  type TestnetBook,
  type TestnetFill,
  TestnetFillMessageSchema,
  type TestnetOrder,
  TestnetOrderMessageSchema,
  TestnetOrderSchema,
  type TestnetOverview,
  TestnetOverviewSchema,
  type TestnetPair,
  TestnetStatusMessageSchema,
} from '@cip/contracts';
import { ApiError } from '../api/client.js';
import { useSession } from '../session.js';
import { useChannel } from './hooks.js';
import { PRACTICE_KEYS } from './practice.js';

/**
 * The signed-in user's test-network account (Phase 15, ADR 027): REST for the state, and the
 * `practice` channel's `testnet.*` messages for every change after, which refresh what they touch.
 * Since Phase 17 (ADR 028) the page also shows the switch of automatic trading on the test network,
 * which `practice.automatic` messages refresh.
 */
export const TESTNET_KEYS = {
  all: ['testnet'],
  overview: ['testnet', 'overview'],
  account: ['testnet', 'account'],
  pairs: ['testnet', 'pairs'],
  book: (symbol: string) => ['testnet', 'book', symbol] as const,
  open: ['testnet', 'orders', 'open'],
  history: ['testnet', 'orders', 'all'],
  fills: ['testnet', 'fills'],
} as const;

const PAGE = 50;

/**
 * An order as the contract reads it, with the defaults of the fields a server from before Phase 17
 * leaves out (`source` manual, `role` entry, no exit); one that does not read is kept as it came.
 */
function readOrder(raw: TestnetOrder): TestnetOrder {
  const parsed = TestnetOrderSchema.safeParse(raw);
  return parsed.success ? parsed.data : raw;
}

export function useTestnetOverview() {
  const { client } = useSession();
  return useQuery({
    queryKey: TESTNET_KEYS.overview,
    queryFn: async () => TestnetOverviewSchema.parse(await client.request<unknown>('GET', '/api/v1/testnet')),
    // The venue's connection and the key's verdict change without a message while the broker connects.
    refetchInterval: 5_000,
  });
}

export function useTestnetAccount(enabled: boolean) {
  const { client } = useSession();
  return useQuery({
    queryKey: TESTNET_KEYS.account,
    queryFn: async () =>
      TestnetAccountSchema.parse(await client.request<unknown>('GET', '/api/v1/testnet/account')),
    enabled,
  });
}

export function useTestnetPairs(enabled: boolean) {
  const { client } = useSession();
  return useQuery({
    queryKey: TESTNET_KEYS.pairs,
    queryFn: () => client.request<TestnetPair[]>('GET', '/api/v1/testnet/pairs'),
    enabled,
    refetchInterval: 60_000,
  });
}

/** The pair's book on the test network: its own prices, read every 2 s while the ticket is shown. */
export function useTestnetBook(symbol: string | null) {
  const { client } = useSession();
  return useQuery({
    queryKey: TESTNET_KEYS.book(symbol ?? ''),
    queryFn: async (): Promise<TestnetBook | null> => {
      try {
        return await client.request<TestnetBook>(
          'GET',
          `/api/v1/testnet/book/${encodeURIComponent(symbol!)}`,
        );
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) return null;
        throw err;
      }
    },
    enabled: symbol !== null,
    refetchInterval: 2_000,
  });
}

export function useTestnetOpenOrders(enabled: boolean) {
  const { client } = useSession();
  return useQuery({
    queryKey: TESTNET_KEYS.open,
    queryFn: async () =>
      (
        await client.request<Page<TestnetOrder>>('GET', '/api/v1/testnet/orders?status=open&limit=1000')
      ).items.map(readOrder),
    enabled,
  });
}

export function useTestnetHistory(enabled: boolean) {
  const { client } = useSession();
  return useInfiniteQuery({
    queryKey: TESTNET_KEYS.history,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam }) => {
      const page = await client.request<Page<TestnetOrder>>(
        'GET',
        `/api/v1/testnet/orders?status=all&limit=${PAGE}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`,
      );
      return { ...page, items: page.items.map(readOrder) };
    },
    getNextPageParam: (last) => last.nextCursor,
    enabled,
  });
}

export function useTestnetFills(enabled: boolean) {
  const { client } = useSession();
  return useInfiniteQuery({
    queryKey: TESTNET_KEYS.fills,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      client.request<Page<TestnetFill>>(
        'GET',
        `/api/v1/testnet/fills?limit=${PAGE}${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`,
      ),
    getNextPageParam: (last) => last.nextCursor,
    enabled,
  });
}

/** Puts an order the client was told about into the lists, so they show it before they are read again. */
export function useApplyTestnetOrder() {
  const queryClient = useQueryClient();
  return (answer: TestnetOrder) => {
    const order = readOrder(answer);
    queryClient.setQueryData<TestnetOrder[]>(TESTNET_KEYS.open, (prev) => {
      if (!prev) return prev;
      const rest = prev.filter((o) => o.id !== order.id);
      const live = ['new', 'sending', 'unknown', 'open', 'partially_filled'].includes(order.status);
      return live ? [order, ...rest].sort((a, b) => b.createdAt - a.createdAt) : rest;
    });
    void queryClient.invalidateQueries({ queryKey: TESTNET_KEYS.history });
  };
}

/**
 * Follows the `practice` channel's test-network messages while the page is shown. `onFill` hears each
 * new fill and `onReset` a reset of the test network (not those replayed after a reconnect), for an
 * announcement. A reconnect's snapshot reads everything again. Automatic trading's messages (a
 * decision, a pause, a stop) read its state again, for the switch of automatic trading on the test
 * network.
 */
export function useTestnetChannel(
  onFill?: (fill: TestnetFill, order: TestnetOrder) => void,
  onReset?: (orderIds: string[]) => void,
): void {
  const queryClient = useQueryClient();
  const applyOrder = useApplyTestnetOrder();
  const refresh = (...keys: (readonly string[])[]) => {
    for (const key of keys) void queryClient.invalidateQueries({ queryKey: key });
  };
  useChannel(channels.practice, {
    onSnapshot: () => refresh(TESTNET_KEYS.all, PRACTICE_KEYS.automatic),
    onMessage: (message, meta) => {
      if (message.type === 'practice.automatic') {
        refresh(PRACTICE_KEYS.automatic);
      } else if (message.type === 'testnet.order') {
        const m = TestnetOrderMessageSchema.safeParse(message.data);
        if (m.success) applyOrder(m.data.order);
        refresh(TESTNET_KEYS.open, TESTNET_KEYS.account);
      } else if (message.type === 'testnet.fill') {
        const m = TestnetFillMessageSchema.safeParse(message.data);
        if (!m.success) return;
        applyOrder(m.data.order);
        refresh(TESTNET_KEYS.fills, TESTNET_KEYS.open, TESTNET_KEYS.account);
        if (!meta.resync) onFill?.(m.data.fill, m.data.order);
      } else if (message.type === 'testnet.account') {
        const m = TestnetAccountSchema.safeParse((message.data as { account?: unknown } | null)?.account);
        if (m.success) queryClient.setQueryData<TestnetAccount>(TESTNET_KEYS.account, m.data);
      } else if (message.type === 'testnet.status') {
        const m = TestnetStatusMessageSchema.safeParse(message.data);
        if (!m.success) return;
        queryClient.setQueryData<TestnetOverview>(TESTNET_KEYS.overview, (prev) =>
          prev ? { ...prev, key: m.data.key, connection: m.data.connection } : prev,
        );
        if (m.data.reset) {
          refresh(TESTNET_KEYS.open, TESTNET_KEYS.history, TESTNET_KEYS.account);
          if (!meta.resync) onReset?.(m.data.reset.orderIds);
        }
      }
    },
  });
}
