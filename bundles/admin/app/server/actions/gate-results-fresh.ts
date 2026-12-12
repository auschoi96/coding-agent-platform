// Single-query uncached `gate_results` reader for Re-judge freshness (next7).
//
// Why this exists:
// - `@databricks/appkit@0.84.0` applies a single plugin-wide cache TTL (`ANALYTICS_PLUGIN_CONFIG.cache.ttl = 300`,
//   `server/kit.ts:19`) to every `POST /api/analytics/query/:query_key` route with no per-request bypass.
// - Lowering the global 300 s TTL would penalize all analytics queries across Home/Usage/Evals/Value.
// - `appkit.asUser(req).analytics.query(...)` (`analytics.exports().query` under `asUser`) executes directly against
//   `SQLClient.executeStatement` with zero `CacheInterceptor`, keeping OBO viewer privileges intact.
//
// Security invariants (pinned by `gate-results-fresh.test.ts`):
// - ONLY `gate_results.obo.sql` is ever executed through this uncached path. No arbitrary query key or SQL is accepted.
// - `run_id` is REQUIRED and strictly validated (`SAFE_RUN_ID_RE`), eliminating unscoped full-table refreshes.
// - `resolveCurrentUserObo` runs before the query (matching all other `/api/cc/actions` routes and rejecting SP UUIDs).
// - In-memory per-app-process sliding-window rate limiter (`FRESH_RATE_LIMIT_MAX` / `FRESH_RATE_LIMIT_WINDOW_MS` per user,
//   returning HTTP 429 + `Retry-After`) and per-`(user, run_id)` in-flight coalescing prevent warehouse hammering.
//   Note: the limiter and in-flight map are in-memory per app process (not shared across multiple replicas and reset on restart).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from '@databricks/appkit';
import type { Request } from 'express';
import type { FreshGateResultsResponse } from '../../shared/action-types';
import type { SqlRunner } from '../install-record';
import type { KitEnv } from '../kit';
import { ActionRefused, resolveCurrentUserObo } from './broker';

const SAFE_RUN_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const QUALIFY_ANCHOR_RE = /FROM\s+IDENTIFIER\(:catalog\s*\|\|\s*'\.cap_evals\.harbor_gate_results'\)\s*\nQUALIFY\b/i;

/** Per-user sliding-window limit (sized so Re-judge's bounded 3 post-SUCCESS retries + manual Refresh still succeed). */
export const FRESH_RATE_LIMIT_MAX = 6;
export const FRESH_RATE_LIMIT_WINDOW_MS = 60_000;

/**
 * Standalone HTTP 429 error (does not extend `ActionRefused` to avoid module-init circularity with `broker.ts`).
 */
export class RateLimitRefused extends Error {
  readonly status = 429;
  readonly retryAfterSec: number;
  readonly nextAction: string;

  constructor(message: string, retryAfterSec: number, nextAction: string) {
    super(message);
    this.name = 'RateLimitRefused';
    this.retryAfterSec = retryAfterSec;
    this.nextAction = nextAction;
  }
}

export type FreshSqlStringParam = ReturnType<typeof sql.string>;

export type UncachedGateResultsQuery = (
  req: Request,
  statement: string,
  parameters: Record<string, FreshSqlStringParam>
) => Promise<unknown>;

export interface GateResultsFreshDeps {
  env: KitEnv;
  uncachedGateResultsQuery: UncachedGateResultsQuery;
  readGateResultsSql?: () => string;
  now?: () => number;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
}

function defaultReadGateResultsSql(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, '../../config/queries/gate_results.obo.sql'),
    path.resolve(here, '../../../config/queries/gate_results.obo.sql'),
    path.resolve(process.cwd(), 'config/queries/gate_results.obo.sql'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate, 'utf8');
    }
  }
  throw new ActionRefused(
    'gate_results.obo.sql is unavailable on the server.',
    500,
    'Verify the deployed admin app bundle includes config/queries/gate_results.obo.sql.'
  );
}

/**
 * Strips leading `-- @param` comment lines and injects a required parameterized
 * `WHERE run_id = :run_id` filter immediately before `QUALIFY` so Databricks pushes the filter to Delta.
 */
export function buildGateResultsFreshSql(rawSql: string, runId: string): string {
  const stripped = rawSql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .trim();
  if (!stripped) {
    throw new ActionRefused('gate_results.obo.sql is empty.', 500, 'Redeploy the admin app.');
  }
  if (!runId || !SAFE_RUN_ID_RE.test(runId)) {
    throw new ActionRefused('run_id is required for fresh gate_results lookup.', 400, 'Pass a valid eval run_id.');
  }
  if (!QUALIFY_ANCHOR_RE.test(stripped)) {
    throw new ActionRefused(
      'gate_results.obo.sql did not match expected QUALIFY structure for single-run refresh.',
      500,
      'Verify config/queries/gate_results.obo.sql has not drifted.'
    );
  }
  return stripped.replace(
    QUALIFY_ANCHOR_RE,
    "FROM IDENTIFIER(:catalog || '.cap_evals.harbor_gate_results')\nWHERE run_id = :run_id OR try_element_at(labels, 'card.comparison') = :run_id\nQUALIFY"
  );
}

/**
 * Strictly parses the required `run_id` query parameter (accepts ONLY a single valid string;
 * rejects missing, blank, array `?run_id=a&run_id=b`, object `?run_id[x]=1`, and unsafe characters with HTTP 400).
 */
