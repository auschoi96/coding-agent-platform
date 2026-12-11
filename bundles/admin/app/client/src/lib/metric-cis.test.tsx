import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button') => {
    function MockUi({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) {
      const testId = typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined;
      if (tag === 'button')
        return (
          <button type="button" data-testid={testId}>
            {children}
          </button>
        );
      if (tag === 'span') return <span data-testid={testId}>{children}</span>;
      return <div data-testid={testId}>{children}</div>;
    }
    return MockUi;
  };
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    Badge: passthrough('span'),
    Button: passthrough('button'),
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    Table: passthrough('div'),
    TableBody: passthrough('div'),
    TableCell: passthrough('div'),
    TableHead: passthrough('div'),
    TableHeader: passthrough('div'),
    TableRow: passthrough('div'),
    CardDescription: passthrough('div'),
    CardFooter: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Popover: passthrough('div'),
    PopoverContent: passthrough('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  };
});

import { MeasurementDetailView, type MeasurementDetailRow } from '@/components/MeasurementDetailView';
import { SWR_ALLOWED_QUERY_KEYS } from '@/lib/swr-cache';
import {
  CONTINUOUS_KIND_BADGE_TOOLTIP,
  formatMetricCiSummary,
  formatMetricDelta,
  formatMetricValue,
  IN_CONTAINER_PROVENANCE_NOTE,
  KNOWN_METRIC_CI_STATUSES,
  metricKindBadge,
  metricKindBadgeTooltip,
  metricProvenanceNote,
  metricToneClass,
  normalizeMetricCiStatus,
  type GateMetricCiRow,
} from '@/lib/metric-cis';

const QUERIES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '../../../config/queries');

function makeMetricRow(overrides: Partial<GateMetricCiRow> = {}): GateMetricCiRow {
  return {
    run_id: 'job-200',
    gated_at: '2026-12-09T04:00:00Z',
    metric_name: 'tm_score',
    kind: 'continuous',
    direction: 'higher_is_better',
    range_min: 0,
    range_max: 1,
    unit: null,
    metric_spec_sha256: 'a'.repeat(64),
    suite_digest: 'b'.repeat(64),
    arm_mean: 0.78,
    baseline_mean: 0.6,
    delta: 0.18,
    ci_low: 0.06,
    ci_high: 0.3,
    se: 0.04,
    mde: 0.12,
    n_tasks: 8,
    cand_tasks: 8,
    cand_trials: 40,
    baseline_trials: 40,
    k_min: 5,
    ci_status: 'ok',
    reason: null,
    arm: 'cand_v2',
    comparison: 'job-199',
    ...overrides,
  };
}

