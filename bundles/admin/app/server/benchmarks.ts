// Benchmark Wizard routes (S6b): upload or pick example sessions, normalize via cap-benchmark-intake,
// preview generation cost with server-recomputed digest confirmation, start cap-benchmark-generate, and watch run status.
//
// Identity & grant boundaries:
// - Raw uploads and caller-owned task-staging reads use OBO `files.files` scope via verified
//   getExecutionContext().client.config.authenticate(headers) + global fetch, NEVER falling back to the app SP
//   and NEVER logging or returning auth headers or payloads. Zero volume grants on cap-admin's SP.
// - Never passes `overwrite` on GET calls (Databricks Files API accepts it on PUT only).
// - `created_by` comes strictly from verified OBO identity (SELECT current_user(), fallback x-forwarded-email), never client input.
// - Starting and watching cap-benchmark-intake / cap-benchmark-generate runs uses cap-admin's SP (CAN_MANAGE_RUN via
//   cap-benchmark-runners-<env>, S6a), strictly scoped to those two Job names only.

import { createHash, randomBytes } from 'node:crypto';
import { isStudioTaskRepo } from '../shared/studio-task-repo';
import { failedProofResult } from '../shared/studio-operations';
import type { Readable } from 'node:stream';
import { getCallerContext, getExecutionContext } from '@databricks/appkit';
import type { Application, Request, Response } from 'express';
import {
  MAX_PREVIEW_FILE_BYTES,
  MAX_PREVIEW_HIDDEN_FILES,
  MAX_UPLOAD_BYTES,
  MODEL_NAME_RE,
  PLAIN_CATALOG_RE,
  RUN_ID_RE,
  SAFE_HIDDEN_FILENAME_RE,
  SHA256_RE,
  csrfProblem,
  generatedDirVolumePath,
  intakeIdempotencyToken,
  parseGenerateLogs,
  parseGeneratedReportJson,
  parseIntakeLogs,
  parsePricesYaml,
  previewDigestOf,
  scrubAndBoundPreviewFile,
  scrubIntakeMetadata,
  stagingVolumePath,
  validateGenerateInput,
  validateIngestInput,
  validateProveUploadedInput,
  type ValidatedProveUploaded,
  validateTaskPreviewQuery,
  validateUploadInput,
  verifyPreviewDigest,
  workspaceSessionReference,
} from './benchmark-logic';
import { ActionRefused, resolveCurrentUserObo, verifyApproverObo } from './actions/broker';
import { stagingUserHashOf } from './skills-staging';
import type { StagedTaskStore } from './tasks-staging';
import {
  adoptionProofQuery,
  ProofNotStarted,
  stagedDispatch,
  studioDispatch,
  studioDispatchIds,
  studioProofId,
  studioProofInput,
  studioProofQuery,
  type CheckFailedStudioProof,
  type InspectStudioProof,
  type FindStudioProof,
  type ProveForStudio,
  type StudioProofInput,
  type UnsubmittedForStudio,
} from './studio-proof';
import { runParams, runState } from './change-binding';
import {
  classifyDatabricksError,
  databricksRequest,
  INPUTS_UPGRADE_HINT,
  installRecordPath,
  readInstallRecord,
  runSqlStatement,
  type ApiCall,
} from './install-record';
import { errorMessage, type KitEnv } from './kit';
import { redactSecrets } from './redact';
import { previewCost, type HistoryRow, type PriceEntry } from '../shared/cost-preview';
import type { RecordView } from '../shared/change-types';
import { BENCHMARK_SAFE_ID_RE, referencesSession } from '../shared/benchmark-types';
import type {
  BenchmarkExample,
  BenchmarkExamplesResponse,
  BenchmarkRunStatusResponse,
  BenchmarkRunView,
  CostPreviewResponse,
  GeneratedTaskPreviewFile,
  GeneratedTaskPreviewResponse,
  ParsedGenerateSummary,
  ProofPointResult,
  ProofRunIssue,
  UploadedProofRunSummary,
  UploadedProofRunsResponse,
  WorkspaceSessionOption,
  WorkspaceSessionsResponse,
} from '../shared/benchmark-types';

type Json = Record<string, unknown>;
type AsUser = <T>(req: Request, fn: () => Promise<T>) => Promise<T>;
type Method = 'GET' | 'POST';

const INTAKE_JOB_NAME = 'cap-benchmark-intake';
const GENERATE_JOB_NAME = 'cap-benchmark-generate';
const ACTIVE_STATES = ['QUEUED', 'PENDING', 'RUNNING', 'BLOCKED', 'TERMINATING', 'WAITING', 'WAITING_FOR_RETRY'];
const NO_OUTPUT_STATES = ['SKIPPED', 'INTERNAL_ERROR'];
const ENV_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const nullableText = (v: unknown): string | null => {
  const s = text(v).trim();
  return s ? s : null;
};
const redactedText = (v: unknown): string | null => scrubIntakeMetadata(v) || null;
const nullableNum = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export class Refused extends Error {
  constructor(
    message: string,
    readonly status = 409,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
  }
}

export type SqlCell = string | null;
export type SqlRunner = (statement: string, params?: Record<string, string>) => Promise<SqlCell[][]>;
export type WorkspaceExporter = (path: string) => Promise<unknown>;

export interface InstallRecordRef {
  installBaseRelease: string | null;
  installInputsDigest: string | null;
  invalidInputsDigest?: boolean;
}

export interface LoadPricesResult {
  prices: Record<string, PriceEntry>;
  installBaseRelease: string | null;
  installInputsDigest: string | null;
  note: string | null;
  warning: string | null;
}

// Include the SQL session's UTC offset so the browser can display the correct age.
const sessionTimeSql = (expr: string) => `replace(date_format(${expr}, 'yyyy-MM-dd HH:mm:ss.SSSXXX'), ' ', 'T')`;

// Keep the exact JSON projection in sync with Harbor's SESSION_TURN_JSON.
// Only the digest leaves SQL. Include ordering keys, microseconds and nulls.
export const SESSION_TURN_JSON =
  "to_json(named_struct('client_session_id', client_session_id, 'request_id', request_id, " +
  "'time_us', unix_micros(time), 'coding_agent', coding_agent, 'agent_version', agent_version, " +
  "'destination_model', destination_model, 'prompt', prompt, 'reply', reply, " +
  "'tool_calls', tool_calls, 'tool_results', tool_results), map('ignoreNullFields', 'false'))";

// Sort fixed-width per-row digests for deterministic aggregation even on
// different workers. collect_list deliberately retains duplicate rows.
const turnsRevision =
  "sha2(concat('v1|agent_turns|', sha2(current_user(), 256), '|', " +
  `concat_ws('', sort_array(collect_list(sha2(${SESSION_TURN_JSON}, 256))))), 256)`;
const reviewRevision = "sha2(concat('v1|session_review|', sha2(current_user(), 256), '|', sha2(inputs, 256)), 256)";
const reviewOrder =
  "try_cast(get_json_object(inputs, '$.last_request_at') AS TIMESTAMP) DESC NULLS LAST, " +
  "try_cast(get_json_object(inputs, '$.queued_at') AS TIMESTAMP) DESC NULLS LAST, sha2(inputs, 256) ASC";

function sessionReviewListSql(filters: string[]): string {
  // A dataset record is a snapshot of a session. Pick the same one as Harbor
  // before filtering, and only return its metadata.
  const last = "try_cast(get_json_object(inputs, '$.last_request_at') AS TIMESTAMP)";
  return (
    "SELECT get_json_object(inputs, '$.session_id') AS sid, " +
    "coalesce(get_json_object(inputs, '$.harness'), get_json_object(inputs, '$.coding_agent')), " +
    "coalesce(get_json_object(inputs, '$.signals.models[0]'), get_json_object(inputs, '$.model')), " +
    // Count only the turns Harbor can import. A skipped-turn marker stands
    // for omitted history. The request counter can be absent or non-numeric.
    "CAST(array_size(filter(from_json(get_json_object(inputs, '$.transcript'), 'ARRAY<STRUCT<skipped_turns:BIGINT>>'), " +
    `t -> t IS NOT NULL AND t.skipped_turns IS NULL)) AS STRING), ${sessionTimeSql(last)}, ${reviewRevision} ` +
    "FROM IDENTIFIER(:tbl) WHERE get_json_object(inputs, '$.session_id') IS NOT NULL " +
    "QUALIFY row_number() OVER (PARTITION BY get_json_object(inputs, '$.session_id') " +
    `ORDER BY ${reviewOrder}) = 1` +
    (filters.length ? ' AND ' + filters.join(' AND ') : '') +
    ` ORDER BY ${last} DESC NULLS LAST, sid ASC LIMIT 40`
  );
}

export const SESSION_REVIEW_LIST_SQL = sessionReviewListSql([]);

function isPermissionError(e: unknown): boolean {
  return classifyDatabricksError(e) === 'permission_denied';
}

function apiCallFromExporter(exportWorkspace: WorkspaceExporter): ApiCall {
  return (_method, _path, query) => exportWorkspace(query?.path ?? '');
}

export function toInstallRecordRef(record: RecordView | null): InstallRecordRef {
  if (!record) {
    return { installBaseRelease: null, installInputsDigest: null };
  }
  const installBaseRelease = SHA256_RE.test(record.release) ? record.release : null;
  const rawDigest = record.inputsDigest;
  if (rawDigest === null || rawDigest === '') {
    return { installBaseRelease, installInputsDigest: null };
  }
  if (SHA256_RE.test(rawDigest)) {
    return { installBaseRelease, installInputsDigest: rawDigest };
  }
  return { installBaseRelease, installInputsDigest: null, invalidInputsDigest: true };
}

// Loads prices.yaml from the currently applied inputs tree (<catalog>/cap_ops/inputs/<target>/<inputs_digest>/...) as the signed-in user.
// Never reads /Volumes/.../releases/config/... and distinguishes version 0, PATH_NOT_FOUND, and PERMISSION_DENIED cleanly.
export async function loadPricesAsUser(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  runSql: SqlRunner;
  exportWorkspace: WorkspaceExporter;
}): Promise<LoadPricesResult> {
  if (!PLAIN_CATALOG_RE.test(opts.catalog) || !ENV_NAME_RE.test(opts.target)) {
    return { prices: {}, installBaseRelease: null, installInputsDigest: null, note: null, warning: null };
  }
  let record: InstallRecordRef = { installBaseRelease: null, installInputsDigest: null };
  if (opts.kitFolder.startsWith('/')) {
    const recRes = await readInstallRecord(apiCallFromExporter(opts.exportWorkspace), opts.kitFolder, opts.catalog);
    if (!recRes.ok) {
      const warning =
        recRes.kind === 'permission_denied'
          ? `Permission denied reading install record (${installRecordPath(opts.kitFolder)}): prices.yaml could not be resolved. ${recRes.nextAction}`
          : `Could not read install record: ${recRes.error}`;
      return { prices: {}, installBaseRelease: null, installInputsDigest: null, note: null, warning };
    }
    record = toInstallRecordRef(recRes.record);
  }
  if (record.invalidInputsDigest) {
    return {
      prices: {},
      installBaseRelease: record.installBaseRelease,
      installInputsDigest: null,
      note: null,
      warning: 'Install record has an invalid inputs_digest; refusing to read prices.yaml',
    };
  }
  if (!record.installInputsDigest) {
    return {
      prices: {},
      installBaseRelease: record.installBaseRelease,
      installInputsDigest: null,
      note: 'No prices.yaml applied yet (version 0 install)',
      warning: null,
    };
  }
  const pricesPath = `/Volumes/${opts.catalog}/cap_ops/inputs/${opts.target}/${record.installInputsDigest}/evals/harbor/envs/${opts.target}/prices.yaml`;
  try {
    const rows = await opts.runSql(
      `SELECT value FROM read_files('${pricesPath}', format => 'text', wholeText => true) LIMIT 1`
    );
    const raw = rows[0]?.[0];
    return {
      prices: typeof raw === 'string' && raw.trim() ? parsePricesYaml(raw) : {},
      installBaseRelease: record.installBaseRelease,
      installInputsDigest: record.installInputsDigest,
      note: null,
      warning: null,
    };
  } catch (e) {
    const kind = classifyDatabricksError(e);
    if (kind === 'permission_denied') {
      return {
        prices: {},
        installBaseRelease: record.installBaseRelease,
        installInputsDigest: record.installInputsDigest,
        note: null,
        warning: `Permission denied reading prices.yaml: your account needs READ_VOLUME on ${opts.catalog}.cap_ops.inputs. ${INPUTS_UPGRADE_HINT}`,
      };
    }
    if (kind === 'not_found') {
      // Normal when applied inputs do not include prices.yaml -> cost preview stays "unknown".
      return {
        prices: {},
        installBaseRelease: record.installBaseRelease,
        installInputsDigest: record.installInputsDigest,
        note: null,
        warning: null,
      };
    }
    return {
      prices: {},
      installBaseRelease: record.installBaseRelease,
      installInputsDigest: record.installInputsDigest,
      note: null,
      warning: `Could not read prices.yaml from ${opts.catalog}.cap_ops.inputs: ${errorMessage(e)}`,
    };
  }
}

