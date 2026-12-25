import { MAX_EVAL_ATTEMPTS } from '../../shared/action-types';
import { z } from 'zod';
import { MAX_METRIC_DESCRIPTION_CHARS, MAX_REQUESTED_METRICS } from '../../shared/metric-spec-contract';
import {
  MAX_STUDY_CLAIMS,
  STUDY_CLAIM_ID_RE,
  validateStudyCardInput,
  type StudyClaimsMatrix,
  type StudyDesign,
  type StudyMetricTemplateSpec,
  type StudySpecRevision,
  type StudySubjectInput,
} from '../../shared/study-types';
import { validateMetricTemplates } from '../metric-template';
import { lookupPlanError, lookupSpec } from './study-lookup';
import { codexDefaults } from '../../shared/studio-provision';
import { checkDesignIssue } from '../../shared/study-quality';
import type { StudioInventory } from '../../shared/studio-readiness';
import {
  assertStudyAttemptText,
  validateArmsPlan,
  validateClaimsMatrix,
  validateEnvironmentSpec,
  validatePurposeBrief,
} from '../studies';

export const STUDY_DESIGN_GUIDE =
  'Include a nonempty subject_ref describing the work. For the design use exactly this JSON shape\n' +
  '{"mode":"current","harness":"claude-code","attempts":5,"execution":{"kind":"offline","verification":"offline"},"evidence":"User reported duplicate rows in weekly exports.","checks":[{"name":"unique_rows","description":"Each order appears exactly once.","required":true,"verify":"Compare exported IDs to a separate fixture of expected orders.","fail":"An order is missing or repeated."}],"tasks":[{"slug":"deduplicate-orders","work":"bug fix","goal":"Fix weekly exports when an order has two shipments.","checks":["unique_rows"]}]}\n' +
  'Use current for a first measurement or compare for a requested comparison. Choose claude-code or codex. ' +
  'Set attempts to the requested integer per task per setup (1–5, default 5). Keep plan and evidence consistent with it. ' +
  'Optional execution describes requested capabilities only. Choose kind offline, sdk, factory, tool, skill, workspace or data and verification offline, clean_install or live_workspace. For an SDK or kit use sdk with the requested package name, for skills use skill and the versioned name. For a comparison of two data representations or restricted readers with the same tools, always use mode compare, execution kind data and verification live_workspace. Omit lookup. This is a design for review even before sources are connected. For access to Unity Ontology versus no access use tool with target "Unity Ontology". For other tools use their full published service name. Specify harness only at the top level. Never infer availability or proof from a request. ' +
  'Cite the user’s input or authorized examples in evidence. Give 1–5 binary checks with unique lower_snake_case names (letter first, max 64 characters), an observable pass condition (1–200 characters), an independent test and a concrete failure case. ' +
  'Use unique task slugs (lowercase letters, digits, underscores or hyphens, alphanumeric first, max 64 characters). List applicable check names once per task. Cover every check. Each task needs at least one required check. All required checks must pass. Others are report-only. ' +
  'Use a short work type (letters, digits, spaces, underscores or hyphens, alphanumeric first, max 64 characters). Keep the goal and generated acceptance check together within 500 characters. ' +
  'Only when comparing tool access, attach lookup to each source-dependent task, with exactly metric (a required check name), source (published reference with revision or effective date), rule (the withheld business definition) and alternative (a plausible competing interpretation). Use 6–240 characters for each description. Other tasks are controls and omit lookup. A Unity Ontology access comparison needs at least one lookup. Use only authorized business definitions. Never request a private answer key. Keep the rule out of the goal. ' +
  'Propose a draft only. Leave suite selection, proof, candidate setup, saves, locks, launch and approvals to their separate steps.';

const nonempty = z.string().trim().min(1);
const checkName = z.string().regex(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/);
const checkSpec = z.strictObject({
  name: checkName,
  description: z.string().refine((text) => Array.from(text).length <= MAX_METRIC_DESCRIPTION_CHARS),
  required: z.boolean(),
  verify: nonempty,
  fail: nonempty,
});
const taskSpec = z.strictObject({
  slug: nonempty,
  work: nonempty,
  goal: nonempty,
  lookup: lookupSpec.optional(),
  checks: z.array(checkName).min(1).max(MAX_REQUESTED_METRICS),
});
const remainingTasks = z
  .array(
    taskSpec.extend({
      checks: z.array(nonempty).min(1).max(MAX_REQUESTED_METRICS),
      claims: z.array(nonempty).min(1).max(MAX_STUDY_CLAIMS),
    })
  )
  .min(1);
