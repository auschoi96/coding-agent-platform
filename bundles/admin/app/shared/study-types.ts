// Shared types and deterministic G1 / G2 / G6 guardrails for Value Study Studio (Phase 1, P1-1).
//
// Table / view / volume constants are pinned strictly to Phase 0 (next9-studio-build-plan-v2.md §2):
// - <catalog>.cap_evals.study_specs_v1        (append-only revisions, zero updated_at)
// - <catalog>.cap_evals.study_specs_locked_v1 (explicit 20-column view, WHERE status != 'draft')
// - <catalog>.cap_evals.study_calibration_v1  (append-only Step 8 trust receipts)
// - /Volumes/<catalog>/cap_evals/study_config/scrub_denylist.txt (runtime-only G6 denylist)

import { hasStudioArmPins } from './studio-arm-pins';
import type { EvalArmSpec } from './action-types';
import type { StudioExecution, StudioReadiness } from './studio-readiness';
import { MAX_REQUESTED_METRICS, METRIC_NAME_RE } from './metric-spec-contract';
import type {
  BenchmarkMetricDirection,
  BenchmarkMetricKind,
  BenchmarkMetricProvenance,
  BenchmarkMetricSource,
} from './benchmark-types';

export const STUDY_SPECS_TABLE = 'cap_evals.study_specs_v1';
export const STUDY_SPECS_LOCKED_VIEW = 'cap_evals.study_specs_locked_v1';
export const STUDY_CALIBRATION_TABLE = 'cap_evals.study_calibration_v1';
export const STUDY_CONFIG_VOLUME_SUBPATH = 'cap_evals/study_config/scrub_denylist.txt';

/** Explicit 20-column projection matching Phase 0 study_specs_v1 & study_specs_locked_v1 (zero updated_at). */
export const STUDY_SPECS_EXPLICIT_COLUMNS = [
  'study_id',
  'revision_num',
  'status',
  'current_step',
  'owner_user',
  'assistant_session_id',
  'subject_json',
  'purpose_brief_json',
  'value_card_json',
  'value_card_digest',
  'card_locked_at',
  'card_locked_by',
  'metrics_json',
  'claims_matrix_json',
  'environment_json',
  'arms_plan_json',
  'study_lock_digest',
  'study_locked_at',
  'study_locked_by',
  'created_at',
] as const;

export const STUDY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const STUDY_CLAIM_ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,15}$/;
export const STUDY_TASK_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_STUDY_CLAIM_TEXT_CHARS = 280;
export const MAX_STUDY_CLAIMS = 10;
export const MAX_STUDY_ATTEMPTS = 20;
export const MAX_STUDY_DENYLIST_BYTES = 64 * 1024;
export const MAX_STUDY_DENYLIST_TERMS = 500;

export const STUDY_STATUSES = [
  'draft',
  'card_locked',
  'study_locked',
  'calibrated',
  'running',
  'completed',
  'archived',
] as const;
export type StudyStatus = (typeof STUDY_STATUSES)[number];

export const STUDY_ESTIMANDS = ['fixed_suite', 'population'] as const;
export type StudyEstimand = (typeof STUDY_ESTIMANDS)[number];

export const STUDY_CLAIM_DIRECTIONS = ['baseline', 'better', 'safe'] as const;
export type StudyClaimDirection = (typeof STUDY_CLAIM_DIRECTIONS)[number];

export const STUDY_GROUND_TRUTH_SOURCES = [
  'external_cli_grader',
  'maintainer_pr_tests',
  'independent_test_suite',
  'schema_validator',
  'other_non_kit',
] as const;
export type StudyGroundTruthSource = (typeof STUDY_GROUND_TRUTH_SOURCES)[number];

export const STUDY_TASK_ORIGINS = ['from_session', 'from_pr', 'uploaded'] as const;
export type StudyTaskOrigin = (typeof STUDY_TASK_ORIGINS)[number];

export const STUDY_SUBJECT_KINDS = [
  'workflow',
  'workspace_git_folder',
  'uc_volume_artifact',
  'skill',
  'mcp_server',
  'pr_bundle',
  'sessions_only',
  'byo_agent_runtime',
] as const;
export type StudySubjectKind = (typeof STUDY_SUBJECT_KINDS)[number];

export const STUDY_BYO_RUNTIME_KINDS = ['python_sdk', 'cli_binary', 'container_baked'] as const;
export type StudyByoRuntimeKind = (typeof STUDY_BYO_RUNTIME_KINDS)[number];

export const STUDY_BYO_PIN_STRATEGIES = ['custom_image', 'hash_pinned_requirements'] as const;
export type StudyByoPinStrategy = (typeof STUDY_BYO_PIN_STRATEGIES)[number];

export interface StudyByoRuntimeIntake {
  runtime_kind: StudyByoRuntimeKind;
  /** Exact version-pinned SDK spec (e.g., `custom-agent-sdk==1.2.3`); required for `python_sdk`. */
  sdk_package?: string;
  /** 64-hex SHA-256 of the wheel or binary artifact; required when `sdk_package` is set unless lockfile pins hashes. */
  sdk_wheel_sha256?: string;
  /** Optional hash-pinned requirements.lock contents (`pkg==ver --hash=sha256:...`). */
  setup_requirements_lock?: string;
  /** Customer source agent directory or governed UC Volume overlay reference (never committed to git). */
  agent_dir_ref: string;
  /** Direct execve JSON string array (`argv[0]` strictly under `/opt/` or `/usr/local/bin/`, no shell). */
  driver_argv_json: string;
  /** Optional non-secret `KEY=VALUE` environment variables (refuses secret/token/credential names). */
  env_allowlist?: string[];
  /** Optional governed Claude drop-in dir (`5[6-9]-*.json`, excluding `56-trial-attribution.json`). */
  claude_dropins_dir?: string;
  /** Optional governed Claude native subagents dir for cross-runtime generic-factory comparison. */
  subagents_dir?: string;
  /** Optional governed Claude lead instructions file (`CLAUDE.md`) for U + knowledge comparison. */
  instructions_file?: string;
}

export interface StudySubjectInput {
  example_ids: string[];
  /** New interview cases use the reviewed brief. Older imports replay a registered example. */
  example_source?: 'summary';
  subject_kind?: StudySubjectKind;
  subject_ref?: string | null;
  redaction_checked?: boolean;
  byo_runtime?: StudyByoRuntimeIntake | null;
}

/** A proposed study design contains no locks, proof receipts or launch authorization. */
export interface StudyDesign {
  purpose_brief: StudyPurposeBrief;
  value_card: StudyValueCard;
  metrics: StudyMetricTemplateSpec[];
  claims_matrix: StudyClaimsMatrix;
  environment: StudyEnvironmentSpec;
  arms_plan: StudyArmsPlan | null;
}

export interface StudyIntakeProposal {
  design?: StudyDesign;
  readiness?: StudioReadiness;
  studyId: string;
  subject: StudySubjectInput;
  persisted: false;
}

export interface StudyByoExecutionBrief {
  invocation_summary: string;
  gateway_auth_mode: 'sandbox_token_command';
  trajectory_source: '/logs/agent/events.jsonl';
  usage_source: '/logs/agent/usage.json';
  governed_config_volume_root: string;
}

export interface StudyCitation {
  source: string;
  ref: string;
  note?: string;
}

export interface StudyPillar {
  id: string;
  title: string;
  description: string;
  citation?: string;
}

export interface StudyPurposeBrief {
  summary: string;
  /** Requested capabilities only. Availability and proof are checked separately. */
  execution?: StudioExecution;
  citations: StudyCitation[];
  pillars: StudyPillar[];
  out_of_scope: string[];
  discovered_graders?: string[];
  byo_execution_brief?: StudyByoExecutionBrief | null;
}

export interface StudyClaimSpec {
  claim_id: string;
  claim_text: string;
  estimand: StudyEstimand;
  pre_registered_claim: StudyClaimDirection;
  margin?: number | null;
  ground_truth_source: StudyGroundTruthSource;
  ground_truth_ref: string;
  falsifier_rule: string;
  sequence_order: number;
}

/** The customer reviews this definition before the value-card lock. Only the
 * sealed primary cases contribute to the reported acceptance rate. */
export interface StudyBusinessOutcome {
  decision: string;
  unit: string;
  measure: string;
  guardrail: string;
  evidence_needed: string;
  primary_cases: string[];
  target_percent?: number;
}

export interface StudyValueCard {
  business_outcome?: StudyBusinessOutcome;
  claims: StudyClaimSpec[];
  non_productivity_caveat?: string;
  planned_attempts?: number | null;
}

export type MetricParseMode = 'exit_code_binary' | 'json_path_number' | 'json_path_ratio' | 'regex_count';

export interface MetricTemplateCommand {
  argv: string[];
  cwd?: string;
  timeout_sec?: number;
  restore_pristine_paths?: string[];
}

export interface MetricTemplateParse {
  mode: MetricParseMode;
  passed_expr?: string;
  total_expr?: string;
  value_expr?: string;
  pattern?: string;
  on_parse_error?: 'fail_closed' | 'null';
}

export interface StudyMetricTemplateSpec {
  schema_version: 1;
  template_id: string;
  name: string;
  description: string;
  kind: BenchmarkMetricKind;
  direction: BenchmarkMetricDirection;
  range: [number, number];
  unit: string | null;
  gating_threshold?: number | null;
  source: BenchmarkMetricSource;
  provenance?: BenchmarkMetricProvenance;
  command?: MetricTemplateCommand;
  parse?: MetricTemplateParse;
}

export interface StudyTaskProofStatus {
  good: boolean;
  weak: boolean;
  nop: boolean;
  integrity: boolean;
  proof_id?: string | null;
}

export interface StudyClaimsMatrixRow {
  claim_id: string;
  task_slug: string;
  origin: StudyTaskOrigin;
  work_type: string;
  claims_covered: string[];
  prompt_goal: string;
  gating_reward_rule: string;
  /** Legacy tasks omit this field and use every gating metric in the catalog. */
  required_metrics?: string[];
  /** Reviewer context for a case that depends on a published rule. Never part of the trial brief. */
  lookup?: StudyLookup;
  /** Public question contract. Reference values and the location of the key stay with the operator. */
  protected_answer?: ProtectedAnswer;
  question_digest?: string;
  report_only_metrics: string[];
  proof_status?: StudyTaskProofStatus | null;
}

