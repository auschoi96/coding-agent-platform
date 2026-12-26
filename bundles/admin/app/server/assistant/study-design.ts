import { MAX_EVAL_ATTEMPTS } from '../../shared/action-types';
import { z } from 'zod';
import { MAX_METRIC_DESCRIPTION_CHARS, MAX_REQUESTED_METRICS } from '../../shared/metric-spec-contract';
import {
  MAX_STUDY_CLAIMS,
  STUDY_CLAIM_ID_RE,
  validateBusinessOutcome,
  primaryCasesMatch,
  validateStudyCardInput,
  type StudyClaimsMatrix,
  type StudyBusinessOutcome,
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
  '{"mode":"current","harness":"claude-code","attempts":2,"execution":{"kind":"offline","verification":"offline"},"evidence":"User reported duplicate rows in weekly exports.","business_outcome":{"decision":"Can billing use the weekly export without charging twice for split shipments?","unit":"weekly order export","measure":"Complete, duplicate-free order exports","guardrail":"Every original order must still appear.","evidence_needed":"Actual billing errors require invoice and correction records.","primary_cases":["deduplicate-orders"]},"checks":[{"name":"unique_rows","description":"Each order appears exactly once.","required":true,"verify":"Compare exported IDs to a separate fixture of expected orders.","fail":"An order is missing or repeated."}],"tasks":[{"slug":"deduplicate-orders","work":"bug fix","goal":"Fix weekly exports when an order has two shipments.","checks":["unique_rows"]}]}\n' +
  'Always derive business_outcome yourself. Name the customer decision, singular work unit, short acceptance measure, critical guardrail and evidence_needed for effects beyond the tests. List each original business task slug once in primary_cases. Keep repeats, controls and diagnostics separate. An accepted attempt passes every required check on that case. Only include target_percent for an explicit absolute acceptance target in the current user message and cite that percentage in evidence. Omit it when uncertain. ' +
  'Use current for a first measurement or compare for a requested comparison. Choose claude-code or codex. ' +
  'Set attempts to the requested integer per task per setup (1–5, default 2). Keep plan and evidence consistent with it. ' +
  'Optional execution describes requested capabilities only. Choose kind offline, sdk, factory, tool, skill, workspace or data and verification offline, clean_install or live_workspace. For an SDK or kit use sdk with the requested package name, for skills use skill and the versioned name. For a comparison of two data representations or restricted readers with the same tools, always use mode compare, execution kind data and verification live_workspace. Omit lookup. This is a design for review even before sources are connected. For access to Unity Ontology versus no access use tool with target "Unity Ontology". For other tools use their full published service name. Specify harness only at the top level. Never infer availability or proof from a request. ' +
  'Cite the user’s input or authorized examples in evidence. Give 1–5 binary checks with unique lower_snake_case names (letter first, max 64 characters), an observable pass condition (1–200 characters), an independent test and a concrete failure case. ' +
  'Use unique task slugs (lowercase letters, digits, underscores or hyphens, alphanumeric first, max 64 characters). List applicable check names once per task. Cover every check. Each task needs at least one required check. All required checks must pass. Others are report-only. ' +
  'Use a short work type (letters, digits, spaces, underscores or hyphens, alphanumeric first, max 64 characters). Keep the goal and generated acceptance check together within 500 characters. ' +
  'Only when comparing tool access, attach lookup to each source-dependent task, with exactly metric (a required check name), source (published reference with revision or effective date), rule (the withheld business definition) and alternative (a plausible competing interpretation). Use 6–240 characters for each description. Other tasks are controls and omit lookup. A Unity Ontology access comparison needs at least one lookup. Use only authorized business definitions. Never request a private answer key. Keep the rule out of the goal. ' +
  'Propose a draft only. Leave suite selection, proof, candidate setup, saves, locks, launch and approvals to their separate steps.';

const nonempty = z.string().trim().min(1);
export const businessOutcomeSpec = z.unknown().transform((raw, ctx) => {
  const outcome = validateBusinessOutcome(raw);
  if (outcome) return outcome;
  ctx.addIssue({ code: 'custom', message: 'Invalid business outcome.' });
  return z.NEVER;
});

// Only direct customer text can corroborate a proposed target. The subject,
// attachments, examples, visible draft and proposed evidence are model inputs.
export function assertCustomerTarget(target: number, message = '', evidence?: string) {
  const percentages = (text: string) => [...text.matchAll(/\b(\d{1,3}(?:\.\d+)?)\s*(?:%|percent\b)/gi)];
  const matches = percentages(message);
  const match = matches[0];
  const before =
    match &&
    message
      .slice(0, match.index)
      .split(/[.!?\n]/)
      .pop()!;
  const after = match && message.slice(match.index + match[0].length).split(/[.!\n]/)[0];
  if (
    matches.length !== 1 ||
    Number(match[1]) !== target ||
    !/\b(?:(?:target|goal|minimum)(?: (?:acceptance|success|pass) rate)?(?: is| of| to)?|require|must (?:meet|reach|accept)|at least)\s*[:=]?\s*(?:at least\s*)?$/i.test(
      before
    ) ||
    /\b(?:no|not|never|don['’]t|without|ignore|example|hypothetical|increase|lift|improve\w*|gain|reduc\w*|by|from|was|previous|baseline|error|failure|latency|cost)\b|[+−-]\s*$/i.test(
      before
    ) ||
    /\?|\b(?:relative|points?|improvement|increase|lift|gain|faster|lower|more|less|fewer|reduction|errors?|failures?|cost|savings|discount|confidence|uptime|coverage|latency)\b/i.test(
      after
    ) ||
    (evidence !== undefined && !percentages(evidence).some((m) => Number(m[1]) === target))
  )
    throw new Error(
      'Omit target_percent unless the customer directly specified one absolute acceptance target in this message. Cite that percentage in evidence. Continue the proposal without a target when uncertain.'
    );
}

export function reviewedOutcome(
  proposal: StudyBusinessOutcome,
  previousTarget?: number,
  message = '',
  evidence?: string
) {
  const result = { ...proposal };
  if (
    /^(?:please\s+)?(?:remove|drop|clear)\s+(?:(?:my|the|our|this)\s+)?(?:acceptance\s+)?target[.!]?$/i.test(
      message.trim()
    )
  ) {
    delete result.target_percent;
  } else if (result.target_percent === undefined && previousTarget !== undefined) {
    result.target_percent = previousTarget;
  } else if (result.target_percent !== undefined && result.target_percent !== previousTarget) {
    assertCustomerTarget(result.target_percent, message, evidence);
  }
  return result;
}

const outcomeRepair =
  'Propose design.business_outcome from the work yourself. Give a concrete decision, singular business unit, specific measure of accepted deliverables, guardrail, evidence_needed for wider impact and primary_cases with the original task slugs. Do not ask the customer for a metric.';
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
  attempts: z.number().int().min(1).max(MAX_EVAL_ATTEMPTS).default(2),
  execution: z.strictObject({ kind: nonempty, target: nonempty.optional(), verification: nonempty }).optional(),
  evidence: nonempty,
  business_outcome: businessOutcomeSpec.optional(),
  checks: z.array(checkSpec).min(1).max(MAX_REQUESTED_METRICS),
  tasks: z.array(taskSpec).min(1),
});

