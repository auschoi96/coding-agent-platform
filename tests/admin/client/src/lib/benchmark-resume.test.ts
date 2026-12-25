import { describe, expect, it, vi } from 'vitest';
import type { BenchmarkExample } from '@app/shared/benchmark-types';
import {
  BENCHMARK_RESUME_STORAGE_KEY,
  buildWizardStorageKey,
  clearWizardState,
  readWizardState,
  resolveResumePlan,
  sanitizeId,
  sanitizeRunId,
  sanitizeStep,
  writeWizardState,
  type PersistedWizardState,
  type WizardStep,
} from '@/lib/benchmark-resume';

function makeMemoryStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function makeExample(exampleId: string): BenchmarkExample {
  return {
    exampleId,
    sourceKind: 'claude_code',
    harness: 'claude_code',
    label: 'good',
    suiteGoal: 'Catch schema drift',
    workType: 'sql-migration',
    notes: null,
    volumePath: `/Volumes/cat/cap_evals/benchmark_sessions/${exampleId}`,
    stepCount: 14,
    createdAt: '2026-11-30T05:00:00Z',
    createdBy: 'admin@example.com',
    adoptedAt: null,
    retentionExpiresAt: null,
  };
}

describe('sanitizers', () => {
  it('validates WizardStep strictly', () => {
    for (const s of [1, 2, 3, 4, 5] as const) {
      expect(sanitizeStep(s)).toBe(s);
      expect(sanitizeStep(String(s))).toBe(s);
    }
    expect(sanitizeStep(0)).toBeUndefined();
    expect(sanitizeStep(6)).toBeUndefined();
    expect(sanitizeStep('2.5')).toBeUndefined();
    expect(sanitizeStep('abc')).toBeUndefined();
    expect(sanitizeStep(null)).toBeUndefined();
  });

  it('validates exampleId/genId strictly and rejects path traversal', () => {
    expect(sanitizeId('ex-fix-sql-nulls')).toBe('ex-fix-sql-nulls');
    expect(sanitizeId('gen_123.v1')).toBe('gen_123.v1');
    expect(sanitizeId('abc-1.2_x')).toBe('abc-1.2_x');
    expect(sanitizeId('a'.repeat(64))).toBe('a'.repeat(64));
    expect(sanitizeId('a'.repeat(65))).toBeUndefined();
    expect(sanitizeId('..')).toBeUndefined();
    expect(sanitizeId('a..b')).toBeUndefined();
    expect(sanitizeId('.')).toBeUndefined();
    expect(sanitizeId('../etc/passwd')).toBeUndefined();
    expect(sanitizeId('ex/nested')).toBeUndefined();
    expect(sanitizeId('ex?foo=bar')).toBeUndefined();
    expect(sanitizeId('')).toBeUndefined();
  });

  it('validates run IDs as positive integer strings', () => {
    expect(sanitizeRunId('48102')).toBe('48102');
    expect(sanitizeRunId(48102)).toBe('48102');
    expect(sanitizeRunId('0')).toBeUndefined();
    expect(sanitizeRunId('-5')).toBeUndefined();
    expect(sanitizeRunId('48102abc')).toBeUndefined();
    expect(sanitizeRunId('12.34')).toBeUndefined();
  });
});

describe('readWizardState precedence & safety', () => {
  it('URL search params beat sessionStorage', () => {
    const storage = makeMemoryStorage({
      [BENCHMARK_RESUME_STORAGE_KEY]: JSON.stringify({
        step: 5,
        exampleId: 'ex-from-storage',
        genId: 'gen-from-storage',
      }),
    });

    const state = readWizardState('?step=2&exampleId=ex-from-url&intakeRunId=9001', storage);
    expect(state).toEqual({
      step: 2,
      intakeRunId: '9001',
    });
  });

  it('falls back to sessionStorage when URL is bare or has no valid wizard params', () => {
    const storage = makeMemoryStorage({
      [BENCHMARK_RESUME_STORAGE_KEY]: JSON.stringify({
        step: 4,
        exampleId: 'ex-stored',
        genId: 'gen-stored',
        genRunId: '777',
      }),
    });

    expect(readWizardState('', storage)).toEqual({
      step: 4,
      exampleId: 'ex-stored',
      genId: 'gen-stored',
      genRunId: '777',
    });

    // Unrelated query params or invalid wizard params still allow sessionStorage fallback.
    expect(readWizardState('?tab=recent&step=99&exampleId=../bad', storage)).toEqual({
      step: 4,
      exampleId: 'ex-stored',
      genId: 'gen-stored',
      genRunId: '777',
    });
  });

  it('fails safely to { step: 1 } on corrupt sessionStorage JSON or invalid structures', () => {
    const corrupt = makeMemoryStorage({ [BENCHMARK_RESUME_STORAGE_KEY]: '{not-json' });
    expect(readWizardState('', corrupt)).toEqual({ step: 1 });

    const arrayPayload = makeMemoryStorage({ [BENCHMARK_RESUME_STORAGE_KEY]: '[1,2,3]' });
    expect(readWizardState('', arrayPayload)).toEqual({ step: 1 });

    const badFields = makeMemoryStorage({
      [BENCHMARK_RESUME_STORAGE_KEY]: JSON.stringify({
        step: 999,
        exampleId: '../../secret',
        intakeRunId: 'drop-table',
        genRunId: '0',
      }),
    });
    expect(readWizardState('', badFields)).toEqual({ step: 1 });
  });

  it('handles null storage safely', () => {
    expect(readWizardState('', null)).toEqual({ step: 1 });
    expect(readWizardState('?step=3&exampleId=ex-1', null)).toEqual({
      step: 3,
      exampleId: 'ex-1',
    });
  });
});