export interface ProtectedAnswer {
  question_id: string;
  answer_type: 'integer' | 'number' | 'string';
  decimals: number;
  source_digest: string;
}

export function validProtectedAnswer(value: unknown): value is ProtectedAnswer {
  return (
    isPlainObject(value) &&
    Object.keys(value).length === 4 &&
    typeof value.question_id === 'string' &&
    STUDY_TASK_SLUG_RE.test(value.question_id) &&
    typeof value.source_digest === 'string' &&
    /^[a-f0-9]{64}$/.test(value.source_digest) &&
    typeof value.decimals === 'number' &&
    Number.isInteger(value.decimals) &&
    (value.answer_type === 'number'
      ? value.decimals >= 0 && value.decimals <= 12
      : (value.answer_type === 'integer' || value.answer_type === 'string') && value.decimals === 0)
  );
}

/** Unmarked data comparisons keep their existing proof and consistency requirements. */
export function protectedQuestions(matrix: StudyClaimsMatrix | null | undefined): boolean {
  const rows = matrix?.rows;
  return (
    !!rows?.length &&
    rows.length >= 7 &&
    rows.length <= 25 &&
    rows.every(
      (r) =>
        validProtectedAnswer(r.protected_answer) &&
        !r.lookup &&
        r.origin === 'uploaded' &&
        r.required_metrics?.length === 1 &&
        r.required_metrics[0] === 'answer_correct' &&
        r.report_only_metrics?.length === 0 &&
        r.gating_reward_rule === 'answer_correct == 1'
    ) &&
    new Set(rows.map((r) => r.protected_answer!.question_id)).size === rows.length
  );
}

export interface StudyLookup {
  metric: string;
  source: string;
  rule: string;
  alternative: string;
}

export interface StudyClaimsMatrix {
  suite_name?: string | null;
  /** Computed from the installed task trees at measurement lock. Never accepted from draft input. */
  sealed_suite_digest?: string;
  /** A reviewed, descriptive measurement. Only the server can add this at seal time. */
  measurement_mode?: 'pilot';
  /** Server-maintained origin of an editable recipe copy. Never a proof receipt. */
  reused_suite?: string;
  rows: StudyClaimsMatrixRow[];
}

/** A source-dependent study uses the other tasks as controls. A free-text
 * work label cannot override this role. Use the same test before and after lock. */
export function primaryCasesMatch(outcome: StudyBusinessOutcome, matrix: StudyClaimsMatrix | null) {
  const rows = matrix?.rows ?? [];
  const byName = new Map(rows.map((row) => [row.task_slug, row]));
  const hasLookups = rows.some((row) => row.lookup);
  const goals = new Set<string>();
  if (byName.size !== rows.length) return false;
  return outcome.primary_cases.every((name) => {
    const task = byName.get(name);
    if (
      !task?.required_metrics?.length ||
      (hasLookups && !task.lookup) ||
      /^(control|diagnostic|paraphrase|rephrase|repeat|permission check)$/i.test(task.work_type.trim())
    )
      return false;
    const goal = task.prompt_goal.toLowerCase().trim().replace(/\s+/g, ' ');
    if (!goal || goals.has(goal)) return false;
    goals.add(goal);
    return true;
  });
}

export function validRequiredMetrics(
  required: unknown,
  reportOnly: readonly string[],
  catalog?: readonly StudyMetricTemplateSpec[]
): required is string[] {
  if (!Array.isArray(required) || !required.length || required.length > MAX_REQUESTED_METRICS) return false;
  if (new Set(required).size !== required.length) return false;
  for (const name of required) {
    if (typeof name !== 'string' || !METRIC_NAME_RE.test(name) || reportOnly.includes(name)) return false;
    if (catalog && !catalog.some((metric) => metric.name === name && metric.kind === 'gating')) return false;
  }
  return (
    !catalog || reportOnly.every((name) => catalog.some((metric) => metric.name === name && metric.kind !== 'gating'))
  );
}

// The same rule must be reviewable before drafting and enforceable at seal.
// A legacy row without links uses every gating metric, never the report-only ones.
export function requiredMetricRule(
  required: readonly string[] | undefined,
  catalog: readonly StudyMetricTemplateSpec[]
): string | null {
  const names = required === undefined ? catalog.filter((m) => m.kind === 'gating').map((m) => m.name) : required;
  if (!Array.isArray(names) || !names.length) return null;
  const terms: string[] = [];
  for (const name of names) {
    const metric = catalog.find((m) => m.name === name && m.kind === 'gating');
    if (!metric) return null;
    if (metric.source === 'tests') terms.push(`${name} == 1`);
    else if (metric.source === 'collector' && Number.isFinite(metric.gating_threshold)) {
      const operator = metric.direction === 'higher_is_better' ? '>=' : '<=';
      terms.push(`${name} ${operator} ${metric.gating_threshold}`);
    } else return null;
  }
  return terms.join(' && ');
}

export function matchesRequiredRule(
  row: Pick<StudyClaimsMatrixRow, 'required_metrics' | 'gating_reward_rule' | 'origin'>,
  catalog: readonly StudyMetricTemplateSpec[]
) {
  const expected = requiredMetricRule(row.required_metrics, catalog);
  if (!expected || typeof row.gating_reward_rule !== 'string') return false;
  if (row.gating_reward_rule === expected) return true;
  // Older PR collectors explicitly name Harbor's intrinsic test gate and
  // write decimal thresholds with trailing zeroes. Accept only equivalent rules.
  if (!expected.includes(' >= ') && !expected.includes(' <= ')) return false;
  const terms = row.gating_reward_rule.split(' && ').map((term) => {
    const decimal = /^([a-z0-9_]+ (?:>=|<=|==) -?\d+)\.(\d+)$/.exec(term);
    if (!decimal) return term;
    const fraction = decimal[2].replace(/0+$/, '');
    return decimal[1] + (fraction ? '.' + fraction : '');
  });
  if (row.origin === 'from_pr' && terms[0] === 'tests_pass == 1' && !catalog.some((m) => m.name === 'tests_pass'))
    terms.shift();
  return terms.join(' && ') === expected;
}

export function studyTaskDraftMetrics(
  task: StudyClaimsMatrixRow,
  catalog: readonly StudyMetricTemplateSpec[] | null
): StudyMetricTemplateSpec[] | null {
  if (!catalog?.length || !Array.isArray(task.report_only_metrics) || task.required_metrics === null) return null;
  const required =
    task.required_metrics ?? catalog.filter((metric) => metric.kind === 'gating').map((metric) => metric.name);
  if (
    !validRequiredMetrics(required, task.report_only_metrics, catalog) ||
    task.gating_reward_rule !== requiredMetricRule(required, catalog)
  )
    return null;
  const linked = [...required, ...task.report_only_metrics];
  if (new Set(linked).size !== linked.length || linked.length > MAX_REQUESTED_METRICS) return null;
  const metrics = catalog.filter((metric) => linked.includes(metric.name));
  return metrics.length === linked.length &&
    new Set(metrics.map((m) => m.name)).size === metrics.length &&
    metrics.every(
      (m) =>
        m.source === 'tests' &&
        m.range[0] === 0 &&
        m.range[1] === 1 &&
        m.gating_threshold == null &&
        !m.provenance &&
        !m.command &&
        !m.parse
    )
    ? metrics
    : null;
}

export interface StudyByoWheelPin {
  package_spec: string;
  volume_path: string;
  sha256: string;
}

export interface StudyByoRuntimePin {
  strategy: StudyByoPinStrategy;
  /** Exact `pkg==version` + 64-hex SHA-256 wheel pins (required for `custom_image` when installing SDK wheels). */
  sdk_pins?: StudyByoWheelPin[];
  /** Governed UC Volume path to hash-pinned `requirements.lock` (required for `hash_pinned_requirements`). */
  setup_requirements_path?: string;
  /** Optional inline lockfile text verified at Step 6 before staging onto `study_config`. */
  setup_requirements_lock?: string;
  /** Optional governed UC Volume wheelhouse directory (`--find-links`). */
  pip_find_links_dir?: string;
  /** Governed UC Volume directory holding staged agent config & driver (`/Volumes/<cat>/cap_evals/study_config/...`). */
  config_dir?: string;
  /** Optional governed UC Volume directory for extra Claude drop-ins (`5[6-9]-*.json`). */
  claude_dropins_dir?: string;
  /** Optional governed UC Volume directory for Claude native subagents (`*.md`). */
  subagents_dir?: string;
  /** Optional governed UC Volume file for Claude lead instructions (`CLAUDE.md`). */
  instructions_file?: string;
}

export interface StudyEnvironmentSpec {
  mode: 'default_ubuntu' | 'custom_image';
  base_image?: string | null;
  image_slug?: string | null;
  change_id?: string | null;
  artifact_registry_uri?: string | null;
  allowed_cli_executables?: string[];
  byo_runtime_pin?: StudyByoRuntimePin | null;
}

export interface StudyArmDraft {
  name: string;
  agent?: 'claude-code' | 'codex' | 'command';
  model?: string;
  skills?: string;
  mcp_servers?: string;
  /** Isolated study candidates only. The SDK and image travel together, separately from MCP tools. */
  runtime_image?: string;
  sdk_package?: string;
  mcp_tools?: string;
  /** Reference to the reviewed environment for both setups. The app accepts no credential fields. */
  reader_pair?: string;
  variant?: string;
  subagents_dir?: string;
  instructions_file?: string;
  claude_dropins_dir?: string;
  command_argv_json?: string;
  command_setup_requirements?: string;
  command_pip_find_links?: string;
  command_config_dir?: string;
  command_env_allowlist?: string[];
  kind?: 'harness' | 'command';
}

export interface StudyByoStagedFileInput {
  /** Relative path within `/Volumes/<catalog>/cap_evals/study_config/byo/<study_id>/<bundle_slug>/`. */
  relPath: string;
  /** UTF-8 file content (never binary, never secret-bearing, validated against G6 + lockfile/dropin rules). */
  content: string;
}

