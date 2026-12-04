import { useEffect, useMemo, useState } from 'react';
import {
  useAnalyticsQuery,
  type QueryRegistry,
  type UseAnalyticsQueryOptions,
  type UseAnalyticsQueryResult,
} from '@databricks/appkit-ui/react';
import { useCatalogParams, useJson, useKit } from '@/lib/kit';
import { coerceAnalyticsRows } from '@/lib/query-coercion';
import {
  clearSwrCache,
  formatAsOf,
  isAuthFailure,
  readSwrCacheByHash,
  stableParamsHash,
  WARMING_THRESHOLD_MS,
  writeSwrCacheByHash,
} from '@/lib/swr-cache';

export type SwrQueryKey = keyof {
  [K in keyof QueryRegistry as string extends K ? never : K]: QueryRegistry[K];
};
export type SwrParams<K extends SwrQueryKey> = QueryRegistry[K]['parameters'];
export type SwrResult<K extends SwrQueryKey> = QueryRegistry[K]['result'];

export {
  buildSwrCacheKey,
  canonicalizeParams,
  clearSwrCache,
  DEFAULT_SWR_MAX_AGE_MS,
  formatAsOf,
  isAllowedSwrQueryKey,
  isAuthFailure,
  readSwrCache,
  stableParamsHash,
  SWR_ACTIVE_USER_KEY,
  SWR_ALLOWED_QUERY_KEYS,
  SWR_ENTRY_PREFIX,
  SWR_KEY_PREFIX,
  syncSwrUser,
  WARMING_THRESHOLD_MS,
  writeSwrCache,
  type SwrCacheEntry,
} from '@/lib/swr-cache';

export interface SwrAnalyticsQueryResult<T> extends UseAnalyticsQueryResult<T> {
  /** True when cached data is already rendered and a live refresh is running in the background. */
  refreshing: boolean;
  /** True while displayed rows come from sessionStorage cache instead of the live response. */
  isStale: boolean;
  /** Timestamp (epoch ms) when the currently displayed cached snapshot was recorded. */
  cachedAt: number | null;
  /** Subtle freshness badge text (e.g. "as of just now", "as of 3m ago") while displaying cached rows. */
  asOf: string | null;
  /** True when loading with no cached data for longer than 2,000 ms. */
  warming: boolean;
}

/**
 * Transitions from false to true once `active` stays true continuously past `delayMs` (default 2,000 ms).
 * Used to switch a cold-start loading label from "Loading…" to "Warming the SQL warehouse…".
 */
export function useWarmingDelay(active: boolean, delayMs: number = WARMING_THRESHOLD_MS): boolean {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setElapsed(true), delayMs);
    return () => {
      clearTimeout(timer);
      setElapsed(false);
    };
  }, [active, delayMs]);
  return active && elapsed;
}

/**
 * Stale-while-revalidate wrapper around AppKit's `useAnalyticsQuery`.
 * - Caches ONLY allowlisted aggregate query results in `sessionStorage` (never `localStorage`).
 * - Renders cached rows immediately with an honest `"as of <relative time>"` label while refreshing in the background.
 * - Clears cached entries on user change, sign-out, or 401/403 errors.
 * - Exposes `warming` when loading with no cached data takes > 2,000 ms.
 */
export function useSwrAnalyticsQuery<K extends SwrQueryKey>(
  queryKey: K,
  parameters?: SwrParams<K> | null,
  options?: UseAnalyticsQueryOptions<'JSON_ARRAY'>
): SwrAnalyticsQueryResult<SwrResult<K>> {
  type TResult = SwrResult<K>;

  const { catalog, user } = useKit();
  const autoStart = options?.autoStart ?? true;
  const paramsHash = stableParamsHash(parameters);
  const live = useAnalyticsQuery<TResult, K, 'JSON_ARRAY'>(
    queryKey,
    parameters as Parameters<typeof useAnalyticsQuery<TResult, K, 'JSON_ARRAY'>>[1],
    options
  );
  const authFailed = isAuthFailure(live.error, live.errorCode);

  useEffect(() => {
    if (authFailed) {
      clearSwrCache();
    }
  }, [authFailed]);

  const liveData = useMemo(() => coerceAnalyticsRows(queryKey, live.data), [live.data, queryKey]);

  const cached = useMemo(() => {
    if (!autoStart || authFailed) return null;
    const entry = readSwrCacheByHash<TResult>({
      catalog,
      user,
      queryKey,
      paramsHash,
    });
    if (!entry) return null;
    return {
      ...entry,
      data: coerceAnalyticsRows(queryKey, entry.data) as TResult,
    };
  }, [autoStart, authFailed, catalog, paramsHash, queryKey, user]);

  useEffect(() => {
    if (!autoStart || authFailed || live.error || live.loading || liveData === null) return;
    writeSwrCacheByHash({
      catalog,
      user,
      queryKey,
      paramsHash,
      data: liveData,
    });
  }, [autoStart, authFailed, catalog, liveData, live.error, live.loading, paramsHash, queryKey, user]);

  const hasLiveData = liveData !== null;
  const usableCache = !authFailed && !live.error && !hasLiveData ? cached : null;
  const data = hasLiveData ? liveData : (usableCache?.data ?? null);
  const isStale = !hasLiveData && usableCache !== null;
  const loading = autoStart && live.loading && data === null;
  const refreshing = autoStart && live.loading && data !== null;
  const warming = useWarmingDelay(loading, WARMING_THRESHOLD_MS);

  const [tickNow, setTickNow] = useState(() => Date.now());
  useEffect(() => {
    if (!isStale) return;
    const immediate = setTimeout(() => setTickNow(Date.now()), 0);
    const interval = setInterval(() => setTickNow(Date.now()), 30_000);
    return () => {
      clearTimeout(immediate);
      clearInterval(interval);
    };
  }, [isStale, paramsHash]);

  const cachedAt = isStale ? usableCache.savedAt : null;
  const asOf = cachedAt !== null ? formatAsOf(cachedAt, Math.max(tickNow, cachedAt)) : null;

  return {
    data,
    loading,
    error: live.error,
    errorCode: live.errorCode,
    warehouseStatus: live.warehouseStatus,
    refreshing,
    isStale,
    cachedAt,
    asOf,
    warming,
  };
}

