import { describe, expect, it } from 'vitest';
import { formatFallbackCardNotice, hasFallbackPrimaryFlipKind, parseFallbackCard } from '@app/shared/fallback-card';

describe('card.fallback parser and formatter (design-E8 v3.10)', () => {
  it('returns null on empty/absent/invalid labels', () => {
    expect(parseFallbackCard(null)).toBeNull();
    expect(parseFallbackCard(undefined)).toBeNull();
    expect(parseFallbackCard('')).toBeNull();
    expect(parseFallbackCard('status=bogus;cand=1/20;base=0/20')).toBeNull();
    expect(formatFallbackCardNotice(null, null)).toBeNull();
  });

  it('flags any baseline fallback > 0 plainly even within the 80% floor', () => {
    const raw = 'status=warn;cand=0/50;base=1/50;configured=claude-sonnet-5-5;observed=claude-sonnet-5-5';
    const parsed = parseFallbackCard(raw);
    expect(parsed).toEqual({
      status: 'warn',
      candFallback: 0,
      candTotal: 50,
      baseFallback: 1,
      baseTotal: 50,
      configured: 'claude-sonnet-5-5',
      observed: 'claude-sonnet-5-5',
      configuredFallbacks: null,
      routingUnchecked: false,
    });
    const notice = formatFallbackCardNotice(raw, null);
    expect(notice).not.toBeNull();
    expect(notice?.tone).toBe('warn');
    expect(notice?.badge).toBe('Baseline fallback');
    expect(notice?.summary).toContain('1 of 50 baseline trials');
  });

  it('Q-H2 option (i): renders Routing not checked when launch routing lookup failed', () => {
    const raw = 'status=unchecked;cand=0/50;base=0/50;configured=unknown;observed=claude-sonnet-5-5;routing=unchecked';
    const parsed = parseFallbackCard(raw);
    expect(parsed?.status).toBe('unchecked');
    expect(parsed?.routingUnchecked).toBe(true);
    const notice = formatFallbackCardNotice(raw, null);
    expect(notice?.tone).toBe('warn');
    expect(notice?.badge).toBe('Routing not checked');
    expect(notice?.summary).toContain('not checked at launch');

    // A5/A6 guard: routing=unchecked on a non-unchecked status (warn/floor/flip) sets routingUnchecked
    // and appends the explicit " (Routing not checked at launch.)" suffix.
    const warnUnchecked =
      'status=warn;cand=0/50;base=1/50;configured=unknown;observed=claude-sonnet-5-5;routing=unchecked';
    const parsedWarn = parseFallbackCard(warnUnchecked);
    expect(parsedWarn?.status).toBe('warn');
    expect(parsedWarn?.routingUnchecked).toBe(true);
    const noticeWarn = formatFallbackCardNotice(warnUnchecked, null);
    expect(noticeWarn?.summary).toContain('1 of 50 baseline trials');
    expect(noticeWarn?.summary.endsWith(' (Routing not checked at launch.)')).toBe(true);
  });

  it('flags candidate and floor breaches and primary flips with configured/observed models', () => {
    const floor = formatFallbackCardNotice(
      'status=floor;cand=0/50;base=11/50;configured=claude-sonnet-5-5;observed=claude-sonnet-5-5',
      'trial_gap'
    );
    expect(floor?.status).toBe('floor');
    expect(floor?.badge).toBe('Fallback > 20%');
    expect(floor?.summary).toContain('11 of 50 baseline trials');

    const flip = formatFallbackCardNotice(
      'status=flip;cand=40/50;base=0/50;configured=claude-haiku-5-5;observed=claude-sonnet-5;configured_fallbacks=claude-sonnet-5',
      'fallback_primary_flip'
    );
    expect(flip?.status).toBe('flip');
    expect(flip?.tone).toBe('bad');
    expect(flip?.summary).toContain('claude-haiku-5-5');
    expect(flip?.summary).toContain('claude-sonnet-5');
    expect(flip?.summary).toContain('40 of 50 trials');
  });

  it('handles kind-only fallback_primary_flip when card.fallback label is absent', () => {
    expect(hasFallbackPrimaryFlipKind('expired_integrity_review,fallback_primary_flip')).toBe(true);
    const notice = formatFallbackCardNotice(null, 'fallback_primary_flip');
    expect(notice?.status).toBe('flip');
    expect(notice?.tone).toBe('bad');
    expect(notice?.summary).toContain('blocks approval');
  });
});
