import { randomUUID } from 'node:crypto';
import { protectedQuestions, type StudyCalibrationReceipt, type StudySpecRevision } from '../shared/study-types';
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
import { PILOT_LIMIT, selectLatestMatchingCalibrationReceipt } from '../shared/study-calibration';
import { ActionRefused } from './actions/refusal';
import { controlledQueryPlan, READER_CHECK_NOTICE, SYNTHETIC_NAMES_NOTICE } from './studio-readers';
import { CONTROLLED_QUERY_NOTICE, RESTRICTED_SANDBOX_NOTICE } from '../shared/studio-readers';

// This projection neither stages files nor prepares a signed confirmation. The
// broker re-reads the sealed study and guardrails at both prepare and confirm.
export function launchPreview(
  study: StudySpecRevision,
  calibrations: StudyCalibrationReceipt[],
  catalog: string,
  kind: unknown,
  workers: unknown,
  allowSyntheticNames?: true,
  restrictedSandbox?: true,
  controlledQuery?: true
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
  const pilot = study.claims_matrix?.measurement_mode === 'pilot';
  if (
    (controlledQuery && (!restrictedSandbox || !controlledQueryPlan(study, catalog))) ||
    (restrictedSandbox && (allowSyntheticNames || !pilot || !protectedQuestions(study.claims_matrix)))
  )
    throw refuse('Review the registered reader policy before launching.');
  const notice = restrictedSandbox
    ? ' ' + (controlledQuery ? CONTROLLED_QUERY_NOTICE : RESTRICTED_SANDBOX_NOTICE)
    : allowSyntheticNames && pilot && protectedQuestions(study.claims_matrix)
      ? ' ' + SYNTHETIC_NAMES_NOTICE
      : '';
  if (pilot && kind === 'calibration')
    throw refuse(
      'This first readout uses a grader check. Choose a full study on a new draft to run consistency checks.'
    );
  if (kind === 'measurement') {
    const ready = resolveStep9LaunchContext(study, calibrations, true, catalog);
    if (!ready.ok) throw refuse(ready.reason);
    return {
      kind,
      cases,
      ...(pilot
        ? {
            pilot: true,
            knownAnswerRun: String(
              selectLatestMatchingCalibrationReceipt(study, calibrations)?.known_answer_job_run_id
            ),
          }
        : { calibrationRun: selectLatestMatchingCalibrationReceipt(study, calibrations)?.gate_cal_run_id }),
      caution: pilot
        ? PILOT_LIMIT + notice
        : ready.context.withWarning
          ? 'The latest calibration passed with a warning. Review the receipt.'
          : null,
      request: {
        action_name: 'launch_eval_run',
        params: buildStep9MeasurementRequest(ready.context),
        studio_once: true,
      },
    };
  }
  if (kind === 'known_answer') {
    return {
      kind,
      cases,
      ...(pilot && { pilot: true }),
      ...(pilot && protectedQuestions(study.claims_matrix) && { caution: READER_CHECK_NOTICE + notice }),
      request: { ...buildKnownAnswerPrepareRequest(study), studio_once: true },
    };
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
