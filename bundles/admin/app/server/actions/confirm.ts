// Ephemeral server-memory HMAC-SHA256 signer and one-shot verifier for App Actions confirmation.
//
// Security invariants:
// - Ephemeral 256-bit key lives strictly in server memory (never persisted).
// - Every token is bound to { confirm_token_id, clicked_by, action_name, job_key, target_resource,
//   job_id, params_sha256, params_summary, estimated_cost_usd, validated_params, expires_at }.
// - Single-use replay protection: confirming a valid token consumes confirm_token_id so any second use
//   is refused with HTTP 409.
// - Constant-time HMAC verification via crypto.timingSafeEqual.

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  ALLOWED_APP_ACTIONS,
  ALLOWED_ARM_SPEC_KEYS,
  ALLOWED_EVAL_JOB_KEYS,
  ALLOWED_EVAL_SUITE_ROLES,
  ALLOWED_KNOWN_ANSWER_JOB_KEYS,
  ALLOWED_PRE_REGISTERED_CLAIMS,
  ALLOWED_REASONING_EFFORTS,
  ALLOWED_STUDY_RUN_KINDS,
  EXPLICIT_COMPONENTS,
  MAX_EVAL_CANDIDATE_ARMS,
  MAX_MEASUREMENT_GROUP_SUITES,
  type AppActionName,
  type BrokerJobKey,
  type EvalArmSpec,
  type EvalJobKey,
  type EvalPreRegisteredClaim,
  type EvalSuiteRole,
  type KnownAnswerJobKey,
  type LaunchEvalRunInput,
  type LaunchKnownAnswerInput,
  type ReasoningEffort,
  type StudyLaunchBinding,
  type StudyRunKind,
  type SuiteLaunchSpec,
} from '../../shared/action-types';
import { hasStudioArmPins, studioArmPinError } from '../../shared/studio-arm-pins';

export const ACTION_CONFIRM_TTL_MS = 10 * 60 * 1000;
export const ACTION_CONFIRM_EXPIRED_ERROR = 'Action confirmation expired — prepare the action again';
export const ACTION_CONFIRM_REPLAY_ERROR = 'Action confirmation was already used — prepare the action again';
export const ACTION_CONFIRM_USER_MISMATCH_ERROR = 'Action confirmation belongs to a different signed-in user';
export const ACTION_CONFIRM_INVALID_ERROR = 'Invalid action confirmation token';

const MAX_CONSUMED_TOKENS = 10_000;
const VALID_ACTIONS: ReadonlySet<string> = new Set(ALLOWED_APP_ACTIONS);
const VALID_JOB_KEYS: ReadonlySet<string> = new Set(ALLOWED_EVAL_JOB_KEYS);
const VALID_KNOWN_ANSWER_JOB_KEYS: ReadonlySet<string> = new Set(ALLOWED_KNOWN_ANSWER_JOB_KEYS);
const VALID_EFFORTS: ReadonlySet<string> = new Set(ALLOWED_REASONING_EFFORTS);
const VALID_SUITE_ROLES: ReadonlySet<string> = new Set(ALLOWED_EVAL_SUITE_ROLES);
const VALID_CLAIMS: ReadonlySet<string> = new Set(ALLOWED_PRE_REGISTERED_CLAIMS);
const VALID_STUDY_RUN_KINDS: ReadonlySet<string> = new Set(ALLOWED_STUDY_RUN_KINDS);
const STUDY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const STUDY_BINDING_KEYS = new Set([
  'study_id',
  'study_revision',
  'value_card_digest',
  'study_lock_digest',
  'study_suite_digest',
  'study_run_kind',
]);
const ISOLATED_PARAM_KEYS = new Set([
  ...STUDY_BINDING_KEYS,
  'job_key',
  'suite',
  'arms',
  'attempts',
  'n_concurrent',
  'model',
  'reasoning_effort',
  'variant',
  'shipped_components',
  'calibration_mode',
  'reason',
  'target_part',
]);
const VALID_ARM_AGENTS: ReadonlySet<string> = new Set(['claude-code', 'codex', 'command']);
const SUITE_SPEC_KEYS = new Set([
  'suite',
  'role',
  'guard_catch_15pt',
  'false_approve_rate',
  'false_block_rate',
  'guard_false_alarm_rate',
]);

