// Server-side OBO upload staging & Git Folder PR extractor for Value Study Studio Phase 2 (P2-1).
//
// Security & UC grant invariants:
// - Stages validated merged-PR bundles strictly as the signed-in approver (OBO `putVolumeFileAsUser`)
//   to `/Volumes/<catalog>/cap_evals/upload_inbox/_pr_staging/<user_hash>/<staging_id>/<relPath>`.
// - Enforces `stagingUserHashOf` ownership (cross-user access returns 403), CSRF, and approver OBO check.
// - Rejects symlinks, binary NUL files, `..`/absolute traversal, oversize zips/files, duplicate ZIP entries,
//   secret-bearing filenames (`.env`, `.pem`, `.key`, `.databrickscfg`, `id_rsa`, etc.), secret tokens in
//   patches/metadata, and runtime G6 denylist terms (using shared `readVolumeStreamBounded` + fail-closed 503
//   on missing Phase 0 `study_config` Volume).

import { inflateRawSync } from 'node:zlib';
import { getExecutionContext } from '@databricks/appkit';
import type { Application, Request, Response } from 'express';
import { STUDY_CONFIG_VOLUME_SUBPATH, scanTextForSensitiveTerms } from '../shared/study-types';
import { ActionRefused, resolveCurrentUserObo, verifyApproverObo } from './actions/broker';
import { checkCsrfAndJson } from './actions/routes';
import { putVolumeFileAsUser } from './benchmarks';
import { STAGING_ID_RE, STAGING_USER_HASH_RE, sha256Hex } from './input-edits';
import {
  PLAIN_CATALOG_RE,
  classifyDatabricksError,
  databricksRequest,
  nextActionForPermission,
  runSqlStatement,
  type ApiCall,
  type AsUser,
  type SqlRunner,
} from './install-record';
import { errorMessage, type KitEnv } from './kit';
import { generateStagingId, normalizeStagingUserId, stagingUserHashOf } from './skills-staging';
import { createDefaultReadDenylistObo, StudyRefused, type ReadDenylistObo } from './studies';
import type { RawVolumeRequester } from './volume-stream';

export const MAX_PR_ZIP_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_PR_TOTAL_BYTES = 3 * 1024 * 1024; // 3 MiB
export const MAX_PR_FILE_BYTES = 1024 * 1024; // 1 MiB
export const MAX_PR_FILES = 128;
export const MAX_PR_JSON_BODY = '6mb';
export const MAX_PR_COMPRESSION_RATIO = 50;
export const STAGED_PR_TTL_MS = 30 * 60 * 1000;
export const MAX_STAGED_PRS_PER_USER = 16;

const EOCD_SIG = 0x06054b50;
const CDH_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_MODE = 0o120000;
const RATIO_MIN_UNCOMPRESSED_BYTES = 1024;

const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const PR_REL_SEG_RE = /^[A-Za-z0-9._@+-]{1,128}$/;
const SECRET_FILENAME_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.databrickscfg|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|credentials(?:\.json)?|secrets?\.(?:ya?ml|json|toml)|.*\.pem|.*\.key|.*\.p12|.*\.pfx)$/i;

const REQUIRED_PR_BUNDLE_FILES = ['pr_meta.json', 'solution.patch', 'tests.patch'] as const;

export class PrStagingRefused extends Error {
  readonly status: number;
  readonly nextAction: string;

  constructor(message: string, status = 400, nextAction = 'Fix the PR bundle files and retry.') {
    super(message);
    this.name = 'PrStagingRefused';
    this.status = status;
    this.nextAction = nextAction;
  }
}

export interface PrBundleMeta {
  repo: string;
  pr_number: number;
  base_sha: string;
  head_sha: string;
  title: string;
  test_command: string;
}

export interface StagedPrFileEntry {
  relPath: string;
  bytes: number;
  sha256: string;
}

export interface ExtractedPrBundle {
  meta: PrBundleMeta;
  files: Array<{ relPath: string; content: Buffer; sha256: string }>;
  totalBytes: number;
}

export interface StagedPrRecord {
  stagingId: string;
  userId: string;
  stagingUserHash: string;
  catalog: string;
  meta: PrBundleMeta;
  files: StagedPrFileEntry[];
  filesManifest: Record<string, string>;
  totalBytes: number;
  volumePrefix: string;
  stagedAt: string;
  expiresAt: string;
}

