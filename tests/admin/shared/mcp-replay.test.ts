import { describe, expect, it } from 'vitest';
import {
  MCP_REPLAY_CASSETTE_EXPIRED_BADGE,
  MCP_REPLAY_CASSETTE_EXPIRED_SUBTITLE,
  MCP_REPLAY_CASSETTE_EXPIRED_TITLE,
  MCP_REPLAY_DIVERGENCE_BADGE,
  MCP_REPLAY_DIVERGENCE_TITLE,
  MCP_REPLAY_ESCAPE_UNCHECKED_SUBTITLE,
  MCP_REPLAY_ESCAPE_UNCHECKED_TITLE,
  MCP_REPLAY_LIVE_ESCAPE_TITLE,
  UNREADABLE_MCP_REPLAY_TEXT,
  formatMcpReplayArmStat,
  formatMcpReplayCleanVerdict,
  formatMcpReplayCleanVerdictSentence,
  formatMcpReplayGap,
  formatMcpReplayPValue,
  formatMcpReplaySourceDescription,
  isMcpReplayIncomplete,
  parseMcpReplayLabel,
  resolveMcpReplayIncomplete,
  resolveMcpReplayMismatch,
  shouldSuppressReplayEffectFigure,
} from '@app/shared/mcp-replay';

describe('card.mcp_replay parser & formatters (design-E8 v3.9 §1b + 4c 10:13Z/10:37Z/10:39Z)', () => {
  it('returns null when absent, empty, or "none"', () => {
    expect(parseMcpReplayLabel(null)).toBeNull();
    expect(parseMcpReplayLabel(undefined)).toBeNull();
    expect(parseMcpReplayLabel('')).toBeNull();
    expect(parseMcpReplayLabel('   ')).toBeNull();
    expect(parseMcpReplayLabel('none')).toBeNull();
    expect(parseMcpReplayLabel('NONE')).toBeNull();
  });

  it('parses arm names with colons and commas from the right, derives rate strictly from counts (S4), and parses gap as a fraction (Decision #2)', () => {
    // S4: parenthesized (0.90) disagrees with 2/20 -> parser MUST derive 10.0% from 2/20, ignoring 0.90!
    // Decision #2: gap=0.12 -> "12 points" (never "0.1 pts")!
    const raw =
      'status=ok;rule=v1;source=gateway_span;arms=skill:notes@v2:1/20(0.05),mcp:a,b:2/20(0.90);gap=0.12;p=0.500;fail_with_miss=skill:notes@v2:0/1,mcp:a,b:1/2;fail_no_miss=skill:notes@v2:3/19,mcp:a,b:2/18;clean_tasks=17/20;clean_verdict=better;escape_rows=0';
    const parsed = parseMcpReplayLabel(raw);
    expect(parsed?.kind).toBe('parsed');
    if (!parsed || parsed.kind !== 'parsed') return;

    expect(parsed.status).toBe('ok');
    expect(parsed.rule).toBe('v1');
    expect(parsed.source).toBe('gateway_span');
    expect(formatMcpReplaySourceDescription(parsed.source)).toBe("recorded from the gateway's tool spans");
    expect(parsed.arms).toEqual([
      { arm: 'skill:notes@v2', misses: 1, total: 20, ratePct: 5 },
      { arm: 'mcp:a,b', misses: 2, total: 20, ratePct: 10 },
    ]);
    expect(parsed.gapFraction).toBe(0.12);
    expect(formatMcpReplayGap(parsed.gapFraction)).toBe('12 points');
    expect(formatMcpReplayGap(0.125)).toBe('12.5 points');
    expect(formatMcpReplayGap(0.01)).toBe('1 point');
    expect(formatMcpReplayArmStat(parsed.arms[0])).toBe('skill:notes@v2: 1/20 (5.0%)');
    expect(formatMcpReplayArmStat(parsed.arms[1])).toBe('mcp:a,b: 2/20 (10.0%)');
    expect(formatMcpReplayPValue(parsed.pValue)).toBe('0.500');
    expect(formatMcpReplayCleanVerdictSentence(parsed)).toBe(
      'On clean tasks (17 of 20 with zero unmatched calls in both setups), the paired check reads Better.'
    );
    expect(shouldSuppressReplayEffectFigure(raw)).toBe(false);
  });

  it('Decision #3: accepts valid short forms for cassette_expired and live_escape, and rejects missing required fields per status', () => {
    // Valid short form for cassette_expired: status, rule, source ONLY
    const shortExpired = 'status=cassette_expired;rule=v1;source=echo';
    const parsedExp = parseMcpReplayLabel(shortExpired);
    expect(parsedExp?.kind).toBe('parsed');
    if (parsedExp?.kind === 'parsed') {
      expect(parsedExp.status).toBe('cassette_expired');
      expect(parsedExp.source).toBe('echo');
      expect(parsedExp.arms).toEqual([]);
      expect(parsedExp.gapFraction).toBeNull();
      expect(formatMcpReplayCleanVerdictSentence(parsedExp)).toBeNull();
    }
    expect(resolveMcpReplayIncomplete(shortExpired, 'incomplete')).toMatchObject({
      status: 'cassette_expired',
      severity: 'caution',
      badgeTone: 'warn',
      badgeText: MCP_REPLAY_CASSETTE_EXPIRED_BADGE,
      calloutTitle: MCP_REPLAY_CASSETTE_EXPIRED_TITLE,
      subtitle: MCP_REPLAY_CASSETTE_EXPIRED_SUBTITLE,
    });
    expect(shouldSuppressReplayEffectFigure(shortExpired)).toBe(true);

    // Valid short form for live_escape: status, rule, source, escape_rows
    const shortEscape = 'status=live_escape;rule=v1;source=gateway_span;escape_rows=3';
    const parsedEsc = parseMcpReplayLabel(shortEscape);
    expect(parsedEsc?.kind).toBe('parsed');
    if (parsedEsc?.kind === 'parsed') {
      expect(parsedEsc.status).toBe('live_escape');
      expect(parsedEsc.escapeRows).toBe(3);
      expect(formatMcpReplayCleanVerdictSentence(parsedEsc)).toBeNull();
    }
    expect(resolveMcpReplayIncomplete(shortEscape, 'incomplete')).toMatchObject({
      status: 'live_escape',
      severity: 'risk',
      badgeTone: 'bad',
      badgeText: 'Live MCP escape (3 rows)',
      calloutTitle: MCP_REPLAY_LIVE_ESCAPE_TITLE,
      escapeRows: 3,
    });
    expect(shouldSuppressReplayEffectFigure(shortEscape)).toBe(true);

    // Missing required field per status -> unreadable!
    expect(parseMcpReplayLabel('status=live_escape;rule=v1;source=gateway_span')).toEqual({
      kind: 'unreadable',
      text: UNREADABLE_MCP_REPLAY_TEXT,
    });
    expect(parseMcpReplayLabel('status=cassette_expired;rule=v1')).toEqual({
      kind: 'unreadable',
      text: UNREADABLE_MCP_REPLAY_TEXT,
    });
    expect(parseMcpReplayLabel('status=ok;rule=v1;source=echo;arms=a1:1/10(0.1)')).toEqual({
      kind: 'unreadable',
      text: UNREADABLE_MCP_REPLAY_TEXT,
    });
    expect(parseMcpReplayLabel('status=divergent;rule=v1;source=echo;arms=a1:1/10(0.1)')).toEqual({
      kind: 'unreadable',
      text: UNREADABLE_MCP_REPLAY_TEXT,
    });
  });

  it('S1 + S2: hides clean_verdict on cassette_expired/divergent/live_escape, detects verdict mismatches, and prints unknown clean_verdict as "not shown"', () => {
    const expiredWithClean =
      'status=cassette_expired;rule=v1;source=mixed;arms=a1:0/10(0.0),a2:0/10(0.0);gap=0.0;p=1.0;fail_with_miss=na;fail_no_miss=na;clean_tasks=10/10;clean_verdict=better;escape_rows=0';
    const parsedExp = parseMcpReplayLabel(expiredWithClean);
    expect(parsedExp?.kind).toBe('parsed');
    if (parsedExp?.kind === 'parsed') {
      // S1: clean_verdict shown ONLY when status=ok
      expect(formatMcpReplayCleanVerdictSentence(parsedExp)).toBeNull();
    }

    const divergentRaw =
      'status=divergent;rule=v1;source=mixed;arms=a1:1/20(0.05),a2:7/20(0.35);gap=0.30;p=0.008;fail_with_miss=a1:0/1,a2:5/7;fail_no_miss=a1:2/19,a2:1/13;clean_tasks=12/20;clean_verdict=worse;escape_rows=0';
    expect(resolveMcpReplayIncomplete(divergentRaw, 'incomplete')).toMatchObject({
      status: 'divergent',
      severity: 'caution',
      badgeTone: 'warn',
      badgeText: MCP_REPLAY_DIVERGENCE_BADGE,
      calloutTitle: MCP_REPLAY_DIVERGENCE_TITLE,
    });
    expect(isMcpReplayIncomplete(divergentRaw, 'incomplete')).toBe(true);

    // S2: Better + divergent / cassette_expired / live_escape -> explicit mismatch warning
    expect(resolveMcpReplayMismatch(divergentRaw, 'better', 'Better')).toEqual({
      status: 'divergent',
      severity: 'caution',
      title: 'Replay and verdict disagree',
      message: "This label reports replay divergence, but the verdict reads Better. Don't act on the verdict.",
    });
    expect(resolveMcpReplayMismatch('status=cassette_expired;rule=v1;source=echo', 'better', 'Better')).toEqual({
      status: 'cassette_expired',
      severity: 'caution',
      title: 'Replay and verdict disagree',
      message: "This label reports an expired replay cassette, but the verdict reads Better. Don't act on the verdict.",
    });
    expect(
      resolveMcpReplayMismatch('status=live_escape;rule=v1;source=gateway_span;escape_rows=2', 'better', 'Better')
    ).toMatchObject({
      status: 'live_escape',
      severity: 'risk',
      message:
        "This label reports 2 live MCP_SERVICE gateway rows during replay, but the verdict reads Better. Don't act on the verdict.",
    });
    expect(resolveMcpReplayMismatch(divergentRaw, 'incomplete', 'Incomplete')).toBeNull();

    // Optional polish: unknown clean_verdict token renders as "not shown", never verbatim
    expect(formatMcpReplayCleanVerdict('weird_internal_token')).toBe('not shown');
  });

  it('never invents uncomputable rates (0/0) and rejects invalid/out-of-range gap or malformed labels', () => {
    const raw =
      'status=ok;rule=v1;source=echo;arms=a1:0/0(na),a2:3/20(na);gap=na;p=na;fail_with_miss=na;fail_no_miss=na;clean_tasks=na;clean_verdict=na;escape_rows=0';
    const parsed = parseMcpReplayLabel(raw);
    expect(parsed?.kind).toBe('parsed');
    if (!parsed || parsed.kind !== 'parsed') return;

    expect(parsed.arms[0].ratePct).toBeNull();
    expect(parsed.arms[1].ratePct).toBe(15); // S4: derived from 3/20 even when parenthesized text is na
    expect(formatMcpReplayArmStat(parsed.arms[0])).toBe('a1: 0/0 (rate not computed)');
    expect(formatMcpReplayArmStat(parsed.arms[1])).toBe('a2: 3/20 (15.0%)');
    expect(formatMcpReplayGap(parsed.gapFraction)).toBe('—');
    expect(formatMcpReplayPValue(parsed.pValue)).toBe('—');

    for (const bad of [
      'not-a-kv-label',
      'status=bogus;rule=v1;source=echo',
      'status=cassette_expired;rule=v1;source=unknown',
      'status=ok;rule=v1;source=echo;arms=a1:1/10(0.1);gap=12.0;p=0.5;fail_with_miss=na;fail_no_miss=na;clean_tasks=na;clean_verdict=na;escape_rows=0',
      // 4c 11:04Z #3: `gap` is the absolute difference (the producer emits `abs()` and never emits a negative gap);
      // reject any negative `gap` as unreadable.
      'status=ok;rule=v1;source=echo;arms=a1:1/10(0.1);gap=-0.05;p=0.5;fail_with_miss=na;fail_no_miss=na;clean_tasks=na;clean_verdict=na;escape_rows=0',
      'status=live_escape;rule=v1;source=echo;escape_rows=-1',
    ]) {
      expect(parseMcpReplayLabel(bad)).toEqual({ kind: 'unreadable', text: UNREADABLE_MCP_REPLAY_TEXT });
    }
  });

  it('4c 11:04Z #2: resolves specific Incomplete callouts from card.incomplete_kinds when card.mcp_replay label is absent', () => {
    expect(resolveMcpReplayIncomplete(null, 'incomplete', 'mcp_replay_divergent')).toMatchObject({
      status: 'divergent',
      severity: 'caution',
      calloutTitle: MCP_REPLAY_DIVERGENCE_TITLE,
    });
    expect(resolveMcpReplayIncomplete(null, 'incomplete', 'mcp_live_escape')).toMatchObject({
      status: 'live_escape',
      severity: 'risk',
      calloutTitle: MCP_REPLAY_LIVE_ESCAPE_TITLE,
      badgeText: 'Live MCP escape',
    });
    expect(resolveMcpReplayIncomplete(null, 'incomplete', 'mcp_cassette_expired')).toMatchObject({
      status: 'cassette_expired',
      severity: 'caution',
      calloutTitle: MCP_REPLAY_CASSETTE_EXPIRED_TITLE,
      subtitle: MCP_REPLAY_CASSETTE_EXPIRED_SUBTITLE,
    });
    expect(resolveMcpReplayIncomplete(null, 'incomplete', 'mcp_escape_unchecked')).toMatchObject({
      status: 'escape_unchecked',
      severity: 'caution',
      calloutTitle: MCP_REPLAY_ESCAPE_UNCHECKED_TITLE,
      subtitle: MCP_REPLAY_ESCAPE_UNCHECKED_SUBTITLE,
    });
    expect(shouldSuppressReplayEffectFigure(null, 'mcp_escape_unchecked')).toBe(true);
    // Non-MCP Incomplete kind without a label stays null
    expect(resolveMcpReplayIncomplete(null, 'incomplete', 'trial_gap')).toBeNull();
  });

  it('11:19Z: accepts escape_rows=na on status=ok and status=divergent (never 0), while live_escape still requires a number', () => {
    const okUnchecked =
      'status=ok;rule=v1;source=gateway_span;arms=a1:1/20(0.05),a2:1/20(0.05);gap=0.0;p=1.0;fail_with_miss=na;fail_no_miss=na;clean_tasks=18/20;clean_verdict=better;escape_rows=na';
    const parsedOk = parseMcpReplayLabel(okUnchecked);
    expect(parsedOk?.kind).toBe('parsed');
    if (parsedOk?.kind === 'parsed') {
      expect(parsedOk.status).toBe('ok');
      expect(parsedOk.escapeRows).toBeNull();
      expect(parsedOk.escapeRowsUnchecked).toBe(true);
      expect(formatMcpReplayCleanVerdictSentence(parsedOk)).toBeNull();
    }
    expect(resolveMcpReplayIncomplete(okUnchecked, 'incomplete', 'mcp_escape_unchecked')).toMatchObject({
      status: 'escape_unchecked',
      calloutTitle: MCP_REPLAY_ESCAPE_UNCHECKED_TITLE,
    });
    expect(shouldSuppressReplayEffectFigure(okUnchecked, 'mcp_escape_unchecked')).toBe(true);
    expect(shouldSuppressReplayEffectFigure(okUnchecked)).toBe(true);
    expect(resolveMcpReplayMismatch(okUnchecked, 'better', 'Better')).toMatchObject({
      status: 'escape_unchecked',
      severity: 'caution',
    });

    const divUnchecked =
      'status=divergent;rule=v1;source=echo;arms=a1:1/20(0.05),a2:7/20(0.35);gap=0.30;p=0.008;fail_with_miss=na;fail_no_miss=na;clean_tasks=12/20;clean_verdict=worse;escape_rows=na';
    const parsedDiv = parseMcpReplayLabel(divUnchecked);
    expect(parsedDiv?.kind).toBe('parsed');
    if (parsedDiv?.kind === 'parsed') {
      expect(parsedDiv.status).toBe('divergent');
      expect(parsedDiv.escapeRows).toBeNull();
      expect(parsedDiv.escapeRowsUnchecked).toBe(true);
    }

    // live_escape MUST carry a numeric escape_rows (na is unreadable)
    expect(parseMcpReplayLabel('status=live_escape;rule=v1;source=echo;escape_rows=na')).toEqual({
      kind: 'unreadable',
      text: UNREADABLE_MCP_REPLAY_TEXT,
    });
  });
});
