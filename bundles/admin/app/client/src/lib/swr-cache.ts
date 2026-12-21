import type { ContextView } from './types';

export const SWR_KEY_PREFIX = 'cap-admin:swr:';
export const SWR_ENTRY_PREFIX = 'cap-admin:swr:v1:';
export const SWR_ACTIVE_USER_KEY = 'cap-admin:swr:active-user';
export const WARMING_THRESHOLD_MS = 2000;
export const DEFAULT_SWR_MAX_AGE_MS = 30 * 60 * 1000;
const MAX_ENTRY_CHARS = 512 * 1024;

/**
 * Explicit allowlist of aggregate/summary card query keys that may be cached in sessionStorage.
 * Never allowlist prompt, reply, or transcript queries.
 */
export const SWR_ALLOWED_QUERY_KEYS: ReadonlySet<string> = new Set([
  'canary_latest',
  'cc_actions_status',
  'cc_change_sets',
  'change_markers_daily',
  'changes',
  'ci_runs',
  'drift_check_history',
  'drift_check_latest',
  'eval_arm_latency',
  'eval_compare_tasks',
  'eval_config_versions',
  'eval_gate_metric_cis',
  'eval_measurements_list',
  'eval_pilot_task_rates',
  'eval_run_metrics',
  'eval_runs',
  'fleet_active_1h',
  'fleet_sessions_fast',
  'gate_results',
  'gateway_24h',
  'harness_session_reporting_7d',
  'harness_versions',
  'home_adoption_7d',
  'integrity_summary',
  'latest_deploys',
  'partial_group_launches',
  'probe_freshness',
  'quality_summary',
  'review_dataset',
  'review_pending',
  'secret_expiry',
  'service_usage_7d',
  'service_usage_daily_7d',
  'session_failure_clusters',
  'sessions_7d',
  'task_quarantine',
  'value_adoption_7d',
  'value_change_effects',
  'value_change_effects_unlinked',
  'value_non_value_counts',
  'value_sample_draws_latest',
  'value_sample_review_status',
  'value_session_outcomes',
  'value_suite_builder_presence',
  'value_table_presence',
  'value_work_type_chips',
  'value_work_types',
]);

export interface SwrCacheEntry<T> {
  v: 1;
  savedAt: number;
  data: T;
}

export function isAllowedSwrQueryKey(queryKey: string): boolean {
  return SWR_ALLOWED_QUERY_KEYS.has(queryKey);
}

function getSessionStorage(): Storage | null {
  try {
    if (typeof globalThis === 'undefined' || !('sessionStorage' in globalThis)) return null;
    return globalThis.sessionStorage ?? null;
  } catch {
    return null;
  }
}

function resolveStorage(storage?: Storage | null): Storage | null {
  return storage === undefined ? getSessionStorage() : storage;
}

/** Deterministic canonical JSON serialization with sorted object keys. */
export function canonicalizeParams(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeParams(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeParams(obj[k])}`).join(',')}}`;
}

/** Synchronous, deterministic 64-bit (16-hex-char) FNV-1a hash of canonicalized query parameters. */
export function stableParamsHash(params: unknown): string {
  const input = canonicalizeParams(params);
  let h1 = 0x811c9dc5;
  let h2 = 0x050c5d1f;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function buildSwrCacheKey(catalog: string, user: string, queryKey: string, params: unknown): string {
  return buildSwrCacheKeyFromHash(catalog, user, queryKey, stableParamsHash(params));
}

export function buildSwrCacheKeyFromHash(catalog: string, user: string, queryKey: string, paramsHash: string): string {
  return `${SWR_ENTRY_PREFIX}${catalog}:${user.trim().toLowerCase()}:${queryKey}:${paramsHash}`;
}

export function formatAsOf(savedAt: number, now: number = Date.now()): string {
  const diffMs = now - savedAt;
  if (!Number.isFinite(diffMs) || diffMs < 60_000) return 'as of just now';
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) return `as of ${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return `as of ${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `as of ${days}d ago`;
}

// This is part of the local cache identity only, never the request payload.
export function scopedSwrParams(
  { workspaceUrl, workspaceId, target }: Pick<ContextView, 'workspaceUrl' | 'workspaceId' | 'target'>,
  params: unknown
) {
  return { workspaceUrl, workspaceId, target, params };
}

const AUTH_ERROR_RE =
  /\b(401|403|unauthorized|forbidden|unauthenticated|permission_denied)\b|not permitted|not authorized|permission denied|access denied|not allowed/i;

export function isAuthFailure(error: string | null | undefined, errorCode?: string | null): boolean {
  if (errorCode && AUTH_ERROR_RE.test(errorCode)) return true;
  if (error && AUTH_ERROR_RE.test(error)) return true;
  return false;
}

/** Remove all `cap-admin:swr:` entries from sessionStorage. Safe if storage is unavailable or throws. */
export function clearSwrCache(storage?: Storage | null): void {
  const store = resolveStorage(storage);
  if (!store) return;
  try {
    const keysToRemove: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (k && k.startsWith(SWR_KEY_PREFIX)) {
        keysToRemove.push(k);
      }
    }
    for (const k of keysToRemove) {
      store.removeItem(k);
    }
  } catch {
    // Ignore storage access/security errors.
  }
}

