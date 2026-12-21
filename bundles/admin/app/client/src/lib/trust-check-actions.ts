// Client-side study-bound broker helpers for Step 8 Trust Check launches (next12).
//
// Builds strict, study-bound requests for the existing App Actions Broker endpoints:
// - Layer A: `launch_known_answer` (`cap_known_answer`, $0.00 model spend)
// - Layer B: `launch_eval_run` with `calibration_mode: true` and `study_run_kind: 'calibration'`
//   (`aa-null` byte-identical to `current` + `known-bad`, strictly zero study candidate arms)
//
// Both actions ALWAYS go through the two-step prepare -> human review -> confirm contract
// (`prepareAppAction` -> `confirmAppAction`) and carry the sealed study's `study_id`,
// `study_revision`, `value_card_digest`, and `study_lock_digest`.

import { confirmAppAction, prepareAppAction } from '@/lib/actions';
import { isStudyStatusSealed, stageByoStudyConfig } from '@/lib/studies';
import {
  ALLOWED_EVAL_JOB_KEYS,
  MAX_EVAL_ATTEMPTS,
  MAX_EVAL_CONCURRENT,
  type ConfirmActionResponse,
  type EvalArmSpec,
  type EvalJobKey,
  type LaunchEvalRunInput,
  type LaunchKnownAnswerInput,
  type PrepareActionResponse,
} from '../../../shared/action-types';
import { matchesStudioEffort, studioEffortError } from '../../../shared/studio-arm-pins';
import { BYO_COMBINED_SLUG_RE, STUDY_ID_RE, type StudySpecRevision } from '../../../shared/study-types';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const KNOWN_ANSWER_CHECK_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const CALIBRATION_WORKERS = 4;

export const PLAN_ONLY_INSTRUCTIONS =
  'Planning only. Explain the intended approach. Do not create or change any files. Do not perform the implementation. Do not access external tools or data.';
export const REPEATABILITY_NOTICE =
  'Repeatability only. The known-bad arm repeats the current setup without a degraded control. Sensitivity to regressions remains unverified.';

// The staging API overwrites files and caps <study_id>-<bundle_slug> at 64 characters.
// Reserve at least 12 random hex digits for a fresh file on every review, including retries.
const MIN_CONTROL_SLUG_LENGTH = 12;

export function calibrationControl(study: StudySpecRevision) {
  if (study.arms_plan?.job_key !== 'cap_harbor_regression') return 'repeatability';
  return study.study_id.length + 1 + MIN_CONTROL_SLUG_LENGTH > 64 ? 'long-study-id' : 'plan-only';
}

export interface StudyTrustLaunchContext {
  studyId: string;
  studyRevision: number;
  valueCardDigest: string;
  studyLockDigest: string;
  lockedSuite: string;
  lockedJobKey: EvalJobKey | null;
  defaultAttempts: number;
  defaultConcurrency: number;
  currentModel: string | null;
  reasoningEffort?: 'high';
}

export type StudyTrustLaunchReadiness = { ok: true; context: StudyTrustLaunchContext } | { ok: false; reason: string };

export interface KnownAnswerLaunchOptions {
  checkId?: string;
  suiteDigest?: string;
  dryRun?: boolean;
  reason?: string;
}

export interface CalibrationLaunchOptions {
  attempts?: number;
  nConcurrent?: number;
  knownBadVariant?: string;
  knownBadModel?: string;
  knownBadSkills?: string;
  knownBadMcpServers?: string;
  knownBadSubagentsDir?: string;
  knownBadInstructionsFile?: string;
  includeKnownGoodHint?: boolean;
  knownGoodVariant?: string;
  knownGoodModel?: string;
  knownGoodSkills?: string;
  studySuiteDigest?: string;
  reason?: string;
}

export function isValidSha256Hex(raw: string | null | undefined): boolean {
  return typeof raw === 'string' && SHA256_HEX_RE.test(raw.trim().toLowerCase());
}

