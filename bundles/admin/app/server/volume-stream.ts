// Shared OBO `raw: true` streaming Volume reader and fail-closed missing-container classifier
// for Value Study Studio (P1-1 G6 denylist + P1-2 inspect_volume_artifact_obo).
//
// Guarantees:
// - Uses Databricks Files API (`GET /api/2.0/fs/files<encoded>`) with `raw: true` so plain-text
//   and binary files (.txt, .whl, .zip) never fail JSON parsing.
// - Checks Content-Length upfront AND streams chunks incrementally, cancelling/destroying the
//   response stream immediately when cumulative bytes exceed `maxBytes` (zero full-file OOM).
// - Distinguishes missing Phase 0 Volume / Schema / Catalog (HTTP 503 with Phase 0 nextAction)
//   from a missing optional file inside an existing Volume (`missing_file`, HTTP 404).

import { getExecutionContext } from '@databricks/appkit';
import { classifyDatabricksError } from './install-record';
import { errorMessage } from './kit';

export type VolumeFailureKind = 'missing_file' | 'missing_container' | 'permission_denied' | 'oversize' | 'other';

export interface ClassifiedVolumeFailure {
  kind: VolumeFailureKind;
  status: number;
  message: string;
  nextAction: string;
}

export class VolumeReadError extends Error {
  readonly kind: VolumeFailureKind;
  readonly status: number;
  readonly nextAction: string;

  constructor(kind: VolumeFailureKind, status: number, message: string, nextAction: string) {
    super(message);
    this.name = 'VolumeReadError';
    this.kind = kind;
    this.status = status;
    this.nextAction = nextAction;
  }
}

export interface RawVolumeResponse {
  contents?: unknown;
  'content-length'?: string;
  [k: string]: unknown;
}

export type RawVolumeRequester = (options: {
  path: string;
  method: 'GET';
  headers: Headers;
  responseHeaders: string[];
  raw: true;
}) => Promise<unknown>;

export interface ReadVolumeStreamOptions {
  requestRaw?: RawVolumeRequester;
}

const MISSING_CONTAINER_CODES = new Set([
  'VOLUME_DOES_NOT_EXIST',
  'VOLUME_NOT_FOUND',
  'SCHEMA_DOES_NOT_EXIST',
  'SCHEMA_NOT_FOUND',
  'CATALOG_DOES_NOT_EXIST',
  'CATALOG_NOT_FOUND',
  'METASTORE_DOES_NOT_EXIST',
  'PARENT_NOT_FOUND',
]);

const MISSING_CONTAINER_MSG_RE =
  /(?:volume|schema|catalog|metastore)\b[^\n]*(?:does not exist|doesn't exist|not found|cannot be found|missing)|(?:does not exist|not found)[^\n]*(?:volume|schema|catalog|metastore)\b|failed to resolve volume/i;

const MISSING_FILE_CODES = new Set(['FILE_NOT_FOUND', 'PATH_NOT_FOUND']);
const MISSING_FILE_MSG_RE =
  /\b(?:no such file|file\s+['"`]?\/?volumes\/|file\s+not\s+found|specified\s+file\s+does\s+not\s+exist|path\s+not\s+found)\b/i;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

// The JS SDK can return the original JSON string as ApiError.response when
// ErrorInfo has no metadata. Require an explicit Files API reason in either form.
function isFilesApiMissingFile(err: unknown): boolean {
  if (!isRecord(err)) return false;
  let body: unknown = err.response ?? err;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body) as unknown;
    } catch {
      return false;
    }
  }
  if (!isRecord(body) || (body.error_code ?? body.errorCode) !== 'NOT_FOUND' || !Array.isArray(body.details))
    return false;
  const details: unknown[] = body.details;
  const info = details.filter(
    (item: unknown) => isRecord(item) && (item.type ?? item['@type']) === 'type.googleapis.com/google.rpc.ErrorInfo'
  );
  const [detail] = info;
  return (
    info.length === 1 &&
    isRecord(detail) &&
    detail.domain === 'filesystem.databricks.com' &&
    detail.reason === 'FILES_API_FILE_NOT_FOUND'
  );
}

