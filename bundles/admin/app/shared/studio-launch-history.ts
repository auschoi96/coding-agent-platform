import { z } from 'zod';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const record = z
  .object({
    kind: z.enum(['known_answer', 'calibration', 'measurement']),
    status: z.enum(['pending', 'running', 'succeeded', 'failed', 'partial', 'unknown']),
    runId: z
      .string()
      .regex(/^[1-9]\d{0,17}$/)
      .nullable(),
  })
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
