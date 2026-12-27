import { z } from 'zod';
import { MAX_EVAL_ATTEMPTS, MAX_EVAL_CANDIDATE_ARMS, MAX_EVAL_CONCURRENT } from './action-types';
import { projectStudyArmsPlanToBrokerArms, type StudyArmsPlan, type StudyReadoutRun } from './study-types';

export function measurementSetupNames(plan: StudyArmsPlan) {
  return ['current', ...projectStudyArmsPlanToBrokerArms(plan).map((a) => a.name)];
}

// Arrival is independent of eligibility. An incomplete verdict still deserves
// a readout, but seeing current alone cannot finish a multi-setup watch.
export function hasMeasurementRows(runs: StudyReadoutRun[], runId: string, plan: StudyArmsPlan) {
  const ids = new Set(measurementSetupNames(plan).map((name) => (name === 'current' ? runId : runId + '-' + name)));
  const group = runs.filter((r) => r.comparison === runId);
  return group.length === ids.size && group.every((r) => ids.delete(r.runId));
}

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const jobId = z.string().regex(/^[1-9]\d{0,17}$/);
const timestamp = z.int().min(1_000_000_000_000).max(9_999_999_999_999);
// A model request establishes activity only. The gateway may report several requests
// for one trial, and some trials can finish without ever making a request.
export const calibrationActivity = z
  .object({
    trialIds: z.int().positive(),
    requests: z.int().positive(),
    errors: z.int().nonnegative(),
    lastRequestMs: timestamp,
  })
  .refine((x) => x.trialIds <= x.requests && x.errors <= x.requests);
const runStatus = z.object({
  jobId,
  phase: z.enum(['queued', 'preflight', 'running', 'scoring', 'finishing']),
  startedAtMs: timestamp,
  cases: z.int().min(1).max(200),
  attempts: z.int().min(1).max(MAX_EVAL_ATTEMPTS),
  concurrency: z.int().min(1).max(MAX_EVAL_CONCURRENT),
});
export const calibrationStatus = runStatus
  .extend({
    setups: z.int().min(3).max(4),
    roundsDone: z.int().nonnegative().optional(),
    activity: calibrationActivity.optional(),
  })
  .refine((x) => x.roundsDone === undefined || x.roundsDone <= x.attempts);
export type CalibrationStatus = z.infer<typeof calibrationStatus>;

// An exit is a report from a runner. Even a successful retry can leave invalid
// trials, so neither the round nor the request counts are eligible scores.
const round = z.union([
  z.strictObject({ state: z.enum(['reported', 'error']) }),
  z
    .strictObject({
      state: z.enum(['retrying', 'retried', 'error']),
      excluded: z.int().positive(),
      reason: z.enum(['sandbox', 'other']),
      initialError: z.literal(true).optional(),
      remaining: z.int().positive().optional(),
    })
    .refine(
      (r) =>
        !(r.initialError && r.state === 'retried') &&
        (!r.remaining || (r.state !== 'retrying' && r.remaining <= r.excluded))
    ),
]);
export type MeasurementRound = z.infer<typeof round>;
const setup = z.object({
  name: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/),
  rounds: z.array(round).min(1).max(MAX_EVAL_ATTEMPTS).optional(),
  activity: calibrationActivity.optional(),
});
export const measurementStatus = runStatus
  .extend({
    setups: z
      .array(setup)
      .min(1)
      .max(1 + MAX_EVAL_CANDIDATE_ARMS),
  })
  .refine(
    (m) =>
      m.setups[0]?.name === 'current' &&
      new Set(m.setups.map((s) => s.name)).size === m.setups.length &&
      m.setups.every(
        (s) =>
          (m.phase === 'running' || (!s.rounds && !s.activity)) &&
          (!s.activity || s.activity.lastRequestMs >= m.startedAtMs) &&
          (!s.rounds ||
            (s.rounds.length <= m.attempts &&
              s.rounds.every(
                (r, i, all) =>
                  (!('excluded' in r) || r.excluded <= m.cases) && (r.state !== 'retrying' || i === all.length - 1)
              )))
      )
  );
export type MeasurementStatus = z.infer<typeof measurementStatus>;
export const ontologyCheck = z.object({
  scope: z.enum(['tools', 'domain']),
  state: z.enum(['started', 'verified', 'tools_unavailable', 'domain_not_visible', 'ambiguous_domain', 'unavailable']),
});
export type OntologyCheck = z.infer<typeof ontologyCheck>;
// At most six controls per task in a 200-task suite. These are execution counts only.
export const knownAnswerProgress = z
  .object({ completed: z.int().nonnegative(), total: z.int().min(1).max(1200) })
  .refine((p) => p.completed <= p.total);
export const graderCheck = z
  .strictObject({
    state: z.enum([
      'eligible',
      'reference_failed',
      'empty_passed',
      'insufficient_controls',
      'false_passes',
      'unverified',
    ]),
    tested: z.int().min(0).max(1000),
    falsePasses: z.int().min(0).max(1000),
    upper: z.number().min(0).max(1).nullable(),
    references: z.int().min(0).max(200),
  })
  .refine(
    (d) =>
      d.falsePasses <= d.tested &&
      (d.state !== 'eligible' || (d.references > 0 && d.tested >= 13 && d.upper !== null && d.upper <= 0.25))
  );