function extractErrorFields(e: unknown): { status: number | null; code: string; message: string } {
  const rec = isRecord(e) ? e : null;
  const status =
    rec && typeof rec.statusCode === 'number'
      ? rec.statusCode
      : rec && typeof rec.status === 'number'
        ? rec.status
        : null;
  const rawCode =
    rec && typeof rec.errorCode === 'string'
      ? rec.errorCode
      : rec && typeof rec.error_code === 'string'
        ? rec.error_code
        : '';
  const message = rec && typeof rec.message === 'string' && rec.message.trim() ? rec.message : errorMessage(e);
  return { status, code: rawCode.trim().toUpperCase(), message };
}

/**
 * Fail-closed classifier separating missing Phase 0 containers (Volume/Schema/Catalog -> 503)
 * from an optional missing file inside an existing Volume (`missing_file` -> 404).
 */
export function classifyVolumeReadFailure(err: unknown, volumePath: string): ClassifiedVolumeFailure {
  if (err instanceof VolumeReadError) {
    return {
      kind: err.kind,
      status: err.status,
      message: err.message,
      nextAction: err.nextAction,
    };
  }

  const { status, code, message } = extractErrorFields(err);

  // 1. Permission errors always fail closed as 403 first.
  if (classifyDatabricksError(err) === 'permission_denied' || status === 401 || status === 403) {
    return {
      kind: 'permission_denied',
      status: 403,
      message: `Permission denied reading ${volumePath}: ${message}`,
      nextAction: 'Verify READ_VOLUME on the target Unity Catalog volume and USE_SCHEMA on its parent schema.',
    };
  }

  // 2. Missing Volume, Schema, Catalog, or Metastore -> 503 Phase 0 setup guidance (NEVER fail open to []).
  if (MISSING_CONTAINER_CODES.has(code) || MISSING_CONTAINER_MSG_RE.test(message)) {
    return {
      kind: 'missing_container',
      status: 503,
      message: `Required Phase 0 Unity Catalog volume/schema/catalog is unavailable for ${volumePath}: ${message}`,
      nextAction:
        'Verify Phase 0 Study Studio tables and <catalog>.cap_evals.study_config volume are deployed (bundles/core + infra/terraform/workspace) and retry.',
    };
  }

  // 3. Explicit missing file inside an existing Volume -> `missing_file` (404).
  if (
    (status === null || status === 404) &&
    ((status === 404 && isFilesApiMissingFile(err)) ||
      MISSING_FILE_CODES.has(code) ||
      ((status === 404 || code === 'NOT_FOUND' || code === 'RESOURCE_DOES_NOT_EXIST') &&
        MISSING_FILE_MSG_RE.test(message)))
  ) {
    return {
      kind: 'missing_file',
      status: 404,
      message: `File not found at ${volumePath}: ${message}`,
      nextAction: 'Check the file path or upload the file to the volume.',
    };
  }

  // 4. Ambiguous 404 / RESOURCE_DOES_NOT_EXIST without a clear missing-file indicator fails closed as 503!
  if (status === 404 || (status === null && (code === 'RESOURCE_DOES_NOT_EXIST' || code === 'NOT_FOUND'))) {
    return {
      kind: 'missing_container',
      status: 503,
      message: `Volume or parent container could not be verified for ${volumePath}: ${message}`,
      nextAction:
        'Verify Phase 0 Study Studio volume <catalog>.cap_evals.study_config exists and is accessible, then retry.',
    };
  }

  return {
    kind: 'other',
    status: 502,
    message: `Could not read volume file ${volumePath}: ${message}`,
    nextAction: 'Verify workspace Files API connectivity and retry.',
  };
}

