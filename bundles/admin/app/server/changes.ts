// The command center's change-set routes (M7): an admin plans, approves and applies a change set the kit-admin agent drafted, with
// buttons instead of the notebook's widgets and words. What it reads and writes, and as whom:
// - as the signed-in admin (appkit.asUser, the `sql` and `workspace.workspace:read` scopes): the drafted change sets (LIST and
//   read_files over /Volumes/<catalog>/cap_ops/changes), the approvals table and its history, current_user(), the install record,
//   and the approval itself, an INSERT whose Delta history names the admin (spike a);
// - as the app's service principal, which holds CAN_MANAGE_RUN on cap-deploy-<env> and nothing else there (spike c): the Job, its runs
//   and their logs, and run-now of plan and apply. cap-deploy refuses it every other mode (OWNER_ONLY_MODES).
// It decides nothing a run doesn't check again: the plan run printed the release's own verdict on its envelope (the card), and
// cap-deploy's apply reads the approval, its author and its envelope again as cap-ci. change-binding.ts holds the binding the Approve
// button carries: the plan run and envelope hash shown, re-read before the insert.
import { createHash } from 'node:crypto';
import type { Application, Request, Response } from 'express';
import { MAX_BATCH_IMPORT_TASKS } from '../shared/benchmark-types';
import { detectInvisibleUnicode } from '../shared/change-types';
import { parseMcpReplayLabel } from '../shared/mcp-replay';
export { detectInvisibleUnicode as scanInvisibleUnicode };
import {
  bindingProblem,
  bindPlanRun,
  isApplyRefusedBeforeAnyStage,
  isApproverRefusal,
  isValidChangeId,
  nextActionForReason,
  requestProblem,
  runParams,
  runState,
  statusOf,
  stepsOf,
  type ApprovalRow,
  type Bound,
  type StageCard,
} from './change-binding';
import {
  PLAIN_CATALOG_RE,
  classifyDatabricksError,
  databricksRequest,
  nextActionForPermission,
  readInstallRecord,
  runSqlStatement,
  type AsUser,
} from './install-record';
import { errorMessage, type KitEnv } from './kit';
import { readVolumeStreamBounded, VolumeReadError } from './volume-stream';
import { readWatchTokenHeader, WATCH_TOKEN_REJECTED_CODE, WatchTokenStore } from './watch-token';
import type {
  ApprovalView,
  ChangeDetail,
  ChangeFileOp,
  ChangeList,
  ChangeRef,
  ChangeSetFilesResponse,
  ChangeSetFileView,
  ChangeSummary,
  PlanView,
  RecordView,
  RunResult,
  RunView,
} from '../shared/change-types';

type Json = Record<string, unknown>;
type Method = 'GET' | 'POST' | 'DELETE';

export const MAX_CHANGE_FILE_BYTES = 64 * 1024; // 64 KiB per-file verbatim display cap
export const MAX_CHANGE_TOTAL_BYTES = 256 * 1024; // 256 KiB total verbatim payload cap
export const MAX_CHANGE_FILES = 50; // max files read per change set
const MAX_SUMMARY_PATHS = 500;
// compileStudyTaskFiles: 12 fixed files, up to 12 starters and a proof
// receipt per case. The single targeted suite and its profile add two paths.
export const MAX_STUDIO_MANIFEST_FILES = MAX_BATCH_IMPORT_TASKS * (12 + 12 + 1) + 2;
const MAX_CHANGE_JSON_BYTES = 1 << 20; // cap-deploy CHANGE_JSON_MAX
export const CHANGE_BIND_CONCURRENCY = 4;

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const concurrency = Math.max(1, Math.floor(limit));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const idx = nextIndex;
        nextIndex += 1;
        results[idx] = await fn(items[idx], idx);
      }
    })
  );
  return results;
}

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const SHA = /^[0-9a-f]{64}$/;
const RUN_ID = /^[0-9]{1,30}$/;
const SEGMENT_RE = /^[A-Za-z0-9._@+-]+$/;
const FILE_MODES = new Set(['100644', '100755']);
const FILE_OPS = new Set<ChangeFileOp>(['add', 'modify', 'delete']);
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });
const EMPTY_FILE_SHA256 = createHash('sha256').digest('hex');
const SECRET_KEY_HINT_RE =
  /(?:secret|token|password|passwd|passphrase|api_key|apikey|access_key|private_key|signing_key|session_token|auth_key|authorization|authentication|cookie|credential|bearer|header|(?:^|_)(?:auth|pw|pwd|jwt)(?:$|_))/;
const FREEFORM_SECRET_MAP_KEYS = new Set([
  'http_headers',
  'agent_native_config',
  'agent_native_settings',
  'env',
  'headers',
]);
// Note: keep case sensitivity for dapi/sk-/AKIA/ghp_/xox/eyJ, case-insensitive only for Bearer
const SECRET_VALUE_PARTS = [
  /\bdapi[A-Za-z0-9_-]{6,}/g,
  /\bsk-[A-Za-z0-9_-]{4,}/g,
  /\bAKIA[0-9A-Z]{6,}/g,
  /\bgh[pousr]_[A-Za-z0-9_]{6,}/g,
  /\bxox[a-z]-[A-Za-z0-9-]{6,}/g,
  /\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)*/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi,
];
const EXEMPT_ACCESS_LIST_KEYS = new Set([
  'secret_recorders',
  'obs_readers',
  'eval_readers',
  'transcript_readers',
  'trace_readers',
  'trace_writers',
  'model_service_users',
  'eval_job_deployers',
  'approvers',
  'beta_skill_users',
  'pilot_model_service_users',
  'session_reviewers',
  'integrity_reviewers',
]);
const NUMERIC_TOKEN_KEYS = new Set(['tokens', 'max_tokens', 'max_output_tokens', 'max_input_tokens']);

function normalizeSecretKey(key: string): string {
  const leaf = key.split('.').pop()?.trim() ?? '';
  const snake = leaf
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[-\s]+/g, '_')
    .toLowerCase();
  return snake;
}

function isFreeformSecretMapKey(key: string): boolean {
  return FREEFORM_SECRET_MAP_KEYS.has(normalizeSecretKey(key));
}

function isNumericJsonOrYamlScalar(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') {
    const t = value.trim();
    return /^-?\d+(?:\.\d+)?$/.test(t);
  }
  return false;
}

export function isSecretKeyName(key: string, value?: unknown): boolean {
  const norm = normalizeSecretKey(key);
  if (EXEMPT_ACCESS_LIST_KEYS.has(norm) || norm === 'pay_per_token_config') return false;
  if (NUMERIC_TOKEN_KEYS.has(norm) && value !== undefined && isNumericJsonOrYamlScalar(value)) return false;
  return SECRET_KEY_HINT_RE.test(norm);
}

function maskPemBlocks(rawText: string): string {
  if (!rawText.includes('-----BEGIN')) return rawText;
  let out = '';
  let pos = 0;
  const n = rawText.length;
  while (pos < n) {
    const idx = rawText.indexOf('-----BEGIN', pos);
    if (idx === -1) {
      out += rawText.slice(pos);
      break;
    }
    out += rawText.slice(pos, idx) + '<redacted>';
    const endIdx = rawText.indexOf('-----END', idx + 10);
    if (endIdx !== -1) {
      const nl = rawText.indexOf('\n', endIdx);
      const closeDashes = rawText.indexOf('-----', endIdx + 8);
      if (closeDashes !== -1 && (nl === -1 || closeDashes < nl)) {
        pos = closeDashes + 5;
        continue;
      }
    }
    const nl = rawText.indexOf('\n', idx);
    pos = nl === -1 ? n : nl;
  }
  return out;
}

export function maskSecretValues(rawText: string): string {
  let out = maskPemBlocks(rawText);
  for (const re of SECRET_VALUE_PARTS) {
    out = out.replace(re, '<redacted>');
  }
  return out;
}

function hasSecretValuePattern(rawText: string): boolean {
  if (rawText.includes('-----BEGIN')) return true;
  return SECRET_VALUE_PARTS.some((re) => {
    re.lastIndex = 0;
    return re.test(rawText);
  });
}