/**
 * Enforce per-user isolation in sessionStorage.
 * Clears all `cap-admin:swr:` entries whenever the signed-in user disappears or changes.
 * Returns true if the cache was cleared.
 */
export function syncSwrUser(user: string | null | undefined, storage?: Storage | null): boolean {
  const store = resolveStorage(storage);
  if (!store) return false;
  const normalized = typeof user === 'string' ? user.trim().toLowerCase() : '';
  if (!normalized) {
    clearSwrCache(store);
    return true;
  }
  try {
    const previous = store.getItem(SWR_ACTIVE_USER_KEY);
    if (previous !== normalized) {
      clearSwrCache(store);
      store.setItem(SWR_ACTIVE_USER_KEY, normalized);
      return previous !== null;
    }
    return false;
  } catch {
    return false;
  }
}

export function readSwrCacheByHash<T>(options: {
  catalog: string;
  user: string | null | undefined;
  queryKey: string;
  paramsHash: string;
  maxAgeMs?: number;
  now?: number;
  storage?: Storage | null;
}): SwrCacheEntry<T> | null {
  const { catalog, user, queryKey, paramsHash, maxAgeMs = DEFAULT_SWR_MAX_AGE_MS, now = Date.now(), storage } = options;
  if (!isAllowedSwrQueryKey(queryKey)) return null;
  const store = resolveStorage(storage);
  if (!store) return null;
  if (!catalog || !user?.trim()) {
    if (!user?.trim()) clearSwrCache(store);
    return null;
  }

  syncSwrUser(user, store);
  const key = buildSwrCacheKeyFromHash(catalog, user, queryKey, paramsHash);

  try {
    const raw = store.getItem(key);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      (parsed as Record<string, unknown>).v !== 1 ||
      typeof (parsed as Record<string, unknown>).savedAt !== 'number' ||
      !Number.isFinite((parsed as Record<string, unknown>).savedAt) ||
      (parsed as Record<string, unknown>).data === null ||
      typeof (parsed as Record<string, unknown>).data !== 'object'
    ) {
      store.removeItem(key);
      return null;
    }
    const entry = parsed as SwrCacheEntry<T>;
    if (entry.savedAt > now) {
      store.removeItem(key);
      return null;
    }
    if (maxAgeMs >= 0 && now - entry.savedAt > maxAgeMs) {
      store.removeItem(key);
      return null;
    }
    return entry;
  } catch {
    try {
      store.removeItem(key);
    } catch {
      // Ignore cleanup errors.
    }
    return null;
  }
}

export function readSwrCache<T>(options: {
  catalog: string;
  user: string | null | undefined;
  queryKey: string;
  params: unknown;
  maxAgeMs?: number;
  now?: number;
  storage?: Storage | null;
}): SwrCacheEntry<T> | null {
  return readSwrCacheByHash({
    ...options,
    paramsHash: stableParamsHash(options.params),
  });
}

export function writeSwrCacheByHash<T>(options: {
  catalog: string;
  user: string | null | undefined;
  queryKey: string;
  paramsHash: string;
  data: T;
  now?: number;
  storage?: Storage | null;
}): boolean {
  const { catalog, user, queryKey, paramsHash, data, now = Date.now(), storage } = options;
  if (!isAllowedSwrQueryKey(queryKey)) return false;
  if (data === null || typeof data !== 'object') return false;
  const store = resolveStorage(storage);
  if (!store) return false;
  if (!catalog || !user?.trim()) {
    if (!user?.trim()) clearSwrCache(store);
    return false;
  }

  syncSwrUser(user, store);
  const key = buildSwrCacheKeyFromHash(catalog, user, queryKey, paramsHash);
  const entry: SwrCacheEntry<T> = { v: 1, savedAt: now, data };

  try {
    const serialized = JSON.stringify(entry);
    if (serialized.length > MAX_ENTRY_CHARS) return false;
    store.setItem(key, serialized);
    return true;
  } catch {
    // Gracefully ignore QuotaExceededError / SecurityError.
    return false;
  }
}

export function writeSwrCache<T>(options: {
  catalog: string;
  user: string | null | undefined;
  queryKey: string;
  params: unknown;
  data: T;
  now?: number;
  storage?: Storage | null;
}): boolean {
  return writeSwrCacheByHash({
    ...options,
    paramsHash: stableParamsHash(options.params),
  });
}
