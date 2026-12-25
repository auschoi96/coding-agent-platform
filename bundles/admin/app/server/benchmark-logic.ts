// Pure validation, pricing-YAML parsing, output parsing, and preview-digest binding for S6b benchmarks.
// Kept pure and separate from HTTP/SDK calls so every guard is directly unit-tested (matching M7's change-binding.ts).

import { createHash } from 'node:crypto';
import { redactChangeFileContent } from './changes';
import { STAGING_ID_RE } from './input-edits';
import { redactSecrets } from './redact';
import { canonicalCostPreviewPayload, type PriceEntry } from '../shared/cost-preview';
import { canonicalJsonStringify } from '../shared/study-types';
import { referencesSession } from '../shared/benchmark-types';
import {
  MAX_METRIC_DESCRIPTION_CHARS,
  MAX_METRICS_JSON_BYTES,
  MAX_REQUESTED_METRICS,
  METRIC_COLLECTOR_PROVENANCES,
  METRIC_DIRECTIONS,
  METRIC_KINDS,
  METRIC_NAME_RE,
  METRIC_SOURCES,
  validateRequestedMetricsSpec,
} from '../shared/metric-spec-contract';
import type {
  BenchmarkLabel,
  BenchmarkMetricDirection,
  BenchmarkMetricKind,
  BenchmarkMetricProof,
  BenchmarkMetricProvenance,
  BenchmarkMetricSource,
  BenchmarkMetricSpec,
  CostPreviewResult,
  GeneratedTaskPreviewFile,
  GeneratedTaskProofPoint,
  GeneratedTaskReportPreview,
  ParsedGenerateSummary,
  ParsedIntakeSummary,
  ProofPointResult,
  ProofPointsSummary,
  UploadSourceKind,
  WorkspaceSourceKind,
} from '../shared/benchmark-types';

export { MAX_METRIC_DESCRIPTION_CHARS, MAX_METRICS_JSON_BYTES, MAX_REQUESTED_METRICS, METRIC_NAME_RE };

// Matches evals/harbor/cap_harbor/session_intake.py MAX_STAGING_BYTES (10 MiB).
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const MAX_PREVIEW_FILE_BYTES = 256 * 1024;
export const MAX_PREVIEW_CHARS = 32_000;
export const MAX_PREVIEW_HIDDEN_FILES = 16;
export const SAFE_HIDDEN_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const EXAMPLE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const TASK_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const WORK_TYPE_RE = /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,63}$/;
export const MODEL_NAME_RE = /^[A-Za-z0-9._:/-]{1,160}$/;
export const SESSION_ID_RE = /^[A-Za-z0-9._:/-]{1,160}$/;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const PLAIN_CATALOG_RE = /^[A-Za-z0-9_]+$/;
export const RUN_ID_RE = /^[0-9]{1,30}$/;

const UPLOAD_KINDS: readonly UploadSourceKind[] = ['claude_code', 'codex', 'mlflow'];
const WORKSPACE_KINDS: readonly WorkspaceSourceKind[] = ['agent_turns', 'session_review'];
const LABELS: readonly BenchmarkLabel[] = ['good', 'bad', 'partly'];

export interface ValidationFailure {
  ok: false;
  status: number;
  error: string;
}

export type ValidationResult<T> = { ok: true; value: T } | ValidationFailure;

export function csrfProblem(actionHeader: string | undefined, expected: string): string | null {
  if (actionHeader !== expected) return `missing or mismatched X-CC-Action header (expected ${expected})`;
  return null;
}

export function previewDigestOf(preview: CostPreviewResult): string {
  return createHash('sha256').update(canonicalCostPreviewPayload(preview)).digest('hex');
}

export function verifyPreviewDigest(submitted: string, recomputed: CostPreviewResult): ValidationFailure | null {
  if (!SHA256_RE.test(submitted)) {
    return { ok: false, status: 400, error: 'previewDigest must be a 64-character hex SHA-256' };
  }
  const expected = previewDigestOf(recomputed);
  if (submitted !== expected) {
    return {
      ok: false,
      status: 409,
      error: `cost preview changed (${recomputed.display}): review and re-confirm the refreshed preview before starting generation`,
    };
  }
  return null;
}

export interface ValidatedUpload {
  exampleId: string;
  sourceKind: UploadSourceKind;
  label: BenchmarkLabel;
  workType: string;
  suiteGoal: string;
  notes: string;
  body: Buffer;
}

