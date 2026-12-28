import { it, expect } from 'vitest';
import { makeCalibratedStudy, makeReceipt, SUITE_DIGEST } from '../shared/study-launch-fixture';
import { launchPreview } from '@app/server/terminal-launch';
import { CONTROLLED_QUERY_NOTICE, readerPlan, RESTRICTED_SANDBOX_NOTICE } from '@app/shared/studio-readers';
import { protectedMatrix } from './protected-reader-fixture';

it('discloses temporary reader and grader access only for protected checks', () => {
  const study = makeCalibratedStudy();
  expect(launchPreview(study, [], 'demo_cat', 'known_answer', undefined)).not.toHaveProperty('caution');
  study.claims_matrix = protectedMatrix('envs/prod/suites/orders.yaml', 'orders');
  const preview = launchPreview(study, [], 'demo_cat', 'known_answer', undefined);
  const synthetic = launchPreview(study, [], 'demo_cat', 'known_answer', undefined, true);
  expect(synthetic.request).toEqual(preview.request);
  expect(synthetic.caution).toMatch(/synthetic data.*known object names.*definitions.*answer key/);
  expect(preview.caution).not.toMatch(/synthetic/);
  expect(preview).toMatchObject({
    caution: expect.stringMatching(/both readers and the protected grader.*removes the added access/) as string,
    request: { action_name: 'launch_known_answer', studio_once: true },
  });
});

it('previews a descriptive pilot only against a matching model-free receipt', () => {
  const study = makeCalibratedStudy();
  study.claims_matrix = { ...study.claims_matrix!, measurement_mode: 'pilot', sealed_suite_digest: SUITE_DIGEST };
  study.value_card!.planned_attempts = 2;
  study.arms_plan!.attempts = 2;
  const proof = makeReceipt({
    calibration_id: 'pilot-9001',
    known_answer_job_run_id: 9001,
    gate_cal_run_id: null,
    aa_verdict: null,
    known_bad_verdict: null,
    known_good_verdict: null,
    overall_trust_status: 'warn',
  });
  const preview = launchPreview(study, [proof], 'demo_cat', 'measurement', undefined);
  expect(preview).toMatchObject({
    pilot: true,
    knownAnswerRun: '9001',
    request: { studio_once: true, params: { attempts: 2 } },
  });
  expect(preview).not.toHaveProperty('calibrationRun');
  expect(launchPreview(study, [], 'demo_cat', 'known_answer', undefined)).toMatchObject({ pilot: true });
  expect(() => launchPreview(study, [], 'demo_cat', 'calibration', undefined)).toThrow();
  for (const wrong of [
    makeReceipt(),
    { ...proof, known_answer_nop_pass: 1 },
    { ...proof, aa_verdict: 'same' },
    { ...proof, known_answer_fp_upper_bound: null },
  ]) {
    expect(() => launchPreview(study, [wrong], 'demo_cat', 'measurement', undefined)).toThrow();
  }
  delete study.claims_matrix.measurement_mode;
  expect(() => launchPreview(study, [proof], 'demo_cat', 'measurement', undefined)).toThrow();
});

it('ends both restricted launch previews with exactly one disclosure without changing the requests', () => {
  const study = makeCalibratedStudy();
  study.claims_matrix = protectedMatrix('envs/prod/suites/orders.yaml', 'C1');
  study.value_card!.planned_attempts = 2;
  study.purpose_brief!.execution = { kind: 'data', verification: 'live_workspace', harness: 'claude-code' };
  study.arms_plan = readerPlan(study, 'b'.repeat(64), 'anthropic/demo_cat.cap_gateway.coding_default');
  const proof = makeReceipt({
    calibration_id: 'pilot-9001',
    known_answer_job_run_id: 9001,
    gate_cal_run_id: null,
    aa_verdict: null,
    known_bad_verdict: null,
    known_good_verdict: null,
    overall_trust_status: 'warn',
  });
  for (const kind of ['known_answer', 'measurement']) {
    const preview = launchPreview(study, [proof], 'demo_cat', kind, undefined, undefined, true);
    const ordinary = launchPreview(study, [proof], 'demo_cat', kind, undefined);
    expect(preview.caution).toBe(ordinary.caution + ' ' + RESTRICTED_SANDBOX_NOTICE);
    expect(preview.caution?.split(RESTRICTED_SANDBOX_NOTICE)).toHaveLength(2);
    expect(preview.request).toEqual(ordinary.request);
    expect(() => launchPreview(study, [proof], 'demo_cat', kind, undefined, true, true)).toThrow();
    expect(() => launchPreview(study, [proof], 'demo_cat', kind, undefined, undefined, true, true)).toThrow();
  }
  study.purpose_brief!.execution.harness = 'codex';
  study.arms_plan = readerPlan(study, 'c'.repeat(64), 'openai/demo_cat.cap_gateway.coding_astra');
  for (const kind of ['known_answer', 'measurement']) {
    const preview = launchPreview(study, [proof], 'demo_cat', kind, undefined, undefined, true, true);
    const ordinary = launchPreview(study, [proof], 'demo_cat', kind, undefined);
    expect(preview.caution).toBe(ordinary.caution + ' ' + CONTROLLED_QUERY_NOTICE);
    expect(preview.request).toEqual(ordinary.request);
    expect(() => launchPreview(study, [proof], 'demo_cat', kind, undefined, undefined, undefined, true)).toThrow();
    expect(() => launchPreview(study, [proof], 'demo_cat', kind, undefined, true, true, true)).toThrow();
  }
  delete study.arms_plan.reasoning_effort;
  expect(() => launchPreview(study, [], 'demo_cat', 'known_answer', undefined, undefined, true, true)).toThrow();
});

it('terminal previews share web checks, preserve the setup and cannot confirm anything', () => {
  const study = makeCalibratedStudy();
  const before = JSON.stringify(study);
  const planned = launchPreview(study, [makeReceipt()], 'demo_cat', 'measurement', undefined);
  expect(planned.request).toMatchObject({
    action_name: 'launch_eval_run',
    studio_once: true,
    params: {
      study_run_kind: 'measurement',
      study_suite_digest: SUITE_DIGEST,
      attempts: study.arms_plan?.attempts,
      n_concurrent: study.arms_plan?.n_concurrent,
      arms: [{ name: 'candidate-skill' }],
    },
  });
  expect(planned).not.toHaveProperty('confirm_token');
  expect(launchPreview(study, [], 'demo_cat', 'calibration', '4')).toMatchObject({
    control: { files: [{ relPath: 'instructions/CLAUDE.md' }] },
    request: {
      studio_once: true,
      params: {
        n_concurrent: 4,
        arms: [
          { name: 'aa-null' },
          { name: 'known-bad', instructions_file: expect.stringMatching(/^\/Volumes\/demo_cat\//) as string },
        ],
      },
    },
  });
  expect(launchPreview(study, [], 'demo_cat', 'known_answer', undefined).request).toMatchObject({
    action_name: 'launch_known_answer',
    studio_once: true,
  });
  expect(() => launchPreview(study, [], 'demo_cat', 'measurement', undefined)).toThrow();
  expect(() => launchPreview(study, [makeReceipt()], 'demo_cat', 'measurement', '2')).toThrow();
  expect(() => launchPreview({ ...study, status: 'archived' }, [], 'demo_cat', 'calibration', undefined)).toThrow();
  expect(JSON.stringify(study)).toBe(before);
});
