import { describe, expect, it } from 'vitest';
import {
  MCP_REPLAY_DIVERGENCE_BADGE,
  MCP_REPLAY_DIVERGENCE_TITLE,
  MCP_REPLAY_LIVE_ESCAPE_TITLE,
  UNREADABLE_MCP_REPLAY_TEXT,
  formatMcpReplayArmStat,
  formatMcpReplayCleanVerdict,
  formatMcpReplayCleanVerdictSentence,
  formatMcpReplayGap,
  formatMcpReplayPValue,
  isMcpReplayIncomplete,
  parseMcpReplayLabel,
  resolveMcpReplayIncomplete,
} from './mcp-replay';

describe('card.mcp_replay parser & formatters (design-E8 v3.9 §1b + 4c 10:13Z)', () => {
  it('returns null when absent, empty, or "none"', () => {
    expect(parseMcpReplayLabel(null)).toBeNull();
    expect(parseMcpReplayLabel(undefined)).toBeNull();
    expect(parseMcpReplayLabel('')).toBeNull();
    expect(parseMcpReplayLabel('   ')).toBeNull();
    expect(parseMcpReplayLabel('none')).toBeNull();
    expect(parseMcpReplayLabel('NONE')).toBeNull();
  });

  it('parses arm names containing colons and commas from the right (4c rule #1: skill:notes@v2)', () => {
    const raw =
      'status=ok;rule=v1;source=gateway_span;arms=skill:notes@v2:1/20(0.05),mcp:a,b:2/20(0.10);gap=5.0;p=0.500;fail_with_miss=skill:notes@v2:0/1,mcp:a,b:1/2;fail_no_miss=skill:notes@v2:3/19,mcp:a,b:2/18;clean_tasks=17/20;clean_verdict=better;escape_rows=0';
    const parsed = parseMcpReplayLabel(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.kind).toBe('parsed');
    if (!parsed || parsed.kind !== 'parsed') return;

    expect(parsed.status).toBe('ok');
    expect(parsed.rule).toBe('v1');
    expect(parsed.source).toBe('gateway_span');
    expect(parsed.arms).toEqual([
      { arm: 'skill:notes@v2', misses: 1, total: 20, ratePct: 5 },
      { arm: 'mcp:a,b', misses: 2, total: 20, ratePct: 10 },
    ]);
    expect(parsed.failWithMiss).toEqual([
      { arm: 'skill:notes@v2', failed: 0, total: 1 },
      { arm: 'mcp:a,b', failed: 1, total: 2 },
    ]);
    expect(parsed.failNoMiss).toEqual([
      { arm: 'skill:notes@v2', failed: 3, total: 19 },
      { arm: 'mcp:a,b', failed: 2, total: 18 },
    ]);
    expect(parsed.gapPts).toBe(5);
    expect(parsed.pValue).toBe(0.5);
    expect(parsed.cleanTasks).toEqual({ clean: 17, total: 20 });
    expect(parsed.cleanVerdict).toBe('better');
    expect(parsed.escapeRows).toBe(0);

    expect(formatMcpReplayArmStat(parsed.arms[0])).toBe('skill:notes@v2: 1/20 (5.0%)');
    expect(formatMcpReplayGap(parsed.gapPts)).toBe('5.0 pts');
    expect(formatMcpReplayPValue(parsed.pValue)).toBe('0.500');
    expect(formatMcpReplayCleanVerdictSentence(parsed)).toBe(
      'On clean tasks (17 of 20 with zero unmatched calls in both setups), the paired check reads Better.'
    );
  });

  it('supports all three source values (gateway_span, echo, mixed) and cassette_expired status', () => {
    for (const source of ['gateway_span', 'echo', 'mixed'] as const) {
      const parsed = parseMcpReplayLabel(
        `status=cassette_expired;rule=v1;source=${source};arms=a1:0/10(0.0),a2:0/10(0.0);gap=0.0;p=1.0;fail_with_miss=na;fail_no_miss=na;clean_tasks=10/10;clean_verdict=na;escape_rows=0`
      );
      expect(parsed?.kind).toBe('parsed');
      if (parsed?.kind === 'parsed') {
        expect(parsed.source).toBe(source);
        expect(parsed.status).toBe('cassette_expired');
        expect(formatMcpReplayCleanVerdictSentence(parsed)).toBeNull();
      }
    }
  });

  it('never invents a rate when denominator is 0 or rate/gap/p are na', () => {
    const raw =
      'status=ok;rule=v1;source=echo;arms=a1:0/0(na),a2:3/20(na);gap=na;p=na;fail_with_miss=na;fail_no_miss=na;clean_tasks=na;clean_verdict=na;escape_rows=0';
    const parsed = parseMcpReplayLabel(raw);
    expect(parsed?.kind).toBe('parsed');
    if (!parsed || parsed.kind !== 'parsed') return;

    expect(parsed.arms[0].ratePct).toBeNull();
    expect(parsed.arms[1].ratePct).toBeNull();
    expect(formatMcpReplayArmStat(parsed.arms[0])).toBe('a1: 0/0 (rate not computed)');
    expect(formatMcpReplayArmStat(parsed.arms[1])).toBe('a2: 3/20 (rate not computed)');
    expect(formatMcpReplayGap(parsed.gapPts)).toBe('—');
    expect(formatMcpReplayPValue(parsed.pValue)).toBe('—');
    expect(formatMcpReplayCleanVerdict(parsed.cleanVerdict)).toBe('—');
  });

  it('resolves divergent as caution Incomplete and live_escape as risk trust failure with escape_rows (never softer than divergent), and hides clean_verdict on both', () => {
    const divergentRaw =
      'status=divergent;rule=v1;source=mixed;arms=a1:1/20(5.0%),a2:7/20(35.0%);gap=30.0;p=0.008;fail_with_miss=a1:0/1,a2:5/7;fail_no_miss=a1:2/19,a2:1/13;clean_tasks=12/20;clean_verdict=worse;escape_rows=0';
    const divParsed = parseMcpReplayLabel(divergentRaw);
    expect(divParsed?.kind).toBe('parsed');
    if (divParsed?.kind === 'parsed') {
      expect(formatMcpReplayCleanVerdictSentence(divParsed)).toBeNull();
    }
    const divInfo = resolveMcpReplayIncomplete(divergentRaw, 'incomplete');
    expect(divInfo).toMatchObject({
      status: 'divergent',
      severity: 'caution',
      badgeTone: 'warn',
      badgeText: MCP_REPLAY_DIVERGENCE_BADGE,
      calloutTitle: MCP_REPLAY_DIVERGENCE_TITLE,
    });
    expect(isMcpReplayIncomplete(divergentRaw, 'incomplete')).toBe(true);
    expect(resolveMcpReplayIncomplete(divergentRaw, 'better')).toBeNull();

    const escapeRaw =
      'status=live_escape;rule=v1;source=gateway_span;arms=a1:0/20(0.0),a2:0/20(0.0);gap=0.0;p=1.0;fail_with_miss=na;fail_no_miss=na;clean_tasks=20/20;clean_verdict=better;escape_rows=3';
    const escParsed = parseMcpReplayLabel(escapeRaw);
    expect(escParsed?.kind).toBe('parsed');
    if (escParsed?.kind === 'parsed') {
      expect(formatMcpReplayCleanVerdictSentence(escParsed)).toBeNull();
    }
    const escInfo = resolveMcpReplayIncomplete(escapeRaw, 'incomplete');
    expect(escInfo).toMatchObject({
      status: 'live_escape',
      severity: 'risk',
      badgeTone: 'bad',
      badgeText: 'Live MCP escape (3 rows)',
      calloutTitle: MCP_REPLAY_LIVE_ESCAPE_TITLE,
      escapeRows: 3,
    });
    expect(escInfo?.subtitle).toContain('3 live MCP_SERVICE gateway rows');
  });

  it('returns unreadable for malformed non-empty strings without throwing', () => {
    for (const bad of [
      'not-a-kv-label',
      'status=bogus;rule=v1;source=echo;arms=a1:1/10(0.1)',
      'status=ok;rule=v1;source=unknown;arms=a1:1/10(0.1)',
      'status=ok;rule=v1;source=echo;arms=broken',
      'status=ok;rule=v1;source=echo;arms=a1:1/10(0.1);escape_rows=-1',
      'status=ok;rule=v1;source=echo;arms=a1:1/10(0.1);p=1.5',
    ]) {
      expect(parseMcpReplayLabel(bad)).toEqual({ kind: 'unreadable', text: UNREADABLE_MCP_REPLAY_TEXT });
    }
  });
});