// Intake Job parameters remain in run history even after the upload is deleted.
export function scrubIntakeMetadata(value: unknown, limit?: number): string {
  const raw = typeof value === 'string' ? value.trim() : '';
  // Reuse the server's key-aware JSON scrubber for pasted metadata.
  const text = raw.startsWith('{') || raw.startsWith('[') ? redactChangeFileContent('metadata.json', raw) : raw;
  return redactSecrets(text).slice(0, limit);
}

export function validateUploadInput(input: {
  actionHeader: string | undefined;
  exampleId: unknown;
  sourceKind: unknown;
  label: unknown;
  workType: unknown;
  suiteGoal: unknown;
  notes: unknown;
  body: Buffer;
}): ValidationResult<ValidatedUpload> {
  const csrf = csrfProblem(input.actionHeader, 'upload');
  if (csrf) return { ok: false, status: 400, error: csrf };
  if (typeof input.exampleId !== 'string' || !EXAMPLE_ID_RE.test(input.exampleId)) {
    return {
      ok: false,
      status: 400,
      error: 'example_id must match ^[a-z0-9][a-z0-9_-]{0,63}$ (lowercase letters, digits, hyphens, underscores)',
    };
  }
  if (typeof input.sourceKind !== 'string' || !UPLOAD_KINDS.includes(input.sourceKind as UploadSourceKind)) {
    return { ok: false, status: 400, error: 'source_kind must be claude_code, codex, or mlflow' };
  }
  if (typeof input.label !== 'string' || !LABELS.includes(input.label as BenchmarkLabel)) {
    return { ok: false, status: 400, error: 'label must be good, bad, or partly' };
  }
  const workType = typeof input.workType === 'string' ? input.workType.trim() : '';
  if (workType && !WORK_TYPE_RE.test(workType)) {
    return { ok: false, status: 400, error: 'work_type contains disallowed characters' };
  }
  const suiteGoal = scrubIntakeMetadata(input.suiteGoal, 500);
  const notes = scrubIntakeMetadata(input.notes, 2000);
  if (!Buffer.isBuffer(input.body) || input.body.length === 0) {
    return { ok: false, status: 400, error: 'upload body must not be empty' };
  }
  if (input.body.length > MAX_UPLOAD_BYTES) {
    return {
      ok: false,
      status: 413,
      error: `upload exceeds ${Math.round(MAX_UPLOAD_BYTES / (1024 * 1024))} MiB limit (${input.body.length} bytes)`,
    };
  }
  return {
    ok: true,
    value: {
      exampleId: input.exampleId,
      sourceKind: input.sourceKind as UploadSourceKind,
      label: input.label as BenchmarkLabel,
      workType,
      suiteGoal,
      notes,
      body: input.body,
    },
  };
}

export interface ValidatedIngest {
  intakeRequestId?: string;
  exampleId: string;
  sourceKind: WorkspaceSourceKind;
  sourceSessionId: string;
  sourceRevision: string;
  label: BenchmarkLabel;
  workType: string;
  suiteGoal: string;
  notes: string;
}

export function validateIngestInput(
  actionHeader: string | undefined,
  body: Record<string, unknown>
): ValidationResult<ValidatedIngest> {
  const csrf = csrfProblem(actionHeader, 'ingest');
  if (csrf) return { ok: false, status: 400, error: csrf };
  const { intakeRequestId } = body;
  if (intakeRequestId !== undefined && (typeof intakeRequestId !== 'string' || !UUID_V4_RE.test(intakeRequestId))) {
    return { ok: false, status: 400, error: 'intakeRequestId must be a UUID v4' };
  }
  if (typeof body.exampleId !== 'string' || !EXAMPLE_ID_RE.test(body.exampleId)) {
    return { ok: false, status: 400, error: 'exampleId must match ^[a-z0-9][a-z0-9_-]{0,63}$' };
  }
  if (typeof body.sourceKind !== 'string' || !WORKSPACE_KINDS.includes(body.sourceKind as WorkspaceSourceKind)) {
    return { ok: false, status: 400, error: 'sourceKind must be agent_turns or session_review' };
  }
  if (typeof body.sourceSessionId !== 'string' || !SESSION_ID_RE.test(body.sourceSessionId.trim())) {
    return { ok: false, status: 400, error: 'sourceSessionId is required and must be a plain session identifier' };
  }
  if (typeof body.sourceRevision !== 'string' || !SHA256_RE.test(body.sourceRevision)) {
    return {
      ok: false,
      status: 400,
      error: 'Refresh the app or update the CLI, then select and review the session again.',
    };
  }
  if (typeof body.label !== 'string' || !LABELS.includes(body.label as BenchmarkLabel)) {
    return { ok: false, status: 400, error: 'label must be good, bad, or partly' };
  }
  const workType = typeof body.workType === 'string' ? body.workType.trim() : '';
  if (workType && !WORK_TYPE_RE.test(workType)) {
    return { ok: false, status: 400, error: 'workType contains disallowed characters' };
  }
  const sourceSessionId = body.sourceSessionId.trim();
  const suiteGoal = scrubIntakeMetadata(body.suiteGoal, 500);
  const notes = scrubIntakeMetadata(body.notes, 2000);
  if ([body.exampleId, workType, suiteGoal, notes].some((field) => referencesSession(field, sourceSessionId))) {
    return { ok: false, status: 400, error: 'Keep the private session ID out of the example ID and metadata.' };
  }
  return {
    ok: true,
    value: {
      ...(intakeRequestId ? { intakeRequestId: intakeRequestId.toLowerCase() } : {}),
      exampleId: body.exampleId,
      sourceKind: body.sourceKind as WorkspaceSourceKind,
      sourceSessionId,
      sourceRevision: body.sourceRevision,
      label: body.label as BenchmarkLabel,
      workType,
      suiteGoal,
      notes,
    },
  };
}

