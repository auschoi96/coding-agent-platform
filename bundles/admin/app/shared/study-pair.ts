import { z } from 'zod';

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const identity = z.strictObject({
  runtime: digest,
  requirements: digest.or(z.literal('')),
  wheelhouse: digest.or(z.literal('')),
  config: digest.or(z.literal('')),
});
const count = z.int().nonnegative();
const score = z.number().min(0).max(1);
const metric = z.strictObject({
  metric_name: z.string().min(1),
  direction: z.enum(['higher_is_better', 'lower_is_better']).nullable(),
  unit: z.string().nullable(),
  n_tasks: count,
  cand_trials: count,
  baseline_trials: count,
  baseline_mean: score.nullable(),
  arm_mean: score.nullable(),
  delta: z.number().min(-1).max(1).nullable(),
  ci_low: z.number().nullable(),
  ci_high: z.number().nullable(),
  ci_status: z.enum([
    'ok',
    'zero_variance_tie',
    'single_task',
    'no_baseline',
    'suppressed',
    'mixed_declaration',
    'unsupported_range',
    'out_of_range',
  ]),
});

export const studyPairSchema = z
  .strictObject({
    id: z.string().regex(/^[a-f0-9]{32}$/),
    reference: z.string().min(1),
    candidate: z.string().min(1),
    referenceRun: z.string().min(1),
    candidateRun: z.string().min(1),
    left: identity,
    right: identity,
    verdict: z.enum(['safe', 'better', 'worse', 'no_breakage', 'inconclusive']),
    tasks: z.int().min(2),
    margin: score.nullable(),
    delta: z.number().min(-1).max(1),
    low: z.number().nullable(),
    high: z.number().nullable(),
    metrics: z.array(metric),
    metricsUnavailable: z.boolean(),
  })
  .refine(
    (p) =>
      p.reference !== p.candidate &&
      p.referenceRun !== p.candidateRun &&
      p.left.runtime !== p.right.runtime &&
      ((p.low === null && p.high === null) ||
        (p.low !== null && p.high !== null && p.low <= p.delta && p.delta <= p.high))
  );
export type StudyPairResult = z.infer<typeof studyPairSchema>;
