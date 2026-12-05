import { describe, expect, it } from 'vitest';
import {
  AWAITING_INTEGRITY_REVIEW_BADGE,
  DIAGNOSTIC_ONLY_EXPIRED_BADGE,
  EXPIRED_INTEGRITY_REVIEW_BADGE,
  EXPIRED_INTEGRITY_REVIEW_SUBTITLE,
  EXPIRED_SESSION_VALUE_LABEL,
  PROVISIONAL_RULE_TAG_CAVEAT,
  ROLLOUT_INCONCLUSIVE_MISSINGNESS_BADGE,
  ROLLOUT_PENDING_BADGE,
  ROLLOUT_PENDING_SUBTITLE,
  formatRolloutMissingness,
  formatSampleManifestAudit,
  formatSessionReviewAuditRows,
  parseIncompleteKinds,
  parseReviewProvenance,
  resolveIntegrityReviewIncomplete,
} from './wp38-display';

describe('wp38-display (WP3.8-lite client display spec)', () => {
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

    // Non-incomplete rungs never show integrity-review Incomplete badges.
    expect(resolveIntegrityReviewIncomplete('expired_integrity_review', 'safe')).toBeNull();
    expect(resolveIntegrityReviewIncomplete('trial_gap', 'incomplete')).toBeNull();
    expect(resolveIntegrityReviewIncomplete(null, 'incomplete')).toBeNull();
  });

  it('§1.2: parses card.review_provenance, hides on "none", and never collapses rule or expired into human', () => {
    expect(parseReviewProvenance('none')).toBeNull();
    expect(parseReviewProvenance(' NONE ')).toBeNull();
    expect(parseReviewProvenance('')).toBeNull();
    expect(parseReviewProvenance(null)).toBeNull();
    expect(parseReviewProvenance('human=2,rule=1')).toBeNull(); // malformed missing fields

    const parsed = parseReviewProvenance('human=3,rule=2,expired=1,pending=4');
    expect(parsed).toEqual({
      human: 3,
      rule: 2,
      expired: 1,
      pending: 4,
      text: 'Review answers: 3 human · 2 rule · 1 expired · 4 pending',
    });
  });

  it('§3.1: formats sample_manifest summary, sorted rule breakdown, <=5% warning, and >5% diagnostic_only suppression', () => {
    const clean = formatSampleManifestAudit({
      sampled: 20,
      answered_by_counts: { human: 16, rule: 4, unreviewed_expired: 0 },
      rule_no_breakdown: {
        'rule:truncated_transcript': 1,
        'rule:empty_prompt': 1,
        'rule:touched_credentials': 1,
        'rule:mcp_live_service': 1,
      },
      expired_rate: 0,
    });
    expect(clean.summaryLine).toBe('Sample labels: 16 human · 4 objective rule (no) · 0 expired unreviewed (0.0%)');
    expect(clean.ruleRows.map((r) => [r.ruleId, r.label, r.count])).toEqual([
      ['rule:empty_prompt', 'Empty user prompt (excluded)', 1],
      ['rule:mcp_live_service', 'Live MCP service call (excluded)', 1],
      ['rule:touched_credentials', 'Touched credentials / sensitive path (excluded)', 1],
      ['rule:truncated_transcript', 'Truncated transcript (excluded)', 1],
    ]);
    expect(clean.warningCallout).toBeNull();
    expect(clean.diagnosticOnly).toBe(false);
    expect(clean.suppressValueClaim).toBe(false);

    // 0 < expired_rate <= 0.05 -> amber callout verbatim, not diagnostic_only
    const warned = formatSampleManifestAudit({
      sampled: 20,
      answered_by_counts: { human: 19, rule: 0, unreviewed_expired: 1 },
      expired_rate: 0.05,
    });
    expect(warned.summaryLine).toBe('Sample labels: 19 human · 0 objective rule (no) · 1 expired unreviewed (5.0%)');
    expect(warned.warningCallout).toBe(
      '1 of 20 sampled sessions (5.0%) expired unreviewed (excluded, never defaulted to no)'
    );
    expect(warned.diagnosticOnly).toBe(false);
    expect(warned.suppressValueClaim).toBe(false);

    // expired_rate > 0.05 -> blocking badge + suppress Value claim
    const diag = formatSampleManifestAudit({
      sampled: 20,
      answered_by_counts: { human: 18, rule: 0, unreviewed_expired: 2 },
      expired_rate: 0.1,
      diagnostic_only: true,
    });
    expect(diag.diagnosticOnly).toBe(true);
    expect(diag.diagnosticOnlyBadge).toBe(DIAGNOSTIC_ONLY_EXPIRED_BADGE);
    expect(diag.diagnosticOnlyBadge).toBe('Diagnostic only (>5% expired unreviewed)');
    expect(diag.suppressValueClaim).toBe(true);
  });

  it('§3.2: formats session review audit rows with provisional rule caveat and Unreviewed (expired >7d) label', () => {
    const rows = formatSessionReviewAuditRows({
      expiry_days: 7,
      totals_by_answered_by: { human: 10, rule: 4, expiry_default: 3, pending: 2 },
      by_question: {
        session_outcome: {
          total: 10,
          by_answered_by: { human: 6, rule: 0, expiry_default: 2, pending: 2 },
        },
        session_issue: {
          total: 9,
          by_answered_by: { human: 4, rule: 4, expiry_default: 1, pending: 0 },
          rule_unconfirmed: 3,
        },
        offline_testable: {
          total: 5,
          by_answered_by: { human: 3, rule: 2, expiry_default: 0, pending: 0 },
        },
      },
    });
    expect(rows).toEqual([
      {
        questionKey: 'session_outcome',
        questionLabel: 'session_outcome',
        human: 6,
        objectiveRule: 0,
        expiredUnreviewed: 2,
        pending: 2,
        provisionalRuleCaveat: null,
        expiredDisplayLabel: EXPIRED_SESSION_VALUE_LABEL,
      },
      {
        questionKey: 'session_issue',
        questionLabel: 'session_issue',
        human: 4,
        objectiveRule: 4,
        expiredUnreviewed: 1,
        pending: 0,
        provisionalRuleCaveat: PROVISIONAL_RULE_TAG_CAVEAT,
        expiredDisplayLabel: EXPIRED_SESSION_VALUE_LABEL,
      },
      {
        questionKey: 'offline_testable',
        questionLabel: 'offline_testable',
        human: 3,
        objectiveRule: 2,
        expiredUnreviewed: 0,
        pending: 0,
        provisionalRuleCaveat: null,
        expiredDisplayLabel: null,
      },
    ]);
  });

  it('§4: formats rollout missingness arms, pending_review, inconclusive_missingness, and Manski bounds', () => {
    const pending = formatRolloutMissingness({
      status: 'pending_review',
      can_confirm: false,
      reasons: ['pending review items remain (current=2, candidate=1); wait until reviewed or expired'],
      max_arm_missing_rate: 0.1,
      observed_delta: 0.05,
      manski_bounds: [-0.04, 0.14],
      arms: {
        current: { sampled: 20, reviewed: 18, done: 12, pending: 2, unreviewed_expired: 0, missing_rate: 0.1 },
        candidate: { sampled: 20, reviewed: 19, done: 14, pending: 1, unreviewed_expired: 0, missing_rate: 0.05 },
      },
    });
    expect(pending.badgeText).toBe(ROLLOUT_PENDING_BADGE);
    expect(pending.badgeTone).toBe('neutral');
    expect(pending.subtitle).toBe(ROLLOUT_PENDING_SUBTITLE);
    expect(pending.currentArmLine).toBe('Current arm: 18/20 reviewed (10.0% missing; 0 expired)');
    expect(pending.candidateArmLine).toBe('Candidate arm: 19/20 reviewed (5.0% missing; 0 expired)');
    expect(pending.manskiBoundsText).toBeNull();

    const inconclusive = formatRolloutMissingness({
      status: 'inconclusive_missingness',
      can_confirm: false,
      reasons: ['arm missingness exceeds 10% cap (current 17/20 reviewed [15.0% missing], candidate 19/20 reviewed [5.0% missing])'],
      max_arm_missing_rate: 0.15,
      observed_delta: 0.1,
      manski_bounds: [-0.05, 0.25],
      arms: {
        current: { sampled: 20, reviewed: 17, done: 10, pending: 0, unreviewed_expired: 3, missing_rate: 0.15 },
        candidate: { sampled: 20, reviewed: 19, done: 13, pending: 0, unreviewed_expired: 1, missing_rate: 0.05 },
      },
    });
    expect(inconclusive.badgeText).toBe(ROLLOUT_INCONCLUSIVE_MISSINGNESS_BADGE);
    expect(inconclusive.badgeTone).toBe('warn');
    expect(inconclusive.canConfirm).toBe(false);
    expect(inconclusive.reasons).toEqual([
      'arm missingness exceeds 10% cap (current 17/20 reviewed [15.0% missing], candidate 19/20 reviewed [5.0% missing])',
    ]);

    const eligible = formatRolloutMissingness({
      status: 'eligible_for_confirmation',
      can_confirm: true,
      reasons: [],
      max_arm_missing_rate: 0.05,
      observed_delta: 0.12,
      manski_bounds: [-0.02, 0.18],
      arms: {
        current: { sampled: 20, reviewed: 19, done: 11, pending: 0, unreviewed_expired: 1, missing_rate: 0.05 },
        candidate: { sampled: 20, reviewed: 20, done: 14, pending: 0, unreviewed_expired: 0, missing_rate: 0 },
      },
    });
    expect(eligible.canConfirm).toBe(true);
    expect(eligible.manskiBoundsText).toBe('Manski worst-case bounds: [-2.0, +18.0] points');

    // When max_arm_missing_rate === 0, Manski bounds collapse to observed delta and are omitted per spec §4.
    const zeroMissing = formatRolloutMissingness({
      ...eligible,
      status: 'eligible_for_confirmation',
      can_confirm: true,
      reasons: [],
      max_arm_missing_rate: 0,
      observed_delta: 0.12,
      manski_bounds: [0.12, 0.12],
      arms: {
        current: { sampled: 20, reviewed: 20, done: 12, pending: 0, unreviewed_expired: 0, missing_rate: 0 },
        candidate: { sampled: 20, reviewed: 20, done: 14, pending: 0, unreviewed_expired: 0, missing_rate: 0 },
      },
    });
    expect(zeroMissing.manskiBoundsText).toBeNull();
  });
});
