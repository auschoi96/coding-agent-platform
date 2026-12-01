// Server-side OBO upload staging, .zip/folder normalization, binary/UTF-8/frontmatter validation,
// previous-version unified diff builder, and caller-bound StagedSkillStore for Family C Skills Overlay.
//
// Security & UC grant invariants:
// - `local.approvers_group` intentionally holds `WRITE_VOLUME` ONLY (NEVER `READ_VOLUME`) on
//   `cap_evals.benchmark_sessions`, whereas `cap-eval` (`cap-draft-change`) holds `READ_VOLUME` + `WRITE_VOLUME`.
// - Every uploaded skill file is written as the signed-in user (OBO `putVolumeFileAsUser`, `overwrite=false`,
//   `files.files` OBO scope) to `/Volumes/<catalog>/cap_evals/benchmark_sessions/_skills_staging/<userHash>/<stagingId>/<relPath>`.
// - The validated bundle + SHA-256 manifest is cached in `StagedSkillStore` strictly bound to OBO `SELECT current_user()`.
// - Neither the UI nor the assistant can pass raw LLM-authored markdown to `propose_draft_skill_version`; drafts build
//   `skills/<name>/v<N>/<name>/...` strictly from staged files and verify SHA-256 hashes end-to-end in `cap-draft-change`.

import { randomBytes } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { getExecutionContext } from '@databricks/appkit';
import type { Application, Request, Response } from 'express';
import type { PreviousSkillVersionDiff } from '../shared/assistant-types';
import { putVolumeFileAsUser } from './benchmarks';
import {
  ENV_NAME_RE,
  InputEditError,
  MAX_SKILL_EXTRA_FILES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_TOTAL_BYTES,
  SHA256_RE,
  SKILL_ID_RE,
  SKILL_VERSION_MAX,
  SKILL_VERSION_MIN,
  STAGING_ID_RE,
  STAGING_USER_HASH_RE,
  decodeStrictUtf8SkillBytes,
  extractInstalledSkillNames,
  readInstalledInputsObo,
  sha256Hex,
  validateSkillExtraRelPath,
  validateSkillMarkdownBytes,
  type StagedSkillFileEntry,
} from './input-edits';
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

export const STAGED_SKILL_TTL_MS = 30 * 60 * 1000;
export const MAX_STAGED_SKILLS_PER_USER = 8;
export const MAX_ZIP_ARCHIVE_BYTES = 3 * 1024 * 1024;
export const MAX_STAGE_JSON_BODY = '4mb';

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export class SkillStagingRefused extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly nextAction = 'Fix the uploaded skill files and retry.'
  ) {
    super(message);
    this.name = 'SkillStagingRefused';
  }
}

export interface StagedSkillSummary {
  stagingId: string;
  skillName: string;
  description: string;
  latestExistingVersion: number | null;
  suggestedVersion: number;
  hasPreviousVersionDiff: boolean;
  files: Array<{ relPath: string; bytes: number; sha256: string }>;
  totalBytes: number;
  stagedAt: string;
  expiresAt: string;
}

export interface StagedSkillRecord {
  stagingId: string;
  userId: string;
  stagingUserHash: string;
  catalog: string;
  target: string;
  skillName: string;
  description: string;
  latestExistingVersion: number | null;
  suggestedVersion: number;
  previousVersionDiff: PreviousSkillVersionDiff | null;
  files: StagedSkillFileEntry[];
  filesManifest: Record<string, string>;
  totalBytes: number;
  volumePrefix: string;
  stagedAt: string;
  expiresAt: string;
}

export type GetStagedSkillResult =
  | { ok: true; record: StagedSkillRecord }
  | { ok: false; status: 400 | 403 | 404; error: string };

export function normalizeStagingUserId(userId: string): string {
  return userId.trim().toLowerCase();
}

export function stagingUserHashOf(userId: string): string {
  const norm = normalizeStagingUserId(userId);
  if (!norm) {
    throw new SkillStagingRefused('signed-in user identity is required for skill staging', 401);
  }
  return sha256Hex(norm).slice(0, 16);
}

export function generateStagingId(): string {
  return `stg-${randomBytes(12).toString('hex')}`;
}

export function skillStagingVolumePath(
  catalog: string,
  stagingUserHash: string,
  stagingId: string,
  relPath: string
): string {
  if (!PLAIN_CATALOG_RE.test(catalog)) {
    throw new SkillStagingRefused(`invalid catalog ${JSON.stringify(catalog)}`, 400);
  }
  if (!STAGING_USER_HASH_RE.test(stagingUserHash)) {
    throw new SkillStagingRefused(`invalid staging_user_hash ${JSON.stringify(stagingUserHash)}`, 400);
  }
  if (!STAGING_ID_RE.test(stagingId)) {
    throw new SkillStagingRefused(`invalid staging_id ${JSON.stringify(stagingId)}`, 400);
  }
  const checkedRel = relPath === 'SKILL.md' ? 'SKILL.md' : validateSkillExtraRelPath(relPath, 'staging');
  return `/Volumes/${catalog}/cap_evals/benchmark_sessions/_skills_staging/${stagingUserHash}/${stagingId}/${checkedRel}`;
}

