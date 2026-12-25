import { describe, expect, it, vi } from 'vitest';
import { resolveStudyReadout, studyResultsResponseV1 } from '@app/shared/study-results';
import type { StudyReadoutRun } from '@app/shared/study-types';

// Step 10 must also load in the API-only build, with no UI or request context.
vi.mock('react', () => {
  throw new Error('Results must not require React.');
});
vi.mock('@databricks/appkit', () => {
  throw new Error('Results must not require AppKit.');
});

const study = {
  study_id: 'synthetic',
  revision_num: 5,
  status: 'completed' as const,
  study_lock_digest: 'a'.repeat(64),
  value_card_digest: 'b'.repeat(64),
  metrics: null,
  arms_plan: { job_key: 'cap_harbor_codex' as const, baseline_only: true as const, attempts: 1, arms: [] },
};
const run: StudyReadoutRun = {
  runId: 'job-1',
  comparison: 'job-1',
  costUsd: 0,
  verdict: 'measured',
  evidence: {
    revision: 5,
    arm: 'current',
    suiteDigest: 'c'.repeat(64),
    passRate: 0.5,
    baselineRate: null,
    delta: null,
    low: null,
    high: null,
    tasks: ['one', 'two'].map((name) => ({ name, checksum: 'd'.repeat(64), metrics: [] })),
  },
};
const readout = (...runs: StudyReadoutRun[]) => ({ studyId: study.study_id, state: 'partial' as const, runs });

describe('versioned study results', () => {
  it.each(['unavailable', 'query_failed'] as const)('never copies a private %s reason into a summary', (state) => {
    const response = studyResultsResponseV1(study, { state, studyId: study.study_id, reason: 'private data\n\x1B[2J' });
    expect(response).toEqual({
      version: 1,
      studyId: study.study_id,
      revision: 5,
      state: 'unavailable',
      summary: 'Unable to verify study results. Check read access and retry.',
      results: null,
    });
  });

  it('rejects stale or mismatched evidence before summarizing any run', () => {
    for (const data of [
      { ...readout(run), studyId: 'private-study' },
      readout(run, { ...run, runId: 'job-2', evidence: { ...run.evidence!, revision: 4 } }),
      readout({ ...run, observedSetup: { readerPairRevision: 5 } } as StudyReadoutRun),
      readout({ ...run, evidence: { ...run.evidence!, passRate: NaN } }),
    ]) {
      expect(resolveStudyReadout(data, study).kind).toBe('query_failed');
      const response = studyResultsResponseV1(study, data);
      expect(response).toMatchObject({ state: 'withheld', results: null });
      expect(JSON.stringify(response)).not.toMatch(/%|job-1|private/);
    }
    expect(studyResultsResponseV1(study, readout({ ...run, runId: '/private/run' }))).toMatchObject({
      state: 'withheld',
      results: null,
    });
  });

  it.each(['incomplete', 'broken', 'not_tested', 'sandbox_void'])(
    'never advertises %s evidence as a ready score even if raw rates remain',
    (verdict) => {
      const response = studyResultsResponseV1(study, readout({ ...run, verdict }));
      expect(response).toMatchObject({ state: 'withheld', results: null });
      expect(response.summary).not.toContain('%');
    }
  );

  it('keeps original and later eligible results separate and never leads with an older score', () => {
    const eligible = { ...run, referenceAfterExclusion: true as const };
    const report = studyResultsResponseV1(study, readout(eligible));
    expect(report.summary).toContain('earliest eligible result');
    expect(report.results?.runs[0]).toMatchObject({
      originalReference: false,
      referenceAfterExclusion: true,
      costUsd: 0,
    });
    const latest = { runId: 'job-2', comparison: 'job-2', verdict: 'incomplete', costUsd: null };
    const mixed = studyResultsResponseV1(study, readout(latest, { ...run, originalReference: true }));
    expect(mixed.state).toBe('ready');
    expect(mixed.summary).not.toMatch(/%|original reference/);
    expect(mixed.results?.runs).toMatchObject([
      { evidence: null, originalReference: false },
      { evidence: { passRate: 0.5 }, originalReference: true },
    ]);
  });
});