export interface StagedPrSummary {
  stagingId: string;
  meta: PrBundleMeta;
  files: StagedPrFileEntry[];
  filesManifest: Record<string, string>;
  totalBytes: number;
  volumePrefix: string;
  stagedAt: string;
  expiresAt: string;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

export function validatePrRelPath(rawPath: string): string {
  const cleaned = rawPath.replace(/^\/+/, '');
  if (!rawPath || rawPath.startsWith('/') || rawPath.includes('\\') || hasControlChar(rawPath)) {
    throw new PrStagingRefused(`Unsafe PR bundle path refused: ${JSON.stringify(rawPath)} (traversal/control char).`);
  }
  const segs = cleaned.split('/');
  if (segs.length === 0 || segs.length > 8) {
    throw new PrStagingRefused(`Invalid PR bundle path depth: ${JSON.stringify(rawPath)}.`);
  }
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..' || !PR_REL_SEG_RE.test(seg)) {
      throw new PrStagingRefused(`Unsafe PR bundle path traversal segment in ${JSON.stringify(rawPath)}.`);
    }
  }
  if (SECRET_FILENAME_RE.test(cleaned)) {
    throw new PrStagingRefused(`Refused secret-bearing filename in PR bundle: ${JSON.stringify(cleaned)}.`);
  }
  return cleaned;
}

export function prStagingVolumePath(
  catalog: string,
  stagingUserHash: string,
  stagingId: string,
  relPath: string
): string {
  if (!PLAIN_CATALOG_RE.test(catalog)) {
    throw new PrStagingRefused(`Invalid catalog ${JSON.stringify(catalog)}.`, 400);
  }
  if (!STAGING_USER_HASH_RE.test(stagingUserHash)) {
    throw new PrStagingRefused(`Invalid staging_user_hash ${JSON.stringify(stagingUserHash)}.`, 400);
  }
  if (!STAGING_ID_RE.test(stagingId)) {
    throw new PrStagingRefused(`Invalid staging_id ${JSON.stringify(stagingId)}.`, 400);
  }
  const safeRel = validatePrRelPath(relPath);
  return `/Volumes/${catalog}/cap_evals/upload_inbox/_pr_staging/${stagingUserHash}/${stagingId}/${safeRel}`;
}

export function validatePrMetaJson(rawText: string): PrBundleMeta {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new PrStagingRefused('pr_meta.json must be valid JSON.');
  }
  if (!isPlainObject(parsed)) {
    throw new PrStagingRefused('pr_meta.json must be a JSON object.');
  }
  const repo = typeof parsed.repo === 'string' ? parsed.repo.trim() : '';
  if (!repo || repo.length > 128) throw new PrStagingRefused('pr_meta.json requires a non-empty repo.');
  const prNum = typeof parsed.pr_number === 'number' && Number.isInteger(parsed.pr_number) ? parsed.pr_number : 0;
  if (prNum < 1) throw new PrStagingRefused('pr_meta.json requires a positive integer pr_number.');
  const baseSha = typeof parsed.base_sha === 'string' ? parsed.base_sha.trim().toLowerCase() : '';
  const headSha = typeof parsed.head_sha === 'string' ? parsed.head_sha.trim().toLowerCase() : '';
  if (!FULL_SHA_RE.test(baseSha)) throw new PrStagingRefused('pr_meta.json base_sha must be a 40-char git SHA.');
  if (!FULL_SHA_RE.test(headSha)) throw new PrStagingRefused('pr_meta.json head_sha must be a 40-char git SHA.');
  if (baseSha === headSha) throw new PrStagingRefused('pr_meta.json head_sha must differ from base_sha.');
  const title = typeof parsed.title === 'string' ? parsed.title.trim() : '';
  if (!title || title.length > 240) throw new PrStagingRefused('pr_meta.json requires a title (<= 240 chars).');
  const testCommand = typeof parsed.test_command === 'string' ? parsed.test_command.trim() : '';
  if (!testCommand || testCommand.length > 240) {
    throw new PrStagingRefused('pr_meta.json requires a test_command (<= 240 chars).');
  }
  return { repo, pr_number: prNum, base_sha: baseSha, head_sha: headSha, title, test_command: testCommand };
}

