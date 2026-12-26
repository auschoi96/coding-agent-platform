import { describe, expect, it } from 'vitest';
import { prepareStudyTask } from '@/lib/study-task-import';
import { compileRemainingDesign, compileStudyDesign, STUDY_DESIGN_GUIDE } from '@app/server/assistant/study-design';
import { computeValueCardDigest } from '@app/server/studies';
import {
  studyModeError,
  type StudyMetricTemplateSpec,
  type StudySpecRevision,
  type StudySubjectInput,
} from '@app/shared/study-types';

const subject: StudySubjectInput = { subject_ref: 'Repair weekly order exports.', example_ids: [] };
const totals = {
  name: 'correct_totals',
  description: 'Totals match the orders.',
  required: true,
  verify: 'Sum the original orders independently.',
  fail: 'Any total differs from the expected amount.',
};
const unique = {
  name: 'unique_rows',
  description: 'Each order appears once.',
  required: true,
  verify: 'Compare the exported IDs with the source IDs.',
  fail: 'An ID is missing or repeated.',
};
const sorted = {
  name: 'sorted_rows',
  description: 'Rows are in date order.',
  required: false,
  verify: 'Compare adjacent timestamps.',
  fail: 'A timestamp precedes the previous timestamp.',
};
const task = {
  slug: 'fix-totals',
  work: 'bug fix',
  goal: 'Correct the weekly export for refunds.',
  checks: [totals.name],
};
const input = {
  mode: 'current',
  harness: 'codex',
  evidence: 'The user reported incorrect refunds.',
  checks: [totals],
  tasks: [task],
};

it('requires the generated negative example to differ from the check and rejects placeholder evidence', () => {
  for (const change of [{ verify: 'TBD' }, { fail: totals.description }, { fail: totals.verify.toUpperCase() }]) {
    expect(() => compileStudyDesign({ ...input, checks: [{ ...totals, ...change }] }, subject)).toThrow(/checks\[0\]/);
  }
});

