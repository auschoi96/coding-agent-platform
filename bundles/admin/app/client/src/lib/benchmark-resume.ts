import type { BenchmarkExample } from '../../../shared/benchmark-types';

export type WizardStep = 1 | 2 | 3 | 4 | 5;

export interface PersistedWizardState {
  step: WizardStep;
  batchInterrupted?: boolean;
  exampleId?: string;
  intakeRunId?: string;
  genId?: string;
  genRunId?: string;
}

export type ResumeAction =
  | { kind: 'none' }
  | { kind: 'poll_intake'; runId: number; url: `/api/cc/benchmarks/runs/${number}` }
  | { kind: 'poll_generate'; runId: number; url: `/api/cc/benchmarks/runs/${number}` }
  | { kind: 'hydrate_example'; exampleId: string };

export interface ResumePlan {
  step: WizardStep;
  resumed: boolean;
  action: ResumeAction;
  exampleId?: string;
  intakeRunId?: string;
  genId?: string;
  genRunId?: string;
  banner: string | null;
}

export const BENCHMARK_RESUME_STORAGE_KEY = 'cap.benchmarks.wizard.v1';
export const BENCHMARK_RESUME_STORAGE_KEY_PREFIX = 'cap.benchmarks.wizard.v1:';
export const BENCHMARK_RESUME_ACTIVE_USER_KEY = `${BENCHMARK_RESUME_STORAGE_KEY_PREFIX}active-user`;

export interface BenchmarkWizardScope {
  workspaceUrl: string;
  catalog: string;
  user: string;
}

type WizardStorageReadable = Pick<Storage, 'getItem'> &
  Partial<Pick<Storage, 'length' | 'key' | 'setItem' | 'removeItem'>>;
type WizardStorageWritable = Pick<Storage, 'setItem' | 'removeItem'> &
  Partial<Pick<Storage, 'length' | 'key' | 'getItem'>>;
type WizardStorageClearable = Pick<Storage, 'removeItem'> & Partial<Pick<Storage, 'length' | 'key'>>;

function normalizeScopePart(raw: string | null | undefined): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

function normalizeWorkspaceScope(raw: string | null | undefined): string {
  return normalizeScopePart(raw).replace(/\/+$/, '');
}

function resolveSessionStorage(storage?: WizardStorageClearable | null): WizardStorageClearable | null {
  if (storage !== undefined) return storage;
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function buildWizardStorageKey(scope?: Partial<BenchmarkWizardScope> | null): string | null {
  const ws = normalizeWorkspaceScope(scope?.workspaceUrl);
  const cat = normalizeScopePart(scope?.catalog);
  const user = normalizeScopePart(scope?.user);
  if (!ws || !cat || !user) return null;
  return `${BENCHMARK_RESUME_STORAGE_KEY_PREFIX}${encodeURIComponent(ws)}::${encodeURIComponent(cat)}::${encodeURIComponent(user)}`;
}

/**
 * Clears all benchmark wizard entries from `sessionStorage` (both the legacy unscoped key
 * and all per-(workspace, catalog, user) scoped keys).
 */
export function clearAllBenchmarkWizardStorage(storage?: WizardStorageClearable | null): void {
  const store = resolveSessionStorage(storage);
  if (!store) return;
  try {
    store.removeItem(BENCHMARK_RESUME_STORAGE_KEY);
    if (typeof store.length === 'number' && typeof store.key === 'function') {
      const keysToRemove: string[] = [];
      for (let i = 0; i < store.length; i += 1) {
        const k = store.key(i);
        if (k && k.startsWith(BENCHMARK_RESUME_STORAGE_KEY_PREFIX)) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) {
        store.removeItem(k);
      }
    }
  } catch {
    // Ignore storage errors safely.
  }
}

/**
 * Enforces per-user isolation in `sessionStorage` for the benchmark wizard.
 * Clears all wizard keys whenever the signed-in user disappears or changes.
 */
export function syncBenchmarkWizardUser(
  user: string | null | undefined,
  storage?: (WizardStorageClearable & Partial<Pick<Storage, 'getItem' | 'setItem'>>) | null
): boolean {
  const store = resolveSessionStorage(storage) as
    | (WizardStorageClearable & Partial<Pick<Storage, 'getItem' | 'setItem'>>)
    | null;
  if (!store) return false;
  const normalized = normalizeScopePart(user);
  if (!normalized) {
    clearAllBenchmarkWizardStorage(store);
    return true;
  }
  try {
    const previous = typeof store.getItem === 'function' ? store.getItem(BENCHMARK_RESUME_ACTIVE_USER_KEY) : null;
    if (previous !== normalized) {
      clearAllBenchmarkWizardStorage(store);
      if (typeof store.setItem === 'function') {
        store.setItem(BENCHMARK_RESUME_ACTIVE_USER_KEY, normalized);
      }
      return previous !== null;
    }
    return false;
  } catch {
    return false;
  }
}

const WIZARD_PARAM_KEYS = ['step', 'batchInterrupted', 'exampleId', 'intakeRunId', 'genId', 'genRunId'] as const;
const PRIVATE_SESSION_KEYS = ['sessionId', 'sourceSessionId', 'source_session_id', 'sourceRevision', 'sessionKey'];
const VALID_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VALID_RUN_ID_RE = /^[1-9]\d{0,18}$/;

export function sanitizeId(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..' || trimmed.includes('..')) return undefined;
  return VALID_ID_RE.test(trimmed) ? trimmed : undefined;
}

export function sanitizeRunId(raw: unknown): string | undefined {
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw <= 0) return undefined;
    return String(raw);
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return VALID_RUN_ID_RE.test(trimmed) ? trimmed : undefined;
}

