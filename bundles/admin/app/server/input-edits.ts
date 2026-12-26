// Shared server-side OBO installed-input reader, plain-YAML parser, strict JSON parser,
// L1a-parity validator, and deterministic server-side diff engine for `edit_inputs` and
// `set_harness_models` (reused by Assistant tools and L1 quick-path UI buttons).
//
// Trust & parity invariants:
// - Reads installed inputs strictly via caller OBO (`apiCall` + `runSql` inside `asUser`).
// - Matches `evals/harbor/cap_harbor/draft_change.py` (L1a) and `ops/cap_kit_ops/changes.py` byte-for-byte:
//   - `edits_json` UTF-8 <= 8192 bytes, 1..50 ops for `edit_inputs`.
//   - `edit_inputs` edits ONLY `kit.yaml` and `kill-switch.json` (hard refuses `coding-agent-config.json`,
//     `client.json`, other files, `terraform.trace_table`, `IMMUTABLE`, and `BUNDLE_IMMUTABLE` keys).
//   - `set_harness_models` edits ONLY `coding-agent-config.json` (enforces `update_mask`, refuses `cap_assistant`,
//     verifies granted org services and `default_models` subset).
//   - Strict JSON type preservation, refusal of missing deletes/removes and no-op edits ("nothing to draft").
//   - Server-computed `InputEditDiffLine[]` and `touchesAccess` derived strictly from installed docs + ops.

import { createHash } from 'node:crypto';
import posixPath from 'node:path/posix';
import { AGENT_NATIVE_OWNERSHIP_SPEC, legacyAgentNativeSettingsError } from '../shared/agent-native-ownership';
import { isForbiddenUnicodeCodePoint } from '../shared/change-types';
import type { PriceEntry } from '../shared/cost-preview';
import type { InputEditDiffLine, SkillOverlayFilePreview } from '../shared/assistant-types';
import { validateAgentNativeConfig } from './agent-native-config';
import {
  PLAIN_CATALOG_RE,
  classifyDatabricksError,
  INPUTS_UPGRADE_HINT,
  installRecordPath,
  readInstallRecord,
  type ApiCall,
  type SqlRunner,
} from './install-record';
import {
  DEFAULT_MODEL_RATE_LIMITS_NOTE,
  KIT_BASE_AND_ADMIN_SERVICES,
  ROLLBACK_PART_KINDS,
  SYSTEM_AI_MODEL_FQN_RE,
  type CanonicalAddModelServicePayload,
  type RollbackPartKind,
} from '../shared/parts-types';
import { errorMessage } from './kit';

export { DEFAULT_MODEL_RATE_LIMITS_NOTE };
export type AddModelServicePayload = CanonicalAddModelServicePayload;

export interface EvaluatedAddModelService {
  payload: AddModelServicePayload;
  editsJson: string;
  diffLines: InputEditDiffLine[];
  touchesAccess: boolean;
  warnings: string[];
}

export interface RollbackPartPayload {
  target_digest: string;
  part_kind: RollbackPartKind;
  part_name?: string;
}

// ---- L1a & changes.py parity constants ----

export const MAX_EDITS_BYTES = 8192;
export const MAX_SKILL_EDITS_BYTES = 8192;
export const MAX_SKILL_FILE_BYTES = 262144; // 256 KiB per skill text file
export const MAX_SKILL_TOTAL_BYTES = 2097152; // 2 MiB total per skill overlay (text only)
export const MAX_SKILL_DESCRIPTION_CHARS = 512;
export const MAX_SKILL_EXTRA_FILES = 16;
export const SKILL_VERSION_MIN = 1;
export const SKILL_VERSION_MAX = 999;
export const MAX_EDITS_OPS = 50;
export const MAX_PATH_DEPTH = 8;

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
export const SKILL_ID_RE = /^([a-z0-9][a-z0-9-]{0,62})-v([1-9][0-9]{0,2})$/;
export const SKILL_FILE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const STAGING_USER_HASH_RE = /^[0-9a-f]{16}$/;
export const STAGING_ID_RE = /^stg-[0-9a-f]{24}$/;
export const SKILL_SCHEMAS: ReadonlySet<string> = new Set(['cap_skills_stable', 'cap_skills_beta']);
export const SKILL_MODES = ['stage_version', 'set_enabled_skills'] as const;
export type SkillMode = (typeof SKILL_MODES)[number];

export const EDIT_INPUTS_FILES = ['kit.yaml', 'kill-switch.json'] as const;
export type EditInputsFile = (typeof EDIT_INPUTS_FILES)[number];

export const INSTALLED_INPUT_FILES = ['kit.yaml', 'kill-switch.json', 'coding-agent-config.json'] as const;
export type InstalledInputFile = (typeof INSTALLED_INPUT_FILES)[number];

export const EDIT_INPUTS_OPS = ['set', 'delete', 'add_unique', 'remove'] as const;

export const SHA256_RE = /^[0-9a-f]{64}$/;
export const ENV_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
export const AGENT_NAME_RE = /^CODING_AGENT_[A-Z0-9_]+$/;
export const DEFAULT_MODEL_KEY_RE = /^[a-z][a-z0-9_]*$/;
export const SERVICE_SHORT_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
export const BUNDLE_VAR_NAME_RE = /^[a-z][a-z0-9_]*$/;
export const POLICY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const PLAIN_DECIMAL_RE = /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/;
export const MAX_EVAL_SPEND_CAP_USD = 1000;
const EVAL_SPEND_CAP_KEYS: ReadonlySet<string> = new Set(['eval_daily_usd_cap', 'max_launch_usd']);

// Exact match to ops/cap_kit_ops/changes.py:IMMUTABLE
export const IMMUTABLE_KIT_KEYS: ReadonlySet<string> = new Set([
  'catalog',
  'workspace_host',
  'workspace_id',
  'account_id',
  'kit_folder',
  'ci_client_id',
  'probe_client_id',
  'eval_client_id',
  'trial_client_id',
  'image_publisher_client_id',
  'provisioning_client_id',
]);

// Exact match to ops/cap_kit_ops/changes.py:BUNDLE_IMMUTABLE (including Slice 1's `reviewers_group`)
export const BUNDLE_IMMUTABLE_KEYS: ReadonlySet<string> = new Set([
  'catalog',
  'workspace_id',
  'kit_folder',
  'ci_application_id',
  'probe_application_id',
  'eval_application_id',
  'trial_application_id',
  'trial_secret',
  'reviewers_group',
  'environment',
  'kit_commit',
]);

// Exact match to ops/cap_kit_ops/changes.py:ACCESS_KEYS
export const ACCESS_KEYS: ReadonlySet<string> = new Set([
  'terraform.eval_job_deployers',
  'terraform.obs_readers',
  'terraform.eval_readers',
  'terraform.transcript_readers',
  'terraform.trace_readers',
  'terraform.trace_writers',
  'terraform.model_service_users',
  'terraform.pilot_model_service_users',
  'terraform.study_reader_model_services',
  'terraform.beta_skill_users',
  'terraform.secret_recorders',
  'terraform.grant_policies',
  'terraform.trace_table',
  'terraform.trace_row_filter_function',
  'terraform.admin_app_name',
  'terraform.extra_model_services',
  'terraform.developer_owned_model_services',
  'bundles.admin.admin_user',
  'bundles.admin.allow_eval_launch',
  'bundles.admin.eval_daily_usd_cap',
  'bundles.admin.max_launch_usd',
  'command_center_group',
  'bundles.evals.session_reviewers',
  'bundles.evals.integrity_reviewers',
]);

// Derived from infra/terraform/workspace/coding_agent_config.tf:41 update_mask
export const CODING_AGENT_UPDATE_MASK_KEYS: ReadonlySet<string> = new Set([
  'default_agent',
  'enabled_agents',
  'mcp_servers',
  'skills',
  'smart_defaults',
]);

export const KIT_DEFAULT_MODEL_SERVICES: ReadonlySet<string> = new Set([
  'coding_default',
  'coding_fast',
  'coding_codex',
]);
export const ADMIN_ONLY_MODEL_SERVICES: ReadonlySet<string> = new Set(['cap_assistant']);
export const EVAL_ONLY_MODEL_SERVICES: ReadonlySet<string> = new Set(['cap_judge']);
export const OVERLAY_BASE_SERVICES: ReadonlySet<string> = new Set([
  ...KIT_DEFAULT_MODEL_SERVICES,
  ...ADMIN_ONLY_MODEL_SERVICES,
  ...EVAL_ONLY_MODEL_SERVICES,
]);
export const OVERLAY_SERVICE_KEY_RE = /^[a-z][a-z0-9_]{1,62}$/;
export const SYSTEM_AI_MODEL_RE = /^system\.ai\.[a-zA-Z0-9._-]+$/;
export const EMBEDDING_MODEL_RE = /(?:^|[._-])(?:bge|gte|embed|embedding|embeddings|rerank|reranker)(?:[._-]|$)/i;
export const ALL_DEVELOPERS_MODEL_WARNING = 'Every developer gets this model.';
export const EVAL_ONLY_MODEL_PICKER_NOTICE =
  "eval-only: not in developers' model picker (anyone in model_service_users can still call it by its full name).";
export const EVAL_BASELINE_LISTED_NOTICE =
  "A service you'll use as an eval baseline or arm must be listed (addToClaudeModels/addToCodexModels), so it can't be pilot-only.";
export const RULE_204_FALLBACK_WARNING =
  'Every fallback must accept every client parameter the primary gets, including adaptive thinking — verify on system.ai before relying on it.';
export const GAP_71_INSTALLER_NOTICE =
  'On machines without MDM, developers pick up the updated routing at their next ug launch (or within 15 minutes, from the updater), with nothing to run; MDM-managed machines get it at the next MDM run.';

// Exact match to ops/cap_kit_ops/coding_agent_config.py & evals/harbor/cap_harbor/draft_change.py
export const ALLOWED_CODING_AGENTS: ReadonlySet<string> = new Set(['CODING_AGENT_CLAUDE_CODE', 'CODING_AGENT_CODEX']);
export const ALLOWED_HARNESS_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'models',
  'default_models',
  'http_headers',
  'smart_routing',
  'tracing',
  'agent_native_config',
]);
export const HARNESS_SETTING_KEYS: ReadonlySet<string> = new Set([
  'http_headers',
  'smart_routing',
  'tracing',
  'agent_native_config',
]);
export type HarnessSettingKey = 'http_headers' | 'smart_routing' | 'tracing' | 'agent_native_config';

export const CLAUDE_DEFAULT_MODEL_KEYS: ReadonlySet<string> = new Set([
  'default_model',
  'default_opus_model',
  'default_sonnet_model',
  'default_haiku_model',
]);
export const CODEX_DEFAULT_MODEL_KEYS: ReadonlySet<string> = new Set(['default_model']);
export const DEFAULT_MODEL_KEYS_BY_AGENT: Record<string, ReadonlySet<string>> = {
  CODING_AGENT_CLAUDE_CODE: CLAUDE_DEFAULT_MODEL_KEYS,
  CODING_AGENT_CODEX: CODEX_DEFAULT_MODEL_KEYS,
};

export const OFFER_SYSTEM_AI_MODEL_RE = /^system\.ai\.[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const MCP_SERVER_FQN_RE = /^[A-Za-z0-9_]+\.[A-Za-z0-9_]+\.[A-Za-z0-9_-]+$/;
export const SKILL_FQN_RE = /^[A-Za-z0-9_]+\.[A-Za-z0-9_]+\.([a-z0-9][a-z0-9-]*)-v([1-9][0-9]*)$/;
export const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export const MAX_HTTP_HEADERS = 32;
export const MAX_HTTP_HEADER_VALUE_LEN = 1024;
export const MAX_SETTING_DEPTH = 16;
export const MAX_AGENT_NATIVE_SETTINGS_BYTES = 16384;
export const MAX_MCP_SERVER_FQN_LEN = 255;

export const EDIT_CODING_AGENT_CONFIG_OPS = [
  'set_default_agent',
  'enable_agent',
  'disable_agent',
  'set_harness_models',
  'set_harness_setting',
  'clear_harness_setting',
  'add_mcp_server',
  'remove_mcp_server',
  'set_mcp_servers',
  'add_skill',
  'remove_skill',
  'set_skills',
  'set_smart_defaults',
  'clear_smart_defaults',
] as const;
export type EditCodingAgentConfigOpName = (typeof EDIT_CODING_AGENT_CONFIG_OPS)[number];

// Derived from infra/terraform/workspace/kit.tf:26-41 (matching draft_change.py)
const KIT_TOP_REQUIRED: ReadonlySet<string> = new Set([
  'catalog',
  'workspace_host',
  'workspace_id',
  'account_id',
  'warehouse_id',
  'kit_folder',
  'ci_client_id',
  'probe_client_id',
  'eval_client_id',
  'trial_client_id',
]);
const KIT_TOP_OPTIONAL: ReadonlySet<string> = new Set([
  'image_publisher_client_id',
  'provisioning_client_id',
  'command_center_group',
]);
const KIT_BUNDLES: ReadonlySet<string> = new Set(['core', 'telemetry', 'evals', 'admin']);
const KIT_TF_REQUIRED: ReadonlySet<string> = new Set([
  'eval_job_deployers',
  'obs_readers',
  'model_service_users',
  'eval_readers',
  'trace_table',
]);
const KIT_TF_OPTIONAL: ReadonlySet<string> = new Set([
  'extra_model_services',
  'developer_owned_model_services',
  'study_reader_model_services',
  'trace_writers',
  'trace_row_filter_function',
  'trace_readers',
  'trace_view_days',
  'sensitive_tool_pattern',
  'transcript_readers',
  'grant_policies',
  'admin_app_name',
  'secret_recorders',
  'pilot_model_service_users',
  'beta_skill_users',
]);
const KIT_TF_STRINGS: ReadonlySet<string> = new Set([
  'trace_table',
  'trace_row_filter_function',
  'sensitive_tool_pattern',
  'admin_app_name',
]);
const KIT_TF_LISTS: ReadonlySet<string> = new Set([
  'eval_job_deployers',
  'obs_readers',
  'model_service_users',
  'eval_readers',
  'extra_model_services',
  'developer_owned_model_services',
  'study_reader_model_services',
  'trace_writers',
  'trace_readers',
  'transcript_readers',
  'secret_recorders',
  'beta_skill_users',
]);
const KIT_POLICY_REQUIRED: ReadonlySet<string> = new Set([
  'schema',
  'for_securable_type',
  'to_principals',
  'when_condition',
]);
const KIT_POLICY_STRINGS: ReadonlySet<string> = new Set(['schema', 'for_securable_type', 'when_condition', 'comment']);
const KIT_POLICY_ATTRIBUTES: ReadonlySet<string> = new Set([...KIT_POLICY_REQUIRED, ...KIT_POLICY_STRINGS]);

const PROTO_FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const YAML_BOOLISH_RE = /^(?:y|n|yes|no|on|off)$/i;
const PLAIN_INT_RE = /^-?(?:0|[1-9][0-9]*)$/;
const PLAIN_FLOAT_RE = /^-?(?:0|[1-9][0-9]*)\.[0-9]+$/;
const NUMBERISH_RE = /^[-+]?\.?[0-9]/;

// ---- Public types & error class ----

export type JsonScalar = string | number | boolean;

export type EditInputsOp =
  | { file: EditInputsFile; op: 'set'; path: string[]; value: unknown }
  | { file: EditInputsFile; op: 'delete'; path: string[] }
  | { file: EditInputsFile; op: 'add_unique'; path: string[]; value: JsonScalar }
  | { file: EditInputsFile; op: 'remove'; path: string[]; value: JsonScalar }
  | { file: EditInputsFile; op: 'remove'; path: string[]; match: Record<string, JsonScalar> };

export interface SetHarnessModelsPayload {
  agent: string;
  model_services: string[];
  default_models?: Record<string, string>;
}

export interface InstalledInputsSnapshot {
  baseRelease: string;
  installedDigest: string;
  kitYamlText: string;
  kitDoc: Record<string, unknown>;
  kitYamlHasComments: boolean;
  killSwitchText: string | null;
  killSwitchDoc: Record<string, unknown> | null;
  codingAgentConfigText: string | null;
  codingAgentConfigDoc: Record<string, unknown> | null;
  installedPaths?: string[] | null;
  releasePaths?: string[] | null;
}

export interface EvaluatedEditInputs {
  ops: EditInputsOp[];
  editsJson: string;
  diffLines: InputEditDiffLine[];
  touchesAccess: boolean;
  kitChanged: boolean;
  killSwitchChanged: boolean;
  kitYamlHasComments: boolean;
  filesTouched: EditInputsFile[];
  newKitDoc: Record<string, unknown>;
  newKillSwitchDoc: Record<string, unknown> | null;
}

export interface EvaluatedSetHarnessModels {
  payload: SetHarnessModelsPayload;
  editsJson: string;
  diffLines: InputEditDiffLine[];
  touchesAccess: boolean;
  newCodingAgentConfigDoc: Record<string, unknown>;
}

export interface OfferSystemAiModelPayload {
  agent: string;
  model: string;
  acknowledged_risks: true;
}

export interface EvaluatedOfferSystemAiModel {
  payload: OfferSystemAiModelPayload;
  editsJson: string;
  diffLines: InputEditDiffLine[];
  touchesAccess: boolean;
  newCodingAgentConfigDoc: Record<string, unknown>;
}

export class InputEditError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly nextAction = 'Fix the edit parameters and retry.'
  ) {
    super(message);
    this.name = 'InputEditError';
  }
}

// ---- Character & type helpers ----
// Two-tier invisible-Unicode rule (Co-owner + M17, 2026-12-01; kept in step with ops/cap_kit_ops/changes.py and
// evals/harbor/cap_harbor/plain_yaml.py via tests/harbor/fixtures/plain-yaml-cases.json):
// 1. YAML/JSON config values (kit.yaml, kill-switch.json, coding-agent-config.json, envs/) refuse ALL Unicode Format
//    (Cf, including ZWJ/ZWNJ/bidi), Private-Use (Co, BMP + supplementary planes), and Tag (U+E0000..U+E007F) characters,
//    both raw and backslash-escaped, naming the 1-based line and U+XXXX code point.
// 2. Skill text (checked in cap-deploy) refuses Tag, bidi, and Co while allowing other Cf (e.g. ZWNJ/ZWJ), and approval
//    surfaces (changes.report() and ChangeSet.tsx) visibly escape EVERY Cf/Co/Tag character as <U+XXXX>.
function formatUnicodePoint(cp: number): string {
  return `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
}

export function findForbiddenUnicodeChar(value: string, allowNewline = false): string | null {
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (allowNewline && cp === 0x0a) continue;
    if (isForbiddenUnicodeCodePoint(cp, ch)) {
      return formatUnicodePoint(cp);
    }
  }
  return null;
}

function hasControlChars(value: string): boolean {
  return findForbiddenUnicodeChar(value) !== null;
}

function findEscapedYamlInvisibleCodePoint(qtext: string): number | null {
  for (let i = 0; i < qtext.length; ) {
    if (qtext[i] !== '\\') {
      i += 1;
      continue;
    }
    const esc = qtext[i + 1] ?? '';
    const width = esc === 'x' ? 2 : esc === 'u' ? 4 : esc === 'U' ? 8 : 0;
    if (width > 0 && i + 2 + width <= qtext.length) {
      const hex = qtext.slice(i + 2, i + 2 + width);
      if (/^[0-9a-fA-F]+$/.test(hex)) {
        let cp = Number.parseInt(hex, 16);
        let step = 2 + width;
        if (
          esc === 'u' &&
          cp >= 0xd800 &&
          cp <= 0xdbff &&
          qtext.slice(i + 6, i + 8) === '\\u' &&
          i + 12 <= qtext.length
        ) {
          const loHex = qtext.slice(i + 8, i + 12);
          if (/^[0-9a-fA-F]+$/.test(loHex)) {
            const lo = Number.parseInt(loHex, 16);
            if (lo >= 0xdc00 && lo <= 0xdfff) {
              cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
              step = 12;
            }
          }
        }
        if (cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff)) {
          if (cp !== 0x09 && cp !== 0x0a && cp !== 0x0d && isForbiddenUnicodeCodePoint(cp)) {
            return cp;
          }
        }
        i += step;
        continue;
      }
    }
    i += 2;
  }
  return null;
}

function findYamlBadChar(text: string): { line: number; code: number } | null {
  let line = 1;
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    i += cp > 0xffff ? 2 : 1;
    if (cp === 0x0a) {
      line += 1;
      continue;
    }
    if (cp === 0x09) {
      continue;
    }
    if (isForbiddenUnicodeCodePoint(cp, ch)) {
      return { line, code: cp };
    }
  }
  return null;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function typeTag(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float';
  if (typeof value === 'string') return 'str';
  if (Array.isArray(value)) return 'list';
  if (typeof value === 'object') return 'dict';
  return typeof value;
}

export function isJsonScalar(value: unknown): value is JsonScalar {
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') {
    return Number.isFinite(value) && Math.abs(value) < AGENT_NATIVE_OWNERSHIP_SPEC.codex_number_abs_limit_exclusive;
  }
  return false;
}

export function strictEqual(a: unknown, b: unknown): boolean {
  const ta = typeTag(a);
  const tb = typeTag(b);
  if (ta !== tb) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((x, i) => strictEqual(x, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && strictEqual(a[k], b[k]));
  }
  return Object.is(a, b);
}

function checkFiniteAndSafeKeys(obj: unknown, where: string): void {
  if (typeof obj === 'string') {
    const badChar = findForbiddenUnicodeChar(obj);
    if (badChar !== null) {
      throw new InputEditError(`forbidden invisible/format/tag/private-use character ${badChar} at ${where}`);
    }
    return;
  }
  if (typeof obj === 'number') {
    if (!Number.isFinite(obj) || Math.abs(obj) >= AGENT_NATIVE_OWNERSHIP_SPEC.codex_number_abs_limit_exclusive) {
      throw new InputEditError(
        AGENT_NATIVE_OWNERSHIP_SPEC.reason_templates.codex_number_range.replace('{path}', where)
      );
    }
    return;
  }
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i++) {
      checkFiniteAndSafeKeys(obj[i], `${where}[${i}]`);
    }
    return;
  }
  if (isPlainObject(obj)) {
    for (const [k, v] of Object.entries(obj)) {
      if (PROTO_FORBIDDEN_KEYS.has(k)) {
        throw new InputEditError(`forbidden key ${JSON.stringify(k)} at ${where}`);
      }
      const badKeyChar = findForbiddenUnicodeChar(k);
      if (badKeyChar !== null) {
        throw new InputEditError(
          `forbidden invisible/format/tag/private-use character ${badKeyChar} in key at ${where}`
        );
      }
      checkFiniteAndSafeKeys(v, `${where}.${k}`);
    }
  }
}

function deepCloneJson<T>(value: T): T {
  return structuredClone(value);
}

// ---- Strict RFC 8259 JSON parser (refuses duplicate keys & non-finite constants) ----

export function parseJsonStrict(raw: string, label: string): unknown {
  return parseCheckedJson(raw, label, false);
}

// Databricks bundle state includes multiline Job descriptions. Permit LF in
// values here only. Config, marker and key validation stay strict.
export function parseDeploymentState(raw: string): unknown {
  return parseCheckedJson(raw, 'deployed resources', true);
}

function parseCheckedJson(raw: string, label: string, multilineValues: boolean): unknown {
  let i = 0;
  const n = raw.length;

  const skipWs = (): void => {
    while (i < n) {
      const ch = raw[i];
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        i += 1;
      } else {
        break;
      }
    }
  };

  const parseString = (value = false): string => {
    const start = i;
    if (raw[i] !== '"') {
      throw new InputEditError(`invalid JSON in ${label}: expected '"' at offset ${i}`);
    }
    i += 1;
    while (i < n) {
      const ch = raw[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        let decoded: string;
        try {
          decoded = JSON.parse(raw.slice(start, i)) as string;
        } catch (e) {
          throw new InputEditError(`invalid JSON in ${label}: ${errorMessage(e)}`);
        }
        const badChar = findForbiddenUnicodeChar(decoded, value && multilineValues);
        if (badChar !== null) {
          const lineNum = raw.slice(0, start).split('\n').length;
          throw new InputEditError(
            `${label} line ${lineNum}: forbidden invisible/format/tag/private-use character ${badChar}`
          );
        }
        return decoded;
      }
      if (raw.charCodeAt(i) < 0x20) {
        throw new InputEditError(`invalid JSON in ${label}: unescaped control character at offset ${i}`);
      }
      i += 1;
    }
    throw new InputEditError(`invalid JSON in ${label}: unterminated string`);
  };

  const parseValue = (): unknown => {
    skipWs();
    if (i >= n) {
      throw new InputEditError(`invalid JSON in ${label}: unexpected end of input`);
    }
    const ch = raw[i];
    if (ch === '"') return parseString(true);
    if (ch === '{') return parseObject();
    if (ch === '[') return parseArray();
    if (raw.startsWith('true', i)) {
      i += 4;
      return true;
    }
    if (raw.startsWith('false', i)) {
      i += 5;
      return false;
    }
    if (raw.startsWith('null', i)) {
      i += 4;
      return null;
    }
    if (ch === '-' || (ch >= '0' && ch <= '9')) {
      const numMatch = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(raw.slice(i));
      if (!numMatch) {
        throw new InputEditError(`invalid JSON in ${label}: malformed number at offset ${i}`);
      }
      const numText = numMatch[0];
      i += numText.length;
      const num = Number(numText);
      if (!Number.isFinite(num)) {
        throw new InputEditError(`${label} contains non-finite number ${JSON.stringify(numText)}`);
      }
      return num;
    }
    throw new InputEditError(`invalid JSON in ${label}: unexpected token ${JSON.stringify(ch)} at offset ${i}`);
  };

  const parseArray = (): unknown[] => {
    i += 1; // '['
    const arr: unknown[] = [];
    skipWs();
    if (raw[i] === ']') {
      i += 1;
      return arr;
    }
    while (i < n) {
      arr.push(parseValue());
      skipWs();
      if (raw[i] === ',') {
        i += 1;
        continue;
      }
      if (raw[i] === ']') {
        i += 1;
        return arr;
      }
      throw new InputEditError(`invalid JSON in ${label}: expected ',' or ']' at offset ${i}`);
    }
    throw new InputEditError(`invalid JSON in ${label}: unterminated array`);
  };

  const parseObject = (): Record<string, unknown> => {
    i += 1; // '{'
    const out: Record<string, unknown> = {};
    skipWs();
    if (raw[i] === '}') {
      i += 1;
      return out;
    }
    while (i < n) {
      skipWs();
      const key = parseString();
      if (PROTO_FORBIDDEN_KEYS.has(key)) {
        throw new InputEditError(`${label} contains forbidden key ${JSON.stringify(key)}`);
      }
      if (Object.prototype.hasOwnProperty.call(out, key)) {
        throw new InputEditError(`${label} contains duplicate JSON key ${JSON.stringify(key)}`);
      }
      skipWs();
      if (raw[i] !== ':') {
        throw new InputEditError(`invalid JSON in ${label}: expected ':' after key ${JSON.stringify(key)}`);
      }
      i += 1;
      out[key] = parseValue();
      skipWs();
      if (raw[i] === ',') {
        i += 1;
        continue;
      }
      if (raw[i] === '}') {
        i += 1;
        return out;
      }
      throw new InputEditError(`invalid JSON in ${label}: expected ',' or '}' at offset ${i}`);
    }
    throw new InputEditError(`invalid JSON in ${label}: unterminated object`);
  };

  const value = parseValue();
  skipWs();
  if (i !== n) {
    throw new InputEditError(`invalid JSON in ${label}: trailing data at offset ${i}`);
  }
  return value;
}

// ---- Plain YAML comment detector & parser (for installed kit.yaml) ----

/**
 * Returns true if any non-empty line in `raw` starts with `#` or contains an inline `#` comment
 * outside single/double quotes (skipping block-scalar bodies).
 */
export function detectYamlComments(raw: string): boolean {
  const lines = raw.split(/\r?\n/);
  let blockScalarIndent: number | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;

    if (blockScalarIndent !== null) {
      if (!trimmed || indent > blockScalarIndent) {
        continue;
      }
      blockScalarIndent = null;
    }

    if (!trimmed) continue;
    if (trimmed.startsWith('#')) return true;

    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inSingle) {
        if (ch === "'") {
          if (line[i + 1] === "'") {
            i += 1;
          } else {
            inSingle = false;
          }
        }
        continue;
      }
      if (inDouble) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inDouble = false;
        }
        continue;
      }
      if (ch === "'") {
        inSingle = true;
        continue;
      }
      if (ch === '"') {
        inDouble = true;
        continue;
      }
      if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
        return true;
      }
    }

    // Track block scalar headers (`key: |` or `key: >`) so `#` inside literal text is not mistaken for a comment.
    const colonIdx = findMappingColon(line);
    if (colonIdx !== -1) {
      const rhs = line.slice(colonIdx + 1).trim();
      if (/^[|>][+-]?\d*$/.test(rhs)) {
        blockScalarIndent = indent;
      }
    }
  }
  return false;
}

function stripYamlLineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") {
        if (line[i + 1] === "'") {
          i += 1;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '#' && (i === 0 || line[i - 1] === ' ' || line[i - 1] === '\t')) {
      return line.slice(0, i);
    }
  }
  return line;
}

function findMappingColon(text: string): number {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let flowDepth = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '[' || ch === '{') {
      flowDepth += 1;
      continue;
    }
    if (ch === ']' || ch === '}') {
      flowDepth = Math.max(0, flowDepth - 1);
      continue;
    }
    if (flowDepth === 0 && ch === ':' && (i + 1 === text.length || text[i + 1] === ' ' || text[i + 1] === '\t')) {
      return i;
    }
  }
  return -1;
}

