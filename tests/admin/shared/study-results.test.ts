import { describe, expect, it, vi } from 'vitest';
import { resolveStudyReadout, studyResultsResponseV1 } from '@app/shared/study-results';
import { validateBusinessOutcome, validateStudyCardInput } from '@app/shared/study-types';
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

describe('business acceptance, with a frozen set of original cases', () => {
  const outcome = {
    decision: 'Can the buyer release the purchase order?',
    unit: 'purchase order',
    measure: 'Orders with correct quantities and delivery terms',
    guardrail: 'Reject restricted suppliers.',
    evidence_needed: 'Private settlement records for actual charges.',
    primary_cases: ['one'],
    target_percent: 75,
  };
  const matrix = {
    sealed_suite_digest: run.evidence!.suiteDigest,
    rows: ['one', 'two'].map((task_slug) => ({
      task_slug,
      claim_id: 'C1',
      origin: 'uploaded' as const,
      work_type: 'order',
      claims_covered: ['C1'],
      prompt_goal: 'Check order ' + task_slug,
      gating_reward_rule: 'quantity == 1',
      required_metrics: ['quantity'],
      report_only_metrics: [],
    })),
  };
  const draft = {
    ...study,
    value_card: { planned_attempts: 2, claims: [], business_outcome: outcome },
    claims_matrix: matrix,
    arms_plan: { ...study.arms_plan, attempts: 2 },
  };
  function observation(candidate = false): StudyReadoutRun {
    return {
      ...run,
      ...(candidate && { runId: 'job-1-new', verdict: 'inconclusive' }),
      costUsd: candidate ? null : 3,
      observedSetup: {
        trials: 4,
        harness: 'codex',
        harnessVersion: null,
        modelService: null,
        destinationModels: [],
        gatewayVerifiedTrials: 0,
        policyDigestPrefix: null,
        skills: [],
        mcpServers: [],
        mcpUsage: null,
      },
      evidence: {
        ...run.evidence!,
        runtimeDigest: 'e'.repeat(64),
        arm: candidate ? 'new' : 'current',
        ...(candidate && { baselineRate: 0.5, delta: 0 }),
        tasks: run.evidence!.tasks.map((t, i) => ({
          ...t,
          name: 'orders/' + t.name,
          checksum: (i ? 'a' : 'b').repeat(64),
          ...(candidate
            ? { pairedOutcome: { currentPassed: i * 2, currentTrials: 2, passed: 2 - i * 2, trials: 2 } }
            : { standaloneOutcome: { passed: i * 2, trials: 2 } }),
        })),
      },
    };
  }
  const comparison = {
    ...draft,
    arms_plan: { job_key: study.arms_plan.job_key, attempts: 2, arms: [{ name: 'new' }] },
  };
  it('distinguishes a measured zero from missing evidence and withholds private work descriptions', () => {
    const first = studyResultsResponseV1(draft, readout(observation()));
    expect(first.results?.businessOutcome).toMatchObject({
      measure: outcome.measure,
      unit: outcome.unit,
      primaryCases: 1,
      otherCases: 1,
      current: { accepted: 0, attempts: 2, rate: 0, meetsTarget: false, modelCostPerAcceptanceUsd: null },
      candidate: null,
      deltaPoints: null,
      higher: null,
      lower: null,
      tied: null,
    });
    expect(JSON.stringify(first)).not.toMatch(/settlement|restricted suppliers|private|orders\/one/i);
    const absent = observation();
    delete absent.evidence!.tasks[0].standaloneOutcome;
    expect(studyResultsResponseV1(draft, readout(absent)).results?.businessOutcome).toBeUndefined();
  });
  it('does not let improvement in a control or a tie across the suite mask a primary difference', () => {
    const result = studyResultsResponseV1(comparison, readout(observation(true), observation()));
    expect(result.results?.businessOutcome).toMatchObject({
      primaryCases: 1,
      otherCases: 1,
      deltaPoints: 100,
      higher: 1,
      tied: 0,
      lower: 0,
      candidate: { accepted: 2, attempts: 2, rate: 1, meetsTarget: true, modelCostPerAcceptanceUsd: null },
    });
    const all = {
      ...comparison,
      value_card: {
        ...draft.value_card,
        business_outcome: { ...outcome, primary_cases: ['one', 'two'], target_percent: undefined },
      },
    };
    expect(
      studyResultsResponseV1(all, readout(observation(), observation(true))).results?.businessOutcome
    ).toMatchObject({
      primaryCases: 2,
      otherCases: 0,
      deltaPoints: 0,
      higher: 1,
      lower: 1,
      tied: 0,
      current: { accepted: 2, attempts: 4, rate: 0.5, meetsTarget: null, modelCostPerAcceptanceUsd: 1.5 },
      candidate: { modelCostPerAcceptanceUsd: null },
    });
  });
  it('withholds the business measure on partial or inconsistent runs, without changing saved results', () => {
    for (const mutate of [
      (r: StudyReadoutRun) => {
        r.evidence!.tasks[0].pairedOutcome!.trials = 1;
      },
      (r: StudyReadoutRun) => {
        r.evidence!.tasks[0].pairedOutcome!.passed = 3;
      },
      (r: StudyReadoutRun) => {
        r.evidence!.tasks[0].checksum = 'f'.repeat(64);
      },
      (r: StudyReadoutRun) => {
        r.verdict = 'broken';
      },
      (r: StudyReadoutRun) => {
        r.evidence!.suiteDigest = 'a'.repeat(64);
      },
      (r: StudyReadoutRun) => {
        r.evidence!.unpinned = true;
      },
    ]) {
      const candidate = observation(true);
      mutate(candidate);
      expect(
        studyResultsResponseV1(comparison, readout(observation(), candidate)).results?.businessOutcome
      ).toBeUndefined();
    }
    const stale = { ...draft, claims_matrix: { ...matrix, rows: matrix.rows.slice(0, 1) } };
    expect(studyResultsResponseV1(stale, readout(observation())).results?.businessOutcome).toBeUndefined();
    const control = {
      ...draft,
      claims_matrix: {
        ...matrix,
        rows: [
          matrix.rows[0],
          {
            ...matrix.rows[1],
            lookup: {
              metric: 'quantity',
              source: 'stock ledger',
              rule: 'count reserved quantities',
              alternative: 'count all records',
            },
          },
        ],
      },
    };
    expect(studyResultsResponseV1(control, readout(observation())).results?.businessOutcome).toBeUndefined();
  });
  it('validates work units, scope, targets, untrusted claims and input text before the card lock', () => {
    expect(validateBusinessOutcome(outcome)).toEqual(outcome);
    for (const bad of [
      { target_percent: NaN },
      { target_percent: 101 },
      { target_percent: true },
      { measure: ' ' },
      { primary_cases: ['one', 'one'] },
      { primary_cases: ['../invalid'] },
      { primary_cases: [] },
      { unit: 'unit\nspoof' },
      { decision: 'saves 10 hours' },
      { evidence_needed: 'test@private.invalid' },
      { extra: 'hidden' },
    ]) {
      expect(validateBusinessOutcome({ ...outcome, ...bad })).toBeNull();
    }
    expect(
      validateStudyCardInput({ ...draft.value_card, business_outcome: { ...outcome, primary_cases: [] } }).ok
    ).toBe(false);
  });
});

describe('versioned study results', () => {
  it('explains a human review hold without exposing findings or presenting a score', () => {
    const held = studyResultsResponseV1(study, readout({ ...run, verdict: 'incomplete', integrityReview: true }));
    expect(held).toMatchObject({ state: 'withheld', results: null });
    expect(held.summary).toContain('integrity review is pending');
    expect(held.summary).not.toContain('%');
  });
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