export interface StagedSkillStoreOptions {
  ttlMs?: number;
  maxPerUser?: number;
  now?: () => number;
}

export interface PendingSkillRunCleanup {
  runId: string;
  stagingId: string;
  userId: string;
  stagingUserHash: string;
  catalog: string;
  files: StagedSkillFileEntry[];
}

export class StagedSkillStore {
  private readonly ttlMs: number;
  private readonly maxPerUser: number;
  private readonly now: () => number;
  private readonly records = new Map<string, StagedSkillRecord>();
  private readonly runCleanups = new Map<string, PendingSkillRunCleanup>();

  constructor(options: StagedSkillStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? STAGED_SKILL_TTL_MS;
    this.maxPerUser = options.maxPerUser ?? MAX_STAGED_SKILLS_PER_USER;
    this.now = options.now ?? (() => Date.now());
  }

  save(input: Omit<StagedSkillRecord, 'userId' | 'stagedAt' | 'expiresAt'> & { userId: string }): StagedSkillRecord {
    this.pruneExpired();
    const normUser = normalizeStagingUserId(input.userId);
    if (!normUser) {
      throw new SkillStagingRefused('signed-in user identity is required to store staged skill', 401);
    }

    const userEntries = [...this.records.values()]
      .filter((r) => r.userId === normUser)
      .sort((a, b) => Date.parse(a.stagedAt) - Date.parse(b.stagedAt));
    while (userEntries.length >= this.maxPerUser) {
      const oldest = userEntries.shift();
      if (oldest) {
        this.records.delete(oldest.stagingId);
      }
    }

    const nowMs = this.now();
    const record: StagedSkillRecord = {
      ...input,
      userId: normUser,
      stagedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + this.ttlMs).toISOString(),
    };
    this.records.set(record.stagingId, record);
    return record;
  }

  getForUser(stagingId: string, callerUserId: string): GetStagedSkillResult {
    this.pruneExpired();
    if (typeof stagingId !== 'string' || !STAGING_ID_RE.test(stagingId.trim())) {
      return { ok: false, status: 400, error: `Invalid stagingId ${JSON.stringify(stagingId)}` };
    }
    const normCaller = normalizeStagingUserId(callerUserId);
    if (!normCaller) {
      return { ok: false, status: 403, error: 'Signed-in user identity is unavailable' };
    }
    const rec = this.records.get(stagingId.trim());
    if (!rec) {
      return {
        ok: false,
        status: 404,
        error: 'Staged skill bundle not found or expired — upload the skill folder or .zip again',
      };
    }
    if (rec.userId !== normCaller) {
      return {
        ok: false,
        status: 403,
        error: 'Staged skill bundle belongs to a different signed-in user',
      };
    }
    return { ok: true, record: rec };
  }

  listForUser(callerUserId: string): StagedSkillSummary[] {
    this.pruneExpired();
    const normCaller = normalizeStagingUserId(callerUserId);
    if (!normCaller) return [];
    return [...this.records.values()]
      .filter((r) => r.userId === normCaller)
      .sort((a, b) => Date.parse(b.stagedAt) - Date.parse(a.stagedAt))
      .map(toStagedSkillSummary);
  }

  deleteForUser(stagingId: string, callerUserId: string): boolean {
    const normCaller = normalizeStagingUserId(callerUserId);
    if (!normCaller) return false;
    const rec = this.records.get(stagingId.trim());
    if (!rec || rec.userId !== normCaller) return false;
    return this.records.delete(rec.stagingId);
  }

  drainExpiredForUser(callerUserId: string): StagedSkillRecord[] {
    const normCaller = normalizeStagingUserId(callerUserId);
    const nowMs = this.now();
    const expiredForUser: StagedSkillRecord[] = [];
    for (const [id, rec] of this.records.entries()) {
      if (nowMs > Date.parse(rec.expiresAt)) {
        if (normCaller && rec.userId === normCaller) {
          expiredForUser.push(rec);
        }
        this.records.delete(id);
      }
    }
    return expiredForUser;
  }

  registerRunCleanup(entry: PendingSkillRunCleanup): void {
    this.runCleanups.set(entry.runId, {
      ...entry,
      userId: normalizeStagingUserId(entry.userId),
    });
  }

  takeRunCleanup(runId: string, callerUserId: string): PendingSkillRunCleanup | null {
    const entry = this.runCleanups.get(runId);
    if (!entry) return null;
    const normCaller = normalizeStagingUserId(callerUserId);
    if (!normCaller || entry.userId !== normCaller) return null;
    this.runCleanups.delete(runId);
    return entry;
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

export function toStagedSkillSummary(rec: StagedSkillRecord): StagedSkillSummary {
  return {
    stagingId: rec.stagingId,
    skillName: rec.skillName,
    description: rec.description,
    latestExistingVersion: rec.latestExistingVersion,
    suggestedVersion: rec.suggestedVersion,
    hasPreviousVersionDiff: rec.previousVersionDiff !== null,
    files: rec.files.map((f) => ({ relPath: f.relPath, bytes: f.bytes, sha256: f.sha256 })),
    totalBytes: rec.totalBytes,
    stagedAt: rec.stagedAt,
    expiresAt: rec.expiresAt,
  };
}

// ---- Pure .zip central-directory parser & folder normalizer ----

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CEN_SIG = 0x02014b50;
const ZIP_LOC_SIG = 0x04034b50;

export function extractZipEntries(zipBytes: Buffer): Array<{ path: string; bytes: Buffer }> {
  if (zipBytes.byteLength === 0) {
    throw new SkillStagingRefused('uploaded .zip archive is empty', 400);
  }
  if (zipBytes.byteLength > MAX_ZIP_ARCHIVE_BYTES) {
    throw new SkillStagingRefused(
      `uploaded .zip archive (${zipBytes.byteLength} bytes) exceeds maximum allowed size of ${MAX_ZIP_ARCHIVE_BYTES} bytes`,
      400
    );
  }
  if (zipBytes.byteLength < 22) {
    throw new SkillStagingRefused('invalid .zip archive: truncated header', 400);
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
    throw new SkillStagingRefused('invalid .zip archive: End of Central Directory record not found', 400);
  }

  const diskNum = zipBytes.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = zipBytes.readUInt16LE(eocdOffset + 6);
  const totalEntries = zipBytes.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16);

  if (diskNum !== 0 || cdStartDisk !== 0 || totalEntries === 0xffff || cdOffset === 0xffffffff) {
    throw new SkillStagingRefused('multi-disk or Zip64 archives are not supported for skill overlays', 400);
  }
  if (totalEntries > 64) {
    throw new SkillStagingRefused(`.zip archive contains ${totalEntries} entries; maximum allowed is 64`, 400);
  }
  if (cdOffset + cdSize > eocdOffset) {
    throw new SkillStagingRefused('invalid .zip archive: corrupt central directory bounds', 400);
  }

  const out: Array<{ path: string; bytes: Buffer }> = [];
  let cursor = cdOffset;
  let totalUncompressed = 0;
  let totalInflated = 0;

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > eocdOffset || zipBytes.readUInt32LE(cursor) !== ZIP_CEN_SIG) {
      throw new SkillStagingRefused('invalid .zip archive: corrupt central directory entry', 400);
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
      throw new SkillStagingRefused('encrypted .zip entries are forbidden in skill overlays', 400);
    }

    const nameEnd = cursor + 46 + nameLen;
    const entryEnd = nameEnd + extraLen + commentLen;
    if (entryEnd > eocdOffset) {
      throw new SkillStagingRefused('invalid .zip archive: truncated entry metadata', 400);
    }
    const entryName = zipBytes.subarray(cursor + 46, nameEnd).toString('utf8');
    cursor = entryEnd;

    const unixFileType = (externalAttr >>> 16) & 0xf000;
    if (unixFileType === 0xa000) {
      throw new SkillStagingRefused(
        `symbolic link entry ${JSON.stringify(entryName)} is forbidden in skill overlays`,
        400
      );
    }

    // Skip directory entries
    if (entryName.endsWith('/') || unixFileType === 0x4000) {
      continue;
    }

    if (isIgnoredOsNoisePath(entryName)) {
      continue;
    }

    if (uncompSize > MAX_SKILL_FILE_BYTES) {
      throw new SkillStagingRefused(
        `invalid ${entryName}: file size (${uncompSize} bytes) exceeds maximum allowed size of ${MAX_SKILL_FILE_BYTES} bytes`,
        400
      );
    }
    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_SKILL_TOTAL_BYTES) {
      throw new SkillStagingRefused(
        `skill overlay total size (${totalUncompressed} bytes) exceeds maximum allowed size of ${MAX_SKILL_TOTAL_BYTES} bytes`,
        400
      );
    }

    if (localHeaderOffset + 30 > zipBytes.byteLength || zipBytes.readUInt32LE(localHeaderOffset) !== ZIP_LOC_SIG) {
      throw new SkillStagingRefused(`invalid .zip archive: corrupt local header for ${JSON.stringify(entryName)}`, 400);
    }
    const locNameLen = zipBytes.readUInt16LE(localHeaderOffset + 26);
    const locExtraLen = zipBytes.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + locNameLen + locExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBytes.byteLength) {
      throw new SkillStagingRefused(`invalid .zip archive: truncated file data for ${JSON.stringify(entryName)}`, 400);
    }
    const compData = zipBytes.subarray(dataStart, dataEnd);

    let fileBytes: Buffer;
    if (method === 0) {
      fileBytes = Buffer.from(compData);
    } else if (method === 8) {
      try {
        fileBytes = inflateRawSync(compData, { maxOutputLength: MAX_SKILL_FILE_BYTES + 1 });
      } catch (e) {
        throw new SkillStagingRefused(
          `invalid ${entryName}: deflate decompression failed or exceeded ${MAX_SKILL_FILE_BYTES} bytes (${errorMessage(e)})`,
          400
        );
      }
      if (fileBytes.byteLength > MAX_SKILL_FILE_BYTES) {
        throw new SkillStagingRefused(
          `invalid ${entryName}: inflated size (${fileBytes.byteLength} bytes) exceeds maximum allowed size of ${MAX_SKILL_FILE_BYTES} bytes`,
          400
        );
      }
    } else {
      throw new SkillStagingRefused(
        `unsupported .zip compression method ${method} for ${JSON.stringify(entryName)} (use store or deflate)`,
        400
      );
    }

    totalInflated += fileBytes.byteLength;
    if (totalInflated > MAX_SKILL_TOTAL_BYTES) {
      throw new SkillStagingRefused(
        `skill overlay total inflated size (${totalInflated} bytes) exceeds maximum allowed size of ${MAX_SKILL_TOTAL_BYTES} bytes`,
        400
      );
    }
    if (fileBytes.byteLength !== uncompSize) {
      throw new SkillStagingRefused(
        `invalid .zip archive: uncompressed size mismatch for ${JSON.stringify(entryName)}`,
        400
      );
    }
    out.push({ path: entryName, bytes: fileBytes });
  }

  return out;
}

