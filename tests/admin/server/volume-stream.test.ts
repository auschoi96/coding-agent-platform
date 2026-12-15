import { parseErrorFromResponse } from '@databricks/sdk-experimental/dist/apierr';
import { describe, expect, it, vi } from 'vitest';
import {
  VolumeReadError,
  classifyVolumeReadFailure,
  readVolumeStreamBounded,
  type RawVolumeRequester,
} from '@app/server/volume-stream';

describe('shared OBO raw:true streaming volume reader & missing-volume classifier', () => {
  it('reads plain-text and binary streams via raw:true and aborts early past maxBytes without buffering full payload', async () => {
    const requestedOpts: Array<{ path: string; raw: boolean }> = [];
    const okChunks = [Buffer.from('acme-client\n', 'utf8'), Buffer.from('beta-corp\n', 'utf8')];
    let okIdx = 0;
    const okStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (okIdx < okChunks.length) {
          controller.enqueue(okChunks[okIdx++]);
        } else {
          controller.close();
        }
      },
    });
    const okRequester: RawVolumeRequester = (opts) => {
      requestedOpts.push({ path: opts.path, raw: opts.raw });
      return Promise.resolve({ contents: okStream });
    };

    const bytes = await readVolumeStreamBounded('/Volumes/cat/cap_evals/study_config/scrub_denylist.txt', 64 * 1024, {
      requestRaw: okRequester,
    });
    expect(requestedOpts).toEqual([
      { path: '/api/2.0/fs/files/Volumes/cat/cap_evals/study_config/scrub_denylist.txt', raw: true },
    ]);
    expect(Buffer.from(bytes).toString('utf8')).toBe('acme-client\nbeta-corp\n');

    // Early abort test: 100 chunks of 1 KiB streamed with 4 KiB cap -> MUST cancel after <= 5 chunks
    let pulledChunks = 0;
    const cancelSpy = vi.fn();
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        controller.enqueue(new Uint8Array(1024).fill(0x41));
        if (pulledChunks >= 100) controller.close();
      },
      cancel() {
        cancelSpy();
      },
    });
    const hugeRequester: RawVolumeRequester = () => Promise.resolve({ contents: hugeStream });

    await expect(
      readVolumeStreamBounded('/Volumes/cat/cap_evals/study_config/scrub_denylist.txt', 4 * 1024, {
        requestRaw: hugeRequester,
      })
    ).rejects.toThrow(VolumeReadError);
    expect(pulledChunks).toBeLessThanOrEqual(6);
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    // Content-Length header over cap aborts on byte 0 before pulling any chunk
    let zeroPulls = 0;
    const zeroCancel = vi.fn();
    const headerHugeStream = new ReadableStream<Uint8Array>(
      {
        pull() {
          zeroPulls += 1;
        },
        cancel() {
          zeroCancel();
        },
      },
      { highWaterMark: 0 }
    );
    await expect(
      readVolumeStreamBounded('/Volumes/cat/cap_evals/pkg/huge.whl', 16 * 1024 * 1024, {
        requestRaw: () => Promise.resolve({ contents: headerHugeStream, 'content-length': String(32 * 1024 * 1024) }),
      })
    ).rejects.toMatchObject({ kind: 'oversize', status: 413 });
    expect(zeroPulls).toBe(0);
    expect(zeroCancel).toHaveBeenCalledTimes(1);
  });

  it('recognizes the Files API missing-file reason through both SDK error representations', () => {
    const path = '/Volumes/cat/cap_evals/study_config/scrub_denylist.txt';
    const details = {
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'FILES_API_FILE_NOT_FOUND',
      domain: 'filesystem.databricks.com',
    };
    const error = (info: Record<string, unknown>, status = 404) =>
      parseErrorFromResponse(
        status,
        'Not Found',
        JSON.stringify({
          error_code: 'NOT_FOUND',
          message: 'The file being accessed is not found.',
          details: [info],
        })
      );
    for (const info of [details, { ...details, metadata: {} }]) {
      expect(classifyVolumeReadFailure(error(info), path).kind).toBe('missing_file');
      expect(classifyVolumeReadFailure(error(info, 403), path).kind).toBe('permission_denied');
      expect(classifyVolumeReadFailure(error(info, 500), path).kind).toBe('other');
      expect(classifyVolumeReadFailure(error({ ...info, reason: 'VOLUME_NOT_FOUND' }), path).kind).toBe(
        'missing_container'
      );
      expect(classifyVolumeReadFailure(error({ ...info, domain: 'unknown' }), path).kind).toBe('missing_container');
    }
  });

  it('distinguishes missing Volume/Schema/Catalog (503 Phase 0) from missing optional file (missing_file)', () => {
    const missingVolume = Object.assign(new Error("Volume 'cat.cap_evals.study_config' does not exist."), {
      statusCode: 404,
      errorCode: 'RESOURCE_DOES_NOT_EXIST',
    });
    expect(
      classifyVolumeReadFailure(missingVolume, '/Volumes/cat/cap_evals/study_config/scrub_denylist.txt')
    ).toMatchObject({
      kind: 'missing_container',
      status: 503,
    });

    const missingSchema = Object.assign(new Error("Schema 'cat.cap_evals' does not exist."), {
      statusCode: 404,
      errorCode: 'SCHEMA_DOES_NOT_EXIST',
    });
    expect(
      classifyVolumeReadFailure(missingSchema, '/Volumes/cat/cap_evals/study_config/scrub_denylist.txt')
    ).toMatchObject({
      kind: 'missing_container',
      status: 503,
    });

    const missingCatalog = Object.assign(new Error("Catalog 'cat' does not exist."), {
      statusCode: 404,
      errorCode: 'CATALOG_DOES_NOT_EXIST',
    });
    expect(
      classifyVolumeReadFailure(missingCatalog, '/Volumes/cat/cap_evals/study_config/scrub_denylist.txt')
    ).toMatchObject({
      kind: 'missing_container',
      status: 503,
    });

    // Ambiguous bare RESOURCE_DOES_NOT_EXIST without file indicator fails closed to missing_container (503)
    const ambiguous = Object.assign(new Error('RESOURCE_DOES_NOT_EXIST'), {
      statusCode: 404,
      errorCode: 'RESOURCE_DOES_NOT_EXIST',
    });
    expect(
      classifyVolumeReadFailure(ambiguous, '/Volumes/cat/cap_evals/study_config/scrub_denylist.txt')
    ).toMatchObject({
      kind: 'missing_container',
      status: 503,
    });

    // Optional file missing inside an existing volume -> missing_file
    const missingFile = Object.assign(
      new Error("File '/Volumes/cat/cap_evals/study_config/scrub_denylist.txt' does not exist."),
      {
        statusCode: 404,
        errorCode: 'FILE_NOT_FOUND',
      }
    );
    expect(
      classifyVolumeReadFailure(missingFile, '/Volumes/cat/cap_evals/study_config/scrub_denylist.txt')
    ).toMatchObject({
      kind: 'missing_file',
      status: 404,
    });

    // Permission denied always 403
    const denied = Object.assign(new Error('User does not have READ_VOLUME on volume cat.cap_evals.study_config'), {
      statusCode: 403,
      errorCode: 'PERMISSION_DENIED',
    });
    expect(classifyVolumeReadFailure(denied, '/Volumes/cat/cap_evals/study_config/scrub_denylist.txt')).toMatchObject({
      kind: 'permission_denied',
      status: 403,
    });
  });
});
