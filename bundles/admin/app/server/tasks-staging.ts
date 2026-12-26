// Server-side OBO upload staging, .zip/folder normalization, Harbor v0.26.0 dirhash checksum,
// caller-bound StagedTaskStore, and Suites & Tasks listing with honest proof status for
// governed "Bring Your Own Benchmark" (`draft_benchmark_task`).
//
// Security & UC grant invariants:
// - Approvers hold `READ_VOLUME` + `WRITE_VOLUME` on the ephemeral `cap_evals.upload_inbox` volume
//   (required by UC Files API PUT `?overwrite=true`), and ZERO grants on `cap_evals.benchmark_sessions`.
//   `cap-eval` (`cap-benchmark-generate` / `cap-draft-change`) holds `READ_VOLUME` + `WRITE_VOLUME` on both.
// - Every uploaded task file is written as the signed-in user (OBO `putVolumeFileAsUser`, `overwrite=true`)
//   to `/Volumes/<catalog>/cap_evals/upload_inbox/_tasks_staging/<userHash>/<stagingId>/<relPath>`
//   (each `stagingId` is random so there is nothing to clobber).
// - The validated bundle + SHA-256 manifest is cached in `StagedTaskStore` bound strictly to OBO `SELECT current_user()`.
// - Proof status is read-only from existing `cap_evals.harbor_trials` (`harness IN ('oracle', 'nop')`);
//   zero new tables, zero Terraform changes, zero grant changes.

import { createHash, randomBytes } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { z } from 'zod';
import { getExecutionContext } from '@databricks/appkit';
import type { Application, NextFunction, Request, Response } from 'express';
import type {
  BenchmarkSuiteProfileSummary,
  BenchmarkSuiteSummary,
  BenchmarkSuitesResponse,
  CustomTaskEntry,
  DiscardDraftBaselineResponse,
  EditableStagedTaskFile,
  StagedBenchmarkTaskListItem,
  StagedBenchmarkTaskSummary,
  StagedBenchmarkTasksResponse,
  StagedTaskEditResponse,
  StagedTaskEditableFilesResponse,
} from '../shared/benchmark-types';
import {
  evaluateSuiteMetricLock,
  parseAcceptedYamlEntries,
  parseMetricsJsonDeclarations,
  removeRunIdsFromAcceptedYaml,
  type LockedMetricDeclaration,
} from '../shared/metric-lock';
import { hasContinuousMetricInMetricsJson } from '../shared/pilot-shakedown';
import { isStudioTaskRepo } from '../shared/studio-task-repo';
import { installedMetrics } from './assistant/installed-metrics';
import { installedQuestionDigest } from './assistant/question-contract';
import { ActionRefused } from './actions/broker';
import { checkCsrfAndJson } from './actions/routes';
import {
  Refused,
  makeDefaultOboVolumeReader,
  putVolumeFileAsUser,
  type TaskVolumeReader,
  type VolumeDirectoryEntry,
} from './benchmarks';
import { mapWithConcurrency } from './changes';
import {
  ENV_NAME_RE,
  SHA256_RE,
  STAGING_ID_RE,
  STAGING_USER_HASH_RE,
  SUITE_NAME_RE,
  parseJsonStrict,
  parsePlainKitYaml,
  sha256Hex,
} from './input-edits';
import { sampleCoverage } from './sample-coverage';
import {
  PLAIN_CATALOG_RE,
  classifyDatabricksError,
  databricksRequest,
  installRecordPath,
  nextActionForPermission,
  readInstallRecord,
  runSqlStatement,
  type ApiCall,
  type AsUser,
  type SqlRunner,
} from './install-record';
import { errorMessage, type KitEnv } from './kit';
import {
  compileMetricTemplatesToTaskArtifacts,
  type CompiledCollectorsDoc,
  type CompiledMetricsV2Doc,
} from './metric-template';
import { normalizeStagingUserId, stagingUserHashOf } from './skills-staging';
import { readVolumeStreamBounded, VolumeReadError } from './volume-stream';

export const MAX_TASK_FILES = 128;
export const MAX_TASK_FILE_BYTES = 1024 * 1024; // 1 MB (matches draft_change.py FILE_MAX)
export const MAX_TASK_TOTAL_BYTES = 3 * 1024 * 1024; // 3 MB
export const MAX_TASK_ZIP_BYTES = 4 * 1024 * 1024; // 4 MB
export const MAX_TASK_JSON_BODY = '6mb';
export const MAX_TASK_JSON_BODY_BYTES = 6 * 1024 * 1024;
export const STAGED_TASK_TTL_MS = 30 * 60 * 1000;
export const MAX_STAGED_TASKS_PER_USER = 32;
export const MAX_LISTED_STAGED_FOLDERS = 50;
const STAGED_LIST_CONCURRENCY = 6;

export const TASK_SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TASK_REL_SEG_RE = /^[A-Za-z0-9._@+-]{1,128}$/;
function hasDisallowedControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f) {
      return true;
    }
  }
  return false;
}
const REQUIRED_CORE_TASK_FILES = [
  'task.toml',
  'instruction.md',
  'environment/Dockerfile',
  'tests/test.sh',
  'solution/solve.sh',
] as const;

// Studio drafts have a fixed layout outside the author's environment/base/ starters.
// The study compiler checks the exact starter paths and contents against the plan.
const STUDIO_TASK_FILES = new Set<string>([
  ...REQUIRED_CORE_TASK_FILES,
  'solution/weak.sh',
  'tests/verify.sh',
  'tests/run_tests.py',
  'tests/hidden/checks/__init__.py',
  'tests/hidden/checks/test_task.py',
  'tests/expected_tests.json',
  'tests/metrics.json',
]);

const SHIPPED_DEFAULT_SUITES: ReadonlyArray<{ suitePath: string; suiteName: string }> = [
  { suitePath: 'suites/calibrated.yaml', suiteName: 'calibrated' },
  { suitePath: 'suites/smoke.yaml', suiteName: 'smoke' },
];

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export class TaskStagingRefused extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly nextAction = 'Fix the uploaded benchmark task files and retry.'
  ) {
    super(message);
    this.name = 'TaskStagingRefused';
  }
}

export interface StagedTaskFileEntry {
  relPath: string;
  bytes: number;
  sha256: string;
}

export interface StagedTaskRecord {
  stagingId: string;
  userId: string;
  stagingUserHash: string;
  catalog: string;
  target: string;
  suggestedRepo: string;
  suggestedSlug: string;
  taskName: string | null;
  taskChecksum: string;
  files: StagedTaskFileEntry[];
  filesManifest: Record<string, string>;
  editableContents?: Record<string, string>;
  totalBytes: number;
  hasMetricsJson: boolean;
  usesFromSessionTemplate: boolean;
  volumePrefix: string;
  stagedAt: string;
  expiresAt: string;
}

const EDITABLE_EXACT_TASK_PATHS = new Set<string>([
  'instruction.md',
  'tests/metrics.json',
  'tests/collectors.json',
  'tests/test.sh',
]);
const STUDY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const STUDY_SPECS_TABLE = 'cap_evals.study_specs_v1';

/**
 * Paths allowed for in-place editing under the collapsed Advanced editor before adoption.
 * Keeps Dockerfile, task.toml, solution/solve.sh, and template-parity tests/verify.sh
 * immutable in quick edits so core container/identity/template contracts stay explicit.
 */
export function isEditableTaskFilePath(relPath: string): boolean {
  if (EDITABLE_EXACT_TASK_PATHS.has(relPath)) return true;
  if (!relPath.startsWith('tests/hidden/')) return false;
  try {
    validateTaskRelPath(relPath, 'task edit');
    return true;
  } catch {
    return false;
  }
}

export type GetStagedTaskResult =
  | { ok: true; record: StagedTaskRecord }
  | { ok: false; status: 400 | 403 | 404; error: string };

export interface PendingTaskRunCleanup {
  runId: string;
  stagingId: string;
  userId: string;
  stagingUserHash: string;
  catalog: string;
  files: StagedTaskFileEntry[];
}

export interface StagedTaskStoreOptions {
  ttlMs?: number;
  maxPerUser?: number;
  now?: () => number;
}

export function generateTaskStagingId(): string {
  return `stg-${randomBytes(12).toString('hex')}`;
}

export function validateTaskRelPath(raw: string, where = 'task'): string {
  if (typeof raw !== 'string' || !raw) {
    throw new TaskStagingRefused(`${where}: relative file path must be a non-empty string`, 400);
  }
  if (raw.startsWith('/') || raw.includes('\\') || raw.includes('\0') || hasDisallowedControlChar(raw)) {
    throw new TaskStagingRefused(`${where}: invalid relative file path ${JSON.stringify(raw)}`, 400);
  }
  const parts = raw.split('/');
  if (parts.length > 10) {
    throw new TaskStagingRefused(`${where}: path ${JSON.stringify(raw)} exceeds maximum directory depth (10)`, 400);
  }
  for (const seg of parts) {
    if (
      !seg ||
      seg === '.' ||
      seg === '..' ||
      seg.startsWith('-') ||
      seg.toLowerCase() === '.git' ||
      !TASK_REL_SEG_RE.test(seg)
    ) {
      throw new TaskStagingRefused(
        `${where}: invalid path segment ${JSON.stringify(seg)} in ${JSON.stringify(raw)}`,
        400
      );
    }
  }
  const norm = parts.join('/');
  if (norm === 'tests/hidden/tests' || norm.startsWith('tests/hidden/tests/')) {
    throw new TaskStagingRefused(
      `${where}: ${JSON.stringify(norm)} uses 'tests/hidden/tests/' which collides with Databricks Sandbox site-packages 'tests'; use a distinct package name`,
      400
    );
  }
  return norm;
}

export function taskStagingDirectory(catalog: string, stagingUserHash: string, stagingId: string): string {
  if (!PLAIN_CATALOG_RE.test(catalog)) {
    throw new TaskStagingRefused(`invalid catalog ${JSON.stringify(catalog)}`, 400);
  }
  if (!STAGING_USER_HASH_RE.test(stagingUserHash)) {
    throw new TaskStagingRefused(`invalid staging_user_hash ${JSON.stringify(stagingUserHash)}`, 400);
  }
  if (!STAGING_ID_RE.test(stagingId)) {
    throw new TaskStagingRefused(`invalid staging_id ${JSON.stringify(stagingId)}`, 400);
  }
  return `/Volumes/${catalog}/cap_evals/upload_inbox/_tasks_staging/${stagingUserHash}/${stagingId}`;
}

export function taskStagingVolumePath(
  catalog: string,
  stagingUserHash: string,
  stagingId: string,
  relPath: string
): string {
  return taskStagingDirectory(catalog, stagingUserHash, stagingId) + '/' + validateTaskRelPath(relPath, 'staging');
}

/**
 * Exact Harbor v0.26.0 `Task.checksum` (`dirhash.dirhash_impl(dir, "sha256")` with default
 * `Protocol(entry_properties=("name", "data"))`):
 *   - file entry descriptor: `data:<fileSha256>\0name:<fileName>`
 *   - subdir entry descriptor: `dirhash:<subDirSha256>\0name:<dirName>`
 *   - directory descriptor: sorted entry descriptors joined by `\0\0`
 *   - directory hash: `sha256(utf8(descriptor)).hexdigest()`
 */
export function computeHarborTaskChecksum(
  filesByRelPath: ReadonlyMap<string, string> | Readonly<Record<string, string>>
): string {
  interface DirNode {
    files: Map<string, string>;
    dirs: Map<string, DirNode>;
  }
  const newNode = (): DirNode => ({ files: new Map(), dirs: new Map() });
  const root = newNode();

  const entries: Array<[string, string]> = [];
  if (filesByRelPath instanceof Map) {
    for (const [k, v] of filesByRelPath.entries()) {
      entries.push([String(k), String(v)]);
    }
  } else {
    for (const [k, v] of Object.entries(filesByRelPath)) {
      entries.push([k, String(v)]);
    }
  }

  for (const [rawRel, sha] of entries) {
    const cleanRel = rawRel.replace(/^\/+/, '');
    if (!cleanRel) continue;
    const parts = cleanRel.split('/');
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      let child = cur.dirs.get(seg);
      if (!child) {
        child = newNode();
        cur.dirs.set(seg, child);
      }
      cur = child;
    }
    cur.files.set(parts[parts.length - 1], sha.toLowerCase());
  }

  const cmpLex = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

  const hashDir = (node: DirNode): string => {
    const descriptors: string[] = [];
    for (const [name, fileSha] of node.files.entries()) {
      descriptors.push(`data:${fileSha}\0name:${name}`);
    }
    for (const [name, child] of node.dirs.entries()) {
      if (child.files.size === 0 && child.dirs.size === 0) continue;
      const subHash = hashDir(child);
      descriptors.push(`dirhash:${subHash}\0name:${name}`);
    }
    descriptors.sort(cmpLex);
    return createHash('sha256').update(descriptors.join('\0\0'), 'utf8').digest('hex');
  };

  return hashDir(root);
}

export interface RehydrateStagedTaskOptions {
  catalog: string;
  target: string;
  reader: TaskVolumeReader;
}

export class StagedTaskStore {
  private readonly ttlMs: number;
  private readonly maxPerUser: number;
  private readonly now: () => number;
  private readonly records = new Map<string, StagedTaskRecord>();
  private readonly runCleanups = new Map<string, PendingTaskRunCleanup[]>();

  constructor(opts: StagedTaskStoreOptions = {}) {
    this.ttlMs = opts.ttlMs ?? STAGED_TASK_TTL_MS;
    this.maxPerUser = opts.maxPerUser ?? MAX_STAGED_TASKS_PER_USER;
    this.now = opts.now ?? (() => Date.now());
  }