function isIgnoredOsNoisePath(rawPath: string): boolean {
  const parts = rawPath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length === 0) return true;
  if (parts[0] === '__MACOSX') return true;
  const leaf = parts[parts.length - 1];
  if (leaf === '.DS_Store' || leaf.startsWith('._')) return true;
  return false;
}

export interface NormalizedSkillUpload {
  skillName: string;
  description: string;
  files: StagedSkillFileEntry[];
  filesManifest: Record<string, string>;
  totalBytes: number;
}

export function normalizeSkillUploadFiles(
  rawInputs: ReadonlyArray<{ path: string; bytes: Buffer }>
): NormalizedSkillUpload {
  const cleanedInputs: Array<{ parts: string[]; bytes: Buffer }> = [];
  for (const item of rawInputs) {
    if (typeof item.path !== 'string' || !item.path.trim()) {
      throw new SkillStagingRefused('uploaded file path must be a non-empty string', 400);
    }
    if (item.path.includes('\0') || item.path.includes('\\') || item.path.startsWith('/')) {
      throw new SkillStagingRefused(`invalid uploaded file path ${JSON.stringify(item.path)}`, 400);
    }
    const rawSegs = item.path.split('/');
    if (rawSegs.some((s) => !s || s === '.' || s === '..')) {
      throw new SkillStagingRefused(`path traversal or empty segment in ${JSON.stringify(item.path)}`, 400);
    }
    if (isIgnoredOsNoisePath(item.path)) {
      continue;
    }
    cleanedInputs.push({ parts: rawSegs, bytes: item.bytes });
  }

  if (cleanedInputs.length === 0) {
    throw new SkillStagingRefused('no skill files found — include SKILL.md in your folder or .zip upload', 400);
  }

  // Strip a single common top-level directory wrapper if SKILL.md is inside `<folder>/SKILL.md`.
  let stripped = cleanedInputs;
  const hasRootSkillMd = stripped.some((f) => f.parts.length === 1 && f.parts[0] === 'SKILL.md');
  if (!hasRootSkillMd && stripped.every((f) => f.parts.length >= 2 && f.parts[0] === stripped[0].parts[0])) {
    stripped = stripped.map((f) => ({ parts: f.parts.slice(1), bytes: f.bytes }));
  }

  if (stripped.length > 1 + MAX_SKILL_EXTRA_FILES) {
    throw new SkillStagingRefused(
      `uploaded skill bundle has ${stripped.length} files; at most ${1 + MAX_SKILL_EXTRA_FILES} files are allowed`,
      400
    );
  }

  const byRel = new Map<string, Buffer>();
  const seenLower = new Set<string>();
  const seenDirs = new Set<string>();
  const seenFiles = new Set<string>();

  for (const item of stripped) {
    const rel = item.parts.join('/');
    let checkedRel: string;
    try {
      checkedRel = rel === 'SKILL.md' ? 'SKILL.md' : validateSkillExtraRelPath(rel, 'upload');
    } catch (e) {
      throw new SkillStagingRefused(errorMessage(e), 400);
    }
    const lower = checkedRel.toLowerCase();
    if (seenLower.has(lower)) {
      throw new SkillStagingRefused(`duplicate or case-colliding path ${JSON.stringify(checkedRel)}`, 400);
    }
    seenLower.add(lower);

    for (let d = 1; d < item.parts.length; d++) {
      const prefixDir = item.parts.slice(0, d).join('/');
      if (seenFiles.has(prefixDir)) {
        throw new SkillStagingRefused(
          `uploaded path ${JSON.stringify(checkedRel)} conflicts with file ${JSON.stringify(prefixDir)}`,
          400
        );
      }
      seenDirs.add(prefixDir);
    }
    if (seenDirs.has(checkedRel)) {
      throw new SkillStagingRefused(`uploaded file ${JSON.stringify(checkedRel)} conflicts with directory path`, 400);
    }
    seenFiles.add(checkedRel);
    byRel.set(checkedRel, item.bytes);
  }

  const skillMdBytes = byRel.get('SKILL.md');
  if (!skillMdBytes) {
    throw new SkillStagingRefused("uploaded skill bundle is missing required 'SKILL.md' at the skill root", 400);
  }

  let skillName: string;
  let description: string;
  let skillMdContent: string;
  try {
    const parsedMd = validateSkillMarkdownBytes(skillMdBytes);
    skillName = parsedMd.name;
    description = parsedMd.description;
    skillMdContent = parsedMd.content;
  } catch (e) {
    throw new SkillStagingRefused(errorMessage(e), 400);
  }

  const orderedRels = ['SKILL.md', ...[...byRel.keys()].filter((k) => k !== 'SKILL.md').sort()];
  const files: StagedSkillFileEntry[] = [];
  const filesManifest: Record<string, string> = {};
  let totalBytes = 0;

  for (const relPath of orderedRels) {
    const rawBuf = byRel.get(relPath)!;
    let content: string;
    if (relPath === 'SKILL.md') {
      content = skillMdContent;
    } else {
      try {
        content = decodeStrictUtf8SkillBytes(rawBuf, relPath);
      } catch (e) {
        throw new SkillStagingRefused(errorMessage(e), 400);
      }
    }
    totalBytes += rawBuf.byteLength;
    if (totalBytes > MAX_SKILL_TOTAL_BYTES) {
      throw new SkillStagingRefused(
        `skill overlay total size (${totalBytes} bytes) exceeds maximum allowed size of ${MAX_SKILL_TOTAL_BYTES} bytes`,
        400
      );
    }
    const sha = sha256Hex(rawBuf);
    files.push({
      relPath,
      bytes: rawBuf.byteLength,
      sha256: sha,
      content,
    });
    filesManifest[relPath] = sha;
  }

  return {
    skillName,
    description,
    files,
    filesManifest,
    totalBytes,
  };
}