export interface SignedChildProfileMeta {
  suite: string;
  role: EvalSuiteRole;
  planned_power?: number;
  sample_seed?: string;
  sample_draws?: number;
  guard_catch_15pt?: number;
  false_approve_rate?: number;
  false_block_rate?: number;
  guard_false_alarm_rate?: number;
}

function parseSuiteSpecs(rawSuites: unknown): SuiteLaunchSpec[] | null {
  if (!Array.isArray(rawSuites) || rawSuites.length < 1 || rawSuites.length > MAX_MEASUREMENT_GROUP_SUITES) {
    return null;
  }
  const out: SuiteLaunchSpec[] = [];
  for (const item of rawSuites) {
    if (!isPlainObject(item) || typeof item.suite !== 'string' || !item.suite) return null;
    if (typeof item.role !== 'string' || !VALID_SUITE_ROLES.has(item.role)) return null;
    for (const k of Object.keys(item)) {
      if (!SUITE_SPEC_KEYS.has(k)) return null;
    }
    const spec: SuiteLaunchSpec = { suite: item.suite, role: item.role as EvalSuiteRole };
    for (const numKey of [
      'guard_catch_15pt',
      'false_approve_rate',
      'false_block_rate',
      'guard_false_alarm_rate',
    ] as const) {
      if (item[numKey] !== undefined) {
        if (typeof item[numKey] !== 'number' || !Number.isFinite(item[numKey])) return null;
        spec[numKey] = item[numKey];
      }
    }
    out.push(spec);
  }
  return out;
}

function parseChildMetaList(raw: unknown): SignedChildProfileMeta[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_MEASUREMENT_GROUP_SUITES) return null;
  const out: SignedChildProfileMeta[] = [];
  for (const item of raw) {
    if (!isPlainObject(item) || typeof item.suite !== 'string' || !item.suite) return null;
    if (typeof item.role !== 'string' || !VALID_SUITE_ROLES.has(item.role)) return null;
    const meta: SignedChildProfileMeta = { suite: item.suite, role: item.role as EvalSuiteRole };
    if (item.sample_seed !== undefined) {
      if (typeof item.sample_seed !== 'string') return null;
      meta.sample_seed = item.sample_seed;
    }
    if (item.sample_draws !== undefined) {
      if (typeof item.sample_draws !== 'number' || !Number.isInteger(item.sample_draws)) return null;
      meta.sample_draws = item.sample_draws;
    }
    for (const numKey of [
      'planned_power',
      'guard_catch_15pt',
      'false_approve_rate',
      'false_block_rate',
      'guard_false_alarm_rate',
    ] as const) {
      if (item[numKey] !== undefined) {
        if (typeof item[numKey] !== 'number' || !Number.isFinite(item[numKey])) return null;
        meta[numKey] = item[numKey];
      }
    }
    out.push(meta);
  }
  return out;
}