// Verifies inside asUser that the signed-in person holds SELECT on benchmark_examples before calling Jobs API as SP.
export async function assertCanAccessBenchmarks(runSql: SqlRunner, table: string): Promise<void> {
  try {
    await runSql('SELECT 1 FROM IDENTIFIER(:tbl) LIMIT 1', { tbl: table });
  } catch (e) {
    if (isPermissionError(e)) {
      throw new Refused(
        `permission denied reading ${table}: your account needs SELECT on ${table} to view benchmark runs`,
        403
      );
    }
    throw e;
  }
}

// Even an expired row owns its ID and volume path until retention marks it inactive.
export async function assertExampleIdAvailable(
  runSql: SqlRunner,
  opts: { table: string; exampleId: string }
): Promise<void> {
  let rows: SqlCell[][];
  try {
    rows = await runSql('SELECT 1 FROM IDENTIFIER(:tbl) WHERE example_id = :id AND active = true LIMIT 1', {
      tbl: opts.table,
      id: opts.exampleId,
    });
  } catch (e) {
    if (isPermissionError(e)) {
      throw new Refused(
        `permission denied reading ${opts.table}: your account needs SELECT on ${opts.table} to upload examples`,
        403
      );
    }
    throw e;
  }
  if (rows.length > 0) {
    throw new Refused(`example_id ${opts.exampleId} already exists`, 409);
  }
}

// Recheck the caller's access and the exact selection before creating a Job.
export async function assertCanReadSession(
  runSql: SqlRunner,
  opts: { sourceKind: 'agent_turns' | 'session_review'; table: string; sessionId: string; sourceRevision: string }
): Promise<void> {
  const statement =
    opts.sourceKind === 'agent_turns'
      ? `SELECT ${turnsRevision} FROM IDENTIFIER(:tbl) WHERE client_session_id = :sid GROUP BY client_session_id`
      : `SELECT ${reviewRevision} FROM IDENTIFIER(:tbl) WHERE get_json_object(inputs, '$.session_id') = :sid ` +
        `ORDER BY ${reviewOrder} LIMIT 1`;
  let rows: SqlCell[][];
  try {
    rows = await runSql(statement, { tbl: opts.table, sid: opts.sessionId });
  } catch (e) {
    if (isPermissionError(e)) {
      throw new Refused(
        `permission denied reading ${opts.table}: your account needs SELECT on ${opts.table} to ingest from ${opts.sourceKind}`,
        403
      );
    }
    throw new Refused('Could not verify the reviewed session. Check access and select it again.', 503);
  }
  if (rows.length === 0) {
    throw new Refused(`The selected session was not found in ${opts.table}.`, 404);
  }
  if (rows.length !== 1 || rows[0].length !== 1 || rows[0][0] !== opts.sourceRevision) {
    throw new Refused('The session changed. Select it again and review the current version.', 409);
  }
}

// Match the assistant's selected-example check before the daily retention job runs.
const SELECTABLE_EXAMPLE_SQL =
  'active = true AND (retention_expires_at IS NULL OR retention_expires_at > current_timestamp())';

// Lists reusable examples for the Benchmarks page as the signed-in user (OBO SQL).
export async function listActiveExamples(runSql: SqlRunner, table: string): Promise<BenchmarkExample[]> {
  const raw = await runSql(
    'SELECT example_id, source_kind, harness, label, suite_goal, work_type, notes, volume_path, ' +
      'CAST(step_count AS STRING), CAST(created_at AS STRING), created_by, ' +
      `CAST(adopted_at AS STRING), ${sessionTimeSql('retention_expires_at')} ` +
      `FROM IDENTIFIER(:tbl) WHERE ${SELECTABLE_EXAMPLE_SQL} ORDER BY created_at DESC LIMIT 200`,
    { tbl: table }
  );
  return raw.map(toBenchmarkExample);
}

// Verifies inside asUser that the signed-in person can SELECT benchmark_examples and that every requested id is an active row.
// Refuses the entire request with 404 if any id is missing, inactive or expired, or 403 if SELECT is denied.
export async function assertCanReadActiveExamples(
  runSql: SqlRunner,
  opts: { table: string; exampleIds: string[] }
): Promise<void> {
  const uniqueIds = [...new Set(opts.exampleIds)];
  if (uniqueIds.length === 0) {
    throw new Refused('at least one exampleId is required', 400);
  }
  const params: Record<string, string> = { tbl: opts.table };
  const placeholders = uniqueIds.map((id, idx) => {
    const key = `id${idx}`;
    params[key] = id;
    return `:${key}`;
  });
  let rows: SqlCell[][];
  try {
    rows = await runSql(
      `SELECT example_id FROM IDENTIFIER(:tbl) WHERE ${SELECTABLE_EXAMPLE_SQL} AND example_id IN (${placeholders.join(', ')})`,
      params
    );
  } catch (e) {
    if (isPermissionError(e)) {
      throw new Refused(
        `permission denied reading ${opts.table}: your account needs SELECT on ${opts.table} to generate benchmarks`,
        403
      );
    }
    throw e;
  }
  const found = new Set(rows.map((r) => text(r[0])));
  const missing = uniqueIds.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new Refused(`active example(s) not found in ${opts.table}: ${missing.join(', ')}`, 404);
  }
}

async function call(method: Method, path: string, query?: Record<string, string>, payload?: unknown): Promise<unknown> {
  return getExecutionContext().client.apiClient.request({
    path,
    method,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    raw: false,
    query,
    payload,
  });
}

// Streams raw binary upload bytes with a strict byte ceiling so oversized bodies are rejected with 413 without unbounded buffering.
export async function readRawBody(
  req: Readable & { body?: unknown; header?: (name: string) => string | undefined },
  maxBytes: number = MAX_UPLOAD_BYTES
): Promise<Buffer> {
  const declaredLen = req.header?.('content-length');
  if (declaredLen !== undefined) {
    const parsed = Number(declaredLen);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      throw new Refused(`upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit (${parsed} bytes)`, 413);
    }
  }
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > maxBytes) {
      throw new Refused(
        `upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit (${req.body.length} bytes)`,
        413
      );
    }
    return req.body;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const rawChunk of req) {
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array | string);
    total += buf.length;
    if (total > maxBytes) {
      throw new Refused(`upload exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit`, 413);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

const SAFE_ERROR_CODE_RE = /^[A-Z0-9_.-]{1,64}$/;
const INVALID_SCOPE_RE =
  /invalid scope|insufficient_scope|required scope|missing scope|not authorized for scope|scope[^.\n]{0,40}\bfiles(?:\.files)?\b/i;
const REDACT_SECRET_RE =
  /\b(?:authorization|x-forwarded-access-token|access_token|client_secret|token)\s*[:=]\s*(?:(?:Bearer|Basic)\s+)?[^\s,;'"<>]+|\b(?:Bearer|Basic)\s+[^\s,;'"<>]+|\bdapi[0-9a-fA-F]{8,}\b|\bdose[0-9a-zA-Z_-]{8,}\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gi;

export interface UploadFailureInfo {
  kind: 'missing_scope' | 'permission_denied' | 'ambiguous_403' | 'already_exists' | 'other';
  errorCode: string;
  message: string;
}

export function sanitizeUploadErrorMessage(raw: string): string {
  const withoutTags = raw.replace(/<[^>]{0,200}>/g, ' ');
  let clean = '';
  for (let i = 0; i < withoutTags.length; i += 1) {
    const code = withoutTags.charCodeAt(i);
    clean += code < 0x20 || code === 0x7f ? ' ' : withoutTags[i];
  }
  const redacted = redactSecrets(clean.trim().replace(REDACT_SECRET_RE, '[redacted]'), '[redacted]');
  return redacted
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, 240);
}

// Classifies a Databricks Files API non-2xx response from its status and bounded body text without exposing raw body or headers.
// Keys on HTTP status first, then checks explicit signals: scope errors (stale OBO token scope), error_code PERMISSION_DENIED
// (missing UC privilege), an ambiguous 403 fallback naming both causes, or 409/RESOURCE_ALREADY_EXISTS.
export function classifyUploadFailure(status: number, bodyText: string): UploadFailureInfo {
  const snippet = bodyText.trim().slice(0, 4096);
  let rawCode = '';
  let message = snippet;
  if (snippet.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(snippet);
      if (isObj(parsed)) {
        rawCode = text(parsed.error_code).trim().toUpperCase();
        message = text(parsed.message).trim() || snippet;
      }
    } catch {
      // Fall back to plain-text inspection.
    }
  }
  const safeCode = SAFE_ERROR_CODE_RE.test(rawCode) ? rawCode : '';
  const safeMessage = sanitizeUploadErrorMessage(message);

  if (status === 403) {
    if (safeCode === 'INVALID_SCOPE' || INVALID_SCOPE_RE.test(snippet) || INVALID_SCOPE_RE.test(message)) {
      return { kind: 'missing_scope', errorCode: safeCode || 'INVALID_SCOPE', message: safeMessage };
    }
    if (safeCode === 'PERMISSION_DENIED') {
      return { kind: 'permission_denied', errorCode: 'PERMISSION_DENIED', message: safeMessage };
    }
    return { kind: 'ambiguous_403', errorCode: safeCode || 'FORBIDDEN', message: safeMessage };
  }
  if (status === 409 || safeCode === 'RESOURCE_ALREADY_EXISTS' || safeCode === 'ALREADY_EXISTS') {
    return { kind: 'already_exists', errorCode: safeCode || 'RESOURCE_ALREADY_EXISTS', message: safeMessage };
  }
  return { kind: 'other', errorCode: safeCode || `HTTP_${status}`, message: safeMessage };
}

