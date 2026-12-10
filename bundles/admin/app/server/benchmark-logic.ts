// Pure validation, pricing-YAML parsing, output parsing, and preview-digest binding for S6b benchmarks.
// Kept pure and separate from HTTP/SDK calls so every guard is directly unit-tested (matching M7's change-binding.ts).

import { createHash } from 'node:crypto';
import { STAGING_ID_RE } from './input-edits';
import { redactSecrets } from './redact';
import { canonicalCostPreviewPayload, type PriceEntry } from '../shared/cost-preview';
import type {
  BenchmarkLabel,
  BenchmarkMetricProof,
  BenchmarkMetricSpec,
  CostPreviewResult,
  GeneratedTaskPreviewFile,
  GeneratedTaskProofPoint,
  GeneratedTaskReportPreview,
  ParsedGenerateSummary,
  ParsedIntakeSummary,
  UploadSourceKind,
  WorkspaceSourceKind,
} from '../shared/benchmark-types';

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
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const PLAIN_CATALOG_RE = /^[A-Za-z0-9_]+$/;
export const RUN_ID_RE = /^[0-9]{1,30}$/;
export const METRIC_NAME_RE = /^[a-z0-9][a-z0-9_]{0,63}$/;
export const MAX_REQUESTED_METRICS = 5;
export const MAX_METRIC_DESCRIPTION_CHARS = 200;
export const MAX_METRICS_JSON_BYTES = 4096;
const FORBIDDEN_UNICODE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;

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
  const suiteGoal = typeof input.suiteGoal === 'string' ? input.suiteGoal.trim().slice(0, 500) : '';
  const notes = typeof input.notes === 'string' ? input.notes.trim().slice(0, 2000) : '';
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
  exampleId: string;
  sourceKind: WorkspaceSourceKind;
  sourceSessionId: string;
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
  if (typeof body.exampleId !== 'string' || !EXAMPLE_ID_RE.test(body.exampleId)) {
    return { ok: false, status: 400, error: 'exampleId must match ^[a-z0-9][a-z0-9_-]{0,63}$' };
  }
  if (typeof body.sourceKind !== 'string' || !WORKSPACE_KINDS.includes(body.sourceKind as WorkspaceSourceKind)) {
    return { ok: false, status: 400, error: 'sourceKind must be agent_turns or session_review' };
  }
  if (typeof body.sourceSessionId !== 'string' || !SESSION_ID_RE.test(body.sourceSessionId.trim())) {
    return { ok: false, status: 400, error: 'sourceSessionId is required and must be a plain session identifier' };
  }
  if (typeof body.label !== 'string' || !LABELS.includes(body.label as BenchmarkLabel)) {
    return { ok: false, status: 400, error: 'label must be good, bad, or partly' };
  }
  const workType = typeof body.workType === 'string' ? body.workType.trim() : '';
  if (workType && !WORK_TYPE_RE.test(workType)) {
    return { ok: false, status: 400, error: 'workType contains disallowed characters' };
  }
  return {
    ok: true,
    value: {
      exampleId: body.exampleId,
      sourceKind: body.sourceKind as WorkspaceSourceKind,
      sourceSessionId: body.sourceSessionId.trim(),
      label: body.label as BenchmarkLabel,
      workType,
      suiteGoal: typeof body.suiteGoal === 'string' ? body.suiteGoal.trim().slice(0, 500) : '',
      notes: typeof body.notes === 'string' ? body.notes.trim().slice(0, 2000) : '',
    },
  };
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
  if (raw === undefined || raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, error: 'metrics must be an array of {name, description} objects' };
  if (raw.length === 0) return { ok: true, value: [] };
  if (raw.length > MAX_REQUESTED_METRICS) {
    return { ok: false, error: `at most ${MAX_REQUESTED_METRICS} metrics are allowed` };
  }
  const seen = new Set<string>();
  const out: BenchmarkMetricSpec[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item: unknown = raw[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `metrics[${i}] must be an object` };
    }
    const rec = item as Record<string, unknown>;
    const keys = Object.keys(rec);
    if (keys.length !== 2 || !keys.includes('name') || !keys.includes('description')) {
      return { ok: false, error: `metrics[${i}] must have exact keys 'name' and 'description'` };
    }
    if (typeof rec.name !== 'string' || !METRIC_NAME_RE.test(rec.name)) {
      return { ok: false, error: `metrics[${i}].name must match ^[a-z0-9][a-z0-9_]{0,63}$` };
    }
    if (seen.has(rec.name)) {
      return { ok: false, error: `duplicate metric name '${rec.name}'` };
    }
    seen.add(rec.name);
    if (typeof rec.description !== 'string' || FORBIDDEN_UNICODE_RE.test(rec.description)) {
      return { ok: false, error: `metrics[${i}].description must be plain text without control characters` };
    }
    const desc = rec.description.trim();
    if (!desc || desc.length > MAX_METRIC_DESCRIPTION_CHARS) {
      return {
        ok: false,
        error: `metrics[${i}].description must be 1..${MAX_METRIC_DESCRIPTION_CHARS} characters`,
      };
    }
    out.push({ name: rec.name, description: desc });
  }
  if (Buffer.byteLength(JSON.stringify(out), 'utf8') > MAX_METRICS_JSON_BYTES) {
    return { ok: false, error: `metrics payload exceeds ${MAX_METRICS_JSON_BYTES} bytes` };
  }
  return { ok: true, value: out };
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
  const filename = sourceKind === 'mlflow' ? 'trace.json' : 'session.jsonl';
  return `/Volumes/${catalog}/cap_evals/upload_inbox/_staging/${exampleId}/${filename}`;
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

// Parse benchmark_gen.py's stdout summary line:
//   gen_id=<id> task_slug=<slug> status=<status> proof_passed=<True|False> advisories=<n>
export function parseGenerateLogs(logs: string): ParsedGenerateSummary | null {
  const lines = logs.split(/\r?\n/).reverse();
  let metrics: BenchmarkMetricProof[] | undefined;
  for (const line of lines) {
    if (line.startsWith('metrics_json=')) {
      try {
        const parsed = JSON.parse(line.slice('metrics_json='.length)) as unknown;
        if (Array.isArray(parsed)) {
          metrics = parsed
            .filter(
              (m): m is BenchmarkMetricProof =>
                Boolean(m) &&
                typeof m === 'object' &&
                typeof (m as Record<string, unknown>).name === 'string' &&
                typeof (m as Record<string, unknown>).description === 'string' &&
                Array.isArray((m as Record<string, unknown>).tests)
            )
            .map((m) => ({
              name: m.name,
              description: m.description,
              tests: m.tests.filter((t): t is string => typeof t === 'string'),
              good: typeof m.good === 'number' && Number.isFinite(m.good) ? m.good : null,
              weak: typeof m.weak === 'number' && Number.isFinite(m.weak) ? m.weak : null,
              nop: typeof m.nop === 'number' && Number.isFinite(m.nop) ? m.nop : null,
            }));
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
      return {
        genId: m[1],
        taskSlug: m[2],
        status: m[3],
        proofPassed: m[4] === 'True',
        advisories: Number(m[5]),
        ...(metrics && metrics.length > 0 ? { metrics } : {}),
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
          harness: typeof parsed.harness === 'string' ? parsed.harness : null,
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