export interface StudyByoConfigStageResult {
  study_id: string;
  bundle_slug: string;
  combined_slug: string;
  root_volume_path: string;
  command_config_dir: string | null;
  command_setup_requirements: string | null;
  claude_dropins_dir: string | null;
  subagents_dir: string | null;
  instructions_file: string | null;
  files: Array<{
    relPath: string;
    volumePath: string;
    bytes: number;
    sha256: string;
  }>;
}

export function isBaselineCard(card?: StudyValueCard | null): boolean {
  return Boolean(card?.claims?.length && card.claims.every((c) => c.pre_registered_claim === 'baseline'));
}

export interface StudyArmsPlan {
  /** Exact display name for the read-only, trial-identity access check. Never a permission grant. */
  ontology_domain?: string;
  /** Omit to inherit the published skills and MCP servers. Applies to all arms. */
  shipped_components?: 'none';
  /** Explicit intent. An empty candidate list by itself is never a valid study plan. */
  baseline_only?: true;
  /** Ordered candidates for a separate report, bound by the Step 7 lock. */
  report_pair?: { reference: string; candidate: string };
  job_key: 'cap_harbor_regression' | 'cap_harbor_codex';
  attempts: number;
  n_concurrent?: number;
  current_model?: string | null;
  /** Codex only. Omit to inherit the Job default for calibration and measurement. */
  reasoning_effort?: 'high';
  arms: StudyArmDraft[];
  estimated_cost_usd?: number | null;
  mde_note?: string | null;
}

// Recognize explicit counts only in study planning text. Task prompts and checks
// may legitimately describe independent retry limits.
const ATTEMPT_WORDS =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(
    ' '
  );
const ATTEMPT_STATEMENTS = [
  /(?<![\w./–—-]|at least |at most |up to |\d to )(\d+|[a-z]+)\s+(?:(?:independent|fresh)\s+)?(?:attempts?|runs?|builds?)\b(?:\s+each\b|\s*(?:\/|per\s+|for each\s+)(?:task|case|scenario|prompt|brief|project)\b)/gi,
  /(?:\bplanned[_ ]attempts|\battempts per task|(?:^|[.;,\n]\s*)attempts)\s*[:=]\s*(\d+)\b(?![-–—])/gi,
  /(?:^|\b(?:plan for|plan:|planned|requested|run|use)\s+)(\d+|[a-z]+)\s+attempts?(?=$|[.,;!])/gi,
];

export function studyAttemptTextError(attempts: number, text: string): string | null {
  for (const pattern of ATTEMPT_STATEMENTS) {
    for (const [, count] of text.matchAll(pattern)) {
      const value = /^\d+$/.test(count) ? Number(count) : ATTEMPT_WORDS.indexOf(count.toLowerCase());
      if (value >= 0 && value !== attempts)
        return `The plan or evidence specifies ${value} attempts but the design uses ${attempts}. Set attempts to the requested count and remove or correct the conflicting count in the text.`;
    }
  }
  return null;
}

export function studyModeError(card: StudyValueCard | null, plan: StudyArmsPlan): string | null {
  if (isBaselineCard(card) !== (plan.baseline_only === true))
    return 'Match the measurement type to the locked Value Card. Reuse the setup in a new study to change the goal.';
  if (plan.baseline_only && (plan.arms.length || plan.report_pair))
    return 'Measure the current setup alone without candidates or a direct comparison.';
  if (card?.planned_attempts != null && card.planned_attempts !== plan.attempts)
    return `Set arms_plan.attempts to ${card.planned_attempts} to match the Value Card (planned_attempts). Reuse the setup in a new study to change a locked count.`;
  return plan.mde_note ? studyAttemptTextError(plan.attempts, plan.mde_note) : null;
}

export interface StudySpecRevision {
  study_id: string;
  revision_num: number;
  status: StudyStatus;
  current_step: number;
  owner_user: string;
  assistant_session_id: string | null;
  subject: StudySubjectInput;
  purpose_brief: StudyPurposeBrief | null;
  value_card: StudyValueCard | null;
  value_card_digest: string | null;
  card_locked_at: string | null;
  card_locked_by: string | null;
  metrics: StudyMetricTemplateSpec[] | null;
  claims_matrix: StudyClaimsMatrix | null;
  environment: StudyEnvironmentSpec | null;
  arms_plan: StudyArmsPlan | null;
  study_lock_digest: string | null;
  study_locked_at: string | null;
  study_locked_by: string | null;
  created_at: string;
}

type ProposalFields = {
  2: 'purpose_brief';
  3: 'value_card';
  4: 'metrics';
  5: 'claims_matrix';
  6: 'environment';
  7: 'arms_plan';
};

export type StudyStepProposal = {
  [Step in keyof ProposalFields]: {
    proposalKind: 'study_step_proposal';
    studyId: string;
    expectedRevision: number;
    persisted: false;
    step: Step;
    field: ProposalFields[Step];
    before: StudySpecRevision[ProposalFields[Step]];
    payload: NonNullable<StudySpecRevision[ProposalFields[Step]]>;
    guardrailsChecked: string[];
    /** Only a first Step 4 draft can include a plan for the same locked claims. */
    proposedTasks?: Step extends 4 ? StudyClaimsMatrix : never;
  };
}[keyof ProposalFields];

export type StudyReadoutResponse =
  | { state: 'unavailable'; studyId: string; reason: string }
  | { state: 'confirmed_empty'; studyId: string }
  | { state: 'partial'; studyId: string; runs: StudyReadoutRun[] }
  | { state: 'query_failed'; studyId: string; reason: string };

export interface StudyTaskObservation {
  name: string;
  checksum: string;
  metrics: string[];
  /** Valid graded attempts for this exact task version in an ordinary matched comparison. */
  pairedOutcome?: { currentPassed: number; currentTrials: number; passed: number; trials: number };
  /** Reconciled standalone counts, with no historical comparison implied. */
  standaloneOutcome?: { passed: number; trials: number };
}

export interface StudyRunEvidence {
  runtimeDigest?: string;
  configDigest?: string;
  wheelhouseDigest?: string;
  requirementsDigest?: string;
  unpinned?: boolean;
  revision: number;
  arm: string;
  suiteDigest: string;
  passRate: number | null;
  baselineRate: number | null;
  delta: number | null;
  low: number | null;
  high: number | null;
  tasks: StudyTaskObservation[];
}

/** Descriptive trial telemetry. No field here establishes a pass, score or comparison. */
export interface StudyObservedSetup {
  /** Uniform runtime settings reported by Harbor, never proof of use. */
  sdkPackage?: string;
  absentSdkPackage?: string;
  runtimeImageDigest?: string;
  ontologyReadOnly?: true;
  /** Verified independent readers for both setups of this sealed revision. */
  readerPairRevision?: number;
  /** Every recorded attempt stopped before agent execution. Includes any automatic retries. */
  startupFailure?: 'sandbox' | 'ontology_discovery';
  /** Current is missing historical results only. Never set for integrity or coverage gaps. */
  noPriorBaseline?: true;
  trials: number;
  harness: string | null;
  harnessVersion: string | null;
  modelService: string | null;
  destinationModels: string[];
  /** Distinct trials with a recorded Gateway destination for their own model service. This can lag the run. */
  gatewayVerifiedTrials: number;
  policyDigestPrefix: string | null;
  /** Null means unknown. Empty lists mean the configuration recorded no entries. */
  skills: string[] | null;
  mcpServers: string[] | null;
  /** Distinct trials, never invocation counts. Missing or incomplete tool lists are unknown. */
  mcpUsage: {
    knownTrials: number;
    usedTrials: number;
    services: Array<{
      name: string;
      trials: number;
      tools: Array<{ name: string; trials: number }>;
    }>;
  } | null;
}

// Apply the same name policy before serving, displaying and exporting observed telemetry.
const observedCredential =
  /(?:^|[._-])(?:(?:dapi|dkea|dose)[\w-]{6,}|github_pat_|gh[pousr]_|sk-|xox[a-z]-|(?:AKIA|ASIA)[a-z0-9]{16})/i;
export function isSafeObservedName(value: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value) &&
    !value.includes('..') &&
    !/^(?:www\.|(?:\d{1,3}\.){3}\d{1,3}$)/i.test(value) &&
    !/[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i.test(value) &&
    !/(?:^|[._-])(?:token|password|passwd|secret|credential|api[_-]?key|bearer)(?:[._-]|$)/i.test(value) &&
    !observedCredential.test(value) &&
    scanTextForSensitiveTerms(value).length === 0
  );
}

export interface StudyReadoutRun {
  integrityReview?: true;
  observedSetup?: StudyObservedSetup;
  originalReference?: true;
  /** An earlier matched run is unavailable or no longer eligible. */
  referenceAfterExclusion?: true;
  /** Mean of observed trials for a declared metric, without using a comparator. */
  referenceMetrics?: Array<{ name: string; mean: number; observed: number; eligible: number }>;
  /** Gate-reported paired task means for this candidate against the same launch's current arm. */
  comparisonMetrics?: Array<{
    name: string;
    baselineMean: number;
    candidateMean: number;
    delta: number;
    low: number | null;
    high: number | null;
    tasks: number;
    candidateTrials: number;
    baselineTrials: number;
  }>;
  pair?: import('./study-pair').StudyPairResult;
  evidence?: StudyRunEvidence;
  runId: string;
  comparison: string;
  verdict: string;
  costUsd: number | null;
}

export interface StudyCalibrationReceipt {
  calibration_id: string;
  study_id: string;
  value_card_digest: string;
  study_lock_digest: string;
  suite_digest: string;
  known_answer_job_run_id: number | null;
  known_answer_fp_upper_bound: number | null;
  known_answer_reference_pass: number | null;
  known_answer_nop_pass: number | null;
  gate_cal_run_id: string | null;
  aa_verdict: string | null;
  known_bad_verdict: string | null;
  known_good_verdict: string | null;
  overall_trust_status: 'pass' | 'warn' | 'fail';
  recorded_at: string;
  recorded_by: string;
}

export interface ProductivityViolation {
  phrase: string;
  reason: string;
}

export interface SensitiveTermFinding {
  category: 'denylist' | 'email' | 'secret' | 'internal_host';
  label: string;
}

export interface LineSensitiveFinding extends SensitiveTermFinding {
  /** 1-based line number where sensitive content was detected; matched value is never echoed. */
  line: number;
}

