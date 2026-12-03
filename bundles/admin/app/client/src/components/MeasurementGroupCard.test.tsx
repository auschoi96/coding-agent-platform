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
  HIGH_INVALID_TRIAL_WARNING,
  ON_CHANGE_CROSS_TIME_CAVEAT,
  combineGroupVerdicts,
  type MeasurementGroupChildRow,
} from '../../../shared/measurement-group';
import { MeasurementGroupCard } from './MeasurementGroupCard';

function makeChild(overrides: Partial<MeasurementGroupChildRow> = {}): MeasurementGroupChildRow {
  return {
    run_id: 'job-2001',
    suite: 'suites/value-random-16.yaml',
    suite_role: 'value',
    measurement_group: 'grp-ui-1',
    launch_mode: 'measure_first',
    pre_registered_claim: 'better',
    planned_power: '0.65',
    guard_catch_15pt: '0.82',
    sample_seed: '77',
    sample_draws: '2',
    verdict: 'improvement',
    card_verdict: 'safe',
    card_better: 'true',
    card_margin: '0.10',
    card_broken: 'no',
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

describe('MeasurementGroupCard (E8 v2 §3 UI contract)', () => {
  it('renders all 3 lines with points units, frame, re-draw warning, low-power note, guard clear (never Safe), diagnostic Moved (never improved), and >10% invalid-trial warning', () => {
    const summary = combineGroupVerdicts({
      groupId: 'grp-ui-1',
      rows: [
        makeChild({ run_id: 'job-val-1', suite_role: 'value', launch_mode: 'on_change' }),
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
    expect(html).toContain('P(false approve)');
    expect(html).toContain('P(false block)');
    expect(html).toContain(HIGH_INVALID_TRIAL_WARNING);

    // Line 1 — Decision (points, never %, frame, re-draw warning, Better caveat, low power note, on-change caveat)
    const decisionSlice = html.slice(html.indexOf('1. Decision (value):'), html.indexOf('2. Guard:'));
    expect(decisionSlice).toContain('Value Δ = +14.0 points [+3.2, +24.8]');
    expect(decisionSlice).toContain('proved tasks sampled from your offline-testable sessions');
    expect(decisionSlice).toContain('seed 77; 2 draws');
    expect(decisionSlice).toContain('2 draws recorded for this value suite');
    expect(decisionSlice).toContain(BETTER_INTERVAL_CAVEAT);
    expect(decisionSlice).toContain('a Better here repeats with probability about 0.65 (65%).');
    expect(decisionSlice).toContain(ON_CHANGE_CROSS_TIME_CAVEAT);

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

  it('enforces no-peeking while any child is running: renders zero provisional verdicts on Lines 1–3', () => {
    const running = combineGroupVerdicts({
      groupId: 'grp-run',
      rows: [
        makeChild({ run_id: 'job-v', suite_role: 'value', measurement_group_roles: 'value,guard' }),
        makeChild({ run_id: 'job-g', suite_role: 'guard', status: 'running' }),
      ],
    });
    const html = renderToStaticMarkup(<MeasurementGroupCard summary={running} />);
    expect(html).toContain('No provisional verdict is shown until every child suite finishes (no peeking).');
    expect(html).not.toContain('1. Decision (value):');
    expect(html).not.toContain('Value Δ =');
  });

  it('renders No decision when value suite is absent, Blocks approval on guard Worse, and exact stats tie notices', () => {
    const guardWorseNoValue = combineGroupVerdicts({
      groupId: 'grp-guard-block',
      rows: [
        makeChild({
          run_id: 'job-g-worse',
          suite_role: 'guard',
          verdict: 'regression',
          card_verdict: 'worse',
          card_better: 'false',
          delta: -0.18,
          ci_low: -0.3,
          ci_high: -0.06,
          reasons: ['easy anchor dropped'],
          valid_trials: 40,
          excluded_trials: 0,
        }),
      ],
    });
    const htmlBlock = renderToStaticMarkup(<MeasurementGroupCard summary={guardWorseNoValue} />);
    expect(htmlBlock).toContain('No decision');
    expect(htmlBlock).toContain('Blocks approval');
    expect(htmlBlock).toContain('Guard Δ = -18.0 points [-30.0, -6.0]');
    expect(htmlBlock).toContain('easy anchor dropped');

    const midTieSummary = combineGroupVerdicts({
      groupId: 'grp-mid-tie',
      rows: [
        makeChild({
          run_id: 'job-v-tie',
          suite_role: 'value',
          verdict: 'no_detectable_change',
          card_verdict: 'inconclusive',
          card_better: 'false',
          delta: 0,
          ci_low: 0,
          ci_high: 0,
          card_tie_kind: 'mid_tie',
          card_tie_task: 't-mid',
          card_tie_score: '3/5',
          valid_trials: 25,
          excluded_trials: 0,
        }),
      ],
    });
    const htmlTie = renderToStaticMarkup(<MeasurementGroupCard summary={midTieSummary} />);
    expect(htmlTie).toContain(
      'No task changed. Task t-mid sits mid-range (3/5 both times), and with no spread the gate can&#x27;t bound a drop there. More attempts or tasks would resolve it.'
    );
  });
});