function splitFlowItems(inner: string, lineNum: number): string[] {
  const items: string[] = [];
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let depth = 0;
  let start = 0;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inSingle) {
      if (ch === "'") {
        if (inner[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '[' || ch === '{') {
      depth += 1;
      continue;
    }
    if (ch === ']' || ch === '}') {
      depth -= 1;
      if (depth < 0) throw new InputEditError(`kit.yaml line ${lineNum}: unmatched closing bracket`);
      continue;
    }
    if (depth === 0 && ch === ',') {
      items.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (inSingle || inDouble || depth !== 0) {
    throw new InputEditError(`kit.yaml line ${lineNum}: unterminated flow collection or quote`);
  }
  const tail = inner.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function parseYamlKey(rawKey: string, lineNum: number): string {
  const k = rawKey.trim();
  if (!k) throw new InputEditError(`kit.yaml line ${lineNum}: empty mapping key`);
  if (k.startsWith('"')) {
    if (!k.endsWith('"') || k.length < 2) {
      throw new InputEditError(`kit.yaml line ${lineNum}: malformed double-quoted key`);
    }
    const escapedInv = findEscapedYamlInvisibleCodePoint(k.slice(1, -1));
    if (escapedInv !== null) {
      throw new InputEditError(
        `kit.yaml line ${lineNum}: forbidden character ${formatUnicodePoint(escapedInv)} (invisible/format/tag/private-use)`
      );
    }
    let decoded: string;
    try {
      decoded = JSON.parse(k) as string;
    } catch (e) {
      throw new InputEditError(`kit.yaml line ${lineNum}: invalid quoted key: ${errorMessage(e)}`);
    }
    const rawInv = findForbiddenUnicodeChar(decoded.replace(/\t/g, ''));
    if (rawInv !== null) {
      throw new InputEditError(
        `kit.yaml line ${lineNum}: forbidden character ${rawInv} (invisible/format/tag/private-use)`
      );
    }
    return decoded;
  }
  if (k.startsWith("'")) {
    if (!k.endsWith("'") || k.length < 2) {
      throw new InputEditError(`kit.yaml line ${lineNum}: malformed single-quoted key`);
    }
    return k.slice(1, -1).replace(/''/g, "'");
  }
  if (/^[&*!?]/.test(k)) {
    throw new InputEditError(`kit.yaml line ${lineNum}: anchors, aliases, tags, and explicit keys are not plain YAML`);
  }
  if (/^(?:true|false|null|~|y|n|yes|no|on|off)$/i.test(k)) {
    throw new InputEditError(`kit.yaml line ${lineNum}: unquoted key ${JSON.stringify(k)} is not plain YAML`);
  }
  return k;
}

function parseYamlInlineValue(rawVal: string, lineNum: number): unknown {
  const s = rawVal.trim();
  if (!s) return null;

  if (s.startsWith('"')) {
    if (!s.endsWith('"') || s.length < 2) {
      throw new InputEditError(`kit.yaml line ${lineNum}: unterminated double-quoted string`);
    }
    const escapedInv = findEscapedYamlInvisibleCodePoint(s.slice(1, -1));
    if (escapedInv !== null) {
      throw new InputEditError(
        `kit.yaml line ${lineNum}: forbidden character ${formatUnicodePoint(escapedInv)} (invisible/format/tag/private-use)`
      );
    }
    let decoded: string;
    try {
      decoded = JSON.parse(s) as string;
    } catch (e) {
      throw new InputEditError(`kit.yaml line ${lineNum}: invalid double-quoted string: ${errorMessage(e)}`);
    }
    const rawInv = findForbiddenUnicodeChar(decoded.replace(/\t/g, ''));
    if (rawInv !== null) {
      throw new InputEditError(
        `kit.yaml line ${lineNum}: forbidden character ${rawInv} (invisible/format/tag/private-use)`
      );
    }
    return decoded;
  }

  if (s.startsWith("'")) {
    if (!s.endsWith("'") || s.length < 2) {
      throw new InputEditError(`kit.yaml line ${lineNum}: unterminated single-quoted string`);
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }

  if (s.startsWith('[')) {
    if (!s.endsWith(']')) {
      throw new InputEditError(`kit.yaml line ${lineNum}: unterminated flow sequence`);
    }
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowItems(inner, lineNum).map((item) => parseYamlInlineValue(item, lineNum));
  }

  if (s.startsWith('{')) {
    if (!s.endsWith('}')) {
      throw new InputEditError(`kit.yaml line ${lineNum}: unterminated flow mapping`);
    }
    const inner = s.slice(1, -1).trim();
    const out: Record<string, unknown> = {};
    if (!inner) return out;
    for (const item of splitFlowItems(inner, lineNum)) {
      const colonIdx = findMappingColon(item);
      if (colonIdx === -1) {
        throw new InputEditError(`kit.yaml line ${lineNum}: expected 'key: value' inside flow mapping`);
      }
      const key = parseYamlKey(item.slice(0, colonIdx), lineNum);
      if (PROTO_FORBIDDEN_KEYS.has(key)) {
        throw new InputEditError(`kit.yaml line ${lineNum}: forbidden key ${JSON.stringify(key)}`);
      }
      if (Object.prototype.hasOwnProperty.call(out, key)) {
        throw new InputEditError(`kit.yaml line ${lineNum}: duplicate key ${JSON.stringify(key)}`);
      }
      out[key] = parseYamlInlineValue(item.slice(colonIdx + 1), lineNum);
    }
    return out;
  }

  if (/^[&*!]/.test(s)) {
    throw new InputEditError(`kit.yaml line ${lineNum}: anchors, aliases, and tags are not allowed in plain YAML`);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (YAML_BOOLISH_RE.test(s)) {
    throw new InputEditError(
      `kit.yaml line ${lineNum}: unquoted boolish scalar ${JSON.stringify(s)} is not plain YAML`
    );
  }
  if (PLAIN_INT_RE.test(s)) {
    const n = Number(s);
    if (!Number.isSafeInteger(n)) {
      throw new InputEditError(`kit.yaml line ${lineNum}: integer out of safe range`);
    }
    return n;
  }
  if (PLAIN_FLOAT_RE.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) {
      throw new InputEditError(`kit.yaml line ${lineNum}: non-finite float`);
    }
    return n;
  }
  if (NUMBERISH_RE.test(s)) {
    throw new InputEditError(
      `kit.yaml line ${lineNum}: unquoted number-like scalar ${JSON.stringify(s)} is not plain YAML`
    );
  }
  return s;
}

interface YamlLogicalLine {
  lineNum: number;
  indent: number;
  content: string;
}

function flowBalanceDelta(text: string): number {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let delta = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") inSingle = true;
    else if (ch === '"') inDouble = true;
    else if (ch === '[' || ch === '{') delta += 1;
    else if (ch === ']' || ch === '}') delta -= 1;
  }
  return delta;
}

/**
 * Parse a plain YAML `kit.yaml` document (as validated by `changes.check_plain_yaml` / `plain_yaml.problems`).
 * Fails closed on directives, document markers, anchors/aliases/tags, bad chars, and duplicate mapping keys.
 */
export function parsePlainKitYaml(raw: string): Record<string, unknown> {
  const badChar = findYamlBadChar(raw);
  if (badChar) {
    throw new InputEditError(
      `installed kit.yaml is not plain YAML: line ${badChar.line} has forbidden character ${formatUnicodePoint(badChar.code)}`
    );
  }

  const rawLines = raw.split('\n');
  const logicalLines: YamlLogicalLine[] = [];

  for (let idx = 0; idx < rawLines.length; idx++) {
    const lineNum = idx + 1;
    const rawLine = rawLines[idx];
    if (rawLine.startsWith('%')) {
      throw new InputEditError(`installed kit.yaml line ${lineNum}: YAML directives are not allowed`);
    }
    if ((rawLine.startsWith('---') || rawLine.startsWith('...')) && (rawLine.length === 3 || rawLine[3] === ' ')) {
      throw new InputEditError(`installed kit.yaml line ${lineNum}: YAML document markers are not allowed`);
    }

    const stripped = stripYamlLineComment(rawLine);
    const trimmed = stripped.trim();
    if (!trimmed) continue;
    const indent = stripped.length - stripped.trimStart().length;
    if (stripped.slice(0, indent).includes('\t')) {
      throw new InputEditError(`installed kit.yaml line ${lineNum}: tab indentation is not allowed`);
    }

    let combined = trimmed;
    let flowDepth = flowBalanceDelta(combined);
    while (flowDepth > 0 && idx + 1 < rawLines.length) {
      idx += 1;
      const nextStripped = stripYamlLineComment(rawLines[idx]).trim();
      if (!nextStripped) continue;
      combined = `${combined} ${nextStripped}`;
      flowDepth += flowBalanceDelta(nextStripped);
    }
    if (flowDepth !== 0) {
      throw new InputEditError(`installed kit.yaml line ${lineNum}: unbalanced flow brackets/braces`);
    }

    logicalLines.push({ lineNum, indent, content: combined });
  }

  if (logicalLines.length === 0) {
    throw new InputEditError('installed kit.yaml is empty (expected a YAML mapping)');
  }

  let cursor = 0;

  const parseBlock = (minIndent: number): unknown => {
    const first = logicalLines[cursor];
    if (!first || first.indent < minIndent) return {};
    if (first.content === '-' || first.content.startsWith('- ')) {
      return parseSequence(first.indent);
    }
    return parseMapping(first.indent);
  };

  const parseSequence = (seqIndent: number): unknown[] => {
    const items: unknown[] = [];
    while (cursor < logicalLines.length) {
      const line = logicalLines[cursor];
      if (line.indent < seqIndent) break;
      if (line.indent > seqIndent) {
        throw new InputEditError(`kit.yaml line ${line.lineNum}: unexpected indentation in sequence`);
      }
      if (line.content !== '-' && !line.content.startsWith('- ')) break;

      const rest = line.content.slice(1).trim();
      cursor += 1;
      if (!rest) {
        if (cursor < logicalLines.length && logicalLines[cursor].indent > seqIndent) {
          items.push(parseBlock(seqIndent + 1));
        } else {
          items.push(null);
        }
        continue;
      }

      const colonIdx = findMappingColon(rest);
      if (colonIdx !== -1 && !rest.startsWith('{') && !rest.startsWith('[')) {
        // Inline mapping entry inside sequence: `- key: val`
        const itemIndent = seqIndent + 2;
        const entry: Record<string, unknown> = {};
        const key = parseYamlKey(rest.slice(0, colonIdx), line.lineNum);
        if (PROTO_FORBIDDEN_KEYS.has(key)) {
          throw new InputEditError(`kit.yaml line ${line.lineNum}: forbidden key ${JSON.stringify(key)}`);
        }
        const rhs = rest.slice(colonIdx + 1).trim();
        if (rhs) {
          entry[key] = parseYamlInlineValue(rhs, line.lineNum);
        } else if (cursor < logicalLines.length && logicalLines[cursor].indent > itemIndent) {
          entry[key] = parseBlock(itemIndent + 1);
        } else if (
          cursor < logicalLines.length &&
          logicalLines[cursor].indent === itemIndent &&
          (logicalLines[cursor].content === '-' || logicalLines[cursor].content.startsWith('- '))
        ) {
          entry[key] = parseSequence(itemIndent);
        } else {
          entry[key] = null;
        }
        // Continuation keys at itemIndent
        while (cursor < logicalLines.length && logicalLines[cursor].indent === itemIndent) {
          const cont = logicalLines[cursor];
          if (cont.content === '-' || cont.content.startsWith('- ')) break;
          const cIdx = findMappingColon(cont.content);
          if (cIdx === -1) {
            throw new InputEditError(`kit.yaml line ${cont.lineNum}: expected 'key: value' mapping entry`);
          }
          const cKey = parseYamlKey(cont.content.slice(0, cIdx), cont.lineNum);
          if (PROTO_FORBIDDEN_KEYS.has(cKey)) {
            throw new InputEditError(`kit.yaml line ${cont.lineNum}: forbidden key ${JSON.stringify(cKey)}`);
          }
          if (Object.prototype.hasOwnProperty.call(entry, cKey)) {
            throw new InputEditError(`kit.yaml line ${cont.lineNum}: duplicate key ${JSON.stringify(cKey)}`);
          }
          const cRhs = cont.content.slice(cIdx + 1).trim();
          cursor += 1;
          if (cRhs) {
            entry[cKey] = parseYamlInlineValue(cRhs, cont.lineNum);
          } else if (cursor < logicalLines.length && logicalLines[cursor].indent > itemIndent) {
            entry[cKey] = parseBlock(itemIndent + 1);
          } else if (
            cursor < logicalLines.length &&
            logicalLines[cursor].indent === itemIndent &&
            (logicalLines[cursor].content === '-' || logicalLines[cursor].content.startsWith('- '))
          ) {
            entry[cKey] = parseSequence(itemIndent);
          } else {
            entry[cKey] = null;
          }
        }
        items.push(entry);
      } else {
        items.push(parseYamlInlineValue(rest, line.lineNum));
      }
    }
    return items;
  };

  const parseMapping = (mapIndent: number): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    while (cursor < logicalLines.length) {
      const line = logicalLines[cursor];
      if (line.indent < mapIndent) break;
      if (line.indent > mapIndent) {
        throw new InputEditError(`kit.yaml line ${line.lineNum}: unexpected indentation in mapping`);
      }
      const colonIdx = findMappingColon(line.content);
      if (colonIdx === -1) {
        throw new InputEditError(`kit.yaml line ${line.lineNum}: expected 'key: value' mapping entry`);
      }
      const key = parseYamlKey(line.content.slice(0, colonIdx), line.lineNum);
      if (PROTO_FORBIDDEN_KEYS.has(key)) {
        throw new InputEditError(`kit.yaml line ${line.lineNum}: forbidden key ${JSON.stringify(key)}`);
      }
      if (Object.prototype.hasOwnProperty.call(out, key)) {
        throw new InputEditError(`kit.yaml line ${line.lineNum}: duplicate key ${JSON.stringify(key)}`);
      }
      const rhs = line.content.slice(colonIdx + 1).trim();
      cursor += 1;
      if (rhs) {
        out[key] = parseYamlInlineValue(rhs, line.lineNum);
      } else if (cursor < logicalLines.length && logicalLines[cursor].indent > mapIndent) {
        out[key] = parseBlock(mapIndent + 1);
      } else if (
        cursor < logicalLines.length &&
        logicalLines[cursor].indent === mapIndent &&
        (logicalLines[cursor].content === '-' || logicalLines[cursor].content.startsWith('- '))
      ) {
        // YAML allows block sequence items at the same indent as the parent mapping key.
        out[key] = parseSequence(mapIndent);
      } else {
        out[key] = null;
      }
    }
    return out;
  };

  const root = parseBlock(0);
  if (cursor < logicalLines.length) {
    throw new InputEditError(`kit.yaml line ${logicalLines[cursor].lineNum}: unexpected trailing content`);
  }
  if (!isPlainObject(root)) {
    throw new InputEditError('installed kit.yaml must parse as a YAML mapping');
  }
  return root;
}

// ---- OBO installed inputs reader ----

export function installedInputFilePath(
  catalog: string,
  target: string,
  installedDigest: string,
  file: InstalledInputFile
): string {
  if (!PLAIN_CATALOG_RE.test(catalog)) {
    throw new InputEditError(`invalid catalog ${JSON.stringify(catalog)}`, 400);
  }
  if (!ENV_NAME_RE.test(target)) {
    throw new InputEditError(`invalid target environment ${JSON.stringify(target)}`, 400);
  }
  if (!INSTALLED_INPUT_FILES.includes(file)) {
    throw new InputEditError(`disallowed installed input file ${JSON.stringify(file)}`, 400);
  }
  if (!SHA256_RE.test(installedDigest)) {
    throw new InputEditError('install record inputs_digest is not a valid 64-character SHA-256 digest', 409);
  }
  return `/Volumes/${catalog}/cap_ops/inputs/${target}/${installedDigest}/config/${target}/${file}`;
}

export interface ReadInstalledInputsOptions {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  includeKillSwitch?: boolean;
  includeCodingAgentConfig?: boolean;
  includeInputsManifest?: boolean;
  optionalCodingAgentConfig?: boolean;
}

/**
 * Reads installed `kit.yaml` (and optionally `kill-switch.json` and `coding-agent-config.json`)
 * strictly as the signed-in caller via OBO workspace export (install.json) + OBO SQL `read_files(...)`.
 */
export async function readInstalledInputsObo(opts: ReadInstalledInputsOptions): Promise<InstalledInputsSnapshot> {
  if (!PLAIN_CATALOG_RE.test(opts.catalog)) {
    throw new InputEditError(`invalid catalog ${JSON.stringify(opts.catalog)}`, 400);
  }
  if (!ENV_NAME_RE.test(opts.target)) {
    throw new InputEditError(`invalid target environment ${JSON.stringify(opts.target)}`, 400);
  }
  if (!opts.kitFolder.startsWith('/')) {
    throw new InputEditError('kitFolder must be configured as an absolute workspace path', 500);
  }

  const recRes = await readInstallRecord(opts.apiCall, opts.kitFolder, opts.catalog);
  if (!recRes.ok) {
    throw new InputEditError(recRes.error, recRes.status, recRes.nextAction);
  }
  if (recRes.record === null) {
    throw new InputEditError(
      `install record not found at ${installRecordPath(opts.kitFolder)}: install the kit before editing inputs`,
      409,
      'Run the bootstrap notebook install step first so .cap-deploy/install.json exists, then retry.'
    );
  }

  const baseRelease = recRes.record.release;
  if (!SHA256_RE.test(baseRelease)) {
    throw new InputEditError(
      'install record release is not a valid 64-character SHA-256 anchor',
      409,
      `Inspect ${installRecordPath(opts.kitFolder)} before editing inputs.`
    );
  }

  const rawDigest = recRes.record.inputsDigest;
  if (rawDigest === null || rawDigest === '') {
    throw new InputEditError(
      'install record has no inputs_digest (version 0 install): input-edit change sets require a recorded inputs_digest',
      409,
      'Upgrade or re-apply this environment so .cap-deploy/install.json records inputs_digest, then retry.'
    );
  }
  if (!SHA256_RE.test(rawDigest)) {
    throw new InputEditError(
      'install record inputs_digest is not a valid 64-character SHA-256 digest',
      409,
      `Inspect ${installRecordPath(opts.kitFolder)} before editing inputs.`
    );
  }
  const installedDigest = rawDigest;

  const readFileText = async (file: InstalledInputFile): Promise<string> => {
    const volPath = installedInputFilePath(opts.catalog, opts.target, installedDigest, file);
    let rows: string[][];
    try {
      rows = await opts.runSql(
        `SELECT value FROM read_files('${volPath}', format => 'text', wholeText => true) LIMIT 1`
      );
    } catch (e) {
      const kind = classifyDatabricksError(e);
      if (kind === 'permission_denied') {
        throw new InputEditError(
          `Permission denied reading config/${opts.target}/${file}: your account needs READ_VOLUME on ${opts.catalog}.cap_ops.inputs — ask to be added to the approvers group`,
          403,
          `Ask a workspace admin to add your account to the approvers group (grants READ_VOLUME on ${opts.catalog}.cap_ops.inputs and USE_SCHEMA on ${opts.catalog}.cap_ops). ${INPUTS_UPGRADE_HINT}`
        );
      }
      if (kind === 'not_found') {
        throw new InputEditError(
          `installed config/${opts.target}/${file} was not found at ${volPath}`,
          404,
          `Verify that ${opts.catalog}.cap_ops.inputs contains config/${opts.target}/${file} for the active install.`
        );
      }
      throw e;
    }
    const raw = rows[0]?.[0];
    if (typeof raw !== 'string') {
      throw new InputEditError(
        `installed config/${opts.target}/${file} was empty or unreadable at ${volPath}`,
        404,
        `Verify that ${opts.catalog}.cap_ops.inputs contains config/${opts.target}/${file}.`
      );
    }
    return raw;
  };

  const wantKs = opts.includeKillSwitch ?? true;
  const wantCfg = opts.includeCodingAgentConfig ?? false;
  const wantInputsManifest = opts.includeInputsManifest ?? false;

  const readOptionalInputsManifest = async (): Promise<string[] | null> => {
    const manifestPath = `/Volumes/${opts.catalog}/cap_ops/inputs/${opts.target}/${installedDigest}/INPUTS`;
    let rows: string[][];
    try {
      rows = await opts.runSql(
        `SELECT value FROM read_files('${manifestPath}', format => 'text', wholeText => true) LIMIT 1`
      );
    } catch (e) {
      const kind = classifyDatabricksError(e);
      if (kind === 'permission_denied') {
        throw new InputEditError(
          `Permission denied reading ${manifestPath}: your account needs READ_VOLUME on ${opts.catalog}.cap_ops.inputs — ask to be added to the approvers group`,
          403,
          `Ask a workspace admin to add your account to the approvers group (grants READ_VOLUME on ${opts.catalog}.cap_ops.inputs and USE_SCHEMA on ${opts.catalog}.cap_ops).`
        );
      }
      if (kind === 'not_found') {
        return null;
      }
      throw e;
    }
    const raw = rows[0]?.[0];
    if (typeof raw !== 'string' || !raw.trim()) {
      return null;
    }
    const paths: string[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const parts = line.split(' ');
      if (parts.length >= 3) {
        paths.push(parts.slice(2).join(' '));
      }
    }
    return paths;
  };

  const [kitYamlText, killSwitchText, codingAgentConfigText, installedPaths] = await Promise.all([
    readFileText('kit.yaml'),
    wantKs ? readFileText('kill-switch.json') : Promise.resolve(null),
    wantCfg
      ? readFileText('coding-agent-config.json').catch((err) => {
          if (opts.optionalCodingAgentConfig && err instanceof InputEditError && err.status === 404) {
            return null;
          }
          throw err;
        })
      : Promise.resolve(null),
    wantInputsManifest ? readOptionalInputsManifest() : Promise.resolve(null),
  ]);

  const kitYamlHasComments = detectYamlComments(kitYamlText);
  const kitDoc = parsePlainKitYaml(kitYamlText);

  let killSwitchDoc: Record<string, unknown> | null = null;
  if (killSwitchText !== null) {
    const parsed = parseJsonStrict(killSwitchText, `config/${opts.target}/kill-switch.json`);
    if (!isPlainObject(parsed)) {
      throw new InputEditError(`installed config/${opts.target}/kill-switch.json must be a JSON object`, 409);
    }
    killSwitchDoc = parsed;
  }

  let codingAgentConfigDoc: Record<string, unknown> | null = null;
  if (codingAgentConfigText !== null) {
    const parsed = parseJsonStrict(codingAgentConfigText, `config/${opts.target}/coding-agent-config.json`);
    if (!isPlainObject(parsed)) {
      throw new InputEditError(`installed config/${opts.target}/coding-agent-config.json must be a JSON object`, 409);
    }
    codingAgentConfigDoc = parsed;
  }

  return {
    baseRelease,
    installedDigest,
    kitYamlText,
    kitDoc,
    kitYamlHasComments,
    killSwitchText,
    killSwitchDoc,
    codingAgentConfigText,
    codingAgentConfigDoc,
    ...(wantInputsManifest ? { installedPaths } : {}),
  };
}

// ---- Access-impact classification ----

export function isAccessImpactingPath(file: string, path: readonly string[]): boolean {
  if (file !== 'kit.yaml') return false;
  const dot = path.join('.');
  if (ACCESS_KEYS.has(dot)) return true;
  for (const key of ACCESS_KEYS) {
    if (dot.startsWith(`${key}.`)) return true;
  }
  return false;
}

// ---- Structural validators matching L1a draft_change.py ----

function checkEditsJsonSize(editsJson: string): void {
  if (typeof editsJson !== 'string' || !editsJson.trim()) {
    throw new InputEditError('edits_json is required and cannot be empty');
  }
  const byteLen = Buffer.byteLength(editsJson, 'utf8');
  if (byteLen > MAX_EDITS_BYTES) {
    throw new InputEditError(`edits_json (${byteLen} bytes) exceeds maximum allowed size of ${MAX_EDITS_BYTES} bytes`);
  }
}

function checkNonBlankStr(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new InputEditError(`${label} must be a non-blank string, got ${typeTag(value)}`);
  }
  return value;
}

function checkStrList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) {
    throw new InputEditError(`${label} must be a list of strings, got ${typeTag(value)}`);
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    out.push(checkNonBlankStr(value[i], `${label}[${i}]`));
  }
  return out;
}

function checkGrantPolicyDict(value: unknown, label: string): void {
  if (!isPlainObject(value)) {
    throw new InputEditError(`${label} must be a mapping, got ${typeTag(value)}`);
  }
  const keys = Object.keys(value);
  const missing = [...KIT_POLICY_REQUIRED].filter((k) => !keys.includes(k)).sort();
  if (missing.length > 0) {
    throw new InputEditError(`${label} is missing required attributes: ${missing.join(', ')}`);
  }
  const extra = keys.filter((k) => !KIT_POLICY_ATTRIBUTES.has(k)).sort();
  if (extra.length > 0) {
    throw new InputEditError(`${label} has unknown attributes: ${extra.join(', ')}`);
  }
  for (const attr of KIT_POLICY_STRINGS) {
    if (Object.prototype.hasOwnProperty.call(value, attr)) {
      checkNonBlankStr(value[attr], `${label}.${attr}`);
    }
  }
  checkStrList(value.to_principals, `${label}.to_principals`);
}

export function validateEditInputsOpsArray(rawOps: unknown): { ops: EditInputsOp[]; editsJson: string } {
  if (!Array.isArray(rawOps)) {
    throw new InputEditError('edits_json for edit_inputs must be a JSON array of operations');
  }
  if (rawOps.length === 0) {
    throw new InputEditError('edits_json must contain at least 1 operation');
  }
  if (rawOps.length > MAX_EDITS_OPS) {
    throw new InputEditError(
      `edits_json has ${rawOps.length} operations; at most ${MAX_EDITS_OPS} operations are allowed`
    );
  }

  const validated: EditInputsOp[] = [];
  for (let idx = 0; idx < rawOps.length; idx++) {
    const where = `edits_json[${idx}]`;
    const entry: unknown = rawOps[idx];
    if (!isPlainObject(entry)) {
      throw new InputEditError(`${where} must be a JSON object`);
    }

    const fileName = entry.file;
    if (typeof fileName !== 'string' || !EDIT_INPUTS_FILES.includes(fileName as EditInputsFile)) {
      if (fileName === 'coding-agent-config.json') {
        throw new InputEditError(
          `${where}: coding-agent-config.json is not editable via edit_inputs; use action='set_harness_models'`
        );
      }
      if (fileName === 'client.json') {
        throw new InputEditError(
          `${where}: client.json is not editable via edit_inputs (client pins move only with releases)`
        );
      }
      throw new InputEditError(
        `${where}: invalid file ${JSON.stringify(fileName)}; edit_inputs allows only kit.yaml and kill-switch.json`
      );
    }

    const op = entry.op;
    if (typeof op !== 'string' || !(EDIT_INPUTS_OPS as readonly string[]).includes(op)) {
      throw new InputEditError(
        `${where}: invalid op ${JSON.stringify(op)}; expected one of ${EDIT_INPUTS_OPS.join(', ')}`
      );
    }

    const rawPath = entry.path;
    if (!Array.isArray(rawPath) || rawPath.length < 1 || rawPath.length > MAX_PATH_DEPTH) {
      throw new InputEditError(`${where}: path must be a non-empty list of 1..${MAX_PATH_DEPTH} string keys`);
    }
    const path: string[] = [];
    for (let s = 0; s < rawPath.length; s++) {
      const seg: unknown = rawPath[s];
      if (typeof seg !== 'string' || !seg || hasControlChars(seg) || PROTO_FORBIDDEN_KEYS.has(seg)) {
        throw new InputEditError(`${where}.path[${s}] must be a non-empty plain string key`);
      }
      path.push(seg);
    }

    // Ignore keys whose value is `undefined` (for ergonomic TS/Zod calls), then check exact key sets.
    const presentKeys = Object.keys(entry).filter((k) => entry[k] !== undefined);
    const keySet = new Set(presentKeys);

    // Hard refuse terraform.trace_table regardless of op.
    if (fileName === 'kit.yaml' && path[0] === 'terraform' && path[1] === 'trace_table') {
      throw new InputEditError(
        `${where}: kit.yaml terraform.trace_table cannot be edited via edit_inputs (never auto-filled)`
      );
    }

    const typedFile = fileName as EditInputsFile;

    if (op === 'set') {
      if (
        keySet.size !== 4 ||
        !keySet.has('file') ||
        !keySet.has('op') ||
        !keySet.has('path') ||
        !keySet.has('value')
      ) {
        throw new InputEditError(`${where}: 'set' requires exact keys file, op, path, value`);
      }
      if (entry.value === null) {
        throw new InputEditError(`${where}: 'set' cannot set null; use op='delete' to remove an optional key`);
      }
      checkFiniteAndSafeKeys(entry.value, `${where}.value`);
      validated.push({ file: typedFile, op: 'set', path, value: deepCloneJson(entry.value) });
    } else if (op === 'delete') {
      if (keySet.size !== 3 || !keySet.has('file') || !keySet.has('op') || !keySet.has('path')) {
        throw new InputEditError(`${where}: 'delete' allows only keys file, op, path`);
      }
      validated.push({ file: typedFile, op: 'delete', path });
    } else if (op === 'add_unique') {
      if (
        keySet.size !== 4 ||
        !keySet.has('file') ||
        !keySet.has('op') ||
        !keySet.has('path') ||
        !keySet.has('value')
      ) {
        throw new InputEditError(`${where}: 'add_unique' requires exact keys file, op, path, value`);
      }
      if (!isJsonScalar(entry.value)) {
        throw new InputEditError(`${where}: 'add_unique' value must be a JSON scalar (str, int, float, or bool)`);
      }
      validated.push({ file: typedFile, op: 'add_unique', path, value: entry.value });
    } else {
      // remove
      const hasVal = keySet.has('value');
      const hasMatch = keySet.has('match');
      const extraKeys = [...keySet].filter((k) => !['file', 'op', 'path', 'value', 'match'].includes(k));
      if (hasVal === hasMatch || extraKeys.length > 0) {
        throw new InputEditError(`${where}: 'remove' requires exact keys file, op, path and either 'value' or 'match'`);
      }
      if (hasVal) {
        if (!isJsonScalar(entry.value)) {
          throw new InputEditError(`${where}: 'remove' value must be a JSON scalar (str, int, float, or bool)`);
        }
        validated.push({ file: typedFile, op: 'remove', path, value: entry.value });
      } else {
        const matchRaw = entry.match;
        if (!isPlainObject(matchRaw) || Object.keys(matchRaw).length === 0) {
          throw new InputEditError(`${where}: 'remove' match must be a non-empty object of key -> scalar`);
        }
        const cleanMatch: Record<string, JsonScalar> = {};
        for (const [mk, mv] of Object.entries(matchRaw)) {
          if (!mk || PROTO_FORBIDDEN_KEYS.has(mk) || !isJsonScalar(mv)) {
            throw new InputEditError(
              `${where}: 'remove' match[${JSON.stringify(mk)}] must map a non-empty key to a scalar`
            );
          }
          cleanMatch[mk] = mv;
        }
        validated.push({ file: typedFile, op: 'remove', path, match: cleanMatch });
      }
    }
  }

  const editsJson = JSON.stringify(validated);
  checkEditsJsonSize(editsJson);
  return { ops: validated, editsJson };
}

export function parseEditInputsJson(editsJson: string): { ops: EditInputsOp[]; editsJson: string } {
  checkEditsJsonSize(editsJson);
  const parsed = parseJsonStrict(editsJson, 'edits_json');
  return validateEditInputsOpsArray(parsed);
}

// ---- kit.yaml & kill-switch.json schema validation & document application ----

