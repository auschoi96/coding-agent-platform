// Shared types for the S6b Benchmark Wizard (bundles/admin/app).
// Never carries secret values or raw session contents in list responses.

import type { SuiteMetricLockSummary } from './metric-lock';

/** Mirrors `evals/harbor/cap_harbor/draft_change.py:SAFE_ID_RE`. */
export const BENCHMARK_SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// The old picker lowercased session IDs, replaced punctuation, clipped at
// 48 characters and sometimes appended a collision suffix. Keep those
// aliases, as well as the original ID, out of public example metadata.
export function referencesSession(value: string, sessionId: string): boolean {
  const normalize = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
  const raw = sessionId.trim().toLowerCase();
  if (!raw || !value) return false;
  if (value.trim().toLowerCase() === raw) return true;
  const old = raw
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+/g, '-')
    .slice(0, 48);
  const candidate = normalize(value);
  return [normalize(raw), normalize(old)].some(
    (key) =>
      key &&
      (candidate === key || candidate.replace(/-\d+$/, '') === key || (key.length >= 4 && candidate.includes(key)))
  );
}

// Only the editable lines in the Studio composer select examples. Document
// bodies, previous chat messages and fields written by the model never do.
export function studioExampleIds(message: string) {
  return message.split(/\r?\n/).flatMap((line) => {
    const match = /^Example ID: (.+)$/.exec(line.trim());
    return match && BENCHMARK_SAFE_ID_RE.test(match[1]) ? [match[1]] : [];
  });
}

/** Studio must be able to check the receipts for one complete import. */
export const MAX_BATCH_IMPORT_TASKS = 25;

export type BenchmarkSourceKind = 'claude_code' | 'codex' | 'mlflow' | 'agent_turns' | 'session_review';
export type UploadSourceKind = 'claude_code' | 'codex' | 'mlflow';
export type WorkspaceSourceKind = 'agent_turns' | 'session_review';
export type BenchmarkLabel = 'good' | 'bad' | 'partly';

export interface BenchmarkExample {
  exampleId: string;
  sourceKind: string;
  harness: string | null;
  label: string;
  suiteGoal: string | null;
  workType: string | null;
  notes: string | null;
  volumePath: string;
  stepCount: number | null;
  createdAt: string;
  createdBy: string | null;
  adoptedAt: string | null;
  retentionExpiresAt: string | null;
}

export interface WorkspaceSessionOption {
  sourceKind: WorkspaceSourceKind;
  sessionId: string;
  /** Caller-bound digest of the exact workspace snapshot, never its text. */
  sourceRevision: string;
  codingAgent: string | null;
  model: string | null;
  turns: number | null;
  lastTime: string | null;
}

export interface BenchmarkRunView {
  run: number;
  job: 'intake' | 'generate';
  state: string;
  result: string | null;
  url: string | null;
  startedAt: number | null;
  params: Record<string, string>;
}

export interface BenchmarkExamplesResponse {
  user: string | null;
  examples: BenchmarkExample[];
  runs: BenchmarkRunView[];
  installBaseRelease?: string | null;
  installInputsDigest?: string | null;
  problem: string | null;
}

export interface WorkspaceSessionsResponse {
  sessions: WorkspaceSessionOption[];
  notes: string[];
}

export interface CostTimingPreview {
  known: boolean;
  n_concurrent: number;
  timeout_seconds: number;
  waves: number;
  per_trial_median_sec: number | null;
  per_trial_p75_sec: number | null;
  wall_median_sec: number | null;
  wall_p75_sec: number | null;
  timeout_risk: boolean | null;
  sample_trials: number;
  display: string;
  reason: string;
}

export interface CostRateLimitPreview {
  known: boolean;
  n_concurrent: number;
  rpm_limit: number;
  burst_factor: number;
  per_trial_median_rpm: number | null;
  per_trial_p75_rpm: number | null;
  projected_median_rpm: number | null;
  projected_p75_rpm: number | null;
  projected_peak_rpm: number | null;
  utilization_p75: number | null;
  utilization_peak: number | null;
  rate_limit_risk: boolean | null;
  recommended_max_n_concurrent: number | null;
  sample_trials: number;
  display: string;
  reason: string;
}

export interface CostPreviewResult {
  model: string;
  destination_model: string | null;
  suite: string | null;
  tasks: number;
  attempts: number;
  planned_trials: number;
  sample_trials: number;
  /** Mean valid reward in [0, 1] across matched single-model history rows when >= minTrials, else null. */
  base_pass_rate?: number | null;
  history_scope: 'suite' | 'model_all_suites' | 'insufficient' | 'ambiguous';
  timing: CostTimingPreview | null;
  rate_limit?: CostRateLimitPreview | null;
  known: boolean;
  per_trial_median_usd: number | null;
  per_trial_p75_usd: number | null;
  estimated_median_usd: number | null;
  estimated_p75_usd: number | null;
  price_kind: string | null;
  price_source: string | null;
  display: string;
  reason: string;
}