const designSpec = z.strictObject({
  mode: z.enum(['current', 'compare']),
  harness: z.enum(['claude-code', 'codex']),
  attempts: z.number().int().min(1).max(MAX_EVAL_ATTEMPTS).default(5),
  execution: z.strictObject({ kind: nonempty, target: nonempty.optional(), verification: nonempty }).optional(),
  evidence: nonempty,
  checks: z.array(checkSpec).min(1).max(MAX_REQUESTED_METRICS),
  tasks: z.array(taskSpec).min(1),
});

/** Compile a reviewable draft only. The caller checks the full intake against G2 and G6. */
export function compileStudyDesign(
  raw: unknown,
  subject: StudySubjectInput,
  context: { published?: StudioInventory['published'] } = {}
): StudyDesign {
  const parsed = designSpec.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0].path.join('.') || 'design';
    if (field === 'attempts')
      throw new Error(`Invalid study design at attempts. Use an integer between 1 and ${MAX_EVAL_ATTEMPTS}.`);
    if (field === 'execution')
      throw new Error(
        'Invalid study design at execution. Use kind, verification and optional target. Keep harness at the top level.'
      );
    throw new Error(`Invalid study design at ${field}. Use the exact compact design fields and nonempty values.`);
  }
  const { mode, harness, attempts, execution, evidence, checks, tasks } = parsed.data;
  const current = mode === 'current';
  if (execution?.kind === 'data' && (current || execution.verification !== 'live_workspace'))
    throw new Error('For a matched data comparison use mode compare, kind data and verification live_workspace.');
  if (!subject.subject_ref?.trim()) throw new Error('A study design requires subject_ref describing the work.');
  if (current && subject.byo_runtime) throw new Error('A BYO runtime requires a comparison study.');

  // Match Step 4. Test gates require every linked test to pass and have no collector threshold.
  const metrics = validateMetricTemplates(
    checks.map(({ name, description, required }) => ({
      schema_version: 1,
      template_id: name,
      name,
      description,
      kind: required ? 'gating' : 'side',
      direction: 'higher_is_better',
      range: [0, 1],
      unit: null,
      source: 'tests',
    }))
  );
  if (!metrics.ok) throw new Error(metrics.errors.join(' '));
  for (const [i, check] of checks.entries()) {
    const issue = checkDesignIssue(check.description, check.verify, check.fail);
    if (issue) throw new Error(`Invalid study design at checks[${i}]. ${issue}`);
  }

  const purpose = validatePurposeBrief({
    summary: subject.subject_ref,
    ...(execution && { execution: { ...execution, harness } }),
    citations: [{ source: 'Study intake', ref: evidence }],
    pillars: checks.map(({ name, description }, i) => ({ id: `P${i + 1}`, title: name, description })),
    out_of_scope: [],
  });
  assertStudyAttemptText(attempts, purpose);
  const card = validateStudyCardInput({
    claims: checks.map(({ description, verify, fail }, i) => ({
      claim_id: `C${i + 1}`,
      claim_text: description,
      estimand: 'fixed_suite',
      pre_registered_claim: current ? 'baseline' : 'better',
      ground_truth_source: 'independent_test_suite',
      ground_truth_ref: verify,
      falsifier_rule: fail,
      sequence_order: i + 1,
    })),
    planned_attempts: attempts,
    non_productivity_caveat: 'Results cover the tested work and recorded checks only.',
  });
  if (!card.ok) throw new Error(card.errors.join(' '));

  const matrix = compileMatrix(
    tasks,
    metrics.value,
    subject,
    card.value.claims.map((claim) => claim.claim_id)
  );
  const issue = lookupPlanError(purpose, matrix.rows, !current);
  if (issue) throw new Error(issue);
  return {
    purpose_brief: purpose,
    value_card: card.value,
    metrics: metrics.value,
    claims_matrix: matrix,
    environment: validateEnvironmentSpec({ mode: 'default_ubuntu' }),
    arms_plan: current
      ? validateArmsPlan({
          baseline_only: true,
          job_key: harness === 'codex' ? 'cap_harbor_codex' : 'cap_harbor_regression',
          ...(harness === 'codex' && codexDefaults(context.published)),
          attempts,
          n_concurrent: 2,
          arms: [],
        })
      : null,
  };
}