function isAllowedEvalJobKey(raw: unknown): raw is EvalJobKey {
  return typeof raw === 'string' && (ALLOWED_EVAL_JOB_KEYS as readonly string[]).includes(raw);
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

/**
 * Resolves whether a study satisfies the client-side preconditions for study-bound Step 8 launches.
 * When this returns `{ ok: false }`, callers MUST omit the launch handler so TrustCheckPanel stays
 * in H4's disabled "Not connected in this release" state (never an enabled no-op).
 */
export function resolveStudyTrustLaunchContext(study: StudySpecRevision): StudyTrustLaunchReadiness {
  if (!isStudyStatusSealed(study.status)) {
    return {
      ok: false,
      reason: `Study '${study.study_id}' is not sealed (status: ${study.status}). Seal Step 7 Study Lock first.`,
    };
  }
  if (!Number.isInteger(study.revision_num) || study.revision_num < 1) {
    return { ok: false, reason: 'Study revision_num must be a positive integer.' };
  }
  if (!isValidSha256Hex(study.value_card_digest) || !isValidSha256Hex(study.study_lock_digest)) {
    return {
      ok: false,
      reason: 'Study is missing sealed 64-hex value_card_digest or study_lock_digest.',
    };
  }
  const lockedSuite = study.claims_matrix?.suite_name?.trim() ?? '';
  if (!lockedSuite) {
    return {
      ok: false,
      reason: 'Study has no locked claims_matrix.suite_name.',
    };
  }

  const rawJobKey = study.arms_plan?.job_key;
  const lockedJobKey = isAllowedEvalJobKey(rawJobKey) ? rawJobKey : null;
  const defaultAttempts = clampInt(study.arms_plan?.attempts, 3, 1, MAX_EVAL_ATTEMPTS);
  // Calibration has its own review. Keep an explicitly serial plan serial by default.
  const defaultConcurrency = study.arms_plan?.n_concurrent === 1 ? 1 : CALIBRATION_WORKERS;
  const currentModel = study.arms_plan?.current_model?.trim() || null;
  const effortError = study.arms_plan && studioEffortError(study.arms_plan);
  if (effortError) return { ok: false, reason: effortError };

  return {
    ok: true,
    context: {
      studyId: study.study_id.trim(),
      studyRevision: study.revision_num,
      valueCardDigest: study.value_card_digest!.trim().toLowerCase(),
      studyLockDigest: study.study_lock_digest!.trim().toLowerCase(),
      lockedSuite,
      lockedJobKey,
      defaultAttempts,
      defaultConcurrency,
      currentModel,
      ...(study.arms_plan?.reasoning_effort ? { reasoningEffort: study.arms_plan.reasoning_effort } : {}),
    },
  };
}

export function canLaunchStudyKnownAnswer(study: StudySpecRevision, canEdit: boolean): boolean {
  return canEdit && resolveStudyTrustLaunchContext(study).ok;
}

export function canLaunchStudyCalibration(study: StudySpecRevision, canEdit: boolean): boolean {
  if (!canEdit) return false;
  const readiness = resolveStudyTrustLaunchContext(study);
  return readiness.ok && readiness.context.lockedJobKey !== null;
}

export async function stagePlanOnlyControl(studyId: string, catalog?: string): Promise<string> {
  const bundleSlug = crypto
    .randomUUID()
    .replaceAll('-', '')
    .slice(0, Math.max(0, 63 - studyId.length));
  const combinedSlug = `${studyId}-${bundleSlug}`;
  if (
    !STUDY_ID_RE.test(studyId) ||
    bundleSlug.length < MIN_CONTROL_SLUG_LENGTH ||
    !BYO_COMBINED_SLUG_RE.test(combinedSlug)
  ) {
    throw new Error('Cannot stage a unique planning-only control for this study ID.');
  }
  const result = await stageByoStudyConfig(studyId, {
    bundle_slug: bundleSlug,
    files: [{ relPath: 'instructions/CLAUDE.md', content: PLAN_ONLY_INSTRUCTIONS }],
  });
  const staged = result?.staged;
  const path = staged?.instructions_file;
  const stagedCatalog = path?.match(/^\/Volumes\/([A-Za-z0-9_]+)\//)?.[1];
  if (
    staged?.study_id !== studyId ||
    staged.bundle_slug !== bundleSlug ||
    staged.combined_slug !== combinedSlug ||
    !stagedCatalog ||
    (catalog && stagedCatalog !== catalog) ||
    path !== `/Volumes/${stagedCatalog}/cap_evals/study_config/instructions/${combinedSlug}/CLAUDE.md`
  ) {
    throw new Error(
      'Could not verify the staged planning-only instructions for this study. Calibration was not prepared.'
    );
  }
  return path;
}

/**
 * Builds the exact study-bound `launch_known_answer` request accepted by `broker.ts`.
 */
export function buildKnownAnswerPrepareRequest(
  study: StudySpecRevision,
  options: KnownAnswerLaunchOptions = {}
): { action_name: 'launch_known_answer'; params: LaunchKnownAnswerInput } {
  const readiness = resolveStudyTrustLaunchContext(study);
  if (!readiness.ok) {
    throw new Error(readiness.reason);
  }
  const ctx = readiness.context;

  const checkId = options.checkId?.trim();
  if (checkId && !KNOWN_ANSWER_CHECK_ID_RE.test(checkId)) {
    throw new Error(`Invalid check_id "${checkId}": must match lowercase slug pattern.`);
  }

  const suiteDigest = options.suiteDigest?.trim().toLowerCase();
  if (suiteDigest && !SHA256_HEX_RE.test(suiteDigest)) {
    throw new Error('Invalid suite_digest: must be 64 lowercase hex characters.');
  }

  const reason =
    options.reason?.trim() || `Step 8 Layer A known-answer check for study ${ctx.studyId} rev ${ctx.studyRevision}`;

  return {
    action_name: 'launch_known_answer',
    params: {
      job_key: 'cap_known_answer',
      suite: ctx.lockedSuite,
      study_id: ctx.studyId,
      study_revision: ctx.studyRevision,
      value_card_digest: ctx.valueCardDigest,
      study_lock_digest: ctx.studyLockDigest,
      ...(checkId ? { check_id: checkId } : {}),
      ...(suiteDigest ? { suite_digest: suiteDigest } : {}),
      ...(options.dryRun ? { dry_run: true } : {}),
      reason,
    },
  };
}

/**
 * Builds the exact study-bound, non-circular Step 8 `calibration_mode: true` request accepted by `broker.ts`.
 * `aa-null` ALWAYS carries zero setup overrides so it stays byte-identical to `current`, and zero study
 * candidate arms are ever included.
 */
export function buildCalibrationPrepareRequest(
  study: StudySpecRevision,
  options: CalibrationLaunchOptions = {}
): { action_name: 'launch_eval_run'; params: LaunchEvalRunInput } {
  const readiness = resolveStudyTrustLaunchContext(study);
  if (!readiness.ok) {
    throw new Error(readiness.reason);
  }
  const ctx = readiness.context;
  if (!ctx.lockedJobKey) {
    throw new Error(`Study '${ctx.studyId}' has no locked Step 7 arms_plan.job_key for calibration.`);
  }

  const suiteDigest = options.studySuiteDigest?.trim().toLowerCase();
  if (suiteDigest && !SHA256_HEX_RE.test(suiteDigest)) {
    throw new Error('Invalid study_suite_digest: must be 64 lowercase hex characters.');
  }

  const instructionsFile = options.knownBadInstructionsFile?.trim();
  if (calibrationControl(study) === 'plan-only' && !instructionsFile) {
    throw new Error('Stage the planning-only Claude instructions before preparing calibration.');
  }
  if (ctx.lockedJobKey !== 'cap_harbor_regression' && instructionsFile) {
    throw new Error('Only Claude calibration supports instructions_file.');
  }
  const knownBadArm: EvalArmSpec = {
    name: 'known-bad',
    variant: options.knownBadVariant?.trim() || 'cal:known-bad',
    ...(options.knownBadModel?.trim() ? { model: options.knownBadModel.trim() } : {}),
    ...(options.knownBadSkills?.trim() ? { skills: options.knownBadSkills.trim() } : {}),
    ...(options.knownBadMcpServers?.trim() ? { mcp_servers: options.knownBadMcpServers.trim() } : {}),
    ...(options.knownBadSubagentsDir?.trim() ? { subagents_dir: options.knownBadSubagentsDir.trim() } : {}),
    ...(instructionsFile ? { instructions_file: instructionsFile } : {}),
  };

  const arms: EvalArmSpec[] = [{ name: 'aa-null', variant: 'cal:aa-null' }, knownBadArm];

  if (options.includeKnownGoodHint) {
    arms.push({
      name: 'known-good-oracle-hint',
      variant: options.knownGoodVariant?.trim() || 'cal:known-good-oracle-hint',
      ...(options.knownGoodModel?.trim() ? { model: options.knownGoodModel.trim() } : {}),
      ...(options.knownGoodSkills?.trim() ? { skills: options.knownGoodSkills.trim() } : {}),
    });
  }

  const attempts = clampInt(options.attempts, ctx.defaultAttempts, 1, MAX_EVAL_ATTEMPTS);
  const nConcurrent = clampInt(options.nConcurrent, ctx.defaultConcurrency, 1, MAX_EVAL_CONCURRENT);
  const reason =
    options.reason?.trim() ||
    `Step 8 Layer B single-window calibration for study ${ctx.studyId} rev ${ctx.studyRevision}`;

  return {
    action_name: 'launch_eval_run',
    params: {
      job_key: ctx.lockedJobKey,
      suite: ctx.lockedSuite,
      arms,
      attempts,
      n_concurrent: nConcurrent,
      ...(ctx.currentModel ? { model: ctx.currentModel } : {}),
      ...(ctx.reasoningEffort ? { reasoning_effort: ctx.reasoningEffort } : {}),
      ...(study.arms_plan?.shipped_components === 'none' ? { shipped_components: 'none' } : {}),
      calibration_mode: true,
      study_id: ctx.studyId,
      study_revision: ctx.studyRevision,
      value_card_digest: ctx.valueCardDigest,
      study_lock_digest: ctx.studyLockDigest,
      study_run_kind: 'calibration',
      ...(suiteDigest ? { study_suite_digest: suiteDigest } : {}),
      reason,
    },
  };
}

export function prepareKnownAnswerForStudy(
  study: StudySpecRevision,
  options: KnownAnswerLaunchOptions = {},
  guided = false
): Promise<PrepareActionResponse> {
  return prepareAppAction({
    ...buildKnownAnswerPrepareRequest(study, options),
    ...(guided ? { studio_once: true } : {}),
  });
}

export async function prepareCalibrationForStudy(
  study: StudySpecRevision,
  options: CalibrationLaunchOptions = {},
  guided = false
): Promise<PrepareActionResponse> {
  const request = buildCalibrationPrepareRequest(study, options);
  const effort = study.arms_plan?.reasoning_effort;
  const prepared = await prepareAppAction({
    ...request,
    ...(guided ? { studio_once: true } : {}),
  });
  if (prepared.card?.n_concurrent !== request.params.n_concurrent) {
    throw new Error('The number of workers changed. Review the consistency check again.');
  }
  if (
    (effort && prepared.card.job_key !== 'cap_harbor_codex') ||
    !matchesStudioEffort(prepared.card.params_summary, effort)
  )
    throw new Error('The reasoning effort changed. Review the consistency check again.');
  return prepared;
}

export function confirmStudyTrustAction(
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