  put(record: Omit<StagedTaskRecord, 'stagedAt' | 'expiresAt'> & { stagedAt?: string }): StagedTaskRecord {
    this.pruneExpired();
    const normUser = normalizeStagingUserId(record.userId);
    const nowMs = this.now();
    const full: StagedTaskRecord = {
      ...record,
      userId: normUser,
      stagedAt: record.stagedAt ?? new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + this.ttlMs).toISOString(),
    };
    const userRecords = Array.from(this.records.values())
      .filter((r) => r.userId === normUser)
      .sort((a, b) => Date.parse(a.stagedAt) - Date.parse(b.stagedAt));
    while (userRecords.length >= this.maxPerUser) {
      const oldest = userRecords.shift();
      if (oldest) this.records.delete(oldest.stagingId);
    }
    this.records.set(full.stagingId, full);
    return full;
  }

  listForUser(callerUserId: string): StagedTaskRecord[] {
    this.pruneExpired();
    const normCaller = normalizeStagingUserId(callerUserId);
    if (!normCaller) return [];
    return Array.from(this.records.values())
      .filter((r) => r.userId === normCaller)
      .sort((a, b) => Date.parse(b.stagedAt) - Date.parse(a.stagedAt));
  }

  getForUser(stagingId: string, callerUserId: string): GetStagedTaskResult {
    this.pruneExpired();
    if (!STAGING_ID_RE.test(stagingId)) {
      return { ok: false, status: 400, error: `invalid stagingId ${JSON.stringify(stagingId)}` };
    }
    const rec = this.records.get(stagingId);
    if (!rec) {
      return {
        ok: false,
        status: 404,
        error: 'staged benchmark task not found or expired — re-upload the task folder or .zip archive',
      };
    }
    const normCaller = normalizeStagingUserId(callerUserId);
    if (!normCaller || rec.userId !== normCaller) {
      return {
        ok: false,
        status: 403,
        error: 'staged benchmark task belongs to a different signed-in user',
      };
    }
    return { ok: true, record: rec };
  }

  async getOrRehydrateForUser(
    stagingId: string,
    callerUserId: string,
    rehydrateOpts?: RehydrateStagedTaskOptions
  ): Promise<GetStagedTaskResult> {
    const cached = this.getForUser(stagingId, callerUserId);
    if (!rehydrateOpts) {
      return cached;
    }
    if (cached.ok) {
      // Verify the staged folder still exists on the volume (Python deletes staged folders in finally).
      try {
        const entries = await rehydrateOpts.reader.listDir(cached.record.volumePrefix);
        if (!entries || entries.length === 0) {
          this.deleteForUser(stagingId, callerUserId);
          return {
            ok: false,
            status: 404,
            error:
              'staged benchmark task not found on volume (already adopted or cleaned) — re-upload the task folder or .zip archive',
          };
        }
        return cached;
      } catch (e) {
        if (e instanceof TaskStagingRefused || e instanceof Refused) {
          const status: 400 | 403 | 404 = e.status === 403 ? 403 : e.status === 404 ? 404 : 400;
          return { ok: false, status, error: e.message };
        }
        throw e;
      }
    }
    if (cached.status !== 404) {
      return cached;
    }
    try {
      const rehydrated = await rehydrateStagedTaskFromVolume({
        catalog: rehydrateOpts.catalog,
        target: rehydrateOpts.target,
        callerUserId,
        stagingId,
        reader: rehydrateOpts.reader,
      });
      if (!rehydrated) {
        return cached;
      }
      const stored = this.put(rehydrated);
      return { ok: true, record: stored };
    } catch (e) {
      if (e instanceof TaskStagingRefused || e instanceof Refused) {
        const status: 400 | 403 | 404 = e.status === 403 ? 403 : e.status === 404 ? 404 : 400;
        return { ok: false, status, error: e.message };
      }
      throw e;
    }
  }

  deleteForUser(stagingId: string, callerUserId: string): boolean {
    const rec = this.records.get(stagingId);
    if (!rec) return false;
    const normCaller = normalizeStagingUserId(callerUserId);
    if (!normCaller || rec.userId !== normCaller) return false;
    return this.records.delete(stagingId);
  }

  updateForUser(
    stagingId: string,
    callerUserId: string,
    updater: (rec: StagedTaskRecord) => StagedTaskRecord
  ): GetStagedTaskResult {
    const found = this.getForUser(stagingId, callerUserId);
    if (!found.ok) return found;
    const updated = updater(found.record);
    this.records.set(stagingId, updated);
    return { ok: true, record: updated };
  }

  registerRunCleanup(entry: PendingTaskRunCleanup): void {
    const normalized: PendingTaskRunCleanup = {
      ...entry,
      userId: normalizeStagingUserId(entry.userId),
    };
    const existing = this.runCleanups.get(entry.runId) ?? [];
    if (!existing.some((item) => item.stagingId === normalized.stagingId && item.userId === normalized.userId)) {
      existing.push(normalized);
      this.runCleanups.set(entry.runId, existing);
    }
  }

  takeRunCleanup(runId: string, callerUserId: string): PendingTaskRunCleanup[] {
    const entries = this.runCleanups.get(runId);
    if (!entries || entries.length === 0) return [];
    const normCaller = normalizeStagingUserId(callerUserId);
    if (!normCaller) return [];
    const matched = entries.filter((item) => item.userId === normCaller);
    if (matched.length === 0) return [];
    const remaining = entries.filter((item) => item.userId !== normCaller);
    if (remaining.length === 0) {
      this.runCleanups.delete(runId);
    } else {
      this.runCleanups.set(runId, remaining);
    }
    return matched;
  }

  private pruneExpired(): void {
    const nowMs = this.now();
    for (const [id, rec] of this.records.entries()) {
      if (nowMs > Date.parse(rec.expiresAt)) {
        this.records.delete(id);
      }
    }
  }
}

export function toStagedTaskSummary(rec: StagedTaskRecord): StagedBenchmarkTaskSummary {
  return {
    stagingId: rec.stagingId,
    suggestedRepo: rec.suggestedRepo,
    suggestedSlug: rec.suggestedSlug,
    taskName: rec.taskName,
    taskChecksum: rec.taskChecksum,
    files: rec.files.map((f) => ({ relPath: f.relPath, bytes: f.bytes, sha256: f.sha256 })),
    totalBytes: rec.totalBytes,
    hasMetricsJson: rec.hasMetricsJson,
    usesFromSessionTemplate: rec.usesFromSessionTemplate,
    stagedAt: rec.stagedAt,
    expiresAt: rec.expiresAt,
  };
}

// ---- Pure .zip central-directory parser & task folder normalizer ----

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CEN_SIG = 0x02014b50;
const ZIP_LOC_SIG = 0x04034b50;
const MAX_ZIP_ENTRIES = 256;

function isIgnoredOsNoisePath(rawPath: string): boolean {
  const norm = rawPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return true;
  const parts = norm.split('/');
  if (parts[0] === '__MACOSX') return true;
  const base = parts[parts.length - 1];
  return base === '.DS_Store' || base === 'Thumbs.db' || base.startsWith('._');
}

export function extractTaskZipEntries(zipBytes: Buffer): Array<{ path: string; bytes: Buffer }> {
  if (zipBytes.byteLength === 0) {
    throw new TaskStagingRefused('uploaded .zip archive is empty', 400);
  }
  if (zipBytes.byteLength > MAX_TASK_ZIP_BYTES) {
    throw new TaskStagingRefused(
      `uploaded .zip archive (${zipBytes.byteLength} bytes) exceeds maximum allowed size of ${MAX_TASK_ZIP_BYTES} bytes`,
      400
    );
  }
  if (zipBytes.byteLength < 22) {
    throw new TaskStagingRefused('invalid .zip archive: truncated header', 400);
  }

  const minEocdOffset = Math.max(0, zipBytes.byteLength - (22 + 0xffff));
  let eocdOffset = -1;
  for (let off = zipBytes.byteLength - 22; off >= minEocdOffset; off--) {
    if (zipBytes.readUInt32LE(off) === ZIP_EOCD_SIG) {
      eocdOffset = off;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new TaskStagingRefused('invalid .zip archive: End of Central Directory record not found', 400);
  }

  const diskNum = zipBytes.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = zipBytes.readUInt16LE(eocdOffset + 6);
  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16);

  if (diskNum !== 0 || cdStartDisk !== 0 || totalEntries === 0xffff || cdOffset === 0xffffffff) {
    throw new TaskStagingRefused('multi-disk or Zip64 archives are not supported for benchmark tasks', 400);
  }
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new TaskStagingRefused(
      `.zip archive contains ${totalEntries} entries; maximum allowed is ${MAX_ZIP_ENTRIES}`,
      400
    );
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new TaskStagingRefused('invalid .zip archive: corrupt central directory bounds', 400);
  }

  const out: Array<{ path: string; bytes: Buffer }> = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;
  let totalInflated = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > eocdOffset || zipBytes.readUInt32LE(cursor) !== ZIP_CEN_SIG) {
      throw new TaskStagingRefused('invalid .zip archive: corrupt central directory entry', 400);
    }
    const flags = zipBytes.readUInt16LE(cursor + 8);
    const method = zipBytes.readUInt16LE(cursor + 10);
    const compSize = zipBytes.readUInt32LE(cursor + 20);
    const uncompSize = zipBytes.readUInt32LE(cursor + 24);
    const nameLen = zipBytes.readUInt16LE(cursor + 28);
    const extraLen = zipBytes.readUInt16LE(cursor + 30);
    const commentLen = zipBytes.readUInt16LE(cursor + 32);
    const externalAttr = zipBytes.readUInt32LE(cursor + 38);
    const localHeaderOffset = zipBytes.readUInt32LE(cursor + 42);

    if ((flags & 0x01) !== 0) {
      throw new TaskStagingRefused('encrypted .zip entries are forbidden in benchmark tasks', 400);
    }

    const nameEnd = cursor + 46 + nameLen;
    const entryEnd = nameEnd + extraLen + commentLen;
    if (entryEnd > eocdOffset) {
      throw new TaskStagingRefused('invalid .zip archive: truncated entry metadata', 400);
    }
    const entryName = zipBytes.subarray(cursor + 46, nameEnd).toString('utf8');
    cursor = entryEnd;

    const unixFileType = (externalAttr >>> 16) & 0xf000;
    if (unixFileType === 0xa000) {
      throw new TaskStagingRefused(
        `symbolic link entry ${JSON.stringify(entryName)} is forbidden in benchmark tasks`,
        400
      );
    }
    if (entryName.endsWith('/') || unixFileType === 0x4000) continue;
    if (isIgnoredOsNoisePath(entryName)) continue;

    if (uncompSize > MAX_TASK_FILE_BYTES) {
      throw new TaskStagingRefused(
        `invalid ${entryName}: file size (${uncompSize} bytes) exceeds maximum allowed size of ${MAX_TASK_FILE_BYTES} bytes`,
        400
      );
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_TASK_TOTAL_BYTES) {
      throw new TaskStagingRefused(
        `benchmark task total size (${totalUncompressed} bytes) exceeds maximum allowed size of ${MAX_TASK_TOTAL_BYTES} bytes`,
        400
      );
    }

    if (localHeaderOffset + 30 > zipBytes.byteLength || zipBytes.readUInt32LE(localHeaderOffset) !== ZIP_LOC_SIG) {
      throw new TaskStagingRefused(`invalid .zip archive: corrupt local header for ${JSON.stringify(entryName)}`, 400);
    }
    const locNameLen = zipBytes.readUInt16LE(localHeaderOffset + 26);
    const locExtraLen = zipBytes.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + locNameLen + locExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBytes.byteLength) {
      throw new TaskStagingRefused(`invalid .zip archive: truncated file data for ${JSON.stringify(entryName)}`, 400);
    }
    const compData = zipBytes.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(compData);
    } else if (method === 8) {
      try {
        data = inflateRawSync(compData, { maxOutputLength: MAX_TASK_FILE_BYTES });
      } catch {
        throw new TaskStagingRefused(`invalid .zip archive: failed to decompress ${JSON.stringify(entryName)}`, 400);
      }
    } else {
      throw new TaskStagingRefused(
        `unsupported .zip compression method ${method} for ${JSON.stringify(entryName)} (only stored/deflate allowed)`,
        400
      );
    }
    totalInflated += data.byteLength;
    if (totalInflated > MAX_TASK_TOTAL_BYTES) {
      throw new TaskStagingRefused(
        `benchmark task decompressed size (${totalInflated} bytes) exceeds maximum allowed size of ${MAX_TASK_TOTAL_BYTES} bytes`,
        400
      );
    }
    out.push({ path: entryName, bytes: data });
  }
  return out;
}

const utf8StrictDecoder = new TextDecoder('utf-8', { fatal: true });

function rawTaskNameFromToml(tomlText: string): string | null {
  const lines = tomlText.split(/\r?\n/);
  let inTask = false;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      inTask = /^\[task\]\s*(#.*)?$/.test(line);
      continue;
    }
    if (inTask) {
      const m = /^name\s*=\s*"([^"]+)"\s*(#.*)?$/.exec(line) ?? /^name\s*=\s*'([^']+)'\s*(#.*)?$/.exec(line);
      if (m) return m[1];
    }
  }
  return null;
}

export function parseTaskNameFromToml(tomlText: string): string | null {
  return rawTaskNameFromToml(tomlText)?.trim() || null;
}

// A cache hit only checks folder existence. Bind the editor decision to the
// current task.toml on the same OBO path used for writes, even after reload.
async function isStudioGenerated(rec: StagedTaskRecord, reader: TaskVolumeReader): Promise<boolean> {
  const path = taskStagingVolumePath(rec.catalog, rec.stagingUserHash, rec.stagingId, 'task.toml');
  const bytes = await reader.getFile(path, { maxBytes: MAX_TASK_FILE_BYTES });
  if (!bytes || sha256Hex(bytes) !== rec.filesManifest['task.toml']) {
    throw new TaskStagingRefused('The staged task metadata is missing or has changed.', 409, 'Reload the staged task.');
  }
  const toml = utf8StrictDecoder.decode(bytes);
  const name = parseTaskNameFromToml(toml);
  return !!name?.includes('/') && hasStudioSource(name.split('/', 1)[0], toml);
}