// OBO Files API PUT using the signed-in user's caller-context authenticator and global fetch (SDK's apiClient JSON.stringifies Buffers).
// Callers that need create-only writes pass overwrite=false.
// Never logs or returns Authorization headers, tokens, or upload payloads; server logs include only principal_kind, auth_type,
// status, sanitized error_code, and sanitized server message.
export async function putVolumeFileAsUser(options: {
  workspaceUrl: string;
  volumePath: string;
  catalog: string;
  body: Buffer;
  authenticate: (headers: Headers) => Promise<void> | void;
  overwrite?: boolean;
  principalKind?: 'user' | 'sp' | 'unknown';
  authType?: string;
  orgId?: string;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const base = options.workspaceUrl.replace(/\/+$/, '');
  if (!base.startsWith('https://') && !base.startsWith('http://')) {
    throw new Refused('workspace URL is not configured for volume upload', 500);
  }
  const headers = new Headers({ 'Content-Type': 'application/octet-stream' });
  await options.authenticate(headers);
  if (options.orgId && options.orgId.trim()) {
    headers.set('X-Databricks-Org-Id', options.orgId.trim());
  }
  const encodedPath = options.volumePath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  const overwrite = options.overwrite ?? true;
  const url = `${base}/api/2.0/fs/files${encodedPath}?overwrite=${overwrite ? 'true' : 'false'}`;
  const doFetch = options.fetchImpl ?? fetch;
  const resp = await doFetch(url, {
    method: 'PUT',
    headers,
    body: new Uint8Array(options.body),
  });
  if (!resp.ok) {
    const rawBody = await resp.text().catch(() => '');
    const info = classifyUploadFailure(resp.status, rawBody);
    const safePrincipalKind =
      options.principalKind === 'user' || options.principalKind === 'sp' ? options.principalKind : 'unknown';
    const rawAuthType = typeof options.authType === 'string' ? options.authType.trim() : '';
    const safeAuthType = SAFE_ERROR_CODE_RE.test(rawAuthType.toUpperCase()) ? rawAuthType.toLowerCase() : 'unknown';
    // Note: Databricks's UC error message can carry the principal's display name; we intentionally keep it
    // because app server logs are readable only by app managers and it directly diagnoses which principal hit 403.
    console.error(
      JSON.stringify({
        event: 'benchmark_upload_failed',
        status: resp.status,
        error_code: info.errorCode,
        principal_kind: safePrincipalKind,
        auth_type: safeAuthType,
        message: info.message,
      })
    );
    if (resp.status === 403 && info.kind === 'missing_scope') {
      throw new Refused(
        'your cap-admin session is missing the required permission scope: sign out of cap-admin and back in (visit /.auth/sign_out), or open it in a new window, then accept the consent prompt',
        403
      );
    }
    if (resp.status === 403 && info.kind === 'permission_denied') {
      throw new Refused(
        `permission denied (PERMISSION_DENIED) writing to ${options.volumePath}: your account needs READ_VOLUME and WRITE_VOLUME on ${options.catalog}.cap_evals.upload_inbox`,
        403
      );
    }
    if (resp.status === 403) {
      throw new Refused(
        `upload forbidden (403) for ${options.volumePath}: either your cap-admin session needs a refreshed permission scope (sign out via /.auth/sign_out or open in a new window, then accept the consent prompt) or your account needs READ_VOLUME and WRITE_VOLUME on ${options.catalog}.cap_evals.upload_inbox`,
        403
      );
    }
    if (info.kind === 'already_exists') {
      throw new Refused(
        `staging file already exists at ${options.volumePath} (${info.errorCode}): choose a different example_id`,
        409
      );
    }
    throw new Refused(
      `staging upload failed (HTTP ${resp.status}, ${info.errorCode}) for ${options.volumePath}`,
      resp.status >= 400 && resp.status < 500 ? resp.status : 502
    );
  }
}

export const PROOF_RUNS_PAGE_LIMIT = 25;
export const PROOF_RUNS_MAX_MATCHED = 50;
export const PROOF_RUNS_MAX_PAGES = 4;
const PROOF_RUNS_OUTPUT_CONCURRENCY = 8;

export interface VolumeDirectoryEntry {
  path: string;
  name: string;
  isDirectory: boolean;
  isSymlink?: boolean;
  fileSize?: number;
  lastModified?: number;
}

export type VolumeDirLister = (dirPath: string) => Promise<VolumeDirectoryEntry[] | null>;
export type VolumeFileGetter = (filePath: string, opts?: { maxBytes?: number }) => Promise<Buffer | null>;

export interface TaskVolumeReader {
  listDir: VolumeDirLister;
  getFile: VolumeFileGetter;
}

function encodeVolumePath(volumePath: string): string {
  return volumePath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

/**
 * OBO Files API directory listing (`GET /api/2.0/fs/directories<path>`), using the signed-in user's
 * `files.files` token. Returns `null` on HTTP 404 (directory does not exist yet), and paginates
 * `next_page_token` up to `maxPages`. Never passes `overwrite` query params.
 */
export async function listVolumeDirectoryAsUser(options: {
  workspaceUrl: string;
  directoryPath: string;
  catalog: string;
  authenticate: (headers: Headers) => Promise<void> | void;
  volumeLabel?: string;
  orgId?: string;
  fetchImpl?: typeof fetch;
  maxPages?: number;
  requireComplete?: boolean;
}): Promise<VolumeDirectoryEntry[] | null> {
  const base = options.workspaceUrl.replace(/\/+$/, '');
  if (!base.startsWith('https://') && !base.startsWith('http://')) {
    throw new Refused('workspace URL is not configured for volume listing', 500);
  }
  const encodedPath = encodeVolumePath(options.directoryPath);
  const doFetch = options.fetchImpl ?? fetch;
  const maxPages = Math.max(1, options.maxPages ?? 10);
  const out: VolumeDirectoryEntry[] = [];
  let pageToken: string | null = null;

  for (let page = 0; page < maxPages; page++) {
    const headers = new Headers({ Accept: 'application/json' });
    await options.authenticate(headers);
    if (options.orgId && options.orgId.trim()) {
      headers.set('X-Databricks-Org-Id', options.orgId.trim());
    }
    const qs = pageToken ? `?page_token=${encodeURIComponent(pageToken)}` : '';
    const url = `${base}/api/2.0/fs/directories${encodedPath}${qs}`;
    const resp = await doFetch(url, { method: 'GET', headers });
    if (resp.status === 404) {
      if (options.requireComplete && page > 0) throw new Refused('Directory changed while loading.', 409);
      return page === 0 ? null : out;
    }
    if (!resp.ok) {
      const rawBody = await resp.text().catch(() => '');
      const info = classifyUploadFailure(resp.status, rawBody);
      if (resp.status === 403 && info.kind === 'missing_scope') {
        throw new Refused(
          'your cap-admin session is missing the required permission scope: sign out of cap-admin and back in (visit /.auth/sign_out), or open it in a new window, then accept the consent prompt',
          403
        );
      }
      if (resp.status === 403 && info.kind === 'permission_denied') {
        const volName = options.volumeLabel?.trim() || 'upload_inbox';
        throw new Refused(
          `permission denied (PERMISSION_DENIED) reading ${options.directoryPath}: your account needs READ_VOLUME on ${options.catalog}.cap_evals.${volName}`,
          403
        );
      }
      throw new Refused(
        `volume directory listing failed (HTTP ${resp.status}, ${info.errorCode}) for ${options.directoryPath}`,
        resp.status >= 400 && resp.status < 500 ? resp.status : 502
      );
    }
    const raw: unknown = await resp.json().catch(() => null);
    if (
      options.requireComplete &&
      (!isObj(raw) ||
        ('contents' in raw && !Array.isArray(raw.contents)) ||
        ('next_page_token' in raw && typeof raw.next_page_token !== 'string') ||
        (!('contents' in raw) && Object.keys(raw).some((k) => k !== 'next_page_token')))
    )
      throw new Refused('Directory response was incomplete.', 502);
    const contents = isObj(raw) && Array.isArray(raw.contents) ? raw.contents : [];
    for (let i = 0; i < contents.length; i++) {
      const item: unknown = contents[i];
      if (
        options.requireComplete &&
        (!isObj(item) ||
          typeof item.path !== 'string' ||
          !item.path ||
          ('is_directory' in item && typeof item.is_directory !== 'boolean') ||
          ('name' in item && typeof item.name !== 'string'))
      )
        throw new Refused('Directory entry was incomplete.', 502);
      if (!isObj(item)) continue;
      const itemPath = typeof item.path === 'string' ? item.path : '';
      const itemName = typeof item.name === 'string' ? item.name : (itemPath.split('/').pop() ?? '');
      if (!itemPath && !itemName) continue;
      const isSymlink = item.is_symlink === true || item.symlink === true;
      out.push({
        path: itemPath || `${options.directoryPath.replace(/\/+$/, '')}/${itemName}`,
        name: itemName,
        isDirectory: item.is_directory === true,
        ...(isSymlink ? { isSymlink: true } : {}),
        ...(typeof item.file_size === 'number' && Number.isFinite(item.file_size) ? { fileSize: item.file_size } : {}),
        ...(typeof item.last_modified === 'number' && Number.isFinite(item.last_modified)
          ? { lastModified: item.last_modified }
          : {}),
      });
    }
    const nextToken = isObj(raw) && typeof raw.next_page_token === 'string' ? raw.next_page_token.trim() : '';
    if (!nextToken) break;
    if (options.requireComplete && (page + 1 === maxPages || pageToken === nextToken))
      throw new Refused('Directory listing is incomplete.', 502);
    pageToken = nextToken;
  }
  return out;
}

/**
 * OBO Files API raw download (`GET /api/2.0/fs/files<path>`), using the signed-in user's
 * `files.files` token. Returns `null` on HTTP 404. Never passes `overwrite` query params.
 */
export async function getVolumeFileAsUser(options: {
  workspaceUrl: string;
  volumePath: string;
  catalog: string;
  authenticate: (headers: Headers) => Promise<void> | void;
  volumeLabel?: string;
  maxBytes?: number;
  orgId?: string;
  fetchImpl?: typeof fetch;
}): Promise<Buffer | null> {
  const base = options.workspaceUrl.replace(/\/+$/, '');
  if (!base.startsWith('https://') && !base.startsWith('http://')) {
    throw new Refused('workspace URL is not configured for volume download', 500);
  }
  const headers = new Headers();
  await options.authenticate(headers);
  if (options.orgId && options.orgId.trim()) {
    headers.set('X-Databricks-Org-Id', options.orgId.trim());
  }
  const encodedPath = encodeVolumePath(options.volumePath);
  const url = `${base}/api/2.0/fs/files${encodedPath}`;
  const doFetch = options.fetchImpl ?? fetch;
  const resp = await doFetch(url, { method: 'GET', headers });
  if (resp.status === 404) return null;
  if (!resp.ok) {
    const rawBody = await resp.text().catch(() => '');
    const info = classifyUploadFailure(resp.status, rawBody);
    if (resp.status === 403 && info.kind === 'missing_scope') {
      throw new Refused(
        'your cap-admin session is missing the required permission scope: sign out of cap-admin and back in (visit /.auth/sign_out), or open it in a new window, then accept the consent prompt',
        403
      );
    }
    if (resp.status === 403 && info.kind === 'permission_denied') {
      const volName = options.volumeLabel?.trim() || 'upload_inbox';
      throw new Refused(
        `permission denied (PERMISSION_DENIED) reading ${options.volumePath}: your account needs READ_VOLUME on ${options.catalog}.cap_evals.${volName}`,
        403
      );
    }
    throw new Refused(
      `volume file read failed (HTTP ${resp.status}, ${info.errorCode}) for ${options.volumePath}`,
      resp.status >= 400 && resp.status < 500 ? resp.status : 502
    );
  }
  const maxBytes = options.maxBytes ?? 1024 * 1024;
  const contentLengthHeader = resp.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Refused(
        `staged file ${options.volumePath} (${declared} bytes) exceeds maximum allowed size of ${maxBytes} bytes`,
        400
      );
    }
  }
  const buf = Buffer.from(await resp.arrayBuffer());
  if (buf.byteLength > maxBytes) {
    throw new Refused(
      `staged file ${options.volumePath} (${buf.byteLength} bytes) exceeds maximum allowed size of ${maxBytes} bytes`,
      400
    );
  }
  return buf;
}

export function makeDefaultOboVolumeReader(
  workspaceUrl: string,
  catalog: string,
  authenticate: (headers: Headers) => Promise<void> | void = (headers) =>
    getExecutionContext().client.config.authenticate(headers),
  opts?: { volumeLabel?: string; orgId?: string; requireComplete?: boolean }
): TaskVolumeReader {
  return {
    listDir: (directoryPath) =>
      listVolumeDirectoryAsUser({
        workspaceUrl,
        directoryPath,
        catalog,
        authenticate,
        volumeLabel: opts?.volumeLabel,
        orgId: opts?.orgId,
        requireComplete: opts?.requireComplete,
      }),
    getFile: (volumePath, fileOpts) =>
      getVolumeFileAsUser({
        workspaceUrl,
        volumePath,
        catalog,
        authenticate,
        volumeLabel: opts?.volumeLabel,
        orgId: opts?.orgId,
        maxBytes: fileOpts?.maxBytes,
      }),
  };
}

function toBenchmarkExample(row: SqlCell[]): BenchmarkExample {
  return {
    exampleId: text(row[0]),
    sourceKind: text(row[1]),
    harness: redactedText(row[2]),
    label: text(row[3]),
    suiteGoal: redactedText(row[4]),
    workType: redactedText(row[5]),
    notes: redactedText(row[6]),
    volumePath: text(row[7]),
    stepCount: nullableNum(row[8]),
    createdAt: text(row[9]),
    createdBy: nullableText(row[10]),
    adoptedAt: nullableText(row[11]),
    retentionExpiresAt: nullableText(row[12]),
  };
}

function toHistoryRow(row: SqlCell[]): HistoryRow {
  return {
    model: nullableText(row[0]),
    suite: nullableText(row[1]),
    destination_models: row[2] ?? null,
    reward_valid: row[3] === 'true' || row[3] === '1',
    reward: nullableNum(row[4]),
    input_tokens: nullableNum(row[5]),
    cache_tokens: nullableNum(row[6]),
    output_tokens: nullableNum(row[7]),
    started_at: nullableText(row[8]),
    finished_at: nullableText(row[9]),
  };
}

const SCRUBBED_RUN_PARAMS = new Set(['notes', 'source_session_id']);

// Older clients could copy an ID into public Job fields. Check both the
// original plain parameter and the versioned lookup without revealing either.
function copiesSession(value: string, reference?: string): boolean {
  if (!reference) return false;
  const key = /^v1~([0-9a-f]{64})~[0-9a-f]{64}$/.exec(reference)?.[1];
  return key ? createHash('sha256').update(value).digest('hex') === key : referencesSession(value, reference);
}

