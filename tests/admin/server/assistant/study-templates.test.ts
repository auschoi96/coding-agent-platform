import { describe, expect, it } from 'vitest';
import { compileStudyDesign } from '@app/server/assistant/study-design';
import { getStudyTemplateAsset, STUDY_TEMPLATE_IDS } from '@app/server/assistant/study-templates';
import { validateArmsPlan, validateStudySubject } from '@app/server/studies';
import { assessStudioReadiness, offlineBlocker, studioSetupError } from '@app/shared/studio-readiness';
import { findProductivityClaimViolations } from '@app/shared/study-types';
import { benchmarkPatterns, benchmarkPrompt } from '@app/shared/benchmark-patterns';
import { benchmarkReference, needsSeparateReaders, studioInstructions } from '@app/server/assistant/studio-skills';
import { reviewStudyQuality } from '@app/shared/study-quality';

function example(id: string) {
  expect(STUDY_TEMPLATE_IDS).toContain(id);
  const asset = getStudyTemplateAsset(id)!;
  expect(asset.id).toBe(id);
  const { design, ...subject } = asset.body;
  const intake = validateStudySubject(subject);
  expect(subject).toEqual(intake);
  expect(intake).toMatchObject({ example_ids: [], subject_kind: 'workflow' });
  const draft = compileStudyDesign(design, intake, { requireBusinessOutcome: true });
  const business = draft.value_card.business_outcome!;
  for (const field of [
    business.decision,
    business.unit,
    business.measure,
    business.guardrail,
    business.evidence_needed,
  ])
    expect(field.trim()).not.toBe('');
  expect(draft.value_card.business_outcome).not.toHaveProperty('target_percent');
  expect(findProductivityClaimViolations(JSON.stringify(draft))).toEqual([]);
  expect(design).toMatchObject({ attempts: draft.value_card.planned_attempts, evidence: /^Synthetic / });
  expect(draft.claims_matrix.suite_name).toBeNull();
  return { draft, readiness: assessStudioReadiness(draft), summary: asset.summary };
}

