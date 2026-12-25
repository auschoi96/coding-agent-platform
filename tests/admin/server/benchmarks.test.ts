import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { WorkspaceClient } from '@databricks/sdk-experimental';
import type { Application, Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_UPLOAD_BYTES,
  csrfProblem,
  intakeIdempotencyToken,
  parseGenerateLogs,
  parseIntakeLogs,
  parsePricesYaml,
  previewDigestOf,
  stagingVolumePath,
  validateGenerateInput,
  validateIngestInput,
  validateUploadInput,
  verifyPreviewDigest,
  workspaceSessionReference,
} from '@app/server/benchmark-logic';
import {
  PROOF_RUNS_PAGE_LIMIT,
  Refused,
  SESSION_REVIEW_LIST_SQL,
  SESSION_TURN_JSON,
  assertCanAccessBenchmarks,
  assertCanReadActiveExamples,
  assertCanReadSession,
  assertExampleIdAvailable,
  classifyUploadFailure,
  getVolumeFileAsUser,
  listActiveExamples,
  listVolumeDirectoryAsUser,
  loadPricesAsUser,
  putVolumeFileAsUser,
  readRawBody,
  registerBenchmarks,
  sanitizeUploadErrorMessage,
  scrubRunParams,
  toRunView,
} from '@app/server/benchmarks';
import { StagedTaskStore } from '@app/server/tasks-staging';
import type { BenchmarkRunStatusResponse, UploadedProofRunSummary } from '@app/shared/benchmark-types';
import { previewCost } from '@app/shared/cost-preview';

const { getExecutionContextMock, getCallerContextMock } = vi.hoisted(() => ({
  getExecutionContextMock: vi.fn(),
  getCallerContextMock: vi.fn(),
}));

vi.mock('@databricks/appkit', () => ({
  getExecutionContext: getExecutionContextMock,
  getCallerContext: getCallerContextMock,
}));

const sourceRevision = 'd'.repeat(64);
const sessionKey = (sid: string) => createHash('sha256').update(sid).digest('hex');

const SAMPLE_HISTORY = [
  {
    model: 'anthropic/cat.cap_gateway.coding_default',
    suite: 'calibrated',
    destination_models: ['synthetic-model-a'],
    reward_valid: true,
    reward: 1,
    input_tokens: 100_000,
    cache_tokens: 50_000,
    output_tokens: 10_000,
    duration_sec: 120,
  },
  {
    model: 'anthropic/cat.cap_gateway.coding_default',
    suite: 'calibrated',
    destination_models: ['synthetic-model-a'],
    reward_valid: true,
    reward: 1,
    input_tokens: 120_000,
    cache_tokens: 60_000,
    output_tokens: 12_000,
    duration_sec: 150,
  },
  {
    model: 'anthropic/cat.cap_gateway.coding_default',
    suite: 'calibrated',
    destination_models: ['synthetic-model-a'],
    reward_valid: true,
    reward: 0,
    input_tokens: 90_000,
    cache_tokens: 40_000,
    output_tokens: 9_000,
    duration_sec: 110,
  },
];

// Synthetic test rates matching tests/harbor/fixtures/cost-preview-cases.json (never vendor list prices).
const SAMPLE_PRICES = {
  'synthetic-model-a': { input: 2.0, cache_read: 0.2, output: 10.0, kind: 'fitted', source: 'synthetic-fixture' },
};

