import { randomUUID } from 'node:crypto';
import type { StudyCalibrationReceipt, StudySpecRevision } from '../shared/study-types';
import { isStudyStatusLaunchable } from '../shared/study-launch-validation';
import { buildStep9MeasurementRequest, resolveStep9LaunchContext } from '../shared/study-launch-actions';
import {
  buildCalibrationPrepareRequest,
  buildKnownAnswerPrepareRequest,
  calibrationControl,
  PLAN_ONLY_INSTRUCTIONS,
  REPEATABILITY_NOTICE,
} from '../shared/trust-check-actions';
import { MAX_EVAL_CONCURRENT } from '../shared/action-types';
import { selectLatestMatchingCalibrationReceipt } from '../shared/study-calibration';
import { ActionRefused } from './actions/refusal';

// This projection neither stages files nor prepares a signed confirmation. The
// broker re-reads the sealed study and guardrails at both prepare and confirm.
export function launchPreview(
  study: StudySpecRevision,
  calibrations: StudyCalibrationReceipt[],
  catalog: string,
  kind: unknown,
  workers: unknown
) {
  const refuse = (message: string) => new ActionRefused(message, 409, 'Review the saved study and its checks.');
  if (!isStudyStatusLaunchable(study.status)) throw refuse('The study must be sealed and active.');
  if (
    workers !== undefined &&
    (kind !== 'calibration' ||
      typeof workers !== 'string' ||
      !/^[1-9]$/.test(workers) ||
      Number(workers) > MAX_EVAL_CONCURRENT)
  ) {
    throw refuse('Only the consistency check accepts a worker count from 1 to ' + MAX_EVAL_CONCURRENT + '.');
  }
  const cases = new Set(study.claims_matrix?.rows.map((row) => row.task_slug)).size;
  if (kind === 'measurement') {
    const ready = resolveStep9LaunchContext(study, calibrations, true, catalog);
    if (!ready.ok) throw refuse(ready.reason);
    return {
      kind,
      cases,
      calibrationRun: selectLatestMatchingCalibrationReceipt(study, calibrations)?.gate_cal_run_id,
      caution: ready.context.withWarning ? 'The latest calibration passed with a warning. Review the receipt.' : null,
      request: {
        action_name: 'launch_eval_run',
        params: buildStep9MeasurementRequest(ready.context),
        studio_once: true,
      },
    };
  }
  if (kind === 'known_answer') {
    return { kind, cases, request: { ...buildKnownAnswerPrepareRequest(study), studio_once: true } };
  }
  if (kind !== 'calibration') throw refuse('Choose a known-answer check, calibration or measurement.');
  const needsFile = calibrationControl(study) === 'plan-only';
  const slug = randomUUID()
    .replace(/-/g, '')
    .slice(0, 63 - study.study_id.length);
  const control = needsFile
    ? {
        bundle_slug: slug,
        files: [{ relPath: 'instructions/CLAUDE.md', content: PLAN_ONLY_INSTRUCTIONS }],
      }
    : undefined;
  const knownBadInstructionsFile = control
    ? `/Volumes/${catalog}/cap_evals/study_config/instructions/${study.study_id}-${slug}/CLAUDE.md`
    : undefined;
  const request = buildCalibrationPrepareRequest(study, {
    knownBadInstructionsFile,
    ...(workers !== undefined && { nConcurrent: Number(workers) }),
  });
  return {
    kind,
    cases,
    control,
    caution: control ? null : REPEATABILITY_NOTICE,
    request: { ...request, studio_once: true },
  };
}