// The existing scrubbed Job parameter carries an opaque lookup and revision.
// '~' is outside the session ID alphabet. Keep raw IDs and transcripts out of Job history.
export function workspaceSessionReference(input: ValidatedIngest): string {
  return 'v1~' + createHash('sha256').update(input.sourceSessionId).digest('hex') + '~' + input.sourceRevision;
}

// Bind retries to the exact Job inputs, including the verified caller in created_by.
export function intakeIdempotencyToken(
  intakeRequestId: string,
  params: Record<string, string> & { created_by: string }
): string {
  return createHash('sha256').update(canonicalJsonStringify({ intakeRequestId, params })).digest('hex');
}

export interface ValidatedGenerate {
  primaryExampleId: string;
  exampleIds: string[];
  taskSlug: string;
  model: string;
  workType: string;
  suiteGoal: string;
  previewDigest: string;
  metrics: BenchmarkMetricSpec[];
}

export function validateMetricsSpec(
  raw: unknown
): { ok: true; value: BenchmarkMetricSpec[] } | { ok: false; error: string } {
  return validateRequestedMetricsSpec(raw);
}

export interface ValidatedProveUploaded {
  stagingId?: string;
  taskRepo?: string;
  taskSlug?: string;
  model?: string;
}

export function validateProveUploadedInput(
  actionHeader: string | undefined,
  body: Record<string, unknown>
): ValidationResult<ValidatedProveUploaded> {
  const csrf = csrfProblem(actionHeader, 'prove-uploaded');
  if (csrf) return { ok: false, status: 400, error: csrf };

  const rawModel = typeof body.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
  if (rawModel && !MODEL_NAME_RE.test(rawModel)) {
    return { ok: false, status: 400, error: 'model must be a valid provider/model identifier' };
  }

  if (typeof body.stagingId === 'string' && body.stagingId.trim()) {
    const stagingId = body.stagingId.trim();
    if (!STAGING_ID_RE.test(stagingId)) {
      return { ok: false, status: 400, error: 'stagingId is invalid' };
    }
    const rawSlug = typeof body.taskSlug === 'string' && body.taskSlug.trim() ? body.taskSlug.trim() : undefined;
    if (rawSlug && !TASK_SLUG_RE.test(rawSlug)) {
      return { ok: false, status: 400, error: 'taskSlug must match ^[a-z0-9][a-z0-9_-]{0,63}$' };
    }
    return { ok: true, value: { stagingId, taskSlug: rawSlug, model: rawModel } };
  }

  if (typeof body.taskRepo === 'string' && typeof body.taskSlug === 'string') {
    const taskRepo = body.taskRepo.trim();
    const taskSlug = body.taskSlug.trim();
    if (!TASK_SLUG_RE.test(taskRepo)) {
      return { ok: false, status: 400, error: 'taskRepo must match ^[a-z0-9][a-z0-9_-]{0,63}$' };
    }
    if (!TASK_SLUG_RE.test(taskSlug)) {
      return { ok: false, status: 400, error: 'taskSlug must match ^[a-z0-9][a-z0-9_-]{0,63}$' };
    }
    return { ok: true, value: { taskRepo, taskSlug, model: rawModel } };
  }

  return {
    ok: false,
    status: 400,
    error: 'provide either stagingId (staged upload) or taskRepo + taskSlug (installed custom task)',
  };
}

