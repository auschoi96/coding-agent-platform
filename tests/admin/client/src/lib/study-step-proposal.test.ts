import { describe, expect, it } from 'vitest';
import {
  computeStudyProposalDiff,
  formatProposalDiffValue,
  getNextUnansweredInterviewQuestion,
  getStepEditorCapability,
  isLosslessStudioStepEditor,
  isStepDraftDirty,
  validateProposalAgainstOpenDraft,
  type StudyEditorDrafts,
} from '@/lib/study-step-proposal';
import type { StudySpecRevision, StudyStepProposal } from '@app/shared/study-types';

function makeStudy(overrides: Partial<StudySpecRevision> = {}): StudySpecRevision {
  return {
    study_id: 'study-alpha',
    revision_num: 1,
    status: 'draft',
    current_step: 2,
    owner_user: 'admin@example.com',
    assistant_session_id: null,
    created_at: '2026-12-12T00:00:00Z',
    subject: {
      example_ids: ['ex-1'],
      subject_kind: 'skill',
      subject_ref: 'skills/sql-migration/v1',
      redaction_checked: true,
    },
    purpose_brief: {
      summary: 'Old summary',
      citations: [{ source: 'benchmark_examples', ref: 'ex-1' }],
      pillars: [{ id: 'P1', title: 'Correctness', description: 'Pass rate' }],
      out_of_scope: ['Live prod', 'Legacy scripts'],
    },
    value_card: {
      claims: [
        {
          claim_id: 'C1',
          claim_text: 'Improves SQL migration pass rate',
          estimand: 'fixed_suite',
          pre_registered_claim: 'better',
          ground_truth_source: 'independent_test_suite',
          ground_truth_ref: 'pytest tests/',
          falsifier_rule: 'Pass rate drops',
          sequence_order: 1,
        },
      ],
      non_productivity_caveat: 'Pass rate only.',
      planned_attempts: 5,
    },
    value_card_digest: null,
    card_locked_by: null,
    card_locked_at: null,
    metrics: [],
    claims_matrix: { suite_name: '', rows: [] },
    environment: { mode: 'default_ubuntu', allowed_cli_executables: [] },
    arms_plan: {
      job_key: 'cap_harbor_regression',
      attempts: 5,
      n_concurrent: 2,
      arms: [{ name: 'current' }, { name: 'candidate' }],
      mde_note: 'MDE 15pp',
    },
    study_lock_digest: null,
    study_locked_by: null,
    study_locked_at: null,
    ...overrides,
  };
}

function makeStep2Proposal(overrides: Partial<Extract<StudyStepProposal, { step: 2 }>> = {}): StudyStepProposal {
  return {
    proposalKind: 'study_step_proposal',
    studyId: 'study-alpha',
    expectedRevision: 1,
    persisted: false,
    step: 2,
    field: 'purpose_brief',
    before: {
      summary: 'Old summary',
      citations: [{ source: 'benchmark_examples', ref: 'ex-1' }],
      pillars: [{ id: 'P1', title: 'Correctness', description: 'Pass rate' }],
      out_of_scope: ['Live prod', 'Legacy scripts'],
    },
    payload: {
      summary: 'Updated summary',
      citations: [
        { source: 'benchmark_examples', ref: 'ex-1' },
        { source: 'doc', ref: 'docs/sql.md' },
      ],
      pillars: [{ id: 'P1', title: 'Correctness', description: 'Pass rate' }],
      out_of_scope: ['Live prod'],
    },
    guardrailsChecked: ['no_productivity_claim'],
    ...overrides,
  };
}

