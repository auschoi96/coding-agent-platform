// Finding 0 server tests for GET /api/cc/changes/:id/files (and /api/cc/change-sets/:id/files):
// strict OBO-only execution, SHA-256 verification against change.json, binary NUL & invalid-UTF-8 refusal,
// per-file (64 KiB) + total (256 KiB) + file-count (50) caps, path-traversal & symlink refusal, and delete entries.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Application, Request, Response } from 'express';
import type { ChangeSetFilesResponse } from '@app/shared/change-types';

type ApiRequest = {
  path: string;
  method: string;
  query?: Record<string, string>;
  payload?: unknown;
};

const apiMock = vi.fn<(req: ApiRequest, asUserContext: boolean) => Promise<unknown>>();
let inAsUser = false;

vi.mock('@databricks/appkit', () => ({
  getExecutionContext: () => ({
    client: {
      apiClient: {
        request: (req: ApiRequest) => apiMock(req, inAsUser),
      },
    },
  }),
}));

import {
  MAX_CHANGE_FILES,
  MAX_CHANGE_FILE_BYTES,
  MAX_CHANGE_TOTAL_BYTES,
  isSafeChangeFilePath,
  redactChangeFileContent,
  registerChanges,
  scanInvisibleUnicode,
} from '@app/server/changes';

const ANCHOR = 'a'.repeat(64);
const INPUTS_BASE = 'b'.repeat(64);
const INPUTS_TREE = 'c'.repeat(64);

const ENV = {
  catalog: 'cap_cat',
  kitFolder: '/Workspace/kit',
  target: 'prod',
  probeAppId: '',
  workspaceUrl: 'https://example.invalid',
  warehouse: 'wh-1',
};

type RouteHandler = (req: Request, res: Response) => unknown;

function makeApp(asUserImpl?: <T>(req: Request, fn: () => Promise<T>) => Promise<T>) {
  const routes = new Map<string, RouteHandler>();
  const appStub = {
    get: (path: string, handler: RouteHandler) => {
      routes.set(`GET ${path}`, handler);
    },
    post: (path: string, handler: RouteHandler) => {
      routes.set(`POST ${path}`, handler);
    },
  };
  const defaultAsUser = async <T>(_req: Request, fn: () => Promise<T>): Promise<T> => {
    const prev = inAsUser;
    inAsUser = true;
    try {
      return await fn();
    } finally {
      inAsUser = prev;
    }
  };
  registerChanges(appStub as Application, asUserImpl ?? defaultAsUser, ENV);

  async function invoke(
    route: string,
    id: string
  ): Promise<{ status: number; body: ChangeSetFilesResponse & { error?: string; nextAction?: string } }> {
    const handler = routes.get(`GET ${route}`);
    if (!handler) throw new Error(`route not registered: GET ${route}`);
    const reqStub: Partial<Request> = {
      params: { id },
      header: (() => undefined) as Request['header'],
      is: () => 'application/json',
    };
    let statusCode = 200;
    let jsonBody: unknown = {};
    const resStub: Partial<Response> = {
      status(code: number) {
        statusCode = code;
        return resStub as Response;
      },
      json(payload: unknown) {
        jsonBody = payload;
        return resStub as Response;
      },
    };
    await handler(reqStub as Request, resStub as Response);
    return {
      status: statusCode,
      body: jsonBody as ChangeSetFilesResponse & { error?: string; nextAction?: string },
    };
  }

  return { invoke };
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function sqlOk(rows: Array<Array<string | null>>) {
  return { status: { state: 'SUCCEEDED' }, result: { data_array: rows } };
}

interface MockVolumeState {
  user?: string | null;
  changeJson?: Record<string, unknown> | null;
  files?: Record<string, { bytes: Buffer; metaPath?: string }>;
  readRawFile?: (req: ApiRequest) => Promise<unknown>;
}

function setupMockVolume(state: MockVolumeState) {
  const calls: Array<{ path: string; statement?: string; asUser: boolean }> = [];
  const currentUser = state.user === undefined ? 'approver@example.invalid' : state.user;
  const filesMap = state.files ?? {};

  apiMock.mockImplementation((req, isUser) => {
    const payload = (req.payload ?? {}) as { statement?: string };
    calls.push({ path: req.path, statement: payload.statement, asUser: isUser });

    if (req.path.startsWith('/api/2.0/fs/files/') && state.readRawFile) return state.readRawFile(req);
    if (req.path !== '/api/2.0/sql/statements') {
      return Promise.reject(new Error(`unexpected non-SQL call: ${req.method} ${req.path}`));
    }
    const stmt = payload.statement ?? '';
    if (stmt === 'SELECT current_user()') {
      return Promise.resolve(sqlOk(currentUser ? [[currentUser]] : []));
    }
    if (stmt.includes('/change.json') && stmt.includes("format => 'text'")) {
      if (!state.changeJson) {
        return Promise.reject(new Error('PATH_NOT_FOUND: change.json not found'));
      }
      return Promise.resolve(sqlOk([[JSON.stringify(state.changeJson)]]));
    }
    const binMatch = /FROM read_files\('([^']+)', format => 'binaryFile'\)/.exec(stmt);
    if (binMatch) {
      const volPath = binMatch[1];
      const prefix = '/Volumes/cap_cat/cap_ops/changes/';
      const afterPrefix = volPath.startsWith(prefix) ? volPath.slice(prefix.length) : '';
      const slashFiles = afterPrefix.indexOf('/files/');
      const relPath = slashFiles >= 0 ? afterPrefix.slice(slashFiles + '/files/'.length) : '';
      const entry = filesMap[relPath];
      if (!entry) {
        return Promise.reject(new Error(`FILE_NOT_FOUND: ${volPath} does not exist`));
      }
      const len = entry.bytes.byteLength;
      const sha = sha256Hex(entry.bytes);
      const sqlCapMatch = /CASE WHEN length <= (\d+)/.exec(stmt);
      const sqlCap = sqlCapMatch ? Number(sqlCapMatch[1]) : MAX_CHANGE_FILE_BYTES;
      const b64 = len <= sqlCap ? entry.bytes.toString('base64') : null;
      return Promise.resolve(sqlOk([[entry.metaPath ?? `dbfs:${volPath}`, String(len), sha, b64]]));
    }
    return Promise.reject(new Error(`unexpected SQL statement: ${stmt}`));
  });

  return { calls };
}

