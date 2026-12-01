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

import posixPath from 'node:path/posix';
import type { InputEditDiffLine, InputEditOpName } from '../shared/assistant-types';
import type { PriceEntry } from '../shared/cost-preview';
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
export const MAX_EDITS_OPS = 50;
export const MAX_PATH_DEPTH = 8;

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

  const [kitYamlText, killSwitchText, codingAgentConfigText] = await Promise.all([
    readFileText('kit.yaml'),
    wantKs ? readFileText('kill-switch.json') : Promise.resolve(null),
    wantCfg ? readFileText('coding-agent-config.json') : Promise.resolve(null),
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
    if (typeof op !== 'string' || !EDIT_INPUTS_OPS.includes(op as InputEditOpName)) {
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

// ---- Invisible Unicode & plain-YAML helpers (parity with draft_change.py & plain_yaml.py) ----

const FORBIDDEN_INVISIBLE_UNICODE_RE = /\p{Cf}|\p{Co}|[\u{E0000}-\u{E007F}]/u;
const PLAIN_YAML_KEY_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const YAML_UNSAFE_KEY_RE = /^(y|n|yes|no|on|off|true|false|null|~)$/i;

export function findForbiddenUnicodeChar(value: string, allowNewline = false): { code: number; index: number } | null {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (allowNewline && code === 0x0a) continue;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || code === 0xfeff) {
      return { code, index: i };
    }
  }
  const m = FORBIDDEN_INVISIBLE_UNICODE_RE.exec(value);
  if (!m) return null;
  const cp = m[0].codePointAt(0) ?? 0;
  return { code: cp, index: m.index };
}

function assertNoForbiddenUnicode(value: string, label: string, allowNewline = false): void {
  const bad = findForbiddenUnicodeChar(value, allowNewline);
  if (bad) {
    throw new InputEditError(
      `${label} contains forbidden control or invisible Unicode character U+${bad.code.toString(16).toUpperCase().padStart(4, '0')}`
    );
  }
}

export function checkPlainYamlProblems(text: string): string[] {
  const problems: string[] = [];
  const bad = findForbiddenUnicodeChar(text, true);
  if (bad) {
    problems.push(
      `forbidden control or invisible Unicode character U+${bad.code.toString(16).toUpperCase().padStart(4, '0')}`
    );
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
const EVAL_PROFILE_KEYS = new Set([
  'work_types',
  'anchors',
  'canaries',
  'max_context_increase',
  'max_initial_context_increase',
  'margin',
  'kind',
]);
const EVAL_WORK_TYPE_KEYS = new Set(['weight', 'tasks']);
const EVAL_PROFILE_KINDS = new Set(['capability', 'regression']);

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
  kind?: 'capability' | 'regression';
}

export interface EditEvalSuitePayload {
  suite_name: string;
  suite: EditEvalSuiteSpec | null;
  profile: EditEvalProfileSpec | null;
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

    if ('kind' in profileRaw && profileRaw.kind !== undefined) {
      const k = profileRaw.kind;
      if (typeof k !== 'string' || !EVAL_PROFILE_KINDS.has(k)) {
        throw new InputEditError("profile.kind must be 'capability' or 'regression'");
      }
      cleanProfile.kind = k as 'capability' | 'regression';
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
