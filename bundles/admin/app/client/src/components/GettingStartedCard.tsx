/* eslint-disable react-refresh/only-export-components */
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router';
import { Badge, Button } from '@databricks/appkit-ui/react';
import {
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Circle,
  ListChecks,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react';
import { Failed, Loading, Panel, StatusBadge } from '@/components/ui';
import { AUTH_FAILURE_EVENT, useKit } from '@/lib/kit';
import type { ContextView } from '@/lib/types';
import {
  GETTING_STARTED_ITEMS_META,
  GETTING_STARTED_UI_COPY,
  formatChecklistProgress,
  formatCompletedToggle,
  type GettingStartedItemMeta,
  type GettingStartedItemStatus,
  type GettingStartedResponse,
} from '../../../shared/tour-content';

export const GETTING_STARTED_STORAGE_PREFIX = 'cap-admin:getting-started:v1:';
export const CAP_RECHECK_SETUP_EVENT = 'cap-admin:recheck-setup';
export const CAP_SETUP_STATE_CHANGED_EVENT = 'cap-admin:setup-state-changed';
export const CAP_OPEN_ASSISTANT_EVENT = 'cap-admin:open-assistant';

export type GettingStartedPersistedState = 'all_done' | 'dismissed';

interface StoredGettingStartedEntry {
  v: 1;
  state: GettingStartedPersistedState;
  savedAt: string;
}

function getDefaultLocalStorage(): Storage | null {
  try {
    if (typeof globalThis !== 'undefined' && 'localStorage' in globalThis && globalThis.localStorage) {
      return globalThis.localStorage;
    }
    if (typeof window !== 'undefined' && 'localStorage' in window && window.localStorage) {
      return window.localStorage;
    }
    return null;
  } catch {
    return null;
  }
}

function resolveStorage(storage?: Storage | null): Storage | null {
  return storage === undefined ? getDefaultLocalStorage() : storage;
}

function notifySetupStateChanged(): void {
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(CAP_SETUP_STATE_CHANGED_EVENT));
  }
}

export function gettingStartedStorageKey(catalog: string, user: string | null | undefined): string {
  return `${GETTING_STARTED_STORAGE_PREFIX}${catalog}:${(user ?? '').trim().toLowerCase()}`;
}

export function readGettingStartedPersistedState(
  catalog: string,
  user: string | null | undefined,
  storage?: Storage | null
): GettingStartedPersistedState | null {
  if (!catalog) return null;
  const store = resolveStorage(storage);
  if (!store) return null;
  try {
    const raw = store.getItem(gettingStartedStorageKey(catalog, user));
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const state = (parsed as Partial<StoredGettingStartedEntry>).state;
    if (state === 'all_done' || state === 'dismissed') return state;
    return null;
  } catch {
    return null;
  }
}

export function isSetupCompletedOrDismissed(
  catalog: string,
  user: string | null | undefined,
  storage?: Storage | null
): boolean {
  return readGettingStartedPersistedState(catalog, user, storage) !== null;
}

function writeGettingStartedPersistedState(
  catalog: string,
  user: string | null | undefined,
  state: GettingStartedPersistedState,
  storage?: Storage | null
): void {
  if (!catalog) return;
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    const payload: StoredGettingStartedEntry = {
      v: 1,
      state,
      savedAt: new Date().toISOString(),
    };
    store.setItem(gettingStartedStorageKey(catalog, user), JSON.stringify(payload));
    notifySetupStateChanged();
  } catch {
    // Ignore storage quota or security errors.
  }
}

export function markGettingStartedCompleted(
  catalog: string,
  user: string | null | undefined,
  storage?: Storage | null
): void {
  writeGettingStartedPersistedState(catalog, user, 'all_done', storage);
}

export function markGettingStartedDismissed(
  catalog: string,
  user: string | null | undefined,
  storage?: Storage | null
): void {
  writeGettingStartedPersistedState(catalog, user, 'dismissed', storage);
}

