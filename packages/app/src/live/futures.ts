import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo, useSyncExternalStore } from 'react';
import {
  type AutoDecision,
  channels,
  FuturesAccountViewSchema,
  type FuturesPosition,
  type Page,
  type PracticeFill,
  type PracticeOrder,
  PracticeStrategySchema,
} from '@cip/contracts';
import type { FuturesVenue } from '../lib/futures.js';
import { useSession } from '../session.js';
import { useLiveClient } from './hooks.js';
import type { LiveClient } from './live-client.js';
import { FUTURES_KEYS, FUTURES_ORDERS, putOrder } from './practice.js';

/**
 * The signed-in user's simulated futures account (Phase 18, ADR 029): REST for the state; the
 * `practice` channel (usePracticeChannel) brings every change after. Open positions are valued at the
 * live prices the page already follows.
 */

const PAGE = 50;
const cursor = (c: string | null) => (c ? `&cursor=${encodeURIComponent(c)}` : '');

/** The futures account on a venue (opened on first use), with its figures and the futures settings. */
export function useFuturesAccount(venue: FuturesVenue) {
  const { client } = useSession();
  return useQuery({
    queryKey: FUTURES_KEYS.account(venue),
    queryFn: async () =>
      FuturesAccountViewSchema.parse(
        await client.request<unknown>('GET', `/api/v1/practice/futures/account?venue=${venue}`),
      ),
  });
}

/**
 * The open positions, every futures account's: read again every 5 s while shown (the server's last
 * prices stand in while the live connection is down), and after each fill.
 */
export function useFuturesPositions() {
  const { client } = useSession();
  return useQuery({
    queryKey: FUTURES_KEYS.positions,
    queryFn: async () =>
      [
        ...(
          await client.request<Page<FuturesPosition>>(
            'GET',
            '/api/v1/practice/futures/positions?status=open&limit=100',
          )
        ).items,
      ].sort((a, b) => a.openedAt - b.openedAt || (a.id < b.id ? -1 : 1)),
    refetchInterval: 5_000,
  });
}

/** Closed and liquidated positions, newest first. */
export function useFuturesPositionHistory() {
  const { client } = useSession();
  return useInfiniteQuery({
    queryKey: FUTURES_KEYS.closed,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      client.request<Page<FuturesPosition>>(
        'GET',
        `/api/v1/practice/futures/positions?status=done&limit=${PAGE}${cursor(pageParam)}`,
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
}

export function useFuturesOpenOrders() {
  const { client } = useSession();
  return useQuery({
    queryKey: FUTURES_KEYS.open,
    queryFn: async () =>
      [
        ...(
          await client.request<Page<PracticeOrder>>(
            'GET',
            '/api/v1/practice/futures/orders?status=open&limit=1000',
          )
        ).items,
      ].sort((a, b) => a.createdAt - b.createdAt),
  });
}

export function useFuturesOrderHistory() {
  const { client } = useSession();
  return useInfiniteQuery({
    queryKey: FUTURES_KEYS.done,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      client.request<Page<PracticeOrder>>(
        'GET',
        `/api/v1/practice/futures/orders?status=done&limit=${PAGE}${cursor(pageParam)}`,
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
}

export function useFuturesFills() {
  const { client } = useSession();
  return useInfiniteQuery({
    queryKey: FUTURES_KEYS.fills,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      client.request<Page<PracticeFill>>(
        'GET',
        `/api/v1/practice/futures/fills?limit=${PAGE}${cursor(pageParam)}`,
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
}

/** Automatic futures trading: its rules, switch, pause and today's figures. */
export function useFuturesStrategy() {
  const { client } = useSession();
  return useQuery({
    queryKey: FUTURES_KEYS.automatic,
    queryFn: async () =>
      PracticeStrategySchema.parse(
        await client.request<unknown>('GET', '/api/v1/practice/automatic/futures'),
      ),
  });
}

/** Every setup automatic futures trading considered, newest first. */
export function useFuturesDecisions() {
  const { client } = useSession();
  return useInfiniteQuery({
    queryKey: FUTURES_KEYS.decisions,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      client.request<Page<AutoDecision>>(
        'GET',
        `/api/v1/practice/automatic/futures/decisions?limit=20${cursor(pageParam)}`,
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
}

/** Puts a futures order into the open futures orders (or takes it out once finished). */
export function useApplyFuturesOrder() {
  const queryClient = useQueryClient();
  return (order: PracticeOrder) => putOrder(queryClient, FUTURES_ORDERS, order);
}

const lastOf = (data: unknown): string | null => {
  const last = (data as { last?: unknown } | null)?.last;
  return typeof last === 'string' && last !== '' ? last : null;
};

/**
 * The last trade price of several pairs, from their `ticker:{id}` channels, told to React at most
 * once per `minIntervalMs` (the first change after a quiet period at once): four pairs at 4 Hz render
 * at most 4 times a second, not 16.
 */
class LastPricesStore {
  private value: ReadonlyMap<string, string> = new Map();
  private pending: Map<string, string> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastEmit = -Infinity;
  private readonly listeners = new Set<() => void>();
  private releases: (() => void)[] = [];

  constructor(
    private readonly live: LiveClient,
    private readonly ids: readonly string[],
    private readonly minIntervalMs: number,
  ) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.listeners.size === 1) this.attach();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size > 0) return;
      for (const release of this.releases) release();
      this.releases = [];
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = null;
    };
  };

  readonly getSnapshot = (): ReadonlyMap<string, string> => this.value;

  private attach(): void {
    const known = new Map(this.value);
    for (const id of this.ids) {
      const name = channels.ticker(id);
      // A channel another part of the page already follows: its latest value, at once.
      const current = lastOf(this.live.peek(name)?.data);
      if (current !== null) known.set(id, current);
      this.releases.push(
        this.live.subscribe(name, {
          onSnapshot: (data) => this.set(id, lastOf(data)),
          onMessage: (message) => {
            if (message.type === 'ticker') this.set(id, lastOf(message.data));
          },
        }),
      );
    }
    this.value = known;
  }

  private set(id: string, price: string | null): void {
    if (price === null) return;
    const base = this.pending ?? this.value;
    if (base.get(id) === price) return;
    this.pending = new Map(base).set(id, price);
    if (this.timer !== null) return;
    const wait = this.lastEmit + this.minIntervalMs - Date.now();
    if (wait <= 0) this.emit();
    else
      this.timer = setTimeout(() => {
        this.timer = null;
        this.emit();
      }, wait);
  }

  private emit(): void {
    if (!this.pending) return;
    this.value = this.pending;
    this.pending = null;
    this.lastEmit = Date.now();
    for (const listener of [...this.listeners]) listener();
  }
}

/** The live last price of each pair, by instrument id; a pair with none yet is missing. */
export function useLastPrices(
  instrumentIds: readonly string[],
  minIntervalMs = 250,
): ReadonlyMap<string, string> {
  const live = useLiveClient();
  const key = [...new Set(instrumentIds)].sort().join(' ');
  const store = useMemo(
    () => new LastPricesStore(live, key === '' ? [] : key.split(' '), minIntervalMs),
    [live, key, minIntervalMs],
  );
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}
