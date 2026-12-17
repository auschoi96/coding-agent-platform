import { describe, expect, it } from 'vitest';
import { compileStudyDesign } from '@app/server/assistant/study-design';
import { getStudyTemplateAsset, STUDY_TEMPLATE_IDS } from '@app/server/assistant/study-templates';
import { validateArmsPlan, validateStudySubject } from '@app/server/studies';
import { assessStudioReadiness } from '@app/shared/studio-readiness';
import { findProductivityClaimViolations } from '@app/shared/study-types';

function example(id: string) {
  expect(STUDY_TEMPLATE_IDS).toContain(id);
  const asset = getStudyTemplateAsset(id)!;
  expect(asset.id).toBe(id);
  const { design, ...subject } = asset.body;
  const intake = validateStudySubject(subject);
  expect(subject).toEqual(intake);
  expect(intake).toMatchObject({ example_ids: [], subject_kind: 'workflow' });
  const draft = compileStudyDesign(design, intake);
  expect(findProductivityClaimViolations(JSON.stringify(draft))).toEqual([]);
  expect(design).toMatchObject({ attempts: draft.value_card.planned_attempts, evidence: /^Synthetic / });
  expect(draft.claims_matrix.suite_name).toBeNull();
  return { draft, readiness: assessStudioReadiness(draft), summary: asset.summary };
}

describe('Studio workflow templates', () => {
  it('requires the complete handoff including changed settings and a replay', () => {
    const { draft, readiness, summary } = example('customer_handoff_v1');
    expect(readiness).toMatchObject({
      canPrepare: true,
      execution: { kind: 'offline', verification: 'offline' },
      attempts: 3,
      setups: 1,
    });
    expect(draft.claims_matrix.rows).toMatchObject([
      { required_metrics: ['incomplete_rows', 'daily_totals', 'settings_applied', 'replay_safe'] },
    ]);
    expect(draft.value_card.claims[1].ground_truth_ref).toContain('equal-value orders');
    expect(summary).toContain('offline proxy');
  });

  it('compares complete deliveries with a common gate and leaves setup and direct comparison opt-in', () => {
    const { draft, readiness, summary } = example('sdk_factory_comparison_v1');
    expect(draft.arms_plan).toBeNull();
    expect(readiness).toMatchObject({
      canPrepare: false,
      execution: { kind: 'factory', verification: 'clean_install' },
    });
    const rows = draft.claims_matrix.rows;
    expect(rows.map((row) => row.work_type)).toEqual(['migration', 'repair', 'rollout', 'ops']);
    for (const row of rows) expect(row.required_metrics).toContain('clean_delivery');
    expect(summary).toContain('Suppress component attribution');
    const pair = JSON.parse(summary.slice(summary.indexOf('{'), summary.lastIndexOf('}') + 1)) as Record<
      string,
      unknown
    >;
    const plan = validateArmsPlan({
      job_key: 'cap_harbor_regression',
      attempts: draft.value_card.planned_attempts,
      arms: [{ name: 'guided' }, { name: 'factory' }],
      ...pair,
    });
    expect(plan.report_pair).toEqual({ reference: 'guided', candidate: 'factory' });
  });

  it('measures only the current setup and keeps input mutation out of the reward', () => {
    const { draft, readiness } = example('first_measurement_v1');
    expect(readiness).toMatchObject({
      canPrepare: true,
      execution: { kind: 'offline', verification: 'offline' },
      trials: 5,
    });
    expect(draft.arms_plan).toMatchObject({ baseline_only: true, arms: [], attempts: 5 });
    expect(draft.value_card.claims.every((claim) => claim.pre_registered_claim === 'baseline')).toBe(true);
    expect(draft.claims_matrix.rows).toMatchObject([
      { gating_reward_rule: 'covered_minutes == 1', report_only_metrics: ['input_preserved'] },
    ]);
  });
});
