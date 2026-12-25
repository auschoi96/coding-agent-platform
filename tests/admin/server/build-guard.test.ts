import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { server as appkitServer } from '@databricks/appkit';
import type { Application } from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CAP_BUILD_ENDPOINT,
  CAP_BUILD_HEADER,
  STALE_CLIENT_ERROR,
  STALE_CLIENT_NEXT_ACTION,
} from '@app/shared/build-guard';
import { computeClientBuildId, isBuildGuardRequired, registerBuildGuard } from '@app/server/build-guard';

describe('computeClientBuildId & isBuildGuardRequired', () => {
  it('hashes client/dist/index.html deterministically and changes whenever the client bundle changes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-build-guard-'));
    try {
      const distDir = path.join(tmp, 'client', 'dist');
      fs.mkdirSync(distDir, { recursive: true });
      const htmlV1 = '<!doctype html><script type="module" src="/assets/index-aaa111.js"></script>';
      const htmlV2 = '<!doctype html><script type="module" src="/assets/index-bbb222.js"></script>';

      fs.writeFileSync(path.join(distDir, 'index.html'), htmlV1, 'utf8');
      const id1 = computeClientBuildId(tmp);
      const expected1 = crypto.createHash('sha256').update(Buffer.from(htmlV1, 'utf8')).digest('hex');
      expect(id1).toBe(expected1);
      expect(computeClientBuildId(tmp)).toBe(id1);

      fs.writeFileSync(path.join(distDir, 'index.html'), htmlV2, 'utf8');
      const id2 = computeClientBuildId(tmp);
      expect(id2).not.toBe(id1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prefers built client/dist/index.html over source client/index.html when both exist (S2 / G6)', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-build-guard-priority-'));
    try {
      const clientDir = path.join(tmp, 'client');
      const distDir = path.join(clientDir, 'dist');
      fs.mkdirSync(distDir, { recursive: true });
      const sourceHtml = '<!doctype html><script type="module" src="/src/main.tsx"></script>';
      const builtHtml = '<!doctype html><script type="module" src="/assets/index-built999.js"></script>';

      fs.writeFileSync(path.join(clientDir, 'index.html'), sourceHtml, 'utf8');
      fs.writeFileSync(path.join(distDir, 'index.html'), builtHtml, 'utf8');

      const expectedBuilt = crypto.createHash('sha256').update(Buffer.from(builtHtml, 'utf8')).digest('hex');
      const sourceHash = crypto.createHash('sha256').update(Buffer.from(sourceHtml, 'utf8')).digest('hex');
      const actual = computeClientBuildId(tmp);
      expect(actual).toBe(expectedBuilt);
      expect(actual).not.toBe(sourceHash);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('falls back to a non-empty dev build id when no index.html exists', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cap-build-guard-empty-'));
    try {
      const id = computeClientBuildId(tmp);
      expect(id).toMatch(/^dev-[0-9a-f]{16}$/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('requires X-CAP-Build only on /api/cc/* writes and keeps GET and /api/analytics/query/* POSTs exempt', () => {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(isBuildGuardRequired(method, '/api/cc/draft/quick-preview')).toBe(true);
      expect(isBuildGuardRequired(method, '/api/cc/benchmarks/stage-task?x=1')).toBe(true);
      expect(isBuildGuardRequired(method, '/API/CC/draft/quick-preview')).toBe(true);
      expect(isBuildGuardRequired(method, '/api/Cc/draft/quick-preview')).toBe(true);
    }
    expect(isBuildGuardRequired('GET', '/api/cc/context')).toBe(false);
    expect(isBuildGuardRequired('GET', '/api/cc/build')).toBe(false);
    expect(isBuildGuardRequired('HEAD', '/api/cc/context')).toBe(false);
    expect(isBuildGuardRequired('OPTIONS', '/api/cc/draft/quick-preview')).toBe(false);
    expect(isBuildGuardRequired('POST', '/api/analytics/query/overview')).toBe(false);
    expect(isBuildGuardRequired('POST', '/api/analytics/query/service_usage_daily_7d')).toBe(false);
    expect(isBuildGuardRequired('POST', '/API/ANALYTICS/QUERY/overview')).toBe(false);
  });
});

describe('Studio-only build ID', () => {
  let tmp: string;
  const files = {
    'package.json': JSON.stringify({ harnessopsStudioOnly: true }),
    'pnpm-lock.yaml': 'lockfileVersion: "9.0"',
    'dist/server.js': 'import "./actions/routes.js";',
    'dist/actions/routes.js': 'export const version = 1;',
    'config/queries/gate_results.obo.sql': 'SELECT 1',
    'server/assistant/skills/design-evaluation/SKILL.md': 'Study design',
  };
  function write(relative: string, text: string) {
    const file = path.join(tmp, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }

  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'production');
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-package-'));
    for (const [name, value] of Object.entries(files)) write(name, value);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('matches across clean copies and changes with nested server modules, dependencies, queries and skills', () => {
    const id = computeClientBuildId(tmp);
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    for (const [name, value] of Object.entries(files).reverse()) {
      write(`copy/${name}`, value);
      write(name, value + '\n');
      expect(computeClientBuildId(tmp)).not.toBe(id);
      write(name, value);
    }
    expect(computeClientBuildId(path.join(tmp, 'copy'))).toBe(id);
    expect(computeClientBuildId(tmp)).toBe(id);
  });

  it('requires explicit opt-in and the server entry point', () => {
    fs.unlinkSync(path.join(tmp, 'dist/server.js'));
    expect(() => computeClientBuildId(tmp)).toThrow('requires a built dist/server.js');
    write('dist/server.js', files['dist/server.js']);
    write('package.json', '{}');
    expect(() => computeClientBuildId(tmp)).toThrow('Full app requires a client');
    write('client/dist/index.html', 'full');
    expect(computeClientBuildId(tmp)).toBe(crypto.createHash('sha256').update('full').digest('hex'));
  });

  it.each(['client/dist', 'dist', 'build', 'public', 'out'])('refuses stale AppKit static assets in %s', (dir) => {
    write(`${dir}/index.html`, 'stale');
    expect(() => computeClientBuildId(tmp)).toThrow('Studio-only package contains unexpected');
  });
});

describe('registerBuildGuard Express HTTP integration', () => {
  const BUILD_ID = 'build-sha-20261208-v1';
  let baseUrl = '';
  let closeServer: () => Promise<void> = async () => {};
  let writeHandlerCalls = 0;
  let analyticsCalls = 0;

  beforeAll(async () => {
    const spec = appkitServer({ host: '127.0.0.1', port: 0 });
    const pluginInstance = new spec.plugin(spec.config);

    // Mount /api/analytics/query/* BEFORE registerBuildGuard to mirror AppKit's
    // extendRoutes() -> serverExtensions order in production.
    pluginInstance.extend((app: Application) => {
      app.post('/api/analytics/query/overview', (_req, res) => {
        analyticsCalls += 1;
        res.status(200).json({ rows: [1, 2, 3] });
      });

      registerBuildGuard(app, BUILD_ID);

      app.get('/api/cc/context', (_req, res) => {
        res.status(200).json({ catalog: 'prod_cat' });
      });
      app.post('/api/cc/draft/quick-preview', (_req, res) => {
        writeHandlerCalls += 1;
        res.status(200).json({ ok: true, method: 'POST' });
      });
      app.put('/api/cc/items/1', (_req, res) => {
        writeHandlerCalls += 1;
        res.status(200).json({ ok: true, method: 'PUT' });
      });
      app.patch('/api/cc/items/1', (_req, res) => {
        writeHandlerCalls += 1;
        res.status(200).json({ ok: true, method: 'PATCH' });
      });
      app.delete('/api/cc/assistant/sessions/s1', (_req, res) => {
        writeHandlerCalls += 1;
        res.status(200).json({ ok: true, method: 'DELETE' });
      });
    });

    await pluginInstance.start();
    const srv = pluginInstance.getServer();
    if (!srv.listening) {
      await new Promise<void>((resolve) => srv.once('listening', () => resolve()));
    }
    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      srv.close();
      throw new Error('Failed to bind AppKit test server');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () =>
      new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
  });

  afterAll(async () => {
    await closeServer();
  });

  it('serves GET /api/cc/build with buildId, X-CAP-Build header, and Cache-Control: no-store', async () => {
    const res = await fetch(`${baseUrl}${CAP_BUILD_ENDPOINT}`);
    expect(res.status).toBe(200);
    expect(res.headers.get(CAP_BUILD_HEADER)).toBe(BUILD_ID);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ buildId: BUILD_ID });
  });

  it('leaves GET /api/cc/* unaffected even without or with mismatched X-CAP-Build, and attaches X-CAP-Build', async () => {
    const noHeader = await fetch(`${baseUrl}/api/cc/context`);
    expect(noHeader.status).toBe(200);
    expect(noHeader.headers.get(CAP_BUILD_HEADER)).toBe(BUILD_ID);
    expect(await noHeader.json()).toEqual({ catalog: 'prod_cat' });

    const wrongHeader = await fetch(`${baseUrl}/api/cc/context`, {
      headers: { [CAP_BUILD_HEADER]: 'old-build-id' },
    });
    expect(wrongHeader.status).toBe(200);
    expect(wrongHeader.headers.get(CAP_BUILD_HEADER)).toBe(BUILD_ID);
  });

  it('keeps AppKit /api/analytics/query/* POSTs exempt and still returns X-CAP-Build on the response', async () => {
    const before = analyticsCalls;
    const res = await fetch(`${baseUrl}/api/analytics/query/overview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get(CAP_BUILD_HEADER)).toBe(BUILD_ID);
    expect(await res.json()).toEqual({ rows: [1, 2, 3] });
    expect(analyticsCalls).toBe(before + 1);
  });

  it('allows /api/cc/* POST, PUT, PATCH, and DELETE when X-CAP-Build matches', async () => {
    const cases: Array<{ method: string; path: string }> = [
      { method: 'POST', path: '/api/cc/draft/quick-preview' },
      { method: 'PUT', path: '/api/cc/items/1' },
      { method: 'PATCH', path: '/api/cc/items/1' },
      { method: 'DELETE', path: '/api/cc/assistant/sessions/s1' },
    ];
    for (const c of cases) {
      const before = writeHandlerCalls;
      const res = await fetch(`${baseUrl}${c.path}`, {
        method: c.method,
        headers: {
          'Content-Type': 'application/json',
          [CAP_BUILD_HEADER]: BUILD_ID,
        },
        body: c.method === 'DELETE' ? undefined : JSON.stringify({ ok: true }),
      });
      expect(res.status).toBe(200);
      expect(res.headers.get(CAP_BUILD_HEADER)).toBe(BUILD_ID);
      expect(await res.json()).toEqual({ ok: true, method: c.method });
      expect(writeHandlerCalls).toBe(before + 1);
    }
  });

  it('refuses /api/cc/* POST, PUT, PATCH, and DELETE with 409 when X-CAP-Build is missing', async () => {
    const cases: Array<{ method: string; path: string }> = [
      { method: 'POST', path: '/api/cc/draft/quick-preview' },
      { method: 'PUT', path: '/api/cc/items/1' },
      { method: 'PATCH', path: '/api/cc/items/1' },
      { method: 'DELETE', path: '/api/cc/assistant/sessions/s1' },
    ];
    for (const c of cases) {
      const before = writeHandlerCalls;
      const res = await fetch(`${baseUrl}${c.path}`, {
        method: c.method,
        headers: { 'Content-Type': 'application/json' },
        body: c.method === 'DELETE' ? undefined : JSON.stringify({ ok: true }),
      });
      expect(res.status).toBe(409);
      expect(res.headers.get(CAP_BUILD_HEADER)).toBe(BUILD_ID);
      expect(await res.json()).toEqual({
        error: STALE_CLIENT_ERROR,
        nextAction: STALE_CLIENT_NEXT_ACTION,
      });
      expect(writeHandlerCalls).toBe(before);
    }
  });

  it('refuses /api/cc/* POST, PUT, PATCH, and DELETE with 409 when X-CAP-Build is mismatched', async () => {
    const cases: Array<{ method: string; path: string }> = [
      { method: 'POST', path: '/api/cc/draft/quick-preview' },
      { method: 'PUT', path: '/api/cc/items/1' },
      { method: 'PATCH', path: '/api/cc/items/1' },
      { method: 'DELETE', path: '/api/cc/assistant/sessions/s1' },
    ];
    for (const c of cases) {
      const before = writeHandlerCalls;
      const res = await fetch(`${baseUrl}${c.path}`, {
        method: c.method,
        headers: {
          'Content-Type': 'application/json',
          [CAP_BUILD_HEADER]: 'stale-older-build-id',
        },
        body: c.method === 'DELETE' ? undefined : JSON.stringify({ ok: true }),
      });
      expect(res.status).toBe(409);
      expect(res.headers.get(CAP_BUILD_HEADER)).toBe(BUILD_ID);
      expect(await res.json()).toEqual({
        error: STALE_CLIENT_ERROR,
        nextAction: STALE_CLIENT_NEXT_ACTION,
      });
      expect(writeHandlerCalls).toBe(before);
    }
  });

  it('refuses mixed-case /API/CC/* and /api/Cc/* writes without X-CAP-Build with 409 (S1)', async () => {
    for (const mixedPath of ['/API/CC/draft/quick-preview', '/api/Cc/draft/quick-preview']) {
      const before = writeHandlerCalls;
      const missingRes = await fetch(`${baseUrl}${mixedPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      });
      expect(missingRes.status).toBe(409);
      expect(missingRes.headers.get(CAP_BUILD_HEADER)).toBe(BUILD_ID);
      expect(await missingRes.json()).toEqual({
        error: STALE_CLIENT_ERROR,
        nextAction: STALE_CLIENT_NEXT_ACTION,
      });
      expect(writeHandlerCalls).toBe(before);

      const matchingRes = await fetch(`${baseUrl}${mixedPath}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [CAP_BUILD_HEADER]: BUILD_ID },
        body: JSON.stringify({ ok: true }),
      });
      expect(matchingRes.status).toBe(200);
      expect(matchingRes.headers.get(CAP_BUILD_HEADER)).toBe(BUILD_ID);
      expect(writeHandlerCalls).toBe(before + 1);
    }
  });

  it('pins server/server.ts wiring: computeClientBuildId at startup and registerBuildGuard before /api/cc/* routes', () => {
    const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server/server.ts'), 'utf8');
    expect(serverSrc).toMatch(/computeClientBuildId\(\)/);
    const guardIdx = serverSrc.indexOf('registerBuildGuard(app, clientBuildId)');
    const contextIdx = serverSrc.indexOf("app.get('/api/cc/context'");
    expect(guardIdx).toBeGreaterThan(-1);
    expect(contextIdx).toBeGreaterThan(guardIdx);
  });
});