function validateKitYamlOp(opEntry: EditInputsOp): { allowCreateLeaf: boolean; allowCreateList: boolean } {
  const { op, path } = opEntry;
  const dotPath = path.join('.');

  if (path[0] === 'terraform' && path[1] === 'trace_table') {
    throw new InputEditError('kit.yaml terraform.trace_table cannot be edited via edit_inputs (never auto-filled)');
  }

  const top = path[0];

  // Hard refuse IMMUTABLE top-level keys (matching changes.py:IMMUTABLE + check_kit_yaml)
  if (IMMUTABLE_KIT_KEYS.has(top)) {
    throw new InputEditError(
      `kit.yaml ${top} is immutable and can't change after install: remove the install and reinstall`
    );
  }

  if (KIT_TOP_REQUIRED.has(top) || KIT_TOP_OPTIONAL.has(top)) {
    if (path.length !== 1) {
      throw new InputEditError(`kit.yaml ${dotPath}: ${top} is a scalar string, not a mapping`);
    }
    if (op === 'delete') {
      if (KIT_TOP_REQUIRED.has(top)) {
        throw new InputEditError(`kit.yaml ${top} is a required key and cannot be deleted`);
      }
      return { allowCreateLeaf: false, allowCreateList: false };
    }
    if (op !== 'set') {
      throw new InputEditError(`kit.yaml ${top}: op ${JSON.stringify(op)} is only valid on lists`);
    }
    const strVal = checkNonBlankStr(opEntry.value, `kit.yaml ${top}`);
    if (top === 'command_center_group') {
      const normalized = strVal.trim().toLowerCase();
      if (normalized === 'users') {
        throw new InputEditError(
          'kit.yaml command_center_group: "users" is every workspace user: it would give them all CAN_USE on cap-evals and open the command center to everyone. Name a group of the people who run the kit'
        );
      }
      if (normalized === 'account users') {
        throw new InputEditError(
          'kit.yaml command_center_group: "account users" is every user in the account: it would open the command center to everyone. Name a group of the people who run the kit'
        );
      }
    }
    return { allowCreateLeaf: KIT_TOP_OPTIONAL.has(top), allowCreateList: false };
  }

  if (top === 'model_labels') {
    if (path.length === 1) {
      if (op === 'delete') return { allowCreateLeaf: false, allowCreateList: false };
      if (op !== 'set') {
        throw new InputEditError("kit.yaml model_labels: only 'set' or 'delete' is allowed on a mapping");
      }
      if (!isPlainObject(opEntry.value)) {
        throw new InputEditError(`kit.yaml model_labels must be a mapping, got ${typeTag(opEntry.value)}`);
      }
      for (const [k, v] of Object.entries(opEntry.value)) {
        if (!SERVICE_SHORT_NAME_RE.test(k)) {
          throw new InputEditError(`kit.yaml model_labels.${k}: invalid service short name`);
        }
        checkNonBlankStr(v, `kit.yaml model_labels.${k}`);
      }
      return { allowCreateLeaf: true, allowCreateList: false };
    }
    if (path.length === 2) {
      if (!SERVICE_SHORT_NAME_RE.test(path[1])) {
        throw new InputEditError(`kit.yaml ${dotPath}: invalid service short name ${JSON.stringify(path[1])}`);
      }
      if (op === 'delete') return { allowCreateLeaf: false, allowCreateList: false };
      if (op !== 'set') {
        throw new InputEditError(`kit.yaml ${dotPath}: op ${JSON.stringify(op)} is only valid on lists`);
      }
      checkNonBlankStr(opEntry.value, `kit.yaml ${dotPath}`);
      return { allowCreateLeaf: true, allowCreateList: false };
    }
    throw new InputEditError(`kit.yaml ${dotPath}: model_labels values are strings, not nested objects`);
  }

  if (top === 'bundles') {
    if (path.length < 2) {
      throw new InputEditError(
        'kit.yaml bundles cannot be replaced or deleted wholesale; target bundles.<bundle>.<var>'
      );
    }
    const bundle = path[1];
    if (!KIT_BUNDLES.has(bundle)) {
      throw new InputEditError(
        `kit.yaml bundles.${bundle}: unknown bundle (expected one of ${[...KIT_BUNDLES].sort().join(', ')})`
      );
    }
    if (path.length === 2) {
      if (op === 'delete') return { allowCreateLeaf: false, allowCreateList: false };
      throw new InputEditError(`kit.yaml bundles.${bundle}: target individual variable paths bundles.${bundle}.<var>`);
    }
    if (path.length === 3) {
      const varName = path[2];
      // Hard refuse BUNDLE_IMMUTABLE keys (matching changes.py:BUNDLE_IMMUTABLE + check_kit_yaml)
      if (BUNDLE_IMMUTABLE_KEYS.has(varName)) {
        throw new InputEditError(
          `kit.yaml bundles.${bundle}.${varName} is immutable and can't be set or changed by a change`
        );
      }
      if (varName === 'command_center_group') {
        throw new InputEditError(
          `kit.yaml bundles.${bundle}.command_center_group: set it once at kit.yaml's top level, where the users and group checks read it`
        );
      }
      if (!BUNDLE_VAR_NAME_RE.test(varName)) {
        throw new InputEditError(`kit.yaml ${dotPath}: invalid bundle variable name ${JSON.stringify(varName)}`);
      }
      if (op === 'delete') return { allowCreateLeaf: false, allowCreateList: false };
      if (op !== 'set') {
        throw new InputEditError(`kit.yaml ${dotPath}: op ${JSON.stringify(op)} is only valid on lists`);
      }
      checkNonBlankStr(opEntry.value, `kit.yaml ${dotPath}`);
      if (bundle === 'admin' && varName === 'allow_eval_launch') {
        if (opEntry.value !== 'true' && opEntry.value !== 'false') {
          throw new InputEditError(
            `kit.yaml bundles.admin.allow_eval_launch must be "true" or "false", got ${JSON.stringify(opEntry.value)}`
          );
        }
      } else if (bundle === 'admin' && EVAL_SPEND_CAP_KEYS.has(varName)) {
        const rawCap = opEntry.value as string;
        if (!PLAIN_DECIMAL_RE.test(rawCap)) {
          throw new InputEditError(
            `kit.yaml bundles.admin.${varName} must be a positive finite decimal number <= ${MAX_EVAL_SPEND_CAP_USD}, got ${JSON.stringify(rawCap)}`
          );
        }
        const capVal = Number(rawCap);
        if (!Number.isFinite(capVal) || capVal <= 0 || capVal > MAX_EVAL_SPEND_CAP_USD) {
          throw new InputEditError(
            `kit.yaml bundles.admin.${varName} must be > 0 and <= ${MAX_EVAL_SPEND_CAP_USD}, got ${JSON.stringify(rawCap)}`
          );
        }
      }
      return { allowCreateLeaf: true, allowCreateList: false };
    }
    throw new InputEditError(`kit.yaml ${dotPath}: bundle variable values are strings, not nested objects`);
  }

  if (top === 'terraform') {
    if (path.length === 1) {
      throw new InputEditError('kit.yaml terraform cannot be replaced or deleted wholesale; target terraform.<key>');
    }
    const tfKey = path[1];
    if (!KIT_TF_REQUIRED.has(tfKey) && !KIT_TF_OPTIONAL.has(tfKey)) {
      throw new InputEditError(`kit.yaml terraform.${tfKey}: unknown terraform key`);
    }
    if (KIT_TF_LISTS.has(tfKey)) {
      if (path.length !== 2) {
        throw new InputEditError(`kit.yaml ${dotPath}: terraform.${tfKey} is a list, not a mapping`);
      }
      if (op === 'delete') {
        if (KIT_TF_REQUIRED.has(tfKey)) {
          throw new InputEditError(`kit.yaml terraform.${tfKey} is a required key and cannot be deleted`);
        }
        return { allowCreateLeaf: false, allowCreateList: false };
      }
      if (op === 'set') {
        checkStrList(opEntry.value, `kit.yaml ${dotPath}`);
        return { allowCreateLeaf: KIT_TF_OPTIONAL.has(tfKey), allowCreateList: false };
      }
      if (op === 'add_unique') {
        checkNonBlankStr(opEntry.value, `kit.yaml ${dotPath} element`);
        return { allowCreateLeaf: false, allowCreateList: KIT_TF_OPTIONAL.has(tfKey) };
      }
      // remove
      return { allowCreateLeaf: false, allowCreateList: false };
    }
    if (KIT_TF_STRINGS.has(tfKey)) {
      if (path.length !== 2) {
        throw new InputEditError(`kit.yaml ${dotPath}: terraform.${tfKey} is a string, not a mapping`);
      }
      if (op === 'delete') {
        if (KIT_TF_REQUIRED.has(tfKey)) {
          throw new InputEditError(`kit.yaml terraform.${tfKey} is a required key and cannot be deleted`);
        }
        return { allowCreateLeaf: false, allowCreateList: false };
      }
      if (op !== 'set') {
        throw new InputEditError(`kit.yaml ${dotPath}: op ${JSON.stringify(op)} is only valid on lists`);
      }
      checkNonBlankStr(opEntry.value, `kit.yaml ${dotPath}`);
      return { allowCreateLeaf: KIT_TF_OPTIONAL.has(tfKey), allowCreateList: false };
    }
    if (tfKey === 'trace_view_days') {
      if (path.length !== 2) {
        throw new InputEditError(`kit.yaml ${dotPath}: terraform.trace_view_days is an integer, not a mapping`);
      }
      if (op === 'delete') return { allowCreateLeaf: false, allowCreateList: false };
      if (op !== 'set') {
        throw new InputEditError(`kit.yaml ${dotPath}: op ${JSON.stringify(op)} is only valid on lists`);
      }
      const val = opEntry.value;
      if (typeTag(val) !== 'int' || (val as number) < 1 || (val as number) > 365) {
        throw new InputEditError(
          `kit.yaml terraform.trace_view_days must be an integer between 1 and 365, got ${typeTag(val)} (${String(val)})`
        );
      }
      return { allowCreateLeaf: true, allowCreateList: false };
    }
    if (tfKey === 'grant_policies') {
      if (path.length === 2) {
        if (op === 'delete') return { allowCreateLeaf: false, allowCreateList: false };
        if (op !== 'set') {
          throw new InputEditError("kit.yaml terraform.grant_policies: only 'set' or 'delete' is allowed on a mapping");
        }
        if (!isPlainObject(opEntry.value)) {
          throw new InputEditError(
            `kit.yaml terraform.grant_policies must be a mapping, got ${typeTag(opEntry.value)}`
          );
        }
        for (const [pname, pval] of Object.entries(opEntry.value)) {
          if (!POLICY_NAME_RE.test(pname)) {
            throw new InputEditError(`kit.yaml terraform.grant_policies.${pname}: invalid policy name`);
          }
          checkGrantPolicyDict(pval, `kit.yaml terraform.grant_policies.${pname}`);
        }
        return { allowCreateLeaf: true, allowCreateList: false };
      }
      if (path.length === 3) {
        if (!POLICY_NAME_RE.test(path[2])) {
          throw new InputEditError(`kit.yaml ${dotPath}: invalid grant policy name ${JSON.stringify(path[2])}`);
        }
        if (op === 'delete') return { allowCreateLeaf: false, allowCreateList: false };
        if (op !== 'set') {
          throw new InputEditError(`kit.yaml ${dotPath}: only 'set' or 'delete' is allowed on a grant policy`);
        }
        checkGrantPolicyDict(opEntry.value, `kit.yaml ${dotPath}`);
        return { allowCreateLeaf: true, allowCreateList: false };
      }
      if (path.length === 4) {
        const attr = path[3];
        if (!KIT_POLICY_ATTRIBUTES.has(attr)) {
          throw new InputEditError(`kit.yaml ${dotPath}: unknown grant policy attribute ${JSON.stringify(attr)}`);
        }
        if (op === 'delete') {
          if (KIT_POLICY_REQUIRED.has(attr)) {
            throw new InputEditError(`kit.yaml ${dotPath}: ${attr} is a required grant policy attribute`);
          }
          return { allowCreateLeaf: false, allowCreateList: false };
        }
        if (attr === 'to_principals') {
          if (op === 'set') {
            checkStrList(opEntry.value, `kit.yaml ${dotPath}`);
            return { allowCreateLeaf: false, allowCreateList: false };
          }
          if (op === 'add_unique') {
            checkNonBlankStr(opEntry.value, `kit.yaml ${dotPath} element`);
            return { allowCreateLeaf: false, allowCreateList: false };
          }
          return { allowCreateLeaf: false, allowCreateList: false };
        }
        if (op !== 'set') {
          throw new InputEditError(`kit.yaml ${dotPath}: op ${JSON.stringify(op)} is only valid on lists`);
        }
        checkNonBlankStr(opEntry.value, `kit.yaml ${dotPath}`);
        return { allowCreateLeaf: attr === 'comment', allowCreateList: false };
      }
      throw new InputEditError(`kit.yaml ${dotPath}: unsupported grant_policies path depth`);
    }
    if (tfKey === 'pilot_model_service_users') {
      if (path.length === 2) {
        if (op === 'delete') return { allowCreateLeaf: false, allowCreateList: false };
        if (op !== 'set') {
          throw new InputEditError(
            "kit.yaml terraform.pilot_model_service_users: only 'set' or 'delete' is allowed on a mapping"
          );
        }
        if (!isPlainObject(opEntry.value)) {
          throw new InputEditError(
            `kit.yaml terraform.pilot_model_service_users must be a mapping, got ${typeTag(opEntry.value)}`
          );
        }
        for (const [svc, principals] of Object.entries(opEntry.value)) {
          checkNonBlankStr(svc, `kit.yaml terraform.pilot_model_service_users key`);
          checkStrList(principals, `kit.yaml terraform.pilot_model_service_users.${svc}`);
        }
        return { allowCreateLeaf: true, allowCreateList: false };
      }
      if (path.length === 3) {
        checkNonBlankStr(path[2], `kit.yaml ${dotPath} service name`);
        if (op === 'delete') return { allowCreateLeaf: false, allowCreateList: false };
        if (op === 'set') {
          checkStrList(opEntry.value, `kit.yaml ${dotPath}`);
          return { allowCreateLeaf: true, allowCreateList: false };
        }
        if (op === 'add_unique') {
          checkNonBlankStr(opEntry.value, `kit.yaml ${dotPath} element`);
          return { allowCreateLeaf: false, allowCreateList: true };
        }
        return { allowCreateLeaf: false, allowCreateList: false };
      }
      throw new InputEditError(`kit.yaml ${dotPath}: unsupported pilot_model_service_users path depth`);
    }
  }

  throw new InputEditError(`kit.yaml ${dotPath}: unknown key ${JSON.stringify(top)}`);
}

function validateKillSwitchOp(opEntry: EditInputsOp): void {
  const { op, path } = opEntry;
  if (path.length !== 1 || path[0] !== 'killed_model_services') {
    throw new InputEditError(`kill-switch.json ${path.join('.')}: only path ['killed_model_services'] may be edited`);
  }
  if (op === 'delete') {
    throw new InputEditError('kill-switch.json killed_model_services is required and cannot be deleted');
  }
  if (op === 'set') {
    checkStrList(opEntry.value, 'kill-switch.json killed_model_services');
  } else if (op === 'add_unique') {
    checkNonBlankStr(opEntry.value, 'kill-switch.json killed_model_services element');
  }
}

interface ApplyOpOutcome {
  changed: boolean;
  oldValue: unknown;
  newValue: unknown;
}

function applyDocumentOp(
  doc: Record<string, unknown>,
  opEntry: EditInputsOp,
  opts: { allowCreateLeaf?: boolean; allowCreateList?: boolean; allowCreateParents?: boolean } = {}
): ApplyOpOutcome {
  const { op, path } = opEntry;
  const dotPath = path.join('.');

  let parent: Record<string, unknown> = doc;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i];
    if (!Object.prototype.hasOwnProperty.call(parent, seg)) {
      if (opts.allowCreateParents && (op === 'set' || op === 'add_unique')) {
        parent[seg] = {};
      } else {
        throw new InputEditError(
          `path ${JSON.stringify(dotPath)} does not exist (missing ${JSON.stringify(path.slice(0, i + 1).join('.'))})`
        );
      }
    }
    const next = parent[seg];
    if (!isPlainObject(next)) {
      throw new InputEditError(
        `parent ${JSON.stringify(path.slice(0, i + 1).join('.'))} is ${typeTag(next)}, expected object`
      );
    }
    parent = next;
  }

  const leaf = path[path.length - 1];
  const exists = Object.prototype.hasOwnProperty.call(parent, leaf);

  if (op === 'set') {
    const newVal = deepCloneJson(opEntry.value);
    if (exists) {
      const oldVal = parent[leaf];
      if (typeTag(oldVal) !== typeTag(newVal)) {
        throw new InputEditError(
          `type mismatch at ${JSON.stringify(dotPath)}: installed value is ${typeTag(oldVal)}, got ${typeTag(newVal)}`
        );
      }
      if (strictEqual(oldVal, newVal)) {
        throw new InputEditError(
          `unchanged value at ${JSON.stringify(dotPath)}: value is already ${JSON.stringify(oldVal)}`
        );
      }
      parent[leaf] = newVal;
      return { changed: true, oldValue: deepCloneJson(oldVal), newValue: deepCloneJson(newVal) };
    }
    if (!opts.allowCreateLeaf) {
      throw new InputEditError(`cannot create unknown or disallowed key ${JSON.stringify(dotPath)}`);
    }
    parent[leaf] = newVal;
    return { changed: true, oldValue: null, newValue: deepCloneJson(newVal) };
  }

  if (op === 'delete') {
    if (!exists) {
      throw new InputEditError(`cannot delete missing path ${JSON.stringify(dotPath)}`);
    }
    const oldVal = deepCloneJson(parent[leaf]);
    delete parent[leaf];
    return { changed: true, oldValue: oldVal, newValue: null };
  }

  if (op === 'add_unique') {
    const val = opEntry.value;
    if (!exists) {
      if (!opts.allowCreateList) {
        throw new InputEditError(`path ${JSON.stringify(dotPath)} does not exist for add_unique`);
      }
      const created = [val];
      parent[leaf] = created;
      return { changed: true, oldValue: null, newValue: deepCloneJson(created) };
    }
    const target = parent[leaf];
    if (!Array.isArray(target)) {
      throw new InputEditError(`add_unique target ${JSON.stringify(dotPath)} is ${typeTag(target)}, expected list`);
    }
    if (target.length > 0 && typeTag(target[0]) !== typeTag(val)) {
      throw new InputEditError(
        `type mismatch in add_unique at ${JSON.stringify(dotPath)}: list holds ${typeTag(target[0])}, got ${typeTag(val)}`
      );
    }
    if (target.some((item) => strictEqual(item, val))) {
      return { changed: false, oldValue: deepCloneJson(target), newValue: deepCloneJson(target) };
    }
    const before = deepCloneJson(target);
    target.push(val);
    return { changed: true, oldValue: before, newValue: deepCloneJson(target) };
  }

  // remove
  if (!exists) {
    throw new InputEditError(`path ${JSON.stringify(dotPath)} does not exist for remove`);
  }
  const target = parent[leaf];
  if (!Array.isArray(target)) {
    throw new InputEditError(`remove target ${JSON.stringify(dotPath)} is ${typeTag(target)}, expected list`);
  }
  const before = deepCloneJson(target);
  let kept: unknown[];
  if ('value' in opEntry) {
    const needle = opEntry.value;
    kept = target.filter((item) => !strictEqual(item, needle));
    if (kept.length === target.length) {
      throw new InputEditError(`value ${JSON.stringify(needle)} not present in ${JSON.stringify(dotPath)}`);
    }
  } else {
    const match = opEntry.match;
    const entries = Object.entries(match);
    kept = target.filter(
      (item) =>
        !(
          isPlainObject(item) &&
          entries.every(([mk, mv]) => Object.prototype.hasOwnProperty.call(item, mk) && strictEqual(item[mk], mv))
        )
    );
    if (kept.length === target.length) {
      throw new InputEditError(`no entry matching ${JSON.stringify(match)} found in ${JSON.stringify(dotPath)}`);
    }
  }
  parent[leaf] = kept;
  return { changed: true, oldValue: before, newValue: deepCloneJson(kept) };
}

function rejectStudyModelGroup(role: string, principals: unknown): void {
  const dedicated = /^(?:groups\/)?cap-study-model-[0-9]+-[a-z][a-z0-9-]*-coding_(?:astra|default)$/i;
  if (Array.isArray(principals) && principals.some((p) => typeof p === 'string' && dedicated.test(p.trim()))) {
    throw new InputEditError(`${role} cannot include a dedicated cap-study-model group`);
  }
}

// Check the final document so a later edit cannot pilot a selected service or remove its kit grant.
function checkStudyReaderAccess(
  kit: Record<string, unknown>,
  tf: Record<string, unknown>,
  bundles: Record<string, unknown>
): void {
  const key = 'terraform.study_reader_model_services';
  const services =
    tf.study_reader_model_services === undefined ? [] : checkStrList(tf.study_reader_model_services, key);
  const { pilot_model_service_users: pilots = {}, developer_owned_model_services: developerOwned = [] } = tf;
  if (new Set(services).size !== services.length) {
    throw new InputEditError(`${key} cannot contain duplicate services`);
  }
  for (const svc of services) {
    if (svc !== 'coding_astra' && svc !== 'coding_default') {
      throw new InputEditError(`${key} accepts only coding_astra or coding_default`);
    }
    if (svc === 'coding_astra' && !(Array.isArray(tf.extra_model_services) && tf.extra_model_services.includes(svc))) {
      throw new InputEditError(`${key} requires coding_astra in terraform.extra_model_services`);
    }
    if (
      !isPlainObject(pilots) ||
      Object.prototype.hasOwnProperty.call(pilots, svc) ||
      !Array.isArray(developerOwned) ||
      developerOwned.includes(svc)
    ) {
      throw new InputEditError(`${key} cannot include a developer-owned or piloted service (${svc})`);
    }
  }

  for (const role of KIT_TF_LISTS) {
    if (!role.endsWith('_model_services')) rejectStudyModelGroup(`terraform.${role}`, tf[role]);
  }
  if (isPlainObject(pilots)) {
    for (const list of Object.values(pilots)) rejectStudyModelGroup('terraform.pilot_model_service_users', list);
  }
  if (isPlainObject(tf.grant_policies)) {
    for (const policy of Object.values(tf.grant_policies)) {
      if (isPlainObject(policy)) rejectStudyModelGroup('terraform.grant_policies', policy.to_principals);
    }
  }
  rejectStudyModelGroup('command_center_group', [kit.command_center_group]);
  if (isPlainObject(bundles.admin)) rejectStudyModelGroup('bundles.admin.admin_user', [bundles.admin.admin_user]);
  if (isPlainObject(bundles.evals)) {
    for (const role of ['session_reviewers', 'integrity_reviewers']) {
      const reviewers = bundles.evals[role];
      if (typeof reviewers === 'string') rejectStudyModelGroup(`bundles.evals.${role}`, reviewers.split(','));
    }
  }
}

function checkKillSwitchDoc(ksDoc: Record<string, unknown>, kitDoc: Record<string, unknown>): void {
  const keys = Object.keys(ksDoc);
  if (keys.length !== 1 || keys[0] !== 'killed_model_services') {
    throw new InputEditError("kill-switch.json must be a JSON object with only key 'killed_model_services'");
  }
  const killed = checkStrList(ksDoc.killed_model_services, 'kill-switch.json killed_model_services');
  if (new Set(killed).size !== killed.length) {
    throw new InputEditError('kill-switch.json killed_model_services must not contain duplicate entries');
  }
  const tf = isPlainObject(kitDoc.terraform) ? kitDoc.terraform : {};
  const extra = Array.isArray(tf.extra_model_services)
    ? tf.extra_model_services.filter((x): x is string => typeof x === 'string')
    : [];
  const killable = new Set([
    ...KIT_DEFAULT_MODEL_SERVICES,
    ...ADMIN_ONLY_MODEL_SERVICES,
    ...EVAL_ONLY_MODEL_SERVICES,
    ...extra,
  ]);
  for (const svc of killed) {
    if (!SERVICE_SHORT_NAME_RE.test(svc)) {
      throw new InputEditError(`kill-switch.json lists invalid service name ${JSON.stringify(svc)}`);
    }
    if (!killable.has(svc)) {
      throw new InputEditError(
        `kill-switch.json lists ${JSON.stringify(svc)}, which is not in kit services, cap_assistant, cap_judge, or extra_model_services`
      );
    }
  }
}

/**
 * Validates `ops` against L1a + `changes.py` rules, applies them to cloned copies of the installed
 * `kit.yaml` / `kill-switch.json`, computes the deterministic server-side `InputEditDiffLine[]` and
 * `touchesAccess`, and refuses no-ops ("nothing to draft").
 */
export function codingAgentConfigGatewayServices(cfg: Record<string, unknown>): Set<string> {
  const refs: unknown[] = [];
  if (Array.isArray(cfg.enabled_agents)) {
    for (const entry of cfg.enabled_agents) {
      if (!isPlainObject(entry)) continue;
      const ec = isPlainObject(entry.config) ? entry.config : null;
      if (!ec) continue;
      if (isPlainObject(ec.models) && Array.isArray(ec.models.model_services)) {
        for (const m of ec.models.model_services) refs.push(m);
      }
      if (isPlainObject(ec.default_models)) {
        refs.push(...Object.values(ec.default_models));
      }
    }
  }
  if (isPlainObject(cfg.smart_defaults) && Array.isArray(cfg.smart_defaults.tiers)) {
    for (const tier of cfg.smart_defaults.tiers) {
      if (isPlainObject(tier) && 'recommended_model' in tier) {
        refs.push(tier.recommended_model);
      }
    }
  }
  const out = new Set<string>();
  for (const ref of refs) {
    if (typeof ref !== 'string') continue;
    let cleaned = ref.trim();
    if (cleaned.endsWith('[1m]')) {
      cleaned = cleaned.slice(0, -4);
    }
    const parts = cleaned.split('.cap_gateway.');
    if (parts.length === 2 && parts[1]) {
      out.add(parts[1]);
    }
  }
  return out;
}

export function applyEditInputsAndDiff(
  snapshot: Pick<InstalledInputsSnapshot, 'kitDoc' | 'kitYamlHasComments' | 'killSwitchDoc'> & {
    codingAgentConfigDoc?: Record<string, unknown> | null;
  },
  rawOps: unknown
): EvaluatedEditInputs {
  const { ops, editsJson } = validateEditInputsOpsArray(rawOps);

  const oldKit = snapshot.kitDoc;
  const newKit = deepCloneJson(oldKit);
  const oldKs = snapshot.killSwitchDoc;
  const newKs: Record<string, unknown> | null = oldKs ? deepCloneJson(oldKs) : null;

  let ksTouched = false;
  let kitTouched = false;
  const diffLines: InputEditDiffLine[] = [];

  for (const opEntry of ops) {
    if (opEntry.file === 'kit.yaml') {
      kitTouched = true;
      const { allowCreateLeaf, allowCreateList } = validateKitYamlOp(opEntry);
      const allowCreateParents =
        opEntry.path[0] === 'model_labels' ||
        opEntry.path[0] === 'bundles' ||
        (opEntry.path.length === 3 && opEntry.path[0] === 'terraform' && opEntry.path[1] === 'grant_policies');
      const outcome = applyDocumentOp(newKit, opEntry, {
        allowCreateLeaf,
        allowCreateList,
        allowCreateParents,
      });
      if (outcome.changed) {
        diffLines.push({
          file: opEntry.file,
          path: opEntry.path.join('.'),
          op: opEntry.op,
          oldValue: outcome.oldValue,
          newValue: outcome.newValue,
          accessImpact: isAccessImpactingPath(opEntry.file, opEntry.path),
        });
      }
    } else {
      if (newKs === null) {
        throw new InputEditError('installed inputs missing kill-switch.json', 409);
      }
      ksTouched = true;
      validateKillSwitchOp(opEntry);
      const outcome = applyDocumentOp(newKs, opEntry);
      if (outcome.changed) {
        diffLines.push({
          file: opEntry.file,
          path: opEntry.path.join('.'),
          op: opEntry.op,
          oldValue: outcome.oldValue,
          newValue: outcome.newValue,
          accessImpact: isAccessImpactingPath(opEntry.file, opEntry.path),
        });
      }
    }
  }

  // Defense-in-depth: IMMUTABLE top-level keys, BUNDLE_IMMUTABLE keys, and terraform.trace_table may never change.
  for (const key of IMMUTABLE_KIT_KEYS) {
    if (!strictEqual(oldKit[key], newKit[key])) {
      throw new InputEditError(`kit.yaml ${key} can't change after install`);
    }
  }
  const oldBundles = isPlainObject(oldKit.bundles) ? oldKit.bundles : {};
  const newBundles = isPlainObject(newKit.bundles) ? newKit.bundles : {};
  for (const bundleName of new Set([...Object.keys(oldBundles), ...Object.keys(newBundles)])) {
    const ob = isPlainObject(oldBundles[bundleName]) ? oldBundles[bundleName] : {};
    const nb = isPlainObject(newBundles[bundleName]) ? newBundles[bundleName] : {};
    for (const key of BUNDLE_IMMUTABLE_KEYS) {
      if (!strictEqual(ob[key], nb[key])) {
        throw new InputEditError(`kit.yaml bundles.${bundleName}.${key} can't be set or changed by a change`);
      }
    }
  }
  const oldTf = isPlainObject(oldKit.terraform) ? oldKit.terraform : {};
  const newTf = isPlainObject(newKit.terraform) ? newKit.terraform : {};
  if (!strictEqual(oldTf.trace_table, newTf.trace_table)) {
    throw new InputEditError('kit.yaml terraform.trace_table cannot be edited via edit_inputs (never auto-filled)');
  }

  // Validate terraform.extra_model_services when changed (matches L1a).
  if (
    !strictEqual(oldTf.extra_model_services, newTf.extra_model_services) &&
    Array.isArray(newTf.extra_model_services)
  ) {
    const extras = newTf.extra_model_services as string[];
    if (new Set(extras).size !== extras.length) {
      throw new InputEditError('terraform.extra_model_services must not contain duplicate entries');
    }
    if (extras.includes('cap_assistant')) {
      throw new InputEditError('cap_assistant is admin-only and cannot be added to terraform.extra_model_services');
    }
    if (extras.includes('cap_judge')) {
      throw new InputEditError('cap_judge is eval-only and cannot be added to terraform.extra_model_services');
    }
  }

  if (
    !strictEqual(oldTf.pilot_model_service_users, newTf.pilot_model_service_users) &&
    isPlainObject(newTf.pilot_model_service_users)
  ) {
    const pilotKeys = Object.keys(newTf.pilot_model_service_users);
    if (pilotKeys.includes('cap_assistant')) {
      throw new InputEditError(
        'cap_assistant is admin-only and cannot be added to terraform.pilot_model_service_users'
      );
    }
    if (pilotKeys.includes('cap_judge')) {
      throw new InputEditError('cap_judge is eval-only and cannot be added to terraform.pilot_model_service_users');
    }
    if (pilotKeys.length > 0 && snapshot.codingAgentConfigDoc) {
      const cacServices = codingAgentConfigGatewayServices(snapshot.codingAgentConfigDoc);
      const conflict = pilotKeys.filter((k) => cacServices.has(k)).sort();
      if (conflict.length > 0) {
        throw new InputEditError(
          `terraform.pilot_model_service_users cannot name a model service listed in coding-agent-config.json ` +
            `(every non-pilot developer would get 403; remove it from coding-agent-config.json and let pilot users ` +
            `select it by name): ${conflict.join(', ')}`
        );
      }
    }
  }

  if (kitTouched) checkStudyReaderAccess(newKit, newTf, newBundles);
  if (ksTouched && newKs !== null) {
    checkKillSwitchDoc(newKs, newKit);
  }

  const kitChanged = kitTouched && !strictEqual(oldKit, newKit);
  const killSwitchChanged = ksTouched && oldKs !== null && newKs !== null && !strictEqual(oldKs, newKs);

  if ((!kitChanged && !killSwitchChanged) || diffLines.length === 0) {
    throw new InputEditError(
      'nothing to draft: the requested operations make no net change to installed inputs',
      400,
      'Adjust the requested edit so at least one value changes from its currently installed value.'
    );
  }

  const filesTouched: EditInputsFile[] = [];
  if (kitChanged) filesTouched.push('kit.yaml');
  if (killSwitchChanged) filesTouched.push('kill-switch.json');

  const touchesAccess = diffLines.some((line) => line.accessImpact);

  return {
    ops,
    editsJson,
    diffLines,
    touchesAccess,
    kitChanged,
    killSwitchChanged,
    kitYamlHasComments: kitChanged && snapshot.kitYamlHasComments,
    filesTouched,
    newKitDoc: newKit,
    newKillSwitchDoc: newKs,
  };
}

// ---- set_harness_models validation & diff (matching L1a _parse_set_harness_models_payload) ----

function checkNotCapAssistant(model: string, where: string): void {
  const base = model.endsWith('[1m]') ? model.slice(0, -4) : model;
  const parts = base.split('.');
  const short = parts[parts.length - 1] ?? '';
  if (base === 'cap_assistant' || base.endsWith('.cap_gateway.cap_assistant') || short === 'cap_assistant') {
    throw new InputEditError(
      `${where}: ${JSON.stringify(model)} references admin-only cap_assistant, which is forbidden in coding-agent-config.json`
    );
  }
  if (base === 'cap_judge' || base.endsWith('.cap_gateway.cap_judge') || short === 'cap_judge') {
    throw new InputEditError(
      `${where}: ${JSON.stringify(model)} references eval-only cap_judge, which is forbidden in coding-agent-config.json`
    );
  }
}