describe('compileStudyDesign', () => {
  const outcome = {
    decision: 'Can billing rely on weekly refunds?',
    unit: 'refund export',
    measure: 'Refund exports with reconciled totals',
    guardrail: 'Reversed orders must stay out of totals.',
    evidence_needed: 'Billing disputes require actual invoice and correction records.',
    primary_cases: [task.slug],
  };

  it('asks the agent to repair a missing or generic outcome on a new design while preserving legacy inputs', () => {
    expect(compileStudyDesign(input, subject).value_card.business_outcome).toBeUndefined();
    for (const business_outcome of [
      undefined,
      { ...outcome, measure: 'Task pass rate' },
      { ...outcome, measure: 'Success rate' },
    ])
      expect(() =>
        compileStudyDesign({ ...input, business_outcome }, subject, { requireBusinessOutcome: true })
      ).toThrow(/business_outcome.*yourself/);
  });

  it('keeps diagnostic checks in the benchmark and outside the business denominator', () => {
    const tasks = [task, { ...task, slug: 'reworded', goal: 'Restate the same refund export.', work: 'paraphrase' }];
    const raw = { ...input, tasks, business_outcome: outcome };
    const design = compileStudyDesign(raw, subject, { requireBusinessOutcome: true });
    expect(design.value_card.business_outcome).toEqual(outcome);
    expect(design.claims_matrix.rows).toHaveLength(2);
    for (const primary_cases of [[], ['unknown'], [task.slug, task.slug], [task.slug, 'reworded']])
      expect(() => compileStudyDesign({ ...raw, business_outcome: { ...outcome, primary_cases } }, subject)).toThrow(
        /primary_cases|primary cases/
      );
    for (const field of [
      { command: 'untrusted' },
      { unit: ' ' },
      { decision: 'Saves 5 hours.' },
      { target_percent: 101 },
    ])
      expect(() => compileStudyDesign({ ...raw, business_outcome: { ...outcome, ...field } }, subject)).toThrow();
  });

  it('keeps a no-lookup control out of the business denominator regardless of the work label', () => {
    const tasks = [
      task,
      {
        ...task,
        slug: 'other',
        work: 'purchase reconciliation',
        goal: 'Reconcile warehouse purchases against the current calendar.',
        lookup: {
          metric: totals.name,
          source: 'Closing calendar version 3',
          rule: 'Include only completed returns at the cutoff.',
          alternative: 'Include all requests.',
        },
      },
    ];
    expect(() => compileStudyDesign({ ...input, mode: 'compare', tasks, business_outcome: outcome }, subject)).toThrow(
      /primary_cases/
    );
  });

  it('preserves a reviewed target through follow-up edits without accepting a new target from the model', () => {
    const context = { previousTarget: 80, customerMessage: 'Clarify the scope.' };
    const revise = (business_outcome: unknown, customerMessage = context.customerMessage) =>
      compileStudyDesign({ ...input, business_outcome, evidence: 'Updated refund scope.' }, subject, {
        ...context,
        customerMessage,
      }).value_card.business_outcome;
    expect(revise(outcome)?.target_percent).toBe(80);
    expect(revise({ ...outcome, target_percent: 80 })?.target_percent).toBe(80);
    expect(() => revise({ ...outcome, target_percent: 92 })).toThrow(/target_percent/);
    expect(revise(outcome, 'Do not drop my target.')?.target_percent).toBe(80);
    expect(revise({ ...outcome, target_percent: 80 }, 'Remove my acceptance target.')).not.toHaveProperty(
      'target_percent'
    );
  });

  it('binds absolute targets to the current customer request and a citation, never to a proposed summary alone', () => {
    const raw = {
      ...input,
      evidence: 'Customer requested 92.5% acceptance.',
      business_outcome: { ...outcome, target_percent: 92.5 },
    };
    const customerMessage = 'Our acceptance target is 92.5%.';
    const proposal = compileStudyDesign(raw, subject, { customerMessage });
    expect(proposal.value_card.business_outcome?.target_percent).toBe(92.5);
    expect(proposal.purpose_brief.citations[0].ref).toBe(raw.evidence);
    expect(() => compileStudyDesign({ ...raw, evidence: input.evidence }, subject, { customerMessage })).toThrow(
      /target_percent/
    );
    for (const message of [
      undefined,
      'Our target is 90%.',
      'The old report showed 92.5%.',
      'Do not set a target of 92.5%.',
      'Target a 92.5% improvement.',
      'Target 92.5 percentage points.',
      'Can we target 92.5%?',
    ])
      expect(() =>
        compileStudyDesign(raw, { ...subject, subject_ref: customerMessage }, { customerMessage: message })
      ).toThrow(/target_percent/);
  });

  it('compiles the exact guide example into a Claude Code first measurement', () => {
    const example: unknown = JSON.parse(
      STUDY_DESIGN_GUIDE.slice(STUDY_DESIGN_GUIDE.indexOf('{'), STUDY_DESIGN_GUIDE.lastIndexOf('}') + 1)
    );
    const design = compileStudyDesign(example, subject);
    expect(design.arms_plan).toEqual({
      baseline_only: true,
      job_key: 'cap_harbor_regression',
      attempts: 2,
      n_concurrent: 2,
      arms: [],
    });
    expect(design.claims_matrix.rows[0].origin).toBe('uploaded');
    expect(design.value_card.claims[0].pre_registered_claim).toBe('baseline');
    expect(design.purpose_brief.execution).toEqual({
      kind: 'offline',
      verification: 'offline',
      harness: 'claude-code',
    });
  });

  it.each([1, 3, 5])('uses %i attempts throughout the draft and defers comparison setup', (attempts) => {
    const raw = { ...input, attempts, evidence: `User requested ${attempts} attempts per task.` };
    const design = compileStudyDesign(raw, subject);
    expect(design.value_card.planned_attempts).toBe(attempts);
    expect(design.arms_plan?.attempts).toBe(attempts);
    expect(design.purpose_brief).not.toHaveProperty('execution');
    const comparison = compileStudyDesign({ ...raw, mode: 'compare' }, subject);
    expect(comparison.value_card.planned_attempts).toBe(attempts);
    expect(comparison.arms_plan).toBeNull();
  });

  it.each([0, 6, 20, 21, 2.5, '3', null, true])('refuses invalid attempts %j', (attempts) => {
    expect(() => compileStudyDesign({ ...input, attempts }, subject)).toThrow(/attempts.*integer.*1 and 5/);
  });

  it.each([
    'Run 2 attempts per task.',
    'Two fresh builds per brief per setup.',
    'Plan for 2 attempts.',
    'Use 2 independent attempts for each case.',
    'Planned attempts: 2',
    'Plan: 2 attempts.',
    'Two attempts per task.',
    '5 attempts each. Updated plan: 2 attempts/task.',
  ])('explains how to repair an explicit count in %s', (evidence) => {
    expect(() => compileStudyDesign({ ...input, attempts: 5, evidence }, subject)).toThrow(
      /2 attempts.*5.*Set attempts/
    );
  });

  it('checks the plan summary without treating retry behavior, ranges, totals or task instructions as a plan', () => {
    expect(() =>
      compileStudyDesign({ ...input, attempts: 5 }, { ...subject, subject_ref: 'Test with 2 attempts per task.' })
    ).toThrow(/Set attempts/);
    const design = compileStudyDesign(
      {
        ...input,
        evidence:
          '2 cases, 10 attempts total. Login attempts: 3. Allow 1–3 attempts per task or at least 2 attempts per task.',
        tasks: [{ ...task, goal: 'Allow 2 attempts per task in the retry scheduler.' }],
      },
      subject
    );
    expect(design.arms_plan?.attempts).toBe(2);
  });

  it('records only requested capabilities with the selected harness, without changing the environment or proof', () => {
    const execution = { kind: 'sdk', target: ' Example SDK ', verification: 'clean_install' };
    const design = compileStudyDesign({ ...input, execution }, subject);
    expect(design.purpose_brief.execution).toEqual({ ...execution, target: 'Example SDK', harness: 'codex' });
    expect(design.environment).toEqual({ mode: 'default_ubuntu', allowed_cli_executables: [] });
    expect(design.claims_matrix.rows[0]).not.toHaveProperty('proof_status');
  });

  it.each([
    { kind: 'offline', verification: 'offline', harness: 'codex' },
    { kind: 'workspace', verification: 'live_workspace', verified: true },
    { kind: 'other', verification: 'offline' },
    { kind: 'tool', verification: 'verified' },
    { kind: 'sdk', verification: 'clean_install', target: '/some/path' },
    null,
  ])('refuses malformed execution requests (#%#)', (execution) => {
    expect(() => compileStudyDesign({ ...input, execution }, subject)).toThrow(/execution/);
  });

  it('grounds a repeatable draft in the intake and gates each task only on its own required checks', () => {
    const checks = [totals, sorted, unique];
    const tasks = [
      task,
      {
        ...task,
        slug: 'split-shipments',
        goal: 'Handle split shipments.',
        checks: [sorted.name, unique.name, totals.name],
      },
    ];
    const session = { ...subject, example_ids: ['example-1'] };
    const raw = { ...input, checks, tasks };
    const draft = compileStudyDesign(raw, session);
    expect(compileStudyDesign(raw, session)).toEqual(draft);
    expect(draft.purpose_brief.summary).toBe(subject.subject_ref);
    expect(draft.purpose_brief.citations).toMatchObject([{ ref: input.evidence }]);
    expect(draft.purpose_brief.pillars.map((p) => p.description)).toEqual(checks.map((c) => c.description));
    expect(draft.value_card.planned_attempts).toBe(2);
    expect(draft.value_card.claims).toEqual(
      checks.map((check, i) => ({
        claim_id: `C${i + 1}`,
        sequence_order: i + 1,
        claim_text: check.description,
        estimand: 'fixed_suite',
        pre_registered_claim: 'baseline',
        ground_truth_source: 'independent_test_suite',
        ground_truth_ref: check.verify,
        falsifier_rule: check.fail,
      }))
    );
    expect(draft.metrics).toEqual(
      checks.map((check) => ({
        schema_version: 1,
        name: check.name,
        template_id: check.name,
        description: check.description,
        kind: check.required ? 'gating' : 'side',
        direction: 'higher_is_better',
        range: [0, 1],
        unit: null,
        source: 'tests',
      }))
    );
    expect(draft.claims_matrix).toStrictEqual({
      suite_name: null,
      rows: [
        {
          claim_id: 'C1',
          task_slug: task.slug,
          origin: 'from_session',
          work_type: task.work,
          claims_covered: ['C1'],
          prompt_goal: task.goal,
          gating_reward_rule: 'correct_totals == 1',
          required_metrics: ['correct_totals'],
          report_only_metrics: [],
        },
        {
          claim_id: 'C3',
          task_slug: 'split-shipments',
          origin: 'from_session',
          work_type: task.work,
          claims_covered: ['C2', 'C3', 'C1'],
          prompt_goal: tasks[1].goal,
          gating_reward_rule: 'unique_rows == 1 && correct_totals == 1',
          required_metrics: ['unique_rows', 'correct_totals'],
          report_only_metrics: ['sorted_rows'],
        },
      ],
    });
    expect(draft.environment).toEqual({ mode: 'default_ubuntu', allowed_cli_executables: [] });
    expect(draft.arms_plan).toEqual({
      baseline_only: true,
      job_key: 'cap_harbor_codex',
      attempts: 2,
      n_concurrent: 2,
      arms: [],
    });
    expect(studyModeError(draft.value_card, draft.arms_plan!)).toBeNull();
    const saved = {
      ...study,
      ...draft,
      claims_matrix: { ...draft.claims_matrix, suite_name: 'envs/prod/suites/weekly.yaml' },
    };
    const ref = { id: saved.study_id, revision: saved.revision_num };
    expect(prepareStudyTask(saved, ref, 0).metrics.map((m) => m.name)).toEqual([totals.name]);
    expect(prepareStudyTask(saved, ref, 1).metrics.map((m) => m.name)).toEqual([totals.name, sorted.name, unique.name]);
  });

  it('leaves the comparison configuration open for review', () => {
    const design = compileStudyDesign({ ...input, mode: 'compare' }, subject);
    expect(design.arms_plan).toBeNull();
    expect(design.value_card.claims).toMatchObject([{ pre_registered_claim: 'better', estimand: 'fixed_suite' }]);
  });

  it('accepts five checks and retains distinct claim IDs for long names', () => {
    const checks = Array.from({ length: 5 }, (_, i) => ({ ...totals, name: `order_totals_match_expected_${i}` }));
    const tasks = [{ ...task, checks: checks.map((check) => check.name) }];
    const draft = compileStudyDesign({ ...input, checks, tasks }, subject);
    expect(draft.claims_matrix.rows[0].claims_covered).toEqual(['C1', 'C2', 'C3', 'C4', 'C5']);
  });

  it('refuses a current-only plan that the card lock would reject for a custom runtime', () => {
    const custom: StudySubjectInput = {
      ...subject,
      subject_kind: 'byo_agent_runtime',
      byo_runtime: { runtime_kind: 'cli_binary', agent_dir_ref: 'agent', driver_argv_json: '["/opt/agent"]' },
    };
    expect(() => compileStudyDesign(input, custom)).toThrow(/comparison/);
    expect(compileStudyDesign({ ...input, mode: 'compare' }, custom).arms_plan).toBeNull();
  });

  it('requires a summary even with attached examples', () => {
    expect(() => compileStudyDesign(input, { example_ids: ['example-1'], subject_ref: ' ' })).toThrow(/subject_ref/);
  });

  it.each([
    { mode: 'baseline' },
    { harness: 'other' },
    { evidence: ' ' },
    { arms_plan: {} },
    { suite_name: 'suites/example.yaml' },
    { checks: [] },
    { checks: Array.from({ length: 6 }, (_, i) => ({ ...totals, name: `check_${i}` })) },
    { checks: [{ ...totals, name: 'bad__name' }] },
    { checks: [{ ...totals, required: 'true' }] },
    { checks: [{ ...totals, verify: ' ' }] },
    { checks: [{ ...totals, fail: null }] },
    { checks: [{ ...totals, command: {} }] },
    { tasks: [] },
    { tasks: [{ ...task, work: '' }] },
    { tasks: [{ ...task, goal: ' ' }] },
    { tasks: [{ ...task, checks: [] }] },
    { tasks: [{ ...task, proof_status: { good: true } }] },
  ])('rejects invalid compact fields (#%#)', (change) => {
    expect(() => compileStudyDesign({ ...input, ...change }, subject)).toThrow(/Invalid study design/);
  });

  it.each([
    [{ checks: [totals, totals] }, /duplicate metric/i],
    [{ tasks: [task, task] }, /duplicate task_slug/i],
    [{ tasks: [{ ...task, slug: 'Bad slug' }] }, /task_slug/],
    [{ tasks: [{ ...task, checks: [totals.name, totals.name] }] }, /only once/],
    [{ tasks: [{ ...task, checks: [totals.name, 'unknown'] }] }, /unknown check/],
    [{ checks: [totals, sorted] }, /uncovered/],
    [{ checks: [totals, sorted], tasks: [task, { ...task, slug: 'sort', checks: [sorted.name] }] }, /required check/],
    [{ checks: [{ ...totals, description: ' ' }] }, /description/],
    [{ checks: [{ ...totals, description: 'x'.repeat(201) }] }, /checks.0.description/],
    [{ checks: [{ ...totals, description: 'Saves 5 hours.' }] }, /G2/],
    [{ checks: [{ ...totals, name: 'llm_judge' }] }, /G4/],
  ] as const)('rejects inconsistent coverage and invalid metrics (#%#)', (change, error) => {
    expect(() => compileStudyDesign({ ...input, ...change }, subject)).toThrow(error);
  });
});