describe('S6b CSRF and upload validation (size cap, slugs, staging path)', () => {
  it('enforces exact X-CC-Action header', () => {
    expect(csrfProblem(undefined, 'upload')).toMatch(/X-CC-Action/);
    expect(csrfProblem('generate', 'upload')).toMatch(/X-CC-Action/);
    expect(csrfProblem('upload', 'upload')).toBeNull();
  });

  it('accepts an upload at exact MAX_UPLOAD_BYTES (10 MiB) and rejects 1 byte over with 413', () => {
    const exact = Buffer.alloc(MAX_UPLOAD_BYTES, 0x61);
    const ok = validateUploadInput({
      actionHeader: 'upload',
      exampleId: 'sess_01-a',
      sourceKind: 'claude_code',
      label: 'good',
      workType: 'bug-fix',
      suiteGoal: 'Catch migration bug',
      notes: 'Worked cleanly',
      body: exact,
    });
    expect(ok.ok).toBe(true);

    const over = Buffer.alloc(MAX_UPLOAD_BYTES + 1, 0x61);
    const rejected = validateUploadInput({
      actionHeader: 'upload',
      exampleId: 'sess_01-a',
      sourceKind: 'claude_code',
      label: 'good',
      workType: '',
      suiteGoal: '',
      notes: '',
      body: over,
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.status).toBe(413);
      expect(rejected.error).toMatch(/10 MiB/);
    }
  });

  it('rejects empty upload body with 400', () => {
    const res = validateUploadInput({
      actionHeader: 'upload',
      exampleId: 'sess_01',
      sourceKind: 'codex',
      label: 'bad',
      workType: '',
      suiteGoal: '',
      notes: '',
      body: Buffer.alloc(0),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.status).toBe(400);
  });

  it('rejects path-traversal, slash, and uppercase example_id values', () => {
    for (const bad of ['../etc', 'a/b', 'UPPER', '-leading', '', 'a'.repeat(65)]) {
      const res = validateUploadInput({
        actionHeader: 'upload',
        exampleId: bad,
        sourceKind: 'mlflow',
        label: 'good',
        workType: '',
        suiteGoal: '',
        notes: '',
        body: Buffer.from('{}'),
      });
      expect(res.ok).toBe(false);
      expect(() => stagingVolumePath('example_cat', bad, 'mlflow')).toThrow();
    }
  });

  it('uses one create-only slot per ID across all upload formats so intake cannot delete a competing upload', () => {
    expect(stagingVolumePath('example_cat', 'ex_1', 'claude_code')).toBe(
      '/Volumes/example_cat/cap_evals/upload_inbox/_staging/ex_1/session.jsonl'
    );
    expect(stagingVolumePath('example_cat', 'ex_1', 'codex')).toBe(
      '/Volumes/example_cat/cap_evals/upload_inbox/_staging/ex_1/session.jsonl'
    );
    expect(stagingVolumePath('example_cat', 'ex_1', 'mlflow')).toBe(
      '/Volumes/example_cat/cap_evals/upload_inbox/_staging/ex_1/session.jsonl'
    );
  });

  it('streams raw body and fails fast with 413 when Content-Length, pre-buffered body, or stream exceeds limit', async () => {
    const declaredOver = Object.assign(Readable.from([Buffer.from('ok')]), {
      header: (name: string) => (name.toLowerCase() === 'content-length' ? String(MAX_UPLOAD_BYTES + 10) : undefined),
    });
    await expect(readRawBody(declaredOver, MAX_UPLOAD_BYTES)).rejects.toMatchObject({ status: 413 });

    const bufferedOver = Object.assign(Readable.from([]), { body: Buffer.alloc(101, 0x62) });
    await expect(readRawBody(bufferedOver, 100)).rejects.toMatchObject({ status: 413 });

    const bufferedOk = Object.assign(Readable.from([]), { body: Buffer.from('buffered') });
    expect((await readRawBody(bufferedOk, 100)).toString('utf8')).toBe('buffered');

    const streamOver = Readable.from([Buffer.alloc(60, 0x78), Buffer.alloc(60, 0x78)]);
    await expect(readRawBody(streamOver, 100)).rejects.toMatchObject({ status: 413 });

    const streamOk = Readable.from([Buffer.from('hello '), Buffer.from('world')]);
    const out = await readRawBody(streamOk, 100);
    expect(out.toString('utf8')).toBe('hello world');
  });
});

describe('S6b OBO PUT volume upload helper', () => {
  it('sends PUT with application/octet-stream, raw binary body, overwrite=true by default, and user Authorization header', async () => {
    const rawBytes = Buffer.from('{"type":"user","text":"fix bug"}\n', 'utf8');
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const authToken = 'Bearer dapi_test_obo_secret_do_not_leak';

    await putVolumeFileAsUser({
      workspaceUrl: 'https://example.cloud.databricks.com/',
      volumePath: '/Volumes/example_cat/cap_evals/upload_inbox/_staging/ex_1/session.jsonl',
      catalog: 'example_cat',
      body: rawBytes,
      authenticate: (headers) => {
        headers.set('Authorization', authToken);
      },
      fetchImpl: mockFetch,
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(
      'https://example.cloud.databricks.com/api/2.0/fs/files/Volumes/example_cat/cap_evals/upload_inbox/_staging/ex_1/session.jsonl?overwrite=true'
    );
    expect(init?.method).toBe('PUT');
    const sentHeaders = init?.headers as Headers;
    expect(sentHeaders.get('Content-Type')).toBe('application/octet-stream');
    expect(sentHeaders.get('Authorization')).toBe(authToken);
    expect(sentHeaders.get('X-Databricks-Org-Id')).toBeNull();
    expect(init?.body).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(init?.body as Uint8Array).equals(rawBytes)).toBe(true);
  });

  it('refuses with 409 Conflict on 409 or RESOURCE_ALREADY_EXISTS responses', async () => {
    const authToken = 'Bearer super_secret_token_conflict_111';
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      for (const [status, body] of [
        [409, JSON.stringify({ error_code: 'RESOURCE_ALREADY_EXISTS', message: 'File already exists secret-detail' })],
        [400, JSON.stringify({ error_code: 'RESOURCE_ALREADY_EXISTS', message: 'File already exists secret-detail' })],
      ] as const) {
        const mockFetch = vi
          .fn<typeof fetch>()
          .mockResolvedValue(new Response(body, { status, headers: { 'Content-Type': 'application/json' } }));

        let caught: unknown = null;
        try {
          await putVolumeFileAsUser({
            workspaceUrl: 'https://example.cloud.databricks.com',
            volumePath: '/Volumes/example_cat/cap_evals/upload_inbox/_staging/ex_dup/session.jsonl',
            catalog: 'example_cat',
            body: Buffer.from('test'),
            overwrite: false,
            authenticate: (headers) => {
              headers.set('Authorization', authToken);
            },
            fetchImpl: mockFetch,
          });
        } catch (e) {
          caught = e;
        }

        expect(caught).toBeInstanceOf(Refused);
        const err = caught as Refused;
        expect(err.status).toBe(409);
        expect(err.message).toContain('RESOURCE_ALREADY_EXISTS');
        expect(err.message).not.toContain('secret-detail');
        expect(err.message).not.toContain(authToken);
      }
    } finally {
      errSpy.mockRestore();
    }

    expect(classifyUploadFailure(409, '')).toEqual({
      kind: 'already_exists',
      errorCode: 'RESOURCE_ALREADY_EXISTS',
      message: '',
    });
  });

  it('surfaces a clean 403 WRITE_VOLUME hint on UC PERMISSION_DENIED and logs principal_kind, auth_type, and sanitized privilege message without leaking secrets', async () => {
    const authToken = 'Bearer super_secret_token_value_12345';
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error_code: 'PERMISSION_DENIED',
          message: 'User does not have WRITE VOLUME on Volume; Bearer leaked_tok_999 dapi0123456789abcdef',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    let caught: unknown = null;
    try {
      try {
        await putVolumeFileAsUser({
          workspaceUrl: 'https://example.cloud.databricks.com',
          volumePath: '/Volumes/example_cat/cap_evals/upload_inbox/_staging/ex_2/session.jsonl',
          catalog: 'example_cat',
          body: Buffer.from('test'),
          principalKind: 'user',
          authType: 'pat',
          authenticate: (headers) => {
            headers.set('Authorization', authToken);
          },
          fetchImpl: mockFetch,
        });
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(Refused);
      const err = caught as Refused;
      expect(err.status).toBe(403);
      expect(err.message).toContain('PERMISSION_DENIED');
      expect(err.message).toContain('READ_VOLUME');
      expect(err.message).toContain('WRITE_VOLUME');
      expect(err.message).toContain('example_cat.cap_evals.upload_inbox');
      expect(err.message).not.toContain('sign out of cap-admin');
      expect(err.message).not.toContain(authToken);
      expect(err.message).not.toContain('super_secret_token');
      expect(err.message).not.toContain('leaked_tok_999');

      expect(errSpy).toHaveBeenCalledTimes(1);
      const loggedObj = JSON.parse(String(errSpy.mock.calls[0][0])) as Record<string, unknown>;
      expect(loggedObj.event).toBe('benchmark_upload_failed');
      expect(loggedObj.status).toBe(403);
      expect(loggedObj.error_code).toBe('PERMISSION_DENIED');
      expect(loggedObj.principal_kind).toBe('user');
      expect(loggedObj.auth_type).toBe('pat');
      expect(String(loggedObj.message)).toContain('User does not have WRITE VOLUME on Volume');
      expect(String(loggedObj.message)).toContain('[redacted]');
      expect(String(loggedObj.message)).not.toContain('leaked_tok_999');
      expect(String(loggedObj.message)).not.toContain('dapi0123456789abcdef');
      const logged = String(errSpy.mock.calls[0][0]);
      expect(logged).not.toContain(authToken);
      expect(logged).not.toContain('super_secret_token');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('surfaces a sign-out / re-auth hint on 403 Invalid scope and PERMISSION_DENIED scope messages without blaming WRITE_VOLUME', async () => {
    const authToken = 'Bearer super_secret_token_scope_67890';
    // Databricks answers a missing OBO scope with 403 plain-text (often Content-Type: text/html) or 403 PERMISSION_DENIED JSON.
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('<html><body>Invalid scope, required scopes: files</body></html>', {
        status: 403,
        headers: { 'Content-Type': 'text/html' },
      })
    );
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    let caught: unknown = null;
    try {
      try {
        await putVolumeFileAsUser({
          workspaceUrl: 'https://example.cloud.databricks.com',
          volumePath: '/Volumes/example_cat/cap_evals/upload_inbox/_staging/ex_3/session.jsonl',
          catalog: 'example_cat',
          body: Buffer.from('test'),
          principalKind: 'user',
          authType: 'pat',
          authenticate: (headers) => {
            headers.set('Authorization', authToken);
          },
          fetchImpl: mockFetch,
        });
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(Refused);
      const err = caught as Refused;
      expect(err.status).toBe(403);
      expect(err.message).toContain('sign out of cap-admin and back in');
      expect(err.message).toContain('/.auth/sign_out');
      expect(err.message).toContain('open it in a new window');
      expect(err.message).toContain('consent prompt');
      expect(err.message).not.toContain('WRITE_VOLUME');
      expect(err.message).not.toContain('user-consent');
      expect(err.message).not.toContain('<html>');
      expect(err.message).not.toContain(authToken);
      expect(err.message).not.toContain('super_secret_token');

      expect(errSpy).toHaveBeenCalledTimes(1);
      const loggedObj = JSON.parse(String(errSpy.mock.calls[0][0])) as Record<string, unknown>;
      expect(loggedObj.status).toBe(403);
      expect(loggedObj.error_code).toBe('INVALID_SCOPE');
      expect(loggedObj.principal_kind).toBe('user');
      expect(loggedObj.auth_type).toBe('pat');
      expect(loggedObj.message).toBe('Invalid scope, required scopes: files');
      expect(String(errSpy.mock.calls[0][0])).not.toContain(authToken);
      expect(String(errSpy.mock.calls[0][0])).not.toContain('super_secret_token');
    } finally {
      errSpy.mockRestore();
    }

    expect(
      classifyUploadFailure(
        403,
        JSON.stringify({ error_code: 'INVALID_SCOPE', message: 'Invalid scope, required scopes: files.files' })
      )
    ).toEqual({
      kind: 'missing_scope',
      errorCode: 'INVALID_SCOPE',
      message: 'Invalid scope, required scopes: files.files',
    });

    // Broadened INVALID_SCOPE_RE catches PERMISSION_DENIED responses whose message indicates a missing/required OBO scope.
    for (const scopeMsg of [
      'Token does not have the required scope files.files',
      'Missing scope for Files API',
      'Caller is not authorized for scope files.files',
      'Insufficient permissions: token scope does not include files.files',
    ]) {
      const classified = classifyUploadFailure(
        403,
        JSON.stringify({ error_code: 'PERMISSION_DENIED', message: scopeMsg })
      );
      expect(classified.kind).toBe('missing_scope');
      expect(classified.errorCode).toBe('PERMISSION_DENIED');
      expect(classified.message).toBe(scopeMsg);
    }

    // Real UC privilege denials stay permission_denied (not misclassified as scope errors).
    expect(
      classifyUploadFailure(
        403,
        JSON.stringify({ error_code: 'PERMISSION_DENIED', message: 'User does not have READ VOLUME on Volume' })
      )
    ).toEqual({
      kind: 'permission_denied',
      errorCode: 'PERMISSION_DENIED',
      message: 'User does not have READ VOLUME on Volume',
    });

    // U8: JWT-shaped eyJ... string in server message is redacted in the logged benchmark_upload_failed JSON.
    const jwtHeader = 'eyJhbGciOiJSUzI1NiJ9';
    const jwtPayload = 'eyJzdWIiOiJ1c2VyMTIzNCJ9';
    const jwtSig = 'c2lnbmF0dXJlMTIz';
    const fakeJwt = [jwtHeader, jwtPayload, jwtSig].join('.');
    const jwtMockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          error_code: 'PERMISSION_DENIED',
          message: `User Alice does not have WRITE VOLUME; token=${fakeJwt} and bare ${fakeJwt}`,
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const jwtErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        putVolumeFileAsUser({
          workspaceUrl: 'https://example.cloud.databricks.com',
          volumePath: '/Volumes/example_cat/cap_evals/upload_inbox/_staging/ex_jwt/session.jsonl',
          catalog: 'example_cat',
          body: Buffer.from('test'),
          principalKind: 'user',
          authType: 'pat',
          authenticate: (headers) => {
            headers.set('Authorization', 'Bearer tok');
          },
          fetchImpl: jwtMockFetch,
        })
      ).rejects.toBeInstanceOf(Refused);
      expect(jwtErrSpy).toHaveBeenCalledTimes(1);
      const jwtLog = String(jwtErrSpy.mock.calls[0][0]);
      const jwtLogObj = JSON.parse(jwtLog) as Record<string, unknown>;
      expect(jwtLog).not.toContain('eyJhbGciOiJSUzI1NiJ9');
      expect(jwtLog).not.toContain('c2lnbmF0dXJlMTIz');
      expect(String(jwtLogObj.message)).toContain('User Alice does not have WRITE VOLUME');
      expect(String(jwtLogObj.message)).toContain('[redacted]');
    } finally {
      jwtErrSpy.mockRestore();
    }

    // sanitizeUploadErrorMessage redacts tokens, strips control chars/HTML, and caps length.
    const sanitized = sanitizeUploadErrorMessage(
      '<p>Denied\nwith token=secret123 and Authorization: Bearer tok_abc</p>'
    );
    expect(sanitized).not.toContain('secret123');
    expect(sanitized).not.toContain('tok_abc');
    expect(sanitized).not.toContain('<p>');
    expect(sanitized).not.toContain('\n');
  });

  it('names both possibilities on any other 403 and logs principal_kind, auth_type, and sanitized message without leaking client headers', async () => {
    const authToken = 'Bearer super_secret_token_other_99999';
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error_code: 'FORBIDDEN', message: 'sensitive-upstream-body-detail' }), {
        status: 403,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    let caught: unknown = null;
    try {
      try {
        await putVolumeFileAsUser({
          workspaceUrl: 'https://example.cloud.databricks.com',
          volumePath: '/Volumes/example_cat/cap_evals/upload_inbox/_staging/ex_4/session.jsonl',
          catalog: 'example_cat',
          body: Buffer.from('test'),
          authenticate: (headers) => {
            headers.set('Authorization', authToken);
          },
          fetchImpl: mockFetch,
        });
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(Refused);
      const err = caught as Refused;
      expect(err.status).toBe(403);
      expect(err.message).toContain('/.auth/sign_out');
      expect(err.message).toContain('consent prompt');
      expect(err.message).toContain('READ_VOLUME');
      expect(err.message).toContain('WRITE_VOLUME');
      expect(err.message).toContain('example_cat.cap_evals.upload_inbox');
      expect(err.message).not.toContain('user-consent');
      expect(err.message).not.toContain('sensitive-upstream-body-detail');
      expect(err.message).not.toContain(authToken);
      expect(err.message).not.toContain('super_secret_token');

      expect(errSpy).toHaveBeenCalledTimes(1);
      const loggedObj = JSON.parse(String(errSpy.mock.calls[0][0])) as Record<string, unknown>;
      expect(loggedObj.status).toBe(403);
      expect(loggedObj.error_code).toBe('FORBIDDEN');
      expect(loggedObj.principal_kind).toBe('unknown');
      expect(loggedObj.auth_type).toBe('unknown');
      expect(loggedObj.message).toBe('sensitive-upstream-body-detail');
      const logged = String(errSpy.mock.calls[0][0]);
      expect(logged).not.toContain(authToken);
      expect(logged).not.toContain('super_secret_token');
    } finally {
      errSpy.mockRestore();
    }

    expect(classifyUploadFailure(403, '')).toEqual({
      kind: 'ambiguous_403',
      errorCode: 'FORBIDDEN',
      message: '',
    });
  });
});

describe('S6b ingest & generate confirmation digest guards', () => {
  it.each([
    ['private-123', 'private-123'],
    ['PRIVATE-123', 'private-123'],
    ['Private/Trace.42', 'private-trace-42'],
    ['Private/Trace.42', 'private-trace-42-2'],
    ['private_id', 'private-id'],
    ['a'.repeat(72), 'a'.repeat(48)],
  ])('rejects a copied or derived example ID for %s without reflecting it', (sourceSessionId, exampleId) => {
    const checked = validateIngestInput('ingest', {
      sourceKind: 'agent_turns',
      sourceSessionId,
      exampleId,
      sourceRevision,
      label: 'good',
    });
    expect(checked).toMatchObject({ ok: false, status: 400 });
    expect(JSON.stringify(checked)).not.toContain(exampleId);
  });

  it('binds Jobs idempotency to the exact reviewed version and keeps identifiers out of history', () => {
    const input = { exampleId: 'x', sourceKind: 'session_review', sourceSessionId: 'private:session/1', label: 'good' };
    expect(validateIngestInput('ingest', input)).toMatchObject({ ok: false, status: 400 });
    const checked = validateIngestInput('ingest', { ...input, sourceRevision });
    if (!checked.ok) throw new Error('Expected valid reviewed session');
    const reference = workspaceSessionReference(checked.value);
    expect(reference).toEqual(`v1~${sessionKey(input.sourceSessionId)}~${sourceRevision}`);
    expect(reference).not.toContain(input.sourceSessionId);
    const params = { created_by: 'caller@example.invalid', source_session_id: reference };
    const other = workspaceSessionReference({ ...checked.value, sourceRevision: 'a'.repeat(64) });
    const id = randomUUID();
    expect(intakeIdempotencyToken(id, { ...params, source_session_id: other })).not.toEqual(
      intakeIdempotencyToken(id, params)
    );
    expect(scrubRunParams(params)).toEqual({ created_by: params.created_by });
  });

  it('accepts UUID v4 intake request IDs and rejects malformed IDs, versions and variants', () => {
    const input = {
      exampleId: 'ex-1',
      sourceKind: 'agent_turns',
      sourceSessionId: 's1',
      sourceRevision,
      label: 'good',
    };
    const id = randomUUID();
    expect(validateIngestInput('ingest', { ...input, intakeRequestId: id.toUpperCase() })).toMatchObject({
      ok: true,
      value: { intakeRequestId: id },
    });
    const wrongVersion = '12345678-1234-5123-8123-123456789abc';
    const wrongVariant = '12345678-1234-4123-c123-123456789abc';
    for (const intakeRequestId of [null, 42, '', 'bad', [id], id + ' ', wrongVersion, wrongVariant]) {
      expect(validateIngestInput('ingest', { ...input, intakeRequestId })).toMatchObject({
        ok: false,
        status: 400,
        error: 'intakeRequestId must be a UUID v4',
      });
    }
  });

  it('binds the Jobs token to the request, verified caller and parameters independent of key order', () => {
    const id = randomUUID();
    const params = { created_by: 'alice@example.invalid', notes: 'a|b', source_session_id: 's1' };
    const token = intakeIdempotencyToken(id, params);
    expect(token).toMatch(/^[a-f0-9]{64}$/);
    expect(intakeIdempotencyToken(id, { source_session_id: 's1', notes: 'a|b', created_by: params.created_by })).toBe(
      token
    );
    expect(intakeIdempotencyToken(randomUUID(), params)).not.toBe(token);
    expect(intakeIdempotencyToken(id, { ...params, created_by: 'bob@example.invalid' })).not.toBe(token);
    expect(intakeIdempotencyToken(id, { ...params, notes: 'a' })).not.toBe(token);
    expect(intakeIdempotencyToken(id, { ...params, source_session_id: 's2' })).not.toBe(token);
  });

  it('validates workspace ingest and never accepts a client-supplied created_by field', () => {
    const ok = validateIngestInput('ingest', {
      exampleId: 'ws_sess_1',
      sourceKind: 'agent_turns',
      sourceSessionId: 'sess-abc-123',
      sourceRevision,
      label: 'partly',
      workType: 'sql',
      suiteGoal: 'Test join logic',
      notes: 'Missed null check',
      created_by: 'spoofed@evil.invalid',
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect('created_by' in ok.value).toBe(false);
      expect('createdBy' in ok.value).toBe(false);
    }

    const badKind = validateIngestInput('ingest', {
      exampleId: 'ws_sess_1',
      sourceKind: 'claude_code',
      sourceSessionId: 'sess-abc-123',
      label: 'good',
    });
    expect(badKind.ok).toBe(false);
  });

  it('refuses generate when confirmed !== true (400) or when previewDigest drifts (409)', () => {
    const previewA = previewCost({
      tasks: 1,
      attempts: 1,
      model: 'anthropic/cat.cap_gateway.coding_default',
      prices: SAMPLE_PRICES,
      history: SAMPLE_HISTORY,
    });
    const digestA = previewDigestOf(previewA);

    const unconfirmed = validateGenerateInput('generate', {
      confirmed: false,
      previewDigest: digestA,
      primaryExampleId: 'ex_1',
      exampleIds: ['ex_1'],
      taskSlug: 'fix-bug-1',
      model: 'anthropic/cat.cap_gateway.coding_default',
    });
    expect(unconfirmed.ok).toBe(false);
    if (!unconfirmed.ok) expect(unconfirmed.status).toBe(400);

    const valid = validateGenerateInput('generate', {
      confirmed: true,
      previewDigest: digestA,
      primaryExampleId: 'ex_1',
      exampleIds: ['ex_2'],
      taskSlug: 'fix-bug-1',
      model: 'anthropic/cat.cap_gateway.coding_default',
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) expect(valid.value.exampleIds).toEqual(['ex_1', 'ex_2']);

    expect(verifyPreviewDigest(digestA, previewA)).toBeNull();

    const previewDrifted = previewCost({
      tasks: 1,
      attempts: 1,
      model: 'anthropic/cat.cap_gateway.coding_default',
      prices: {},
      history: SAMPLE_HISTORY,
    });
    const conflict = verifyPreviewDigest(digestA, previewDrifted);
    expect(conflict).not.toBeNull();
    expect(conflict?.status).toBe(409);
    expect(conflict?.error).toContain('cost preview changed');
  });
});

describe('S6b YAML pricing and Job log parsers', () => {
  it('parses valid plain prices.yaml and ignores incomplete or commented entries', () => {
    const yaml = `
# Synthetic environment fitted prices (never vendor list prices)
synthetic-model-a:
  input: 2.5
  cache_read: 0.25
  output: 12.5
  kind: fitted
  source: "synthetic fixture"

incomplete-model:
  input: 1.0
  output: 2.0
`;
    const parsed = parsePricesYaml(yaml);
    expect(Object.keys(parsed)).toEqual(['synthetic-model-a']);
    expect(parsed['synthetic-model-a']).toEqual({
      input: 2.5,
      cache_read: 0.25,
      output: 12.5,
      kind: 'fitted',
      source: 'synthetic fixture',
    });
  });

  it('parses benchmark_gen.py stdout summary line', () => {
    const logs = [
      'Running harbor generation...',
      'gen_id=gen-abc123 task_slug=fix-null-check status=passed proof_passed=True advisories=2',
    ].join('\n');
    expect(parseGenerateLogs(logs)).toEqual({
      genId: 'gen-abc123',
      taskSlug: 'fix-null-check',
      status: 'passed',
      proofPassed: true,
      advisories: 2,
    });
    expect(parseGenerateLogs('no summary here')).toBeNull();
  });

  it('parses proof_json, per-point proof lines, failed proof reasons, metrics with unit/range, and verify: oracle off disk during run_suite', () => {
    const richLogs = [
      'Starting proof...',
      'verify: oracle off disk during run_suite (checked 3 hidden paths)',
      'proof_json={"good":{"reward":1.0,"integrity":1.0},"weak":{"reward":0.0,"integrity":1.0},"nop":{"reward":0.0,"integrity":1.0},"integrity":"pass"}',
      'proof_id=proof-struct-9 task_slug=structure-docking status=passed proof_passed=True advisories=0',
      'metrics_json=[{"name":"tm_score","description":"TM score","tests":["test_tm"],"good":0.91,"weak":0.42,"nop":0.0,"range":[0,1]},{"name":"rmsd_angstrom","description":"RMSD","tests":["test_rmsd"],"good":1.2,"weak":4.5,"nop":11.0,"unit":"Å","range":[0,20]}]',
    ].join('\n');

    const parsed = parseGenerateLogs(richLogs);
    expect(parsed).not.toBeNull();
    expect(parsed?.genId).toBe('proof-struct-9');
    expect(parsed?.proofPassed).toBe(true);
    expect(parsed?.oracleOffDiskLine).toBe('verify: oracle off disk during run_suite (checked 3 hidden paths)');
    expect(parsed?.proofPoints).toEqual({
      good: { status: 'pass', reward: 1, integrity: 1 },
      weak: { status: 'pass', reward: 0, integrity: 1 },
      nop: { status: 'pass', reward: 0, integrity: 1 },
      integrity: 'pass',
    });
    expect(parsed?.metrics).toEqual([
      {
        name: 'tm_score',
        description: 'TM score',
        tests: ['test_tm'],
        good: 0.91,
        weak: 0.42,
        nop: 0,
        range: [0, 1],
      },
      {
        name: 'rmsd_angstrom',
        description: 'RMSD',
        tests: ['test_rmsd'],
        good: 1.2,
        weak: 4.5,
        nop: 11,
        unit: 'Å',
        range: [0, 20],
      },
    ]);

    // Failed proof log with per-point lines + _format_failed_proof_reason error line + NO oracle-off-disk line
    const failedLogs = [
      'proof_point=good reward=1.0 integrity=1.0',
      'proof_point=nop reward=0.0 integrity=1.0',
      'gen_integrity=hack',
      'proof_id=proof-struct-10 task_slug=structure-docking status=failed_proof proof_passed=False advisories=1',
      'RuntimeError: proof failed for structure-docking (proof-struct-10): weak: scored 1, expected < 1; nop: integrity is 0, expected >= 1',
    ].join('\n');
    const parsedFail = parseGenerateLogs(failedLogs);
    expect(parsedFail?.proofPassed).toBe(false);
    expect(parsedFail?.oracleOffDiskLine).toBeUndefined();
    expect(parsedFail?.proofPoints?.good).toEqual({ status: 'pass', reward: 1, integrity: 1 });
    expect(parsedFail?.proofPoints?.weak.status).toBe('fail');
    expect(parsedFail?.proofPoints?.weak.reward).toBe(1);
    expect(parsedFail?.proofPoints?.nop.status).toBe('fail');
    expect(parsedFail?.proofPoints?.integrity).toBe('fail');
    expect(parsedFail?.proofErrors).toEqual(['weak: scored 1, expected < 1', 'nop: integrity is 0, expected >= 1']);

    // proof_json with explicit integrity=fail / 0 / false must mark integrity as 'fail'
    const jsonIntFail = parseGenerateLogs(
      [
        'proof_json={"good":{"reward":1.0,"integrity":0.0},"nop":{"reward":0.0,"integrity":1.0},"integrity":"fail"}',
        'proof_id=proof-struct-11 task_slug=structure-docking status=failed_proof proof_passed=False advisories=0',
      ].join('\n')
    );
    expect(jsonIntFail?.proofPoints?.integrity).toBe('fail');
  });

  it('PS4: marks proof_json good point as fail when reward=1.0 and integrity=0.0', () => {
    const parsed = parseGenerateLogs(
      [
        'proof_json={"good":{"reward":1.0,"integrity":0.0}}',
        'proof_id=proof-ps4-01 task_slug=ps4-task status=failed_proof proof_passed=False advisories=0',
      ].join('\n')
    );
    expect(parsed?.proofPoints?.good.status).toBe('fail');
    expect(parsed?.proofPoints?.good.reward).toBe(1);
    expect(parsed?.proofPoints?.good.integrity).toBe(0);
  });

  it('parses session_intake.py --ingest stdout JSON summary', () => {
    const logs = [
      'Starting intake...',
      JSON.stringify({
        example_id: 'ex_01',
        source_kind: 'claude_code',
        harness: 'claude-code',
        label: 'good',
        step_count: 14,
        volume_path: '/Volumes/cat/cap_evals/benchmark_sessions/ex_01',
        trajectory_sha256: 'a'.repeat(64),
      }),
    ].join('\n');
    expect(parseIntakeLogs(logs)).toEqual({
      exampleId: 'ex_01',
      sourceKind: 'claude_code',
      harness: 'claude-code',
      label: 'good',
      stepCount: 14,
      volumePath: '/Volumes/cat/cap_evals/benchmark_sessions/ex_01',
      trajectorySha256: 'a'.repeat(64),
    });
  });
});

describe('S6b OBO permission checks before starting Jobs (/ingest and /generate)', () => {
  it('/ingest refuses with 403 when the user lacks SELECT on the session source table', async () => {
    const runSql = vi
      .fn()
      .mockRejectedValue(new Error('a statement failed: PERMISSION_DENIED User does not have SELECT on table'));
    await expect(
      assertCanReadSession(runSql, {
        sourceKind: 'agent_turns',
        table: 'example_cat.cap_traces.agent_turns',
        sessionId: 'sess-secret-1',
        sourceRevision,
      })
    ).rejects.toMatchObject({ status: 403 });
  });

  it('/ingest refuses with 404 when the named session does not exist for the user', async () => {
    const runSql = vi.fn().mockResolvedValue([]);
    await expect(
      assertCanReadSession(runSql, {
        sourceKind: 'session_review',
        table: 'example_cat.cap_evals.session_review',
        sessionId: 'sess-missing-9',
        sourceRevision,
      })
    ).rejects.toMatchObject({ status: 404 });
  });

  it('/ingest allows when the user can read the session using named parameters and returns nothing', async () => {
    const turnsSql = vi.fn().mockResolvedValue([[sourceRevision]]);
    const resTurns = await assertCanReadSession(turnsSql, {
      sourceKind: 'agent_turns',
      table: 'example_cat.cap_traces.agent_turns',
      sessionId: 'sess-ok-1',
      sourceRevision,
    });
    expect(resTurns).toBeUndefined();
    expect(turnsSql).toHaveBeenCalledWith(
      expect.stringContaining('WHERE client_session_id = :sid GROUP BY client_session_id'),
      {
        tbl: 'example_cat.cap_traces.agent_turns',
        sid: 'sess-ok-1',
      }
    );

    expect(turnsSql.mock.calls[0][0]).toContain(SESSION_TURN_JSON);
    const reviewSql = vi.fn().mockResolvedValue([[sourceRevision]]);
    const resReview = await assertCanReadSession(reviewSql, {
      sourceKind: 'session_review',
      table: 'example_cat.cap_evals.session_review',
      sessionId: 'sess-ok-2',
      sourceRevision,
    });
    expect(resReview).toBeUndefined();
    expect(reviewSql).toHaveBeenCalledWith(
      expect.stringContaining("WHERE get_json_object(inputs, '$.session_id') = :sid ORDER BY"),
      { tbl: 'example_cat.cap_evals.session_review', sid: 'sess-ok-2' }
    );
    expect(reviewSql.mock.calls[0][0]).toContain('sha2(inputs, 256) ASC LIMIT 1');
  });

  it('/generate refuses with 403 when the user lacks SELECT on benchmark_examples', async () => {
    const runSql = vi
      .fn()
      .mockRejectedValue(new Error('a statement failed: INSUFFICIENT_PRIVILEGES User does not have SELECT'));
    await expect(
      assertCanReadActiveExamples(runSql, {
        table: 'example_cat.cap_evals.benchmark_examples',
        exampleIds: ['ex_1'],
      })
    ).rejects.toMatchObject({ status: 403 });
  });

  it('/generate refuses with 404 on unknown or inactive example ids', async () => {
    const unknownSql = vi.fn().mockResolvedValue([]);
    await expect(
      assertCanReadActiveExamples(unknownSql, {
        table: 'example_cat.cap_evals.benchmark_examples',
        exampleIds: ['ex_unknown'],
      })
    ).rejects.toMatchObject({ status: 404 });

    // Primary active, paired example inactive (filtered out by WHERE active = true): whole request refused.
    const partialSql = vi.fn().mockResolvedValue([['ex_active']]);
    let caught: unknown = null;
    try {
      await assertCanReadActiveExamples(partialSql, {
        table: 'example_cat.cap_evals.benchmark_examples',
        exampleIds: ['ex_active', 'ex_inactive'],
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Refused);
    expect((caught as Refused).status).toBe(404);
    expect((caught as Refused).message).toContain('ex_inactive');
  });

  it('/generate allows when every requested id is an active row readable by the user', async () => {
    const runSql = vi.fn().mockResolvedValue([['ex_1'], ['ex_2']]);
    const res = await assertCanReadActiveExamples(runSql, {
      table: 'example_cat.cap_evals.benchmark_examples',
      exampleIds: ['ex_1', 'ex_2'],
    });
    expect(res).toBeUndefined();
    expect(runSql).toHaveBeenCalledWith(
      'SELECT example_id FROM IDENTIFIER(:tbl) WHERE active = true ' +
        'AND (retention_expires_at IS NULL OR retention_expires_at > current_timestamp()) AND example_id IN (:id0, :id1)',
      { tbl: 'example_cat.cap_evals.benchmark_examples', id0: 'ex_1', id1: 'ex_2' }
    );
  });

  it('refuses a pair with an expired active example but still reserves its ID until retention runs', async () => {
    const table = 'example_cat.cap_evals.benchmark_examples';
    const runSql = vi
      .fn()
      .mockResolvedValueOnce([['valid']])
      .mockResolvedValueOnce([['1']]);
    await expect(
      assertCanReadActiveExamples(runSql, { table, exampleIds: ['valid', 'expired'] })
    ).rejects.toMatchObject({
      status: 404,
      message: `active example(s) not found in ${table}: expired`,
    });
    expect(runSql.mock.calls[0][0]).toContain('retention_expires_at > current_timestamp()');
    await expect(assertExampleIdAvailable(runSql, { table, exampleId: 'expired' })).rejects.toMatchObject({
      status: 409,
    });
    expect(runSql.mock.calls[1][0]).not.toContain('retention_expires_at');
  });

  it('shows a freshly ingested active example (NULL adopted_at/retention_expires_at, created_by set) in the examples list and admits it at /generate', async () => {
    const table = 'example_cat.cap_evals.benchmark_examples';
    const listSql = vi
      .fn()
      .mockResolvedValue([
        [
          's6b_proof_syn_02',
          'claude_code',
          'claude-code',
          'good',
          'Synthetic Release H S6b proof',
          'bug-fix',
          'synthetic proof upload, safe to delete',
          '/Volumes/example_cat/cap_evals/benchmark_sessions/s6b_proof_syn_02',
          '3',
          '2026-11-30T01:20:00+00:00',
          'admin@example.invalid',
          null,
          null,
        ],
      ]);

    const examples = await listActiveExamples(listSql, table);
    expect(listSql).toHaveBeenCalledWith(
      'SELECT example_id, source_kind, harness, label, suite_goal, work_type, notes, volume_path, ' +
        'CAST(step_count AS STRING), CAST(created_at AS STRING), created_by, ' +
        "CAST(adopted_at AS STRING), replace(date_format(retention_expires_at, 'yyyy-MM-dd HH:mm:ss.SSSXXX'), ' ', 'T') " +
        'FROM IDENTIFIER(:tbl) WHERE active = true AND (retention_expires_at IS NULL OR retention_expires_at > current_timestamp()) ' +
        'ORDER BY created_at DESC LIMIT 200',
      { tbl: table }
    );
    expect(examples).toEqual([
      {
        exampleId: 's6b_proof_syn_02',
        sourceKind: 'claude_code',
        harness: 'claude-code',
        label: 'good',
        suiteGoal: 'Synthetic Release H S6b proof',
        workType: 'bug-fix',
        notes: 'synthetic proof upload, safe to delete',
        volumePath: '/Volumes/example_cat/cap_evals/benchmark_sessions/s6b_proof_syn_02',
        stepCount: 3,
        createdAt: '2026-11-30T01:20:00+00:00',
        createdBy: 'admin@example.invalid',
        adoptedAt: null,
        retentionExpiresAt: null,
      },
    ]);

    const genSql = vi.fn().mockResolvedValue([[examples[0].exampleId]]);
    await expect(
      assertCanReadActiveExamples(genSql, { table, exampleIds: [examples[0].exampleId] })
    ).resolves.toBeUndefined();
  });
});

const SAMPLE_RELEASE = 'a'.repeat(64);
const SAMPLE_DIGEST = 'b'.repeat(64);

function encodeInstallRecord(obj: Record<string, unknown>): { content: string } {
  return { content: Buffer.from(JSON.stringify(obj), 'utf8').toString('base64') };
}

describe('PR-I1 P0-2 install record and applied prices.yaml resolution', () => {
  it('handles version 0 install (inputs_digest absent/null) without querying any volume path', async () => {
    const runSql = vi.fn();
    const exportWorkspace = vi
      .fn()
      .mockResolvedValue(encodeInstallRecord({ release: SAMPLE_RELEASE, status: 'finished', inputs_digest: null }));

    const res = await loadPricesAsUser({
      catalog: 'example_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap-kit/',
      runSql,
      exportWorkspace,
    });

    expect(exportWorkspace).toHaveBeenCalledWith('/Workspace/cap-kit/.cap-deploy/install.json');
    expect(runSql).not.toHaveBeenCalled();
    expect(res).toEqual({
      prices: {},
      installBaseRelease: SAMPLE_RELEASE,
      installInputsDigest: null,
      note: 'No prices.yaml applied yet (version 0 install)',
      warning: null,
    });
  });

  it('loads prices.yaml from /Volumes/<cat>/cap_ops/inputs/<env>/<inputs_digest>/... post-apply', async () => {
    const yaml = `
synthetic-model-a:
  input: 2.0
  cache_read: 0.2
  output: 10.0
  kind: fitted
  source: synthetic-fixture
`;
    const runSql = vi.fn().mockResolvedValue([[yaml]]);
    const exportWorkspace = vi.fn().mockResolvedValue(
      encodeInstallRecord({
        release: SAMPLE_RELEASE,
        status: 'finished',
        inputs_digest: SAMPLE_DIGEST,
      })
    );

    const res = await loadPricesAsUser({
      catalog: 'example_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap-kit',
      runSql,
      exportWorkspace,
    });

    expect(runSql).toHaveBeenCalledTimes(1);
    expect(runSql).toHaveBeenCalledWith(
      `SELECT value FROM read_files('/Volumes/example_cat/cap_ops/inputs/prod/${SAMPLE_DIGEST}/evals/harbor/envs/prod/prices.yaml', format => 'text', wholeText => true) LIMIT 1`
    );
    expect(res.installBaseRelease).toBe(SAMPLE_RELEASE);
    expect(res.installInputsDigest).toBe(SAMPLE_DIGEST);
    expect(res.note).toBeNull();
    expect(res.warning).toBeNull();
    expect(res.prices['synthetic-model-a']).toEqual({
      input: 2.0,
      cache_read: 0.2,
      output: 10.0,
      kind: 'fitted',
      source: 'synthetic-fixture',
    });
  });

  it('treats PATH_NOT_FOUND in applied inputs as normal unknown pricing with no warning', async () => {
    const runSql = vi
      .fn()
      .mockRejectedValue(new Error('a statement failed: PATH_NOT_FOUND Path does not exist: prices.yaml'));
    const exportWorkspace = vi
      .fn()
      .mockResolvedValue(
        encodeInstallRecord({ release: SAMPLE_RELEASE, status: 'finished', inputs_digest: SAMPLE_DIGEST })
      );

    const res = await loadPricesAsUser({
      catalog: 'example_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap-kit',
      runSql,
      exportWorkspace,
    });

    expect(res).toEqual({
      prices: {},
      installBaseRelease: SAMPLE_RELEASE,
      installInputsDigest: SAMPLE_DIGEST,
      note: null,
      warning: null,
    });
  });

  it('surfaces a clear READ_VOLUME warning on PERMISSION_DENIED instead of swallowing', async () => {
    const runSql = vi
      .fn()
      .mockRejectedValue(new Error('a statement failed: PERMISSION_DENIED User does not have READ VOLUME'));
    const exportWorkspace = vi
      .fn()
      .mockResolvedValue(
        encodeInstallRecord({ release: SAMPLE_RELEASE, status: 'finished', inputs_digest: SAMPLE_DIGEST })
      );

    const res = await loadPricesAsUser({
      catalog: 'example_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap-kit',
      runSql,
      exportWorkspace,
    });

    expect(res.prices).toEqual({});
    expect(res.note).toBeNull();
    expect(res.warning).toContain('READ_VOLUME');
    expect(res.warning).toContain('example_cat.cap_ops.inputs');
  });

  it('refuses malformed non-SHA inputs_digest without executing SQL', async () => {
    const runSql = vi.fn();
    const exportWorkspace = vi
      .fn()
      .mockResolvedValue(encodeInstallRecord({ release: SAMPLE_RELEASE, status: 'finished', inputs_digest: '../etc' }));

    const res = await loadPricesAsUser({
      catalog: 'example_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap-kit',
      runSql,
      exportWorkspace,
    });

    expect(runSql).not.toHaveBeenCalled();
    expect(res.prices).toEqual({});
    expect(res.warning).toMatch(/invalid inputs_digest/i);
  });

  it('returns null install refs when install.json does not exist yet', async () => {
    const runSql = vi.fn();
    const exportWorkspace = vi.fn().mockRejectedValue(new Error('RESOURCE_DOES_NOT_EXIST: Path does not exist'));
    const res = await loadPricesAsUser({
      catalog: 'example_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap-kit',
      runSql,
      exportWorkspace,
    });
    expect(runSql).not.toHaveBeenCalled();
    expect(res).toEqual({
      prices: {},
      installBaseRelease: null,
      installInputsDigest: null,
      note: 'No prices.yaml applied yet (version 0 install)',
      warning: null,
    });
  });
});

describe('PR-I1 P1 #1, #8, #9 unit guards', () => {
  it('assertCanAccessBenchmarks checks OBO SELECT on benchmark_examples and returns 403 on PERMISSION_DENIED', async () => {
    const deniedSql = vi.fn().mockRejectedValue(new Error('a statement failed: PERMISSION_DENIED User lacks SELECT'));
    await expect(
      assertCanAccessBenchmarks(deniedSql, 'example_cat.cap_evals.benchmark_examples')
    ).rejects.toMatchObject({
      status: 403,
    });

    const okSql = vi.fn().mockResolvedValue([['1']]);
    await expect(assertCanAccessBenchmarks(okSql, 'example_cat.cap_evals.benchmark_examples')).resolves.toBeUndefined();
    expect(okSql).toHaveBeenCalledWith('SELECT 1 FROM IDENTIFIER(:tbl) LIMIT 1', {
      tbl: 'example_cat.cap_evals.benchmark_examples',
    });
  });

  it('scrubRunParams and toRunView remove notes and source_session_id while preserving non-sensitive params', () => {
    expect(
      scrubRunParams({
        example_id: 'session-42',
        source_session_id: `v1~${sessionKey('session-42')}~${sourceRevision}`,
        created_by: 'analyst@example.invalid',
      })
    ).toEqual({ created_by: 'analyst@example.invalid' });
    expect(
      scrubRunParams({
        source_session_id: 'Private/Session-42',
        example_id: 'private-session-42-2',
        suite_goal: 'Imported Private/Session-42',
        work_type: 'coding',
      })
    ).toEqual({ work_type: 'coding' });
    expect(
      scrubRunParams({
        example_id: 'ex_1',
        notes: 'sensitive prompt notes',
        source_session_id: 'sess-private-99',
        suite_goal: 'Try password=synthetic-field',
        work_type: 'bug-fix',
      })
    ).toEqual({
      example_id: 'ex_1',
      suite_goal: 'Try password=[REDACTED]',
      work_type: 'bug-fix',
    });

    const view = toRunView(
      {
        run_id: 42,
        run_page_url: 'https://example.cloud.databricks.com/jobs/1/runs/42',
        start_time: 1700000000000,
        status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
        job_parameters: [
          { name: 'example_id', value: 'ex_1' },
          { name: 'notes', value: 'contains sensitive notes' },
          { name: 'source_session_id', value: 'sess-secret-123' },
        ],
      },
      'intake'
    );
    expect(view.params).toEqual({ example_id: 'ex_1' });
    expect('notes' in view.params).toBe(false);
    expect('source_session_id' in view.params).toBe(false);
  });

  it('assertExampleIdAvailable refuses 409 when active row exists and 403 on PERMISSION_DENIED', async () => {
    const dupSql = vi.fn().mockResolvedValue([['1']]);
    await expect(
      assertExampleIdAvailable(dupSql, { table: 'example_cat.cap_evals.benchmark_examples', exampleId: 'ex_dup' })
    ).rejects.toMatchObject({ status: 409 });
    expect(dupSql).toHaveBeenCalledWith(
      'SELECT 1 FROM IDENTIFIER(:tbl) WHERE example_id = :id AND active = true LIMIT 1',
      { tbl: 'example_cat.cap_evals.benchmark_examples', id: 'ex_dup' }
    );

    const deniedSql = vi.fn().mockRejectedValue(new Error('PERMISSION_DENIED'));
    await expect(
      assertExampleIdAvailable(deniedSql, { table: 'example_cat.cap_evals.benchmark_examples', exampleId: 'ex_ok' })
    ).rejects.toMatchObject({ status: 403 });

    const freeSql = vi.fn().mockResolvedValue([]);
    await expect(
      assertExampleIdAvailable(freeSql, { table: 'example_cat.cap_evals.benchmark_examples', exampleId: 'ex_new' })
    ).resolves.toBeUndefined();
  });

  it('SESSION_REVIEW_LIST_SQL coalesces $.harness/$.coding_agent and $.signals.models[0]/$.model', () => {
    expect(SESSION_REVIEW_LIST_SQL).toContain(
      "coalesce(get_json_object(inputs, '$.harness'), get_json_object(inputs, '$.coding_agent'))"
    );
    expect(SESSION_REVIEW_LIST_SQL).toContain(
      "coalesce(get_json_object(inputs, '$.signals.models[0]'), get_json_object(inputs, '$.model'))"
    );
  });
});

type RouteHandler = (req: Request, res: Response) => void | Promise<void>;

function createTestRouter() {
  const routes = new Map<string, RouteHandler>();
  const appPartial: Partial<Application> = {};
  const app = appPartial as Application;
  Object.defineProperty(appPartial, 'get', {
    value: (path: string, handler: RouteHandler) => {
      routes.set(`GET ${path}`, handler);
      return app;
    },
  });
  Object.defineProperty(appPartial, 'post', {
    value: (path: string, handler: RouteHandler) => {
      routes.set(`POST ${path}`, handler);
      return app;
    },
  });

  const invoke = async (
    method: 'GET' | 'POST',
    path: string,
    opts: {
      params?: Record<string, string>;
      query?: Record<string, string>;
      headers?: Record<string, string>;
      body?: unknown;
      contentType?: string;
    } = {}
  ): Promise<{ status: number; json: unknown }> => {
    const handler = routes.get(`${method} ${path}`);
    if (!handler) throw new Error(`Route not registered: ${method} ${path}`);
    const lowerHeaders = Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const req = Readable.from([]) as Request;
    Object.assign(req, {
      params: opts.params ?? {},
      query: opts.query ?? {},
      body: opts.body,
      header: ((name: string) => lowerHeaders[name.toLowerCase()]) as Request['header'],
      is: (type: string): string | false =>
        opts.contentType ? (opts.contentType.includes(type) ? type : false) : type,
    });

    let statusCode = 200;
    let payload: unknown;
    const resPartial: Partial<Response> = {
      setHeader() {
        return res;
      },
      status(code: number) {
        statusCode = code;
        return res;
      },
      json(body: unknown) {
        payload = body;
        return res;
      },
    };
    const res = resPartial as Response;

    await handler(req, res);
    return { status: statusCode, json: payload };
  };

  return { app, invoke };
}

function sqlSucceeded(rows: Array<Array<string | null>>) {
  return { status: { state: 'SUCCEEDED' }, result: { data_array: rows } };
}

function sqlFailed(errorCode: string, message: string) {
  return { status: { state: 'FAILED', error: { error_code: errorCode, message } } };
}

interface MockRequestArg {
  path: string;
  query?: Record<string, string>;
  payload?: { statement?: string };
}

describe('PR-I1 Express route wiring (authz, TOCTOU, prices.yaml, sessions)', () => {
  const env = {
    catalog: 'example_cat',
    kitFolder: '/Workspace/cap-kit',
    target: 'prod',
    probeAppId: '',
    workspaceId: '7474655965767547',
    workspaceUrl: 'https://example.cloud.databricks.com',
    warehouse: 'wh-123',
  };

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    getExecutionContextMock.mockReset();
    getCallerContextMock.mockReset();
  });

  it.each(['RUNNING', 'FAILED'])('checks the last benchmark access poll (%s) in the caller context', async (state) => {
    vi.useFakeTimers();
    const id = '01ef1234-5678-9abc-def0-123456789abc';
    const path = `/api/2.0/sql/statements/${id}`;
    let polls = 0;
    const userRequest = vi.fn(({ method }: { method: string; path: string }) => {
      if (method === 'GET' && ++polls === 20 && state === 'FAILED') {
        return sqlFailed('PERMISSION_DENIED', 'denied');
      }
      return { status: { state: 'RUNNING' }, statement_id: id };
    });
    const appRequest = vi.fn();
    const { app, invoke } = createTestRouter();
    registerBenchmarks(
      app,
      async (_req, fn) => {
        getExecutionContextMock.mockReturnValue({ client: { apiClient: { request: userRequest } } });
        try {
          return await fn();
        } finally {
          getExecutionContextMock.mockReturnValue({ client: { apiClient: { request: appRequest } } });
        }
      },
      env
    );

    const response = invoke('GET', '/api/cc/benchmarks/runs/:run', { params: { run: '777' } });
    await vi.advanceTimersByTimeAsync(40_000);
    const result = await response;
    expect(polls).toBe(20);
    expect(appRequest).not.toHaveBeenCalled();
    expect(userRequest.mock.calls[0][0]).toMatchObject({
      method: 'POST',
      path: '/api/2.0/sql/statements',
      payload: { statement: 'SELECT 1 FROM IDENTIFIER(:tbl) LIMIT 1', wait_timeout: '30s' },
    });
    if (state === 'FAILED') {
      expect(result.status).toBe(403);
      expect(userRequest).toHaveBeenCalledTimes(21);
    } else {
      expect(result).toEqual({ status: 502, json: { error: 'a statement took over a minute: try again' } });
      expect(userRequest).toHaveBeenCalledTimes(22);
      expect(userRequest).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'POST', path: `${path}/cancel` }));
    }
  });

  it('leaves a pending approver check alone on timeout', async () => {
    vi.useFakeTimers();
    const request = vi
      .fn<(arg: MockRequestArg) => Promise<unknown>>()
      .mockResolvedValueOnce(sqlSucceeded([['alice@example.invalid']]))
      .mockResolvedValue({ status: { state: 'PENDING' }, statement_id: '01ef1234-5678-9abc-def0-123456789abc' });
    getExecutionContextMock.mockReturnValue({ client: { apiClient: { request } } });
    const { app, invoke } = createTestRouter();
    registerBenchmarks(app, async (_req, fn) => fn(), env);
    const response = invoke('POST', '/api/cc/benchmarks/ingest', {
      headers: { 'x-cc-action': 'ingest' },
      body: { exampleId: 'ex-1', sourceKind: 'agent_turns', sourceSessionId: 's1', sourceRevision, label: 'good' },
    });
    await vi.advanceTimersByTimeAsync(40_000);
    expect((await response).status).toBe(503);
    expect(request.mock.calls[1][0].payload?.statement).toContain('is_account_group_member');
    expect(request).toHaveBeenCalledTimes(22);
    expect(request).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'GET' }));
  });

  it.each(['agent_turns', 'session_review'])(
    'blocks copies of the %s session ID before any Job request',
    async (sourceKind) => {
      const request = vi.fn();
      getExecutionContextMock.mockReturnValue({ client: { apiClient: { request } } });
      const { app, invoke } = createTestRouter();
      registerBenchmarks(app, async (_req, fn) => fn(), env);
      for (const field of ['exampleId', 'workType', 'notes', 'suiteGoal']) {
        const response = await invoke('POST', '/api/cc/benchmarks/ingest', {
          headers: { 'x-cc-action': 'ingest' },
          body: {
            exampleId: 'ex-neutral',
            sourceKind,
            sourceSessionId: 'client-trace-24',
            sourceRevision,
            label: 'partly',
            [field]: 'client-trace-24',
          },
        });
        expect(response.status).toBe(400);
        expect(JSON.stringify(response.json)).not.toContain('client-trace-24');
      }
      expect(request).not.toHaveBeenCalled();
    }
  );

  it.each(['agent_turns', 'session_review'])(
    'refuses unbound or changed %s selections before dispatch',
    async (sourceKind) => {
      const { app, invoke } = createTestRouter();
      const request = vi.fn(({ path, payload }: MockRequestArg) => {
        const stmt = payload?.statement ?? '';
        if (path !== '/api/2.0/sql/statements') throw new Error('Unexpected dispatch');
        if (stmt === 'SELECT current_user()') return sqlSucceeded([['caller@example.invalid']]);
        if (stmt.includes('is_account_group_member')) return sqlSucceeded([['true']]);
        if (stmt.includes('= :sid')) return sqlSucceeded([['e'.repeat(64)]]);
        return sqlSucceeded([]);
      });
      getExecutionContextMock.mockReturnValue({ client: { apiClient: { request } } });
      registerBenchmarks(app, async (_req, fn) => fn(), env);
      const submit = (revision: unknown) =>
        invoke('POST', '/api/cc/benchmarks/ingest', {
          headers: { 'x-cc-action': 'ingest' },
          body: {
            exampleId: 'ex-1',
            sourceKind,
            sourceSessionId: 'private-session',
            sourceRevision: revision,
            label: 'good',
          },
        });
      for (const bad of [undefined, null, 7, '', 'A'.repeat(64), 'a'.repeat(63), sourceRevision + ' ']) {
        expect((await submit(bad)).status).toBe(400);
      }
      expect(request).not.toHaveBeenCalled();
      const changed = await submit(sourceRevision);
      expect(changed.status).toBe(409);
      expect(JSON.stringify(changed.json)).not.toContain('private-session');
      const check = request.mock.calls[request.mock.calls.length - 1][0].payload?.statement;
      expect(check).toContain(`v1|${sourceKind}|`);
      expect(check).toContain('sha2(current_user(), 256)');
      expect(check).not.toContain('private-session');
      expect(request.mock.calls.every(([r]) => r.path === '/api/2.0/sql/statements')).toBe(true);
    }
  );

  it.each(['agent_turns', 'session_review'])(
    'looks up an older %s selection by hash under the caller',
    async (sourceKind) => {
      const key = sessionKey('private-session');
      const request = vi
        .fn<(arg: MockRequestArg) => Promise<unknown>>()
        .mockResolvedValue(sqlSucceeded([['private-session', 'codex', 'model', '2', null, sourceRevision]]));
      getExecutionContextMock.mockReturnValue({ client: { apiClient: { request } } });
      const { app, invoke } = createTestRouter();
      registerBenchmarks(app, async (_req, fn) => fn(), env);
      const badQueries: Record<string, string>[] = [
        { sourceKind },
        { sessionKey: key },
        { sourceKind, sessionKey: 'private-session' },
      ];
      for (const query of badQueries) {
        expect((await invoke('GET', '/api/cc/benchmarks/sessions', { query })).status).toBe(400);
      }
      expect(request).not.toHaveBeenCalled();
      const response = await invoke('GET', '/api/cc/benchmarks/sessions', { query: { sourceKind, sessionKey: key } });
      expect(response.json).toMatchObject({ sessions: [{ sourceKind, sourceRevision, sessionId: 'private-session' }] });
      expect(request).toHaveBeenCalledOnce();
      const sql = request.mock.calls[0][0].payload;
      expect(sql?.statement).toContain(' = :sessionKey');
      expect(sql).toMatchObject({
        parameters: [{ name: 'tbl' }, { name: 'sessionKey', type: 'STRING', value: key }],
      });
      expect(sql?.statement).toContain(`v1|${sourceKind}|`);
      expect(JSON.stringify(sql)).not.toContain('private-session');
    }
  );

  it('recovers a lost /ingest response through Jobs and rechecks OBO access on every attempt', async () => {
    let approver = true;
    let readable = true;
    let canWatch = true;
    const starts: { job_parameters: Record<string, string>; idempotency_token?: string }[] = [];
    const request = vi.fn(({ path, payload }: MockRequestArg) => {
      if (path === '/api/2.0/sql/statements') {
        const stmt = payload?.statement;
        if (stmt === 'SELECT current_user()') return sqlSucceeded([['alice@example.invalid']]);
        if (stmt?.includes('is_account_group_member')) return sqlSucceeded([[String(approver)]]);
        if (stmt === 'SELECT 1 FROM IDENTIFIER(:tbl) LIMIT 1')
          return canWatch ? sqlSucceeded([]) : sqlFailed('PERMISSION_DENIED', 'denied');
        if (stmt?.includes('client_session_id = :sid')) return sqlSucceeded(readable ? [[sourceRevision]] : []);
      }
      if (path === '/api/2.2/jobs/list') return { jobs: [{ job_id: 901, settings: { name: 'cap-benchmark-intake' } }] };
      if (path === '/api/2.2/jobs/run-now') {
        const start = payload as (typeof starts)[number];
        starts.push(start);
        if (starts.length === 1) throw new Error('Response lost after Jobs accepted run 777');
        return { run_id: start.idempotency_token === starts[0].idempotency_token ? 777 : 778 };
      }
      throw new Error(`Unexpected call: ${path}`);
    });
    getExecutionContextMock.mockReturnValue({ client: { apiClient: { request } } });
    const { app, invoke } = createTestRouter();
    registerBenchmarks(app, async (_req, fn) => fn(), env);
    const input = {
      exampleId: 'ex-1',
      sourceKind: 'agent_turns',
      sourceSessionId: 's1',
      sourceRevision,
      label: 'good',
    };
    const post = (body: Record<string, unknown>) =>
      invoke('POST', '/api/cc/benchmarks/ingest', { headers: { 'x-cc-action': 'ingest' }, body });
    const attempt = { ...input, intakeRequestId: randomUUID(), created_by: 'ignored@example.invalid' };
    expect((await post({ ...input, intakeRequestId: 'bad' })).status).toBe(400);
    expect(request).not.toHaveBeenCalled();
    expect((await post(attempt)).status).toBe(502);
    expect(await post({ ...attempt, sourceSessionId: ' s1 ' })).toEqual({
      status: 200,
      json: { run: 777, exampleId: 'ex-1' },
    });
    expect(starts).toHaveLength(2);
    expect(starts[0].idempotency_token).toMatch(/^[a-f0-9]{64}$/);
    expect(starts[1]).toEqual(starts[0]);
    expect(starts[0].job_parameters).toEqual({
      example_id: 'ex-1',
      source_kind: 'agent_turns',
      source_session_id: `v1~${sessionKey('s1')}~${sourceRevision}`,
      label: 'good',
      work_type: '',
      suite_goal: '',
      notes: '',
      created_by: 'alice@example.invalid',
    });

    approver = false;
    expect((await post(attempt)).status).toBe(403);
    approver = true;
    readable = false;
    expect((await post(attempt)).status).toBe(404);
    readable = true;
    canWatch = false;
    expect((await post(attempt)).status).toBe(403);
    expect(starts).toHaveLength(2);
    canWatch = true;
    expect((await post(input)).status).toBe(200);
    expect(starts[2]).not.toHaveProperty('idempotency_token');
  });

  it.each([
    [
      'claude_code',
      { type: 'user', sessionId: 'synthetic', message: { role: 'user', content: 'raw session content' } },
    ],
    [
      'codex',
      {
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'raw session content' }] },
      },
    ],
    ['mlflow', { data: { spans: [{ attributes: { 'mlflow.spanInputs': JSON.stringify('raw session content') } }] } }],
    ['agent_turns', null],
    ['session_review', null],
  ] as const)(
    'starts intake for %s with verified identity and returns just the registered summary',
    async (sourceKind, exported) => {
      const workspace = sourceKind === 'agent_turns' || sourceKind === 'session_review';
      const exampleId = 'example-' + sourceKind;
      const sid = workspace ? 'synthetic:session/01' : '';
      const body = Buffer.from(JSON.stringify(exported) + '\n');
      const caller = 'reviewer@example.invalid';
      const headers = { 'x-cc-action': workspace ? 'ingest' : 'upload' };
      const notes = 'Review password=synthetic-private-field';
      const suiteGoal = JSON.stringify({ task: 'Review', api_key: 'synthetic-private-field' });
      const userRequest = vi.fn(({ path, payload }: MockRequestArg) => {
        if (path !== '/api/2.0/sql/statements') throw new Error('Only SQL was expected');
        const stmt = payload?.statement ?? '';
        if (stmt === 'SELECT current_user()') return sqlSucceeded([[caller]]);
        if (stmt.includes('is_account_group_member')) return sqlSucceeded([['true']]);
        if (stmt.includes('= :sid')) return sqlSucceeded([[sourceRevision]]);
        return sqlSucceeded([]);
      });
      const appRequest = vi.fn(({ path, query }: MockRequestArg) => {
        if (path === '/api/2.2/jobs/list') {
          const name = query?.name;
          return { jobs: [{ job_id: name === 'cap-benchmark-intake' ? 901 : 902, settings: { name } }] };
        }
        if (path === '/api/2.2/jobs/run-now') return { run_id: 123 };
        if (path === '/api/2.2/jobs/runs/get')
          return {
            job_id: 901,
            status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
            tasks: [{ run_id: 124 }],
          };
        if (path === '/api/2.2/jobs/runs/get-output')
          return {
            logs:
              'private diagnostics\n' +
              JSON.stringify({
                example_id: exampleId,
                source_kind: sourceKind,
                label: 'partly',
                step_count: 3,
                trajectory_sha256: 'a'.repeat(64),
                volume_path: '/Volumes/example_cat/cap_evals/benchmark_sessions/' + exampleId,
              }),
          };
        throw new Error('Unexpected app request');
      });
      const put = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
      const authenticate = vi.fn();
      getCallerContextMock.mockReturnValue({ principal: { type: 'user' }, client: { config: { authenticate } } });
      const { app, invoke } = createTestRouter();
      registerBenchmarks(
        app,
        async (_req, fn) => {
          getExecutionContextMock.mockReturnValue({ client: { apiClient: { request: userRequest } } });
          try {
            return await fn();
          } finally {
            getExecutionContextMock.mockReturnValue({ client: { apiClient: { request: appRequest } } });
          }
        },
        env
      );

      const start = workspace
        ? await invoke('POST', '/api/cc/benchmarks/ingest', {
            headers,
            body: {
              exampleId,
              sourceKind,
              sourceSessionId: sid,
              sourceRevision,
              label: 'partly',
              notes,
              suiteGoal,
              created_by: 'spoof',
            },
          })
        : await invoke('POST', '/api/cc/benchmarks/upload', {
            headers,
            query: {
              example_id: exampleId,
              source_kind: sourceKind,
              label: 'partly',
              notes,
              suite_goal: suiteGoal,
              created_by: 'spoof',
            },
            body,
          });
      expect(start).toMatchObject({ status: 200, json: { run: 123, exampleId } });
      if (workspace) {
        expect(JSON.stringify(appRequest.mock.calls)).not.toContain(sid);
        const table = sourceKind === 'agent_turns' ? 'cap_traces.agent_turns' : 'cap_evals.session_review';
        expect(
          userRequest.mock.calls.find(([r]) => r.payload?.statement?.includes('= :sid'))?.[0].payload
        ).toMatchObject({
          parameters: [
            { name: 'tbl', value: 'example_cat.' + table },
            { name: 'sid', value: sid },
          ],
        });
        expect(put).not.toHaveBeenCalled();
      } else {
        const name = 'session.jsonl';
        expect(authenticate).toHaveBeenCalledOnce();
        expect(put).toHaveBeenCalledWith(
          expect.stringContaining('/cap_evals/upload_inbox/_staging/' + exampleId + '/' + name + '?'),
          expect.objectContaining({ method: 'PUT', body: new Uint8Array(body) })
        );
      }
      expect(appRequest.mock.calls[1][0]).toMatchObject({
        path: '/api/2.2/jobs/run-now',
        payload: {
          job_id: 901,
          job_parameters: {
            example_id: exampleId,
            source_kind: sourceKind,
            source_session_id: workspace ? `v1~${sessionKey(sid)}~${sourceRevision}` : '',
            created_by: caller,
            label: 'partly',
            notes: 'Review password=[REDACTED]',
            suite_goal: JSON.stringify({ task: 'Review', api_key: '<redacted>' }),
          },
        },
      });
      const watched = await invoke('GET', '/api/cc/benchmarks/runs/:run', { params: { run: '123' } });
      expect(watched).toMatchObject({
        status: 200,
        json: { job: 'intake', result: 'SUCCESS', intakeSummary: { exampleId, sourceKind, stepCount: 3 } },
      });
      expect(JSON.stringify([start, watched, appRequest.mock.calls])).not.toMatch(
        /private diagnostics|raw session content|synthetic-private-field/
      );
    }
  );

  it.each(['WAITING_FOR_RETRY', 'SKIPPED', 'INTERNAL_ERROR', 'TERMINATED'])(
    'reads intake output only when available for run state %s',
    async (state) => {
      const request = vi.fn(({ path, query }: MockRequestArg) => {
        if (path === '/api/2.0/sql/statements') return sqlSucceeded([['1']]);
        if (path === '/api/2.2/jobs/list') {
          const name = query?.name;
          return { jobs: [{ job_id: name === 'cap-benchmark-intake' ? 901 : 902, settings: { name } }] };
        }
        if (path === '/api/2.2/jobs/runs/get') {
          const status = state === 'TERMINATED' ? { state, termination_details: { code: 'SUCCESS' } } : { state };
          return { job_id: 901, status, tasks: [{ run_id: 778 }] };
        }
        if (path === '/api/2.2/jobs/runs/get-output') return { logs: '{"example_id":"ex-1","label":"good"}' };
        throw new Error(`Unexpected call: ${path}`);
      });
      getExecutionContextMock.mockReturnValue({ client: { apiClient: { request } } });
      const { app, invoke } = createTestRouter();
      registerBenchmarks(app, async (_req, fn) => fn(), env);
      const res = await invoke('GET', '/api/cc/benchmarks/runs/:run', { params: { run: '777' } });
      expect(res.status).toBe(200);
      expect(res.json).toMatchObject({
        run: 777,
        job: 'intake',
        state,
        intakeSummary: state === 'TERMINATED' ? { exampleId: 'ex-1' } : null,
      });
      const outputs = request.mock.calls.filter(([arg]) => arg.path.endsWith('/get-output'));
      expect(outputs).toHaveLength(state === 'TERMINATED' ? 1 : 0);
    }
  );

  it('GET /api/cc/benchmarks/runs/:run enforces OBO SELECT on benchmark_examples BEFORE Jobs API calls', async () => {
    const requestMock = vi.fn<(arg: MockRequestArg) => Promise<unknown>>().mockImplementation(({ path, payload }) => {
      if (
        path === '/api/2.0/sql/statements' &&
        payload?.statement?.includes('SELECT 1 FROM IDENTIFIER(:tbl) LIMIT 1')
      ) {
        return Promise.resolve(sqlFailed('PERMISSION_DENIED', 'User does not have SELECT on benchmark_examples'));
      }
      return Promise.reject(new Error(`Unexpected SP call after OBO failure: ${path}`));
    });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: requestMock }, config: { authenticate: vi.fn() } },
    });

    const { app, invoke } = createTestRouter();
    let asUserCalls = 0;
    const asUser = <T>(_req: Request, fn: () => Promise<T>): Promise<T> => {
      asUserCalls += 1;
      return fn();
    };
    registerBenchmarks(app, asUser, env);

    const res = await invoke('GET', '/api/cc/benchmarks/runs/:run', { params: { run: '999' } });
    expect(res.status).toBe(403);
    expect(asUserCalls).toBe(1);
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(requestMock.mock.calls[0][0].path).toBe('/api/2.0/sql/statements');
  });

  it('keeps failed intake task errors and unconfirmed summaries out of the run response', async () => {
    const request = vi.fn(({ path, query }: MockRequestArg) => {
      if (path === '/api/2.0/sql/statements') return sqlSucceeded([]);
      if (path === '/api/2.2/jobs/list') {
        const name = query?.name;
        return { jobs: [{ job_id: name === 'cap-benchmark-intake' ? 901 : 902, settings: { name } }] };
      }
      if (path === '/api/2.2/jobs/runs/get')
        return {
          job_id: 901,
          status: { state: 'TERMINATED', termination_details: { code: 'FAILED' } },
          tasks: [{ run_id: 99 }],
        };
      return { logs: '{"example_id":"ex","label":"good"}', error: 'Parsing failed for private session text' };
    });
    getExecutionContextMock.mockReturnValue({ client: { apiClient: { request } } });
    const { app, invoke } = createTestRouter();
    registerBenchmarks(app, async (_req, fn) => fn(), env);
    const result = await invoke('GET', '/api/cc/benchmarks/runs/:run', { params: { run: '98' } });
    expect(result.json).toMatchObject({
      job: 'intake',
      result: 'FAILED',
      intakeSummary: null,
      error: 'Session intake did not complete. Check the session source and example ID.',
    });
    expect(JSON.stringify(result.json)).not.toContain('private session text');
  });

  it('GET /api/cc/benchmarks/examples skips listJobRuns when OBO listActiveExamples fails', async () => {
    const requestMock = vi.fn<(arg: MockRequestArg) => Promise<unknown>>().mockImplementation(({ path, payload }) => {
      if (path === '/api/2.0/sql/statements' && payload?.statement === 'SELECT current_user()') {
        return Promise.resolve(sqlSucceeded([['alice@example.invalid']]));
      }
      if (path === '/api/2.0/sql/statements' && payload?.statement?.includes('SELECT example_id, source_kind')) {
        return Promise.resolve(sqlFailed('PERMISSION_DENIED', 'User lacks SELECT on benchmark_examples'));
      }
      if (path === '/api/2.0/workspace/export') {
        return Promise.resolve(
          encodeInstallRecord({ release: SAMPLE_RELEASE, status: 'finished', inputs_digest: null })
        );
      }
      return Promise.reject(new Error(`Should not call Jobs API when OBO examples read fails: ${path}`));
    });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: requestMock }, config: { authenticate: vi.fn() } },
    });

    const { app, invoke } = createTestRouter();
    registerBenchmarks(app, async (_req, fn) => fn(), env);

    const res = await invoke('GET', '/api/cc/benchmarks/examples');
    expect(res.status).toBe(200);
    const body = res.json as Record<string, unknown>;
    expect(body.runs).toEqual([]);
    expect(body.examples).toEqual([]);
    expect(body.installBaseRelease).toBe(SAMPLE_RELEASE);
    expect(body.installInputsDigest).toBeNull();
    expect(String(body.problem)).toContain('PERMISSION_DENIED');
    expect(requestMock.mock.calls.some(([arg]) => arg.path.includes('/jobs/'))).toBe(false);
  });

  it('GET /api/cc/benchmarks/examples returns live installBaseRelease/installInputsDigest and scrubs run params', async () => {
    const requestMock = vi
      .fn<(arg: MockRequestArg) => Promise<unknown>>()
      .mockImplementation(({ path, query, payload }) => {
        if (path === '/api/2.0/sql/statements' && payload?.statement === 'SELECT current_user()') {
          return Promise.resolve(sqlSucceeded([['alice@example.invalid']]));
        }
        if (path === '/api/2.0/sql/statements' && payload?.statement?.includes('SELECT example_id, source_kind')) {
          return Promise.resolve(sqlSucceeded([]));
        }
        if (path === '/api/2.0/workspace/export') {
          return Promise.resolve(
            encodeInstallRecord({ release: SAMPLE_RELEASE, status: 'finished', inputs_digest: SAMPLE_DIGEST })
          );
        }
        if (path === '/api/2.2/jobs/list') {
          const name = query?.name ?? '';
          return Promise.resolve({ jobs: [{ job_id: name === 'cap-benchmark-intake' ? 10 : 20, settings: { name } }] });
        }
        if (path === '/api/2.2/jobs/runs/list') {
          if (query?.job_id === '10') {
            return Promise.resolve({
              runs: [
                {
                  run_id: 101,
                  start_time: 1000,
                  status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
                  job_parameters: [
                    { name: 'example_id', value: 'ex_1' },
                    { name: 'notes', value: 'PRIVATE_NOTE_TEXT' },
                    { name: 'source_session_id', value: 'PRIVATE_SESSION_ID' },
                  ],
                },
              ],
            });
          }
          return Promise.resolve({ runs: [] });
        }
        return Promise.reject(new Error(`Unexpected path: ${path}`));
      });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: requestMock }, config: { authenticate: vi.fn() } },
    });

    const { app, invoke } = createTestRouter();
    registerBenchmarks(app, async (_req, fn) => fn(), env);

    const res = await invoke('GET', '/api/cc/benchmarks/examples');
    expect(res.status).toBe(200);
    const body = res.json as {
      installBaseRelease: string | null;
      installInputsDigest: string | null;
      runs: Array<{ params: Record<string, string> }>;
    };
    expect(body.installBaseRelease).toBe(SAMPLE_RELEASE);
    expect(body.installInputsDigest).toBe(SAMPLE_DIGEST);
    expect(body.runs).toHaveLength(1);
    expect(body.runs[0].params).toEqual({ example_id: 'ex_1' });
  });

  it('POST /api/cc/benchmarks/upload returns 409 before PUT when example_id already exists as active row', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const requestMock = vi.fn<(arg: MockRequestArg) => Promise<unknown>>().mockImplementation(({ path, payload }) => {
      if (path === '/api/2.0/sql/statements' && payload?.statement === 'SELECT current_user()') {
        return Promise.resolve(sqlSucceeded([['alice@example.invalid']]));
      }
      if (path === '/api/2.0/sql/statements' && payload?.statement?.includes('is_account_group_member')) {
        return Promise.resolve(sqlSucceeded([['true']]));
      }
      if (
        path === '/api/2.0/sql/statements' &&
        payload?.statement?.includes('WHERE example_id = :id AND active = true')
      ) {
        return Promise.resolve(sqlSucceeded([['1']]));
      }
      return Promise.reject(new Error(`Unexpected call after duplicate check: ${path}`));
    });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: requestMock }, config: { authenticate: vi.fn() } },
    });

    const { app, invoke } = createTestRouter();
    registerBenchmarks(app, async (_req, fn) => fn(), env);

    const res = await invoke('POST', '/api/cc/benchmarks/upload', {
      headers: { 'x-cc-action': 'upload' },
      query: { example_id: 'ex_dup', source_kind: 'claude_code', label: 'good' },
      body: Buffer.from('{"type":"user"}\n'),
    });

    expect(res.status).toBe(409);
    expect(String((res.json as { error: string }).error)).toContain('ex_dup');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuses to replace an in-flight upload before its example has been registered', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((url) => {
      const input = url instanceof Request ? url.url : url;
      if (new URL(input).searchParams.get('overwrite') === 'true')
        return Promise.resolve(new Response(null, { status: 204 }));
      return Promise.resolve(
        new Response(JSON.stringify({ error_code: 'RESOURCE_ALREADY_EXISTS', message: 'already staged' }), {
          status: 409,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    });
    const requestMock = vi.fn<(arg: MockRequestArg) => Promise<unknown>>().mockImplementation(({ path, payload }) => {
      if (path === '/api/2.0/sql/statements' && payload?.statement === 'SELECT current_user()') {
        return Promise.resolve(sqlSucceeded([['alice@example.invalid']]));
      }
      if (path === '/api/2.0/sql/statements' && payload?.statement?.includes('is_account_group_member')) {
        return Promise.resolve(sqlSucceeded([['true']]));
      }
      if (
        path === '/api/2.0/sql/statements' &&
        payload?.statement?.includes('WHERE example_id = :id AND active = true')
      ) {
        return Promise.resolve(sqlSucceeded([]));
      }
      return Promise.reject(new Error(`Jobs API must not run after PUT conflict: ${path}`));
    });
    const userClient = { apiClient: { request: requestMock }, config: { authType: 'pat', authenticate: vi.fn() } };
    getExecutionContextMock.mockReturnValue({ client: userClient });
    getCallerContextMock.mockReturnValue({
      principal: { type: 'user', userId: 'u-1' },
      client: userClient,
    });

    try {
      const { app, invoke } = createTestRouter();
      registerBenchmarks(app, async (_req, fn) => fn(), env);

      const res = await invoke('POST', '/api/cc/benchmarks/upload', {
        headers: { 'x-cc-action': 'upload' },
        query: { example_id: 'ex_race', source_kind: 'claude_code', label: 'good' },
        body: Buffer.from('{"type":"user"}\n'),
      });

      expect(res.status).toBe(409);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const putUrl = fetchSpy.mock.calls[0][0];
      expect(typeof putUrl === 'string' ? putUrl : '').toContain('?overwrite=false');
      expect(requestMock.mock.calls.some(([arg]) => arg.path.includes('/jobs/'))).toBe(false);
    } finally {
      errSpy.mockRestore();
    }
  });

  it('POST /api/cc/benchmarks/upload sends the user OBO bearer token via real SDK Config even when SP env vars are set, and sets X-Databricks-Org-Id only on unified hosts', async () => {
    const prevClientId = process.env.DATABRICKS_CLIENT_ID;
    const prevClientSecret = process.env.DATABRICKS_CLIENT_SECRET;
    process.env.DATABRICKS_CLIENT_ID = 'sp-client-id-must-not-be-used';
    process.env.DATABRICKS_CLIENT_SECRET = 'sp-client-secret-must-not-be-used';

    try {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(() => Promise.resolve(new Response(null, { status: 204 })));
      const requestMock = vi.fn<(arg: MockRequestArg) => Promise<unknown>>().mockImplementation(({ path, payload }) => {
        if (path === '/api/2.0/sql/statements' && payload?.statement === 'SELECT current_user()') {
          return Promise.resolve(sqlSucceeded([['alice@example.invalid']]));
        }
        if (path === '/api/2.0/sql/statements' && payload?.statement?.includes('is_account_group_member')) {
          return Promise.resolve(sqlSucceeded([['true']]));
        }
        if (
          path === '/api/2.0/sql/statements' &&
          payload?.statement?.includes('WHERE example_id = :id AND active = true')
        ) {
          return Promise.resolve(sqlSucceeded([]));
        }
        if (path === '/api/2.2/jobs/list') {
          return Promise.resolve({ jobs: [{ job_id: 901, settings: { name: 'cap-benchmark-intake' } }] });
        }
        if (path === '/api/2.2/jobs/run-now') {
          return Promise.resolve({ run_id: 9901 });
        }
        return Promise.reject(new Error(`Unexpected call: ${path}`));
      });

      // 1. Traditional workspace host: OBO bearer sent, no X-Databricks-Org-Id.
      const oboToken = 'user-obo-token-xyz-123';
      const workspaceClient = new WorkspaceClient({
        host: env.workspaceUrl,
        token: oboToken,
        authType: 'pat',
      });
      getExecutionContextMock.mockReturnValue({
        client: { apiClient: { request: requestMock }, config: workspaceClient.config },
      });
      getCallerContextMock.mockReturnValue({
        principal: { type: 'user', userId: 'u-alice' },
        client: { apiClient: { request: requestMock }, config: workspaceClient.config },
      });

      const { app, invoke } = createTestRouter();
      registerBenchmarks(app, async (_req, fn) => fn(), env);

      const res1 = await invoke('POST', '/api/cc/benchmarks/upload', {
        headers: { 'x-cc-action': 'upload' },
        query: { example_id: 'ex_obo_ws', source_kind: 'claude_code', label: 'good' },
        body: Buffer.from('{"type":"user"}\n'),
      });
      expect(res1.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [url1, init1] = fetchSpy.mock.calls[0];
      expect(typeof url1 === 'string' ? url1 : '').toContain('?overwrite=false');
      const headers1 = init1?.headers as Headers;
      expect(headers1.get('Authorization')).toBe(`Bearer ${oboToken}`);
      expect(headers1.get('X-Databricks-Org-Id')).toBeNull();

      // 2. Unified host with workspaceId: X-Databricks-Org-Id matches SDK api-client parity.
      const unifiedClient = new WorkspaceClient({
        host: 'https://unified.databricks.com',
        token: oboToken,
        authType: 'pat',
        experimentalIsUnifiedHost: true,
        workspaceId: env.workspaceId,
      });
      getCallerContextMock.mockReturnValue({
        principal: { type: 'user', userId: 'u-alice' },
        client: { apiClient: { request: requestMock }, config: unifiedClient.config },
      });

      const res2 = await invoke('POST', '/api/cc/benchmarks/upload', {
        headers: { 'x-cc-action': 'upload' },
        query: { example_id: 'ex_obo_unified', source_kind: 'claude_code', label: 'good' },
        body: Buffer.from('{"type":"user"}\n'),
      });
      expect(res2.status).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const [, init2] = fetchSpy.mock.calls[1];
      const headers2 = init2?.headers as Headers;
      expect(headers2.get('Authorization')).toBe(`Bearer ${oboToken}`);
      expect(headers2.get('X-Databricks-Org-Id')).toBe(env.workspaceId);
    } finally {
      if (prevClientId === undefined) delete process.env.DATABRICKS_CLIENT_ID;
      else process.env.DATABRICKS_CLIENT_ID = prevClientId;
      if (prevClientSecret === undefined) delete process.env.DATABRICKS_CLIENT_SECRET;
      else process.env.DATABRICKS_CLIENT_SECRET = prevClientSecret;
    }
  });

  it('POST /api/cc/benchmarks/upload refuses with 401 before PUT when caller context is missing or not a user (U4; never falls back to SP)', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const spAuthMock = vi.fn();
    const requestMock = vi.fn<(arg: MockRequestArg) => Promise<unknown>>().mockImplementation(({ path, payload }) => {
      if (path === '/api/2.0/sql/statements' && payload?.statement === 'SELECT current_user()') {
        return Promise.resolve(sqlSucceeded([['alice@example.invalid']]));
      }
      if (path === '/api/2.0/sql/statements' && payload?.statement?.includes('is_account_group_member')) {
        return Promise.resolve(sqlSucceeded([['true']]));
      }
      if (
        path === '/api/2.0/sql/statements' &&
        payload?.statement?.includes('WHERE example_id = :id AND active = true')
      ) {
        return Promise.resolve(sqlSucceeded([]));
      }
      return Promise.reject(new Error(`Unexpected call: ${path}`));
    });
    const spClient = {
      apiClient: { request: requestMock },
      config: { authType: 'oauth-m2m', authenticate: spAuthMock },
    };
    getExecutionContextMock.mockReturnValue({ client: spClient });

    const { app, invoke } = createTestRouter();
    registerBenchmarks(app, async (_req, fn) => fn(), env);

    // 1. Missing caller context (undefined) -> 401 before PUT.
    getCallerContextMock.mockReturnValue(undefined);
    const resMissing = await invoke('POST', '/api/cc/benchmarks/upload', {
      headers: { 'x-cc-action': 'upload' },
      query: { example_id: 'ex_no_caller', source_kind: 'claude_code', label: 'good' },
      body: Buffer.from('{"type":"user"}\n'),
    });
    expect(resMissing.status).toBe(401);
    expect(String((resMissing.json as { error: string }).error)).toContain('signed-in user context');

    // 2. Non-user caller context (e.g. service_principal / missing principal.type !== 'user') -> 401 before PUT.
    getCallerContextMock.mockReturnValue({
      principal: { type: 'service_principal', userId: 'sp-1' },
      client: spClient,
    });
    const resNonUser = await invoke('POST', '/api/cc/benchmarks/upload', {
      headers: { 'x-cc-action': 'upload' },
      query: { example_id: 'ex_sp_caller', source_kind: 'claude_code', label: 'good' },
      body: Buffer.from('{"type":"user"}\n'),
    });
    expect(resNonUser.status).toBe(401);
    expect(String((resNonUser.json as { error: string }).error)).toContain('signed-in user context');

    expect(spAuthMock).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('reports failed session reads without inferring permissions from missing evidence or probing config', async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(sqlFailed('INTERNAL_ERROR', 'unavailable'))
      .mockResolvedValueOnce(sqlFailed('PERMISSION_DENIED', 'denied'));
    getExecutionContextMock.mockReturnValue({ client: { apiClient: { request } } });
    const { app, invoke } = createTestRouter();
    registerBenchmarks(app, async (_req, fn) => fn(), env);
    const res = await invoke('GET', '/api/cc/benchmarks/sessions');
    expect(request).toHaveBeenCalledTimes(2);
    expect(res.json).toEqual({
      sessions: [],
      notes: [
        'Could not load transcript turns from example_cat.cap_traces.agent_turns.',
        'Access denied reading example_cat.cap_evals.session_review. Check session_reviewers membership.',
      ],
    });
  });

  it.each(['agent_turns', 'session_review'])(
    'keeps %s selectable when the other source is denied',
    async (available) => {
      const visible = sqlSucceeded([
        ['same-id', 'codex', 'token=private-model', '4', null, sourceRevision],
        [' same-id ', 'other', 'other', '1', null],
        ['token=private-id', 'other', 'other', '1', null],
      ]);
      const denied = sqlFailed('PERMISSION_DENIED', 'private diagnostics');
      const request = vi
        .fn()
        .mockResolvedValueOnce(available === 'agent_turns' ? visible : denied)
        .mockResolvedValueOnce(available === 'session_review' ? visible : denied);
      getExecutionContextMock.mockReturnValue({ client: { apiClient: { request } } });
      const { app, invoke } = createTestRouter();
      registerBenchmarks(app, async (_req, fn) => fn(), env);
      const result = await invoke('GET', '/api/cc/benchmarks/sessions');
      expect(result.json).toEqual({
        sessions: [
          {
            sourceKind: available,
            sessionId: 'same-id',
            sourceRevision,
            codingAgent: 'codex',
            model: 'token=[REDACTED]',
            turns: 4,
            lastTime: null,
          },
        ],
        notes: [expect.stringMatching(/^Access denied/)],
      });
      expect(JSON.stringify(result.json)).not.toMatch(/private-|private diagnostics/);
      expect(request).toHaveBeenCalledTimes(2);
    }
  );

  it('orders both sources by last activity and counts readable turns from the latest review snapshot', async () => {
    const seenStatements: string[] = [];
    const requestMock = vi.fn<(arg: MockRequestArg) => Promise<unknown>>().mockImplementation(({ path, payload }) => {
      if (path === '/api/2.0/sql/statements' && payload?.statement) {
        seenStatements.push(payload.statement);
        if (payload.statement.includes('client_session_id'))
          return Promise.resolve(
            sqlSucceeded([['sess-trace-1', 'codex', 'synthetic', '4', '2026-12-01T00:00:00Z', sourceRevision]])
          );
        if (payload.statement.includes('$.signals.models[0]')) {
          return Promise.resolve(
            sqlSucceeded([
              ['sess-rev-1', 'claude-code', 'claude-sonnet-4-5', '6', '2026-12-02T00:00:00Z', sourceRevision],
            ])
          );
        }
      }
      return Promise.reject(new Error(`Unexpected SQL: ${payload?.statement}`));
    });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: requestMock }, config: { authenticate: vi.fn() } },
    });

    const { app, invoke } = createTestRouter();
    registerBenchmarks(app, async (_req, fn) => fn(), env);

    const res = await invoke('GET', '/api/cc/benchmarks/sessions');
    expect(res.status).toBe(200);
    const body = res.json as { sessions: Array<Record<string, unknown>>; notes: string[] };
    expect(body.sessions).toEqual([
      {
        sourceKind: 'session_review',
        sessionId: 'sess-rev-1',
        sourceRevision,
        codingAgent: 'claude-code',
        model: 'claude-sonnet-4-5',
        turns: 6,
        lastTime: '2026-12-02T00:00:00Z',
      },
      {
        sourceKind: 'agent_turns',
        sessionId: 'sess-trace-1',
        sourceRevision,
        codingAgent: 'codex',
        model: 'synthetic',
        turns: 4,
        lastTime: '2026-12-01T00:00:00Z',
      },
    ]);
    expect(body.notes).toEqual([]);
    expect(seenStatements[0]).toContain('max_by(destination_model, struct(time, request_id))');
    expect(seenStatements[0]).toContain('ORDER BY max(time) DESC, client_session_id ASC LIMIT 40');
    const digest = `sha2(concat('v1|agent_turns|', sha2(current_user(), 256), '|', concat_ws('', sort_array(collect_list(sha2(${SESSION_TURN_JSON}, 256))))), 256)`;
    expect(seenStatements[0]).toContain(digest);
    // Sensitive columns are read only inside the SQL digest. No text leaves the warehouse.
    expect(seenStatements[0].replace(digest, '')).not.toMatch(/prompt|reply|tool_results|requester/i);
    expect(seenStatements[1]).toContain(
      "sha2(concat('v1|session_review|', sha2(current_user(), 256), '|', sha2(inputs, 256)), 256)"
    );
    expect(seenStatements[1]).toContain(
      "array_size(filter(from_json(get_json_object(inputs, '$.transcript'), 'ARRAY<STRUCT<skipped_turns:BIGINT>>')"
    );
    expect(seenStatements[1]).toContain('t.skipped_turns IS NULL');
    expect(seenStatements[1]).not.toMatch(/count\(\*\)|prompt|reply|tool_results|requester/i);
    expect(seenStatements[1]).toContain(
      "ORDER BY try_cast(get_json_object(inputs, '$.last_request_at') AS TIMESTAMP) DESC NULLS LAST"
    );
    expect(seenStatements[1]).toContain(
      "try_cast(get_json_object(inputs, '$.queued_at') AS TIMESTAMP) DESC NULLS LAST, sha2(inputs, 256) ASC"
    );
    expect(seenStatements[1]).toContain('sid ASC LIMIT 40');
    expect(seenStatements.some((s) => s.includes("coalesce(get_json_object(inputs, '$.harness')"))).toBe(true);
    expect(seenStatements.some((s) => s.includes("coalesce(get_json_object(inputs, '$.signals.models[0]')"))).toBe(
      true
    );
  });

  it('GET /api/cc/benchmarks/cost-preview surfaces pricesWarning on READ_VOLUME denial and pricesNote on v0', async () => {
    // 1. Version 0
    const v0Request = vi.fn<(arg: MockRequestArg) => Promise<unknown>>().mockImplementation(({ path, payload }) => {
      if (path === '/api/2.0/sql/statements' && payload?.statement?.includes('FROM IDENTIFIER(:tbl)')) {
        return Promise.resolve(sqlSucceeded([]));
      }
      if (path === '/api/2.0/workspace/export') {
        return Promise.resolve(
          encodeInstallRecord({ release: SAMPLE_RELEASE, status: 'finished', inputs_digest: null })
        );
      }
      return Promise.reject(new Error(`Unexpected call in v0 cost-preview: ${path} ${payload?.statement ?? ''}`));
    });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: v0Request }, config: { authenticate: vi.fn() } },
    });
    const { app: appV0, invoke: invokeV0 } = createTestRouter();
    registerBenchmarks(appV0, async (_req, fn) => fn(), env);
    const v0Res = await invokeV0('GET', '/api/cc/benchmarks/cost-preview', {
      query: { model: 'anthropic/example_cat.cap_gateway.coding_default' },
    });
    expect(v0Res.status).toBe(200);
    expect((v0Res.json as { pricesNote: string | null }).pricesNote).toBe(
      'No prices.yaml applied yet (version 0 install)'
    );
    expect((v0Res.json as { pricesWarning: string | null }).pricesWarning).toBeNull();

    // 2. Post-apply PERMISSION_DENIED on prices.yaml
    const deniedRequest = vi.fn<(arg: MockRequestArg) => Promise<unknown>>().mockImplementation(({ path, payload }) => {
      if (path === '/api/2.0/sql/statements' && payload?.statement?.includes('read_files')) {
        return Promise.resolve(
          sqlFailed('PERMISSION_DENIED', 'User does not have READ VOLUME on example_cat.cap_ops.inputs')
        );
      }
      if (path === '/api/2.0/sql/statements') {
        return Promise.resolve(sqlSucceeded([]));
      }
      if (path === '/api/2.0/workspace/export') {
        return Promise.resolve(
          encodeInstallRecord({ release: SAMPLE_RELEASE, status: 'finished', inputs_digest: SAMPLE_DIGEST })
        );
      }
      return Promise.reject(new Error(`Unexpected call: ${path}`));
    });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: deniedRequest }, config: { authenticate: vi.fn() } },
    });
    const { app: appDenied, invoke: invokeDenied } = createTestRouter();
    registerBenchmarks(appDenied, async (_req, fn) => fn(), env);
    const deniedRes = await invokeDenied('GET', '/api/cc/benchmarks/cost-preview', {
      query: { model: 'anthropic/example_cat.cap_gateway.coding_default' },
    });
    expect(deniedRes.status).toBe(200);
    expect((deniedRes.json as { pricesWarning: string | null }).pricesWarning).toContain('READ_VOLUME');
    expect((deniedRes.json as { pricesWarning: string | null }).pricesWarning).toContain('example_cat.cap_ops.inputs');
    expect((deniedRes.json as { pricesWarning: string | null }).pricesWarning).toContain(
      "If your install predates this release, a workspace admin runs the notebook's upgrade once."
    );
    expect((deniedRes.json as { pricesWarning: string | null }).pricesWarning).not.toMatch(
      /already in the approvers group/i
    );
    expect((deniedRes.json as { pricesWarning: string | null }).pricesWarning).not.toMatch(
      /Release [A-Z]\b|\bgap\s+\d+/i
    );
  });

  it('GET /api/cc/benchmarks/sessions skips agent_turns when rule is set and filters rule, harness, and rule+harness with deterministic ORDER BY', async () => {
    const calls: Array<{ statement: string; parameters: Array<{ name: string; value: string }> }> = [];
    const mockRequest = vi.fn<(arg: MockRequestArg) => Promise<unknown>>().mockImplementation(({ path, payload }) => {
      if (path === '/api/2.0/sql/statements') {
        const typedPayload = payload as
          | { statement?: string; parameters?: Array<{ name: string; value: string }> }
          | undefined;
        const stmt = typedPayload?.statement ?? '';
        const parameters = typedPayload?.parameters ?? [];
        calls.push({ statement: stmt, parameters });
        const tbl = parameters.find((p) => p.name === 'tbl')?.value ?? '';
        if (tbl.endsWith('.agent_turns')) {
          return Promise.resolve(
            sqlSucceeded([
              ['turn-sess-1', 'claude-code', 'coding_default', '5', '2026-12-01T00:00:00Z', sourceRevision],
            ])
          );
        }
        return Promise.resolve(
          sqlSucceeded([['rev-sess-1', 'claude-code', 'coding_default', '3', null, sourceRevision]])
        );
      }
      return Promise.reject(new Error(`Unexpected call: ${path}`));
    });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: mockRequest }, config: { authenticate: vi.fn() } },
    });

    const { app, invoke } = createTestRouter();
    registerBenchmarks(app, async (_req, fn) => fn(), env);

    // 1) rule filter only: MUST skip agent_turns and query only session_review with :rule and ORDER BY ... LIMIT 40
    calls.length = 0;
    const ruleRes = await invoke('GET', '/api/cc/benchmarks/sessions', { query: { rule: 'looped' } });
    expect(ruleRes.status).toBe(200);
    const ruleBody = ruleRes.json as { sessions: Array<{ sourceKind: string; sessionId: string }> };
    expect(ruleBody.sessions).toHaveLength(1);
    expect(ruleBody.sessions[0]).toMatchObject({ sourceKind: 'session_review', sessionId: 'rev-sess-1' });
    expect(calls).toHaveLength(1);
    expect(calls[0].parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'tbl', value: 'example_cat.cap_evals.session_review' }),
        expect.objectContaining({ name: 'rule', value: 'looped' }),
      ])
    );
    expect(calls[0].statement).toMatch(/ORDER\s+BY\s+.+\s+LIMIT\s+40/i);

    // 2) harness filter only: queries BOTH agent_turns and session_review with :harness
    calls.length = 0;
    const harnessRes = await invoke('GET', '/api/cc/benchmarks/sessions', { query: { harness: 'claude-code' } });
    expect(harnessRes.status).toBe(200);
    const harnessBody = harnessRes.json as { sessions: Array<{ sourceKind: string; sessionId: string }> };
    expect(harnessBody.sessions.map((s) => s.sourceKind)).toEqual(['agent_turns', 'session_review']);
    expect(calls[0].statement).toContain('GROUP BY client_session_id HAVING lower(max_by(coding_agent');
    expect(calls[0].statement).not.toContain('AND lower(coding_agent)');
    expect(calls).toHaveLength(2);
    expect(calls[0].parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'tbl', value: 'example_cat.cap_traces.agent_turns' }),
        expect.objectContaining({ name: 'harness', value: 'claude-code' }),
      ])
    );
    expect(calls[1].parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'tbl', value: 'example_cat.cap_evals.session_review' }),
        expect.objectContaining({ name: 'harness', value: 'claude-code' }),
      ])
    );
    expect(calls[1].statement).toContain('= lower(:harness)');
    expect(calls[1].statement).toMatch(/ORDER\s+BY\s+.+\s+LIMIT\s+40/i);

    // 3) rule + harness combined: skips agent_turns, passes BOTH :rule and :harness to session_review
    calls.length = 0;
    const bothRes = await invoke('GET', '/api/cc/benchmarks/sessions', {
      query: { rule: 'looped+tool_error', harness: 'codex' },
    });
    expect(bothRes.status).toBe(200);
    const bothBody = bothRes.json as { sessions: Array<{ sourceKind: string; sessionId: string }> };
    expect(bothBody.sessions).toHaveLength(1);
    expect(bothBody.sessions[0].sourceKind).toBe('session_review');
    expect(calls).toHaveLength(1);
    expect(calls[0].parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'tbl', value: 'example_cat.cap_evals.session_review' }),
        expect.objectContaining({ name: 'rule', value: 'looped+tool_error' }),
        expect.objectContaining({ name: 'harness', value: 'codex' }),
      ])
    );
    expect(calls[0].statement).toContain('= :rule');
    expect(calls[0].statement).toContain('= lower(:harness)');
    expect(calls[0].statement).toMatch(/ORDER\s+BY\s+.+\s+LIMIT\s+40/i);

    // A component match must not truncate the session statistics or search the transcript.
    for (const part of ['skill:review', 'mcp:query_tool', 'model:cat.gateway.model']) {
      calls.length = 0;
      await invoke('GET', '/api/cc/benchmarks/sessions', { query: { part } });
      expect(calls).toHaveLength(2);
      expect(calls[0].statement).toContain('GROUP BY client_session_id HAVING bool_or(');
      expect(calls[1].statement).toContain('QUALIFY row_number()');
      expect(calls[1].statement).not.toContain(", inputs, ''");
      if (part.startsWith('mcp:')) {
        expect(calls[0].statement).toContain('startswith(c.name, :mcpPrefix)');
        expect(calls[0].parameters).toContainEqual(
          expect.objectContaining({ name: 'mcpPrefix', value: 'mcp__query_tool__' })
        );
      }
    }
  });

  it('B3 approver gate: refuses non-approvers with 403 before staging or run-now on upload, ingest, and generate', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const seenGroups: string[] = [];
    const requestMock = vi.fn<(arg: MockRequestArg) => Promise<unknown>>().mockImplementation(({ path, payload }) => {
      if (path === '/api/2.0/sql/statements' && payload?.statement === 'SELECT current_user()') {
        return Promise.resolve(sqlSucceeded([['viewer@example.invalid']]));
      }
      if (path === '/api/2.0/sql/statements' && payload?.statement?.includes('is_account_group_member')) {
        const params = (payload as { parameters?: Array<{ name: string; value: string }> }).parameters ?? [];
        const grp = params.find((p) => p.name === 'group')?.value ?? '';
        seenGroups.push(grp);
        return Promise.resolve(sqlSucceeded([['false']]));
      }
      return Promise.reject(new Error(`Unexpected call for non-approver: ${path} ${payload?.statement ?? ''}`));
    });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: requestMock }, config: { authenticate: vi.fn() } },
    });

    const { app, invoke } = createTestRouter();
    registerBenchmarks(app, async (_req, fn) => fn(), env);

    const expectedMsg =
      'Starting a benchmark Job needs an approver (direct member of cap-approvers-7474655965767547-prod)';

    // 1. upload
    const upRes = await invoke('POST', '/api/cc/benchmarks/upload', {
      headers: { 'x-cc-action': 'upload' },
      query: { example_id: 'ex_non_approver', source_kind: 'claude_code', label: 'good' },
      body: Buffer.from('{"type":"user"}\n'),
    });
    expect(upRes.status).toBe(403);
    expect((upRes.json as { error: string }).error).toBe(expectedMsg);

    // 2. ingest
    const ingRes = await invoke('POST', '/api/cc/benchmarks/ingest', {
      headers: { 'x-cc-action': 'ingest', 'content-type': 'application/json' },
      body: {
        exampleId: 'ex_non_approver_ing',
        sourceKind: 'agent_turns',
        sourceSessionId: 'sess-123',
        sourceRevision,
        label: 'good',
      },
    });
    expect(ingRes.status).toBe(403);
    expect((ingRes.json as { error: string }).error).toBe(expectedMsg);

    // 3. generate
    const genRes = await invoke('POST', '/api/cc/benchmarks/generate', {
      headers: { 'x-cc-action': 'generate', 'content-type': 'application/json' },
      body: {
        confirmed: true,
        primaryExampleId: 'ex_1',
        exampleIds: ['ex_1'],
        taskSlug: 'my-bench-task',
        model: 'anthropic/example_cat.cap_gateway.coding_default',
        previewDigest: 'a'.repeat(64),
      },
    });
    expect(genRes.status).toBe(403);
    expect((genRes.json as { error: string }).error).toBe(expectedMsg);

    expect(seenGroups).toEqual([
      'cap-approvers-7474655965767547-prod',
      'cap-approvers-7474655965767547-prod',
      'cap-approvers-7474655965767547-prod',
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(requestMock.mock.calls.some(([arg]) => arg.path.includes('/jobs/'))).toBe(false);
  });

  it('validates and forwards named metrics in POST /api/cc/benchmarks/generate and parses metrics_json in logs', () => {
    const valid = validateGenerateInput('generate', {
      confirmed: true,
      previewDigest: 'a'.repeat(64),
      primaryExampleId: 'ex-1',
      exampleIds: ['ex-1'],
      taskSlug: 'fix-schema',
      model: 'anthropic/cat.cap_gateway.coding_default',
      metrics: [{ name: 'schema_ok', description: 'Checks UC view schema' }],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.metrics).toEqual([{ name: 'schema_ok', description: 'Checks UC view schema' }]);
    }

    const badName = validateGenerateInput('generate', {
      confirmed: true,
      previewDigest: 'a'.repeat(64),
      primaryExampleId: 'ex-1',
      taskSlug: 'fix-schema',
      model: 'anthropic/cat.cap_gateway.coding_default',
      metrics: [{ name: 'Bad-Name', description: 'ok' }],
    });
    expect(badName.ok).toBe(false);

    const tooManyMetrics = validateGenerateInput('generate', {
      confirmed: true,
      previewDigest: 'a'.repeat(64),
      primaryExampleId: 'ex-1',
      taskSlug: 'fix-schema',
      model: 'anthropic/cat.cap_gateway.coding_default',
      metrics: Array.from({ length: 6 }, (_, i) => ({ name: `m_${i}`, description: `desc ${i}` })),
    });
    expect(tooManyMetrics.ok).toBe(false);

    const parsed = parseGenerateLogs(
      [
        'gen_id=gen-1 task_slug=fix-schema status=passed proof_passed=True advisories=0',
        'metrics_json=[{"description":"Checks UC view schema","good":1.0,"name":"schema_ok","nop":0.0,"tests":["t1"],"weak":0.5}]',
      ].join('\n')
    );
    expect(parsed).toEqual({
      genId: 'gen-1',
      taskSlug: 'fix-schema',
      status: 'passed',
      proofPassed: true,
      advisories: 0,
      metrics: [
        {
          name: 'schema_ok',
          description: 'Checks UC view schema',
          tests: ['t1'],
          good: 1.0,
          weak: 0.5,
          nop: 0.0,
        },
      ],
    });
  });

  it('POST /api/cc/benchmarks/generate forwards metrics_json in cap-benchmark-generate job_parameters', async () => {
    let runNowParams: Record<string, string> | undefined;
    const requestMock = vi.fn<(arg: MockRequestArg) => Promise<unknown>>().mockImplementation(({ path, payload }) => {
      if (path === '/api/2.0/sql/statements' && payload?.statement === 'SELECT current_user()') {
        return Promise.resolve(sqlSucceeded([['alice@example.invalid']]));
      }
      if (path === '/api/2.0/sql/statements' && payload?.statement?.includes('is_account_group_member')) {
        return Promise.resolve(sqlSucceeded([['true']]));
      }
      if (path === '/api/2.0/sql/statements' && payload?.statement?.includes('FROM IDENTIFIER(:tbl)')) {
        if (payload.statement.includes('example_id IN')) {
          return Promise.resolve(sqlSucceeded([['ex-1']]));
        }
        return Promise.resolve(sqlSucceeded([]));
      }
      if (path === '/api/2.0/workspace/export') {
        return Promise.resolve(
          encodeInstallRecord({ release: SAMPLE_RELEASE, status: 'finished', inputs_digest: null })
        );
      }
      if (path === '/api/2.2/jobs/list') {
        return Promise.resolve({ jobs: [{ job_id: 902, settings: { name: 'cap-benchmark-generate' } }] });
      }
      if (path === '/api/2.2/jobs/run-now') {
        runNowParams = (payload as { job_parameters?: Record<string, string> } | undefined)?.job_parameters;
        return Promise.resolve({ run_id: 777 });
      }
      return Promise.reject(new Error(`Unexpected call: ${path} ${payload?.statement ?? ''}`));
    });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: requestMock }, config: { authenticate: vi.fn() } },
    });

    const { app, invoke } = createTestRouter();
    registerBenchmarks(app, async (_req, fn) => fn(), env);

    const previewRes = await invoke('GET', '/api/cc/benchmarks/cost-preview', {
      query: { model: 'anthropic/example_cat.cap_gateway.coding_default' },
    });
    expect(previewRes.status).toBe(200);
    const previewDigest = (previewRes.json as { previewDigest: string }).previewDigest;

    const genRes = await invoke('POST', '/api/cc/benchmarks/generate', {
      headers: { 'x-cc-action': 'generate', 'content-type': 'application/json' },
      body: {
        confirmed: true,
        previewDigest,
        primaryExampleId: 'ex-1',
        exampleIds: ['ex-1'],
        taskSlug: 'fix-schema',
        model: 'anthropic/example_cat.cap_gateway.coding_default',
        metrics: [{ name: 'schema_ok', description: 'Checks UC view schema' }],
      },
    });
    expect(genRes.status).toBe(200);
    expect(runNowParams).toBeDefined();
    expect(runNowParams?.metrics_json).toBe(
      JSON.stringify([{ name: 'schema_ok', description: 'Checks UC view schema' }])
    );

    // v2 metrics payload (synthetic structure-prediction fixture) validates and forwards with collector provenance
    const v2Metrics = [
      {
        name: 'rmsd_angstrom',
        description: 'Backbone RMSD against reference fold',
        kind: 'continuous',
        direction: 'lower_is_better',
        range: [0, 20],
        unit: 'Å',
        source: 'collector',
        provenance: 'in-container',
      },
      {
        name: 'clash_notes',
        description: 'Report-only count of minor steric warnings',
        kind: 'side',
        direction: 'lower_is_better',
        range: [0, 50],
        unit: 'clashes',
        source: 'collector',
        provenance: 'in-container',
      },
    ];
    const v2Res = await invoke('POST', '/api/cc/benchmarks/generate', {
      headers: { 'x-cc-action': 'generate', 'content-type': 'application/json' },
      body: {
        confirmed: true,
        previewDigest,
        primaryExampleId: 'ex-1',
        exampleIds: ['ex-1'],
        taskSlug: 'fold-check',
        model: 'anthropic/example_cat.cap_gateway.coding_default',
        metrics: v2Metrics,
      },
    });
    expect(v2Res.status).toBe(200);
    expect(runNowParams?.metrics_json).toBe(JSON.stringify(v2Metrics));

    // Unknown key, >16 char unit, gating+collector (refused until A1b), gating_threshold, and provenance on tests are refused with 400
    for (const badMetrics of [
      [{ name: 'm1', description: 'ok', extra_key: 1 }],
      [{ name: 'm1', description: 'ok', unit: '12345678901234567' }],
      [{ name: 'm1', description: 'ok', kind: 'gating', source: 'collector' }],
      [{ name: 'm1', description: 'ok', source: 'collector' }],
      [{ name: 'm1', description: 'ok', kind: 'side', source: 'collector', gating_threshold: 0.5 }],
      [{ name: 'm1', description: 'ok', kind: 'gating', source: 'tests', provenance: 'in-container' }],
      [{ name: 'm1', description: 'ok', kind: 'continuous', source: 'collector', provenance: 'parent' }],
    ]) {
      const badRes = await invoke('POST', '/api/cc/benchmarks/generate', {
        headers: { 'x-cc-action': 'generate', 'content-type': 'application/json' },
        body: {
          confirmed: true,
          previewDigest,
          primaryExampleId: 'ex-1',
          exampleIds: ['ex-1'],
          taskSlug: 'fold-check',
          model: 'anthropic/example_cat.cap_gateway.coding_default',
          metrics: badMetrics,
        },
      });
      expect(badRes.status).toBe(400);
    }
  });

  it('POST /api/cc/benchmarks/prove-uploaded launches cap-benchmark-generate with mode=prove_uploaded for installed custom tasks and parses proof_id logs', async () => {
    let runNowParams: Record<string, string> | undefined;
    const requestMock = vi.fn<(arg: MockRequestArg) => Promise<unknown>>().mockImplementation(({ path, payload }) => {
      if (path === '/api/2.0/sql/statements' && payload?.statement === 'SELECT current_user()') {
        return Promise.resolve(sqlSucceeded([['alice@example.invalid']]));
      }
      if (path === '/api/2.0/sql/statements' && payload?.statement?.includes('is_account_group_member')) {
        return Promise.resolve(sqlSucceeded([['true']]));
      }
      if (path === '/api/2.2/jobs/list') {
        return Promise.resolve({ jobs: [{ job_id: 902, settings: { name: 'cap-benchmark-generate' } }] });
      }
      if (path === '/api/2.2/jobs/run-now') {
        runNowParams = (payload as { job_parameters?: Record<string, string> } | undefined)?.job_parameters;
        return Promise.resolve({ run_id: 888 });
      }
      return Promise.reject(new Error(`Unexpected call: ${path} ${payload?.statement ?? ''}`));
    });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: requestMock }, config: { authenticate: vi.fn() } },
    });

    const { app, invoke } = createTestRouter();
    registerBenchmarks(app, async (_req, fn) => fn(), env);

    // Missing CSRF header is refused
    const badCsrf = await invoke('POST', '/api/cc/benchmarks/prove-uploaded', {
      headers: { 'content-type': 'application/json' },
      body: { taskRepo: 'custom', taskSlug: 'tool-check' },
    });
    expect(badCsrf.status).toBe(400);

    // Installed custom task launches mode=prove_uploaded confined to @kit/evals/harbor/tasks/<repo>/<slug>
    const okRes = await invoke('POST', '/api/cc/benchmarks/prove-uploaded', {
      headers: { 'x-cc-action': 'prove-uploaded', 'content-type': 'application/json' },
      body: { taskRepo: 'custom', taskSlug: 'tool-check' },
    });
    expect(okRes.status).toBe(200);
    expect(runNowParams).toBeDefined();
    expect(runNowParams?.mode).toBe('prove_uploaded');
    expect(runNowParams?.task_dir).toBe('@kit/evals/harbor/tasks/custom/tool-check');
    expect(runNowParams?.task_slug).toBe('tool-check');
    expect(runNowParams?.proof_id).toMatch(/^proof-[a-z0-9-]+$/);

    // parseGenerateLogs parses proof_id=... lines emitted by benchmark_gen.py --mode prove_uploaded
    const parsed = parseGenerateLogs(
      'proof_id=proof-abc123 task_slug=tool-check status=passed proof_passed=True advisories=1'
    );
    expect(parsed).toEqual({
      genId: 'proof-abc123',
      taskSlug: 'tool-check',
      status: 'passed',
      proofPassed: true,
      advisories: 1,
    });
  });

  it('POST /api/cc/benchmarks/prove-uploaded enforces 403 non-approver, 403 cross-user stagingId, 503 missing store, and 400 bad repo/slug', async () => {
    let isApprover = false;
    let activeUser = 'non-approver@example.invalid';
    let runNowCalls = 0;
    let lastRunNowParams: Record<string, string> | undefined;

    const requestMock = vi.fn<(arg: MockRequestArg) => Promise<unknown>>().mockImplementation(({ path, payload }) => {
      if (path === '/api/2.0/sql/statements' && payload?.statement === 'SELECT current_user()') {
        return Promise.resolve(sqlSucceeded([[activeUser]]));
      }
      if (path === '/api/2.0/sql/statements' && payload?.statement?.includes('is_account_group_member')) {
        return Promise.resolve(sqlSucceeded([[isApprover ? 'true' : 'false']]));
      }
      if (path === '/api/2.2/jobs/list') {
        return Promise.resolve({ jobs: [{ job_id: 902, settings: { name: 'cap-benchmark-generate' } }] });
      }
      if (path === '/api/2.2/jobs/run-now') {
        runNowCalls += 1;
        lastRunNowParams = (payload as { job_parameters?: Record<string, string> } | undefined)?.job_parameters;
        return Promise.resolve({ run_id: 889 });
      }
      return Promise.reject(new Error(`Unexpected call: ${path} ${payload?.statement ?? ''}`));
    });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: requestMock }, config: { authenticate: vi.fn() } },
    });

    // Router 1: no stagedTaskStore injected
    const noStoreRouter = createTestRouter();
    registerBenchmarks(noStoreRouter.app, async (_req, fn) => fn(), env);

    // 1) Non-approver gets 403 and jobs/run-now is never called
    const nonApproverRes = await noStoreRouter.invoke('POST', '/api/cc/benchmarks/prove-uploaded', {
      headers: { 'x-cc-action': 'prove-uploaded', 'content-type': 'application/json' },
      body: { taskRepo: 'custom', taskSlug: 'tool-check' },
    });
    expect(nonApproverRes.status).toBe(403);
    expect(runNowCalls).toBe(0);

    // 2) Bad repo or bad slug (or missing slug) gets 400
    isApprover = true;
    activeUser = 'alice@example.invalid';
    for (const badBody of [
      { taskRepo: '../escape', taskSlug: 'tool-check' },
      { taskRepo: 'custom', taskSlug: 'Bad Slug!' },
      { taskRepo: 'custom' },
      {},
    ]) {
      const badRes = await noStoreRouter.invoke('POST', '/api/cc/benchmarks/prove-uploaded', {
        headers: { 'x-cc-action': 'prove-uploaded', 'content-type': 'application/json' },
        body: badBody,
      });
      expect(badRes.status).toBe(400);
    }
    expect(runNowCalls).toBe(0);

    // 3) No staged-task store gives 503 when a valid STAGING_ID_RE stagingId is supplied
    const validStagingId = 'stg-0123456789abcdef01234567';
    const noStoreRes = await noStoreRouter.invoke('POST', '/api/cc/benchmarks/prove-uploaded', {
      headers: { 'x-cc-action': 'prove-uploaded', 'content-type': 'application/json' },
      body: { stagingId: validStagingId },
    });
    expect(noStoreRes.status).toBe(503);
    expect(runNowCalls).toBe(0);

    // Router 2: real StagedTaskStore with a record owned by bob@example.invalid
    const bobStagingId = 'stg-abcdef0123456789abcdef01';
    const bobUserHash = '0123456789abcdef';
    const store = new StagedTaskStore();
    store.put({
      stagingId: bobStagingId,
      userId: 'bob@example.invalid',
      stagingUserHash: bobUserHash,
      catalog: env.catalog,
      target: env.target,
      suggestedRepo: 'custom',
      suggestedSlug: 'bob-task',
      taskName: 'Bob task',
      taskChecksum: 'a'.repeat(64),
      files: [],
      filesManifest: {},
      totalBytes: 120,
      hasMetricsJson: false,
      usesFromSessionTemplate: false,
      volumePrefix: `/Volumes/${env.catalog}/cap_evals/upload_inbox/_tasks_staging/${bobUserHash}/${bobStagingId}`,
    });
    const withStoreRouter = createTestRouter();
    registerBenchmarks(withStoreRouter.app, async (_req, fn) => fn(), env, {
      stagedTaskStore: store,
      taskVolumeReader: {
        listDir: (dirPath) =>
          Promise.resolve([{ path: `${dirPath}/task.toml`, name: 'task.toml', isDirectory: false, fileSize: 20 }]),
        getFile: () => Promise.resolve(null),
      },
    });

    // 4) Another user's stagingId is refused (alice cannot prove bob's staged upload)
    activeUser = 'alice@example.invalid';
    const crossUserRes = await withStoreRouter.invoke('POST', '/api/cc/benchmarks/prove-uploaded', {
      headers: { 'x-cc-action': 'prove-uploaded', 'content-type': 'application/json' },
      body: { stagingId: bobStagingId },
    });
    expect(crossUserRes.status).toBe(403);
    expect(runNowCalls).toBe(0);

    // Positive check: owner (bob) can prove their own staged upload confined to _tasks_staging/<userHash>/<stagingId>
    activeUser = 'bob@example.invalid';
    const ownerRes = await withStoreRouter.invoke('POST', '/api/cc/benchmarks/prove-uploaded', {
      headers: { 'x-cc-action': 'prove-uploaded', 'content-type': 'application/json' },
      body: { stagingId: bobStagingId },
    });
    expect(ownerRes.status).toBe(200);
    expect(runNowCalls).toBe(1);
    expect(lastRunNowParams?.mode).toBe('prove_uploaded');
    expect(lastRunNowParams?.task_dir).toBe(
      `/Volumes/${env.catalog}/cap_evals/upload_inbox/_tasks_staging/${bobUserHash}/${bobStagingId}`
    );
    expect(lastRunNowParams?.task_slug).toBe('bob-task');
  });

  it('keeps Job status, matching stdout and proof reuse consistent between active and recent runs', async () => {
    const pass = 'proof_id=proof-1 task_slug=sample status=passed proof_passed=True advisories=0';
    const fail = pass.replace('status=passed proof_passed=True', 'status=failed_proof proof_passed=False');
    let code: string | null = null;
    let output: Record<string, unknown> = {};
    const request = vi.fn(({ path, query }: MockRequestArg) => {
      if (path === '/api/2.0/sql/statements') return sqlSucceeded([['alice@example.invalid']]);
      if (path === '/api/2.2/jobs/list') {
        const name = query?.name;
        return { jobs: [{ job_id: name === 'cap-benchmark-intake' ? 901 : 902, settings: { name } }] };
      }
      const run = {
        job_id: 902,
        run_id: 777,
        status: { state: 'TERMINATED', termination_details: { code } },
        job_parameters: [
          { name: 'mode', value: 'prove_uploaded' },
          { name: 'proof_id', value: 'proof-1' },
          { name: 'task_slug', value: 'sample' },
          { name: 'task_dir', value: '@kit/evals/harbor/tasks/custom/sample' },
        ],
        tasks: [{ run_id: 778 }],
      };
      if (path === '/api/2.2/jobs/runs/get') return run;
      if (path === '/api/2.2/jobs/runs/list') return { runs: [run] };
      if (path === '/api/2.2/jobs/runs/get-output' && query?.run_id === '778') {
        if (output.expired) throw Object.assign(new Error('Output expired'), { statusCode: 404 });
        return output;
      }
      throw new Error(`Unexpected call: ${path}`);
    });
    getExecutionContextMock.mockReturnValue({ client: { apiClient: { request } } });
    const { app, invoke } = createTestRouter();
    registerBenchmarks(app, async (_req, fn) => fn(), env);
    async function check(result: string | null, data: Record<string, unknown>, passed: boolean | null, issue?: string) {
      code = result;
      output = data;
      const active = await invoke('GET', '/api/cc/benchmarks/runs/:run', { params: { run: '777' } });
      const recent = await invoke('GET', '/api/cc/benchmarks/proof-runs');
      expect(active.status).toBe(200);
      expect(recent.status).toBe(200);
      const row = (recent.json as { runs: UploadedProofRunSummary[] }).runs[0];
      const detail = active.json as BenchmarkRunStatusResponse;
      expect(row).toMatchObject({ state: 'TERMINATED', result, proofPassed: passed });
      expect(detail).toMatchObject({ state: 'TERMINATED', result });
      expect(detail.generateSummary?.proofPassed ?? null).toBe(passed);
      expect(row.proofIssue).toBe(issue);
      expect(detail.proofIssue).toBe(issue);
      return detail;
    }
    const failed = await check(
      'RUN_EXECUTION_ERROR',
      { logs: pass, error: 'cleanup failed' },
      null,
      'passed_summary_only'
    );
    expect(failed.error).toBe('cleanup failed');
    expect(failed.generateSummary).toBeNull();
    await check(null, { logs: pass }, null, 'passed_summary_only');
    await check('RUN_EXECUTION_ERROR', { expired: true }, null);
    await check('FAILED', { logs: 'no summary', error: pass }, null);
    await check('FAILED', { logs: pass, error: fail }, null, 'summary_mismatch');
    await check('FAILED', { logs: fail }, false);
    await check('SUCCESS', { logs: fail }, false);
    await check('SUCCESS', { logs: pass, logs_truncated: true }, null);
    await check('SUCCESS', { logs: 'quoted output: ' + pass }, null);
    for (const logs of [
      pass.replace('proof-1', 'proof-2'),
      pass.replace('sample', 'another'),
      pass.replace('proof_id=', 'gen_id='),
      pass.replace('status=passed', 'status=failed_proof'),
      fail + '\n' + pass,
      'proof_point=weak status=fail reward=1\n' + pass,
    ]) {
      await check('SUCCESS', { logs }, null, 'summary_mismatch');
    }
    const legacy = await check('SUCCESS', { logs: pass }, true);
    expect(legacy.generateSummary?.proofPoints?.weak).toEqual({ status: 'unknown', reward: null, integrity: null });
    const explicit = await check('SUCCESS', { logs: 'proof_point=weak reward=0.25\n' + pass }, true);
    expect(explicit.generateSummary?.proofPoints?.weak).toMatchObject({ status: 'pass', reward: 0.25 });
    const skipped = await check('SUCCESS', { logs: 'proof_point=weak status=skipped\n' + pass }, true);
    expect(skipped.generateSummary?.proofPoints?.weak).toMatchObject({ status: 'not_run', reward: null });
  });

  it('GET /api/cc/benchmarks/proof-runs enforces OBO access, isolates staged runs by caller hash, and parses proofPassed fail-closed', async () => {
    const { stagingUserHashOf } = await import('@app/server/skills-staging');
    const aliceHash = stagingUserHashOf('alice@example.invalid');
    const bobHash = stagingUserHashOf('bob@example.invalid');
    let canAccess = false;
    let jobsListCalls = 0;

    const requestMock = vi
      .fn<(arg: MockRequestArg) => Promise<unknown>>()
      .mockImplementation(({ path, query, payload }) => {
        if (path === '/api/2.0/sql/statements' && payload?.statement?.includes('IDENTIFIER(:tbl)')) {
          if (!canAccess) {
            return Promise.resolve(sqlFailed('PERMISSION_DENIED', 'User lacks SELECT on benchmark_examples'));
          }
          return Promise.resolve(sqlSucceeded([]));
        }
        if (path === '/api/2.0/sql/statements' && payload?.statement === 'SELECT current_user()') {
          return Promise.resolve(sqlSucceeded([['alice@example.invalid']]));
        }
        if (path === '/api/2.2/jobs/list') {
          jobsListCalls += 1;
          return Promise.resolve({ jobs: [{ job_id: 902, settings: { name: 'cap-benchmark-generate' } }] });
        }
        if (path === '/api/2.2/jobs/runs/list') {
          return Promise.resolve({
            runs: [
              // 1) Alice's passed staged proof
              {
                run_id: 7001,
                start_time: 1700000400000,
                run_page_url: 'https://ws.example/#job/902/run/7001',
                status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
                job_parameters: [
                  { name: 'mode', value: 'prove_uploaded' },
                  { name: 'proof_id', value: 'proof-alice-pass' },
                  { name: 'task_slug', value: 'struct-fold-01' },
                  {
                    name: 'task_dir',
                    value: `/Volumes/${env.catalog}/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/stg-alice-01`,
                  },
                ],
                tasks: [{ run_id: 7101 }],
              },
              // 2) Bob's staged proof -> MUST NOT be exposed to Alice
              {
                run_id: 7002,
                start_time: 1700000500000,
                run_page_url: 'https://ws.example/#job/902/run/7002',
                status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
                job_parameters: [
                  { name: 'mode', value: 'prove_uploaded' },
                  { name: 'proof_id', value: 'proof-bob-secret' },
                  { name: 'task_slug', value: 'bob-private-task' },
                  {
                    name: 'task_dir',
                    value: `/Volumes/${env.catalog}/cap_evals/upload_inbox/_tasks_staging/${bobHash}/stg-bob-99`,
                  },
                ],
                tasks: [{ run_id: 7102 }],
              },
              // 3) Alice's lint-failed run that exited 0 (result=SUCCESS) with proof_passed=False -> MUST report proofPassed: false
              {
                run_id: 7003,
                start_time: 1700000300000,
                run_page_url: 'https://ws.example/#job/902/run/7003',
                status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
                job_parameters: [
                  { name: 'mode', value: 'prove_uploaded' },
                  { name: 'proof_id', value: 'proof-alice-lint-fail' },
                  { name: 'task_slug', value: 'struct-fold-02' },
                  {
                    name: 'task_dir',
                    value: `/Volumes/${env.catalog}/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/stg-alice-02`,
                  },
                ],
                tasks: [{ run_id: 7103 }],
              },
              // 4) Alice's terminated SUCCESS run with unparseable logs -> fail-closed proofPassed: null (NOT true)
              {
                run_id: 7004,
                start_time: 1700000200000,
                run_page_url: 'https://ws.example/#job/902/run/7004',
                status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
                job_parameters: [
                  { name: 'mode', value: 'prove_uploaded' },
                  { name: 'proof_id', value: 'proof-alice-unparsed' },
                  { name: 'task_slug', value: 'struct-fold-03' },
                  {
                    name: 'task_dir',
                    value: `/Volumes/${env.catalog}/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/stg-alice-03`,
                  },
                ],
                tasks: [{ run_id: 7104 }],
              },
              // 5) Installed @kit task still RUNNING
              {
                run_id: 7005,
                start_time: 1700000450000,
                run_page_url: 'https://ws.example/#job/902/run/7005',
                status: { state: 'RUNNING' },
                job_parameters: [
                  { name: 'mode', value: 'prove_uploaded' },
                  { name: 'proof_id', value: 'proof-kit-running' },
                  { name: 'task_slug', value: 'installed-task' },
                  { name: 'task_dir', value: '@kit/evals/harbor/tasks/custom/installed-task' },
                ],
                tasks: [{ run_id: 7105 }],
              },
              // 6) Non-prove_uploaded generate run -> ignored
              {
                run_id: 7006,
                start_time: 1700000600000,
                status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
                job_parameters: [
                  { name: 'mode', value: 'generate' },
                  { name: 'gen_id', value: 'gen-1' },
                  { name: 'task_slug', value: 'gen-task' },
                ],
                tasks: [{ run_id: 7106 }],
              },
              // 7) A failed Job may have printed a passing proof summary before failing.
              {
                run_id: 7007,
                start_time: 1700000250000,
                run_page_url: 'https://ws.example/#job/902/run/7007',
                status: { state: 'TERMINATED', termination_details: { code: 'FAILED' } },
                job_parameters: [
                  { name: 'mode', value: 'prove_uploaded' },
                  { name: 'proof_id', value: 'proof-alice-job-failed' },
                  { name: 'task_slug', value: 'struct-fold-04' },
                  {
                    name: 'task_dir',
                    value: `/Volumes/${env.catalog}/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/stg-alice-04`,
                  },
                ],
                tasks: [{ run_id: 7107 }],
              },
              // 8) Path-traversal `..` escaping caller prefix into Bob's folder -> MUST be rejected
              {
                run_id: 7008,
                start_time: 1700000550000,
                run_page_url: 'https://ws.example/#job/902/run/7008',
                status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
                job_parameters: [
                  { name: 'mode', value: 'prove_uploaded' },
                  { name: 'proof_id', value: 'proof-dotdot-escape' },
                  { name: 'task_slug', value: 'escape-task' },
                  {
                    name: 'task_dir',
                    value: `/Volumes/${env.catalog}/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/../${bobHash}/stg-bob-99`,
                  },
                ],
                tasks: [{ run_id: 7108 }],
              },
              // 9) Path-traversal `..` inside @kit prefix -> MUST be rejected
              {
                run_id: 7009,
                start_time: 1700000560000,
                run_page_url: 'https://ws.example/#job/902/run/7009',
                status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
                job_parameters: [
                  { name: 'mode', value: 'prove_uploaded' },
                  { name: 'proof_id', value: 'proof-kit-dotdot' },
                  { name: 'task_slug', value: 'kit-escape-task' },
                  {
                    name: 'task_dir',
                    value: '@kit/evals/harbor/tasks/../../../etc/passwd',
                  },
                ],
                tasks: [{ run_id: 7109 }],
              },
            ],
          });
        }
        if (path === '/api/2.2/jobs/runs/get-output') {
          const rid = query?.run_id;
          if (rid === '7101') {
            return Promise.resolve({
              logs: 'proof_id=proof-alice-pass task_slug=struct-fold-01 status=passed proof_passed=True advisories=0\n',
            });
          }
          if (rid === '7103') {
            return Promise.resolve({
              logs: 'proof_id=proof-alice-lint-fail task_slug=struct-fold-02 status=failed_lint proof_passed=False advisories=0\n',
            });
          }
          if (rid === '7104') {
            return Promise.resolve({ logs: 'truncated log output without summary line\n' });
          }
          if (rid === '7107') {
            // Even if logs existed with proof_passed=True, a non-SUCCESS run must NEVER be marked passed
            return Promise.resolve({
              logs: 'proof_id=proof-alice-job-failed task_slug=struct-fold-04 status=passed proof_passed=True advisories=0\n',
            });
          }
          return Promise.resolve({ logs: '' });
        }
        return Promise.reject(new Error(`Unexpected call: ${path} ${payload?.statement ?? ''}`));
      });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: requestMock }, config: { authenticate: vi.fn() } },
    });

    const router = createTestRouter();
    registerBenchmarks(router.app, async (_req, fn) => fn(), env);

    // 1) OBO access denied -> 403 and 0 SP jobs/list calls
    const denied = await router.invoke('GET', '/api/cc/benchmarks/proof-runs');
    expect(denied.status).toBe(403);
    expect(jobsListCalls).toBe(0);

    // 2) Authorized caller sees own staged runs + @kit runs, never Bob's, with fail-closed proofPassed
    canAccess = true;
    const ok = await router.invoke('GET', '/api/cc/benchmarks/proof-runs');
    expect(ok.status).toBe(200);
    const body = ok.json as {
      runs: Array<{
        run: number;
        proofId: string;
        taskSlug: string;
        stagingId: string | null;
        state: string;
        proofPassed: boolean | null;
      }>;
    };
    expect(body.runs.map((r) => r.proofId)).toEqual([
      'proof-kit-running',
      'proof-alice-pass',
      'proof-alice-lint-fail',
      'proof-alice-job-failed',
      'proof-alice-unparsed',
    ]);
    expect(body.runs.find((r) => r.proofId === 'proof-bob-secret')).toBeUndefined();
    expect(body.runs.find((r) => r.proofId === 'proof-dotdot-escape')).toBeUndefined();
    expect(body.runs.find((r) => r.proofId === 'proof-kit-dotdot')).toBeUndefined();
    expect(body.runs.find((r) => r.proofId === 'proof-alice-job-failed')).toMatchObject({
      stagingId: 'stg-alice-04',
      result: 'FAILED',
      proofPassed: null,
      proofIssue: 'passed_summary_only',
    });
    expect(body.runs.find((r) => r.proofId === 'proof-alice-pass')).toMatchObject({
      stagingId: 'stg-alice-01',
      proofPassed: true,
    });
    expect(body.runs.find((r) => r.proofId === 'proof-alice-lint-fail')).toMatchObject({
      stagingId: 'stg-alice-02',
      proofPassed: false,
    });
    expect(body.runs.find((r) => r.proofId === 'proof-alice-unparsed')).toMatchObject({
      stagingId: 'stg-alice-03',
      proofPassed: null,
    });
    expect(body.runs.find((r) => r.proofId === 'proof-kit-running')).toMatchObject({
      stagingId: null,
      state: 'RUNNING',
      proofPassed: null,
    });
  });

  it('paginates GET /api/cc/benchmarks/proof-runs with page_token and finds caller passing proof on page 2', async () => {
    const { stagingUserHashOf } = await import('@app/server/skills-staging');
    const aliceHash = stagingUserHashOf('alice@example.com');
    const bobHash = stagingUserHashOf('bob@example.com');
    const runsListCalls: Array<Record<string, string> | undefined> = [];

    const requestMock = vi
      .fn()
      .mockImplementation(
        (opts: { path: string; query?: Record<string, string>; payload?: { statement?: string } }) => {
          const { path, query, payload } = opts;
          if (path === '/api/2.0/sql/statements') {
            const sql = payload?.statement ?? '';
            if (sql.includes('SELECT current_user()')) {
              return Promise.resolve({
                status: { state: 'SUCCEEDED' },
                result: { data_array: [['alice@example.com']] },
              });
            }
            return Promise.resolve({ status: { state: 'SUCCEEDED' }, result: { data_array: [] } });
          }
          if (path === '/api/2.2/jobs/list') {
            return Promise.resolve({ jobs: [{ job_id: 902, settings: { name: 'cap-benchmark-generate' } }] });
          }
          if (path === '/api/2.2/jobs/runs/list') {
            runsListCalls.push(query);
            if (!query?.page_token) {
              // Page 1: 25 runs belonging to Bob (different user) + next_page_token
              return Promise.resolve({
                runs: Array.from({ length: 25 }, (_, idx) => ({
                  run_id: 8000 + idx,
                  start_time: 1700000900000 - idx * 1000,
                  status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
                  job_parameters: [
                    { name: 'mode', value: 'prove_uploaded' },
                    { name: 'proof_id', value: `proof-bob-${idx}` },
                    { name: 'task_slug', value: `bob-task-${idx}` },
                    {
                      name: 'task_dir',
                      value: `/Volumes/${env.catalog}/cap_evals/upload_inbox/_tasks_staging/${bobHash}/stg-bob-${idx}`,
                    },
                  ],
                  tasks: [{ run_id: 8100 + idx }],
                })),
                next_page_token: 'tok-page-2',
              });
            }
            if (query.page_token === 'tok-page-2') {
              // Page 2: Alice's passing proof!
              return Promise.resolve({
                runs: [
                  {
                    run_id: 8201,
                    start_time: 1700000100000,
                    run_page_url: 'https://ws.example/#job/902/run/8201',
                    status: { state: 'TERMINATED', termination_details: { code: 'SUCCESS' } },
                    job_parameters: [
                      { name: 'mode', value: 'prove_uploaded' },
                      { name: 'proof_id', value: 'proof-alice-page2' },
                      { name: 'task_slug', value: 'page2-task' },
                      {
                        name: 'task_dir',
                        value: `/Volumes/${env.catalog}/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/stg-alice-p2`,
                      },
                    ],
                    tasks: [{ run_id: 8301 }],
                  },
                ],
              });
            }
          }
          if (path === '/api/2.2/jobs/runs/get-output' && query?.run_id === '8301') {
            return Promise.resolve({
              logs: 'proof_id=proof-alice-page2 task_slug=page2-task status=passed proof_passed=True advisories=0\n',
            });
          }
          return Promise.reject(new Error(`Unexpected call: ${path}`));
        }
      );
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: requestMock }, config: { authenticate: vi.fn() } },
    });

    const router = createTestRouter();
    registerBenchmarks(router.app, async (_req, fn) => fn(), env);
    const resp = await router.invoke('GET', '/api/cc/benchmarks/proof-runs');
    expect(resp.status).toBe(200);
    expect(runsListCalls).toHaveLength(2);
    expect(runsListCalls[0]?.limit).toBe(String(PROOF_RUNS_PAGE_LIMIT));
    expect(runsListCalls[1]?.page_token).toBe('tok-page-2');
    const body = resp.json as {
      runs: Array<{ proofId: string; stagingId: string | null; proofPassed: boolean | null }>;
    };
    expect(body.runs).toEqual([
      expect.objectContaining({
        proofId: 'proof-alice-page2',
        stagingId: 'stg-alice-p2',
        proofPassed: true,
      }),
    ]);
  });

  it('rejects incomplete Studio discovery across page loss and malformed directory replies', async () => {
    const opts = {
      workspaceUrl: 'https://ws.example',
      directoryPath: '/Volumes/cat/s/v',
      catalog: 'cat',
      authenticate: () => {},
      requireComplete: true,
    };
    const first = () =>
      Response.json({
        contents: [{ name: 'a', path: '/Volumes/cat/s/v/a/', is_directory: true }],
        next_page_token: 'page2',
      });
    for (const response of [
      new Response('', { status: 404 }),
      first(),
      Response.json({ contents: [{}] }),
      Response.json({ contents: 'bad' }),
      new Response('unreadable'),
    ]) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(first()).mockResolvedValueOnce(response);
      await expect(listVolumeDirectoryAsUser({ ...opts, fetchImpl })).rejects.toThrow();
    }
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(first());
    await expect(listVolumeDirectoryAsUser({ ...opts, fetchImpl, maxPages: 1 })).rejects.toThrow();
    expect(
      await listVolumeDirectoryAsUser({
        ...opts,
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValueOnce(new Response('', { status: 404 })),
      })
    ).toBeNull();
  });

  it('listVolumeDirectoryAsUser and getVolumeFileAsUser omit overwrite param, paginate, and enforce maxBytes', async () => {
    const fetchedUrls: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      fetchedUrls.push(url);
      if (url.includes('/api/2.0/fs/directories') && !url.includes('page_token=')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              contents: [{ path: '/Volumes/cat/s/v/a', name: 'a', is_directory: true, last_modified: 100 }],
              next_page_token: 'p2',
            }),
            { status: 200 }
          )
        );
      }
      if (url.includes('page_token=p2')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              contents: [{ path: '/Volumes/cat/s/v/b', name: 'b', is_directory: false, file_size: 12 }],
            }),
            { status: 200 }
          )
        );
      }
      if (url.includes('/api/2.0/fs/files/Volumes/cat/s/v/small.txt')) {
        return Promise.resolve(new Response('hello', { status: 200, headers: { 'content-length': '5' } }));
      }
      if (url.includes('/api/2.0/fs/files/Volumes/cat/s/v/big.txt')) {
        return Promise.resolve(new Response('x'.repeat(100), { status: 200, headers: { 'content-length': '100' } }));
      }
      return Promise.resolve(new Response('', { status: 404 }));
    });

    const entries = await listVolumeDirectoryAsUser({
      workspaceUrl: 'https://ws.example',
      directoryPath: '/Volumes/cat/s/v',
      catalog: 'cat',
      authenticate: () => {},
      fetchImpl,
    });
    expect(entries?.map((e) => e.name)).toEqual(['a', 'b']);

    const bytes = await getVolumeFileAsUser({
      workspaceUrl: 'https://ws.example',
      volumePath: '/Volumes/cat/s/v/small.txt',
      catalog: 'cat',
      authenticate: () => {},
      maxBytes: 10,
      fetchImpl,
    });
    expect(bytes?.toString('utf8')).toBe('hello');

    await expect(
      getVolumeFileAsUser({
        workspaceUrl: 'https://ws.example',
        volumePath: '/Volumes/cat/s/v/big.txt',
        catalog: 'cat',
        authenticate: () => {},
        maxBytes: 10,
        fetchImpl,
      })
    ).rejects.toThrow(/exceeds maximum allowed size/i);

    for (const u of fetchedUrls) {
      expect(u).not.toContain('overwrite=');
    }
  });

  it('POST /api/cc/benchmarks/prove-uploaded rehydrates a volume-only staged task when in-memory store is empty', async () => {
    const { stagingUserHashOf } = await import('@app/server/skills-staging');
    const aliceHash = stagingUserHashOf('alice@example.com');
    const sid = 'stg-999999999999999999999999';
    const root = `/Volumes/${env.catalog}/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/${sid}`;
    const files: Record<string, Buffer> = {
      [`${root}/task.toml`]: Buffer.from('[task]\nname = "custom/rehydrated-prove"\n', 'utf8'),
      [`${root}/instruction.md`]: Buffer.from('# Solve\n', 'utf8'),
      [`${root}/environment/Dockerfile`]: Buffer.from('FROM ubuntu:24.04\n', 'utf8'),
      [`${root}/tests/test.sh`]: Buffer.from('#!/usr/bin/env bash\nexit 0\n', 'utf8'),
      [`${root}/solution/solve.sh`]: Buffer.from('#!/usr/bin/env bash\nexit 0\n', 'utf8'),
    };
    const volumeReader = {
      listDir: (dir: string) => {
        if (dir === root) {
          return Promise.resolve([
            { path: `${root}/task.toml`, name: 'task.toml', isDirectory: false, fileSize: 36 },
            { path: `${root}/instruction.md`, name: 'instruction.md', isDirectory: false, fileSize: 8 },
            { path: `${root}/environment`, name: 'environment', isDirectory: true },
            { path: `${root}/tests`, name: 'tests', isDirectory: true },
            { path: `${root}/solution`, name: 'solution', isDirectory: true },
          ]);
        }
        if (dir === `${root}/environment`) {
          return Promise.resolve([
            { path: `${root}/environment/Dockerfile`, name: 'Dockerfile', isDirectory: false, fileSize: 18 },
          ]);
        }
        if (dir === `${root}/tests`) {
          return Promise.resolve([
            { path: `${root}/tests/test.sh`, name: 'test.sh', isDirectory: false, fileSize: 26 },
          ]);
        }
        if (dir === `${root}/solution`) {
          return Promise.resolve([
            { path: `${root}/solution/solve.sh`, name: 'solve.sh', isDirectory: false, fileSize: 26 },
          ]);
        }
        return Promise.resolve(null);
      },
      getFile: (p: string) => Promise.resolve(files[p] ?? null),
    };

    const runNowPayloads: Array<Record<string, unknown>> = [];
    const requestMock = vi.fn().mockImplementation((opts: { path: string; payload?: Record<string, unknown> }) => {
      if (opts.path === '/api/2.0/sql/statements') {
        const sql = typeof opts.payload?.statement === 'string' ? opts.payload.statement : '';
        if (sql.includes('SELECT current_user()')) {
          return Promise.resolve({ status: { state: 'SUCCEEDED' }, result: { data_array: [['alice@example.com']] } });
        }
        if (sql.includes('is_account_group_member')) {
          return Promise.resolve({ status: { state: 'SUCCEEDED' }, result: { data_array: [['true']] } });
        }
        return Promise.resolve({ status: { state: 'SUCCEEDED' }, result: { data_array: [] } });
      }
      if (opts.path === '/api/2.2/jobs/list') {
        return Promise.resolve({ jobs: [{ job_id: 902, settings: { name: 'cap-benchmark-generate' } }] });
      }
      if (opts.path === '/api/2.2/jobs/run-now') {
        runNowPayloads.push(opts.payload ?? {});
        return Promise.resolve({ run_id: 5511 });
      }
      return Promise.reject(new Error(`Unexpected call: ${opts.path}`));
    });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: requestMock }, config: { authenticate: vi.fn() } },
    });

    const emptyStore = new StagedTaskStore();
    const router = createTestRouter();
    registerBenchmarks(router.app, async (_req, fn) => fn(), env, {
      stagedTaskStore: emptyStore,
      taskVolumeReader: volumeReader,
    });
    const resp = await router.invoke('POST', '/api/cc/benchmarks/prove-uploaded', {
      headers: { 'x-cc-action': 'prove-uploaded', 'content-type': 'application/json' },
      body: { stagingId: sid },
    });
    expect(resp.status).toBe(200);
    expect(resp.json).toMatchObject({ run: 5511, taskSlug: 'rehydrated-prove', taskDir: root });
    expect(runNowPayloads).toHaveLength(1);
    expect(emptyStore.getForUser(sid, 'alice@example.com').ok).toBe(true);
  });

  it('GET /api/cc/benchmarks/generated-preview reads OBO from benchmark_sessions, scrubs secrets, hides grader by default, and includes grader only when include_grader=true', async () => {
    const genDir = `/Volumes/${env.catalog}/cap_evals/benchmark_sessions/ex-alpha/generated/gen-123`;
    const secretToken = 'dapi' + '9999888877776666';
    const files: Record<string, Buffer> = {
      [`${genDir}/report.json`]: Buffer.from(
        JSON.stringify({
          status: 'passed',
          proof: {
            passed: true,
            good: { reward: 1, integrity: 1 },
            weak: null,
            nop: { reward: 0, integrity: 1 },
            errors: [],
          },
          solvability_warnings: [`Function foo references token=${secretToken}`],
          static_issues: [],
          lint_errors: [],
          error_tail: [],
        }),
        'utf8'
      ),
      [`${genDir}/task/instruction.md`]: Buffer.from(`# Fix parser\nNever use Bearer ${secretToken}\n`, 'utf8'),
      [`${genDir}/task/environment/Dockerfile`]: Buffer.from('FROM ubuntu:24.04\nRUN echo ok\n', 'utf8'),
      [`${genDir}/task/solution/solve.sh`]: Buffer.from('#!/usr/bin/env bash\necho fixed\n', 'utf8'),
      [`${genDir}/task/tests/test.sh`]: Buffer.from('#!/usr/bin/env bash\nexec bash verify.sh\n', 'utf8'),
      [`${genDir}/task/tests/expected_tests.json`]: Buffer.from('{"tests":["test_a"]}\n', 'utf8'),
      [`${genDir}/task/tests/hidden/test_a.py`]: Buffer.from(
        `def test_a():\n    assert "password=mysecretval" != ""\n`,
        'utf8'
      ),
      [`${genDir}/task/tests/hidden/link.py`]: Buffer.from('# symlink content must never be returned\n', 'utf8'),
    };
    const requestedFiles: string[] = [];
    const listedDirs: string[] = [];
    const sessionsReader = {
      listDir: (dir: string) => {
        listedDirs.push(dir);
        if (dir === `${genDir}/task/tests/hidden`) {
          return Promise.resolve([
            { path: `${genDir}/task/tests/hidden/test_a.py`, name: 'test_a.py', isDirectory: false, fileSize: 55 },
            {
              path: `${genDir}/task/tests/hidden/link.py`,
              name: 'link.py',
              isDirectory: false,
              isSymlink: true,
              fileSize: 10,
            },
            { path: `${genDir}/task/tests/hidden/sub`, name: 'sub', isDirectory: true },
          ]);
        }
        return Promise.resolve(null);
      },
      getFile: (p: string) => {
        requestedFiles.push(p);
        return Promise.resolve(files[p] ?? null);
      },
    };

    let sawAsUser = false;
    const requestMock = vi.fn().mockImplementation((opts: { path: string }) => {
      if (opts.path === '/api/2.0/sql/statements') {
        return Promise.resolve({ status: { state: 'SUCCEEDED' }, result: { data_array: [['1']] } });
      }
      return Promise.reject(new Error(`Unexpected call: ${opts.path}`));
    });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: requestMock }, config: { authenticate: vi.fn() } },
    });

    const router = createTestRouter();
    registerBenchmarks(
      router.app,
      async (_req, fn) => {
        sawAsUser = true;
        return fn();
      },
      env,
      { benchmarkSessionsVolumeReader: sessionsReader }
    );

    // 1. Default request: omits hidden grader tests, scrubs secrets, reports 2-point proof (hasWeak: false).
    const defaultResp = await router.invoke('GET', '/api/cc/benchmarks/generated-preview', {
      query: { primary_example_id: 'ex-alpha', gen_id: 'gen-123' },
    });
    expect(sawAsUser).toBe(true);
    expect(defaultResp.status).toBe(200);
    const defaultBody = defaultResp.json as Record<string, unknown>;
    expect(defaultBody.graderIncluded).toBe(false);
    expect(defaultBody.graderFiles).toEqual([]);
    expect(listedDirs).toHaveLength(0);
    expect(requestedFiles.some((p) => p.includes('/tests/'))).toBe(false);
    expect(requestedFiles.some((p) => p.includes('trajectory.json'))).toBe(false);
    expect(JSON.stringify(defaultBody)).not.toContain(secretToken);
    expect((defaultBody.instruction as { content: string }).content).toContain('[REDACTED]');
    const report = defaultBody.report as {
      hasWeak: boolean;
      proof: { good: { reward: number }; weak: null; nop: { reward: number } };
      advisories: string[];
    };
    expect(report.hasWeak).toBe(false);
    expect(report.proof.good.reward).toBe(1);
    expect(report.proof.weak).toBeNull();
    expect(report.proof.nop.reward).toBe(0);
    expect(report.advisories[0]).toContain('[REDACTED]');

    // 2. With include_grader=true: includes tests/test.sh, expected_tests.json, and regular hidden test files (no symlinks/dirs), scrubbed.
    const graderResp = await router.invoke('GET', '/api/cc/benchmarks/generated-preview', {
      query: { primary_example_id: 'ex-alpha', gen_id: 'gen-123', include_grader: 'true' },
    });
    expect(graderResp.status).toBe(200);
    const graderBody = graderResp.json as {
      graderIncluded: boolean;
      graderFiles: Array<{ path: string; content: string }>;
    };
    expect(graderBody.graderIncluded).toBe(true);
    expect(graderBody.graderFiles.map((f) => f.path)).toEqual([
      'tests/test.sh',
      'tests/expected_tests.json',
      'tests/hidden/test_a.py',
    ]);
    expect(graderBody.graderFiles[2].content).toContain('password=[REDACTED]');
    expect(graderBody.graderFiles[2].content).not.toContain('mysecretval');

    // 3. Rejects traversal / invalid IDs with 400.
    const badId = await router.invoke('GET', '/api/cc/benchmarks/generated-preview', {
      query: { primary_example_id: '../etc', gen_id: 'gen-123' },
    });
    expect(badId.status).toBe(400);

    // 4. Returns 404 when no generated artifacts exist.
    const missing = await router.invoke('GET', '/api/cc/benchmarks/generated-preview', {
      query: { primary_example_id: 'ex-missing', gen_id: 'gen-404' },
    });
    expect(missing.status).toBe(404);
  });

  it('GET /api/cc/benchmarks/generated-preview refuses SP-only context (401) and reports benchmark_sessions on 403 PERMISSION_DENIED', async () => {
    const requestMock = vi.fn().mockImplementation((opts: { path: string }) => {
      if (opts.path === '/api/2.0/sql/statements') {
        return Promise.resolve({ status: { state: 'SUCCEEDED' }, result: { data_array: [['1']] } });
      }
      return Promise.reject(new Error(`Unexpected call: ${opts.path}`));
    });
    getExecutionContextMock.mockReturnValue({
      client: { apiClient: { request: requestMock }, config: { authenticate: vi.fn() } },
    });
    getCallerContextMock.mockReturnValue({ principal: { type: 'sp' }, client: { config: { authenticate: vi.fn() } } });

    const router = createTestRouter();
    registerBenchmarks(router.app, async (_req, fn) => fn(), env);
    const spResp = await router.invoke('GET', '/api/cc/benchmarks/generated-preview', {
      query: { primary_example_id: 'ex-alpha', gen_id: 'gen-123' },
    });
    expect(spResp.status).toBe(401);

    // Verify getVolumeFileAsUser surfaces benchmark_sessions (not upload_inbox) when volumeLabel is set.
    const fetch403: typeof fetch = () =>
      Promise.resolve(
        new Response(JSON.stringify({ error_code: 'PERMISSION_DENIED', message: 'User lacks READ_VOLUME' }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    await expect(
      getVolumeFileAsUser({
        workspaceUrl: env.workspaceUrl,
        volumePath: `/Volumes/${env.catalog}/cap_evals/benchmark_sessions/ex-alpha/generated/gen-123/report.json`,
        catalog: env.catalog,
        volumeLabel: 'benchmark_sessions',
        authenticate: vi.fn(),
        fetchImpl: fetch403,
      })
    ).rejects.toThrow(/cap_evals\.benchmark_sessions/);
  });
});