const observedGrader = graderCheck.safeExtend({ suiteDigest: digest.optional() });
export type GraderCheck = z.infer<typeof observedGrader>;

export function graderBlocker(
  check: GraderCheck | undefined,
  cases: number,
  expectedDigest?: string
): string | undefined {
  if (!check)
    return 'The known-answer report is unavailable. Check again before starting paid consistency. For an older run, reuse the setup in a new study.';
  if (expectedDigest !== undefined && check.suiteDigest !== expectedDigest)
    return 'The known-answer check does not match the installed tests. Reuse the setup in a new study and verify the current benchmark.';
  if (check.state === 'eligible') {
    if (cases < 1 || check.references !== cases)
      return 'Some reference answers lack a verified score. Review the known-answer report before starting paid consistency.';
    return;
  }
  switch (check.state) {
    case 'reference_failed':
      return 'A reference answer failed. Review the tests before spending on consistency.';
    case 'empty_passed':
      return 'An empty answer passed. Review the required checks before continuing.';
    case 'insufficient_controls':
      return `Only ${check.tested} negative controls were scored. Even with zero false passes, at least 13 are needed for the 95% upper bound to reach 25% or less. Add distinct cases or check excluded controls in a new revision.`;
    case 'false_passes':
      return 'Too many flawed submissions passed for a trusted measurement. Review missed mistakes and prove a corrected version.';
    case 'unverified':
      return 'The grader check could not be verified. Check its completion and coverage before starting consistency.';
  }
}
export const environmentIssue = z.enum(['binding', 'identity', 'mcp', 'control_package', 'image_package', 'cleanup']);

export function environmentGuidance(issue: z.infer<typeof environmentIssue>) {
  return {
    binding: 'Reopen the study and verify its locked revision and installed Job.',
    identity: 'Check the trial identity and its workspace access with setup --study.',
    mcp: 'Check trial access to the selected MCP services and their tool lists.',
    control_package: 'Verify the control Sandbox starts without the package being tested.',
    image_package: 'Verify the pinned Sandbox image, registry access and exact package version.',
    cleanup: 'Have an administrator verify Sandbox removal before continuing.',
  }[issue];
}

const record = z
  .object({
    kind: z.enum(['known_answer', 'calibration', 'measurement']),
    status: z.enum(['pending', 'running', 'succeeded', 'failed', 'partial', 'unknown']),
    runId: jobId.nullable(),
    environmentIssue: environmentIssue.optional(),
    replacesChecks: z.array(jobId).min(1).max(49).optional(),
    reservation: digest.optional(),
    progress: knownAnswerProgress.optional(),
    grader: observedGrader.optional(),
    calibration: calibrationStatus.optional(),
    measurement: measurementStatus.optional(),
    access: ontologyCheck.optional(),
    stopped: z
      .object({ jobId, reason: z.enum(['cancelled', 'timeout', 'skipped', 'failed', 'lookup_unverified']) })
      .optional(),
  })
  .refine(
    (r) =>
      !r.replacesChecks ||
      (r.kind === 'known_answer' &&
        !!r.runId &&
        ['running', 'succeeded', 'failed'].includes(r.status) &&
        !r.replacesChecks.includes(r.runId) &&
        new Set(r.replacesChecks).size === r.replacesChecks.length)
  )
  .refine((r) => !r.calibration || (r.kind === 'calibration' && r.status === 'running'))
  .refine((r) => !r.measurement || (r.kind === 'measurement' && r.status === 'running'))
  .refine((r) => !r.stopped || (r.kind === 'measurement' && r.status === 'failed'))
  .refine(
    (r) =>
      !r.access ||
      (r.runId &&
        ['running', 'succeeded', 'failed'].includes(r.status) &&
        (r.access.state !== 'started' || r.status === 'running') &&
        (r.access.scope === 'domain' || !['domain_not_visible', 'ambiguous_domain'].includes(r.access.state)))
  )
  .refine((r) => !r.progress || (r.kind === 'known_answer' && r.status === 'running'))
  .refine((r) => !r.environmentIssue || (r.kind === 'known_answer' && r.status === 'failed'))
  .refine((r) => !r.grader || (r.kind === 'known_answer' && r.status === 'succeeded'))
  .refine((r) => r.runId !== null || ['unknown', 'pending', 'partial'].includes(r.status));

// A succeeded run finished execution. Scores and permission to measure come from
// separate, verified study results and calibration records.
export const studioLaunchHistory = z.object({
  studyId: z.string(),
  revision: z.int().positive(),
  studyLockDigest: digest,
  valueCardDigest: digest,
  refusedReservations: z.array(digest).max(50).optional(),
  launches: z
    .array(record)
    .max(3)
    .refine((rows) => new Set(rows.map((r) => r.kind)).size === rows.length),
});
export type StudioLaunchHistory = z.infer<typeof studioLaunchHistory>;
export type StudioLaunchRecord = z.infer<typeof record>;

export function unsettledLaunch(records: StudioLaunchRecord[]) {
  return (
    records.find((r) => ['partial', 'failed', 'unknown'].includes(r.status)) ??
    records.find((r) => r.status !== 'succeeded')
  );
}
