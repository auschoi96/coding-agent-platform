/**
 * Freshness & stale-guard helpers for the precomputed 7-day usage rollup tables
 * (`cap_obs.service_usage_7d_rollup` and `cap_obs.service_usage_daily_7d_rollup`).
 *
 * Cadence matches `bundles/telemetry/databricks.yml` (`usage_rollup_cron` default: every 6 hours UTC).
 * Stale threshold is 2 × cadence (12 hours): if `refreshed_at` is older than 12 hours, the Job is
 * paused or failing and every view rendering rollup rows must show "usage stale since <time>".
 * Before the first run (0 rows), views must show "awaiting first rollup", never "$0".
 */

export const USAGE_ROLLUP_CADENCE_HOURS = 6;
export const USAGE_ROLLUP_STALE_HOURS = USAGE_ROLLUP_CADENCE_HOURS * 2;
const HOUR_MS = 60 * 60 * 1000;

export type UsageRollupFreshnessStatus = 'fresh' | 'stale' | 'awaiting';

export interface UsageRollupFreshness {
  status: UsageRollupFreshnessStatus;
  /** Exact user-facing stamp: "usage as of …", "usage stale since …", or "awaiting first rollup". */
  label: string;
  /** Raw newest `refreshed_at` value from the rollup rows, if any. */
  refreshedAt: string | null;
}

export interface HasRefreshedAt {
  refreshed_at?: string | null;
}

/**
 * Parse an ISO-8601 or Databricks SQL `CAST(TIMESTAMP AS STRING)` UTC timestamp into epoch ms.
 * Databricks `CAST(current_timestamp() AS STRING)` returns `YYYY-MM-DD HH:MM:SS(.ffffff)` in UTC
 * without a `Z` suffix; normalize that form to UTC so browser local time never skews staleness.
 */
export function parseRollupTimestampMs(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const hasExplicitZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed);
  let normalized = trimmed;
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?/.test(trimmed)) {
    normalized = trimmed.replace(' ', 'T');
    // Truncate sub-millisecond fractional digits (Spark timestamps have microseconds) for portable parsing.
    normalized = normalized.replace(/(\.\d{3})\d+/, '$1');
    if (!hasExplicitZone) {
      normalized = `${normalized}Z`;
    }
  }
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

export function formatRollupUtcTimestamp(ms: number): string {
  const d = new Date(ms);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${hh}:${min} UTC`;
}

export function computeUsageRollupFreshness(
  rows: ReadonlyArray<HasRefreshedAt> | null | undefined,
  nowMs: number = Date.now(),
  staleHours: number = USAGE_ROLLUP_STALE_HOURS
): UsageRollupFreshness {
  if (!rows || rows.length === 0) {
    return {
      status: 'awaiting',
      label: 'awaiting first rollup',
      refreshedAt: null,
    };
  }

  let newestMs: number | null = null;
  let newestRaw: string | null = null;
  for (const row of rows) {
    const ms = parseRollupTimestampMs(row.refreshed_at);
    if (ms !== null && (newestMs === null || ms > newestMs)) {
      newestMs = ms;
      newestRaw = row.refreshed_at ?? null;
    }
  }

  if (newestMs === null) {
    return {
      status: 'fresh',
      label: 'usage as of unknown',
      refreshedAt: null,
    };
  }

  const ageMs = nowMs - newestMs;
  const staleMs = staleHours * HOUR_MS;
  const formatted = formatRollupUtcTimestamp(newestMs);

  if (ageMs > staleMs) {
    return {
      status: 'stale',
      label: `usage stale since ${formatted}`,
      refreshedAt: newestRaw,
    };
  }

  return {
    status: 'fresh',
    label: `usage as of ${formatted}`,
    refreshedAt: newestRaw,
  };
}