// ---- Existing skill version discovery & unified diff computation ----

export function discoverExistingSkillVersions(opts: {
  skillName: string;
  installedPaths?: readonly string[] | null;
  releasePaths?: readonly string[] | null;
  codingAgentConfigDoc?: Record<string, unknown> | null;
}): { allVersions: number[]; appliedVersions: number[] } {
  const all = new Set<number>();
  const applied = new Set<number>();
  const pathRe = new RegExp(`^skills/${opts.skillName}/v([1-9][0-9]{0,2})/`);

  if (opts.installedPaths) {
    for (const p of opts.installedPaths) {
      const m = pathRe.exec(p);
      if (m) {
        const v = Number(m[1]);
        if (v >= SKILL_VERSION_MIN && v <= SKILL_VERSION_MAX) {
          all.add(v);
          applied.add(v);
        }
      }
    }
  }

  if (opts.releasePaths) {
    for (const p of opts.releasePaths) {
      const m = pathRe.exec(p);
      if (m) {
        const v = Number(m[1]);
        if (v >= SKILL_VERSION_MIN && v <= SKILL_VERSION_MAX) {
          all.add(v);
        }
      }
    }
  }

  if (opts.codingAgentConfigDoc) {
    try {
      const names = extractInstalledSkillNames(opts.codingAgentConfigDoc);
      for (const fqn of names) {
        const parts = fqn.split('.');
        if (parts.length !== 3) continue;
        const idMatch = SKILL_ID_RE.exec(parts[2]);
        if (idMatch && idMatch[1] === opts.skillName) {
          const v = Number(idMatch[2]);
          if (v >= SKILL_VERSION_MIN && v <= SKILL_VERSION_MAX) {
            all.add(v);
          }
        }
      }
    } catch {
      // Ignore malformed config list during discovery; strict validation catches it on draft.
    }
  }

  return {
    allVersions: [...all].sort((a, b) => a - b),
    appliedVersions: [...applied].sort((a, b) => a - b),
  };
}