function hasStudioSource(repo: string, toml: string): boolean {
  if (!isStudioTaskRepo(repo)) return false;
  // Both compiler generations emit this marker in [metadata]. A user-uploaded
  // task may share the repository name without belonging to Studio.
  let metadata = false;
  for (const raw of toml.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) metadata = /^\[metadata\]\s*(#.*)?$/.test(line);
    if (metadata && /^source_kind\s*=\s*(?:"study-plan"|'study-plan')\s*(#.*)?$/.test(line)) return true;
  }
  return false;
}

async function requireManualTask(rec: StagedTaskRecord, reader: TaskVolumeReader) {
  if (await isStudioGenerated(rec, reader)) {
    throw new TaskStagingRefused(
      'Study Studio task files are read-only here.',
      409,
      'Return to the study conversation and choose Fix to save a corrected copy.'
    );
  }
}

function slugifySafeId(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+/g, '-')
    .replace(/-+$/, '')
    .slice(0, 64);
  return cleaned && TASK_SAFE_ID_RE.test(cleaned) ? cleaned : fallback;
}

export interface NormalizedUploadedTask {
  files: Array<{ relPath: string; bytes: Buffer; sha256: string }>;
  filesManifest: Record<string, string>;
  totalBytes: number;
  taskName: string | null;
  suggestedRepo: string;
  suggestedSlug: string;
  taskChecksum: string;
  hasMetricsJson: boolean;
  usesFromSessionTemplate: boolean;
}

export function normalizeUploadedTaskFiles(
  rawFiles: ReadonlyArray<{ path: string; bytes: Buffer }>
): NormalizedUploadedTask {
  const filtered = rawFiles
    .filter((f) => !isIgnoredOsNoisePath(f.path))
    .map((f) => ({ path: f.path.replace(/\\/g, '/').replace(/^\.\//, ''), bytes: f.bytes }));

  if (filtered.length === 0) {
    throw new TaskStagingRefused('uploaded benchmark task contains no files', 400);
  }

  // Strip a single common wrapper directory (e.g. `my-task/task.toml` -> `task.toml`) when present.
  let rootPrefix = '';
  const hasRootToml = filtered.some((f) => f.path === 'task.toml');
  if (!hasRootToml) {
    const firstSegments = new Set(filtered.map((f) => (f.path.includes('/') ? f.path.split('/', 1)[0] : '')));
    if (firstSegments.size === 1) {
      const sole = Array.from(firstSegments)[0];
      if (sole && filtered.some((f) => f.path === `${sole}/task.toml`)) {
        rootPrefix = `${sole}/`;
      }
    }
  }

  const normalized: Array<{ relPath: string; bytes: Buffer; sha256: string }> = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  for (const item of filtered) {
    const stripped = rootPrefix && item.path.startsWith(rootPrefix) ? item.path.slice(rootPrefix.length) : item.path;
    const relPath = validateTaskRelPath(stripped, 'uploaded task');
    if (seen.has(relPath)) {
      throw new TaskStagingRefused(`duplicate file path in uploaded task: ${relPath}`, 400);
    }
    seen.add(relPath);
    if (item.bytes.byteLength > MAX_TASK_FILE_BYTES) {
      throw new TaskStagingRefused(
        `file ${JSON.stringify(relPath)} (${item.bytes.byteLength} bytes) exceeds maximum file size of ${MAX_TASK_FILE_BYTES} bytes`,
        400
      );
    }
    totalBytes += item.bytes.byteLength;
    if (totalBytes > MAX_TASK_TOTAL_BYTES) {
      throw new TaskStagingRefused(
        `uploaded task total size (${totalBytes} bytes) exceeds maximum allowed size of ${MAX_TASK_TOTAL_BYTES} bytes`,
        400
      );
    }

    // Condition 2: uploaded tasks are UTF-8 text-only by design (matches benchmark_gen.py:598).
    let text: string;
    try {
      text = utf8StrictDecoder.decode(item.bytes);
    } catch {
      throw new TaskStagingRefused(
        `${relPath}: binary or non-UTF-8 files are not supported — uploaded benchmark tasks are UTF-8 text-only (construct binary fixtures inside environment/Dockerfile instead)`,
        400
      );
    }
    if (hasDisallowedControlChar(text)) {
      throw new TaskStagingRefused(`${relPath}: contains disallowed NUL or control characters (UTF-8 text-only)`, 400);
    }

    const baseName = relPath.split('/').pop()?.toLowerCase() ?? '';
    if (baseName.includes('compose') && (baseName.endsWith('.yml') || baseName.endsWith('.yaml'))) {
      throw new TaskStagingRefused(`docker-compose file is not allowed in an uploaded task: ${relPath}`, 400);
    }

    normalized.push({ relPath, bytes: item.bytes, sha256: sha256Hex(item.bytes) });
  }

  if (normalized.length > MAX_TASK_FILES) {
    throw new TaskStagingRefused(
      `uploaded task has ${normalized.length} files; maximum allowed is ${MAX_TASK_FILES}. Pick ONE task folder (the one with task.toml).`,
      400
    );
  }

  for (const req of REQUIRED_CORE_TASK_FILES) {
    if (!seen.has(req)) {
      throw new TaskStagingRefused(`uploaded task is missing required file: ${req}`, 400);
    }
  }
  for (const forbidden of ['tests/prove_three_point.py', 'tests/Dockerfile']) {
    if (seen.has(forbidden)) {
      throw new TaskStagingRefused(`${forbidden} is not allowed in an uploaded task`, 400);
    }
  }

  normalized.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const filesManifest: Record<string, string> = {};
  for (const f of normalized) {
    filesManifest[f.relPath] = f.sha256;
  }

  const toml = normalized.find((f) => f.relPath === 'task.toml')?.bytes.toString('utf8') ?? '';
  const fallbackSlug = rootPrefix ? slugifySafeId(rootPrefix.slice(0, -1), 'custom-task') : 'custom-task';

  return {
    files: normalized,
    filesManifest,
    totalBytes,
    ...deriveTaskIds(toml, fallbackSlug),
    taskChecksum: computeHarborTaskChecksum(filesManifest),
    hasMetricsJson: seen.has('tests/metrics.json'),
    usesFromSessionTemplate: seen.has('tests/verify.sh') || seen.has('tests/run_tests.py'),
  };
}

function deriveTaskIds(toml: string, fallbackSlug: string) {
  const rawName = rawTaskNameFromToml(toml);
  const taskName = rawName?.trim() || null;
  let suggestedRepo = 'custom';
  let suggestedSlug = fallbackSlug;
  if (taskName?.includes('/')) {
    const [rawRepo, rawSlug] = taskName.split('/', 2);
    // Repeated and trailing hyphens are significant in a saved Studio case ID.
    // Only preserve an exact repo/slug, before any trimming or path truncation.
    if (rawName === `${rawRepo}/${rawSlug}` && TASK_SAFE_ID_RE.test(rawSlug) && hasStudioSource(rawRepo, toml)) {
      return { taskName, suggestedRepo: rawRepo, suggestedSlug: rawSlug };
    }
    suggestedRepo = slugifySafeId(rawRepo, 'custom');
    suggestedSlug = slugifySafeId(rawSlug, suggestedSlug);
  } else if (taskName) {
    suggestedSlug = slugifySafeId(taskName, suggestedSlug);
  }
  return { taskName, suggestedRepo, suggestedSlug };
}

function confineEntryToPrefix(entry: VolumeDirectoryEntry, expectedPrefix: string): string {
  const normPrefix = expectedPrefix.replace(/\/+$/, '');
  const rawPath = (entry.path || `${normPrefix}/${entry.name}`).replace(/\/+$/, '');
  if (rawPath.includes('\\') || rawPath.split('/').includes('..') || !rawPath.startsWith(`${normPrefix}/`)) {
    throw new TaskStagingRefused(
      `volume entry ${JSON.stringify(rawPath)} escapes caller staging prefix ${JSON.stringify(normPrefix)}`,
      403
    );
  }
  return rawPath;
}

/**
 * Rebuilds a StagedTaskRecord directly from the caller's own UC Volume staging folder
 * (`/Volumes/<catalog>/cap_evals/upload_inbox/_tasks_staging/<callerHash>/<stagingId>/`).
 * Always derives `<callerHash>` server-side from verified OBO `callerUserId`, and enforces
 * every upload bound (128 files, 1 MiB/file, 3 MiB total, UTF-8 text-only, no symlinks).
 */
export async function rehydrateStagedTaskFromVolume(opts: {
  // Only for the signed-in author's inline review. Do not retain solutions in the cache.
  onValidatedFiles?: (files: NormalizedUploadedTask['files']) => void;
  // A saved Studio package must survive readback without any upload cleanup.
  strictStudio?: boolean;
  catalog: string;
  target: string;
  callerUserId: string;
  stagingId: string;
  reader: TaskVolumeReader;
}): Promise<(Omit<StagedTaskRecord, 'stagedAt' | 'expiresAt'> & { stagedAt?: string }) | null> {
  if (!PLAIN_CATALOG_RE.test(opts.catalog)) {
    throw new TaskStagingRefused(`invalid catalog ${JSON.stringify(opts.catalog)}`, 400);
  }
  if (!STAGING_ID_RE.test(opts.stagingId)) {
    throw new TaskStagingRefused(`invalid stagingId ${JSON.stringify(opts.stagingId)}`, 400);
  }
  const normUser = normalizeStagingUserId(opts.callerUserId);
  if (!normUser) {
    throw new TaskStagingRefused('signed-in user identity is required to rehydrate staged task', 401);
  }
  const userHash = stagingUserHashOf(normUser);
  if (!STAGING_USER_HASH_RE.test(userHash)) {
    throw new TaskStagingRefused('invalid caller staging hash', 400);
  }

  const rootDir = taskStagingDirectory(opts.catalog, userHash, opts.stagingId);
  const rootEntries = await opts.reader.listDir(rootDir);
  if (!rootEntries || rootEntries.length === 0) {
    if (opts.strictStudio) throw new TaskStagingRefused('Missing staged Studio task', 404);
    return null;
  }

  const studioPaths = opts.strictStudio ? new Set<string>() : null;
  const fileEntries: Array<{ fullPath: string; relPath: string; fileSize?: number; lastModified?: number }> = [];
  const queue: Array<{ dirPath: string; entries: VolumeDirectoryEntry[]; depth: number }> = [
    { dirPath: rootDir, entries: rootEntries, depth: 1 },
  ];
  let declaredBytes = 0;

  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const entry of current.entries) {
      if (entry.isSymlink) {
        throw new TaskStagingRefused(
          `symbolic link entry ${JSON.stringify(entry.name || entry.path)} is forbidden in benchmark tasks`,
          400
        );
      }
      const fullPath = confineEntryToPrefix(entry, rootDir);
      const relPath = fullPath.slice(rootDir.length + 1);
      if (studioPaths) {
        if (
          (entry.path !== fullPath && !(entry.isDirectory && entry.path === fullPath + '/')) ||
          fullPath !== `${current.dirPath}/${entry.name}` ||
          studioPaths.has(relPath) ||
          isIgnoredOsNoisePath(relPath) ||
          (!entry.isDirectory && !STUDIO_TASK_FILES.has(relPath) && !relPath.startsWith('environment/base/'))
        ) {
          throw new TaskStagingRefused('Unexpected path in staged Studio task');
        }
        studioPaths.add(relPath);
      } else if (!relPath || isIgnoredOsNoisePath(relPath)) continue;
      validateTaskRelPath(relPath, 'rehydrated task');

      if (entry.isDirectory) {
        if (current.depth >= 10) {
          throw new TaskStagingRefused(
            `rehydrated task: path ${JSON.stringify(relPath)} exceeds maximum directory depth (10)`,
            400
          );
        }
        const subEntries = await opts.reader.listDir(fullPath);
        if (subEntries && subEntries.length > 0) {
          queue.push({ dirPath: fullPath, entries: subEntries, depth: current.depth + 1 });
        } else if (opts.strictStudio) {
          throw new TaskStagingRefused('Missing or empty directory in staged Studio task');
        }
      } else {
        if (fileEntries.length + 1 > MAX_TASK_FILES) {
          throw new TaskStagingRefused(`rehydrated task exceeds maximum allowed ${MAX_TASK_FILES} files`, 400);
        }
        if (typeof entry.fileSize === 'number') {
          if (entry.fileSize > MAX_TASK_FILE_BYTES) {
            throw new TaskStagingRefused(
              `file ${JSON.stringify(relPath)} (${entry.fileSize} bytes) exceeds maximum file size of ${MAX_TASK_FILE_BYTES} bytes`,
              400
            );
          }
          declaredBytes += entry.fileSize;
          if (declaredBytes > MAX_TASK_TOTAL_BYTES) {
            throw new TaskStagingRefused(
              `rehydrated task total size (${declaredBytes} bytes) exceeds maximum allowed size of ${MAX_TASK_TOTAL_BYTES} bytes`,
              400
            );
          }
        }
        fileEntries.push({
          fullPath,
          relPath,
          fileSize: entry.fileSize,
          lastModified: entry.lastModified,
        });
      }
    }
  }

  if (fileEntries.length === 0) {
    return null;
  }

  const rawFiles: Array<{ path: string; bytes: Buffer }> = [];
  let totalReadBytes = 0;
  let maxLastModified = 0;

  for (const fe of fileEntries) {
    const bytes = await opts.reader.getFile(fe.fullPath, { maxBytes: MAX_TASK_FILE_BYTES });
    if (opts.strictStudio && (!bytes || (fe.fileSize !== undefined && bytes.byteLength !== fe.fileSize))) {
      throw new TaskStagingRefused('Missing file or size mismatch in staged Studio task');
    }
    if (!bytes) continue;
    if (bytes.byteLength > MAX_TASK_FILE_BYTES) {
      throw new TaskStagingRefused(
        `file ${JSON.stringify(fe.relPath)} (${bytes.byteLength} bytes) exceeds maximum file size of ${MAX_TASK_FILE_BYTES} bytes`,
        400
      );
    }
    totalReadBytes += bytes.byteLength;
    if (totalReadBytes > MAX_TASK_TOTAL_BYTES) {
      throw new TaskStagingRefused(
        `rehydrated task total size (${totalReadBytes} bytes) exceeds maximum allowed size of ${MAX_TASK_TOTAL_BYTES} bytes`,
        400
      );
    }
    if (typeof fe.lastModified === 'number' && fe.lastModified > maxLastModified) {
      maxLastModified = fe.lastModified;
    }
    rawFiles.push({ path: fe.relPath, bytes });
  }

  if (rawFiles.length === 0) {
    return null;
  }

  const normalized = normalizeUploadedTaskFiles(rawFiles);
  if (opts.strictStudio) {
    const original = new Map(rawFiles.map(({ path, bytes }) => [path, bytes]));
    if (
      normalized.files.length !== original.size ||
      normalized.totalBytes !== totalReadBytes ||
      normalized.files.some(({ relPath, bytes }) => !original.get(relPath)?.equals(bytes))
    ) {
      throw new TaskStagingRefused('Normalization changed the staged Studio task');
    }
  }
  opts.onValidatedFiles?.(normalized.files);
  const editableContents: Record<string, string> = {};
  for (const f of normalized.files) {
    if (isEditableTaskFilePath(f.relPath)) {
      editableContents[f.relPath] = f.bytes.toString('utf8');
    }
  }
  return {
    stagingId: opts.stagingId,
    userId: normUser,
    stagingUserHash: userHash,
    catalog: opts.catalog,
    target: opts.target,
    suggestedRepo: normalized.suggestedRepo,
    suggestedSlug: normalized.suggestedSlug,
    taskName: normalized.taskName,
    taskChecksum: normalized.taskChecksum,
    files: normalized.files.map((f) => ({ relPath: f.relPath, bytes: f.bytes.byteLength, sha256: f.sha256 })),
    filesManifest: normalized.filesManifest,
    editableContents,
    totalBytes: normalized.totalBytes,
    hasMetricsJson: normalized.hasMetricsJson,
    usesFromSessionTemplate: normalized.usesFromSessionTemplate,
    volumePrefix: rootDir,
    ...(maxLastModified > 0 ? { stagedAt: new Date(maxLastModified).toISOString() } : {}),
  };
}

/**
 * Lists the signed-in caller's staged task folders directly from the UC Volume
 * (`/Volumes/<catalog>/cap_evals/upload_inbox/_tasks_staging/<callerHash>/`), reading `task.toml`
 * for uncached folders so staged uploads survive TTL expiry, reloads, and app redeploys.
 */
export async function listStagedTasksFromVolume(opts: {
  catalog: string;
  target: string;
  callerUserId: string;
  reader: TaskVolumeReader;
  stagedTaskStore?: StagedTaskStore;
  // Discovery needs to distinguish an empty result from a partial view.
  onIncomplete?: () => void;
}): Promise<StagedBenchmarkTasksResponse> {
  if (!PLAIN_CATALOG_RE.test(opts.catalog)) {
    throw new TaskStagingRefused(`invalid catalog ${JSON.stringify(opts.catalog)}`, 400);
  }
  const normUser = normalizeStagingUserId(opts.callerUserId);
  if (!normUser) {
    throw new TaskStagingRefused('signed-in user identity is required to list staged tasks', 401);
  }
  const userHash = stagingUserHashOf(normUser);
  const userRoot = `/Volumes/${opts.catalog}/cap_evals/upload_inbox/_tasks_staging/${userHash}`;

  let entries: VolumeDirectoryEntry[] | null;
  try {
    entries = await opts.reader.listDir(userRoot);
  } catch (error) {
    opts.onIncomplete?.();
    throw error;
  }
  let incomplete = false;
  const folders: Array<{ stagingId: string; folderPath: string; lastModified: number }> = [];
  for (const entry of entries ?? []) {
    if (!entry.isDirectory) {
      if (
        opts.onIncomplete &&
        (STAGING_ID_RE.test(entry.name) || STAGING_ID_RE.test(entry.path.replace(/\/+$/, '').split('/').pop() ?? ''))
      )
        incomplete = true;
      continue;
    }
    const sid = (entry.name || entry.path.split('/').pop() || '').trim();
    if (opts.onIncomplete) {
      const path = entry.path.replace(/\/+$/, '');
      const pathId = path.split('/').pop() ?? '';
      if (!STAGING_ID_RE.test(sid) && !STAGING_ID_RE.test(pathId)) continue;
      if (entry.isSymlink || path !== `${userRoot}/${sid}` || (entry.name && entry.name !== sid)) {
        incomplete = true;
        continue;
      }
    }
    if (entry.isSymlink || !STAGING_ID_RE.test(sid)) continue;
    const folderPath = confineEntryToPrefix(entry, userRoot);
    folders.push({
      stagingId: sid,
      folderPath,
      lastModified:
        typeof entry.lastModified === 'number' && Number.isFinite(entry.lastModified) ? entry.lastModified : 0,
    });
  }

  folders.sort((a, b) => b.lastModified - a.lastModified);
  const limited = folders.slice(0, MAX_LISTED_STAGED_FOLDERS);

  const itemsById = new Map<string, StagedBenchmarkTaskListItem>();
  for (let offset = 0; offset < limited.length; offset += STAGED_LIST_CONCURRENCY) {
    const chunk = limited.slice(offset, offset + STAGED_LIST_CONCURRENCY);
    const resolved = await Promise.all(
      chunk.map(async (folder): Promise<StagedBenchmarkTaskListItem | null> => {
        const cached = opts.stagedTaskStore?.getForUser(folder.stagingId, normUser);
        const readMetadata = () =>
          opts.reader.getFile(`${folder.folderPath}/task.toml`, { maxBytes: MAX_TASK_FILE_BYTES });
        if (cached?.ok) {
          const rec = cached.record;
          // Preserve cached summaries, but don't let a cache hit conceal a volume read gap.
          if (opts.onIncomplete) {
            try {
              const bytes = await readMetadata();
              if (!rec.taskName || !bytes || sha256Hex(bytes) !== rec.filesManifest['task.toml']) incomplete = true;
            } catch {
              incomplete = true;
            }
          }
          return {
            stagingId: rec.stagingId,
            suggestedRepo: rec.suggestedRepo,
            suggestedSlug: rec.suggestedSlug,
            taskName: rec.taskName,
            stagedAt: rec.stagedAt,
            taskChecksum: rec.taskChecksum,
            fileCount: rec.files.length,
            totalBytes: rec.totalBytes,
            hasMetricsJson: rec.hasMetricsJson,
            usesFromSessionTemplate: rec.usesFromSessionTemplate,
          };
        }
        try {
          const tomlBuf = await readMetadata();
          if (!tomlBuf) return null;
          const tomlText = utf8StrictDecoder.decode(tomlBuf);
          const { taskName, suggestedRepo, suggestedSlug } = deriveTaskIds(tomlText, folder.stagingId);
          if (
            opts.onIncomplete &&
            (!taskName || tomlBuf.byteLength > MAX_TASK_FILE_BYTES || hasDisallowedControlChar(tomlText))
          )
            incomplete = true;
          return {
            stagingId: folder.stagingId,
            suggestedRepo,
            suggestedSlug,
            taskName,
            stagedAt: folder.lastModified > 0 ? new Date(folder.lastModified).toISOString() : new Date().toISOString(),
            taskChecksum: null,
            fileCount: null,
            totalBytes: null,
            hasMetricsJson: null,
            usesFromSessionTemplate: null,
          };
        } catch {
          // Skip corrupt or partially cleaned folders without failing the whole listing.
          return null;
        }
      })
    );
    for (const item of resolved) {
      if (item) itemsById.set(item.stagingId, item);
    }
  }

  // Volume is the source of truth: when listing is not truncated, evict any cached store records
  // whose volume folder has been deleted (e.g. cleaned by cap-draft-change in finally).
  if (opts.stagedTaskStore && folders.length < MAX_LISTED_STAGED_FOLDERS) {
    for (const rec of opts.stagedTaskStore.listForUser(normUser)) {
      if (!itemsById.has(rec.stagingId)) {
        opts.stagedTaskStore.deleteForUser(rec.stagingId, normUser);
      }
    }
  }

  const tasks = Array.from(itemsById.values()).sort((a, b) => Date.parse(b.stagedAt) - Date.parse(a.stagedAt));
  // Count before slicing so this also catches truncation, skipped reads and duplicate IDs.
  if (incomplete || tasks.length !== folders.length) opts.onIncomplete?.();
  return { tasks, problem: null };
}

// ---- Suites & Custom Tasks listing (with honest proof status from harbor_trials) ----

export function parseInputsManifestEntries(raw: string): Array<{ mode: string; sha256: string; path: string }> {
  const out: Array<{ mode: string; sha256: string; path: string }> = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = /^(\d{6})\s+([0-9a-f]{64})\s+(.+)$/.exec(trimmed);
    if (m) {
      out.push({ mode: m[1], sha256: m[2], path: m[3] });
    }
  }
  return out;
}

export function parseSimpleSuiteTaskPaths(yamlText: string): string[] {
  const paths: string[] = [];
  for (const rawLine of yamlText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:-\s*)?path\s*:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/.exec(line);
    if (m) {
      const val = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      if (val && !paths.includes(val)) paths.push(val);
    }
  }
  return paths;
}

function asFiniteNumber(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v.trim());
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function asTrimmedString(v: unknown): string | null {
  if (typeof v === 'string') {
    const t = v.trim();
    return t ? t : null;
  }
  if (typeof v === 'number' && Number.isFinite(v)) {
    return String(v);
  }
  return null;
}

export function normalizeProfileSuiteRole(raw: string | null): 'value' | 'guard' | 'diagnostic' | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower === 'value') return 'value';
  if (lower === 'guard') return 'guard';
  if (lower === 'diagnostic' || lower === 'targeted') return 'diagnostic';
  return null;
}