export interface CostPreviewResponse {
  preview: CostPreviewResult;
  previewDigest: string;
  pricesNote?: string | null;
  pricesWarning?: string | null;
}

export type BenchmarkMetricKind = 'gating' | 'side' | 'continuous';
export type BenchmarkMetricDirection = 'higher_is_better' | 'lower_is_better';
export type BenchmarkMetricSource = 'tests' | 'collector';
export type BenchmarkMetricProvenance = 'in-container' | 'parent-process' | 'oracle-recomputed';

export interface BenchmarkMetricSpec {
  name: string;
  description: string;
  kind?: BenchmarkMetricKind;
  direction?: BenchmarkMetricDirection;
  range?: [number, number];
  unit?: string;
  source?: BenchmarkMetricSource;
  gating_threshold?: number;
  provenance?: BenchmarkMetricProvenance;
}

export interface BenchmarkMetricProof {
  name: string;
  description: string;
  tests: string[];
  good: number | null;
  weak: number | null;
  nop: number | null;
  kind?: BenchmarkMetricKind;
  direction?: BenchmarkMetricDirection;
  range?: [number, number];
  unit?: string;
  source?: BenchmarkMetricSource;
  gating_threshold?: number;
  provenance?: BenchmarkMetricProvenance;
}

export type ProofPointStatus = 'pass' | 'fail' | 'not_run' | 'unknown';

export interface ProofPointResult {
  status: ProofPointStatus;
  reward: number | null;
  integrity: number | null;
  detail?: string | null;
}

export interface ProofPointsSummary {
  good: ProofPointResult;
  weak: ProofPointResult;
  nop: ProofPointResult;
  integrity: 'pass' | 'fail' | 'unknown';
  integrityDetail?: string | null;
}

export interface ParsedGenerateSummary {
  genId: string;
  taskSlug: string;
  status: string;
  proofPassed: boolean;
  advisories: number;
  metrics?: BenchmarkMetricProof[];
  proofPoints?: ProofPointsSummary;
  oracleOffDiskLine?: string | null;
  proofErrors?: string[];
}

export interface ParsedIntakeSummary {
  exampleId: string;
  sourceKind: string;
  harness: string | null;
  label: string;
  stepCount: number | null;
  volumePath: string | null;
  trajectorySha256: string | null;
}

// Diagnostic only. Neither a conflicting log nor a passing summary from an unsuccessful Job authorizes reuse.
export type ProofRunIssue = 'summary_mismatch' | 'passed_summary_only';

export interface BenchmarkRunStatusResponse {
  run: number;
  job: 'intake' | 'generate';
  state: string;
  result: string | null;
  url: string | null;
  intakeSummary: ParsedIntakeSummary | null;
  generateSummary: ParsedGenerateSummary | null;
  proofIssue?: ProofRunIssue;
  error: string | null;
}

export interface UploadedProofRunSummary {
  run: number;
  proofId: string;
  taskSlug: string;
  stagingId: string | null;
  state: string;
  result: string | null;
  proofPassed: boolean | null;
  proofIssue?: ProofRunIssue;
  url: string | null;
  startedAt: number | null;
}

export interface UploadedProofRunsResponse {
  runs: UploadedProofRunSummary[];
  /** The bounded recent history cannot rule out an older submission. */
  truncated?: true;
  problem?: string | null;
}

export type TaskProofStatus = 'proven' | 'not_proven';

export type SuiteGroup = 'general' | 'targeted' | 'shipped';

export interface CustomTaskEntry {
  /** Binds an adopted task to the exact pre-adoption bytes and proof without exposing the proof ID. */
  studioAdoptionDigest?: string;
  /** Test-backed declarations for Studio. The installed grader and proof have their own checksums. */
  studioMetricsDigest?: string | null;
  /** Hash of the public question contract and the installed instruction bytes. */
  studioQuestionDigest?: string | null;
  taskRepo: string;
  taskSlug: string;
  taskRelPath: string;
  taskName: string | null;
  taskChecksum: string;
  proofStatus: TaskProofStatus;
  oraclePassed: boolean;
  nopFailed: boolean;
  lastOracleAt: string | null;
  lastNopAt: string | null;
  suites: string[];
}