function splitLinesKeepContent(text: string): string[] {
  if (!text) return [];
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
  return normalized.split('\n');
}

function diffSingleFileLines(oldLines: string[], newLines: string[], oldHeader: string, newHeader: string): string {
  const m = oldLines.length;
  const n = newLines.length;
  if (m === n && oldLines.every((line, i) => line === newLines[i])) {
    return '';
  }

  // Exact LCS DP (skill files are bounded <= 6144 bytes).
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = oldLines[i] === newLines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const ops: Array<{ kind: ' ' | '-' | '+'; text: string }> = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ kind: ' ', text: oldLines[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: '-', text: oldLines[i] });
      i += 1;
    } else {
      ops.push({ kind: '+', text: newLines[j] });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ kind: '-', text: oldLines[i] });
    i += 1;
  }
  while (j < n) {
    ops.push({ kind: '+', text: newLines[j] });
    j += 1;
  }

  const header = [`--- ${oldHeader}`, `+++ ${newHeader}`, `@@ -1,${m} +1,${n} @@`];
  for (const op of ops) {
    header.push(`${op.kind}${op.text}`);
  }
  return header.join('\n');
}

export function computeSkillVersionUnifiedDiff(
  oldFiles: Record<string, string>,
  newFiles: ReadonlyArray<{ relPath: string; content: string }>,
  skillName: string,
  oldVersion: number,
  newVersion: number
): string {
  const newMap = new Map<string, string>(newFiles.map((f) => [f.relPath, f.content]));
  const allRels = [...new Set([...Object.keys(oldFiles), ...newMap.keys()])].sort((a, b) => {
    if (a === 'SKILL.md') return -1;
    if (b === 'SKILL.md') return 1;
    return a.localeCompare(b);
  });

  const chunks: string[] = [];
  for (const rel of allRels) {
    const oldText = oldFiles[rel] ?? '';
    const newText = newMap.get(rel) ?? '';
    const oldHeader = Object.prototype.hasOwnProperty.call(oldFiles, rel)
      ? `skills/${skillName}/v${oldVersion}/${skillName}/${rel}`
      : '/dev/null';
    const newHeader = newMap.has(rel) ? `skills/${skillName}/v${newVersion}/${skillName}/${rel}` : '/dev/null';
    const fileDiff = diffSingleFileLines(
      splitLinesKeepContent(oldText),
      splitLinesKeepContent(newText),
      oldHeader,
      newHeader
    );
    if (fileDiff) {
      chunks.push(fileDiff);
    }
  }
  return chunks.join('\n\n');
}