function parseArmSpecs(rawArms: unknown): EvalArmSpec[] | null {
  if (!Array.isArray(rawArms) || rawArms.length > MAX_EVAL_CANDIDATE_ARMS) return null;
  const out: EvalArmSpec[] = [];
  const seen = new Set<string>();
  for (const item of rawArms) {
    if (!isPlainObject(item) || typeof item.name !== 'string' || !item.name) return null;
    if (seen.has(item.name)) return null;
    seen.add(item.name);
    for (const k of Object.keys(item)) {
      if (!ALLOWED_ARM_SPEC_KEYS.has(k)) return null;
      if (k === 'command_env_allowlist') {
        if (!Array.isArray(item[k]) || !(item[k] as unknown[]).every((v) => typeof v === 'string')) return null;
      } else if (typeof item[k] !== 'string') {
        return null;
      }
    }
    const spec: EvalArmSpec = { name: item.name };
    if (typeof item.agent === 'string') {
      if (!VALID_ARM_AGENTS.has(item.agent)) return null;
      spec.agent = item.agent as EvalArmSpec['agent'];
    }
    if (typeof item.model === 'string') spec.model = item.model;
    if (typeof item.skills === 'string') spec.skills = item.skills;
    if (typeof item.mcp_servers === 'string') spec.mcp_servers = item.mcp_servers;
    if (typeof item.runtime_image === 'string') spec.runtime_image = item.runtime_image;
    if (typeof item.sdk_package === 'string') spec.sdk_package = item.sdk_package;
    if (typeof item.mcp_tools === 'string') spec.mcp_tools = item.mcp_tools;
    if (typeof item.reader_pair === 'string') spec.reader_pair = item.reader_pair;
    if (typeof item.variant === 'string') spec.variant = item.variant;
    if (typeof item.subagents_dir === 'string') spec.subagents_dir = item.subagents_dir;
    if (typeof item.instructions_file === 'string') spec.instructions_file = item.instructions_file;
    if (typeof item.claude_dropins_dir === 'string') spec.claude_dropins_dir = item.claude_dropins_dir;
    if (typeof item.command_argv_json === 'string') spec.command_argv_json = item.command_argv_json;
    if (typeof item.command_setup_requirements === 'string') {
      spec.command_setup_requirements = item.command_setup_requirements;
    }
    if (typeof item.command_pip_find_links === 'string') spec.command_pip_find_links = item.command_pip_find_links;
    if (typeof item.command_config_dir === 'string') spec.command_config_dir = item.command_config_dir;
    if (Array.isArray(item.command_env_allowlist)) {
      spec.command_env_allowlist = [...(item.command_env_allowlist as string[])];
    }
    out.push(spec);
  }
  return out;
}

function parseStudyBinding(raw: unknown): StudyLaunchBinding | null {
  if (!isPlainObject(raw)) return null;
  for (const k of Object.keys(raw)) {
    if (k !== 'ontology_access' && k !== 'measurement_mode' && !STUDY_BINDING_KEYS.has(k)) return null;
  }
  if (raw.measurement_mode !== undefined && (raw.measurement_mode !== 'pilot' || !raw.study_suite_digest)) return null;
  if (
    raw.ontology_access !== undefined &&
    raw.ontology_access !== 'tools' &&
    (typeof raw.ontology_access !== 'string' || !SHA256_HEX_RE.test(raw.ontology_access))
  )
    return null;
  if (typeof raw.study_id !== 'string' || !STUDY_ID_RE.test(raw.study_id)) return null;
  if (typeof raw.study_revision !== 'number' || !Number.isInteger(raw.study_revision) || raw.study_revision < 1) {
    return null;
  }
  if (typeof raw.value_card_digest !== 'string' || !SHA256_HEX_RE.test(raw.value_card_digest)) return null;
  if (typeof raw.study_lock_digest !== 'string' || !SHA256_HEX_RE.test(raw.study_lock_digest)) return null;
  if (typeof raw.study_run_kind !== 'string' || !VALID_STUDY_RUN_KINDS.has(raw.study_run_kind)) return null;
  if (raw.study_suite_digest !== undefined) {
    if (typeof raw.study_suite_digest !== 'string' || !SHA256_HEX_RE.test(raw.study_suite_digest)) return null;
  }
  return {
    ...(typeof raw.ontology_access === 'string' ? { ontology_access: raw.ontology_access } : {}),
    ...(raw.measurement_mode === 'pilot' && { measurement_mode: 'pilot' as const }),
    study_id: raw.study_id,
    study_revision: raw.study_revision,
    value_card_digest: raw.value_card_digest,
    study_lock_digest: raw.study_lock_digest,
    ...(typeof raw.study_suite_digest === 'string' ? { study_suite_digest: raw.study_suite_digest } : {}),
    study_run_kind: raw.study_run_kind as StudyRunKind,
  };
}

/** The installed suite at guided review time. Separate from study and calibration digests sent to Jobs. */
export interface StudioInstallation {
  installed_release: string;
  installed_inputs_digest: string;
  task_count: number;
}

