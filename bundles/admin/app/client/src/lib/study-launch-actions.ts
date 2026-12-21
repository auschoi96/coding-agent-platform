// Pure Step 9 study-bound measurement launch precondition checks and broker request builders.
//
// Targets senior agy Head 1's study-bound broker (`launch_eval_run` with `study_run_kind: 'measurement'`),
// which re-verifies locked study digests, locked arms/attempts/suite, and a passing/warning Step 8
// calibration receipt at BOTH prepare and confirm.

import { confirmAppAction, prepareAppAction } from '@/lib/actions';
import {
  isStudyStatusLaunchable,
  validateCanonicalSuitePathClient,
  validateGatewayModelFqnClient,
} from '@/lib/studies';
import { evaluateStep9Gate, selectLatestMatchingCalibrationReceipt } from '@/lib/trust-check';
import { matchesStudioEffort, studioEffortError } from '../../../shared/studio-arm-pins';
import type {
  ConfirmActionResponse,
  EvalArmSpec,
  EvalJobKey,
  LaunchEvalRunInput,
  PrepareActionResponse,
  StudyLaunchBinding,
} from '../../../shared/action-types';
import {
  projectStudyArmsPlanToBrokerArms,
  studyModeError,
  type StudyCalibrationReceipt,
  type StudySpecRevision,
} from '../../../shared/study-types';

const HEX64_RE = /^[0-9a-f]{64}$/i;

export interface ResolvedStep9LaunchContext {
  studyId: string;
  studyRevision: number;
  valueCardDigest: string;
  studyLockDigest: string;
  studySuiteDigest: string;
  calibrationId: string;
  withWarning: boolean;
  suite: string;
  jobKey: EvalJobKey;
  attempts: number;
  nConcurrent: number;
  currentModel?: string;
  reasoningEffort?: 'high';
  shippedComponents?: 'none';
  candidateArms: EvalArmSpec[];
}

export type Step9LaunchContextResult =
  | { ok: true; context: ResolvedStep9LaunchContext }
  | { ok: false; reason: string; needsCalibration: boolean };

export type PreparedStudyBindingResult = { ok: true; binding: StudyLaunchBinding } | { ok: false; error: string };

/**
 * Evaluates all client-side preconditions for Step 9 study-bound measurement launch.
 * Never returns ok: true when archived/unsealed, read-only, invalid suite path or model FQN,
 * missing a locked measurement plan, or missing a passing/warning Step 8 calibration receipt
 * matching study_id + both sealed digests.
 */
