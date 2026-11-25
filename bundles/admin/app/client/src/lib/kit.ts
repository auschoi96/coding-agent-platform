import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { sql } from '@databricks/appkit-ui/js';
import { useAnalyticsQuery } from '@databricks/appkit-ui/react';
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

// The integrity-review queue's dataset appears when the review task first queues a trial. Until then review_pending fails on a
// missing table, which the page can't tell from any other failure: AppKit sends the browser only "Query execution failed".
// So review_dataset asks information_schema first, and review_pending runs only once the dataset exists. information_schema lists
// only tables the user holds a privilege on, and the review task grants this one to the integrity reviewers only, so for anyone
// else it reads as not created: the cards say "or not shared with you".
export function useReviewQueue() {
  const params = useCatalogParams();
  const dataset = useAnalyticsQuery('review_dataset', params);
  const created = Number(dataset.data?.[0]?.present ?? 0) > 0;
  const queue = useAnalyticsQuery('review_pending', params, { autoStart: created });
  if (dataset.error) return { error: dataset.error, loading: false, created, row: undefined };
  if (dataset.loading || !dataset.data) return { error: null, loading: true, created, row: undefined };
  if (!created) return { error: null, loading: false, created, row: undefined };
  return { error: queue.error, loading: queue.loading || !queue.data, created, row: queue.data?.[0] };
}

export interface Fetched<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
}

// For the app's own read-only routes (/api/cc/*); warehouse queries go through useAnalyticsQuery instead.
export function useJson<T>(path: string): Fetched<T> {
  const [state, setState] = useState<Fetched<T>>({ data: null, loading: true, error: null });
  useEffect(() => {
    let live = true;
    fetch(path)
      .then(async (r) => {
        const body: unknown = await r.json().catch(() => null);
        if (!r.ok) {
          const msg = body && typeof body === 'object' && 'error' in body ? String(body.error) : `HTTP ${r.status}`;
          throw new Error(msg);
        }
        return body as T;
      })
      .then((data) => live && setState({ data, loading: false, error: null }))
      .catch(
        (e: unknown) =>
          live && setState({ data: null, loading: false, error: e instanceof Error ? e.message : String(e) })
      );
    return () => {
      live = false;
    };
  }, [path]);
  return state;
}

export const workspaceLink = (kit: Kit, path: string) => `${kit.workspaceUrl}${path}`;