describe('Studio workflow templates', () => {
  it('distinguishes a single-task teaching example from the runnable first-measurement design', () => {
    const rehearsal = example('first_measurement_v1');
    expect(reviewStudyQuality(rehearsal.draft).notes.join(' ')).toContain('cannot produce');
    const { draft, readiness } = example('first_measurement_v2');
    expect(readiness).toMatchObject({ canPrepare: true, taskCount: 7, setups: 1 });
    expect(reviewStudyQuality(draft)).toMatchObject({ distinctBriefs: 7, notes: [] });
    expect(draft.value_card.claims.every((c) => c.pre_registered_claim === 'baseline')).toBe(true);
  });
  it('keeps a business question check independent of the number and a data comparison blocked until verified', () => {
    const { draft, readiness } = example('business_answers_v1');
    expect(readiness.canPrepare).toBe(true);
    expect(draft.arms_plan?.baseline_only).toBe(true);
    expect(draft.value_card.claims[1].falsifier_rule).toContain('agree on the number');
    expect(reviewStudyQuality(draft)).toMatchObject({
      cases: 7,
      distinctBriefs: 7,
      notes: [],
      requiredCoverage: [
        { metric: 'usable_balance', cases: 7 },
        { metric: 'correct_basis', cases: 7 },
      ],
    });
    const data = example('portfolio_exposure_v1');
    expect(data.readiness.canPrepare).toBe(false);
    expect(data.draft.arms_plan).toBeNull();
    expect(data.draft.value_card.claims[0].claim_text).toContain('half a cent');
    expect(data.draft.value_card.business_outcome?.primary_cases).toEqual(['many-to-one', 'close-held-out']);
    expect(reviewStudyQuality(data.draft).notes.join(' ')).toContain('reader isolation');
    expect(studioInstructions('Score business questions with an answer key')).toContain('withdrawn-close');
    expect(studioInstructions('Compare original and modeled portfolio data')).toContain('portfolio_exposure_v1');
    expect(studioInstructions('Repair an index in Python')).not.toContain('withdrawn-close');
  });

  it('keeps repetitions visible without changing an approved benchmark or counting repetitions as new briefs', () => {
    const { draft } = example('business_answers_v1');
    const rows = draft.claims_matrix.rows;
    rows[1].prompt_goal = rows[0].prompt_goal.toUpperCase() + ' ';
    for (const row of rows) row.required_metrics = ['usable_balance'];
    const original = JSON.stringify(draft);
    const check = reviewStudyQuality(draft);
    expect(check.distinctBriefs).toBe(6);
    expect(check.notes.join(' ')).toContain(rows[1].task_slug);
    expect(check.notes.join(' ')).toContain('correct_basis');
    expect(JSON.stringify(draft)).toBe(original);
  });
  it('keeps both readers on the same tools and allows review before registering an isolated pair', () => {
    const { draft, readiness } = example('data_comparison_v1');
    expect(draft.arms_plan).toBeNull();
    expect(readiness).toMatchObject({
      canPrepare: false,
      setups: null,
      trials: null,
      execution: { kind: 'data', verification: 'live_workspace' },
    });
    expect(readiness.suggestedPlan).toBeUndefined();
    expect(readiness.nextAction).toContain('independent answers private');
    expect(offlineBlocker(draft)).toMatch(/separate data readers/);
    expect(
      studioSetupError(draft, { job_key: 'cap_harbor_codex', attempts: 3, arms: [{ name: 'only-one-tool' }] })
    ).toMatch(/Design only/);
    const prompt = studioInstructions(
      'Does modeling our portfolio data improve answers with Unity Ontology on both sides?'
    );
    expect(prompt).toContain('split-orders');
    expect(prompt).not.toContain('month-end-dispatch');
    const sample = getStudyTemplateAsset('data_comparison_v1')!.body;
    expect(needsSeparateReaders(String(sample.subject_ref))).toBe(true);
    expect(needsSeparateReaders('Does modeling our portfolio data improve business answers?')).toBe(true);
    for (const request of [
      'Compare the modeled and original catalogs with the same Genie and Unity Ontology tools.',
      'Compare the modeled vs. original catalogs with identical Genie and Unity Ontology tools.',
      'Compare current data to the modelled tables with Genie.',
      'Are both the original and modeled portfolio data useful?',
      'Compare the raw data against the modelled data. Which gives better answers?',
      'Compare two restricted readers with the same tools.',
    ]) {
      expect(needsSeparateReaders(request)).toBe(true);
      expect(studioInstructions(request)).toContain('split-orders');
      expect(studioInstructions(request)).not.toContain('month-end-dispatch');
    }
    expect(needsSeparateReaders('Check a report built over modeled data.')).toBe(false);
    for (const request of [
      'How well does my current agent query modeled data and report missing rows?',
      'Compare my current agent and a new agent on modeled data.',
      'Does my original report use the same modeled catalog?',
      'How well does my current agent query modeled data? Compare its answers.',
    ]) {
      expect(needsSeparateReaders(request)).toBe(false);
      expect(studioInstructions(request)).not.toContain('split-orders');
    }
    expect(needsSeparateReaders('Compare access to Unity Ontology with an offline control.')).toBe(false);
    for (const change of [{ mode: 'current' }, { execution: { kind: 'data', verification: 'offline' } }]) {
      expect(() =>
        compileStudyDesign({ ...(sample.design as object), ...change }, validateStudySubject(sample))
      ).toThrow(/matched data/);
    }
  });
  it.each(benchmarkPatterns)(
    'compiles $id into a reviewable local pilot with independent acceptance checks',
    (pattern) => {
      const { draft, readiness } = example(pattern.id);
      expect(readiness).toMatchObject({
        canPrepare: true,
        taskCount: 3,
        setups: 1,
        execution: { verification: 'offline' },
      });
      expect(draft.arms_plan).toMatchObject({ baseline_only: true, arms: [] });
      expect(draft.purpose_brief.summary).toContain(pattern.metric);
      expect(draft.claims_matrix.rows.map((r) => r.prompt_goal)).toEqual(
        pattern.cases.map((c) => pattern.contract + ' ' + c)
      );
      expect(draft.claims_matrix.rows[2].task_slug).toMatch(/held-out$/);
      for (const row of draft.claims_matrix.rows) {
        expect(row.required_metrics).toEqual(pattern.checks.map((c) => c.name));
        expect(row.proof_status).toBeFalsy();
        expect(row.prompt_goal).not.toMatch(/the same (?:report|policy|fields|rules|ledger|output)/i);
      }
      for (const [i, check] of pattern.checks.entries()) {
        expect(draft.value_card.claims[i]).toMatchObject({
          ground_truth_ref: check.verify,
          falsifier_rule: check.fail,
          pre_registered_claim: 'baseline',
        });
      }
      const context = benchmarkReference(benchmarkPrompt(pattern));
      expect(context).toContain(pattern.method);
      expect(context).toContain(pattern.checks[0].verify);
      expect(context).toContain(pattern.limit);
      expect(context).not.toContain('https://');
    }
  );

  it('keeps customer edits, multiple references and unrelated names out of example selection', () => {
    const [a, b] = benchmarkPatterns;
    expect(new Set(STUDY_TEMPLATE_IDS).size).toBe(STUDY_TEMPLATE_IDS.length);
    expect(getStudyTemplateAsset('not_a_real_pattern')).toBeNull();
    expect(benchmarkReference(a.title)).toBe('');
    expect(benchmarkReference(benchmarkPrompt(a) + benchmarkPrompt(b))).toBe('');
    expect(benchmarkReference(benchmarkPrompt(a) + ' Customer-specific case.')).toBe('');
    expect(benchmarkReference(benchmarkPrompt(a, true))).toBe('');
    expect(benchmarkPrompt(a, true)).toContain(a.method);
    expect(benchmarkPrompt(a, true)).not.toContain(a.question);
    expect(studioInstructions('How accurate is my KPI?')).toContain('an average cannot hide');
    expect(studioInstructions('', true)).toContain('record identities and multiplicity');
  });

  it('requires the complete handoff including changed settings and a replay', () => {
    const { draft, readiness, summary } = example('customer_handoff_v1');
    expect(readiness).toMatchObject({
      canPrepare: true,
      execution: { kind: 'offline', verification: 'offline' },
      attempts: 2,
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
      trials: 2,
    });
    expect(draft.arms_plan).toMatchObject({ baseline_only: true, arms: [], attempts: 2 });
    expect(draft.value_card.claims.every((claim) => claim.pre_registered_claim === 'baseline')).toBe(true);
    expect(draft.claims_matrix.rows).toMatchObject([
      { gating_reward_rule: 'covered_minutes == 1', report_only_metrics: ['input_preserved'] },
    ]);
  });
});
