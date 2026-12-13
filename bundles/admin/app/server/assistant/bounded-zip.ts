// Bounded in-memory ZIP central-directory reader for read-only `.whl` metadata inspection (Phase 1, P1-2).
// Approved by Austin (2026-12-12 08:08Z).
//
// Security invariants:
// - Strictly reads ZIP central directory entries + allowlisted text metadata ONLY:
//   - `*.dist-info/{METADATA,RECORD,entry_points.txt}`
//   - `README*` (root or top-level package directory)
// - Zero code execution, zero extraction to disk, zero external dependencies.
// - Hard bounds:
//   - Raw archive <= 16 MiB
//   - Central-directory entries <= 2,000
//   - Per-entry decompressed bytes <= 64 KiB (enforced both on header AND via zlib `maxOutputLength`)
//   - Total decompressed metadata bytes <= 256 KiB
//   - Compression ratio <= 50x (refuses zip bombs even with forged header uncompressed sizes)
// - Refuses path traversal (`..`, leading `/`, `\`, NUL, drive letters) and POSIX symlinks across ALL entries.

import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

export const MAX_ZIP_ARCHIVE_BYTES = 16 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 2_000;
export const MAX_ZIP_ENTRY_DECOMPRESSED_BYTES = 64 * 1024;
export const MAX_ZIP_TOTAL_DECOMPRESSED_BYTES = 256 * 1024;
export const MAX_ZIP_COMPRESSION_RATIO = 50;
const RATIO_MIN_UNCOMPRESSED_BYTES = 4096;
const MAX_PREVIEW_ENTRIES = 120;

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;
const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_FILE_TYPE_MASK = 0o170000;

const ALLOWLIST_DIST_INFO_RE = /^[^/]+\.dist-info\/(?:METADATA|RECORD|entry_points\.txt)$/;
const ALLOWLIST_README_RE = /^(?:[^/]+\/)?README(?:\.[A-Za-z0-9_-]{1,12})?$/i;

export type BoundedZipResult =
  | {
      ok: true;
      sha256: string;
      archiveBytes: number;
      entryCount: number;
      entriesPreview: string[];
      entriesTruncated: boolean;
      metadataFiles: Record<string, string>;
      totalDecompressedBytes: number;
    }
  | {
      ok: false;
      error: string;
    };

function isAllowlistedMetadataEntry(name: string): boolean {
  return ALLOWLIST_DIST_INFO_RE.test(name) || ALLOWLIST_README_RE.test(name);
}

function isSafeZipEntryPath(name: string): boolean {
  if (!name || name.length > 512) return false;
  if (name.includes('\0') || name.includes('\\')) return false;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return false;
  const parts = name.split('/');
  for (const part of parts) {
    if (part === '..') return false;
  }
  return true;
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - (22 + 65_535));
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) {
        return i;
      }
    }
  }
  return -1;
}