describe('metric-cis (A3b per-metric paired 95% CIs SQL contract, formatting, and UI)', () => {
  it('SQL contract: eval_gate_metric_cis.obo.sql INNER JOINs latest_gate on (run_id, gated_at), suppresses post-gate hacks, bounds history, and is SWR-allowlisted', () => {
    const sql = readFileSync(resolve(QUERIES_DIR, 'eval_gate_metric_cis.obo.sql'), 'utf8');
    const latestGateJoins = sql.match(/INNER\s+JOIN\s+latest_gate\s+lg/gi) ?? [];
    const gatedAtMatches = sql.match(/lg\.gated_at\s*=\s*m\.gated_at/gi) ?? [];
    expect(latestGateJoins.length).toBeGreaterThanOrEqual(2);
    expect(gatedAtMatches.length).toBe(latestGateJoins.length);
    expect(sql).toMatch(/lg\.run_id\s*=\s*m\.run_id/i);
    expect(sql).toContain("'.cap_evals.harbor_gate_metric_results'");
    expect(sql).toContain("'.cap_evals.harbor_integrity'");
    expect(sql).toMatch(/li\.verdict\s*=\s*'hack'/i);
    expect(sql).toMatch(/lrh\.latest_hack_at\s*>\s*lg\.gated_at/i);
    expect(sql).toMatch(/ARRAY_CONTAINS\s*\(\s*COALESCE\s*\(\s*m\.baseline_run_ids/i);
    expect(sql).toMatch(/brh\.latest_hack_at\s*>\s*lg\.gated_at/i);
    expect(sql).toContain('integrity verdict changed after gating');
    expect(sql).toContain('integrity verdict of a baseline run changed after gating');
    expect(sql).toContain('baseline_post_gate_hack');
    expect(sql).toMatch(/\bLIMIT\s+\d+/i);
    expect(sql).toContain('m.unit');
    expect(sql).toContain('m.ci_status');
    expect(SWR_ALLOWED_QUERY_KEYS.has('eval_gate_metric_cis')).toBe(true);

    const presenceSql = readFileSync(resolve(QUERIES_DIR, 'value_table_presence.obo.sql'), 'utf8');
    expect(presenceSql).toContain("'harbor_gate_metric_results'");
  });

  it('maps metric kind badges neutrally and fails closed on unknown kind, post-gate hack, or empty labels', () => {
    expect(metricKindBadge('gating')).toBe('Gating component');
    expect(metricKindBadge('side')).toBe('Report-only');
    expect(metricKindBadge('continuous')).toBe('Continuous');
    expect(metricKindBadge(null)).toBeNull();
    expect(metricKindBadge('')).toBeNull();
    expect(metricKindBadge('unrecognized_kind')).toBe('Unknown kind');

    expect(metricKindBadgeTooltip('continuous')).toBe(CONTINUOUS_KIND_BADGE_TOOLTIP);
    expect(CONTINUOUS_KIND_BADGE_TOOLTIP).toBe("doesn't gate the pass/fail reward");
    expect(metricKindBadgeTooltip('gating')).toBeNull();
    expect(metricKindBadgeTooltip('side')).toBeNull();
    expect(metricKindBadgeTooltip(null)).toBeNull();
    expect(metricKindBadgeTooltip('unrecognized_kind')).toBeNull();

    expect(metricProvenanceNote('in-container')).toBe(IN_CONTAINER_PROVENANCE_NOTE);
    expect(IN_CONTAINER_PROVENANCE_NOTE).toBe('measured inside the task container, not tamper-proof');
    expect(metricProvenanceNote(null)).toBeNull();
    expect(metricProvenanceNote(undefined)).toBeNull();
    expect(metricProvenanceNote('verifier')).toBeNull();

    // Unknown kind fails closed even when ci_status is ok and numbers are present
    const badKind = formatMetricCiSummary(makeMetricRow({ kind: 'unrecognized_kind' }));
    expect(badKind.status).toBe('unknown');
    expect(badKind.kindBadge).toBe('Unknown kind');
    expect(badKind.beforeAfterText).toBeNull();
    expect(badKind.effectText).toContain('Unavailable (unrecognized metric kind)');
    expect(badKind.effectText).not.toContain('+18.0');
    expect(badKind.tone).toBe('warn');

    // Post-gate hack on candidate run fails closed to suppressed with exact reason even if raw row had ci_status='ok'
    const postHack = formatMetricCiSummary(makeMetricRow({ ci_status: 'ok', post_gate_hack: true }));
    expect(postHack.status).toBe('suppressed');
    expect(postHack.beforeAfterText).toBeNull();
    expect(postHack.effectText).toBe('Suppressed (integrity verdict changed after gating)');
    expect(postHack.tone).toBe('warn');

    // Post-gate hack on a BASELINE run fails closed to suppressed with baseline reason even if raw row had ci_status='ok'
    const basePostHack = formatMetricCiSummary(makeMetricRow({ ci_status: 'ok', baseline_post_gate_hack: true }));
    expect(basePostHack.status).toBe('suppressed');
    expect(basePostHack.beforeAfterText).toBeNull();
    expect(basePostHack.effectText).toBe('Suppressed (integrity verdict of a baseline run changed after gating)');
    expect(basePostHack.tone).toBe('warn');

    // Claim-eligibility tone bar (reusing MIN_INFORMATIVE_TASKS_FOR_SAFE_VALUE_CLAIM = 5):
    // below 5 tasks stays neutral for both positive and negative CIs; >= 5 tasks colors good/bad.
    const smallPos = formatMetricCiSummary(makeMetricRow({ n_tasks: 4, ci_low: 0.1, ci_high: 0.3 }));
    expect(smallPos.status).toBe('ok');
    expect(smallPos.tone).toBe('neutral');
    expect(metricToneClass(smallPos.tone)).toBe('text-muted-foreground');
    expect(smallPos.multiplicityNote).toBe('per metric, not adjusted for multiple metrics');

    const smallNeg = formatMetricCiSummary(makeMetricRow({ n_tasks: 4, delta: -0.2, ci_low: -0.3, ci_high: -0.1 }));
    expect(smallNeg.status).toBe('ok');
    expect(smallNeg.tone).toBe('neutral');

    const atBarPos = formatMetricCiSummary(makeMetricRow({ n_tasks: 5, ci_low: 0.1, ci_high: 0.3 }));
    expect(atBarPos.tone).toBe('good');
    const atBarNeg = formatMetricCiSummary(makeMetricRow({ n_tasks: 5, delta: -0.2, ci_low: -0.3, ci_high: -0.1 }));
    expect(atBarNeg.tone).toBe('bad');

    // Empty labels ({} -> arm: null, comparison: null) format cleanly with zero error
    const emptyLabels = formatMetricCiSummary(makeMetricRow({ arm: null, comparison: null }));
    expect(emptyLabels.status).toBe('ok');
    expect(emptyLabels.effectText).toBe('+18.0 pp [+6.0, +30.0 pp]');
    expect(metricToneClass(emptyLabels.tone)).toBe('text-success');
  });

  it('formats [0, 1] metrics as %, raw units with declared unit otherwise, and keeps lower_is_better delta raw with arrow', () => {
    // 1. Structure-prediction [0, 1] TM-score -> % and pp, neutral 'Continuous' badge
    const tm = formatMetricCiSummary(makeMetricRow());
    expect(tm.status).toBe('ok');
    expect(tm.kindBadge).toBe('Continuous');
    expect(tm.directionHint).toBeNull();
    expect(tm.beforeAfterText).toBe('60.0% → 78.0%');
    expect(tm.effectText).toBe('+18.0 pp [+6.0, +30.0 pp]');
    expect(tm.sampleText).toBe('n=8 tasks · k≥5 · 40 trials');
    expect(tm.tone).toBe('good');

    // 2. Lower-is-better [0, 1] metric -> raw negative delta (never flipped), arrow shown, negative CI is 'good'
    const clash = formatMetricCiSummary(
      makeMetricRow({
        metric_name: 'clash_rate',
        kind: 'gating',
        direction: 'lower_is_better',
        arm_mean: 0.12,
        baseline_mean: 0.32,
        delta: -0.2,
        ci_low: -0.31,
        ci_high: -0.09,
      })
    );
    expect(clash.kindBadge).toBe('Gating component');
    expect(clash.directionHint).toBe('↓ lower is better');
    expect(clash.beforeAfterText).toBe('32.0% → 12.0%');
    expect(clash.effectText).toBe('−20.0 pp [−31.0, −9.0 pp]');
    expect(clash.tone).toBe('good');

    // 3. Non-[0, 1] metric in Ångströms -> raw unit formatting helpers + unsupported_range status
    expect(formatMetricValue(1.85, 0, 20, 'Å')).toBe('1.85 Å');
    expect(formatMetricDelta(-1.35, 0, 20, 'Å')).toBe('−1.35 Å');
    const rmsd = formatMetricCiSummary(
      makeMetricRow({
        metric_name: 'rmsd_angstrom',
        direction: 'lower_is_better',
        range_min: 0,
        range_max: 20,
        unit: 'Å',
        arm_mean: null,
        baseline_mean: null,
        delta: null,
        ci_low: null,
        ci_high: null,
        se: null,
        mde: null,
        ci_status: 'unsupported_range',
        reason: 'range [0, 20] is not [0, 1]',
      })
    );
    expect(rmsd.status).toBe('unsupported_range');
    expect(rmsd.directionHint).toBe('↓ lower is better');
    expect(rmsd.beforeAfterText).toBeNull();
    expect(rmsd.effectText).toBe('Range [0, 20] Å — CI unsupported');
  });

  it('handles all 8 ci_status values and FAILS CLOSED on any unknown ci_status', () => {
    expect(KNOWN_METRIC_CI_STATUSES.size).toBe(8);

    const tie = formatMetricCiSummary(
      makeMetricRow({
        ci_status: 'zero_variance_tie',
        arm_mean: 1,
        baseline_mean: 1,
        delta: 0,
        ci_low: null,
        ci_high: null,
        se: 0,
        mde: 0,
      })
    );
    expect(tie.effectText).toContain('no cross-task variance');
    expect(tie.effectText).not.toContain('[');

    const single = formatMetricCiSummary(
      makeMetricRow({
        ci_status: 'single_task',
        n_tasks: 1,
        cand_tasks: 1,
        cand_trials: 5,
        delta: 0.25,
        ci_low: null,
        ci_high: null,
      })
    );
    expect(single.sampleText).toContain('n=1 task');
    expect(single.effectText).toContain('single-task delta, no cross-task CI');

    const noBase = formatMetricCiSummary(
      makeMetricRow({
        ci_status: 'no_baseline',
        n_tasks: 0,
        cand_tasks: 4,
        baseline_mean: null,
        delta: null,
        ci_low: null,
        ci_high: null,
      })
    );
    expect(noBase.beforeAfterText).toBe('78.0%');
    expect(noBase.effectText).toContain('No baseline yet');

    const sup = formatMetricCiSummary(
      makeMetricRow({
        ci_status: 'suppressed',
        reason: 'hack',
        arm_mean: null,
        baseline_mean: null,
        delta: null,
        ci_low: null,
        ci_high: null,
      })
    );
    expect(sup.beforeAfterText).toBeNull();
    expect(sup.effectText).toBe('Suppressed (hack)');

    const mixed = formatMetricCiSummary(
      makeMetricRow({
        ci_status: 'mixed_declaration',
        kind: null,
        direction: null,
        range_min: null,
        range_max: null,
        unit: null,
        arm_mean: null,
        baseline_mean: null,
        delta: null,
        ci_low: null,
        ci_high: null,
      })
    );
    expect(mixed.beforeAfterText).toBeNull();
    expect(mixed.effectText).toContain('Mixed metric declarations');

    const oor = formatMetricCiSummary(
      makeMetricRow({
        ci_status: 'out_of_range',
        arm_mean: null,
        baseline_mean: null,
        delta: null,
        ci_low: null,
        ci_high: null,
      })
    );
    expect(oor.beforeAfterText).toBeNull();
    expect(oor.effectText).toContain('Out-of-range');

    // Fail closed on unknown ci_status (even if numeric columns happen to be non-null!)
    expect(normalizeMetricCiStatus('future_status_v99')).toBe('unknown');
    const unknown = formatMetricCiSummary(makeMetricRow({ ci_status: 'future_status_v99' }));
    expect(unknown.status).toBe('unknown');
    expect(unknown.beforeAfterText).toBeNull();
    expect(unknown.effectText).toContain('Unavailable');
    expect(unknown.effectText).not.toContain('+18.0');
  });

  it('renders paired per-metric CIs inside MeasurementDetailView (and suppresses on Incomplete)', () => {
    const baseDetailRow: MeasurementDetailRow = {
      run_id: 'job-200',
      harness: 'claude-code',
      model: 'cat.cap_gateway.coding_default',
      variant: null,
      suite: 'suites/fold.yaml',
      trigger: 'one_time',
      verdict: 'improvement',
      reasons: [],
      mde: 0.1,
      pass_at_1: 0.85,
      baseline_pass_at_1: 0.7,
      delta: 0.15,
      ci_low: 0.05,
      ci_high: 0.25,
      tasks: 8,
      stable_tasks_broken: [],
      valid_trials: 40,
      excluded_trials: 0,
      est_list_cost_per_success: null,
      gated_at: '2026-12-09T04:00:00Z',
      card_verdict: 'safe',
      card_better: 'true',
      card_costs_more: null,
      card_margin: '0.1',
    };

    const metricCis: GateMetricCiRow[] = [
      makeMetricRow({ metric_name: 'tm_score', kind: 'continuous' }),
      makeMetricRow({
        metric_name: 'rmsd_angstrom',
        direction: 'lower_is_better',
        range_min: 0,
        range_max: 20,
        unit: 'Å',
        arm_mean: null,
        baseline_mean: null,
        delta: null,
        ci_low: null,
        ci_high: null,
        ci_status: 'unsupported_range',
      }),
      makeMetricRow({ metric_name: 'mystery_status', ci_status: 'unrecognized_enum' }),
    ];

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={baseDetailRow}
          metricCis={metricCis}
          promotable={false}
          canMeasureAgain={false}
          onBack={() => {}}
          onMeasureAgain={() => {}}
          onProposeChange={() => {}}
        />
      </MemoryRouter>
    );

    // Cut 1 & Cut 6: paired per-metric CIs render ONCE inside What else changed without `metric.` prefix (no duplicate chip block under Measurement details).
    expect(html).toContain('data-testid="r1-what-else-changed"');
    expect(html).toContain('data-testid="r1-measure-metric:tm_score"');
    expect(html).toContain('>tm_score<');
    expect(html).not.toContain('metric.tm_score');
    expect(html).toContain('Continuous');
    expect(html).not.toContain('measured inside the task container, not tamper-proof');
    expect(html).toContain('+18.0 pp [+6.0, +30.0 pp]');
    expect(html).toContain('n=8 tasks · k≥5 · 40 trials');
    expect(html).toContain('per metric, not adjusted for multiple metrics');
    expect(html).toContain('data-testid="r1-measure-metric:rmsd_angstrom"');
    expect(html).toContain('↓ lower is better');
    expect(html).toContain('Range [0, 20] Å — CI unsupported');
    expect(html).toContain('data-testid="r1-measure-metric:mystery_status"');
    expect(html).toContain('Unavailable (unrecognized CI status)');

    // Post-gate hack suppresses the metric CI even when the gate row itself wasn't re-gated yet
    const postHackHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={baseDetailRow}
          metricCis={[makeMetricRow({ metric_name: 'tm_score', post_gate_hack: true })]}
          promotable={false}
          canMeasureAgain={false}
          onBack={() => {}}
          onMeasureAgain={() => {}}
          onProposeChange={() => {}}
        />
      </MemoryRouter>
    );
    expect(postHackHtml).toContain('Suppressed (integrity verdict changed after gating)');
    expect(postHackHtml).not.toContain('+18.0 pp');

    // Baseline post-gate hack suppresses too
    const basePostHackHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={baseDetailRow}
          metricCis={[makeMetricRow({ metric_name: 'tm_score', baseline_post_gate_hack: true })]}
          promotable={false}
          canMeasureAgain={false}
          onBack={() => {}}
          onMeasureAgain={() => {}}
          onProposeChange={() => {}}
        />
      </MemoryRouter>
    );
    expect(basePostHackHtml).toContain('Suppressed (integrity verdict of a baseline run changed after gating)');
    expect(basePostHackHtml).not.toContain('+18.0 pp');

    // Row carrying provenance: 'in-container' surfaces the tamper-proof caution note; non-continuous badge has no continuous tooltip
    const inContainerHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={baseDetailRow}
          metricCis={[makeMetricRow({ metric_name: 'tm_score', kind: 'gating', provenance: 'in-container' })]}
          promotable={false}
          canMeasureAgain={false}
          onBack={() => {}}
          onMeasureAgain={() => {}}
          onProposeChange={() => {}}
        />
      </MemoryRouter>
    );
    expect(inContainerHtml).toContain('measured inside the task container, not tamper-proof');
    expect(inContainerHtml).not.toContain('title="doesn&#x27;t gate the pass/fail reward"');

    // Incomplete gate row suppresses metric CIs too
    const incompleteHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={{ ...baseDetailRow, verdict: 'incomplete', card_verdict: 'incomplete', card_better: 'false' }}
          metricCis={metricCis}
          promotable={false}
          canMeasureAgain={false}
          onBack={() => {}}
          onMeasureAgain={() => {}}
          onProposeChange={() => {}}
        />
      </MemoryRouter>
    );
    expect(incompleteHtml).not.toContain('+18.0 pp');
    expect(incompleteHtml).not.toContain('r1-measure-metric:tm_score');
  });
});