export function clearGettingStartedCache(
  catalog: string,
  user: string | null | undefined,
  storage?: Storage | null
): void {
  if (!catalog) return;
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    store.removeItem(gettingStartedStorageKey(catalog, user));
    notifySetupStateChanged();
  } catch {
    // Ignore storage access errors.
  }
}

export function triggerRecheckSetup(catalog: string, user: string | null | undefined, storage?: Storage | null): void {
  clearGettingStartedCache(catalog, user, storage);
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new Event(CAP_RECHECK_SETUP_EVENT));
  }
}

export function GettingStartedCard({ onOpenAssistant }: { onOpenAssistant?: () => void }) {
  const kit = useKit();
  const identityKey = `${kit.catalog}:${(kit.user ?? '').trim().toLowerCase()}`;
  return <GettingStartedCardInner key={identityKey} kit={kit} onOpenAssistant={onOpenAssistant} />;
}

function GettingStartedCardInner({ kit, onOpenAssistant }: { kit: ContextView; onOpenAssistant?: () => void }) {
  const navigate = useNavigate();

  const [hidden, setHidden] = useState<boolean>(() => isSetupCompletedOrDismissed(kit.catalog, kit.user));
  const [fetchNonce, setFetchNonce] = useState(0);
  const [data, setData] = useState<GettingStartedResponse | null>(null);
  const [loading, setLoading] = useState<boolean>(() => !isSetupCompletedOrDismissed(kit.catalog, kit.user));
  const [error, setError] = useState<string | null>(null);
  const [showCompleted, setShowCompleted] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onRecheck = () => {
      clearGettingStartedCache(kit.catalog, kit.user);
      setHidden(false);
      setLoading(true);
      setError(null);
      setFetchNonce((n) => n + 1);
    };
    window.addEventListener(CAP_RECHECK_SETUP_EVENT, onRecheck);
    return () => window.removeEventListener(CAP_RECHECK_SETUP_EVENT, onRecheck);
  }, [kit.catalog, kit.user]);

  useEffect(() => {
    if (hidden) return;
    let live = true;

    fetch('/api/cc/getting-started')
      .then(async (r) => {
        const body: unknown = await r.json().catch(() => null);
        if (!r.ok) {
          if ((r.status === 401 || r.status === 403) && typeof window !== 'undefined') {
            window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
          }
          const obj = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
          const msg = obj && typeof obj.error === 'string' && obj.error ? obj.error : `HTTP ${r.status}`;
          throw new Error(msg);
        }
        return body as GettingStartedResponse;
      })
      .then((payload) => {
        if (!live) return;
        setData(payload);
        setLoading(false);
        if (payload.allDone) {
          markGettingStartedCompleted(kit.catalog, kit.user);
        }
      })
      .catch((e: unknown) => {
        if (!live) return;
        setData(null);
        setLoading(false);
        setError(e instanceof Error ? e.message : String(e));
      });

    return () => {
      live = false;
    };
  }, [hidden, fetchNonce, kit.catalog, kit.user]);

  const handleDismiss = useCallback(() => {
    markGettingStartedDismissed(kit.catalog, kit.user);
    setHidden(true);
  }, [kit.catalog, kit.user]);

  const handleAction = useCallback(
    (meta: GettingStartedItemMeta) => {
      if (meta.actionKind === 'assistant') {
        if (onOpenAssistant) {
          onOpenAssistant();
        } else if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
          window.dispatchEvent(new Event(CAP_OPEN_ASSISTANT_EVENT));
        }
        return;
      }
      void navigate(meta.actionPath);
    },
    [navigate, onOpenAssistant]
  );

  if (hidden) return null;

  const statusById = new Map<string, GettingStartedItemStatus>((data?.items ?? []).map((item) => [item.id, item]));
  const merged = GETTING_STARTED_ITEMS_META.map((meta) => ({
    meta,
    status: statusById.get(meta.id) ?? {
      id: meta.id,
      done: false,
      detail: '',
      checked: false,
    },
  }));
  const incompleteItems = merged.filter((entry) => !entry.status.done);
  const completedItems = merged.filter((entry) => entry.status.done);
  const completedCount = data?.completedCount ?? completedItems.length;
  const totalCount = data?.totalCount ?? GETTING_STARTED_ITEMS_META.length;

  return (
    <Panel
      title={GETTING_STARTED_UI_COPY.title}
      description={GETTING_STARTED_UI_COPY.subtitle}
      source={GETTING_STARTED_UI_COPY.source}
      icon={<ListChecks />}
      iconTone={data?.allDone ? 'good' : 'primary'}
      action={
        <div className="flex flex-wrap items-center gap-2">
          {data && (
            <StatusBadge tone={data.allDone ? 'good' : 'neutral'}>
              {formatChecklistProgress(completedCount, totalCount)}
            </StatusBadge>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-muted-foreground"
            onClick={() => triggerRecheckSetup(kit.catalog, kit.user)}
          >
            <RefreshCw className="size-3 mr-1" />
            {GETTING_STARTED_UI_COPY.recheckButton}
          </Button>
          <Button type="button" variant="outline" size="sm" className="h-7 px-2 text-xs" onClick={handleDismiss}>
            <X className="size-3 mr-1" />
            {GETTING_STARTED_UI_COPY.dismissButton}
          </Button>
        </div>
      }
    >
      {error ? (
        <Failed error={error} />
      ) : loading || !data ? (
        <Loading rows={3} />
      ) : (
        <div className="space-y-3">
          {data.allDone && (
            <div className="flex items-center gap-2 rounded-lg border border-success/35 bg-success/10 px-3 py-2 text-xs font-medium text-success">
              <CheckCircle2 className="size-4 shrink-0" />
              <span>{GETTING_STARTED_UI_COPY.allDoneNote}</span>
            </div>
          )}

          {incompleteItems.length > 0 && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              {incompleteItems.map(({ meta, status }) => (
                <div
                  key={meta.id}
                  className="flex flex-col justify-between gap-2.5 rounded-lg border border-border/80 bg-card p-3 shadow-2xs"
                >
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <Circle className="size-4 shrink-0 text-muted-foreground" />
                        <span className="text-xs font-semibold text-foreground">{meta.title}</span>
                      </div>
                      {!status.checked && (
                        <Badge variant="outline" className="text-[10px]">
                          {GETTING_STARTED_UI_COPY.uncheckedBadge}
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground leading-relaxed pl-6">{meta.whyItMatters}</p>
                    {status.detail && <p className="text-[11px] text-muted-foreground/90 pl-6">{status.detail}</p>}
                  </div>
                  <div className="pl-6">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="h-7 text-xs gap-1.5"
                      onClick={() => handleAction(meta)}
                    >
                      {meta.actionKind === 'assistant' && <Sparkles className="size-3 text-primary" />}
                      <span>{meta.actionLabel}</span>
                      {meta.actionKind === 'route' && <ArrowRight className="size-3" />}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {completedItems.length > 0 && (
            <div className="rounded-lg border border-border/60 bg-muted/25">
              <button
                type="button"
                aria-expanded={showCompleted}
                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-muted-foreground hover:text-foreground transition-colors"
                onClick={() => setShowCompleted((prev) => !prev)}
              >
                <span className="inline-flex items-center gap-1.5">
                  {showCompleted ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                  <CheckCircle2 className="size-3.5 text-success" />
                  <span>{formatCompletedToggle(completedItems.length)}</span>
                </span>
              </button>
              {showCompleted && (
                <div className="border-t border-border/60 divide-y divide-border/50 px-3 py-1.5">
                  {completedItems.map(({ meta, status }) => (
                    <div key={meta.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
                      <div className="flex items-center gap-2 min-w-0">
                        <CheckCircle2 className="size-3.5 shrink-0 text-success" />
                        <span className="font-medium text-foreground">{meta.title}</span>
                      </div>
                      <span className="text-[11px] text-muted-foreground">{status.detail}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Panel>
  );
}