export function resolveStep9LaunchContext(
  study: StudySpecRevision,
  calibrations: ReadonlyArray<StudyCalibrationReceipt>,
  canEdit: boolean,
  catalog?: string
): Step9LaunchContextResult {
  if (!canEdit) {
    return {
      ok: false,
      reason: 'Only workspace approvers can prepare and launch study measurement runs.',
      needsCalibration: false,
    };
  }
  if (study.status === 'archived') {
    return {
      ok: false,
      reason: 'Archived studies cannot launch Step 9 measurement runs.',
      needsCalibration: false,
    };
  }
  if (!isStudyStatusLaunchable(study.status)) {
    return {
      ok: false,
      reason: 'Seal the Study Lock in Step 7 before launching Step 9 measurement arms.',
      needsCalibration: false,
    };
  }
  const valueCardDigest = (study.value_card_digest ?? '').trim().toLowerCase();
  const studyLockDigest = (study.study_lock_digest ?? '').trim().toLowerCase();
  if (!HEX64_RE.test(valueCardDigest) || !HEX64_RE.test(studyLockDigest)) {
    return {
      ok: false,
      reason: 'Study is missing sealed value_card_digest or study_lock_digest.',
      needsCalibration: false,
    };
  }

  const suite = study.claims_matrix?.suite_name ?? '';
  const suiteErr = validateCanonicalSuitePathClient(suite);
  if (suiteErr) {
    return {
      ok: false,
      reason: suiteErr,
      needsCalibration: false,
    };
  }

  const armsPlan = study.arms_plan;
  if (!armsPlan || (armsPlan.job_key !== 'cap_harbor_regression' && armsPlan.job_key !== 'cap_harbor_codex')) {
    return {
      ok: false,
      reason: 'Locked Step 7 arms_plan must specify cap_harbor_regression or cap_harbor_codex.',
      needsCalibration: false,
    };
  }
  if (!Number.isInteger(armsPlan.attempts) || armsPlan.attempts < 1) {
    return {
      ok: false,
      reason: 'Locked Step 7 arms_plan must specify at least 1 attempt per task.',
      needsCalibration: false,
    };
  }

  const effortError = studioEffortError(armsPlan);
  if (effortError) return { ok: false, reason: effortError, needsCalibration: false };
  const currentModel =
    typeof armsPlan.current_model === 'string' && armsPlan.current_model.trim()
      ? armsPlan.current_model.trim()
      : undefined;
  if (currentModel) {
    const modelErr = validateGatewayModelFqnClient(currentModel, {
      jobKey: armsPlan.job_key,
      catalog,
      fieldLabel: 'arms_plan.current_model',
    });
    if (modelErr) {
      return {
        ok: false,
        reason: modelErr,
        needsCalibration: false,
      };
    }
  }

  // Use the single shared projection so every allowlisted broker arm key (including
  // command_pip_find_links) matches server/actions/broker.ts and server/studies.ts.
  const candidateArms = projectStudyArmsPlanToBrokerArms(armsPlan).filter((a) => a.name.trim().length > 0);
  const modeError = studyModeError(study.value_card, armsPlan);
  if (modeError) return { ok: false, reason: modeError, needsCalibration: false };
  if (candidateArms.length === 0 && !armsPlan.baseline_only) {
    return {
      ok: false,
      reason: 'Locked Step 7 arms_plan must include at least one candidate arm besides current.',
      needsCalibration: false,
    };
  }
  for (let i = 0; i < candidateArms.length; i += 1) {
    const arm = candidateArms[i];
    if (arm.model !== undefined) {
      const armModelErr = validateGatewayModelFqnClient(arm.model, {
        jobKey: armsPlan.job_key,
        catalog,
        fieldLabel: `arms[${i}].model`,
      });
      if (armModelErr) {
        return {
          ok: false,
          reason: armModelErr,
          needsCalibration: false,
        };
      }
    }
  }

  // Filter strictly on receipt.study_id + both sealed digests BEFORE picking the newest receipt
  // (mirrors server/actions/broker.ts:2033-2040).
  const latestReceipt = selectLatestMatchingCalibrationReceipt(study, calibrations);
  const gate = evaluateStep9Gate(study, latestReceipt);
  if (!gate.allowed || !latestReceipt) {
    return {
      ok: false,
      reason: gate.message,
      needsCalibration: true,
    };
  }

  const studySuiteDigest = (latestReceipt.suite_digest ?? '').trim().toLowerCase();
  if (!HEX64_RE.test(studySuiteDigest)) {
    return {
      ok: false,
      reason: 'Latest Step 8 calibration receipt is missing a valid 64-hex suite_digest.',
      needsCalibration: true,
    };
  }

  const rawConcurrent = armsPlan.n_concurrent;
  const nConcurrent =
    typeof rawConcurrent === 'number' && Number.isInteger(rawConcurrent) && rawConcurrent >= 1 ? rawConcurrent : 2;

  return {
    ok: true,
    context: {
      studyId: study.study_id,
      studyRevision: study.revision_num,
      valueCardDigest,
      studyLockDigest,
      studySuiteDigest,
      calibrationId: latestReceipt.calibration_id,
      withWarning: gate.withWarning,
      suite,
      jobKey: armsPlan.job_key,
      attempts: armsPlan.attempts,
      nConcurrent,
      ...(currentModel ? { currentModel } : {}),
      ...(armsPlan.reasoning_effort ? { reasoningEffort: armsPlan.reasoning_effort } : {}),
      ...(armsPlan.shipped_components === 'none' ? { shippedComponents: 'none' } : {}),
      candidateArms,
    },
  };
}

/**
 * Fails closed whenever the broker's prepared confirmation card omits `study_binding`,
 * sets a non-measurement run kind, or disagrees with any locked study identity field.
 */
