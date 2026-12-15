import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { GateMetricCiRow } from '@/lib/metric-cis';
import type { MeasurementDetailArmEntry } from '@/components/MeasurementDetailView';
import { VersionMetricCoverage } from '@/components/VersionMetricCoverage';

const a = 'a'.repeat(64),
  b = 'b'.repeat(64);
function arm(runId: string, overrides: Partial<GateMetricCiRow> = {}): MeasurementDetailArmEntry {
  const metric: GateMetricCiRow = {
    run_id: runId,
    gated_at: '2026-12-01',
    metric_name: 'response_time',
    kind: 'continuous',
    direction: 'lower_is_better',
    range_min: 0,
    range_max: 1000,
    unit: 's',
    metric_spec_sha256: a,
    suite_digest: 's',
    arm_mean: null,
    baseline_mean: null,
    delta: null,
    ci_low: null,
    ci_high: null,
    se: null,
    mde: null,
    n_tasks: 0,
    cand_tasks: 1,
    cand_trials: 3,
    baseline_trials: 0,
    k_min: 1,
    ci_status: 'unsupported_range',
    reason: null,
    arm: runId,
    comparison: 'm',
    coverage_json: JSON.stringify({ eligible: 10, mean: 0.0002, task_ids: [a] }),
    ...overrides,
  };
  return {
    runId,
    isReference: false,
    label: runId,
    row: { card_arm: runId, card_comparison: 'm' } as MeasurementDetailArmEntry['row'],
    metrics: [{ metric_name: 'response_time', avg_score: 0.991, trial_count: 12 }],
    metricEvidence: [metric],
    metricState: 'ready',
  };
}
function render(left = arm('old'), right = arm('new'), withheld = false) {
  return renderToStaticMarkup(
    <VersionMetricCoverage left={left} right={right} leftName="Old" rightName="New" suite="s" withheld={withheld} />
  );
}
describe('Customer metric coverage', () => {
  it.each([
    [11, 100],
    [15, 1000],
    [11, 0.1],
  ])('accepts %i observations at the upper bound %f', (count, bound) => {
    const withMean = (mean: number) =>
      arm('old', {
        range_max: bound,
        cand_trials: count,
        coverage_json: JSON.stringify({ eligible: count, mean, task_ids: [a] }),
      });
    expect(render(withMean(bound + Number.EPSILON * bound))).toContain(`${count}/${count} trials`);
    expect(render(withMean(-1e-13))).toContain(`${count}/${count} trials`);
    expect(render(withMean(bound + 1e-8))).toContain('Inconsistent metric evidence');
    expect(render(withMean(-1e-8))).toContain('Inconsistent metric evidence');
  });
  it('keeps small nonzero scores, units, direction and counts on the same eligible population', () => {
    const html = render();
    expect(html).toContain('0.0002 s · 3/10 trials · lower is better');
    expect(html).toContain('1 shared task');
    expect(html).not.toContain('0.991');
  });
  it.each([{ unit: 'ms' }, { direction: 'higher_is_better' }, { metric_spec_sha256: b }, { kind: 'side' }])(
    'refuses mismatched definitions %o',
    (change) => {
      const html = render(arm('old'), arm('new', change));
      expect(html).toContain('Different definitions');
      expect(html).not.toContain('1 shared task');
    }
  );
  it('leaves coverage unresolved when a silent task has an incompatible declaration', () => {
    const conflict = JSON.stringify({ conflict: true, mean: null, eligible: null, task_ids: null });
    const html = render(arm('old', { coverage_json: conflict }));
    expect(html).toContain('Conflicting definitions on tasks without observations');
    expect(html).not.toContain('1 shared task');
  });
  it('distinguishes equal counts on disjoint tasks from full overlap', () => {
    expect(
      render(arm('old'), arm('new', { coverage_json: JSON.stringify({ eligible: 10, mean: 0, task_ids: [b] }) }))
    ).toContain('No shared tasks');
  });
  it('distinguishes unobserved, zero and unknown scope', () => {
    const empty = arm('old', {
      cand_tasks: 0,
      cand_trials: 0,
      coverage_json: JSON.stringify({ eligible: 10, mean: null, task_ids: [] }),
    });
    const html = render(
      empty,
      arm('new', { coverage_json: JSON.stringify({ eligible: null, mean: 0, task_ids: [a] }) })
    );
    expect(html).toContain('No score · 0/10 trials');
    expect(html).toContain('0 s · 3/? trials');
    expect(html).toContain('Eligibility or definition unverified');
  });
  it.each([
    { ci_status: 'suppressed' },
    { post_gate_hack: true },
    { baseline_post_gate_hack: true },
    { comparison: 'other' },
    { suite_digest: 'other' },
    { coverage_json: 'oops' },
    { cand_trials: 11 },
  ])('never falls back to raw data after withholding %o', (change) => {
    const html = render(arm('old', change), arm('new', change));
    expect(html).toContain('Withheld');
    expect(html).not.toMatch(/0.0002|0.991/);
  });
  it('separates failed or loading queries from empty results and drops stale values', () => {
    const old = arm('old');
    const failed = render({ ...old, metricState: 'error' });
    expect(failed).toContain('could not be loaded');
    expect(failed).not.toMatch(/0.0002|0.991/);
    expect(render({ ...old, metricState: 'loading' })).toContain('Loading customer metrics');
    expect(render(old, arm('new'), true)).toContain('metrics withheld');
    const empty = { ...old, metricEvidence: [], metrics: [] };
    expect(render(empty, empty)).toContain('No customer metrics reported');
    expect(render({ ...empty, metricState: 'limited' }, empty)).toContain('Coverage is unknown');
  });
});
