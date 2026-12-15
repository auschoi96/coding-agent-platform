import { deflateRawSync } from 'node:zlib';
import type { Application, Request, Response } from 'express';
import { describe, expect, it } from 'vitest';
import type { AsUser, SqlRunner } from '@app/server/install-record';
import type { KitEnv } from '@app/server/kit';
import {
  MAX_PR_ZIP_BYTES,
  StagedPrStore,
  extractAndValidatePrZip,
  prStagingVolumePath,
  registerPrStagingRoutes,
} from '@app/server/pr-staging';
import { stagingUserHashOf } from '@app/server/skills-staging';

interface FakeZipEntry {
  name: string;
  content: Buffer;
  method?: 0 | 8;
  externalAttrs?: number;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildTestZip(entries: FakeZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const method = e.method ?? 0;
    const compData = method === 8 ? deflateRawSync(e.content) : e.content;
    const crc = crc32(e.content);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compData.length, 18);
    lfh.writeUInt32LE(e.content.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    localParts.push(lfh, nameBuf, compData);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x0314, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compData.length, 20);
    cd.writeUInt32LE(e.content.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE((e.externalAttrs ?? 0o100644 << 16) >>> 0, 38);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lfh.length + nameBuf.length + compData.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const VALID_META = JSON.stringify({
  repo: 'demo-service',
  pr_number: 42,
  base_sha: 'a'.repeat(40),
  head_sha: 'b'.repeat(40),
  title: 'Fix pagination off-by-one bug',
  test_command: 'pytest /tests/test_pagination.py',
});

const VALID_SOLUTION_PATCH = `diff --git a/src/page.py b/src/page.py
--- a/src/page.py
+++ b/src/page.py
@@ -1 +1 @@
-return offset + 1
+return offset
`;

const VALID_TESTS_PATCH = `diff --git a/tests/test_page.py b/tests/test_page.py
--- a/tests/test_page.py
+++ b/tests/test_page.py
@@ -1 +1 @@
+assert page(0) == 0
`;

type Handler = (req: Request, res: Response) => unknown;

function createFakeApp() {
  const routes = new Map<string, Handler>();
  const app = {
    get: (path: string, handler: Handler) => {
      routes.set(`GET ${path}`, handler);
    },
    post: (path: string, ...handlers: Handler[]) => {
      routes.set(`POST ${path}`, handlers[handlers.length - 1]);
    },
    delete: (path: string, handler: Handler) => {
      routes.set(`DELETE ${path}`, handler);
    },
  } as Partial<Application> as Application;

  async function dispatch(
    method: 'GET' | 'POST' | 'DELETE',
    urlPath: string,
    opts: { headers?: Record<string, string>; body?: unknown } = {}
  ): Promise<{ status: number; body: unknown }> {
    let matchedHandler: Handler | undefined;
    const params: Record<string, string> = {};
    for (const [key, h] of routes.entries()) {
      const [m, pattern] = key.split(' ');
      if (m !== method) continue;
      const pSegs = pattern.split('/');
      const uSegs = urlPath.split('/');
      if (pSegs.length !== uSegs.length) continue;
      let ok = true;
      const candidateParams: Record<string, string> = {};
      for (let i = 0; i < pSegs.length; i += 1) {
        if (pSegs[i].startsWith(':')) candidateParams[pSegs[i].slice(1)] = decodeURIComponent(uSegs[i]);
        else if (pSegs[i] !== uSegs[i]) {
          ok = false;
          break;
        }
      }
      if (ok) {
        matchedHandler = h;
        Object.assign(params, candidateParams);
        break;
      }
    }
    if (!matchedHandler) throw new Error(`No route for ${method} ${urlPath}`);
    const lowerHeaders = Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const req = {
      method,
      path: urlPath,
      params,
      body: opts.body,
      headers: lowerHeaders,
      header: (name: string) => lowerHeaders[name.toLowerCase()],
      get: (name: string) => lowerHeaders[name.toLowerCase()],
      is: (type: string) =>
        (lowerHeaders['content-type'] ?? '').toLowerCase().includes(type.toLowerCase()) ? type : false,
    } as Partial<Request> as Request;

    let statusCode = 200;
    let sentBody: unknown;
    const res = {
      status(code: number) {
        statusCode = code;
        return this;
      },
      json(payload: unknown) {
        sentBody = payload;
        return this;
      },
      setHeader: () => res,
    } as Partial<Response> as Response;

    await matchedHandler(req, res);
    return { status: statusCode, body: sentBody };
  }

  return { app, dispatch };
}

const BASE_ENV: KitEnv & { warehouse: string } = {
  catalog: 'test_cat',
  target: 'dev',
  workspaceId: '1234567890123456',
  workspaceUrl: 'https://example.cloud.databricks.com',
  kitFolder: '/Workspace/Users/kit-ci',
  probeAppId: '22222222-2222-2222-2222-222222222222',
  evalAppId: '33333333-3333-3333-3333-333333333333',
  warehouse: 'wh-1234',
};

describe('P2-1 PR staging ZIP/bundle validation & security', () => {
  it('rejects symlinks, binary NUL files, traversal, oversize zips, duplicate paths, secret filenames, and secret/G6 patches', () => {
    // 1. Symlink entry refused
    const symlinkZip = buildTestZip([
      { name: 'pr_meta.json', content: Buffer.from(VALID_META) },
      { name: 'solution.patch', content: Buffer.from(VALID_SOLUTION_PATCH) },
      { name: 'tests.patch', content: Buffer.from(VALID_TESTS_PATCH) },
      { name: 'link.txt', content: Buffer.from('/etc/passwd'), externalAttrs: (0o120777 << 16) >>> 0 },
    ]);
    expect(() => extractAndValidatePrZip(symlinkZip, [])).toThrow(/symlink/i);

    // 2. Binary NUL byte refused
    const binaryZip = buildTestZip([
      { name: 'pr_meta.json', content: Buffer.from(VALID_META) },
      { name: 'solution.patch', content: Buffer.from([0x61, 0x00, 0x62]) },
      { name: 'tests.patch', content: Buffer.from(VALID_TESTS_PATCH) },
    ]);
    expect(() => extractAndValidatePrZip(binaryZip, [])).toThrow(/binary|NUL/i);

    // 3. Traversal refused
    const traversalZip = buildTestZip([
      { name: 'pr_meta.json', content: Buffer.from(VALID_META) },
      { name: '../escape.patch', content: Buffer.from(VALID_SOLUTION_PATCH) },
      { name: 'tests.patch', content: Buffer.from(VALID_TESTS_PATCH) },
    ]);
    expect(() => extractAndValidatePrZip(traversalZip, [])).toThrow(/traversal|\.\./i);

    // 4. Oversize ZIP refused
    const hugeBuf = Buffer.alloc(MAX_PR_ZIP_BYTES + 1, 0x41);
    expect(() => extractAndValidatePrZip(hugeBuf, [])).toThrow(/exceeds/i);

    // 5. Duplicate entry refused
    const dupZip = buildTestZip([
      { name: 'pr_meta.json', content: Buffer.from(VALID_META) },
      { name: 'solution.patch', content: Buffer.from(VALID_SOLUTION_PATCH) },
      { name: 'solution.patch', content: Buffer.from(VALID_SOLUTION_PATCH) },
      { name: 'tests.patch', content: Buffer.from(VALID_TESTS_PATCH) },
    ]);
    expect(() => extractAndValidatePrZip(dupZip, [])).toThrow(/duplicate/i);

    // 6. Secret filename (.env) refused
    const envZip = buildTestZip([
      { name: 'pr_meta.json', content: Buffer.from(VALID_META) },
      { name: 'solution.patch', content: Buffer.from(VALID_SOLUTION_PATCH) },
      { name: 'tests.patch', content: Buffer.from(VALID_TESTS_PATCH) },
      { name: '.env', content: Buffer.from('FOO=bar\n') },
    ]);
    expect(() => extractAndValidatePrZip(envZip, [])).toThrow(/secret-bearing/i);

    // 7. Secret token in patch refused (and raw secret NOT echoed in error)
    const secretPatchZip = buildTestZip([
      { name: 'pr_meta.json', content: Buffer.from(VALID_META) },
      { name: 'solution.patch', content: Buffer.from('+TOKEN = "dapiSuperSecretToken987654"\n') },
      { name: 'tests.patch', content: Buffer.from(VALID_TESTS_PATCH) },
    ]);
    let secretErr = '';
    try {
      extractAndValidatePrZip(secretPatchZip, []);
    } catch (e) {
      secretErr = e instanceof Error ? e.message : String(e);
    }
    expect(secretErr).toMatch(/G6|sensitive/i);
    expect(secretErr).not.toContain('dapiSuperSecretToken987654');

    // 8. Runtime G6 denylist term in patch refused
    const denylistZip = buildTestZip([
      { name: 'pr_meta.json', content: Buffer.from(VALID_META) },
      { name: 'solution.patch', content: Buffer.from('+client = "NorthwindHoldings"\n') },
      { name: 'tests.patch', content: Buffer.from(VALID_TESTS_PATCH) },
    ]);
    expect(() => extractAndValidatePrZip(denylistZip, ['NorthwindHoldings'])).toThrow(/G6|denylist/i);
  });

  it('enforces upload_inbox/_pr_staging/<user_hash>/<staging_id>/ paths, cross-user isolation, Git Folder extract, and 503 on missing Phase 0 volume', async () => {
    const userHash = stagingUserHashOf('alice@example.com');
    expect(prStagingVolumePath('test_cat', userHash, 'stg-0123456789abcdef01234567', 'solution.patch')).toBe(
      `/Volumes/test_cat/cap_evals/upload_inbox/_pr_staging/${userHash}/stg-0123456789abcdef01234567/solution.patch`
    );

    const store = new StagedPrStore();
    const uploadedPaths: string[] = [];
    let currentUser = 'alice@example.com';

    const oboRunSql: SqlRunner = (statement) => {
      if (statement.includes('SELECT current_user()')) return Promise.resolve([[currentUser]]);
      if (statement.includes('is_account_group_member')) return Promise.resolve([['true']]);
      return Promise.resolve([]);
    };

    const asUser: AsUser = async (_req, fn) => fn();
    const { app, dispatch } = createFakeApp();
    registerPrStagingRoutes(app, asUser, BASE_ENV, {
      store,
      oboRunSql,
      readDenylistObo: () => Promise.resolve([]),
      putVolumeFile: (opts) => {
        uploadedPaths.push(opts.volumePath);
        return Promise.resolve();
      },
      apiCall: (_m, path, query) => {
        if (path === '/api/2.0/workspace/export' && query?.path) {
          const map: Record<string, string> = {
            '/Workspace/Users/alice/pr-bundle/pr_meta.json': VALID_META,
            '/Workspace/Users/alice/pr-bundle/solution.patch': VALID_SOLUTION_PATCH,
            '/Workspace/Users/alice/pr-bundle/tests.patch': VALID_TESTS_PATCH,
          };
          const hit = map[query.path];
          if (!hit) return Promise.reject(new Error('RESOURCE_DOES_NOT_EXIST'));
          return Promise.resolve({ content: Buffer.from(hit, 'utf8').toString('base64') });
        }
        return Promise.resolve({});
      },
    });

    const csrfHeaders = { 'content-type': 'application/json', 'x-cap-request': '1' };

    // Stage via ZIP upload
    const goodZip = buildTestZip([
      { name: 'pr_meta.json', content: Buffer.from(VALID_META) },
      { name: 'solution.patch', content: Buffer.from(VALID_SOLUTION_PATCH) },
      { name: 'tests.patch', content: Buffer.from(VALID_TESTS_PATCH) },
    ]);
    const zipRes = await dispatch('POST', '/api/cc/studies/pr-staging', {
      headers: csrfHeaders,
      body: { mode: 'zip', zipBase64: goodZip.toString('base64') },
    });
    expect(zipRes.status).toBe(201);
    const stagedZip = (zipRes.body as { staged: { stagingId: string; volumePrefix: string } }).staged;
    expect(stagedZip.volumePrefix).toBe(
      `/Volumes/test_cat/cap_evals/upload_inbox/_pr_staging/${userHash}/${stagedZip.stagingId}`
    );
    expect(uploadedPaths.some((p) => p.endsWith('/solution.patch'))).toBe(true);
    expect(uploadedPaths.some((p) => p.endsWith('/tests.patch'))).toBe(true);

    // Cross-user isolation: bob@example.com MUST get 403 on alice's stagingId (GET and DELETE)
    currentUser = 'bob@example.com';
    const bobGet = await dispatch('GET', `/api/cc/studies/pr-staging/${stagedZip.stagingId}`);
    expect(bobGet.status).toBe(403);
    const bobDel = await dispatch('DELETE', `/api/cc/studies/pr-staging/${stagedZip.stagingId}`, {
      headers: { 'x-requested-with': 'fetch' },
    });
    expect(bobDel.status).toBe(403);

    // Stage via Databricks Git Folder extractor (alice)
    currentUser = 'alice@example.com';
    const gitRes = await dispatch('POST', '/api/cc/studies/pr-staging', {
      headers: csrfHeaders,
      body: { mode: 'git_folder', folderPath: '/Workspace/Users/alice/pr-bundle' },
    });
    expect(gitRes.status).toBe(201);

    // Stage via files mode + owner DELETE cleanup (requires X-Requested-With: fetch)
    const filesRes = await dispatch('POST', '/api/cc/studies/pr-staging', {
      headers: csrfHeaders,
      body: {
        mode: 'files',
        files: [
          { relPath: 'pr_meta.json', content: VALID_META },
          { relPath: 'solution.patch', content: VALID_SOLUTION_PATCH },
          { relPath: 'tests.patch', content: VALID_TESTS_PATCH },
        ],
      },
    });
    expect(filesRes.status).toBe(201);
    const stagedFilesId = (filesRes.body as { staged: { stagingId: string } }).staged.stagingId;
    const aliceDelNoCsrf = await dispatch('DELETE', `/api/cc/studies/pr-staging/${stagedFilesId}`);
    expect(aliceDelNoCsrf.status).toBe(403);
    const aliceDel = await dispatch('DELETE', `/api/cc/studies/pr-staging/${stagedFilesId}`, {
      headers: { 'x-requested-with': 'fetch' },
    });
    expect(aliceDel.status).toBe(200);

    // Missing Phase 0 Volume fails closed with 503 (never fails open to [])
    const missingVolApp = createFakeApp();
    registerPrStagingRoutes(missingVolApp.app, asUser, BASE_ENV, {
      oboRunSql,
      requestRawVolume: () =>
        Promise.reject(
          Object.assign(new Error("Volume 'test_cat.cap_evals.study_config' does not exist."), {
            statusCode: 404,
            errorCode: 'RESOURCE_DOES_NOT_EXIST',
          })
        ),
    });
    const missingVolRes = await missingVolApp.dispatch('POST', '/api/cc/studies/pr-staging', {
      headers: csrfHeaders,
      body: { mode: 'zip', zipBase64: goodZip.toString('base64') },
    });
    expect(missingVolRes.status).toBe(503);
  });

  it('deletes staged files & folder on DELETE and partial POST failure, rejects /Workspace/Shared/, and enforces 3 MiB cap incrementally', async () => {
    const oboRunSql: SqlRunner = (statement) => {
      if (statement.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
      if (statement.includes('is_account_group_member')) return Promise.resolve([['true']]);
      return Promise.resolve([]);
    };
    const asUser: AsUser = async (_req, fn) => fn();
    const csrfHeaders = { 'content-type': 'application/json', 'x-cap-request': '1' };

    // 1. DELETE deletes every staged file via /api/2.0/fs/files/... and folder via /api/2.0/fs/directories/... (404 treated as ok)
    const deletedCalls: Array<{ method: string; path: string }> = [];
    const store1 = new StagedPrStore();
    const app1 = createFakeApp();
    registerPrStagingRoutes(app1.app, asUser, BASE_ENV, {
      store: store1,
      oboRunSql,
      readDenylistObo: () => Promise.resolve([]),
      putVolumeFile: () => Promise.resolve(),
      apiCall: (method, path) => {
        if (method === 'DELETE') {
          deletedCalls.push({ method, path });
          // Simulate 404 on one file — MUST be treated as fine!
          if (path.endsWith('/tests.patch')) {
            return Promise.reject(Object.assign(new Error('NOT_FOUND'), { statusCode: 404 }));
          }
        }
        return Promise.resolve({});
      },
    });
    const postOk = await app1.dispatch('POST', '/api/cc/studies/pr-staging', {
      headers: csrfHeaders,
      body: {
        mode: 'files',
        files: [
          { relPath: 'pr_meta.json', content: VALID_META },
          { relPath: 'solution.patch', content: VALID_SOLUTION_PATCH },
          { relPath: 'tests.patch', content: VALID_TESTS_PATCH },
        ],
      },
    });
    expect(postOk.status).toBe(201);
    const sid = (postOk.body as { staged: { stagingId: string; volumePrefix: string } }).staged;
    const delOk = await app1.dispatch('DELETE', `/api/cc/studies/pr-staging/${sid.stagingId}`, {
      headers: { 'x-requested-with': 'fetch' },
    });
    expect(delOk.status).toBe(200);
    expect(deletedCalls.some((c) => c.path === `/api/2.0/fs/files${sid.volumePrefix}/pr_meta.json`)).toBe(true);
    expect(deletedCalls.some((c) => c.path === `/api/2.0/fs/files${sid.volumePrefix}/solution.patch`)).toBe(true);
    expect(deletedCalls.some((c) => c.path === `/api/2.0/fs/files${sid.volumePrefix}/tests.patch`)).toBe(true);
    expect(deletedCalls.some((c) => c.path === `/api/2.0/fs/directories${sid.volumePrefix}`)).toBe(true);

    // 2. Partial POST failure triggers best-effort OBO cleanup of already-uploaded files and folder
    const partialDeleted: string[] = [];
    let putCount = 0;
    const app2 = createFakeApp();
    registerPrStagingRoutes(app2.app, asUser, BASE_ENV, {
      oboRunSql,
      readDenylistObo: () => Promise.resolve([]),
      putVolumeFile: () => {
        putCount += 1;
        if (putCount === 2) return Promise.reject(new Error('transient volume write failure'));
        return Promise.resolve();
      },
      apiCall: (method, path) => {
        if (method === 'DELETE') partialDeleted.push(path);
        return Promise.resolve({});
      },
    });
    const partialRes = await app2.dispatch('POST', '/api/cc/studies/pr-staging', {
      headers: csrfHeaders,
      body: {
        mode: 'files',
        files: [
          { relPath: 'pr_meta.json', content: VALID_META },
          { relPath: 'solution.patch', content: VALID_SOLUTION_PATCH },
          { relPath: 'tests.patch', content: VALID_TESTS_PATCH },
        ],
      },
    });
    expect(partialRes.status).toBe(502);
    expect(
      partialDeleted.some((p) => p.startsWith('/api/2.0/fs/files/Volumes/test_cat/cap_evals/upload_inbox/_pr_staging/'))
    ).toBe(true);
    expect(
      partialDeleted.some((p) =>
        p.startsWith('/api/2.0/fs/directories/Volumes/test_cat/cap_evals/upload_inbox/_pr_staging/')
      )
    ).toBe(true);

    // 3. Blocker 3a: /Workspace/Shared/ and bare /Workspace/ paths MUST be refused; /Workspace/Repos/ allowed
    for (const badFolder of [
      '/Workspace/Shared/team/pr',
      '/Workspace/misc/pr',
      '/Workspace/Users',
      '/Workspace/Repos',
    ]) {
      const badRes = await app1.dispatch('POST', '/api/cc/studies/pr-staging', {
        headers: csrfHeaders,
        body: { mode: 'git_folder', folderPath: badFolder },
      });
      expect(badRes.status).toBe(400);
    }

    // 4. Blocker 3b: incremental 3 MiB cap stops git_folder loop BEFORE fetching all files and stops files loop incrementally
    let gitFetchCalls = 0;
    const chunk900k = 'a'.repeat(900 * 1024);
    const chunk900kB64 = Buffer.from(chunk900k, 'utf8').toString('base64');
    const app3 = createFakeApp();
    registerPrStagingRoutes(app3.app, asUser, BASE_ENV, {
      oboRunSql,
      readDenylistObo: () => Promise.resolve([]),
      putVolumeFile: () => Promise.resolve(),
      apiCall: (_m, path) => {
        if (path === '/api/2.0/workspace/export') {
          gitFetchCalls += 1;
          return Promise.resolve({ content: chunk900kB64 });
        }
        return Promise.resolve({});
      },
    });
    const bigGitRes = await app3.dispatch('POST', '/api/cc/studies/pr-staging', {
      headers: csrfHeaders,
      body: {
        mode: 'git_folder',
        folderPath: '/Workspace/Repos/alice/demo-pr',
        files: ['pr_meta.json', 'solution.patch', 'tests.patch', 'extra1.txt', 'extra2.txt', 'extra3.txt'],
      },
    });
    expect(bigGitRes.status).toBe(400);
    // 4 * 900 KiB = 3.6 MiB > 3 MiB -> MUST stop at 4th file and NEVER fetch extra2.txt / extra3.txt
    expect(gitFetchCalls).toBe(4);

    const bigFilesRes = await app3.dispatch('POST', '/api/cc/studies/pr-staging', {
      headers: csrfHeaders,
      body: {
        mode: 'files',
        files: [
          { relPath: 'pr_meta.json', content: chunk900k },
          { relPath: 'solution.patch', content: chunk900k },
          { relPath: 'tests.patch', content: chunk900k },
          { relPath: 'extra1.txt', content: chunk900k },
        ],
      },
    });
    expect(bigFilesRes.status).toBe(400);
  });
});
