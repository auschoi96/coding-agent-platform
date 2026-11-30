import type { BenchmarkExample } from '../../../shared/benchmark-types';

export type WizardStep = 1 | 2 | 3 | 4 | 5;

export interface PersistedWizardState {
  step: WizardStep;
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

const WIZARD_PARAM_KEYS = ['step', 'exampleId', 'intakeRunId', 'genId', 'genRunId'] as const;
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
  exampleId?: unknown;
  intakeRunId?: unknown;
  genId?: unknown;
  genRunId?: unknown;
}): PersistedWizardState {
  const step = sanitizeStep(raw.step) ?? 1;
  const exampleId = sanitizeId(raw.exampleId);
  const intakeRunId = sanitizeRunId(raw.intakeRunId);
  const genId = sanitizeId(raw.genId);
  const genRunId = sanitizeRunId(raw.genRunId);

  const out: PersistedWizardState = { step };
  if (exampleId) out.exampleId = exampleId;
  if (intakeRunId) out.intakeRunId = intakeRunId;
  if (genId) out.genId = genId;
  if (genRunId) out.genRunId = genRunId;
  return out;
}

function hasAnyIdentity(state: PersistedWizardState): boolean {
  return Boolean(state.exampleId || state.intakeRunId || state.genId || state.genRunId);
}

export function readWizardState(search: string, storage: Pick<Storage, 'getItem'> | null): PersistedWizardState {
  const params = new URLSearchParams(search);
  const urlStep = sanitizeStep(params.get('step'));
  const urlExampleId = sanitizeId(params.get('exampleId'));
  const urlIntakeRunId = sanitizeRunId(params.get('intakeRunId'));
  const urlGenId = sanitizeId(params.get('genId'));
  const urlGenRunId = sanitizeRunId(params.get('genRunId'));

  if (urlStep !== undefined || urlExampleId || urlIntakeRunId || urlGenId || urlGenRunId) {
    return normalizeState({
      step: urlStep ?? 1,
      exampleId: urlExampleId,
      intakeRunId: urlIntakeRunId,
      genId: urlGenId,
      genRunId: urlGenRunId,
    });
  }

  if (!storage) return { step: 1 };

  try {
    const raw = storage.getItem(BENCHMARK_RESUME_STORAGE_KEY);
    if (!raw) return { step: 1 };
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { step: 1 };
    }
    const obj = parsed as Record<string, unknown>;
    return normalizeState({
      step: obj.step,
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
  storage: Pick<Storage, 'setItem' | 'removeItem'> | null,
  currentUrl?: string
): void {
  const normalized = normalizeState(state);
  const empty = normalized.step === 1 && !hasAnyIdentity(normalized);

  if (historyLike) {
    const base = currentUrl ?? (typeof window !== 'undefined' ? window.location.href : 'http://localhost/benchmarks');
    const url = new URL(base, 'http://localhost');
    if (empty) {
      for (const key of WIZARD_PARAM_KEYS) url.searchParams.delete(key);
    } else {
      url.searchParams.set('step', String(normalized.step));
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
    try {
      if (empty) {
        storage.removeItem(BENCHMARK_RESUME_STORAGE_KEY);
      } else {
        storage.setItem(BENCHMARK_RESUME_STORAGE_KEY, JSON.stringify(normalized));
      }
    } catch {
      // Ignore storage errors (e.g. private mode quota) so UI never breaks.
    }
  }
}

export function clearWizardState(
  historyLike: Pick<History, 'replaceState'> | null,
  storage: Pick<Storage, 'removeItem'> | null,
  currentUrl?: string
): void {
  if (historyLike) {
    const base = currentUrl ?? (typeof window !== 'undefined' ? window.location.href : 'http://localhost/benchmarks');
    const url = new URL(base, 'http://localhost');
    for (const key of WIZARD_PARAM_KEYS) url.searchParams.delete(key);
    historyLike.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }

  if (storage) {
    try {
      storage.removeItem(BENCHMARK_RESUME_STORAGE_KEY);
    } catch {
      // Ignore storage errors safely.
    }
  }
}

export function resolveResumePlan(persisted: PersistedWizardState, examples: readonly BenchmarkExample[]): ResumePlan {
  const clean = normalizeState(persisted);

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
      exampleId: clean.exampleId,
      intakeRunId: clean.intakeRunId,
      banner: clean.exampleId
        ? `Resumed example ${clean.exampleId} (polling intake run ${clean.intakeRunId})`
        : `Resumed intake run ${clean.intakeRunId}`,
    };
  }

  // 3. Step 2 with exampleId and no active intakeRunId: if example is already registered, jump to Step 3.
  if (clean.step === 2 && clean.exampleId) {
    const registered = examples.some((ex) => ex.exampleId === clean.exampleId);
    if (registered) {
      return {
        step: 3,
        resumed: true,
        action: { kind: 'hydrate_example', exampleId: clean.exampleId },
        exampleId: clean.exampleId,
        banner: `Resumed example ${clean.exampleId} in Step 3`,
      };
    }
    return {
      step: 2,
      resumed: true,
      action: { kind: 'none' },
      exampleId: clean.exampleId,
      banner: `Resumed Step 2 for example ${clean.exampleId}`,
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
