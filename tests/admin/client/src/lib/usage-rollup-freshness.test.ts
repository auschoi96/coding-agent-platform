import { describe, expect, it } from 'vitest';
import {
  computeUsageRollupFreshness,
  formatRollupUtcTimestamp,
  parseRollupTimestampMs,
  USAGE_ROLLUP_CADENCE_HOURS,
  USAGE_ROLLUP_STALE_HOURS,
} from '@/lib/usage-rollup-freshness';

describe('usage-rollup-freshness (C2/C3 stale & awaiting-first-rollup guards)', () => {
  it('sets stale threshold to exactly 2x the 6h cadence (12h)', () => {
    expect(USAGE_ROLLUP_CADENCE_HOURS).toBe(6);
    expect(USAGE_ROLLUP_STALE_HOURS).toBe(12);
  });

  it('parses ISO-8601 and Databricks SQL UTC timestamp strings deterministically', () => {
    expect(parseRollupTimestampMs('2026-12-11T00:05:00Z')).toBe(Date.UTC(2026, 11, 11, 0, 5, 0));
    expect(parseRollupTimestampMs('2026-12-11 00:05:00')).toBe(Date.UTC(2026, 11, 11, 0, 5, 0));
    expect(parseRollupTimestampMs('2026-12-11 00:05:00.123456')).toBe(Date.UTC(2026, 11, 11, 0, 5, 0, 123));
    expect(parseRollupTimestampMs('2026-12-11T02:05:00+02:00')).toBe(Date.UTC(2026, 11, 11, 0, 5, 0));
    expect(parseRollupTimestampMs(null)).toBeNull();
    expect(parseRollupTimestampMs('')).toBeNull();
    expect(parseRollupTimestampMs('not-a-timestamp')).toBeNull();
    expect(formatRollupUtcTimestamp(Date.UTC(2026, 11, 11, 0, 5, 0))).toBe('2026-12-11 00:05 UTC');
  });

  it('returns awaiting first rollup when rollup has 0 rows (never fresh or $0)', () => {
    const empty = computeUsageRollupFreshness([], Date.UTC(2026, 11, 11, 6, 0, 0));
    expect(empty).toEqual({
      status: 'awaiting',
      label: 'awaiting first rollup',
      refreshedAt: null,
    });
    expect(computeUsageRollupFreshness(null, Date.UTC(2026, 11, 11, 6, 0, 0)).status).toBe('awaiting');
  });

  it('returns fresh "usage as of <time>" at or below 2x cadence and stale "usage stale since <time>" strictly above 2x cadence', () => {
    const refreshed = '2026-12-11 00:05:00.000000';
    const refreshedMs = Date.UTC(2026, 11, 11, 0, 5, 0);

    // 5h old -> fresh
    const fresh = computeUsageRollupFreshness([{ refreshed_at: refreshed }], refreshedMs + 5 * 3_600_000);
    expect(fresh.status).toBe('fresh');
    expect(fresh.label).toBe('usage as of 2026-12-11 00:05 UTC');
    expect(fresh.refreshedAt).toBe(refreshed);

    // Exactly 12h old -> still fresh
    const boundary = computeUsageRollupFreshness([{ refreshed_at: refreshed }], refreshedMs + 12 * 3_600_000);
    expect(boundary.status).toBe('fresh');
    expect(boundary.label).toBe('usage as of 2026-12-11 00:05 UTC');

    // 12h + 1ms old -> stale
    const justStale = computeUsageRollupFreshness([{ refreshed_at: refreshed }], refreshedMs + 12 * 3_600_000 + 1);
    expect(justStale.status).toBe('stale');
    expect(justStale.label).toBe('usage stale since 2026-12-11 00:05 UTC');
    expect(justStale.refreshedAt).toBe(refreshed);
  });

  it('selects the newest refreshed_at across rows and handles fixtures without refreshed_at', () => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    const multi = computeUsageRollupFreshness(
      [{ refreshed_at: '2026-12-10 00:00:00' }, { refreshed_at: '2026-12-11 06:05:00' }],
      now
    );
    expect(multi.status).toBe('fresh');
    expect(multi.label).toBe('usage as of 2026-12-11 06:05 UTC');

    const legacy = computeUsageRollupFreshness([{}], now);
    expect(legacy.status).toBe('fresh');
    expect(legacy.label).toBe('usage as of unknown');
  });
});
