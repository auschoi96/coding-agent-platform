import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span') => {
    function MockUi({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) {
      const testId = typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined;
      if (tag === 'span') return <span data-testid={testId}>{children}</span>;
      return <div data-testid={testId}>{children}</div>;
    }
    return MockUi;
  };
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    Badge: passthrough('span'),
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
  };
});

import {
  BETTER_INTERVAL_CAVEAT,
  DIAGNOSTIC_ISOLATION_CAVEAT,
  GUARD_NO_BASELINE_TEXT,
  HAND_PICKED_VALUE_SUITE_TEXT,
  HIGH_INVALID_TRIAL_WARNING,
  MISSING_ROSTER_WAITING_TEXT,
  ON_CHANGE_CROSS_TIME_CAVEAT,
  ROSTER_DISAGREEMENT_WAITING_TEXT,
  UNFORMATTED_GATE_REASON_HEADING,
  combineGroupVerdicts,
  type MeasurementGroupChildRow,
} from '@app/shared/measurement-group';
import { MeasurementGroupCard } from '@/components/MeasurementGroupCard';

function makeChild(overrides: Partial<MeasurementGroupChildRow> = {}): MeasurementGroupChildRow {
  return {
    run_id: 'job-2001',
    suite: 'suites/value-random-16.yaml',
    suite_role: 'value',
    measurement_group: 'grp-ui-1',
    measurement_group_roles: 'value,guard,diagnostic',
    launch_mode: 'measure_first',
    pre_registered_claim: 'better',
    planned_power: '0.65',
    guard_catch_15pt: '0.82',
    false_approve_rate: '0.018',
    false_block_rate: '0.045',
    guard_false_alarm_rate: '0.045',
    sample_seed: '77',
    sample_draws: '2',
    verdict: 'improvement',
    card_verdict: 'safe',
    card_better: 'true',
    card_margin: '0.10',
    card_broken: 'no',
    card_broken_kinds: null,
    reasons: [],
    stable_tasks_broken: [],
    delta: 0.14,
    ci_low: 0.032,
    ci_high: 0.248,
    tasks: 16,
    valid_trials: 85,
    excluded_trials: 15,
    gated_at: '2026-12-03T18:00:00Z',
    ...overrides,
  };
}