export type ValidationOutcome<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const FORBIDDEN_PRODUCTIVITY_KEYS = new Set([
  'hours_saved',
  'dev_hourly_rate',
  'roi_multiplier',
  'productivity_multiplier',
  'fte_saved',
]);

const PRODUCTIVITY_PATTERNS: ReadonlyArray<{ re: RegExp; reason: string }> = [
  {
    re: /\bsaves?\s+\d+(?:\.\d+)?\s*(?:hours?|hrs?|minutes?|mins?|days?|weeks?|ftes?)\b/gi,
    reason: 'Assumes time saved without a directly measured wall-clock scope caveat (G2).',
  },
  {
    re: /\b\d+(?:\.\d+)?\s*(?:%|x)\s*(?:faster\s+(?:developers?|engineers?|coding|delivery)|more\s+productive|productivity(?:\s+gain)?|speedup|velocity)\b/gi,
    reason: 'Uses an ungrounded productivity multiplier or velocity claim (G2).',
  },
  {
    re: /\b\d+(?:\.\d+)?\s*%\s*faster\b/gi,
    reason: 'Claims percentage speedup without a directly measured wall-clock metric (G2).',
  },
  {
    re: /\b(?:roi|return\s+on\s+investment)\s*(?:=|of|is|:)\s*\$?\d[\d,]*(?:\.\d+)?/gi,
    reason: 'Claims dollar ROI from assumed developer time (G2).',
  },
  {
    re: /\$\d[\d,]*(?:\.\d+)?\s*(?:saved|per\s+developer|hourly\s+rate|annual\s+savings)/gi,
    reason: 'Claims dollar savings from assumed developer hourly rate (G2).',
  },
  {
    re: /\b(?:hours_saved|dev_hourly_rate|roi_multiplier|productivity_multiplier|fte_saved)\b/gi,
    reason: 'Forbidden productivity-assumption field name (G2).',
  },
];

const CORPORATE_EMAIL_RE = /\b[A-Za-z0-9._%+-]+@(?!example\.(?:com|org|net|invalid)\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const SECRET_PATTERNS: ReadonlyArray<{ re: RegExp; label: string }> = [
  { re: /\bdapi[A-Za-z0-9_-]{8,}\b/, label: 'Databricks token pattern' },
  { re: /\bsk-[A-Za-z0-9_-]{8,}\b/, label: 'API key pattern' },
  { re: /\bAKIA[0-9A-Z]{12,}\b/, label: 'AWS access key pattern' },
  { re: /\bgh[pousr]_[A-Za-z0-9_]{8,}\b/, label: 'GitHub token pattern' },
  { re: /\bxox[a-z]-[A-Za-z0-9-]{8,}\b/, label: 'Slack token pattern' },
  { re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, label: 'JWT token pattern' },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, label: 'PEM private key block' },
];
const INTERNAL_HOST_RE = /\b[a-z0-9-]+\.(?:corp|internal)\b/i;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Deterministic canonical JSON serialization with recursively sorted object keys
 * so Stage 1 (`value_card_digest`) and Stage 2 (`study_lock_digest`) hashes never drift.
 */
export function canonicalJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item === undefined ? null : item)).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec)
    .filter((k) => rec[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(rec[k])}`).join(',')}}`;
}

/**
 * G2 deterministic copy linter: detects assumed hours saved, velocity multipliers, and dollar ROI claims.
 */
export function findProductivityClaimViolations(text: string): ProductivityViolation[] {
  if (typeof text !== 'string' || !text.trim()) return [];
  const findings: ProductivityViolation[] = [];
  for (const { re, reason } of PRODUCTIVITY_PATTERNS) {
    re.lastIndex = 0;
    const match = re.exec(text);
    if (match) {
      findings.push({ phrase: match[0], reason });
    }
  }
  return findings;
}

/**
 * Parses newline-delimited terms from `/Volumes/<catalog>/cap_evals/study_config/scrub_denylist.txt`
 * (ignoring blank lines and `#` comments, capped at MAX_STUDY_DENYLIST_TERMS).
 */
export function parseDenylistText(rawText: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= MAX_STUDY_DENYLIST_TERMS) break;
  }
  return out;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * G6 sensitive-term scanner: combines runtime UC Volume denylist terms with deterministic PII/secret scans.
 * Never echoes raw secret strings in returned findings.
 */
