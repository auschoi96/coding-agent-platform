import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Application, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { AsUser, SqlRunner } from '../install-record';
import { ANALYTICS_PLUGIN_CONFIG, type KitEnv } from '../kit';
import {
  buildGateResultsFreshSql,
  extractFreshGateRows,
  FRESH_RATE_LIMIT_MAX,
  FRESH_RATE_LIMIT_WINDOW_MS,
  parseFreshRunIdParam,
  type UncachedGateResultsQuery,
} from './gate-results-fresh';
import { registerActionRoutes } from './routes';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(HERE, '..');
const GATE_RESULTS_SQL = fs.readFileSync(path.resolve(SERVER_DIR, '../config/queries/gate_results.obo.sql'), 'utf8');

function walkServerTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkServerTsFiles(full));
    } else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function makeEnv(): KitEnv & { warehouse: string } {
  return {
    catalog: 'test_cat',
    kitFolder: '/Workspace/kit',
    target: 'prod',
    probeAppId: 'probe-sp',
    evalAppId: 'eval-sp',
    workspaceId: '123456',
    workspaceUrl: 'https://example.cloud.databricks.com',
    warehouse: 'wh-1',
  };
}

type RouteHandler = (req: Request, res: Response) => unknown;

function asType<T>(v: unknown): T {
  return v as T;
}

/**
 * Parses a URL query string with Express/qs semantics:
 * - repeated keys (`?run_id=a&run_id=b`) become string arrays `['a', 'b']`
 * - bracketed keys (`?run_id[x]=1`) become nested objects `{ x: '1' }`
 */
function parseExpressQuery(qs: string): Record<string, unknown> {
  const query: Record<string, unknown> = {};
  if (!qs) return query;
  for (const [k, v] of new URLSearchParams(qs).entries()) {
    const bracket = /^([^[\]]+)\[([^[\]]*)\]$/.exec(k);
    if (bracket) {
      const parent = bracket[1];
      const child = bracket[2];
      const existing = query[parent];
      const obj =
        typeof existing === 'object' && existing !== null && !Array.isArray(existing)
          ? (existing as Record<string, unknown>)
          : {};
      obj[child] = v;
      query[parent] = obj;
      continue;
    }
    if (k in query) {
      const existing = query[k];
      if (Array.isArray(existing)) {
        const next: unknown[] = [...(existing as unknown[]), v];
        query[k] = next;
      } else {
        query[k] = [existing, v];
      }
    } else {
      query[k] = v;
    }
  }
  return query;
}

interface HarnessOptions {
  now?: () => number;
  defaultUser?: string;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
}

function makeRouteHarness(uncachedGateResultsQuery: UncachedGateResultsQuery, opts: HarnessOptions = {}) {
  const registered: Array<{ method: 'GET' | 'POST'; pattern: string; handler: RouteHandler }> = [];
  const mockApp = asType<Application>({
    get(pattern: string, handler: RouteHandler) {
      registered.push({ method: 'GET', pattern, handler });
    },
    post(pattern: string, handler: RouteHandler) {
      registered.push({ method: 'POST', pattern, handler });
    },
  });

  let activeUser: string | null = null;
  const asUser: AsUser = async (req, fn) => {
    const prev = activeUser;
    const hdr = req.headers['x-test-user'];
    activeUser = typeof hdr === 'string' && hdr ? hdr : (opts.defaultUser ?? 'alice@example.com');
    try {
      return await fn();
    } finally {
      activeUser = prev;
    }
  };

  const oboRunSql: SqlRunner = (statement) => {
    if (!activeUser) {
      return Promise.reject(new Error('OBO SQL MUST run inside asUser'));
    }
    if (/current_user\(\)/i.test(statement)) {
      return Promise.resolve([[activeUser]]);
    }
    return Promise.reject(new Error(`Unexpected OBO SQL statement: ${statement}`));
  };

  registerActionRoutes(mockApp, asUser, makeEnv(), {
    oboRunSql,
    uncachedGateResultsQuery,
    readGateResultsSql: () => GATE_RESULTS_SQL,
    now: opts.now ?? (() => Date.UTC(2026, 11, 11, 8, 25)),
    freshRateLimitMax: opts.rateLimitMax,
    freshRateLimitWindowMs: opts.rateLimitWindowMs,
  });

  async function get(
    rawUrl: string,
    user = opts.defaultUser ?? 'alice@example.com'
  ): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
    const [pathname, qs = ''] = rawUrl.split('?');
    const query = parseExpressQuery(qs);
    const route = registered.find((r) => r.method === 'GET' && r.pattern === pathname);
    if (!route) throw new Error(`Route not registered: GET ${pathname}`);

    let statusCode = 200;
    let body: unknown = null;
    const headers: Record<string, string> = {};
    const res = asType<Response>({
      setHeader(name: string, value: string | number | readonly string[]) {
        headers[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
        return res;
      },
      status(code: number) {
        statusCode = code;
        return res;
      },
      json(payload: unknown) {
        body = payload;
        return res;
      },
    });
    const req = asType<Request>({
      method: 'GET',
      path: pathname,
      query,
      headers: { 'x-test-user': user },
    });
    await route.handler(req, res);
    return { status: statusCode, headers, body };
  }

  return { get };
}

