import { describe, expect, it } from 'vitest';
import type { BenchmarkSuiteProfileSummary } from '../../../shared/benchmark-types';
import { adjustPlannedPowerForCandidates, buildE6BannerState, computeMinAttemptsForSafe } from './e6-banner';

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
    expect(state.disableSafeClaim).toBe(false);
    expect(state.warnings).toEqual([]);
  });

  it('kills the < vs <= boundary mutant: n * k === N_min does NOT warn while n * k === N_min - 1 warns', () => {
    // At margin = 0.10, N_min = 36: 9 * 4 = 36 must NOT warn; 7 * 5 = 35 MUST warn.
    const exact36 = buildE6BannerState({
      profile: makeProfile({ margin: 0.1 }),
      taskCount: 9,
      attempts: 4,
      claim: 'safe',
    });
    expect(exact36.nMinForSafe).toBe(36);
    expect(exact36.totalAttempts).toBe(36);
    expect(exact36.warnings.map((w) => w.id)).not.toContain('attempts_below_n_min');

    const below36 = buildE6BannerState({
      profile: makeProfile({ margin: 0.1 }),
      taskCount: 7,
      attempts: 5,
      claim: 'safe',
    });
    expect(below36.totalAttempts).toBe(35);
    expect(below36.warnings.map((w) => w.id)).toContain('attempts_below_n_min');
    expect(below36.warnings.find((w) => w.id === 'attempts_below_n_min')?.message).toBe(
      'Too few attempts (35) to read Safe — even an unchanged run needs at least 36 total attempts.'
    );

    // At margin = 0.05, N_min = 72: 18 * 4 = 72 must NOT warn; 71 * 1 = 71 MUST warn.
    const exact72 = buildE6BannerState({
      profile: makeProfile({ margin: 0.05 }),
      taskCount: 18,
      attempts: 4,
      claim: 'safe',
    });
    expect(exact72.nMinForSafe).toBe(72);
    expect(exact72.warnings.map((w) => w.id)).not.toContain('attempts_below_n_min');

    const below72 = buildE6BannerState({
      profile: makeProfile({ margin: 0.05 }),
      taskCount: 71,
      attempts: 1,
      claim: 'safe',
    });
    expect(below72.warnings.map((w) => w.id)).toContain('attempts_below_n_min');
  });

  it('triggers all 5 Spec §4 warnings cleanly and refuses Safe claim when margin_rationale is empty (B1)', () => {
    // 1a. Missing or out-of-range margin (null, 0, 1) disables Better/Safe claims
    for (const badMargin of [null, 0, 1]) {
      const state = buildE6BannerState({
        profile: makeProfile({ margin: badMargin, margin_rationale: '10pt' }),
        taskCount: 20,
        attempts: 5,
        claim: 'better',
      });
      expect(state.disableClaim).toBe(true);
      expect(state.disableSafeClaim).toBe(true);
      expect(state.warnings.map((w) => w.id)).toContain('missing_margin');
    }

    // 1b. B1: Empty margin_rationale disables Safe claim (even when Better is currently selected)
    const noRationaleBetter = buildE6BannerState({
      profile: makeProfile({ margin_rationale: '   ' }),
      taskCount: 20,
      attempts: 5,
      claim: 'better',
    });
    expect(noRationaleBetter.disableClaim).toBe(false);
    expect(noRationaleBetter.disableSafeClaim).toBe(true);

    const noRationaleSafe = buildE6BannerState({
      profile: makeProfile({ margin_rationale: null }),
      taskCount: 20,
      attempts: 5,
      claim: 'safe',
    });
    expect(noRationaleSafe.disableClaim).toBe(false);
    expect(noRationaleSafe.disableSafeClaim).toBe(true);
    expect(noRationaleSafe.warnings.find((w) => w.id === 'missing_margin_rationale')?.severity).toBe('error');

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
      'Too few attempts (18) to read Safe — even an unchanged run needs at least 36 total attempts.'
    );
    expect(multiWarn.warnings[1].message).toBe(
      'Low power: if the change really helps by the size you registered, a run this size reads Better only about 62% of the time.'
    );
    expect(multiWarn.warnings[2].message).toBe(
      "Preview only: this suite has no seeded random sample of your sessions, so it can't support a value claim."
    );
    expect(multiWarn.warnings[3].message).toBe('Re-draw warning: sampled 2 times; report all draws.');
    expect(multiWarn.warnings[4].message).toBe('At a fixed budget, more tasks beat more attempts (recommended k=5).');
  });

  it('scales planned power down strictly with candidate arm count (1 -> 2 -> 3 candidates) via Holm step-1 multiplicity', () => {
    // 1 candidate is exact identity
    expect(adjustPlannedPowerForCandidates(0.84, 1)).toBe(0.84);
    const p2 = adjustPlannedPowerForCandidates(0.84, 2);
    const p3 = adjustPlannedPowerForCandidates(0.84, 3);
    expect(p2).not.toBeNull();
    expect(p3).not.toBeNull();
    expect(p2 as number).toBeLessThan(0.84);
    expect(p3 as number).toBeLessThan(p2 as number);
    expect(p3 as number).toBeGreaterThan(0.5);

    const s1 = buildE6BannerState({
      profile: makeProfile({ power: 0.84 }),
      taskCount: 20,
      attempts: 5,
      claim: 'better',
      candidateCount: 1,
    });
    const s2 = buildE6BannerState({
      profile: makeProfile({ power: 0.84 }),
      taskCount: 20,
      attempts: 5,
      claim: 'better',
      candidateCount: 2,
    });
    const s3 = buildE6BannerState({
      profile: makeProfile({ power: 0.84 }),
      taskCount: 20,
      attempts: 5,
      claim: 'better',
      candidateCount: 3,
    });
    expect(s1.plannedPower).toBe(0.84);
    expect(s1.totalArmCount).toBe(2);
    expect(s2.plannedPower).toBe(p2);
    expect(s2.basePlannedPower).toBe(0.84);
    expect(s2.candidateCount).toBe(2);
    expect(s2.totalArmCount).toBe(3);
    expect(s3.plannedPower).toBe(p3);
    expect(s3.candidateCount).toBe(3);
    expect(s3.totalArmCount).toBe(4);

    // Borderline 0.80 base power passes at 1 candidate, then drops below 0.80 and triggers under_powered at 2 candidates
    const border1 = buildE6BannerState({
      profile: makeProfile({ power: 0.8 }),
      taskCount: 20,
      attempts: 5,
      claim: 'better',
      candidateCount: 1,
    });
    const border2 = buildE6BannerState({
      profile: makeProfile({ power: 0.8 }),
      taskCount: 20,
      attempts: 5,
      claim: 'better',
      candidateCount: 2,
    });
    expect(border1.warnings.map((w) => w.id)).not.toContain('under_powered');
    expect(border2.warnings.map((w) => w.id)).toContain('under_powered');
  });
});
