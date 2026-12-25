import { confirmAppAction, prepareAppAction } from '@/lib/actions';
import { stageByoStudyConfig } from '@/lib/studies';
import type { ConfirmActionResponse, PrepareActionResponse } from '../../../shared/action-types';
import { matchesStudioEffort } from '../../../shared/studio-arm-pins';
import { BYO_COMBINED_SLUG_RE, STUDY_ID_RE, type StudySpecRevision } from '../../../shared/study-types';
import {
  buildCalibrationPrepareRequest,
  buildKnownAnswerPrepareRequest,
  MIN_CONTROL_SLUG_LENGTH,
  PLAN_ONLY_INSTRUCTIONS,
  type CalibrationLaunchOptions,
  type KnownAnswerLaunchOptions,
} from '../../../shared/trust-check-actions';
export * from '../../../shared/trust-check-actions';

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