export function validateGenerateInput(
  actionHeader: string | undefined,
  body: Record<string, unknown>
): ValidationResult<ValidatedGenerate> {
  const csrf = csrfProblem(actionHeader, 'generate');
  if (csrf) return { ok: false, status: 400, error: csrf };
  if (body.confirmed !== true) {
    return { ok: false, status: 400, error: 'you must confirm the cost preview before starting generation' };
  }
  if (typeof body.previewDigest !== 'string' || !SHA256_RE.test(body.previewDigest)) {
    return { ok: false, status: 400, error: 'previewDigest must be a 64-character hex SHA-256' };
  }
  if (typeof body.primaryExampleId !== 'string' || !EXAMPLE_ID_RE.test(body.primaryExampleId)) {
    return { ok: false, status: 400, error: 'primaryExampleId must match ^[a-z0-9][a-z0-9_-]{0,63}$' };
  }
  const rawIds = Array.isArray(body.exampleIds) ? body.exampleIds : [body.primaryExampleId];
  const exampleIds = [...new Set(rawIds.filter((x): x is string => typeof x === 'string' && x.length > 0))];
  if (exampleIds.length === 0 || exampleIds.some((id) => !EXAMPLE_ID_RE.test(id))) {
    return { ok: false, status: 400, error: 'all exampleIds must match ^[a-z0-9][a-z0-9_-]{0,63}$' };
  }
  if (!exampleIds.includes(body.primaryExampleId)) exampleIds.unshift(body.primaryExampleId);
  if (typeof body.taskSlug !== 'string' || !TASK_SLUG_RE.test(body.taskSlug)) {
    return { ok: false, status: 400, error: 'taskSlug must match ^[a-z0-9][a-z0-9_-]{0,63}$' };
  }
  if (typeof body.model !== 'string' || !MODEL_NAME_RE.test(body.model.trim())) {
    return { ok: false, status: 400, error: 'model must be a valid provider/model identifier' };
  }
  const workType = typeof body.workType === 'string' ? body.workType.trim() : '';
  if (workType && !WORK_TYPE_RE.test(workType)) {
    return { ok: false, status: 400, error: 'workType contains disallowed characters' };
  }
  const metricsCheck = validateMetricsSpec(body.metrics);
  if (!metricsCheck.ok) {
    return { ok: false, status: 400, error: metricsCheck.error };
  }
  return {
    ok: true,
    value: {
      primaryExampleId: body.primaryExampleId,
      exampleIds,
      taskSlug: body.taskSlug,
      model: body.model.trim(),
      workType,
      suiteGoal: typeof body.suiteGoal === 'string' ? body.suiteGoal.trim().slice(0, 500) : '',
      previewDigest: body.previewDigest,
      metrics: metricsCheck.value,
    },
  };
}

export function stagingVolumePath(catalog: string, exampleId: string, sourceKind: UploadSourceKind): string {
  if (!PLAIN_CATALOG_RE.test(catalog)) throw new Error('invalid catalog');
  if (!EXAMPLE_ID_RE.test(exampleId)) throw new Error('invalid exampleId');
  if (!UPLOAD_KINDS.includes(sourceKind)) throw new Error('invalid upload kind');
  // One create-only slot per example, even when two people choose different
  // formats. Harbor selects the decoder by source kind. JSONL agents also
  // require this extension when converting the staged file.
  return `/Volumes/${catalog}/cap_evals/upload_inbox/_staging/${exampleId}/session.jsonl`;
}