export interface SignActionConfirmInput {
  studio_once?: true;
  studio_installation?: StudioInstallation;
  studio_suite_key?: string;
  clicked_by: string;
  action_name: AppActionName;
  job_key: BrokerJobKey;
  target_resource: string;
  job_id: string;
  params_sha256: string;
  params_summary: string;
  estimated_cost_usd: number | null;
  /** Effective combined cost used for spend-cap checks (each unpriced child counts as maxLaunchUsd). */
  effective_cap_cost_usd?: number;
  /** Per-child resolved profile metadata for E8 multi-suite group launches. */
  child_metadata?: SignedChildProfileMeta[];
  /** Verified locked study provenance snapshot re-checked at confirm for TOCTOU drift. */
  study_binding?: StudyLaunchBinding;
  /** Installed tree at review time, independent of the chosen historical config. */
  gateway_binding?: { installed_inputs_digest: string; installed_release: string };
  validated_params?: LaunchEvalRunInput;
  validated_known_answer_params?: LaunchKnownAnswerInput;
}

export interface SignedActionConfirmPayload extends SignActionConfirmInput {
  v: 1;
  confirm_token_id: string;
  expires_at: string;
}

export type ConsumeActionConfirmResult =
  | { ok: true; payload: SignedActionConfirmPayload }
  | { ok: false; status: 400 | 403 | 409 | 410; error: string };

export interface ActionConfirmStoreOptions {
  secret?: Buffer;
  ttlMs?: number;
  now?: () => number;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseSignedPayload(raw: unknown): SignedActionConfirmPayload | null {
  if (!isPlainObject(raw)) return null;
  if (raw.v !== 1) return null;
  if (typeof raw.confirm_token_id !== 'string' || raw.confirm_token_id.length < 16) return null;
  if (typeof raw.clicked_by !== 'string' || !raw.clicked_by.trim()) return null;
  if (typeof raw.action_name !== 'string' || !VALID_ACTIONS.has(raw.action_name)) return null;
  if (typeof raw.target_resource !== 'string' || !raw.target_resource.trim()) return null;
  if (typeof raw.job_id !== 'string' || !raw.job_id.trim()) return null;
  if (typeof raw.params_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.params_sha256)) return null;
  if (typeof raw.params_summary !== 'string' || !raw.params_summary.trim()) return null;
  if (
    raw.estimated_cost_usd !== null &&
    (typeof raw.estimated_cost_usd !== 'number' ||
      !Number.isFinite(raw.estimated_cost_usd) ||
      raw.estimated_cost_usd < 0)
  ) {
    return null;
  }
  if (typeof raw.expires_at !== 'string' || Number.isNaN(Date.parse(raw.expires_at))) return null;

  const parsedStudyBinding = raw.study_binding !== undefined ? parseStudyBinding(raw.study_binding) : undefined;
  if (raw.study_binding !== undefined && parsedStudyBinding === null) {
    return null;
  }
  if (parsedStudyBinding?.measurement_mode === 'pilot' && raw.studio_once !== true) return null;
  let installation: StudioInstallation | undefined;
  if (raw.studio_once !== undefined || raw.studio_installation !== undefined) {
    const pin = raw.studio_installation;
    if (
      raw.studio_once !== true ||
      !parsedStudyBinding ||
      !isPlainObject(pin) ||
      Object.keys(pin).length !== 3 ||
      typeof pin.installed_release !== 'string' ||
      !SHA256_HEX_RE.test(pin.installed_release) ||
      typeof pin.installed_inputs_digest !== 'string' ||
      !SHA256_HEX_RE.test(pin.installed_inputs_digest) ||
      typeof pin.task_count !== 'number' ||
      !Number.isSafeInteger(pin.task_count) ||
      pin.task_count < 1
    )
      return null;
    installation = {
      installed_release: pin.installed_release,
      installed_inputs_digest: pin.installed_inputs_digest,
      task_count: pin.task_count,
    };
  }