function validateExtractedFiles(
  entries: Array<{ relPath: string; content: Buffer }>,
  denylistTerms: readonly string[]
): ExtractedPrBundle {
  if (entries.length === 0 || entries.length > MAX_PR_FILES) {
    throw new PrStagingRefused(`PR bundle must contain 1..${MAX_PR_FILES} files.`);
  }
  const seen = new Set<string>();
  const validated: Array<{ relPath: string; content: Buffer; sha256: string }> = [];
  let totalBytes = 0;

  for (const entry of entries) {
    const safeRel = validatePrRelPath(entry.relPath);
    const key = safeRel.toLowerCase();
    if (seen.has(key)) {
      throw new PrStagingRefused(`Duplicate PR bundle entry refused: ${JSON.stringify(safeRel)}.`);
    }
    seen.add(key);

    if (entry.content.byteLength > MAX_PR_FILE_BYTES) {
      throw new PrStagingRefused(`PR bundle file ${JSON.stringify(safeRel)} exceeds ${MAX_PR_FILE_BYTES} bytes.`);
    }
    totalBytes += entry.content.byteLength;
    if (totalBytes > MAX_PR_TOTAL_BYTES) {
      throw new PrStagingRefused(`PR bundle total size exceeds ${MAX_PR_TOTAL_BYTES} bytes.`);
    }
    if (entry.content.includes(0)) {
      throw new PrStagingRefused(`Binary NUL byte refused in PR bundle file ${JSON.stringify(safeRel)}.`);
    }

    const text = entry.content.toString('utf8');
    const findings = scanTextForSensitiveTerms(text, denylistTerms);
    if (findings.length > 0) {
      const labels = Array.from(new Set(findings.map((f) => f.label))).join(', ');
      throw new PrStagingRefused(
        `PR bundle file ${JSON.stringify(safeRel)} blocked by G6 sensitive-term/secret scan (${labels}).`,
        400,
        'Scrub secrets, emails, and customer denylist terms from patches before staging.'
      );
    }

    validated.push({
      relPath: safeRel,
      content: entry.content,
      sha256: sha256Hex(entry.content),
    });
  }

  const byRel = new Map(validated.map((f) => [f.relPath, f]));
  for (const required of REQUIRED_PR_BUNDLE_FILES) {
    if (!byRel.has(required)) {
      throw new PrStagingRefused(`PR bundle is missing required file ${JSON.stringify(required)}.`);
    }
  }

  const metaEntry = byRel.get('pr_meta.json')!;
  const meta = validatePrMetaJson(metaEntry.content.toString('utf8'));
  return { meta, files: validated, totalBytes };
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) return i;
  }
  return -1;
}

/**
 * Extracts and validates a merged-PR `.zip` bundle in memory with strict bounds:
 * refuses symlinks, binary NUL bytes, traversal, oversize archives/entries, zip-bomb ratios,
 * duplicate entries, secret filenames, secret tokens in patches, and G6 denylist hits.
 */
