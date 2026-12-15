import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Badge: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <span {...rest}>{children}</span>,
  Card: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <div {...rest}>{children}</div>,
  CardContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  CardHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
  Table: ({ children }: { children?: ReactNode }) => <table>{children}</table>,
  TableBody: ({ children }: { children?: ReactNode }) => <tbody>{children}</tbody>,
  TableCell: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <td {...rest}>{children}</td>,
  TableHead: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <th {...rest}>{children}</th>,
  TableHeader: ({ children }: { children?: ReactNode }) => <thead>{children}</thead>,
  TableRow: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <tr {...rest}>{children}</tr>,
}));

import { ChecksByArmMatrix } from '@/components/ChecksByArmMatrix';
import {
  buildChecksMatrixModel,
  formatCheckDiff,
  formatCheckMean,
  type ChecksMatrixArmInput,
} from '@/lib/checks-matrix';

describe('Kit §9.4 Checks (metric.*) per arm matrix', () => {
  const twoArms: ChecksMatrixArmInput[] = [
    {
      runId: 'job-ref',
      label: 'raw model',
      isReference: true,
      metrics: [
        { metric_name: 'check_alpha', avg_score: 0.08, trial_count: 40 },
        { metric_name: 'check_small', avg_score: 0.75, trial_count: 4 },
        { metric_name: 'check_tied', avg_score: 1.0, trial_count: 40 },
      ],
    },
    {
      runId: 'job-cand',
      label: 'with skill',
      isReference: false,
      metrics: [
        { metric_name: 'check_alpha', avg_score: 0.9, trial_count: 40 },
        { metric_name: 'check_small', avg_score: 0.25, trial_count: 4 },
        { metric_name: 'check_tied', avg_score: 1.0, trial_count: 40 },
      ],
    },
  ];

  it('sorts by |diff| descending, folds zero-diff checks, marks <10 trials as few trials with hollow dot, and renders Navy/Blue bars', () => {
    const model = buildChecksMatrixModel({ arms: twoArms, comparisonWithheld: false });
    expect(model.hideDifferenceColumn).toBe(false);
    expect(model.differingRows.map((r) => r.metricName)).toEqual(['check_alpha', 'check_small']);
    expect(model.zeroDiffCount).toBe(1);
    expect(model.differingRows[0].fewTrials).toBe(false);
    expect(model.differingRows[1].fewTrials).toBe(true);

    const html = renderToStaticMarkup(<ChecksByArmMatrix arms={twoArms} comparisonWithheld={false} />);
    expect(html).toContain('Report-only');
    expect(html).toContain('Differ (2)');
    expect(html).toContain('All (3)');
    expect(html).toContain('Difference from raw model');
    expect(html).toContain('0.08');
    expect(html).toContain('0.90');
    expect(html).toContain('+0.82');
    expect(html).toContain('−0.50');
    expect(html).toContain('data-testid="checks-few-trials-check_small"');
    expect(html).toContain('few trials');
    expect(html).toContain('data-hollow="true"');
    expect(html).toContain('data-hollow="false"');
    expect(html).toContain('data-arm-bar="reference"');
    expect(html).toContain('bg-primary');
    expect(html).toContain('data-arm-bar="candidate"');
    expect(html).toContain('bg-link');
    expect(html).toContain('1 check shows no difference between the arms.');
    expect(html).toContain('Show them');
    // Order: check_alpha (+0.82) before check_small (-0.50)
    expect(html.indexOf('check_alpha')).toBeLessThan(html.indexOf('check_small'));
    // Zero verdict colors on checks
    expect(html).not.toContain('bg-success');
    expect(html).not.toContain('bg-destructive');
  });

  it('omits the Difference column completely (not empty) on Incomplete comparisons while keeping descriptive arm means', () => {
    const html = renderToStaticMarkup(<ChecksByArmMatrix arms={twoArms} comparisonWithheld />);
    expect(html).toContain('descriptive, not a verdict');
    expect(html).toContain('0.08');
    expect(html).toContain('0.90');
    expect(html).not.toContain('data-testid="checks-diff-column-header"');
    expect(html).not.toContain('Difference from raw model');
    expect(html).not.toContain('+0.82');
    expect(html).not.toContain('data-testid="check-diff-dot"');
    expect(html).not.toContain('Differ (');
  });

  it('renders 95% CI bar when eval_gate_metric_cis provides ok bounds, and renders candidate selector for 3+ arms', () => {
    const threeArms: ChecksMatrixArmInput[] = [
      ...twoArms,
      {
        runId: 'job-cand-2',
        label: 'skill v2',
        isReference: false,
        metrics: [
          { metric_name: 'check_alpha', avg_score: 0.95, trial_count: 40 },
          { metric_name: 'check_small', avg_score: 0.5, trial_count: 4 },
          { metric_name: 'check_tied', avg_score: 1.0, trial_count: 40 },
        ],
      },
    ];
    const html = renderToStaticMarkup(
      <ChecksByArmMatrix
        arms={threeArms}
        comparisonWithheld={false}
        metricCis={[
          {
            run_id: 'job-cand',
            gated_at: '2026-12-10T08:00:00Z',
            metric_name: 'check_alpha',
            kind: 'rate',
            direction: 'higher',
            range_min: 0,
            range_max: 1,
            unit: null,
            metric_spec_sha256: null,
            suite_digest: null,
            arm_mean: 0.9,
            baseline_mean: 0.08,
            delta: 0.82,
            ci_low: 0.65,
            ci_high: 0.96,
            se: 0.08,
            mde: 0.2,
            n_tasks: 10,
            cand_tasks: 10,
            cand_trials: 40,
            baseline_trials: 40,
            k_min: 4,
            ci_status: 'ok',
            reason: null,
            arm: 'candidate',
            comparison: 'cmp-1',
            post_gate_hack: false,
            baseline_post_gate_hack: false,
          },
        ]}
      />
    );
    expect(html).toContain('data-testid="checks-candidate-select"');
    expect(html).toContain('skill v2');
    expect(html).toContain('data-testid="check-diff-ci-bar"');

    expect(formatCheckMean(0.081)).toBe('0.08');
    expect(formatCheckMean(null)).toBe('—');
    expect(formatCheckDiff(0.002)).toBe('0.00');
    expect(formatCheckDiff(-0.5)).toBe('−0.50');
  });

  it('skips descriptiveSuppressed (MCP-replay) arms, hides Difference when selected candidate is comparisonWithheld, and renders §10 Source & SwrBadge footer', () => {
    const suppressedModel = buildChecksMatrixModel({
      arms: twoArms.map((a) => ({ ...a, descriptiveSuppressed: true })),
      comparisonWithheld: true,
    });
    expect(suppressedModel.allRows).toEqual([]);

    const mixedModel = buildChecksMatrixModel({
      arms: [twoArms[0], { ...twoArms[1], comparisonWithheld: true }],
      comparisonWithheld: false,
    });
    expect(mixedModel.hideDifferenceColumn).toBe(true);
    expect(mixedModel.allRows.every((r) => r.diff === null)).toBe(true);

    const html = renderToStaticMarkup(
      <ChecksByArmMatrix arms={twoArms} comparisonWithheld={false} asOf="1m ago" refreshing />
    );
    expect(html).toContain('data-testid="checks-matrix-source-footer"');
    expect(html).toContain('Source: cap_evals.harbor_trials (metric.* means; report-only)');
    expect(html).toContain('1m ago');
  });
});