export function parseSuiteProfileYamlStrict(raw: string): BenchmarkSuiteProfileSummary {
  const doc = parsePlainKitYaml(raw);
  const rawRole = asTrimmedString(doc.suite_role);
  const suiteRole = normalizeProfileSuiteRole(rawRole);
  const margin = asFiniteNumber(doc.margin);
  const marginRationale = asTrimmedString(doc.margin_rationale);
  const power = asFiniteNumber(doc.power) ?? asFiniteNumber(doc.planned_power);
  const targetGain = asFiniteNumber(doc.target_gain);
  const preRegDigest = asTrimmedString(doc.pre_registration_digest);
  const anchors = Array.isArray(doc.anchors)
    ? doc.anchors
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.trim())
        .filter(Boolean)
    : null;

  let sampleManifest: BenchmarkSuiteProfileSummary['sample_manifest'] = null;
  if (isObj(doc.sample_manifest)) {
    const drawCountRaw = asFiniteNumber(doc.sample_manifest.draw_count);
    sampleManifest = {
      seed: asTrimmedString(doc.sample_manifest.seed),
      draw_count: drawCountRaw !== null && Number.isInteger(drawCountRaw) ? drawCountRaw : null,
      selection_rule: asTrimmedString(doc.sample_manifest.selection_rule),
    };
  }

  const rawWorkTypes = isObj(doc.work_types)
    ? Object.keys(doc.work_types)
        .map((k) => k.trim())
        .filter(Boolean)
    : [];

  return {
    suite_role: suiteRole,
    raw_suite_role: rawRole,
    margin,
    margin_rationale: marginRationale,
    power,
    target_gain: targetGain,
    pre_registration_digest: preRegDigest,
    anchors,
    sample_manifest: sampleManifest,
    guard_catch_15pt: asFiniteNumber(doc.guard_catch_15pt),
    false_approve_rate: asFiniteNumber(doc.false_approve_rate),
    false_block_rate: asFiniteNumber(doc.false_block_rate),
    guard_false_alarm_rate: asFiniteNumber(doc.guard_false_alarm_rate),
    ...(rawWorkTypes.length > 0 ? { work_types: rawWorkTypes } : {}),
  };
}

export function parseSuiteProfileYaml(raw: string): BenchmarkSuiteProfileSummary | null {
  try {
    return parseSuiteProfileYamlStrict(raw);
  } catch {
    return null;
  }
}

export function parseActiveEvalSuiteFromKitYaml(kitYamlText: string): string {
  const lines = kitYamlText.split(/\r?\n/);
  let inBundles = false;
  let inEvals = false;
  for (const rawLine of lines) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    const trimmed = rawLine.trim();
    if (indent === 0) {
      inBundles = trimmed === 'bundles:';
      inEvals = false;
      continue;
    }
    if (inBundles && indent === 2) {
      inEvals = trimmed === 'evals:';
      continue;
    }
    if (inEvals && indent >= 4) {
      const m = /^eval_suite\s*:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/.exec(trimmed);
      if (m) {
        const val = (m[1] ?? m[2] ?? m[3] ?? '').trim();
        if (val) return val;
      }
    }
  }
  return 'suites/calibrated.yaml';
}

export interface ProofStatusRow {
  taskName: string;
  taskChecksum: string;
  oraclePassed: boolean;
  nopFailed: boolean;
  lastOracleAt: string | null;
  lastNopAt: string | null;
}

export interface ProofReceiptRecord {
  taskRepo: string;
  taskSlug: string;
  taskChecksum: string;
  proofId: string;
  oraclePassed: true;
  nopFailed: true;
  provenAt: string;
}

const PROOF_RECEIPT_MAX_BYTES = 4096;
const PROOF_RECEIPT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROOF_RECEIPT_ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const PROOF_RECEIPT_REQUIRED_KEYS = [
  'schema_version',
  'task_repo',
  'task_slug',
  'task_checksum',
  'proof_id',
  'oracle_passed',
  'nop_failed',
  'proven_at',
] as const;

/**
 * Strictly parse a governed proof receipt JSON (`evals/harbor/envs/<env>/proofs/<repo>/<slug>.json`).
 * Returns null (fail-closed) on any malformed, oversize, wrong-path, or non-passing receipt.
 */