export function scrubRunParams(params: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    if (SCRUBBED_RUN_PARAMS.has(k)) continue;
    if (['example_id', 'suite_goal', 'work_type'].includes(k) && copiesSession(v, params.source_session_id)) continue;
    out[k] = k === 'suite_goal' ? scrubIntakeMetadata(v) : redactSecrets(v);
  }
  return out;
}

export function toRunView(r: Json, job: 'intake' | 'generate'): BenchmarkRunView {
  const [state, result] = runState(r);
  return {
    run: Number(r.run_id),
    job,
    state,
    result,
    url: typeof r.run_page_url === 'string' ? r.run_page_url : null,
    startedAt: typeof r.start_time === 'number' ? r.start_time : null,
    params: scrubRunParams(runParams(r)),
  };
}

function outputTaskRunId(run: Json, state: string, result: string | null): number | null {
  if (ACTIVE_STATES.includes(state) || NO_OUTPUT_STATES.includes(state) || NO_OUTPUT_STATES.includes(result ?? ''))
    return null;
  const task: unknown = Array.isArray(run.tasks) ? run.tasks[0] : null;
  if (!isObj(task) || typeof task.run_id !== 'number') return null;
  const [taskState, taskResult] = runState(task);
  if (NO_OUTPUT_STATES.includes(taskState) || NO_OUTPUT_STATES.includes(taskResult ?? '')) return null;
  return task.run_id;
}

// benchmark_gen prints this line after writing the uploaded report. Only a single
// complete stdout marker matching the Job parameters can describe this proof.
function uploadedProofOutput(
  output: Json,
  proofId: string,
  taskSlug: string,
  state: string,
  result: string | null
): { summary: ParsedGenerateSummary | null; proofIssue?: ProofRunIssue } {
  const logs = typeof output.logs === 'string' ? output.logs : '';
  if (output.logs_truncated || !logs) return { summary: null };
  const markers = logs.split(/\r?\n/).filter((line) => /^(proof_id|gen_id)=/.test(line));
  const mismatch = { summary: null, proofIssue: 'summary_mismatch' } as const;
  if (!markers.length) return { summary: null };
  if (!BENCHMARK_SAFE_ID_RE.test(proofId) || !BENCHMARK_SAFE_ID_RE.test(taskSlug)) return mismatch;
  const marker = /^proof_id=(\S+) task_slug=(\S+) status=(\S+) proof_passed=(True|False) advisories=(\d+)$/.exec(
    markers[0]
  );
  if (!marker || markers.length !== 1 || marker[1] !== proofId || marker[2] !== taskSlug) return mismatch;
  const summary = parseGenerateLogs(logs);
  if (
    !summary ||
    summary.genId !== proofId ||
    summary.taskSlug !== taskSlug ||
    summary.status !== marker[3] ||
    summary.proofPassed !== (marker[4] === 'True') ||
    summary.proofPassed !== (summary.status === 'passed')
  )
    return mismatch;
  if (!summary.proofPassed) {
    // Keep per-point failure details from stderr, but never use it to supply a passing marker.
    const details = typeof output.error === 'string' ? parseGenerateLogs(`${output.error}\n${logs}`) : null;
    return { summary: details ?? summary };
  }
  const points = summary.proofPoints;
  if (
    summary.proofErrors?.length ||
    (typeof output.error === 'string' && /proof failed for |proof_passed=False/.test(output.error)) ||
    points?.integrity === 'fail' ||
    (points && [points.good, points.weak, points.nop].some((point) => point.status === 'fail'))
  )
    return mismatch;
  if (state !== 'TERMINATED' || result !== 'SUCCESS' || output.error) {
    return { summary: null, proofIssue: 'passed_summary_only' };
  }
  // Older stdout has no per-point data. A passing proof requires good and nop,
  // but weak is optional. Its absence from the summary says nothing about execution.
  if (!points) {
    summary.proofPoints = {
      good: { status: 'pass', reward: null, integrity: null },
      nop: { status: 'pass', reward: null, integrity: null },
      weak: {
        status: summary.metrics?.some((m) => m.weak !== null) ? 'pass' : 'unknown',
        reward: null,
        integrity: null,
      },
      integrity: 'unknown',
    };
  }
  return { summary };
}

// The scoped Studio watcher needs verdicts, never stderr, assertion messages
// or arbitrary text copied from the test's files.
function studioVerdict(summary: ParsedGenerateSummary): ParsedGenerateSummary {
  const { genId, taskSlug, status, proofPassed, advisories, proofPoints } = summary;
  const proofErrors = ['studio_incomplete', 'studio_lookup_metric'].filter((marker) =>
    summary.proofErrors?.some((reason) => reason.includes(marker))
  );
  const point = ({ status, reward, integrity }: ProofPointResult) => ({ status, reward, integrity });
  return {
    genId,
    taskSlug,
    advisories,
    proofPassed,
    status: ['passed', 'failed_proof', 'failed_lint', 'rejected_integrity'].includes(status) ? status : 'unconfirmed',
    ...(proofErrors.length && { proofErrors }),
    ...(proofPoints && {
      proofPoints: {
        good: point(proofPoints.good),
        weak: point(proofPoints.weak),
        nop: point(proofPoints.nop),
        integrity: proofPoints.integrity,
      },
    }),
  };
}

