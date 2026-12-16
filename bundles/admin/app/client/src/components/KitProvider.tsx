import { useEffect, useRef, type ReactNode } from 'react';
import { clearStudySubmissions, syncStudySubmissions } from '@/lib/study-submission';
import { clearAllBenchmarkWizardStorage, syncBenchmarkWizardUser } from '@/lib/benchmark-resume';
import { AUTH_FAILURE_EVENT, KitContext, useJson, type Fetched } from '@/lib/kit';
import { clearWatchedMeasureRuns, syncWatchedMeasureUser } from '@/lib/measure-run-watch';
import { clearSwrCache, isAuthFailure, syncSwrUser } from '@/lib/swr-query';
import type { ContextView } from '@/lib/types';

const CONTEXT_PATH = '/api/cc/context';
const CONTEXT_REVALIDATE_COOLDOWN_MS = 10_000;

function authFailureSourcePath(evt: Event): string | null {
  if ('detail' in evt) {
    const detail = (evt as CustomEvent<unknown>).detail;
    if (detail && typeof detail === 'object' && 'path' in detail) {
      const p = (detail as { path?: unknown }).path;
      return typeof p === 'string' ? p : null;
    }
  }
  return null;
}

// Loads the app's context (catalog, workspace URL, signed-in user) and revalidates it on external
// auth failures or tab return (bounded by an in-flight lock and >=10 s cooldown) so user-scoped
// caches and identity cannot stay stale after sign-out/switch without causing reload storms.
export function KitProvider({
  children,
  fallback,
}: {
  children: ReactNode;
  fallback: (state: Fetched<ContextView>) => ReactNode;
}) {
  const state = useJson<ContextView>(CONTEXT_PATH);
  const { reload } = state;
  const inFlightRef = useRef<boolean>(state.loading);
  const lastVisibilityReloadAtRef = useRef<number>(0);
  const lastAuthReloadAtRef = useRef<number>(0);

  useEffect(() => {
    inFlightRef.current = state.loading;
    if (!state.loading) {
      lastVisibilityReloadAtRef.current = Date.now();
    }
  }, [state.loading]);

  useEffect(() => {
    const onAuthFailure = (evt: Event) => {
      clearSwrCache();
      clearWatchedMeasureRuns();
      clearStudySubmissions();
      clearAllBenchmarkWizardStorage();
      // Never reload on /api/cc/context's own 401/403 (would create an infinite reload storm).
      if (authFailureSourcePath(evt) === CONTEXT_PATH) {
        return;
      }
      const now = Date.now();
      if (inFlightRef.current || now - lastAuthReloadAtRef.current < CONTEXT_REVALIDATE_COOLDOWN_MS) {
        return;
      }
      inFlightRef.current = true;
      lastAuthReloadAtRef.current = now;
      lastVisibilityReloadAtRef.current = now;
      reload();
    };
    const onVisibilityChange = () => {
      if (typeof document === 'undefined' || document.visibilityState !== 'visible') {
        return;
      }
      const now = Date.now();
      if (inFlightRef.current || now - lastVisibilityReloadAtRef.current < CONTEXT_REVALIDATE_COOLDOWN_MS) {
        return;
      }
      inFlightRef.current = true;
      lastVisibilityReloadAtRef.current = now;
      reload();
    };
    window.addEventListener(AUTH_FAILURE_EVENT, onAuthFailure);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    return () => {
      window.removeEventListener(AUTH_FAILURE_EVENT, onAuthFailure);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, [reload]);

  useEffect(() => {
    if (state.error && isAuthFailure(state.error)) {
      clearSwrCache();
      clearWatchedMeasureRuns();
      clearStudySubmissions();
      clearAllBenchmarkWizardStorage();
      return;
    }
    if (state.data) {
      syncStudySubmissions(state.data);
      syncSwrUser(state.data.user);
      syncWatchedMeasureUser(state.data.user);
      syncBenchmarkWizardUser(state.data.user);
    }
  }, [state.data, state.error]);

  if (!state.data || !state.data.catalog) return <>{fallback(state)}</>;
  return <KitContext.Provider value={state.data}>{children}</KitContext.Provider>;
}