async function readAppliedPreviousSkillFilesObo(opts: {
  catalog: string;
  target: string;
  installedDigest: string;
  skillName: string;
  baseVersion: number;
  installedPaths: readonly string[];
  runSql: SqlRunner;
}): Promise<Record<string, string>> {
  if (!PLAIN_CATALOG_RE.test(opts.catalog) || !ENV_NAME_RE.test(opts.target) || !SHA256_RE.test(opts.installedDigest)) {
    return {};
  }
  const innerPrefix = `skills/${opts.skillName}/v${opts.baseVersion}/${opts.skillName}/`;
  const matching = opts.installedPaths.filter((p) => p.startsWith(innerPrefix));
  const out: Record<string, string> = {};
  for (const fullRel of matching) {
    const innerRel = fullRel.slice(innerPrefix.length);
    if (!innerRel) continue;
    try {
      if (innerRel !== 'SKILL.md') {
        validateSkillExtraRelPath(innerRel, 'previous_version');
      }
      const volPath = `/Volumes/${opts.catalog}/cap_ops/inputs/${opts.target}/${opts.installedDigest}/${fullRel}`;
      const rows = await opts.runSql(
        `SELECT value FROM read_files('${volPath}', format => 'text', wholeText => true) LIMIT 1`
      );
      const raw = rows[0]?.[0];
      if (typeof raw === 'string') {
        out[innerRel] = raw;
      }
    } catch {
      // Degrade gracefully if an older file cannot be read.
    }
  }
  return out;
}

// ---- OBO Staged File Cleanup & TTL Orphan Sweep ----

export async function cleanupStagedSkillFilesObo(opts: {
  catalog: string;
  stagingUserHash: string;
  stagingId: string;
  files: ReadonlyArray<{ relPath: string }>;
  apiCall: ApiCall;
  log?: (msg: string) => void;
}): Promise<{ deleted: number; failed: number }> {
  let deleted = 0;
  let failed = 0;
  for (const file of opts.files) {
    try {
      const volPath = skillStagingVolumePath(opts.catalog, opts.stagingUserHash, opts.stagingId, file.relPath);
      await opts.apiCall('DELETE', `/api/2.0/fs/files${volPath}`);
      deleted += 1;
    } catch (e) {
      failed += 1;
      const msg = `[skills-staging] best-effort cleanup failed for ${opts.stagingId}/${file.relPath}: ${errorMessage(e)}`;
      (opts.log ?? console.warn)(msg);
    }
  }
  return { deleted, failed };
}

export async function sweepOrphanedStagedSkillsObo(opts: {
  catalog: string;
  userId: string;
  stagingUserHash: string;
  stagedSkillStore: StagedSkillStore;
  apiCall: ApiCall;
  ttlMs?: number;
  nowMs?: number;
  log?: (msg: string) => void;
}): Promise<{ expiredRecordsCleaned: number; orphanPrefixesCleaned: number }> {
  const ttlMs = opts.ttlMs ?? STAGED_SKILL_TTL_MS;
  const nowMs = opts.nowMs ?? Date.now();
  let expiredRecordsCleaned = 0;
  let orphanPrefixesCleaned = 0;

  // 1. Clean up expired in-memory staged records for this user (works even with WRITE_VOLUME-only).
  const expired = opts.stagedSkillStore.drainExpiredForUser(opts.userId);
  for (const rec of expired) {
    await cleanupStagedSkillFilesObo({
      catalog: rec.catalog,
      stagingUserHash: rec.stagingUserHash,
      stagingId: rec.stagingId,
      files: rec.files,
      apiCall: opts.apiCall,
      log: opts.log,
    });
    expiredRecordsCleaned += 1;
  }

  // 2. Best-effort directory listing sweep for stale _skills_staging/<hash>/<oldId>/ prefixes older than TTL
  //    (succeeds when caller has READ_VOLUME; silently skipped on 403/404 for WRITE_VOLUME-only approvers).
  const userPrefix = `/Volumes/${opts.catalog}/cap_evals/benchmark_sessions/_skills_staging/${opts.stagingUserHash}`;
  try {
    const listed = (await opts.apiCall('GET', `/api/2.0/fs/directories${userPrefix}`)) as {
      contents?: Array<{ path?: string; name?: string; is_directory?: boolean; last_modified?: number }>;
    };
    const entries = Array.isArray(listed?.contents) ? listed.contents : [];
    for (const entry of entries) {
      const dirName = typeof entry.name === 'string' ? entry.name : '';
      if (!entry.is_directory || !STAGING_ID_RE.test(dirName)) continue;
      const dirPath = typeof entry.path === 'string' && entry.path ? entry.path : `${userPrefix}/${dirName}`;
      try {
        const sub = (await opts.apiCall('GET', `/api/2.0/fs/directories${dirPath}`)) as {
          contents?: Array<{ path?: string; name?: string; is_directory?: boolean; last_modified?: number }>;
        };
        const subFiles = Array.isArray(sub?.contents) ? sub.contents : [];
        const staleFiles = subFiles.filter(
          (f) => !f.is_directory && typeof f.last_modified === 'number' && nowMs - f.last_modified > ttlMs
        );
        if (staleFiles.length === 0) continue;
        for (const f of staleFiles) {
          const fPath = typeof f.path === 'string' && f.path ? f.path : `${dirPath}/${f.name ?? ''}`;
          try {
            await opts.apiCall('DELETE', `/api/2.0/fs/files${fPath}`);
          } catch (e) {
            (opts.log ?? console.warn)(`[skills-staging] orphan file delete failed for ${fPath}: ${errorMessage(e)}`);
          }
        }
        orphanPrefixesCleaned += 1;
      } catch (e) {
        (opts.log ?? console.warn)(`[skills-staging] orphan subdir sweep skipped for ${dirPath}: ${errorMessage(e)}`);
      }
    }
  } catch {
    // Expected for WRITE_VOLUME-only approvers or when _skills_staging/<hash> does not exist yet.
  }

  return { expiredRecordsCleaned, orphanPrefixesCleaned };
}

