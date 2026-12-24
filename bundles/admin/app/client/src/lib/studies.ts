// Client API wrapper and deterministic pre-gate validators for Value Study Studio (P1-4).
//
// All state changes go strictly through the P1-1 OBO server endpoints under /api/cc/studies/*.
// Client-side validators mirror server G1/G2/G3/G6 rules so step-gate buttons stay disabled
// until every required guardrail passes, while server refusals (400/403/409/502) remain authoritative.

import { MAX_EVAL_ATTEMPTS, MAX_SUITE_PATH_CHARS, type EvalJobKey } from '../../../shared/action-types';
import {
  GATING_COLLECTOR_PROVENANCES,
  MAX_REQUESTED_METRICS,
  METRIC_NAME_RE,
} from '../../../shared/metric-spec-contract';
import { calibrationIssue, selectLatestMatchingCalibrationReceipt } from '../../../shared/study-calibration';
import { studioArmPinError } from '../../../shared/studio-arm-pins';
import {
  STUDY_ID_RE,
  matchesRequiredRule,
  studyModeError,
  STUDY_TASK_SLUG_RE,
  findProductivityClaimViolations,
  scanTextForSensitiveTerms,
  validateByoDriverArgvJson,
  validateByoEnvAllowlist,
  validateByoGovernedOverlayPath,
  validateByoRuntimeIntake,
  validateByoRuntimePin,
  validateG3CollectorArgv,
  validateStudyCardInput,
  validRequiredMetrics,
  type StudyArmsPlan,
  type StudyByoConfigStageResult,
  type StudyByoStagedFileInput,
  type StudyCalibrationReceipt,
  type StudyClaimsMatrix,
  type StudyEnvironmentSpec,
  type StudyDesign,
  type StudyMetricTemplateSpec,
  type StudyPurposeBrief,
  type StudyReadoutResponse,
  type StudySpecRevision,
  type StudySubjectInput,
  type StudyValueCard,
} from '../../../shared/study-types';

export interface StudyServerError {
  error: string;
  nextAction?: string;
}

export class StudyApiError extends Error {
  readonly status: number;
  readonly nextAction?: string;

  constructor(status: number, message: string, nextAction?: string) {
    super(message);
    this.name = 'StudyApiError';
    this.status = status;
    this.nextAction = nextAction;
  }
}

export interface StudyListResponse {
  studies: StudySpecRevision[];
  canEdit: boolean;
}

export interface StudyDetailResponse {
  study: StudySpecRevision;
  calibrations: StudyCalibrationReceipt[];
  canEdit: boolean;
}

export interface StudyMutationResponse {
  study: StudySpecRevision;
}

async function studyFetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      'X-CAP-Request': '1',
      'X-Requested-With': 'fetch',
      ...init?.headers,
    },
  });
  let parsed: Record<string, unknown> | null = null;
  try {
    const raw: unknown = await res.json();
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const msg =
      typeof parsed?.error === 'string' && parsed.error.trim()
        ? parsed.error.trim()
        : `Study API request failed (${res.status})`;
    const nextAction =
      typeof parsed?.nextAction === 'string' && parsed.nextAction.trim() ? parsed.nextAction.trim() : undefined;
    throw new StudyApiError(res.status, msg, nextAction);
  }
  return parsed as T;
}

export function listStudies(): Promise<StudyListResponse> {
  return studyFetchJson<StudyListResponse>('/api/cc/studies');
}

export function getStudy(studyId: string): Promise<StudyDetailResponse> {
  return studyFetchJson<StudyDetailResponse>(`/api/cc/studies/${encodeURIComponent(studyId)}`);
}

export function getStudyReadout(studyId: string, signal?: AbortSignal): Promise<StudyReadoutResponse> {
  return studyFetchJson<StudyReadoutResponse>(
    `/api/cc/studies/${encodeURIComponent(studyId)}/readout`,
    signal ? { signal } : undefined
  );
}

export interface StudyReuseFrom {
  study_id: string;
  revision_num: number;
}

export type CreateStudyPayload =
  | {
      study_id: string;
      subject: StudySubjectInput;
      assistant_session_id?: string | null;
      design?: StudyDesign;
      reuse_from?: never;
    }
  | {
      study_id: string;
      reuse_from: StudyReuseFrom;
      subject?: never;
      assistant_session_id?: never;
    };