export function scanTextForSensitiveTerms(text: string, denylistTerms: readonly string[] = []): SensitiveTermFinding[] {
  if (typeof text !== 'string' || !text) return [];
  const findings: SensitiveTermFinding[] = [];

  for (const term of denylistTerms) {
    const cleaned = term.trim();
    if (cleaned.length < 2) continue;
    const re = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(cleaned)}(?![A-Za-z0-9])`, 'i');
    if (re.test(text)) {
      findings.push({ category: 'denylist', label: `denylist term (${cleaned.length} chars)` });
    }
  }

  CORPORATE_EMAIL_RE.lastIndex = 0;
  if (CORPORATE_EMAIL_RE.test(text)) {
    findings.push({ category: 'email', label: 'non-example email address' });
  }

  for (const { re, label } of SECRET_PATTERNS) {
    if (re.test(text)) {
      findings.push({ category: 'secret', label });
    }
  }

  if (INTERNAL_HOST_RE.test(text)) {
    findings.push({ category: 'internal_host', label: 'internal corporate hostname (.corp/.internal)' });
  }

  return findings;
}

/**
 * Full-file G6 secret & denylist scanner reporting 1-based line numbers without ever echoing raw matches.
 * Runs over the entire UTF-8 file content before signing or staging onto `study_config`.
 */
export function scanFileContentLineByLineForSensitiveTerms(
  content: string,
  denylistTerms: readonly string[] = []
): LineSensitiveFinding[] {
  if (typeof content !== 'string' || !content) return [];
  const findings: LineSensitiveFinding[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const lineHits = scanTextForSensitiveTerms(lines[i], denylistTerms);
    for (const hit of lineHits) {
      findings.push({ line: i + 1, category: hit.category, label: hit.label });
    }
  }
  if (findings.length === 0) {
    // Belt-and-suspenders whole-buffer check in case a pattern spans line boundaries.
    const wholeHits = scanTextForSensitiveTerms(content, denylistTerms);
    for (const hit of wholeHits) {
      findings.push({ line: 1, category: hit.category, label: hit.label });
    }
  }
  return findings;
}

function containsForbiddenProductivityKeys(value: unknown, trail = ''): string[] {
  const hits: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((item, i) => hits.push(...containsForbiddenProductivityKeys(item, `${trail}[${i}]`)));
    return hits;
  }
  if (!isPlainObject(value)) return hits;
  for (const [k, v] of Object.entries(value)) {
    const nextPath = trail ? `${trail}.${k}` : k;
    if (FORBIDDEN_PRODUCTIVITY_KEYS.has(k.toLowerCase())) {
      hits.push(`Forbidden productivity-assumption field '${nextPath}' (G2).`);
    }
    hits.push(...containsForbiddenProductivityKeys(v, nextPath));
  }
  return hits;
}

const ESTIMAND_SET = new Set<string>(STUDY_ESTIMANDS);
const DIRECTION_SET = new Set<string>(STUDY_CLAIM_DIRECTIONS);
const GROUND_TRUTH_SET = new Set<string>(STUDY_GROUND_TRUTH_SOURCES);

const OUTCOME_TEXT = { decision: 500, unit: 100, measure: 240, guardrail: 500, evidence_needed: 500 } as const;

export function validateBusinessOutcome(raw: unknown): StudyBusinessOutcome | null {
  if (!isPlainObject(raw)) return null;
  const { primary_cases, target_percent } = raw;
  if (
    Object.keys(raw).some(
      (k) => !Object.prototype.hasOwnProperty.call(OUTCOME_TEXT, k) && k !== 'primary_cases' && k !== 'target_percent'
    ) ||
    !Array.isArray(primary_cases) ||
    !primary_cases.length ||
    !primary_cases.every(
      (slug: unknown): slug is string => typeof slug === 'string' && STUDY_TASK_SLUG_RE.test(slug)
    ) ||
    new Set(primary_cases).size !== primary_cases.length ||
    (target_percent !== undefined &&
      (typeof target_percent !== 'number' ||
        !Number.isFinite(target_percent) ||
        target_percent < 0 ||
        target_percent > 100))
  )
    return null;
  const fields = {} as Pick<StudyBusinessOutcome, keyof typeof OUTCOME_TEXT>;
  for (const key of Object.keys(OUTCOME_TEXT) as (keyof typeof OUTCOME_TEXT)[]) {
    const text = raw[key];
    if (
      typeof text !== 'string' ||
      !text.trim() ||
      Array.from(text).length > OUTCOME_TEXT[key] ||
      /[\p{Cc}\p{Cf}]/u.test(text) ||
      findProductivityClaimViolations(text).length ||
      scanTextForSensitiveTerms(text).length
    )
      return null;
    fields[key] = text.trim();
  }
  return { ...fields, primary_cases: [...primary_cases], ...(target_percent !== undefined && { target_percent }) };
}

/** G1 + G2 validator for Step 3 before locking the value card. */
export function validateStudyCardInput(raw: unknown): ValidationOutcome<StudyValueCard> {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['value_card must be a JSON object.'] };
  }
  errors.push(...containsForbiddenProductivityKeys(raw, 'value_card'));
  const business = raw.business_outcome === undefined ? undefined : validateBusinessOutcome(raw.business_outcome);
  if (business === null)
    errors.push(
      'Check the business decision, unit, measure, guardrail, missing evidence and unique primary cases. A target must be between 0 and 100 percent.'
    );

  const rawClaims = raw.claims;
  if (!Array.isArray(rawClaims) || rawClaims.length === 0) {
    errors.push('value_card.claims must include at least one falsifiable claim (G1).');
    return { ok: false, errors };
  }
  if (rawClaims.length > MAX_STUDY_CLAIMS) {
    errors.push(`value_card.claims supports at most ${MAX_STUDY_CLAIMS} claims.`);
  }

  const seenIds = new Set<string>();
  const normalizedClaims: StudyClaimSpec[] = [];

  for (let i = 0; i < rawClaims.length; i += 1) {
    const item: unknown = rawClaims[i];
    if (!isPlainObject(item)) {
      errors.push(`claims[${i}] must be an object.`);
      continue;
    }
    const claimId = typeof item.claim_id === 'string' ? item.claim_id.trim() : '';
    if (!claimId || !STUDY_CLAIM_ID_RE.test(claimId)) {
      errors.push(`claims[${i}].claim_id must match ${STUDY_CLAIM_ID_RE.source}.`);
    } else if (seenIds.has(claimId)) {
      errors.push(`Duplicate claim_id '${claimId}'.`);
    } else {
      seenIds.add(claimId);
    }

    const claimText = typeof item.claim_text === 'string' ? item.claim_text.trim() : '';
    if (!claimText) {
      errors.push(`claims[${i}].claim_text is required (G1).`);
    } else if (claimText.length > MAX_STUDY_CLAIM_TEXT_CHARS) {
      errors.push(`claims[${i}].claim_text must be <= ${MAX_STUDY_CLAIM_TEXT_CHARS} characters.`);
    } else {
      for (const v of findProductivityClaimViolations(claimText)) {
        errors.push(`claims[${i}].claim_text violates G2 (${JSON.stringify(v.phrase)}): ${v.reason}`);
      }
    }

    const estimand = typeof item.estimand === 'string' ? item.estimand.trim() : '';
    if (!ESTIMAND_SET.has(estimand)) {
      errors.push(`claims[${i}].estimand must be 'fixed_suite' or 'population' (G1).`);
    }

    const direction = typeof item.pre_registered_claim === 'string' ? item.pre_registered_claim.trim() : '';
    if (!DIRECTION_SET.has(direction)) {
      errors.push(`claims[${i}].pre_registered_claim must be 'baseline', 'better' or 'safe' (G1).`);
    }

    let margin: number | null | undefined;
    if (direction === 'baseline' && item.margin != null) {
      errors.push('A first measurement has no comparison margin.');
    } else if (direction === 'safe') {
      if (typeof item.margin !== 'number' || !Number.isFinite(item.margin) || item.margin <= 0 || item.margin >= 1) {
        errors.push(`claims[${i}].margin must be a finite number strictly between 0 and 1 when claim is 'safe' (G1).`);
      } else {
        margin = item.margin;
      }
    } else if (item.margin !== undefined && item.margin !== null) {
      if (typeof item.margin !== 'number' || !Number.isFinite(item.margin)) {
        errors.push(`claims[${i}].margin must be a finite number or null.`);
      } else {
        margin = item.margin;
      }
    }

    const gtSource = typeof item.ground_truth_source === 'string' ? item.ground_truth_source.trim() : '';
    if (!GROUND_TRUTH_SET.has(gtSource)) {
      errors.push(`claims[${i}].ground_truth_source must be a valid non-kit ground truth source (G1).`);
    }

    const gtRef = typeof item.ground_truth_ref === 'string' ? item.ground_truth_ref.trim() : '';
    if (!gtRef) {
      errors.push(`claims[${i}].ground_truth_ref is required before locking Value Card (G1).`);
    }

    const falsifier = typeof item.falsifier_rule === 'string' ? item.falsifier_rule.trim() : '';
    if (!falsifier) {
      errors.push(`claims[${i}].falsifier_rule is required before locking Value Card (G1).`);
    }

    const seq =
      typeof item.sequence_order === 'number' && Number.isInteger(item.sequence_order) ? item.sequence_order : i + 1;
    if (seq < 1 || seq > MAX_STUDY_CLAIMS) {
      errors.push(`claims[${i}].sequence_order must be an integer in 1..${MAX_STUDY_CLAIMS}.`);
    }

    normalizedClaims.push({
      claim_id: claimId,
      claim_text: claimText,
      estimand: estimand as StudyEstimand,
      pre_registered_claim: direction as StudyClaimDirection,
      ...(margin !== undefined ? { margin } : {}),
      ground_truth_source: gtSource as StudyGroundTruthSource,
      ground_truth_ref: gtRef,
      falsifier_rule: falsifier,
      sequence_order: seq,
    });
  }

  if (
    normalizedClaims.some((c) => c.pre_registered_claim === 'baseline') &&
    normalizedClaims.some((c) => c.pre_registered_claim !== 'baseline')
  ) {
    errors.push('Choose a first measurement for all criteria or compare configurations for all criteria.');
  }
  let nonProductivityCaveat: string | undefined;
  if (raw.non_productivity_caveat !== undefined && raw.non_productivity_caveat !== null) {
    if (typeof raw.non_productivity_caveat !== 'string') {
      errors.push('value_card.non_productivity_caveat must be a string.');
    } else {
      nonProductivityCaveat = raw.non_productivity_caveat.trim();
      for (const v of findProductivityClaimViolations(nonProductivityCaveat)) {
        errors.push(`value_card.non_productivity_caveat violates G2 (${JSON.stringify(v.phrase)}): ${v.reason}`);
      }
    }
  }

  let plannedAttempts: number | null | undefined;
  if (raw.planned_attempts !== undefined && raw.planned_attempts !== null) {
    if (
      typeof raw.planned_attempts !== 'number' ||
      !Number.isInteger(raw.planned_attempts) ||
      raw.planned_attempts < 1 ||
      raw.planned_attempts > MAX_STUDY_ATTEMPTS
    ) {
      errors.push(`value_card.planned_attempts must be an integer between 1 and ${MAX_STUDY_ATTEMPTS}.`);
    } else {
      plannedAttempts = raw.planned_attempts;
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      claims: normalizedClaims,
      ...(business && { business_outcome: business }),
      ...(nonProductivityCaveat !== undefined ? { non_productivity_caveat: nonProductivityCaveat } : {}),
      ...(plannedAttempts !== undefined ? { planned_attempts: plannedAttempts } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Single-source G3 collector executable & interpreter argv validator
// (shared by server/metric-template.ts and client/src/lib/studies.ts)
// ---------------------------------------------------------------------------

export const BUILTIN_ALLOWED_EXECUTABLES: ReadonlySet<string> = new Set([
  'pytest',
  'ruff',
  'mypy',
  'flake8',
  'bandit',
  'databricks',
  'sqlfluff',
  'dbt',
  'go',
  'cargo',
  'npm',
  'node',
  'python3',
]);

export const BANNED_SHELL_EXECUTABLES: ReadonlySet<string> = new Set([
  // Shells
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'ksh',
  'csh',
  'tcsh',
  // Exec-wrappers & launchers
  'env',
  'xargs',
  'find',
  'awk',
  'gawk',
  'mawk',
  'nawk',
  'sed',
  'eval',
  'exec',
  'su',
  'sudo',
  'chroot',
  'timeout',
  'stdbuf',
  'nice',
  'nohup',
  'strace',
  'ltrace',
  'time',
  'watch',
  // Interpreter aliases, package runners & scripting runtimes
  'python',
  'python2',
  'pypy',
  'pypy3',
  'nodejs',
  'npx',
  'bun',
  'deno',
  'uv',
  'uvx',
  'pip',
  'pip3',
  'pipx',
  'poetry',
  'conda',
  'mamba',
  'perl',
  'ruby',
  'php',
  'lua',
  'luajit',
  'tclsh',
  'wish',
  'rscript',
  'julia',
  'make',
  'cmake',
  'docker',
  'podman',
  'kubectl',
  'curl',
  'wget',
  'ssh',
  'scp',
  'rsync',
  'nc',
  'ncat',
  'socat',
]);

const BANNED_INTERPRETER_ALIAS_PATTERNS: readonly RegExp[] = [
  /^python[0-9.]*$/,
  /^pypy[0-9.]*$/,
  /^node(?:js)?[0-9.]*$/,
  /^pip[0-9.]*$/,
  /^perl[0-9.]*$/,
  /^ruby[0-9.]*$/,
  /^php[0-9.]*$/,
  /^lua(?:jit)?[0-9.]*$/,
];

/** Closed zero-argument pre-script flags allowed on `python3` before the `/tests/...` script path. */
export const ALLOWED_PYTHON3_PRE_SCRIPT_FLAGS: ReadonlySet<string> = new Set([
  '-B',
  '-E',
  '-I',
  '-O',
  '-OO',
  '-P',
  '-s',
  '-S',
  '-u',
  '-v',
  '-q',
]);

/** Closed zero-argument pre-script flags allowed on `node` before the `/tests/...` script path. */
export const ALLOWED_NODE_PRE_SCRIPT_FLAGS: ReadonlySet<string> = new Set([
  '--no-warnings',
  '--no-deprecation',
  '--trace-warnings',
  '--enable-source-maps',
]);

const SAFE_EXECUTABLE_BASENAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Returns true if `bin` is an unconditionally banned shell, exec-wrapper, or interpreter alias
 * (including versioned aliases such as `python3.12`, `python2`, `nodejs`, `pip3.11`).
 * Exact `'python3'` and `'node'` return false here because they are governed by strict
 * pre-script closed-flag + `/tests/` script validation in `validateG3CollectorArgv`.
 */
export function isBannedG3Executable(bin: string): boolean {
  const lower = bin.trim().toLowerCase();
  if (!lower) return true;
  if (lower === 'python3' || lower === 'node') return false;
  if (BANNED_SHELL_EXECUTABLES.has(lower)) return true;
  return BANNED_INTERPRETER_ALIAS_PATTERNS.some((re) => re.test(lower));
}

export function isSafeTestsScriptPath(arg: string): boolean {
  if (!arg.startsWith('/tests/')) return false;
  if (arg.includes('..') || arg.includes('\0') || arg.includes('\\')) return false;
  return arg.length > '/tests/'.length && arg.length <= 240;
}

/**
 * Deterministic G3 validation of `command.argv` for collector metrics:
 * - Closed executable allowlist (built-ins + Step 6 subject-pinned basenames, excluding all banned shells,
 *   exec-wrappers, and interpreter aliases).
 * - For `python3` and `node`: ONLY a closed set of zero-argument flags may appear before the script;
 *   `--` before the script is refused; the FIRST non-flag token MUST pass `isSafeTestsScriptPath`;
 *   tokens AFTER the script are script arguments (so legitimate post-script flags like `-p` are allowed).
 */
export function validateG3CollectorArgv(
  argv: readonly string[],
  subjectAllowedExecutables: readonly string[] = []
): string[] {
  const errors: string[] = [];
  if (argv.length === 0 || !argv[0]) {
    errors.push('command.argv must be a non-empty array of non-empty strings (G3).');
    return errors;
  }

  const allowedBins = new Set<string>(BUILTIN_ALLOWED_EXECUTABLES);
  for (const extra of subjectAllowedExecutables) {
    const clean = typeof extra === 'string' ? extra.trim() : '';
    if (clean && SAFE_EXECUTABLE_BASENAME_RE.test(clean) && !isBannedG3Executable(clean)) {
      allowedBins.add(clean);
    }
  }

  const bin = argv[0];
  const binLower = bin.toLowerCase();
  if (bin.includes('/') || bin.includes('\\') || bin.includes('..')) {
    errors.push(`command.argv[0] (${JSON.stringify(bin)}) must be a bare executable basename, never a path (G3).`);
    return errors;
  }
  if (isBannedG3Executable(binLower)) {
    errors.push(
      `command.argv[0] (${JSON.stringify(bin)}) is unconditionally banned as a shell, exec-wrapper, or interpreter alias (G3).`
    );
    return errors;
  }
  if (!allowedBins.has(bin)) {
    errors.push(
      `command.argv[0] (${JSON.stringify(bin)}) is not in the closed executable allowlist or Step 6 environment manifest (G3).`
    );
    return errors;
  }

  if (binLower === 'python3' || binLower === 'node') {
    const allowedPreFlags = binLower === 'python3' ? ALLOWED_PYTHON3_PRE_SCRIPT_FLAGS : ALLOWED_NODE_PRE_SCRIPT_FLAGS;
    let scriptIdx = -1;
    for (let i = 1; i < argv.length; i += 1) {
      const tok = argv[i];
      if (tok === '--') {
        errors.push(`Interpreter '${bin}' refuses '--' before the /tests/ script path (G3).`);
        return errors;
      }
      if (tok.startsWith('-')) {
        if (!allowedPreFlags.has(tok)) {
          errors.push(
            `Interpreter '${bin}' refuses pre-script flag ${JSON.stringify(tok)} (G3); only closed zero-argument flags are allowed before the /tests/ script.`
          );
        }
        continue;
      }
      scriptIdx = i;
      break;
    }

    if (scriptIdx === -1 || !isSafeTestsScriptPath(argv[scriptIdx])) {
      errors.push(
        `Interpreter '${bin}' requires the first non-flag token to be an explicit script path under /tests/ (never /app/ or '..') (G3).`
      );
    }
  }

  return errors;
}

// ---------------------------------------------------------------------------
// Single-source P3-4 BYO Agent / Runtime validators & canonical 4-arm builder
// (shared by server/studies.ts, server/assistant/study-tools.ts, client/src/lib/studies.ts)
// ---------------------------------------------------------------------------

export const BYO_SHA256_RE = /^[0-9a-f]{64}$/;
export const BYO_EXACT_PKG_PIN_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}(?:\[[A-Za-z0-9._,-]+\])?==[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
export const BYO_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const BYO_BUNDLE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
export const BYO_COMBINED_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const BYO_CLAUDE_DROPIN_NAME_RE = /^5[6-9]-[A-Za-z0-9._-]+\.json$/;
export const BYO_RESERVED_CLAUDE_DROPIN_NAMES: ReadonlySet<string> = new Set(['56-trial-attribution.json']);
export const BYO_SUBAGENT_FILENAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}\.md$/;

export const BYO_SHELL_BASENAMES: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'ksh',
  'csh',
  'tcsh',
  'fish',
  'ash',
]);

export const BYO_SECRET_ENV_SUBSTRINGS: readonly string[] = [
  'TOKEN',
  'SECRET',
  'KEY',
  'PASSWORD',
  'PASSWD',
  'CREDENTIAL',
  'AUTH',
  'BEARER',
  'COOKIE',
  'PRIVATE',
];

const BYO_FORBIDDEN_REQ_RE =
  /(^|\s)(-e|--editable|--extra-index-url|--trusted-host|git\+|hg\+|svn\+|bzr\+|https?:\/\/|file:)/i;
const BYO_HASH_PIN_RE = /--hash=sha256:([0-9a-f]{64})(?:\s|$)/i;
const BYO_IMAGE_DIGEST_RE = /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/;
const BYO_VOLUME_PATH_RE =
  /^\/Volumes\/[A-Za-z0-9_]+\/(?:cap_evals\/study_config|cap_ops\/inputs\/[a-z0-9_-]+\/[0-9a-f]{64})\/[A-Za-z0-9._/@+-]+$/;

function normalizePosixPath(p: string): string {
  const parts = p.split('/');
  const out: string[] = [];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      out.pop();
    } else {
      out.push(seg);
    }
  }
  return `/${out.join('/')}`;
}

/**
 * Validates an exact SDK package pin (`name==version`) plus 64-hex SHA-256 digest.
 * Blocks unpinned specs, range specifiers (`>=`, `~=`, `!=`, `*`), URLs/VCS, and missing/malformed SHA-256.
 */
export function validateByoSdkPin(pkgSpec: string, sha256: string, fieldPrefix = 'sdk_package'): string[] {
  const errors: string[] = [];
  const trimmedPkg = pkgSpec.trim();
  const trimmedSha = sha256.trim().toLowerCase();
  if (!trimmedPkg) {
    errors.push(`${fieldPrefix} must specify an exact pinned version (name==x.y.z); unpinned SDKs are blocked.`);
  } else if (BYO_FORBIDDEN_REQ_RE.test(trimmedPkg)) {
    errors.push(`${fieldPrefix} refuses editable, VCS, or URL directives (${JSON.stringify(trimmedPkg)}).`);
  } else if (!BYO_EXACT_PKG_PIN_RE.test(trimmedPkg)) {
    errors.push(
      `${fieldPrefix} (${JSON.stringify(trimmedPkg)}) must use an exact '==' version pin (e.g., my-sdk==1.2.3); ranges and unpinned specs are blocked.`
    );
  }
  if (!BYO_SHA256_RE.test(trimmedSha)) {
    errors.push(`${fieldPrefix} requires a 64-hex SHA-256 digest; unpinned SDKs are blocked.`);
  }
  return errors;
}

/**
 * Mirrors `evals/harbor/cap_harbor/command_agent.py::validate_requirements_lock` plus exact `==` version pins:
 * every non-comment logical line must pin `pkg==version` with `--hash=sha256:<64-hex>` and zero pip options/URLs.
 */
export function validateByoRequirementsLock(rawText: string, fieldLabel = 'setup_requirements_lock'): string[] {
  const errors: string[] = [];
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return [`${fieldLabel} is empty; provide hash-pinned requirements (pkg==version --hash=sha256:...).`];
  }
  const logicalLines: string[] = [];
  let buf = '';
  for (const raw of rawText.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) {
      if (buf) {
        logicalLines.push(buf);
        buf = '';
      }
      continue;
    }
    if (line.endsWith('\\')) {
      buf = `${buf} ${line.slice(0, -1).trim()}`.trim();
      continue;
    }
    logicalLines.push(buf ? `${buf} ${line}`.trim() : line);
    buf = '';
  }
  if (buf) logicalLines.push(buf);
  if (logicalLines.length === 0) {
    return [`${fieldLabel} has no requirement entries.`];
  }
  for (let i = 0; i < logicalLines.length; i += 1) {
    const line = logicalLines[i];
    if (BYO_FORBIDDEN_REQ_RE.test(line)) {
      errors.push(`${fieldLabel} line ${i + 1} contains forbidden VCS, editable, or URL directive.`);
      continue;
    }
    if (line.startsWith('-')) {
      errors.push(
        `${fieldLabel} line ${i + 1} refuses pip option lines (only exact pkg==ver --hash=sha256:... allowed).`
      );
      continue;
    }
    if (!BYO_HASH_PIN_RE.test(line)) {
      errors.push(`${fieldLabel} line ${i + 1} is missing a 64-hex --hash=sha256: pin (unpinned SDKs are blocked).`);
    }
    const pkgToken = line.split(/\s+/)[0] ?? '';
    if (!BYO_EXACT_PKG_PIN_RE.test(pkgToken)) {
      errors.push(
        `${fieldLabel} line ${i + 1} (${JSON.stringify(pkgToken)}) must pin an exact version with '==' (no ranges or unpinned specs).`
      );
    }
  }
  return errors;
}

/**
 * Mirrors `broker.ts:validateCommandArgvJson` & `command_agent.py:validate_command_argv`:
 * strict JSON `string[]`, `argv[0]` under `/opt/` or `/usr/local/bin/`, no `..`, no shell basenames, no control chars.
 */
export function validateByoDriverArgvJson(raw: string, fieldLabel = 'command_argv_json'): string[] {
  if (typeof raw !== 'string' || !raw.trim()) {
    return [`${fieldLabel} must be a non-empty JSON array of strings.`];
  }
  if (raw.length > 2048) {
    return [`${fieldLabel} exceeds 2048 character limit.`];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return [
      `${fieldLabel} must be valid JSON (e.g., ["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]).`,
    ];
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 32) {
    return [`${fieldLabel} must be a JSON array of 1..32 non-empty strings.`];
  }
  for (let i = 0; i < parsed.length; i += 1) {
    const item: unknown = parsed[i];
    if (typeof item !== 'string' || item.length === 0) {
      return [`${fieldLabel}[${i}] must be a non-empty string.`];
    }
    if (item.includes('\0') || item.includes('\n') || item.includes('\r')) {
      return [`${fieldLabel}[${i}] cannot contain NUL or newline characters.`];
    }
  }
  const exe = parsed[0] as string;
  if (!exe.startsWith('/') || exe.includes('\\')) {
    return [`${fieldLabel}[0] (${JSON.stringify(exe)}) must be an absolute POSIX path under /opt/ or /usr/local/bin/.`];
  }
  if (exe.split('/').includes('..')) {
    return [`${fieldLabel}[0] (${JSON.stringify(exe)}) must not contain '..' path segments.`];
  }
  const norm = normalizePosixPath(exe);
  const parts = norm.split('/').filter(Boolean);
  const underOpt = parts.length >= 2 && parts[0] === 'opt';
  const underUsrLocalBin = parts.length >= 4 && parts[0] === 'usr' && parts[1] === 'local' && parts[2] === 'bin';
  if (!underOpt && !underUsrLocalBin) {
    return [
      `${fieldLabel}[0] (${JSON.stringify(exe)}) must reside under /opt/ or /usr/local/bin/ (shell commands are blocked).`,
    ];
  }
  const base = parts[parts.length - 1]?.toLowerCase() ?? '';
  if (!base || BYO_SHELL_BASENAMES.has(base)) {
    return [`${fieldLabel}[0] cannot invoke a shell executable (${JSON.stringify(base)}).`];
  }
  return [];
}