export function validateSetHarnessModelsPayload(raw: unknown): {
  payload: SetHarnessModelsPayload;
  editsJson: string;
} {
  if (!isPlainObject(raw)) {
    throw new InputEditError('edits_json for set_harness_models must be a JSON object');
  }
  const presentKeys = Object.keys(raw).filter((k) => raw[k] !== undefined);
  const allowed = new Set(['agent', 'model_services', 'default_models']);
  const extra = presentKeys.filter((k) => !allowed.has(k)).sort();
  if (extra.length > 0) {
    throw new InputEditError(`edits_json for set_harness_models has unknown keys: ${extra.join(', ')}`);
  }
  for (const req of ['agent', 'model_services']) {
    if (!presentKeys.includes(req)) {
      throw new InputEditError(`edits_json for set_harness_models is missing required key ${JSON.stringify(req)}`);
    }
  }

  const agent = raw.agent;
  if (typeof agent !== 'string' || !AGENT_NAME_RE.test(agent)) {
    throw new InputEditError(`invalid agent ${JSON.stringify(agent)}: expected ${AGENT_NAME_RE.source}`);
  }

  const modelServices = checkStrList(raw.model_services, 'edits_json.model_services');
  if (modelServices.length === 0) {
    throw new InputEditError('edits_json.model_services must be a non-empty list');
  }
  if (modelServices.length > MAX_EDITS_OPS) {
    throw new InputEditError(`edits_json.model_services has ${modelServices.length} entries; max is ${MAX_EDITS_OPS}`);
  }
  if (new Set(modelServices).size !== modelServices.length) {
    throw new InputEditError('edits_json.model_services must not contain duplicate entries');
  }
  for (let i = 0; i < modelServices.length; i++) {
    checkNotCapAssistant(modelServices[i], `edits_json.model_services[${i}]`);
  }

  let defaultModels: Record<string, string> | undefined = undefined;
  if (presentKeys.includes('default_models')) {
    const dm = raw.default_models;
    if (!isPlainObject(dm) || Object.keys(dm).length === 0) {
      throw new InputEditError(
        'edits_json.default_models must be a non-empty object mapping default key -> model service'
      );
    }
    const cleanDm: Record<string, string> = {};
    for (const [k, v] of Object.entries(dm)) {
      if (!DEFAULT_MODEL_KEY_RE.test(k) || PROTO_FORBIDDEN_KEYS.has(k)) {
        throw new InputEditError(`invalid default_models key ${JSON.stringify(k)}`);
      }
      const strVal = checkNonBlankStr(v, `edits_json.default_models.${k}`);
      checkNotCapAssistant(strVal, `edits_json.default_models.${k}`);
      cleanDm[k] = strVal;
    }
    defaultModels = cleanDm;
  }

  const payload: SetHarnessModelsPayload =
    defaultModels !== undefined
      ? { agent, model_services: modelServices, default_models: defaultModels }
      : { agent, model_services: modelServices };

  const editsJson = JSON.stringify(payload);
  checkEditsJsonSize(editsJson);
  return { payload, editsJson };
}

export function parseSetHarnessModelsJson(editsJson: string): {
  payload: SetHarnessModelsPayload;
  editsJson: string;
} {
  checkEditsJsonSize(editsJson);
  const parsed = parseJsonStrict(editsJson, 'edits_json');
  return validateSetHarnessModelsPayload(parsed);
}

export function applySetHarnessModelsAndDiff(
  snapshot: Pick<InstalledInputsSnapshot, 'kitDoc' | 'codingAgentConfigDoc'>,
  rawPayload: unknown
): EvaluatedSetHarnessModels {
  const { payload, editsJson } = validateSetHarnessModelsPayload(rawPayload);

  if (!snapshot.codingAgentConfigDoc) {
    throw new InputEditError('installed inputs missing coding-agent-config.json', 409);
  }
  const catalog = snapshot.kitDoc.catalog;
  if (typeof catalog !== 'string' || !catalog.trim()) {
    throw new InputEditError('installed kit.yaml is missing a valid catalog', 409);
  }
  const tf = isPlainObject(snapshot.kitDoc.terraform) ? snapshot.kitDoc.terraform : {};
  const extraServices = Array.isArray(tf.extra_model_services)
    ? tf.extra_model_services.filter((x): x is string => typeof x === 'string')
    : [];
  const grantedServices = new Set([...KIT_DEFAULT_MODEL_SERVICES, ...extraServices]);
  const pilotServices = isPlainObject(tf.pilot_model_service_users)
    ? new Set(Object.keys(tf.pilot_model_service_users))
    : new Set<string>();

  const oldCfg = snapshot.codingAgentConfigDoc;
  const badTop = Object.keys(oldCfg)
    .filter((k) => !CODING_AGENT_UPDATE_MASK_KEYS.has(k))
    .sort();
  if (badTop.length > 0) {
    throw new InputEditError(`coding-agent-config.json contains keys outside update_mask: ${badTop.join(', ')}`, 409);
  }

  const newCfg = deepCloneJson(oldCfg);
  const enabledAgents = newCfg.enabled_agents;
  if (!Array.isArray(enabledAgents) || enabledAgents.length === 0) {
    throw new InputEditError('coding-agent-config.json enabled_agents must be a non-empty list', 409);
  }

  const matches = enabledAgents
    .map((entry, idx) => (isPlainObject(entry) && entry.agent === payload.agent ? idx : -1))
    .filter((idx) => idx >= 0);
  if (matches.length !== 1) {
    throw new InputEditError(
      `expected exactly 1 enabled_agents entry for ${JSON.stringify(payload.agent)} in coding-agent-config.json, found ${matches.length}`
    );
  }

  const agentEntry = enabledAgents[matches[0]] as Record<string, unknown>;
  const agentConfig: Record<string, unknown> = isPlainObject(agentEntry.config) ? agentEntry.config : {};
  agentEntry.config = agentConfig;
  const modelsSection: Record<string, unknown> = isPlainObject(agentConfig.models) ? agentConfig.models : {};
  agentConfig.models = modelsSection;

  const oldModelServices = Array.isArray(modelsSection.model_services)
    ? deepCloneJson(modelsSection.model_services)
    : null;
  const oldDefaultModels = isPlainObject(agentConfig.default_models) ? deepCloneJson(agentConfig.default_models) : null;

  const newModelServices = [...payload.model_services];
  const effectiveDefaultModels: Record<string, string> =
    payload.default_models !== undefined
      ? { ...payload.default_models }
      : isPlainObject(agentConfig.default_models)
        ? Object.fromEntries(
            Object.entries(agentConfig.default_models).filter((e): e is [string, string] => typeof e[1] === 'string')
          )
        : {};

  const allowedSystemAi = collectDirectSystemAiEntries(snapshot.codingAgentConfigDoc);
  const expectedPrefix = `${catalog}.cap_gateway.`;
  const modelsToCheck: Array<[string, string, boolean]> = [
    ...newModelServices.map((m, idx): [string, string, boolean] => [
      `model_services[${idx}]`,
      m,
      m.startsWith('system.ai.') && allowedSystemAi.has(`agent:${payload.agent}:model_services|${m.trim()}`),
    ]),
    ...Object.entries(effectiveDefaultModels).map(([k, v]): [string, string, boolean] => [
      `default_models.${k}`,
      v,
      v.startsWith('system.ai.') &&
        (allowedSystemAi.has(`agent:${payload.agent}:default_models:${k}|${v.trim()}`) ||
          allowedSystemAi.has(`agent:${payload.agent}:model_services|${v.trim()}`)),
    ]),
  ];
  for (const [whereLabel, model, allowExistingSysAi] of modelsToCheck) {
    checkNotCapAssistant(model, whereLabel);
    if (allowExistingSysAi) continue;
    if (!model.includes('.cap_gateway.')) {
      throw new InputEditError(
        `${whereLabel}: ${JSON.stringify(model)} must be an org model service '${catalog}.cap_gateway.<service>'`
      );
    }
    if (!model.startsWith(expectedPrefix)) {
      throw new InputEditError(
        `${whereLabel}: ${JSON.stringify(model)} is not in installed catalog ${JSON.stringify(catalog)}`
      );
    }
    const svcShort = model.slice(expectedPrefix.length);
    if (!svcShort || svcShort.includes('.')) {
      throw new InputEditError(`${whereLabel}: invalid org model service name ${JSON.stringify(model)}`);
    }
    if (pilotServices.has(svcShort)) {
      throw new InputEditError(
        `${whereLabel}: ${JSON.stringify(model)} is in terraform.pilot_model_service_users and cannot be listed in ` +
          `coding-agent-config.json (every non-pilot developer would get 403; pilot users select it by name)`
      );
    }
    if (!grantedServices.has(svcShort)) {
      throw new InputEditError(
        `${whereLabel}: ${JSON.stringify(model)} is not in granted org services (${[...grantedServices].sort().join(', ')})`
      );
    }
  }

  const modelSet = new Set(newModelServices);
  for (const [k, v] of Object.entries(effectiveDefaultModels)) {
    if (!modelSet.has(v)) {
      throw new InputEditError(
        `default_models.${k} (${JSON.stringify(v)}) is not in ${payload.agent}'s model_services`
      );
    }
  }

  modelsSection.model_services = newModelServices;
  if (payload.default_models !== undefined) {
    agentConfig.default_models = { ...payload.default_models };
  }

  if (strictEqual(oldCfg, newCfg)) {
    throw new InputEditError(
      'nothing to draft: harness model configuration already matches the requested values',
      400,
      'Choose a different model list or default_models mapping before drafting.'
    );
  }

  const diffLines: InputEditDiffLine[] = [];
  if (!strictEqual(oldModelServices, newModelServices)) {
    diffLines.push({
      file: 'coding-agent-config.json',
      path: `enabled_agents[${payload.agent}].config.models.model_services`,
      op: 'set',
      oldValue: oldModelServices,
      newValue: newModelServices,
      accessImpact: false,
    });
  }
  if (payload.default_models !== undefined && !strictEqual(oldDefaultModels, payload.default_models)) {
    diffLines.push({
      file: 'coding-agent-config.json',
      path: `enabled_agents[${payload.agent}].config.default_models`,
      op: 'set',
      oldValue: oldDefaultModels,
      newValue: { ...payload.default_models },
      accessImpact: false,
    });
  }

  return {
    payload,
    editsJson,
    diffLines,
    touchesAccess: false,
    newCodingAgentConfigDoc: newCfg,
  };
}

// ---- edit_coding_agent_config validation, application & diff (matching draft_change.py + coding_agent_config.py) ----

export interface SmartDefaultsTier {
  spending_percentage: number;
  recommended_agent: string;
  recommended_model: string;
}

export type EditCodingAgentConfigOp =
  | { op: 'set_default_agent'; agent: string }
  | { op: 'enable_agent'; agent: string; models: string[]; default_models?: Record<string, string> }
  | { op: 'disable_agent'; agent: string }
  | { op: 'set_harness_models'; agent: string; model_services: string[]; default_models?: Record<string, string> }
  | { op: 'set_harness_setting'; agent: string; key: HarnessSettingKey; value: Record<string, unknown> }
  | { op: 'clear_harness_setting'; agent: string; key: HarnessSettingKey }
  | { op: 'add_mcp_server'; name: string }
  | { op: 'remove_mcp_server'; name: string }
  | { op: 'set_mcp_servers'; names: string[] }
  | { op: 'add_skill'; name: string }
  | { op: 'remove_skill'; name: string }
  | { op: 'set_skills'; names: string[] }
  | { op: 'set_smart_defaults'; budget_id: string; tiers: SmartDefaultsTier[] }
  | { op: 'clear_smart_defaults' };

export interface EvaluatedEditCodingAgentConfig {
  ops: EditCodingAgentConfigOp[];
  editsJson: string;
  diffLines: InputEditDiffLine[];
  touchesAccess: boolean;
  newCodingAgentConfigDoc: Record<string, unknown>;
}

