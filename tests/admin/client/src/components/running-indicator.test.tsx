import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => {
  const mk = (tag: 'div' | 'span' | 'button') =>
    function MockUi({
      children,
      className,
      asChild,
      ...rest
    }: {
      children?: ReactNode;
      className?: string;
      asChild?: boolean;
      [k: string]: unknown;
    }) {
      const testId = typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined;
      const busyAttr = typeof rest['data-busy'] === 'string' ? rest['data-busy'] : undefined;
      if (asChild) return <>{children}</>;
      if (tag === 'span')
        return (
          <span className={className} data-testid={testId} data-busy={busyAttr}>
            {children}
          </span>
        );
      if (tag === 'button')
        return (
          <button type="button" className={className} data-testid={testId}>
            {children}
          </button>
        );
      return (
        <div className={className} data-testid={testId}>
          {children}
        </div>
      );
    };
  return {
    Alert: mk('div'),
    AlertDescription: mk('div'),
    AlertTitle: mk('div'),
    Badge: mk('span'),
    Button: mk('button'),
    Card: mk('div'),
    CardContent: mk('div'),
    CardDescription: mk('div'),
    CardHeader: mk('div'),
    CardTitle: mk('div'),
    Empty: mk('div'),
    EmptyDescription: mk('div'),
    EmptyHeader: mk('div'),
    EmptyTitle: mk('div'),
    Popover: mk('div'),
    PopoverContent: mk('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Skeleton: mk('div'),
  };
});

import type { MeasurementGroupSummary } from '@app/shared/measurement-group';
import { MeasurementGroupCard } from '@/components/MeasurementGroupCard';
import { RunningNote, StatusBadge } from '@/components/ui';

function makeRunningGroup(): MeasurementGroupSummary {
  return {
    groupId: 'grp-sample-1',
    status: 'running',
    canApprove: false,
    claim: 'better',
    launchMode: 'measure_first',
    showCrossTimeCaveat: false,
    combinationRuleSummary: 'Approve iff value is Better and guard is clear.',
    rosterMissing: false,
    rosterDisagreed: false,
    runningRoles: ['guard'],
    blockingReasons: [],
    children: [],
    valueChild: null,
    guardChild: null,
    diagnosticChild: null,
    falseApproveLabel: 'False approve ≤ 5%',
    falseBlockLabel: 'False block ≤ 15%',
    guardFalseAlarmLabel: 'Guard false alarm ≤ 5%',
    rejectHelpfulLabel: null,
    highInvalidTrialWarning: false,
    partialLaunchNotice: null,
  };
}

describe('Shared running primitives (StatusBadge busy + RunningNote) & freshness honesty', () => {
  it('StatusBadge busy=true renders motion-safe spinner without static dot; busy=false renders static dot without spinner', () => {
    const busyHtml = renderToStaticMarkup(
      <StatusBadge tone="info" busy>
        RUNNING
      </StatusBadge>
    );
    expect(busyHtml).toContain('data-busy="true"');
    expect(busyHtml).toContain('data-testid="status-badge-spinner"');
    expect(busyHtml).toContain('motion-safe:animate-spin');
    expect(busyHtml).not.toContain('rounded-full bg-link');

    const staticHtml = renderToStaticMarkup(<StatusBadge tone="info">RUNNING</StatusBadge>);
    expect(staticHtml).not.toContain('data-busy="true"');
    expect(staticHtml).not.toContain('status-badge-spinner');
    expect(staticHtml).not.toContain('animate-spin');
    expect(staticHtml).toContain('status-badge-icon-info');
  });

  it('RunningNote renders aria-live="polite" with motion-safe indeterminate bar (and omits bar when showBar=false)', () => {
    const withBar = renderToStaticMarkup(
      <RunningNote heading="Planning change set...">
        This is running in the background. You can leave this page; the status updates here while open.
      </RunningNote>
    );
    expect(withBar).toContain('aria-live="polite"');
    expect(withBar).toContain('role="status"');
    expect(withBar).toContain('data-testid="running-note-bar"');
    expect(withBar).toContain('motion-safe:animate-pulse');
    expect(withBar).toContain('Planning change set...');

    const noBar = renderToStaticMarkup(
      <RunningNote showBar={false}>Evaluation jobs run in the background — refresh to check.</RunningNote>
    );
    expect(noBar).toContain('aria-live="polite"');
    expect(noBar).not.toContain('running-note-bar');
  });

  it('MeasurementGroupCard animates when running + fresh, and stays static when stale (isStale=true)', () => {
    const freshHtml = renderToStaticMarkup(<MeasurementGroupCard summary={makeRunningGroup()} isStale={false} />);
    expect(freshHtml).toContain('data-busy="true"');
    expect(freshHtml).toContain('motion-safe:animate-spin');
    expect(freshHtml).toContain('data-testid="measurement-group-running-note"');
    expect(freshHtml).toContain('refresh to check');

    const staleHtml = renderToStaticMarkup(<MeasurementGroupCard summary={makeRunningGroup()} isStale />);
    expect(staleHtml).not.toContain('data-busy="true"');
    expect(staleHtml).not.toContain('status-badge-spinner');
    expect(staleHtml).not.toContain('measurement-group-running-note');
  });
});