export function sanitizeStep(raw: unknown): WizardStep | undefined {
  if (typeof raw === 'number') {
    return raw === 1 || raw === 2 || raw === 3 || raw === 4 || raw === 5 ? raw : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed === '1') return 1;
  if (trimmed === '2') return 2;
  if (trimmed === '3') return 3;
  if (trimmed === '4') return 4;
  if (trimmed === '5') return 5;
  return undefined;
}

function normalizeState(raw: {
  step?: unknown;
  batchInterrupted?: unknown;
  exampleId?: unknown;
  intakeRunId?: unknown;
  genId?: unknown;
  genRunId?: unknown;
}): PersistedWizardState {
  const step = sanitizeStep(raw.step) ?? 1;
  // A single example or run cannot represent a batch, even if stale IDs are present.
  if (raw.batchInterrupted === true) return { step, batchInterrupted: true };
  const exampleId = sanitizeId(raw.exampleId);
  const intakeRunId = sanitizeRunId(raw.intakeRunId);
  const genId = sanitizeId(raw.genId);
  const genRunId = sanitizeRunId(raw.genRunId);

  const out: PersistedWizardState = { step };
  // A draft may contain a copied private identifier, including in old links.
  // Only an intake run number is needed to reconnect before registration.
  if (step >= 3 && !intakeRunId && exampleId) out.exampleId = exampleId;
  if (intakeRunId) out.intakeRunId = intakeRunId;
  if (genId) out.genId = genId;
  if (genRunId) out.genRunId = genRunId;
  return out;
}

function hasAnyIdentity(state: PersistedWizardState): boolean {
  return Boolean(state.exampleId || state.intakeRunId || state.genId || state.genRunId);
}

