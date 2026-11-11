import type { ReactNode } from 'react';
import { KitContext, useJson, type Fetched } from '@/lib/kit';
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
  if (!state.data || !state.data.catalog) return <>{fallback(state)}</>;
  return <KitContext.Provider value={state.data}>{children}</KitContext.Provider>;
}