export function createStudy(payload: CreateStudyPayload): Promise<StudyMutationResponse> {
  const body =
    'reuse_from' in payload && payload.reuse_from
      ? {
          study_id: payload.study_id,
          reuse_from: {
            study_id: payload.reuse_from.study_id,
            revision_num: payload.reuse_from.revision_num,
          },
        }
      : {
          study_id: payload.study_id,
          subject: payload.subject,
          ...(payload.design ? { design: payload.design } : {}),
          ...(payload.assistant_session_id !== undefined ? { assistant_session_id: payload.assistant_session_id } : {}),
        };
  return studyFetchJson<StudyMutationResponse>('/api/cc/studies', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/**
 * Returns true ONLY for the bare `{ name: 'current' }` display placeholder row
 * from DEFAULT_ARMS_PLAN (no model, no overlays, no command_* fields, no agent override).
 * Any configured `'current'` arm returns false so user-entered fields are never silently dropped.
 */
export function isBareCurrentArmPlaceholder(arm: StudyArmsPlan['arms'][number]): boolean {
  if ((arm.name ?? '').trim() !== 'current') return false;
  const hasAnyConfig =
    'reasoning_effort' in arm ||
    Boolean(arm.kind && arm.kind !== 'harness') ||
    Boolean(arm.agent?.trim()) ||
    Boolean(arm.model?.trim()) ||
    Boolean(arm.skills?.trim()) ||
    Boolean(arm.mcp_servers?.trim()) ||
    Boolean(arm.mcp_tools || arm.reader_pair || arm.runtime_image || arm.sdk_package) ||
    Boolean(arm.variant?.trim()) ||
    Boolean(arm.subagents_dir?.trim()) ||
    Boolean(arm.instructions_file?.trim()) ||
    Boolean(arm.claude_dropins_dir?.trim()) ||
    Boolean(arm.command_argv_json?.trim()) ||
    Boolean(arm.command_setup_requirements?.trim()) ||
    Boolean(arm.command_pip_find_links?.trim()) ||
    Boolean(arm.command_config_dir?.trim()) ||
    Boolean(arm.command_env_allowlist && arm.command_env_allowlist.length > 0);
  return !hasAnyConfig;
}

/**
 * Strips ONLY bare `{ name: 'current' }` display placeholders before sending `arms_plan`
 * to server/studies.ts (which reserves 'current' for the baseline). Keeps explicit `current_model`
 * and keeps any configured 'current' arm intact so fields are never silently lost.
 */
export function sanitizeArmsPlanForServer(plan: StudyArmsPlan): StudyArmsPlan {
  return {
    ...plan,
    arms: plan.arms.filter((arm) => !isBareCurrentArmPlaceholder(arm)),
  };
}

export function saveStudyRevision(
  studyId: string,
  payload: Partial<{
    current_step: number;
    subject: StudySubjectInput;
    purpose_brief: StudyPurposeBrief | null;
    value_card: StudyValueCard | null;
    metrics: StudyMetricTemplateSpec[] | null;
    claims_matrix: StudyClaimsMatrix | null;
    environment: StudyEnvironmentSpec | null;
    arms_plan: StudyArmsPlan | null;
  }>,
  expectedRevision: number
): Promise<StudyMutationResponse> {
  const sanitizedPayload =
    payload.arms_plan != null ? { ...payload, arms_plan: sanitizeArmsPlanForServer(payload.arms_plan) } : payload;
  return studyFetchJson<StudyMutationResponse>(`/api/cc/studies/${encodeURIComponent(studyId)}/revisions`, {
    method: 'POST',
    body: JSON.stringify({ ...sanitizedPayload, expected_revision: expectedRevision }),
  });
}

export function lockStudyCard(
  studyId: string,
  valueCard: StudyValueCard,
  expectedRevision?: number
): Promise<StudyMutationResponse> {
  return studyFetchJson<StudyMutationResponse>(`/api/cc/studies/${encodeURIComponent(studyId)}/lock-card`, {
    method: 'POST',
    body: JSON.stringify({ value_card: valueCard, expected_revision: expectedRevision }),
  });
}

export function sealStudyLock(
  studyId: string,
  payload: {
    expected_revision?: number;
    metrics: StudyMetricTemplateSpec[];
    claims_matrix: StudyClaimsMatrix;
    environment: StudyEnvironmentSpec;
    arms_plan: StudyArmsPlan;
  }
): Promise<StudyMutationResponse> {
  return studyFetchJson<StudyMutationResponse>(`/api/cc/studies/${encodeURIComponent(studyId)}/lock-study`, {
    method: 'POST',
    body: JSON.stringify({ ...payload, arms_plan: sanitizeArmsPlanForServer(payload.arms_plan) }),
  });
}

export function stageByoStudyConfig(
  studyId: string,
  payload: {
    bundle_slug: string;
    files: StudyByoStagedFileInput[];
  }
): Promise<{ staged: StudyByoConfigStageResult }> {
  return studyFetchJson<{ staged: StudyByoConfigStageResult }>(
    `/api/cc/studies/${encodeURIComponent(studyId)}/byo-config-stage`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    }
  );
}

// ---------------------------------------------------------------------------
// Deterministic client-side pre-gate validators (G1 / G2 / G3 / G6)
// ---------------------------------------------------------------------------

const GATING_PROVENANCE_SET = new Set<string>(GATING_COLLECTOR_PROVENANCES);
const JUDGE_NAME_RE = /(?:^|_)(?:llm_)?judge(?:$|_)/i;
const SAFE_TEMPLATE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SUITE_CHARS_RE = /^[A-Za-z0-9._/-]+$/;
const SUITE_ROOTS = ['evals/harbor/suites/', 'evals/kit-tests/suites/'] as const;
const OWN_SUITE_RE = /^evals\/harbor\/envs\/[a-z][a-z0-9-]{0,39}\/suites\/[a-z0-9][a-z0-9_-]*\.yaml$/;
const MODEL_FQN_RE = /^(anthropic|openai)\/([A-Za-z0-9_]+)\.cap_gateway\.([a-z0-9][a-z0-9_-]{0,62})$/;
const PLAIN_CATALOG_RE = /^[A-Za-z0-9_]+$/;
const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/;

function hasAsciiControlChars(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function normalizePosixPath(input: string): string {
  const parts = input.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else {
        stack.push('..');
      }
    } else {
      stack.push(part);
    }
  }
  return stack.join('/');
}

