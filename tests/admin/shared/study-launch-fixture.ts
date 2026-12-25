import type { StudyCalibrationReceipt, StudySpecRevision } from '@app/shared/study-types';
export const CARD_DIGEST = 'a'.repeat(64);
export const LOCK_DIGEST = 'b'.repeat(64);
export const SUITE_DIGEST = 'c'.repeat(64);
export const DRIFT_DIGEST = 'd'.repeat(64);
export const VALID_CLAUDE_MODEL = 'anthropic/demo_cat.cap_gateway.claude-sonnet-4-5';
export const VALID_CODEX_MODEL = 'openai/demo_cat.cap_gateway.gpt-5-codex';
export function makeCalibratedStudy(overrides: Partial<StudySpecRevision> = {}): StudySpecRevision {
  return {
    study_id: 'step9-study-1',
    revision_num: 5,
    status: 'calibrated',
    current_step: 9,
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
      summary: 'Evaluate skill impact on SQL migration tasks.',
      citations: [{ source: 'benchmark_examples', ref: 'ex-1' }],
      pillars: [{ id: 'P1', title: 'Correctness', description: 'Deterministic verifier pass rate.' }],
      out_of_scope: ['Live prod'],
    },
    value_card: {
      claims: [
        {
          claim_id: 'C1',
          claim_text: 'Skill improves deterministic pass rate.',
          estimand: 'fixed_suite',
          pre_registered_claim: 'better',
          ground_truth_source: 'independent_test_suite',
          ground_truth_ref: 'pytest tests/',
          falsifier_rule: 'Worse verdict on locked suite',
          sequence_order: 1,
        },
      ],
      non_productivity_caveat: 'Measures workspace suite pass rate only.',
      planned_attempts: 5,
    },
    value_card_digest: CARD_DIGEST,
    card_locked_by: 'admin@example.com',
    card_locked_at: '2026-12-12T00:05:00Z',
    metrics: [],
    claims_matrix: { suite_name: 'envs/prod/suites/sql-migration.yaml', rows: [] },
    environment: { mode: 'default_ubuntu', allowed_cli_executables: [] },
    arms_plan: {
      job_key: 'cap_harbor_regression',
      attempts: 5,
      n_concurrent: 3,
      current_model: VALID_CLAUDE_MODEL,
      arms: [
        { name: 'current' },
        {
          name: 'candidate-skill',
          agent: 'claude-code',
          skills: 'sql-migration',
          model: VALID_CLAUDE_MODEL,
        },
      ],
    },
    study_lock_digest: LOCK_DIGEST,
    study_locked_by: 'admin@example.com',
    study_locked_at: '2026-12-12T00:10:00Z',
    ...overrides,
  };
}

export function makeReceipt(overrides: Partial<StudyCalibrationReceipt> = {}): StudyCalibrationReceipt {
  return {
    calibration_id: 'cal-001',
    study_id: 'step9-study-1',
    value_card_digest: CARD_DIGEST,
    study_lock_digest: LOCK_DIGEST,
    suite_digest: SUITE_DIGEST,
    known_answer_job_run_id: 9001,
    known_answer_reference_pass: 1,
    known_answer_nop_pass: 0,
    known_answer_fp_upper_bound: 0.05,
    gate_cal_run_id: 'job-9002',
    aa_verdict: 'no_detectable_change',
    known_bad_verdict: 'worse',
    known_good_verdict: null,
    overall_trust_status: 'pass',
    recorded_by: 'admin@example.com',
    recorded_at: '2026-12-12T01:00:00Z',
    ...overrides,
  };
}