const attached = { ...subject, example_ids: ['example-1'] };
const draft = compileStudyDesign(
  { ...input, checks: [totals, sorted], tasks: [{ ...task, checks: [totals.name, sorted.name] }] },
  attached
);
const lockedCard = {
  claims: draft.value_card.claims.map((claim, i) => ({ ...claim, claim_id: i ? 'Order-2' : 'Refunds' })),
};
const study: StudySpecRevision = {
  study_id: 'weekly',
  revision_num: 3,
  current_step: 4,
  status: 'card_locked',
  subject: attached,
  owner_user: 'owner',
  assistant_session_id: null,
  purpose_brief: draft.purpose_brief,
  value_card: lockedCard,
  value_card_digest: computeValueCardDigest(lockedCard),
  card_locked_at: '2026-01-01T00:00:00Z',
  card_locked_by: 'owner',
  metrics: null,
  claims_matrix: null,
  environment: null,
  arms_plan: null,
  study_lock_digest: null,
  study_locked_at: null,
  study_locked_by: null,
  created_at: '2026-01-01T00:00:00Z',
};
const explicitTask = { ...task, claims: ['Order-2', 'Refunds'] };

describe('compileRemainingDesign', () => {
  it('keeps a reviewed summary as context across both intake routes without requesting replay', () => {
    const subject = { ...attached, example_source: 'summary' as const };
    const initial = compileStudyDesign(input, subject);
    const partial = compileRemainingDesign([explicitTask], draft.metrics.slice(0, 1), { ...study, subject });
    expect(initial.claims_matrix.rows[0].origin).toBe('uploaded');
    expect(partial.rows[0].origin).toBe('uploaded');
    expect(subject.example_ids).toEqual(['example-1']);
  });
  it('maps explicit locked IDs independently of check order and leaves the revision untouched', () => {
    const before = structuredClone(study);
    const rows = [
      { ...task, claims: ['Refunds'] },
      { ...explicitTask, slug: 'sort-refunds', checks: [sorted.name, totals.name] },
    ];
    const matrix = compileRemainingDesign(rows, draft.metrics, study);
    expect(matrix.suite_name).toBeNull();
    expect(matrix.rows).toStrictEqual([
      {
        task_slug: task.slug,
        origin: 'from_session',
        work_type: task.work,
        prompt_goal: task.goal,
        claim_id: 'Refunds',
        claims_covered: ['Refunds'],
        gating_reward_rule: 'correct_totals == 1',
        required_metrics: ['correct_totals'],
        report_only_metrics: [],
      },
      {
        task_slug: 'sort-refunds',
        origin: 'from_session',
        work_type: task.work,
        prompt_goal: task.goal,
        claim_id: 'Order-2',
        claims_covered: ['Order-2', 'Refunds'],
        gating_reward_rule: 'correct_totals == 1',
        required_metrics: ['correct_totals'],
        report_only_metrics: ['sorted_rows'],
      },
    ]);
    expect(study).toEqual(before);
  });

  it('uses validated collector thresholds and the supplied catalog for a study without examples', () => {
    const collector: StudyMetricTemplateSpec = {
      ...draft.metrics[0],
      name: '1_error_count',
      template_id: 'errors',
      description: 'Count validation errors.',
      source: 'collector',
      direction: 'lower_is_better',
      provenance: 'parent-process',
      gating_threshold: 0,
      command: { argv: ['ruff', 'check', '.'] },
      parse: { mode: 'regex_count', pattern: 'error', on_parse_error: 'fail_closed' },
    };
    const tasks = [{ ...explicitTask, checks: [collector.name, totals.name] }];
    const matrix = compileRemainingDesign(tasks, [collector, draft.metrics[0]], { ...study, subject });
    expect(matrix.rows[0]).toMatchObject({
      origin: 'uploaded',
      gating_reward_rule: '1_error_count <= 0 && correct_totals == 1',
      required_metrics: ['1_error_count', 'correct_totals'],
    });
  });

  it.each([
    [{ status: 'draft' as const }],
    [{ status: 'study_locked' as const }],
    [{ value_card: null }],
    [{ value_card: { claims: [] } }],
    [{ value_card: { claims: [{ ...lockedCard.claims[0], claim_id: '' }] } }],
    [{ value_card: { claims: [lockedCard.claims[0], lockedCard.claims[0]] } }],
  ])('requires an editable study with locked claims (#%#)', (change) => {
    expect(() => compileRemainingDesign([explicitTask], draft.metrics, { ...study, ...change })).toThrow(
      /locked Value Card/
    );
  });

  it.each([
    [[], /Invalid study tasks/],
    [[task], /claims/],
    [[{ ...explicitTask, proof_status: { good: true } }], /Invalid study tasks/],
    [[{ ...explicitTask, claims: [] }], /claims/],
    [[{ ...explicitTask, claims: ['Refunds'] }], /uncovered/],
    [[{ ...explicitTask, claims: [...explicitTask.claims, 'C1'] }], /unknown claim/],
    [[{ ...explicitTask, claims: [...explicitTask.claims, 'Refunds'] }], /only once/],
    [[{ ...explicitTask, checks: [totals.name, 'unknown'] }], /unknown check/],
    [[{ ...explicitTask, checks: [totals.name, totals.name] }], /only once/],
    [[explicitTask, { ...explicitTask, slug: 'sort', checks: [sorted.name] }], /gating metric/],
    [[explicitTask, explicitTask], /duplicate task_slug/i],
  ] as const)('rejects missing, ambiguous or unrecognized task mappings (#%#)', (tasks, error) => {
    expect(() => compileRemainingDesign(tasks, draft.metrics, study)).toThrow(error);
  });
});