export function extractAndValidatePrZip(zipBytes: Uint8Array, denylistTerms: readonly string[]): ExtractedPrBundle {
  const buf = Buffer.from(zipBytes);
  if (buf.length === 0) throw new PrStagingRefused('Empty PR bundle ZIP archive.');
  if (buf.length > MAX_PR_ZIP_BYTES) {
    throw new PrStagingRefused(`PR bundle ZIP exceeds ${MAX_PR_ZIP_BYTES} byte limit.`);
  }
  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) throw new PrStagingRefused('Invalid ZIP archive: missing End of Central Directory record.');

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (entryCount === 0 || entryCount > MAX_PR_FILES) {
    throw new PrStagingRefused(`PR ZIP entry count (${entryCount}) must be in 1..${MAX_PR_FILES}.`);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new PrStagingRefused('Invalid ZIP central directory bounds.');
  }

  const extracted: Array<{ relPath: string; content: Buffer }> = [];
  let cursor = cdOffset;
  let totalDecompressed = 0;

  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cdOffset + cdSize || buf.readUInt32LE(cursor) !== CDH_SIG) {
      throw new PrStagingRefused('Corrupt ZIP central directory header.');
    }
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttrs = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const headerEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (headerEnd > cdOffset + cdSize) throw new PrStagingRefused('Truncated ZIP central directory entry.');
    const rawName = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor = headerEnd;

    if (rawName.endsWith('/')) continue;

    const unixMode = (externalAttrs >>> 16) & UNIX_FILE_TYPE_MASK;
    if (unixMode === UNIX_SYMLINK_MODE) {
      throw new PrStagingRefused(`Symlink entry refused in PR ZIP: ${JSON.stringify(rawName)}.`);
    }
    if ((flags & 0x01) !== 0) {
      throw new PrStagingRefused(`Encrypted entry refused in PR ZIP: ${JSON.stringify(rawName)}.`);
    }
    if (method !== 0 && method !== 8) {
      throw new PrStagingRefused(`Unsupported ZIP compression method (${method}) for ${JSON.stringify(rawName)}.`);
    }

    const remaining = MAX_PR_TOTAL_BYTES - totalDecompressed;
    const entryCap = Math.min(MAX_PR_FILE_BYTES, remaining);
    if (entryCap <= 0 || uncompressedSize > entryCap) {
      throw new PrStagingRefused(
        `PR ZIP entry ${JSON.stringify(rawName)} exceeds remaining size cap (${entryCap} bytes).`
      );
    }
    if (
      uncompressedSize > RATIO_MIN_UNCOMPRESSED_BYTES &&
      uncompressedSize / Math.max(1, compressedSize) > MAX_PR_COMPRESSION_RATIO
    ) {
      throw new PrStagingRefused(
        `Refused high compression ratio (> ${MAX_PR_COMPRESSION_RATIO}x) on ${JSON.stringify(rawName)}.`
      );
    }

    if (localHeaderOffset + 30 > cdOffset || buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
      throw new PrStagingRefused(`Invalid ZIP local header for ${JSON.stringify(rawName)}.`);
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new PrStagingRefused(`Compressed data out of bounds for ${JSON.stringify(rawName)}.`);
    }

    const slice = buf.subarray(dataStart, dataEnd);
    let content: Buffer;
    if (method === 0) {
      if (slice.length > entryCap) {
        throw new PrStagingRefused(`Stored PR ZIP entry ${JSON.stringify(rawName)} exceeds ${entryCap} byte cap.`);
      }
      content = slice;
    } else {
      try {
        content = inflateRawSync(slice, { maxOutputLength: entryCap });
      } catch {
        throw new PrStagingRefused(
          `Failed to inflate PR ZIP entry ${JSON.stringify(rawName)} within ${entryCap} byte bound (possible zip bomb).`
        );
      }
    }

    if (
      content.length > RATIO_MIN_UNCOMPRESSED_BYTES &&
      content.length / Math.max(1, slice.length) > MAX_PR_COMPRESSION_RATIO
    ) {
      throw new PrStagingRefused(
        `Refused decompressed ratio (> ${MAX_PR_COMPRESSION_RATIO}x) on ${JSON.stringify(rawName)}.`
      );
    }
    totalDecompressed += content.length;
    if (totalDecompressed > MAX_PR_TOTAL_BYTES) {
      throw new PrStagingRefused(`PR ZIP total decompressed size exceeds ${MAX_PR_TOTAL_BYTES} bytes.`);
    }
    extracted.push({ relPath: rawName, content });
  }

  return validateExtractedFiles(extracted, denylistTerms);
}

function toSummary(rec: StagedPrRecord): StagedPrSummary {
  return {
    stagingId: rec.stagingId,
    meta: rec.meta,
    files: rec.files,
    filesManifest: rec.filesManifest,
    totalBytes: rec.totalBytes,
    volumePrefix: rec.volumePrefix,
    stagedAt: rec.stagedAt,
    expiresAt: rec.expiresAt,
  };
}

export class StagedPrStore {
  private readonly ttlMs: number;
  private readonly maxPerUser: number;
  private readonly now: () => number;
  private readonly records = new Map<string, StagedPrRecord>();