describe('writeWizardState & clearWizardState', () => {
  it('does not store or restore intake drafts, session identifiers or source revisions', () => {
    const storage = makeMemoryStorage({
      [BENCHMARK_RESUME_STORAGE_KEY]: JSON.stringify({ step: 2, exampleId: 'session-private' }),
    });
    const replaceState = vi.fn();
    const stale =
      '?step=2&exampleId=session-private&sourceSessionId=session-private&sourceRevision=private&sessionKey=private';
    expect(readWizardState('', storage)).toEqual({ step: 2 });
    expect(readWizardState(stale, storage)).toEqual({ step: 2 });
    expect(resolveResumePlan({ step: 2, exampleId: 'session-private' }, []).step).toBe(1);
    writeWizardState(
      { step: 2, exampleId: 'session-private', intakeRunId: '777' },
      { replaceState },
      storage,
      'https://host.example/benchmarks' + stale
    );
    expect(replaceState).toHaveBeenCalledWith(null, '', '/benchmarks?step=2&intakeRunId=777');
    expect(storage.getItem(BENCHMARK_RESUME_STORAGE_KEY)).toBe(JSON.stringify({ step: 2, intakeRunId: '777' }));
  });

  it('writes URL via replaceState (preserving non-wizard params) and mirrors to sessionStorage', () => {
    const storage = makeMemoryStorage();
    const replaceState = vi.fn();

    writeWizardState(
      { step: 4, exampleId: 'ex-1', genId: 'gen-1', genRunId: '555' },
      { replaceState },
      storage,
      'https://host.example/benchmarks?foo=bar#sec'
    );

    expect(replaceState).toHaveBeenCalledTimes(1);
    expect(replaceState).toHaveBeenCalledWith(
      null,
      '',
      '/benchmarks?foo=bar&step=4&exampleId=ex-1&genId=gen-1&genRunId=555#sec'
    );

    const saved: unknown = JSON.parse(storage.getItem(BENCHMARK_RESUME_STORAGE_KEY) ?? '{}');
    expect(saved).toEqual({ step: 4, exampleId: 'ex-1', genId: 'gen-1', genRunId: '555' });
  });

  it('clears both URL wizard params and sessionStorage on clearWizardState', () => {
    const storage = makeMemoryStorage({
      [BENCHMARK_RESUME_STORAGE_KEY]: JSON.stringify({ step: 3, exampleId: 'ex-1' }),
    });
    const replaceState = vi.fn();

    clearWizardState(
      { replaceState },
      storage,
      'https://host.example/benchmarks?keep=1&step=3&exampleId=ex-1&intakeRunId=10&genId=g1&genRunId=20'
    );

    expect(replaceState).toHaveBeenCalledWith(null, '', '/benchmarks?keep=1');
    expect(storage.getItem(BENCHMARK_RESUME_STORAGE_KEY)).toBeNull();
  });

  it('removes wizard params and storage when writing bare Step 1 state', () => {
    const storage = makeMemoryStorage({
      [BENCHMARK_RESUME_STORAGE_KEY]: JSON.stringify({ step: 2, exampleId: 'ex-1' }),
    });
    const replaceState = vi.fn();

    writeWizardState({ step: 1 }, { replaceState }, storage, 'https://host.example/benchmarks?step=2&exampleId=ex-1');

    expect(replaceState).toHaveBeenCalledWith(null, '', '/benchmarks');
    expect(storage.getItem(BENCHMARK_RESUME_STORAGE_KEY)).toBeNull();
  });
});

