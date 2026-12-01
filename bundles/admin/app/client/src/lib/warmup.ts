import { useEffect } from 'react';

export const WARMUP_KEY_PREFIX = 'cap:warehouse-warmed:v1:';

export function warmupStorageKey(catalog: string): string {
  return `${WARMUP_KEY_PREFIX}${catalog}`;
}

export interface WarmupStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function defaultSessionStorage(): WarmupStorage | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage : null;
  } catch {
    return null;
  }
}

export interface TriggerWarmupDeps {
  storage?: WarmupStorage | null;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<unknown>;
  signal?: AbortSignal;
  onSettled?: () => void;
}

export const WARMUP_TIMEOUT_MS = 10_000;

interface InFlightEntry {
  token: symbol;
  signal?: AbortSignal;
}

const inFlightByStorage = new WeakMap<object, Map<string, InFlightEntry>>();
const defaultInFlight = new Map<string, InFlightEntry>();

function getInFlightMap(storage: WarmupStorage | null): Map<string, InFlightEntry> {
  if (!storage || typeof storage !== 'object') return defaultInFlight;
  let map = inFlightByStorage.get(storage);
  if (!map) {
    map = new Map<string, InFlightEntry>();
    inFlightByStorage.set(storage, map);
  }
  return map;
}

// Fires GET /api/cc/warmup at most once per browser tab session (per catalog) on app shell mount.
// Fire-and-forget: never blocks rendering and silently swallows any network, abort, or warehouse error.
// Persists the sessionStorage flag only once the warm-up completes cleanly (not on abort/failure).
export function triggerWarehouseWarmup(catalog: string, deps: TriggerWarmupDeps = {}): boolean {
  const cleanCatalog = catalog.trim();
  if (!cleanCatalog) return false;

  const storage = deps.storage !== undefined ? deps.storage : defaultSessionStorage();
  const key = warmupStorageKey(cleanCatalog);

  try {
    if (storage?.getItem(key) === '1') return false;
  } catch {
    // Ignore storage errors (e.g. private browsing quota); still proceed once.
  }

  const inFlightMap = getInFlightMap(storage);
  const existing = inFlightMap.get(key);
  if (existing && !existing.signal?.aborted) {
    return false;
  }

  const token = Symbol(key);
  inFlightMap.set(key, { token, signal: deps.signal });

  const fetchImpl = deps.fetchImpl ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const init: RequestInit = deps.signal ? { method: 'GET', signal: deps.signal } : { method: 'GET' };
  try {
    void Promise.resolve(fetchImpl('/api/cc/warmup', init))
      .then((res) => {
        if (deps.signal?.aborted) return;
        if (typeof res === 'object' && res !== null && 'ok' in res && (res as { ok?: unknown }).ok === false) {
          return;
        }
        try {
          storage?.setItem(key, '1');
        } catch {
          // Ignore storage errors (e.g. private browsing quota).
        }
      })
      .catch(() => {
        // Non-blocking warm-up: silently ignore network/warehouse failures and AbortError.
      })
      .finally(() => {
        if (inFlightMap.get(key)?.token === token) {
          inFlightMap.delete(key);
        }
        deps.onSettled?.();
      });
  } catch {
    // Silently ignore synchronous fetch errors.
    if (inFlightMap.get(key)?.token === token) {
      inFlightMap.delete(key);
    }
    deps.onSettled?.();
  }
  return true;
}

export function useWarehouseWarmup(catalog: string): void {
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WARMUP_TIMEOUT_MS);
    triggerWarehouseWarmup(catalog, {
      signal: controller.signal,
      onSettled: () => clearTimeout(timer),
    });
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [catalog]);
}