/**
 * Mirrors `broker.ts:validateCommandEnvAllowlist` & `command_agent.py:validate_env_allowlist`:
 * accepts `string[]` of non-secret `KEY=VALUE` entries and blocks secret key names & inline secret values.
 */
export function validateByoEnvAllowlist(items: unknown, fieldLabel = 'command_env_allowlist'): string[] {
  if (items === undefined || items === null) return [];
  if (!Array.isArray(items) || items.length > 32 || !items.every((x): x is string => typeof x === 'string')) {
    return [`${fieldLabel} must be an array of at most 32 KEY=VALUE strings.`];
  }
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const rawEntry of items) {
    const entry = rawEntry.trim();
    if (!entry) continue;
    if (entry.includes('\0') || entry.includes('\n') || entry.includes('\r')) {
      errors.push(`${fieldLabel} entries cannot contain NUL or newline characters.`);
      continue;
    }
    const eqIdx = entry.indexOf('=');
    if (eqIdx <= 0) {
      errors.push(`${fieldLabel} entry must use KEY=VALUE format.`);
      continue;
    }
    const key = entry.slice(0, eqIdx);
    const val = entry.slice(eqIdx + 1);
    if (!BYO_ENV_NAME_RE.test(key)) {
      errors.push(`${fieldLabel} contains invalid POSIX variable name ${JSON.stringify(key)}.`);
      continue;
    }
    const upper = key.toUpperCase();
    if (BYO_SECRET_ENV_SUBSTRINGS.some((sub) => upper.includes(sub))) {
      errors.push(
        `${fieldLabel} refuses secret/credential variable ${JSON.stringify(key)} (use SANDBOX_TOKEN_COMMAND, never inline secrets).`
      );
      continue;
    }
    const secretHits = scanTextForSensitiveTerms(val);
    if (secretHits.some((h) => h.category === 'secret')) {
      errors.push(`${fieldLabel} value for ${JSON.stringify(key)} appears to contain an inline secret or token.`);
      continue;
    }
    if (seen.has(key)) {
      errors.push(`${fieldLabel} contains duplicate variable ${JSON.stringify(key)}.`);
      continue;
    }
    seen.add(key);
  }
  return errors;
}