export interface BenchmarkSuiteProfileSummary {
  suite_role: 'value' | 'guard' | 'diagnostic' | null;
  raw_suite_role: string | null;
  margin: number | null;
  margin_rationale: string | null;
  power: number | null;
  target_gain: number | null;
  pre_registration_digest: string | null;
  anchors: string[] | null;
  sample_manifest: {
    seed: string | null;
    draw_count: number | null;
    selection_rule: string | null;
  } | null;
  guard_catch_15pt: number | null;
  false_approve_rate: number | null;
  false_block_rate: number | null;
  guard_false_alarm_rate: number | null;
  work_types?: string[] | null;
}

export interface BenchmarkSuiteSummary {
  sampleCoverage?: { sampled: number; matched: number; unmatched: number; adopted: number } | null;
  suitePath: string;
  suiteName: string;
  group: SuiteGroup;
  isActiveDefault: boolean;
  isEditable: boolean;
  tasks: string[];
  unprovenTasks: string[];
  hasContinuousMetrics?: boolean;
  profile?: BenchmarkSuiteProfileSummary | null;
  metricLock?: SuiteMetricLockSummary | null;
}

export interface DiscardDraftBaselineResponse {
  suiteName: string;
  removedRunIds: string[];
  remainingCount: number;
  updatedAcceptedYaml: string;
  draftBaselineChangeIds: string[];
  nextStep: string;
}

export interface BenchmarkSuitesResponse {
  installRelease?: string;
  /** Strict proof checks for this suite, with all other names retained for collision checks. */
  studioInventory?: string;
  activeEvalSuite: string;
  suites: BenchmarkSuiteSummary[];
  customTasks: CustomTaskEntry[];
  installInputsDigest: string | null;
  proofQueryError: string | null;
  problem: string | null;
}

export interface StagedBenchmarkTaskSummary {
  stagingId: string;
  suggestedRepo: string;
  suggestedSlug: string;
  taskName: string | null;
  taskChecksum: string;
  files: Array<{ relPath: string; bytes: number; sha256: string }>;
  totalBytes: number;
  hasMetricsJson: boolean;
  usesFromSessionTemplate: boolean;
  stagedAt: string;
  expiresAt: string;
}

export interface StagedBenchmarkTaskListItem {
  stagingId: string;
  suggestedRepo: string;
  suggestedSlug: string;
  taskName: string | null;
  stagedAt: string;
  taskChecksum: string | null;
  fileCount: number | null;
  totalBytes: number | null;
  hasMetricsJson: boolean | null;
  usesFromSessionTemplate: boolean | null;
}

export interface StagedBenchmarkTasksResponse {
  tasks: StagedBenchmarkTaskListItem[];
  problem: string | null;
}

export interface EditableStagedTaskFile {
  relPath: string;
  content: string;
  bytes: number;
  sha256: string;
}

export interface StagedTaskEditableFilesResponse {
  stagingId: string;
  taskChecksum: string;
  studioGenerated: boolean;
  files: EditableStagedTaskFile[];
}

export interface StagedTaskEditResponse {
  staged: StagedBenchmarkTaskSummary;
  changed: boolean;
  proofInvalidated: boolean;
  previousChecksum: string;
  newChecksum: string;
}

export interface StagedTaskCompileMetricsResponse extends StagedTaskEditResponse {
  metricsDoc: {
    schema_version: 2;
    metrics: Record<string, Record<string, unknown>>;
  };
  collectorsDoc: {
    schema_version: 1;
    allowed_cli_executables: string[];
    collectors: Array<Record<string, unknown>>;
  } | null;
  provenanceByMetric: Record<string, 'tests' | 'in-container' | 'parent-process'>;
}

export interface GeneratedTaskPreviewFile {
  path: string;
  content: string;
  truncated: boolean;
  bytes: number;
}

export interface GeneratedTaskProofPoint {
  reward: number | null;
  integrity: number | null;
}

export interface GeneratedTaskReportPreview {
  status: string | null;
  proofPassed: boolean | null;
  hasWeak: boolean;
  proof: {
    good: GeneratedTaskProofPoint | null;
    weak: GeneratedTaskProofPoint | null;
    nop: GeneratedTaskProofPoint | null;
    errors: string[];
  };
  advisories: string[];
  staticIssues: string[];
  lintErrors: string[];
  errorTail: string[];
}

export interface GeneratedTaskPreviewResponse {
  primaryExampleId: string;
  genId: string;
  taskDir: string;
  report: GeneratedTaskReportPreview | null;
  instruction: GeneratedTaskPreviewFile | null;
  dockerfile: GeneratedTaskPreviewFile | null;
  solveSh: GeneratedTaskPreviewFile | null;
  weakSh: GeneratedTaskPreviewFile | null;
  graderIncluded: boolean;
  graderFiles: GeneratedTaskPreviewFile[];
}