describe('MeasurementGroupCard (E8 v2/v3 §3 UI contract + 19:14Z D1–D8)', () => {
  it('renders all 3 lines with points units, seeded frame, re-draw warning, low-power note, guard clear (never Safe), diagnostic Moved (never improved), and >10% invalid-trial warning', () => {
    const summary = combineGroupVerdicts({
      groupId: 'grp-ui-1',
      rows: [
        makeChild({
          run_id: 'job-val-1',
          suite_role: 'value',
          launch_mode: 'on_change',
          card_cross_time_caveat: 'true',
          card_costs_more: "Input tokens per trial: +17.0% (95% CI [lo, hi]); a rise past +10% isn't confirmed.",
        }),
        makeChild({
          run_id: 'job-grd-1',
          suite: 'suites/guard.yaml',
          suite_role: 'guard',
          card_verdict: 'safe',
          card_better: 'false',
          guard_catch_15pt: '0.82',
          valid_trials: 50,
          excluded_trials: 0,
        }),
        makeChild({
          run_id: 'job-diag-1',
          suite: 'suites/targeted.yaml',
          suite_role: 'diagnostic',
          card_verdict: 'safe',
          card_better: 'true',
          delta: 0.2,
          ci_low: 0.05,
          ci_high: 0.35,
          valid_trials: 40,
          excluded_trials: 0,
        }),
      ],
    });

    const html = renderToStaticMarkup(<MeasurementGroupCard summary={summary} />);

    // Group header + >10% invalid trial warning
    expect(html).toContain('Pre-registered claim: Better');
    expect(html).toContain('P(false approve) ≤ 1.8%');
    expect(html).toContain('P(false block) ≈ 4.5%');
    expect(html).toContain(HIGH_INVALID_TRIAL_WARNING.replace(/'/g, '&#x27;'));
    expect(html).not.toContain('·');

    // Line 1 — Decision (points, never %, seeded frame, re-draw warning, Better caveat, low power note, on-change caveat, D8 neutral token note without Costs more badge)
    const decisionSlice = html.slice(html.indexOf('1. Decision (value):'), html.indexOf('2. Guard:'));
    expect(decisionSlice).toContain('Value Δ = +14.0 points [+3.2, +24.8]');
    expect(decisionSlice).toContain('proved tasks sampled from your offline-testable sessions');
    expect(decisionSlice).toContain('seed 77; 2 draws');
    expect(decisionSlice).toContain('2 draws recorded for this value suite');
    expect(decisionSlice).toContain(BETTER_INTERVAL_CAVEAT.replace(/"/g, '&quot;'));
    expect(decisionSlice).toContain('a Better here repeats with probability about 0.65 (65%).');
    expect(decisionSlice).toContain(ON_CHANGE_CROSS_TIME_CAVEAT);
    expect(decisionSlice).toContain(
      'Input tokens per trial: +17.0% (95% CI [lo, hi]); a rise past +10% isn&#x27;t confirmed.'
    );
    expect(decisionSlice).not.toContain('Costs more:');

    // Line 2 — Guard (clear wording, NEVER says "Safe")
    const guardSlice = html.slice(html.indexOf('2. Guard:'), html.indexOf('3. Diagnostic:'));
    expect(guardSlice).toContain('no breakage detected (catches a 15-point easy-task drop about 82% of the time)');
    expect(guardSlice).not.toMatch(/\bSafe\b/i);

    // Line 3 — Diagnostic (Moved, NEVER says "improved", isolation caveat)
    const diagSlice = html.slice(html.indexOf('3. Diagnostic:'));
    expect(diagSlice).toContain('Moved (+20.0 points [+5.0, +35.0])');
    expect(diagSlice).not.toMatch(/\bimproved\b/i);
    expect(diagSlice).toContain(DIAGNOSTIC_ISOLATION_CAVEAT.replace("'", '&#x27;'));
  });

  it('D2: enforces no-peeking when roster is missing OR when a child is still running', () => {
    const missingRoster = combineGroupVerdicts({
      groupId: 'grp-no-roster',
      rows: [makeChild({ run_id: 'job-v', suite_role: 'value', measurement_group_roles: null })],
    });
    const htmlMissing = renderToStaticMarkup(<MeasurementGroupCard summary={missingRoster} />);
    expect(htmlMissing).toContain(MISSING_ROSTER_WAITING_TEXT.replace(/'/g, '&#x27;'));
    expect(htmlMissing).not.toContain('1. Decision (value):');
    expect(htmlMissing).not.toContain('Value Δ =');

    const running = combineGroupVerdicts({
      groupId: 'grp-run',
      rows: [
        makeChild({ run_id: 'job-v', suite_role: 'value', measurement_group_roles: 'value,guard' }),
        makeChild({ run_id: 'job-g', suite_role: 'guard', status: 'running' }),
      ],
    });
    const htmlRunning = renderToStaticMarkup(<MeasurementGroupCard summary={running} />);
    expect(htmlRunning).toContain('No provisional verdict is shown until every child suite finishes (no peeking).');
    expect(htmlRunning).not.toContain('1. Decision (value):');

    const disagreed = combineGroupVerdicts({
      groupId: 'grp-disagree-ui',
      rows: [
        makeChild({ run_id: 'job-v', suite_role: 'value', measurement_group_roles: 'value' }),
        makeChild({ run_id: 'job-g', suite_role: 'guard', measurement_group_roles: 'value,guard' }),
      ],
    });
    const htmlDisagreed = renderToStaticMarkup(<MeasurementGroupCard summary={disagreed} />);
    expect(htmlDisagreed).toContain(ROSTER_DISAGREEMENT_WAITING_TEXT.replace(/'/g, '&#x27;'));
    expect(htmlDisagreed).not.toContain('1. Decision (value):');
  });

  it('D3, D4, D5, D6, D7: renders structured tie texts & unformatted fallback, hand-picked frame without seed, not-recorded rates, guard no-baseline block, and missing launch_mode caveat', () => {
    // D3 structured Mid tie + D4 hand-picked (no sample_seed) + D5 not-recorded rates + D6 guard no_baseline + D7 missing launch_mode
    const summary = combineGroupVerdicts({
      groupId: 'grp-d3-d7',
      rows: [
        makeChild({
          run_id: 'job-v-tie',
          suite_role: 'value',
          measurement_group_roles: 'value,guard',
          launch_mode: null,
          sample_seed: null,
          sample_draws: null,
          false_approve_rate: null,
          false_block_rate: null,
          guard_false_alarm_rate: null,
          verdict: 'no_detectable_change',
          card_verdict: 'inconclusive',
          card_better: 'false',
          delta: 0,
          ci_low: 0,
          ci_high: 0,
          card_tie_kind: 'mid',
          card_tie_task: 't-mid',
          card_tie_score: '3/5',
          valid_trials: 25,
          excluded_trials: 0,
        }),
        makeChild({
          run_id: 'job-g-nb',
          suite_role: 'guard',
          measurement_group_roles: 'value,guard',
          launch_mode: null,
          false_approve_rate: null,
          false_block_rate: null,
          guard_false_alarm_rate: null,
          verdict: 'no_baseline',
          card_verdict: 'incomplete',
          card_better: 'false',
          valid_trials: 20,
          excluded_trials: 0,
        }),
      ],
    });
    const html = renderToStaticMarkup(<MeasurementGroupCard summary={summary} />);
    expect(html).toContain(HAND_PICKED_VALUE_SUITE_TEXT);
    expect(html).not.toContain('sampled from your offline-testable sessions');
    expect(html).toContain('P(false approve): not recorded');
    expect(html).toContain('P(false block): not recorded');
    expect(html).toContain('Guard false-alarm rate: not recorded');
    expect(html).toContain(ON_CHANGE_CROSS_TIME_CAVEAT);
    expect(html).toContain(
      'No task changed. Task t-mid sits mid-range (3/5 both times), and with no spread between tasks the gate can&#x27;t bound a drop there. More attempts or tasks would resolve it.'
    );
    expect(html).toContain(GUARD_NO_BASELINE_TEXT.replace("'", '&#x27;'));
    expect(html).toContain('Blocks approval');
    expect(html).not.toContain('no breakage detected');

    // D3 fallback without tie labels -> "Gate reason (unformatted)"
    const unformatted = combineGroupVerdicts({
      groupId: 'grp-unfmt',
      rows: [
        makeChild({
          run_id: 'job-v-unfmt',
          suite_role: 'value',
          measurement_group_roles: 'value',
          verdict: 'no_detectable_change',
          card_verdict: 'inconclusive',
          card_better: 'false',
          card_tie_kind: null,
          reasons: ['inconclusive: custom gate explanation'],
          valid_trials: 25,
          excluded_trials: 0,
        }),
      ],
    });
    const htmlUnfmt = renderToStaticMarkup(<MeasurementGroupCard summary={unformatted} />);
    expect(htmlUnfmt).toContain(UNFORMATTED_GATE_REASON_HEADING);
    expect(htmlUnfmt).toContain('inconclusive: custom gate explanation');
  });

  it('P1: renders Incomplete banner from PARTIAL_GROUP_LAUNCH audit summary (never approves, never Waiting forever)', () => {
    const summary = combineGroupVerdicts({
      groupId: 'grp-partial-1',
      rows: [
        makeChild({
          run_id: 'job-901',
          suite_role: 'value',
          measurement_group_roles: 'value,guard',
          verdict: 'improvement',
          card_verdict: 'better',
          card_better: 'true',
          partial_launch_summary:
            'job=cap_harbor_regression partial_failed_role=guard partial_started_runs=901 partial_cancelled_runs=901 partial_cancel_failed=none',
        }),
      ],
    });
    expect(summary.status).toBe('incomplete');
    expect(summary.canApprove).toBe(false);
    const html = renderToStaticMarkup(<MeasurementGroupCard summary={summary} />);
    expect(html).toContain('data-testid="measurement-group-incomplete-notice"');
    expect(html).toContain('Incomplete');
    expect(html).toContain('Group incomplete: guard failed to start; 901 cancelled.');
    expect(html).not.toContain('Approve-eligible');
    expect(html).not.toContain('data-testid="measurement-group-running"');
  });

  it('WP3.8 §1.1 & §1.2: renders amber Integrity review expired (>7d) badge, subtitle, and Review answers pill on Incomplete child', () => {
    const summary = combineGroupVerdicts({
      groupId: 'grp-wp38-exp',
      rows: [
        makeChild({
          run_id: 'job-exp-1',
          suite_role: 'value',
          measurement_group_roles: 'value',
          verdict: 'incomplete',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_incomplete_kinds: 'expired_integrity_review',
          card_review_provenance: 'human=2,rule=1,expired=1,pending=0',
        }),
      ],
    });
    expect(summary.status).toBe('incomplete');
    expect(summary.canApprove).toBe(false);
    const html = renderToStaticMarkup(<MeasurementGroupCard summary={summary} />);
    expect(html).toContain('Integrity review expired (&gt;7d)');
    expect(html).toContain(
      'Unreviewed integrity flag(s) passed the 7-day window. The run stays Incomplete (blocking baseline promotion and Change Approve) until a reviewer marks each item in Integrity Review and repairs the gate task.'
    );
    expect(html).toContain('Review answers:');
    expect(html).toContain('2 human');
    expect(html).toContain('1 rule');
    expect(html).toContain('1 expired');
    expect(html).toContain('0 pending');
  });

  it('design-E8 v3.9 + 4c 10:13Z: renders amber Incomplete group tone + MCP replay panel on divergent child, and risk trust failure on live_escape', () => {
    const divSummary = combineGroupVerdicts({
      groupId: 'grp-mcp-div',
      rows: [
        makeChild({
          run_id: 'job-mcp-div-1',
          suite_role: 'value',
          measurement_group_roles: 'value',
          verdict: 'incomplete',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_mcp_replay:
            'status=divergent;rule=v1;source=mixed;arms=a1:1/20(0.05),a2:7/20(0.35);gap=0.30;p=0.008;fail_with_miss=na;fail_no_miss=na;clean_tasks=12/20;clean_verdict=better;escape_rows=0',
        }),
      ],
    });
    expect(divSummary.status).toBe('incomplete');
    expect(divSummary.canApprove).toBe(false);
    const divHtml = renderToStaticMarkup(<MeasurementGroupCard summary={divSummary} />);
    expect(divHtml).toContain('text-warning-foreground');
    expect(divHtml).not.toContain('text-destructive');
    expect(divHtml).toContain('Replay divergence: Incomplete');
    expect(divHtml).toContain('source=mixed');
    expect(divHtml).not.toContain('data-testid="mcp-replay-clean-verdict"');

    const escSummary = combineGroupVerdicts({
      groupId: 'grp-mcp-esc',
      rows: [
        makeChild({
          run_id: 'job-mcp-esc-1',
          suite_role: 'value',
          measurement_group_roles: 'value',
          verdict: 'incomplete',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_mcp_replay: 'status=live_escape;rule=v1;source=gateway_span;escape_rows=3',
        }),
      ],
    });
    const escHtml = renderToStaticMarkup(<MeasurementGroupCard summary={escSummary} />);
    expect(escHtml).toContain('Live MCP escape (3 rows)');
    expect(escHtml).toContain('Live MCP escape: trust failure (Incomplete)');
    expect(escHtml).toContain('data-mcp-replay-severity="risk"');
    expect(escHtml).not.toContain('data-testid="mcp-replay-clean-verdict"');

    const expSummary = combineGroupVerdicts({
      groupId: 'grp-mcp-exp',
      rows: [
        makeChild({
          run_id: 'job-mcp-exp-1',
          suite_role: 'value',
          measurement_group_roles: 'value',
          verdict: 'incomplete',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_mcp_replay: 'status=cassette_expired;rule=v1;source=echo',
        }),
      ],
    });
    const expHtml = renderToStaticMarkup(<MeasurementGroupCard summary={expSummary} />);
    expect(expHtml).toContain('Cassette expired: Incomplete');
    expect(expHtml).toContain('The recorded sessions are older than 30 days and were deleted.');
    expect(expHtml).not.toContain('Value Δ =');
    expect(expHtml).not.toContain('data-testid="mcp-replay-clean-verdict"');

    // 4c 11:04Z #1 & #2: kind-only row with NO card.mcp_replay label still renders specific callout & drops Value Δ
    const kindOnlySummary = combineGroupVerdicts({
      groupId: 'grp-mcp-kind',
      rows: [
        makeChild({
          run_id: 'job-mcp-kind-1',
          suite_role: 'value',
          measurement_group_roles: 'value',
          verdict: 'incomplete',
          card_verdict: 'incomplete',
          card_better: 'false',
          card_incomplete_kinds: 'mcp_replay_divergent',
          card_mcp_replay: null,
        }),
      ],
    });
    const kindOnlyHtml = renderToStaticMarkup(<MeasurementGroupCard summary={kindOnlySummary} />);
    expect(kindOnlyHtml).toContain('Replay divergence: Incomplete');
    expect(kindOnlyHtml).not.toContain('Value Δ =');
  });
});