/**
 * Validates that a governed BYO / overlay path lives under `/Volumes/<catalog>/cap_evals/study_config/...`
 * or `/Volumes/<catalog>/cap_ops/inputs/<env>/<64-hex>/...` with zero traversal.
 */
export function validateByoGovernedOverlayPath(rawPath: string, fieldLabel: string): string | null {
  const cleaned = rawPath.trim();
  if (!cleaned) return `${fieldLabel} is required.`;
  if (cleaned.length > 300) return `${fieldLabel} exceeds 300 characters.`;
  if (cleaned.endsWith('/') || cleaned.includes('\\') || cleaned.includes('\0')) {
    return `${fieldLabel} must be a canonical POSIX UC Volume path without trailing slash.`;
  }
  if (cleaned.split('/').includes('..') || cleaned.split('/').includes('.')) {
    return `${fieldLabel} must not contain '.' or '..' traversal segments.`;
  }
  if (!BYO_VOLUME_PATH_RE.test(cleaned)) {
    return `${fieldLabel} must reside under /Volumes/<catalog>/cap_evals/study_config/... or /Volumes/<catalog>/cap_ops/inputs/<env>/<digest>/...`;
  }
  return null;
}

export function validateByoRuntimeIntake(raw: unknown): ValidationOutcome<StudyByoRuntimeIntake> {
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['byo_runtime must be a JSON object.'] };
  }
  const errors: string[] = [];
  const runtimeKind = typeof raw.runtime_kind === 'string' ? raw.runtime_kind.trim() : '';
  if (!(STUDY_BYO_RUNTIME_KINDS as readonly string[]).includes(runtimeKind)) {
    errors.push(`byo_runtime.runtime_kind must be one of ${STUDY_BYO_RUNTIME_KINDS.join(', ')}.`);
  }
  const agentDirRef = typeof raw.agent_dir_ref === 'string' ? raw.agent_dir_ref.trim() : '';
  if (!agentDirRef) {
    errors.push('byo_runtime.agent_dir_ref is required (workspace folder or study_config volume reference).');
  } else if (agentDirRef.split('/').includes('..') || agentDirRef.includes('\0')) {
    errors.push("byo_runtime.agent_dir_ref must not contain '..' traversal.");
  }
  const driverArgv = typeof raw.driver_argv_json === 'string' ? raw.driver_argv_json.trim() : '';
  errors.push(...validateByoDriverArgvJson(driverArgv, 'byo_runtime.driver_argv_json'));

  const sdkPkg = typeof raw.sdk_package === 'string' ? raw.sdk_package.trim() : '';
  const sdkSha = typeof raw.sdk_wheel_sha256 === 'string' ? raw.sdk_wheel_sha256.trim().toLowerCase() : '';
  const reqLock = typeof raw.setup_requirements_lock === 'string' ? raw.setup_requirements_lock.trim() : '';

  if (runtimeKind === 'python_sdk') {
    if (!sdkPkg && !reqLock) {
      errors.push(
        'python_sdk runtime requires either an exact sdk_package + 64-hex sdk_wheel_sha256 or a hash-pinned setup_requirements_lock.'
      );
    }
  }
  if (sdkPkg || sdkSha) {
    errors.push(...validateByoSdkPin(sdkPkg, sdkSha, 'byo_runtime.sdk_package'));
  }
  if (reqLock) {
    errors.push(...validateByoRequirementsLock(reqLock, 'byo_runtime.setup_requirements_lock'));
  }

  let envAllowlist: string[] | undefined;
  if (raw.env_allowlist !== undefined) {
    errors.push(...validateByoEnvAllowlist(raw.env_allowlist, 'byo_runtime.env_allowlist'));
    if (Array.isArray(raw.env_allowlist)) {
      envAllowlist = raw.env_allowlist
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x) => x.trim());
    }
  }

  const optionalPaths: Array<['claude_dropins_dir' | 'subagents_dir' | 'instructions_file', string | undefined]> = [
    [
      'claude_dropins_dir',
      typeof raw.claude_dropins_dir === 'string' ? raw.claude_dropins_dir.trim() || undefined : undefined,
    ],
    ['subagents_dir', typeof raw.subagents_dir === 'string' ? raw.subagents_dir.trim() || undefined : undefined],
    [
      'instructions_file',
      typeof raw.instructions_file === 'string' ? raw.instructions_file.trim() || undefined : undefined,
    ],
  ];
  for (const [k, v] of optionalPaths) {
    if (v) {
      const pathErr = validateByoGovernedOverlayPath(v, `byo_runtime.${k}`);
      if (pathErr) errors.push(pathErr);
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      runtime_kind: runtimeKind as StudyByoRuntimeKind,
      ...(sdkPkg ? { sdk_package: sdkPkg } : {}),
      ...(sdkSha ? { sdk_wheel_sha256: sdkSha } : {}),
      ...(reqLock ? { setup_requirements_lock: reqLock } : {}),
      agent_dir_ref: agentDirRef,
      driver_argv_json: driverArgv,
      ...(envAllowlist && envAllowlist.length > 0 ? { env_allowlist: envAllowlist } : {}),
      ...(optionalPaths[0][1] ? { claude_dropins_dir: optionalPaths[0][1] } : {}),
      ...(optionalPaths[1][1] ? { subagents_dir: optionalPaths[1][1] } : {}),
      ...(optionalPaths[2][1] ? { instructions_file: optionalPaths[2][1] } : {}),
    },
  };
}

