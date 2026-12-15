import { describe, expect, it } from 'vitest';
import {
  formatCardTestedReadable,
  formatInvalidAttemptsNotice,
  parseInvalidAttemptsFromCardTested,
} from '@app/shared/invalid-attempts';

describe('card.tested H3 invalid-attempts parser and formatter', () => {
  it('returns null for clean historical card.tested strings', () => {
    expect(parseInvalidAttemptsFromCardTested('50 of 50 planned trials valid')).toBeNull();
    expect(parseInvalidAttemptsFromCardTested(null)).toBeNull();
    expect(formatInvalidAttemptsNotice('12 of 12 planned trials valid')).toBeNull();
  });

  it('parses flagged per-setup invalid counts, gap, worst-case bounds, and verifier timeouts', () => {
    const raw =
      '47 of 50 planned trials valid; invalid: cand=3/50 (6.0%), base=0/50 (0.0%), gap=6.0pp, bounds=[-4.0pp,+8.0pp], status=flag; verifier_timeouts=2';
    const parsed = parseInvalidAttemptsFromCardTested(raw);
    expect(parsed).toEqual({
      candInvalid: 3,
      candTotal: 50,
      candPct: 6.0,
      baseInvalid: 0,
      baseTotal: 50,
      basePct: 0.0,
      gapPp: 6.0,
      boundsLoPp: -4.0,
      boundsHiPp: 8.0,
      status: 'flag',
      verifierTimeouts: 2,
    });
    const notice = formatInvalidAttemptsNotice(raw);
    expect(notice).not.toBeNull();
    expect(notice?.flagged).toBe(true);
    expect(notice?.tone).toBe('warn');
    expect(notice?.badge).toBe('Invalid attempts flagged');
    expect(notice?.summary).toContain('candidate 3/50 (6.0%)');
    expect(notice?.summary).toContain('baseline 0/50 (0.0%)');
    expect(notice?.summary).toContain('worst-case bounds [-4.0 pp, +8.0 pp]');
    expect(notice?.summary).toContain('2 verifier timeouts counted as failed');
  });

  it('handles verifier-timeouts-only tail without invalid exclusions', () => {
    const notice = formatInvalidAttemptsNotice('50 of 50 planned trials valid; verifier_timeouts=1');
    expect(notice).not.toBeNull();
    expect(notice?.flagged).toBe(false);
    expect(notice?.badge).toBe('1 verifier timeout');
    expect(notice?.summary).toContain('1 verifier timeout counted as failed');
  });

  it('S2: renders card.tested readably without raw machine tokens', () => {
    expect(formatCardTestedReadable('50 of 50 planned trials valid')).toBe('50 of 50 planned trials valid');
    expect(formatCardTestedReadable(null)).toBeNull();
    const readable = formatCardTestedReadable(
      '47 of 50 planned trials valid; invalid: cand=3/50 (6.0%), base=0/50 (0.0%), gap=6.0pp, bounds=[-4.0pp,+8.0pp], status=flag; verifier_timeouts=1'
    );
    expect(readable).toBe(
      '47 of 50 planned trials valid (3/50 candidate invalid (6.0%), 0/50 baseline invalid (0.0%); 1 verifier timeout counted as failed)'
    );
    expect(readable).not.toContain('cand=');
    expect(readable).not.toContain('status=flag');
    expect(readable).not.toContain('verifier_timeouts=');
  });
});
