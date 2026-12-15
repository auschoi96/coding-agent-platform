import { describe, expect, it } from 'vitest';
import {
  ago,
  ciEventLabel,
  conclusionTone,
  costsMoreReason,
  escapeInvisibleUnicode,
  expiryTone,
  firstReason,
  formatHarnessDisplayName,
  formatRoutingSummary,
  gateVerdict,
  groupGateRows,
  missableDrop,
  money,
  planCounts,
  probeStatus,
  ratio,
  reasonLines,
  runTiming,
  shortModel,
  splitCostsMoreNotes,
  summarizeDriftCheck,
  tokenUsageNote,
  VERDICT_LEGEND,
  verdictTone,
} from '@/lib/format';

describe('format', () => {
  it('reads the probes card: grey with no cap-probe request, red with requests and no success, else by age', () => {
    const now = Date.parse('2026-11-27T12:00:00Z');
    expect(probeStatus(0, null, now)).toMatchObject({ tone: 'neutral', value: 'no probes set up' });
    expect(probeStatus('0', null, now).tone).toBe('neutral'); // SQL numbers can arrive as strings
    expect(probeStatus(12, null, now)).toEqual({
      tone: 'bad',
      value: 'none in 30 days',
      sub: '12 cap-probe requests, none succeeded',
    }); // probes that run and fail must not look calm
    expect(probeStatus(null, null, now).tone).toBe('bad'); // a missing count isn't zero
    expect(probeStatus(1, null, now).sub).toBe('1 cap-probe request, none succeeded');
    expect(probeStatus(5, '2026-11-27T11:30:00Z', now).tone).toBe('good');
    expect(probeStatus(5, '2026-11-27T08:00:00Z', now).tone).toBe('warn');
    expect(probeStatus(5, '2026-11-27T01:00:00Z', now).tone).toBe('bad');
    expect(probeStatus(5, '2026-11-20T12:00:00Z', now)).toMatchObject({ tone: 'bad', value: '7 days ago' }); // stopped: red, by age
    expect(probeStatus(5, '2026-11-27T11:30:00Z', now).value).toBe('30 min ago');
  });

  it('labels pull-request rows as plans, main rows as deploys, and cap-deploy-plan rows as checks', () => {
    expect(ciEventLabel('pull_request')).toBe('PR plan: would change');
    expect(ciEventLabel('push')).toBe('deployed (merge to main)');
    expect(ciEventLabel('workflow_dispatch', 'refs/heads/main')).toBe('deployed (manual run)');
    expect(ciEventLabel('workflow_dispatch', 'refs/heads/fix-x')).toBe('deployed (manual run of fix-x)');
    expect(ciEventLabel('schedule')).toBe('nightly check (plan only)');
    expect(ciEventLabel('workflow_dispatch', 'refs/heads/main', 'cap-deploy-plan')).toBe(
      'check run by an admin (plan only)'
    );
  });

  it('formats plan counts, including rows without a plan', () => {
    expect(planCounts('0', '3', '0')).toBe('0 add · 3 change · 0 delete');
    expect(planCounts(null, null, null)).toBe('no plan');
  });

  it('maps verdicts, conclusions and expiry to tones', () => {
    expect(verdictTone('regression')).toBe('bad');
    expect(verdictTone('incomplete')).toBe('neutral');
    expect(verdictTone('worse')).toBe('bad');
    expect(verdictTone('broken')).toBe('bad');
    expect(verdictTone('improvement')).toBe('good');
    expect(verdictTone('safe')).toBe('good');
    expect(verdictTone('better')).toBe('good');
    expect(verdictTone('no_detectable_change')).toBe('warn');
    expect(verdictTone('no_breakage')).toBe('warn');
    expect(verdictTone('inconclusive')).toBe('warn');
    // §8.3: Legend matches actual badge colors and keeps Incomplete neutral (not a verdict)
    expect(VERDICT_LEGEND).toContain('Amber: Inconclusive');
    expect(VERDICT_LEGEND).toContain('Neutral (clock): Incomplete or No baseline');
    expect(VERDICT_LEGEND).toContain('Red: Worse or Broken.');
    expect(VERDICT_LEGEND).not.toContain('Red: Worse, Broken, or Incomplete');
    expect(verdictTone('no_baseline')).toBe('neutral');
    expect(verdictTone('not_tested')).toBe('neutral');
    expect(verdictTone(null)).toBe('neutral');
    expect(conclusionTone('success')).toBe('good');
    expect(conclusionTone('failure')).toBe('bad');
    expect(expiryTone('19')).toBe('warn');
    expect(expiryTone(-1)).toBe('bad');
    expect(expiryTone(40)).toBe('good');
  });

  it('resolves the full M16 verdict ladder with distinct labels, tones, and tooltips', () => {
    const safe = gateVerdict({
      verdict: 'no_detectable_change',
      card_verdict: 'safe',
      card_better: 'false',
      card_margin: '0.1',
      card_costs_more: 'no rise in input tokens per trial',
    });
    expect(safe).toMatchObject({ rung: 'safe', label: 'Safe', tone: 'good', costsMore: null });
    expect(safe.tooltip).toContain('10 pts');

    const better = gateVerdict({
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
      card_margin: '0.1',
      card_costs_more: 'costs more: input tokens per trial +18% (+12% to +25%)',
    });
    expect(better).toMatchObject({
      rung: 'better',
      label: 'Better',
      tone: 'good',
      costsMore: 'input tokens per trial +18% (+12% to +25%)',
    });

    const inconclusive = gateVerdict({
      verdict: 'no_detectable_change',
      card_verdict: 'inconclusive',
      card_better: 'false',
      card_margin: '0.1',
    });
    expect(inconclusive).toMatchObject({ rung: 'inconclusive', label: 'Inconclusive', tone: 'warn' });
    expect(inconclusive.tooltip).toContain('10-pt margin');

    const noBreakage = gateVerdict({
      verdict: 'no_detectable_change',
      card_verdict: 'no_breakage',
      card_better: 'false',
      card_margin: 'none',
    });
    expect(noBreakage).toMatchObject({ rung: 'no_breakage', label: 'No breakage', tone: 'warn' });
    expect(noBreakage.tooltip).toContain('no margin');

    expect(gateVerdict({ verdict: 'regression', card_verdict: 'worse' })).toMatchObject({
      rung: 'worse',
      label: 'Worse',
      tone: 'bad',
    });
    expect(gateVerdict({ verdict: 'regression', card_verdict: 'broken' })).toMatchObject({
      rung: 'broken',
      label: 'Broken',
      tone: 'bad',
    });
    expect(gateVerdict({ verdict: 'incomplete', card_verdict: 'incomplete' })).toMatchObject({
      rung: 'incomplete',
      label: 'Incomplete',
      tone: 'neutral',
      isVerdict: false,
    });
    expect(
      gateVerdict({
        verdict: 'incomplete',
        card_verdict: 'incomplete',
        card_incomplete_kinds: 'expired_integrity_review',
      })
    ).toMatchObject({
      rung: 'incomplete',
      label: 'Incomplete',
      tone: 'neutral',
      isVerdict: false,
    });
    expect(
      gateVerdict({
        verdict: 'incomplete',
        card_verdict: 'incomplete',
        card_incomplete_kinds: 'awaiting_integrity_review',
      })
    ).toMatchObject({
      rung: 'incomplete',
      label: 'Incomplete',
      tone: 'neutral',
      isVerdict: false,
    });
    // MCP replay divergent / live_escape / cassette_expired: Incomplete is neutral (not a verdict — never Better's 'good', Worse's 'bad', or Inconclusive's 'warn')
    expect(
      gateVerdict({
        verdict: 'incomplete',
        card_verdict: 'incomplete',
        card_mcp_replay:
          'status=divergent;rule=v1;source=echo;arms=a1:1/20(0.05),a2:7/20(0.35);gap=0.30;p=0.008;fail_with_miss=na;fail_no_miss=na;clean_tasks=12/20;clean_verdict=worse;escape_rows=0',
      })
    ).toMatchObject({
      rung: 'incomplete',
      label: 'Incomplete',
      tone: 'neutral',
      isVerdict: false,
    });
    expect(
      gateVerdict({
        verdict: 'incomplete',
        card_verdict: 'incomplete',
        card_mcp_replay: 'status=live_escape;rule=v1;source=gateway_span;escape_rows=2',
      })
    ).toMatchObject({
      rung: 'incomplete',
      label: 'Incomplete',
      tone: 'neutral',
      isVerdict: false,
    });
    expect(
      gateVerdict({
        verdict: 'incomplete',
        card_verdict: 'incomplete',
        card_mcp_replay: 'status=cassette_expired;rule=v1;source=echo',
      })
    ).toMatchObject({
      rung: 'incomplete',
      label: 'Incomplete',
      tone: 'neutral',
      isVerdict: false,
    });
    expect(
      gateVerdict({
        verdict: 'incomplete',
        card_verdict: 'incomplete',
        card_incomplete_kinds: 'mcp_replay_divergent',
      })
    ).toMatchObject({
      rung: 'incomplete',
      label: 'Incomplete',
      tone: 'neutral',
      isVerdict: false,
    });
    expect(
      gateVerdict({
        verdict: 'incomplete',
        card_verdict: 'incomplete',
        card_incomplete_kinds: 'mcp_escape_unchecked',
      })
    ).toMatchObject({
      rung: 'incomplete',
      label: 'Incomplete',
      tone: 'neutral',
      isVerdict: false,
    });
    expect(gateVerdict({ verdict: 'no_baseline', card_verdict: 'incomplete' })).toMatchObject({
      rung: 'no_baseline',
      label: 'No baseline',
      tone: 'neutral',
    });
    expect(gateVerdict({ verdict: 'incomplete', card_verdict: 'not_tested' })).toMatchObject({
      rung: 'not_tested',
      label: 'Not tested',
      tone: 'neutral',
    });
    expect(
      gateVerdict({ verdict: 'no_detectable_change', card_verdict: ' SAFE ', card_better: ' TRUE ' })
    ).toMatchObject({
      rung: 'better',
      label: 'Better',
      tone: 'good',
    });
    expect(
      gateVerdict({ verdict: 'no_detectable_change', card_verdict: 'safe', card_margin: 'none' }).tooltip
    ).toContain('within the suite margin');
    expect(
      gateVerdict({ verdict: 'no_detectable_change', card_verdict: 'inconclusive', card_margin: null }).tooltip
    ).toContain('suite margin');
    expect(gateVerdict({ verdict: 'no_detectable_change', card_verdict: 'future_rung' })).toMatchObject({
      rung: 'future_rung',
      label: 'future rung',
      tone: 'neutral',
    });
  });

  it('falls back cleanly to legacy verdict for older rows without card labels', () => {
    expect(gateVerdict({ verdict: 'no_detectable_change', card_verdict: null })).toMatchObject({
      rung: 'no_detectable_change',
      label: 'No detectable change',
      tone: 'warn',
      costsMore: null,
    });
    expect(gateVerdict({ verdict: 'improvement' })).toMatchObject({
      rung: 'improvement',
      label: 'Improvement',
      tone: 'good',
    });
    expect(gateVerdict({ verdict: 'regression' })).toMatchObject({
      rung: 'regression',
      label: 'Regression',
      tone: 'bad',
    });
    expect(gateVerdict({ verdict: 'incomplete' })).toMatchObject({
      rung: 'incomplete',
      label: 'Incomplete',
      tone: 'neutral',
      isVerdict: false,
    });
    expect(gateVerdict({ verdict: 'no_baseline' })).toMatchObject({
      rung: 'no_baseline',
      label: 'No baseline',
      tone: 'neutral',
    });
    expect(gateVerdict({ verdict: null })).toMatchObject({
      rung: 'unknown',
      label: '—',
      tone: 'neutral',
    });
  });

  it('D8: flags Costs more ONLY on parts prefixed "costs more:" and treats every other token note as neutral', () => {
    expect(costsMoreReason(null)).toBeNull();
    expect(costsMoreReason('')).toBeNull();
    expect(costsMoreReason('no rise in input tokens per trial')).toBeNull();
    expect(costsMoreReason('  No Rise In Input Tokens Per Trial  ')).toBeNull();
    // Cross-model comparisons skip token checks and must never show a false Costs more warning.
    expect(
      costsMoreReason('token checks skipped: the named baseline runs coding_default, this run coding_fast')
    ).toBeNull();
    expect(tokenUsageNote('token checks skipped: the named baseline runs coding_default, this run coding_fast')).toBe(
      'token checks skipped: the named baseline runs coding_default, this run coding_fast'
    );

    // D8 new neutral text: NOT prefixed "costs more:", so costsMoreReason is null and tokenUsageNote preserves it verbatim.
    const neutralText = "Input tokens per trial: +17.0% (95% CI [lo, hi]); a rise past +10% isn't confirmed.";
    expect(costsMoreReason(neutralText)).toBeNull();
    expect(tokenUsageNote(neutralText)).toBe(neutralText);
    const vNeutral = gateVerdict({
      verdict: 'improvement',
      card_verdict: 'safe',
      card_better: 'true',
      card_costs_more: neutralText,
    });
    expect(vNeutral.costsMore).toBeNull();
    expect(vNeutral.tokenNote).toBe(neutralText);

    // Only parts prefixed "costs more:" count as Costs more.
    expect(
      costsMoreReason('costs more: input tokens per trial up 18% (95% interval +12% to +25%, threshold +10%)')
    ).toBe('input tokens per trial up 18% (95% interval +12% to +25%, threshold +10%)');
    expect(splitCostsMoreNotes(`costs more: input tokens up +22%; ${neutralText}`)).toEqual({
      costsMore: 'input tokens up +22%',
      tokenNote: neutralText,
    });
  });

  it('groups multi-arm comparison rows with current first while keeping single runs flat', () => {
    const rows = [
      { run_id: 'job-200', card_comparison: null, card_arm: null },
      { run_id: 'job-199', card_comparison: 'none', card_arm: 'none' },
      { run_id: 'job-198', card_comparison: '   ', card_arm: '' },
      { run_id: 'job-100-sonnet', card_comparison: 'job-100', card_arm: 'sonnet' },
      { run_id: 'job-150', card_comparison: null, card_arm: null },
      { run_id: 'job-100', card_comparison: 'job-100', card_arm: 'current' },
      { run_id: 'job-100-haiku', card_comparison: 'job-100', card_arm: 'haiku' },
      // Parent row without explicit card_comparison/card_arm still groups with its candidate
      { run_id: 'job-050-v2', card_comparison: 'job-050', card_arm: null },
      { run_id: 'job-050', card_comparison: null, card_arm: null },
      // Orphaned candidate whose parent fell outside LIMIT 25 and whose run_id isn't prefixed with comparisonId
      { run_id: 'custom-cand-1', card_comparison: 'job-010', card_arm: null },
    ];
    const grouped = groupGateRows(rows);
    expect(grouped).toHaveLength(7);
    expect(grouped[0]).toEqual({ kind: 'single', row: rows[0] });
    expect(grouped[1]).toEqual({ kind: 'single', row: rows[1] });
    expect(grouped[2]).toEqual({ kind: 'single', row: rows[2] });
    expect(grouped[3]).toEqual({
      kind: 'comparison',
      comparisonId: 'job-100',
      rows: [
        { row: rows[5], arm: 'current', isCurrent: true },
        { row: rows[6], arm: 'haiku', isCurrent: false },
        { row: rows[3], arm: 'sonnet', isCurrent: false },
      ],
    });
    expect(grouped[4]).toEqual({ kind: 'single', row: rows[4] });
    expect(grouped[5]).toEqual({
      kind: 'comparison',
      comparisonId: 'job-050',
      rows: [
        { row: rows[8], arm: 'current', isCurrent: true },
        { row: rows[7], arm: 'v2', isCurrent: false },
      ],
    });
    expect(grouped[6]).toEqual({
      kind: 'comparison',
      comparisonId: 'job-010',
      rows: [{ row: rows[9], arm: 'custom-cand-1', isCurrent: false }],
    });
  });

  it('normalizes gate reasons from a list, a plain string, or empty values', () => {
    expect(reasonLines(['a', 'b'])).toEqual(['a', 'b']);
    expect(reasonLines('one reason')).toEqual(['one reason']);
    expect(reasonLines([])).toEqual([]);
    expect(reasonLines(null)).toEqual([]);
    expect(reasonLines(undefined)).toEqual([]);
    expect(firstReason(['incomplete: 0 of 50 planned trials are valid', 'pass@1 down'])).toBe(
      'incomplete: 0 of 50 planned trials are valid'
    );
    expect(firstReason([])).toBeNull();
    expect(firstReason(null)).toBeNull();
    expect(firstReason('one reason')).toBe('one reason');
  });

  it('says how small a drop an amber verdict could miss, and nothing otherwise', () => {
    expect(missableDrop('no_detectable_change', 0.168)).toBe('could miss drops under 17 pts');
    expect(missableDrop('inconclusive', '0.168')).toBe('could miss drops under 17 pts');
    expect(missableDrop('no_breakage', 0.168)).toBe('could miss drops under 17 pts');
    expect(missableDrop('no_detectable_change', null)).toBeNull();
    expect(missableDrop('inconclusive', '')).toBeNull();
    expect(missableDrop('inconclusive', Number.NaN)).toBeNull();
    expect(missableDrop('safe', 0.168)).toBeNull();
    expect(missableDrop('better', 0.168)).toBeNull();
    expect(missableDrop('worse', 0.168)).toBeNull();
    expect(missableDrop('broken', 0.168)).toBeNull();
    expect(missableDrop('incomplete', 0.168)).toBeNull();
    expect(missableDrop('no_baseline', 0.168)).toBeNull();
    expect(missableDrop('regression', 0.168)).toBeNull();
  });

  it('shortens kit service names only', () => {
    expect(shortModel('c.cap_gateway.coding_opus')).toBe('coding_opus');
    expect(shortModel('system.ai.databricks-gpt-5-5')).toBe('system.ai.databricks-gpt-5-5');
  });

  it('handles string numbers and empty totals', () => {
    expect(ratio('538', '570')).toBe('94.4%');
    expect(ratio('1', '0')).toBe('—');
    expect(ago('2026-11-11T07:00:00Z', Date.parse('2026-11-11T09:00:00Z'))).toBe('2 h ago');
  });

  it('times a Job run by its first attempt when it was repaired, not across the wait for the repair', () => {
    const base = { started_at: '2026-11-25T07:00:07Z', first_ended_at: '2026-11-25T08:08:40Z' };
    // dev's night-2 nightly: its review task failed at 08:08, and a repair at 16:4x succeeded.
    expect(
      runTiming({
        ...base,
        last_seen_at: '2026-11-25T16:46:24Z',
        result_state: 'SUCCEEDED',
        results: '2',
        first_result_state: 'ERROR',
      })
    ).toEqual({ duration: '1.1 h', state: 'SUCCEEDED', note: 'repaired; first ERROR' });
    expect(
      runTiming({
        ...base,
        last_seen_at: '2026-11-25T16:00:00Z',
        result_state: null,
        results: 1,
        first_result_state: 'ERROR',
      })
    ).toEqual({ duration: '1.1 h', state: 'repairing', note: 'repair running; first ERROR' });
    expect(
      runTiming({
        ...base,
        last_seen_at: '2026-11-25T08:08:40Z',
        result_state: 'SUCCEEDED',
        results: 1,
        first_result_state: 'SUCCEEDED',
      })
    ).toEqual({ duration: '1.1 h', state: 'SUCCEEDED', note: null });
    expect(
      runTiming(
        {
          started_at: '2026-11-25T07:00:00Z',
          last_seen_at: '2026-11-25T07:20:00Z',
          result_state: null,
          results: 0,
          first_result_state: null,
          first_ended_at: null,
        },
        '2026-11-25T07:30:00Z'
      )
    ).toEqual({ duration: '30 min so far', state: 'running', note: null });
  });

  it('escapes invisible, format, and private-use Unicode code points as <U+XXXX>', () => {
    expect(escapeInvisibleUnicode(null)).toBe('');
    expect(escapeInvisibleUnicode('plain-text')).toBe('plain-text');
    expect(escapeInvisibleUnicode('a\u200Bb\u202Ec\uFFF9d\uE000e')).toBe('a<U+200B>b<U+202E>c<U+FFF9>d<U+E000>e');
  });

  it('summarizeDriftCheck never claims "on" or good tone when schedule is undefined, null, or no_job', () => {
    const now = Date.parse('2026-12-01T12:00:00Z');
    const cleanRows = [
      {
        stage: 'core',
        conclusion: 'success',
        plan_add: 0,
        plan_change: 0,
        plan_delete: 0,
        event: 'schedule',
        ref: 'refs/heads/main',
        url: 'https://ws.example.invalid/run/1',
        run_id: '1',
        recorded_at: '2026-12-01T10:00:00Z',
      },
    ];

    // No rows + undefined/null schedule -> visible Nightly check: unknown banner (no silent state)
    expect(summarizeDriftCheck(undefined, [], now, 'prod')).toEqual({
      tone: 'warn',
      headline: 'Nightly check: unknown',
      failedStages: [],
    });
    expect(summarizeDriftCheck(null, [], now, 'prod')).toEqual({
      tone: 'warn',
      headline: 'Nightly check: unknown',
      failedStages: [],
    });

    // Missing job + no rows -> explicit cap-deploy-<env> not found warning
    const noJobEmpty = summarizeDriftCheck(
      { state: 'no_job', jobId: null, cron: null, timezone: null, error: null },
      [],
      now,
      'staging'
    );
    expect(noJobEmpty).toEqual({
      tone: 'warn',
      headline: 'Nightly check: unknown (cap-deploy-staging not found)',
      failedStages: [],
    });

    // Untagged job with matching name -> explicit not-the-kit's label
    const notKitJobEmpty = summarizeDriftCheck(
      { state: 'not_kit_job', jobId: null, cron: null, timezone: null, error: null },
      [],
      now,
      'prod'
    );
    expect(notKitJobEmpty).toEqual({
      tone: 'warn',
      headline: "Nightly check: unknown (a Job named cap-deploy-prod exists but isn't the kit's (no cap_kit tag))",
      failedStages: [],
    });

    // Rows present + schedule = undefined
    const undefWithRows = summarizeDriftCheck(undefined, cleanRows, now, 'prod');
    expect(undefWithRows).toEqual({
      tone: 'warn',
      headline: 'Nightly check: unknown; last plan recorded 2 h ago (last plan: no changes)',
      failedStages: [],
    });
    expect(undefWithRows?.tone).not.toBe('good');
    expect(undefWithRows?.headline).not.toMatch(/\bon\b/i);
    expect(undefWithRows?.headline).not.toContain('Nightly check: on');
    expect(undefWithRows?.headline).not.toContain('no drift');

    // Rows present + schedule = null
    const nullWithRows = summarizeDriftCheck(null, cleanRows, now, 'prod');
    expect(nullWithRows).toEqual({
      tone: 'warn',
      headline: 'Nightly check: unknown; last plan recorded 2 h ago (last plan: no changes)',
      failedStages: [],
    });
    expect(nullWithRows?.tone).not.toBe('good');
    expect(nullWithRows?.headline).not.toMatch(/\bon\b/i);
    expect(nullWithRows?.headline).not.toContain('Nightly check: on');
    expect(nullWithRows?.headline).not.toContain('no drift');

    // Rows present + schedule.state = 'no_job'
    const noJobWithRows = summarizeDriftCheck(
      { state: 'no_job', jobId: null, cron: null, timezone: null, error: null },
      cleanRows,
      now,
      'prod'
    );
    expect(noJobWithRows).toEqual({
      tone: 'warn',
      headline:
        'Nightly check: unknown (cap-deploy-prod not found); last plan recorded 2 h ago (last plan: no changes)',
      failedStages: [],
    });
    expect(noJobWithRows?.headline).not.toContain('no drift');
    expect(noJobWithRows?.tone).toBe('warn');
    expect(noJobWithRows?.tone).not.toBe('good');
    expect(noJobWithRows?.headline).not.toMatch(/\bon\b/i);
    expect(noJobWithRows?.headline).not.toContain('Nightly check: on');
  });

  it('S1: handles undefined, null, and non-string label/row cells defensively without throwing', () => {
    const parseMalformed = <T>(raw: unknown): T => JSON.parse(JSON.stringify(raw)) as T;
    // Malformed comparison rows where run_id or labels arrive missing / non-string from analytics JSON_ARRAY
    const malformedRows = parseMalformed<Parameters<typeof groupGateRows>[0]>([
      { card_comparison: 'cmp-1', card_arm: null },
      { run_id: 'cmp-1-cand', card_comparison: 'cmp-1', card_arm: { bad: true } },
    ]);
    const grouped = groupGateRows(malformedRows);
    expect(grouped).toHaveLength(1);
    expect(grouped[0].kind).toBe('comparison');
    if (grouped[0].kind === 'comparison') {
      expect(grouped[0].rows.map((r) => r.arm)).toEqual(['—', 'cand']);
    }

    const malformedGateRow = parseMalformed<Parameters<typeof gateVerdict>[0]>({
      verdict: { bad: 1 },
      card_verdict: 42,
      card_better: true,
      card_costs_more: ['bad'],
      card_margin: null,
    });
    const v = gateVerdict(malformedGateRow);
    expect(v.label).toBe('—');
    expect(v.tone).toBe('neutral');
    expect(shortModel(parseMalformed<Parameters<typeof shortModel>[0]>(123))).toBe('—');
    expect(ago(parseMalformed<Parameters<typeof ago>[0]>({}))).toBe('never');
  });

  it('money formats valid ISO currencies and degrades gracefully without throwing on invalid currency codes', () => {
    expect(money(12.5, 'USD')).toBe('$12.50');
    expect(money(12.5, null)).toBe('$12.50');
    expect(money(null, 'INVALID')).toBe('—');
    expect(money(42.345, 'INVALID_CODE')).toBe('42.35 INVALID_CODE');
    expect(money(1200.5, '$$$')).toBe('1,200.5 $$$');
  });

  it('formats plain harness names and concise "primary, then fallback" routing summaries', () => {
    expect(formatHarnessDisplayName('CODING_AGENT_CLAUDE_CODE')).toBe('Claude Code');
    expect(formatHarnessDisplayName('CODING_AGENT_CODEX')).toBe('Codex');
    expect(formatHarnessDisplayName('CODING_AGENT_GEMINI_CLI')).toBe('Gemini CLI');
    expect(formatHarnessDisplayName('claude_code')).toBe('Claude Code');
    expect(formatHarnessDisplayName('claude-code')).toBe('Claude Code');
    expect(formatHarnessDisplayName('gemini-cli')).toBe('Gemini CLI');
    expect(formatHarnessDisplayName('copilot-cli')).toBe('Copilot CLI');
    expect(formatHarnessDisplayName('cursor-agent')).toBe('Cursor Agent');
    expect(formatHarnessDisplayName('opencode')).toBe('OpenCode');

    expect(
      formatRoutingSummary(['system.ai.databricks-claude-sonnet-5-5'], ['system.ai.databricks-claude-sonnet-5'])
    ).toBe('claude-sonnet-5-5, then claude-sonnet-5');
    expect(formatRoutingSummary(['system.ai.databricks-gpt-6-1-sol'], [])).toBe('gpt-6-1-sol');
    expect(formatRoutingSummary([], [])).toBe('Not in live Unity Catalog');
    expect(formatRoutingSummary([], [], { healthStatus: 'config_only' })).toBe('Not in live Unity Catalog');
    expect(formatRoutingSummary([], [], { healthStatus: 'unknown' })).toBe("Couldn't read live routing");

    // 4c: near-100% ratios that aren't exact floor to 99.9%, never 100.0%
    expect(ratio(9999, 10000)).toBe('99.9%');
    expect(ratio(10000, 10000)).toBe('100.0%');
    expect(ratio(995, 1000)).toBe('99.5%');
  });
});