describe('interrupted session batches', () => {
  const scope = { workspaceUrl: 'https://host.example', catalog: 'cat', user: 'admin@example.com' };
  const marker: PersistedWizardState = { step: 2, batchInterrupted: true };
  const stale = { exampleId: 'ex-done', intakeRunId: '10', genId: 'gen-1', genRunId: '20' };
  const staleQuery = new URLSearchParams(stale).toString();
  const url = 'https://host.example/benchmarks?tab=create&step=2&batchInterrupted=true#review';

  it('round-trips only the marker and step through the URL and scoped storage', () => {
    const storage = makeMemoryStorage();
    const replaceState = vi.fn();
    const previous = `https://host.example/benchmarks?tab=create&step=4&${staleQuery}#review`;
    writeWizardState({ ...marker, ...stale }, { replaceState }, storage, previous, scope);
    expect(replaceState).toHaveBeenCalledWith(null, '', '/benchmarks?tab=create&step=2&batchInterrupted=true#review');
    expect(readWizardState(new URL(url).search, null, scope)).toEqual(marker);
    expect(storage.getItem(buildWizardStorageKey(scope)!)).toBe(JSON.stringify(marker));
    expect(storage.getItem(BENCHMARK_RESUME_STORAGE_KEY)).toBeNull();
    expect(readWizardState('', storage, scope)).toEqual(marker);
    expect(readWizardState('', storage, { ...scope, catalog: 'other' })).toEqual({ step: 1 });
  });

  it('ignores stale IDs and returns to Step 1 without polling, posting or hydrating an example', () => {
    const storage = makeMemoryStorage();
    writeWizardState({ step: 4, ...stale }, null, storage, url, scope);
    expect(readWizardState('?step=2&batchInterrupted=true', storage, scope)).toEqual(marker);
    expect(readWizardState(`?step=2&batchInterrupted=true&${staleQuery}`, null)).toEqual(marker);
    storage.setItem(buildWizardStorageKey(scope)!, JSON.stringify({ ...marker, ...stale }));
    expect(readWizardState('', storage, scope)).toEqual(marker);
    for (const state of [marker, { ...marker, ...stale }, { ...marker, exampleId: 'ex-done' }]) {
      const { banner, ...plan } = resolveResumePlan(state, [makeExample('ex-done')]);
      expect(plan).toEqual({ step: 1, resumed: true, action: { kind: 'none' } });
      expect(banner).toContain('batch was interrupted');
      expect(banner).toContain('Benchmarks → Recent runs and registered examples before reselecting sessions');
    }
  });

  it('clears the marker on ordinary writes, bare Step 1 and explicit reset', () => {
    const storage = makeMemoryStorage();
    const replaceState = vi.fn();
    const single: PersistedWizardState = { step: 3, exampleId: 'ex-new' };
    writeWizardState(marker, null, storage, url, scope);
    writeWizardState(single, { replaceState }, storage, url, scope);
    expect(replaceState).toHaveBeenLastCalledWith(null, '', '/benchmarks?tab=create&step=3&exampleId=ex-new#review');
    expect(readWizardState('', storage, scope)).toEqual(single);
    for (const reset of ['step1', 'clear']) {
      writeWizardState(marker, null, storage, url, scope);
      if (reset === 'step1') writeWizardState({ step: 1 }, { replaceState }, storage, url, scope);
      else clearWizardState({ replaceState }, storage, url, scope);
      expect(replaceState).toHaveBeenLastCalledWith(null, '', '/benchmarks?tab=create#review');
      expect(storage.getItem(buildWizardStorageKey(scope)!)).toBeNull();
    }
  });

  it('requires an explicit true marker and preserves ordinary URL precedence', () => {
    const storage = makeMemoryStorage();
    writeWizardState(marker, null, storage, url, scope);
    expect(readWizardState('?step=2&batchInterrupted=false&intakeRunId=10', storage, scope)).toEqual({
      step: 2,
      intakeRunId: '10',
    });
    storage.setItem(buildWizardStorageKey(scope)!, JSON.stringify({ step: 2, batchInterrupted: 'true' }));
    expect(readWizardState('', storage, scope)).toEqual({ step: 2 });
  });
});

