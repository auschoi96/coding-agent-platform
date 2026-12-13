// Client API wrapper and deterministic pre-gate validators for Value Study Studio (P1-4).
//
// All state changes go strictly through the P1-1 OBO server endpoints under /api/cc/studies/*.
// Client-side validators mirror server G1/G2/G3/G6 rules so step-gate buttons stay disabled
// until every required guardrail passes, while server refusals (400/403/409/502) remain authoritative.

import { GATING_COLLECTOR_PROVENANCES, MAX_REQUESTED_METRICS } from '../../../shared/metric-spec-contract';
import {
  STUDY_ID_RE,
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
  type StudyArmsPlan,
  type StudyByoConfigStageResult,
  type StudyByoStagedFileInput,
  type StudyCalibrationReceipt,
  type StudyClaimsMatrix,
  type StudyEnvironmentSpec,
  type StudyMetricTemplateSpec,
  type StudyPurposeBrief,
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

export function createStudy(payload: {
  study_id: string;
  subject: StudySubjectInput;
  assistant_session_id?: string | null;
}): Promise<StudyMutationResponse> {
  return studyFetchJson<StudyMutationResponse>('/api/cc/studies', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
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
  }>
): Promise<StudyMutationResponse> {
  return studyFetchJson<StudyMutationResponse>(`/api/cc/studies/${encodeURIComponent(studyId)}/revisions`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function lockStudyCard(studyId: string, valueCard: StudyValueCard): Promise<StudyMutationResponse> {
  return studyFetchJson<StudyMutationResponse>(`/api/cc/studies/${encodeURIComponent(studyId)}/lock-card`, {
    method: 'POST',
    body: JSON.stringify({ value_card: valueCard }),
  });
}

export function sealStudyLock(
  studyId: string,
  payload: {
    metrics: StudyMetricTemplateSpec[];
    claims_matrix: StudyClaimsMatrix;
    environment: StudyEnvironmentSpec;
    arms_plan: StudyArmsPlan;
  }
): Promise<StudyMutationResponse> {
  return studyFetchJson<StudyMutationResponse>(`/api/cc/studies/${encodeURIComponent(studyId)}/lock-study`, {
    method: 'POST',
    body: JSON.stringify(payload),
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
  valueCard: StudyValueCard | null
): StepValidationResult {
  if (!matrix || matrix.rows.length === 0) {
    return { ok: false, errors: ['Add at least one task row to the Claims-to-Tasks Matrix (G1).'] };
  }
  const errors: string[] = [];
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
    if (!row.gating_reward_rule.trim()) {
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
  environmentOverride?: StudyEnvironmentSpec | null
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
  const matrixCheck = validateStep5ClaimsMatrixClient(matrix, study.value_card);
  if (!matrixCheck.ok) {
    errors.push(...matrixCheck.errors.map((e) => `Step 5: ${e}`));
  }
  const envCheck = validateStep6EnvironmentClient(effectiveEnv);
  if (!envCheck.ok) {
    errors.push(...envCheck.errors.map((e) => `Step 6: ${e}`));
  }
  if (!armsPlan) {
    errors.push('Configure the Step 7 Arms Plan before sealing Study Lock.');
  } else {
    if (!Number.isInteger(armsPlan.attempts) || armsPlan.attempts < 1 || armsPlan.attempts > 20) {
      errors.push('arms_plan.attempts must be an integer between 1 and 20.');
    }
    if (!Array.isArray(armsPlan.arms) || armsPlan.arms.length === 0) {
      errors.push('Define at least one evaluation arm in Step 7.');
    } else {
      const baseAgent = armsPlan.job_key === 'cap_harbor_codex' ? 'codex' : 'claude-code';
      const seenArmNames = new Set<string>();
      armsPlan.arms.forEach((arm, idx) => {
        const name = arm.name.trim();
        if (!name) {
          errors.push(`arms[${idx}].name is required.`);
        } else if (seenArmNames.has(name)) {
          errors.push(`Duplicate arm name '${name}'.`);
        } else {
          seenArmNames.add(name);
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