export function encodeVolumeFsPath(volumePath: string): string {
  return volumePath
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

async function cancelAnyStream(stream: unknown): Promise<void> {
  if (!stream || typeof stream !== 'object') return;
  const s = stream as {
    cancel?: () => Promise<void> | void;
    destroy?: () => void;
  };
  try {
    if (typeof s.cancel === 'function') {
      await s.cancel();
    } else if (typeof s.destroy === 'function') {
      s.destroy();
    }
  } catch {
    // Best-effort cleanup on abort.
  }
}

function isWebReadableStream(v: unknown): v is ReadableStream<Uint8Array> {
  return typeof v === 'object' && v !== null && typeof (v as ReadableStream<Uint8Array>).getReader === 'function';
}

function isAsyncIterable(v: unknown): v is AsyncIterable<Uint8Array | Buffer | string> {
  return (
    typeof v === 'object' && v !== null && typeof (v as Record<symbol, unknown>)[Symbol.asyncIterator] === 'function'
  );
}

function toUint8ArrayChunk(chunk: unknown): Uint8Array {
  if (chunk instanceof Uint8Array) return chunk;
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  throw new Error('Unexpected non-binary chunk from Databricks Files API stream.');
}

async function readBoundedStream(contents: unknown, maxBytes: number, volumePath: string): Promise<Uint8Array> {
  const oversizeErr = () =>
    new VolumeReadError(
      'oversize',
      413,
      `Volume file ${volumePath} exceeds maximum allowed size of ${maxBytes} bytes.`,
      `Keep ${volumePath} at or under ${maxBytes} bytes.`
    );

  if (contents instanceof Uint8Array) {
    if (contents.byteLength > maxBytes) throw oversizeErr();
    return contents;
  }
  if (typeof contents === 'string') {
    const buf = Buffer.from(contents, 'utf8');
    if (buf.byteLength > maxBytes) throw oversizeErr();
    return buf;
  }

  if (isWebReadableStream(contents)) {
    const reader = contents.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const step = await reader.read();
        if (step.done) break;
        const piece = toUint8ArrayChunk(step.value);
        total += piece.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw oversizeErr();
        }
        chunks.push(piece);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }

  if (isAsyncIterable(contents)) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const rawChunk of contents) {
      const piece = toUint8ArrayChunk(rawChunk);
      total += piece.byteLength;
      if (total > maxBytes) {
        await cancelAnyStream(contents);
        throw oversizeErr();
      }
      chunks.push(piece);
    }
    return Buffer.concat(chunks, total);
  }

  throw new VolumeReadError(
    'other',
    502,
    `Unexpected response stream format from Databricks Files API for ${volumePath}.`,
    'Verify workspace Files API connectivity and retry.'
  );
}

const defaultRawVolumeRequester: RawVolumeRequester = (options) =>
  getExecutionContext().client.apiClient.request(options);

/**
 * Reads a Unity Catalog volume file via Databricks Files API (`raw: true`) using the active OBO
 * execution context, aborting and cancelling the stream immediately if size exceeds `maxBytes`.
 */
export async function readVolumeStreamBounded(
  volumePath: string,
  maxBytes: number,
  options: ReadVolumeStreamOptions = {}
): Promise<Uint8Array> {
  const requestRaw = options.requestRaw ?? defaultRawVolumeRequester;
  const encoded = encodeVolumeFsPath(volumePath);
  let rawResp: unknown;
  try {
    rawResp = await requestRaw({
      path: `/api/2.0/fs/files${encoded}`,
      method: 'GET',
      headers: new Headers(),
      responseHeaders: ['content-length'],
      raw: true,
    });
  } catch (err) {
    const classified = classifyVolumeReadFailure(err, volumePath);
    throw new VolumeReadError(classified.kind, classified.status, classified.message, classified.nextAction);
  }

  const respObj = isRecord(rawResp) ? (rawResp as RawVolumeResponse) : null;
  const contents = respObj && 'contents' in respObj ? respObj.contents : rawResp;
  const rawLength = respObj && typeof respObj['content-length'] === 'string' ? respObj['content-length'] : null;
  if (rawLength !== null) {
    const declared = Number(rawLength.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await cancelAnyStream(contents);
      throw new VolumeReadError(
        'oversize',
        413,
        `Volume file ${volumePath} (${declared} bytes) exceeds maximum allowed size of ${maxBytes} bytes.`,
        `Keep ${volumePath} at or under ${maxBytes} bytes.`
      );
    }
  }

  try {
    return await readBoundedStream(contents, maxBytes, volumePath);
  } catch (err) {
    if (err instanceof VolumeReadError) throw err;
    const classified = classifyVolumeReadFailure(err, volumePath);
    throw new VolumeReadError(classified.kind, classified.status, classified.message, classified.nextAction);
  }
}
