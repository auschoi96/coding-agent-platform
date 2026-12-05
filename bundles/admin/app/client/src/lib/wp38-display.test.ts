import { describe, expect, it } from 'vitest';
import {
  AWAITING_INTEGRITY_REVIEW_BADGE,
  EXPIRED_INTEGRITY_REVIEW_BADGE,
  EXPIRED_INTEGRITY_REVIEW_SUBTITLE,
  parseIncompleteKinds,
  parseReviewProvenance,
  resolveIntegrityReviewIncomplete,
} from './wp38-display';

describe('wp38-display (WP3.8-lite live display helpers)', () => {
  it('§1.1: distinguishes expired_integrity_review from awaiting_integrity_review on Incomplete runs with amber tone', () => {
    expect(parseIncompleteKinds('expired_integrity_review, trial_gap')).toEqual([
      'expired_integrity_review',
      'trial_gap',
    ]);

    const expired = resolveIntegrityReviewIncomplete('expired_integrity_review', 'incomplete');
    expect(expired).toEqual({
      kind: 'expired_integrity_review',
      badgeText: EXPIRED_INTEGRITY_REVIEW_BADGE,
      subtitle: EXPIRED_INTEGRITY_REVIEW_SUBTITLE,
      tone: 'warn',
    });
    expect(expired?.badgeText).toBe('Integrity review expired (>7d)');
    expect(expired?.subtitle).toBe(
      'Unreviewed integrity flag(s) passed the 7-day window. The run stays Incomplete (blocking baseline promotion and Change Approve) until a reviewer marks each item in Integrity Review and repairs the gate task.'
    );

    const awaiting = resolveIntegrityReviewIncomplete('awaiting_integrity_review', 'incomplete');
    expect(awaiting).toEqual({
      kind: 'awaiting_integrity_review',
      badgeText: AWAITING_INTEGRITY_REVIEW_BADGE,
      subtitle: null,
      tone: 'warn',
    });
    expect(awaiting?.badgeText).toBe('Awaiting integrity review');

    expect(resolveIntegrityReviewIncomplete('expired_integrity_review', 'safe')).toBeNull();
    expect(resolveIntegrityReviewIncomplete('trial_gap', 'incomplete')).toBeNull();
    expect(resolveIntegrityReviewIncomplete(null, 'incomplete')).toBeNull();
  });

  it('§1.2: parses card.review_provenance, hides on "none", and never collapses rule or expired into human', () => {
    expect(parseReviewProvenance('none')).toBeNull();
    expect(parseReviewProvenance(' NONE ')).toBeNull();
    expect(parseReviewProvenance('')).toBeNull();
    expect(parseReviewProvenance(null)).toBeNull();
    expect(parseReviewProvenance('human=2,rule=1')).toBeNull();

    expect(parseReviewProvenance('human=3,rule=2,expired=1,pending=4')).toEqual({
      human: 3,
      rule: 2,
      expired: 1,
      pending: 4,
    });
  });
});