  constructor(opts: { ttlMs?: number; maxPerUser?: number; now?: () => number } = {}) {
    this.ttlMs = opts.ttlMs ?? STAGED_PR_TTL_MS;
    this.maxPerUser = opts.maxPerUser ?? MAX_STAGED_PRS_PER_USER;
    this.now = opts.now ?? (() => Date.now());
  }

  private pruneExpired(): void {
    const nowMs = this.now();
    for (const [id, rec] of this.records.entries()) {
      if (nowMs > Date.parse(rec.expiresAt)) this.records.delete(id);
    }
  }

  save(input: Omit<StagedPrRecord, 'userId' | 'stagedAt' | 'expiresAt'> & { userId: string }): StagedPrRecord {
    this.pruneExpired();
    const normUser = normalizeStagingUserId(input.userId);
    if (!normUser) throw new PrStagingRefused('Signed-in user identity is required for PR staging.', 401);
    const owned = [...this.records.values()]
      .filter((r) => r.userId === normUser)
      .sort((a, b) => Date.parse(a.stagedAt) - Date.parse(b.stagedAt));
    while (owned.length >= this.maxPerUser) {
      const oldest = owned.shift();
      if (oldest) this.records.delete(oldest.stagingId);
    }
    const nowMs = this.now();
    const rec: StagedPrRecord = {
      ...input,
      userId: normUser,
      stagedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + this.ttlMs).toISOString(),
    };
    this.records.set(rec.stagingId, rec);
    return rec;
  }

  getForUser(
    stagingId: string,
    callerUserId: string
  ): { ok: true; record: StagedPrRecord } | { ok: false; status: 400 | 403 | 404; error: string } {
    this.pruneExpired();
    if (!STAGING_ID_RE.test(stagingId.trim())) {
      return { ok: false, status: 400, error: `Invalid stagingId ${JSON.stringify(stagingId)}.` };
    }
    const normCaller = normalizeStagingUserId(callerUserId);
    if (!normCaller) return { ok: false, status: 403, error: 'Signed-in user identity unavailable.' };
    const rec = this.records.get(stagingId.trim());
    if (!rec) return { ok: false, status: 404, error: 'Staged PR bundle not found or expired.' };
    if (rec.userId !== normCaller || rec.stagingUserHash !== stagingUserHashOf(normCaller)) {
      return { ok: false, status: 403, error: 'Staged PR bundle belongs to a different signed-in user.' };
    }
    return { ok: true, record: rec };
  }

  listForUser(callerUserId: string): StagedPrSummary[] {
    this.pruneExpired();
    const normCaller = normalizeStagingUserId(callerUserId);
    if (!normCaller) return [];
    return [...this.records.values()]
      .filter((r) => r.userId === normCaller)
      .sort((a, b) => Date.parse(b.stagedAt) - Date.parse(a.stagedAt))
      .map(toSummary);
  }

  deleteForUser(stagingId: string, callerUserId: string): boolean {
    const res = this.getForUser(stagingId, callerUserId);
    if (!res.ok) return false;
    return this.records.delete(res.record.stagingId);
  }
}

export type PutVolumeFileFn = (opts: {
  workspaceUrl: string;
  volumePath: string;
  catalog: string;
  body: Buffer;
  authenticate: (headers: Headers) => Promise<void> | void;
  orgId?: string;
}) => Promise<void>;

export interface PrStagingRoutesDeps {
  store?: StagedPrStore;
  oboRunSql?: SqlRunner;
  apiCall?: ApiCall;
  readDenylistObo?: ReadDenylistObo;
  requestRawVolume?: RawVolumeRequester;
  putVolumeFile?: PutVolumeFileFn;
}

function isVolumeNotFoundError(err: unknown): boolean {
  if (typeof err === 'object' && err !== null) {
    const rec = err as Record<string, unknown>;
    if (rec.statusCode === 404 || rec.status === 404) return true;
    if (typeof rec.errorCode === 'string' && /NOT_FOUND|DOES_NOT_EXIST/i.test(rec.errorCode)) return true;
  }
  const msg = errorMessage(err);
  return /\b404\b|NOT_FOUND|RESOURCE_DOES_NOT_EXIST|does not exist/i.test(msg);
}

