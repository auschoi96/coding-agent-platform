import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}>{children}</div>
  ),
  AlertDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Button: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
  Card: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}>{children}</div>
  ),
  CardContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
  Popover: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Skeleton: () => <div />,
  Tooltip: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TooltipContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TooltipTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

import { AttemptsExplainerBlock } from './AttemptsExplainerBlock';
import { MeasurementDetailView, type MeasurementDetailRow } from './MeasurementDetailView';
import { MeasurementGroupCard } from './MeasurementGroupCard';
import { ValueHeadlineCard } from './ValueHeadlineCard';
import { buildValueHeadlineModel } from '@/lib/value-headline';
import { combineGroupVerdicts } from '../../../shared/measurement-group';

describe('AttemptsExplainerBlock', () => {
  it('renders tasks × attempts, expected ±range, smallest confirmable lift, hygiene floor, and tasks-vs-attempts takeaway', () => {
    const html = renderToStaticMarkup(
      <AttemptsExplainerBlock
        input={{
          tasks: 10,
          attempts: 4,
          basePassRate: 0.8,
        }}
      />
    );
    expect(html).toContain('Why this many attempts');
    expect(html).toContain('10 tasks × 4 attempts = 40 per arm');
    expect(html).toContain('±17.5 pts (at 80% base pass rate)');
    expect(html).toContain('25.1 pts (80% power)');
    expect(html).toContain('Hygiene floor met (40 ≥ 36 per arm)');
    expect(html).toContain('data-hygiene-met="true"');
    expect(html).toContain('Adding tasks narrows the range faster than adding attempts.');
    expect(html).not.toContain('MDE caveat:');
  });

  it('flags suites below the 36-trial hygiene floor and renders the Q-4 MDE caveat when > 30% of tasks saturate', () => {
    const html = renderToStaticMarkup(
      <AttemptsExplainerBlock
        input={{
          tasks: 6,
          attempts: 4,
          basePassRate: 0.5,
          measuredMde: 0.19,
          cardInformativeTasks: '3 of 6',
        }}
      />
    );
    expect(html).toContain('data-hygiene-met="false"');
    expect(html).toContain('Below hygiene floor (24 &lt; 36 per arm');
    expect(html).toContain('19.0 pts (measured MDE)');
    expect(html).toContain('MDE caveat: 3 of 6 tasks sat at 0/k or k/k on both arms (3 of 6 informative)');
  });

  it('handles boundary pass rates without printing ±0.0 pts and hides measured MDE when suppressed', () => {
    const boundaryHtml = renderToStaticMarkup(
      <AttemptsExplainerBlock
        input={{
          tasks: 10,
          attempts: 4,
          basePassRate: 1.0,
        }}
      />
    );
    expect(boundaryHtml).toContain('unavailable at 100% boundary pass rate');
    expect(boundaryHtml).not.toContain('±0.0 pts');

    const suppressedHtml = renderToStaticMarkup(
      <AttemptsExplainerBlock
        input={{
          tasks: 10,
          validTrials: 40,
          basePassRate: 0.8,
          measuredMde: 0.111,
          suppressMeasuredEffect: true,
        }}
      />
    );
    expect(suppressedHtml).not.toContain('11.1 pts');
    expect(suppressedHtml).toContain('25.1 pts (80% power)');

    expect(renderToStaticMarkup(<AttemptsExplainerBlock input={{ tasks: null, attempts: null }} />)).toBe('');
  });

  it('renders on MeasurementDetailView, MeasurementGroupCard, and ValueHeadlineCard gate surfaces', () => {
    const detailRow: MeasurementDetailRow = {
      run_id: 'job-9001',
      harness: 'claude-code',
      model: 'test_cat.cap_gateway.coding_default',
      variant: 'candidate',
      suite: 'suites/own-work.yaml',
      trigger: 'one_time',
      verdict: 'no_detectable_change',
      reasons: [],
      mde: 0.145,
      pass_at_1: 0.78,
      baseline_pass_at_1: 0.75,
      delta: 0.03,
      ci_low: -0.08,
      ci_high: 0.14,
      tasks: 12,
      stable_tasks_broken: 0,
      valid_trials: 48,
      excluded_trials: 0,
      est_list_cost_per_success: 1.2,
      gated_at: '2026-12-09T12:00:00Z',
      card_verdict: 'safe',
      card_better: 'false',
      card_costs_more: null,
      card_margin: '0.10',
      card_informative_tasks: '7 of 12',
    };

    const detailHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={detailRow}
          promotable
          canMeasureAgain
          onBack={() => undefined}
          onMeasureAgain={() => undefined}
          onProposeChange={() => undefined}
        />
      </MemoryRouter>
    );
    expect(detailHtml).toContain('data-testid="measurement-detail-attempts-explainer"');
    expect(detailHtml).toContain('12 tasks × 4 attempts = 48 per arm');
    expect(detailHtml).toContain('14.5 pts (measured MDE)');
    expect(detailHtml).toContain('MDE caveat: 5 of 12 tasks sat at 0/k or k/k on both arms (7 of 12 informative)');
    expect(detailHtml).toContain('Adding tasks narrows the range faster than adding attempts.');

    const group = combineGroupVerdicts({
      groupId: 'grp-9001',
      rows: [
        {
          run_id: 'job-9001',
          suite: 'suites/own-work.yaml',
          suite_role: 'value',
          measurement_group: 'grp-9001',
          measurement_group_roles: 'value,guard',
          launch_mode: 'measure_first',
          pre_registered_claim: 'better',
          verdict: 'improvement',
          card_verdict: 'safe',
          card_better: 'true',
          card_margin: '0.10',
          card_informative_tasks: '10 of 12',
          mde: 0.125,
          pass_at_1: 0.82,
          baseline_pass_at_1: 0.7,
          delta: 0.12,
          ci_low: 0.03,
          ci_high: 0.21,
          tasks: 12,
          valid_trials: 48,
          excluded_trials: 0,
          sample_seed: 'seed-1',
          sample_draws: 1,
        },
        {
          run_id: 'job-9002',
          suite: 'suites/guard.yaml',
          suite_role: 'guard',
          measurement_group: 'grp-9001',
          measurement_group_roles: 'value,guard',
          launch_mode: 'measure_first',
          verdict: 'no_breakage',
          card_verdict: 'no_breakage',
          tasks: 10,
          valid_trials: 40,
          excluded_trials: 0,
        },
      ],
    });
    const groupHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementGroupCard summary={group} />
      </MemoryRouter>
    );
    expect(groupHtml).toContain('data-testid="measurement-group-value-attempts-explainer"');
    expect(groupHtml).toContain('12 tasks × 4 attempts = 48 per arm');
    expect(groupHtml).toContain('12.5 pts (measured MDE)');

    const headlineModel = buildValueHeadlineModel({
      gateRows: [
        {
          suite: 'envs/prod/suites/team-work.yaml',
          suite_slug: 'team-work',
          run_id: 'job-9001',
          verdict: 'improvement',
          pass_at_1: 0.85,
          baseline_pass_at_1: 0.72,
          delta: 0.13,
          ci_low: 0.04,
          ci_high: 0.22,
          mde: 0.118,
          est_list_cost_per_success: 1.5,
          gated_at: '2026-12-09T12:00:00Z',
          valid_trials: 50,
          tasks: 10,
          suite_role: 'value',
          launch_mode: 'measure_first',
          sample_seed: 'seed-9001',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          card_margin: '0.10',
          card_informative_tasks: '8 of 10',
          p50_sec: 45,
          trial_count: 50,
        },
      ],
      workTypeChipsBySlug: new Map([['team-work', ['feature work']]]),
      linkedChangeByRunId: new Map(),
    });
    const headlineHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValueHeadlineCard model={headlineModel} loading={false} />
      </MemoryRouter>
    );
    expect(headlineHtml).toContain('data-testid="value-headline-attempts-explainer-team-work"');
    expect(headlineHtml).toContain('10 tasks × 5 attempts = 50 per arm');
    expect(headlineHtml).toContain('11.8 pts (measured MDE)');
  });
});