describe('resolveResumePlan (read-only invariant)', () => {
  it('1. Refresh mid-intake resumes Step 2 polling intakeRunId and NEVER starts a Job', () => {
    const storage = makeMemoryStorage({
      [BENCHMARK_RESUME_STORAGE_KEY]: JSON.stringify({
        step: 2,
        exampleId: 'ex-intake-1',
        intakeRunId: '12345',
      }),
    });
    const persisted = readWizardState('?step=2&exampleId=ex-intake-1&intakeRunId=12345', storage);
    const plan = resolveResumePlan(persisted, []);

    expect(plan.step).toBe(2);
    expect(plan.resumed).toBe(true);
    expect(plan.exampleId).toBeUndefined();
    expect(plan.intakeRunId).toBe('12345');
    expect(plan.action).toEqual({
      kind: 'poll_intake',
      runId: 12345,
      url: '/api/cc/benchmarks/runs/12345',
    });
    expect(plan.banner).not.toContain('ex-intake-1');
    expect(plan.banner).toContain('12345');
  });

  it('2. Refresh mid-generation resumes Step 4 polling genRunId and NEVER starts a Job', () => {
    const storage = makeMemoryStorage({
      [BENCHMARK_RESUME_STORAGE_KEY]: JSON.stringify({
        step: 4,
        exampleId: 'ex-gen-1',
        genId: 'gen-abc',
        genRunId: '67890',
      }),
    });
    const persisted = readWizardState('', storage);
    const plan = resolveResumePlan(persisted, [makeExample('ex-gen-1')]);

    expect(plan.step).toBe(4);
    expect(plan.resumed).toBe(true);
    expect(plan.exampleId).toBe('ex-gen-1');
    expect(plan.genId).toBe('gen-abc');
    expect(plan.genRunId).toBe('67890');
    expect(plan.action).toEqual({
      kind: 'poll_generate',
      runId: 67890,
      url: '/api/cc/benchmarks/runs/67890',
    });
    expect(plan.banner).toContain('67890');
  });

  it('jumps cleanly to Step 3 when Step 2 has registered exampleId and no active intakeRunId', () => {
    const plan = resolveResumePlan({ step: 2, exampleId: 'ex-done' }, [makeExample('ex-done')]);
    expect(plan.step).toBe(3);
    expect(plan.resumed).toBe(true);
    expect(plan.action).toEqual({ kind: 'hydrate_example', exampleId: 'ex-done' });
  });

  it('restores Step 3 and Step 5 with selected exampleId and genId', () => {
    const step3 = resolveResumePlan({ step: 3, exampleId: 'ex-3' }, [makeExample('ex-3')]);
    expect(step3.step).toBe(3);
    expect(step3.resumed).toBe(true);
    expect(step3.action).toEqual({ kind: 'hydrate_example', exampleId: 'ex-3' });

    const step5 = resolveResumePlan({ step: 5, exampleId: 'ex-5', genId: 'gen-5' }, [makeExample('ex-5')]);
    expect(step5.step).toBe(5);
    expect(step5.resumed).toBe(true);
    expect(step5.genId).toBe('gen-5');
    expect(step5.action).toEqual({ kind: 'hydrate_example', exampleId: 'ex-5' });
  });

  it('3. Proof: across ALL persisted states (steps 1..5, mid-intake, mid-generation, completed), resume ONLY emits read-only poll/hydrate actions and NEVER starts a Job', () => {
    const allowedActionKinds = new Set(['none', 'poll_intake', 'poll_generate', 'hydrate_example']);
    const examples = [makeExample('ex-registered')];

    const states: PersistedWizardState[] = [
      { step: 1 },
      { step: 2, exampleId: 'ex-pending' },
      { step: 2, exampleId: 'ex-registered' },
      { step: 2, exampleId: 'ex-intake', intakeRunId: '101' },
      { step: 3, exampleId: 'ex-registered' },
      { step: 4, exampleId: 'ex-registered', genId: 'gen-1' },
      { step: 4, exampleId: 'ex-registered', genId: 'gen-2', genRunId: '202' },
      { step: 5, exampleId: 'ex-registered', genId: 'gen-3' },
    ];

    for (const s of states) {
      const plan = resolveResumePlan(s, examples);
      expect(allowedActionKinds.has(plan.action.kind)).toBe(true);
      if (plan.action.kind === 'poll_intake' || plan.action.kind === 'poll_generate') {
        expect(plan.action.url.startsWith('/api/cc/benchmarks/runs/')).toBe(true);
        expect(plan.action.url).not.toContain('/intake');
        expect(plan.action.url).not.toContain('/generate');
      }
    }

    // Also verify every WizardStep 1..5 in isolation.
    for (const step of [1, 2, 3, 4, 5] as WizardStep[]) {
      const plan = resolveResumePlan({ step }, examples);
      expect(allowedActionKinds.has(plan.action.kind)).toBe(true);
    }
  });
});