describe.each(['new', 'remaining'])('task generation limits for %s designs', (mode) => {
  function compile(overrides: Partial<typeof task>) {
    if (mode === 'new') {
      return compileStudyDesign({ ...input, tasks: [{ ...task, ...overrides }] }, attached).claims_matrix;
    }
    return compileRemainingDesign([{ ...explicitTask, ...overrides }], draft.metrics, study);
  }

  const goal = 'x'.repeat(500 - '\nAcceptance check — correct_totals == 1'.length);
  it('imports at the exact work and combined prompt limits once a suite is selected', () => {
    const work = 'A-1_' + 'b'.repeat(60);
    const matrix = compile({ work, goal });
    const seed = prepareStudyTask(
      { ...study, metrics: draft.metrics, claims_matrix: { ...matrix, suite_name: 'envs/prod/suites/weekly.yaml' } },
      { id: study.study_id, revision: 3 },
      0
    );
    expect(seed.workType).toBe(work);
    expect(seed.suiteGoal).toHaveLength(500);
  });

  it('rejects overflow from the acceptance label and rule', () => {
    expect(() => compile({ goal: goal + 'x' })).toThrow(/500/);
  });

  it.each(['fix.data', '-start', 'a'.repeat(65)])('rejects incompatible work type %s', (work) => {
    expect(() => compile({ work })).toThrow(/work type/);
  });
});
