import { describe, it, expect } from 'vitest';
import { prepareStudyTask, studyReference } from './study-task-import';
import { serializeMetricRowForWire } from '../../../shared/metric-spec-contract';
import type { StudyMetricTemplateSpec, StudyClaimsMatrixRow } from '../../../shared/study-types';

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