function checkPlainJsonValue(value: unknown, where: string, allowNested: boolean, depth = 0): void {
  if (depth > MAX_SETTING_DEPTH) {
    throw new InputEditError(`${where} exceeds maximum nesting depth (${MAX_SETTING_DEPTH})`);
  }
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new InputEditError(`${where} contains non-finite number`);
    }
    return;
  }
  if (typeof value === 'string') {
    const badChar = findForbiddenUnicodeChar(value);
    if (badChar) {
      throw new InputEditError(`${where} contains forbidden control or invisible character (${badChar})`);
    }
    return;
  }
  if (Array.isArray(value)) {
    if (!allowNested) {
      throw new InputEditError(`${where} must be a scalar value, not list`);
    }
    for (let i = 0; i < value.length; i++) {
      checkPlainJsonValue(value[i], `${where}[${i}]`, allowNested, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    if (!allowNested) {
      throw new InputEditError(`${where} must be a scalar value, not object`);
    }
    for (const [k, v] of Object.entries(value)) {
      if (!k || hasControlChars(k) || PROTO_FORBIDDEN_KEYS.has(k)) {
        throw new InputEditError(`${where} contains invalid key ${JSON.stringify(k)}`);
      }
      checkPlainJsonValue(v, `${where}.${k}`, allowNested, depth + 1);
    }
    return;
  }
  throw new InputEditError(`${where} has unsupported type ${typeTag(value)}`);
}

function validateCodingAgentModelRef(
  model: unknown,
  where: string,
  catalog: string,
  grantedServices: ReadonlySet<string>,
  allowSystemAi: boolean,
  pilotServices: ReadonlySet<string> = new Set()
): void {
  if (typeof model !== 'string' || !model.trim()) {
    throw new InputEditError(`${where} must be a non-empty string`);
  }
  if (hasControlChars(model)) {
    throw new InputEditError(`${where} contains control characters`);
  }
  checkNotCapAssistant(model, where);

  const base = model.endsWith('[1m]') ? model.slice(0, -4) : model;
  if (base.includes('.cap_gateway.')) {
    const prefix = `${catalog}.cap_gateway.`;
    if (!base.startsWith(prefix)) {
      throw new InputEditError(
        `${where}: ${JSON.stringify(model)} is not in installed catalog ${JSON.stringify(catalog)}`
      );
    }
    const short = base.slice(prefix.length);
    if (!SERVICE_SHORT_NAME_RE.test(short)) {
      throw new InputEditError(`${where}: invalid org model service name ${JSON.stringify(model)}`);
    }
    if (ADMIN_ONLY_MODEL_SERVICES.has(short)) {
      throw new InputEditError(`${where}: ${JSON.stringify(model)} references admin-only cap_assistant`);
    }
    if (EVAL_ONLY_MODEL_SERVICES.has(short)) {
      throw new InputEditError(`${where}: ${JSON.stringify(model)} references eval-only cap_judge`);
    }
    if (pilotServices.has(short)) {
      throw new InputEditError(
        `${where}: ${JSON.stringify(model)} is in terraform.pilot_model_service_users and cannot be listed in ` +
          `coding-agent-config.json (every non-pilot developer would get 403; pilot users select it by name)`
      );
    }
    if (!grantedServices.has(short)) {
      throw new InputEditError(
        `${where}: ${JSON.stringify(model)} is not in granted org services (${[...grantedServices].sort().join(', ')})`
      );
    }
    return;
  }

  if (allowSystemAi && base.startsWith('system.ai.')) {
    if (!SYSTEM_AI_MODEL_RE.test(base)) {
      throw new InputEditError(`${where}: invalid system.ai model reference ${JSON.stringify(model)}`);
    }
    return;
  }

  throw new InputEditError(
    allowSystemAi
      ? `${where}: ${JSON.stringify(model)} must be an org service '${catalog}.cap_gateway.<service>' or 'system.ai.<model>'`
      : `${where}: ${JSON.stringify(model)} must be an org service '${catalog}.cap_gateway.<service>'`
  );
}

export function validateEditCodingAgentConfigOps(rawPayload: unknown): {
  ops: EditCodingAgentConfigOp[];
  editsJson: string;
} {
  if (!isPlainObject(rawPayload)) {
    throw new InputEditError('edits_json for edit_coding_agent_config must be a JSON object with only key "ops"');
  }
  const topKeys = Object.keys(rawPayload);
  if (topKeys.length !== 1 || topKeys[0] !== 'ops') {
    throw new InputEditError('edits_json for edit_coding_agent_config must be a JSON object with only key "ops"');
  }
  const rawOps = rawPayload.ops;
  if (!Array.isArray(rawOps) || rawOps.length === 0) {
    throw new InputEditError('edits_json.ops must be a non-empty list of operations');
  }
  if (rawOps.length > MAX_EDITS_OPS) {
    throw new InputEditError(
      `edits_json.ops has ${rawOps.length} operations; at most ${MAX_EDITS_OPS} operations are allowed`
    );
  }

  const validated: EditCodingAgentConfigOp[] = [];
  for (let i = 0; i < rawOps.length; i++) {
    const entry: unknown = rawOps[i];
    const where = `edits_json.ops[${i}]`;
    if (!isPlainObject(entry)) {
      throw new InputEditError(`${where} must be a JSON object`);
    }
    const op = entry.op;
    if (typeof op !== 'string') {
      throw new InputEditError(`${where}: missing or non-string 'op'`);
    }
    const keys = Object.keys(entry).filter((k) => entry[k] !== undefined);
    const keySet = new Set(keys);

    if (op === 'set_default_agent' || op === 'disable_agent') {
      if (keySet.size !== 2 || !keySet.has('op') || !keySet.has('agent')) {
        throw new InputEditError(`${where}: ${JSON.stringify(op)} requires exact keys op, agent`);
      }
      if (typeof entry.agent !== 'string' || !AGENT_NAME_RE.test(entry.agent)) {
        throw new InputEditError(`${where}: invalid agent ${JSON.stringify(entry.agent)}`);
      }
      validated.push({ op, agent: entry.agent });
    } else if (op === 'enable_agent') {
      const allowed = new Set(['op', 'agent', 'models', 'default_models']);
      if (!keySet.has('op') || !keySet.has('agent') || !keySet.has('models') || keys.some((k) => !allowed.has(k))) {
        throw new InputEditError(
          `${where}: 'enable_agent' requires keys op, agent, models (and optional default_models)`
        );
      }
      if (typeof entry.agent !== 'string' || !AGENT_NAME_RE.test(entry.agent)) {
        throw new InputEditError(`${where}: invalid agent ${JSON.stringify(entry.agent)}`);
      }
      const models = checkStrList(entry.models, `${where}.models`);
      if (models.length === 0) {
        throw new InputEditError(`${where}.models must be a non-empty list`);
      }
      let defaultModels: Record<string, string> | undefined;
      if (keySet.has('default_models')) {
        if (!isPlainObject(entry.default_models)) {
          throw new InputEditError(`${where}.default_models must be a JSON object`);
        }
        defaultModels = {};
        for (const [k, v] of Object.entries(entry.default_models)) {
          if (!DEFAULT_MODEL_KEY_RE.test(k) || PROTO_FORBIDDEN_KEYS.has(k)) {
            throw new InputEditError(`${where}.default_models: invalid key ${JSON.stringify(k)}`);
          }
          defaultModels[k] = checkNonBlankStr(v, `${where}.default_models.${k}`);
        }
      }
      validated.push({
        op: 'enable_agent',
        agent: entry.agent,
        models,
        ...(defaultModels !== undefined ? { default_models: defaultModels } : {}),
      });
    } else if (op === 'set_harness_models') {
      const allowed = new Set(['op', 'agent', 'model_services', 'default_models']);
      if (
        !keySet.has('op') ||
        !keySet.has('agent') ||
        !keySet.has('model_services') ||
        keys.some((k) => !allowed.has(k))
      ) {
        throw new InputEditError(
          `${where}: 'set_harness_models' requires keys op, agent, model_services (and optional default_models)`
        );
      }
      if (typeof entry.agent !== 'string' || !AGENT_NAME_RE.test(entry.agent)) {
        throw new InputEditError(`${where}: invalid agent ${JSON.stringify(entry.agent)}`);
      }
      const modelServices = checkStrList(entry.model_services, `${where}.model_services`);
      if (modelServices.length === 0) {
        throw new InputEditError(`${where}.model_services must be a non-empty list`);
      }
      let defaultModels: Record<string, string> | undefined;
      if (keySet.has('default_models')) {
        if (!isPlainObject(entry.default_models)) {
          throw new InputEditError(`${where}.default_models must be a JSON object`);
        }
        defaultModels = {};
        for (const [k, v] of Object.entries(entry.default_models)) {
          if (!DEFAULT_MODEL_KEY_RE.test(k) || PROTO_FORBIDDEN_KEYS.has(k)) {
            throw new InputEditError(`${where}.default_models: invalid key ${JSON.stringify(k)}`);
          }
          defaultModels[k] = checkNonBlankStr(v, `${where}.default_models.${k}`);
        }
      }
      validated.push({
        op: 'set_harness_models',
        agent: entry.agent,
        model_services: modelServices,
        ...(defaultModels !== undefined ? { default_models: defaultModels } : {}),
      });
    } else if (op === 'set_harness_setting') {
      if (
        keySet.size !== 4 ||
        !keySet.has('op') ||
        !keySet.has('agent') ||
        !keySet.has('key') ||
        !keySet.has('value')
      ) {
        throw new InputEditError(`${where}: 'set_harness_setting' requires exact keys op, agent, key, value`);
      }
      if (typeof entry.agent !== 'string' || !AGENT_NAME_RE.test(entry.agent)) {
        throw new InputEditError(`${where}: invalid agent ${JSON.stringify(entry.agent)}`);
      }
      if (entry.key === AGENT_NATIVE_OWNERSHIP_SPEC.legacy_key) {
        throw new InputEditError(`${where}: ${AGENT_NATIVE_OWNERSHIP_SPEC.reason_templates.legacy}`);
      }
      if (typeof entry.key !== 'string' || !HARNESS_SETTING_KEYS.has(entry.key)) {
        throw new InputEditError(
          `${where}: invalid setting key ${JSON.stringify(entry.key)}; expected ${[...HARNESS_SETTING_KEYS].sort().join(', ')}`
        );
      }
      if (!isPlainObject(entry.value)) {
        throw new InputEditError(`${where}.value must be a JSON object`);
      }
      checkFiniteAndSafeKeys(entry.value, `${where}.value`);
      validated.push({
        op: 'set_harness_setting',
        agent: entry.agent,
        key: entry.key as HarnessSettingKey,
        value: deepCloneJson(entry.value),
      });
    } else if (op === 'clear_harness_setting') {
      if (keySet.size !== 3 || !keySet.has('op') || !keySet.has('agent') || !keySet.has('key')) {
        throw new InputEditError(`${where}: 'clear_harness_setting' requires exact keys op, agent, key`);
      }
      if (typeof entry.agent !== 'string' || !AGENT_NAME_RE.test(entry.agent)) {
        throw new InputEditError(`${where}: invalid agent ${JSON.stringify(entry.agent)}`);
      }
      if (entry.key === AGENT_NATIVE_OWNERSHIP_SPEC.legacy_key) {
        throw new InputEditError(`${where}: ${AGENT_NATIVE_OWNERSHIP_SPEC.reason_templates.legacy}`);
      }
      if (typeof entry.key !== 'string' || !HARNESS_SETTING_KEYS.has(entry.key)) {
        throw new InputEditError(
          `${where}: invalid setting key ${JSON.stringify(entry.key)}; expected ${[...HARNESS_SETTING_KEYS].sort().join(', ')}`
        );
      }
      validated.push({ op: 'clear_harness_setting', agent: entry.agent, key: entry.key as HarnessSettingKey });
    } else if (op === 'add_mcp_server' || op === 'remove_mcp_server' || op === 'add_skill' || op === 'remove_skill') {
      if (keySet.size !== 2 || !keySet.has('op') || !keySet.has('name')) {
        throw new InputEditError(`${where}: ${JSON.stringify(op)} requires exact keys op, name`);
      }
      const name = checkNonBlankStr(entry.name, `${where}.name`);
      if (op === 'add_mcp_server' && name.length > MAX_MCP_SERVER_FQN_LEN) {
        throw new InputEditError(
          `${where}.name (${JSON.stringify(name)}) exceeds ${MAX_MCP_SERVER_FQN_LEN} characters (${name.length})`
        );
      }
      validated.push({ op, name });
    } else if (op === 'set_mcp_servers' || op === 'set_skills') {
      if (keySet.size !== 2 || !keySet.has('op') || !keySet.has('names')) {
        throw new InputEditError(`${where}: ${JSON.stringify(op)} requires exact keys op, names`);
      }
      const names = checkStrList(entry.names, `${where}.names`);
      if (op === 'set_mcp_servers') {
        for (let ni = 0; ni < names.length; ni++) {
          if (names[ni].length > MAX_MCP_SERVER_FQN_LEN) {
            throw new InputEditError(
              `${where}.names[${ni}] (${JSON.stringify(names[ni])}) exceeds ${MAX_MCP_SERVER_FQN_LEN} characters (${names[ni].length})`
            );
          }
        }
      }
      validated.push({ op, names });
    } else if (op === 'set_smart_defaults') {
      if (keySet.size !== 3 || !keySet.has('op') || !keySet.has('budget_id') || !keySet.has('tiers')) {
        throw new InputEditError(`${where}: 'set_smart_defaults' requires exact keys op, budget_id, tiers`);
      }
      const budgetId = checkNonBlankStr(entry.budget_id, `${where}.budget_id`);
      if (!Array.isArray(entry.tiers) || entry.tiers.length === 0) {
        throw new InputEditError(`${where}.tiers must be a non-empty list`);
      }
      checkFiniteAndSafeKeys(entry.tiers, `${where}.tiers`);
      validated.push({
        op: 'set_smart_defaults',
        budget_id: budgetId,
        tiers: deepCloneJson(entry.tiers) as SmartDefaultsTier[],
      });
    } else if (op === 'clear_smart_defaults') {
      if (keySet.size !== 1 || !keySet.has('op')) {
        throw new InputEditError(`${where}: 'clear_smart_defaults' allows only key op`);
      }
      validated.push({ op: 'clear_smart_defaults' });
    } else {
      throw new InputEditError(`${where}: unsupported op ${JSON.stringify(op)}`);
    }
  }

  const editsJson = JSON.stringify({ ops: validated });
  checkEditsJsonSize(editsJson);
  return { ops: validated, editsJson };
}

export function parseEditCodingAgentConfigJson(editsJson: string): {
  ops: EditCodingAgentConfigOp[];
  editsJson: string;
} {
  checkEditsJsonSize(editsJson);
  const parsed = parseJsonStrict(editsJson, 'edits_json');
  return validateEditCodingAgentConfigOps(parsed);
}

function findEnabledAgentIdx(cfg: Record<string, unknown>, agent: string): number | null {
  const enabled = cfg.enabled_agents;
  if (!Array.isArray(enabled)) {
    throw new InputEditError('coding-agent-config.json enabled_agents must be a list', 409);
  }
  const matches = enabled.map((e, i) => (isPlainObject(e) && e.agent === agent ? i : -1)).filter((i) => i >= 0);
  if (matches.length > 1) {
    throw new InputEditError(
      `coding-agent-config.json has duplicate enabled_agents entries for ${JSON.stringify(agent)}`,
      409
    );
  }
  return matches.length === 1 ? matches[0] : null;
}

function collectDirectSystemAiEntries(cfg: Record<string, unknown> | undefined): Set<string> {
  const found = new Set<string>();
  if (!cfg) return found;
  const enabled = Array.isArray(cfg.enabled_agents) ? cfg.enabled_agents : [];
  for (const entry of enabled) {
    if (!isPlainObject(entry)) continue;
    const agent = typeof entry.agent === 'string' && entry.agent ? entry.agent : '<unknown>';
    const ec = entry.config;
    if (!isPlainObject(ec)) continue;
    const modelsObj = isPlainObject(ec.models) ? ec.models : null;
    if (modelsObj && Array.isArray(modelsObj.model_services)) {
      for (const m of modelsObj.model_services) {
        if (typeof m === 'string' && m.trim().startsWith('system.ai.')) {
          found.add(`agent:${agent}:model_services|${m.trim()}`);
        }
      }
    }
    const defaults = isPlainObject(ec.default_models) ? ec.default_models : null;
    if (defaults) {
      for (const [dk, dv] of Object.entries(defaults)) {
        if (typeof dv === 'string' && dv.trim().startsWith('system.ai.')) {
          found.add(`agent:${agent}:default_models:${dk}|${dv.trim()}`);
        }
      }
    }
  }
  if (isPlainObject(cfg.smart_defaults) && Array.isArray(cfg.smart_defaults.tiers)) {
    for (const tier of cfg.smart_defaults.tiers) {
      if (!isPlainObject(tier)) continue;
      const recAgent =
        typeof tier.recommended_agent === 'string' && tier.recommended_agent ? tier.recommended_agent : '<unknown>';
      const recModel = tier.recommended_model;
      if (typeof recModel === 'string' && recModel.trim().startsWith('system.ai.')) {
        found.add(`smart_defaults:${recAgent}:recommended_model|${recModel.trim()}`);
      }
    }
  }
  return found;
}

function validateResultingCodingAgentConfig(
  cfg: Record<string, unknown>,
  catalog: string,
  grantedServices: ReadonlySet<string>,
  oldCfg?: Record<string, unknown>,
  extraAllowedSystemAiSlots?: ReadonlySet<string>,
  pilotServices: ReadonlySet<string> = new Set()
): void {
  const allowedSystemAi = collectDirectSystemAiEntries(oldCfg);
  if (extraAllowedSystemAiSlots) {
    for (const slot of extraAllowedSystemAiSlots) allowedSystemAi.add(slot);
  }
  const badTop = Object.keys(cfg)
    .filter((k) => !CODING_AGENT_UPDATE_MASK_KEYS.has(k))
    .sort();
  if (badTop.length > 0) {
    throw new InputEditError(`coding-agent-config.json contains keys outside update_mask: ${badTop.join(', ')}`);
  }

  const enabled = cfg.enabled_agents;
  if (!Array.isArray(enabled) || enabled.length === 0) {
    throw new InputEditError('enabled_agents must be a non-empty list (cannot disable all harnesses)');
  }

  const enabledNames = new Set<string>();
  const agentStaticModels = new Map<string, Set<string> | null>();

  for (let i = 0; i < enabled.length; i++) {
    const entry: unknown = enabled[i];
    const where = `enabled_agents[${i}]`;
    if (!isPlainObject(entry)) {
      throw new InputEditError(`${where} must be a JSON object`);
    }
    const agent = entry.agent;
    if (typeof agent !== 'string' || !ALLOWED_CODING_AGENTS.has(agent)) {
      throw new InputEditError(
        `${where}.agent ${JSON.stringify(agent)} must be one of ${[...ALLOWED_CODING_AGENTS].sort().join(', ')}`
      );
    }
    if (enabledNames.has(agent)) {
      throw new InputEditError(`duplicate enabled_agents entry for ${JSON.stringify(agent)}`);
    }
    enabledNames.add(agent);

    const agentCfg = entry.config;
    if (!isPlainObject(agentCfg)) {
      throw new InputEditError(`${where}.config must be a JSON object`);
    }
    if (AGENT_NATIVE_OWNERSHIP_SPEC.legacy_key in agentCfg) {
      throw new InputEditError(legacyAgentNativeSettingsError(where));
    }
    const extraCfgKeys = Object.keys(agentCfg)
      .filter((k) => !ALLOWED_HARNESS_CONFIG_KEYS.has(k))
      .sort();
    if (extraCfgKeys.length > 0) {
      throw new InputEditError(`${where}.config has unsupported keys: ${extraCfgKeys.join(', ')}`);
    }

    let staticModelsSet: Set<string> | null = null;
    if ('models' in agentCfg && agentCfg.models !== undefined) {
      if (!isPlainObject(agentCfg.models)) {
        throw new InputEditError(`${where}.config.models must be a JSON object`);
      }
      if ('model_services' in agentCfg.models && agentCfg.models.model_services !== undefined) {
        const ms = agentCfg.models.model_services;
        if (!Array.isArray(ms) || ms.length === 0) {
          throw new InputEditError(`${where}.config.models.model_services must be a non-empty list`);
        }
        const seenMs = new Set<string>();
        for (let mIdx = 0; mIdx < ms.length; mIdx++) {
          const m: unknown = ms[mIdx];
          const allowExistingMs =
            typeof m === 'string' && allowedSystemAi.has(`agent:${agent}:model_services|${m.trim()}`);
          validateCodingAgentModelRef(
            m,
            `${where}.config.models.model_services[${mIdx}]`,
            catalog,
            grantedServices,
            allowExistingMs,
            pilotServices
          );
          if (typeof m === 'string') {
            if (seenMs.has(m)) {
              throw new InputEditError(`${where}.config.models.model_services has duplicate ${JSON.stringify(m)}`);
            }
            seenMs.add(m);
          }
        }
        staticModelsSet = seenMs;
      }
    }
    agentStaticModels.set(agent, staticModelsSet);

    if ('default_models' in agentCfg && agentCfg.default_models !== undefined) {
      const dm = agentCfg.default_models;
      if (!isPlainObject(dm)) {
        throw new InputEditError(`${where}.config.default_models must be a JSON object`);
      }
      const allowedDmKeys = DEFAULT_MODEL_KEYS_BY_AGENT[agent] ?? new Set<string>();
      for (const [k, v] of Object.entries(dm)) {
        if (!allowedDmKeys.has(k)) {
          throw new InputEditError(
            `${where}.config.default_models has invalid key ${JSON.stringify(k)} for ${agent} (allowed: ${[...allowedDmKeys].sort().join(', ')})`
          );
        }
        const allowExistingDm =
          typeof v === 'string' &&
          (allowedSystemAi.has(`agent:${agent}:default_models:${k}|${v.trim()}`) ||
            allowedSystemAi.has(`agent:${agent}:model_services|${v.trim()}`));
        validateCodingAgentModelRef(
          v,
          `${where}.config.default_models.${k}`,
          catalog,
          grantedServices,
          allowExistingDm,
          pilotServices
        );
        if (staticModelsSet !== null && typeof v === 'string' && !staticModelsSet.has(v)) {
          throw new InputEditError(
            `${where}.config.default_models.${k} (${JSON.stringify(v)}) is not in ${agent}'s model_services`
          );
        }
      }
    }

    if ('http_headers' in agentCfg && agentCfg.http_headers !== undefined) {
      const headers = agentCfg.http_headers;
      if (!isPlainObject(headers)) {
        throw new InputEditError(`${where}.config.http_headers must be a JSON object`);
      }
      const entries = Object.entries(headers);
      if (entries.length > MAX_HTTP_HEADERS) {
        throw new InputEditError(
          `${where}.config.http_headers has ${entries.length} headers (max ${MAX_HTTP_HEADERS})`
        );
      }
      for (const [hk, hv] of entries) {
        if (!hk || hasControlChars(hk) || !HEADER_NAME_RE.test(hk)) {
          throw new InputEditError(`${where}.config.http_headers has invalid header name ${JSON.stringify(hk)}`);
        }
        if (typeof hv !== 'string') {
          throw new InputEditError(`${where}.config.http_headers[${JSON.stringify(hk)}] value must be a string`);
        }
        const badHv = findForbiddenUnicodeChar(hv);
        if (badHv) {
          throw new InputEditError(
            `${where}.config.http_headers[${JSON.stringify(hk)}] value contains forbidden control or invisible character (${badHv})`
          );
        }
        if (hv.length > MAX_HTTP_HEADER_VALUE_LEN) {
          throw new InputEditError(
            `${where}.config.http_headers[${JSON.stringify(hk)}] exceeds ${MAX_HTTP_HEADER_VALUE_LEN} chars`
          );
        }
      }
    }

    if ('smart_routing' in agentCfg && agentCfg.smart_routing !== undefined) {
      if (!isPlainObject(agentCfg.smart_routing)) {
        throw new InputEditError(`${where}.config.smart_routing must be a JSON object`);
      }
      checkPlainJsonValue(agentCfg.smart_routing, `${where}.config.smart_routing`, true);
    }

    if ('tracing' in agentCfg && agentCfg.tracing !== undefined) {
      if (!isPlainObject(agentCfg.tracing)) {
        throw new InputEditError(`${where}.config.tracing must be a JSON object`);
      }
      for (const [tk, tv] of Object.entries(agentCfg.tracing)) {
        if (!tk || hasControlChars(tk)) {
          throw new InputEditError(`${where}.config.tracing contains invalid key ${JSON.stringify(tk)}`);
        }
        checkPlainJsonValue(tv, `${where}.config.tracing.${tk}`, false);
      }
    }

    if ('agent_native_config' in agentCfg && agentCfg.agent_native_config !== undefined) {
      const modelsObj = isPlainObject(agentCfg.models) ? agentCfg.models : null;
      const hasModels =
        (modelsObj && Array.isArray(modelsObj.model_services) && modelsObj.model_services.length > 0) ||
        (modelsObj && Array.isArray(modelsObj.sources) && modelsObj.sources.length > 0);
      const smartRoutingObj = isPlainObject(agentCfg.smart_routing) ? agentCfg.smart_routing : null;
      const hasSmartRouting = Boolean(smartRoutingObj && smartRoutingObj.enabled === true);
      const tracingObj = isPlainObject(agentCfg.tracing) ? agentCfg.tracing : null;
      const hasTracing = Boolean(tracingObj && tracingObj.enabled === true);
      validateAgentNativeConfig({
        agent,
        value: agentCfg.agent_native_config,
        where: `${where}.config.agent_native_config`,
        activeFeatures: {
          models: Boolean(hasModels),
          tracing: hasTracing,
          smartRouting: hasSmartRouting,
        },
        checkPlainJson: checkPlainJsonValue,
        onError: (msg) => {
          throw new InputEditError(msg);
        },
      });
    }
  }

  if ('default_agent' in cfg && cfg.default_agent !== undefined) {
    const defaultAgent = cfg.default_agent;
    if (typeof defaultAgent !== 'string' || !ALLOWED_CODING_AGENTS.has(defaultAgent)) {
      throw new InputEditError(
        `default_agent ${JSON.stringify(defaultAgent)} must be one of ${[...ALLOWED_CODING_AGENTS].sort().join(', ')}`
      );
    }
    if (!enabledNames.has(defaultAgent)) {
      throw new InputEditError(`default_agent ${JSON.stringify(defaultAgent)} must appear in enabled_agents`);
    }
  }

  if ('mcp_servers' in cfg && cfg.mcp_servers !== undefined) {
    if (!isPlainObject(cfg.mcp_servers)) {
      throw new InputEditError('mcp_servers must be a JSON object');
    }
    const extraMcp = Object.keys(cfg.mcp_servers).filter((k) => k !== 'names' && k !== 'unity_catalog_location');
    if (extraMcp.length > 0) {
      throw new InputEditError(`mcp_servers has unknown keys: ${extraMcp.join(', ')}`);
    }
    const hasNames = 'names' in cfg.mcp_servers && cfg.mcp_servers.names !== undefined;
    const hasUcLoc =
      'unity_catalog_location' in cfg.mcp_servers && cfg.mcp_servers.unity_catalog_location !== undefined;
    if (!hasNames && !hasUcLoc) {
      throw new InputEditError("mcp_servers must set 'names' or 'unity_catalog_location'");
    }
    if (hasNames && hasUcLoc) {
      throw new InputEditError("mcp_servers cannot set both 'names' and 'unity_catalog_location'");
    }
    if (hasUcLoc) {
      const ucLoc = cfg.mcp_servers.unity_catalog_location;
      if (typeof ucLoc !== 'string' || !ucLoc.trim() || hasControlChars(ucLoc)) {
        throw new InputEditError('mcp_servers.unity_catalog_location must be a non-empty plain string');
      }
    } else {
      const names = cfg.mcp_servers.names;
      if (!Array.isArray(names)) {
        throw new InputEditError('mcp_servers.names must be a list');
      }
      const seenFqns = new Set<string>();
      const seenDashed = new Map<string, string>();
      for (let i = 0; i < names.length; i++) {
        const fqn: unknown = names[i];
        if (typeof fqn !== 'string') {
          throw new InputEditError(
            `mcp_servers.names[${i}] (${JSON.stringify(fqn)}) must be <catalog>.<schema>.<name>`
          );
        }
        if (seenFqns.has(fqn)) {
          throw new InputEditError(`mcp_servers.names has duplicate entry ${JSON.stringify(fqn)}`);
        }
        seenFqns.add(fqn);
        const dashed = fqn.replace(/\./g, '-');
        const existing = seenDashed.get(dashed);
        if (existing) {
          throw new InputEditError(
            `mcp_servers.names ${JSON.stringify(fqn)} collides with ${JSON.stringify(existing)} once dots become dashes (${JSON.stringify(dashed)})`
          );
        }
        seenDashed.set(dashed, fqn);
        if (fqn.length > MAX_MCP_SERVER_FQN_LEN) {
          throw new InputEditError(
            `mcp_servers.names[${i}] (${JSON.stringify(fqn)}) exceeds ${MAX_MCP_SERVER_FQN_LEN} characters (${fqn.length})`
          );
        }
        if (!MCP_SERVER_FQN_RE.test(fqn)) {
          throw new InputEditError(
            `mcp_servers.names[${i}] (${JSON.stringify(fqn)}) must be <catalog>.<schema>.<name>`
          );
        }
      }
    }
  }

  if ('skills' in cfg && cfg.skills !== undefined) {
    if (!isPlainObject(cfg.skills)) {
      throw new InputEditError('skills must be a JSON object');
    }
    const extraSkill = Object.keys(cfg.skills).filter((k) => k !== 'names' && k !== 'unity_catalog_location');
    if (extraSkill.length > 0) {
      throw new InputEditError(`skills has unknown keys: ${extraSkill.join(', ')}`);
    }
    const hasNames = 'names' in cfg.skills && cfg.skills.names !== undefined;
    const hasUcLoc = 'unity_catalog_location' in cfg.skills && cfg.skills.unity_catalog_location !== undefined;
    if (!hasNames && !hasUcLoc) {
      throw new InputEditError("skills must set 'names' or 'unity_catalog_location'");
    }
    if (hasNames && hasUcLoc) {
      throw new InputEditError("skills cannot set both 'names' and 'unity_catalog_location'");
    }
    if (hasUcLoc) {
      const ucLoc = cfg.skills.unity_catalog_location;
      if (typeof ucLoc !== 'string' || !ucLoc.trim() || hasControlChars(ucLoc)) {
        throw new InputEditError('skills.unity_catalog_location must be a non-empty plain string');
      }
    } else {
      const snames = cfg.skills.names;
      if (!Array.isArray(snames)) {
        throw new InputEditError('skills.names must be a list');
      }
      const seenSkills = new Set<string>();
      for (let i = 0; i < snames.length; i++) {
        const fqn: unknown = snames[i];
        if (typeof fqn !== 'string' || !SKILL_FQN_RE.test(fqn)) {
          throw new InputEditError(`skill ${JSON.stringify(fqn)} isn't named <catalog>.<schema>.<name>-v<N>`);
        }
        if (seenSkills.has(fqn)) {
          throw new InputEditError(`skills.names has duplicate entry ${JSON.stringify(fqn)}`);
        }
        seenSkills.add(fqn);
      }
    }
  }

  if ('smart_defaults' in cfg && cfg.smart_defaults !== undefined) {
    const sd = cfg.smart_defaults;
    if (!isPlainObject(sd)) {
      throw new InputEditError('smart_defaults must be a JSON object');
    }
    const extraSd = Object.keys(sd).filter((k) => k !== 'budget_id' && k !== 'tiers');
    if (extraSd.length > 0) {
      throw new InputEditError(`smart_defaults has unknown keys: ${extraSd.join(', ')}`);
    }
    if (typeof sd.budget_id !== 'string' || !sd.budget_id.trim()) {
      throw new InputEditError('smart_defaults.budget_id must be a non-empty plain string');
    }
    const badBudget = findForbiddenUnicodeChar(sd.budget_id);
    if (badBudget) {
      throw new InputEditError(
        `smart_defaults.budget_id contains forbidden control or invisible character (${badBudget})`
      );
    }
    if (!Array.isArray(sd.tiers) || sd.tiers.length === 0) {
      throw new InputEditError('smart_defaults.tiers must be a non-empty list');
    }
    for (let i = 0; i < sd.tiers.length; i++) {
      const tier: unknown = sd.tiers[i];
      const twhere = `smart_defaults.tiers[${i}]`;
      if (!isPlainObject(tier)) {
        throw new InputEditError(`${twhere} must be a JSON object`);
      }
      const extraT = Object.keys(tier).filter(
        (k) => k !== 'spending_percentage' && k !== 'recommended_agent' && k !== 'recommended_model'
      );
      if (extraT.length > 0) {
        throw new InputEditError(`${twhere} has unknown keys: ${extraT.join(', ')}`);
      }
      const pct = tier.spending_percentage;
      if (typeof pct !== 'number' || !Number.isFinite(pct) || !(pct > 0 && pct <= 1)) {
        throw new InputEditError(
          `${twhere}.spending_percentage (${String(pct)}) must be a finite number with 0 < x <= 1`
        );
      }
      const recAgent = tier.recommended_agent;
      if (typeof recAgent !== 'string' || !ALLOWED_CODING_AGENTS.has(recAgent)) {
        throw new InputEditError(
          `${twhere}.recommended_agent ${JSON.stringify(recAgent)} must be one of ${[...ALLOWED_CODING_AGENTS].sort().join(', ')}`
        );
      }
      if (!enabledNames.has(recAgent)) {
        throw new InputEditError(`${twhere}.recommended_agent ${JSON.stringify(recAgent)} is not in enabled_agents`);
      }
      const recModel = tier.recommended_model;
      const allowExistingSd =
        typeof recModel === 'string' &&
        allowedSystemAi.has(`smart_defaults:${recAgent}:recommended_model|${recModel.trim()}`);
      validateCodingAgentModelRef(
        recModel,
        `${twhere}.recommended_model`,
        catalog,
        grantedServices,
        allowExistingSd,
        pilotServices
      );
      const staticModels = agentStaticModels.get(recAgent);
      const baseRecModel = typeof recModel === 'string' && recModel.endsWith('[1m]') ? recModel.slice(0, -4) : recModel;
      if (
        staticModels &&
        typeof recModel === 'string' &&
        typeof baseRecModel === 'string' &&
        !baseRecModel.startsWith('system.ai.') &&
        !staticModels.has(recModel)
      ) {
        throw new InputEditError(
          `${twhere}.recommended_model (${JSON.stringify(recModel)}) is not in ${recAgent}'s model_services`
        );
      }
    }
  }
}

export function applyEditCodingAgentConfigAndDiff(
  snapshot: Pick<InstalledInputsSnapshot, 'kitDoc' | 'codingAgentConfigDoc'>,
  rawPayload: unknown
): EvaluatedEditCodingAgentConfig {
  const normalized = Array.isArray(rawPayload) ? { ops: rawPayload } : rawPayload;
  const { ops, editsJson } = validateEditCodingAgentConfigOps(normalized);

  if (!snapshot.codingAgentConfigDoc) {
    throw new InputEditError('installed inputs missing coding-agent-config.json', 409);
  }
  const catalog = snapshot.kitDoc.catalog;
  if (typeof catalog !== 'string' || !catalog.trim()) {
    throw new InputEditError('installed kit.yaml is missing a valid catalog', 409);
  }
  const tf = isPlainObject(snapshot.kitDoc.terraform) ? snapshot.kitDoc.terraform : {};
  const extraServices = Array.isArray(tf.extra_model_services)
    ? tf.extra_model_services.filter((x): x is string => typeof x === 'string')
    : [];
  const grantedServices = new Set([...KIT_DEFAULT_MODEL_SERVICES, ...extraServices]);
  const pilotServices = isPlainObject(tf.pilot_model_service_users)
    ? new Set(Object.keys(tf.pilot_model_service_users))
    : new Set<string>();

  const oldCfg = snapshot.codingAgentConfigDoc;
  const newCfg = deepCloneJson(oldCfg);
  const diffLines: InputEditDiffLine[] = [];

  for (const opEntry of ops) {
    if (opEntry.op === 'set_default_agent') {
      const oldVal = newCfg.default_agent ?? null;
      newCfg.default_agent = opEntry.agent;
      if (!strictEqual(oldVal, opEntry.agent)) {
        diffLines.push({
          file: 'coding-agent-config.json',
          path: 'default_agent',
          op: 'set',
          oldValue: oldVal,
          newValue: opEntry.agent,
          accessImpact: false,
        });
      }
    } else if (opEntry.op === 'enable_agent') {
      if (findEnabledAgentIdx(newCfg, opEntry.agent) !== null) {
        throw new InputEditError(`agent ${JSON.stringify(opEntry.agent)} is already enabled`);
      }
      const agentCfg: Record<string, unknown> = { models: { model_services: [...opEntry.models] } };
      if (opEntry.default_models !== undefined) {
        agentCfg.default_models = { ...opEntry.default_models };
      }
      const newEntry = { agent: opEntry.agent, config: agentCfg };
      (newCfg.enabled_agents as unknown[]).push(newEntry);
      diffLines.push({
        file: 'coding-agent-config.json',
        path: `enabled_agents[${opEntry.agent}]`,
        op: 'add_unique',
        oldValue: null,
        newValue: deepCloneJson(newEntry),
        accessImpact: false,
      });
    } else if (opEntry.op === 'disable_agent') {
      const idx = findEnabledAgentIdx(newCfg, opEntry.agent);
      if (idx === null) {
        throw new InputEditError(`agent ${JSON.stringify(opEntry.agent)} is not enabled`);
      }
      const removed = (newCfg.enabled_agents as unknown[]).splice(idx, 1)[0];
      diffLines.push({
        file: 'coding-agent-config.json',
        path: `enabled_agents[${opEntry.agent}]`,
        op: 'remove',
        oldValue: deepCloneJson(removed),
        newValue: null,
        accessImpact: false,
      });
    } else if (opEntry.op === 'set_harness_models') {
      const idx = findEnabledAgentIdx(newCfg, opEntry.agent);
      if (idx === null) {
        throw new InputEditError(`agent ${JSON.stringify(opEntry.agent)} is not enabled`);
      }
      const agentEntry = (newCfg.enabled_agents as Record<string, unknown>[])[idx];
      if (!isPlainObject(agentEntry.config)) agentEntry.config = {};
      const agentCfg = agentEntry.config as Record<string, unknown>;
      if (!isPlainObject(agentCfg.models)) agentCfg.models = {};
      const modelsObj = agentCfg.models as Record<string, unknown>;
      const oldModels = deepCloneJson(modelsObj.model_services ?? null);
      modelsObj.model_services = [...opEntry.model_services];
      if (!strictEqual(oldModels, opEntry.model_services)) {
        diffLines.push({
          file: 'coding-agent-config.json',
          path: `enabled_agents[${opEntry.agent}].config.models.model_services`,
          op: 'set',
          oldValue: oldModels,
          newValue: [...opEntry.model_services],
          accessImpact: false,
        });
      }
      if (opEntry.default_models !== undefined) {
        const oldDm = deepCloneJson(agentCfg.default_models ?? null);
        agentCfg.default_models = { ...opEntry.default_models };
        if (!strictEqual(oldDm, opEntry.default_models)) {
          diffLines.push({
            file: 'coding-agent-config.json',
            path: `enabled_agents[${opEntry.agent}].config.default_models`,
            op: 'set',
            oldValue: oldDm,
            newValue: { ...opEntry.default_models },
            accessImpact: false,
          });
        }
      }
    } else if (opEntry.op === 'set_harness_setting') {
      const idx = findEnabledAgentIdx(newCfg, opEntry.agent);
      if (idx === null) {
        throw new InputEditError(`agent ${JSON.stringify(opEntry.agent)} is not enabled`);
      }
      const agentEntry = (newCfg.enabled_agents as Record<string, unknown>[])[idx];
      if (!isPlainObject(agentEntry.config)) agentEntry.config = {};
      const agentCfg = agentEntry.config as Record<string, unknown>;
      const oldVal = deepCloneJson(agentCfg[opEntry.key] ?? null);
      agentCfg[opEntry.key] = deepCloneJson(opEntry.value);
      if (!strictEqual(oldVal, opEntry.value)) {
        diffLines.push({
          file: 'coding-agent-config.json',
          path: `enabled_agents[${opEntry.agent}].config.${opEntry.key}`,
          op: 'set',
          oldValue: oldVal,
          newValue: deepCloneJson(opEntry.value),
          accessImpact: false,
        });
      }
    } else if (opEntry.op === 'clear_harness_setting') {
      const idx = findEnabledAgentIdx(newCfg, opEntry.agent);
      if (idx === null) {
        throw new InputEditError(`agent ${JSON.stringify(opEntry.agent)} is not enabled`);
      }
      const agentEntry = (newCfg.enabled_agents as Record<string, unknown>[])[idx];
      const agentCfg = agentEntry.config;
      if (!isPlainObject(agentCfg) || !(opEntry.key in agentCfg)) {
        throw new InputEditError(
          `setting ${JSON.stringify(opEntry.key)} is not present on ${JSON.stringify(opEntry.agent)}`
        );
      }
      const oldVal = deepCloneJson(agentCfg[opEntry.key]);
      delete agentCfg[opEntry.key];
      diffLines.push({
        file: 'coding-agent-config.json',
        path: `enabled_agents[${opEntry.agent}].config.${opEntry.key}`,
        op: 'delete',
        oldValue: oldVal,
        newValue: null,
        accessImpact: false,
      });
    } else if (opEntry.op === 'add_mcp_server') {
      if (!isPlainObject(newCfg.mcp_servers)) newCfg.mcp_servers = { names: [] };
      const mcp = newCfg.mcp_servers as Record<string, unknown>;
      if (!Array.isArray(mcp.names)) mcp.names = [];
      const names = mcp.names as string[];
      if (!names.includes(opEntry.name)) {
        const oldVal = [...names];
        names.push(opEntry.name);
        diffLines.push({
          file: 'coding-agent-config.json',
          path: 'mcp_servers.names',
          op: 'add_unique',
          oldValue: oldVal,
          newValue: [...names],
          accessImpact: false,
        });
      }
    } else if (opEntry.op === 'remove_mcp_server') {
      const mcp = isPlainObject(newCfg.mcp_servers) ? newCfg.mcp_servers : null;
      const names = mcp && Array.isArray(mcp.names) ? (mcp.names as string[]) : null;
      if (!names || !names.includes(opEntry.name)) {
        throw new InputEditError(`MCP server ${JSON.stringify(opEntry.name)} is not present in mcp_servers.names`);
      }
      const oldVal = [...names];
      mcp!.names = names.filter((n) => n !== opEntry.name);
      diffLines.push({
        file: 'coding-agent-config.json',
        path: 'mcp_servers.names',
        op: 'remove',
        oldValue: oldVal,
        newValue: [...(mcp!.names as string[])],
        accessImpact: false,
      });
    } else if (opEntry.op === 'set_mcp_servers') {
      const oldVal = isPlainObject(newCfg.mcp_servers) ? deepCloneJson(newCfg.mcp_servers.names ?? null) : null;
      newCfg.mcp_servers = { names: [...opEntry.names] };
      if (!strictEqual(oldVal, opEntry.names)) {
        diffLines.push({
          file: 'coding-agent-config.json',
          path: 'mcp_servers.names',
          op: 'set',
          oldValue: oldVal,
          newValue: [...opEntry.names],
          accessImpact: false,
        });
      }
    } else if (opEntry.op === 'add_skill') {
      if (!isPlainObject(newCfg.skills)) newCfg.skills = { names: [] };
      const skills = newCfg.skills as Record<string, unknown>;
      if (!Array.isArray(skills.names)) skills.names = [];
      const names = skills.names as string[];
      if (!names.includes(opEntry.name)) {
        const oldVal = [...names];
        names.push(opEntry.name);
        diffLines.push({
          file: 'coding-agent-config.json',
          path: 'skills.names',
          op: 'add_unique',
          oldValue: oldVal,
          newValue: [...names],
          accessImpact: false,
        });
      }
    } else if (opEntry.op === 'remove_skill') {
      const skills = isPlainObject(newCfg.skills) ? newCfg.skills : null;
      const names = skills && Array.isArray(skills.names) ? (skills.names as string[]) : null;
      if (!names || !names.includes(opEntry.name)) {
        throw new InputEditError(`skill ${JSON.stringify(opEntry.name)} is not present in skills.names`);
      }
      const oldVal = [...names];
      skills!.names = names.filter((n) => n !== opEntry.name);
      diffLines.push({
        file: 'coding-agent-config.json',
        path: 'skills.names',
        op: 'remove',
        oldValue: oldVal,
        newValue: [...(skills!.names as string[])],
        accessImpact: false,
      });
    } else if (opEntry.op === 'set_skills') {
      const oldVal = isPlainObject(newCfg.skills) ? deepCloneJson(newCfg.skills.names ?? null) : null;
      newCfg.skills = { names: [...opEntry.names] };
      if (!strictEqual(oldVal, opEntry.names)) {
        diffLines.push({
          file: 'coding-agent-config.json',
          path: 'skills.names',
          op: 'set',
          oldValue: oldVal,
          newValue: [...opEntry.names],
          accessImpact: false,
        });
      }
    } else if (opEntry.op === 'set_smart_defaults') {
      const oldVal = deepCloneJson(newCfg.smart_defaults ?? null);
      const nextVal = { budget_id: opEntry.budget_id, tiers: deepCloneJson(opEntry.tiers) };
      newCfg.smart_defaults = nextVal;
      if (!strictEqual(oldVal, nextVal)) {
        diffLines.push({
          file: 'coding-agent-config.json',
          path: 'smart_defaults',
          op: 'set',
          oldValue: oldVal,
          newValue: deepCloneJson(nextVal),
          accessImpact: false,
        });
      }
    } else if (opEntry.op === 'clear_smart_defaults') {
      if (!('smart_defaults' in newCfg)) {
        throw new InputEditError('smart_defaults is not present in coding-agent-config.json');
      }
      const oldVal = deepCloneJson(newCfg.smart_defaults);
      delete newCfg.smart_defaults;
      diffLines.push({
        file: 'coding-agent-config.json',
        path: 'smart_defaults',
        op: 'delete',
        oldValue: oldVal,
        newValue: null,
        accessImpact: false,
      });
    }
  }

  validateResultingCodingAgentConfig(newCfg, catalog, grantedServices, oldCfg, undefined, pilotServices);

  if (strictEqual(oldCfg, newCfg) || diffLines.length === 0) {
    throw new InputEditError(
      'nothing to draft: coding-agent-config.json already matches the requested changes',
      400,
      'Adjust the requested configuration so at least one setting changes.'
    );
  }

  return {
    ops,
    editsJson,
    diffLines,
    touchesAccess: false,
    newCodingAgentConfigDoc: newCfg,
  };
}

// ---- offer_system_ai_model validation, application & diff (matching draft_change.py) ----

function hasOfferModelPathMeta(value: string): boolean {
  return value === '.' || value === '..' || value.includes('..') || value.includes('/') || value.includes('\\');
}

export function validateOfferSystemAiModelPayload(raw: unknown): {
  payload: OfferSystemAiModelPayload;
  editsJson: string;
} {
  if (!isPlainObject(raw)) {
    throw new InputEditError('edits_json for offer_system_ai_model must be a JSON object');
  }
  const presentKeys = Object.keys(raw).filter((k) => raw[k] !== undefined);
  const allowed = new Set(['agent', 'model', 'acknowledged_risks']);
  const extra = presentKeys.filter((k) => !allowed.has(k)).sort();
  if (extra.length > 0) {
    throw new InputEditError(`edits_json for offer_system_ai_model has unknown keys: ${extra.join(', ')}`);
  }
  for (const req of ['agent', 'model', 'acknowledged_risks']) {
    if (!presentKeys.includes(req)) {
      throw new InputEditError(`edits_json for offer_system_ai_model is missing required key ${JSON.stringify(req)}`);
    }
  }

  if (raw.acknowledged_risks !== true) {
    throw new InputEditError(
      'offer_system_ai_model requires acknowledged_risks === true (strict boolean true; default is no)'
    );
  }

  const agent = raw.agent;
  if (
    typeof agent !== 'string' ||
    hasControlChars(agent) ||
    !AGENT_NAME_RE.test(agent) ||
    !ALLOWED_CODING_AGENTS.has(agent)
  ) {
    throw new InputEditError(
      `invalid agent ${JSON.stringify(agent)}: expected one of ${[...ALLOWED_CODING_AGENTS].sort().join(', ')}`
    );
  }

  const model = raw.model;
  if (typeof model !== 'string') {
    throw new InputEditError(`invalid model: expected string, got ${typeTag(model)}`);
  }
  const badChar = findForbiddenUnicodeChar(model);
  if (badChar) {
    throw new InputEditError(
      `invalid model ${JSON.stringify(model)}: contains forbidden control or invisible character (${badChar})`
    );
  }
  if (hasOfferModelPathMeta(model)) {
    throw new InputEditError(
      `invalid model ${JSON.stringify(model)}: path metacharacters ('.', '..', '/', '\\') are forbidden`
    );
  }
  checkNotCapAssistant(model, 'edits_json.model');
  if (!OFFER_SYSTEM_AI_MODEL_RE.test(model)) {
    throw new InputEditError(`invalid model ${JSON.stringify(model)}: expected ${OFFER_SYSTEM_AI_MODEL_RE.source}`);
  }

  const payload: OfferSystemAiModelPayload = {
    agent,
    model,
    acknowledged_risks: true,
  };
  const editsJson = JSON.stringify(payload);
  checkEditsJsonSize(editsJson);
  return { payload, editsJson };
}

export function parseOfferSystemAiModelJson(editsJson: string): {
  payload: OfferSystemAiModelPayload;
  editsJson: string;
} {
  checkEditsJsonSize(editsJson);
  const parsed = parseJsonStrict(editsJson, 'edits_json');
  return validateOfferSystemAiModelPayload(parsed);
}

export function applyOfferSystemAiModelAndDiff(
  snapshot: Pick<InstalledInputsSnapshot, 'kitDoc' | 'codingAgentConfigDoc'>,
  rawPayload: unknown
): EvaluatedOfferSystemAiModel {
  const { payload, editsJson } = validateOfferSystemAiModelPayload(rawPayload);

  if (!snapshot.codingAgentConfigDoc) {
    throw new InputEditError('installed inputs missing coding-agent-config.json', 409);
  }
  const catalog = snapshot.kitDoc.catalog;
  if (typeof catalog !== 'string' || !catalog.trim()) {
    throw new InputEditError('installed kit.yaml is missing a valid catalog', 409);
  }
  const tf = isPlainObject(snapshot.kitDoc.terraform) ? snapshot.kitDoc.terraform : {};
  const extraServices = Array.isArray(tf.extra_model_services)
    ? tf.extra_model_services.filter((x): x is string => typeof x === 'string')
    : [];
  const grantedServices = new Set([...KIT_DEFAULT_MODEL_SERVICES, ...extraServices]);

  const oldCfg = snapshot.codingAgentConfigDoc;
  const newCfg = deepCloneJson(oldCfg);

  const idx = findEnabledAgentIdx(newCfg, payload.agent);
  if (idx === null) {
    throw new InputEditError(`agent ${JSON.stringify(payload.agent)} is not enabled in coding-agent-config.json`);
  }

  const agentEntry = (newCfg.enabled_agents as Record<string, unknown>[])[idx];
  if (agentEntry.config !== undefined && !isPlainObject(agentEntry.config)) {
    throw new InputEditError(`enabled_agents[${payload.agent}].config must be a JSON object`, 409);
  }
  const agentCfg: Record<string, unknown> = isPlainObject(agentEntry.config) ? agentEntry.config : {};
  agentEntry.config = agentCfg;

  if (agentCfg.models !== undefined && !isPlainObject(agentCfg.models)) {
    throw new InputEditError(`enabled_agents[${payload.agent}].config.models must be a JSON object`, 409);
  }
  const modelsObj: Record<string, unknown> = isPlainObject(agentCfg.models) ? agentCfg.models : {};
  agentCfg.models = modelsObj;

  const oldModelServices = Array.isArray(modelsObj.model_services) ? deepCloneJson(modelsObj.model_services) : null;
  const existingServices =
    modelsObj.model_services === undefined
      ? []
      : checkStrList(modelsObj.model_services, `enabled_agents[${payload.agent}].config.models.model_services`);

  const newModelServices = existingServices.includes(payload.model)
    ? [...existingServices]
    : [...existingServices, payload.model];
  if (newModelServices.length > MAX_EDITS_OPS) {
    throw new InputEditError(
      `enabled_agents[${payload.agent}].config.models.model_services has ${newModelServices.length} entries; max is ${MAX_EDITS_OPS}`
    );
  }
  modelsObj.model_services = newModelServices;

  const extraAllowedSystemAiSlots = new Set<string>([`agent:${payload.agent}:model_services|${payload.model}`]);
  validateResultingCodingAgentConfig(newCfg, catalog, grantedServices, oldCfg, extraAllowedSystemAiSlots);

  const diffLines: InputEditDiffLine[] = [];
  if (!strictEqual(oldModelServices, newModelServices)) {
    diffLines.push({
      file: 'coding-agent-config.json',
      path: `enabled_agents[${payload.agent}].config.models.model_services`,
      op: 'add_unique',
      oldValue: oldModelServices,
      newValue: [...newModelServices],
      accessImpact: false,
    });
  }

  if (strictEqual(oldCfg, newCfg) || diffLines.length === 0) {
    throw new InputEditError(
      'nothing to draft: coding-agent-config.json already offers the requested system.ai model',
      400,
      'Choose a different system.ai model before drafting.'
    );
  }

  return {
    payload,
    editsJson,
    diffLines,
    touchesAccess: false,
    newCodingAgentConfigDoc: newCfg,
  };
}

// ---- Plain-YAML, edit_prices & edit_eval_suite (I-6/I-7) ----

const PLAIN_YAML_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const YAML_UNSAFE_KEY_RE = /^(y|n|yes|no|on|off|true|false|null|~)$/i;

function assertNoForbiddenUnicode(value: string, label: string, allowNewline = false): void {
  const bad = findForbiddenUnicodeChar(value, allowNewline);
  if (bad) {
    throw new InputEditError(`${label} contains forbidden control or invisible Unicode character ${bad}`);
  }
}

export function checkPlainYamlProblems(text: string): string[] {
  const problems: string[] = [];
  const bad = findForbiddenUnicodeChar(text, true);
  if (bad) {
    problems.push(`forbidden control or invisible Unicode character ${bad}`);
  }
  const lines = text.split('\n');
  for (let idx = 0; idx < lines.length; idx++) {
    const trimmed = lines[idx].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^%(?:YAML|TAG)\b/.test(trimmed)) {
      problems.push(`line ${idx + 1}: YAML directive is disallowed`);
    }
    if (trimmed === '---' || trimmed === '...') {
      problems.push(`line ${idx + 1}: YAML document marker is disallowed`);
    }
    if (/(?:^|\s)[&*!][^\s,[\]{}]*/.test(trimmed)) {
      problems.push(`line ${idx + 1}: YAML anchor, alias, or tag is disallowed`);
    }
  }
  return problems;
}

