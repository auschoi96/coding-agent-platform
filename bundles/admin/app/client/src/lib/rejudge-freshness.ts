// Client helpers for uncached Re-judge freshness (next7).
//
// Keeps the Re-judge completion refetch & row-merging logic pure and testable so we can pin:
// 1. After Re-judge reaches TERMINATED/SUCCESS, `fetchFreshGateResults(runId)` MUST be called uncached.
// 2. When the fresh fetch succeeds, the confirmation shows the updated verdict (never "updates in about 5 min").
// 3. "updates in about 5 min" appears ONLY when the fresh fetch fails.

import type { QueryRegistry } from '@databricks/appkit-ui/react';
import { coerceAnalyticsRows } from '@/lib/query-coercion';
import type { FreshGateResultsResponse } from '../../../shared/action-types';

export type GateResultRow = QueryRegistry['gate_results']['result'][number];

function isGateResultRow(row: Record<string, unknown>): row is GateResultRow {
  return typeof row.run_id === 'string';
}

export function coerceFreshGateRows(rows: readonly Record<string, unknown>[]): GateResultRow[] {
  return coerceAnalyticsRows('gate_results', rows.filter(isGateResultRow)) ?? [];
}

export interface GateRowLike {
  run_id: string;
  gated_at?: string | null;
}

/** Client-side cooldown after each manual Refresh completion (prevents double-click / rapid-click warehouse hammer). */
export const MANUAL_REFRESH_COOLDOWN_MS = 10_000;

/**
 * Synchronous ref-backed guard for manual Refresh clicks:
 * - Blocks overlapping clicks before React commits disabled state (`inFlight` set).
 * - Enforces a post-completion cooldown (`cooldownMs`, extended if the server returns HTTP 429 `Retry-After`).
 */
export class ManualRefreshGuard {
  readonly cooldownMs: number;
  private readonly inFlight = new Set<string>();
  private readonly cooldownUntilByRun = new Map<string, number>();

  constructor(cooldownMs: number = MANUAL_REFRESH_COOLDOWN_MS) {
    this.cooldownMs = cooldownMs;
  }

  tryStart(runId: string, nowMs: number): boolean {
    if (!runId || this.inFlight.has(runId)) return false;
    const until = this.cooldownUntilByRun.get(runId) ?? 0;
    if (nowMs < until) return false;
    this.inFlight.add(runId);
    return true;
  }

  finish(runId: string, completedAtMs: number, retryAfterSec?: number | null): number {
    this.inFlight.delete(runId);
    const serverCooldownMs =
      typeof retryAfterSec === 'number' && Number.isFinite(retryAfterSec) && retryAfterSec > 0
        ? retryAfterSec * 1000
        : 0;
    const nextUntil = completedAtMs + Math.max(this.cooldownMs, serverCooldownMs);
    this.cooldownUntilByRun.set(runId, nextUntil);
    return nextUntil;
  }

  cooldownUntil(runId: string): number {
    return this.cooldownUntilByRun.get(runId) ?? 0;
  }

  isCoolingDown(runId: string, nowMs: number): boolean {
    return nowMs < this.cooldownUntil(runId);
  }
}

/**
 * Formats an epoch timestamp as `"results as of HH:MM"` (24-hour UTC, deterministic across environments).
 */
export function formatResultsAsOfHHMM(epochMs: number | null | undefined): string | null {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs) || epochMs <= 0) return null;
  const d = new Date(epochMs);
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `results as of ${hh}:${mm}`;
}

/**
 * Merges freshly fetched `gate_results` row(s) into the existing client array, replacing matching `run_id`
 * entries in place and keeping rows sorted newest-first by `gated_at`.
 */
export function mergeFreshGateRows<T extends GateRowLike>(prev: readonly T[] | null, freshRows: readonly T[]): T[] {
  const byRunId = new Map<string, T>();
  for (const row of prev ?? []) {
    byRunId.set(row.run_id, row);
  }
  for (const row of freshRows) {
    byRunId.set(row.run_id, row);
  }
  return Array.from(byRunId.values()).sort((a, b) => (b.gated_at ?? '').localeCompare(a.gated_at ?? ''));
}

export type RejudgeFreshFetchOutcome<T extends GateRowLike> =
  | {
      ok: true;
      rows: T[];
      matchedRow: T | null;
      fetchedAtIso: string;
      fetchedAtMs: number;
    }
  | {
      ok: false;
      error: string;
    };

export interface CompleteRejudgeFreshFetchOptions<T extends GateRowLike> {
  runId: string;
  initialGatedAt: string | null;
  fetchFresh: (runId: string) => Promise<FreshGateResultsResponse>;
  coerceRows: (rows: Record<string, unknown>[]) => T[];
  maxAttempts?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  isCancelled?: () => boolean;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Refetches fresh `gate_results` rows via the uncached `analytics.exports().query` endpoint immediately after
 * a Re-judge repair reaches `TERMINATED/SUCCESS`. Retries briefly only if Delta has not yet surfaced a newer
 * `gated_at` timestamp; returns `{ ok: false }` ONLY if the fresh fetch fails.
 */
export async function completeRejudgeWithFreshFetch<T extends GateRowLike>(
  opts: CompleteRejudgeFreshFetchOptions<T>
): Promise<RejudgeFreshFetchOutcome<T>> {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
  const retryDelayMs = opts.retryDelayMs ?? 1500;
  const sleep = opts.sleep ?? defaultSleep;

  let lastResult: RejudgeFreshFetchOutcome<T> | null = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (opts.isCancelled?.()) {
      return { ok: false, error: 'Cancelled' };
    }
    try {
      const res = await opts.fetchFresh(opts.runId);
      const rows = opts.coerceRows(res.rows);
      const matchedRow = rows.find((r) => r.run_id === opts.runId) ?? null;
      const parsedMs = Date.parse(res.fetched_at);
      const fetchedAtMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();
      lastResult = {
        ok: true,
        rows,
        matchedRow,
        fetchedAtIso: res.fetched_at,
        fetchedAtMs,
      };
      const landed =
        matchedRow !== null && (opts.initialGatedAt === null || matchedRow.gated_at !== opts.initialGatedAt);
      if (landed || attempt + 1 >= maxAttempts) {
        return lastResult;
      }
      await sleep(retryDelayMs);
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }
  return lastResult ?? { ok: false, error: 'Fresh gate_results fetch returned no response.' };
}