export async function cleanupStagedPrFilesObo(opts: {
  catalog: string;
  stagingUserHash: string;
  stagingId: string;
  relPaths: readonly string[];
  apiCall: ApiCall;
  bestEffort?: boolean;
}): Promise<void> {
  const dirsToRemove = new Set<string>();
  const prefix = `/Volumes/${opts.catalog}/cap_evals/upload_inbox/_pr_staging/${opts.stagingUserHash}/${opts.stagingId}`;
  dirsToRemove.add(prefix);

  for (const relPath of opts.relPaths) {
    const volPath = prStagingVolumePath(opts.catalog, opts.stagingUserHash, opts.stagingId, relPath);
    const parts = relPath.split('/');
    for (let i = parts.length - 1; i >= 1; i -= 1) {
      dirsToRemove.add(`${prefix}/${parts.slice(0, i).join('/')}`);
    }
    try {
      await opts.apiCall('DELETE', `/api/2.0/fs/files${volPath}`);
    } catch (e) {
      if (isVolumeNotFoundError(e) || opts.bestEffort) continue;
      throw e;
    }
  }

  // Delete deepest subdirectories first, then the stagingId folder itself.
  const sortedDirs = [...dirsToRemove].sort((a, b) => b.length - a.length);
  for (const dirPath of sortedDirs) {
    try {
      await opts.apiCall('DELETE', `/api/2.0/fs/directories${dirPath}`);
    } catch (e) {
      if (isVolumeNotFoundError(e) || opts.bestEffort) continue;
      throw e;
    }
  }
}

