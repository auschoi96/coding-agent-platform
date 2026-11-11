import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { sql } from '@databricks/appkit-ui/js';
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