export function readWizardState(
  search: string,
  storage: WizardStorageReadable | null,
  scope?: Partial<BenchmarkWizardScope> | null
): PersistedWizardState {
  const params = new URLSearchParams(search);
  const urlStep = sanitizeStep(params.get('step'));
  const batchInterrupted = params.get('batchInterrupted') === 'true';
  const urlExampleId = sanitizeId(params.get('exampleId'));
  const urlIntakeRunId = sanitizeRunId(params.get('intakeRunId'));
  const urlGenId = sanitizeId(params.get('genId'));
  const urlGenRunId = sanitizeRunId(params.get('genRunId'));

  if (batchInterrupted || urlStep !== undefined || urlExampleId || urlIntakeRunId || urlGenId || urlGenRunId) {
    return normalizeState({
      step: urlStep ?? 1,
      batchInterrupted,
      exampleId: urlExampleId,
      intakeRunId: urlIntakeRunId,
      genId: urlGenId,
      genRunId: urlGenRunId,
    });
  }

  if (!storage) return { step: 1 };

  const storageKey = scope !== undefined ? buildWizardStorageKey(scope) : BENCHMARK_RESUME_STORAGE_KEY;
  if (!storageKey) return { step: 1 };
  if (scope !== undefined && typeof storage.removeItem === 'function') {
    syncBenchmarkWizardUser(
      scope?.user,
      storage as WizardStorageClearable & Partial<Pick<Storage, 'getItem' | 'setItem'>>
    );
  }

  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return { step: 1 };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { step: 1 };
    }
    const obj = parsed as Record<string, unknown>;
    return normalizeState({
      step: obj.step,
      batchInterrupted: obj.batchInterrupted,
      exampleId: obj.exampleId,
      intakeRunId: obj.intakeRunId,
      genId: obj.genId,
      genRunId: obj.genRunId,
    });
  } catch {
    return { step: 1 };
  }
}

export function writeWizardState(
  state: PersistedWizardState,
  historyLike: Pick<History, 'replaceState'> | null,
  storage: WizardStorageWritable | null,
  currentUrl?: string,
  scope?: Partial<BenchmarkWizardScope> | null
): void {
  const normalized = normalizeState(state);
  const empty = normalized.step === 1 && !normalized.batchInterrupted && !hasAnyIdentity(normalized);

  if (historyLike) {
    const base = currentUrl ?? (typeof window !== 'undefined' ? window.location.href : 'http://localhost/benchmarks');
    const url = new URL(base, 'http://localhost');
    for (const key of PRIVATE_SESSION_KEYS) url.searchParams.delete(key);
    if (empty) {
      for (const key of WIZARD_PARAM_KEYS) url.searchParams.delete(key);
    } else {
      url.searchParams.set('step', String(normalized.step));
      if (normalized.batchInterrupted) url.searchParams.set('batchInterrupted', 'true');
      else url.searchParams.delete('batchInterrupted');
      if (normalized.exampleId) url.searchParams.set('exampleId', normalized.exampleId);
      else url.searchParams.delete('exampleId');
      if (normalized.intakeRunId) url.searchParams.set('intakeRunId', normalized.intakeRunId);
      else url.searchParams.delete('intakeRunId');
      if (normalized.genId) url.searchParams.set('genId', normalized.genId);
      else url.searchParams.delete('genId');
      if (normalized.genRunId) url.searchParams.set('genRunId', normalized.genRunId);
      else url.searchParams.delete('genRunId');
    }
    historyLike.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }

  if (storage) {
    const storageKey = scope !== undefined ? buildWizardStorageKey(scope) : BENCHMARK_RESUME_STORAGE_KEY;
    if (!storageKey) return;
    if (scope !== undefined) {
      syncBenchmarkWizardUser(scope?.user, storage);
    }
    try {
      if (empty) {
        storage.removeItem(storageKey);
      } else {
        storage.setItem(storageKey, JSON.stringify(normalized));
      }
    } catch {
      // Ignore storage errors (e.g. private mode quota) so UI never breaks.
    }
  }
}

export function clearWizardState(
  historyLike: Pick<History, 'replaceState'> | null,
  storage: WizardStorageClearable | null,
  currentUrl?: string,
  scope?: Partial<BenchmarkWizardScope> | null
): void {
  if (historyLike) {
    const base = currentUrl ?? (typeof window !== 'undefined' ? window.location.href : 'http://localhost/benchmarks');
    const url = new URL(base, 'http://localhost');
    for (const key of [...WIZARD_PARAM_KEYS, ...PRIVATE_SESSION_KEYS]) url.searchParams.delete(key);
    historyLike.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }

  if (storage) {
    try {
      storage.removeItem(BENCHMARK_RESUME_STORAGE_KEY);
      if (scope !== undefined) {
        const scopedKey = buildWizardStorageKey(scope);
        if (scopedKey) storage.removeItem(scopedKey);
      }
    } catch {
      // Ignore storage errors safely.
    }
  }
}