export function parseFreshRunIdParam(raw: unknown): string {
  if (raw === undefined || raw === null) {
    throw new ActionRefused(
      'run_id query parameter is required for fresh gate_results lookup.',
      400,
      'Pass a single valid eval run_id query parameter.'
    );
  }
  if (typeof raw !== 'string') {
    throw new ActionRefused(
      'Invalid run_id query parameter (expected a single string).',
      400,
      'Pass a single valid eval run_id query parameter.'
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new ActionRefused(
      'run_id query parameter is required for fresh gate_results lookup.',
      400,
      'Pass a single valid eval run_id query parameter.'
    );
  }
  if (!SAFE_RUN_ID_RE.test(trimmed)) {
    throw new ActionRefused(
      `Invalid run_id ${JSON.stringify(trimmed)} for fresh gate_results lookup.`,
      400,
      'Pass a valid eval run_id (letters, digits, ., _, :, -).'
    );
  }
  return trimmed;
}

export function extractFreshGateRows(result: unknown): Record<string, unknown>[] {
  if (Array.isArray(result)) {
    return result.filter((r): r is Record<string, unknown> => typeof r === 'object' && r !== null && !Array.isArray(r));
  }
  if (typeof result === 'object' && result !== null) {
    const rec = result as { data?: unknown };
    if (Array.isArray(rec.data)) {
      return rec.data.filter(
        (r): r is Record<string, unknown> => typeof r === 'object' && r !== null && !Array.isArray(r)
      );
    }
  }
  return [];
}

export function createGateResultsFreshHandler(deps: GateResultsFreshDeps) {
  const readSql = deps.readGateResultsSql ?? defaultReadGateResultsSql;
  const nowFn = deps.now ?? (() => Date.now());
  const maxRequests = Math.max(1, deps.rateLimitMax ?? FRESH_RATE_LIMIT_MAX);
  const windowMs = Math.max(1000, deps.rateLimitWindowMs ?? FRESH_RATE_LIMIT_WINDOW_MS);

  // In-memory per-app-process sliding-window request timestamps per OBO user and in-flight coalescing map
  // per (user, run_id). Not shared across multiple app processes; resets on app restart.
  const userRequestLog = new Map<string, number[]>();
  const inFlightByUserRun = new Map<string, Promise<FreshGateResultsResponse>>();

  function enforcePerUserSlidingWindow(userKey: string, nowMs: number): void {
    const cutoff = nowMs - windowMs;
    const prev = userRequestLog.get(userKey) ?? [];
    const recent = prev.filter((ts) => ts > cutoff);
    if (recent.length >= maxRequests) {
      userRequestLog.set(userKey, recent);
      const retryAfterSec = Math.max(1, Math.ceil((recent[0] + windowMs - nowMs) / 1000));
      throw new RateLimitRefused(
        `Fresh gate_results rate limit exceeded (${maxRequests} requests per ${Math.round(windowMs / 1000)} s).`,
        retryAfterSec,
        `Wait ${retryAfterSec} s before refreshing again.`
      );
    }
    recent.push(nowMs);
    userRequestLog.set(userKey, recent);

    // Opportunistically prune idle user buckets so memory stays bounded.
    if (userRequestLog.size > 128) {
      for (const [k, list] of userRequestLog.entries()) {
        if (k === userKey) continue;
        const kept = list.filter((ts) => ts > cutoff);
        if (kept.length === 0) {
          userRequestLog.delete(k);
        } else {
          userRequestLog.set(k, kept);
        }
      }
    }
  }

  async function fetchFreshGateResults(
    req: Request,
    oboRunSql: SqlRunner,
    rawRunId: unknown
  ): Promise<FreshGateResultsResponse> {
    const runId = parseFreshRunIdParam(rawRunId);
    const catalog = deps.env.catalog.trim();
    if (!catalog) {
      throw new ActionRefused(
        'CAP_CATALOG is not configured on the admin app.',
        500,
        'Configure CAP_CATALOG in bundles/admin/app.yml.'
      );
    }

    // Auth parity with all other /api/cc/actions routes: resolve human OBO user and reject SP UUIDs.
    const currentUser = await resolveCurrentUserObo(oboRunSql);
    const userKey = currentUser.trim().toLowerCase();
    const coalesceKey = `${userKey}\0${runId}`;

    // Coalesce concurrent requests for the same (user, run_id) onto one warehouse statement.
    const existing = inFlightByUserRun.get(coalesceKey);
    if (existing) {
      return existing;
    }

    enforcePerUserSlidingWindow(userKey, nowFn());

    const statement = buildGateResultsFreshSql(readSql(), runId);
    const parameters: Record<string, FreshSqlStringParam> = {
      catalog: sql.string(catalog),
      run_id: sql.string(runId),
    };

    const promise = (async (): Promise<FreshGateResultsResponse> => {
      const rawResult = await deps.uncachedGateResultsQuery(req, statement, parameters);
      const rows = extractFreshGateRows(rawResult);
      return {
        rows,
        fetched_at: new Date(nowFn()).toISOString(),
        run_id: runId,
      };
    })();

    inFlightByUserRun.set(coalesceKey, promise);
    try {
      return await promise;
    } finally {
      if (inFlightByUserRun.get(coalesceKey) === promise) {
        inFlightByUserRun.delete(coalesceKey);
      }
    }
  }

  return { fetchFreshGateResults };
}