// Minimal fail-closed parser for plain prices.yaml mappings (top-level model key -> indented input/cache_read/output/kind/source).
export function parsePricesYaml(yamlText: string): Record<string, PriceEntry> {
  const out: Record<string, PriceEntry> = {};
  let currentModel: string | null = null;
  let current: Partial<PriceEntry> = {};

  const flush = () => {
    if (
      currentModel &&
      typeof current.input === 'number' &&
      Number.isFinite(current.input) &&
      typeof current.cache_read === 'number' &&
      Number.isFinite(current.cache_read) &&
      typeof current.output === 'number' &&
      Number.isFinite(current.output) &&
      (current.kind === 'fitted' || current.kind === 'list') &&
      typeof current.source === 'string' &&
      current.source.trim().length > 0
    ) {
      out[currentModel] = {
        input: current.input,
        cache_read: current.cache_read,
        output: current.output,
        kind: current.kind,
        source: current.source,
      };
    }
    currentModel = null;
    current = {};
  };

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const topMatch = /^([A-Za-z0-9._:/-]+):\s*$/.exec(line);
    if (topMatch) {
      flush();
      currentModel = topMatch[1];
      continue;
    }
    if (!currentModel) continue;
    const subMatch = /^\s{2,}(input|cache_read|output|kind|source):\s*(.+)$/.exec(line);
    if (!subMatch) continue;
    const [, key, rawVal] = subMatch;
    const val = rawVal.trim().replace(/^["']|["']$/g, '');
    if (key === 'input' || key === 'cache_read' || key === 'output') {
      const num = Number(val);
      if (Number.isFinite(num) && num >= 0) current[key] = num;
    } else if (key === 'kind' || key === 'source') {
      current[key] = val;
    }
  }
  flush();
  return out;
}

const ORACLE_OFF_DISK_MARKER = 'verify: oracle off disk during run_suite';
const PROOF_FORBIDDEN_UNICODE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/gu;

function sanitizeProofText(raw: string, maxLen = 200): string {
  return raw.replace(PROOF_FORBIDDEN_UNICODE_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function emptyPoint(status: ProofPointResult['status'] = 'unknown'): ProofPointResult {
  return { status, reward: null, integrity: null };
}

function parsePointFromJsonEntry(raw: unknown, pointName: 'good' | 'weak' | 'nop'): ProofPointResult | null {
  if (raw === null) {
    return pointName === 'weak' ? emptyPoint('not_run') : emptyPoint('unknown');
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const pass = pointName === 'good' ? raw >= 1 : pointName === 'nop' ? raw === 0 : raw < 1;
    return { status: pass ? 'pass' : 'fail', reward: raw, integrity: null };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const reward = typeof obj.reward === 'number' && Number.isFinite(obj.reward) ? obj.reward : null;
  const integrity = typeof obj.integrity === 'number' && Number.isFinite(obj.integrity) ? obj.integrity : null;
  const detail = typeof obj.detail === 'string' && obj.detail.trim() ? sanitizeProofText(obj.detail, 180) : null;
  const rawStatus = typeof obj.status === 'string' ? obj.status.trim().toLowerCase() : '';
  let status: ProofPointResult['status'] = 'unknown';
  if (rawStatus === 'pass' || rawStatus === 'passed') status = 'pass';
  else if (rawStatus === 'fail' || rawStatus === 'failed') status = 'fail';
  else if (rawStatus === 'not_run' || rawStatus === 'skipped') status = 'not_run';
  else if (reward !== null) {
    const rewardOk = pointName === 'good' ? reward >= 1 : pointName === 'nop' ? reward === 0 : reward < 1;
    const integrityOk = integrity === null || integrity >= 1;
    status = rewardOk && integrityOk ? 'pass' : 'fail';
  }
  return { status, reward, integrity, ...(detail ? { detail } : {}) };
}

// Parse benchmark_gen.py's stdout summary line:
//   gen_id=<id> task_slug=<slug> status=<status> proof_passed=<True|False> advisories=<n>
// Also extracts optional `metrics_json=...`, `proof_json=...`, per-point proof lines
// (good/weak/nop/integrity), `_format_failed_proof_reason` errors, and the
// `verify: oracle off disk during run_suite` verification line when present.
export function parseGenerateLogs(logs: string): ParsedGenerateSummary | null {
  const rawLines = logs.split(/\r?\n/);
  const lines = [...rawLines].reverse();
  let metrics: BenchmarkMetricProof[] | undefined;
  let oracleOffDiskLine: string | null = null;
  let explicitPointsFound = false;
  const points: ProofPointsSummary = {
    good: emptyPoint('unknown'),
    weak: emptyPoint('unknown'),
    nop: emptyPoint('unknown'),
    integrity: 'unknown',
  };
  const proofErrors: string[] = [];

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (trimmed.includes(ORACLE_OFF_DISK_MARKER)) {
      const idx = trimmed.indexOf(ORACLE_OFF_DISK_MARKER);
      oracleOffDiskLine = sanitizeProofText(trimmed.slice(idx), 200);
    }

    if (trimmed.startsWith('proof_json=')) {
      try {
        const parsed = JSON.parse(trimmed.slice('proof_json='.length)) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          for (const key of ['good', 'weak', 'nop'] as const) {
            if (key in rec) {
              const parsedPt = parsePointFromJsonEntry(rec[key], key);
              if (parsedPt) {
                points[key] = parsedPt;
                explicitPointsFound = true;
              }
            }
          }
          if ('integrity' in rec) {
            const rawInt = rec.integrity;
            if (
              rawInt === true ||
              rawInt === 'pass' ||
              rawInt === 'clean' ||
              (typeof rawInt === 'number' && rawInt >= 1)
            ) {
              points.integrity = 'pass';
              explicitPointsFound = true;
            } else if (
              rawInt === false ||
              rawInt === 'fail' ||
              rawInt === 'hack' ||
              (typeof rawInt === 'number' && rawInt < 1)
            ) {
              points.integrity = 'fail';
              explicitPointsFound = true;
            }
          }
          if (Array.isArray(rec.errors)) {
            for (const err of rec.errors) {
              if (typeof err === 'string' && err.trim()) {
                proofErrors.push(sanitizeProofText(err, 200));
              }
            }
          }
        }
      } catch {
        // ignore malformed proof_json line
      }
      continue;
    }

    const pointLine = /^(?:proof_point=|proof\[)(good|weak|nop)(?:\]|\b)[\s:]+(.+)$/i.exec(trimmed);
    if (pointLine) {
      const key = pointLine[1].toLowerCase() as 'good' | 'weak' | 'nop';
      const rest = pointLine[2];
      const rewM = /\breward=([-+]?\d+(?:\.\d+)?)\b/i.exec(rest);
      const intM = /\bintegrity=([-+]?\d+(?:\.\d+)?)\b/i.exec(rest);
      const statusM = /\bstatus=(pass|passed|fail|failed|not_run|skipped)\b/i.exec(rest);
      const reward = rewM ? Number(rewM[1]) : points[key].reward;
      const integrity = intM ? Number(intM[1]) : points[key].integrity;
      let status: ProofPointResult['status'] = points[key].status;
      if (statusM) {
        const s = statusM[1].toLowerCase();
        status = s.startsWith('pass') ? 'pass' : s.startsWith('fail') ? 'fail' : 'not_run';
      } else if (reward !== null) {
        const rewardOk = key === 'good' ? reward >= 1 : key === 'nop' ? reward === 0 : reward < 1;
        const intOk = integrity === null || integrity >= 1;
        status = rewardOk && intOk ? 'pass' : 'fail';
      }
      points[key] = { status, reward, integrity };
      explicitPointsFound = true;
      continue;
    }

    const genIntM = /\bgen_integrity=(clean|pass|passed|hack|fail|failed|suspicious)\b/i.exec(trimmed);
    if (genIntM) {
      const v = genIntM[1].toLowerCase();
      points.integrity = v === 'clean' || v === 'pass' || v === 'passed' ? 'pass' : 'fail';
      if (points.integrity === 'fail') points.integrityDetail = `gen_integrity=${v}`;
      explicitPointsFound = true;
    }

    const failReasonM = /proof failed for \S+ \([^)]+\):\s*(.+)$/.exec(trimmed);
    if (failReasonM) {
      const items = failReasonM[1]
        .split(';')
        .map((s) => sanitizeProofText(s, 200))
        .filter(Boolean);
      for (const item of items) {
        proofErrors.push(item);
        const ptM = /^(good|weak|nop):\s*(.+)$/i.exec(item);
        if (ptM) {
          const key = ptM[1].toLowerCase() as 'good' | 'weak' | 'nop';
          const detail = ptM[2];
          const scoredM = /scored\s+([-+]?\d+(?:\.\d+)?)/i.exec(detail);
          const intErrM = /integrity\s+is\s+([-+]?\d+(?:\.\d+)?|None)/i.exec(detail);
          points[key] = {
            status: 'fail',
            reward: scoredM ? Number(scoredM[1]) : points[key].reward,
            integrity: intErrM && intErrM[1] !== 'None' ? Number(intErrM[1]) : points[key].integrity,
            detail,
          };
          if (intErrM) {
            points.integrity = 'fail';
            points.integrityDetail = item;
          }
          explicitPointsFound = true;
        } else if (/integrity/i.test(item)) {
          points.integrity = 'fail';
          points.integrityDetail = item;
          explicitPointsFound = true;
        }
      }
    }
  }

  for (const line of lines) {
    if (line.startsWith('metrics_json=')) {
      try {
        const parsed = JSON.parse(line.slice('metrics_json='.length)) as unknown;
        if (Array.isArray(parsed)) {
          metrics = parsed
            .filter(
              (m): m is Record<string, unknown> =>
                Boolean(m) &&
                typeof m === 'object' &&
                !Array.isArray(m) &&
                typeof (m as Record<string, unknown>).name === 'string' &&
                typeof (m as Record<string, unknown>).description === 'string' &&
                Array.isArray((m as Record<string, unknown>).tests)
            )
            .map((rawRec) => {
              const proof: BenchmarkMetricProof = {
                name: String(rawRec.name),
                description: String(rawRec.description),
                tests: (rawRec.tests as unknown[]).filter((t): t is string => typeof t === 'string'),
                good: typeof rawRec.good === 'number' && Number.isFinite(rawRec.good) ? rawRec.good : null,
                weak: typeof rawRec.weak === 'number' && Number.isFinite(rawRec.weak) ? rawRec.weak : null,
                nop: typeof rawRec.nop === 'number' && Number.isFinite(rawRec.nop) ? rawRec.nop : null,
              };
              if (typeof rawRec.kind === 'string' && (METRIC_KINDS as readonly string[]).includes(rawRec.kind)) {
                proof.kind = rawRec.kind as BenchmarkMetricKind;
              }
              if (
                typeof rawRec.direction === 'string' &&
                (METRIC_DIRECTIONS as readonly string[]).includes(rawRec.direction)
              ) {
                proof.direction = rawRec.direction as BenchmarkMetricDirection;
              }
              if (
                Array.isArray(rawRec.range) &&
                rawRec.range.length === 2 &&
                typeof rawRec.range[0] === 'number' &&
                Number.isFinite(rawRec.range[0]) &&
                typeof rawRec.range[1] === 'number' &&
                Number.isFinite(rawRec.range[1]) &&
                rawRec.range[0] < rawRec.range[1]
              ) {
                proof.range = [rawRec.range[0], rawRec.range[1]];
              }
              if (typeof rawRec.unit === 'string' && rawRec.unit.trim()) {
                proof.unit = sanitizeProofText(rawRec.unit, 16);
              }
              if (typeof rawRec.source === 'string' && (METRIC_SOURCES as readonly string[]).includes(rawRec.source)) {
                proof.source = rawRec.source as BenchmarkMetricSource;
              }
              if (
                typeof rawRec.provenance === 'string' &&
                (METRIC_COLLECTOR_PROVENANCES as readonly string[]).includes(rawRec.provenance)
              ) {
                proof.provenance = rawRec.provenance as BenchmarkMetricProvenance;
              }
              if (typeof rawRec.gating_threshold === 'number' && Number.isFinite(rawRec.gating_threshold)) {
                proof.gating_threshold = rawRec.gating_threshold;
              }
              return proof;
            });
        }
      } catch {
        // ignore malformed metrics_json line
      }
      continue;
    }
    const m =
      /(?:gen_id|proof_id)=(\S+)\s+task_slug=(\S+)\s+status=(\S+)\s+proof_passed=(True|False)\s+advisories=(\d+)/.exec(
        line
      );
    if (m) {
      const proofPassed = m[4] === 'True';
      if (explicitPointsFound) {
        const ptIntegrities = [points.good.integrity, points.weak.integrity, points.nop.integrity].filter(
          (v): v is number => v !== null
        );
        if (points.integrity === 'unknown' && ptIntegrities.length > 0) {
          points.integrity = ptIntegrities.every((v) => v >= 1) ? 'pass' : 'fail';
        }
        if (proofPassed && points.integrity === 'unknown') {
          points.integrity = 'pass';
        }
      }
      const uniqueErrors = Array.from(new Set(proofErrors));
      return {
        genId: m[1],
        taskSlug: m[2],
        status: m[3],
        proofPassed,
        advisories: Number(m[5]),
        ...(metrics && metrics.length > 0 ? { metrics } : {}),
        ...(explicitPointsFound ? { proofPoints: points } : {}),
        ...(oracleOffDiskLine ? { oracleOffDiskLine } : {}),
        ...(uniqueErrors.length > 0 ? { proofErrors: uniqueErrors } : {}),
      };
    }
  }
  return null;
}

// Parse session_intake.py --ingest stdout JSON line.
export function parseIntakeLogs(logs: string): ParsedIntakeSummary | null {
  const lines = logs
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .reverse();
  for (const line of lines) {
    if (!line.startsWith('{')) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (typeof parsed.example_id === 'string' && typeof parsed.label === 'string') {
        return {
          exampleId: parsed.example_id,
          sourceKind: typeof parsed.source_kind === 'string' ? parsed.source_kind : '',
          harness: typeof parsed.harness === 'string' ? scrubIntakeMetadata(parsed.harness, 160) : null,
          label: parsed.label,
          stepCount: typeof parsed.step_count === 'number' ? parsed.step_count : null,
          volumePath: typeof parsed.volume_path === 'string' ? parsed.volume_path : null,
          trajectorySha256: typeof parsed.trajectory_sha256 === 'string' ? parsed.trajectory_sha256 : null,
        };
      }
    } catch {
      // keep scanning
    }
  }
  return null;
}