export function resolveResumePlan(persisted: PersistedWizardState, examples: readonly BenchmarkExample[]): ResumePlan {
  const clean = normalizeState(persisted);

  if (clean.batchInterrupted) {
    return {
      step: 1,
      resumed: true,
      action: { kind: 'none' },
      banner:
        'Your session batch was interrupted. Some intake jobs may still be running or have finished. Check Benchmarks → Recent runs and registered examples before reselecting sessions.',
    };
  }

  // 1. Mid-generation refresh: always resume Step 4 and poll existing genRunId (never start a Job).
  if (clean.genRunId) {
    const runId = Number(clean.genRunId);
    return {
      step: 4,
      resumed: true,
      action: { kind: 'poll_generate', runId, url: `/api/cc/benchmarks/runs/${runId}` },
      exampleId: clean.exampleId,
      genId: clean.genId,
      genRunId: clean.genRunId,
      banner: clean.exampleId
        ? `Resumed example ${clean.exampleId} (polling generation run ${clean.genRunId})`
        : `Resumed generation run ${clean.genRunId}`,
    };
  }

  // 2. Mid-intake refresh: resume Step 2 and poll existing intakeRunId (never start a Job).
  if (clean.intakeRunId) {
    const runId = Number(clean.intakeRunId);
    return {
      step: 2,
      resumed: true,
      action: { kind: 'poll_intake', runId, url: `/api/cc/benchmarks/runs/${runId}` },
      intakeRunId: clean.intakeRunId,
      banner: `Resumed intake run ${clean.intakeRunId}`,
    };
  }

  // 3. Step 2 with exampleId and no active intakeRunId: if example is already registered, jump to Step 3.
  if (clean.step === 2) {
    const registered = sanitizeId(persisted.exampleId);
    if (registered && examples.some((ex) => ex.exampleId === registered)) {
      return {
        step: 3,
        resumed: true,
        action: { kind: 'hydrate_example', exampleId: registered },
        exampleId: registered,
        banner: `Resumed example ${registered} in Step 3`,
      };
    }
    return {
      step: 1,
      resumed: true,
      action: { kind: 'none' },
      banner: 'Check recent runs and registered examples before selecting and reviewing your source again.',
    };
  }

  // 4. Step 4 without active genRunId (e.g. completed generation review).
  if (clean.step === 4) {
    return {
      step: 4,
      resumed: Boolean(clean.genId || clean.exampleId),
      action: clean.exampleId ? { kind: 'hydrate_example', exampleId: clean.exampleId } : { kind: 'none' },
      exampleId: clean.exampleId,
      genId: clean.genId,
      banner: clean.genId
        ? `Resumed review for generation ${clean.genId}`
        : clean.exampleId
          ? `Resumed Step 4 for example ${clean.exampleId}`
          : null,
    };
  }

  // 5. Step 5 (Adopt): restore exampleId and genId cleanly.
  if (clean.step === 5) {
    return {
      step: 5,
      resumed: Boolean(clean.genId || clean.exampleId),
      action: clean.exampleId ? { kind: 'hydrate_example', exampleId: clean.exampleId } : { kind: 'none' },
      exampleId: clean.exampleId,
      genId: clean.genId,
      banner: clean.genId
        ? `Resumed Step 5 for generation ${clean.genId}`
        : clean.exampleId
          ? `Resumed Step 5 for example ${clean.exampleId}`
          : null,
    };
  }

  // 6. Step 3: restore selected exampleId cleanly.
  if (clean.step === 3) {
    return {
      step: 3,
      resumed: Boolean(clean.exampleId),
      action: clean.exampleId ? { kind: 'hydrate_example', exampleId: clean.exampleId } : { kind: 'none' },
      exampleId: clean.exampleId,
      banner: clean.exampleId ? `Resumed example ${clean.exampleId} in Step 3` : null,
    };
  }

  return {
    step: 1,
    resumed: false,
    action: { kind: 'none' },
    banner: null,
  };
}