export function validatePreparedStudyBinding(
  prepared: PrepareActionResponse,
  expected: ResolvedStep9LaunchContext
): PreparedStudyBindingResult {
  const binding = prepared?.card?.study_binding;
  if (!binding || typeof binding !== 'object') {
    return {
      ok: false,
      error: 'Prepared launch card is missing required study_binding provenance; Confirm refused.',
    };
  }
  if (binding.study_run_kind !== 'measurement') {
    return {
      ok: false,
      error: `Prepared launch card study_run_kind is ${JSON.stringify(binding.study_run_kind)} (expected "measurement"); Confirm refused.`,
    };
  }
  if (binding.study_id !== expected.studyId) {
    return {
      ok: false,
      error: `Prepared launch card is bound to study ${JSON.stringify(binding.study_id)}, not ${JSON.stringify(expected.studyId)}; Confirm refused.`,
    };
  }
  if (binding.study_revision !== expected.studyRevision) {
    return {
      ok: false,
      error: `Prepared launch card is bound to revision ${binding.study_revision}, not ${expected.studyRevision}; Confirm refused.`,
    };
  }
  if ((binding.value_card_digest ?? '').trim().toLowerCase() !== expected.valueCardDigest) {
    return {
      ok: false,
      error: 'Prepared launch card value_card_digest does not match the active sealed study; Confirm refused.',
    };
  }
  if ((binding.study_lock_digest ?? '').trim().toLowerCase() !== expected.studyLockDigest) {
    return {
      ok: false,
      error: 'Prepared launch card study_lock_digest does not match the active sealed study; Confirm refused.',
    };
  }
  if ((binding.study_suite_digest ?? '').trim().toLowerCase() !== expected.studySuiteDigest) {
    return {
      ok: false,
      error: 'Prepared launch card study_suite_digest does not match the calibrated suite digest; Confirm refused.',
    };
  }
  if (
    (expected.reasoningEffort && prepared.card.job_key !== 'cap_harbor_codex') ||
    !matchesStudioEffort(prepared.card.params_summary, expected.reasoningEffort)
  )
    return {
      ok: false,
      error: 'The prepared reasoning effort differs from the sealed study. Review the launch again.',
    };
  return { ok: true, binding };
}

/**
 * Builds the exact study-bound LaunchEvalRunInput for Step 9 measurement runs (`study_run_kind: 'measurement'`).
 * Never sets `calibration_mode: true`.
 */
export function buildStep9MeasurementRequest(ctx: ResolvedStep9LaunchContext): LaunchEvalRunInput {
  return {
    job_key: ctx.jobKey,
    suite: ctx.suite,
    attempts: ctx.attempts,
    n_concurrent: ctx.nConcurrent,
    arms: ctx.candidateArms,
    ...(ctx.currentModel ? { model: ctx.currentModel } : {}),
    ...(ctx.reasoningEffort ? { reasoning_effort: ctx.reasoningEffort } : {}),
    ...(ctx.shippedComponents === 'none' ? { shipped_components: 'none' } : {}),
    study_id: ctx.studyId,
    study_revision: ctx.studyRevision,
    value_card_digest: ctx.valueCardDigest,
    study_lock_digest: ctx.studyLockDigest,
    study_suite_digest: ctx.studySuiteDigest,
    study_run_kind: 'measurement',
    reason: `Step 9 measurement launch for study ${ctx.studyId} rev ${ctx.studyRevision}`,
  };
}

export function prepareStep9Measurement(
  ctx: ResolvedStep9LaunchContext,
  guided = false
): Promise<PrepareActionResponse> {
  return prepareAppAction({
    action_name: 'launch_eval_run',
    ...(guided ? { studio_once: true } : {}),
    params: buildStep9MeasurementRequest(ctx),
  });
}

export function confirmStep9Measurement(
  confirmToken: string,
  acknowledgeUnknownCost = false,
  guided = false
): Promise<ConfirmActionResponse> {
  return confirmAppAction({
    confirm_token: confirmToken,
    ...(guided ? { studio_once: true } : {}),
    ...(acknowledgeUnknownCost ? { acknowledge_unknown_cost: true } : {}),
  });
}