export interface ValidatedTaskPreviewQuery {
  primaryExampleId: string;
  genId: string;
  includeGrader: boolean;
}

export function validateTaskPreviewQuery(query: {
  primaryExampleId: unknown;
  genId: unknown;
  includeGrader?: unknown;
}): ValidationResult<ValidatedTaskPreviewQuery> {
  const primaryExampleId = typeof query.primaryExampleId === 'string' ? query.primaryExampleId.trim() : '';
  const genId = typeof query.genId === 'string' ? query.genId.trim() : '';
  if (!EXAMPLE_ID_RE.test(primaryExampleId)) {
    return {
      ok: false,
      status: 400,
      error: 'primary_example_id must match ^[a-z0-9][a-z0-9_-]{0,63}$',
    };
  }
  if (!EXAMPLE_ID_RE.test(genId)) {
    return {
      ok: false,
      status: 400,
      error: 'gen_id must match ^[a-z0-9][a-z0-9_-]{0,63}$',
    };
  }
  const rawGrader = typeof query.includeGrader === 'string' ? query.includeGrader.trim().toLowerCase() : '';
  const includeGrader = rawGrader === 'true' || rawGrader === '1';
  return {
    ok: true,
    value: { primaryExampleId, genId, includeGrader },
  };
}

export function generatedDirVolumePath(catalog: string, primaryExampleId: string, genId: string): string {
  if (!PLAIN_CATALOG_RE.test(catalog)) throw new Error('invalid catalog');
  if (!EXAMPLE_ID_RE.test(primaryExampleId)) throw new Error('invalid primaryExampleId');
  if (!EXAMPLE_ID_RE.test(genId)) throw new Error('invalid genId');
  return `/Volumes/${catalog}/cap_evals/benchmark_sessions/${primaryExampleId}/generated/${genId}`;
}

function stripUnsafeControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0x7f)) {
      out += text[i];
    }
  }
  return out;
}

export function scrubAndBoundPreviewFile(relPath: string, rawBuf: Buffer): GeneratedTaskPreviewFile {
  const bytes = rawBuf.byteLength;
  const decoded = stripUnsafeControlChars(rawBuf.toString('utf8'));
  const redacted = redactSecrets(decoded);
  const truncated = redacted.length > MAX_PREVIEW_CHARS;
  const content = truncated ? `${redacted.slice(0, MAX_PREVIEW_CHARS)}\n… [truncated]` : redacted;
  return {
    path: relPath,
    content,
    truncated,
    bytes,
  };
}

function parseProofPoint(raw: unknown): GeneratedTaskProofPoint | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const reward = typeof rec.reward === 'number' && Number.isFinite(rec.reward) ? rec.reward : null;
  const integrity = typeof rec.integrity === 'number' && Number.isFinite(rec.integrity) ? rec.integrity : null;
  if (reward === null && integrity === null) return null;
  return { reward, integrity };
}

function scrubStringArray(raw: unknown, maxItems = 50): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (out.length >= maxItems) break;
    if (typeof item !== 'string') continue;
    const cleaned = redactSecrets(stripUnsafeControlChars(item)).trim();
    if (cleaned) out.push(cleaned.slice(0, 600));
  }
  return out;
}

export function parseGeneratedReportJson(rawText: string, hasWeakFile: boolean): GeneratedTaskReportPreview | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const rec = parsed as Record<string, unknown>;
  const proofRaw =
    rec.proof && typeof rec.proof === 'object' && !Array.isArray(rec.proof)
      ? (rec.proof as Record<string, unknown>)
      : {};
  const good = parseProofPoint(proofRaw.good);
  const weak = parseProofPoint(proofRaw.weak);
  const nop = parseProofPoint(proofRaw.nop);
  const status = typeof rec.status === 'string' && rec.status.trim() ? rec.status.trim() : null;
  const proofPassed = typeof proofRaw.passed === 'boolean' ? proofRaw.passed : null;
  return {
    status,
    proofPassed,
    hasWeak: hasWeakFile || weak !== null,
    proof: {
      good,
      weak,
      nop,
      errors: scrubStringArray(proofRaw.errors),
    },
    advisories: scrubStringArray(rec.solvability_warnings),
    staticIssues: scrubStringArray(rec.static_issues),
    lintErrors: scrubStringArray(rec.lint_errors),
    errorTail: scrubStringArray(rec.error_tail, 25),
  };
}
