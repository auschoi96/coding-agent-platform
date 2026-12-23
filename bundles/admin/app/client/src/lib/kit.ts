import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { sql } from '@databricks/appkit-ui/js';
import { useAnalyticsQuery } from '@databricks/appkit-ui/react';
import { coerceAnalyticsRows } from './query-coercion';
import type { ContextView } from './types';

type Kit = ContextView;

export const KitContext = createContext<Kit | null>(null);

export function useKit(): Kit {
  const kit = useContext(KitContext);
  if (!kit) throw new Error('useKit outside KitProvider');
  return kit;
}

// Queries without parameters still need a stable object, or the hook refetches on every render.
export const NO_PARAMS = {};

export function useCatalogParams() {
  const { catalog } = useKit();
  return useMemo(() => ({ catalog: sql.string(catalog) }), [catalog]);
}

export function useCatalogAndEnvParams() {
  const { catalog, target } = useKit();
  return useMemo(() => ({ catalog: sql.string(catalog), env: sql.string(target || 'dev') }), [catalog, target]);
}

// The integrity-review queue's dataset appears when the review task first queues a trial. Until then review_pending fails on a
// missing table, which the page can't tell from any other failure: AppKit sends the browser only "Query execution failed".
// So review_dataset asks information_schema first, and review_pending runs only once the dataset exists. information_schema lists
// only tables the user holds a privilege on, and the review task grants this one to the integrity reviewers only, so for anyone
// else it reads as not created: the cards say "or not shared with you".
export function useReviewQueue() {
  const params = useCatalogParams();
  const dataset = useAnalyticsQuery('review_dataset', params);
  const datasetRows = useMemo(() => coerceAnalyticsRows('review_dataset', dataset.data), [dataset.data]);
  const created = (datasetRows?.[0]?.present ?? 0) > 0;
  const queue = useAnalyticsQuery('review_pending', params, { autoStart: created });
  const queueRows = useMemo(() => coerceAnalyticsRows('review_pending', queue.data), [queue.data]);
  if (dataset.error) return { error: dataset.error, loading: false, created, row: undefined };
  if (dataset.loading || !datasetRows) return { error: null, loading: true, created, row: undefined };
  if (!created) return { error: null, loading: false, created, row: undefined };
  return { error: queue.error, loading: queue.loading || !queueRows, created, row: queueRows?.[0] };
}

export interface Fetched<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  nextAction: string | null;
  /** The HTTP status of a failed response; null when the request itself failed (network). */
  errorStatus?: number | null;
}

class FetchError extends Error {
  readonly nextAction: string | null;
  readonly status: number | null;
  constructor(message: string, nextAction: string | null = null, status: number | null = null) {
    super(message);
    this.nextAction = nextAction;
    this.status = status;
  }
}

export const AUTH_FAILURE_EVENT = 'cap-admin:auth-failure';

// For the app's own read-only routes (/api/cc/*); warehouse queries go through useAnalyticsQuery instead.
export function useJson<T>(path: string | null, timeoutMs?: number): Fetched<T> & { reload: () => void } {
  const [nonce, setNonce] = useState(0);
  // The provider remounts consumers on a scope change. Within one scope,
  // never expose the previous URL's rows under a new cache key.
  const request = useMemo(() => ({ path }), [path]);
  const [state, setState] = useState<(Fetched<T> & { request: typeof request }) | null>(null);
  const reload = useCallback(() => {
    setState((prev) => (!prev || prev.loading ? prev : { ...prev, loading: true, error: null, nextAction: null }));
    setNonce((n) => n + 1);
  }, []);
  useEffect(() => {
    if (path === null) return;
    let live = true;
    const controller = timeoutMs ? new AbortController() : null;
    const deadline = controller
      ? setTimeout(() => {
          live = false;
          controller.abort();
          setState({
            request,
            data: null,
            loading: false,
            error: 'Read timed out',
            errorStatus: 408,
            nextAction: null,
          });
        }, timeoutMs)
      : undefined;
    const response = controller ? fetch(path, { signal: controller.signal }) : fetch(path);
    response
      .then(async (r) => {
        const body: unknown = await r.json().catch(() => null);
        if (!live) return;
        if (!r.ok) {
          // Owner-only activity and readiness requests can resolve in either
          // order. Neither refusal means that the collaborator signed out.
          const scopedDenial =
            r.status === 403 &&
            body &&
            typeof body === 'object' &&
            'code' in body &&
            ((body.code === 'STUDY_READINESS_DENIED' && /^\/api\/cc\/studies\/[a-z0-9_-]+\/readiness$/.test(path)) ||
              (body.code === 'STUDY_OWNER_REQUIRED' &&
                /^\/api\/cc\/studies\/[a-z0-9_-]+\/(?:experience|operations\/[a-f0-9]{64}\/events(?:\?.*)?)$/.test(
                  path
                )));
          if ((r.status === 401 || (r.status === 403 && !scopedDenial)) && typeof window !== 'undefined') {
            const evt =
              typeof CustomEvent === 'function'
                ? new CustomEvent(AUTH_FAILURE_EVENT, { detail: { path } })
                : new Event(AUTH_FAILURE_EVENT);
            window.dispatchEvent(evt);
          }
          const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
          const msg = obj && 'error' in obj ? String(obj.error) : `HTTP ${r.status}`;
          const nextAction = obj && typeof obj.nextAction === 'string' && obj.nextAction ? obj.nextAction : null;
          throw new FetchError(msg, nextAction, r.status);
        }
        if (controller && body === null) throw new FetchError('Incomplete response', null, 502);
        setState({ request, data: body as T, loading: false, error: null, nextAction: null });
      })
      .catch(
        (e: unknown) =>
          live &&
          setState({
            request,
            data: null,
            loading: false,
            error: e instanceof Error ? e.message : String(e),
            nextAction: e instanceof FetchError ? e.nextAction : null,
            errorStatus: e instanceof FetchError ? e.status : null,
          })
      )
      .finally(() => clearTimeout(deadline));
    return () => {
      live = false;
      clearTimeout(deadline);
      controller?.abort();
    };
  }, [path, nonce, request, timeoutMs]);
  if (path === null || state?.request !== request) {
    return { data: null, loading: path !== null, error: null, nextAction: null, reload };
  }
  const { data, loading, error, nextAction, errorStatus } = state;
  return { data, loading, error, nextAction, errorStatus, reload };
}

export const workspaceLink = (kit: Kit, path: string) => `${kit.workspaceUrl}${path}`;