  if (raw.action_name === 'launch_known_answer') {
    if (raw.gateway_binding !== undefined || raw.studio_suite_key !== undefined) return null;
    if (raw.estimated_cost_usd !== 0 || raw.validated_params !== undefined) return null;
    if (typeof raw.job_key !== 'string' || !VALID_KNOWN_ANSWER_JOB_KEYS.has(raw.job_key)) return null;
    if (!isPlainObject(raw.validated_known_answer_params)) return null;
    const ka = raw.validated_known_answer_params;
    if (hasStudioArmPins(ka) || 'arms' in ka || 'reasoning_effort' in ka) return null;
    if (typeof ka.job_key !== 'string' || ka.job_key !== raw.job_key || typeof ka.suite !== 'string' || !ka.suite) {
      return null;
    }
    if (ka.check_id !== undefined && typeof ka.check_id !== 'string') return null;
    if (ka.suite_digest !== undefined && typeof ka.suite_digest !== 'string') return null;
    if (ka.dry_run !== undefined && typeof ka.dry_run !== 'boolean') return null;
    if (ka.study_id !== undefined && typeof ka.study_id !== 'string') return null;
    if (
      ka.study_revision !== undefined &&
      (typeof ka.study_revision !== 'number' || !Number.isInteger(ka.study_revision))
    ) {
      return null;
    }
    if (ka.value_card_digest !== undefined && typeof ka.value_card_digest !== 'string') return null;
    if (ka.study_lock_digest !== undefined && typeof ka.study_lock_digest !== 'string') return null;
    if (ka.reason !== undefined && typeof ka.reason !== 'string') return null;
    return {
      v: 1,
      confirm_token_id: raw.confirm_token_id,
      clicked_by: raw.clicked_by,
      action_name: 'launch_known_answer',
      job_key: raw.job_key as KnownAnswerJobKey,
      target_resource: raw.target_resource,
      job_id: raw.job_id,
      params_sha256: raw.params_sha256,
      params_summary: raw.params_summary,
      estimated_cost_usd: raw.estimated_cost_usd,
      ...(parsedStudyBinding ? { study_binding: parsedStudyBinding } : {}),
      ...(installation ? { studio_once: true, studio_installation: installation } : {}),
      validated_known_answer_params: {
        job_key: ka.job_key as KnownAnswerJobKey,
        suite: ka.suite,
        ...(typeof ka.check_id === 'string' ? { check_id: ka.check_id } : {}),
        ...(typeof ka.suite_digest === 'string' ? { suite_digest: ka.suite_digest } : {}),
        ...(typeof ka.dry_run === 'boolean' ? { dry_run: ka.dry_run } : {}),
        ...(typeof ka.study_id === 'string' ? { study_id: ka.study_id } : {}),
        ...(typeof ka.study_revision === 'number' ? { study_revision: ka.study_revision } : {}),
        ...(typeof ka.value_card_digest === 'string' ? { value_card_digest: ka.value_card_digest } : {}),
        ...(typeof ka.study_lock_digest === 'string' ? { study_lock_digest: ka.study_lock_digest } : {}),
        ...(typeof ka.reason === 'string' ? { reason: ka.reason } : {}),
      },
      expires_at: raw.expires_at,
    };
  }

  if (raw.validated_known_answer_params !== undefined) return null;
  if (typeof raw.job_key !== 'string' || !VALID_JOB_KEYS.has(raw.job_key)) return null;
  if (!isPlainObject(raw.validated_params)) return null;