describe('uncached analytics.query / exports().query scope guard', () => {
  it('keeps the 300 s global analytics cache TTL intact', () => {
    expect(ANALYTICS_PLUGIN_CONFIG.cache.ttl).toBe(300);
  });

  it('pins server/server.ts as the ONLY non-test caller of analytics.query / exports().query (solely for gate_results)', () => {
    const callers: Array<{ file: string; lines: string[] }> = [];
    for (const file of walkServerTsFiles(SERVER_DIR)) {
      const code = stripComments(fs.readFileSync(file, 'utf8'));
      const matchedLines = code
        .split('\n')
        .filter((line) => /\.\s*analytics\s*\.\s*query\s*\(|\.\s*exports\s*\(\s*\)\s*\.\s*query\s*\(/.test(line))
        .map((line) => line.trim());
      if (matchedLines.length > 0) {
        callers.push({ file: path.relative(SERVER_DIR, file), lines: matchedLines });
      }
    }
    // Exactly one file (server.ts) and exactly one call site (uncachedGateResultsQuery for gate_results/fresh).
    expect(callers.map((c) => c.file)).toEqual(['server.ts']);
    expect(callers[0]?.lines).toHaveLength(1);
    expect(callers[0]?.lines[0]).toContain('appkit.asUser(req).analytics.query(');
  });
});

describe('gate-results-fresh SQL & parameter helpers', () => {
  it('requires a single valid run_id string and rejects missing, blank, array, object, or SQL syntax', () => {
    expect(parseFreshRunIdParam('job-1001')).toBe('job-1001');
    expect(() => parseFreshRunIdParam(undefined)).toThrow(/required/i);
    expect(() => parseFreshRunIdParam(null)).toThrow(/required/i);
    expect(() => parseFreshRunIdParam('')).toThrow(/required/i);
    expect(() => parseFreshRunIdParam('   ')).toThrow(/required/i);
    expect(() => parseFreshRunIdParam(['job-1', 'job-2'])).toThrow(/Invalid run_id/i);
    expect(() => parseFreshRunIdParam({ x: '1' })).toThrow(/Invalid run_id/i);
    expect(() => parseFreshRunIdParam('job-1; DROP TABLE x')).toThrow(/Invalid run_id/i);
    expect(() => parseFreshRunIdParam('job 1')).toThrow(/Invalid run_id/i);
  });

  it('always injects WHERE run_id = :run_id OR card.comparison = :run_id before QUALIFY so multi-arm measurements return all arms', () => {
    const scoped = buildGateResultsFreshSql(GATE_RESULTS_SQL, 'job-1001');
    expect(scoped).toContain('WHERE run_id = :run_id');
    expect(scoped).toContain("try_element_at(labels, 'card.comparison') = :run_id");
    expect(scoped.indexOf('WHERE run_id = :run_id')).toBeLessThan(scoped.indexOf('QUALIFY'));
    expect(scoped).not.toMatch(/^--\s*@param/m);
  });

  it('extracts rows from AppKit analytics.query result shapes', () => {
    expect(extractFreshGateRows({ data: [{ run_id: 'r1', verdict: 'better' }] })).toEqual([
      { run_id: 'r1', verdict: 'better' },
    ]);
    expect(extractFreshGateRows([{ run_id: 'r2' }])).toEqual([{ run_id: 'r2' }]);
    expect(extractFreshGateRows({})).toEqual([]);
  });
});

describe('GET /api/cc/actions/gate-results/fresh', () => {
  it('executes uncached gate_results query with human OBO for a specific run_id and sets Cache-Control: no-store', async () => {
    const mockQuery = vi.fn<UncachedGateResultsQuery>(() =>
      Promise.resolve({
        data: [
          {
            run_id: 'job-1001',
            verdict: 'safe',
            card_verdict: 'safe',
            gated_at: '2026-12-11T08:24:55Z',
          },
        ],
      })
    );
    const harness = makeRouteHarness(mockQuery);
    const res = await harness.get('/api/cc/actions/gate-results/fresh?run_id=job-1001');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.body as { rows: Record<string, unknown>[]; fetched_at: string; run_id: string };
    expect(body.run_id).toBe('job-1001');
    expect(body.fetched_at).toBe('2026-12-11T08:25:00.000Z');
    expect(body.rows).toHaveLength(1);
    expect(body.rows[0]?.verdict).toBe('safe');

    expect(mockQuery).toHaveBeenCalledTimes(1);
    const [, stmt, params] = mockQuery.mock.calls[0];
    expect(stmt).toContain('WHERE run_id = :run_id');
    expect(Object.keys(params).sort()).toEqual(['catalog', 'run_id']);
  });

  it('rejects missing, blank, array (?run_id=a&run_id=b), object (?run_id[x]=1), and unsafe run_id at the route with 400 (MF-2)', async () => {
    const mockQuery = vi.fn<UncachedGateResultsQuery>(() => Promise.resolve({ data: [] }));
    const harness = makeRouteHarness(mockQuery);

    for (const url of [
      '/api/cc/actions/gate-results/fresh',
      '/api/cc/actions/gate-results/fresh?run_id=',
      '/api/cc/actions/gate-results/fresh?run_id=job-1&run_id=job-2',
      '/api/cc/actions/gate-results/fresh?run_id[x]=1',
      '/api/cc/actions/gate-results/fresh?run_id=bad%20run%3Bdrop',
    ]) {
      const res = await harness.get(url);
      expect(res.status, `expected 400 for ${url}`).toBe(400);
    }
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('rejects service-principal UUID callers via resolveCurrentUserObo before running the uncached query (auth parity)', async () => {
    const mockQuery = vi.fn<UncachedGateResultsQuery>(() => Promise.resolve({ data: [] }));
    const harness = makeRouteHarness(mockQuery);
    const res = await harness.get(
      '/api/cc/actions/gate-results/fresh?run_id=job-1001',
      '11111111-2222-3333-4444-555555555555'
    );
    expect(res.status).toBe(403);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it('enforces per-user sliding-window rate limit (429 + Retry-After) while letting Re-judge bounded retries pass (MF-1)', async () => {
    let clockMs = Date.UTC(2026, 11, 11, 8, 25, 0);
    const mockQuery = vi.fn<UncachedGateResultsQuery>(() =>
      Promise.resolve({ data: [{ run_id: 'job-1', verdict: 'safe', gated_at: '2026-12-11T08:25:00Z' }] })
    );
    const harness = makeRouteHarness(mockQuery, { now: () => clockMs });

    // Default limit is 6 req / 60 s: all 6 succeed (covers 3 post-SUCCESS retries + manual Refresh).
    expect(FRESH_RATE_LIMIT_MAX).toBe(6);
    expect(FRESH_RATE_LIMIT_WINDOW_MS).toBe(60_000);
    for (let i = 0; i < FRESH_RATE_LIMIT_MAX; i += 1) {
      clockMs += 1000;
      const ok = await harness.get('/api/cc/actions/gate-results/fresh?run_id=job-1', 'alice@example.com');
      expect(ok.status).toBe(200);
    }
    expect(mockQuery).toHaveBeenCalledTimes(FRESH_RATE_LIMIT_MAX);

    // 7th request within 60 s returns 429 + Retry-After and does NOT hit the warehouse.
    clockMs += 1000;
    const blocked = await harness.get('/api/cc/actions/gate-results/fresh?run_id=job-1', 'alice@example.com');
    expect(blocked.status).toBe(429);
    const retryAfter = Number.parseInt(blocked.headers['retry-after'] ?? '', 10);
    expect(Number.isFinite(retryAfter) && retryAfter >= 1 && retryAfter <= 60).toBe(true);
    expect(mockQuery).toHaveBeenCalledTimes(FRESH_RATE_LIMIT_MAX);

    // Another user has an independent bucket and succeeds.
    const otherUser = await harness.get('/api/cc/actions/gate-results/fresh?run_id=job-1', 'bob@example.com');
    expect(otherUser.status).toBe(200);
    expect(mockQuery).toHaveBeenCalledTimes(FRESH_RATE_LIMIT_MAX + 1);

    // Advancing past the 60 s sliding window allows alice again.
    clockMs += FRESH_RATE_LIMIT_WINDOW_MS + 1000;
    const recovered = await harness.get('/api/cc/actions/gate-results/fresh?run_id=job-1', 'alice@example.com');
    expect(recovered.status).toBe(200);
  });

  it('coalesces concurrent in-flight requests per (user, run_id) onto one warehouse call and one limiter slot (MF-1)', async () => {
    let releaseQuery!: (val: unknown) => void;
    const mockQuery = vi.fn<UncachedGateResultsQuery>(
      () =>
        new Promise((resolve) => {
          releaseQuery = resolve;
        })
    );
    const harness = makeRouteHarness(mockQuery, { rateLimitMax: 2 });

    const p1 = harness.get('/api/cc/actions/gate-results/fresh?run_id=job-99', 'alice@example.com');
    const p2 = harness.get('/api/cc/actions/gate-results/fresh?run_id=job-99', 'alice@example.com');
    const p3 = harness.get('/api/cc/actions/gate-results/fresh?run_id=job-99', 'alice@example.com');

    // Flush async OBO resolution so all 3 concurrent requests reach the in-flight coalescer.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockQuery).toHaveBeenCalledTimes(1);

    releaseQuery({ data: [{ run_id: 'job-99', verdict: 'improvement', gated_at: '2026-12-11T08:25:00Z' }] });
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect([r1.status, r2.status, r3.status]).toEqual([200, 200, 200]);
    expect(mockQuery).toHaveBeenCalledTimes(1);

    // Because all 3 coalesced into 1 slot (out of rateLimitMax=2), a second sequential call still succeeds.
    mockQuery.mockImplementationOnce(() =>
      Promise.resolve({ data: [{ run_id: 'job-99', verdict: 'improvement', gated_at: '2026-12-11T08:25:10Z' }] })
    );
    const next = await harness.get('/api/cc/actions/gate-results/fresh?run_id=job-99', 'alice@example.com');
    expect(next.status).toBe(200);
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it('maps OBO permission errors to 403', async () => {
    const mockQuery = vi.fn<UncachedGateResultsQuery>(() =>
      Promise.reject(
        new Error('PERMISSION_DENIED: User does not have SELECT on Table test_cat.cap_evals.harbor_gate_results')
      )
    );
    const harness = makeRouteHarness(mockQuery);
    const res = await harness.get('/api/cc/actions/gate-results/fresh?run_id=job-1001');
    expect(res.status).toBe(403);
  });
});
