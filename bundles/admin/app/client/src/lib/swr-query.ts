import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  scopedSwrParams,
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
  /** Timestamp (epoch ms) of the newest successful live response (never stamped from cache or failed refreshes). */
  lastSucceededAt?: number | null;
  /** Re-executes the query against `/api/analytics/query/:queryKey` without unmounting; resolves true iff the response succeeded. */
  revalidate?: () => Promise<boolean>;
  /** Patches displayed live rows and sessionStorage SWR cache directly (used by uncached Re-judge gate_results refresh). */
  patchData?(updater: (prev: T | null) => T | null, fetchedAtMs?: number): void;
}

type ParsedAnalyticsResponse = { ok: true; data: unknown[] } | { ok: false; error: string; errorCode: string | null };

function parseAnalyticsPayloadObject(parsed: unknown): ParsedAnalyticsResponse | null {
  if (Array.isArray(parsed)) {
    return { ok: true, data: parsed };
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const rec = parsed as Record<string, unknown>;
  if (rec.type === 'warehouse_status') {
    return null;
  }
  const errorCode = typeof rec.errorCode === 'string' ? rec.errorCode : typeof rec.code === 'string' ? rec.code : null;
  const hasExplicitError =
    rec.type === 'error' ||
    (typeof rec.error === 'string' && rec.error.trim().length > 0) ||
    isAuthFailure(null, errorCode);
  const hasCodeOrMessageError =
    rec.type !== 'result' &&
    !Array.isArray(rec.data) &&
    ((typeof rec.message === 'string' && rec.message.trim().length > 0) ||
      (typeof rec.code === 'string' && rec.code.trim().length > 0));
  if (hasExplicitError || hasCodeOrMessageError) {
    const error =
      typeof rec.error === 'string' && rec.error.trim()
        ? rec.error.trim()
        : typeof rec.message === 'string' && rec.message.trim()
          ? rec.message.trim()
          : typeof rec.code === 'string' && rec.code.trim()
            ? rec.code.trim()
            : 'Query failed';
    return { ok: false, error, errorCode };
  }
  if ((rec.type === 'result' || rec.type === undefined) && Array.isArray(rec.data)) {
    return { ok: true, data: rec.data };
  }
  return null;
}

/**
 * Parses an AppKit `/api/analytics/query/:queryKey` response body (SSE `text/event-stream` or JSON).
 */
export function parseAnalyticsQueryBody(bodyText: string): ParsedAnalyticsResponse {
  const trimmed = bodyText.trim();
  if (!trimmed) {
    return { ok: false, error: 'Empty analytics query response', errorCode: null };
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const outcome = parseAnalyticsPayloadObject(parsed);
      if (outcome) return outcome;
    } catch {
      // Fall through to SSE framing parser
    }
  }

  let resultData: unknown[] | null = null;
  let sseError: { error: string; errorCode: string | null } | null = null;
  const blocks = bodyText.replace(/\r\n/g, '\n').split('\n\n');
  for (const block of blocks) {
    const dataLines: string[] = [];
    for (const line of block.split('\n')) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    try {
      const parsed: unknown = JSON.parse(dataLines.join('\n'));
      const outcome = parseAnalyticsPayloadObject(parsed);
      if (!outcome) continue;
      if (outcome.ok) {
        resultData = outcome.data;
      } else {
        if (isAuthFailure(outcome.error, outcome.errorCode)) return outcome;
        sseError = { error: outcome.error, errorCode: outcome.errorCode };
      }
    } catch {
      // Ignore non-JSON heartbeat / status lines
    }
  }

  if (sseError) {
    return { ok: false, error: sseError.error, errorCode: sseError.errorCode };
  }
  if (resultData !== null) {
    return { ok: true, data: resultData };
  }
  return { ok: false, error: 'Analytics query returned no result event', errorCode: null };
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

// AppKit can reuse the same result object across subscriptions or after a
// direct retry loses access. Track its original scope without retaining it.
const liveRowOwners = new WeakMap<object, string | null>(); // null means access was revoked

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

  const kit = useKit();
  const { catalog, user } = kit;
  const autoStart = options?.autoStart ?? true;
  const paramsHash = stableParamsHash(scopedSwrParams(kit, parameters));
  const live = useAnalyticsQuery<TResult, K, 'JSON_ARRAY'>(
    queryKey,
    parameters as Parameters<typeof useAnalyticsQuery<TResult, K, 'JSON_ARRAY'>>[1],
    options
  );
  const liveAuthFailed = isAuthFailure(live.error, live.errorCode);
  // AppKit keeps its initial error mounted when a retry uses the query
  // endpoint directly. A successful retry belongs only to this query and
  // this specific denial. A later denial must hide the prior response again.
  const denial = liveAuthFailed ? JSON.stringify([live.error, live.errorCode, live.loading]) : null;
  const scopeKey = useMemo(
    () => ({ catalog, user, queryKey, paramsHash, denial }),
    [catalog, user, queryKey, paramsHash, denial]
  );

  const [revalState, setRevalState] = useState<{
    scopeKey: typeof scopeKey | null;
    data: TResult | null;
    error: string | null;
    errorCode: string | null;
    succeededAt: number | null;
    inFlight: boolean;
  }>({
    scopeKey: null,
    data: null,
    error: null,
    errorCode: null,
    succeededAt: null,
    inFlight: false,
  });

  const activeReval = revalState.scopeKey === scopeKey ? revalState : null;
  const revalAuthFailed = activeReval ? isAuthFailure(activeReval.error, activeReval.errorCode) : false;
  const owner = JSON.stringify([catalog, user, kit.workspaceUrl, kit.workspaceId, kit.target]);
  const previousOwner = live.data ? liveRowOwners.get(live.data) : undefined;
  const revoked = previousOwner === null;
  const foreign = previousOwner != null && previousOwner !== owner;
  const authFailed = revalAuthFailed || ((liveAuthFailed || revoked) && activeReval?.data == null);

  const revalControllerRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      revalControllerRef.current?.abort();
      revalControllerRef.current = null;
    };
  }, [scopeKey]);

  useEffect(() => {
    if (live.data && !foreign && !revoked) liveRowOwners.set(live.data, authFailed ? null : owner);
    if (authFailed) clearSwrCache();
  }, [authFailed, foreign, live.data, owner, revoked]);

  const rows = authFailed || revoked || foreign ? null : live.data;
  const liveData = useMemo(() => coerceAnalyticsRows(queryKey, rows), [rows, queryKey]);

  const [liveMeta, setLiveMeta] = useState<{
    scopeKey: typeof scopeKey | null;
    dataRef: unknown;
    succeededAt: number | null;
  }>({
    scopeKey: null,
    dataRef: null,
    succeededAt: null,
  });

  useEffect(() => {
    if (!autoStart || liveAuthFailed || live.error || live.loading || liveData === null) return;
    let cancelled = false;
    void Promise.resolve().then(() => {
      if (cancelled || !mountedRef.current) return;
      setLiveMeta((prev) =>
        prev.scopeKey === scopeKey && prev.dataRef === live.data
          ? prev
          : { scopeKey, dataRef: live.data, succeededAt: Date.now() }
      );
    });
    return () => {
      cancelled = true;
    };
  }, [autoStart, live.data, live.error, live.loading, liveAuthFailed, liveData, scopeKey]);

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
    if (!autoStart || liveAuthFailed || live.error || live.loading || liveData === null) return;
    writeSwrCacheByHash({
      catalog,
      user,
      queryKey,
      paramsHash,
      data: liveData,
    });
  }, [autoStart, catalog, live.error, live.loading, liveAuthFailed, liveData, paramsHash, queryKey, user]);

  const paramsRef = useRef(parameters);
  useEffect(() => {
    paramsRef.current = parameters;
  }, [parameters]);

  const revalidate = useCallback(async (): Promise<boolean> => {
    if (!autoStart) return false;
    revalControllerRef.current?.abort();
    const controller = new AbortController();
    revalControllerRef.current = controller;

    if (mountedRef.current) {
      setRevalState((prev) => ({
        scopeKey,
        data: prev.scopeKey === scopeKey ? prev.data : null,
        error: prev.scopeKey === scopeKey ? prev.error : null,
        errorCode: prev.scopeKey === scopeKey ? prev.errorCode : null,
        succeededAt: prev.scopeKey === scopeKey ? prev.succeededAt : null,
        inFlight: true,
      }));
    }

    function fail(message: string, code: string | null) {
      if (controller.signal.aborted || !mountedRef.current) return false;
      const denied = isAuthFailure(message, code);
      if (denied) {
        if (live.data) liveRowOwners.set(live.data, null);
        clearSwrCache();
      }
      setRevalState((prev) => ({
        scopeKey,
        data: !denied && prev.scopeKey === scopeKey ? prev.data : null,
        error: message,
        errorCode: code,
        succeededAt: !denied && prev.scopeKey === scopeKey ? prev.succeededAt : null,
        inFlight: false,
      }));
      return false;
    }

    try {
      const response = await fetch(`/api/analytics/query/${encodeURIComponent(String(queryKey))}`, {
        method: 'POST',
        headers: {
          Accept: 'text/event-stream',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          parameters: paramsRef.current ?? undefined,
          format: 'JSON_ARRAY',
        }),
        signal: controller.signal,
      });

      if (controller.signal.aborted || !mountedRef.current) return false;

      if (!response.ok) {
        let message = `HTTP ${response.status}`;
        let code: string | null = null;
        try {
          const text = await response.text();
          if (isAuthFailure(text)) message = 'Access denied.';
          const parsed = parseAnalyticsPayloadObject(JSON.parse(text));
          if (parsed && !parsed.ok) {
            message = parsed.error;
            code = parsed.errorCode;
          }
        } catch {
          // Keep HTTP status message
        }
        if (response.status === 401) code = 'UNAUTHENTICATED';
        if (response.status === 403) code = 'FORBIDDEN';
        return fail(message, code);
      }

      const bodyText = await response.text();
      if (controller.signal.aborted || !mountedRef.current) return false;

      const parsed = parseAnalyticsQueryBody(bodyText);
      if (!parsed.ok) return fail(parsed.error, parsed.errorCode);

      const coerced = coerceAnalyticsRows(queryKey, parsed.data as TResult) as TResult;
      const now = Date.now();
      writeSwrCacheByHash({
        catalog,
        user,
        queryKey,
        paramsHash,
        data: coerced,
        now,
      });
      setRevalState({
        scopeKey,
        data: coerced,
        error: null,
        errorCode: null,
        succeededAt: now,
        inFlight: false,
      });
      return true;
    } catch (err) {
      return fail(err instanceof Error ? err.message : 'Refresh failed', null);
    }
  }, [autoStart, catalog, live.data, paramsHash, queryKey, scopeKey, user]);

  const revalData = activeReval?.data ?? null;
  const effectiveLiveData = revalData !== null ? revalData : liveData;

  const patchData = useCallback(
    (updater: (prev: TResult | null) => TResult | null, fetchedAtMs?: number) => {
      if (authFailed) return;
      const now = fetchedAtMs ?? Date.now();
      setRevalState((prev) => {
        const base = prev.scopeKey === scopeKey && prev.data !== null ? prev.data : liveData;
        const nextRaw = updater(base);
        if (nextRaw === null) return prev;
        const next = coerceAnalyticsRows(queryKey, nextRaw) as TResult;
        writeSwrCacheByHash({
          catalog,
          user,
          queryKey,
          paramsHash,
          data: next,
          now,
        });
        return {
          scopeKey,
          data: next,
          error: null,
          errorCode: null,
          succeededAt: now,
          inFlight: false,
        };
      });
    },
    [authFailed, catalog, liveData, paramsHash, queryKey, scopeKey, user]
  );
  const effectiveError = revalData !== null ? (activeReval?.error ?? null) : (activeReval?.error ?? live.error);
  const effectiveErrorCode =
    revalData !== null ? (activeReval?.errorCode ?? null) : (activeReval?.errorCode ?? live.errorCode);
  const hasLiveData = effectiveLiveData !== null;
  const usableCache = !authFailed && !effectiveError && !hasLiveData ? cached : null;
  const data = authFailed ? null : hasLiveData ? effectiveLiveData : (usableCache?.data ?? null);
  const isStale = !hasLiveData && usableCache !== null;
  const loading = autoStart && live.loading && data === null && !(activeReval?.inFlight ?? false);
  const refreshing = autoStart && ((live.loading && data !== null) || Boolean(activeReval?.inFlight));
  const warming = useWarmingDelay(loading, WARMING_THRESHOLD_MS);

  const liveSucceededAt = !authFailed && !revoked && liveMeta.scopeKey === scopeKey ? liveMeta.succeededAt : null;
  const revalSucceededAt = activeReval?.succeededAt ?? null;
  const lastSucceededAt =
    liveSucceededAt !== null && revalSucceededAt !== null
      ? Math.max(liveSucceededAt, revalSucceededAt)
      : (revalSucceededAt ?? liveSucceededAt);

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
    error: effectiveError ?? (authFailed ? 'Access denied.' : null),
    errorCode: effectiveErrorCode,
    warehouseStatus: live.warehouseStatus,
    refreshing,
    isStale,
    cachedAt,
    asOf,
    warming,
    lastSucceededAt,
    revalidate,
    patchData,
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
  const kit = useKit();
  const { catalog, user } = kit;
  const enabled = url !== null;
  const paramsHash = stableParamsHash(scopedSwrParams(kit, url));
  const live = useJson<T>(url);
  const authFailed = live.errorStatus === 401 || live.errorStatus === 403 || isAuthFailure(live.error);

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
  const data = authFailed ? null : hasLiveData ? live.data : (usableCache?.data ?? null);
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