  const vp = raw.validated_params;
  let gatewayBinding: SignActionConfirmInput['gateway_binding'];
  if (vp.gateway_config_inputs !== undefined || raw.gateway_binding !== undefined) {
    const binding = raw.gateway_binding;
    if (
      typeof vp.gateway_config_inputs !== 'string' ||
      !SHA256_HEX_RE.test(vp.gateway_config_inputs) ||
      !isPlainObject(binding) ||
      typeof binding.installed_inputs_digest !== 'string' ||
      !SHA256_HEX_RE.test(binding.installed_inputs_digest) ||
      typeof binding.installed_release !== 'string' ||
      !SHA256_HEX_RE.test(binding.installed_release) ||
      raw.job_key !== vp.job_key ||
      raw.study_binding !== undefined ||
      raw.child_metadata !== undefined ||
      raw.effective_cap_cost_usd !== undefined
    ) {
      return null;
    }
    gatewayBinding = {
      installed_inputs_digest: binding.installed_inputs_digest,
      installed_release: binding.installed_release,
    };
  }
  if (
    raw.studio_suite_key !== undefined &&
    (typeof raw.studio_suite_key !== 'string' ||
      !SHA256_HEX_RE.test(raw.studio_suite_key) ||
      !gatewayBinding ||
      gatewayBinding.installed_inputs_digest !== vp.gateway_config_inputs)
  )
    return null;
  if (vp.shipped_components !== undefined && vp.shipped_components !== 'none') return null;
  const parsedArms = parseArmSpecs(vp.arms);
  if (
    typeof vp.job_key !== 'string' ||
    !VALID_JOB_KEYS.has(vp.job_key) ||
    typeof vp.suite !== 'string' ||
    parsedArms === null ||
    typeof vp.attempts !== 'number' ||
    typeof vp.n_concurrent !== 'number'
  ) {
    return null;
  }
  if (hasStudioArmPins(vp)) return null;
  if (
    vp.reasoning_effort !== undefined &&
    (parsedStudyBinding || vp.study_id !== undefined) &&
    (!parsedStudyBinding ||
      vp.job_key !== 'cap_harbor_codex' ||
      raw.job_key !== vp.job_key ||
      raw.target_resource !== `${vp.job_key}:${raw.job_id}` ||
      vp.reasoning_effort !== 'high' ||
      Object.entries(parsedStudyBinding).some(
        ([key, value]) => key !== 'ontology_access' && key !== 'measurement_mode' && vp[key] !== value
      ))
  )
    return null;
  if (parsedArms.some(hasStudioArmPins)) {
    if (
      !parsedStudyBinding ||
      (parsedArms[0]?.reader_pair && parsedStudyBinding.ontology_access !== undefined) ||
      parsedStudyBinding.study_run_kind !== 'measurement' ||
      !parsedStudyBinding.study_suite_digest ||
      Object.entries(parsedStudyBinding).some(
        ([key, value]) => key !== 'ontology_access' && key !== 'measurement_mode' && vp[key] !== value
      ) ||
      raw.job_key !== vp.job_key ||
      raw.target_resource !== `${vp.job_key}:${raw.job_id}` ||
      !/^[1-9][0-9]*$/.test(raw.job_id) ||
      !Number.isSafeInteger(Number(raw.job_id)) ||
      vp.calibration_mode ||
      ('model' in vp && typeof vp.model !== 'string') ||
      Object.keys(vp).some((key) => !ISOLATED_PARAM_KEYS.has(key)) ||
      raw.child_metadata !== undefined ||
      raw.effective_cap_cost_usd !== undefined ||
      vp.variant !== EXPLICIT_COMPONENTS.variant ||
      studioArmPinError({
        arms: parsedArms,
        job_key: vp.job_key,
        current_model: vp.model,
        reasoning_effort: vp.reasoning_effort,
        shipped_components: vp.shipped_components,
      })
    )
      return null;
  }
  if (vp.calibration_mode !== undefined && typeof vp.calibration_mode !== 'boolean') {
    return null;
  }
  if (vp.study_id !== undefined && (typeof vp.study_id !== 'string' || !STUDY_ID_RE.test(vp.study_id))) {
    return null;
  }
  if (
    vp.study_revision !== undefined &&
    (typeof vp.study_revision !== 'number' || !Number.isInteger(vp.study_revision) || vp.study_revision < 1)
  ) {
    return null;
  }
  if (
    vp.value_card_digest !== undefined &&
    (typeof vp.value_card_digest !== 'string' || !SHA256_HEX_RE.test(vp.value_card_digest))
  ) {
    return null;
  }
  if (
    vp.study_lock_digest !== undefined &&
    (typeof vp.study_lock_digest !== 'string' || !SHA256_HEX_RE.test(vp.study_lock_digest))
  ) {
    return null;
  }
  if (
    vp.study_suite_digest !== undefined &&
    (typeof vp.study_suite_digest !== 'string' || !SHA256_HEX_RE.test(vp.study_suite_digest))
  ) {
    return null;
  }
  if (
    vp.study_run_kind !== undefined &&
    (typeof vp.study_run_kind !== 'string' || !VALID_STUDY_RUN_KINDS.has(vp.study_run_kind))
  ) {
    return null;
  }
  if (
    vp.reasoning_effort !== undefined &&
    (typeof vp.reasoning_effort !== 'string' || !VALID_EFFORTS.has(vp.reasoning_effort))
  ) {
    return null;
  }
  const parsedSuites = vp.suites !== undefined ? parseSuiteSpecs(vp.suites) : undefined;
  if (vp.suites !== undefined && parsedSuites === null) {
    return null;
  }
  if (
    vp.pre_registered_claim !== undefined &&
    (typeof vp.pre_registered_claim !== 'string' || !VALID_CLAIMS.has(vp.pre_registered_claim))
  ) {
    return null;
  }
  if (
    raw.effective_cap_cost_usd !== undefined &&
    (typeof raw.effective_cap_cost_usd !== 'number' ||
      !Number.isFinite(raw.effective_cap_cost_usd) ||
      raw.effective_cap_cost_usd < 0)
  ) {
    return null;
  }
  const parsedChildMeta = raw.child_metadata !== undefined ? parseChildMetaList(raw.child_metadata) : undefined;
  if (raw.child_metadata !== undefined && parsedChildMeta === null) {
    return null;
  }