function relativePosixFromEvalsHarbor(resolved: string): string {
  const from = ['evals', 'harbor'];
  const to = resolved ? resolved.split('/') : [];
  let i = 0;
  while (i < from.length && i < to.length && from[i] === to[i]) i += 1;
  const ups = from.slice(i).map(() => '..');
  return [...ups, ...to.slice(i)].join('/');
}

/**
 * Mirrors server/actions/broker.ts validateSuitePath: accepts only canonical shortest relative
 * suite paths under suites/*.yaml, ../kit-tests/suites/*.yaml, or envs/<env>/suites/<name>.yaml.
 */
export function validateCanonicalSuitePathClient(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return 'Target suite path is required (e.g. suites/calibrated.yaml or envs/<env>/suites/<name>.yaml).';
  }
  if (raw !== raw.trim() || raw.length === 0) {
    return 'Target suite path must be a non-empty relative path without leading/trailing whitespace (e.g. envs/<env>/suites/<name>.yaml).';
  }
  if (raw.length > MAX_SUITE_PATH_CHARS) {
    return `Target suite path must be at most ${MAX_SUITE_PATH_CHARS} characters.`;
  }
  if (hasAsciiControlChars(raw) || INVISIBLE_UNICODE_RE.test(raw)) {
    return 'Target suite path contains forbidden control or invisible Unicode characters.';
  }
  if (raw.includes(':') || raw.startsWith('/') || raw.includes('\\') || !SUITE_CHARS_RE.test(raw)) {
    return 'Target suite path must be a relative path from evals/harbor using [A-Za-z0-9._/-] (e.g. envs/<env>/suites/<name>.yaml).';
  }
  const resolved = normalizePosixPath(`evals/harbor/${raw}`);
  const plain = relativePosixFromEvalsHarbor(resolved);
  if (raw !== plain) {
    return `Target suite path must be a shortest relative path from evals/harbor (write ${JSON.stringify(plain)}).`;
  }
  const release =
    SUITE_ROOTS.some((root) => resolved.startsWith(root)) &&
    resolved.endsWith('.yaml') &&
    !resolved.endsWith('.profile.yaml');
  if (!release && !OWN_SUITE_RE.test(resolved)) {
    return `Target suite path ${JSON.stringify(raw)} is neither a release suite (suites/*.yaml) nor an own-work suite (envs/<env>/suites/<name>.yaml).`;
  }
  return null;
}

/**
 * Mirrors server/actions/broker.ts validateModelFqn + job_key provider check:
 * expects <anthropic|openai>/<catalog>.cap_gateway.<service>.
 */
export function validateGatewayModelFqnClient(
  raw: unknown,
  opts?: { jobKey?: EvalJobKey; catalog?: string; fieldLabel?: string }
): string | null {
  const label = opts?.fieldLabel ?? 'model';
  if (typeof raw !== 'string' || !raw.trim()) {
    return `${label} must be a non-empty model string (<provider>/<catalog>.cap_gateway.<service>).`;
  }
  if (hasAsciiControlChars(raw) || INVISIBLE_UNICODE_RE.test(raw)) {
    return `${label} contains forbidden control or invisible characters.`;
  }
  const m = MODEL_FQN_RE.exec(raw);
  if (!m) {
    return `Invalid ${label} ${JSON.stringify(raw)} (expected <anthropic|openai>/<catalog>.cap_gateway.<service>).`;
  }
  if (opts?.catalog && PLAIN_CATALOG_RE.test(opts.catalog) && m[2] !== opts.catalog) {
    return `Invalid ${label} catalog ${JSON.stringify(m[2])} (expected ${opts.catalog}).`;
  }
  if (opts?.jobKey) {
    const requiredPrefix = opts.jobKey === 'cap_harbor_codex' ? 'openai/' : 'anthropic/';
    if (!raw.startsWith(requiredPrefix)) {
      return `${opts.jobKey} ${label} must use the ${requiredPrefix} provider prefix (${requiredPrefix}<catalog>.cap_gateway.<service>).`;
    }
  }
  return null;
}

export interface StepValidationResult {
  ok: boolean;
  errors: string[];
}

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.trim()) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectStrings(v, out);
    }
  }
}

export function scanPayloadForG2AndG6(payload: unknown): string[] {
  const strings: string[] = [];
  collectStrings(payload, strings);
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const s of strings) {
    for (const v of findProductivityClaimViolations(s)) {
      const msg = `G2 refusal (${JSON.stringify(v.phrase)}): ${v.reason}`;
      if (!seen.has(msg)) {
        seen.add(msg);
        errors.push(msg);
      }
    }
    for (const f of scanTextForSensitiveTerms(s)) {
      const msg = `G6 refusal: sensitive content detected (${f.label}). Remove before saving or locking.`;
      if (!seen.has(msg)) {
        seen.add(msg);
        errors.push(msg);
      }
    }
  }
  return errors;
}