beforeEach(() => {
  apiMock.mockReset();
  inAsUser = false;
});

describe('GET /api/cc/changes/:id/files (Finding 0 verbatim approval content)', () => {
  it('runs 100% inside asUser (OBO), makes zero SP calls, and surfaces 403 on OBO permission denial', async () => {
    const skillBytes = Buffer.from('---\nname: notes\n---\n# Notes\n', 'utf8');
    const { calls } = setupMockVolume({
      changeJson: {
        format: 1,
        id: 'chg-obo',
        env: 'prod',
        base: { release: ANCHOR, inputs: INPUTS_BASE },
        tree: { release: ANCHOR, inputs: INPUTS_TREE },
        files: [
          {
            path: 'skills/notes/v1/notes/SKILL.md',
            op: 'add',
            mode: '100644',
            sha256: sha256Hex(skillBytes),
          },
        ],
      },
      files: {
        'skills/notes/v1/notes/SKILL.md': { bytes: skillBytes },
      },
    });

    const { invoke } = makeApp();
    const res = await invoke('/api/cc/changes/:id/files', 'chg-obo');
    expect(res.status).toBe(200);
    expect(calls.length).toBeGreaterThanOrEqual(3);
    expect(calls.every((c) => c.asUser === true)).toBe(true);
    expect(calls.every((c) => c.path === '/api/2.0/sql/statements')).toBe(true);

    // Alias route works identically
    const aliasRes = await invoke('/api/cc/change-sets/:id/files', 'chg-obo');
    expect(aliasRes.status).toBe(200);
    expect(aliasRes.body.files).toHaveLength(1);

    // OBO permission failure -> 403, zero SP fallback
    apiMock.mockReset();
    const deniedCalls: boolean[] = [];
    const deniedApp = makeApp((_req, _fn) => {
      deniedCalls.push(true);
      return Promise.reject(
        Object.assign(new Error('PERMISSION_DENIED: User lacks READ_VOLUME on cap_ops.changes'), {
          statusCode: 403,
          errorCode: 'PERMISSION_DENIED',
        })
      );
    });
    const denied = await deniedApp.invoke('/api/cc/changes/:id/files', 'chg-obo');
    expect(denied.status).toBe(403);
    expect(String(denied.body.nextAction)).toMatch(/READ_VOLUME/);
    expect(apiMock).not.toHaveBeenCalled();

    // Null current_user() -> 403 before reading change.json
    const nullUserCalls = setupMockVolume({ user: null }).calls;
    const nullRes = await invoke('/api/cc/changes/:id/files', 'chg-obo');
    expect(nullRes.status).toBe(403);
    expect(nullUserCalls).toHaveLength(1);
  });

  describe('adopted task files skipped by Spark discovery', () => {
    const root = 'evals/harbor/tasks/demo/fix-1';
    const init = `${root}/tests/hidden/checks/__init__.py`;
    const prefix = '/api/2.0/fs/files/Volumes/cap_cat/cap_ops/changes/chg-task/files/';
    const empty = Buffer.alloc(0);

    function taskManifest(entries: Record<string, Buffer>) {
      return {
        format: 1,
        id: 'chg-task',
        env: 'prod',
        base: { release: ANCHOR, inputs: INPUTS_BASE },
        tree: { release: ANCHOR, inputs: INPUTS_TREE },
        files: Object.entries(entries).map(([path, bytes]) => ({
          path,
          op: 'add',
          mode: '100644',
          sha256: sha256Hex(bytes),
        })),
      };
    }

    it('reads an actual zero-byte __init__.py as the caller alongside ordinary SQL files', async () => {
      const instruction = `${root}/instruction.md`;
      const text = Buffer.from('Fix the task.');
      const readRawFile = vi.fn(() =>
        Promise.resolve({
          'content-length': '0',
          contents: new ReadableStream<Uint8Array>({ start: (controller) => controller.close() }),
        })
      );
      const { calls } = setupMockVolume({
        changeJson: taskManifest({ [init]: empty, [instruction]: text }),
        files: { [instruction]: { bytes: text } },
        readRawFile,
      });
      const res = await makeApp().invoke('/api/cc/change-sets/:id/files', 'chg-task');
      expect(res.status).toBe(200);
      expect(calls.every((c) => c.asUser)).toBe(true);
      expect(calls.filter((c) => c.statement?.includes('binaryFile'))).toHaveLength(1);
      expect(readRawFile).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ method: 'GET', path: prefix + init, raw: true })
      );
      expect(res.body.totalBytes).toBe(text.length);
      expect(res.body.files[0]).toMatchObject({
        path: init,
        sizeBytes: 0,
        verified: true,
        integrityMismatch: false,
        binary: false,
        truncated: false,
        content: '',
      });
      expect(res.body.files[1]).toMatchObject({ verified: true, content: text.toString() });
    });

    it('never infers empty content from the manifest when the file is missing or changed', async () => {
      const marker = `${root}/marker.txt`;
      setupMockVolume({
        changeJson: taskManifest({ [init]: empty, [marker]: empty }),
        readRawFile: ({ path }) =>
          path === prefix + init
            ? Promise.reject(
                Object.assign(new Error('File not found'), { statusCode: 404, errorCode: 'FILE_NOT_FOUND' })
              )
            : Promise.resolve({ contents: Buffer.from('unexpected') }),
      });
      const res = await makeApp().invoke('/api/cc/changes/:id/files', 'chg-task');
      expect(res.status).toBe(200);
      expect(res.body.files[0].refusedReason).toMatch(/missing/);
      expect(res.body.files[1].refusedReason).toMatch(/SHA-256 mismatch/);
      for (const file of res.body.files) {
        expect(file).toMatchObject({ verified: false, integrityMismatch: true, content: null });
      }
    });

    it('refuses denied reads and absent response bodies without falling back to SQL or the app identity', async () => {
      const readRawFile = vi
        .fn()
        .mockRejectedValueOnce(Object.assign(new Error('Permission denied'), { statusCode: 403 }))
        .mockResolvedValueOnce({ 'content-length': '0' });
      const { calls } = setupMockVolume({ changeJson: taskManifest({ [init]: empty }), readRawFile });
      const { invoke } = makeApp();
      const denied = await invoke('/api/cc/changes/:id/files', 'chg-task');
      expect(denied.status).toBe(403);
      expect(denied.body.nextAction).toContain('READ_VOLUME');
      expect((await invoke('/api/cc/changes/:id/files', 'chg-task')).status).toBe(502);
      expect(calls.every((c) => c.asUser && !c.statement?.includes('binaryFile'))).toBe(true);
      expect(readRawFile).toHaveBeenCalledTimes(2);
    });

    it('bounds hidden reads and applies binary checks and redaction to the verified bytes', async () => {
      const entries: Record<string, Buffer> = {
        [init]: Buffer.from([0]),
        [`${root}/_checks/large.py`]: Buffer.alloc(MAX_CHANGE_FILE_BYTES + 1),
        [`${root}/.settings.json`]: Buffer.from('{"api_key":"sensitive-value"}'),
      };
      setupMockVolume({
        changeJson: taskManifest(entries),
        readRawFile: ({ path }) => Promise.resolve({ contents: entries[path.slice(prefix.length)] }),
      });
      const res = await makeApp().invoke('/api/cc/changes/:id/files', 'chg-task');
      expect(res.status).toBe(200);
      expect(res.body.files[0]).toMatchObject({ verified: true, binary: true, content: null });
      expect(res.body.files[1]).toMatchObject({ verified: false, truncated: true, content: null });
      expect(res.body.files[2]).toMatchObject({ verified: true, content: '{"api_key":"<redacted>"}' });
    });
  });

  it('returns verified verbatim UTF-8 content, executable mode, and deleted file metadata', async () => {
    const skillText = '# Skill\n<script>alert(1)</script>\n[click](javascript:evil())\n';
    const skillBytes = Buffer.from(skillText, 'utf8');
    const scriptBytes = Buffer.from('#!/bin/sh\necho ok\n', 'utf8');

    setupMockVolume({
      changeJson: {
        format: 1,
        id: 'chg-valid',
        env: 'prod',
        base: { release: ANCHOR, inputs: INPUTS_BASE },
        tree: { release: ANCHOR, inputs: INPUTS_TREE },
        files: [
          {
            path: 'skills/triage/v2/triage/SKILL.md',
            op: 'add',
            mode: '100644',
            sha256: sha256Hex(skillBytes),
          },
          {
            path: 'evals/harbor/tasks/acme/fix-1/run.sh',
            op: 'modify',
            mode: '100755',
            sha256: sha256Hex(scriptBytes),
          },
          {
            path: 'evals/harbor/envs/prod/accepted.yaml',
            op: 'delete',
          },
        ],
      },
      files: {
        'skills/triage/v2/triage/SKILL.md': { bytes: skillBytes },
        'evals/harbor/tasks/acme/fix-1/run.sh': { bytes: scriptBytes },
      },
    });

    const { invoke } = makeApp();
    const res = await invoke('/api/cc/changes/:id/files', 'chg-valid');
    expect(res.status).toBe(200);
    expect(res.body.changeId).toBe('chg-valid');
    expect(res.body.totalBytes).toBe(skillBytes.byteLength + scriptBytes.byteLength);
    expect(res.body.truncatedFileList).toBe(false);
    expect(res.body.files).toEqual([
      {
        path: 'skills/triage/v2/triage/SKILL.md',
        op: 'add',
        mode: '100644',
        sizeBytes: skillBytes.byteLength,
        sha256: sha256Hex(skillBytes),
        verified: true,
        integrityMismatch: false,
        binary: false,
        truncated: false,
        refusedReason: null,
        content: skillText,
      },
      {
        path: 'evals/harbor/tasks/acme/fix-1/run.sh',
        op: 'modify',
        mode: '100755',
        sizeBytes: scriptBytes.byteLength,
        sha256: sha256Hex(scriptBytes),
        verified: true,
        integrityMismatch: false,
        binary: false,
        truncated: false,
        refusedReason: null,
        content: '#!/bin/sh\necho ok\n',
      },
      {
        path: 'evals/harbor/envs/prod/accepted.yaml',
        op: 'delete',
        mode: null,
        sizeBytes: null,
        sha256: null,
        verified: true,
        integrityMismatch: false,
        binary: false,
        truncated: false,
        refusedReason: null,
        content: null,
      },
    ]);
  });

  it('refuses tampered files on SHA-256 mismatch and never returns tampered content', async () => {
    const expectedBytes = Buffer.from('safe approved text\n', 'utf8');
    const tamperedBytes = Buffer.from('EVIL TAMPERED PAYLOAD\n', 'utf8');

    setupMockVolume({
      changeJson: {
        format: 1,
        id: 'chg-tamper',
        env: 'prod',
        base: { release: ANCHOR, inputs: INPUTS_BASE },
        tree: { release: ANCHOR, inputs: INPUTS_TREE },
        files: [
          {
            path: 'skills/notes/v2/notes/SKILL.md',
            op: 'add',
            mode: '100644',
            sha256: sha256Hex(expectedBytes),
          },
        ],
      },
      files: {
        'skills/notes/v2/notes/SKILL.md': { bytes: tamperedBytes },
      },
    });

    const { invoke } = makeApp();
    const res = await invoke('/api/cc/changes/:id/files', 'chg-tamper');
    expect(res.status).toBe(200);
    expect(res.body.files).toHaveLength(1);
    const f = res.body.files[0];
    expect(f.verified).toBe(false);
    expect(f.integrityMismatch).toBe(true);
    expect(f.content).toBeNull();
    expect(String(f.refusedReason)).toMatch(/SHA-256 mismatch/i);
    expect(JSON.stringify(res.body)).not.toContain('EVIL TAMPERED PAYLOAD');
  });

  it('refuses binary files containing NUL bytes or invalid UTF-8 with content: null', async () => {
    const nulBytes = Buffer.from('header\x00hidden-payload', 'utf8');
    const badUtf8Bytes = Buffer.from([0xff, 0xfe, 0x61, 0x62]);

    setupMockVolume({
      changeJson: {
        format: 1,
        id: 'chg-bin',
        env: 'prod',
        base: { release: ANCHOR, inputs: INPUTS_BASE },
        tree: { release: ANCHOR, inputs: INPUTS_TREE },
        files: [
          {
            path: 'evals/harbor/tasks/acme/fix-1/nul.bin',
            op: 'add',
            mode: '100644',
            sha256: sha256Hex(nulBytes),
          },
          {
            path: 'evals/harbor/tasks/acme/fix-1/badutf8.bin',
            op: 'add',
            mode: '100644',
            sha256: sha256Hex(badUtf8Bytes),
          },
        ],
      },
      files: {
        'evals/harbor/tasks/acme/fix-1/nul.bin': { bytes: nulBytes },
        'evals/harbor/tasks/acme/fix-1/badutf8.bin': { bytes: badUtf8Bytes },
      },
    });

    const { invoke } = makeApp();
    const res = await invoke('/api/cc/changes/:id/files', 'chg-bin');
    expect(res.status).toBe(200);
    expect(res.body.files[0]).toMatchObject({
      verified: true,
      integrityMismatch: false,
      binary: true,
      content: null,
    });
    expect(String(res.body.files[0].refusedReason)).toMatch(/NUL byte/i);

    expect(res.body.files[1]).toMatchObject({
      verified: true,
      integrityMismatch: false,
      binary: true,
      content: null,
    });
    expect(String(res.body.files[1].refusedReason)).toMatch(/UTF-8/i);
  });

  it('enforces 64 KiB per-file cap, 256 KiB total response cap, and 50-file count cap', async () => {
    expect(MAX_CHANGE_FILE_BYTES).toBe(65536);
    expect(MAX_CHANGE_TOTAL_BYTES).toBe(262144);
    expect(MAX_CHANGE_FILES).toBe(50);

    const exact64k = Buffer.alloc(65536, 'a');
    const over64k = Buffer.alloc(65537, 'b');

    setupMockVolume({
      changeJson: {
        format: 1,
        id: 'chg-caps',
        env: 'prod',
        base: { release: ANCHOR, inputs: INPUTS_BASE },
        tree: { release: ANCHOR, inputs: INPUTS_TREE },
        files: [
          { path: 'skills/s/v1/s/f1.md', op: 'add', mode: '100644', sha256: sha256Hex(exact64k) },
          { path: 'skills/s/v1/s/f2.md', op: 'add', mode: '100644', sha256: sha256Hex(exact64k) },
          { path: 'skills/s/v1/s/f3.md', op: 'add', mode: '100644', sha256: sha256Hex(exact64k) },
          { path: 'skills/s/v1/s/f4.md', op: 'add', mode: '100644', sha256: sha256Hex(exact64k) },
          { path: 'skills/s/v1/s/f5-total-cap.md', op: 'add', mode: '100644', sha256: sha256Hex(Buffer.from('extra')) },
          { path: 'skills/s/v1/s/f6-over-per-file.md', op: 'add', mode: '100644', sha256: sha256Hex(over64k) },
        ],
      },
      files: {
        'skills/s/v1/s/f1.md': { bytes: exact64k },
        'skills/s/v1/s/f2.md': { bytes: exact64k },
        'skills/s/v1/s/f3.md': { bytes: exact64k },
        'skills/s/v1/s/f4.md': { bytes: exact64k },
        'skills/s/v1/s/f5-total-cap.md': { bytes: Buffer.from('extra') },
        'skills/s/v1/s/f6-over-per-file.md': { bytes: over64k },
      },
    });

    const { invoke } = makeApp();
    const res = await invoke('/api/cc/changes/:id/files', 'chg-caps');
    expect(res.status).toBe(200);
    expect(res.body.totalBytes).toBe(MAX_CHANGE_TOTAL_BYTES);
    expect(res.body.files[0].content?.length).toBe(MAX_CHANGE_FILE_BYTES);
    expect(res.body.files[3].content?.length).toBe(MAX_CHANGE_FILE_BYTES);
    // 5th file exceeds 256 KiB total cap
    expect(res.body.files[4].truncated).toBe(true);
    expect(res.body.files[4].content).toBeNull();
    expect(String(res.body.files[4].refusedReason)).toMatch(/256 KiB/);
    // 6th file exceeds 64 KiB per-file cap
    expect(res.body.files[5].truncated).toBe(true);
    expect(res.body.files[5].verified).toBe(true);
    expect(res.body.files[5].content).toBeNull();
    expect(String(res.body.files[5].refusedReason)).toMatch(/64 KiB/);

    // 50-file cap check
    const small = Buffer.from('ok\n', 'utf8');
    const manyEntries = Array.from({ length: MAX_CHANGE_FILES + 2 }, (_, idx) => ({
      path: `skills/s/v1/s/item-${idx}.md`,
      op: 'add' as const,
      mode: '100644',
      sha256: sha256Hex(small),
    }));
    const manyMap = Object.fromEntries(manyEntries.map((e) => [e.path, { bytes: small }]));
    const { calls } = setupMockVolume({
      changeJson: {
        format: 1,
        id: 'chg-many',
        env: 'prod',
        base: { release: ANCHOR, inputs: INPUTS_BASE },
        tree: { release: ANCHOR, inputs: INPUTS_TREE },
        files: manyEntries,
      },
      files: manyMap,
    });
    const manyRes = await invoke('/api/cc/changes/:id/files', 'chg-many');
    expect(manyRes.status).toBe(200);
    expect(manyRes.body.truncatedFileList).toBe(true);
    expect(manyRes.body.files[MAX_CHANGE_FILES - 1].content).toBe('ok\n');
    expect(manyRes.body.files[MAX_CHANGE_FILES].truncated).toBe(true);
    expect(manyRes.body.files[MAX_CHANGE_FILES].content).toBeNull();
    // 1 current_user + 1 change.json + MAX_CHANGE_FILES binaryFile queries
    expect(calls).toHaveLength(2 + MAX_CHANGE_FILES);
  });

  it('rejects path traversal in :id, unsafe paths/symlink modes in change.json, and metadata path redirects', async () => {
    const { calls } = setupMockVolume({});
    const { invoke } = makeApp();

    for (const badId of ['', '.', '..', 'a..b', '../etc', 'a\\b', '-lead', 'bad$id', 'x'.repeat(65)]) {
      const r = await invoke('/api/cc/changes/:id/files', badId);
      expect(r.status).toBe(400);
    }
    expect(calls).toHaveLength(0);

    for (const badPath of [
      '',
      '/config/prod/kit.yaml',
      'config/prod/../dev/kit.yaml',
      'skills/a/v1/./SKILL.md',
      'skills/a/v1/a\\SKILL.md',
      'skills/-bad/v1/a/SKILL.md',
      'skills/a/v1/.git/config',
      "skills/a/v1/quote'inject/SKILL.md",
    ]) {
      expect(isSafeChangeFilePath(badPath)).toBe(false);
    }
    expect(isSafeChangeFilePath('skills/release-notes/v3/release-notes/SKILL.md')).toBe(true);

    // Symlink git mode 120000 in change.json is rejected with 400 before reading files/
    const symBytes = Buffer.from('/etc/passwd', 'utf8');
    const symMock = setupMockVolume({
      changeJson: {
        format: 1,
        id: 'chg-sym',
        env: 'prod',
        base: { release: ANCHOR, inputs: INPUTS_BASE },
        tree: { release: ANCHOR, inputs: INPUTS_TREE },
        files: [
          {
            path: 'skills/s/v1/s/SKILL.md',
            op: 'add',
            mode: '120000',
            sha256: sha256Hex(symBytes),
          },
        ],
      },
      files: { 'skills/s/v1/s/SKILL.md': { bytes: symBytes } },
    });
    const symRes = await invoke('/api/cc/changes/:id/files', 'chg-sym');
    expect(symRes.status).toBe(400);
    expect(symMock.calls.some((c) => (c.statement ?? '').includes('binaryFile'))).toBe(false);

    // Redirected _metadata.file_path is flagged as integrityMismatch and content withheld
    setupMockVolume({
      changeJson: {
        format: 1,
        id: 'chg-redirect',
        env: 'prod',
        base: { release: ANCHOR, inputs: INPUTS_BASE },
        tree: { release: ANCHOR, inputs: INPUTS_TREE },
        files: [
          {
            path: 'skills/s/v1/s/SKILL.md',
            op: 'add',
            mode: '100644',
            sha256: sha256Hex(symBytes),
          },
        ],
      },
      files: {
        'skills/s/v1/s/SKILL.md': {
          bytes: symBytes,
          metaPath: 'dbfs:/Volumes/cap_cat/cap_ops/inputs/prod/secret.yaml',
        },
      },
    });
    const redirRes = await invoke('/api/cc/changes/:id/files', 'chg-redirect');
    expect(redirRes.status).toBe(200);
    expect(redirRes.body.files[0].verified).toBe(false);
    expect(redirRes.body.files[0].integrityMismatch).toBe(true);
    expect(redirRes.body.files[0].content).toBeNull();
  });

  it('detects Cf, Co (BMP + supplementary), and Tag characters and returns their U+XXXX codes on files', async () => {
    const sneakyText = 'Skill می\u200cخواهم bidi \u202ehidden zwsp \u200b tag \u{E0041} pua \ue000 \u{F0000}\n';
    const sneakyBytes = Buffer.from(sneakyText, 'utf8');
    setupMockVolume({
      changeJson: {
        format: 1,
        id: 'chg-invis',
        env: 'prod',
        base: { release: ANCHOR, inputs: INPUTS_BASE },
        tree: { release: ANCHOR, inputs: INPUTS_TREE },
        files: [
          {
            path: 'skills/sneaky/v1/sneaky/SKILL.md',
            op: 'add',
            mode: '100644',
            sha256: sha256Hex(sneakyBytes),
          },
        ],
      },
      files: {
        'skills/sneaky/v1/sneaky/SKILL.md': { bytes: sneakyBytes },
      },
    });

    const { invoke } = makeApp();
    const res = await invoke('/api/cc/changes/:id/files', 'chg-invis');
    expect(res.status).toBe(200);
    expect(res.body.files[0].verified).toBe(true);
    expect(res.body.files[0].invisibleChars).toEqual(['U+200C', 'U+202E', 'U+200B', 'U+E0041', 'U+E000', 'U+F0000']);
  });

  it('fresh install, no data: handles empty cap_ops/changes volume and empty-file change set cleanly without crashing', async () => {
    const { invoke } = makeApp();

    // 1. Fresh install with zero drafted change sets in cap_ops/changes
    setupMockVolume({});
    const missingRes = await invoke('/api/cc/changes/:id/files', 'chg-first');
    expect(missingRes.status).toBe(404);
    expect(String(missingRes.body.error)).toContain('no drafted change set chg-first');
    expect(String(missingRes.body.nextAction)).toContain('All change sets');

    // 2. Fresh v0 release-only change set with zero files and zero prior data
    setupMockVolume({
      changeJson: {
        format: 1,
        id: 'chg-v0-upgrade',
        env: 'prod',
        base: { release: ANCHOR, inputs: INPUTS_BASE },
        tree: { release: 'f'.repeat(64), inputs: INPUTS_BASE },
        files: [],
      },
    });
    const emptyRes = await invoke('/api/cc/changes/:id/files', 'chg-v0-upgrade');
    expect(emptyRes.status).toBe(200);
    expect(emptyRes.body).toEqual({
      changeId: 'chg-v0-upgrade',
      totalBytes: 0,
      truncatedFileList: false,
      files: [],
    });
  });

  it('matches the shared display-escape fixture across Default_Ignorable, Cf, Co, Tags, and Cc', () => {
    const fixturePath = resolve(process.cwd(), '../../../tests/harbor/fixtures/display-escape-cases.json');
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
      multiline_cases: Array<{ name: string; input: string; expected_codes: string[] }>;
    };
    for (const c of fixture.multiline_cases) {
      expect(scanInvisibleUnicode(c.input), c.name).toEqual(c.expected_codes);
    }
  });

  it('redacts http_headers/Authorization/api_key in Files panel while keeping secret_recorders principals verbatim', async () => {
    const cfgBytes = Buffer.from(
      JSON.stringify({
        enabled_agents: [
          {
            agent: 'CODING_AGENT_CLAUDE',
            config: {
              http_headers: { Authorization: 'Bearer top-secret-bearer', 'X-Api-Key': 'secret-x-key' },
              agent_native_settings: { api_key: 'sk-secret-api-key', model: 'claude-sonnet' },
            },
          },
        ],
      }),
      'utf8'
    );
    const kitBytes = Buffer.from(
      [
        'terraform:',
        '  secret_recorders: ["alice@example.com", "bob@example.com"]',
        '  api_key: should-be-redacted',
      ].join('\n'),
      'utf8'
    );

    setupMockVolume({
      changeJson: {
        format: 1,
        id: 'chg-secrets',
        env: 'prod',
        base: { release: ANCHOR, inputs: INPUTS_BASE },
        tree: { release: ANCHOR, inputs: INPUTS_TREE },
        files: [
          {
            path: 'config/prod/coding-agent-config.json',
            op: 'modify',
            mode: '100644',
            sha256: sha256Hex(cfgBytes),
          },
          {
            path: 'config/prod/kit.yaml',
            op: 'modify',
            mode: '100644',
            sha256: sha256Hex(kitBytes),
          },
        ],
      },
      files: {
        'config/prod/coding-agent-config.json': { bytes: cfgBytes },
        'config/prod/kit.yaml': { bytes: kitBytes },
      },
    });

    const { invoke } = makeApp();
    const res = await invoke('/api/cc/changes/:id/files', 'chg-secrets');
    expect(res.status).toBe(200);
    const cfgFile = res.body.files.find((f) => f.path === 'config/prod/coding-agent-config.json');
    const kitFile = res.body.files.find((f) => f.path === 'config/prod/kit.yaml');

    expect(cfgFile?.content).toBeDefined();
    expect(cfgFile!.content).not.toContain('top-secret-bearer');
    expect(cfgFile!.content).not.toContain('secret-x-key');
    expect(cfgFile!.content).not.toContain('sk-secret-api-key');
    expect(cfgFile!.content).not.toContain('claude-sonnet');
    expect(cfgFile!.content).toContain('<redacted>');
    expect(cfgFile!.content).toContain('CODING_AGENT_CLAUDE');
    expect(cfgFile!.content).toContain('"model"');

    expect(kitFile?.content).toBeDefined();
    expect(kitFile!.content).toContain('alice@example.com');
    expect(kitFile!.content).toContain('bob@example.com');
    expect(kitFile!.content).not.toContain('should-be-redacted');
  });

  it('matches the shared secret-redaction fixture across JSON, YAML, free-form maps, skill excerpts, and YAML comments', () => {
    const fixturePath = resolve(process.cwd(), '../../../tests/harbor/fixtures/secret-redaction-cases.json');
    const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as {
      key_cases: Array<{ key: string; value: unknown; expect_redacted: boolean }>;
      value_pattern_cases: Array<{ name: string; key: string; value: string; secret_substring: string }>;
      section_keys: string[];
      freeform_map_keys: string[];
      freeform_probe_entries: Record<string, unknown>;
      skill_excerpt_case: {
        path: string;
        lines: string[];
        frontmatter_lines: string[];
        must_hide: string[];
        frontmatter_must_hide: string[];
        must_keep: string[];
      };
      yaml_comment_case: {
        path: string;
        lines: string[];
        must_hide: string[];
        must_keep: string[];
      };
    };

    const payload: Record<string, unknown> = {};
    for (const kc of fixture.key_cases) {
      payload[kc.key] = kc.value;
    }
    for (const vc of fixture.value_pattern_cases) {
      payload[`${vc.key}_${vc.name}`] = vc.value;
    }
    const cfgObj: Record<string, unknown> = {};
    for (const sec of fixture.section_keys) {
      cfgObj[sec] = { ...payload };
    }
    for (const fm of fixture.freeform_map_keys) {
      cfgObj[fm] = structuredClone(fixture.freeform_probe_entries);
    }
    const jsonOut = redactChangeFileContent('config/prod/coding-agent-config.json', JSON.stringify(cfgObj, null, 2));
    for (const kc of fixture.key_cases) {
      if (kc.expect_redacted) {
        expect(jsonOut, `key ${kc.key}`).not.toContain(String(kc.value));
      } else if (Array.isArray(kc.value)) {
        for (const item of kc.value) {
          expect(jsonOut, `exempt list ${kc.key}`).toContain(String(item));
        }
      } else {
        expect(jsonOut, `exempt key ${kc.key}`).toContain(String(kc.value));
      }
    }
    for (const vc of fixture.value_pattern_cases) {
      expect(jsonOut, `pattern ${vc.name}`).not.toContain(vc.secret_substring);
    }
    for (const probeVal of [
      'plain-header-val-111',
      'plain-env-val-222',
      'plain-key-val-333',
      'plain-session-val-444',
      'plain-sig-val-555',
      'plain-pw-val-666',
      'plain-jwt-val-777',
      'plain-nested-val-888',
    ]) {
      expect(jsonOut, `free-form value ${probeVal}`).not.toContain(probeVal);
    }
    expect(jsonOut).toContain('"INNER_PLAIN": "<redacted>"');

    const mdLines = fixture.value_pattern_cases.map((vc) => `skill ${vc.name}: ${vc.value}`).join('\n');
    const mdOut = redactChangeFileContent('skills/demo/v1/SKILL.md', mdLines);
    for (const vc of fixture.value_pattern_cases) {
      expect(mdOut, `skill pattern ${vc.name}`).not.toContain(vc.secret_substring);
    }

    // Skill excerpt + frontmatter fixture case (Decision 1a & Decision 2)
    const se = fixture.skill_excerpt_case;
    const fullSkill = [...se.frontmatter_lines, ...se.lines].join('\n');
    const redactedSkill = redactChangeFileContent(se.path, fullSkill);
    for (const h of [...se.must_hide, ...se.frontmatter_must_hide]) {
      expect(redactedSkill, `skill hide ${h}`).not.toContain(h);
    }
    for (const k of se.must_keep) {
      expect(redactedSkill, `skill keep ${k}`).toContain(k);
    }
    expect(redactedSkill).toContain('name: <redacted>');
    expect(redactedSkill).toContain('custom_meta: <redacted>');
    expect(redactedSkill).toContain('# Deploy helper');

    // YAML comment fixture case (Decision 2)
    const yc = fixture.yaml_comment_case;
    const redactedYaml = redactChangeFileContent(yc.path, yc.lines.join('\n'));
    for (const h of yc.must_hide) {
      expect(redactedYaml, `yaml comment hide ${h}`).not.toContain(h);
    }
    for (const k of yc.must_keep) {
      expect(redactedYaml, `yaml comment keep ${k}`).toContain(k);
    }

    // Runtime PEM private-key header (assembled to avoid static secret-scanner false positive)
    const runtimePem = `-----BEGIN ${'PRIVATE KEY'}-----\nfake-runtime-pem-body-123\n-----END ${'PRIVATE KEY'}-----`;
    const redactedPemMd = redactChangeFileContent('skills/demo/v1/SKILL.md', `Before\n${runtimePem}\nAfter`);
    expect(redactedPemMd).not.toContain('fake-runtime-pem-body-123');
    expect(redactedPemMd).toContain('<redacted>');
  });

  it('redacts non-secret leaf keys inside JSON and YAML http_headers, agent_native_config, agent_native_settings, env, and headers blocks (T02 + M26 + E13)', () => {
    const rawJson = JSON.stringify(
      {
        Authorization: 'Basic dXNlcjpwYXNz',
        authorization: 'custom-val',
        http_headers: { 'X-Trace-Id': 'plain-123' },
        agent_native_config: {
          claude_code: {
            managed_settings: {
              cleanupPeriodDays: 14,
              env: { CUSTOM_KEY: 'plain-e13-claude-val' },
            },
          },
          codex: {
            config: { features: { fast_mode: true } },
            requirements: { enforce_residency: 'plain-e13-codex-val' },
          },
        },
        agent_native_settings: { sandbox_mode: 'workspace-write', nested: { FOO: 'plain-native-456', retries: 3 } },
        mcp_servers: {
          srv1: {
            env: { FOO: 'plain-env-789', SUB: { INNER: 'plain-sub-000' } },
            headers: { 'X-Custom': 'plain-hdr-111' },
          },
        },
      },
      null,
      2
    );
    const outJson = redactChangeFileContent('config/prod/coding-agent-config.json', rawJson);
    expect(outJson).toContain('"Authorization": "<redacted>"');
    expect(outJson).toContain('"authorization": "<redacted>"');
    expect(outJson).toContain('"X-Trace-Id": "<redacted>"');
    expect(outJson).toContain('"cleanupPeriodDays": "<redacted>"');
    expect(outJson).toContain('"CUSTOM_KEY": "<redacted>"');
    expect(outJson).toContain('"fast_mode": "<redacted>"');
    expect(outJson).toContain('"enforce_residency": "<redacted>"');
    expect(outJson).toContain('"sandbox_mode": "<redacted>"');
    expect(outJson).toContain('"FOO": "<redacted>"');
    expect(outJson).toContain('"retries": "<redacted>"');
    expect(outJson).toContain('"INNER": "<redacted>"');
    expect(outJson).toContain('"X-Custom": "<redacted>"');
    for (const leaked of [
      'dXNlcjpwYXNz',
      'custom-val',
      'plain-123',
      'plain-e13-claude-val',
      'plain-e13-codex-val',
      'workspace-write',
      'plain-native-456',
      'plain-env-789',
      'plain-sub-000',
      'plain-hdr-111',
    ]) {
      expect(outJson).not.toContain(leaked);
    }

    const rawYaml = [
      'http_headers:',
      '  X-Trace-Id: plain-yaml-hdr-123',
      'agent_native_config:',
      '  claude_code:',
      '    managed_settings:',
      '      note: plain-yaml-e13-val',
      'agent_native_settings:',
      '  sandbox_mode: plain-yaml-native-456',
      '  nested:',
      '    FOO: plain-yaml-nested-789',
      'mcp:',
      '  env:',
      '    FOO: plain-yaml-env-000',
      '  headers: {X-Custom: plain-yaml-flow-111}',
      'safe_top: visible-yaml-value',
    ].join('\n');
    const outYaml = redactChangeFileContent('config/prod/extra.yaml', rawYaml);
    expect(outYaml).toContain('X-Trace-Id: <redacted>');
    expect(outYaml).toContain('note: <redacted>');
    expect(outYaml).toContain('sandbox_mode: <redacted>');
    expect(outYaml).toContain('FOO: <redacted>');
    expect(outYaml).toContain('headers: {X-Custom: <redacted>}');
    expect(outYaml).toContain('safe_top: visible-yaml-value');
    for (const leaked of [
      'plain-yaml-hdr-123',
      'plain-yaml-e13-val',
      'plain-yaml-native-456',
      'plain-yaml-nested-789',
      'plain-yaml-env-000',
      'plain-yaml-flow-111',
    ]) {
      expect(outYaml).not.toContain(leaked);
    }
  });

  it('preserves raw JSON formatting verbatim (25.00, big integers, duplicate keys) while redacting secrets', () => {
    const rawJson = [
      '{',
      '  "max_launch_usd": 25.00,',
      '  "big_id": 9007199254740993,',
      '  "dup": "first",',
      '  "dup": "second",',
      '  "X-Api-Key": "super-secret-x",',
      '  "note": "use sk-ant-api03-abcdef1234567890 here"',
      '}',
    ].join('\n');
    const redacted = redactChangeFileContent('config/prod/coding-agent-config.json', rawJson);
    expect(redacted).toContain('"max_launch_usd": 25.00');
    expect(redacted).toContain('"big_id": 9007199254740993');
    expect(redacted).toContain('"dup": "first"');
    expect(redacted).toContain('"dup": "second"');
    expect(redacted).toContain('"X-Api-Key": "<redacted>"');
    expect(redacted).not.toContain('super-secret-x');
    expect(redacted).not.toContain('sk-ant-api03-abcdef1234567890');
    expect(redacted).toContain('"note": "use <redacted> here"');
  });
});