  return {
    v: 1,
    confirm_token_id: raw.confirm_token_id,
    clicked_by: raw.clicked_by,
    action_name: raw.action_name as AppActionName,
    job_key: raw.job_key as EvalJobKey,
    target_resource: raw.target_resource,
    job_id: raw.job_id,
    params_sha256: raw.params_sha256,
    params_summary: raw.params_summary,
    estimated_cost_usd: raw.estimated_cost_usd,
    ...(typeof raw.effective_cap_cost_usd === 'number' ? { effective_cap_cost_usd: raw.effective_cap_cost_usd } : {}),
    ...(parsedChildMeta ? { child_metadata: parsedChildMeta } : {}),
    ...(gatewayBinding ? { gateway_binding: gatewayBinding } : {}),
    ...(typeof raw.studio_suite_key === 'string' ? { studio_suite_key: raw.studio_suite_key } : {}),
    ...(parsedStudyBinding ? { study_binding: parsedStudyBinding } : {}),
    ...(installation ? { studio_once: true, studio_installation: installation } : {}),
    validated_params: {
      job_key: vp.job_key as EvalJobKey,
      suite: vp.suite,
      ...(typeof vp.gateway_config_inputs === 'string' ? { gateway_config_inputs: vp.gateway_config_inputs } : {}),
      ...(parsedSuites ? { suites: parsedSuites } : {}),
      ...(typeof vp.pre_registered_claim === 'string'
        ? { pre_registered_claim: vp.pre_registered_claim as EvalPreRegisteredClaim }
        : {}),
      arms: parsedArms,
      attempts: vp.attempts,
      n_concurrent: vp.n_concurrent,
      ...(typeof vp.model === 'string' ? { model: vp.model } : {}),
      ...(typeof vp.skills === 'string' ? { skills: vp.skills } : {}),
      ...(typeof vp.mcp_servers === 'string' ? { mcp_servers: vp.mcp_servers } : {}),
      ...(typeof vp.variant === 'string' ? { variant: vp.variant } : {}),
      ...(vp.shipped_components === 'none' ? { shipped_components: 'none' as const } : {}),
      ...(typeof vp.subagents_dir === 'string' ? { subagents_dir: vp.subagents_dir } : {}),
      ...(typeof vp.reasoning_effort === 'string' ? { reasoning_effort: vp.reasoning_effort as ReasoningEffort } : {}),
      ...(typeof vp.calibration_mode === 'boolean' ? { calibration_mode: vp.calibration_mode } : {}),
      ...(typeof vp.study_id === 'string' ? { study_id: vp.study_id } : {}),
      ...(typeof vp.study_revision === 'number' ? { study_revision: vp.study_revision } : {}),
      ...(typeof vp.value_card_digest === 'string' ? { value_card_digest: vp.value_card_digest } : {}),
      ...(typeof vp.study_lock_digest === 'string' ? { study_lock_digest: vp.study_lock_digest } : {}),
      ...(typeof vp.study_suite_digest === 'string' ? { study_suite_digest: vp.study_suite_digest } : {}),
      ...(typeof vp.study_run_kind === 'string' ? { study_run_kind: vp.study_run_kind as StudyRunKind } : {}),
      ...(typeof vp.reason === 'string' ? { reason: vp.reason } : {}),
      ...(typeof vp.target_part === 'string' ? { target_part: vp.target_part } : {}),
    },
    expires_at: raw.expires_at,
  };
}