export function validateStep1Client(studyId: string, subject: StudySubjectInput): StepValidationResult {
  const errors: string[] = [];
  if (!STUDY_ID_RE.test(studyId.trim())) {
    errors.push('study_id must start with a lowercase letter or digit and use [a-z0-9_-] (max 64 chars).');
  }
  const hasExamples = subject.example_ids.some((id) => id.trim().length > 0);
  const hasRef = typeof subject.subject_ref === 'string' && subject.subject_ref.trim().length > 0;
  if (!hasExamples && !hasRef) {
    errors.push('Provide at least one uploaded benchmark example ID or a subject reference (G1).');
  }
  if (subject.subject_kind === 'byo_agent_runtime' || subject.byo_runtime) {
    if (!subject.byo_runtime) {
      errors.push(
        "subject_kind='byo_agent_runtime' requires BYO runtime intake details (runtime_kind, pinned SDK, agent_dir_ref, and driver_argv_json)."
      );
    } else {
      const checked = validateByoRuntimeIntake(subject.byo_runtime);
      if (!checked.ok) {
        errors.push(...checked.errors);
      }
    }
  }
  errors.push(...scanPayloadForG2AndG6({ study_id: studyId, subject }));
  return { ok: errors.length === 0, errors };
}

export function validateStep2Client(brief: StudyPurposeBrief | null): StepValidationResult {
  if (!brief) {
    return {
      ok: false,
      errors: ['Draft a Purpose Brief with at least one citation and one pillar before continuing.'],
    };
  }
  const errors: string[] = [];
  if (!brief.summary.trim()) {
    errors.push('Purpose Brief summary is required.');
  }
  if (brief.citations.length === 0 || !brief.citations.some((c) => c.source.trim() && c.ref.trim())) {
    errors.push('At least one grounded citation (source + ref) is required.');
  }
  if (brief.pillars.length === 0 || !brief.pillars.some((p) => p.title.trim() && p.description.trim())) {
    errors.push('At least one evaluation pillar is required.');
  }
  if (brief.byo_execution_brief) {
    if (!brief.byo_execution_brief.invocation_summary.trim()) {
      errors.push('BYO execution brief requires an invocation_summary explaining how the agent runs.');
    }
    const volErr = validateByoGovernedOverlayPath(
      brief.byo_execution_brief.governed_config_volume_root,
      'byo_execution_brief.governed_config_volume_root'
    );
    if (volErr) errors.push(volErr);
  }
  errors.push(...scanPayloadForG2AndG6(brief));
  return { ok: errors.length === 0, errors };
}

