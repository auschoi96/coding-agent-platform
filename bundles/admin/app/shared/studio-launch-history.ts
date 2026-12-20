import { z } from 'zod';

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
export const calibrationStatus = z
  .object({
    jobId,
    phase: z.enum(['queued', 'preflight', 'running', 'scoring', 'finishing']),
    startedAtMs: timestamp,
    cases: z.int().min(1).max(200),
    attempts: z.int().min(1).max(5),
    setups: z.int().min(3).max(4),
    concurrency: z.int().min(1).max(4),
    roundsDone: z.int().nonnegative().optional(),
    activity: calibrationActivity.optional(),
  })
  .refine((x) => x.roundsDone === undefined || x.roundsDone <= x.attempts);
export type CalibrationStatus = z.infer<typeof calibrationStatus>;
// At most six controls per task in a 200-task suite. These are execution counts only.
export const knownAnswerProgress = z
  .object({ completed: z.int().nonnegative(), total: z.int().min(1).max(1200) })
  .refine((p) => p.completed <= p.total);
const record = z
  .object({
    kind: z.enum(['known_answer', 'calibration', 'measurement']),
    status: z.enum(['pending', 'running', 'succeeded', 'failed', 'partial', 'unknown']),
    runId: jobId.nullable(),
    progress: knownAnswerProgress.optional(),
    calibration: calibrationStatus.optional(),
  })
  .refine((r) => !r.calibration || (r.kind === 'calibration' && r.status === 'running'))
  .refine((r) => !r.progress || (r.kind === 'known_answer' && r.status === 'running'))
  .refine((r) => r.runId !== null || ['unknown', 'pending', 'partial'].includes(r.status));

// A succeeded run finished execution. Scores and permission to measure come from
// separate, verified study results and calibration records.
export const studioLaunchHistory = z.object({
  studyId: z.string(),
  revision: z.int().positive(),
  studyLockDigest: digest,
  valueCardDigest: digest,
  launches: z
    .array(record)
    .max(3)
    .refine((rows) => new Set(rows.map((r) => r.kind)).size === rows.length),
});
export type StudioLaunchHistory = z.infer<typeof studioLaunchHistory>;
export type StudioLaunchRecord = z.infer<typeof record>;