/** Continue a locked card without deriving or changing any of its claims. */
export function compileRemainingDesign(
  rawTasks: unknown,
  metrics: StudyMetricTemplateSpec[],
  study: StudySpecRevision
): StudyClaimsMatrix {
  const claims = study.value_card?.claims;
  if (study.status !== 'card_locked' || !Array.isArray(claims) || !claims.length) {
    throw new Error('A locked Value Card is required before mapping tasks to claims.');
  }
  const claimIds = claims.map((claim) => claim?.claim_id);
  if (
    new Set(claimIds).size !== claimIds.length ||
    claimIds.some((id) => typeof id !== 'string' || !STUDY_CLAIM_ID_RE.test(id))
  ) {
    throw new Error('The locked Value Card must have distinct, valid claim IDs.');
  }
  const tasks = remainingTasks.safeParse(rawTasks);
  if (!tasks.success) {
    const field = tasks.error.issues[0].path.join('.') || 'tasks';
    throw new Error(
      `Invalid study tasks at ${field}. Each task needs slug, work, goal, checks and locked claim IDs in claims.`
    );
  }
  const checked = validateMetricTemplates(metrics, {
    subjectAllowedExecutables: study.environment?.allowed_cli_executables,
  });
  if (!checked.ok) throw new Error(checked.errors.join(' '));
  const matrix = compileMatrix(tasks.data, checked.value, study.subject, claimIds);
  const issue = lookupPlanError(
    study.purpose_brief,
    matrix.rows,
    claims.some((c) => c.pre_registered_claim !== 'baseline')
  );
  if (issue) throw new Error(issue);
  return matrix;
}

function compileMatrix(
  tasks: (z.infer<typeof taskSpec> & { claims?: string[] })[],
  metrics: StudyMetricTemplateSpec[],
  subject: StudySubjectInput,
  claimIds: string[]
): StudyClaimsMatrix {
  const knownClaims = new Set(claimIds);
  const byName = new Map(metrics.map((metric, index) => [metric.name, { ...metric, index }]));
  const rows = tasks.map((task, i) => {
    if (new Set(task.checks).size !== task.checks.length) {
      throw new Error(`tasks[${i}].checks must list each check only once.`);
    }
    const linked = task.checks.map((name) => {
      const check = byName.get(name);
      if (!check) throw new Error(`tasks[${i}].checks references an unknown check.`);
      return check;
    });
    const required = linked.filter((check) => check.kind === 'gating');
    if (!required.length) throw new Error(`tasks[${i}] needs at least one required check (gating metric).`);

    // Only a new design has a one-to-one relationship between metrics and claims.
    const covered = task.claims ?? linked.map((check) => claimIds[check.index]);
    if (new Set(covered).size !== covered.length) throw new Error(`tasks[${i}].claims must list each claim only once.`);
    if (covered.some((id) => !knownClaims.has(id))) throw new Error(`tasks[${i}].claims references an unknown claim.`);

    if (!/^[a-zA-Z0-9][a-zA-Z0-9 _-]{0,63}$/.test(task.work)) {
      throw new Error(`tasks[${i}].work must be a valid work type for task generation.`);
    }
    return {
      claim_id: task.claims?.[0] ?? claimIds[required[0].index],
      task_slug: task.slug,
      // The same source is used on a combined draft and when completing a
      // saved card. Manual replay continues to use the session generator.
      origin: subject.example_ids.length && subject.example_source !== 'summary' ? 'from_session' : 'uploaded',
      work_type: task.work,
      claims_covered: covered,
      prompt_goal: task.goal,
      ...(task.lookup && { lookup: task.lookup }),
      required_metrics: required.map((check) => check.name),
      report_only_metrics: linked.filter((check) => check.kind !== 'gating').map((check) => check.name),
    };
  });
  const matrix = validateClaimsMatrix({ rows }, knownClaims, metrics);
  // Match prepareStudyTask after deriving the same rule used for saved revisions.
  matrix.rows.forEach((row, i) => {
    if (`${row.prompt_goal}\nAcceptance check — ${row.gating_reward_rule}`.length > 500) {
      throw new Error(`tasks[${i}] goal and acceptance check exceed the 500-character generation limit.`);
    }
  });
  return { ...matrix, suite_name: null };
}
