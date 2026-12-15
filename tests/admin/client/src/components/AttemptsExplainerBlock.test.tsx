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
  CardFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
  Table: ({ children }: { children?: ReactNode }) => <table>{children}</table>,
  TableBody: ({ children }: { children?: ReactNode }) => <tbody>{children}</tbody>,
  TableCell: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <td {...rest}>{children}</td>,
  TableHead: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <th {...rest}>{children}</th>,
  TableHeader: ({ children }: { children?: ReactNode }) => <thead>{children}</thead>,
  TableRow: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <tr {...rest}>{children}</tr>,
  Popover: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Skeleton: () => <div />,
  Tooltip: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TooltipContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TooltipTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

import { AttemptsExplainerBlock } from '@/components/AttemptsExplainerBlock';
import { MeasurementDetailView, type MeasurementDetailRow } from '@/components/MeasurementDetailView';
import { MeasurementGroupCard } from '@/components/MeasurementGroupCard';
import { ValueHeadlineCard } from '@/components/ValueHeadlineCard';
import { buildValueHeadlineModel } from '@/lib/value-headline';
import { PLANNING_ESTIMATE_NOTE } from '@app/shared/attempts-explainer';
import { combineGroupVerdicts } from '@app/shared/measurement-group';

describe('AttemptsExplainerBlock', () => {
  it('MUST-1: labels pre-run planning ±range and smallest confirmable lift with the verbatim approximation note', () => {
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
    expect(html).toContain('Expected ±range (planning estimate):');
    expect(html).toContain('±20.2 pts (at 80% base pass rate)');
    expect(html).toContain('Smallest lift it can confirm (planning estimate):');
    expect(html).toContain('27.8 pts (80% power)');
    expect(html).toContain(`data-testid="attempts-explainer-block-planning-note"`);
    expect(html).toContain(PLANNING_ESTIMATE_NOTE);
    expect(html).toContain('Enough attempts for a boundary-tie Safe check (40 ≥ 36 per arm)');
    expect(html).toContain('data-safe-floor-met="true"');
    expect(html.toLowerCase()).not.toContain('hygiene');
    expect(html).toContain(
      'Adding tasks narrows the range faster than adding attempts because each task adds a degree of freedom'
    );
    expect(html).not.toContain('MDE caveat:');
  });

  it('MUST-2(b): keeps planning ±range separated and labelled when measured MDE is present without CI, and flags below-floor + Q-4 MDE caveat', () => {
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
    expect(html).toContain('data-safe-floor-met="false"');
    expect(html).toContain('Too few attempts for a boundary-tie Safe check (24 &lt; 36 per arm');
    expect(html.toLowerCase()).not.toContain('hygiene');
    expect(html).toContain('19.0 pts (measured MDE)');
    expect(html).toContain('data-testid="attempts-explainer-block-planning-separate"');
    expect(html).toContain('Planning ±range (separate from measured MDE):');
    expect(html).toContain(PLANNING_ESTIMATE_NOTE);
    expect(html).toContain('MDE caveat: 3 of 6 tasks sat at 0/k or k/k on both arms (3 of 6 informative)');
  });

  it('MUST-2(a): emits NEITHER range NOR confirmable lift when suppressMeasuredEffect is true (no approximate fallthrough), and handles boundary rates honestly', () => {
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
          measuredCiLow: -0.05,
          measuredCiHigh: 0.15,
          measuredMde: 0.111,
          suppressMeasuredEffect: true,
        }}
      />
    );
    expect(suppressedHtml).toContain('data-suppressed="true"');
    expect(suppressedHtml).toContain('data-testid="attempts-explainer-block-suppressed"');
    expect(suppressedHtml).not.toContain('data-testid="attempts-explainer-block-range"');
    expect(suppressedHtml).not.toContain('data-testid="attempts-explainer-block-mde"');
    expect(suppressedHtml).not.toContain('11.1 pts');
    expect(suppressedHtml).not.toContain('20.2 pts');
    expect(suppressedHtml).not.toContain('27.8 pts');
    expect(suppressedHtml).not.toContain('±');

    expect(renderToStaticMarkup(<AttemptsExplainerBlock input={{ tasks: null, attempts: null }} />)).toBe('');
  });

  it('MUST-2(b) & SHOULD: renders measured 95% interval (not planning ±range) on post-run gate cards and wires replay suppression + reasons into ValueHeadlineCard', () => {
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
    expect(detailHtml).toContain('data-testid="measurement-detail-attempts-explainer-info-toggle"');
    expect(detailHtml).not.toContain('data-testid="measurement-detail-attempts-explainer-planning-note"');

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
    expect(groupHtml).toContain('+3.0 to +21.0 pts (±9.0 pts)');
    expect(groupHtml).toContain('12.5 pts (measured MDE)');

    // ValueHeadlineCard ready card: uses measured CI + measured MDE, and supports reasons fallback for MDE caveat.
    const headlineModel = buildValueHeadlineModel({
      gateRows: [
        {
          suite: 'envs/prod/suites/team-work.yaml',
          suite_slug: 'team-work',
          run_id: 'job-9001',
          verdict: 'improvement',
          reasons: [
            'MDE caveat: 5 of 10 tasks sat at 0/k or k/k on both arms (5 of 10 informative); MDE and interval coverage may be misleading',
          ],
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
          card_informative_tasks: null,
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
    expect(headlineHtml).toContain('+4.0 to +22.0 pts (±9.0 pts)');
    expect(headlineHtml).toContain('11.8 pts (measured MDE)');
    expect(headlineHtml).toContain('MDE caveat: 5 of 10 tasks sat at 0/k or k/k on both arms');

    // SHOULD: ValueHeadlineCard wires card_mcp_replay & card_incomplete_kinds -> suppresses effect figures completely!
    const replaySuppressedModel = buildValueHeadlineModel({
      gateRows: [
        {
          suite: 'envs/prod/suites/team-work.yaml',
          suite_slug: 'team-work',
          run_id: 'job-9002',
          verdict: 'improvement',
          reasons: [],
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
          sample_seed: 'seed-9002',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: null,
          card_margin: '0.10',
          card_mcp_replay: 'status=cassette_expired;rule=v1;source=gateway_span',
          card_incomplete_kinds: 'mcp_cassette_expired',
          p50_sec: 45,
          trial_count: 50,
        },
      ],
      workTypeChipsBySlug: new Map([['team-work', ['feature work']]]),
      linkedChangeByRunId: new Map(),
    });
    const replaySuppressedHtml = renderToStaticMarkup(
      <MemoryRouter>
        <ValueHeadlineCard model={replaySuppressedModel} loading={false} />
      </MemoryRouter>
    );
    expect(replaySuppressedHtml).toContain('data-testid="value-headline-attempts-explainer-team-work"');
    expect(replaySuppressedHtml).toContain('data-suppressed="true"');
    expect(replaySuppressedHtml).not.toContain('11.8 pts');
    expect(replaySuppressedHtml).not.toContain('data-testid="value-headline-attempts-explainer-team-work-range"');
    expect(replaySuppressedHtml).not.toContain('data-testid="value-headline-attempts-explainer-team-work-mde"');
  });
});