export function parseProofReceiptJson(
  raw: string,
  expected: { taskRepo: string; taskSlug: string }
): ProofReceiptRecord | null {
  if (typeof raw !== 'string' || Buffer.byteLength(raw, 'utf8') > PROOF_RECEIPT_MAX_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const doc = parsed as Record<string, unknown>;
  const keys = Object.keys(doc);
  if (keys.length !== PROOF_RECEIPT_REQUIRED_KEYS.length) return null;
  for (const k of PROOF_RECEIPT_REQUIRED_KEYS) {
    if (!(k in doc)) return null;
  }
  if (doc.schema_version !== 1) return null;
  if (doc.task_repo !== expected.taskRepo || doc.task_slug !== expected.taskSlug) return null;
  const taskChecksum = typeof doc.task_checksum === 'string' ? doc.task_checksum.toLowerCase() : '';
  if (!SHA256_RE.test(taskChecksum)) return null;
  const proofId = typeof doc.proof_id === 'string' ? doc.proof_id : '';
  if (!PROOF_RECEIPT_ID_RE.test(proofId)) return null;
  if (doc.oracle_passed !== true || doc.nop_failed !== true) return null;
  const provenAt = typeof doc.proven_at === 'string' ? doc.proven_at : '';
  if (!PROOF_RECEIPT_ISO_UTC_RE.test(provenAt)) return null;
  return {
    taskRepo: expected.taskRepo,
    taskSlug: expected.taskSlug,
    taskChecksum,
    proofId,
    oraclePassed: true,
    nopFailed: true,
    provenAt,
  };
}

// A historical oracle or nop score alone does not prove the current upload.
// Use this same check in the selected-suite picker, at seal and at launch.
export function verifiedStudioProof(key: string, files: Map<string, string>, toml: string, proof: string | undefined) {
  if (
    !proof ||
    files.size > MAX_TASK_FILES ||
    parseTaskNameFromToml(toml) !== key ||
    !['task.toml', 'instruction.md', 'environment/Dockerfile', 'tests/test.sh', 'solution/solve.sh'].every((f) =>
      files.has(f)
    )
  )
    return null;
  const metadata = toml.split(/^[ \t]*\[metadata\][ \t]*(?:#.*)?$/m);
  if (metadata.length !== 2) return null;
  const stamps = metadata[1]
    .split(/^[ \t]*\[/m, 1)[0]
    .split(/\r?\n/)
    .filter((l) => /^\s*proof_status\s*=/.test(l));
  if (stamps.length !== 1 || stamps[0].trim() !== 'proof_status = "proven"') return null;
  const [taskRepo, taskSlug] = key.split('/');
  const receipt = parseProofReceiptJson(proof, { taskRepo, taskSlug });
  if (!receipt || !z.iso.datetime().safeParse(receipt.provenAt).success || Date.parse(receipt.provenAt) > Date.now())
    return null;
  const raw = parseJsonStrict(proof, 'proof');
  if (!isObj(raw) || raw.task_checksum !== computeHarborTaskChecksum(files)) return null;
  // The governed adopter inserts one stamp in generated task.toml before
  // recording its new checksum. Reconstruct the reviewed input for the journal.
  const marker = '\nproof_status = "proven"\n';
  let adoptionDigest: string | undefined;
  if (toml.split(marker).length === 2) {
    const original = new Map(files);
    original.set('task.toml', sha256Hex(toml.replace(marker, '\n')));
    adoptionDigest = sha256Hex(
      JSON.stringify([receipt.proofId, computeHarborTaskChecksum(original), receipt.taskChecksum])
    );
  }
  return { ...receipt, adoptionDigest };
}

export const TASK_PROOF_STATUS_SQL =
  'SELECT task_name, task_checksum, ' +
  "max(CASE WHEN harness = 'oracle' AND reward >= 1.0 THEN 1 ELSE 0 END) AS oracle_passed, " +
  "max(CASE WHEN harness = 'nop' AND reward <= 0.0 THEN 1 ELSE 0 END) AS nop_failed, " +
  "CAST(max(CASE WHEN harness = 'oracle' THEN finished_at END) AS STRING) AS last_oracle_at, " +
  "CAST(max(CASE WHEN harness = 'nop' THEN finished_at END) AS STRING) AS last_nop_at " +
  "FROM IDENTIFIER(:catalog || '.cap_evals.harbor_trials') " +
  "WHERE reward_valid = true AND harness IN ('oracle', 'nop') " +
  'AND task_name IS NOT NULL AND task_checksum IS NOT NULL ' +
  'GROUP BY task_name, task_checksum';

export const SUITE_LOCK_GATE_SQL =
  "SELECT run_id, suite FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results') WHERE suite IS NOT NULL";

export const SUITE_LOCK_APPROVALS_SQL =
  "SELECT change_id, verdict_id FROM IDENTIFIER(:catalog || '.cap_obs.change_approvals_v1') " +
  "WHERE env = :env AND verdict_id IS NOT NULL AND trim(verdict_id) <> ''";

function suiteMatchesGateLabel(suitePath: string, suiteName: string, gateSuiteRaw: string): boolean {
  const norm = gateSuiteRaw.trim();
  if (!norm) return false;
  if (norm === suitePath || norm === suiteName) return true;
  if (norm === `suites/${suiteName}.yaml` || norm.endsWith(`/${suiteName}.yaml`)) return true;
  return false;
}

type InputReader = (path: string, limit: number) => Promise<Uint8Array>;
const SUITE_READ_CONCURRENCY = 8;

function unverifiableInputs(): never {
  throw new TaskStagingRefused(
    'Could not verify installed benchmark inputs.',
    502,
    'Check access to the installed inputs volume and retry.'
  );
}

// A setup can only be verified against unambiguous local membership. A library entry
// can also have remote members, which have no installed task metadata to look up.
function installedSuiteTasks(text: string, setup: boolean): string[] {
  let doc: Record<string, unknown>;
  try {
    doc = parsePlainKitYaml(text);
  } catch {
    return unverifiableInputs();
  }
  const tasks = doc.tasks ?? [];
  const datasets = doc.datasets ?? [];
  if (!Array.isArray(tasks) || !Array.isArray(datasets) || (setup && datasets.length)) unverifiableInputs();
  const paths = new Set<string>();
  for (const item of tasks) {
    if (!isObj(item) || Object.keys(item).length !== 1) unverifiableInputs();
    if (!setup && typeof item.name === 'string') continue;
    if (typeof item.path !== 'string' || !item.path || paths.has(item.path)) unverifiableInputs();
    paths.add(item.path);
  }
  if (setup && !consistentSuiteCount(text, paths.size))
    throw new TaskStagingRefused(
      'The installed suite and cost preview disagree on the number of cases.',
      409,
      'List each task path on its own line and review the suite before running it.'
    );
  return [...paths];
}

// The existing cost preview recognizes line-based paths. Zero means the separate
// unknown-price review applies. A positive partial count must never enable a new launch.
function consistentSuiteCount(text: string, count: number) {
  const priced = parseSimpleSuiteTaskPaths(text).length;
  return priced === 0 || priced === count;
}

// GET uses the signed-in user's Files API. The same user's SQL reader can recover a transport
// failure, but must satisfy the same byte limit and digest. Never retry a content mismatch.
async function readSuiteInput(
  path: string,
  runSql: SqlRunner,
  readBytes: InputReader | undefined,
  expected: string | undefined,
  limit: number
): Promise<string | null> {
  if (readBytes && !expected) return null; // optional file absent from the installed manifest
  let bytes: Uint8Array | undefined;
  if (readBytes) {
    try {
      bytes = await readBytes(path, limit);
    } catch (e) {
      if (e instanceof VolumeReadError && e.kind === 'oversize') unverifiableInputs();
    }
  }
  if (!bytes) {
    try {
      const bound = readBytes ? ` WHERE octet_length(value) <= ${limit}` : '';
      const rows = await runSql(
        `SELECT value FROM read_files('${path}', format => 'text', wholeText => true)${bound} LIMIT 1`
      );
      const text = rows[0]?.[0];
      if (typeof text === 'string') {
        if (!readBytes) return text; // existing SQL-only callers
        bytes = Buffer.from(text, 'utf8');
      }
    } catch {
      // Do not expose SDK or statement diagnostics.
    }
    if (!readBytes) return null;
  }
  if (!bytes || bytes.byteLength > limit || sha256Hex(bytes) !== expected) unverifiableInputs();
  try {
    return utf8StrictDecoder.decode(bytes);
  } catch {
    unverifiableInputs();
  }
}

function verifiedSuiteIndex(raw: string, entries: ReturnType<typeof parseInputsManifestEntries>) {
  // Require the canonical changes.py manifest before deriving any paths or task checksums.
  if (
    !entries.length ||
    entries.length > 32000 ||
    entries.map((e) => `${e.mode} ${e.sha256} ${e.path}\n`).join('') !== raw
  )
    unverifiableInputs();
  const index = new Map<string, string>();
  let previous = '';
  for (const { mode, path, sha256 } of entries) {
    if (
      (mode !== '100644' && mode !== '100755') ||
      path <= previous ||
      path
        .split('/')
        .some(
          (p) =>
            !/^[A-Za-z0-9._@+-]+$/.test(p) || p === '.' || p === '..' || p.startsWith('-') || p.toLowerCase() === '.git'
        )
    )
      unverifiableInputs();
    previous = path;
    index.set(path, sha256);
  }
  return index;
}

export async function listBenchmarkSuitesAndTasks(opts: {
  includeSampleCoverage?: boolean;
  /** Only the selected installed suite and its members are needed for Studio setup. */
  studySuite?: string;
  /** Also keep unrelated names for collision checks before staging and installing. */
  studioInventory?: string;
  readInputBytes?: InputReader;
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
}): Promise<BenchmarkSuitesResponse> {
  const selectedName = opts.studySuite ?? opts.studioInventory;
  if (
    (opts.studySuite !== undefined && opts.studioInventory !== undefined) ||
    (selectedName !== undefined && !SUITE_NAME_RE.test(selectedName))
  )
    throw new TaskStagingRefused('Invalid study suite name.');
  const selection = selectedName ? `envs/${opts.target}/suites/${selectedName}.yaml` : undefined;
  const selectedOnly = opts.studySuite !== undefined;
  if (!PLAIN_CATALOG_RE.test(opts.catalog) || !ENV_NAME_RE.test(opts.target)) {
    return {
      activeEvalSuite: 'suites/calibrated.yaml',
      suites: SHIPPED_DEFAULT_SUITES.map((s) => ({
        suitePath: s.suitePath,
        suiteName: s.suiteName,
        group: s.suitePath === 'suites/calibrated.yaml' ? 'general' : 'shipped',
        isActiveDefault: s.suitePath === 'suites/calibrated.yaml',
        isEditable: false,
        tasks: [],
        unprovenTasks: [],
      })),
      customTasks: [],
      installInputsDigest: null,
      proofQueryError: null,
      problem: `Invalid catalog or target environment (${opts.catalog}/${opts.target}).`,
    };
  }

  const recRes = await readInstallRecord(opts.apiCall, opts.kitFolder, opts.catalog);
  if (!recRes.ok || recRes.record === null) {
    return {
      activeEvalSuite: 'suites/calibrated.yaml',
      suites: SHIPPED_DEFAULT_SUITES.map((s) => ({
        suitePath: s.suitePath,
        suiteName: s.suiteName,
        group: s.suitePath === 'suites/calibrated.yaml' ? 'general' : 'shipped',
        isActiveDefault: s.suitePath === 'suites/calibrated.yaml',
        isEditable: false,
        tasks: [],
        unprovenTasks: [],
      })),
      customTasks: [],
      installInputsDigest: null,
      proofQueryError: null,
      problem: recRes.ok ? `Install record not found at ${installRecordPath(opts.kitFolder)}.` : recRes.error,
    };
  }

  const installedDigest = recRes.record.inputsDigest;
  if (
    !installedDigest ||
    !SHA256_RE.test(installedDigest) ||
    !SHA256_RE.test(recRes.record.release) ||
    (opts.readInputBytes && recRes.record.status !== 'finished')
  ) {
    return {
      activeEvalSuite: 'suites/calibrated.yaml',
      suites: SHIPPED_DEFAULT_SUITES.map((s) => ({
        suitePath: s.suitePath,
        suiteName: s.suiteName,
        group: s.suitePath === 'suites/calibrated.yaml' ? 'general' : 'shipped',
        isActiveDefault: s.suitePath === 'suites/calibrated.yaml',
        isEditable: false,
        tasks: [],
        unprovenTasks: [],
      })),
      customTasks: [],
      installInputsDigest: null,
      proofQueryError: null,
      problem: 'Could not verify the installed benchmark inputs. Check the installation before preparing tests.',
    };
  }

  const inputsRoot = `/Volumes/${opts.catalog}/cap_ops/inputs/${opts.target}/${installedDigest}`;
  const manifestText = await readSuiteInput(
    `${inputsRoot}/INPUTS`,
    opts.runSql,
    opts.readInputBytes,
    installedDigest,
    4 * 1024 * 1024
  );
  const manifestEntries = manifestText ? parseInputsManifestEntries(manifestText) : [];
  const index = opts.readInputBytes ? verifiedSuiteIndex(manifestText ?? '', manifestEntries) : null;
  if (opts.studioInventory && !index) unverifiableInputs();

  // Group installed custom tasks by `<repo>/<slug>` and collect their file SHA-256 maps directly from INPUTS.
  const taskFilesByKey = new Map<string, { taskRepo: string; taskSlug: string; files: Map<string, string> }>();
  const customSuitePaths: string[] = [];
  const proofReceiptKeys = new Set<string>();
  const suitePrefix = `evals/harbor/envs/${opts.target}/suites/`;
  const proofPrefix = `evals/harbor/envs/${opts.target}/proofs/`;

  for (const entry of manifestEntries) {
    if (entry.path.startsWith('evals/harbor/tasks/')) {
      const rest = entry.path.slice('evals/harbor/tasks/'.length);
      const parts = rest.split('/');
      if (parts.length >= 3) {
        const [taskRepo, taskSlug, ...fileParts] = parts;
        if (TASK_SAFE_ID_RE.test(taskRepo) && TASK_SAFE_ID_RE.test(taskSlug)) {
          const key = `${taskRepo}/${taskSlug}`;
          let bucket = taskFilesByKey.get(key);
          if (!bucket) {
            bucket = { taskRepo, taskSlug, files: new Map() };
            taskFilesByKey.set(key, bucket);
          }
          bucket.files.set(fileParts.join('/'), entry.sha256);
        }
      }
    } else if (
      entry.path.startsWith(suitePrefix) &&
      entry.path.endsWith('.yaml') &&
      /^[a-z0-9][a-z0-9_-]*\.yaml$/.test(entry.path.slice(suitePrefix.length))
    ) {
      const relSuite = entry.path.slice('evals/harbor/'.length);
      if (selectedOnly && relSuite !== selection) continue;
      if (!customSuitePaths.includes(relSuite)) {
        customSuitePaths.push(relSuite);
      }
    } else if (entry.path.startsWith(proofPrefix) && entry.path.endsWith('.json')) {
      const rest = entry.path.slice(proofPrefix.length);
      const parts = rest.split('/');
      if (parts.length === 2) {
        const taskRepo = parts[0];
        const taskSlug = parts[1].slice(0, -'.json'.length);
        if (TASK_SAFE_ID_RE.test(taskRepo) && TASK_SAFE_ID_RE.test(taskSlug)) {
          proofReceiptKeys.add(`${taskRepo}/${taskSlug}`);
        }
      }
    }
  }
  customSuitePaths.sort();

  // Use the selected suite only to filter the manifest index. Never form file paths from suite YAML.
  const texts = new Map<string, string>();
  let remaining = 16 * 1024 * 1024;
  let members: Set<string> | undefined;
  if (selection) {
    members = new Set();
    if (customSuitePaths.includes(selection)) {
      const path = 'evals/harbor/' + selection;
      const text = await readSuiteInput(
        `${inputsRoot}/${path}`,
        opts.runSql,
        opts.readInputBytes,
        index?.get(path),
        MAX_TASK_FILE_BYTES
      );
      if (text === null) unverifiableInputs();
      texts.set(path, text);
      remaining -= Buffer.byteLength(text);
      members = new Set(installedSuiteTasks(text, true));
    }
  }
  const taskKeys = Array.from(taskFilesByKey.keys())
    .filter((key) => !selectedOnly || members?.has('tasks/' + key))
    .sort();
  const shippedSuites = selectedOnly ? [] : SHIPPED_DEFAULT_SUITES;
  const kitRel = `config/${opts.target}/kit.yaml`;
  const acceptedYamlRel = `evals/harbor/envs/${opts.target}/accepted.yaml`;
  const profilePath = (suite: string) => 'evals/harbor/' + suite.replace(/\.yaml$/, '.profile.yaml');
  const requested = new Map<string, number>([
    [kitRel, MAX_TASK_FILE_BYTES],
    [acceptedYamlRel, MAX_TASK_FILE_BYTES],
  ]);
  for (const suite of customSuitePaths) {
    if (suite !== selection) requested.set('evals/harbor/' + suite, MAX_TASK_FILE_BYTES);
    requested.set(profilePath(suite), MAX_TASK_FILE_BYTES);
  }
  for (const { suitePath } of shippedSuites) requested.set(profilePath(suitePath), MAX_TASK_FILE_BYTES);
  for (const key of taskKeys) {
    requested.set(`evals/harbor/tasks/${key}/task.toml`, MAX_TASK_FILE_BYTES);
    if (taskFilesByKey.get(key)!.files.has('tests/metrics.json'))
      requested.set(`evals/harbor/tasks/${key}/tests/metrics.json`, MAX_TASK_FILE_BYTES);
    if (proofReceiptKeys.has(key)) requested.set(`${proofPrefix}${key}.json`, PROOF_RECEIPT_MAX_BYTES);
  }
  let failed = false;
  const metadataPromise = mapWithConcurrency([...requested], SUITE_READ_CONCURRENCY, async ([path, limit]) => {
    if (failed) return;
    try {
      const text = await readSuiteInput(
        `${inputsRoot}/${path}`,
        opts.runSql,
        opts.readInputBytes,
        index?.get(path),
        limit
      );
      if (text === null) return;
      if (index) remaining -= Buffer.byteLength(text);
      if (remaining < 0) failed = true;
      else texts.set(path, text);
    } catch {
      // Stop scheduling work and drain in-flight reads before leaving the caller's OBO context.
      failed = true;
    }
  });

  const gateLockRows: Array<{ runId: string; suite: string }> = [];
  let gateLockQueryFailed = false;
  const gateLockPromise = (async () => {
    try {
      const rows = await opts.runSql(SUITE_LOCK_GATE_SQL, { catalog: opts.catalog });
      for (const r of rows) {
        const runId = (r[0] ?? '').trim();
        const suite = (r[1] ?? '').trim();
        if (suite) gateLockRows.push({ runId, suite });
      }
    } catch {
      // Fail-open on read-only lock metadata query if harbor_gate_results is not yet populated.
      gateLockQueryFailed = true;
    }
  })();

  const changeIdsByVerdictId = new Map<string, string[]>();
  let approvalsLockQueryFailed = false;
  const approvalsLockPromise = (async () => {
    try {
      const rows = await opts.runSql(SUITE_LOCK_APPROVALS_SQL, { catalog: opts.catalog, env: opts.target });
      for (const r of rows) {
        const changeId = (r[0] ?? '').trim();
        const verdictId = (r[1] ?? '').trim();
        if (!changeId || !verdictId) continue;
        const list = changeIdsByVerdictId.get(verdictId) ?? [];
        if (!list.includes(changeId)) list.push(changeId);
        changeIdsByVerdictId.set(verdictId, list);
      }
    } catch {
      // Fail-closed on discard if change_approvals_v1 cannot be verified; keep listing available.
      approvalsLockQueryFailed = true;
    }
  })();

  let proofQueryError: string | null = null;
  const proofMap = new Map<string, ProofStatusRow>();
  const proofPromise = (async () => {
    // A Studio selection needs an exact installed receipt. Avoid a costly
    // history scan that cannot establish eligibility for this action.
    if (selection || taskKeys.length === 0) return;
    try {
      const rows = await opts.runSql(TASK_PROOF_STATUS_SQL, { catalog: opts.catalog });
      for (const r of rows) {
        const tName = (r[0] ?? '').trim();
        const tChecksum = (r[1] ?? '').trim().toLowerCase();
        if (!tName || !tChecksum) continue;
        const row: ProofStatusRow = {
          taskName: tName,
          taskChecksum: tChecksum,
          oraclePassed: Number(r[2] ?? 0) >= 1,
          nopFailed: Number(r[3] ?? 0) >= 1,
          lastOracleAt: r[4] && String(r[4]).trim() ? String(r[4]).trim() : null,
          lastNopAt: r[5] && String(r[5]).trim() ? String(r[5]).trim() : null,
        };
        proofMap.set(`${tName}\0${tChecksum}`, row);
        // Also index by checksum alone in case task_name differs slightly in display
        if (!proofMap.has(`\0${tChecksum}`)) {
          proofMap.set(`\0${tChecksum}`, row);
        }
      }
    } catch (e) {
      proofQueryError = `Could not query oracle/nop proof status from harbor_trials: ${errorMessage(e)}`;
    }
  })();

  await Promise.all([metadataPromise, proofPromise, gateLockPromise, approvalsLockPromise]);
  if (failed) unverifiableInputs();
  const activeEvalSuite = parseActiveEvalSuiteFromKitYaml(texts.get(kitRel) ?? '');
  const suiteContents = await mapWithConcurrency(customSuitePaths, SUITE_READ_CONCURRENCY, async (relSuite) => {
    const profileTxt = texts.get(profilePath(relSuite));
    const selected = relSuite === selection;
    if (selected && profileTxt) {
      const { canaries } = parsePlainKitYaml(profileTxt);
      if (canaries !== undefined && !(Array.isArray(canaries) && !canaries.length)) unverifiableInputs();
    }
    const profile = profileTxt ? parseSuiteProfileYaml(profileTxt) : null;
    const yaml = texts.get('evals/harbor/' + relSuite) ?? '';
    const tasks = selected && members ? [...members] : installedSuiteTasks(yaml, false);
    return {
      relSuite,
      tasks,
      consistentCount: selected || consistentSuiteCount(yaml, tasks.length),
      profile,
      ...(opts.includeSampleCoverage && profileTxt && profile?.suite_role === 'value'
        ? { sampleCoverage: await sampleCoverage(profileTxt, opts.catalog, opts.runSql) }
        : {}),
    };
  });
  const taskMetricsByRel = new Map<string, LockedMetricDeclaration[]>();
  const taskHasContinuousByRel = new Map<string, boolean>();
  const acceptedYamlText = texts.get(acceptedYamlRel);
  const acceptedRunIdSet = new Set(
    acceptedYamlText ? parseAcceptedYamlEntries(acceptedYamlText).map((e) => e.run_id) : []
  );

  const buildMetricLockForSuite = (suitePath: string, suiteName: string, taskRels: readonly string[]) => {
    const acceptedBaselineRunIds: string[] = [];
    const linkedChangeIds: string[] = [];
    for (const row of gateLockRows) {
      if (!suiteMatchesGateLabel(suitePath, suiteName, row.suite)) continue;
      if (row.runId && acceptedRunIdSet.has(row.runId) && !acceptedBaselineRunIds.includes(row.runId)) {
        acceptedBaselineRunIds.push(row.runId);
      }
      if (row.runId) {
        for (const changeId of changeIdsByVerdictId.get(row.runId) ?? []) {
          if (!linkedChangeIds.includes(changeId)) {
            linkedChangeIds.push(changeId);
          }
        }
      }
    }
    const metricMap = new Map<string, LockedMetricDeclaration>();
    for (const tp of taskRels) {
      for (const m of taskMetricsByRel.get(tp) ?? []) {
        if (!metricMap.has(m.metricName)) metricMap.set(m.metricName, m);
      }
    }
    const lock = evaluateSuiteMetricLock({
      acceptedBaselineRunIds,
      linkedChangeIds,
      lockedMetrics: Array.from(metricMap.values()),
    });
    if ((approvalsLockQueryFailed || gateLockQueryFailed) && lock.canDiscardDraftBaseline) {
      return {
        ...lock,
        canDiscardDraftBaseline: false,
        summaryText: `${lock.summaryText} (Discard disabled: could not verify linked change sets in cap_obs.change_approvals_v1.)`,
      };
    }
    return lock;
  };
  // Map taskRelPath -> suites containing it
  const suitesByTaskRel = new Map<string, string[]>();
  for (const sc of suiteContents) {
    for (const tp of sc.tasks) {
      const list = suitesByTaskRel.get(tp) ?? [];
      if (!list.includes(sc.relSuite)) list.push(sc.relSuite);
      suitesByTaskRel.set(tp, list);
    }
  }

  const customTasks: CustomTaskEntry[] = [];
  const customTaskByRel = new Map<string, CustomTaskEntry>();
  const proofIds = new Set<string>();
  for (const key of taskKeys) {
    const bucket = taskFilesByKey.get(key)!;
    const taskRelPath = `tasks/${bucket.taskRepo}/${bucket.taskSlug}`;
    const toml = texts.get(`evals/harbor/${taskRelPath}/task.toml`) ?? '';
    const taskName = parseTaskNameFromToml(toml);
    const metrics = texts.get(`evals/harbor/${taskRelPath}/tests/metrics.json`);
    taskMetricsByRel.set(taskRelPath, metrics ? parseMetricsJsonDeclarations(metrics) : []);
    taskHasContinuousByRel.set(taskRelPath, hasContinuousMetricInMetricsJson(metrics));
    const taskChecksum = computeHarborTaskChecksum(bucket.files);
    const proof =
      (taskName ? proofMap.get(`${taskName}\0${taskChecksum}`) : undefined) ?? proofMap.get(`\0${taskChecksum}`);
    const receiptText = texts.get(`${proofPrefix}${key}.json`);
    const receipt = receiptText ? parseProofReceiptJson(receiptText, bucket) : null;
    // Honour governed proof receipt ONLY on exact Harbor task_checksum match (fail-closed if task bytes changed).
    const receiptMatched = Boolean(
      receipt && receipt.taskChecksum === taskChecksum && receipt.oraclePassed && receipt.nopFailed
    );
    const selected = members?.has(taskRelPath);
    const verified = selected && index ? verifiedStudioProof(key, bucket.files, toml, receiptText) : null;
    if (verified && proofIds.has(verified.proofId)) unverifiableInputs();
    if (verified) proofIds.add(verified.proofId);
    const oraclePassed = selected ? Boolean(verified) : (proof?.oraclePassed ?? false) || receiptMatched;
    const nopFailed = selected ? Boolean(verified) : (proof?.nopFailed ?? false) || receiptMatched;
    const entry: CustomTaskEntry = {
      ...(verified?.adoptionDigest && { studioAdoptionDigest: verified.adoptionDigest }),
      studioMetricsDigest: index && taskName === key ? installedMetrics(metrics) : null,
      studioQuestionDigest: installedQuestionDigest(toml, bucket.files.get('instruction.md')),
      taskRepo: bucket.taskRepo,
      taskSlug: bucket.taskSlug,
      taskRelPath,
      taskName,
      taskChecksum,
      proofStatus: oraclePassed && nopFailed ? 'proven' : 'not_proven',
      oraclePassed,
      nopFailed,
      lastOracleAt: proof?.lastOracleAt ?? (receiptMatched ? receipt!.provenAt : null),
      lastNopAt: proof?.lastNopAt ?? (receiptMatched ? receipt!.provenAt : null),
      suites: suitesByTaskRel.get(taskRelPath) ?? [],
    };
    customTasks.push(entry);
    customTaskByRel.set(taskRelPath, entry);
  }

  const suites: BenchmarkSuiteSummary[] = [];
  const seenSuitePaths = new Set<string>();

  for (const sc of suiteContents) {
    const fileName = sc.relSuite.split('/').pop() ?? sc.relSuite;
    const suiteName = fileName.endsWith('.yaml') ? fileName.slice(0, -'.yaml'.length) : fileName;
    const isActiveDefault = sc.relSuite === activeEvalSuite;
    const unprovenTasks = sc.tasks
      .map((tp) => customTaskByRel.get(tp))
      .filter((t): t is CustomTaskEntry => Boolean(t && t.proofStatus === 'not_proven'))
      .map((t) => t.taskName ?? t.taskRelPath);
    const hasContinuousMetrics = sc.tasks.some((tp) => taskHasContinuousByRel.get(tp) === true);
    suites.push({
      suitePath: sc.relSuite,
      suiteName,
      group: isActiveDefault ? 'general' : 'targeted',
      isActiveDefault,
      isEditable: sc.consistentCount,
      tasks: sc.tasks,
      unprovenTasks,
      hasContinuousMetrics,
      profile: sc.profile,
      ...(sc.sampleCoverage !== undefined ? { sampleCoverage: sc.sampleCoverage } : {}),
      metricLock: buildMetricLockForSuite(sc.relSuite, suiteName, sc.tasks),
    });
    seenSuitePaths.add(sc.relSuite);
  }

  for (const shipped of shippedSuites) {
    if (seenSuitePaths.has(shipped.suitePath)) continue;
    const isActiveDefault = shipped.suitePath === activeEvalSuite;
    const profileTxt = texts.get(profilePath(shipped.suitePath));
    suites.push({
      suitePath: shipped.suitePath,
      suiteName: shipped.suiteName,
      group: isActiveDefault ? 'general' : 'shipped',
      isActiveDefault,
      isEditable: false,
      tasks: [],
      unprovenTasks: [],
      hasContinuousMetrics: false,
      profile: profileTxt ? parseSuiteProfileYaml(profileTxt) : null,
      metricLock: buildMetricLockForSuite(shipped.suitePath, shipped.suiteName, []),
    });
  }

  // Sort: Active default first, then general, then targeted, then shipped.
  const groupOrder: Record<BenchmarkSuiteSummary['group'], number> = { general: 0, targeted: 1, shipped: 2 };
  suites.sort((a, b) => {
    if (a.isActiveDefault !== b.isActiveDefault) return a.isActiveDefault ? -1 : 1;
    if (groupOrder[a.group] !== groupOrder[b.group]) return groupOrder[a.group] - groupOrder[b.group];
    return a.suitePath < b.suitePath ? -1 : a.suitePath > b.suitePath ? 1 : 0;
  });

  return {
    activeEvalSuite,
    suites,
    customTasks,
    installInputsDigest: installedDigest,
    ...(selection && { installRelease: recRes.record.release }),
    ...(opts.studioInventory && { studioInventory: opts.studioInventory }),
    proofQueryError,
    problem: null,
  };
}

// ---- Express route registration ----

export interface TaskStagingRouteDeps {
  readInputBytes?: InputReader;
  stagedTaskStore?: StagedTaskStore;
  oboApiCall?: ApiCall;
  oboRunSql?: SqlRunner;
  putVolumeFile?: (volumePath: string, bytes: Buffer, opts?: { overwrite?: boolean }) => Promise<void>;
  taskVolumeReader?: TaskVolumeReader;
  getCurrentUser?: (runSql: SqlRunner, req: Request) => Promise<string>;
}

async function resolveOboUser(runSql: SqlRunner, req: Request): Promise<string> {
  try {
    const rows = await runSql('SELECT current_user()');
    const u = (rows[0]?.[0] ?? '').trim();
    if (u) return u;
  } catch {
    // Fall back to verified proxy header only if SQL unavailable
  }
  const hdr = (req.header('x-forwarded-email') ?? '').trim();
  if (hdr) return hdr;
  throw new TaskStagingRefused('signed-in user identity could not be verified for task staging', 401);
}

function stageTaskCsrfGuard(req: Request, res: Response, next: NextFunction): void {
  try {
    checkCsrfAndJson(req);
  } catch (err) {
    if (err instanceof ActionRefused) {
      res.status(err.status).json({ error: err.message, nextAction: err.nextAction });
      return;
    }
    throw err;
  }

  const origin = req.header('origin');
  const forwardedHost = (req.header('x-forwarded-host') ?? '').split(',')[0]?.trim();
  const expectedHost = forwardedHost || (req.header('host') ?? '').trim();
  if (origin && expectedHost) {
    try {
      const originHost = new URL(origin).host;
      if (originHost.toLowerCase() !== expectedHost.toLowerCase()) {
        res.status(403).json({ error: 'Cross-origin POST rejected.' });
        return;
      }
    } catch {
      res.status(403).json({ error: 'Invalid Origin header.' });
      return;
    }
  }
  next();
}

/** Default OBO volume putter for task staging; forwards `opts.overwrite` explicitly to `putVolumeFileAsUser`. */
export function makeDefaultTaskVolumePutter(
  workspaceUrl: string,
  catalog: string,
  putImpl: typeof putVolumeFileAsUser = putVolumeFileAsUser,
  authenticate: (headers: Headers) => Promise<void> | void = (headers) =>
    getExecutionContext().client.config.authenticate(headers)
): (volumePath: string, bytes: Buffer, opts?: { overwrite?: boolean }) => Promise<void> {
  return (volumePath: string, bytes: Buffer, opts?: { overwrite?: boolean }) =>
    putImpl({
      workspaceUrl,
      volumePath,
      catalog,
      body: bytes,
      authenticate,
      overwrite: opts?.overwrite,
    });
}

export function registerTaskStagingRoutes(
  app: Application,
  asUser: AsUser,
  env: KitEnv & { warehouse: string },
  deps: TaskStagingRouteDeps = {}
): { stagedTaskStore: StagedTaskStore } {
  const stagedTaskStore = deps.stagedTaskStore ?? new StagedTaskStore();

  const makeOboApiCall = (): ApiCall =>
    deps.oboApiCall ?? ((method, path, query, body) => databricksRequest(method, path, query, body));

  const makeOboRunSql = (): SqlRunner =>
    deps.oboRunSql ??
    ((statement, params) => {
      if (!env.warehouse) {
        throw new TaskStagingRefused('DATABRICKS_WAREHOUSE_ID is not configured', 503);
      }
      return runSqlStatement(env.warehouse, statement, params, makeOboApiCall());
    });

  app.get('/api/cc/benchmarks/suites', async (req, res) => {
    try {
      const studySuite = req.query?.studySuite;
      const studioInventory = req.query?.studioInventory;
      if (
        (studySuite !== undefined && typeof studySuite !== 'string') ||
        (studioInventory !== undefined && typeof studioInventory !== 'string')
      )
        throw new TaskStagingRefused('Invalid study suite name.');
      const payload = await asUser(req, () =>
        listBenchmarkSuitesAndTasks({
          studySuite,
          studioInventory,
          includeSampleCoverage: req.query?.sampleCoverage === '1',
          // Injected SQL-only backends must not accidentally use the ambient workspace client.
          readInputBytes:
            deps.readInputBytes ?? (deps.oboRunSql || deps.oboApiCall ? undefined : readVolumeStreamBounded),
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: makeOboApiCall(),
          runSql: makeOboRunSql(),
        })
      );
      res.json(payload);
    } catch (e) {
      if (e instanceof TaskStagingRefused) {
        res.status(e.status).json({ error: e.message, nextAction: e.nextAction });
        return;
      }
      if (e instanceof Refused) {
        res.status(e.status).json({
          error: e.message,
          nextAction:
            e.status === 403
              ? `Sign out via /.auth/sign_out and sign back in, or ask a workspace admin for READ_VOLUME on ${env.catalog}.cap_evals.upload_inbox.`
              : 'Retry or re-upload the benchmark task folder.',
        });
        return;
      }
      const kind = classifyDatabricksError(e);
      res.status(kind === 'permission_denied' ? 403 : 502).json({
        error: errorMessage(e),
        nextAction:
          kind === 'permission_denied'
            ? nextActionForPermission(e, { catalog: env.catalog, kitFolder: env.kitFolder })
            : undefined,
      });
    }
  });

  app.get('/api/cc/benchmarks/staged', async (req, res) => {
    try {
      if (!PLAIN_CATALOG_RE.test(env.catalog)) {
        throw new TaskStagingRefused(`invalid catalog ${JSON.stringify(env.catalog)}`, 400);
      }
      const payload = await asUser(req, async (): Promise<StagedBenchmarkTasksResponse> => {
        const runSql = makeOboRunSql();
        const userId = deps.getCurrentUser ? await deps.getCurrentUser(runSql, req) : await resolveOboUser(runSql, req);
        const reader = deps.taskVolumeReader ?? makeDefaultOboVolumeReader(env.workspaceUrl, env.catalog);
        return listStagedTasksFromVolume({
          catalog: env.catalog,
          target: env.target,
          callerUserId: userId,
          reader,
          stagedTaskStore,
        });
      });
      res.status(200).json(payload);
    } catch (e) {
      if (e instanceof TaskStagingRefused) {
        res.status(e.status).json({ error: e.message, nextAction: e.nextAction });
        return;
      }
      if (e instanceof Refused) {
        res.status(e.status).json({
          error: e.message,
          nextAction:
            e.status === 403
              ? `Sign out via /.auth/sign_out and sign back in, or ask a workspace admin for READ_VOLUME on ${env.catalog}.cap_evals.upload_inbox.`
              : 'Retry or re-upload the benchmark task folder.',
        });
        return;
      }
      const kind = classifyDatabricksError(e);
      if (kind === 'permission_denied') {
        res.status(403).json({
          error: `Permission denied listing staged benchmark tasks: ${errorMessage(e)}`,
          nextAction: `Ask a workspace admin to add your account to the approvers group (grants READ_VOLUME on ${env.catalog}.cap_evals.upload_inbox).`,
        });
        return;
      }
      res.status(502).json({ error: errorMessage(e) });
    }
  });

  app.post('/api/cc/benchmarks/stage-task', stageTaskCsrfGuard, async (req, res) => {
    try {
      const body = req.body as unknown;
      if (!isObj(body)) {
        throw new TaskStagingRefused('request body must be a JSON object', 400);
      }
      if (!PLAIN_CATALOG_RE.test(env.catalog)) {
        throw new TaskStagingRefused(`invalid catalog ${JSON.stringify(env.catalog)}`, 400);
      }

      let rawEntries: Array<{ path: string; bytes: Buffer }>;
      if (typeof body.zipBase64 === 'string' && body.zipBase64.trim()) {
        const zipBuf = Buffer.from(body.zipBase64.trim(), 'base64');
        rawEntries = extractTaskZipEntries(zipBuf);
      } else if (Array.isArray(body.files) && body.files.length > 0) {
        if (body.files.length > MAX_TASK_FILES) {
          throw new TaskStagingRefused(
            `uploaded task has ${body.files.length} files; maximum allowed is ${MAX_TASK_FILES}. Pick ONE task folder (the one with task.toml).`,
            400
          );
        }
        rawEntries = [];
        for (const item of body.files) {
          if (!isObj(item) || typeof item.path !== 'string' || typeof item.contentBase64 !== 'string') {
            throw new TaskStagingRefused('each file entry must have string path and contentBase64', 400);
          }
          rawEntries.push({ path: item.path, bytes: Buffer.from(item.contentBase64, 'base64') });
        }
      } else {
        throw new TaskStagingRefused('provide either zipBase64 or a non-empty files array', 400);
      }

      const normalized = normalizeUploadedTaskFiles(rawEntries);

      const staged = await asUser(req, async () => {
        const runSql = makeOboRunSql();
        const userId = deps.getCurrentUser ? await deps.getCurrentUser(runSql, req) : await resolveOboUser(runSql, req);
        const userHash = stagingUserHashOf(userId);
        const stagingId = generateTaskStagingId();
        const putFile = deps.putVolumeFile ?? makeDefaultTaskVolumePutter(env.workspaceUrl, env.catalog);

        for (const f of normalized.files) {
          const volPath = taskStagingVolumePath(env.catalog, userHash, stagingId, f.relPath);
          // Each stagingId is random (nothing to clobber); staged in cap_evals.upload_inbox (approver RW).
          await putFile(volPath, f.bytes, { overwrite: true });
        }

        const editableContents: Record<string, string> = {};
        for (const f of normalized.files) {
          if (isEditableTaskFilePath(f.relPath)) {
            editableContents[f.relPath] = f.bytes.toString('utf8');
          }
        }

        const volumePrefix = taskStagingDirectory(env.catalog, userHash, stagingId);
        return stagedTaskStore.put({
          stagingId,
          userId,
          stagingUserHash: userHash,
          catalog: env.catalog,
          target: env.target,
          suggestedRepo: normalized.suggestedRepo,
          suggestedSlug: normalized.suggestedSlug,
          taskName: normalized.taskName,
          taskChecksum: normalized.taskChecksum,
          files: normalized.files.map((f) => ({ relPath: f.relPath, bytes: f.bytes.byteLength, sha256: f.sha256 })),
          filesManifest: normalized.filesManifest,
          editableContents,
          totalBytes: normalized.totalBytes,
          hasMetricsJson: normalized.hasMetricsJson,
          usesFromSessionTemplate: normalized.usesFromSessionTemplate,
          volumePrefix,
        });
      });

      res.status(201).json({ staged: toStagedTaskSummary(staged) });
    } catch (e) {
      if (e instanceof TaskStagingRefused) {
        res.status(e.status).json({ error: e.message, nextAction: e.nextAction });
        return;
      }
      if (e instanceof Refused) {
        res.status(e.status).json({
          error: e.message,
          nextAction:
            e.status === 403
              ? `Sign out via /.auth/sign_out and sign back in, or ask a workspace admin for READ_VOLUME on ${env.catalog}.cap_evals.upload_inbox.`
              : 'Retry or re-upload the benchmark task folder.',
        });
        return;
      }
      const kind = classifyDatabricksError(e);
      if (kind === 'permission_denied') {
        res.status(403).json({
          error: `Permission denied staging benchmark task: ${errorMessage(e)}`,
          nextAction: `Ask a workspace admin to add your account to the approvers group (grants READ_VOLUME and WRITE_VOLUME on ${env.catalog}.cap_evals.upload_inbox).`,
        });
        return;
      }
      res.status(502).json({ error: errorMessage(e) });
    }
  });

  app.get('/api/cc/benchmarks/staged-task/:stagingId/files', async (req, res) => {
    try {
      const stagingId = String(req.params.stagingId ?? '').trim();
      if (!STAGING_ID_RE.test(stagingId)) {
        throw new TaskStagingRefused(`invalid stagingId ${JSON.stringify(stagingId)}`, 400);
      }
      const payload = await asUser(req, async (): Promise<StagedTaskEditableFilesResponse> => {
        const runSql = makeOboRunSql();
        const userId = deps.getCurrentUser ? await deps.getCurrentUser(runSql, req) : await resolveOboUser(runSql, req);
        const reader = deps.taskVolumeReader ?? makeDefaultOboVolumeReader(env.workspaceUrl, env.catalog);
        const found = await stagedTaskStore.getOrRehydrateForUser(stagingId, userId, {
          catalog: env.catalog,
          target: env.target,
          reader,
        });
        if (!found.ok) {
          throw new TaskStagingRefused(found.error, found.status);
        }
        const rec = found.record;
        const contents = rec.editableContents ?? {};
        const files: EditableStagedTaskFile[] = rec.files
          .filter((f) => isEditableTaskFilePath(f.relPath) && typeof contents[f.relPath] === 'string')
          .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
          .map((f) => ({
            relPath: f.relPath,
            content: contents[f.relPath] ?? '',
            bytes: f.bytes,
            sha256: f.sha256,
          }));
        return {
          stagingId: rec.stagingId,
          taskChecksum: rec.taskChecksum,
          studioGenerated: await isStudioGenerated(rec, reader),
          files,
        };
      });
      res.status(200).json(payload);
    } catch (e) {
      if (e instanceof TaskStagingRefused) {
        res.status(e.status).json({ error: e.message, nextAction: e.nextAction });
        return;
      }
      if (e instanceof Refused) {
        res.status(e.status).json({ error: e.message });
        return;
      }
      const kind = classifyDatabricksError(e);
      res.status(kind === 'permission_denied' ? 403 : 502).json({ error: errorMessage(e) });
    }
  });

  app.post('/api/cc/benchmarks/suites/:suiteName/discard-draft-baseline', stageTaskCsrfGuard, async (req, res) => {
    try {
      const suiteName = String(req.params.suiteName ?? '').trim();
      if (!TASK_SAFE_ID_RE.test(suiteName)) {
        throw new TaskStagingRefused(`invalid suiteName ${JSON.stringify(suiteName)}`, 400);
      }
      const payload = await asUser(req, async (): Promise<DiscardDraftBaselineResponse> => {
        const apiCall = makeOboApiCall();
        const runSql = makeOboRunSql();
        const listing = await listBenchmarkSuitesAndTasks({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall,
          runSql,
        });
        const suite = listing.suites.find((s) => s.suiteName === suiteName);
        if (!suite) {
          throw new TaskStagingRefused(`benchmark suite ${JSON.stringify(suiteName)} not found`, 404);
        }
        const lock = suite.metricLock;
        if (!lock || !lock.locked) {
          throw new TaskStagingRefused(`suite ${JSON.stringify(suiteName)} metrics are already unlocked`, 400);
        }
        if (lock.linkedChangeIds.length > 0 || !lock.canDiscardDraftBaseline) {
          const reason =
            lock.linkedChangeIds.length > 0
              ? `already linked to change set(s) ${lock.linkedChangeIds.join(', ')} — changing a metric declaration creates a new metric version with its own history`
              : 'could not verify linked change sets in cap_obs.change_approvals_v1';
          throw new TaskStagingRefused(`cannot discard draft baseline for ${suiteName}: ${reason}`, 409);
        }

        const acceptedRel = `evals/harbor/envs/${env.target}/accepted.yaml`;
        if (
          !PLAIN_CATALOG_RE.test(env.catalog) ||
          !ENV_NAME_RE.test(env.target) ||
          !listing.installInputsDigest ||
          !SHA256_RE.test(listing.installInputsDigest)
        ) {
          throw new TaskStagingRefused(
            `cannot discard draft baseline for ${suiteName}: installed inputs digest or environment path could not be verified`,
            502
          );
        }
        const acceptedVolPath = `/Volumes/${env.catalog}/cap_ops/inputs/${env.target}/${listing.installInputsDigest}/${acceptedRel}`;
        const rows = await runSql('SELECT CAST(content AS STRING) FROM read_files(:path, format => "binaryFile")', {
          path: acceptedVolPath,
        });
        const acceptedText = typeof rows[0]?.[0] === 'string' ? rows[0][0] : '';
        if (!acceptedText.trim()) {
          throw new TaskStagingRefused(
            `cannot discard draft baseline for ${suiteName}: ${acceptedRel} at ${acceptedVolPath} could not be read or is empty`,
            502
          );
        }
        const removal = removeRunIdsFromAcceptedYaml(acceptedText, new Set(lock.acceptedBaselineRunIds));
        if (removal.removedRunIds.length === 0) {
          throw new TaskStagingRefused(
            `cannot discard draft baseline for ${suiteName}: none of ${lock.acceptedBaselineRunIds.join(', ')} were found in ${acceptedRel}`,
            409
          );
        }
        return {
          suiteName,
          removedRunIds: removal.removedRunIds,
          remainingCount: removal.remainingCount,
          updatedAcceptedYaml: removal.updatedYaml,
          draftBaselineChangeIds: lock.draftBaselineChangeIds,
          nextStep: `Apply the updated plain YAML to ${acceptedRel} via a governed change set to unlock metric edits in place before any change set links this suite.`,
        };
      });
      res.status(200).json(payload);
    } catch (e) {
      if (e instanceof TaskStagingRefused) {
        res.status(e.status).json({ error: e.message, nextAction: e.nextAction });
        return;
      }
      if (e instanceof Refused) {
        res.status(e.status).json({ error: e.message });
        return;
      }
      const kind = classifyDatabricksError(e);
      res.status(kind === 'permission_denied' ? 403 : 502).json({ error: errorMessage(e) });
    }
  });

  app.post('/api/cc/benchmarks/staged-task/:stagingId/edit', stageTaskCsrfGuard, async (req, res) => {
    try {
      const stagingId = String(req.params.stagingId ?? '').trim();
      if (!STAGING_ID_RE.test(stagingId)) {
        throw new TaskStagingRefused(`invalid stagingId ${JSON.stringify(stagingId)}`, 400);
      }
      const body = req.body as unknown;
      if (!isObj(body) || !Array.isArray(body.edits) || body.edits.length === 0) {
        throw new TaskStagingRefused('edits must be a non-empty array of { relPath, content } entries', 400);
      }
      if (body.edits.length > 32) {
        throw new TaskStagingRefused('at most 32 files may be edited in a single request', 400);
      }

      const parsedEdits: Array<{ relPath: string; content: string; bytes: Buffer; sha256: string }> = [];
      const seenPaths = new Set<string>();
      for (let i = 0; i < body.edits.length; i++) {
        const rawEdit: unknown = body.edits[i];
        if (!isObj(rawEdit) || typeof rawEdit.relPath !== 'string' || typeof rawEdit.content !== 'string') {
          throw new TaskStagingRefused('each edit entry must have string relPath and content', 400);
        }
        const relPath = validateTaskRelPath(rawEdit.relPath, 'task edit');
        if (!isEditableTaskFilePath(relPath)) {
          throw new TaskStagingRefused(
            `${JSON.stringify(relPath)} cannot be edited in-place; editable files are instruction.md, tests/metrics.json, tests/collectors.json, tests/test.sh, and tests/hidden/**`,
            400
          );
        }
        if (seenPaths.has(relPath)) {
          throw new TaskStagingRefused(`duplicate edit path ${JSON.stringify(relPath)}`, 400);
        }
        seenPaths.add(relPath);
        const content = rawEdit.content;
        if (hasDisallowedControlChar(content)) {
          throw new TaskStagingRefused(
            `${relPath}: contains disallowed NUL or control characters (UTF-8 text-only)`,
            400
          );
        }
        if ((relPath === 'instruction.md' || relPath === 'tests/test.sh') && !content.trim()) {
          throw new TaskStagingRefused(`${relPath} cannot be empty`, 400);
        }
        if (relPath === 'tests/metrics.json') {
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(content);
          } catch (err) {
            throw new TaskStagingRefused(
              `tests/metrics.json must be valid JSON: ${err instanceof Error ? err.message : String(err)}`,
              400
            );
          }
          if (!isObj(parsedJson)) {
            throw new TaskStagingRefused('tests/metrics.json must be a JSON object', 400);
          }
          const metricsContainer = 'metrics' in parsedJson ? parsedJson.metrics : parsedJson;
          if (!isObj(metricsContainer)) {
            throw new TaskStagingRefused('tests/metrics.json metrics field must be a JSON object', 400);
          }
          const metricKeys = Object.keys(metricsContainer).filter((k) => k !== 'schema_version');
          if (metricKeys.length === 0) {
            throw new TaskStagingRefused('tests/metrics.json must declare at least one metric before saving', 400);
          }
        }
        if (relPath === 'tests/collectors.json') {
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(content);
          } catch (err) {
            throw new TaskStagingRefused(
              `tests/collectors.json must be valid JSON: ${err instanceof Error ? err.message : String(err)}`,
              400
            );
          }
          if (!isObj(parsedJson) || !Array.isArray(parsedJson.collectors)) {
            throw new TaskStagingRefused('tests/collectors.json must be a JSON object with a collectors array', 400);
          }
          for (const entry of parsedJson.collectors) {
            if (isObj(entry) && entry.provenance === 'oracle-recomputed') {
              throw new TaskStagingRefused(
                'tests/collectors.json cannot declare unsupported provenance "oracle-recomputed"',
                400
              );
            }
          }
        }
        const bytes = Buffer.from(content, 'utf8');
        if (bytes.byteLength > MAX_TASK_FILE_BYTES) {
          throw new TaskStagingRefused(
            `file ${JSON.stringify(relPath)} (${bytes.byteLength} bytes) exceeds maximum file size of ${MAX_TASK_FILE_BYTES} bytes`,
            400
          );
        }
        parsedEdits.push({ relPath, content, bytes, sha256: sha256Hex(bytes) });
      }

      const result = await asUser(req, async (): Promise<StagedTaskEditResponse> => {
        const runSql = makeOboRunSql();
        const userId = deps.getCurrentUser ? await deps.getCurrentUser(runSql, req) : await resolveOboUser(runSql, req);
        const reader = deps.taskVolumeReader ?? makeDefaultOboVolumeReader(env.workspaceUrl, env.catalog);
        const found = await stagedTaskStore.getOrRehydrateForUser(stagingId, userId, {
          catalog: env.catalog,
          target: env.target,
          reader,
        });
        if (!found.ok) {
          throw new TaskStagingRefused(found.error, found.status);
        }
        const rec = found.record;
        await requireManualTask(rec, reader);
        const previousChecksum = rec.taskChecksum;

        const nextFilesMap = new Map<string, StagedTaskFileEntry>();
        for (const f of rec.files) {
          nextFilesMap.set(f.relPath, { ...f });
        }
        const nextEditableContents: Record<string, string> = { ...(rec.editableContents ?? {}) };
        const changedEdits: Array<{ relPath: string; bytes: Buffer }> = [];

        for (const edit of parsedEdits) {
          const existing = nextFilesMap.get(edit.relPath);
          if (!existing || existing.sha256 !== edit.sha256) {
            changedEdits.push({ relPath: edit.relPath, bytes: edit.bytes });
          }
          nextFilesMap.set(edit.relPath, {
            relPath: edit.relPath,
            bytes: edit.bytes.byteLength,
            sha256: edit.sha256,
          });
          nextEditableContents[edit.relPath] = edit.content;
        }

        if (changedEdits.length === 0) {
          return {
            staged: toStagedTaskSummary(rec),
            changed: false,
            proofInvalidated: false,
            previousChecksum,
            newChecksum: previousChecksum,
          };
        }

        const nextFiles = Array.from(nextFilesMap.values()).sort((a, b) =>
          a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0
        );
        if (nextFiles.length > MAX_TASK_FILES) {
          throw new TaskStagingRefused(
            `edited task would have ${nextFiles.length} files; maximum allowed is ${MAX_TASK_FILES}`,
            400
          );
        }
        const nextTotalBytes = nextFiles.reduce((acc, f) => acc + f.bytes, 0);
        if (nextTotalBytes > MAX_TASK_TOTAL_BYTES) {
          throw new TaskStagingRefused(
            `edited task total size (${nextTotalBytes} bytes) exceeds maximum allowed size of ${MAX_TASK_TOTAL_BYTES} bytes`,
            400
          );
        }

        const putFile = deps.putVolumeFile ?? makeDefaultTaskVolumePutter(env.workspaceUrl, rec.catalog);
        for (const ch of changedEdits) {
          const volPath = taskStagingVolumePath(rec.catalog, rec.stagingUserHash, rec.stagingId, ch.relPath);
          await putFile(volPath, ch.bytes, { overwrite: true });
        }

        const nextManifest: Record<string, string> = {};
        for (const f of nextFiles) {
          nextManifest[f.relPath] = f.sha256;
        }
        const nextChecksum = computeHarborTaskChecksum(nextManifest);

        const updatedRes = stagedTaskStore.updateForUser(stagingId, userId, (current) => ({
          ...current,
          files: nextFiles,
          filesManifest: nextManifest,
          editableContents: nextEditableContents,
          totalBytes: nextTotalBytes,
          taskChecksum: nextChecksum,
          hasMetricsJson: nextFilesMap.has('tests/metrics.json'),
          usesFromSessionTemplate: nextFilesMap.has('tests/verify.sh') || nextFilesMap.has('tests/run_tests.py'),
        }));
        if (!updatedRes.ok) {
          throw new TaskStagingRefused(updatedRes.error, updatedRes.status);
        }

        return {
          staged: toStagedTaskSummary(updatedRes.record),
          changed: true,
          proofInvalidated: true,
          previousChecksum,
          newChecksum: nextChecksum,
        };
      });

      res.status(200).json(result);
    } catch (e) {
      if (e instanceof TaskStagingRefused) {
        res.status(e.status).json({ error: e.message, nextAction: e.nextAction });
        return;
      }
      if (e instanceof Refused) {
        res.status(e.status).json({
          error: e.message,
          nextAction:
            e.status === 403
              ? `Sign out via /.auth/sign_out and sign back in, or ask a workspace admin for READ_VOLUME and WRITE_VOLUME on ${env.catalog}.cap_evals.upload_inbox.`
              : 'Retry or re-upload the benchmark task folder.',
        });
        return;
      }
      const kind = classifyDatabricksError(e);
      if (kind === 'permission_denied') {
        res.status(403).json({
          error: `Permission denied editing staged benchmark task: ${errorMessage(e)}`,
          nextAction: `Ask a workspace admin to add your account to the approvers group (grants READ_VOLUME and WRITE_VOLUME on ${env.catalog}.cap_evals.upload_inbox).`,
        });
        return;
      }
      res.status(502).json({ error: errorMessage(e) });
    }
  });

  // Production caller for `compileMetricTemplatesToV2` (Next12 Head 2):
  // Compiles validated declarative `MetricTemplateSpec[]` (either passed inline or loaded OBO from
  // `cap_evals.study_specs_v1` via `study_id`) into BOTH v2 `tests/metrics.json` dictionary (no command/parse)
  // AND `tests/collectors.json` list with provenance, writes both OBO to the staged task volume, updates
  // `filesManifest` + `taskChecksum`, and invalidates any prior proof.
  app.post('/api/cc/benchmarks/staged-task/:stagingId/compile-metrics', async (req: Request, res: Response) => {
    try {
      checkCsrfAndJson(req);
      const rawStagingId = typeof req.params.stagingId === 'string' ? req.params.stagingId.trim() : '';
      if (!STAGING_ID_RE.test(rawStagingId)) {
        throw new TaskStagingRefused(`Invalid stagingId ${JSON.stringify(rawStagingId)}`, 400);
      }
      const body = isObj(req.body) ? req.body : {};
      const hasInlineMetrics = body.metrics !== undefined;
      const rawStudyId = typeof body.study_id === 'string' ? body.study_id.trim() : '';
      if (!hasInlineMetrics && !rawStudyId) {
        throw new TaskStagingRefused(
          'Provide either a metrics array or a study_id to compile tests/metrics.json and tests/collectors.json',
          400
        );
      }
      if (hasInlineMetrics && rawStudyId) {
        throw new TaskStagingRefused('Provide either metrics or study_id, not both', 400);
      }
      if (rawStudyId && !STUDY_ID_RE.test(rawStudyId)) {
        throw new TaskStagingRefused(`Invalid study_id ${JSON.stringify(rawStudyId)}`, 400);
      }
      if (rawStudyId && body.subject_allowed_executables !== undefined) {
        throw new TaskStagingRefused(
          'subject_allowed_executables cannot be supplied in study_id mode; CLI executables come strictly from the study environment',
          400
        );
      }
      let subjectAllowedExecutables: string[] = [];
      if (body.subject_allowed_executables !== undefined) {
        if (
          !Array.isArray(body.subject_allowed_executables) ||
          !body.subject_allowed_executables.every((x) => typeof x === 'string')
        ) {
          throw new TaskStagingRefused('subject_allowed_executables must be an array of strings', 400);
        }
        subjectAllowedExecutables = body.subject_allowed_executables;
      }
      let testIdsByMetric: Record<string, string[]> | undefined;
      if (body.test_ids_by_metric !== undefined) {
        if (!isObj(body.test_ids_by_metric)) {
          throw new TaskStagingRefused('test_ids_by_metric must be a JSON object mapping metric name to string[]', 400);
        }
        testIdsByMetric = {};
        for (const [k, v] of Object.entries(body.test_ids_by_metric)) {
          if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) {
            throw new TaskStagingRefused(`test_ids_by_metric[${JSON.stringify(k)}] must be an array of strings`, 400);
          }
          testIdsByMetric[k] = v;
        }
      }

      const result = await asUser(
        req,
        async (): Promise<
          StagedTaskEditResponse & {
            metricsDoc: CompiledMetricsV2Doc;
            collectorsDoc: CompiledCollectorsDoc | null;
            provenanceByMetric: Record<string, 'tests' | 'in-container' | 'parent-process'>;
          }
        > => {
          const runSql = makeOboRunSql();
          const userId = deps.getCurrentUser
            ? await deps.getCurrentUser(runSql, req)
            : await resolveOboUser(runSql, req);
          const reader = deps.taskVolumeReader ?? makeDefaultOboVolumeReader(env.workspaceUrl, env.catalog);
          const found = await stagedTaskStore.getOrRehydrateForUser(rawStagingId, userId, {
            catalog: env.catalog,
            target: env.target,
            reader,
          });
          if (!found.ok) {
            throw new TaskStagingRefused(found.error, found.status);
          }
          const rec = found.record;
          await requireManualTask(rec, reader);
          const previousChecksum = rec.taskChecksum;

          let rawMetrics: unknown = body.metrics;
          if (rawStudyId) {
            if (!PLAIN_CATALOG_RE.test(env.catalog)) {
              throw new TaskStagingRefused('Invalid catalog name for study_specs_v1 lookup', 500);
            }
            const specsTable = `${env.catalog}.${STUDY_SPECS_TABLE}`;
            const specRows = await runSql(
              [
                'SELECT revision_num, metrics_json, environment_json',
                'FROM IDENTIFIER(:tbl)',
                'WHERE study_id = :study_id',
                'ORDER BY revision_num DESC, created_at DESC',
                'LIMIT 2',
              ].join('\n'),
              { tbl: specsTable, study_id: rawStudyId }
            );
            if (specRows.length === 0) {
              throw new TaskStagingRefused(`Study ${JSON.stringify(rawStudyId)} not found in ${specsTable}`, 404);
            }
            if (specRows.length > 1 && String(specRows[0][0] ?? '').trim() === String(specRows[1][0] ?? '').trim()) {
              throw new TaskStagingRefused(
                `Ambiguous latest study revision for study ${JSON.stringify(rawStudyId)} (duplicate revision_num ${String(specRows[0][0] ?? '').trim()})`,
                409
              );
            }
            const [, metricsJsonRaw, envJsonRaw] = specRows[0];
            try {
              rawMetrics = JSON.parse(String(metricsJsonRaw ?? '[]'));
            } catch {
              throw new TaskStagingRefused(`Study ${JSON.stringify(rawStudyId)} has corrupted metrics_json`, 409);
            }
            subjectAllowedExecutables = [];
            if (typeof envJsonRaw === 'string' && envJsonRaw.trim()) {
              try {
                const envParsed = JSON.parse(envJsonRaw) as unknown;
                if (isObj(envParsed) && Array.isArray(envParsed.allowed_cli_executables)) {
                  subjectAllowedExecutables = envParsed.allowed_cli_executables.filter(
                    (x): x is string => typeof x === 'string'
                  );
                }
              } catch {
                throw new TaskStagingRefused(`Study ${JSON.stringify(rawStudyId)} has corrupted environment_json`, 409);
              }
            }
          }

          const compiled = compileMetricTemplatesToTaskArtifacts(rawMetrics, {
            subjectAllowedExecutables,
            testIdsByMetric,
          });
          if (!compiled.ok) {
            throw new TaskStagingRefused(`Metric compilation refused: ${compiled.errors.join(' ')}`, 400);
          }

          const artifacts = compiled.value;
          const nextFilesMap = new Map<string, StagedTaskFileEntry>();
          for (const f of rec.files) {
            nextFilesMap.set(f.relPath, { ...f });
          }
          const nextEditableContents: Record<string, string> = { ...(rec.editableContents ?? {}) };
          const pendingWrites: Array<{ relPath: string; content: string; bytes: Buffer; sha256: string }> = [];

          const metricsBytes = Buffer.from(artifacts.metricsJsonText, 'utf8');
          pendingWrites.push({
            relPath: 'tests/metrics.json',
            content: artifacts.metricsJsonText,
            bytes: metricsBytes,
            sha256: sha256Hex(metricsBytes),
          });

          if (artifacts.collectorsJsonText !== null) {
            const collectorsBytes = Buffer.from(artifacts.collectorsJsonText, 'utf8');
            pendingWrites.push({
              relPath: 'tests/collectors.json',
              content: artifacts.collectorsJsonText,
              bytes: collectorsBytes,
              sha256: sha256Hex(collectorsBytes),
            });
          } else if (nextFilesMap.has('tests/collectors.json')) {
            // Overwrite stale collectors.json with empty list (avoids needing UC Files DELETE grant).
            const emptyCollectorsText = `${JSON.stringify({ schema_version: 1, collectors: [] }, null, 2)}\n`;
            const emptyBytes = Buffer.from(emptyCollectorsText, 'utf8');
            pendingWrites.push({
              relPath: 'tests/collectors.json',
              content: emptyCollectorsText,
              bytes: emptyBytes,
              sha256: sha256Hex(emptyBytes),
            });
          }

          const changedWrites: Array<{ relPath: string; bytes: Buffer }> = [];
          for (const w of pendingWrites) {
            if (w.bytes.byteLength > MAX_TASK_FILE_BYTES) {
              throw new TaskStagingRefused(
                `Compiled ${w.relPath} (${w.bytes.byteLength} bytes) exceeds maximum file size of ${MAX_TASK_FILE_BYTES} bytes`,
                400
              );
            }
            const existing = nextFilesMap.get(w.relPath);
            if (!existing || existing.sha256 !== w.sha256) {
              changedWrites.push({ relPath: w.relPath, bytes: w.bytes });
            }
            nextFilesMap.set(w.relPath, {
              relPath: w.relPath,
              bytes: w.bytes.byteLength,
              sha256: w.sha256,
            });
            nextEditableContents[w.relPath] = w.content;
          }

          if (changedWrites.length === 0) {
            return {
              staged: toStagedTaskSummary(rec),
              metricsDoc: artifacts.metricsDoc,
              collectorsDoc: artifacts.collectorsDoc,
              provenanceByMetric: artifacts.provenanceByMetric,
              changed: false,
              proofInvalidated: false,
              previousChecksum,
              newChecksum: previousChecksum,
            };
          }

          const nextFiles = Array.from(nextFilesMap.values()).sort((a, b) =>
            a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0
          );
          if (nextFiles.length > MAX_TASK_FILES) {
            throw new TaskStagingRefused(
              `Task would have ${nextFiles.length} files; maximum allowed is ${MAX_TASK_FILES}`,
              400
            );
          }
          const nextTotalBytes = nextFiles.reduce((acc, f) => acc + f.bytes, 0);
          if (nextTotalBytes > MAX_TASK_TOTAL_BYTES) {
            throw new TaskStagingRefused(
              `Task total size (${nextTotalBytes} bytes) exceeds maximum allowed size of ${MAX_TASK_TOTAL_BYTES} bytes`,
              400
            );
          }

          // Study lookup can take a warehouse round trip after the initial check.
          if (rawStudyId) await requireManualTask(rec, reader);
          const putFile = deps.putVolumeFile ?? makeDefaultTaskVolumePutter(env.workspaceUrl, rec.catalog);
          for (const ch of changedWrites) {
            const volPath = taskStagingVolumePath(rec.catalog, rec.stagingUserHash, rec.stagingId, ch.relPath);
            await putFile(volPath, ch.bytes, { overwrite: true });
          }

          const nextManifest: Record<string, string> = {};
          for (const f of nextFiles) {
            nextManifest[f.relPath] = f.sha256;
          }
          const nextChecksum = computeHarborTaskChecksum(nextManifest);

          const updatedRes = stagedTaskStore.updateForUser(rawStagingId, userId, (current) => ({
            ...current,
            files: nextFiles,
            filesManifest: nextManifest,
            editableContents: nextEditableContents,
            totalBytes: nextTotalBytes,
            taskChecksum: nextChecksum,
            hasMetricsJson: nextFilesMap.has('tests/metrics.json'),
            usesFromSessionTemplate: nextFilesMap.has('tests/verify.sh') || nextFilesMap.has('tests/run_tests.py'),
          }));
          if (!updatedRes.ok) {
            throw new TaskStagingRefused(updatedRes.error, updatedRes.status);
          }

          return {
            staged: toStagedTaskSummary(updatedRes.record),
            metricsDoc: artifacts.metricsDoc,
            collectorsDoc: artifacts.collectorsDoc,
            provenanceByMetric: artifacts.provenanceByMetric,
            changed: true,
            proofInvalidated: true,
            previousChecksum,
            newChecksum: nextChecksum,
          };
        }
      );

      res.status(200).json(result);
    } catch (e) {
      if (e instanceof ActionRefused) {
        res.status(e.status).json({ error: e.message, nextAction: e.nextAction });
        return;
      }
      if (e instanceof TaskStagingRefused) {
        res.status(e.status).json({ error: e.message, nextAction: e.nextAction });
        return;
      }
      if (e instanceof Refused) {
        res.status(e.status).json({ error: e.message });
        return;
      }
      const kind = classifyDatabricksError(e);
      if (kind === 'permission_denied') {
        res.status(403).json({
          error: `Permission denied compiling metrics for staged task: ${errorMessage(e)}`,
          nextAction: `Ask a workspace admin for READ_VOLUME/WRITE_VOLUME on ${env.catalog}.cap_evals.upload_inbox.`,
        });
        return;
      }
      res.status(502).json({ error: errorMessage(e) });
    }
  });

  return { stagedTaskStore };
}