// ---- Express Routes (`POST /api/cc/skills/stage` & `GET /api/cc/skills/staged`) ----

export interface SkillStagingRouteDeps {
  stagedSkillStore: StagedSkillStore;
  apiCall?: ApiCall;
  runSql?: SqlRunner;
  putVolumeFile?: typeof putVolumeFileAsUser;
  getAuthenticate?: () => (headers: Headers) => Promise<void> | void;
  releasePaths?: readonly string[];
}

function decodeBase64Strict(raw: unknown, label: string, maxBytes: number): Buffer {
  if (typeof raw !== 'string') {
    throw new SkillStagingRefused(`${label} must be a base64 string`, 400);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return Buffer.alloc(0);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) {
    throw new SkillStagingRefused(`${label} is not valid base64`, 400);
  }
  const buf = Buffer.from(trimmed, 'base64');
  if (buf.byteLength > maxBytes) {
    throw new SkillStagingRefused(
      `${label} (${buf.byteLength} bytes) exceeds maximum allowed size of ${maxBytes} bytes`,
      400
    );
  }
  return buf;
}

export function parseStageRequestPayload(body: Json): Array<{ path: string; bytes: Buffer }> {
  const format = typeof body.format === 'string' ? body.format.trim() : '';
  if (format === 'zip') {
    const zipBytes = decodeBase64Strict(body.zipBase64, 'zipBase64', MAX_ZIP_ARCHIVE_BYTES);
    return extractZipEntries(zipBytes);
  }
  if (format === 'files') {
    if (!Array.isArray(body.files) || body.files.length === 0) {
      throw new SkillStagingRefused('files must be a non-empty list of { path, contentBase64 } objects', 400);
    }
    if (body.files.length > 64) {
      throw new SkillStagingRefused(`files has ${body.files.length} items; maximum allowed is 64`, 400);
    }
    const out: Array<{ path: string; bytes: Buffer }> = [];
    for (let i = 0; i < body.files.length; i++) {
      const entry: unknown = body.files[i];
      if (!isObj(entry) || typeof entry.path !== 'string') {
        throw new SkillStagingRefused(`files[${i}] must be an object with string 'path' and 'contentBase64'`, 400);
      }
      const bytes = decodeBase64Strict(entry.contentBase64, `files[${i}].contentBase64`, MAX_SKILL_FILE_BYTES + 1024);
      out.push({ path: entry.path, bytes });
    }
    return out;
  }
  throw new SkillStagingRefused(
    `unsupported upload format ${JSON.stringify(format || '(empty)')}: expected 'files' or 'zip'`,
    400
  );
}

