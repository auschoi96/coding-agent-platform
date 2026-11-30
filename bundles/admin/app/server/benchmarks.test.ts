import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_UPLOAD_BYTES,
  csrfProblem,
  parseGenerateLogs,
  parseIntakeLogs,
  parsePricesYaml,
  previewDigestOf,
  stagingVolumePath,
  validateGenerateInput,
  validateIngestInput,
  validateUploadInput,
  verifyPreviewDigest,
} from './benchmark-logic';
import {
  Refused,
  assertCanReadActiveExamples,
  assertCanReadSession,
  classifyUploadFailure,
  listActiveExamples,
  putVolumeFileAsUser,
  readRawBody,
} from './benchmarks';
import { previewCost } from '../shared/cost-preview';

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

// Synthetic test rates matching evals/harbor/tests/fixtures/cost-preview-cases.json (never vendor list prices).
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

  it('maps staging filename to trace.json for mlflow and session.jsonl for claude_code/codex', () => {
    expect(stagingVolumePath('example_cat', 'ex_1', 'claude_code')).toBe(
      '/Volumes/example_cat/cap_evals/benchmark_sessions/_staging/ex_1/session.jsonl'
    );
    expect(stagingVolumePath('example_cat', 'ex_1', 'codex')).toBe(
      '/Volumes/example_cat/cap_evals/benchmark_sessions/_staging/ex_1/session.jsonl'
    );
    expect(stagingVolumePath('example_cat', 'ex_1', 'mlflow')).toBe(
      '/Volumes/example_cat/cap_evals/benchmark_sessions/_staging/ex_1/trace.json'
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
  it('sends PUT with application/octet-stream, raw binary body, overwrite=true, and user Authorization header', async () => {
    const rawBytes = Buffer.from('{"type":"user","text":"fix bug"}\n', 'utf8');
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
    const authToken = 'Bearer dapi_test_obo_secret_do_not_leak';

    await putVolumeFileAsUser({
      workspaceUrl: 'https://example.cloud.databricks.com/',
      volumePath: '/Volumes/example_cat/cap_evals/benchmark_sessions/_staging/ex_1/session.jsonl',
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
      'https://example.cloud.databricks.com/api/2.0/fs/files/Volumes/example_cat/cap_evals/benchmark_sessions/_staging/ex_1/session.jsonl?overwrite=true'
    );
    expect(init?.method).toBe('PUT');
    const sentHeaders = init?.headers as Headers;
    expect(sentHeaders.get('Content-Type')).toBe('application/octet-stream');
    expect(sentHeaders.get('Authorization')).toBe(authToken);
    expect(init?.body).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(init?.body as Uint8Array).equals(rawBytes)).toBe(true);
  });

  it('surfaces a clean 403 WRITE_VOLUME hint on UC PERMISSION_DENIED and logs status + error_class without leaking headers', async () => {
    const authToken = 'Bearer super_secret_token_value_12345';
    const mockFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        new Response(
          JSON.stringify({ error_code: 'PERMISSION_DENIED', message: 'User does not have WRITE VOLUME on Volume' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        )
      );
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    let caught: unknown = null;
    try {
      try {
        await putVolumeFileAsUser({
          workspaceUrl: 'https://example.cloud.databricks.com',
          volumePath: '/Volumes/example_cat/cap_evals/benchmark_sessions/_staging/ex_2/session.jsonl',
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
      expect(err.message).toContain('PERMISSION_DENIED');
      expect(err.message).toContain('WRITE_VOLUME');
      expect(err.message).toContain('example_cat.cap_evals.benchmark_sessions');
      expect(err.message).not.toContain('sign out of cap-admin');
      expect(err.message).not.toContain(authToken);
      expect(err.message).not.toContain('super_secret_token');

      expect(errSpy).toHaveBeenCalledTimes(1);
      const logged = String(errSpy.mock.calls[0][0]);
      expect(logged).toContain('"status":403');
      expect(logged).toContain('"error_code":"PERMISSION_DENIED"');
      expect(logged).not.toContain('User does not have');
      expect(logged).not.toContain(authToken);
      expect(logged).not.toContain('super_secret_token');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('surfaces a sign-out / re-auth hint on 403 Invalid scope without blaming WRITE_VOLUME or leaking headers/body', async () => {
    const authToken = 'Bearer super_secret_token_scope_67890';
    // Databricks answers a missing OBO scope with 403 plain-text (often Content-Type: text/html).
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('Invalid scope, required scopes: files; internal-body-marker-xyz', {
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
          volumePath: '/Volumes/example_cat/cap_evals/benchmark_sessions/_staging/ex_3/session.jsonl',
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
      expect(err.message).toContain('sign out of cap-admin and back in');
      expect(err.message).toContain('/.auth/sign_out');
      expect(err.message).toContain('open it in a new window');
      expect(err.message).toContain('consent prompt');
      expect(err.message).not.toContain('WRITE_VOLUME');
      expect(err.message).not.toContain('user-consent');
      expect(err.message).not.toContain('internal-body-marker-xyz');
      expect(err.message).not.toContain(authToken);
      expect(err.message).not.toContain('super_secret_token');

      expect(errSpy).toHaveBeenCalledTimes(1);
      const logged = String(errSpy.mock.calls[0][0]);
      expect(logged).toContain('"status":403');
      expect(logged).toContain('"error_code":"INVALID_SCOPE"');
      expect(logged).not.toContain('internal-body-marker-xyz');
      expect(logged).not.toContain(authToken);
      expect(logged).not.toContain('super_secret_token');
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
    });
  });

  it('names both possibilities on any other 403 and logs only status + error_code without leaking body or headers', async () => {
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
          volumePath: '/Volumes/example_cat/cap_evals/benchmark_sessions/_staging/ex_4/session.jsonl',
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
      expect(err.message).toContain('WRITE_VOLUME');
      expect(err.message).toContain('example_cat.cap_evals.benchmark_sessions');
      expect(err.message).not.toContain('user-consent');
      expect(err.message).not.toContain('sensitive-upstream-body-detail');
      expect(err.message).not.toContain(authToken);
      expect(err.message).not.toContain('super_secret_token');

      expect(errSpy).toHaveBeenCalledTimes(1);
      const logged = String(errSpy.mock.calls[0][0]);
      expect(logged).toContain('"status":403');
      expect(logged).toContain('"error_code":"FORBIDDEN"');
      expect(logged).not.toContain('sensitive-upstream-body-detail');
      expect(logged).not.toContain(authToken);
      expect(logged).not.toContain('super_secret_token');
    } finally {
      errSpy.mockRestore();
    }

    expect(classifyUploadFailure(403, '')).toEqual({
      kind: 'ambiguous_403',
      errorCode: 'FORBIDDEN',
    });
  });
});

describe('S6b ingest & generate confirmation digest guards', () => {
  it('validates workspace ingest and never accepts a client-supplied created_by field', () => {
    const ok = validateIngestInput('ingest', {
      exampleId: 'ws_sess_1',
      sourceKind: 'agent_turns',
      sourceSessionId: 'sess-abc-123',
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
      })
    ).rejects.toMatchObject({ status: 404 });
  });

  it('/ingest allows when the user can read the session using named parameters and returns nothing', async () => {
    const turnsSql = vi.fn().mockResolvedValue([['1']]);
    const resTurns = await assertCanReadSession(turnsSql, {
      sourceKind: 'agent_turns',
      table: 'example_cat.cap_traces.agent_turns',
      sessionId: 'sess-ok-1',
    });
    expect(resTurns).toBeUndefined();
    expect(turnsSql).toHaveBeenCalledWith('SELECT 1 FROM IDENTIFIER(:tbl) WHERE client_session_id = :sid LIMIT 1', {
      tbl: 'example_cat.cap_traces.agent_turns',
      sid: 'sess-ok-1',
    });

    const reviewSql = vi.fn().mockResolvedValue([['1']]);
    const resReview = await assertCanReadSession(reviewSql, {
      sourceKind: 'session_review',
      table: 'example_cat.cap_evals.session_review',
      sessionId: 'sess-ok-2',
    });
    expect(resReview).toBeUndefined();
    expect(reviewSql).toHaveBeenCalledWith(
      "SELECT 1 FROM IDENTIFIER(:tbl) WHERE get_json_object(inputs, '$.session_id') = :sid LIMIT 1",
      { tbl: 'example_cat.cap_evals.session_review', sid: 'sess-ok-2' }
    );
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
      'SELECT example_id FROM IDENTIFIER(:tbl) WHERE active = true AND example_id IN (:id0, :id1)',
      { tbl: 'example_cat.cap_evals.benchmark_examples', id0: 'ex_1', id1: 'ex_2' }
    );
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
        'CAST(adopted_at AS STRING), CAST(retention_expires_at AS STRING) ' +
        'FROM IDENTIFIER(:tbl) WHERE active = true ORDER BY created_at DESC LIMIT 200',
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
