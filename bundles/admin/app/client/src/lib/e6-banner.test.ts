import { describe, expect, it } from 'vitest';
import type { BenchmarkSuiteProfileSummary } from '../../../shared/benchmark-types';
import { buildE6BannerState, computeMinAttemptsForSafe } from './e6-banner';

function makeProfile(overrides: Partial<BenchmarkSuiteProfileSummary> = {}): BenchmarkSuiteProfileSummary {
  return {
    suite_role: 'value',
    raw_suite_role: 'value',
    margin: 0.1,
    margin_rationale: '10-point business tolerance',
    power: 0.84,
    target_gain: 0.12,
    pre_registration_digest: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    anchors: [],
    sample_manifest: {
      seed: 'seed-42',
      draw_count: 1,
      selection_rule: 'rank-order',
    },
    guard_catch_15pt: null,
    false_approve_rate: 0.018,
    false_block_rate: 0.05,
    guard_false_alarm_rate: null,
    ...overrides,
  };
}

describe('E6 power & pre-registration banner helper (20:21Z §2 + 20:28Z)', () => {
  it('computes exact N_min = ceil(ln(0.025)/ln(1-margin)) (36 at 0.10, 72 at 0.05)', () => {
    expect(computeMinAttemptsForSafe(0.1)).toBe(36);
    expect(computeMinAttemptsForSafe(0.05)).toBe(72);
    expect(computeMinAttemptsForSafe(0)).toBeNull();
    expect(computeMinAttemptsForSafe(1)).toBeNull();
  });

  it('produces zero warnings for a well-powered, 20-task, k=5 seeded value suite with margin rationale', () => {
    const state = buildE6BannerState({
      profile: makeProfile(),
      taskCount: 20,
      attempts: 5,
      claim: 'better',
    });
    expect(state.claimLabel).toBe('Better');
    expect(state.marginPoints).toBe(10);
    expect(state.marginRationale).toBe('10-point business tolerance');
    expect(state.targetGainPoints).toBe(12);
    expect(state.plannedPower).toBe(0.84);
    expect(state.preRegistrationDigestPrefix).toBe('abcdef012345');
    expect(state.disableClaim).toBe(false);
    expect(state.warnings).toEqual([]);
  });

  it('triggers all 5 Spec §4 warnings cleanly', () => {
    // 1a. Missing margin disables Better/Safe claims
    const noMargin = buildE6BannerState({
      profile: makeProfile({ margin: null, margin_rationale: null }),
      taskCount: 20,
      attempts: 5,
      claim: 'better',
    });
    expect(noMargin.disableClaim).toBe(true);
    expect(noMargin.warnings.map((w) => w.id)).toContain('missing_margin');

    // 1b. Safe claim without margin_rationale warns
    const noRationale = buildE6BannerState({
      profile: makeProfile({ margin_rationale: null }),
      taskCount: 20,
      attempts: 5,
      claim: 'safe',
    });
    expect(noRationale.disableClaim).toBe(false);
    expect(noRationale.warnings.map((w) => w.id)).toContain('missing_margin_rationale');

    // 2, 3, 4, 5 together: small taskCount (6), k=3 (18 < 36), power=0.62, missing sample_manifest, draw_count=2
    const multiWarn = buildE6BannerState({
      profile: makeProfile({
        power: 0.62,
        sample_manifest: { seed: null, draw_count: 2, selection_rule: null },
      }),
      taskCount: 6,
      attempts: 3,
      claim: 'better',
    });
    expect(multiWarn.warnings.map((w) => w.id)).toEqual([
      'attempts_below_n_min',
      'under_powered',
      'value_preview_only',
      'redraw',
      'attempts_not_5',
    ]);
    expect(multiWarn.warnings[0].message).toBe(
      'With 18 attempts, even an unchanged run cannot read Safe (needs ≥ 36).'
    );
    expect(multiWarn.warnings[1].message).toBe(
      'Under-powered: a Better here repeats with probability about 0.62 (62%).'
    );
    expect(multiWarn.warnings[2].message).toBe(
      'Labelled preview only — missing E7 random sample manifest; unbiased value claims require a seeded session sample.'
    );
    expect(multiWarn.warnings[3].message).toBe('Re-draw warning: sampled 2 times; report all draws.');
    expect(multiWarn.warnings[4].message).toBe('At a fixed budget, more tasks beat more attempts (recommended k=5).');
  });
});