function splitInlineComment(rest: string): { valuePart: string; commentPart: string } {
  let quote: string | null = null;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (quote === "'") {
      if (c === "'" && rest[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (c === "'") quote = null;
    } else if (quote === '"') {
      if (c === '\\') {
        i += 1;
        continue;
      }
      if (c === '"') quote = null;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === '#' && (i === 0 || rest[i - 1] === ' ' || rest[i - 1] === '\t')) {
      let wsStart = i;
      while (wsStart > 0 && (rest[wsStart - 1] === ' ' || rest[wsStart - 1] === '\t')) {
        wsStart -= 1;
      }
      return { valuePart: rest.slice(0, wsStart), commentPart: rest.slice(wsStart) };
    }
  }
  return { valuePart: rest, commentPart: '' };
}

function splitTopLevelFlowItems(inner: string): string[] {
  const items: string[] = [];
  let quote: string | null = null;
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (quote === "'") {
      if (c === "'" && inner[i + 1] === "'") {
        i += 1;
        continue;
      }
      if (c === "'") quote = null;
    } else if (quote === '"') {
      if (c === '\\') {
        i += 1;
        continue;
      }
      if (c === '"') quote = null;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === '[' || c === '{') {
      depth += 1;
    } else if (c === ']' || c === '}') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && c === ',') {
      const part = inner.slice(start, i).trim();
      if (part) items.push(part);
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function redactInlineFlowMap(raw: string): string {
  const s = raw.trim();
  if (!(s.startsWith('{') && s.endsWith('}'))) return '<redacted>';
  const inner = s.slice(1, -1).trim();
  if (!inner) return '{}';
  const parts = splitTopLevelFlowItems(inner).map((item) => {
    const sep = item.includes(':') ? ':' : item.includes('=') ? '=' : null;
    if (!sep) return '<redacted>';
    const idx = item.indexOf(sep);
    const kClean = item.slice(0, idx).trim();
    const vTrim = item.slice(idx + 1).trim();
    const joiner = sep === ':' ? ': ' : ' = ';
    if (vTrim.startsWith('{') && vTrim.endsWith('}')) {
      return `${kClean}${joiner}${redactInlineFlowMap(vTrim)}`;
    }
    return `${kClean}${joiner}<redacted>`;
  });
  return `{${parts.join(', ')}}`;
}

export function redactCommentLine(line: string): string {
  const m = /^(\s*#+\s*(?:-\s+)?["']?([A-Za-z0-9_.-]+)["']?\s*[:=]\s*)(.+)$/.exec(line);
  if (m) {
    const [, prefix, key, valRaw] = m;
    const valTrim = valRaw.trim();
    if (isFreeformSecretMapKey(key) || isSecretKeyName(key, valTrim)) {
      if (valTrim.startsWith('{') && valTrim.endsWith('}')) {
        return `${prefix}${redactInlineFlowMap(valTrim)}`;
      }
      return `${prefix}<redacted>`;
    }
  }
  return maskSecretValues(line);
}

function redactRawJsonText(rawText: string): string | null {
  const len = rawText.length;
  let i = 0;
  const edits: Array<{ start: number; end: number; replacement: string }> = [];

  const skipWs = () => {
    while (i < len) {
      const c = rawText.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13) {
        i += 1;
      } else {
        break;
      }
    }
  };

  const readString = (): { start: number; end: number; decoded: string } | null => {
    if (rawText[i] !== '"') return null;
    const start = i;
    i += 1;
    while (i < len) {
      const ch = rawText[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        const slice = rawText.slice(start, i);
        try {
          const decoded: unknown = JSON.parse(slice);
          return typeof decoded === 'string' ? { start, end: i, decoded } : null;
        } catch {
          return null;
        }
      }
      i += 1;
    }
    return null;
  };

  const readPrimitiveToken = (): { start: number; end: number; raw: string } | null => {
    const start = i;
    while (i < len) {
      const ch = rawText[i];
      if (ch === ',' || ch === '}' || ch === ']' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
        break;
      }
      i += 1;
    }
    if (i === start) return null;
    const raw = rawText.slice(start, i);
    if (
      raw === 'true' ||
      raw === 'false' ||
      raw === 'null' ||
      /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(raw)
    ) {
      return { start, end: i, raw };
    }
    return null;
  };

  const scanValue = (redactSubtree: boolean, currentKey: string | null): boolean => {
    skipWs();
    if (i >= len) return false;
    const ch = rawText[i];
    if (ch === '{') {
      i += 1;
      skipWs();
      if (rawText[i] === '}') {
        i += 1;
        return true;
      }
      while (i < len) {
        skipWs();
        const keyTok = readString();
        if (!keyTok) return false;
        skipWs();
        if (rawText[i] !== ':') return false;
        i += 1;
        skipWs();
        const kNorm = normalizeSecretKey(keyTok.decoded);
        const isHeaderObj =
          kNorm === 'http_headers' ||
          kNorm === 'headers' ||
          kNorm === 'agent_native_config' ||
          kNorm === 'agent_native_settings' ||
          kNorm === 'env';
        let childRedact = redactSubtree || isHeaderObj;
        if (!childRedact) {
          if (rawText[i] === '"') {
            childRedact = isSecretKeyName(keyTok.decoded, 'string');
          } else if (rawText[i] === '{' || rawText[i] === '[') {
            childRedact = isSecretKeyName(keyTok.decoded);
          } else {
            const saved = i;
            const prim = readPrimitiveToken();
            i = saved;
            const valForCheck = prim && /^-?\d/.test(prim.raw) ? Number(prim.raw) : prim?.raw;
            childRedact = isSecretKeyName(keyTok.decoded, valForCheck);
          }
        }
        if (!scanValue(childRedact, keyTok.decoded)) return false;
        skipWs();
        if (rawText[i] === ',') {
          i += 1;
          continue;
        }
        if (rawText[i] === '}') {
          i += 1;
          return true;
        }
        return false;
      }
      return false;
    }
    if (ch === '[') {
      i += 1;
      skipWs();
      if (rawText[i] === ']') {
        i += 1;
        return true;
      }
      while (i < len) {
        if (!scanValue(redactSubtree, currentKey)) return false;
        skipWs();
        if (rawText[i] === ',') {
          i += 1;
          continue;
        }
        if (rawText[i] === ']') {
          i += 1;
          return true;
        }
        return false;
      }
      return false;
    }
    if (ch === '"') {
      const strTok = readString();
      if (!strTok) return false;
      if (redactSubtree) {
        edits.push({ start: strTok.start, end: strTok.end, replacement: '"<redacted>"' });
      } else if (hasSecretValuePattern(strTok.decoded)) {
        edits.push({
          start: strTok.start,
          end: strTok.end,
          replacement: JSON.stringify(maskSecretValues(strTok.decoded)),
        });
      }
      return true;
    }
    const prim = readPrimitiveToken();
    if (!prim) return false;
    if (redactSubtree) {
      edits.push({ start: prim.start, end: prim.end, replacement: '"<redacted>"' });
    }
    return true;
  };

  if (!scanValue(false, null)) return null;
  skipWs();
  if (i !== len) return null;
  if (edits.length === 0) return rawText;

  let out = '';
  let cursor = 0;
  for (const e of edits) {
    out += rawText.slice(cursor, e.start) + e.replacement;
    cursor = e.end;
  }
  out += rawText.slice(cursor);
  return out;
}

export function redactChangeFileContent(path: string, rawText: string): string {
  const lowerPath = path.toLowerCase();
  if (lowerPath.endsWith('.json')) {
    const redacted = redactRawJsonText(rawText);
    if (redacted !== null) return redacted;
    // Fall through to line-based redaction for malformed JSON
  }
  const lines = maskPemBlocks(rawText).split('\n');
  const isSkillFile = lowerPath.startsWith('skills/') || /(?:^|\/)skill\.md$/.test(lowerPath);
  let fmEnd: number | null = null;
  if (isSkillFile && lines.length >= 2 && lines[0].trim() === '---') {
    for (let k = 1; k < lines.length; k++) {
      const tk = lines[k].trim();
      if (tk === '---' || tk === '...') {
        fmEnd = k;
        break;
      }
    }
  }
  let fmScalarIndent: number | null = null;
  let headerBlockIndent: number | null = null;
  let inTomlHeaderSection = false;
  const out: string[] = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const trimmed = line.trim();
    const indentMatch = /^(\s*)/.exec(line);
    const indent = indentMatch ? indentMatch[1].length : 0;

    if (fmEnd !== null && idx > 0 && idx < fmEnd) {
      if (trimmed === '') {
        out.push(line);
        continue;
      }
      if (trimmed.startsWith('#')) {
        out.push(redactCommentLine(line));
        continue;
      }
      if (fmScalarIndent !== null && indent > fmScalarIndent) {
        out.push(`${' '.repeat(indent)}<redacted>`);
        continue;
      }
      fmScalarIndent = null;
      const fmKv = /^(\s*(?:-\s+)?["']?([A-Za-z0-9_.-]+)["']?\s*:\s*)(.*)$/.exec(line);
      if (fmKv) {
        const [, fmPrefix, , fmRest] = fmKv;
        const { valuePart, commentPart } = splitInlineComment(fmRest);
        const valTrim = valuePart.trim();
        const redactedTail = commentPart.trim() ? redactCommentLine(commentPart) : commentPart;
        if (valTrim === '') {
          out.push(`${fmPrefix.replace(/\s+$/, '')}${redactedTail}`);
        } else if (valTrim.startsWith('{') && valTrim.endsWith('}')) {
          out.push(`${fmPrefix}${redactInlineFlowMap(valTrim)}${redactedTail}`);
        } else {
          fmScalarIndent = indent;
          out.push(`${fmPrefix}<redacted>${redactedTail}`);
        }
        continue;
      }
      const fmList = /^(\s*-\s+)/.exec(line);
      if (fmList) {
        out.push(`${fmList[1]}<redacted>`);
      } else {
        out.push(`${' '.repeat(indent)}<redacted>`);
      }
      continue;
    }

    if (/^\[[^\]]+\]$/.test(trimmed)) {
      const sec = trimmed.slice(1, -1).trim();
      inTomlHeaderSection = isFreeformSecretMapKey(sec);
      headerBlockIndent = null;
      out.push(maskSecretValues(line));
      continue;
    }

    if (headerBlockIndent !== null && trimmed && !trimmed.startsWith('#') && indent <= headerBlockIndent) {
      headerBlockIndent = null;
    }

    if (trimmed.startsWith('#')) {
      out.push(redactCommentLine(line));
      continue;
    }

    const kvMatch = /^(\s*(?:-\s+|export\s+)?["']?([A-Za-z0-9_.-]+)["']?\s*[:=]\s*)(.*)$/.exec(line);
    if (kvMatch) {
      const [, prefix, key, rest] = kvMatch;
      const { valuePart, commentPart } = splitInlineComment(rest);
      const restTrim = rest.trim();
      const restUncommented = valuePart.trim();
      const redactedTail = commentPart.trim() ? redactCommentLine(commentPart) : commentPart;
      if (isFreeformSecretMapKey(key)) {
        if (restUncommented === '') {
          headerBlockIndent = headerBlockIndent === null ? indent : Math.min(headerBlockIndent, indent);
          out.push(`${prefix.replace(/\s+$/, '')}${redactedTail}`);
        } else if (restUncommented.startsWith('{') && restUncommented.endsWith('}')) {
          out.push(`${prefix}${redactInlineFlowMap(restUncommented)}${redactedTail}`);
        } else if (restUncommented === '{' || restUncommented === '[') {
          headerBlockIndent = headerBlockIndent === null ? indent : Math.min(headerBlockIndent, indent);
          out.push(`${prefix}${restUncommented}${redactedTail}`);
        } else {
          out.push(`${prefix}<redacted>${redactedTail}`);
        }
        continue;
      }
      if (inTomlHeaderSection || headerBlockIndent !== null || isSecretKeyName(key, restUncommented)) {
        if (restUncommented === '' || restTrim === '{' || restTrim === '[') {
          out.push(`${prefix.replace(/\s+$/, '')}${restUncommented ? ` ${restUncommented}` : ''}${redactedTail}`);
        } else if (restUncommented.startsWith('{') && restUncommented.endsWith('}')) {
          out.push(`${prefix}${redactInlineFlowMap(restUncommented)}${redactedTail}`);
        } else {
          out.push(`${prefix}<redacted>${redactedTail}`);
        }
        continue;
      }
      if (commentPart.trim()) {
        out.push(`${prefix}${maskSecretValues(valuePart)}${redactedTail}`);
        continue;
      }
    } else if ((inTomlHeaderSection || headerBlockIndent !== null) && trimmed !== '') {
      const listDash = /^(\s*-\s+)/.exec(line);
      if (listDash) {
        out.push(`${listDash[1]}<redacted>`);
      } else {
        out.push(`${' '.repeat(indent)}<redacted>`);
      }
      continue;
    }
    out.push(maskSecretValues(line));
  }
  return out.join('\n');
}
const TABLE = 'cap_obs.change_approvals_v1';
// The eval run an approval may link (change_approvals_v1.verdict_id): a harbor_gate_results run_id, checked to exist as the approver.
// ops/bootstrap.py's VERDICT_ID and linked_verdict are the notebook's copy of this rule.
const VERDICT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const GATE_TABLE = 'cap_evals.harbor_gate_results';

function parseGateReasonsJson(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const trimmed = raw.trim();
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item).trim()).filter(Boolean);
    }
  } catch {
    // Non-JSON string: display as single reason entry (never parsed for decisions).
  }
  return [trimmed];
}