function renderYamlScalar(value: string | number | boolean): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (!Number.isFinite(value))
    throw new InputEditError(`non-finite number ${String(value)} cannot be rendered as YAML`);
  return String(value);
}

function renderYamlKey(key: string): string {
  if (PLAIN_YAML_KEY_RE.test(key) && !YAML_UNSAFE_KEY_RE.test(key)) {
    return key;
  }
  return JSON.stringify(key);
}

function renderYamlValue(value: unknown, indent: number): string[] {
  const pad = ' '.repeat(indent);
  if (value === null || value === undefined) {
    return [`${pad}null`];
  }
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return [`${pad}${renderYamlScalar(value)}`];
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${pad}[]`];
    const lines: string[] = [];
    for (const item of value) {
      if (isPlainObject(item)) {
        const entries = Object.entries(item);
        if (entries.length === 0) {
          lines.push(`${pad}- {}`);
        } else {
          const [firstK, firstV] = entries[0];
          if (typeof firstV === 'string' || typeof firstV === 'number' || typeof firstV === 'boolean') {
            lines.push(`${pad}- ${renderYamlKey(firstK)}: ${renderYamlScalar(firstV)}`);
          } else {
            lines.push(`${pad}- ${renderYamlKey(firstK)}:`);
            lines.push(...renderYamlValue(firstV, indent + 4));
          }
          for (const [k, v] of entries.slice(1)) {
            if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
              lines.push(`${pad}  ${renderYamlKey(k)}: ${renderYamlScalar(v)}`);
            } else {
              lines.push(`${pad}  ${renderYamlKey(k)}:`);
              lines.push(...renderYamlValue(v, indent + 4));
            }
          }
        }
      } else if (typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean') {
        lines.push(`${pad}- ${renderYamlScalar(item)}`);
      } else {
        throw new InputEditError('unsupported nested array item in plain YAML');
      }
    }
    return lines;
  }
  if (isPlainObject(value)) {
    const entries = Object.entries(value);
    if (entries.length === 0) return [`${pad}{}`];
    const lines: string[] = [];
    for (const [k, v] of entries) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        lines.push(`${pad}${renderYamlKey(k)}: ${renderYamlScalar(v)}`);
      } else if (Array.isArray(v) && v.length === 0) {
        lines.push(`${pad}${renderYamlKey(k)}: []`);
      } else if (isPlainObject(v) && Object.keys(v).length === 0) {
        lines.push(`${pad}${renderYamlKey(k)}: {}`);
      } else {
        lines.push(`${pad}${renderYamlKey(k)}:`);
        lines.push(...renderYamlValue(v, indent + 2));
      }
    }
    return lines;
  }
  throw new InputEditError(`unsupported value type in plain YAML: ${typeof value}`);
}

export function dumpPlainYaml(doc: unknown): string {
  if (!isPlainObject(doc)) {
    throw new InputEditError('plain YAML root must be a mapping');
  }
  const entries = Object.entries(doc);
  const rendered = entries.length === 0 ? '{}\n' : `${renderYamlValue(doc, 0).join('\n')}\n`;
  const problems = checkPlainYamlProblems(rendered);
  if (problems.length > 0) {
    throw new InputEditError(`rendered YAML failed plain-YAML check: ${problems.join('; ')}`);
  }
  return rendered;
}

// ---- edit_prices validation & diff (matching draft_change.py _parse_edit_prices_payload) ----

export const PRICE_MODEL_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/;
export const MAX_PRICE_SOURCE_LEN = 512;

const PRICE_SET_ALLOWED_KEYS = new Set([
  'op',
  'model',
  'input_per_1m_usd',
  'output_per_1m_usd',
  'cache_read_per_1m_usd',
  'kind',
  'source',
]);
const PRICE_REMOVE_ALLOWED_KEYS = new Set(['op', 'model']);
const PRICE_KINDS = new Set(['list', 'fitted']);

export type PriceEditOp =
  | {
      op: 'set_price';
      model: string;
      input_per_1m_usd: number;
      output_per_1m_usd: number;
      cache_read_per_1m_usd: number;
      kind: 'list' | 'fitted';
      source: string;
    }
  | {
      op: 'remove_price';
      model: string;
    };

function assertPriceModelKey(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value) {
    throw new InputEditError(`${label} must be a non-empty string`);
  }
  assertNoForbiddenUnicode(value, label);
  if (value.includes('..') || !PRICE_MODEL_KEY_RE.test(value) || YAML_UNSAFE_KEY_RE.test(value)) {
    throw new InputEditError(`${label} ${JSON.stringify(value)} is not a valid model/service key`);
  }
  return value;
}

function assertFiniteNum(value: unknown, label: string, positive: boolean): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new InputEditError(`${label} must be a finite number`);
  }
  if (positive && value <= 0) {
    throw new InputEditError(`${label} must be a positive number (> 0)`);
  }
  if (!positive && value < 0) {
    throw new InputEditError(`${label} must be a non-negative number (>= 0)`);
  }
  return value;
}

export function parseEditPricesJson(editsJson: string): { ops: PriceEditOp[]; editsJson: string } {
  const bytes = Buffer.byteLength(editsJson, 'utf8');
  if (bytes > MAX_EDITS_BYTES) {
    throw new InputEditError(`edits_json exceeds ${MAX_EDITS_BYTES} UTF-8 bytes (${bytes})`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(editsJson) as unknown;
  } catch (e) {
    throw new InputEditError(`edits_json is not valid JSON: ${errorMessage(e)}`);
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new InputEditError('edits_json for edit_prices must be a non-empty JSON array of operations');
  }
  if (raw.length > MAX_EDITS_OPS) {
    throw new InputEditError(`edits_json exceeds ${MAX_EDITS_OPS} operations (${raw.length})`);
  }

  const ops: PriceEditOp[] = [];
  for (let idx = 0; idx < raw.length; idx++) {
    const where = `edits[${idx}]`;
    const item: unknown = raw[idx];
    if (!isPlainObject(item)) {
      throw new InputEditError(`${where} must be a JSON object`);
    }
    if (item.op === 'set_price') {
      const unknown = Object.keys(item).filter((k) => !PRICE_SET_ALLOWED_KEYS.has(k));
      if (unknown.length > 0) {
        throw new InputEditError(`${where} has unknown keys: ${unknown.sort().join(', ')}`);
      }
      const model = assertPriceModelKey(item.model, `${where}.model`);
      const inp = assertFiniteNum(item.input_per_1m_usd, `${where}.input_per_1m_usd`, true);
      const out = assertFiniteNum(item.output_per_1m_usd, `${where}.output_per_1m_usd`, true);
      const cacheRead =
        item.cache_read_per_1m_usd === undefined || item.cache_read_per_1m_usd === null
          ? 0
          : assertFiniteNum(item.cache_read_per_1m_usd, `${where}.cache_read_per_1m_usd`, false);
      const rawKind = item.kind;
      if (typeof rawKind !== 'string' || !PRICE_KINDS.has(rawKind)) {
        throw new InputEditError(`${where}.kind is required and must be 'list' or 'fitted'`);
      }
      const source = item.source;
      if (typeof source !== 'string' || !source.trim()) {
        throw new InputEditError(`${where}.source must be a non-empty string`);
      }
      assertNoForbiddenUnicode(source, `${where}.source`);
      if (source.length > MAX_PRICE_SOURCE_LEN) {
        throw new InputEditError(`${where}.source exceeds ${MAX_PRICE_SOURCE_LEN} characters`);
      }
      ops.push({
        op: 'set_price',
        model,
        input_per_1m_usd: inp,
        output_per_1m_usd: out,
        cache_read_per_1m_usd: cacheRead,
        kind: rawKind as 'list' | 'fitted',
        source: source.trim(),
      });
    } else if (item.op === 'remove_price') {
      const unknown = Object.keys(item).filter((k) => !PRICE_REMOVE_ALLOWED_KEYS.has(k));
      if (unknown.length > 0) {
        throw new InputEditError(`${where} has unknown keys: ${unknown.sort().join(', ')}`);
      }
      const model = assertPriceModelKey(item.model, `${where}.model`);
      ops.push({ op: 'remove_price', model });
    } else {
      throw new InputEditError(`${where}.op must be 'set_price' or 'remove_price'`);
    }
  }

  const canonical = JSON.stringify(ops);
  if (Buffer.byteLength(canonical, 'utf8') > MAX_EDITS_BYTES) {
    throw new InputEditError(`canonical edits_json exceeds ${MAX_EDITS_BYTES} UTF-8 bytes`);
  }
  return { ops, editsJson: canonical };
}

export function applyEditPricesAndDiff(opts: {
  target: string;
  currentPrices: Record<string, PriceEntry>;
  ops: PriceEditOp[];
  editsJson: string;
}): {
  diffLines: InputEditDiffLine[];
  touchesAccess: false;
  editsJson: string;
  newPrices: Record<string, PriceEntry>;
  renderedYaml: string;
} {
  const file = `evals/harbor/envs/${opts.target}/prices.yaml`;
  const nextPrices: Record<string, PriceEntry> = { ...opts.currentPrices };
  const touchedModels = new Set<string>();

  for (const op of opts.ops) {
    touchedModels.add(op.model);
    if (op.op === 'set_price') {
      nextPrices[op.model] = {
        input: op.input_per_1m_usd,
        cache_read: op.cache_read_per_1m_usd,
        output: op.output_per_1m_usd,
        kind: op.kind,
        source: op.source,
      };
    } else {
      if (!Object.prototype.hasOwnProperty.call(nextPrices, op.model)) {
        throw new InputEditError(
          `cannot remove_price: ${JSON.stringify(op.model)} is not in prices.yaml`,
          400,
          'Check current prices with read_eval_prices before removing a model entry.'
        );
      }
      delete nextPrices[op.model];
    }
  }

  const sortedDoc: Record<string, Record<string, unknown>> = {};
  for (const model of Object.keys(nextPrices).sort()) {
    const p = nextPrices[model];
    if (!isPlainObject(p)) {
      throw new InputEditError(`prices.yaml entry ${JSON.stringify(model)} must be a mapping`);
    }
    if (p.kind !== 'list' && p.kind !== 'fitted') {
      throw new InputEditError(
        `prices.yaml entry ${JSON.stringify(model)} has missing or invalid kind; expected 'list' or 'fitted'`
      );
    }
    if (typeof p.source !== 'string' || !p.source.trim()) {
      throw new InputEditError(`prices.yaml entry ${JSON.stringify(model)} has missing or empty source`);
    }
    sortedDoc[model] = {
      input: assertFiniteNum(p.input, `prices.yaml[${JSON.stringify(model)}].input`, true),
      cache_read: assertFiniteNum(p.cache_read, `prices.yaml[${JSON.stringify(model)}].cache_read`, false),
      output: assertFiniteNum(p.output, `prices.yaml[${JSON.stringify(model)}].output`, true),
      kind: p.kind,
      source: p.source,
    };
  }
  const renderedYaml = dumpPlainYaml(sortedDoc);

  const diffLines: InputEditDiffLine[] = [];
  for (const model of [...touchedModels].sort()) {
    const oldVal = opts.currentPrices[model] ?? null;
    const newVal = nextPrices[model] ?? null;
    if (!strictEqual(oldVal, newVal)) {
      diffLines.push({
        file,
        path: model,
        op: newVal === null ? 'delete' : 'set',
        oldValue: oldVal,
        newValue: newVal,
        accessImpact: false,
      });
    }
  }
  if (diffLines.length === 0) {
    throw new InputEditError(
      'nothing to draft: prices.yaml already matches the requested prices',
      400,
      'Provide a different price or model before drafting.'
    );
  }

  return {
    diffLines,
    touchesAccess: false,
    editsJson: opts.editsJson,
    newPrices: nextPrices,
    renderedYaml,
  };
}

// ---- edit_eval_suite validation & diff (matching draft_change.py _parse_edit_eval_suite_payload) ----

export const SUITE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const EVAL_HUB_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const EVAL_REGISTRY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const EVAL_TASK_ROOTS = ['evals/harbor/tasks/', 'evals/kit-tests/tasks/'] as const;
export const EVAL_CODE_DIR = 'evals/harbor';
export const MAX_SUITE_TASKS = 200;
export const MAX_SUITE_DATASETS = 50;
export const MIN_PROFILE_MARGIN = 0.001;

const EDIT_EVAL_SUITE_ALLOWED_KEYS = new Set(['suite_name', 'suite', 'profile']);
const EVAL_SUITE_KEYS = new Set(['tasks', 'datasets', 'environment']);
const EVAL_TASK_KEYS = new Set(['path', 'name']);
const EVAL_DATASET_KEYS = new Set(['name', 'version', 'task_names']);
const EVAL_ENVIRONMENT_KEYS = new Set(['force_build']);
export const EVAL_PROFILE_KEYS = new Set([
  'work_types',
  'anchors',
  'canaries',
  'max_context_increase',
  'max_initial_context_increase',
  'margin',
  'margin_rationale',
  'target_gain',
  'power',
  'pre_registration_digest',
  'suite_role',
  'sample_manifest',
  'plan_record',
  'kind',
  'mcp_read_only_tools',
]);
export const EVAL_SUITE_ROLES = new Set(['value', 'guard', 'diagnostic', 'targeted'] as const);
const EVAL_WORK_TYPE_KEYS = new Set(['weight', 'tasks']);
const EVAL_PROFILE_KINDS = new Set(['capability', 'regression']);
const PROFILE_SHA256_RE = /^[0-9a-f]{64}$/;
// Matches `cap_harbor.mcp_extract.parse_read_only_tools`: `<service-slug>.<tool>` split on the LAST `.`.
const MCP_SERVICE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MCP_TOOL_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

export type EvalSuiteRole = 'value' | 'guard' | 'diagnostic' | 'targeted';

export interface EditEvalSuiteTask {
  path?: string;
  name?: string;
}

export interface EditEvalSuiteDataset {
  name: string;
  version?: string;
  task_names?: string[];
}

export interface EditEvalSuiteSpec {
  tasks?: EditEvalSuiteTask[];
  datasets?: EditEvalSuiteDataset[];
  environment?: { force_build: boolean };
}

export interface EditEvalProfileSpec {
  work_types?: Record<string, { weight: number; tasks: string[] }>;
  anchors?: string[];
  canaries?: string[];
  max_context_increase?: number;
  max_initial_context_increase?: number;
  margin?: number;
  margin_rationale?: string;
  target_gain?: number;
  power?: number;
  pre_registration_digest?: string;
  suite_role?: EvalSuiteRole;
  sample_manifest?: Record<string, unknown>;
  plan_record?: Record<string, unknown>;
  kind?: 'capability' | 'regression';
  mcp_read_only_tools?: string[];
}

export interface EditEvalSuitePayload {
  suite_name: string;
  suite: EditEvalSuiteSpec | null;
  profile: EditEvalProfileSpec | null;
}

function assertPlainManifestTree(value: unknown, label: string, depth = 0): void {
  if (depth > 8) {
    throw new InputEditError(`${label} exceeds maximum nesting depth (8)`);
  }
  if (typeof value === 'string') {
    assertNoForbiddenUnicode(value, label);
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new InputEditError(`${label} must be a finite number`);
    }
    return;
  }
  if (typeof value === 'boolean' || value === null) return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertPlainManifestTree(value[i], `${label}[${i}]`, depth + 1);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      assertNoForbiddenUnicode(k, `${label}.${k}`);
      if (YAML_UNSAFE_KEY_RE.test(k)) {
        throw new InputEditError(`${label} key ${JSON.stringify(k)} is a reserved YAML keyword`);
      }
      assertPlainManifestTree(v, `${label}.${k}`, depth + 1);
    }
    return;
  }
  throw new InputEditError(`${label} contains an unsupported value type`);
}

function assertSafeText(value: unknown, label: string, maxLen = 256): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new InputEditError(`${label} must be a non-empty string`);
  }
  assertNoForbiddenUnicode(value, label);
  if (value.length > maxLen) {
    throw new InputEditError(`${label} exceeds ${maxLen} characters`);
  }
  return value;
}

export function checkSuiteTaskPath(raw: unknown, label: string): string {
  if (typeof raw !== 'string' || !raw) {
    throw new InputEditError(`${label} must be a non-empty string`);
  }
  assertNoForbiddenUnicode(raw, label);
  if (raw.includes(':') || raw.startsWith('/') || raw.includes('\\')) {
    throw new InputEditError(`${label} ${JSON.stringify(raw)} must be a relative path from ${EVAL_CODE_DIR}`);
  }
  const resolved = posixPath.normalize(posixPath.join(EVAL_CODE_DIR, raw));
  const plain = posixPath.relative(EVAL_CODE_DIR, resolved);
  if (raw !== plain) {
    throw new InputEditError(
      `${label} ${JSON.stringify(raw)} must be written as shortest relative path ${JSON.stringify(plain)}`
    );
  }
  if (!EVAL_TASK_ROOTS.some((root) => resolved.startsWith(root))) {
    throw new InputEditError(`${label} ${JSON.stringify(raw)} resolves outside allowed task folders`);
  }
  return raw;
}

export function parseEditEvalSuiteJson(editsJson: string): { payload: EditEvalSuitePayload; editsJson: string } {
  const bytes = Buffer.byteLength(editsJson, 'utf8');
  if (bytes > MAX_EDITS_BYTES) {
    throw new InputEditError(`edits_json exceeds ${MAX_EDITS_BYTES} UTF-8 bytes (${bytes})`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(editsJson) as unknown;
  } catch (e) {
    throw new InputEditError(`edits_json is not valid JSON: ${errorMessage(e)}`);
  }
  if (!isPlainObject(raw)) {
    throw new InputEditError('edits_json for edit_eval_suite must be a JSON object');
  }
  const unknown = Object.keys(raw).filter((k) => !EDIT_EVAL_SUITE_ALLOWED_KEYS.has(k));
  if (unknown.length > 0) {
    throw new InputEditError(`edits_json for edit_eval_suite has unknown keys: ${unknown.sort().join(', ')}`);
  }

  const suiteName = raw.suite_name;
  if (typeof suiteName !== 'string' || !SUITE_NAME_RE.test(suiteName)) {
    throw new InputEditError('suite_name must match ^[a-z0-9][a-z0-9_-]{0,63}$');
  }
  assertNoForbiddenUnicode(suiteName, 'suite_name');

  const suiteRaw = raw.suite ?? null;
  const profileRaw = raw.profile ?? null;
  if (suiteRaw === null && profileRaw === null) {
    throw new InputEditError("edit_eval_suite requires at least one of 'suite' or 'profile'");
  }

  let cleanSuite: EditEvalSuiteSpec | null = null;
  if (suiteRaw !== null) {
    if (!isPlainObject(suiteRaw)) {
      throw new InputEditError('suite must be a JSON object');
    }
    const badSuiteKeys = Object.keys(suiteRaw).filter((k) => !EVAL_SUITE_KEYS.has(k));
    if (badSuiteKeys.length > 0) {
      throw new InputEditError(`suite has disallowed keys: ${badSuiteKeys.sort().join(', ')}`);
    }
    cleanSuite = {};
    if (suiteRaw.tasks !== undefined && suiteRaw.tasks !== null) {
      if (!Array.isArray(suiteRaw.tasks)) {
        throw new InputEditError('suite.tasks must be a list');
      }
      if (suiteRaw.tasks.length > MAX_SUITE_TASKS) {
        throw new InputEditError(`suite.tasks exceeds ${MAX_SUITE_TASKS} entries`);
      }
      const cleanTasks: EditEvalSuiteTask[] = [];
      for (let i = 0; i < suiteRaw.tasks.length; i++) {
        const where = `suite.tasks[${i}]`;
        const t: unknown = suiteRaw.tasks[i];
        if (!isPlainObject(t)) {
          throw new InputEditError(`${where} must be an object`);
        }
        const keys = Object.keys(t);
        if (keys.some((k) => !EVAL_TASK_KEYS.has(k)) || keys.length !== 1) {
          throw new InputEditError(`${where} must have exactly one of 'path' or 'name' and no other keys`);
        }
        if (Object.prototype.hasOwnProperty.call(t, 'name')) {
          const name = assertSafeText(t.name, `${where}.name`);
          if (name.includes('..') || !EVAL_HUB_NAME_RE.test(name)) {
            throw new InputEditError(`${where}.name ${JSON.stringify(name)} must match <org>/<name>`);
          }
          cleanTasks.push({ name });
        } else {
          cleanTasks.push({ path: checkSuiteTaskPath(t.path, `${where}.path`) });
        }
      }
      cleanSuite.tasks = cleanTasks;
    }

    if (suiteRaw.datasets !== undefined && suiteRaw.datasets !== null) {
      if (!Array.isArray(suiteRaw.datasets)) {
        throw new InputEditError('suite.datasets must be a list');
      }
      if (suiteRaw.datasets.length > MAX_SUITE_DATASETS) {
        throw new InputEditError(`suite.datasets exceeds ${MAX_SUITE_DATASETS} entries`);
      }
      const cleanDatasets: EditEvalSuiteDataset[] = [];
      for (let i = 0; i < suiteRaw.datasets.length; i++) {
        const where = `suite.datasets[${i}]`;
        const d: unknown = suiteRaw.datasets[i];
        if (!isPlainObject(d) || Object.keys(d).some((k) => !EVAL_DATASET_KEYS.has(k))) {
          throw new InputEditError(`${where} has unknown keys (allowed: name, version, task_names)`);
        }
        const dsName = assertSafeText(d.name, `${where}.name`);
        if (dsName.includes('..') || (!EVAL_REGISTRY_NAME_RE.test(dsName) && !EVAL_HUB_NAME_RE.test(dsName))) {
          throw new InputEditError(`${where}.name ${JSON.stringify(dsName)} is not a valid dataset name`);
        }
        const entry: EditEvalSuiteDataset = { name: dsName };
        if (d.version !== undefined && d.version !== null) {
          entry.version = assertSafeText(d.version, `${where}.version`, 64);
        }
        if (d.task_names !== undefined && d.task_names !== null) {
          if (!Array.isArray(d.task_names) || d.task_names.length === 0) {
            throw new InputEditError(`${where}.task_names must be a non-empty list of strings`);
          }
          entry.task_names = d.task_names.map((n, j) => assertSafeText(n, `${where}.task_names[${j}]`));
        }
        cleanDatasets.push(entry);
      }
      cleanSuite.datasets = cleanDatasets;
    }

    if (
      (!cleanSuite.tasks || cleanSuite.tasks.length === 0) &&
      (!cleanSuite.datasets || cleanSuite.datasets.length === 0)
    ) {
      throw new InputEditError('suite must include at least one task or dataset');
    }

    if (suiteRaw.environment !== undefined && suiteRaw.environment !== null) {
      const envCfg = suiteRaw.environment;
      if (!isPlainObject(envCfg) || Object.keys(envCfg).some((k) => !EVAL_ENVIRONMENT_KEYS.has(k))) {
        throw new InputEditError("suite.environment may only contain 'force_build'");
      }
      const fb = envCfg.force_build ?? false;
      if (typeof fb !== 'boolean') {
        throw new InputEditError('suite.environment.force_build must be a boolean');
      }
      cleanSuite.environment = { force_build: fb };
    }
  }

  let cleanProfile: EditEvalProfileSpec | null = null;
  if (profileRaw !== null) {
    if (!isPlainObject(profileRaw)) {
      throw new InputEditError('profile must be a JSON object');
    }
    const badProfileKeys = Object.keys(profileRaw).filter((k) => !EVAL_PROFILE_KEYS.has(k));
    if (badProfileKeys.length > 0) {
      throw new InputEditError(`profile has disallowed keys: ${badProfileKeys.sort().join(', ')}`);
    }
    cleanProfile = {};
    if (profileRaw.work_types !== undefined && profileRaw.work_types !== null) {
      if (!isPlainObject(profileRaw.work_types)) {
        throw new InputEditError('profile.work_types must be a JSON object');
      }
      const cleanWt: Record<string, { weight: number; tasks: string[] }> = {};
      for (const [wtName, wtSpec] of Object.entries(profileRaw.work_types)) {
        if (!wtName.trim()) {
          throw new InputEditError('profile.work_types keys must be non-empty strings');
        }
        assertNoForbiddenUnicode(wtName, `profile.work_types[${JSON.stringify(wtName)}]`);
        if (wtName === 'unassigned') {
          throw new InputEditError("'unassigned' is reserved by the gate; pick another work_type name");
        }
        if (YAML_UNSAFE_KEY_RE.test(wtName)) {
          throw new InputEditError(`work_type name ${JSON.stringify(wtName)} is a reserved YAML keyword`);
        }
        if (!isPlainObject(wtSpec) || Object.keys(wtSpec).some((k) => !EVAL_WORK_TYPE_KEYS.has(k))) {
          throw new InputEditError(`profile.work_types.${wtName} may only contain 'weight' and 'tasks'`);
        }
        const weight =
          wtSpec.weight === undefined || wtSpec.weight === null
            ? 1
            : assertFiniteNum(wtSpec.weight, `profile.work_types.${wtName}.weight`, true);
        const rawTasks = wtSpec.tasks ?? [];
        if (!Array.isArray(rawTasks)) {
          throw new InputEditError(`profile.work_types.${wtName}.tasks must be a list of strings`);
        }
        cleanWt[wtName] = {
          weight,
          tasks: rawTasks.map((p, j) => assertSafeText(p, `profile.work_types.${wtName}.tasks[${j}]`)),
        };
      }
      cleanProfile.work_types = cleanWt;
    }

    for (const listKey of ['anchors', 'canaries'] as const) {
      const items = profileRaw[listKey];
      if (items !== undefined && items !== null) {
        if (!Array.isArray(items)) {
          throw new InputEditError(`profile.${listKey} must be a list of strings`);
        }
        cleanProfile[listKey] = items.map((p, j) => assertSafeText(p, `profile.${listKey}[${j}]`));
      }
    }
    if (cleanProfile.anchors === undefined) {
      cleanProfile.anchors = [];
    }

    for (const numKey of ['max_context_increase', 'max_initial_context_increase'] as const) {
      const val = profileRaw[numKey];
      if (val !== undefined && val !== null) {
        cleanProfile[numKey] = assertFiniteNum(val, `profile.${numKey}`, false);
      }
    }

    if (profileRaw.margin !== undefined && profileRaw.margin !== null) {
      const m = assertFiniteNum(profileRaw.margin, 'profile.margin', true);
      if (!(m >= MIN_PROFILE_MARGIN && m < 1)) {
        throw new InputEditError('profile.margin must be between 0.001 (inclusive) and 1 (exclusive)');
      }
      cleanProfile.margin = m;
    }

    if (profileRaw.margin_rationale !== undefined && profileRaw.margin_rationale !== null) {
      cleanProfile.margin_rationale = assertSafeText(
        profileRaw.margin_rationale,
        'profile.margin_rationale',
        300
      ).trim();
    }

    for (const unitKey of ['target_gain', 'power'] as const) {
      const val = profileRaw[unitKey];
      if (val !== undefined && val !== null) {
        const v = assertFiniteNum(val, `profile.${unitKey}`, true);
        if (!(v > 0 && v < 1)) {
          throw new InputEditError(`profile.${unitKey} must be between 0 (exclusive) and 1 (exclusive)`);
        }
        cleanProfile[unitKey] = v;
      }
    }

    if (profileRaw.pre_registration_digest !== undefined && profileRaw.pre_registration_digest !== null) {
      const prd = profileRaw.pre_registration_digest;
      if (typeof prd !== 'string' || !PROFILE_SHA256_RE.test(prd)) {
        throw new InputEditError('profile.pre_registration_digest must be a 64-character lowercase hex SHA-256');
      }
      cleanProfile.pre_registration_digest = prd;
    }

    if (profileRaw.suite_role !== undefined && profileRaw.suite_role !== null) {
      const sr = profileRaw.suite_role;
      if (typeof sr !== 'string' || !EVAL_SUITE_ROLES.has(sr as EvalSuiteRole)) {
        throw new InputEditError('profile.suite_role must be value, guard, diagnostic, or targeted');
      }
      cleanProfile.suite_role = sr as EvalSuiteRole;
    }

    if (profileRaw.sample_manifest !== undefined && profileRaw.sample_manifest !== null) {
      const sm = profileRaw.sample_manifest;
      if (!isPlainObject(sm)) {
        throw new InputEditError('profile.sample_manifest must be a mapping');
      }
      assertPlainManifestTree(sm, 'profile.sample_manifest');
      cleanProfile.sample_manifest = sm;
    }

    // WP0.6: the plan record is copied as-is (the gate and value adopt verify its hashes); dropping it here would silently lose the pin.
    if (profileRaw.plan_record !== undefined && profileRaw.plan_record !== null) {
      const pr = profileRaw.plan_record;
      if (!isPlainObject(pr)) {
        throw new InputEditError('profile.plan_record must be a mapping');
      }
      assertPlainManifestTree(pr, 'profile.plan_record');
      cleanProfile.plan_record = pr;
    }

    if ('kind' in profileRaw && profileRaw.kind !== undefined) {
      const k = profileRaw.kind;
      if (typeof k !== 'string' || !EVAL_PROFILE_KINDS.has(k)) {
        throw new InputEditError("profile.kind must be 'capability' or 'regression'");
      }
      cleanProfile.kind = k as 'capability' | 'regression';
    }

    if (profileRaw.mcp_read_only_tools !== undefined && profileRaw.mcp_read_only_tools !== null) {
      const rawTools = profileRaw.mcp_read_only_tools;
      if (!Array.isArray(rawTools)) {
        throw new InputEditError("profile.mcp_read_only_tools must be a list of '<service-slug>.<tool>' strings");
      }
      const cleanTools: string[] = [];
      const seenNormalized = new Set<string>();
      for (let i = 0; i < rawTools.length; i++) {
        const where = `profile.mcp_read_only_tools[${i}]`;
        const rawEntry: unknown = rawTools[i];
        if (typeof rawEntry !== 'string' || !rawEntry.trim()) {
          throw new InputEditError(`${where} must be a non-empty '<service-slug>.<tool>' string`);
        }
        assertNoForbiddenUnicode(rawEntry, where);
        if (rawEntry !== rawEntry.trim() || /\s/.test(rawEntry)) {
          throw new InputEditError(`${where} ${JSON.stringify(rawEntry)} must not contain whitespace`);
        }
        if (rawEntry.length > 256) {
          throw new InputEditError(`${where} exceeds 256 characters`);
        }
        const dot = rawEntry.lastIndexOf('.');
        if (dot <= 0 || dot === rawEntry.length - 1) {
          throw new InputEditError(`${where} ${JSON.stringify(rawEntry)} must be '<service-slug>.<tool>'`);
        }
        const srvRaw = rawEntry.slice(0, dot);
        const tool = rawEntry.slice(dot + 1);
        if (
          srvRaw.includes('..') ||
          srvRaw.endsWith('.') ||
          !MCP_SERVICE_SLUG_RE.test(srvRaw) ||
          !MCP_TOOL_NAME_RE.test(tool)
        ) {
          throw new InputEditError(
            `${where} ${JSON.stringify(rawEntry)} must be '<service-slug>.<tool>' using plain identifiers`
          );
        }
        const normalizedKey = `${srvRaw.replace(/\./g, '-')}.${tool}`;
        if (seenNormalized.has(normalizedKey)) {
          throw new InputEditError(
            `${where} ${JSON.stringify(rawEntry)} duplicates an earlier mcp_read_only_tools entry`
          );
        }
        seenNormalized.add(normalizedKey);
        cleanTools.push(rawEntry);
      }
      cleanProfile.mcp_read_only_tools = cleanTools;
    }
  }

  const payload: EditEvalSuitePayload = {
    suite_name: suiteName,
    suite: cleanSuite,
    profile: cleanProfile,
  };
  const canonical = JSON.stringify(payload);
  if (Buffer.byteLength(canonical, 'utf8') > MAX_EDITS_BYTES) {
    throw new InputEditError(`canonical edits_json exceeds ${MAX_EDITS_BYTES} UTF-8 bytes`);
  }
  return { payload, editsJson: canonical };
}

/**
 * Toggles a single local task path on/off in an installed eval suite YAML while preserving
 * every existing task entry (both `{ path }` and `{ name }` hub tasks and all their fields)
 * and every suite-level key (`datasets`, `environment`, etc.) verbatim. Fails closed if the
 * suite YAML is missing, unreadable, contains disallowed keys that `edit_eval_suite` cannot
 * preserve, or if the toggle is a no-op or would empty a suite with no datasets.
 * Always leaves `profile: null` so the companion `.profile.yaml` (`work_types`, `canaries`,
 * `anchors`, `margin`, etc.) is untouched byte-for-byte.
 */
export function buildToggledEvalSuitePayload(opts: {
  suiteName: unknown;
  taskRelPath: unknown;
  enable: unknown;
  oldSuiteYaml: string | null;
}): { payload: EditEvalSuitePayload; editsJson: string } {
  const suiteName = opts.suiteName;
  if (typeof suiteName !== 'string' || !SUITE_NAME_RE.test(suiteName)) {
    throw new InputEditError('suiteName must match ^[a-z0-9][a-z0-9_-]{0,63}$');
  }
  assertNoForbiddenUnicode(suiteName, 'suiteName');
  const taskRelPath = checkSuiteTaskPath(opts.taskRelPath, 'taskRelPath');
  if (typeof opts.enable !== 'boolean') {
    throw new InputEditError('enable must be a boolean');
  }
  if (typeof opts.oldSuiteYaml !== 'string' || !opts.oldSuiteYaml.trim()) {
    throw new InputEditError(`installed suite '${suiteName}.yaml' was not found; cannot toggle task in place`, 404);
  }

  const parsedSuite = parsePlainKitYaml(opts.oldSuiteYaml);
  const nextSuite: Record<string, unknown> = { ...parsedSuite };

  let existingTasks: unknown[] = [];
  if (parsedSuite.tasks !== undefined && parsedSuite.tasks !== null) {
    if (!Array.isArray(parsedSuite.tasks)) {
      throw new InputEditError(`installed suite '${suiteName}.yaml' has non-list tasks field`);
    }
    existingTasks = (parsedSuite.tasks as unknown[]).map((item: unknown): unknown =>
      isPlainObject(item) ? { ...item } : item
    );
  }

  const hasTask = existingTasks.some((item) => isPlainObject(item) && item.path === taskRelPath);
  if (opts.enable) {
    if (hasTask) {
      throw new InputEditError(`task '${taskRelPath}' is already enabled in suite '${suiteName}'`, 409);
    }
    nextSuite.tasks = [...existingTasks, { path: taskRelPath }];
  } else {
    if (!hasTask) {
      throw new InputEditError(`task '${taskRelPath}' is not present in suite '${suiteName}'`, 409);
    }
    const remaining = existingTasks.filter((item) => !(isPlainObject(item) && item.path === taskRelPath));
    const hasDatasets = Array.isArray(parsedSuite.datasets) && parsedSuite.datasets.length > 0;
    if (remaining.length === 0) {
      if (!hasDatasets) {
        throw new InputEditError(`cannot disable the last task in suite '${suiteName}' (no datasets configured)`, 400);
      }
      delete nextSuite.tasks;
    } else {
      nextSuite.tasks = remaining;
    }
  }

  return parseEditEvalSuiteJson(
    JSON.stringify({
      suite_name: suiteName,
      suite: nextSuite,
      profile: null,
    })
  );
}

export const GATE_WEAKENING_PREFIX = 'This weakens the gate:';
export const GATE_WEAKENING_REGRESSION_NOTE =
  "Safe and Better can't be shown; regression suites only catch Worse and Broken";

function formatGateNumber(val: number): string {
  const formatted = val.toFixed(12).replace(/\.?0+$/, '');
  return formatted || '0';
}

function parseOptionalProfileYaml(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '{}') return {};
  return parsePlainKitYaml(raw);
}

export function detectGateWeakeningWarnings(
  oldProfile: Record<string, unknown> | null,
  newProfile: EditEvalProfileSpec | null
): string[] {
  const oldDoc = oldProfile && isPlainObject(oldProfile) ? oldProfile : {};
  const oldMargin = typeof oldDoc.margin === 'number' && Number.isFinite(oldDoc.margin) ? oldDoc.margin : null;
  const newMargin =
    newProfile !== null && typeof newProfile.margin === 'number' && Number.isFinite(newProfile.margin)
      ? newProfile.margin
      : null;

  const oldKind = typeof oldDoc.kind === 'string' && oldDoc.kind.trim().length > 0 ? oldDoc.kind.trim() : 'capability';
  const newKind =
    newProfile !== null && typeof newProfile.kind === 'string' && newProfile.kind.trim().length > 0
      ? newProfile.kind.trim()
      : 'capability';

  const warnings: string[] = [];
  if (oldMargin !== null && newMargin === null) {
    warnings.push(`${GATE_WEAKENING_PREFIX} margin ${formatGateNumber(oldMargin)} → none`);
  } else if (oldMargin !== null && newMargin !== null && newMargin > oldMargin) {
    warnings.push(`${GATE_WEAKENING_PREFIX} margin ${formatGateNumber(oldMargin)} → ${formatGateNumber(newMargin)}`);
  }
  if (newKind === 'regression' && oldKind !== 'regression') {
    warnings.push(`${GATE_WEAKENING_PREFIX} kind ${oldKind} → regression — ${GATE_WEAKENING_REGRESSION_NOTE}`);
  }
  return warnings;
}

export function applyEditEvalSuiteAndDiff(opts: {
  target: string;
  oldSuiteYaml: string | null;
  oldProfileYaml: string | null;
  payload: EditEvalSuitePayload;
  editsJson: string;
}): {
  diffLines: InputEditDiffLine[];
  touchesAccess: false;
  editsJson: string;
  newSuiteYaml: string | null;
  newProfileYaml: string | null;
  gateWeakeningWarnings: string[];
} {
  const diffLines: InputEditDiffLine[] = [];
  let newSuiteYaml: string | null = null;
  let newProfileYaml: string | null = null;
  let gateWeakeningWarnings: string[] = [];

  if (opts.payload.suite !== null) {
    const suiteFile = `evals/harbor/envs/${opts.target}/suites/${opts.payload.suite_name}.yaml`;
    newSuiteYaml = dumpPlainYaml(opts.payload.suite);
    if (opts.oldSuiteYaml !== newSuiteYaml) {
      diffLines.push({
        file: suiteFile,
        path: `${opts.payload.suite_name}.yaml`,
        op: 'set',
        oldValue: opts.oldSuiteYaml,
        newValue: newSuiteYaml,
        accessImpact: false,
      });
    }
  }

  if (opts.payload.profile !== null) {
    const profileFile = `evals/harbor/envs/${opts.target}/suites/${opts.payload.suite_name}.profile.yaml`;
    const oldProfileDoc = parseOptionalProfileYaml(opts.oldProfileYaml);
    gateWeakeningWarnings = detectGateWeakeningWarnings(oldProfileDoc, opts.payload.profile);
    newProfileYaml = dumpPlainYaml(opts.payload.profile);
    if (opts.oldProfileYaml !== newProfileYaml) {
      diffLines.push({
        file: profileFile,
        path: `${opts.payload.suite_name}.profile.yaml`,
        op: 'set',
        oldValue: opts.oldProfileYaml,
        newValue: newProfileYaml,
        accessImpact: false,
      });
    }
  }

  if (diffLines.length === 0) {
    throw new InputEditError(
      'nothing to draft: suite/profile already matches the requested YAML',
      400,
      'Modify tasks, datasets, or profile settings before drafting.'
    );
  }

  return {
    diffLines,
    touchesAccess: false,
    editsJson: opts.editsJson,
    newSuiteYaml,
    newProfileYaml,
    gateWeakeningWarnings,
  };
}

// ---- draft_skill_version validation, SKILL.md byte validator, and diff (matching draft_change.py) ----

export type DraftSkillVersionPayload =
  | {
      mode: 'stage_version';
      staging_user_hash: string;
      staging_id: string;
      skill_name: string;
      version: number;
      files_manifest: Record<string, string>;
      register_in_config: boolean;
      skills_schema: string;
    }
  | {
      mode: 'set_enabled_skills';
      names: string[];
    };

export interface StagedSkillFileEntry {
  relPath: string;
  bytes: number;
  sha256: string;
  content: string;
}

export interface EvaluatedDraftSkillVersion {
  payload: DraftSkillVersionPayload;
  editsJson: string;
  diffLines: InputEditDiffLine[];
  overlayFiles: SkillOverlayFilePreview[];
  totalOverlayBytes: number;
  targetPath: string | null;
  skillFqn: string | null;
  skillsConfigChanged: boolean;
  touchesAccess: boolean;
  newCodingAgentConfigDoc: Record<string, unknown>;
}

const FATAL_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Validates `text` as strict UTF-8 text without lone UTF-16 surrogates and enforces the
 * two-tier skill-text invisible-character rule (must stay in sync with `evals/harbor/cap_harbor/draft_change.py`):
 * - REFUSE (naming exact `U+XXXX` and 1-based line number):
 *   - Unicode Tag characters (`U+E0000`–`U+E007F`)
 *   - Bidi embedding, override, and isolate controls (`U+202A`–`U+202E`, `U+2066`–`U+2069`)
 *   - Private-Use (`Co`) across ALL planes (BMP `U+E000`–`U+F8FF`, Plane 15 `U+F0000`–`U+FFFFD`, Plane 16 `U+100000`–`U+10FFFD`)
 *   - C0 (`U+0000`–`U+001F`, except `\t`/`\n` when `!singleLine`), DEL (`U+007F`), C1 (`U+0080`–`U+009F`, incl. NEL `U+0085`),
 *     `U+2028`, `U+2029`, and BOM (`U+FEFF`).
 * - ALLOW: Other `Cf` characters (`ZWJ U+200D`, `ZWNJ U+200C`, `LRM U+200E`, `RLM U+200F`, `ZWSP U+200B`,
 *   word joiner `U+2060`, soft hyphen `U+00AD`) needed for Persian/Hindi/Malayalam words & compound emoji.
 */
function isVariationSelectorCodePoint(cp: number): boolean {
  return (
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef) ||
    (cp >= 0x180b && cp <= 0x180d) ||
    cp === 0x180f
  );
}

export function findForbiddenSkillChar(text: string, singleLine = false): { codePoint: string; line: number } | null {
  let line = 1;
  let consecutiveVs = 0;
  let lineVsCount = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    let cp = code;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (cp === 0x0a) {
      if (singleLine) {
        return { codePoint: 'U+000A', line };
      }
      line += 1;
      consecutiveVs = 0;
      lineVsCount = 0;
      continue;
    }
    if (cp === 0x09 && !singleLine) {
      consecutiveVs = 0;
      continue;
    }
    if (
      cp <= 0x001f ||
      cp === 0x007f ||
      (cp >= 0x0080 && cp <= 0x009f) ||
      cp === 0x2028 ||
      cp === 0x2029 ||
      cp === 0xfeff ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069) ||
      (cp >= 0xe0000 && cp <= 0xe007f) ||
      (cp >= 0xe000 && cp <= 0xf8ff) ||
      (cp >= 0xf0000 && cp <= 0xffffd) ||
      (cp >= 0x100000 && cp <= 0x10fffd)
    ) {
      return { codePoint: `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`, line };
    }
    if (isVariationSelectorCodePoint(cp)) {
      consecutiveVs += 1;
      lineVsCount += 1;
      if (consecutiveVs >= 2 || lineVsCount > 4) {
        return { codePoint: `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`, line };
      }
    } else {
      consecutiveVs = 0;
    }
  }
  return null;
}

export function encodeStrictUtf8SkillText(text: string, label: string, singleLine = false): number {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdfff) {
      if (code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          i += 1;
          continue;
        }
      }
      throw new InputEditError(`invalid ${label}: non-UTF-8 or lone surrogate content is forbidden`);
    }
  }
  const bad = findForbiddenSkillChar(text, singleLine);
  if (bad) {
    throw new InputEditError(
      `invalid ${label}: forbidden invisible or control character ${bad.codePoint} on line ${bad.line}`
    );
  }
  return Buffer.byteLength(text, 'utf8');
}

/**
 * Decodes `rawBytes` as strict UTF-8 text, refusing empty/whitespace files, files > `MAX_SKILL_FILE_BYTES`,
 * binary NUL bytes, non-UTF-8 byte sequences, and forbidden invisible/control characters.
 */
export function decodeStrictUtf8SkillBytes(rawBytes: Uint8Array, label: string): string {
  if (rawBytes.byteLength === 0) {
    throw new InputEditError(`invalid ${label}: skill overlay file cannot be empty`);
  }
  if (rawBytes.byteLength > MAX_SKILL_FILE_BYTES) {
    throw new InputEditError(
      `invalid ${label}: file size (${rawBytes.byteLength} bytes) exceeds maximum allowed size of ${MAX_SKILL_FILE_BYTES} bytes`
    );
  }
  for (let i = 0; i < rawBytes.byteLength; i++) {
    if (rawBytes[i] === 0x00) {
      throw new InputEditError(`invalid ${label}: binary NUL bytes are forbidden in skill overlay files`);
    }
  }
  let text: string;
  try {
    text = FATAL_UTF8_DECODER.decode(rawBytes);
  } catch {
    throw new InputEditError(`invalid ${label}: binary or non-UTF-8 content is forbidden in skill overlay files`);
  }
  encodeStrictUtf8SkillText(text, label, false);
  if (!text.trim()) {
    throw new InputEditError(`invalid ${label}: skill overlay file cannot be whitespace-only`);
  }
  return text;
}

export function sha256Hex(data: Uint8Array | string): string {
  return createHash('sha256')
    .update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data)
    .digest('hex');
}

export function validateSkillName(raw: unknown, label = 'skill_name'): string {
  if (typeof raw !== 'string') {
    throw new InputEditError(`invalid ${label}: expected string, got ${typeTag(raw)}`);
  }
  if (raw === '.' || raw === '..' || raw.includes('..') || raw.includes('/') || raw.includes('\\')) {
    throw new InputEditError(`invalid ${label} ${JSON.stringify(raw)}: path metacharacters are forbidden`);
  }
  if (!SKILL_NAME_RE.test(raw)) {
    throw new InputEditError(`invalid ${label} ${JSON.stringify(raw)}: expected ${SKILL_NAME_RE.source}`);
  }
  return raw;
}

export function validateSkillExtraRelPath(relPath: unknown, where: string): string {
  if (typeof relPath !== 'string' || !relPath) {
    throw new InputEditError(`${where}: relative file path must be a non-empty string`);
  }
  if (relPath.startsWith('/') || relPath.endsWith('/') || relPath.includes('\\')) {
    throw new InputEditError(`${where}: invalid relative path ${JSON.stringify(relPath)}`);
  }
  const parts = relPath.split('/');
  if (parts.length < 1 || parts.length > 4) {
    throw new InputEditError(`${where}: relative path ${JSON.stringify(relPath)} must have 1..4 path segments`);
  }
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('-') || seg.toLowerCase() === '.git') {
      throw new InputEditError(`${where}: forbidden path segment ${JSON.stringify(seg)} in ${JSON.stringify(relPath)}`);
    }
    if (!SKILL_FILE_SEGMENT_RE.test(seg) || PROTO_FORBIDDEN_KEYS.has(seg)) {
      throw new InputEditError(`${where}: invalid path segment ${JSON.stringify(seg)} in ${JSON.stringify(relPath)}`);
    }
  }
  if (parts.length === 1 && parts[0].toLowerCase() === 'skill.md') {
    throw new InputEditError(`${where}: companion file cannot overwrite SKILL.md (${JSON.stringify(relPath)})`);
  }
  return relPath;
}

function assertPlainFrontmatterScalars(frontmatterText: string): void {
  const lines = frontmatterText.split('\n');
  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const colonIdx = rawLine.indexOf(':');
    if (colonIdx === -1) continue;
    const rhs = rawLine.slice(colonIdx + 1).trim();
    if (!rhs) continue;
    if (/^[|>][+-]?(?:\s|$)/.test(rhs)) {
      throw new InputEditError(
        `invalid SKILL.md frontmatter (not plain YAML): block scalar ${JSON.stringify(rhs)} on line ${idx + 1} is forbidden`
      );
    }
    if (!rhs.startsWith('"') && !rhs.startsWith("'") && !rhs.startsWith('[') && !rhs.startsWith('{')) {
      if (rhs.includes(': ') || rhs.endsWith(':')) {
        throw new InputEditError(
          `invalid SKILL.md frontmatter (not plain YAML): unquoted ': ' on line ${idx + 1} — quote the value`
        );
      }
    }
  }
}

/**
 * Validates an uploaded `SKILL.md` file's raw UTF-8 bytes, plain-YAML frontmatter (`name`, `description`),
 * and non-empty markdown body (matching `draft_change.py:validate_skill_markdown_bytes`).
 */
export function validateSkillMarkdownBytes(
  rawBytes: Uint8Array,
  expectedSkillName?: string
): { name: string; description: string; content: string } {
  const text = decodeStrictUtf8SkillBytes(rawBytes, 'SKILL.md');
  if (!text.startsWith('---\n')) {
    throw new InputEditError("invalid SKILL.md: must start with '---\\n' YAML frontmatter");
  }
  const closeIdx = text.indexOf('\n---\n', 4);
  if (closeIdx === -1) {
    throw new InputEditError(
      "invalid SKILL.md: missing closing '\\n---\\n' frontmatter delimiter before markdown body"
    );
  }
  const frontmatterText = text.slice(4, closeIdx + 1);
  const bodyText = text.slice(closeIdx + 5);
  if (!bodyText.trim()) {
    throw new InputEditError('invalid SKILL.md: markdown body after frontmatter cannot be empty');
  }

  assertPlainFrontmatterScalars(frontmatterText);
  let fmDoc: Record<string, unknown>;
  try {
    fmDoc = parsePlainKitYaml(frontmatterText);
  } catch (e) {
    throw new InputEditError(`invalid SKILL.md frontmatter (not plain YAML): ${errorMessage(e)}`);
  }

  const allowedFm = new Set(['name', 'description']);
  const fmKeys = Object.keys(fmDoc);
  const missing = ['name', 'description'].filter((k) => !Object.prototype.hasOwnProperty.call(fmDoc, k));
  if (missing.length > 0) {
    throw new InputEditError(`invalid SKILL.md frontmatter: missing required field(s): ${missing.join(', ')}`);
  }
  const extra = fmKeys.filter((k) => !allowedFm.has(k)).sort();
  if (extra.length > 0) {
    throw new InputEditError(`invalid SKILL.md frontmatter: unknown field(s): ${extra.join(', ')}`);
  }

  const fmName = validateSkillName(fmDoc.name, 'SKILL.md frontmatter name');
  if (expectedSkillName !== undefined && fmName !== expectedSkillName) {
    throw new InputEditError(
      `SKILL.md frontmatter name ${JSON.stringify(fmName)} does not match skill_name ${JSON.stringify(expectedSkillName)}`
    );
  }

  const fmDesc = fmDoc.description;
  if (typeof fmDesc !== 'string') {
    throw new InputEditError(`invalid SKILL.md frontmatter description: expected string, got ${typeTag(fmDesc)}`);
  }
  encodeStrictUtf8SkillText(fmDesc, 'SKILL.md frontmatter description', true);
  if (fmDesc.length > MAX_SKILL_DESCRIPTION_CHARS) {
    throw new InputEditError(
      `invalid SKILL.md frontmatter description: length ${fmDesc.length} exceeds maximum of ${MAX_SKILL_DESCRIPTION_CHARS} characters`
    );
  }
  if (!fmDesc.trim()) {
    throw new InputEditError('invalid SKILL.md frontmatter description: cannot be empty');
  }

  return { name: fmName, description: fmDesc.trim(), content: text };
}

export function validateSkillFqn(
  fqn: unknown,
  where: string,
  expectedCatalog?: string
): { catalog: string; schema: string; skillName: string; version: number } {
  if (typeof fqn !== 'string' || !fqn.trim()) {
    throw new InputEditError(`${where} must be a non-empty plain string`);
  }
  encodeStrictUtf8SkillText(fqn, where, true);
  const parts = fqn.split('.');
  if (parts.length !== 3 || parts.some((p) => !p)) {
    throw new InputEditError(`${where}: ${JSON.stringify(fqn)} must match '<catalog>.<schema>.<name>-v<version>'`);
  }
  const [cat, schema, skillId] = parts;
  if (expectedCatalog !== undefined && cat !== expectedCatalog) {
    throw new InputEditError(
      `${where}: ${JSON.stringify(fqn)} is not in installed catalog ${JSON.stringify(expectedCatalog)}`
    );
  }
  if (!SKILL_SCHEMAS.has(schema)) {
    throw new InputEditError(
      `${where}: schema ${JSON.stringify(schema)} in ${JSON.stringify(fqn)} must be one of ${[...SKILL_SCHEMAS].sort().join(', ')}`
    );
  }
  const match = SKILL_ID_RE.exec(skillId);
  if (!match) {
    throw new InputEditError(
      `${where}: skill identifier ${JSON.stringify(skillId)} in ${JSON.stringify(fqn)} must match '<name>-v<1..${SKILL_VERSION_MAX}>'`
    );
  }
  const skillName = match[1];
  const version = Number(match[2]);
  if (!Number.isInteger(version) || version < SKILL_VERSION_MIN || version > SKILL_VERSION_MAX) {
    throw new InputEditError(
      `${where}: version ${version} in ${JSON.stringify(fqn)} must be between ${SKILL_VERSION_MIN} and ${SKILL_VERSION_MAX}`
    );
  }
  return { catalog: cat, schema, skillName, version };
}

export function validateDraftSkillVersionPayload(raw: unknown): {
  payload: DraftSkillVersionPayload;
  editsJson: string;
} {
  if (!isPlainObject(raw)) {
    throw new InputEditError('edits_json for draft_skill_version must be a JSON object');
  }
  const presentKeys = Object.keys(raw).filter((k) => raw[k] !== undefined);
  const rawMode = raw.mode === undefined ? 'stage_version' : raw.mode;
  if (typeof rawMode !== 'string' || !SKILL_MODES.includes(rawMode as SkillMode)) {
    throw new InputEditError(`invalid mode ${JSON.stringify(rawMode)}: expected one of ${SKILL_MODES.join(', ')}`);
  }

  if (rawMode === 'set_enabled_skills') {
    const allowed = new Set(['mode', 'names']);
    const extra = presentKeys.filter((k) => !allowed.has(k)).sort();
    if (extra.length > 0) {
      throw new InputEditError(`edits_json for set_enabled_skills has unknown keys: ${extra.join(', ')}`);
    }
    if (!presentKeys.includes('names')) {
      throw new InputEditError("edits_json for set_enabled_skills is missing required key 'names'");
    }
    if (!Array.isArray(raw.names)) {
      throw new InputEditError(`edits_json.names must be a list of strings, got ${typeTag(raw.names)}`);
    }
    if (raw.names.length > MAX_EDITS_OPS) {
      throw new InputEditError(`edits_json.names has ${raw.names.length} entries; max is ${MAX_EDITS_OPS}`);
    }
    const cleanNames: string[] = [];
    for (let i = 0; i < raw.names.length; i++) {
      const item: unknown = raw.names[i];
      validateSkillFqn(item, `edits_json.names[${i}]`);
      cleanNames.push(item as string);
    }
    if (new Set(cleanNames).size !== cleanNames.length) {
      throw new InputEditError('edits_json.names must not contain duplicate entries');
    }
    const payload: DraftSkillVersionPayload = {
      mode: 'set_enabled_skills',
      names: cleanNames,
    };
    const editsJson = JSON.stringify(payload);
    if (Buffer.byteLength(editsJson, 'utf8') > MAX_SKILL_EDITS_BYTES) {
      throw new InputEditError(
        `edits_json (${Buffer.byteLength(editsJson, 'utf8')} bytes) exceeds maximum allowed size of ${MAX_SKILL_EDITS_BYTES} bytes`
      );
    }
    return { payload, editsJson };
  }

  // mode === 'stage_version'
  const allowed = new Set([
    'mode',
    'staging_user_hash',
    'staging_id',
    'skill_name',
    'version',
    'files_manifest',
    'register_in_config',
    'skills_schema',
  ]);
  const extra = presentKeys.filter((k) => !allowed.has(k)).sort();
  if (extra.length > 0) {
    throw new InputEditError(`edits_json for draft_skill_version has unknown keys: ${extra.join(', ')}`);
  }
  for (const req of ['staging_user_hash', 'staging_id', 'skill_name', 'version', 'files_manifest']) {
    if (!presentKeys.includes(req)) {
      throw new InputEditError(`edits_json for draft_skill_version is missing required key ${JSON.stringify(req)}`);
    }
  }

  if (typeof raw.staging_user_hash !== 'string' || !STAGING_USER_HASH_RE.test(raw.staging_user_hash)) {
    throw new InputEditError(
      `invalid staging_user_hash ${JSON.stringify(raw.staging_user_hash)}: expected ${STAGING_USER_HASH_RE.source}`
    );
  }
  if (typeof raw.staging_id !== 'string' || !STAGING_ID_RE.test(raw.staging_id)) {
    throw new InputEditError(`invalid staging_id ${JSON.stringify(raw.staging_id)}: expected ${STAGING_ID_RE.source}`);
  }

  const skillName = validateSkillName(raw.skill_name);
  const version = raw.version;
  if (
    typeTag(version) !== 'int' ||
    (version as number) < SKILL_VERSION_MIN ||
    (version as number) > SKILL_VERSION_MAX
  ) {
    throw new InputEditError(
      `invalid version ${JSON.stringify(version)}: expected integer between ${SKILL_VERSION_MIN} and ${SKILL_VERSION_MAX}`
    );
  }
  const reg = raw.register_in_config === undefined ? false : raw.register_in_config;
  if (typeof reg !== 'boolean') {
    throw new InputEditError(`invalid register_in_config: expected bool, got ${typeTag(reg)}`);
  }
  const schema = raw.skills_schema === undefined ? 'cap_skills_stable' : raw.skills_schema;
  if (typeof schema !== 'string' || !SKILL_SCHEMAS.has(schema)) {
    throw new InputEditError(
      `invalid skills_schema ${JSON.stringify(schema)}: expected one of ${[...SKILL_SCHEMAS].sort().join(', ')}`
    );
  }

  const rawManifest = raw.files_manifest;
  if (!isPlainObject(rawManifest) || Object.keys(rawManifest).length === 0) {
    throw new InputEditError('edits_json.files_manifest must be a non-empty mapping of relative_path -> sha256');
  }
  if (!Object.prototype.hasOwnProperty.call(rawManifest, 'SKILL.md')) {
    throw new InputEditError("edits_json.files_manifest must include 'SKILL.md'");
  }
  const manifestKeys = Object.keys(rawManifest).sort();
  if (manifestKeys.length > 1 + MAX_SKILL_EXTRA_FILES) {
    throw new InputEditError(
      `edits_json.files_manifest has ${manifestKeys.length} files; at most ${1 + MAX_SKILL_EXTRA_FILES} are allowed`
    );
  }

  const cleanManifest: Record<string, string> = {};
  const seenLower = new Set<string>();
  const seenDirs = new Set<string>();
  const seenFiles = new Set<string>();
  for (const relKey of manifestKeys) {
    if (PROTO_FORBIDDEN_KEYS.has(relKey)) {
      throw new InputEditError(`files_manifest contains forbidden key ${JSON.stringify(relKey)}`);
    }
    const checkedRel = relKey === 'SKILL.md' ? 'SKILL.md' : validateSkillExtraRelPath(relKey, 'files_manifest');
    const lowerRel = checkedRel.toLowerCase();
    if (seenLower.has(lowerRel)) {
      throw new InputEditError(`files_manifest contains case-colliding path ${JSON.stringify(checkedRel)}`);
    }
    seenLower.add(lowerRel);
    const parts = checkedRel.split('/');
    for (let d = 1; d < parts.length; d++) {
      const prefixDir = parts.slice(0, d).join('/');
      if (seenFiles.has(prefixDir)) {
        throw new InputEditError(
          `files_manifest path ${JSON.stringify(checkedRel)} conflicts with file ${JSON.stringify(prefixDir)}`
        );
      }
      seenDirs.add(prefixDir);
    }
    if (seenDirs.has(checkedRel)) {
      throw new InputEditError(`files_manifest file ${JSON.stringify(checkedRel)} conflicts with directory path`);
    }
    seenFiles.add(checkedRel);
    const rawSha = rawManifest[relKey];
    if (typeof rawSha !== 'string' || !SHA256_RE.test(rawSha)) {
      throw new InputEditError(
        `invalid files_manifest[${JSON.stringify(checkedRel)}]: expected 64-character lowercase hex SHA-256`
      );
    }
    cleanManifest[checkedRel] = rawSha;
  }

  const payload: DraftSkillVersionPayload = {
    mode: 'stage_version',
    staging_user_hash: raw.staging_user_hash,
    staging_id: raw.staging_id,
    skill_name: skillName,
    version: version as number,
    files_manifest: cleanManifest,
    register_in_config: reg,
    skills_schema: schema,
  };

  const editsJson = JSON.stringify(payload);
  const jsonBytes = Buffer.byteLength(editsJson, 'utf8');
  if (jsonBytes > MAX_SKILL_EDITS_BYTES) {
    throw new InputEditError(
      `edits_json (${jsonBytes} bytes) exceeds maximum allowed size of ${MAX_SKILL_EDITS_BYTES} bytes`
    );
  }
  return { payload, editsJson };
}

export function parseDraftSkillVersionJson(editsJson: string): {
  payload: DraftSkillVersionPayload;
  editsJson: string;
} {
  if (typeof editsJson !== 'string' || !editsJson.trim()) {
    throw new InputEditError('edits_json is required and cannot be empty');
  }
  encodeStrictUtf8SkillText(editsJson, 'edits_json', false);
  const byteLen = Buffer.byteLength(editsJson, 'utf8');
  if (byteLen > MAX_SKILL_EDITS_BYTES) {
    throw new InputEditError(
      `edits_json (${byteLen} bytes) exceeds maximum allowed size of ${MAX_SKILL_EDITS_BYTES} bytes`
    );
  }
  const parsed = parseJsonStrict(editsJson, 'edits_json');
  return validateDraftSkillVersionPayload(parsed);
}

export function extractInstalledSkillNames(cfgDoc: Record<string, unknown>): string[] {
  if (!Object.prototype.hasOwnProperty.call(cfgDoc, 'skills') || cfgDoc.skills === undefined) {
    return [];
  }
  if (!isPlainObject(cfgDoc.skills)) {
    throw new InputEditError('coding-agent-config.json skills must be a JSON object', 409);
  }
  if (!Object.prototype.hasOwnProperty.call(cfgDoc.skills, 'names') || cfgDoc.skills.names === undefined) {
    return [];
  }
  return checkStrList(cfgDoc.skills.names, 'coding-agent-config.json skills.names');
}

export function applyDraftSkillVersionAndDiff(
  snapshot: Pick<InstalledInputsSnapshot, 'kitDoc' | 'codingAgentConfigDoc' | 'installedPaths' | 'releasePaths'>,
  rawPayload: unknown,
  stagedFiles?: readonly StagedSkillFileEntry[]
): EvaluatedDraftSkillVersion {
  const { payload, editsJson } = validateDraftSkillVersionPayload(rawPayload);

  if (!snapshot.codingAgentConfigDoc) {
    throw new InputEditError('installed inputs missing coding-agent-config.json', 409);
  }
  const catalog = snapshot.kitDoc.catalog;
  if (typeof catalog !== 'string' || !catalog.trim()) {
    throw new InputEditError('installed kit.yaml is missing a valid catalog', 409);
  }

  const oldCfg = snapshot.codingAgentConfigDoc;
  const badTop = Object.keys(oldCfg)
    .filter((k) => !CODING_AGENT_UPDATE_MASK_KEYS.has(k))
    .sort();
  if (badTop.length > 0) {
    throw new InputEditError(`coding-agent-config.json contains keys outside update_mask: ${badTop.join(', ')}`, 409);
  }

  const oldSkillNames = extractInstalledSkillNames(oldCfg);
  const newCfg = deepCloneJson(oldCfg);
  const diffLines: InputEditDiffLine[] = [];
  const overlayFiles: SkillOverlayFilePreview[] = [];
  let totalOverlayBytes = 0;

  if (payload.mode === 'set_enabled_skills') {
    for (let i = 0; i < payload.names.length; i++) {
      validateSkillFqn(payload.names[i], `skills.names[${i}]`, catalog);
    }
    if (strictEqual(oldSkillNames, payload.names)) {
      throw new InputEditError(
        'nothing to draft: coding-agent-config.json skills.names already matches the requested list',
        400,
        'Add, remove, or reorder at least one skill before drafting.'
      );
    }
    const skillsSection: Record<string, unknown> = isPlainObject(newCfg.skills) ? newCfg.skills : {};
    skillsSection.names = [...payload.names];
    newCfg.skills = skillsSection;
    diffLines.push({
      file: 'coding-agent-config.json',
      path: 'skills.names',
      op: 'set',
      oldValue: oldSkillNames,
      newValue: [...payload.names],
      accessImpact: false,
    });
    return {
      payload,
      editsJson,
      diffLines,
      overlayFiles: [],
      totalOverlayBytes: 0,
      targetPath: null,
      skillFqn: null,
      skillsConfigChanged: true,
      touchesAccess: false,
      newCodingAgentConfigDoc: newCfg,
    };
  }

  // mode === 'stage_version'
  const versionPrefix = `skills/${payload.skill_name}/v${payload.version}/`;
  const targetPath = `${versionPrefix}${payload.skill_name}/SKILL.md`;

  if (Array.isArray(snapshot.releasePaths)) {
    if (snapshot.releasePaths.some((p) => p === targetPath || p.startsWith(versionPrefix))) {
      throw new InputEditError(
        `cannot shadow or overwrite release skill version ${versionPrefix}: bump to a new version directory instead`,
        409,
        `Set version to a higher number not already present in the kit release.`
      );
    }
  }

  if (Array.isArray(snapshot.installedPaths)) {
    if (snapshot.installedPaths.some((p) => p === targetPath || p.startsWith(versionPrefix))) {
      throw new InputEditError(
        `cannot mutate existing applied skill version ${versionPrefix}: bump to v${payload.version + 1} instead`,
        409,
        `Set version to ${payload.version + 1} (or higher) instead of modifying an already-applied skill version.`
      );
    }
  }

  if (!stagedFiles || stagedFiles.length === 0) {
    throw new InputEditError(
      'staged skill files are required to preview and sign a stage_version skill draft',
      400,
      'Upload or drop the skill folder or .zip archive again before previewing.'
    );
  }

  const byRel = new Map<string, StagedSkillFileEntry>();
  for (const entry of stagedFiles) {
    if (byRel.has(entry.relPath)) {
      throw new InputEditError(`duplicate staged file path ${JSON.stringify(entry.relPath)}`);
    }
    byRel.set(entry.relPath, entry);
  }

  const manifestKeys = Object.keys(payload.files_manifest).sort();
  const stagedKeys = [...byRel.keys()].sort();
  if (!strictEqual(stagedKeys, manifestKeys)) {
    throw new InputEditError(
      `staged files (${stagedKeys.join(', ')}) do not match files_manifest (${manifestKeys.join(', ')})`,
      409,
      'Re-upload the skill bundle so the staged manifest matches the uploaded files.'
    );
  }

  const orderedRels = ['SKILL.md', ...manifestKeys.filter((k) => k !== 'SKILL.md')];
  for (const relKey of orderedRels) {
    const entry = byRel.get(relKey)!;
    const rawBuf = Buffer.from(entry.content, 'utf8');
    const actualSha = sha256Hex(rawBuf);
    const expectedSha = payload.files_manifest[relKey];
    if (actualSha !== expectedSha || entry.sha256 !== expectedSha || rawBuf.byteLength !== entry.bytes) {
      throw new InputEditError(
        `staged file ${JSON.stringify(relKey)} SHA-256 mismatch (expected ${expectedSha.slice(0, 12)}..., got ${actualSha.slice(0, 12)}...)`,
        409,
        'Re-upload the skill bundle and preview again.'
      );
    }
    if (relKey === 'SKILL.md') {
      validateSkillMarkdownBytes(rawBuf, payload.skill_name);
    } else {
      decodeStrictUtf8SkillBytes(rawBuf, relKey);
    }
    totalOverlayBytes += rawBuf.byteLength;
    if (totalOverlayBytes > MAX_SKILL_TOTAL_BYTES) {
      throw new InputEditError(
        `skill overlay total size (${totalOverlayBytes} bytes) exceeds maximum allowed size of ${MAX_SKILL_TOTAL_BYTES} bytes`
      );
    }
    const fullPath = `${versionPrefix}${payload.skill_name}/${relKey}`;
    overlayFiles.push({
      path: fullPath,
      bytes: rawBuf.byteLength,
      sha256: actualSha,
      content: entry.content,
    });
    diffLines.push({
      file: fullPath,
      path: relKey,
      op: 'add',
      oldValue: null,
      newValue:
        relKey === 'SKILL.md'
          ? `${payload.skill_name}-v${payload.version} (${rawBuf.byteLength} bytes)`
          : `${rawBuf.byteLength} bytes`,
      accessImpact: false,
    });
  }

  const skillFqn = `${catalog}.${payload.skills_schema}.${payload.skill_name}-v${payload.version}`;
  let skillsConfigChanged = false;
  if (payload.register_in_config) {
    const updatedNames = oldSkillNames.includes(skillFqn) ? [...oldSkillNames] : [...oldSkillNames, skillFqn];
    if (!strictEqual(oldSkillNames, updatedNames)) {
      const skillsSection: Record<string, unknown> = isPlainObject(newCfg.skills) ? newCfg.skills : {};
      skillsSection.names = updatedNames;
      newCfg.skills = skillsSection;
      skillsConfigChanged = true;
      diffLines.push({
        file: 'coding-agent-config.json',
        path: 'skills.names',
        op: 'set',
        oldValue: oldSkillNames,
        newValue: updatedNames,
        accessImpact: false,
      });
    }
  }

  return {
    payload,
    editsJson,
    diffLines,
    overlayFiles,
    totalOverlayBytes,
    targetPath,
    skillFqn,
    skillsConfigChanged,
    touchesAccess: false,
    newCodingAgentConfigDoc: newCfg,
  };
}

// ---- add_model_service validation & diff (authoritative Ext 1 v3 + Parts v4 parity) ----

export function validateAddModelServicePayload(
  raw: unknown,
  env?: string,
  existingServices: ReadonlySet<string> = KIT_BASE_AND_ADMIN_SERVICES
): {
  payload: AddModelServicePayload;
  editsJson: string;
} {
  if (env === 'dev') {
    throw new InputEditError("add_model_service is not allowed for env='dev' (use model_services_dev.yml in repo)");
  }
  if (!isPlainObject(raw)) {
    throw new InputEditError('edits_json for add_model_service must be a JSON object');
  }
  const presentKeys = Object.keys(raw).filter((k) => raw[k] !== undefined);
  const allowed = new Set([
    'service_name',
    'primary_model',
    'fallback_model',
    'acknowledged_fallback_compatibility',
    'comment',
    'add_to_extra_model_services',
    'add_to_claude_models',
    'add_to_codex_models',
    'model_label',
    'pilot_principals',
    // Accept camelCase equivalents from UI/tool normalize path:
    'serviceName',
    'primaryModel',
    'fallbackModel',
    'acknowledgedFallbackCompatibility',
    'addToExtraModelServices',
    'addToClaudeModels',
    'addToCodexModels',
    'modelLabel',
    'pilotPrincipals',
  ]);
  const extra = presentKeys.filter((k) => !allowed.has(k)).sort();
  if (extra.length > 0) {
    throw new InputEditError(`edits_json for add_model_service has unknown keys: ${extra.join(', ')}`);
  }

  const pick = (snake: string, camel: string): unknown => (raw[snake] !== undefined ? raw[snake] : raw[camel]);

  const rawServiceName = pick('service_name', 'serviceName');
  const rawPrimaryModel = pick('primary_model', 'primaryModel');
  if (rawServiceName === undefined) {
    throw new InputEditError('edits_json for add_model_service is missing required key "service_name"');
  }
  if (rawPrimaryModel === undefined) {
    throw new InputEditError('edits_json for add_model_service is missing required key "primary_model"');
  }

  if (typeof rawServiceName !== 'string' || !OVERLAY_SERVICE_KEY_RE.test(rawServiceName)) {
    throw new InputEditError(
      `invalid service_name ${JSON.stringify(rawServiceName)}: must match ${OVERLAY_SERVICE_KEY_RE.source}`
    );
  }
  const serviceName = rawServiceName;
  if (OVERLAY_BASE_SERVICES.has(serviceName)) {
    throw new InputEditError(`cannot override base service ${JSON.stringify(serviceName)} (new services only)`);
  }
  if (existingServices.has(serviceName)) {
    throw new InputEditError(
      `Model service "${serviceName}" already exists (choose a new candidate service name such as coding_sonnet_next).`
    );
  }

  if (typeof rawPrimaryModel !== 'string' || !SYSTEM_AI_MODEL_RE.test(rawPrimaryModel)) {
    throw new InputEditError(
      `invalid primary_model ${JSON.stringify(rawPrimaryModel)}: must be a valid system.ai.<name> Unity Gateway model service or pay-per-token destination FQN`
    );
  }
  const primaryModel = rawPrimaryModel;
  if (EMBEDDING_MODEL_RE.test(primaryModel.replace(/^system\.ai\./, ''))) {
    throw new InputEditError(
      `invalid primary_model ${JSON.stringify(primaryModel)}: embedding/rerank models are not supported by coding harnesses`
    );
  }

  let fallbackModel: string | undefined = undefined;
  let acknowledgedFallback = false;
  const rawFallback = pick('fallback_model', 'fallbackModel');
  const rawAck = pick('acknowledged_fallback_compatibility', 'acknowledgedFallbackCompatibility');
  if (rawFallback !== undefined && rawFallback !== null && rawFallback !== '') {
    if (typeof rawFallback !== 'string' || !SYSTEM_AI_MODEL_RE.test(rawFallback)) {
      throw new InputEditError(
        `invalid fallback_model ${JSON.stringify(rawFallback)}: must be a valid system.ai.<name> Unity Gateway model service or pay-per-token destination FQN`
      );
    }
    if (EMBEDDING_MODEL_RE.test(rawFallback.replace(/^system\.ai\./, ''))) {
      throw new InputEditError(
        `invalid fallback_model ${JSON.stringify(rawFallback)}: embedding/rerank models are not supported by coding harnesses`
      );
    }
    if (rawFallback === primaryModel) {
      throw new InputEditError('Fallback model must differ from the primary model.');
    }
    if (rawAck !== true) {
      throw new InputEditError(
        'edits_json.acknowledged_fallback_compatibility (acknowledgedFallbackCompatibility: true) must be boolean true when fallback_model is set (Rule #204)'
      );
    }
    fallbackModel = rawFallback;
    acknowledgedFallback = true;
  }

  let comment: string | undefined = undefined;
  if (raw.comment !== undefined && raw.comment !== null && raw.comment !== '') {
    if (typeof raw.comment !== 'string' || hasControlChars(raw.comment)) {
      throw new InputEditError('edits_json.comment must be a plain string without control characters');
    }
    comment = raw.comment.trim();
  }

  let modelLabel: string | undefined = undefined;
  const rawModelLabel = pick('model_label', 'modelLabel');
  if (rawModelLabel !== undefined && rawModelLabel !== null && rawModelLabel !== '') {
    modelLabel = checkNonBlankStr(rawModelLabel, 'edits_json.model_label');
  }

  const boolOpt = (snake: string, camel: string, defaultVal: boolean): boolean => {
    const val = pick(snake, camel);
    if (val === undefined || val === null) return defaultVal;
    if (typeof val !== 'boolean') {
      throw new InputEditError(`edits_json.${snake} must be a boolean`);
    }
    return val;
  };

  const addToExtra = boolOpt('add_to_extra_model_services', 'addToExtraModelServices', true);
  const addToClaude = boolOpt('add_to_claude_models', 'addToClaudeModels', false);
  const addToCodex = boolOpt('add_to_codex_models', 'addToCodexModels', false);

  const pilotPrincipals: string[] = [];
  const rawPilot = pick('pilot_principals', 'pilotPrincipals');
  if (rawPilot !== undefined && rawPilot !== null) {
    if (!Array.isArray(rawPilot)) {
      throw new InputEditError('edits_json.pilot_principals must be a list of strings');
    }
    for (let i = 0; i < rawPilot.length; i += 1) {
      const principal = checkNonBlankStr(rawPilot[i], `edits_json.pilot_principals[${i}]`);
      if (!pilotPrincipals.includes(principal)) {
        pilotPrincipals.push(principal);
      }
    }
  }

  if (!addToExtra && (addToClaude || addToCodex)) {
    throw new InputEditError(
      'add_to_claude_models / add_to_codex_models requires add_to_extra_model_services=true so developers receive EXECUTE grants (listed and granted)'
    );
  }

  if (pilotPrincipals.length > 0) {
    rejectStudyModelGroup('pilot_principals', pilotPrincipals);
    if (addToClaude || addToCodex) {
      throw new InputEditError(
        'pilot_principals cannot be combined with add_to_claude_models or add_to_codex_models ' +
          '(Terraform refuses piloted services in coding-agent-config.json; pilot users select them by name)'
      );
    }
    if (!addToExtra) {
      throw new InputEditError(
        'pilot_principals requires add_to_extra_model_services=true so Terraform creates the service grants'
      );
    }
  }

  const payload: AddModelServicePayload = {
    service_name: serviceName,
    primary_model: primaryModel,
    ...(fallbackModel !== undefined
      ? { fallback_model: fallbackModel, acknowledged_fallback_compatibility: acknowledgedFallback }
      : {}),
    ...(comment !== undefined ? { comment } : {}),
    add_to_extra_model_services: addToExtra,
    add_to_claude_models: addToClaude,
    add_to_codex_models: addToCodex,
    ...(modelLabel !== undefined ? { model_label: modelLabel } : {}),
    ...(pilotPrincipals.length > 0 ? { pilot_principals: pilotPrincipals } : {}),
  };

  const editsJson = JSON.stringify(payload);
  checkEditsJsonSize(editsJson);
  return { payload, editsJson };
}

export function parseAddModelServiceJson(
  editsJson: string,
  env?: string
): {
  payload: AddModelServicePayload;
  editsJson: string;
} {
  checkEditsJsonSize(editsJson);
  const parsed = parseJsonStrict(editsJson, 'edits_json');
  return validateAddModelServicePayload(parsed, env);
}

export function buildAddModelServiceOps(
  snapshot: Pick<InstalledInputsSnapshot, 'kitDoc' | 'codingAgentConfigDoc'>,
  rawPayload: unknown,
  env: string,
  existingOverlayServices: ReadonlySet<string> = new Set()
): EvaluatedAddModelService {
  const { payload, editsJson } = validateAddModelServicePayload(rawPayload, env, existingOverlayServices);

  const catalog = snapshot.kitDoc.catalog;
  if (typeof catalog !== 'string' || !catalog.trim()) {
    throw new InputEditError('installed kit.yaml is missing a valid catalog', 409);
  }

  const tf = isPlainObject(snapshot.kitDoc.terraform) ? snapshot.kitDoc.terraform : {};
  const existingExtra = Array.isArray(tf.extra_model_services)
    ? tf.extra_model_services.filter((x): x is string => typeof x === 'string')
    : [];

  const overlayPath = `bundles/core/resources/model_services_${env}.yml`;
  const diffLines: InputEditDiffLine[] = [
    {
      file: overlayPath,
      path: `targets.kit.resources.model_services.${payload.service_name}`,
      op: 'set',
      oldValue: null,
      newValue: {
        primary_model: payload.primary_model,
        ...(payload.fallback_model ? { fallback_model: payload.fallback_model } : {}),
      },
      accessImpact: false,
    },
  ];

  let touchesAccess = false;
  if (payload.add_to_extra_model_services && !existingExtra.includes(payload.service_name)) {
    touchesAccess = true;
    diffLines.push({
      file: 'kit.yaml',
      path: 'terraform.extra_model_services',
      op: 'add_unique',
      oldValue: existingExtra,
      newValue: [...existingExtra, payload.service_name],
      accessImpact: true,
    });
  }

  if (payload.pilot_principals && payload.pilot_principals.length > 0) {
    touchesAccess = true;
    const existingPilot = isPlainObject(tf.pilot_model_service_users) ? tf.pilot_model_service_users : {};
    diffLines.push({
      file: 'kit.yaml',
      path: `terraform.pilot_model_service_users.${payload.service_name}`,
      op: 'set',
      oldValue: existingPilot[payload.service_name] ?? null,
      newValue: payload.pilot_principals,
      accessImpact: true,
    });
  }

  if (payload.model_label) {
    const existingLabels = isPlainObject(snapshot.kitDoc.model_labels) ? snapshot.kitDoc.model_labels : {};
    diffLines.push({
      file: 'kit.yaml',
      path: `model_labels.${payload.service_name}`,
      op: 'set',
      oldValue: existingLabels[payload.service_name] ?? null,
      newValue: payload.model_label,
      accessImpact: false,
    });
  }

  const fqService = `${catalog}.cap_gateway.${payload.service_name}`;
  if (payload.add_to_claude_models || payload.add_to_codex_models) {
    if (!snapshot.codingAgentConfigDoc) {
      throw new InputEditError('installed inputs missing coding-agent-config.json', 409);
    }
    const enabledAgents: unknown[] = Array.isArray(snapshot.codingAgentConfigDoc.enabled_agents)
      ? snapshot.codingAgentConfigDoc.enabled_agents
      : [];
    const targetAgents: string[] = [];
    if (payload.add_to_claude_models) targetAgents.push('CODING_AGENT_CLAUDE_CODE');
    if (payload.add_to_codex_models) targetAgents.push('CODING_AGENT_CODEX');

    for (const targetAgent of targetAgents) {
      const entry = enabledAgents.find((e) => isPlainObject(e) && e.agent === targetAgent);
      if (!isPlainObject(entry)) {
        throw new InputEditError(
          `expected enabled_agents entry for ${JSON.stringify(targetAgent)} in coding-agent-config.json`
        );
      }
      const cfg = isPlainObject(entry.config) ? entry.config : {};
      const models = isPlainObject(cfg.models) ? cfg.models : {};
      const current = Array.isArray(models.model_services)
        ? models.model_services.filter((x): x is string => typeof x === 'string')
        : [];
      if (!current.includes(fqService)) {
        diffLines.push({
          file: 'coding-agent-config.json',
          path: `enabled_agents[${targetAgent}].config.models.model_services`,
          op: 'add_unique',
          oldValue: current,
          newValue: [...current, fqService],
          accessImpact: false,
        });
      }
    }
  }

  const warnings: string[] = [];
  if ((!payload.pilot_principals || payload.pilot_principals.length === 0) && payload.add_to_extra_model_services) {
    warnings.push(ALL_DEVELOPERS_MODEL_WARNING);
  }
  if (!payload.add_to_claude_models && !payload.add_to_codex_models) {
    warnings.push(EVAL_ONLY_MODEL_PICKER_NOTICE);
    warnings.push(EVAL_BASELINE_LISTED_NOTICE);
  }
  if (payload.fallback_model) {
    warnings.push(RULE_204_FALLBACK_WARNING);
  }
  warnings.push(GAP_71_INSTALLER_NOTICE);

  return {
    payload,
    editsJson,
    diffLines,
    touchesAccess,
    warnings,
  };
}

// ---- rollback_part validation & NEW-only system.ai.* parity (matching draft_change.py) ----

export const DIRECT_SYSTEM_AI_MODEL_RE = SYSTEM_AI_MODEL_FQN_RE;

const ROLLBACK_PART_KIND_SET: ReadonlySet<string> = new Set<string>(ROLLBACK_PART_KINDS);
const SKILL_PART_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MCP_SERVER_PART_FQN_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const ROLLBACK_AGENT_NAME_RE = /^CODING_AGENT_[A-Z0-9_]+$/;
export function findForbiddenConfigUnicode(value: string): string | null {
  return findForbiddenUnicodeChar(value);
}

function extractCfgSystemAiRefKeys(
  cfgDoc: Record<string, unknown> | null | undefined,
  onlyAgent?: string,
  includeSmartDefaults = true
): Set<string> {
  const out = new Set<string>();
  if (!cfgDoc || !isPlainObject(cfgDoc)) return out;
  const agents = Array.isArray(cfgDoc.enabled_agents) ? cfgDoc.enabled_agents : [];
  for (const entry of agents) {
    if (!isPlainObject(entry) || typeof entry.agent !== 'string') continue;
    const ag = entry.agent;
    if (onlyAgent && ag !== onlyAgent) continue;
    const cfg = isPlainObject(entry.config) ? entry.config : {};
    const modelsSec = isPlainObject(cfg.models) ? cfg.models : {};
    const msList = Array.isArray(modelsSec.model_services) ? modelsSec.model_services : [];
    for (const m of msList) {
      if (typeof m === 'string' && m.startsWith('system.ai.')) {
        out.add(`agent:${ag}|${m}`);
      }
    }
    const dmMap = isPlainObject(cfg.default_models) ? cfg.default_models : {};
    for (const v of Object.values(dmMap)) {
      if (typeof v === 'string' && v.startsWith('system.ai.')) {
        out.add(`agent:${ag}|${v}`);
      }
    }
  }
  if (includeSmartDefaults && isPlainObject(cfgDoc.smart_defaults)) {
    const tiers = Array.isArray(cfgDoc.smart_defaults.tiers) ? cfgDoc.smart_defaults.tiers : [];
    for (const tier of tiers) {
      if (isPlainObject(tier) && typeof tier.recommended_model === 'string') {
        const rm = tier.recommended_model;
        if (rm.startsWith('system.ai.')) {
          out.add(`smart_defaults|${rm}`);
        }
      }
    }
  }
  return out;
}

export function collectApprovedRollbackSystemAiRefs(opts: {
  currentCfg: Record<string, unknown> | null | undefined;
  targetCfg: Record<string, unknown> | null | undefined;
  partKind: RollbackPartKind;
  partName?: string;
}): ReadonlySet<string> {
  const allowed = extractCfgSystemAiRefKeys(opts.currentCfg, undefined, true);
  if (opts.partKind === 'coding_agent_config') {
    const targetRefs = opts.partName
      ? extractCfgSystemAiRefKeys(opts.targetCfg, opts.partName, false)
      : extractCfgSystemAiRefKeys(opts.targetCfg, undefined, true);
    for (const k of targetRefs) {
      allowed.add(k);
    }
  }
  return allowed;
}

function hasRollbackPathMeta(value: string): boolean {
  return value === '.' || value === '..' || value.includes('..') || value.includes('/') || value.includes('\\');
}

export function validateRollbackPartPayload(raw: unknown): {
  payload: RollbackPartPayload;
  editsJson: string;
} {
  if (!isPlainObject(raw)) {
    throw new InputEditError('edits_json for rollback_part must be a JSON object');
  }
  const presentKeys = Object.keys(raw).filter((k) => raw[k] !== undefined);
  const allowed = new Set(['target_digest', 'part_kind', 'part_name', 'targetDigest', 'partKind', 'partName']);
  const extra = presentKeys.filter((k) => !allowed.has(k)).sort();
  if (extra.length > 0) {
    throw new InputEditError(`edits_json for rollback_part has unknown keys: ${extra.join(', ')}`);
  }

  const rawDigest = raw.target_digest !== undefined ? raw.target_digest : raw.targetDigest;
  const rawKind = raw.part_kind !== undefined ? raw.part_kind : raw.partKind;
  const rawName = raw.part_name !== undefined ? raw.part_name : raw.partName;

  if (typeof rawDigest !== 'string' || !rawDigest.trim()) {
    throw new InputEditError('target_digest is required for rollback_part');
  }
  const targetDigest = rawDigest.trim();
  if (hasRollbackPathMeta(targetDigest) || !SHA256_RE.test(targetDigest)) {
    throw new InputEditError(
      `invalid target_digest ${JSON.stringify(targetDigest)}: expected a 64-character SHA-256 digest`
    );
  }

  if (typeof rawKind !== 'string' || !rawKind.trim()) {
    throw new InputEditError('part_kind is required for rollback_part');
  }
  const partKind = rawKind.trim();
  if (hasRollbackPathMeta(partKind) || !ROLLBACK_PART_KIND_SET.has(partKind)) {
    throw new InputEditError(
      `unsupported part_kind ${JSON.stringify(partKind)}: expected one of ${ROLLBACK_PART_KINDS.join(', ')}`
    );
  }

  let partName = '';
  if (rawName !== undefined && rawName !== null) {
    if (typeof rawName !== 'string') {
      throw new InputEditError('part_name must be a string when provided');
    }
    if (findForbiddenConfigUnicode(rawName) !== null) {
      throw new InputEditError(
        `part_name ${JSON.stringify(rawName)} contains forbidden path traversal or control characters`
      );
    }
    partName = rawName.trim();
  }
  if (
    partName &&
    (hasRollbackPathMeta(partName) || hasControlChars(partName) || findForbiddenConfigUnicode(partName) !== null)
  ) {
    throw new InputEditError(
      `part_name ${JSON.stringify(partName)} contains forbidden path traversal or control characters`
    );
  }

  if (partKind === 'model_service') {
    if (!partName) {
      throw new InputEditError("part_name is required when part_kind='model_service'");
    }
    if (!SERVICE_SHORT_NAME_RE.test(partName)) {
      throw new InputEditError(`invalid model_service part_name ${JSON.stringify(partName)}`);
    }
  } else if (partKind === 'mcp_servers') {
    if (partName && (!MCP_SERVER_PART_FQN_RE.test(partName) || partName.split('.').length !== 3)) {
      throw new InputEditError(`invalid mcp_servers part_name ${JSON.stringify(partName)}`);
    }
  } else if (partKind === 'skills') {
    if (partName && !SKILL_PART_NAME_RE.test(partName)) {
      throw new InputEditError(`invalid skill part_name ${JSON.stringify(partName)}`);
    }
  } else if (partKind === 'coding_agent_config') {
    if (partName && !ROLLBACK_AGENT_NAME_RE.test(partName)) {
      throw new InputEditError(`invalid coding_agent_config part_name ${JSON.stringify(partName)}`);
    }
  } else if (partKind === 'client_pins') {
    if (partName && partName !== 'all' && partName !== 'policy_tiers') {
      throw new InputEditError(`invalid client_pins part_name ${JSON.stringify(partName)}`);
    }
  } else if (partKind === 'kill_switch') {
    if (partName && !SERVICE_SHORT_NAME_RE.test(partName)) {
      throw new InputEditError(`invalid kill_switch part_name ${JSON.stringify(partName)}`);
    }
  }

  const payload: RollbackPartPayload = {
    target_digest: targetDigest,
    part_kind: partKind as RollbackPartKind,
    ...(partName ? { part_name: partName } : {}),
  };
  const editsJson = JSON.stringify(payload);
  checkEditsJsonSize(editsJson);
  return { payload, editsJson };
}

export function parseRollbackPartJson(editsJson: string): {
  payload: RollbackPartPayload;
  editsJson: string;
} {
  checkEditsJsonSize(editsJson);
  const parsed = parseJsonStrict(editsJson, 'edits_json');
  return validateRollbackPartPayload(parsed);
}