describe('study-step-proposal helpers', () => {
  it('computes field-level diff including added, changed, and removed entries', () => {
    const diff = computeStudyProposalDiff(makeStep2Proposal());
    expect(diff).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'purpose_brief.summary',
          kind: 'changed',
          before: 'Old summary',
          after: 'Updated summary',
        }),
        expect.objectContaining({
          path: 'purpose_brief.citations[1]',
          kind: 'added',
          before: undefined,
        }),
        expect.objectContaining({
          path: 'purpose_brief.out_of_scope[1]',
          kind: 'removed',
          before: 'Legacy scripts',
          after: undefined,
        }),
      ])
    );
  });

  it('reports removed object keys explicitly', () => {
    const proposal: StudyStepProposal = {
      proposalKind: 'study_step_proposal',
      studyId: 'study-alpha',
      expectedRevision: 1,
      persisted: false,
      step: 6,
      field: 'environment',
      before: {
        mode: 'custom_image',
        image_slug: 'sql-custom',
        allowed_cli_executables: ['git'],
      },
      payload: {
        mode: 'default_ubuntu',
        allowed_cli_executables: [],
      },
      guardrailsChecked: ['pin_runtime'],
    };

    const diff = computeStudyProposalDiff(proposal);
    expect(diff).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'environment.image_slug', kind: 'removed', before: 'sql-custom' }),
        expect.objectContaining({ path: 'environment.allowed_cli_executables[0]', kind: 'removed', before: 'git' }),
        expect.objectContaining({
          path: 'environment.mode',
          kind: 'changed',
          before: 'custom_image',
          after: 'default_ubuntu',
        }),
      ])
    );
  });

  it('classifies all studio step editors (Steps 2, 3, 4, 5, 6, 7) as lossless', () => {
    for (const step of [2, 3, 4, 5, 6, 7] as const) {
      expect(isLosslessStudioStepEditor(step)).toBe(true);
      expect(getStepEditorCapability(step).readOnlyReason).toBeUndefined();
    }
  });

  it('refuses unauthorized caller, missing study, wrong study, stale revision, locked step, no-op, and dirty draft', () => {
    const study = makeStudy();
    const proposal = makeStep2Proposal();

    expect(
      validateProposalAgainstOpenDraft({ proposal, activeStudy: study, isDirty: false, canEdit: false })
    ).toMatchObject({ ok: false, kind: 'unauthorized' });

    expect(
      validateProposalAgainstOpenDraft({ proposal, activeStudy: null, isDirty: false, canEdit: true })
    ).toMatchObject({ ok: false, kind: 'no_open_study' });

    expect(
      validateProposalAgainstOpenDraft({
        proposal: makeStep2Proposal({ studyId: 'study-other' }),
        activeStudy: study,
        isDirty: false,
        canEdit: true,
      })
    ).toMatchObject({ ok: false, kind: 'wrong_study' });

    expect(
      validateProposalAgainstOpenDraft({
        proposal: makeStep2Proposal({ expectedRevision: 99 }),
        activeStudy: study,
        isDirty: false,
        canEdit: true,
      })
    ).toMatchObject({ ok: false, kind: 'stale_revision' });

    const step3Proposal: StudyStepProposal = {
      proposalKind: 'study_step_proposal',
      studyId: 'study-alpha',
      expectedRevision: 1,
      persisted: false,
      step: 3,
      field: 'value_card',
      before: study.value_card,
      payload: { ...study.value_card!, planned_attempts: 8 },
      guardrailsChecked: [],
    };
    expect(
      validateProposalAgainstOpenDraft({
        proposal: step3Proposal,
        activeStudy: makeStudy({ status: 'card_locked' }),
        isDirty: false,
        canEdit: true,
      })
    ).toMatchObject({ ok: false, kind: 'locked_step' });

    expect(
      validateProposalAgainstOpenDraft({
        proposal: makeStep2Proposal({ payload: study.purpose_brief! }),
        activeStudy: study,
        isDirty: false,
        canEdit: true,
      })
    ).toMatchObject({ ok: false, kind: 'no_op' });

    expect(
      validateProposalAgainstOpenDraft({ proposal, activeStudy: study, isDirty: true, canEdit: true })
    ).toMatchObject({ ok: false, kind: 'dirty_draft' });

    expect(
      validateProposalAgainstOpenDraft({ proposal, activeStudy: study, isDirty: false, canEdit: true })
    ).toMatchObject({ ok: true, mode: 'editable' });
  });

  it('stages Step 7 proposals into the lossless editable Arms Plan editor on a clean draft', () => {
    const study = makeStudy();
    const step7Proposal: StudyStepProposal = {
      proposalKind: 'study_step_proposal',
      studyId: 'study-alpha',
      expectedRevision: 1,
      persisted: false,
      step: 7,
      field: 'arms_plan',
      before: study.arms_plan,
      payload: {
        job_key: 'cap_harbor_regression',
        attempts: 10,
        n_concurrent: 4,
        arms: [{ name: 'current' }, { name: 'candidate', skills: 'sql-v2' }],
      },
      guardrailsChecked: ['include_current_baseline'],
    };

    const result = validateProposalAgainstOpenDraft({
      proposal: step7Proposal,
      activeStudy: study,
      isDirty: false,
      canEdit: true,
    });
    expect(result).toMatchObject({ ok: true, mode: 'editable' });
  });

  it('detects dirty drafts accurately per step', () => {
    const study = makeStudy();
    const base: StudyEditorDrafts = {
      purposeBrief: study.purpose_brief!,
      valueCard: study.value_card!,
      metrics: study.metrics!,
      claimsMatrix: study.claims_matrix!,
      environment: study.environment!,
      armsPlan: study.arms_plan!,
    };
    expect(isStepDraftDirty(2, study, base, base)).toBe(false);
    expect(
      isStepDraftDirty(2, study, { ...base, purposeBrief: { ...base.purposeBrief, summary: 'Edited locally' } }, base)
    ).toBe(true);
    expect(
      isStepDraftDirty(
        6,
        study,
        { ...base, environment: { ...base.environment, allowed_cli_executables: ['rg'] } },
        base
      )
    ).toBe(true);
  });

  it('walks one unresolved interview question at a time across the B2 checklist', () => {
    expect(getNextUnansweredInterviewQuestion(null).topic).toBe('subject');

    const unredacted = makeStudy({
      current_step: 1,
      subject: { example_ids: ['ex-1'], subject_kind: 'skill', subject_ref: 's', redaction_checked: false },
    });
    expect(getNextUnansweredInterviewQuestion(unredacted).topic).toBe('data_sensitivity');

    const noBrief = makeStudy({ purpose_brief: null });
    expect(getNextUnansweredInterviewQuestion(noBrief).topic).toBe('decision');

    const noOutOfScope = makeStudy({
      purpose_brief: {
        summary: 'Decide rollout',
        citations: [],
        pillars: [{ id: 'P1', title: 'T', description: 'D' }],
        out_of_scope: [],
      },
    });
    // Optional exclusions should never trap a saved brief at Step 2.
    expect(getNextUnansweredInterviewQuestion(noOutOfScope)).toMatchObject({ step: 3, topic: 'counterexamples' });

    const noCard = makeStudy({ value_card: null });
    expect(getNextUnansweredInterviewQuestion(noCard).topic).toBe('counterexamples');

    const locked = { value_card_digest: 'a'.repeat(64), status: 'card_locked' as const };
    const noMetrics = makeStudy({ ...locked, metrics: [] });
    expect(getNextUnansweredInterviewQuestion(noMetrics).topic).toBe('metrics');

    const noMatrix = makeStudy({
      ...locked,
      metrics: [
        {
          schema_version: 1,
          template_id: 'pass',
          name: 'Pass',
          description: 'Pass',
          kind: 'gating',
          direction: 'higher_is_better',
          range: [0, 1],
          unit: null,
          source: 'tests',
        },
      ],
      claims_matrix: { suite_name: '', rows: [] },
    });
    expect(getNextUnansweredInterviewQuestion(noMatrix).topic).toBe('tasks_and_holdouts');

    const complete = makeStudy({
      ...locked,
      metrics: noMatrix.metrics,
      claims_matrix: {
        suite_name: 's1',
        rows: [
          {
            claim_id: 'C1',
            task_slug: 't1',
            origin: 'from_session',
            work_type: 'sql',
            claims_covered: ['C1'],
            prompt_goal: 'g',
            gating_reward_rule: 'r',
            report_only_metrics: [],
          },
        ],
      },
    });
    expect(getNextUnansweredInterviewQuestion(complete).topic).toBe('complete');

    for (const study of [null, unredacted, noBrief, noOutOfScope, noCard, noMetrics, noMatrix, complete]) {
      const { question } = getNextUnansweredInterviewQuestion(study);
      expect(question).toMatch(/^[^?]{1,90}\?$/);
    }
  });

  it('keeps human review on the saved step and never requests a candidate for a first measurement', () => {
    const draft = makeStudy({ current_step: 3 });
    const next = getNextUnansweredInterviewQuestion(draft);
    expect(next.step).toBe(3);
    expect(next.question).toContain('lock');
    const baseline = makeStudy({
      current_step: 7,
      value_card: {
        ...draft.value_card!,
        claims: draft.value_card!.claims.map((c) => ({ ...c, pre_registered_claim: 'baseline' })),
      },
      arms_plan: null,
    });
    expect(getNextUnansweredInterviewQuestion(baseline)).toMatchObject({ step: 7, topic: 'attempts_and_spend' });
    expect(getNextUnansweredInterviewQuestion({ ...baseline, current_step: 8, status: 'study_locked' }).step).toBe(8);
  });

  it('formats diff values cleanly for undefined, null, primitives, and objects', () => {
    expect(formatProposalDiffValue(undefined)).toBe('(removed)');
    expect(formatProposalDiffValue(null)).toBe('(empty)');
    expect(formatProposalDiffValue('abc')).toBe('"abc"');
    expect(formatProposalDiffValue(42)).toBe('42');
    expect(formatProposalDiffValue({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  });
});
