import { describe, expect, it } from 'vitest';
import {
  MIN_INFORMATIVE_TASKS_FOR_SAFE_VALUE_CLAIM,
  SAMPLED_TASKS_INTERVAL_SCOPE_NOTE,
  evaluateSafeValueClaimEligibility,
  evaluateSuiteClaimEligibility,
  getClaimRefusalReason,
  parseInformativeTasksLabel,
} from '@app/shared/claim-eligibility';

describe('shared/claim-eligibility (E6/E8 Spec §4 & E1.7/F4.3)', () => {
  it('parses valid card.informative_tasks labels and fails closed on missing or malformed values', () => {
    expect(parseInformativeTasksLabel('0 of 10')).toEqual({ informative: 0, total: 10 });
    expect(parseInformativeTasksLabel('5 of 20')).toEqual({ informative: 5, total: 20 });
    expect(parseInformativeTasksLabel(' 12 of 32 ')).toEqual({ informative: 12, total: 32 });
    expect(parseInformativeTasksLabel('10 of 10')).toEqual({ informative: 10, total: 10 });

    for (const bad of [
      null,
      undefined,
      '',
      '   ',
      '5',
      '5/10',
      '11 of 10',
      '0 of 0',
      '-1 of 10',
      'five of ten',
      '5 of 10 extra',
      'extra 5 of 10',
    ]) {
      expect(parseInformativeTasksLabel(bad)).toBeNull();
    }
  });

  it('F4.3 hard gate: blocks Safe value claims below 5 informative tasks or when unrecorded, allows >= 5, and leaves Better unaffected', () => {
    expect(MIN_INFORMATIVE_TASKS_FOR_SAFE_VALUE_CLAIM).toBe(5);
    expect(SAMPLED_TASKS_INTERVAL_SCOPE_NOTE).toContain('sampled tasks');

    // Boundary 0..4 informative tasks: Safe NEVER supports a value claim.
    for (const count of [0, 1, 2, 3, 4]) {
      const res = evaluateSafeValueClaimEligibility({
        rung: 'safe',
        claim: 'safe',
        cardInformativeTasks: `${count} of 20`,
      });
      expect(res.allowed).toBe(false);
      expect(res.informativeTasks).toBe(count);
      expect(res.totalTasks).toBe(20);
      expect(res.reason).toContain('fewer than 5 informative tasks never supports a value claim');
    }

    // Missing or malformed informative-task count (including trailing/leading text, K6) fails closed for Safe.
    for (const missing of [null, undefined, '', 'unknown', '25 of 20', '5 of 10 extra', 'extra 5 of 10']) {
      const res = evaluateSafeValueClaimEligibility({
        rung: 'safe',
        claim: 'safe',
        cardInformativeTasks: missing,
      });
      expect(res.allowed).toBe(false);
      expect(res.informativeTasks).toBeNull();
      expect(res.reason).toContain('no informative-task count recorded');
    }

    // Boundary 5 informative tasks: Safe is allowed.
    const atFive = evaluateSafeValueClaimEligibility({
      rung: 'safe',
      claim: 'safe',
      cardInformativeTasks: '5 of 20',
    });
    expect(atFive).toEqual({ allowed: true, informativeTasks: 5, totalTasks: 20, reason: null });

    // Better verdict is unaffected even if informative count is < 5 or unrecorded.
    expect(
      evaluateSafeValueClaimEligibility({
        rung: 'better',
        claim: 'better',
        cardInformativeTasks: '4 of 20',
      }).allowed
    ).toBe(true);
    expect(
      evaluateSafeValueClaimEligibility({
        rung: 'better',
        claim: 'safe',
        cardInformativeTasks: null,
      }).allowed
    ).toBe(true);
  });

  it('preserves Spec §4 margin and margin_rationale eligibility rules', () => {
    expect(evaluateSuiteClaimEligibility({ margin: null, margin_rationale: 'x' }).disableClaim).toBe(true);
    expect(getClaimRefusalReason({ margin: 0.1, margin_rationale: '   ' }, 'safe')).toBe('missing_margin_rationale');
    expect(getClaimRefusalReason({ margin: 0.1, margin_rationale: '   ' }, 'better')).toBeNull();
    expect(getClaimRefusalReason({ margin: 0.1, margin_rationale: 'Business floor' }, 'safe')).toBeNull();
  });
});