function validateWorkspaceGitFolderPath(raw: unknown): string {
  const p = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  const allowedPrefix = p.startsWith('/Workspace/Users/') || p.startsWith('/Workspace/Repos/');
  if (!p || !allowedPrefix || p.includes('..') || p.includes('\\') || hasControlChar(p)) {
    throw new PrStagingRefused(
      'folderPath must be an absolute Databricks Workspace Git Folder path under /Workspace/Users/... or /Workspace/Repos/... without traversal (/Workspace/Shared/ is refused).'
    );
  }
  const rest = p.replace(/^\/Workspace\/(?:Users|Repos)\//, '');
  if (!rest || rest.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
    throw new PrStagingRefused(
      'folderPath must point to a folder inside /Workspace/Users/<owner>/... or /Workspace/Repos/<owner>/...'
    );
  }
  return p;
}

export function registerPrStagingRoutes(
  app: Application,
  asUser: AsUser,
  env: KitEnv & { warehouse: string },
  deps: PrStagingRoutesDeps = {}
): void {
  const store = deps.store ?? new StagedPrStore();
  const apiCall: ApiCall = deps.apiCall ?? databricksRequest;
  const rawSql: SqlRunner =
    deps.oboRunSql ?? ((statement, params = {}) => runSqlStatement(env.warehouse, statement, params, apiCall));
  const readDenylistObo: ReadDenylistObo =
    deps.readDenylistObo ?? createDefaultReadDenylistObo(asUser, { requestRaw: deps.requestRawVolume });
  const putFile: PutVolumeFileFn = deps.putVolumeFile ?? putVolumeFileAsUser;
  const denylistPath = `/Volumes/${env.catalog}/${STUDY_CONFIG_VOLUME_SUBPATH}`;

  const oboSqlFor =
    (req: Request): SqlRunner =>
    (statement, params = {}) =>
      asUser(req, () => rawSql(statement, params));

  const send = async (res: Response, statusOnOk: number, fn: () => Promise<unknown>): Promise<void> => {
    try {
      res.status(statusOnOk).json(await fn());
    } catch (e) {
      if (e instanceof PrStagingRefused || e instanceof StudyRefused || e instanceof ActionRefused) {
        res.status(e.status).json({ error: errorMessage(e), nextAction: e.nextAction });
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
        nextAction: 'Verify upload_inbox volume permissions and retry.',
      });
    }
  };

  app.get('/api/cc/studies/pr-staging', (req, res) =>
    send(res, 200, async () => {
      const oboSql = oboSqlFor(req);
      const user = await resolveCurrentUserObo(oboSql);
      await verifyApproverObo(oboSql, env.workspaceId, env.target);
      return { staged: store.listForUser(user) };
    })
  );

  app.get('/api/cc/studies/pr-staging/:stagingId', (req, res) =>
    send(res, 200, async () => {
      const oboSql = oboSqlFor(req);
      const user = await resolveCurrentUserObo(oboSql);
      await verifyApproverObo(oboSql, env.workspaceId, env.target);
      const found = store.getForUser(req.params.stagingId, user);
      if (!found.ok) throw new PrStagingRefused(found.error, found.status);
      return { staged: toSummary(found.record) };
    })
  );

  app.delete('/api/cc/studies/pr-staging/:stagingId', (req, res) =>
    send(res, 200, async () => {
      if (req.header('x-requested-with') !== 'fetch') {
        throw new PrStagingRefused(
          'Missing or invalid CSRF header (requires X-Requested-With: fetch).',
          403,
          'Retry this action directly from the Command Center UI.'
        );
      }
      const oboSql = oboSqlFor(req);
      const user = await resolveCurrentUserObo(oboSql);
      await verifyApproverObo(oboSql, env.workspaceId, env.target);
      const found = store.getForUser(req.params.stagingId, user);
      if (!found.ok) throw new PrStagingRefused(found.error, found.status);
      await asUser(req, () =>
        cleanupStagedPrFilesObo({
          catalog: found.record.catalog,
          stagingUserHash: found.record.stagingUserHash,
          stagingId: found.record.stagingId,
          relPaths: found.record.files.map((f) => f.relPath),
          apiCall,
        })
      );
      store.deleteForUser(req.params.stagingId, user);
      return { deleted: true, stagingId: found.record.stagingId };
    })
  );

  app.post('/api/cc/studies/pr-staging', (req, res) =>
    send(res, 201, async () => {
      if (!PLAIN_CATALOG_RE.test(env.catalog) || !env.warehouse) {
        throw new PrStagingRefused('Study PR staging is not configured (missing catalog or warehouse).', 503);
      }
      checkCsrfAndJson(req);
      const oboSql = oboSqlFor(req);
      const user = await resolveCurrentUserObo(oboSql);
      await verifyApproverObo(oboSql, env.workspaceId, env.target);

      const body = isPlainObject(req.body) ? req.body : null;
      if (!body) throw new PrStagingRefused('Request body must be a JSON object.', 400);

      const denylist = await readDenylistObo(req, denylistPath);
      const mode = body.mode;
      let extracted: ExtractedPrBundle;

      if (mode === 'zip') {
        const b64 = typeof body.zipBase64 === 'string' ? body.zipBase64.trim() : '';
        if (!b64) throw new PrStagingRefused('zipBase64 is required for zip mode.', 400);
        if (b64.length > Math.ceil((MAX_PR_ZIP_BYTES * 4) / 3) + 64) {
          throw new PrStagingRefused(`PR bundle ZIP exceeds ${MAX_PR_ZIP_BYTES} byte limit.`, 400);
        }
        const bytes = Buffer.from(b64, 'base64');
        extracted = extractAndValidatePrZip(bytes, denylist);
      } else if (mode === 'git_folder') {
        const folderPath = validateWorkspaceGitFolderPath(body.folderPath);
        const relFiles = Array.isArray(body.files)
          ? body.files.filter((x): x is string => typeof x === 'string')
          : [...REQUIRED_PR_BUNDLE_FILES];
        if (relFiles.length === 0 || relFiles.length > MAX_PR_FILES) {
          throw new PrStagingRefused(`git_folder mode requires 1..${MAX_PR_FILES} relative file paths.`, 400);
        }
        const entries: Array<{ relPath: string; content: Buffer }> = [];
        let runningBytes = 0;
        for (const rel of relFiles) {
          const safeRel = validatePrRelPath(rel);
          const raw = await asUser(req, () =>
            apiCall('GET', '/api/2.0/workspace/export', { path: `${folderPath}/${safeRel}`, format: 'SOURCE' })
          );
          const b64 = isPlainObject(raw) && typeof raw.content === 'string' ? raw.content : null;
          if (b64 === null) {
            throw new PrStagingRefused(`Workspace export returned no content for ${folderPath}/${safeRel}.`, 400);
          }
          if (b64.length > Math.ceil((MAX_PR_FILE_BYTES * 4) / 3) + 64) {
            throw new PrStagingRefused(`Exported file ${safeRel} exceeds ${MAX_PR_FILE_BYTES} byte limit.`, 400);
          }
          const decoded = Buffer.from(b64, 'base64');
          if (decoded.byteLength > MAX_PR_FILE_BYTES) {
            throw new PrStagingRefused(`Exported file ${safeRel} exceeds ${MAX_PR_FILE_BYTES} byte limit.`, 400);
          }
          runningBytes += decoded.byteLength;
          if (runningBytes > MAX_PR_TOTAL_BYTES) {
            throw new PrStagingRefused(
              `PR bundle total size exceeds ${MAX_PR_TOTAL_BYTES} byte limit while reading ${safeRel}.`,
              400
            );
          }
          entries.push({ relPath: safeRel, content: decoded });
        }
        extracted = validateExtractedFiles(entries, denylist);
      } else if (mode === 'files') {
        const rawFiles = body.files;
        if (!Array.isArray(rawFiles)) {
          throw new PrStagingRefused('files must be an array of { relPath, content } entries.', 400);
        }
        if (rawFiles.length === 0 || rawFiles.length > MAX_PR_FILES) {
          throw new PrStagingRefused(`files mode requires 1..${MAX_PR_FILES} entries.`, 400);
        }
        const entries: Array<{ relPath: string; content: Buffer }> = [];
        let runningBytes = 0;
        for (const item of rawFiles) {
          if (!isPlainObject(item) || typeof item.relPath !== 'string' || typeof item.content !== 'string') {
            throw new PrStagingRefused('Each files[] item must have string relPath and content.', 400);
          }
          const byteLen = Buffer.byteLength(item.content, 'utf8');
          if (byteLen > MAX_PR_FILE_BYTES) {
            throw new PrStagingRefused(`File ${item.relPath} exceeds ${MAX_PR_FILE_BYTES} byte limit.`, 400);
          }
          runningBytes += byteLen;
          if (runningBytes > MAX_PR_TOTAL_BYTES) {
            throw new PrStagingRefused(
              `PR bundle total size exceeds ${MAX_PR_TOTAL_BYTES} byte limit while reading ${item.relPath}.`,
              400
            );
          }
          entries.push({ relPath: item.relPath, content: Buffer.from(item.content, 'utf8') });
        }
        extracted = validateExtractedFiles(entries, denylist);
      } else {
        throw new PrStagingRefused("mode must be 'zip', 'git_folder', or 'files'.", 400);
      }

      const userHash = stagingUserHashOf(user);
      const stagingId = generateStagingId();
      const volumePrefix = `/Volumes/${env.catalog}/cap_evals/upload_inbox/_pr_staging/${userHash}/${stagingId}`;
      const filesManifest: Record<string, string> = {};
      const fileSummaries: StagedPrFileEntry[] = [];

      const uploadedRelPaths: string[] = [];
      try {
        await asUser(req, async () => {
          const authenticate = (headers: Headers) => getExecutionContext().client.config.authenticate(headers);
          for (const f of extracted.files) {
            const volumePath = prStagingVolumePath(env.catalog, userHash, stagingId, f.relPath);
            await putFile({
              workspaceUrl: env.workspaceUrl ?? '',
              volumePath,
              catalog: env.catalog,
              body: f.content,
              authenticate,
              orgId: env.workspaceId,
            });
            uploadedRelPaths.push(f.relPath);
            filesManifest[f.relPath] = f.sha256;
            fileSummaries.push({ relPath: f.relPath, bytes: f.content.byteLength, sha256: f.sha256 });
          }
        });
      } catch (uploadErr) {
        if (uploadedRelPaths.length > 0) {
          await asUser(req, () =>
            cleanupStagedPrFilesObo({
              catalog: env.catalog,
              stagingUserHash: userHash,
              stagingId,
              relPaths: uploadedRelPaths,
              apiCall,
              bestEffort: true,
            })
          ).catch(() => undefined);
        }
        throw uploadErr;
      }

      const saved = store.save({
        stagingId,
        userId: user,
        stagingUserHash: userHash,
        catalog: env.catalog,
        meta: extracted.meta,
        files: fileSummaries,
        filesManifest,
        totalBytes: extracted.totalBytes,
        volumePrefix,
      });

      return { staged: toSummary(saved) };
    })
  );
}
