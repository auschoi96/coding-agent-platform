import { describe, it, expect } from 'vitest';
import { prepareStudyTask, studyReference } from '@/lib/study-task-import';
import { serializeMetricRowForWire } from '@app/shared/metric-spec-contract';
import type { StudyMetricTemplateSpec, StudyClaimsMatrixRow } from '@app/shared/study-types';

const ref = { id: 'release', revision: 2 };
const row: StudyClaimsMatrixRow = {
  claim_id: 'C1',
  claims_covered: ['C1'],
  task_slug: 'schema',
  origin: 'from_session',
  work_type: 'fix',
  prompt_goal: 'Fix the input.',
  gating_reward_rule: 'Schema validates',
  report_only_metrics: ['coverage'],
};
const metric: StudyMetricTemplateSpec = {
  schema_version: 1,
  template_id: 'ids',
  name: 'coverage',
  source: 'tests',
  kind: 'side',
  description: 'Required checks covered',
  direction: 'higher_is_better',
  range: [0, 1],
  unit: null,
};
const study = {
  study_id: ref.id,
  revision_num: 2,
  claims_matrix: { suite_name: 'envs/prod/suites/releases.yaml', rows: [row] },
  metrics: [metric],
  value_card: null,
};

describe('Saved plan to generation draft', () => {
  it('rejects lookup cases before paying for session-based generation', () => {
    const task = {
      ...row,
      lookup: { source: 'Report v3', metric: 'scope', rule: 'Count once per day', alternative: 'Count every row' },
    };
    expect(() =>
      prepareStudyTask({ ...study, claims_matrix: { ...study.claims_matrix, rows: [task] } }, ref, 0)
    ).toThrow(/Session generation/);
  });
  const gate: StudyMetricTemplateSpec = { ...metric, name: 'schema', template_id: 'schema', kind: 'gating' };
  const collector: StudyMetricTemplateSpec = {
    ...gate,
    name: 'lint',
    template_id: 'lint',
    source: 'collector',
    provenance: 'parent-process',
    gating_threshold: 1,
  };
  const catalog = [gate, collector, metric];
  function importRow(task: StudyClaimsMatrixRow, metrics = catalog) {
    return prepareStudyTask({ ...study, metrics, claims_matrix: { ...study.claims_matrix, rows: [task] } }, ref, 0);
  }

  it('retains all gates for legacy tasks without a required metric list', () => {
    const result = importRow(row);
    expect(result.metrics.map((m) => m.name)).toEqual(['schema', 'coverage']);
    expect(result.checksToCompile).toEqual(['lint']);
  });

  it('selects only linked tests and collectors even when the free-text rule names another check', () => {
    const tests = importRow({ ...row, required_metrics: ['schema'] });
    expect(tests.metrics.map((m) => m.name)).toEqual(['schema', 'coverage']);
    expect(tests.checksToCompile).toEqual([]);
    const collectors = importRow({ ...row, required_metrics: ['lint'], report_only_metrics: [] });
    expect(collectors.metrics).toEqual([]);
    expect(collectors.checksToCompile).toEqual(['lint']);
  });

  it.each([
    { required_metrics: [] },
    { required_metrics: ['schema', 'schema'] },
    { required_metrics: ['schema', 'missing'] },
    { required_metrics: ['coverage'], report_only_metrics: [] },
    { required_metrics: ['schema'], report_only_metrics: ['missing'] },
    { required_metrics: ['schema'], report_only_metrics: ['lint'] },
    { required_metrics: ['schema'], report_only_metrics: ['schema'] },
  ])('refuses broken explicit links without falling back to all gates (#%#)', (links) => {
    expect(() => importRow({ ...row, ...links })).toThrow(/missing or invalid/);
  });

  it('prefills the selected task, exact acceptance rule and supported metrics', () => {
    const result = prepareStudyTask(study, ref, 0);
    expect(result).toMatchObject({
      suiteName: 'releases',
      workType: 'fix',
      taskSlug: 'schema',
      suiteGoal: 'Fix the input.\nAcceptance check — Schema validates',
      checksToCompile: [],
    });
    expect(result.metrics.map(serializeMetricRowForWire)).toMatchObject([
      { name: 'coverage', kind: 'side', source: 'tests' },
    ]);
  });
  it('never lowers a collector to generated tests', () => {
    const result = prepareStudyTask(
      {
        ...study,
        metrics: [
          { ...metric, source: 'collector', kind: 'gating', provenance: 'parent-process', gating_threshold: 1 },
        ],
      },
      ref,
      0
    );
    expect(result.checksToCompile).toEqual(['coverage']);
    expect(result.metrics).toEqual([]);
  });
  it('refuses stale, malformed or mismatched references and unsupported unreviewed fields', () => {
    expect(studyReference('release', '2')).toEqual(ref);
    expect(studyReference('INVALID', '2')).toBeNull();
    expect(studyReference('release', '2a')).toBeNull();
    expect(() => prepareStudyTask(study, { ...ref, revision: 1 }, 0)).toThrow(/changed/);
    expect(() => prepareStudyTask(study, { ...ref, id: 'other' }, 0)).toThrow(/changed/);
    expect(() => prepareStudyTask({ ...study, metrics: [] }, ref, 0)).toThrow(/missing/);
    expect(() =>
      prepareStudyTask(
        { ...study, claims_matrix: { ...study.claims_matrix, rows: [{ ...row, prompt_goal: 'x'.repeat(500) }] } },
        ref,
        0
      )
    ).toThrow(/500/);
  });
});