export function validateByoRuntimePin(
  raw: unknown,
  envMode: 'default_ubuntu' | 'custom_image',
  baseImage?: string | null
): ValidationOutcome<StudyByoRuntimePin> {
  if (!isPlainObject(raw)) {
    return { ok: false, errors: ['environment.byo_runtime_pin must be a JSON object.'] };
  }
  const errors: string[] = [];
  const strategy = typeof raw.strategy === 'string' ? raw.strategy.trim() : '';
  if (!(STUDY_BYO_PIN_STRATEGIES as readonly string[]).includes(strategy)) {
    errors.push(`environment.byo_runtime_pin.strategy must be 'custom_image' or 'hash_pinned_requirements'.`);
  }

  const sdkPins: StudyByoWheelPin[] = [];
  if (raw.sdk_pins !== undefined) {
    if (!Array.isArray(raw.sdk_pins)) {
      errors.push('environment.byo_runtime_pin.sdk_pins must be an array.');
    } else {
      raw.sdk_pins.forEach((item: unknown, idx) => {
        if (!isPlainObject(item)) {
          errors.push(`sdk_pins[${idx}] must be an object.`);
          return;
        }
        const pkgSpec = typeof item.package_spec === 'string' ? item.package_spec.trim() : '';
        const volPath = typeof item.volume_path === 'string' ? item.volume_path.trim() : '';
        const sha = typeof item.sha256 === 'string' ? item.sha256.trim().toLowerCase() : '';
        errors.push(...validateByoSdkPin(pkgSpec, sha, `sdk_pins[${idx}].package_spec`));
        if (
          !volPath ||
          !volPath.startsWith('/Volumes/') ||
          !volPath.endsWith('.whl') ||
          volPath.split('/').includes('..')
        ) {
          errors.push(`sdk_pins[${idx}].volume_path must be a UC Volume .whl path without '..'.`);
        }
        sdkPins.push({ package_spec: pkgSpec, volume_path: volPath, sha256: sha });
      });
    }
  }

  const reqPath = typeof raw.setup_requirements_path === 'string' ? raw.setup_requirements_path.trim() : '';
  const reqLock = typeof raw.setup_requirements_lock === 'string' ? raw.setup_requirements_lock.trim() : '';
  const wheelhouseDir = typeof raw.pip_find_links_dir === 'string' ? raw.pip_find_links_dir.trim() : '';
  const configDir = typeof raw.config_dir === 'string' ? raw.config_dir.trim() : '';
  const dropinsDir = typeof raw.claude_dropins_dir === 'string' ? raw.claude_dropins_dir.trim() : '';
  const subagentsDir = typeof raw.subagents_dir === 'string' ? raw.subagents_dir.trim() : '';
  const instrFile = typeof raw.instructions_file === 'string' ? raw.instructions_file.trim() : '';

  if (strategy === 'custom_image') {
    if (envMode !== 'custom_image') {
      errors.push("byo_runtime_pin.strategy='custom_image' requires environment.mode='custom_image'.");
    }
    if (!baseImage || !BYO_IMAGE_DIGEST_RE.test(baseImage.trim())) {
      errors.push('custom_image BYO pin requires a digest-pinned base_image (@sha256:<64 hex>).');
    }
    if (sdkPins.length === 0) {
      errors.push(
        'custom_image BYO pin requires at least one exact SDK wheel pin (package_spec + volume_path + sha256).'
      );
    }
  } else if (strategy === 'hash_pinned_requirements') {
    if (!reqPath) {
      errors.push(
        "byo_runtime_pin.strategy='hash_pinned_requirements' requires setup_requirements_path under study_config."
      );
    } else {
      const pErr = validateByoGovernedOverlayPath(reqPath, 'byo_runtime_pin.setup_requirements_path');
      if (pErr) errors.push(pErr);
    }
    if (!reqLock) {
      errors.push(
        "byo_runtime_pin.strategy='hash_pinned_requirements' requires hash-pinned setup_requirements_lock content."
      );
    } else {
      errors.push(...validateByoRequirementsLock(reqLock, 'byo_runtime_pin.setup_requirements_lock'));
    }
  }

  if (reqPath && strategy !== 'hash_pinned_requirements') {
    const pErr = validateByoGovernedOverlayPath(reqPath, 'byo_runtime_pin.setup_requirements_path');
    if (pErr) errors.push(pErr);
  }
  if (reqLock && strategy !== 'hash_pinned_requirements') {
    errors.push(...validateByoRequirementsLock(reqLock, 'byo_runtime_pin.setup_requirements_lock'));
  }
  if (wheelhouseDir) {
    const pErr = validateByoGovernedOverlayPath(wheelhouseDir, 'byo_runtime_pin.pip_find_links_dir');
    if (pErr) errors.push(pErr);
  }
  if (configDir) {
    const pErr = validateByoGovernedOverlayPath(configDir, 'byo_runtime_pin.config_dir');
    if (pErr) errors.push(pErr);
  }
  if (dropinsDir) {
    const pErr = validateByoGovernedOverlayPath(dropinsDir, 'byo_runtime_pin.claude_dropins_dir');
    if (pErr) errors.push(pErr);
  }
  if (subagentsDir) {
    const pErr = validateByoGovernedOverlayPath(subagentsDir, 'byo_runtime_pin.subagents_dir');
    if (pErr) errors.push(pErr);
  }
  if (instrFile) {
    const pErr = validateByoGovernedOverlayPath(instrFile, 'byo_runtime_pin.instructions_file');
    if (pErr) errors.push(pErr);
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      strategy: strategy as StudyByoPinStrategy,
      ...(sdkPins.length > 0 ? { sdk_pins: sdkPins } : {}),
      ...(reqPath ? { setup_requirements_path: reqPath } : {}),
      ...(reqLock ? { setup_requirements_lock: reqLock } : {}),
      ...(wheelhouseDir ? { pip_find_links_dir: wheelhouseDir } : {}),
      ...(configDir ? { config_dir: configDir } : {}),
      ...(dropinsDir ? { claude_dropins_dir: dropinsDir } : {}),
      ...(subagentsDir ? { subagents_dir: subagentsDir } : {}),
      ...(instrFile ? { instructions_file: instrFile } : {}),
    },
  };
}

export interface CanonicalByoArmsInput {
  attempts?: number;
  n_concurrent?: number;
  current_model?: string | null;
  knowledge_skills?: string;
  instructions_file?: string;
  subagents_dir: string;
  command_argv_json: string;
  command_config_dir?: string;
  command_setup_requirements?: string;
  command_pip_find_links?: string;
  claude_dropins_dir?: string;
  command_env_allowlist?: string[];
  mde_note?: string | null;
}

/**
 * Builds the canonical 4-arm Step 7 comparison plan for a BYO Agent / Runtime study:
 * - Implicit baseline `current` (U: base Claude Code harness + current model)
 * - Candidate 1 `u-knowledge` (U + customer knowledge via governed skills / instructions_file)
 * - Candidate 2 `generic-factory` (Claude Code native-subagent factory via governed `subagents_dir`)
 * - Candidate 3 `byo-factory` (Customer BYO runtime via governed `agent: 'command'` + `command_*`)
 */
export function buildCanonicalByoStudyArmsPlan(input: CanonicalByoArmsInput): StudyArmsPlan {
  const knowledgeArm: StudyArmDraft = {
    name: 'u-knowledge',
    agent: 'claude-code',
    kind: 'harness',
    variant: 'study:u-knowledge',
    ...(input.knowledge_skills?.trim() ? { skills: input.knowledge_skills.trim() } : {}),
    ...(input.instructions_file?.trim() ? { instructions_file: input.instructions_file.trim() } : {}),
  };

  const genericFactoryArm: StudyArmDraft = {
    name: 'generic-factory',
    agent: 'claude-code',
    kind: 'harness',
    variant: 'study:generic-factory',
    subagents_dir: input.subagents_dir.trim(),
    ...(input.knowledge_skills?.trim() ? { skills: input.knowledge_skills.trim() } : {}),
    ...(input.instructions_file?.trim() ? { instructions_file: input.instructions_file.trim() } : {}),
  };

  const byoFactoryArm: StudyArmDraft = {
    name: 'byo-factory',
    agent: 'command',
    kind: 'command',
    variant: 'study:byo-factory',
    command_argv_json: input.command_argv_json.trim(),
    ...(input.command_config_dir?.trim() ? { command_config_dir: input.command_config_dir.trim() } : {}),
    ...(input.command_setup_requirements?.trim()
      ? { command_setup_requirements: input.command_setup_requirements.trim() }
      : {}),
    ...(input.command_pip_find_links?.trim() ? { command_pip_find_links: input.command_pip_find_links.trim() } : {}),
    ...(input.claude_dropins_dir?.trim() ? { claude_dropins_dir: input.claude_dropins_dir.trim() } : {}),
    ...(input.command_env_allowlist && input.command_env_allowlist.length > 0
      ? { command_env_allowlist: input.command_env_allowlist.map((s) => s.trim()).filter(Boolean) }
      : {}),
  };

  return {
    job_key: 'cap_harbor_regression',
    attempts: input.attempts ?? 5,
    n_concurrent: input.n_concurrent ?? 2,
    ...(input.current_model ? { current_model: input.current_model } : {}),
    arms: [knowledgeArm, genericFactoryArm, byoFactoryArm],
    mde_note:
      input.mde_note ??
      '4-arm interleaved design: U (current baseline) vs U+knowledge vs generic-factory (Claude Code subagents) vs byo-factory (BYO command runtime).',
  };
}

/**
 * Projects a single Studio `StudyArmDraft` onto the closed broker `EvalArmSpec` shape,
 * stripping UI-only fields such as `kind` that `broker.ts` (`ALLOWED_ARM_SPEC_KEYS`) and
 * `cap_harbor.arms.parse` (`arms.KEYS`) refuse.
 */
export function projectStudyArmToBrokerSpec(arm: StudyArmDraft): EvalArmSpec {
  return {
    name: arm.name,
    ...(arm.agent ? { agent: arm.agent } : {}),
    ...(arm.model ? { model: arm.model } : {}),
    ...(arm.skills ? { skills: arm.skills } : {}),
    ...(arm.mcp_servers ? { mcp_servers: arm.mcp_servers } : {}),
    ...(arm.runtime_image !== undefined ? { runtime_image: arm.runtime_image } : {}),
    ...(arm.sdk_package !== undefined ? { sdk_package: arm.sdk_package } : {}),
    ...(arm.mcp_tools !== undefined ? { mcp_tools: arm.mcp_tools } : {}),
    ...(arm.reader_pair !== undefined ? { reader_pair: arm.reader_pair } : {}),
    ...(arm.variant ? { variant: arm.variant } : {}),
    ...(arm.subagents_dir ? { subagents_dir: arm.subagents_dir } : {}),
    ...(arm.instructions_file ? { instructions_file: arm.instructions_file } : {}),
    ...(arm.claude_dropins_dir ? { claude_dropins_dir: arm.claude_dropins_dir } : {}),
    ...(arm.command_argv_json ? { command_argv_json: arm.command_argv_json } : {}),
    ...(arm.command_setup_requirements ? { command_setup_requirements: arm.command_setup_requirements } : {}),
    ...(arm.command_pip_find_links ? { command_pip_find_links: arm.command_pip_find_links } : {}),
    ...(arm.command_config_dir ? { command_config_dir: arm.command_config_dir } : {}),
    ...(arm.command_env_allowlist && arm.command_env_allowlist.length > 0
      ? { command_env_allowlist: [...arm.command_env_allowlist] }
      : {}),
  };
}

/**
 * Projects a Studio `StudyArmsPlan` into broker-ready `EvalArmSpec[]` (stripping `kind` and any
 * implicit `current` display placeholder) suitable for `POST /api/cc/actions/prepare` and `arms.parse`.
 */
export function projectStudyArmsPlanToBrokerArms(armsPlan: StudyArmsPlan): EvalArmSpec[] {
  // Never discard a configured pin as a display placeholder. The broker
  // must see and reject a pin submitted on the reserved control name.
  return armsPlan.arms
    .filter((arm) => arm.name.trim() !== 'current' || hasStudioArmPins(arm))
    .map(projectStudyArmToBrokerSpec);
}