export function validateStep3ValueCardClient(valueCard: StudyValueCard | null): StepValidationResult {
  if (!valueCard) {
    return { ok: false, errors: ['Value Card is required with at least one falsifiable claim (G1).'] };
  }
  const errors: string[] = [];
  if (valueCard.planned_attempts != null && valueCard.planned_attempts > MAX_EVAL_ATTEMPTS)
    errors.push(`Choose at most ${MAX_EVAL_ATTEMPTS} attempts per task for this runner.`);
  const base = validateStudyCardInput(valueCard);
  if (!base.ok) {
    errors.push(...base.errors);
  }
  // Always run G6 check (and deduplicate any G2 messages already surfaced by validateStudyCardInput).
  for (const finding of scanPayloadForG2AndG6(valueCard)) {
    if (finding.startsWith('G6 refusal') || !errors.some((e) => e.includes('G2'))) {
      errors.push(finding);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function validateStep4MetricsClient(
  metrics: readonly StudyMetricTemplateSpec[] | null,
  allowedCliExecutables: readonly string[] = []
): StepValidationResult {
  if (!metrics || metrics.length === 0) {
    return { ok: false, errors: ['Define at least one deterministic metric template before continuing (G3).'] };
  }
  const errors: string[] = [];
  if (metrics.length > MAX_REQUESTED_METRICS) {
    errors.push(`At most ${MAX_REQUESTED_METRICS} metric templates are supported.`);
  }

  const seenIds = new Set<string>();
  const seenNames = new Set<string>();

  metrics.forEach((m, idx) => {
    const prefix = `metrics[${idx}] (${m.template_id || m.name || 'unnamed'})`;
    if (!SAFE_TEMPLATE_ID_RE.test(m.template_id.trim())) {
      errors.push(`${prefix}: template_id must match [a-z0-9][a-z0-9_-]* (G3).`);
    } else if (seenIds.has(m.template_id)) {
      errors.push(`${prefix}: duplicate template_id '${m.template_id}'.`);
    } else {
      seenIds.add(m.template_id);
    }
    if (!m.name.trim()) {
      errors.push(`${prefix}: metric name is required.`);
    } else if (!METRIC_NAME_RE.test(m.name)) {
      errors.push(
        `${prefix}: use up to 64 lowercase letters, digits or underscores. Start the metric name with a letter or digit, for example migration_pass_rate.`
      );
    } else if (seenNames.has(m.name)) {
      errors.push(`${prefix}: duplicate metric name '${m.name}'.`);
    } else {
      seenNames.add(m.name);
    }
    if (!m.description.trim()) {
      errors.push(`${prefix}: description is required.`);
    }
    if (m.range[0] > m.range[1]) {
      errors.push(`${prefix}: range min must be <= range max.`);
    }
    const isGating = m.gating_threshold !== undefined && m.gating_threshold !== null;
    if (isGating && JUDGE_NAME_RE.test(m.name)) {
      errors.push(`${prefix}: LLM judge metrics cannot be gating (G4: strictly report-only).`);
    }
    if (m.source === 'collector') {
      if (isGating) {
        if (!m.provenance || !GATING_PROVENANCE_SET.has(m.provenance)) {
          errors.push(
            `${prefix}: gating collector requires Tier-1 (oracle-recomputed) or Tier-2 (parent-process) provenance; '${m.provenance ?? 'unset'}' refused (G3).`
          );
        }
        if (m.parse && m.parse.on_parse_error && m.parse.on_parse_error !== 'fail_closed') {
          errors.push(`${prefix}: gating collector parse.on_parse_error must be 'fail_closed' (G3).`);
        }
      }
      const argv = m.command?.argv ?? [];
      for (const argvErr of validateG3CollectorArgv(argv, allowedCliExecutables)) {
        errors.push(`${prefix}: ${argvErr}`);
      }
    }
  });

  errors.push(...scanPayloadForG2AndG6(metrics));
  return { ok: errors.length === 0, errors };
}

export function validateStep5ClaimsMatrixClient(
  matrix: StudyClaimsMatrix | null,
  valueCard: StudyValueCard | null,
  metrics?: readonly StudyMetricTemplateSpec[]
): StepValidationResult {
  if (!matrix || matrix.rows.length === 0) {
    return { ok: false, errors: ['Add at least one task row to the Claims-to-Tasks Matrix (G1).'] };
  }
  const errors: string[] = [];
  const suiteErr = validateCanonicalSuitePathClient(matrix.suite_name);
  if (suiteErr) {
    errors.push(suiteErr);
  }
  const seenSlugs = new Set<string>();
  const coveredClaims = new Set<string>();

  matrix.rows.forEach((row, idx) => {
    const label = `rows[${idx}] (${row.task_slug || 'unnamed'})`;
    if (!STUDY_TASK_SLUG_RE.test(row.task_slug.trim())) {
      errors.push(`${label}: task_slug must match [a-z0-9][a-z0-9_-]* (max 64 chars).`);
    } else if (seenSlugs.has(row.task_slug)) {
      errors.push(`${label}: duplicate task_slug '${row.task_slug}'.`);
    } else {
      seenSlugs.add(row.task_slug);
    }
    if (!row.prompt_goal.trim()) {
      errors.push(`${label}: prompt_goal is required.`);
    }
    if (row.required_metrics !== undefined) {
      if (!validRequiredMetrics(row.required_metrics, row.report_only_metrics, metrics)) {
        errors.push(
          `${label}: Include at least one required check. Use distinct names from the gating metrics and leave out report-only checks.`
        );
      }
    } else if (!row.gating_reward_rule.trim()) {
      errors.push(`${label}: gating_reward_rule is required (G1).`);
    }
    if (row.claim_id.trim()) coveredClaims.add(row.claim_id.trim());
    for (const cid of row.claims_covered) {
      if (cid.trim()) coveredClaims.add(cid.trim());
    }
  });

  if (valueCard && valueCard.claims.length > 0) {
    for (const claim of valueCard.claims) {
      if (!coveredClaims.has(claim.claim_id)) {
        errors.push(`Locked claim '${claim.claim_id}' is not covered by any task row in the Claims Matrix (G1).`);
      }
    }
  }

  errors.push(...scanPayloadForG2AndG6(matrix));
  return { ok: errors.length === 0, errors };
}

export function validateStep6EnvironmentClient(environment: StudyEnvironmentSpec | null): StepValidationResult {
  if (!environment) {
    return { ok: false, errors: ['Configure the Step 6 environment before continuing.'] };
  }
  const errors: string[] = [];
  if (environment.mode === 'custom_image') {
    const slug = (environment.image_slug ?? '').trim();
    if (!slug || !STUDY_ID_RE.test(slug)) {
      errors.push('custom_image environment requires a valid image_slug.');
    }
  }
  if (environment.byo_runtime_pin) {
    const pinCheck = validateByoRuntimePin(
      environment.byo_runtime_pin,
      environment.mode,
      environment.base_image ?? null
    );
    if (!pinCheck.ok) {
      errors.push(...pinCheck.errors);
    }
  }
  errors.push(...scanPayloadForG2AndG6(environment));
  return { ok: errors.length === 0, errors };
}

export function validateStep7ArmsPlanClient(
  study: StudySpecRevision,
  armsPlan: StudyArmsPlan | null,
  metrics: readonly StudyMetricTemplateSpec[] | null,
  matrix: StudyClaimsMatrix | null,
  environmentOverride?: StudyEnvironmentSpec | null,
  catalog?: string
): StepValidationResult {
  const errors: string[] = [];
  const effectiveEnv = environmentOverride ?? study.environment ?? { mode: 'default_ubuntu' as const };
  if (study.status === 'draft' || !study.value_card_digest) {
    errors.push('Lock the Value Card in Step 3 before sealing Step 7 (G1).');
  }
  const metricCheck = validateStep4MetricsClient(metrics, effectiveEnv.allowed_cli_executables ?? []);
  if (!metricCheck.ok) {
    errors.push(...metricCheck.errors.map((e) => `Step 4: ${e}`));
  }
  const matrixCheck = validateStep5ClaimsMatrixClient(matrix, study.value_card, metrics ?? []);
  if (!matrixCheck.ok) {
    errors.push(...matrixCheck.errors.map((e) => `Step 5: ${e}`));
  } else if (matrix?.rows.some((row) => !matchesRequiredRule(row, metrics ?? []))) {
    errors.push('Review and save the pass rules in Step 5. They must match the required checks before locking.');
  }
  const envCheck = validateStep6EnvironmentClient(effectiveEnv);
  if (!envCheck.ok) {
    errors.push(...envCheck.errors.map((e) => `Step 6: ${e}`));
  }
  if (!armsPlan) {
    errors.push('Configure the Step 7 Arms Plan before sealing Study Lock.');
  } else {
    if (!Number.isInteger(armsPlan.attempts) || armsPlan.attempts < 1 || armsPlan.attempts > MAX_EVAL_ATTEMPTS) {
      errors.push(`arms_plan.attempts must be an integer between 1 and ${MAX_EVAL_ATTEMPTS}.`);
    }
    if (armsPlan.current_model?.trim()) {
      const modelErr = validateGatewayModelFqnClient(armsPlan.current_model, {
        jobKey: armsPlan.job_key,
        catalog,
        fieldLabel: 'arms_plan.current_model',
      });
      if (modelErr) errors.push(modelErr);
    }
    const effectiveArms = Array.isArray(armsPlan.arms)
      ? armsPlan.arms.filter((arm) => !isBareCurrentArmPlaceholder(arm))
      : [];
    const modeError = studyModeError(study.value_card, armsPlan);
    const pinError = studioArmPinError(armsPlan, catalog);
    if (pinError) errors.push(pinError);
    if (modeError) errors.push(modeError);
    if (armsPlan.baseline_only && (study.subject.byo_runtime || effectiveEnv.byo_runtime_pin))
      errors.push(
        'A current-only measurement uses the published harness. A custom runtime requires a named candidate.'
      );
    if (effectiveArms.length === 0 && !armsPlan.baseline_only) {
      errors.push('Define at least one candidate evaluation arm in Step 7.');
    } else {
      const baseAgent = armsPlan.job_key === 'cap_harbor_codex' ? 'codex' : 'claude-code';
      const seenArmNames = new Set<string>();
      effectiveArms.forEach((arm, idx) => {
        const name = arm.name.trim();
        if (!name) {
          errors.push(`arms[${idx}].name is required.`);
        } else if (name === 'current') {
          errors.push(
            `arms[${idx}]: 'current' is reserved for the baseline (set 'Current baseline model' above, or rename this candidate arm so its settings are preserved).`
          );
        } else if (seenArmNames.has(name)) {
          errors.push(`Duplicate arm name '${name}'.`);
        } else {
          seenArmNames.add(name);
        }
        if (arm.model?.trim()) {
          const armModelErr = validateGatewayModelFqnClient(arm.model, {
            jobKey: armsPlan.job_key,
            catalog,
            fieldLabel: `arms[${idx}].model`,
          });
          if (armModelErr) errors.push(armModelErr);
        }
        const effectiveAgent = arm.agent === 'command' || arm.kind === 'command' ? 'command' : baseAgent;
        if (effectiveAgent === 'command') {
          if (!arm.command_argv_json?.trim()) {
            errors.push(`arms[${idx}] (${name || 'command'}) requires command_argv_json.`);
          } else {
            errors.push(...validateByoDriverArgvJson(arm.command_argv_json, `arms[${idx}].command_argv_json`));
          }
          if (arm.subagents_dir?.trim() || arm.instructions_file?.trim() || arm.mcp_servers?.trim()) {
            errors.push(`arms[${idx}] (command) refuses subagents_dir, instructions_file, and mcp_servers.`);
          }
          if (arm.command_env_allowlist) {
            errors.push(...validateByoEnvAllowlist(arm.command_env_allowlist, `arms[${idx}].command_env_allowlist`));
          }
          for (const [k, v] of [
            ['command_setup_requirements', arm.command_setup_requirements],
            ['command_pip_find_links', arm.command_pip_find_links],
            ['command_config_dir', arm.command_config_dir],
            ['claude_dropins_dir', arm.claude_dropins_dir],
          ] as const) {
            if (v?.trim()) {
              const err = validateByoGovernedOverlayPath(v, `arms[${idx}].${k}`);
              if (err) errors.push(err);
            }
          }
        } else {
          if (
            arm.command_argv_json?.trim() ||
            arm.command_setup_requirements?.trim() ||
            arm.command_pip_find_links?.trim() ||
            arm.command_config_dir?.trim() ||
            (arm.command_env_allowlist && arm.command_env_allowlist.length > 0)
          ) {
            errors.push(`arms[${idx}] (non-command) refuses command_* fields.`);
          }
          if (
            baseAgent === 'codex' &&
            (arm.subagents_dir?.trim() || arm.instructions_file?.trim() || arm.claude_dropins_dir?.trim())
          ) {
            errors.push(`arms[${idx}] (codex) refuses subagents_dir, instructions_file, and claude_dropins_dir.`);
          }
        }
      });
    }
    errors.push(...scanPayloadForG2AndG6(armsPlan));
  }
  return { ok: errors.length === 0, errors };
}

export function isStudyStatusSealed(status: StudySpecRevision['status']): boolean {
  return (
    status === 'study_locked' ||
    status === 'calibrated' ||
    status === 'running' ||
    status === 'completed' ||
    status === 'archived'
  );
}

/**
 * Mirrors server/actions/broker.ts SEALED_STUDY_STATUSES: archived studies stay sealed read-only
 * but are strictly refused for Step 9 study-bound launches.
 */
export function isStudyStatusLaunchable(status: StudySpecRevision['status']): boolean {
  return status === 'study_locked' || status === 'calibrated' || status === 'running' || status === 'completed';
}

// ---------------------------------------------------------------------------
// Guided setup, reusable study drafts, and benchmark task handoff helpers
// ---------------------------------------------------------------------------

export function validateReuseStudyIdClient(newStudyId: string, sourceStudyId?: string): StepValidationResult {
  const errors: string[] = [];
  const trimmed = newStudyId.trim();
  if (!STUDY_ID_RE.test(trimmed)) {
    errors.push('New study ID must match ^[a-z0-9][a-z0-9_-]{0,63}$ (1–64 lowercase chars).');
  }
  if (sourceStudyId && trimmed === sourceStudyId.trim()) {
    errors.push(`New study ID must differ from source study '${sourceStudyId}'.`);
  }
  if (trimmed) {
    for (const hit of scanTextForSensitiveTerms(trimmed)) {
      errors.push(`New study ID blocked by G6 secret scan (${hit.label}).`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export interface StudyBenchmarkTasksLink {
  href: string;
  hasSavedMatrix: boolean;
}

/**
 * Builds the benchmark task-intake link for Study Guide.
 * - With a saved claims matrix: /evals?view=benchmarks&tab=create&study=<encoded_id>&revision=<revision_num>
 * - Without a saved claims matrix: ordinary /evals?view=benchmarks&tab=create (no study/revision params)
 * Never puts goals, versions, artifacts, or config into URL query parameters.
 */
export function buildStudyBenchmarkTasksHref(
  study: Pick<StudySpecRevision, 'study_id' | 'revision_num' | 'claims_matrix'> | null
): StudyBenchmarkTasksLink {
  const hasSavedMatrix = Boolean(study?.claims_matrix && study.claims_matrix.rows.length > 0);
  if (hasSavedMatrix && study) {
    return {
      href: `/evals?view=benchmarks&tab=create&study=${encodeURIComponent(study.study_id)}&revision=${encodeURIComponent(String(study.revision_num))}`,
      hasSavedMatrix: true,
    };
  }
  return {
    href: '/evals?view=benchmarks&tab=create',
    hasSavedMatrix: false,
  };
}

export interface GuidedInterviewPromptInput {
  study: Pick<StudySpecRevision, 'study_id' | 'revision_num' | 'status' | 'current_step' | 'subject'> | null;
  intendedOutcome: string;
  versions: string;
  artifactOrExamples: string;
  pendingStudyId?: string;
  mode: 'start' | 'resume';
}

/**
 * Builds a prefill-only guided interview prompt for useStudyProposalHandoff().openInterviewPrompt.
 * Always includes study_id and revision when a study is open, and never auto-sends or triggers writes.
 */
export function buildGuidedInterviewPrompt(input: GuidedInterviewPromptInput): string {
  const outcome = input.intendedOutcome.trim();
  const versions = input.versions.trim();
  const artifact = input.artifactOrExamples.trim();
  const lines: string[] = [];

  if (input.study) {
    const verb = input.mode === 'resume' ? 'Resume' : 'Start';
    lines.push(
      `${verb} the guided Value Study Studio interview for study_id=${input.study.study_id} (revision=${input.study.revision_num}, status=${input.study.status}, current_step=${input.study.current_step}).`
    );
  } else {
    const pendingId = input.pendingStudyId?.trim();
    lines.push(
      pendingId
        ? `Help me start a new Value Study Studio draft (planned study_id=${pendingId}, revision=0 — not yet created).`
        : 'Help me start a new Value Study Studio draft (no study created yet).'
    );
  }

  if (outcome) {
    lines.push(`Intended outcome: ${outcome}`);
  }
  if (versions) {
    lines.push(`Versions to compare: ${versions}`);
  }
  if (artifact) {
    lines.push(`Repo, wheel, skill, or existing examples: ${artifact}`);
  } else if (input.study) {
    const savedParts: string[] = [];
    if (input.study.subject.subject_ref) {
      savedParts.push(`${input.study.subject.subject_kind}: ${input.study.subject.subject_ref}`);
    }
    if (input.study.subject.example_ids.length > 0) {
      savedParts.push(`examples: ${input.study.subject.example_ids.join(', ')}`);
    }
    if (savedParts.length > 0) {
      lines.push(`Saved study subject: ${savedParts.join('; ')}`);
    }
  }

  lines.push(
    'Propose reviewed step edits one step at a time. Explicit Save, Prove, and Launch remain human actions — do not auto-save, lock, or launch.'
  );
  return lines.join('\n');
}

export interface StudySetupStage {
  id: 'brief' | 'card' | 'matrix' | 'lock' | 'trust' | 'readout';
  label: string;
  done: boolean;
  step: number;
}

export interface StudySetupStatus {
  stages: StudySetupStage[];
  completedCount: number;
  totalCount: number;
  nextStep: number;
  nextActionTitle: string;
  nextActionDetail: string;
}

/**
 * Computes Study Guide setup milestones and concise next-action help.
 * Calibration receipts are the SOLE authority for Trust Check qualification:
 * a sealed study with status='study_locked' and a current pass/warn receipt qualifies
 * for Step 9 without repeating Step 8 instructions, and `status` alone never proves
 * Trust Check or Readout completion.
 */
export function computeStudySetupStatus(
  study: StudySpecRevision | null,
  calibrations?: ReadonlyArray<StudyCalibrationReceipt> | null,
  opts?: { hasObservedReadoutRuns?: boolean }
): StudySetupStatus {
  const hasBrief = Boolean(study?.purpose_brief?.summary?.trim());
  const hasCardLock = Boolean(study?.value_card_digest);
  const hasMetrics = Boolean(study?.metrics && study.metrics.length > 0);
  const hasMatrix = Boolean(study?.claims_matrix && study.claims_matrix.rows.length > 0);
  const hasStudyLock = Boolean(study?.study_lock_digest);
  const latestMatchingReceipt = selectLatestMatchingCalibrationReceipt(study, calibrations);
  const hasQualifyingReceipt = latestMatchingReceipt !== null && calibrationIssue(latestMatchingReceipt) === null;
  const hasObservedReadout = Boolean(hasQualifyingReceipt && opts?.hasObservedReadoutRuns);

  const stages: StudySetupStage[] = [
    { id: 'brief', label: 'Purpose brief', done: hasBrief, step: 2 },
    { id: 'card', label: 'Value Card lock', done: hasCardLock, step: 3 },
    { id: 'matrix', label: 'Metrics & matrix', done: hasMetrics && hasMatrix, step: hasMetrics ? 5 : 4 },
    { id: 'lock', label: 'Study Lock', done: hasStudyLock, step: 7 },
    { id: 'trust', label: 'Trust Check', done: hasQualifyingReceipt, step: 8 },
    { id: 'readout', label: 'Readout', done: hasObservedReadout, step: 10 },
  ];
  const completedCount = stages.filter((s) => s.done).length;

  if (!study) {
    return {
      stages,
      completedCount: 0,
      totalCount: stages.length,
      nextStep: 1,
      nextActionTitle: 'Create a draft study or reuse a saved setup',
      nextActionDetail: 'Choose what to test and add a reference or a session example.',
    };
  }
  if (!hasBrief) {
    return {
      stages,
      completedCount,
      totalCount: stages.length,
      nextStep: 2,
      nextActionTitle: 'Save Step 2 Purpose Brief',
      nextActionDetail: 'Describe the outcome, cite an example and define a success criterion.',
    };
  }
  if (!hasCardLock) {
    return {
      stages,
      completedCount,
      totalCount: stages.length,
      nextStep: 3,
      nextActionTitle: 'Review and lock Step 3 Value Card',
      nextActionDetail: 'Define your claims, ground truth, and falsifiers, then explicitly lock the Value Card.',
    };
  }
  if (!hasMetrics) {
    return {
      stages,
      completedCount,
      totalCount: stages.length,
      nextStep: 4,
      nextActionTitle: 'Define Step 4 deterministic metrics',
      nextActionDetail:
        'Add at least one deterministic metric before mapping claims to tasks. Test-backed metrics drive generation, and pinned commands compile through staging.',
    };
  }
  if (!hasMatrix) {
    return {
      stages,
      completedCount,
      totalCount: stages.length,
      nextStep: 5,
      nextActionTitle: 'Save Step 5 Claims Matrix',
      nextActionDetail:
        'Map every Value Card claim to task rows and a canonical suite path, then build tasks in Step 6.',
    };
  }
  if (!hasStudyLock) {
    return {
      stages,
      completedCount,
      totalCount: stages.length,
      nextStep: study.environment ? 7 : 6,
      nextActionTitle: study.environment
        ? 'Review and seal Step 7 Study Lock'
        : 'Set up tasks and environment in Step 6',
      nextActionDetail: 'Verify environment pins, paths, and candidate arms, then explicitly seal Study Lock.',
    };
  }
  if (hasQualifyingReceipt) {
    if (hasObservedReadout) {
      return {
        stages,
        completedCount,
        totalCount: stages.length,
        nextStep: 10,
        nextActionTitle: 'Inspect Step 10 Readout',
        nextActionDetail: 'Review run verdicts and estimated list cost, or reuse this setup for the next release.',
      };
    }
    const warnSuffix =
      latestMatchingReceipt?.overall_trust_status === 'warn' ? ' (with Step 8 warning acknowledged)' : '';
    return {
      stages,
      completedCount,
      totalCount: stages.length,
      nextStep: 9,
      nextActionTitle: `Prepare & confirm Step 9 Measurement Launch${warnSuffix}`,
      nextActionDetail:
        'Current Step 8 calibration receipt qualifies for the sealed digests. Review the confirmation card and explicitly confirm launch, or inspect Step 10 Readout.',
    };
  }
  if (calibrations === null) {
    return {
      stages,
      completedCount,
      totalCount: stages.length,
      nextStep: 8,
      nextActionTitle: 'Checking Step 8 Trust Check receipts…',
      nextActionDetail: 'Loading calibration receipts for the sealed digests before recommending Step 8 or Step 9.',
    };
  }
  return {
    stages,
    completedCount,
    totalCount: stages.length,
    nextStep: 8,
    nextActionTitle: 'Run Step 8 Trust Check',
    nextActionDetail: 'Run Known-Answer ($0.00) and Single-Window Calibration before launching a measurement.',
  };
}