/** Compile a reviewable draft only. The caller checks the full intake against G2 and G6. */
export function compileStudyDesign(
  raw: unknown,
  subject: StudySubjectInput,
  context: {
    published?: StudioInventory['published'];
    requireBusinessOutcome?: boolean;
    customerMessage?: string;
    previousTarget?: number;
  } = {}
): StudyDesign {
  const parsed = designSpec.safeParse(raw);
  if (!parsed.success) {
    const field = parsed.error.issues[0].path.join('.') || 'design';
    if (field.startsWith('business_outcome')) throw new Error(`Invalid study design at ${field}. ${outcomeRepair}`);
    if (field === 'attempts')
      throw new Error(`Invalid study design at attempts. Use an integer between 1 and ${MAX_EVAL_ATTEMPTS}.`);
    if (field === 'execution')
      throw new Error(
        'Invalid study design at execution. Use kind, verification and optional target. Keep harness at the top level.'
      );
    throw new Error(`Invalid study design at ${field}. Use the exact compact design fields and nonempty values.`);
  }
  const { mode, harness, attempts, execution, evidence, checks, tasks, business_outcome: outcome } = parsed.data;
  const current = mode === 'current';
  if (execution?.kind === 'data' && (current || execution.verification !== 'live_workspace'))
    throw new Error('For a matched data comparison use mode compare, kind data and verification live_workspace.');
  if (!subject.subject_ref?.trim()) throw new Error('A study design requires subject_ref describing the work.');
  if (current && subject.byo_runtime) throw new Error('A BYO runtime requires a comparison study.');
  if (!outcome && context.requireBusinessOutcome) throw new Error(outcomeRepair);
  if (outcome) {
    const measure = outcome.measure.normalize('NFKC').replace(/[\s_-]+/g, ' ');
    if (
      /^(?:(?:overall|agent|task|case|test|check|business|work|workflow) )*(?:pass|success|completion|acceptance|accuracy|quality)(?: rate| score| %)?$/i.test(
        measure
      )
    )
      throw new Error(outcomeRepair);
  }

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
    ...(outcome && {
      business_outcome: reviewedOutcome(outcome, context.previousTarget, context.customerMessage, evidence),
    }),
    non_productivity_caveat: 'Results cover the tested work and recorded checks only.',
  });
  if (!card.ok) throw new Error(card.errors.join(' '));

  const matrix = compileMatrix(
    tasks,
    metrics.value,
    subject,
    card.value.claims.map((claim) => claim.claim_id)
  );
  if (outcome && !primaryCasesMatch(outcome, matrix))
    throw new Error(
      'Use each original business task slug once in business_outcome.primary_cases. Exclude repeats, controls and diagnostics.'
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