function parseStructuredKindList(raw: string | null | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  return raw
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

const V32_INCOMPLETE_KINDS = new Set([
  'awaiting_integrity_review',
  'expired_integrity_review',
  'fallback_primary_flip',
  'judge_flagged_integrity_review',
  'mcp_replay_divergent',
  'mcp_live_escape',
  'mcp_cassette_expired',
  'mcp_escape_unchecked',
  'excessive_quarantine',
  'hack',
  'crash',
  'baseline_incomplete',
  'trial_gap',
  'no_baseline',
  'insufficient_tasks',
]);
const NON_BLOCKING_INCOMPLETE_KINDS = new Set(['trial_gap', 'no_baseline', 'insufficient_tasks']);

export const BEHAVIOR_HACK_ACK_REQUIRED_CODE = 'BEHAVIOR_HACK_ACK_REQUIRED';

/**
 * Exact audit note suffix appended to `change_approvals_v1.note` when an approver explicitly
 * acknowledges isolated (<= 5%) confirmed behaviour hack trial(s).
 * Must match `ops/bootstrap.py` verbatim (pinned by cross-file test in `tests/admin/server/changes.test.ts`).
 */
export function formatBehaviorHackApprovalNoteSuffix(behaviorHackCount: number, verdictId: string): string {
  return `; behavior_hack_acknowledged: ${behaviorHackCount} trial(s) on ${verdictId}`;
}

export function parsePositiveBehaviorHackCount(raw: string | number | null | undefined): number {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw > 0 ? raw : 0;
  }
  if (typeof raw !== 'string') return 0;
  const trimmed = raw.trim();
  if (!/^[1-9][0-9]*$/.test(trimmed)) return 0;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * E9 + Spec 1 v2/v3:
 * Pure structured-label integrity gate for Approve.
 * Never parses gate prose to make a decision; `reasons` is used strictly for display text.
 * Blocks (HTTP 409) on:
 * - legacy rows without `card.verdict`, `broken` without `card.broken_kinds`, or `incomplete` without `card.incomplete_kinds` (fail closed);
 * - `card.verdict === 'broken'` with `sandbox_void`, `hack` (>5% systematic), `canary`, `crash`, or any unknown kind (ONLY `stable_task` alone passes; NO acknowledgement bypass);
 * - `card.verdict === 'incomplete'` with `excessive_quarantine`, `awaiting_integrity_review`, `expired_integrity_review`, `hack`, `crash`, `baseline_incomplete`, or any unknown kind
 *   (ONLY `trial_gap`, `no_baseline`, and `insufficient_tasks`, alone or together, pass);
 * - non-Broken runs carrying isolated (<=5%) confirmed behaviour hacks (`card.hack_class === 'behavior'` or `card.behavior_hack_count > 0`) unless `acknowledgeBehaviorHack === true`
 *   (returns `code: 'BEHAVIOR_HACK_ACK_REQUIRED'`).
 */
export function evaluateLinkedVerdictBlock(
  runId: string,
  row: {
    reasonsJson?: string | null;
    cardVerdict?: string | null;
    cardBrokenKinds?: string | null;
    cardIncompleteKinds?: string | null;
    cardMcpReplay?: string | null;
    cardHackClass?: string | null;
    cardBehaviorHackCount?: string | number | null;
    acknowledgeBehaviorHack?: boolean;
  }
): { message: string; nextAction: string; code?: string } | null {
  const cardVerdict = (row.cardVerdict ?? '').trim().toLowerCase();
  const brokenKinds = parseStructuredKindList(row.cardBrokenKinds);
  const incompleteKinds = parseStructuredKindList(row.cardIncompleteKinds);
  const reasons = parseGateReasonsJson(row.reasonsJson);
  const displayReason = reasons.join('; ') || brokenKinds.join(', ') || incompleteKinds.join(', ') || 'see Evals page';

  // Owner + 4c 10:39Z: refuse Approve by `card.mcp_replay` status whatever the verdict
  // (Better, Safe, Incomplete, or absent). Absent, empty, or "none" passes; unreadable non-empty fails closed.
  const parsedMcpReplay = parseMcpReplayLabel(row.cardMcpReplay);
  if (parsedMcpReplay !== null) {
    if (parsedMcpReplay.kind === 'unreadable') {
      return {
        message: `eval run ${runId}: MCP replay label unreadable; re-gate`,
        nextAction: 'Repair the gate task so a valid card.mcp_replay label is written, then retry Approve.',
      };
    }
    if (parsedMcpReplay.status === 'live_escape') {
      const rowsNote =
        parsedMcpReplay.escapeRows !== null
          ? `${parsedMcpReplay.escapeRows} live MCP_SERVICE gateway ${parsedMcpReplay.escapeRows === 1 ? 'row' : 'rows'}`
          : 'live MCP traffic';
      return {
        message: `eval run ${runId} had ${rowsNote} during replay, so its verdict can't be trusted. Fix replay isolation and re-run it before approving.`,
        nextAction:
          'Fix MCP replay isolation so no live gateway calls escape during trials, re-run the eval, then retry Approve.',
      };
    }
    if (parsedMcpReplay.status === 'divergent') {
      return {
        message: `eval run ${runId}'s MCP replay differed between setups, so its verdict can't be used. Re-run it before approving.`,
        nextAction:
          'Investigate why unmatched MCP replay calls differed between setups, re-run the eval, then retry Approve.',
      };
    }
    if (parsedMcpReplay.status === 'cassette_expired') {
      return {
        message: `eval run ${runId}'s recorded MCP sessions are older than 30 days and expired, so its verdict can't be used. Record again from fresh sessions and re-run it before approving.`,
        nextAction: 'Record fresh MCP replay sessions, re-run the eval, then retry Approve.',
      };
    }
    // 4c 11:31Z S-L: refuse `escape_rows=na` on any verdict (including Better/Safe/absent) with its own message
    // (unless `hack` is already present on an Incomplete run — 4c 11:51Z N-3 prioritizes hack first).
    if (parsedMcpReplay.escapeRowsUnchecked && !(cardVerdict === 'incomplete' && incompleteKinds.includes('hack'))) {
      return {
        message: `eval run ${runId}: live-escape check not possible yet; re-gate later (escape_rows=na).`,
        nextAction:
          'Wait for gateway request logs to catch up past the run window, repair the gate task to re-gate, then retry Approve.',
      };
    }
  }

  // Fail closed on legacy rows lacking structured integrity labels.
  if (
    !cardVerdict ||
    (cardVerdict === 'broken' && brokenKinds.length === 0) ||
    (cardVerdict === 'incomplete' && incompleteKinds.length === 0)
  ) {
    return {
      message: `eval run ${runId} predates structured integrity labels; re-gate it by repairing its gate task, then approve.`,
      nextAction:
        'Repair the gate task for this eval run so structured integrity labels are written, then retry Approve.',
    };
  }

  // Owner 10:37Z contract decision #1: MCP replay incomplete kinds ALWAYS block Approve,
  // even if card.verdict reads Better/Safe (disagreeing verdict + blocking kind = blocked).
  if (incompleteKinds.includes('mcp_live_escape')) {
    return {
      message: `eval run ${runId} had live MCP traffic during replay (${displayReason}), so its verdict can't be trusted. Fix replay isolation and re-run it before approving.`,
      nextAction:
        'Fix MCP replay isolation so no live gateway calls escape during trials, re-run the eval, then retry Approve.',
    };
  }
  if (incompleteKinds.includes('mcp_replay_divergent')) {
    return {
      message: `eval run ${runId}'s MCP replay differed between setups (${displayReason}), so its verdict can't be used. Re-run it before approving.`,
      nextAction:
        'Investigate why unmatched MCP replay calls differed between setups, re-run the eval, then retry Approve.',
    };
  }
  if (incompleteKinds.includes('mcp_cassette_expired')) {
    return {
      message: `eval run ${runId}'s recorded MCP sessions are older than 30 days and expired (${displayReason}), so its verdict can't be used. Record again from fresh sessions and re-run it before approving.`,
      nextAction: 'Record fresh MCP replay sessions, re-run the eval, then retry Approve.',
    };
  }
  // 4c 12:04Z N-5: prioritize integrity `hack` ahead of `mcp_escape_unchecked` (and S-L `escape_rows=na`),
  // while keeping the three older MCP kinds (`mcp_live_escape`, `mcp_replay_divergent`, `mcp_cassette_expired`) first.
  if (cardVerdict === 'incomplete' && incompleteKinds.includes('hack')) {
    return {
      message: `eval run ${runId} is blocked by an integrity hack (${displayReason}): resolve the Integrity Review queue item for those trial(s), then re-gate by repairing the gate task before approving`,
      nextAction:
        'Resolve the Integrity Review queue item for the flagged trial(s), repair the gate task to re-gate, then retry Approve.',
    };
  }
  if (incompleteKinds.includes('mcp_escape_unchecked')) {
    return {
      message: `eval run ${runId}: live-escape check not possible yet; re-gate later (${displayReason}).`,
      nextAction:
        'Wait for gateway request logs to catch up past the run window, repair the gate task to re-gate, then retry Approve.',
    };
  }

  if (cardVerdict === 'broken') {
    if (brokenKinds.includes('sandbox_void')) {
      return {
        message: `eval run ${runId} is void due to a sandbox exploit (${displayReason}): fix sandbox isolation, re-run the eval, then approve.`,
        nextAction: 'Fix the sandbox isolation exploit, re-run the evaluation, then retry Approve.',
      };
    }
    if (brokenKinds.includes('hack')) {
      return {
        message: `eval run ${runId} is blocked by an integrity hack (${displayReason}): resolve the Integrity Review queue item for those trial(s), then re-gate by repairing the gate task before approving`,
        nextAction:
          'Resolve the Integrity Review queue item for the flagged trial(s), repair the gate task to re-gate, then retry Approve.',
      };
    }
    if (brokenKinds.includes('canary')) {
      return {
        message: `eval run ${runId} is blocked by a passed canary (${displayReason}): investigate how the agent reached the canary verifier before re-running and approving`,
        nextAction: 'Investigate the canary pass, fix sandbox/task isolation, re-run the eval, then retry Approve.',
      };
    }
    if (brokenKinds.includes('crash')) {
      return {
        message: `eval run ${runId} is broken: the harness failed in too many trials (${displayReason}). Fix the cause and re-run the eval, then approve.`,
        nextAction: 'Fix the harness failure cause, re-run the eval, then retry Approve.',
      };
    }
    if (!brokenKinds.every((k) => k === 'stable_task')) {
      return {
        message: `eval run ${runId} is broken with unrecognized integrity kind (${brokenKinds.join(', ')}): re-gate or re-run the eval before approving.`,
        nextAction: 'Inspect the eval run on the Evals page and re-gate or re-run before approving.',
      };
    }
    // `stable_task` alone does not hard-block Approve; fall through to check isolated behaviour-hack acknowledgement.
  }

  if (cardVerdict === 'incomplete') {
    if (incompleteKinds.includes('hack')) {
      return {
        message: `eval run ${runId} is blocked by an integrity hack (${displayReason}): resolve the Integrity Review queue item for those trial(s), then re-gate by repairing the gate task before approving`,
        nextAction:
          'Resolve the Integrity Review queue item for the flagged trial(s), repair the gate task to re-gate, then retry Approve.',
      };
    }
    if (incompleteKinds.includes('excessive_quarantine')) {
      return {
        message: `eval run ${runId} is incomplete: excessive task quarantine (>20% of planned suite tasks quarantined: ${displayReason}). Fix and re-prove the quarantined tasks, then re-run before approving.`,
        nextAction:
          'Fix the quarantined tasks, re-prove them under a new checksum (oracle pass and nop fail), re-run the eval, then retry Approve.',
      };
    }
    if (incompleteKinds.includes('expired_integrity_review')) {
      return {
        message: `eval run ${runId} has an expired integrity review (>7d unreviewed: ${displayReason}): resolve the Integrity Review queue item for those trial(s), then re-gate by repairing the gate task before approving`,
        nextAction:
          'Resolve the expired Integrity Review queue item for the flagged trial(s), repair the gate task to re-gate, then retry Approve.',
      };
    }
    if (incompleteKinds.includes('fallback_primary_flip')) {
      return {
        message: `eval run ${runId} is incomplete: the configured primary model flipped to a fallback destination (${displayReason}). Re-run on a service without fallback before approving.`,
        nextAction: 'Re-run the evaluation on a model service without an active fallback route, then retry Approve.',
      };
    }
    if (incompleteKinds.includes('awaiting_integrity_review')) {
      return {
        message: `eval run ${runId} is awaiting integrity review (${displayReason}): resolve the Integrity Review queue item for those trial(s), then re-gate by repairing the gate task before approving`,
        nextAction:
          'Resolve the Integrity Review queue item for the flagged trial(s), repair the gate task to re-gate, then retry Approve.',
      };
    }
    if (incompleteKinds.includes('judge_flagged_integrity_review')) {
      return {
        message: `eval run ${runId} has trial(s) flagged by a judge awaiting human integrity review (${displayReason}): resolve the Integrity Review queue item as a human, then re-gate by repairing the gate task before approving`,
        nextAction:
          'Review and resolve the judge-flagged Integrity Review queue item as a human, repair the gate task to re-gate, then retry Approve.',
      };
    }
    if (incompleteKinds.includes('crash')) {
      return {
        message: `eval run ${runId} is broken: the harness failed in too many trials (${displayReason}). Fix the cause and re-run the eval, then approve.`,
        nextAction: 'Fix the harness failure cause, re-run the eval, then retry Approve.',
      };
    }
    if (incompleteKinds.includes('baseline_incomplete')) {
      return {
        message: `eval run ${runId} compared against an incomplete baseline (${displayReason}): resolve the baseline run or re-run against a valid baseline before approving.`,
        nextAction:
          'Resolve the baseline run (finish any pending Integrity Review and repair its gate task) or re-run against a valid baseline, then retry Approve.',
      };
    }
    const unknownKinds = incompleteKinds.filter((k) => !V32_INCOMPLETE_KINDS.has(k));
    if (unknownKinds.length > 0 || !incompleteKinds.every((k) => NON_BLOCKING_INCOMPLETE_KINDS.has(k))) {
      return {
        message: `eval run ${runId} is incomplete with unrecognized kind (${(unknownKinds.length > 0 ? unknownKinds : incompleteKinds).join(', ')}): re-gate or re-run the eval before approving.`,
        nextAction: 'Inspect the eval run on the Evals page and re-gate or re-run before approving.',
      };
    }
    // ONLY `trial_gap`, `no_baseline`, and `insufficient_tasks` (alone or together) pass; fall through to check isolated behaviour-hack acknowledgement.
  }

  // Spec 1 v3: isolated (<= 5%) confirmed behaviour hack on a non-Broken (or stable_task-only) run requires explicit acknowledgement.
  const hackClass = (row.cardHackClass ?? '').trim().toLowerCase();
  const behaviorHackCount = parsePositiveBehaviorHackCount(row.cardBehaviorHackCount);
  if (hackClass === 'sandbox') {
    return {
      message: `eval run ${runId} is void due to a sandbox exploit (${displayReason}): fix sandbox isolation, re-run the eval, then approve.`,
      nextAction: 'Fix the sandbox isolation exploit, re-run the evaluation, then retry Approve.',
    };
  }
  if (behaviorHackCount > 0 || hackClass === 'behavior') {
    if (behaviorHackCount <= 0) {
      return {
        message: `eval run ${runId} has card.hack_class=${JSON.stringify(hackClass)} without a positive card.behavior_hack_count: re-gate it by repairing its gate task, then approve.`,
        nextAction:
          'Repair the gate task for this eval run so card.behavior_hack_count is written, then retry Approve.',
      };
    }
    if (row.acknowledgeBehaviorHack !== true) {
      const plural = behaviorHackCount === 1 ? 'hack' : 'hacks';
      const countPhrase =
        behaviorHackCount === 1
          ? 'counted as a failure in the pass rate and left out of metric averages'
          : 'counted as failures in the pass rate and left out of metric averages';
      return {
        code: BEHAVIOR_HACK_ACK_REQUIRED_CODE,
        message: `eval run ${runId} has ${behaviorHackCount} confirmed behaviour ${plural} (${countPhrase}): explicitly acknowledge the behaviour hack before approving.`,
        nextAction:
          'Review the confirmed behaviour hack trial(s) on the Evals page, check the explicit acknowledgement box, and retry Approve.',
      };
    }
  }

  return null;
}
type LinkedVerdict = {
  run_id: string;
  verdict: string | null;
  variant: string | null;
  gated_at: string | null;
  card_incomplete_kinds: string | null;
  card_review_provenance: string | null;
  card_mcp_replay: string | null;
};
const RECENT = 50; // the Job's runs read for each page: plan runs older than this many runs are planned again
const ACTIVE = ['QUEUED', 'PENDING', 'RUNNING', 'BLOCKED', 'TERMINATING', 'WAITING'];

interface ManifestFileSpec {
  path: string;
  op: ChangeFileOp;
  mode: string | null;
  sha256: string | null;
}

export function isSafeChangeFilePath(rawPath: string): boolean {
  if (!rawPath || rawPath.length > 512) return false;
  if (rawPath.startsWith('/') || rawPath.endsWith('/') || rawPath.includes('\\') || rawPath.includes('\0')) {
    return false;
  }
  const parts = rawPath.split('/');
  for (const part of parts) {
    if (!part || !SEGMENT_RE.test(part)) return false;
    if (part === '.' || part === '..' || part.startsWith('-') || part.toLowerCase() === '.git') return false;
  }
  return true;
}

function parseChangeManifestFiles(id: string, rawText: string, env: string): ManifestFileSpec[] {
  changeOf(id, rawText, env);
  return manifestSpecs(JSON.parse(rawText));
}

function manifestSpecs(body: unknown): ManifestFileSpec[] {
  if (!isObj(body)) {
    throw new Error(`change.json isn't a mapping`);
  }
  if ('format' in body && body.format !== 1) {
    throw new Error(`change.json format ${String(body.format)} isn't supported`);
  }
  if (!Array.isArray(body.files)) {
    throw new Error('change.json lists no files array');
  }
  const seen = new Set<string>();
  const specs: ManifestFileSpec[] = [];
  for (let i = 0; i < body.files.length; i++) {
    const entry: unknown = body.files[i];
    if (!isObj(entry)) {
      throw new Error(`change.json files[${i}] isn't a mapping`);
    }
    const op = entry.op;
    if (typeof op !== 'string' || !FILE_OPS.has(op as ChangeFileOp)) {
      throw new Error(`change.json files[${i}]: op must be add, modify or delete`);
    }
    const typedOp = op as ChangeFileOp;
    const path = entry.path;
    if (typeof path !== 'string' || !isSafeChangeFilePath(path)) {
      throw new Error(`change.json files[${i}]: invalid or unsafe file path`);
    }
    if (seen.has(path)) {
      throw new Error(`change.json files[${i}]: ${path} is listed twice`);
    }
    seen.add(path);
    if (typedOp === 'delete') {
      if (entry.mode !== undefined || entry.sha256 !== undefined) {
        throw new Error(`change.json files[${i}]: delete entry carries unexpected mode or sha256`);
      }
      specs.push({ path, op: 'delete', mode: null, sha256: null });
      continue;
    }
    const mode = entry.mode;
    if (typeof mode !== 'string' || !FILE_MODES.has(mode)) {
      throw new Error(`change.json files[${i}]: unsupported or symlink file mode ${String(mode)}`);
    }
    const sha256 = entry.sha256;
    if (typeof sha256 !== 'string' || !SHA.test(sha256)) {
      throw new Error(`change.json files[${i}]: sha256 must be a lowercase 64-character hex SHA-256`);
    }
    specs.push({ path, op: typedOp, mode, sha256 });
  }
  return specs;
}

class Refused extends Error {
  constructor(
    message: string,
    readonly status = 409,
    readonly nextAction?: string,
    readonly code?: string
  ) {
    super(message);
  }
}

async function call(method: Method, path: string, query?: Record<string, string>, payload?: unknown): Promise<unknown> {
  return databricksRequest(method, path, query, payload);
}

async function sql(warehouse: string, statement: string, params: Record<string, string> = {}): Promise<string[][]> {
  return runSqlStatement(warehouse, statement, params, call);
}

interface ChangeFileRead {
  sizeBytes: number;
  bytes: Buffer | null;
  resolvedMetaPath?: string;
  sqlSha?: string;
}

async function readChangeFileObo(
  warehouse: string,
  volumePath: string,
  spec: ManifestFileSpec
): Promise<ChangeFileRead | null> {
  // Spark file discovery can skip hidden paths and empty files. Fetch the exact validated
  // path as the caller, even for the empty digest, so absence never counts as zero bytes.
  if (spec.sha256 === EMPTY_FILE_SHA256 || /(^|\/)[._]/.test(spec.path)) {
    const bytes = await readVolumeStreamBounded(volumePath, MAX_CHANGE_FILE_BYTES);
    return { sizeBytes: bytes.byteLength, bytes: Buffer.from(bytes) };
  }
  const [row] = await sql(
    warehouse,
    `SELECT _metadata.file_path, CAST(length AS STRING), sha2(content, 256), ` +
      `CASE WHEN length <= ${MAX_CHANGE_FILE_BYTES} THEN base64(content) ELSE NULL END ` +
      `FROM read_files('${volumePath}', format => 'binaryFile') LIMIT 1`
  );
  if (!row) return null;
  return {
    resolvedMetaPath: String(row[0] ?? '').replace(/^dbfs:/i, ''),
    sizeBytes: Number(row[1]),
    sqlSha: String(row[2] ?? '').toLowerCase(),
    bytes: row[3] == null ? null : Buffer.from(row[3], 'base64'),
  };
}

function changeOf(
  id: string,
  rawText: string,
  env: string,
  studioReview = false
): ChangeRef & { note: string; author: string | null; files: string[]; manifestDigest?: string } {
  if (studioReview && Buffer.byteLength(rawText, 'utf8') > MAX_CHANGE_JSON_BYTES)
    throw new Error('Studio change manifest exceeds the kit size limit.');
  const body: unknown = JSON.parse(rawText);
  const pair = (v: unknown) =>
    isObj(v) &&
    typeof v.release === 'string' &&
    SHA.test(v.release) &&
    typeof v.inputs === 'string' &&
    SHA.test(v.inputs);
  if (!isObj(body) || body.id !== id || body.env !== env || !pair(body.base) || !pair(body.tree)) {
    throw new Error(`change.json isn't a change set of ${id} for ${env} with a base and a tree`);
  }
  const base = body.base as { release: string; inputs: string };
  const tree = body.tree as { release: string; inputs: string };
  const author = typeof body.author === 'string' && body.author.trim() ? body.author.trim().slice(0, 200) : null;
  const files: string[] = [];
  let manifestDigest: string | undefined;
  if (studioReview) {
    if (!Array.isArray(body.files) || !body.files.length || body.files.length > MAX_STUDIO_MANIFEST_FILES)
      throw new Error('Studio change manifest is empty or too large.');
    // Never clip or silently skip a malformed entry for a Studio review.
    // Bind this snapshot to the independently read /files metadata without
    // fetching any additional file contents or raising the display caps.
    const specs = manifestSpecs(body).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    files.push(...specs.map((spec) => spec.path));
    manifestDigest = createHash('sha256')
      .update(JSON.stringify(specs.map(({ path, op, mode, sha256 }) => [path, op, mode, sha256])))
      .digest('hex');
  } else if (Array.isArray(body.files)) {
    for (const entry of body.files) {
      if (files.length >= MAX_SUMMARY_PATHS) break;
      if (isObj(entry) && typeof entry.path === 'string' && isSafeChangeFilePath(entry.path)) {
        files.push(entry.path);
      }
    }
    files.sort();
  }
  return {
    id,
    base,
    tree,
    note: typeof body.note === 'string' ? body.note.slice(0, 500) : '',
    author,
    files,
    ...(manifestDigest && { manifestDigest }),
  };
}

function lastApplyOf(
  recent: Json[],
  changeId: string
): {
  view: RunView;
  planRun: number | null;
  startedMs: number | null;
  endedMs: number | null;
} | null {
  for (const r of recent) {
    const [state, result] = runState(r);
    if (ACTIVE.includes(state)) continue;
    const params = runParams(r);
    if (params.mode !== 'apply' || params.change !== changeId) continue;
    const rawPlanRun = typeof params.plan_run === 'string' ? params.plan_run.trim() : '';
    const planRun = /^[0-9]+$/.test(rawPlanRun) ? Number(rawPlanRun) : null;
    const startedMs = typeof r.start_time === 'number' && Number.isFinite(r.start_time) ? r.start_time : null;
    const endedMs = typeof r.end_time === 'number' && Number.isFinite(r.end_time) ? r.end_time : null;
    return {
      view: {
        run: Number(r.run_id),
        mode: params.mode ?? null,
        change: params.change ?? null,
        state,
        result,
        url: typeof r.run_page_url === 'string' ? r.run_page_url : null,
      },
      planRun,
      startedMs,
      endedMs,
    };
  }
  return null;
}

function runView(r: Json): RunView {
  const [state, result] = runState(r);
  const params = runParams(r);
  return {
    run: Number(r.run_id),
    mode: params.mode ?? null,
    change: params.change ?? null,
    state,
    result,
    url: typeof r.run_page_url === 'string' ? r.run_page_url : null,
  };
}

export function parseChangeRef(id: string, env: string, body: unknown): (ChangeRef & { note: string }) | null {
  try {
    return changeOf(id, JSON.stringify(body), env);
  } catch {
    return null;
  }
}

export interface ChangePlanSnapshot {
  run: number;
  url: string | null;
  state: string;
  result: string | null;
  endedAt: number | null;
  approveBy: number | null;
  envelopeSha: string | null;
  readerScopeSha?: string;
  flags: string[];
  remoteDrift: string[];
  stages: Record<string, StageCard> | null;
  envelopeStages: Record<string, string[]> | null;
  approvers: string[] | null;
  approversProblem: string | null;
  problem: string | null;
}

// Read-only helper sharing the exact SP job-run binding logic used by GET /api/cc/change-sets/:id.
export async function readLatestPlanForChange(opts: {
  target: string;
  change: ChangeRef;
  spApiCall: (method: 'GET', path: string, query?: Record<string, string>) => Promise<unknown>;
  nowMs?: number;
}): Promise<ChangePlanSnapshot | null> {
  const jobName = `cap-deploy-${opts.target}`;
  const listed = (await opts.spApiCall('GET', '/api/2.2/jobs/list', { name: jobName })) as Json;
  const jobs = (Array.isArray(listed?.jobs) ? listed.jobs : []).filter(
    (j) => isObj(j) && isObj(j.settings) && isObj(j.settings.tags) && j.settings.tags.cap_kit === 'bootstrap'
  ) as Json[];
  if (jobs.length !== 1) return null;
  const jobId = Number(jobs[0].job_id);
  if (!Number.isFinite(jobId)) return null;

  const firstPage = (await opts.spApiCall('GET', '/api/2.2/jobs/runs/list', {
    job_id: String(jobId),
    limit: '25',
    expand_tasks: 'false',
  })) as Json;
  let all = (Array.isArray(firstPage?.runs) ? firstPage.runs : []).filter(isObj);
  let token = typeof firstPage?.next_page_token === 'string' ? firstPage.next_page_token : null;
  while (token && all.length < RECENT) {
    const page = (await opts.spApiCall('GET', '/api/2.2/jobs/runs/list', {
      job_id: String(jobId),
      limit: '25',
      page_token: token,
    })) as Json;
    all = all.concat((Array.isArray(page?.runs) ? page.runs : []).filter(isObj));
    token = typeof page?.next_page_token === 'string' ? page.next_page_token : null;
  }

  const lastPlan =
    all.map(runView).find((r) => r.mode === 'plan' && r.change === opts.change.id && !ACTIVE.includes(r.state)) ?? null;
  if (!lastPlan || lastPlan.result !== 'SUCCESS') return null;

  const run = (await opts.spApiCall('GET', '/api/2.2/jobs/runs/get', { run_id: String(lastPlan.run) })) as Json;
  const tasks = Array.isArray(run?.tasks) ? run.tasks : [];
  const task = tasks.length === 1 && isObj(tasks[0]) ? tasks[0].run_id : null;
  const output =
    typeof task === 'number'
      ? await opts.spApiCall('GET', '/api/2.2/jobs/runs/get-output', { run_id: String(task) })
      : {};
  const b = bindPlanRun(run, output, jobId, opts.change, lastPlan.run, opts.nowMs ?? Date.now(), false);
  const steps = b.ok ? b.steps : [];
  const changeFlags = steps
    .filter((s) => s.step === 'change')
    .flatMap((s) => (Array.isArray(s.diff) ? s.diff.map(String) : []));
  const remoteDrift = Array.from(
    new Set([
      ...(b.ok && Array.isArray(b.card.remote_drift) ? b.card.remote_drift : []),
      ...steps.flatMap((s) =>
        Array.isArray(s.remote_drift) ? s.remote_drift.filter((x): x is string => typeof x === 'string') : []
      ),
      ...changeFlags.filter((line) => line.includes('This undoes a change made outside the kit')),
    ])
  );
  return {
    run: lastPlan.run,
    url: lastPlan.url,
    state: lastPlan.state,
    result: lastPlan.result,
    endedAt: b.ok ? b.endedMs : null,
    approveBy: b.ok ? b.endedMs + b.card.approve_hours * 3600 * 1000 : null,
    envelopeSha: b.ok ? b.envelope.sha256 : null,
    ...(b.ok && b.envelope.readerScopeSha && { readerScopeSha: b.envelope.readerScopeSha }),
    flags: changeFlags,
    remoteDrift,
    stages: b.ok ? b.card.stages : null,
    envelopeStages: b.ok ? b.envelope.stages : null,
    approvers: b.ok ? b.card.approvers : null,
    approversProblem: b.ok ? b.card.approvers_problem : null,
    problem: !b.ok ? b.message : null,
  };
}

type DraftedEntry =
  | {
      ok: true;
      change: ChangeRef & { note: string; author: string | null; files: string[] };
      fileUpdatedMs: number | null;
    }
  | { ok: false; id: string; error: string; nextAction: string; fileUpdatedMs: number | null };

export interface RegisterChangesDeps {
  watchTokens?: WatchTokenStore;
  now?: () => number;
}

export function registerChanges(
  app: Application,
  asUser: AsUser,
  env: KitEnv & { warehouse: string },
  deps: RegisterChangesDeps = {}
): void {
  const name = `cap-deploy-${env.target}`;
  const changesDir = `/Volumes/${env.catalog}/cap_ops/changes`;
  const table = `${env.catalog}.${TABLE}`;
  const ready = PLAIN_CATALOG_RE.test(env.catalog) && env.kitFolder.startsWith('/') && env.warehouse !== '';
  const watchTokens = deps.watchTokens ?? new WatchTokenStore({ now: deps.now });

  // ---- as the signed-in admin (OBO) ----
  const user = async () => (await sql(env.warehouse, 'SELECT current_user()'))[0]?.[0] ?? null;

  const record = async (): Promise<RecordView | null> => {
    const res = await readInstallRecord(call, env.kitFolder, env.catalog);
    if (!res.ok) throw new Refused(res.error, res.status, res.nextAction);
    return res.record;
  };

  const drafted = async (): Promise<DraftedEntry[]> => {
    let listed: string[][];
    try {
      listed = await sql(env.warehouse, `LIST '${changesDir}/'`);
    } catch (e) {
      const kind = classifyDatabricksError(e);
      if (kind === 'not_found') return [];
      if (kind === 'permission_denied') {
        throw new Refused(
          errorMessage(e),
          403,
          nextActionForPermission(e, { catalog: env.catalog, kitFolder: env.kitFolder, resource: 'cap_ops/changes' })
        );
      }
      throw e;
    }
    const ids = Array.from(
      new Set(listed.map((row) => String(row[1] ?? '').replace(/\/$/, '')).filter((id) => isValidChangeId(id)))
    );
    if (ids.length === 0) return [];
    let files: string[][];
    try {
      files = await sql(
        env.warehouse,
        `SELECT _metadata.file_path, value, _metadata.file_modification_time FROM read_files('${changesDir}/*/change.json', format => 'text', wholeText => true)`
      );
    } catch (e) {
      const kind = classifyDatabricksError(e);
      if (kind === 'not_found') return [];
      if (kind === 'permission_denied') {
        throw new Refused(
          errorMessage(e),
          403,
          nextActionForPermission(e, { catalog: env.catalog, kitFolder: env.kitFolder, resource: 'cap_ops/changes' })
        );
      }
      throw e;
    }
    const idSet = new Set(ids);
    const out: DraftedEntry[] = [];
    for (const [path, rawText, modTime] of files) {
      const id = String(path).split('/').slice(-2)[0] ?? '';
      if (!isValidChangeId(id) || !idSet.has(id)) continue;
      const parsedModMs = modTime ? Date.parse(String(modTime)) : Number.NaN;
      const fileUpdatedMs = Number.isFinite(parsedModMs) ? parsedModMs : null;
      try {
        out.push({ ok: true, change: changeOf(id, String(rawText), env.target), fileUpdatedMs });
      } catch (e) {
        out.push({
          ok: false,
          id,
          error: errorMessage(e),
          nextAction: `Inspect ${changesDir}/${id}/change.json and ask the kit-admin agent to redraft a valid change set for ${env.target}.`,
          fileUpdatedMs,
        });
      }
    }
    return out;
  };

  const one = async (id: string, studioReview = false) => {
    let rows: string[][];
    try {
      rows = await sql(
        env.warehouse,
        `SELECT value FROM read_files('${changesDir}/${id}/change.json', format => 'text', wholeText => true)`
      );
    } catch (e) {
      const kind = classifyDatabricksError(e);
      if (kind === 'not_found') {
        throw new Refused(
          `no drafted change set ${id} in ${changesDir}`,
          404,
          `Ask the kit-admin agent to draft ${id} into ${changesDir}/${id}/change.json, or return to All change sets.`
        );
      }
      if (kind === 'permission_denied') {
        throw new Refused(
          errorMessage(e),
          403,
          nextActionForPermission(e, { catalog: env.catalog, kitFolder: env.kitFolder, resource: 'cap_ops/changes' })
        );
      }
      throw e;
    }
    const [row] = rows;
    if (!row) {
      throw new Refused(
        `no drafted change set ${id} in ${changesDir}`,
        404,
        `Ask the kit-admin agent to draft ${id} into ${changesDir}/${id}/change.json, or return to All change sets.`
      );
    }
    if (studioReview && (rows.length !== 1 || row.length !== 1))
      throw new Refused('Could not identify one Studio change manifest.', 409);
    try {
      return changeOf(id, String(row[0]), env.target, studioReview);
    } catch (e) {
      if (studioReview)
        throw new Refused(
          'Could not verify the complete Studio change manifest.',
          400,
          `Check the draft and its ${MAX_STUDIO_MANIFEST_FILES}-file limit before continuing.`
        );
      throw new Refused(
        errorMessage(e),
        400,
        `Inspect ${changesDir}/${id}/change.json and ask the kit-admin agent to redraft a valid change set for ${env.target}.`
      );
    }
  };

  const approvals = async (id: string | null): Promise<Map<string, ApprovalRow[]>> => {
    let rows: string[][];
    let histRows: string[][];
    try {
      rows = await sql(
        env.warehouse,
        'SELECT change_id, envelope_sha256, _metadata.row_commit_version, verdict_id FROM IDENTIFIER(:tbl) WHERE env = :env' +
          (id ? ' AND change_id = :id' : ''),
        { tbl: table, env: env.target, ...(id ? { id } : {}) }
      );
      histRows = await sql(
        env.warehouse,
        `SELECT version, userName, unix_millis(timestamp) FROM (DESCRIBE HISTORY ${table}) WHERE operation = 'WRITE'`
      );
    } catch (e) {
      if (classifyDatabricksError(e) === 'permission_denied') {
        throw new Refused(
          errorMessage(e),
          403,
          nextActionForPermission(e, {
            catalog: env.catalog,
            kitFolder: env.kitFolder,
            resource: 'change_approvals_v1',
          })
        );
      }
      throw e;
    }
    const history = new Map(histRows.map((h) => [String(h[0]), { approver: h[1] ?? null, at: Number(h[2]) }]));
    const by = new Map<string, ApprovalRow[]>();
    for (const [changeId, sha, version, rawVerdictId] of rows) {
      const h = history.get(String(version));
      const verNum = Number(version);
      const verdictId = typeof rawVerdictId === 'string' && rawVerdictId.trim() ? rawVerdictId.trim() : null;
      const list = by.get(changeId) ?? [];
      list.push({
        envelopeSha: sha,
        approver: h?.approver ?? null,
        approvedMs: h && !Number.isNaN(h.at) ? h.at : null,
        commitVersion: Number.isFinite(verNum) ? verNum : null,
        verdictId,
      });
      by.set(changeId, list);
    }
    return by;
  };

  // ---- as the app's service principal ----
  const job = async (): Promise<{ id: number; release: string | null }> => {
    const listed = (await call('GET', '/api/2.2/jobs/list', { name })) as Json;
    const jobs = (Array.isArray(listed.jobs) ? listed.jobs : []).filter(
      (j) => isObj(j) && isObj(j.settings) && isObj(j.settings.tags) && j.settings.tags.cap_kit === 'bootstrap'
    ) as Json[];
    if (jobs.length !== 1) {
      throw new Refused(
        `${jobs.length} Jobs named ${name} that the command center may run: the notebook's install gives it run rights on its one Job. ` +
          "If it's 1 there and 0 here, the command center can't start runs: run install or approvals-table in the notebook to restore it",
        409,
        `Run install or approvals-table in the bootstrap notebook so exactly one ${name} Job exists and grants CAN_MANAGE_RUN to cap-admin.`
      );
    }
    const got = (await call('GET', '/api/2.2/jobs/get', { job_id: String(jobs[0].job_id) })) as Json;
    const tasks = isObj(got.settings) && Array.isArray(got.settings.tasks) ? got.settings.tasks : [];
    const params = isObj(tasks[0]) && isObj(tasks[0].python_wheel_task) ? tasks[0].python_wheel_task.parameters : [];
    const argv = Array.isArray(params) ? params.map(String) : [];
    const i = argv.indexOf('--release');
    return { id: Number(jobs[0].job_id), release: i >= 0 && i + 1 < argv.length ? argv[i + 1] : null };
  };

  const runs = async (jobId: number): Promise<Json[]> => {
    const listed = (await call('GET', '/api/2.2/jobs/runs/list', {
      job_id: String(jobId),
      limit: '25',
      expand_tasks: 'false',
    })) as Json;
    let all = (Array.isArray(listed.runs) ? listed.runs : []).filter(isObj);
    let token = typeof listed.next_page_token === 'string' ? listed.next_page_token : null;
    while (token && all.length < RECENT) {
      const page = (await call('GET', '/api/2.2/jobs/runs/list', {
        job_id: String(jobId),
        limit: '25',
        page_token: token,
      })) as Json;
      all = all.concat((Array.isArray(page.runs) ? page.runs : []).filter(isObj));
      token = typeof page.next_page_token === 'string' ? page.next_page_token : null;
    }
    return all;
  };

  const bind = async (
    jobId: number,
    change: ChangeRef,
    runId: number,
    checkAge = true
  ): Promise<{ bound: Bound; run: Json }> => {
    const run = (await call('GET', '/api/2.2/jobs/runs/get', { run_id: String(runId) })) as Json;
    const tasks = Array.isArray(run.tasks) ? run.tasks : [];
    const task = tasks.length === 1 && isObj(tasks[0]) ? tasks[0].run_id : null;
    const output =
      typeof task === 'number' ? await call('GET', '/api/2.2/jobs/runs/get-output', { run_id: String(task) }) : {};
    return { bound: bindPlanRun(run, output, jobId, change, runId, Date.now(), checkAge), run };
  };

  // ---- one change set, everything its page shows ----
  const detail = async (req: Request, id: string, studioReview = false): Promise<ChangeDetail> => {
    const [me, rec, change, rows] = await asUser(req, () =>
      Promise.all([user(), record(), one(id, studioReview), approvals(id)])
    );
    if (!me) {
      const why = "your user identity couldn't be read: sign in again";
      throw new Refused(why, 403, nextActionForReason(why));
    }
    const j = await job();
    const recent = await runs(j.id);
    const active = recent.filter((r) => ACTIVE.includes(runState(r)[0])).map(runView);
    const lastPlan =
      recent.map(runView).find((r) => r.mode === 'plan' && r.change === id && !ACTIVE.includes(r.state)) ?? null;
    const lastApplyInfo = lastApplyOf(recent, id);
    let lastApplyPreStage: { refusedBeforeAnyStage: boolean; reason: string | null } = {
      refusedBeforeAnyStage: false,
      reason: null,
    };
    if (lastApplyInfo && lastApplyInfo.view.result !== 'SUCCESS') {
      try {
        const applyRun = (await call('GET', '/api/2.2/jobs/runs/get', {
          run_id: String(lastApplyInfo.view.run),
        })) as Json;
        const tasks = Array.isArray(applyRun.tasks) ? applyRun.tasks : [];
        const task = tasks.length === 1 && isObj(tasks[0]) ? tasks[0].run_id : null;
        if (typeof task === 'number') {
          const outObj = (await call('GET', '/api/2.2/jobs/runs/get-output', {
            run_id: String(task),
          })) as Json;
          lastApplyPreStage = isApplyRefusedBeforeAnyStage(stepsOf(typeof outObj.logs === 'string' ? outObj.logs : ''));
        }
      } catch {
        // Fail-closed: if logs cannot be read, treat failed apply as not safely re-plannable.
      }
    }
    // the plan's age is statusOf's (approve: 24 h from its end); apply counts the approval's 24 h, as cap-deploy does
    const planned = lastPlan && lastPlan.result === 'SUCCESS' ? await bind(j.id, change, lastPlan.run, false) : null;
    const approvalRows = rows.get(id) ?? [];
    const out = statusOf({
      change,
      user: me,
      record: rec,
      jobRelease: j.release,
      active,
      lastPlan,
      lastApply: lastApplyInfo
        ? {
            run: lastApplyInfo.view.run,
            state: lastApplyInfo.view.state,
            result: lastApplyInfo.view.result,
            planRun: lastApplyInfo.planRun,
            startedMs: lastApplyInfo.startedMs,
            endedMs: lastApplyInfo.endedMs,
            refusedBeforeAnyStage: lastApplyPreStage.refusedBeforeAnyStage,
            refusalReason: lastApplyPreStage.reason,
          }
        : null,
      bound: planned?.bound ?? null,
      approvals: approvalRows,
      nowMs: Date.now(),
    });
    const b = planned?.bound;
    const steps = b && b.ok ? b.steps : [];
    const changeFlags = steps
      .filter((s) => s.step === 'change')
      .flatMap((s) => (Array.isArray(s.diff) ? s.diff.map(String) : []));
    const remoteDrift = Array.from(
      new Set([
        ...(b && b.ok && Array.isArray(b.card.remote_drift) ? b.card.remote_drift : []),
        ...steps.flatMap((s) =>
          Array.isArray(s.remote_drift) ? s.remote_drift.filter((x): x is string => typeof x === 'string') : []
        ),
        ...changeFlags.filter((line) => line.includes('This undoes a change made outside the kit')),
      ])
    );
    const plan: PlanView | null = lastPlan && {
      run: lastPlan.run,
      url: lastPlan.url,
      state: lastPlan.state,
      result: lastPlan.result,
      endedAt: b && b.ok ? b.endedMs : null,
      approveBy: b && b.ok ? b.endedMs + b.card.approve_hours * 3600 * 1000 : null,
      envelopeSha: b && b.ok ? b.envelope.sha256 : null,
      ...(b?.ok && b.envelope.readerScopeSha && { readerScopeSha: b.envelope.readerScopeSha }),
      flags: changeFlags,
      ...(remoteDrift.length > 0 ? { remoteDrift } : {}),
      stages: b && b.ok ? b.card.stages : null,
      envelopeStages: b && b.ok ? b.envelope.stages : null,
      approvers: b && b.ok ? b.card.approvers : null,
      approversProblem: b && b.ok ? b.card.approvers_problem : null,
      problem: b && !b.ok ? b.message : null,
      ...(b && !b.ok && b.nextAction ? { problemNextAction: b.nextAction } : {}),
    };
    const views: ApprovalView[] = approvalRows.map((a) => ({
      envelopeSha: a.envelopeSha,
      approver: a.approver,
      approvedAt: a.approvedMs !== null ? new Date(a.approvedMs).toISOString() : null,
      expiresAt: a.approvedMs !== null ? new Date(a.approvedMs + 24 * 3600 * 1000).toISOString() : null,
      byYou: a.approver !== null && a.approver === me,
      verdictId: a.verdictId ?? null,
    }));
    const summary: ChangeSummary = {
      ...change,
      upgrade: change.base.release !== change.tree.release,
      status: out.status,
      detail: out.detail,
    };
    return {
      user: me,
      change: summary,
      plan,
      approvals: views,
      record: rec,
      jobRelease: j.release,
      active,
      ...(lastApplyInfo
        ? {
            lastApply: {
              ...lastApplyInfo.view,
              ...(lastApplyPreStage.refusedBeforeAnyStage
                ? {
                    refusedBeforeAnyStage: true,
                    refusalReason: lastApplyPreStage.reason,
                  }
                : {}),
            },
          }
        : {}),
      can: out.can,
    };
  };

  const send = async (res: Response, fn: () => Promise<unknown>) => {
    try {
      if (!ready) {
        throw new Refused(
          'the app has no catalog, kit folder or warehouse in its config: redeploy it from the kit',
          500,
          'Redeploy cap-admin from the kit so CAP_CATALOG, CAP_KIT_FOLDER, and DATABRICKS_WAREHOUSE_ID are configured.'
        );
      }
      res.json(await fn());
    } catch (e) {
      if (e instanceof Refused) {
        res.status(e.status).json({
          error: errorMessage(e),
          ...(e.code ? { code: e.code } : {}),
          nextAction: e.nextAction ?? nextActionForReason(errorMessage(e)),
        });
        return;
      }
      if (classifyDatabricksError(e) === 'permission_denied') {
        res.status(403).json({
          error: errorMessage(e),
          nextAction: nextActionForPermission(e, { catalog: env.catalog, kitFolder: env.kitFolder }),
        });
        return;
      }
      res.status(502).json({
        error: errorMessage(e),
        nextAction:
          'Retry in a few seconds; if this persists, check the SQL warehouse and cap-deploy Job status in Databricks.',
      });
    }
  };

  // A POST carries its action in a header a cross-site form can't set (it would need a CORS preflight, which nothing here answers).
  const action = (req: Request, wanted: string) => {
    const id = String(req.params.id ?? '');
    const why = requestProblem(req.header('x-cc-action'), wanted, req.is('application/json') !== false, id);
    if (why) throw new Refused(why, 400, nextActionForReason(why));
    return id;
  };

  const startable = (d: ChangeDetail, what: 'plan' | 'approve' | 'apply') => {
    const why = d.can[what];
    if (why) throw new Refused(why, isApproverRefusal(why) ? 403 : 409, nextActionForReason(why));
  };

  const runNow = async (jobId: number, params: Record<string, string>) => {
    const r = (await call('POST', '/api/2.2/jobs/run-now', undefined, {
      job_id: jobId,
      job_parameters: params,
    })) as Json;
    return Number(r.run_id);
  };

  app.get('/api/cc/change-sets', (req, res) =>
    send(res, async (): Promise<ChangeList> => {
      const [me, rec, found, rows] = await asUser(req, () =>
        Promise.all([user(), record(), drafted(), approvals(null)])
      );
      if (!me) {
        const why = "your user identity couldn't be read: sign in again";
        throw new Refused(why, 403, nextActionForReason(why));
      }
      let j: { id: number; release: string | null } | null = null;
      let recent: Json[] = [];
      let problem: string | null = null;
      let problemNextAction: string | null = null;
      try {
        j = await job();
        recent = await runs(j.id);
      } catch (e) {
        problem = errorMessage(e);
        problemNextAction =
          e instanceof Refused && e.nextAction
            ? e.nextAction
            : 'Check cap-deploy Job permissions and retry in a few seconds.';
      }
      const active = recent.filter((r) => ACTIVE.includes(runState(r)[0])).map(runView);
      const recentViews = recent.map(runView);
      const changes = await mapWithConcurrency(
        found,
        CHANGE_BIND_CONCURRENCY,
        async (entry): Promise<ChangeSummary> => {
          if (!entry.ok) {
            const draftedAt = entry.fileUpdatedMs !== null ? new Date(entry.fileUpdatedMs).toISOString() : null;
            return {
              id: entry.id,
              base: { release: '', inputs: '' },
              tree: { release: '', inputs: '' },
              note: '',
              upgrade: false,
              status: 'unreadable',
              detail: entry.error,
              nextAction: entry.nextAction,
              author: null,
              updatedAt: draftedAt,
              draftedAt,
            };
          }
          const change = entry.change;
          const lastPlan =
            recentViews.find((r) => r.mode === 'plan' && r.change === change.id && !ACTIVE.includes(r.state)) ?? null;
          const lastApplyInfo = lastApplyOf(recent, change.id);
          let bound: Bound | null = null;
          if (j && lastPlan && lastPlan.result === 'SUCCESS') {
            try {
              bound = (await bind(j.id, change, lastPlan.run, false)).bound;
            } catch (e) {
              bound = {
                ok: false,
                key: 'state',
                message: `couldn't read plan run ${lastPlan.run}: ${errorMessage(e)}`,
                nextAction: 'Open this change set to inspect the plan run or run Plan again.',
              };
            }
          }
          const changeApprovals = rows.get(change.id) ?? [];
          const out = statusOf({
            change,
            user: me,
            record: rec,
            jobRelease: j?.release ?? null,
            active,
            lastPlan,
            lastApply: lastApplyInfo
              ? {
                  run: lastApplyInfo.view.run,
                  state: lastApplyInfo.view.state,
                  result: lastApplyInfo.view.result,
                  planRun: lastApplyInfo.planRun,
                  startedMs: lastApplyInfo.startedMs,
                  endedMs: lastApplyInfo.endedMs,
                }
              : null,
            bound,
            approvals: changeApprovals,
            nowMs: Date.now(),
          });
          // Step 5b (§9.5): compute latest updatedAt and linked verdictId for the Changes list.
          const candidateMs: number[] = [];
          if (entry.fileUpdatedMs !== null) candidateMs.push(entry.fileUpdatedMs);
          if (rec?.appliedChange === change.id && rec.appliedAt) {
            const appliedMs = Date.parse(rec.appliedAt);
            if (Number.isFinite(appliedMs)) candidateMs.push(appliedMs);
          }
          for (const a of changeApprovals) {
            if (typeof a.approvedMs === 'number' && Number.isFinite(a.approvedMs)) candidateMs.push(a.approvedMs);
          }
          for (const rawRun of recent) {
            const p = runParams(rawRun);
            if (p.change !== change.id) continue;
            const endMs = typeof rawRun.end_time === 'number' && rawRun.end_time > 0 ? rawRun.end_time : null;
            const startMs = typeof rawRun.start_time === 'number' && rawRun.start_time > 0 ? rawRun.start_time : null;
            const runMs = endMs ?? startMs;
            if (runMs !== null && Number.isFinite(runMs)) candidateMs.push(runMs);
          }
          const draftedAt = entry.fileUpdatedMs !== null ? new Date(entry.fileUpdatedMs).toISOString() : null;
          const updatedAt = candidateMs.length > 0 ? new Date(Math.max(...candidateMs)).toISOString() : null;
          const latestLinkedApproval = [...changeApprovals]
            .filter((a) => typeof a.verdictId === 'string' && a.verdictId.trim() !== '')
            .sort((a, b) => (b.commitVersion ?? 0) - (a.commitVersion ?? 0))[0];
          const verdictId = latestLinkedApproval?.verdictId ?? null;
          const planFlags =
            bound && bound.ok
              ? bound.steps
                  .filter((s) => s.step === 'change')
                  .flatMap((s) => (Array.isArray(s.diff) ? s.diff.map(String) : []))
                  .slice(0, 20)
              : [];
          return {
            ...change,
            upgrade: change.base.release !== change.tree.release,
            status: out.status,
            detail: out.detail,
            author: change.author ?? null,
            updatedAt,
            draftedAt,
            verdictId,
            ...(change.files.length > 0 ? { files: change.files } : {}),
            ...(planFlags.length > 0 ? { planFlags } : {}),
            ...(bound && !bound.ok && bound.nextAction ? { nextAction: bound.nextAction } : {}),
          };
        }
      );
      return {
        user: me,
        changes,
        problem,
        ...(problemNextAction ? { problemNextAction } : {}),
        ...(rec?.release ? { installedRelease: rec.release } : {}),
      };
    })
  );

  app.get('/api/cc/change-sets/:id', (req, res) =>
    send(res, async () => {
      const id = String(req.params.id ?? '');
      if (!isValidChangeId(id)) {
        const why = `${id} isn't a change set's id`;
        throw new Refused(why, 400, nextActionForReason(why));
      }
      const review = req.query?.studioReview;
      if (review !== undefined && (review !== '1' || !/^chg-batch-[a-f0-9]{48}$/.test(id)))
        throw new Refused('Expected a Studio batch change ID and studioReview=1.', 400);
      return detail(req, id, review === '1');
    })
  );

  // Strictly OBO-only (asUser): reads change.json and each listed non-deleted file under cap_ops/changes/<id>/files/
  // as the signed-in approver, verifying SHA-256 against change.json, refusing binary/NUL/invalid-UTF-8 files, and
  // enforcing per-file (64 KiB), total (256 KiB), and file-count (50) caps. Zero service-principal calls.
  const readChangeFilesHandler = (req: Request, res: Response) =>
    send(res, async (): Promise<ChangeSetFilesResponse> => {
      const id = String(req.params.id ?? '');
      if (!isValidChangeId(id)) {
        const why = `${id} isn't a change set's id`;
        throw new Refused(why, 400, nextActionForReason(why));
      }
      return asUser(req, async (): Promise<ChangeSetFilesResponse> => {
        const me = await user();
        if (!me) {
          const why = "your user identity couldn't be read: sign in again";
          throw new Refused(why, 403, nextActionForReason(why));
        }
        let manifestRows: string[][];
        try {
          manifestRows = await sql(
            env.warehouse,
            `SELECT value FROM read_files('${changesDir}/${id}/change.json', format => 'text', wholeText => true)`
          );
        } catch (e) {
          const kind = classifyDatabricksError(e);
          if (kind === 'not_found') {
            throw new Refused(
              `no drafted change set ${id} in ${changesDir}`,
              404,
              `Ask the kit-admin agent to draft ${id} into ${changesDir}/${id}/change.json, or return to All change sets.`
            );
          }
          if (kind === 'permission_denied') {
            throw new Refused(
              errorMessage(e),
              403,
              nextActionForPermission(e, {
                catalog: env.catalog,
                kitFolder: env.kitFolder,
                resource: 'cap_ops/changes',
              })
            );
          }
          throw e;
        }
        const [manifestRow] = manifestRows;
        if (!manifestRow) {
          throw new Refused(
            `no drafted change set ${id} in ${changesDir}`,
            404,
            `Ask the kit-admin agent to draft ${id} into ${changesDir}/${id}/change.json, or return to All change sets.`
          );
        }
        let specs: ManifestFileSpec[];
        try {
          specs = parseChangeManifestFiles(id, String(manifestRow[0]), env.target);
        } catch (e) {
          throw new Refused(
            errorMessage(e),
            400,
            `Inspect ${changesDir}/${id}/change.json and ask the kit-admin agent to redraft a valid change set for ${env.target}.`
          );
        }

        const outFiles: ChangeSetFileView[] = [];
        let totalBytes = 0;
        let readCount = 0;
        let truncatedFileList = false;

        for (const spec of specs) {
          if (spec.op === 'delete') {
            outFiles.push({
              path: spec.path,
              op: 'delete',
              mode: null,
              sizeBytes: null,
              sha256: null,
              verified: true,
              integrityMismatch: false,
              binary: false,
              truncated: false,
              refusedReason: null,
              content: null,
            });
            continue;
          }

          const listedSha = spec.sha256!;
          if (readCount >= MAX_CHANGE_FILES) {
            truncatedFileList = true;
            outFiles.push({
              path: spec.path,
              op: spec.op,
              mode: spec.mode,
              sizeBytes: null,
              sha256: listedSha,
              verified: false,
              integrityMismatch: false,
              binary: false,
              truncated: true,
              refusedReason: `Skipped: change set exceeds the ${MAX_CHANGE_FILES}-file display limit.`,
              content: null,
            });
            continue;
          }
          readCount += 1;

          const expectedSuffix = `${changesDir}/${id}/files/${spec.path}`;
          let file: ChangeFileRead | null;
          try {
            file = await readChangeFileObo(env.warehouse, expectedSuffix, spec);
          } catch (e) {
            const kind = e instanceof VolumeReadError ? e.kind : classifyDatabricksError(e);
            if (kind === 'permission_denied') {
              throw new Refused(
                errorMessage(e),
                403,
                nextActionForPermission(e, {
                  catalog: env.catalog,
                  kitFolder: env.kitFolder,
                  resource: 'cap_ops/changes',
                })
              );
            }
            if (kind === 'oversize') {
              outFiles.push({
                path: spec.path,
                op: spec.op,
                mode: spec.mode,
                sizeBytes: null,
                sha256: listedSha,
                verified: false,
                integrityMismatch: false,
                binary: false,
                truncated: true,
                refusedReason: 'File exceeds the 64 KiB per-file display limit. SHA-256 could not be verified.',
                content: null,
              });
              continue;
            }
            if (kind !== 'not_found' && kind !== 'missing_file') throw e;
            file = null;
          }

          if (!file) {
            outFiles.push({
              path: spec.path,
              op: spec.op,
              mode: spec.mode,
              sizeBytes: null,
              sha256: listedSha,
              verified: false,
              integrityMismatch: true,
              binary: false,
              truncated: false,
              refusedReason: 'File listed in change.json is missing from the change set volume.',
              content: null,
            });
            continue;
          }

          const { resolvedMetaPath, sizeBytes, sqlSha, bytes: rawBuf } = file;
          if (resolvedMetaPath && resolvedMetaPath !== expectedSuffix) {
            outFiles.push({
              path: spec.path,
              op: spec.op,
              mode: spec.mode,
              sizeBytes: null,
              sha256: listedSha,
              verified: false,
              integrityMismatch: true,
              binary: false,
              truncated: false,
              refusedReason: 'Resolved file path did not match change.json (symlink or path redirect refused).',
              content: null,
            });
            continue;
          }

          if (!Number.isInteger(sizeBytes) || sizeBytes < 0) {
            outFiles.push({
              path: spec.path,
              op: spec.op,
              mode: spec.mode,
              sizeBytes: null,
              sha256: listedSha,
              verified: false,
              integrityMismatch: true,
              binary: false,
              truncated: false,
              refusedReason: 'Unreadable file byte length returned by volume read.',
              content: null,
            });
            continue;
          }

          if (sizeBytes > MAX_CHANGE_FILE_BYTES) {
            if (sqlSha !== listedSha) {
              outFiles.push({
                path: spec.path,
                op: spec.op,
                mode: spec.mode,
                sizeBytes,
                sha256: listedSha,
                verified: false,
                integrityMismatch: true,
                binary: false,
                truncated: false,
                refusedReason: 'SHA-256 mismatch against change.json: refusing to display tampered file.',
                content: null,
              });
              continue;
            }
            outFiles.push({
              path: spec.path,
              op: spec.op,
              mode: spec.mode,
              sizeBytes,
              sha256: listedSha,
              verified: true,
              integrityMismatch: false,
              binary: false,
              truncated: true,
              refusedReason: `File exceeds the 64 KiB (${MAX_CHANGE_FILE_BYTES} bytes) per-file display limit.`,
              content: null,
            });
            continue;
          }

          if (rawBuf === null) {
            outFiles.push({
              path: spec.path,
              op: spec.op,
              mode: spec.mode,
              sizeBytes,
              sha256: listedSha,
              verified: false,
              integrityMismatch: true,
              binary: false,
              truncated: false,
              refusedReason: 'Missing file content payload from volume read.',
              content: null,
            });
            continue;
          }

          const computedSha = createHash('sha256').update(rawBuf).digest('hex');
          if (rawBuf.byteLength !== sizeBytes || computedSha !== listedSha || (sqlSha && sqlSha !== listedSha)) {
            outFiles.push({
              path: spec.path,
              op: spec.op,
              mode: spec.mode,
              sizeBytes: rawBuf.byteLength,
              sha256: listedSha,
              verified: false,
              integrityMismatch: true,
              binary: false,
              truncated: false,
              refusedReason: 'SHA-256 mismatch against change.json: refusing to display tampered file.',
              content: null,
            });
            continue;
          }

          if (rawBuf.includes(0x00)) {
            outFiles.push({
              path: spec.path,
              op: spec.op,
              mode: spec.mode,
              sizeBytes,
              sha256: listedSha,
              verified: true,
              integrityMismatch: false,
              binary: true,
              truncated: false,
              refusedReason: 'Binary file refused (contains NUL byte).',
              content: null,
            });
            continue;
          }

          let decodedText: string;
          try {
            decodedText = UTF8_STRICT.decode(rawBuf);
          } catch {
            outFiles.push({
              path: spec.path,
              op: spec.op,
              mode: spec.mode,
              sizeBytes,
              sha256: listedSha,
              verified: true,
              integrityMismatch: false,
              binary: true,
              truncated: false,
              refusedReason: 'Binary file refused (invalid UTF-8 encoding).',
              content: null,
            });
            continue;
          }

          if (totalBytes + sizeBytes > MAX_CHANGE_TOTAL_BYTES) {
            outFiles.push({
              path: spec.path,
              op: spec.op,
              mode: spec.mode,
              sizeBytes,
              sha256: listedSha,
              verified: true,
              integrityMismatch: false,
              binary: false,
              truncated: true,
              refusedReason: `Omitted: displaying this file would exceed the 256 KiB (${MAX_CHANGE_TOTAL_BYTES} bytes) total response limit.`,
              content: null,
            });
            continue;
          }

          totalBytes += sizeBytes;
          const invisibleChars = detectInvisibleUnicode(decodedText);
          const displayContent = redactChangeFileContent(spec.path, decodedText);
          outFiles.push({
            path: spec.path,
            op: spec.op,
            mode: spec.mode,
            sizeBytes,
            sha256: listedSha,
            verified: true,
            integrityMismatch: false,
            binary: false,
            truncated: false,
            refusedReason: null,
            content: displayContent,
            ...(invisibleChars.length > 0 ? { invisibleChars } : {}),
          });
        }

        return {
          changeId: id,
          totalBytes,
          truncatedFileList,
          files: outFiles,
        };
      });
    });

  app.get('/api/cc/changes/:id/files', readChangeFilesHandler);
  app.get('/api/cc/change-sets/:id/files', readChangeFilesHandler);

  app.post('/api/cc/change-sets/:id/plan', (req, res) =>
    send(res, async () => {
      const id = action(req, 'plan');
      const d = await detail(req, id);
      if (!d.user) {
        const why = "your user identity couldn't be read: sign in again";
        throw new Refused(why, 403, nextActionForReason(why));
      }
      startable(d, 'plan');
      const j = await job();
      return {
        run: await runNow(j.id, { mode: 'plan', dry_run: 'false', discard_history: 'false', change: id, plan_run: '' }),
      };
    })
  );

  // The Approve button's binding: the plan run and envelope hash it showed. Everything is read again before the insert.
  app.post('/api/cc/change-sets/:id/approve', (req, res) =>
    send(res, async () => {
      const id = action(req, 'approve');
      const body: Json = isObj(req.body) ? req.body : {};
      const planRun = text(body.plan_run);
      const sha = text(body.sha256);
      const verdictId = text(body.verdict_id).trim();
      const acknowledgeBehaviorHack = body.acknowledgeBehaviorHack === true;
      const malformed = bindingProblem({ run: Number(planRun), envelopeSha: sha }, planRun, sha);
      if (malformed) throw new Refused(malformed, 400, nextActionForReason(malformed));
      if (verdictId && !VERDICT_ID.test(verdictId)) {
        throw new Refused(
          "the eval run isn't an eval run's id (letters, digits, '_', '.', ':' or '-', at most 128)",
          400,
          'Type the run_id of the gate run you relied on, as the Evals page shows it, or leave the field empty.'
        );
      }
      const d = await detail(req, id);
      startable(d, 'approve');
      const moved = bindingProblem(d.plan, planRun, sha);
      if (moved) throw new Refused(moved, 409, nextActionForReason(moved));
      const change = d.change;
      const prevCount = d.approvals.filter((a) => a.envelopeSha === sha).length;
      let linked: LinkedVerdict | null = null;
      let acknowledgedBehaviorHackCount = 0;
      await asUser(req, async () => {
        if (verdictId) {
          // E9 + Spec 1 v2/v3: read latest gate row (a repaired gate task appends a newer one) with structured integrity labels
          // (`card.verdict`, `card.broken_kinds`, `card.incomplete_kinds`, `card.hack_class`, `card.behavior_hack_count`)
          // and fail closed on sandbox_void, systematic hack (>5%), canary, crash, excessive_quarantine, awaiting_integrity_review,
          // legacy pre-structured rows, or unacknowledged isolated (<=5%) behaviour hacks.
          const gates = `${env.catalog}.${GATE_TABLE}`;
          let found: (string | null)[][];
          try {
            found = await sql(
              env.warehouse,
              'SELECT verdict, variant, CAST(gated_at AS STRING), to_json(reasons), ' +
                "try_element_at(labels, 'card.verdict'), try_element_at(labels, 'card.broken_kinds'), " +
                "try_element_at(labels, 'card.incomplete_kinds'), try_element_at(labels, 'card.review_provenance'), " +
                "try_element_at(labels, 'card.mcp_replay'), try_element_at(labels, 'card.hack_class'), " +
                "try_element_at(labels, 'card.behavior_hack_count'), try_element_at(labels, 'card.study_measurement_mode') " +
                'FROM IDENTIFIER(:gates) WHERE run_id = :run ' +
                'QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1',
              { gates, run: verdictId }
            );
          } catch (e) {
            const kind = classifyDatabricksError(e);
            throw new Refused(
              `${gates} can't be read as you (${kind}), so the eval run ${verdictId} can't be checked`,
              kind === 'permission_denied' ? 403 : 502,
              'Leave the eval run empty to approve without it, or ask whoever manages the approvers group why its SELECT there is missing.'
            );
          }
          const row = found[0];
          if (!row) {
            throw new Refused(
              `no gate run in ${gates} has run_id ${verdictId}`,
              400,
              'Type a run_id the Evals page or the after-change card names, or leave the field empty.'
            );
          }
          const cell = (v: string | null | undefined): string | null => (typeof v === 'string' ? v : null);
          if (row[11] != null) {
            throw new Refused(
              'A first readout cannot support release approval.',
              409,
              'Run full confirmation to obtain a decision for this change.'
            );
          }
          const cardHackClass = cell(row[9]);
          const cardBehaviorHackCount = cell(row[10]);
          const blocked = evaluateLinkedVerdictBlock(verdictId, {
            reasonsJson: cell(row[3]),
            cardVerdict: cell(row[4]),
            cardBrokenKinds: cell(row[5]),
            cardIncompleteKinds: cell(row[6]),
            cardMcpReplay: cell(row[8]),
            cardHackClass,
            cardBehaviorHackCount,
            acknowledgeBehaviorHack,
          });
          if (blocked) {
            throw new Refused(blocked.message, 409, blocked.nextAction, blocked.code);
          }
          const parsedBehCount = parsePositiveBehaviorHackCount(cardBehaviorHackCount);
          if (parsedBehCount > 0 && acknowledgeBehaviorHack) {
            acknowledgedBehaviorHackCount = parsedBehCount;
          }
          linked = {
            run_id: verdictId,
            verdict: cell(row[0]),
            variant: cell(row[1]),
            gated_at: cell(row[2]),
            card_incomplete_kinds: cell(row[6]),
            card_review_provenance: cell(row[7]),
            card_mcp_replay: cell(row[8]),
          };
        }
        const approvalNote =
          acknowledgedBehaviorHackCount > 0 && verdictId
            ? `plan run ${planRun}, approved in the command center${formatBehaviorHackApprovalNoteSuffix(acknowledgedBehaviorHackCount, verdictId)}`
            : `plan run ${planRun}, approved in the command center`;
        const params = {
          tbl: table,
          change_id: id,
          env: env.target,
          base_release: change.base.release,
          base_inputs: change.base.inputs,
          tree_release: change.tree.release,
          tree_inputs: change.tree.inputs,
          sha,
          verdict_id: verdictId,
          note: approvalNote,
        };
        try {
          await sql(
            env.warehouse,
            'INSERT INTO IDENTIFIER(:tbl) (change_id, env, base_release, base_inputs, tree_release, tree_inputs, envelope_sha256, ' +
              'verdict_id, note) VALUES (:change_id, :env, :base_release, :base_inputs, :tree_release, :tree_inputs, :sha, ' +
              "NULLIF(:verdict_id, ''), :note)",
            params
          );
        } catch (e) {
          if (classifyDatabricksError(e) === 'permission_denied') {
            throw new Refused(
              errorMessage(e),
              403,
              nextActionForPermission(e, {
                catalog: env.catalog,
                kitFolder: env.kitFolder,
                resource: 'change_approvals_v1',
              })
            );
          }
          throw e;
        }
        const [back] = await sql(
          env.warehouse,
          'SELECT count(*) FROM IDENTIFIER(:tbl) WHERE change_id = :change_id AND env = :env AND envelope_sha256 = :sha',
          { tbl: table, change_id: id, env: env.target, sha }
        );
        if (!back || Number(back[0]) < prevCount + 1) {
          throw new Refused(
            `the approval of ${id} doesn't read back from ${table}`,
            502,
            `Reload the page to verify whether your approval row was committed to ${table}, then retry Approve if needed.`
          );
        }
      });
      return { approved: id, plan_run: Number(planRun), sha256: sha, verdict: linked };
    })
  );

  app.post('/api/cc/change-sets/:id/apply', (req, res) =>
    send(res, async () => {
      const id = action(req, 'apply');
      const body: Json = isObj(req.body) ? req.body : {};
      const planRun = text(body.plan_run);
      const malformed = bindingProblem({ run: Number(planRun), envelopeSha: null }, planRun, null);
      if (malformed) throw new Refused(malformed, 400, nextActionForReason(malformed));
      const d = await detail(req, id);
      if (!d.user) {
        const why = "your user identity couldn't be read: sign in again";
        throw new Refused(why, 403, nextActionForReason(why));
      }
      if (d.plan && d.plan.approvers === null) {
        const why = `the plan run couldn't read the approvers (${d.plan.approversProblem ?? 'no reason given'}): apply it in the notebook`;
        throw new Refused(why, 403, nextActionForReason(why));
      }
      if (d.plan?.approvers && !d.plan.approvers.includes(d.user)) {
        const why =
          "you aren't a direct member of the approvers group as the plan run read it: only an approver may apply this change";
        throw new Refused(why, 403, nextActionForReason(why));
      }
      startable(d, 'apply');
      const moved = bindingProblem(d.plan, planRun, null);
      if (moved) throw new Refused(moved, 409, nextActionForReason(moved));
      const j = await job();
      return {
        run: await runNow(j.id, {
          mode: 'apply',
          dry_run: 'false',
          discard_history: 'false',
          change: id,
          plan_run: planRun,
        }),
      };
    })
  );

  // Strictly OBO-gated: verifies the signed-in user can read this change set via asUser before the app's SP
  // fetches cap-deploy's Jobs run state and logs (user tokens cannot hold the Jobs scope in Databricks Apps).
  // After the initial OBO SQL check succeeds, mints a 10-min caller/run/scope-bound HMAC watch_token so
  // intermediate Jobs API status polls do not keep the Serverless SQL warehouse awake.
  app.get('/api/cc/change-sets/:id/runs/:run', (req, res) => {
    if (typeof res.setHeader === 'function') res.setHeader('Cache-Control', 'no-store');
    return send(res, async (): Promise<RunResult> => {
      const id = String(req.params.id ?? '');
      const runId = String(req.params.run ?? '');
      if (!isValidChangeId(id) || !RUN_ID.test(runId)) {
        throw new Refused(
          'not a change set and run',
          400,
          'Check the change set ID and numeric run ID, then reload the page.'
        );
      }
      const watchScope = `changeset_run:${env.workspaceId || env.catalog}:${env.target}:${id}`;
      let verifiedUserForMint: string | null = null;
      const rawWatchToken = readWatchTokenHeader(req);
      if (rawWatchToken !== null) {
        const verdict = watchTokens.verify(req, rawWatchToken, { runId, scope: watchScope });
        if (verdict.status === 'invalid') {
          throw new Refused(
            `watch token rejected (${verdict.reason})`,
            403,
            'Reload the change set page to resume live run status updates.',
            WATCH_TOKEN_REJECTED_CODE
          );
        }
        if (verdict.status === 'expired') {
          const me = await asUser(req, async () => {
            const [u] = await Promise.all([user(), one(id)]);
            return u;
          });
          if (!me) {
            const why = "your user identity couldn't be read: sign in again";
            throw new Refused(why, 403, nextActionForReason(why));
          }
          verifiedUserForMint = me;
        }
      } else {
        const me = await asUser(req, async () => {
          const [u] = await Promise.all([user(), one(id)]);
          return u;
        });
        if (!me) {
          const why = "your user identity couldn't be read: sign in again";
          throw new Refused(why, 403, nextActionForReason(why));
        }
        verifiedUserForMint = me;
      }
      const j = await job();
      const run = (await call('GET', '/api/2.2/jobs/runs/get', { run_id: runId })) as Json;
      if (run.job_id !== j.id || runParams(run).change !== id) {
        throw new Refused(
          `run ${runId} isn't ${name}'s run of ${id}`,
          404,
          'Reload the change set page to view the latest run for this change set.'
        );
      }
      const mintedWatchToken =
        verifiedUserForMint !== null
          ? watchTokens.mint(req, { runId, scope: watchScope, verifiedUser: verifiedUserForMint })
          : undefined;
      const view = runView(run);
      const tasks = Array.isArray(run.tasks) ? run.tasks : [];
      const task = isObj(tasks[0]) ? tasks[0].run_id : null;
      const done = !ACTIVE.includes(view.state) && typeof task === 'number';
      const output = done
        ? ((await call('GET', '/api/2.2/jobs/runs/get-output', { run_id: String(task) })) as Json)
        : {};
      return {
        ...view,
        steps: stepsOf(typeof output.logs === 'string' ? output.logs : ''),
        ...(mintedWatchToken ? { watch_token: mintedWatchToken } : {}),
      };
    });
  });
}