export function inspectWheelZipBounded(input: Uint8Array | Buffer): BoundedZipResult {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 22) {
    return { ok: false, error: 'Archive is too small to be a valid ZIP/wheel.' };
  }
  if (buf.length > MAX_ZIP_ARCHIVE_BYTES) {
    return { ok: false, error: `Archive exceeds ${MAX_ZIP_ARCHIVE_BYTES} byte cap.` };
  }

  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset === -1) {
    return { ok: false, error: 'Missing ZIP End of Central Directory record.' };
  }

  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdDiskNumber = buf.readUInt16LE(eocdOffset + 6);
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (diskNumber !== 0 || cdDiskNumber !== 0) {
    return { ok: false, error: 'Multi-disk ZIP archives are not supported.' };
  }
  if (entryCount > MAX_ZIP_ENTRIES) {
    return { ok: false, error: `ZIP archive has ${entryCount} entries (max ${MAX_ZIP_ENTRIES}).` };
  }
  if (cdOffset + cdSize > eocdOffset) {
    return { ok: false, error: 'ZIP central directory bounds are invalid.' };
  }

  const entriesPreview: string[] = [];
  const metadataFiles: Record<string, string> = {};
  const seenMetadataKeys = new Set<string>();
  let totalDecompressedBytes = 0;
  let cursor = cdOffset;

  for (let idx = 0; idx < entryCount; idx += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      return { ok: false, error: 'Truncated ZIP central directory header.' };
    }
    if (buf.readUInt32LE(cursor) !== CD_SIG) {
      return { ok: false, error: 'Invalid ZIP central directory signature.' };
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
    if (headerEnd > cdOffset + cdSize) {
      return { ok: false, error: 'ZIP central directory entry exceeds directory bounds.' };
    }

    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor = headerEnd;

    if (!isSafeZipEntryPath(name)) {
      return { ok: false, error: `Unsafe ZIP entry path refused: ${JSON.stringify(name)}.` };
    }

    const unixMode = (externalAttrs >>> 16) & UNIX_FILE_TYPE_MASK;
    if (unixMode === UNIX_SYMLINK_MODE) {
      return { ok: false, error: `Symlink ZIP entry refused: ${JSON.stringify(name)}.` };
    }

    if (entriesPreview.length < MAX_PREVIEW_ENTRIES) {
      entriesPreview.push(name);
    }

    if (!isAllowlistedMetadataEntry(name)) {
      continue;
    }

    const normalizedMetaKey = name.toLowerCase();
    if (seenMetadataKeys.has(normalizedMetaKey)) {
      return { ok: false, error: `Duplicate metadata entry refused: ${JSON.stringify(name)}.` };
    }
    seenMetadataKeys.add(normalizedMetaKey);

    if ((flags & 0x01) !== 0) {
      return { ok: false, error: `Encrypted ZIP entry refused: ${JSON.stringify(name)}.` };
    }
    if (method !== 0 && method !== 8) {
      return { ok: false, error: `Unsupported ZIP compression method (${method}) for ${JSON.stringify(name)}.` };
    }
    const remainingTotalBudget = MAX_ZIP_TOTAL_DECOMPRESSED_BYTES - totalDecompressedBytes;
    const entryCap = Math.min(MAX_ZIP_ENTRY_DECOMPRESSED_BYTES, remainingTotalBudget);
    if (entryCap <= 0) {
      return {
        ok: false,
        error: `Total decompressed metadata exceeds ${MAX_ZIP_TOTAL_DECOMPRESSED_BYTES} byte cap.`,
      };
    }
    if (uncompressedSize > entryCap) {
      return {
        ok: false,
        error: `Metadata entry ${JSON.stringify(name)} exceeds remaining ${entryCap} byte cap.`,
      };
    }
    if (
      uncompressedSize > RATIO_MIN_UNCOMPRESSED_BYTES &&
      uncompressedSize / Math.max(1, compressedSize) > MAX_ZIP_COMPRESSION_RATIO
    ) {
      return {
        ok: false,
        error: `Refused high compression ratio (> ${MAX_ZIP_COMPRESSION_RATIO}x) on ${JSON.stringify(name)}.`,
      };
    }

    if (localHeaderOffset + 30 > cdOffset) {
      return { ok: false, error: `Invalid local header offset for ${JSON.stringify(name)}.` };
    }
    if (buf.readUInt32LE(localHeaderOffset) !== LFH_SIG) {
      return { ok: false, error: `Invalid local file header signature for ${JSON.stringify(name)}.` };
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      return { ok: false, error: `Compressed data exceeds archive bounds for ${JSON.stringify(name)}.` };
    }

    const compressedSlice = buf.subarray(dataStart, dataEnd);
    let rawEntry: Buffer;
    if (method === 0) {
      if (compressedSlice.length > entryCap) {
        return {
          ok: false,
          error: `Stored entry ${JSON.stringify(name)} exceeds remaining ${entryCap} byte cap.`,
        };
      }
      rawEntry = compressedSlice;
    } else {
      try {
        rawEntry = inflateRawSync(compressedSlice, { maxOutputLength: entryCap });
      } catch {
        return {
          ok: false,
          error: `Failed to inflate ${JSON.stringify(name)} within remaining ${entryCap} byte bound (possible zip bomb or total budget exceeded).`,
        };
      }
    }

    if (rawEntry.length > entryCap) {
      return {
        ok: false,
        error: `Decompressed entry ${JSON.stringify(name)} exceeds remaining ${entryCap} byte cap.`,
      };
    }
    if (
      rawEntry.length > RATIO_MIN_UNCOMPRESSED_BYTES &&
      rawEntry.length / Math.max(1, compressedSlice.length) > MAX_ZIP_COMPRESSION_RATIO
    ) {
      return {
        ok: false,
        error: `Refused decompressed ratio (> ${MAX_ZIP_COMPRESSION_RATIO}x) on ${JSON.stringify(name)}.`,
      };
    }
    totalDecompressedBytes += rawEntry.length;
    if (totalDecompressedBytes > MAX_ZIP_TOTAL_DECOMPRESSED_BYTES) {
      return {
        ok: false,
        error: `Total decompressed metadata exceeds ${MAX_ZIP_TOTAL_DECOMPRESSED_BYTES} byte cap.`,
      };
    }

    if (rawEntry.includes(0)) {
      return { ok: false, error: `Binary NUL byte found in metadata entry ${JSON.stringify(name)}.` };
    }
    metadataFiles[name] = rawEntry.toString('utf8');
  }

  const sha256 = createHash('sha256').update(buf).digest('hex');
  return {
    ok: true,
    sha256,
    archiveBytes: buf.length,
    entryCount,
    entriesPreview,
    entriesTruncated: entryCount > MAX_PREVIEW_ENTRIES,
    metadataFiles,
    totalDecompressedBytes,
  };
}