export class ActionConfirmStore {
  private readonly secret: Buffer;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly consumedIds = new Set<string>();

  constructor(options: ActionConfirmStoreOptions = {}) {
    this.secret = options.secret ? Buffer.from(options.secret) : randomBytes(32);
    this.ttlMs = options.ttlMs ?? ACTION_CONFIRM_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private signBody(encodedPayload: string): string {
    return createHmac('sha256', this.secret).update(encodedPayload, 'utf8').digest('base64url');
  }

  sign(input: SignActionConfirmInput): {
    confirmToken: string;
    confirmTokenId: string;
    expiresAt: string;
  } {
    const confirmTokenId = randomUUID();
    const expiresAt = new Date(this.now() + this.ttlMs).toISOString();
    const payload: SignedActionConfirmPayload = {
      v: 1,
      confirm_token_id: confirmTokenId,
      clicked_by: input.clicked_by,
      action_name: input.action_name,
      job_key: input.job_key,
      target_resource: input.target_resource,
      job_id: input.job_id,
      params_sha256: input.params_sha256,
      params_summary: input.params_summary,
      estimated_cost_usd: input.estimated_cost_usd,
      ...(input.effective_cap_cost_usd !== undefined ? { effective_cap_cost_usd: input.effective_cap_cost_usd } : {}),
      ...(input.child_metadata !== undefined ? { child_metadata: input.child_metadata } : {}),
      ...(input.study_binding !== undefined ? { study_binding: input.study_binding } : {}),
      ...(input.studio_once ? { studio_once: true } : {}),
      ...(input.studio_installation ? { studio_installation: input.studio_installation } : {}),
      ...(input.studio_suite_key !== undefined ? { studio_suite_key: input.studio_suite_key } : {}),
      ...(input.gateway_binding !== undefined ? { gateway_binding: input.gateway_binding } : {}),
      ...(input.validated_params !== undefined ? { validated_params: input.validated_params } : {}),
      ...(input.validated_known_answer_params !== undefined
        ? { validated_known_answer_params: input.validated_known_answer_params }
        : {}),
      expires_at: expiresAt,
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = this.signBody(encoded);
    return {
      confirmToken: `${encoded}.${sig}`,
      confirmTokenId,
      expiresAt,
    };
  }

  consume(token: unknown, currentUser: string): ConsumeActionConfirmResult {
    if (typeof token !== 'string') {
      return { ok: false, status: 400, error: ACTION_CONFIRM_INVALID_ERROR };
    }
    const trimmed = token.trim();
    const dotIdx = trimmed.indexOf('.');
    if (dotIdx <= 0 || dotIdx === trimmed.length - 1 || trimmed.indexOf('.', dotIdx + 1) !== -1) {
      return { ok: false, status: 400, error: ACTION_CONFIRM_INVALID_ERROR };
    }

    const encoded = trimmed.slice(0, dotIdx);
    const providedSig = trimmed.slice(dotIdx + 1);
    const expectedSig = this.signBody(encoded);
    const providedBuf = Buffer.from(providedSig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
      return { ok: false, status: 400, error: ACTION_CONFIRM_INVALID_ERROR };
    }

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      return { ok: false, status: 400, error: ACTION_CONFIRM_INVALID_ERROR };
    }

    const payload = parseSignedPayload(parsedRaw);
    if (!payload) {
      return { ok: false, status: 400, error: ACTION_CONFIRM_INVALID_ERROR };
    }

    if (Date.parse(payload.expires_at) <= this.now()) {
      return { ok: false, status: 410, error: ACTION_CONFIRM_EXPIRED_ERROR };
    }

    if (payload.clicked_by !== currentUser) {
      return { ok: false, status: 403, error: ACTION_CONFIRM_USER_MISMATCH_ERROR };
    }

    if (this.consumedIds.has(payload.confirm_token_id)) {
      return { ok: false, status: 409, error: ACTION_CONFIRM_REPLAY_ERROR };
    }

    if (this.consumedIds.size >= MAX_CONSUMED_TOKENS) {
      const oldest = this.consumedIds.values().next().value;
      if (oldest !== undefined) this.consumedIds.delete(oldest);
    }
    this.consumedIds.add(payload.confirm_token_id);

    return { ok: true, payload };
  }
}
