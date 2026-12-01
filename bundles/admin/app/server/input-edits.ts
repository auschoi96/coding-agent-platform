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
import type { InputEditDiffLine, SkillOverlayFilePreview } from '../shared/assistant-types';
import {
  PLAIN_CATALOG_RE,
  classifyDatabricksError,
  installRecordPath,
  readInstallRecord,
  type ApiCall,
  type SqlRunner,
} from './install-record';
import { errorMessage } from './kit';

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

// Exact match to ops/cap_kit_ops/changes.py:BUNDLE_IMMUTABLE
export const BUNDLE_IMMUTABLE_KEYS: ReadonlySet<string> = new Set([
  'catalog',
  'kit_folder',
  'ci_application_id',
  'probe_application_id',
  'eval_application_id',
  'trial_application_id',
  'trial_secret',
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
  'terraform.secret_recorders',
  'terraform.grant_policies',
  'terraform.trace_table',
  'terraform.trace_row_filter_function',
  'terraform.admin_app_name',
  'terraform.extra_model_services',
  'terraform.developer_owned_model_services',
  'bundles.admin.admin_user',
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
const KIT_TOP_OPTIONAL: ReadonlySet<string> = new Set(['image_publisher_client_id', 'provisioning_client_id']);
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
  'trace_writers',
  'trace_row_filter_function',
  'trace_readers',
  'trace_view_days',
  'sensitive_tool_pattern',
  'transcript_readers',
  'grant_policies',
  'admin_app_name',
  'secret_recorders',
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
  'trace_writers',
  'trace_readers',
  'transcript_readers',
  'secret_recorders',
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

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

function findYamlBadChar(text: string): { line: number; code: number } | null {
  let line = 1;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x0a) {
      line += 1;
      continue;
    }
    if (
      (code >= 0x00 && code <= 0x08) ||
      (code >= 0x0b && code <= 0x1f) ||
      code === 0x7f ||
      code === 0x85 ||
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0xfeff
    ) {
      return { line, code };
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
  if (typeof value === 'number') return Number.isFinite(value);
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
  if (typeof obj === 'number') {
    if (!Number.isFinite(obj)) {
      throw new InputEditError(`non-finite number at ${where}`);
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
      checkFiniteAndSafeKeys(v, `${where}.${k}`);
    }
  }
}

function deepCloneJson<T>(value: T): T {
  return structuredClone(value);
}

// ---- Strict RFC 8259 JSON parser (refuses duplicate keys & non-finite constants) ----

export function parseJsonStrict(raw: string, label: string): unknown {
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

  const parseString = (): string => {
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
        try {
          return JSON.parse(raw.slice(start, i)) as string;
        } catch (e) {
          throw new InputEditError(`invalid JSON in ${label}: ${errorMessage(e)}`);
        }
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
    if (ch === '"') return parseString();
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
    try {
      return JSON.parse(k) as string;
    } catch (e) {
      throw new InputEditError(`kit.yaml line ${lineNum}: invalid quoted key: ${errorMessage(e)}`);
    }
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
    try {
      return JSON.parse(s) as string;
    } catch (e) {
      throw new InputEditError(`kit.yaml line ${lineNum}: invalid double-quoted string: ${errorMessage(e)}`);
    }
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
      `installed kit.yaml is not plain YAML: line ${badChar.line} has forbidden character U+${badChar.code.toString(16).toUpperCase().padStart(4, '0')}`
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
          `Ask a workspace admin to add your account to the approvers group (grants READ_VOLUME on ${opts.catalog}.cap_ops.inputs and USE_SCHEMA on ${opts.catalog}.cap_ops).`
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
    wantCfg ? readFileText('coding-agent-config.json') : Promise.resolve(null),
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
    checkNonBlankStr(opEntry.value, `kit.yaml ${top}`);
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
      if (!BUNDLE_VAR_NAME_RE.test(varName)) {
        throw new InputEditError(`kit.yaml ${dotPath}: invalid bundle variable name ${JSON.stringify(varName)}`);
      }
      if (op === 'delete') return { allowCreateLeaf: false, allowCreateList: false };
      if (op !== 'set') {
        throw new InputEditError(`kit.yaml ${dotPath}: op ${JSON.stringify(op)} is only valid on lists`);
      }
      checkNonBlankStr(opEntry.value, `kit.yaml ${dotPath}`);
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
  const killable = new Set([...KIT_DEFAULT_MODEL_SERVICES, ...ADMIN_ONLY_MODEL_SERVICES, ...extra]);
  for (const svc of killed) {
    if (!SERVICE_SHORT_NAME_RE.test(svc)) {
      throw new InputEditError(`kill-switch.json lists invalid service name ${JSON.stringify(svc)}`);
    }
    if (!killable.has(svc)) {
      throw new InputEditError(
        `kill-switch.json lists ${JSON.stringify(svc)}, which is not in kit services, cap_assistant, or extra_model_services`
      );
    }
  }
}

/**
 * Validates `ops` against L1a + `changes.py` rules, applies them to cloned copies of the installed
 * `kit.yaml` / `kill-switch.json`, computes the deterministic server-side `InputEditDiffLine[]` and
 * `touchesAccess`, and refuses no-ops ("nothing to draft").
 */
export function applyEditInputsAndDiff(
  snapshot: Pick<InstalledInputsSnapshot, 'kitDoc' | 'kitYamlHasComments' | 'killSwitchDoc'>,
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
  }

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

  const expectedPrefix = `${catalog}.cap_gateway.`;
  const modelsToCheck: Array<[string, string]> = [
    ...newModelServices.map((m, idx): [string, string] => [`model_services[${idx}]`, m]),
    ...Object.entries(effectiveDefaultModels).map(([k, v]): [string, string] => [`default_models.${k}`, v]),
  ];
  for (const [whereLabel, model] of modelsToCheck) {
    checkNotCapAssistant(model, whereLabel);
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