/** SWR-backed version of `useReviewQueue` for Overview and Evals cards. */
export function useSwrReviewQueue() {
  const params = useCatalogParams();
  const dataset = useSwrAnalyticsQuery('review_dataset', params);
  const created = (dataset.data?.[0]?.present ?? 0) > 0;
  const queue = useSwrAnalyticsQuery('review_pending', params, { autoStart: created });
  if (dataset.error) {
    return {
      error: dataset.error,
      loading: false,
      created,
      row: undefined,
      asOf: null,
      refreshing: false,
      warming: false,
    };
  }
  if (dataset.loading || !dataset.data) {
    return {
      error: null,
      loading: true,
      created,
      row: undefined,
      asOf: null,
      refreshing: false,
      warming: dataset.warming,
    };
  }
  if (!created) {
    return {
      error: null,
      loading: false,
      created,
      row: undefined,
      asOf: dataset.asOf,
      refreshing: dataset.refreshing,
      warming: false,
    };
  }
  return {
    error: queue.error,
    loading: queue.loading || !queue.data,
    created,
    row: queue.data?.[0],
    asOf: queue.asOf ?? dataset.asOf,
    refreshing: queue.refreshing || dataset.refreshing,
    warming: queue.warming,
  };
}

export interface SwrJsonResult<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  nextAction: string | null;
  refreshing: boolean;
  isStale: boolean;
  cachedAt: number | null;
  asOf: string | null;
  warming: boolean;
  reload: () => void;
}

/**
 * Stale-while-revalidate wrapper around `useJson` for `/api/cc/*` routes.
 * Reuses `swr-cache.ts` allowlist, per-user isolation, `sessionStorage` cache, and 401/403 clearing.
 */
export function useSwrJson<T>(url: string | null, cacheKey: string): SwrJsonResult<T> {
  const { catalog, user } = useKit();
  const enabled = url !== null;
  const paramsHash = stableParamsHash(url);
  const live = useJson<T>(url);
  const authFailed = isAuthFailure(live.error);

  useEffect(() => {
    if (authFailed) {
      clearSwrCache();
    }
  }, [authFailed]);

  const cached = useMemo(() => {
    if (!enabled || authFailed) return null;
    return readSwrCacheByHash<T>({
      catalog,
      user,
      queryKey: cacheKey,
      paramsHash,
    });
  }, [authFailed, cacheKey, catalog, enabled, paramsHash, user]);

  useEffect(() => {
    if (!enabled || authFailed || live.error || live.loading || live.data === null) return;
    writeSwrCacheByHash({
      catalog,
      user,
      queryKey: cacheKey,
      paramsHash,
      data: live.data,
    });
  }, [authFailed, cacheKey, catalog, enabled, live.data, live.error, live.loading, paramsHash, user]);

  const hasLiveData = live.data !== null;
  const usableCache = !authFailed && !live.error && !hasLiveData ? cached : null;
  const data = hasLiveData ? live.data : (usableCache?.data ?? null);
  const isStale = !hasLiveData && usableCache !== null;
  const loading = enabled && live.loading && data === null;
  const refreshing = enabled && live.loading && data !== null;
  const warming = useWarmingDelay(loading, WARMING_THRESHOLD_MS);

  const [tickNow, setTickNow] = useState(() => Date.now());
  useEffect(() => {
    if (!isStale) return;
    const immediate = setTimeout(() => setTickNow(Date.now()), 0);
    const interval = setInterval(() => setTickNow(Date.now()), 30_000);
    return () => {
      clearTimeout(immediate);
      clearInterval(interval);
    };
  }, [isStale, paramsHash]);

  const cachedAt = isStale ? usableCache.savedAt : null;
  const asOf = cachedAt !== null ? formatAsOf(cachedAt, Math.max(tickNow, cachedAt)) : null;

  return {
    data,
    loading,
    error: live.error,
    nextAction: live.nextAction,
    refreshing,
    isStale,
    cachedAt,
    asOf,
    warming,
    reload: live.reload,
  };
}