export function registerBenchmarks(
  app: Application,
  asUser: AsUser,
  env: KitEnv & { warehouse: string },
  deps?: {
    stagedTaskStore?: StagedTaskStore;
    taskVolumeReader?: TaskVolumeReader;
    benchmarkSessionsVolumeReader?: TaskVolumeReader;
  }
): {
  proveForStudio: ProveForStudio;
  findStudioProof: FindStudioProof;
  checkFailedStudioProof: CheckFailedStudioProof;
  inspectStudioProof: InspectStudioProof;
  unsubmittedForStudio: UnsubmittedForStudio;
} {
  const ready = PLAIN_CATALOG_RE.test(env.catalog) && env.warehouse !== '';
  const examplesTable = `${env.catalog}.cap_evals.benchmark_examples`;
  const usageView = `${env.catalog}.cap_evals.harbor_trial_usage`;
  const turnsView = `${env.catalog}.cap_traces.agent_turns`;
  const reviewTable = `${env.catalog}.cap_evals.session_review`;

  const send = async (res: Response, fn: () => Promise<unknown>) => {
    try {
      if (!ready) {
        throw new Refused('the app has no catalog or warehouse in its config: redeploy it from the kit', 500);
      }
      res.json(await fn());
    } catch (e) {
      if (e instanceof Refused) {
        res.status(e.status).json({ error: e.message, ...(e.details ?? {}) });
      } else {
        res.status(502).json({ error: errorMessage(e) });
      }
    }
  };

  // ---- as the signed-in user (OBO) ----
  const runSql: SqlRunner = (statement, params) => runSqlStatement(env.warehouse, statement, params);
  // Opt in only at the request's own benchmark SELECTs. Identity and approval checks use runSql.
  const readBenchmark: SqlRunner = (statement, params) =>
    runSqlStatement(env.warehouse, statement, params, databricksRequest, { cancelReadOnPollTimeout: true });

  const currentUser = async (req: Request): Promise<string | null> => {
    try {
      const rows = await runSql('SELECT current_user()');
      const who = nullableText(rows[0]?.[0]);
      if (who) return who;
    } catch {
      // Fall back to forwarded identity header if warehouse lookup fails.
    }
    return nullableText(req.header('x-forwarded-email'));
  };

  const assertBenchmarkApproverObo = async (): Promise<void> => {
    const groupLabel =
      env.workspaceId?.trim() && env.target?.trim()
        ? `cap-approvers-${env.workspaceId.trim()}-${env.target.trim()}`
        : 'cap-approvers-<workspace_id>-<env>';
    try {
      await verifyApproverObo(
        (stmt, params) => runSql(stmt, params).then((rows) => rows.map((r) => r.map((c) => (c === null ? '' : c)))),
        env.workspaceId,
        env.target,
        `Starting a benchmark Job needs an approver (direct member of ${groupLabel})`
      );
    } catch (e) {
      if (e instanceof ActionRefused) {
        throw new Refused(e.message, e.status);
      }
      throw e;
    }
  };
  const exportWorkspace: WorkspaceExporter = (path) =>
    call('GET', '/api/2.0/workspace/export', { path, format: 'SOURCE' });

  const computeCostPreview = async (
    req: Request,
    opts: { model: string; suite: string | null; tasks: number; attempts: number }
  ): Promise<CostPreviewResponse> => {
    const [historyRows, priceResult] = await asUser(req, async () => {
      const rows = await readBenchmark(
        'SELECT model, suite, to_json(destination_models), CAST(reward_valid AS STRING), CAST(reward AS STRING), ' +
          'CAST(input_tokens AS STRING), CAST(cache_tokens AS STRING), CAST(output_tokens AS STRING), ' +
          'CAST(started_at AS STRING), CAST(finished_at AS STRING) ' +
          'FROM IDENTIFIER(:tbl) WHERE reward_valid = true AND reward IS NOT NULL ORDER BY finished_at DESC LIMIT 500',
        { tbl: usageView }
      ).catch(() => [] as string[][]);
      const p = await loadPricesAsUser({
        catalog: env.catalog,
        target: env.target,
        kitFolder: env.kitFolder,
        runSql: readBenchmark,
        exportWorkspace,
      });
      return [rows.map(toHistoryRow), p] as const;
    });
    const preview = previewCost({
      tasks: opts.tasks,
      attempts: opts.attempts,
      model: opts.model,
      prices: priceResult.prices,
      history: historyRows,
      suite: opts.suite,
      nConcurrent: 1,
      timeoutSeconds: 3600,
    });
    return {
      preview,
      previewDigest: previewDigestOf(preview),
      pricesNote: priceResult.note,
      pricesWarning: priceResult.warning,
    };
  };

  // ---- as the app's service principal (CAN_MANAGE_RUN on cap-benchmark-intake / cap-benchmark-generate only) ----
  const findJobId = async (jobName: string): Promise<number> => {
    const listed = (await call('GET', '/api/2.2/jobs/list', { name: jobName })) as Json;
    const matches = (Array.isArray(listed.jobs) ? listed.jobs : []).filter(
      (j) => isObj(j) && isObj(j.settings) && j.settings.name === jobName && typeof j.job_id === 'number'
    ) as Json[];
    if (matches.length !== 1) {
      throw new Refused(
        `expected 1 Job named ${jobName} accessible to cap-admin, found ${matches.length}: ensure bundles/evals is deployed and cap-benchmark-runners-${env.target} has CAN_MANAGE_RUN`,
        503
      );
    }
    return Number(matches[0].job_id);
  };

  const listJobRuns = async (jobId: number, job: 'intake' | 'generate'): Promise<BenchmarkRunView[]> => {
    const listed = (await call('GET', '/api/2.2/jobs/runs/list', {
      job_id: String(jobId),
      limit: '15',
      expand_tasks: 'false',
    })) as Json;
    return (Array.isArray(listed.runs) ? listed.runs : []).filter(isObj).map((r) => toRunView(r, job));
  };

  const runNow = async (jobId: number, params: Record<string, string>, idempotencyToken?: string): Promise<number> => {
    const r = (await call('POST', '/api/2.2/jobs/run-now', undefined, {
      job_id: jobId,
      job_parameters: params,
      ...(idempotencyToken ? { idempotency_token: idempotencyToken } : {}),
    })) as Json;
    return Number(r.run_id);
  };

  // ---- Routes ----

  app.get('/api/cc/benchmarks/examples', (req, res) =>
    send(res, async (): Promise<BenchmarkExamplesResponse> => {
      const problems: string[] = [];
      let examplesOk = false;
      const [me, examples, installRecord] = await asUser(req, async () => {
        const who = await currentUser(req);
        let rows: BenchmarkExample[] = [];
        try {
          rows = await listActiveExamples(readBenchmark, examplesTable);
          examplesOk = true;
        } catch (e) {
          problems.push(`Could not read ${examplesTable}: ${errorMessage(e)}`);
        }
        let rec: InstallRecordRef = { installBaseRelease: null, installInputsDigest: null };
        if (env.kitFolder.startsWith('/')) {
          const recRes = await readInstallRecord(databricksRequest, env.kitFolder, env.catalog);
          if (recRes.ok) {
            rec = toInstallRecordRef(recRes.record);
          } else if (recRes.kind === 'permission_denied') {
            problems.push(`${recRes.error}. ${recRes.nextAction}`);
          } else {
            problems.push(`Could not read install record: ${recRes.error}`);
          }
        }
        return [who, rows, rec] as const;
      });

      let runs: BenchmarkRunView[] = [];
      if (examplesOk) {
        try {
          const [intakeId, genId] = await Promise.all([findJobId(INTAKE_JOB_NAME), findJobId(GENERATE_JOB_NAME)]);
          const [intakeRuns, genRuns] = await Promise.all([
            listJobRuns(intakeId, 'intake'),
            listJobRuns(genId, 'generate'),
          ]);
          runs = [...intakeRuns, ...genRuns].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0)).slice(0, 25);
        } catch (e) {
          problems.push(errorMessage(e));
        }
      }

      return {
        user: me,
        examples,
        runs,
        installBaseRelease: installRecord.installBaseRelease,
        installInputsDigest: installRecord.installInputsDigest,
        problem: problems.length ? problems.join(' | ') : null,
      };
    })
  );

  app.get('/api/cc/benchmarks/sessions', (req, res) =>
    send(res, async (): Promise<WorkspaceSessionsResponse> => {
      res.setHeader('Cache-Control', 'private, no-store');
      // The manual picker can request an older session without putting its ID in a URL.
      const { sourceKind, sessionKey } = req.query;
      if (
        (sourceKind !== undefined || sessionKey !== undefined) &&
        ((sourceKind !== 'agent_turns' && sourceKind !== 'session_review') ||
          typeof sessionKey !== 'string' ||
          !SHA256_RE.test(sessionKey))
      )
        throw new Refused('Invalid session lookup.', 400);
      const sessions: WorkspaceSessionOption[] = [];
      const addSessions = (sourceKind: WorkspaceSessionOption['sourceKind'], rows: SqlCell[][]) => {
        for (const [sessionId, harness, model, turns, lastTime, sourceRevision] of rows) {
          // Trimming a source ID could point ingest at a different session.
          if (!sessionId || sessionId.trim() !== sessionId || redactSecrets(sessionId) !== sessionId) continue;
          if (!sourceRevision || !SHA256_RE.test(sourceRevision)) {
            notes.push('A session could not be verified. Refresh the session list before selecting it.');
            continue;
          }
          sessions.push({
            sourceKind,
            sessionId,
            sourceRevision,
            codingAgent: redactedText(harness),
            model: redactedText(model),
            turns: nullableNum(turns),
            lastTime: nullableText(lastTime),
          });
        }
      };
      const notes: string[] = [];
      const rawRule = typeof req.query.rule === 'string' ? req.query.rule.trim() : '';
      const rawHarness = typeof req.query.harness === 'string' ? req.query.harness.trim() : '';
      const safeParamRe = /^[a-z0-9][a-z0-9_.+-]{0,63}$/i;
      const ruleFilter = rawRule && safeParamRe.test(rawRule) ? rawRule : null;
      const harnessFilter = rawHarness && safeParamRe.test(rawHarness) ? rawHarness : null;

      const rawPart = typeof req.query.part === 'string' ? req.query.part.trim() : '';
      let parsedPart: { kind: 'skill' | 'mcp' | 'model'; name: string; shortName: string } | null = null;
      if (rawPart) {
        const partMatch = /^(skill|mcp|model):([A-Za-z0-9][A-Za-z0-9._-]{0,254})$/.exec(rawPart);
        if (!partMatch || rawPart.includes('..')) {
          throw new Refused(
            'part query parameter must match (skill|mcp|model):<name> with safe identifier characters',
            400
          );
        }
        const name = partMatch[2];
        parsedPart = {
          kind: partMatch[1] as 'skill' | 'mcp' | 'model',
          name,
          shortName: name.split('.').pop() ?? name,
        };
      }

      await asUser(req, async () => {
        if (!ruleFilter && sourceKind !== 'session_review') {
          try {
            let turnsSql =
              'SELECT client_session_id, max_by(coding_agent, struct(time, request_id)), ' +
              'max_by(destination_model, struct(time, request_id)), CAST(count(*) AS STRING), ' +
              `${sessionTimeSql('max(time)')}, ${turnsRevision} FROM IDENTIFIER(:tbl) WHERE client_session_id IS NOT NULL`;
            const turnsParams: Record<string, string> = { tbl: turnsView };
            if (typeof sessionKey === 'string') {
              turnsSql += ' AND sha2(client_session_id, 256) = :sessionKey';
              turnsParams.sessionKey = sessionKey;
            }
            // Filters select whole sessions. Consent must include the same turns as intake.
            turnsSql += ' GROUP BY client_session_id';
            const having: string[] = [];
            if (parsedPart?.kind === 'skill') {
              having.push('bool_or(exists(tool_calls, c -> c.skill = :partName))');
              turnsParams.partName = parsedPart.name;
            } else if (parsedPart?.kind === 'mcp') {
              having.push('bool_or(exists(tool_calls, c -> startswith(c.name, :mcpPrefix)))');
              turnsParams.mcpPrefix = `mcp__${parsedPart.shortName}__`;
            } else if (parsedPart?.kind === 'model') {
              having.push(
                'bool_or(service_name = :partName OR service_name LIKE :svcSuffix OR destination_model = :partName)'
              );
              turnsParams.partName = parsedPart.name;
              turnsParams.svcSuffix = `%.${parsedPart.shortName.replace(/([%_\\])/g, '\\$1')}`;
            }
            if (harnessFilter) {
              having.push('lower(max_by(coding_agent, struct(time, request_id))) = lower(:harness)');
              turnsParams.harness = harnessFilter;
            }
            if (having.length) turnsSql += ' HAVING ' + having.join(' AND ');
            turnsSql += ' ORDER BY max(time) DESC, client_session_id ASC LIMIT 40';

            addSessions('agent_turns', await readBenchmark(turnsSql, turnsParams));
          } catch (e) {
            notes.push(
              isPermissionError(e)
                ? `Access denied reading ${turnsView}. Check transcript_readers membership.`
                : `Could not load transcript turns from ${turnsView}.`
            );
          }
        }

        if (sourceKind === 'agent_turns') return;
        try {
          const reviewParams: Record<string, string> = { tbl: reviewTable };
          let reviewSql = SESSION_REVIEW_LIST_SQL;
          if (ruleFilter || harnessFilter || parsedPart || sessionKey) {
            const filters: string[] = [];
            if (typeof sessionKey === 'string') {
              filters.push("sha2(get_json_object(inputs, '$.session_id'), 256) = :sessionKey");
              reviewParams.sessionKey = sessionKey;
            }
            if (ruleFilter) {
              filters.push(
                "array_join(array_sort(filter(coalesce(from_json(get_json_object(inputs, '$.reasons'), 'ARRAY<STRING>'), array()), r -> r IS NOT NULL AND r <> '' AND r <> 'sampled')), '+') = :rule"
              );
              reviewParams.rule = ruleFilter;
            }
            if (harnessFilter) {
              filters.push(
                "lower(coalesce(get_json_object(inputs, '$.harness'), get_json_object(inputs, '$.coding_agent'), '')) = lower(:harness)"
              );
              reviewParams.harness = harnessFilter;
            }
            if (parsedPart) {
              const safeLike = `%${parsedPart.shortName.replace(/([%_\\])/g, '\\$1')}%`;
              reviewParams.partLike = safeLike;
              const filterExpr =
                parsedPart.kind === 'skill'
                  ? "get_json_object(inputs, '$.signals.skills') LIKE :partLike"
                  : parsedPart.kind === 'mcp'
                    ? "get_json_object(inputs, '$.signals.tools') LIKE :partLike"
                    : "coalesce(get_json_object(inputs, '$.signals.models'), get_json_object(inputs, '$.model'), '') LIKE :partLike";
              filters.push(`(${filterExpr})`);
            }
            reviewSql = sessionReviewListSql(filters);
          }
          addSessions('session_review', await readBenchmark(reviewSql, reviewParams));
        } catch (e) {
          notes.push(
            isPermissionError(e)
              ? `Access denied reading ${reviewTable}. Check session_reviewers membership.`
              : `Could not load reviewed sessions from ${reviewTable}.`
          );
        }
      });

      // Merge the independently authorized lists. Stable ties keep direct
      // traces first and retain each query's session ID order.
      const lastSeen = (s: WorkspaceSessionOption) => Date.parse(s.lastTime ?? '') || 0;
      sessions.sort((a, b) => lastSeen(b) - lastSeen(a));
      return { sessions, notes };
    })
  );

  app.get('/api/cc/benchmarks/cost-preview', (req, res) =>
    send(res, async (): Promise<CostPreviewResponse> => {
      const model = typeof req.query.model === 'string' ? req.query.model.trim() : '';
      if (!MODEL_NAME_RE.test(model)) {
        throw new Refused('model query parameter must be a valid provider/model identifier', 400);
      }
      const suite = typeof req.query.suite === 'string' && req.query.suite.trim() ? req.query.suite.trim() : null;
      const tasksRaw = req.query.tasks === undefined ? 1 : Number(req.query.tasks);
      const attemptsRaw = req.query.attempts === undefined ? 1 : Number(req.query.attempts);
      if (!Number.isInteger(tasksRaw) || tasksRaw < 1 || tasksRaw > 50) {
        throw new Refused('tasks must be an integer between 1 and 50', 400);
      }
      if (!Number.isInteger(attemptsRaw) || attemptsRaw < 1 || attemptsRaw > 20) {
        throw new Refused('attempts must be an integer between 1 and 20', 400);
      }
      return computeCostPreview(req, { model, suite, tasks: tasksRaw, attempts: attemptsRaw });
    })
  );

  // Raw file upload -> OBO PUT to upload_inbox/_staging/<example_id>/ -> immediate cap-benchmark-intake run-now.
  app.post('/api/cc/benchmarks/upload', (req, res) =>
    send(res, async () => {
      const csrf = csrfProblem(req.header('x-cc-action'), 'upload');
      if (csrf) throw new Refused(csrf, 400);
      const body = await readRawBody(req, MAX_UPLOAD_BYTES);
      const checked = validateUploadInput({
        actionHeader: req.header('x-cc-action'),
        exampleId: req.query.example_id,
        sourceKind: req.query.source_kind,
        label: req.query.label,
        workType: req.query.work_type,
        suiteGoal: req.query.suite_goal,
        notes: req.query.notes,
        body,
      });
      if (!checked.ok) throw new Refused(checked.error, checked.status);
      const v = checked.value;
      const stagePath = stagingVolumePath(env.catalog, v.exampleId, v.sourceKind);

      const createdBy = await asUser(req, async () => {
        const who = await currentUser(req);
        if (!who) throw new Refused('cannot determine signed-in user identity for upload', 401);
        await assertBenchmarkApproverObo();
        await assertExampleIdAvailable(readBenchmark, { table: examplesTable, exampleId: v.exampleId });
        const caller = getCallerContext();
        if (!caller || caller.principal?.type !== 'user') {
          throw new Refused('signed-in user context is required for volume upload', 401);
        }
        const cfg = caller.client.config;
        const authType = typeof cfg.authType === 'string' && cfg.authType.trim() ? cfg.authType.trim() : 'unknown';
        const orgId =
          typeof cfg.hostType === 'function' &&
          String(cfg.hostType()) === 'unifiedHost' &&
          typeof cfg.workspaceId === 'string' &&
          cfg.workspaceId.trim()
            ? cfg.workspaceId.trim()
            : undefined;
        await putVolumeFileAsUser({
          workspaceUrl: env.workspaceUrl,
          volumePath: stagePath,
          catalog: env.catalog,
          body: v.body,
          // Another upload may still be staged with no active example row yet.
          overwrite: false,
          principalKind: caller.principal.type,
          authType,
          orgId,
          authenticate: (headers) => cfg.authenticate(headers),
        });
        return who;
      });

      const jobId = await findJobId(INTAKE_JOB_NAME);
      const run = await runNow(jobId, {
        example_id: v.exampleId,
        source_kind: v.sourceKind,
        label: v.label,
        source_session_id: '',
        work_type: v.workType,
        suite_goal: v.suiteGoal,
        notes: v.notes,
        created_by: createdBy,
      });
      return { run, exampleId: v.exampleId, stagingPath: stagePath };
    })
  );

  // Workspace session ingest (agent_turns or session_review) -> cap-benchmark-intake run-now.
  app.post('/api/cc/benchmarks/ingest', (req, res) =>
    send(res, async () => {
      if (req.is('application/json') === false) throw new Refused('Content-Type must be application/json', 400);
      const checked = validateIngestInput(req.header('x-cc-action'), isObj(req.body) ? req.body : {});
      if (!checked.ok) throw new Refused(checked.error, checked.status);
      const v = checked.value;

      const sourceTable = v.sourceKind === 'agent_turns' ? turnsView : reviewTable;
      const createdBy = await asUser(req, async () => {
        const who = await currentUser(req);
        if (!who) throw new Refused('cannot determine signed-in user identity for ingest', 401);
        await assertBenchmarkApproverObo();
        // Watching this run and reusing the result both require SELECT. A retry
        // can recover an already registered example through Jobs idempotency.
        await assertCanAccessBenchmarks(readBenchmark, examplesTable);
        await assertCanReadSession(readBenchmark, {
          sourceKind: v.sourceKind,
          table: sourceTable,
          sessionId: v.sourceSessionId,
          sourceRevision: v.sourceRevision,
        });
        return who;
      });

      const jobId = await findJobId(INTAKE_JOB_NAME);
      const params = {
        example_id: v.exampleId,
        source_kind: v.sourceKind,
        label: v.label,
        source_session_id: workspaceSessionReference(v),
        work_type: v.workType,
        suite_goal: v.suiteGoal,
        notes: v.notes,
        created_by: createdBy,
      };
      const token = v.intakeRequestId ? intakeIdempotencyToken(v.intakeRequestId, params) : undefined;
      const run = await runNow(jobId, params, token);
      return { run, exampleId: v.exampleId };
    })
  );

  // Generate & 3-point prove: recomputes cost preview server-side and refuses 409 if previewDigest changed.
  app.post('/api/cc/benchmarks/generate', (req, res) =>
    send(res, async () => {
      if (req.is('application/json') === false) throw new Refused('Content-Type must be application/json', 400);
      const checked = validateGenerateInput(req.header('x-cc-action'), isObj(req.body) ? req.body : {});
      if (!checked.ok) throw new Refused(checked.error, checked.status);
      const v = checked.value;

      await asUser(req, async () => {
        await assertBenchmarkApproverObo();
        await assertCanReadActiveExamples(readBenchmark, {
          table: examplesTable,
          exampleIds: v.exampleIds,
        });
      });

      const refreshed = await computeCostPreview(req, { model: v.model, suite: null, tasks: 1, attempts: 1 });
      const mismatch = verifyPreviewDigest(v.previewDigest, refreshed.preview);
      if (mismatch) {
        throw new Refused(mismatch.error, mismatch.status, {
          preview: refreshed.preview,
          previewDigest: refreshed.previewDigest,
          pricesNote: refreshed.pricesNote ?? null,
          pricesWarning: refreshed.pricesWarning ?? null,
        });
      }

      const genId = `gen-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
      const jobId = await findJobId(GENERATE_JOB_NAME);
      const run = await runNow(jobId, {
        primary_example_id: v.primaryExampleId,
        example_ids: v.exampleIds.join(','),
        gen_id: genId,
        task_slug: v.taskSlug,
        model: v.model,
        work_type: v.workType,
        suite_goal: v.suiteGoal,
        metrics_json: v.metrics.length > 0 ? JSON.stringify(v.metrics) : '',
      });
      return {
        run,
        genId,
        taskSlug: v.taskSlug,
        primaryExampleId: v.primaryExampleId,
        preview: refreshed.preview,
        previewDigest: refreshed.previewDigest,
      };
    })
  );

  // Always read the caller's actual bytes for Studio. getOrRehydrateForUser
  // checks only directory existence when its process-local record is warm.
  async function freshTask(
    who: string,
    task: Pick<StudioProofInput, 'stagingId' | 'taskSlug' | 'taskChecksum'>,
    dispatch = false
  ) {
    const store = deps?.stagedTaskStore;
    if (!store) throw new Refused('staged task store is unavailable on this server', 503);
    const cached = store.getForUser(task.stagingId, who);
    if (!cached.ok && cached.status !== 404) throw new Refused(cached.error, cached.status);
    const { rehydrateStagedTaskFromVolume } = await import('./tasks-staging');
    const files: { path: string; content: string }[] = [];
    const rec = await rehydrateStagedTaskFromVolume({
      catalog: env.catalog,
      target: env.target,
      callerUserId: who,
      stagingId: task.stagingId,
      reader:
        deps.taskVolumeReader ??
        makeDefaultOboVolumeReader(env.workspaceUrl, env.catalog, undefined, { requireComplete: true }),
      strictStudio: true,
      onValidatedFiles: (entries) => {
        if (!dispatch) return;
        for (const f of entries) {
          if (f.relPath === 'tests/metrics.json' || f.relPath === 'tests/hidden/checks/test_task.py')
            files.push({ path: f.relPath, content: f.bytes.toString('utf8') });
        }
      },
    }).catch(() => {
      throw new Refused('Could not verify the saved test files. Review them again.', 409);
    });
    if (
      !rec ||
      rec.suggestedSlug !== task.taskSlug ||
      rec.taskChecksum !== task.taskChecksum ||
      rec.taskName !== rec.suggestedRepo + '/' + task.taskSlug ||
      !isStudioTaskRepo(rec.suggestedRepo)
    )
      throw new Refused('The saved test no longer matches the reviewed files. Review it again.', 409);
    // Manual and guided Studio dispatch share the same preflight. Never
    // block read-only access to a receipt from an older version.
    if (dispatch) {
      const { unobservableDraft } = await import('./assistant/study-task-files');
      if (unobservableDraft({ files }))
        throw new Refused('The reference cannot demonstrate every metric. Review this case in Studio.', 422);
    }
    return rec;
  }

  async function proveUploaded(req: Request, v: ValidatedProveUploaded, studio?: StudioProofInput, begin?: () => void) {
    if (!ready) throw new Refused('Benchmark verification is unavailable.', 503);
    const { taskDir, taskSlug, packageDispatch } = await asUser(req, async () => {
      const who = await currentUser(req);
      if (!who) throw new Refused('cannot determine signed-in user identity for proving task', 401);
      await assertBenchmarkApproverObo();
      if (studio) {
        const rec = await freshTask(who, studio, true);
        return {
          taskDir: rec.volumePrefix,
          taskSlug: rec.suggestedSlug,
          packageDispatch: rec.suggestedRepo.startsWith('study-')
            ? undefined
            : stagedDispatch(studio, rec.volumePrefix, env.target),
        };
      }
      if (!v.stagingId)
        return { taskDir: `@kit/evals/harbor/tasks/${v.taskRepo}/${v.taskSlug}`, taskSlug: v.taskSlug! };
      if (!deps?.stagedTaskStore) throw new Refused('staged task store is unavailable on this server', 503);
      const found = await deps.stagedTaskStore.getOrRehydrateForUser(v.stagingId, who, {
        catalog: env.catalog,
        target: env.target,
        reader: deps.taskVolumeReader ?? makeDefaultOboVolumeReader(env.workspaceUrl, env.catalog),
      });
      if (!found.ok) throw new Refused(found.error, found.status);
      const rec = found.record;
      if (isStudioTaskRepo(rec.suggestedRepo)) {
        const task = {
          stagingId: v.stagingId,
          taskSlug: v.taskSlug || rec.suggestedSlug,
          taskChecksum: rec.taskChecksum,
        };
        const verified = await freshTask(who, task, true);
        return {
          taskDir: verified.volumePrefix,
          taskSlug: verified.suggestedSlug,
          packageDispatch: rec.suggestedRepo.startsWith('study-')
            ? undefined
            : stagedDispatch(task, verified.volumePrefix, env.target),
        };
      }
      return {
        taskDir: `/Volumes/${env.catalog}/cap_evals/upload_inbox/_tasks_staging/${rec.stagingUserHash}/${rec.stagingId}`,
        taskSlug: v.taskSlug || rec.suggestedSlug,
      };
    });

    const dispatch = packageDispatch ?? (studio && studioDispatch(studio, taskDir, env.target));
    const proofId = dispatch?.proofId ?? `proof-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
    const jobId = await findJobId(GENERATE_JOB_NAME);
    begin?.();
    const run = await runNow(
      jobId,
      {
        mode: 'prove_uploaded',
        proof_id: proofId,
        task_dir: taskDir,
        task_slug: taskSlug,
        model: v.model || `anthropic/${env.catalog}.cap_gateway.coding_default`,
      },
      dispatch?.token
    );
    if (!Number.isSafeInteger(run) || run <= 0) throw new Refused('Could not verify the proof submission.', 502);
    return { run, proofId, taskSlug, taskDir };
  }

  // Call outside the journal's OBO callback. Only this server-owned path
  // supplies a stable operation identity, never the standalone request body.
  const proveForStudio: ProveForStudio = async (req, input) => {
    const checked = studioProofInput.safeParse(input);
    if (!checked.success) throw new Refused('Invalid Studio proof request.', 400);
    let started = false;
    try {
      const { run, proofId, taskSlug } = await proveUploaded(req, checked.data, checked.data, () => {
        started = true;
      });
      return { run, proofId, taskSlug };
    } catch (error) {
      if (started) throw error;
      throw new ProofNotStarted(error instanceof Refused || error instanceof ActionRefused ? error.status : 503);
    }
  };

  // A manual proof can predate the journal or lose its response. Check the
  // authenticated package against Jobs before allowing a paid replacement.
  // An incomplete listing cannot establish that the upload was never used.
  const unsubmittedForStudio: UnsubmittedForStudio = async (req, task) => {
    try {
      const record = await asUser(req, async () => {
        const who = await currentUser(req);
        if (!who) throw new Refused('Sign in to check verification.', 401);
        await assertBenchmarkApproverObo();
        return freshTask(who, task);
      });
      const jobId = await findJobId(GENERATE_JOB_NAME);
      let token = '';
      for (let page = 0; page < PROOF_RUNS_MAX_PAGES; page++) {
        const listing = (await call('GET', '/api/2.2/jobs/runs/list', {
          job_id: String(jobId),
          limit: String(PROOF_RUNS_PAGE_LIMIT),
          expand_tasks: 'true',
          ...(token && { page_token: token }),
        })) as Json;
        if (!Array.isArray(listing.runs)) return false;
        for (const run of listing.runs) {
          if (!isObj(run) || run.job_id !== jobId || !Array.isArray(run.job_parameters) || run.next_page_token)
            return false;
          // The Jobs API supplies both a value and a possibly empty
          // default. Avoid silently accepting duplicate or conflicting keys.
          const parameters = run.job_parameters;
          const params = runParams(run);
          const single = (name: string) => {
            const matches = parameters.filter((p) => isObj(p) && p.name === name);
            const item: unknown = matches[0];
            return (
              matches.length === 1 &&
              isObj(item) &&
              typeof params[name] === 'string' &&
              (!item.default || item.default === params[name])
            );
          };
          if (!single('mode') || !single('task_dir')) return false;
          // A separately generated task has no upload directory.
          if (params.mode === '' && !params.task_dir && single('gen_id') && params.gen_id) continue;
          if (
            params.mode !== 'prove_uploaded' ||
            !params.task_dir ||
            !single('task_slug') ||
            !params.task_slug ||
            !single('proof_id') ||
            !params.proof_id ||
            params.task_dir.split('/').includes(task.stagingId) ||
            params.proof_id === stagedDispatch(task, record.volumePrefix, env.target).proofId
          )
            return false;
        }
        if (!listing.next_page_token) return !listing.has_more;
        if (typeof listing.next_page_token !== 'string') return false;
        token = listing.next_page_token;
      }
      return false;
    } catch {
      return false;
    }
  };

  // Recover the lost response with a bounded read. Neither another user's
  // staging path nor an unverified run id from an activity file is sufficient.
  const findStudioProof: FindStudioProof = async (req, input) => {
    const task = studioProofInput.parse(input);
    const record = await asUser(req, async () => {
      const who = await currentUser(req);
      if (!who) throw new Refused('Sign in to check verification.', 401);
      await assertBenchmarkApproverObo();
      return freshTask(who, task);
    });
    const taskDir = record.volumePrefix;
    const ids = studioDispatchIds(task, taskDir, env.target, record.suggestedRepo);
    const jobId = await findJobId(GENERATE_JOB_NAME);
    let pageToken = '';
    for (let page = 0; page < PROOF_RUNS_MAX_PAGES; page++) {
      const result = (await call('GET', '/api/2.2/jobs/runs/list', {
        job_id: String(jobId),
        limit: String(PROOF_RUNS_PAGE_LIMIT),
        expand_tasks: 'true',
        ...(pageToken ? { page_token: pageToken } : {}),
      })) as Json;
      if (!Array.isArray(result.runs)) return null;
      for (const run of result.runs.filter(isObj)) {
        const params = runParams(run);
        const proofId = params.proof_id;
        if (!proofId || !ids.has(proofId)) continue;
        if (
          run.job_id !== jobId ||
          params.mode !== 'prove_uploaded' ||
          params.task_dir !== taskDir ||
          params.task_slug !== task.taskSlug ||
          typeof run.run_id !== 'number' ||
          !Number.isSafeInteger(run.run_id) ||
          run.run_id <= 0
        )
          return null;
        return { proofId, taskSlug: task.taskSlug, run: run.run_id };
      }
      if (typeof result.next_page_token !== 'string' || !result.next_page_token) break;
      pageToken = result.next_page_token;
    }
    return null;
  };

  app.post('/api/cc/benchmarks/prove-uploaded', (req, res) =>
    send(res, async () => {
      if (req.is('application/json') === false) throw new Refused('Content-Type must be application/json', 400);
      const checked = validateProveUploadedInput(req.header('x-cc-action'), isObj(req.body) ? req.body : {});
      if (!checked.ok) throw new Refused(checked.error, checked.status);
      return proveUploaded(req, checked.value);
    })
  );

  // Check the caller's access before reading Jobs as the app service principal.
  async function readBenchmarkRun(
    req: Request,
    runId: string,
    scope?: { expected: ReturnType<typeof studioProofQuery.parse>; purpose: 'watch' | 'correct' }
  ) {
    const expected = scope?.expected;
    const owner = await asUser(req, async () => {
      await assertCanAccessBenchmarks(readBenchmark, examplesTable);
      if (!expected) return null;
      if (scope?.purpose === 'correct') await assertBenchmarkApproverObo();
      const user = await currentUser(req);
      if (!user) throw new Refused('Sign in to check these tests.', 401);
      return user;
    });
    const [intakeId, genId] = await Promise.all([findJobId(INTAKE_JOB_NAME), findJobId(GENERATE_JOB_NAME)]);
    const run = (await call('GET', '/api/2.2/jobs/runs/get', { run_id: runId })) as Json;
    const job: 'intake' | 'generate' | null =
      run.job_id === intakeId ? 'intake' : run.job_id === genId ? 'generate' : null;
    if (!job) {
      throw new Refused(`run ${runId} does not belong to ${INTAKE_JOB_NAME} or ${GENERATE_JOB_NAME}`, 404);
    }

    const [state, result] = runState(run);
    let modern = false;
    // Use the exact run, even after it falls out of the recent-runs window.
    // Never read another caller's output or accept a newer run for this slug.
    if (expected && owner) {
      const params = runParams(run);
      const dir = `/Volumes/${env.catalog}/cap_evals/upload_inbox/_tasks_staging/${stagingUserHashOf(owner)}/${expected.stagingId}`;
      if (
        job !== 'generate' ||
        run.run_id !== Number(runId) ||
        params.mode !== 'prove_uploaded' ||
        params.task_dir !== dir ||
        params.task_slug !== expected.taskSlug ||
        params.proof_id !== expected.proofId ||
        studioProofId(expected.proofId.split('-')[1], dir, expected) !== expected.proofId
      )
        throw new Refused('This run does not match the saved test.', 409);
      if (!ACTIVE_STATES.includes(state)) {
        const record = await asUser(req, () => freshTask(owner, expected));
        modern =
          !record.suggestedRepo.startsWith('study-') &&
          stagedDispatch(expected, record.volumePrefix, env.target).proofId === expected.proofId;
        if (scope?.purpose === 'correct' && !modern)
          throw new Refused('This run does not match the saved package.', 409);
      }
    }
    return { run, job, state, result, modern };
  }

  const readTaskOutput = async (taskRun: number) =>
    (await call('GET', '/api/2.2/jobs/runs/get-output', { run_id: String(taskRun) })) as Json;

  function scopedTaskRunId(run: Json, state: string, result: string | null, includeSuccess = false) {
    if (
      !(includeSuccess && state === 'TERMINATED' && result === 'SUCCESS') &&
      ((state !== 'TERMINATED' && state !== 'INTERNAL_ERROR') || !failedProofResult(result))
    )
      return null;
    if (!Array.isArray(run.tasks) || run.tasks.length !== 1 || run.next_page_token) return null;
    // runParams flattens repeated names. An ambiguous binding cannot authorize an edit.
    const parameters = Array.isArray(run.job_parameters) ? run.job_parameters.filter(isObj) : [];
    for (const name of ['mode', 'task_dir', 'task_slug', 'proof_id']) {
      if (parameters.filter((p) => p.name === name).length !== 1) return null;
    }
    const task: unknown = run.tasks[0];
    if (
      !isObj(task) ||
      task.task_key !== 'generate_and_prove' ||
      typeof task.run_id !== 'number' ||
      !Number.isSafeInteger(task.run_id) ||
      task.run_id <= 0 ||
      task.run_id === run.run_id
    )
      return null;
    const [taskState, taskResult] = runState(task);
    if (taskState !== 'TERMINATED' || taskResult !== result) return null;
    return task.run_id;
  }

  function failedOutput(
    output: Json,
    expected: ReturnType<typeof studioProofQuery.parse>,
    state: string,
    result: string | null
  ) {
    const { logs, logs_truncated } = output;
    // Even a quoted second verdict makes the output ambiguous for correction.
    if (typeof logs !== 'string' || logs.indexOf('proof_passed=') !== logs.lastIndexOf('proof_passed=')) return false;
    const { summary } = uploadedProofOutput(
      { logs, logs_truncated },
      expected.proofId,
      expected.taskSlug,
      state,
      result
    );
    return summary?.proofPassed === false && (summary.status === 'failed_proof' || summary.status === 'failed_lint');
  }

  // A failed Job alone could mean infrastructure trouble. Only the current
  // package's own failed prover or lint verdict permits a correction.
  const inspectStudioProof: InspectStudioProof = async (req, receipt, includeSuccess = true) => {
    const checked = studioProofQuery.safeParse(receipt);
    if (!ready || !checked.success || !Number.isSafeInteger(receipt.run) || receipt.run <= 0) return 'unconfirmed';
    try {
      const expected = checked.data;
      const { run, state, result } = await readBenchmarkRun(req, String(receipt.run), { expected, purpose: 'correct' });
      if (ACTIVE_STATES.includes(state)) return 'checking';
      const id = scopedTaskRunId(run, state, result, includeSuccess);
      if (id === null) return 'unconfirmed';
      const output = await readTaskOutput(id);
      if (result !== 'SUCCESS' && failedOutput(output, expected, state, result)) return 'failed';
      const { summary, proofIssue } = uploadedProofOutput(output, expected.proofId, expected.taskSlug, state, result);
      if (!summary || proofIssue) return 'unconfirmed';
      if (summary.proofPassed) return 'passed';
      if (result === 'SUCCESS' || summary.status !== 'rejected_integrity') return 'unconfirmed';
      // A single known diagnostic can identify a compiler issue. Never return
      // error text to chat or authorize editable changes for a screening failure.
      const marker =
        'proof_id=' +
        expected.proofId +
        ' task_slug=' +
        expected.taskSlug +
        ' status=rejected_integrity proof_passed=False advisories=0';
      const error =
        'RuntimeError: benchmark run failed (status=rejected_integrity) for ' +
        expected.taskSlug +
        ' (' +
        expected.proofId +
        '): presence of tests/verify.sh, tests/run_tests.py triggers the from-session template check ' +
        '(rename those files if this is a standard hand-built task, or match the from-session template); ' +
        'task.toml: potential secret detected (Hex High Entropy String)';
      return typeof output.logs === 'string' && output.logs.trim() === marker && output.error === error
        ? 'checksum'
        : 'screened';
    } catch {
      // Missing permissions, stale staging or unavailable evidence cannot unlock a test.
      return 'unconfirmed';
    }
  };
  const checkFailedStudioProof: CheckFailedStudioProof = async (req, receipt) =>
    (await inspectStudioProof(req, receipt, false)) === 'failed';

  app.get('/api/cc/benchmarks/runs/:run', (req, res) =>
    send(res, async (): Promise<BenchmarkRunStatusResponse & { studioVerified?: boolean }> => {
      const runId = String(req.params.run ?? '');
      if (!RUN_ID_RE.test(runId)) throw new Refused('invalid run id', 400);
      const scoped = req.query?.proofId !== undefined ? studioProofQuery.safeParse(req.query) : null;
      if (scoped && !scoped.success) throw new Refused('Invalid proof identity.', 400);
      const expected = scoped?.data;
      const { run, job, state, result, modern } = await readBenchmarkRun(
        req,
        runId,
        expected && { expected, purpose: 'watch' }
      );
      const url = typeof run.run_page_url === 'string' ? run.run_page_url : null;
      // INTERNAL_ERROR can wrap a normal failed wheel task. Only a scoped
      // current package and a matching terminal child can supply evidence.
      const failedRun = expected && modern ? scopedTaskRunId(run, state, result) : null;
      let correctable = false;
      const taskRun = failedRun ?? outputTaskRunId(run, state, result);

      let intakeSummary = null;
      let generateSummary = null;
      let proofIssue: ProofRunIssue | undefined;
      let error: string | null = null;
      if (job === 'intake' && result !== 'SUCCESS' && !ACTIVE_STATES.includes(state)) {
        // Conversion errors can quote the original upload or trace.
        error = 'Session intake did not complete. Check the session source and example ID.';
      } else if (taskRun !== null) {
        const params = runParams(run);
        const uploaded = job === 'generate' && params.mode === 'prove_uploaded';
        let output: Json;
        try {
          output = await readTaskOutput(taskRun);
        } catch (e) {
          // A historical Job can outlive its output. Keep its actual status and no proof verdict.
          if (!uploaded || classifyDatabricksError(e) !== 'not_found') throw e;
          output = {};
        }
        const logs = typeof output.logs === 'string' ? output.logs : '';
        const rawErr = typeof output.error === 'string' ? output.error : '';
        if (job === 'intake') {
          const summary = parseIntakeLogs(logs);
          if (summary && !copiesSession(summary.exampleId, params.source_session_id)) intakeSummary = summary;
        } else if (uploaded) {
          const proof = uploadedProofOutput(output, params.proof_id ?? '', params.task_slug ?? '', state, result);
          if (expected && failedRun !== null) correctable = failedOutput(output, expected, state, result);
          generateSummary = expected && proof.summary ? studioVerdict(proof.summary) : proof.summary;
          proofIssue = proof.proofIssue;
        } else if (/proof_id=\S+\s+task_slug=/.test(logs) || /proof_id=\S+\s+task_slug=/.test(rawErr)) {
          proofIssue = 'summary_mismatch';
        } else {
          generateSummary = parseGenerateLogs(rawErr ? `${logs}\n${rawErr}` : logs);
        }
        if (result !== 'SUCCESS') {
          const outErr = rawErr ? rawErr.split('\n')[0].slice(0, 260) : null;
          error = expected
            ? 'Verification did not complete successfully.'
            : outErr || `run ended with ${result ?? state}`;
        }
      }
      return {
        run: Number(runId),
        job,
        state,
        result,
        url,
        intakeSummary,
        generateSummary,
        ...(proofIssue ? { proofIssue } : {}),
        ...(expected
          ? {
              studioVerified: generateSummary?.proofPassed === true && !proofIssue,
              ...(generateSummary?.proofPassed === false && { studioCorrectable: correctable }),
            }
          : {}),
        error,
      };
    })
  );

  // A successful draft consumes staging. The recent-runs window can then
  // move past a saved proof. Verify its original Job without requiring the
  // deleted directory, returning only the identity needed to cross-check
  // the draft's independently verified proof file. Never authorize edits,
  // resubmissions or a fresh draft using this historical lookup.
  app.get('/api/cc/benchmarks/adoption-proof/:run', (req, res) =>
    send(res, async () => {
      res.setHeader('Cache-Control', 'private, no-store');
      const raw = String(req.params.run);
      const runId = Number(raw);
      const selection = adoptionProofQuery.safeParse(req.query);
      if (!selection.success || !/^[1-9][0-9]{0,15}$/.test(raw) || !Number.isSafeInteger(runId))
        throw new Refused('Invalid proof identity.', 400);
      const expected = selection.data;
      const caller = await asUser(req, async () => {
        await assertCanAccessBenchmarks(readBenchmark, examplesTable);
        await assertBenchmarkApproverObo();
        return resolveCurrentUserObo((statement, params) => runSqlStatement(env.warehouse, statement, params));
      }).catch(() => {
        throw new Refused('Sign in as the benchmark approver who staged these tests.', 403);
      });
      const mismatch = () => new Refused('Could not verify the original proof for these files.', 409);
      try {
        if (!env.evalAppId) throw mismatch();
        const jobId = await findJobId(GENERATE_JOB_NAME);
        const job = await call('GET', '/api/2.2/jobs/get', { job_id: String(jobId) });
        if (!isObj(job) || job.job_id !== jobId || job.run_as_user_name !== env.evalAppId) throw mismatch();
        const run = await call('GET', '/api/2.2/jobs/runs/get', { run_id: raw });
        if (
          !isObj(run) ||
          run.job_id !== jobId ||
          run.run_id !== runId ||
          run.next_page_token ||
          !Array.isArray(run.job_parameters) ||
          !Array.isArray(run.tasks) ||
          run.tasks.length !== 1
        )
          throw mismatch();
        const [state, result] = runState(run);
        const child: unknown = run.tasks[0];
        if (
          state !== 'TERMINATED' ||
          result !== 'SUCCESS' ||
          !isObj(child) ||
          child.task_key !== 'generate_and_prove' ||
          typeof child.run_id !== 'number' ||
          child.run_id === runId ||
          !Number.isSafeInteger(child.run_id) ||
          child.run_id < 1
        )
          throw mismatch();
        const [childState, childResult] = runState(child);
        if (childState !== state || childResult !== result) throw mismatch();
        const params = runParams(run);
        for (const name of ['mode', 'task_dir', 'task_slug', 'proof_id']) {
          const entries = run.job_parameters.filter((p) => isObj(p) && p.name === name);
          const entry: unknown = entries[0];
          if (entries.length !== 1 || !isObj(entry) || (entry.default && entry.default !== params[name]))
            throw mismatch();
        }
        const { taskStagingDirectory } = await import('./tasks-staging');
        const dir = taskStagingDirectory(env.catalog, stagingUserHashOf(caller), expected.stagingId);
        const proofId = params.proof_id;
        if (
          params.mode !== 'prove_uploaded' ||
          params.task_dir !== dir ||
          params.task_slug !== expected.taskSlug ||
          !studioProofQuery.safeParse({ ...expected, proofId }).success ||
          studioProofId(proofId.split('-')[1], dir, expected) !== proofId
        )
          throw mismatch();
        const proof = uploadedProofOutput(
          await readTaskOutput(child.run_id),
          proofId,
          expected.taskSlug,
          state,
          result
        );
        if (proof.proofIssue || proof.summary?.proofPassed !== true) throw mismatch();
        return { ...expected, run: runId, proofId, proofPassed: true, state, result };
      } catch {
        throw mismatch();
      }
    })
  );

  // Recent `mode=prove_uploaded` runs for the signed-in caller's staged tasks (plus installed @kit tasks).
  // Caller-verified via OBO first, then reads cap-benchmark-generate runs via SP; NEVER exposes another user's staged tasks.
  app.get('/api/cc/benchmarks/proof-runs', (req, res) =>
    send(res, async (): Promise<UploadedProofRunsResponse> => {
      const caller = await asUser(req, async () => {
        await assertCanAccessBenchmarks(readBenchmark, examplesTable);
        const who = await currentUser(req);
        if (!who) throw new Refused('cannot determine signed-in user identity', 401);
        return who;
      });
      const callerHash = stagingUserHashOf(caller);
      const userStagePrefix = `/Volumes/${env.catalog}/cap_evals/upload_inbox/_tasks_staging/${callerHash}/`;
      const kitTaskPrefix = '@kit/evals/harbor/tasks/';

      let genId: number;
      try {
        genId = await findJobId(GENERATE_JOB_NAME);
      } catch (e) {
        return { runs: [], problem: errorMessage(e) };
      }

      const matched: Array<{
        run: number;
        proofId: string;
        taskSlug: string;
        stagingId: string | null;
        state: string;
        result: string | null;
        url: string | null;
        startedAt: number | null;
        taskRunId: number | null;
      }> = [];

      let pageToken: string | null = null;
      let truncated = false;
      for (let page = 0; page < PROOF_RUNS_MAX_PAGES && matched.length < PROOF_RUNS_MAX_MATCHED; page++) {
        const listQuery: Record<string, string> = {
          job_id: String(genId),
          limit: String(PROOF_RUNS_PAGE_LIMIT),
          expand_tasks: 'true',
          ...(pageToken ? { page_token: pageToken } : {}),
        };
        const listed = (await call('GET', '/api/2.2/jobs/runs/list', listQuery)) as Json;
        const rawRuns = (Array.isArray(listed?.runs) ? listed.runs : []).filter(isObj);

        for (const r of rawRuns) {
          const params = runParams(r);
          if (params.mode !== 'prove_uploaded') continue;
          const proofId = (params.proof_id ?? '').trim();
          if (!proofId) continue;
          const taskDir = (params.task_dir ?? '').trim();
          // Explicitly reject path traversal segments (e.g. `..` or backslashes) alongside prefix confinement.
          if (taskDir.includes('\\') || taskDir.split('/').includes('..')) {
            continue;
          }
          let stagingId: string | null = null;
          if (taskDir.startsWith(userStagePrefix)) {
            const rest = taskDir.slice(userStagePrefix.length).split('/').filter(Boolean);
            const seg = rest[0]?.trim() ?? '';
            if (!seg || seg === '.' || seg === '..') continue;
            stagingId = seg;
          } else if (!taskDir.startsWith(kitTaskPrefix)) {
            // Belongs to another user's staging prefix or unrecognized location: never expose.
            continue;
          }
          const [state, result] = runState(r);
          const taskRunId = outputTaskRunId(r, state, result);
          matched.push({
            run: Number(r.run_id),
            proofId,
            taskSlug: (params.task_slug ?? '').trim(),
            stagingId,
            state,
            result,
            url: typeof r.run_page_url === 'string' ? r.run_page_url : null,
            startedAt: typeof r.start_time === 'number' ? r.start_time : null,
            taskRunId,
          });
          if (matched.length >= PROOF_RUNS_MAX_MATCHED) break;
        }

        const nextToken = typeof listed?.next_page_token === 'string' ? listed.next_page_token.trim() : '';
        truncated = !!nextToken || listed?.has_more === true || matched.length === PROOF_RUNS_MAX_MATCHED;
        if (!nextToken) break;
        pageToken = nextToken;
      }

      const runs: UploadedProofRunSummary[] = new Array<UploadedProofRunSummary>(matched.length);
      for (let offset = 0; offset < matched.length; offset += PROOF_RUNS_OUTPUT_CONCURRENCY) {
        const chunk = matched.slice(offset, offset + PROOF_RUNS_OUTPUT_CONCURRENCY);
        const resolvedChunk = await Promise.all(
          chunk.map(async (item): Promise<UploadedProofRunSummary> => {
            let proofPassed: boolean | null = null;
            let proofIssue: ProofRunIssue | undefined;
            if (item.taskRunId !== null) {
              try {
                const output = (await call('GET', '/api/2.2/jobs/runs/get-output', {
                  run_id: String(item.taskRunId),
                })) as Json;
                const proof = uploadedProofOutput(output, item.proofId, item.taskSlug, item.state, item.result);
                proofPassed = proof.summary?.proofPassed ?? null;
                proofIssue = proof.proofIssue;
              } catch {
                // Unavailable output leaves the proof unknown, independent of the Job result.
              }
            }
            return {
              run: item.run,
              proofId: item.proofId,
              taskSlug: item.taskSlug || 'task',
              stagingId: item.stagingId,
              state: item.state,
              result: item.result,
              proofPassed,
              ...(proofIssue ? { proofIssue } : {}),
              url: item.url,
              startedAt: item.startedAt,
            };
          })
        );
        for (let i = 0; i < resolvedChunk.length; i++) {
          runs[offset + i] = resolvedChunk[i];
        }
      }

      runs.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
      return { runs, ...(truncated && { truncated: true }) };
    })
  );

  // Read-only OBO preview of a generated Harbor task under benchmark_sessions/<example>/generated/<gen_id>/.
  // Strictly reads as the signed-in user (never falls back to cap-admin SP), never reads raw session trajectories or runs/,
  // scrubs every returned file and report string through redactSecrets(), and omits hidden grader tests unless include_grader=true.
  app.get('/api/cc/benchmarks/generated-preview', (req, res) =>
    send(res, async (): Promise<GeneratedTaskPreviewResponse> => {
      const checked = validateTaskPreviewQuery({
        primaryExampleId: req.query.primary_example_id,
        genId: req.query.gen_id,
        includeGrader: req.query.include_grader,
      });
      if (!checked.ok) throw new Refused(checked.error, checked.status);
      const { primaryExampleId, genId, includeGrader } = checked.value;
      const genDir = generatedDirVolumePath(env.catalog, primaryExampleId, genId);
      const taskDir = `${genDir}/task`;

      return asUser(req, async () => {
        await assertCanAccessBenchmarks(readBenchmark, examplesTable);
        let reader = deps?.benchmarkSessionsVolumeReader;
        if (!reader) {
          const caller = getCallerContext();
          if (!caller || caller.principal?.type !== 'user') {
            throw new Refused('signed-in user context is required for generated task preview', 401);
          }
          const cfg = caller.client.config;
          const orgId =
            typeof cfg.hostType === 'function' &&
            String(cfg.hostType()) === 'unifiedHost' &&
            typeof cfg.workspaceId === 'string' &&
            cfg.workspaceId.trim()
              ? cfg.workspaceId.trim()
              : undefined;
          reader = makeDefaultOboVolumeReader(env.workspaceUrl, env.catalog, (headers) => cfg.authenticate(headers), {
            volumeLabel: 'benchmark_sessions',
            orgId,
          });
        }

        const readFile = (relPath: string) =>
          reader.getFile(`${genDir}/${relPath}`, { maxBytes: MAX_PREVIEW_FILE_BYTES });

        const [reportBuf, instrBuf, dockerBuf, solveBuf, weakBuf] = await Promise.all([
          readFile('report.json'),
          readFile('task/instruction.md'),
          readFile('task/environment/Dockerfile'),
          readFile('task/solution/solve.sh'),
          readFile('task/solution/weak.sh'),
        ]);

        if (!reportBuf && !instrBuf && !dockerBuf && !solveBuf && !weakBuf) {
          throw new Refused(
            `generated task artifacts were not found at ${genDir}: confirm generation completed and was not purged`,
            404
          );
        }

        const instruction = instrBuf ? scrubAndBoundPreviewFile('instruction.md', instrBuf) : null;
        const dockerfile = dockerBuf ? scrubAndBoundPreviewFile('environment/Dockerfile', dockerBuf) : null;
        const solveSh = solveBuf ? scrubAndBoundPreviewFile('solution/solve.sh', solveBuf) : null;
        const weakSh = weakBuf ? scrubAndBoundPreviewFile('solution/weak.sh', weakBuf) : null;
        const report = reportBuf ? parseGeneratedReportJson(reportBuf.toString('utf8'), weakSh !== null) : null;

        const graderFiles: GeneratedTaskPreviewFile[] = [];
        if (includeGrader) {
          const [testShBuf, expectedBuf, hiddenEntries] = await Promise.all([
            readFile('task/tests/test.sh'),
            readFile('task/tests/expected_tests.json'),
            reader.listDir(`${taskDir}/tests/hidden`),
          ]);
          if (testShBuf) graderFiles.push(scrubAndBoundPreviewFile('tests/test.sh', testShBuf));
          if (expectedBuf) graderFiles.push(scrubAndBoundPreviewFile('tests/expected_tests.json', expectedBuf));
          if (Array.isArray(hiddenEntries)) {
            const safeHidden = hiddenEntries
              .filter(
                (e) => !e.isDirectory && !e.isSymlink && SAFE_HIDDEN_FILENAME_RE.test(e.name) && !e.name.includes('..')
              )
              .sort((a, b) => a.name.localeCompare(b.name))
              .slice(0, MAX_PREVIEW_HIDDEN_FILES);
            const hiddenBufs = await Promise.all(
              safeHidden.map(async (entry) => ({
                relPath: `tests/hidden/${entry.name}`,
                buf: await readFile(`task/tests/hidden/${entry.name}`),
              }))
            );
            for (const item of hiddenBufs) {
              if (item.buf) graderFiles.push(scrubAndBoundPreviewFile(item.relPath, item.buf));
            }
          }
        }

        return {
          primaryExampleId,
          genId,
          taskDir,
          report,
          instruction,
          dockerfile,
          solveSh,
          weakSh,
          graderIncluded: includeGrader,
          graderFiles,
        };
      });
    })
  );
  return { proveForStudio, findStudioProof, checkFailedStudioProof, inspectStudioProof, unsubmittedForStudio };
}
