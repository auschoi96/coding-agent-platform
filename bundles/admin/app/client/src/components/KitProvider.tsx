import { useEffect, type ReactNode } from 'react';
import { AUTH_FAILURE_EVENT, KitContext, useJson, type Fetched } from '@/lib/kit';
import { clearWatchedMeasureRuns, syncWatchedMeasureUser } from '@/lib/measure-run-watch';
import { clearSwrCache, isAuthFailure, syncSwrUser } from '@/lib/swr-query';
import type { ContextView } from '@/lib/types';

// Loads the app's context (catalog, workspace URL, signed-in user) once; the pages render only after it arrives.
export function KitProvider({
  children,
  fallback,
}: {
  children: ReactNode;
  fallback: (state: Fetched<ContextView>) => ReactNode;
}) {
  const state = useJson<ContextView>('/api/cc/context');

  useEffect(() => {
    const onAuthFailure = () => {
      clearSwrCache();
      clearWatchedMeasureRuns();
    };
    window.addEventListener(AUTH_FAILURE_EVENT, onAuthFailure);
    return () => window.removeEventListener(AUTH_FAILURE_EVENT, onAuthFailure);
  }, []);

  useEffect(() => {
    if (state.error && isAuthFailure(state.error)) {
      clearSwrCache();
      clearWatchedMeasureRuns();
      return;
    }
    if (state.data) {
      syncSwrUser(state.data.user);
      syncWatchedMeasureUser(state.data.user);
    }
  }, [state.data, state.error]);

  if (!state.data || !state.data.catalog) return <>{fallback(state)}</>;
  return <KitContext.Provider value={state.data}>{children}</KitContext.Provider>;
}