export function registerSkillStagingRoutes(
  app: Application,
  asUser: AsUser,
  env: KitEnv & { warehouse: string },
  deps: SkillStagingRouteDeps
): void {
  const apiCallImpl: ApiCall = deps.apiCall ?? databricksRequest;
  const runSqlImpl: SqlRunner =
    deps.runSql ?? ((statement, params = {}) => runSqlStatement(env.warehouse, statement, params, apiCallImpl));
  const putFileImpl = deps.putVolumeFile ?? putVolumeFileAsUser;
  const getAuth =
    deps.getAuthenticate ??
    (() => {
      const cfg = getExecutionContext().client.config;
      return (headers: Headers) => cfg.authenticate(headers);
    });

  const readCurrentUserObo = async (): Promise<string> => {
    let rows: string[][];
    try {
      rows = await runSqlImpl('SELECT current_user()');
    } catch (e) {
      if (classifyDatabricksError(e) === 'permission_denied') {
        throw new SkillStagingRefused(
          errorMessage(e),
          403,
          nextActionForPermission(e, { catalog: env.catalog, kitFolder: env.kitFolder })
        );
      }
      throw e;
    }
    const me = String(rows[0]?.[0] ?? '').trim();
    if (!me) {
      throw new SkillStagingRefused(
        "your user identity couldn't be read: sign in again",
        403,
        'Sign out and sign back into Databricks, then reload the page.'
      );
    }
    return me;
  };

  const send = async (res: Response, okStatus: number, fn: () => Promise<unknown>): Promise<void> => {
    try {
      res.status(okStatus).json(await fn());
    } catch (e) {
      if (e instanceof SkillStagingRefused || e instanceof InputEditError) {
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
      const status =
        typeof (e as { status?: unknown })?.status === 'number' &&
        (e as { status: number }).status >= 400 &&
        (e as { status: number }).status < 600
          ? (e as { status: number }).status
          : 502;
      res.status(status).json({ error: errorMessage(e) });
    }
  };

  app.post('/api/cc/skills/stage', (req: Request, res: Response) =>
    send(res, 201, async () => {
      if (!PLAIN_CATALOG_RE.test(env.catalog) || !env.kitFolder || !env.warehouse) {
        throw new SkillStagingRefused(
          'the app has no catalog, kit folder or warehouse in its config: redeploy it from the kit',
          500
        );
      }
      if (req.header('x-cc-action') !== 'stage-skill' || !req.is('application/json')) {
        throw new SkillStagingRefused(
          'not a valid command-center request (requires Content-Type: application/json and X-CC-Action: stage-skill)',
          400
        );
      }

      const rawEntries = parseStageRequestPayload(isObj(req.body) ? req.body : {});
      const normalized = normalizeSkillUploadFiles(rawEntries);
      const stagingId = generateStagingId();

      const record = await asUser(req, async () => {
        const me = await readCurrentUserObo();
        const userHash = stagingUserHashOf(me);

        const snapshot = await readInstalledInputsObo({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: apiCallImpl,
          runSql: runSqlImpl,
          includeKillSwitch: false,
          includeCodingAgentConfig: true,
          includeInputsManifest: true,
        });

        const { allVersions, appliedVersions } = discoverExistingSkillVersions({
          skillName: normalized.skillName,
          installedPaths: snapshot.installedPaths,
          releasePaths: deps.releasePaths,
          codingAgentConfigDoc: snapshot.codingAgentConfigDoc,
        });
        const latestExistingVersion = allVersions.length > 0 ? allVersions[allVersions.length - 1] : null;
        const suggestedVersion =
          latestExistingVersion !== null ? Math.min(SKILL_VERSION_MAX, latestExistingVersion + 1) : 1;

        let previousVersionDiff: PreviousSkillVersionDiff | null = null;
        if (appliedVersions.length > 0 && Array.isArray(snapshot.installedPaths)) {
          const baseVersion = appliedVersions[appliedVersions.length - 1];
          const oldFiles = await readAppliedPreviousSkillFilesObo({
            catalog: env.catalog,
            target: env.target,
            installedDigest: snapshot.installedDigest,
            skillName: normalized.skillName,
            baseVersion,
            installedPaths: snapshot.installedPaths,
            runSql: runSqlImpl,
          });
          if (Object.keys(oldFiles).length > 0) {
            const unifiedDiff = computeSkillVersionUnifiedDiff(
              oldFiles,
              normalized.files,
              normalized.skillName,
              baseVersion,
              suggestedVersion
            );
            previousVersionDiff = {
              baseVersion,
              unifiedDiff: unifiedDiff || '(No content differences against latest applied version)',
            };
          }
        }

        const authenticate = getAuth();
        await sweepOrphanedStagedSkillsObo({
          catalog: env.catalog,
          userId: me,
          stagingUserHash: userHash,
          stagedSkillStore: deps.stagedSkillStore,
          apiCall: apiCallImpl,
        });
        for (const file of normalized.files) {
          const volumePath = skillStagingVolumePath(env.catalog, userHash, stagingId, file.relPath);
          await putFileImpl({
            workspaceUrl: env.workspaceUrl,
            volumePath,
            catalog: env.catalog,
            body: Buffer.from(file.content, 'utf8'),
            authenticate,
          });
        }

        return deps.stagedSkillStore.save({
          stagingId,
          userId: me,
          stagingUserHash: userHash,
          catalog: env.catalog,
          target: env.target,
          skillName: normalized.skillName,
          description: normalized.description,
          latestExistingVersion,
          suggestedVersion,
          previousVersionDiff,
          files: normalized.files,
          filesManifest: normalized.filesManifest,
          totalBytes: normalized.totalBytes,
          volumePrefix: `/Volumes/${env.catalog}/cap_evals/benchmark_sessions/_skills_staging/${userHash}/${stagingId}`,
        });
      });

      return {
        staged: toStagedSkillSummary(record),
        previousVersionDiff: record.previousVersionDiff,
      };
    })
  );

  app.get('/api/cc/skills/staged', (req: Request, res: Response) =>
    send(res, 200, async () => {
      const staged = await asUser(req, async () => {
        const me = await readCurrentUserObo();
        return deps.stagedSkillStore.listForUser(me);
      });
      return { staged };
    })
  );
}
