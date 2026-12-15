import { act, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { PROMOTE_BASELINE_LOCK_NOTICE } from '@app/shared/metric-lock';
import { installTestDom, mountReact } from '../lib/test-dom';

const queryState = new Map<string, Record<string, unknown>>();
const capturedButtons: Array<{ text: string; onClick?: () => void }> = [];

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map((item) => extractText(item as ReactNode)).join(' ');
  return '';
}

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({
      children,
      onClick,
      ...rest
    }: {
      children?: ReactNode;
      onClick?: () => void;
      [k: string]: unknown;
    }) {
      const testId = typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined;
      if (tag === 'button') {
        capturedButtons.push({ text: extractText(children), onClick });
        return (
          <button type="button" onClick={onClick} data-testid={testId}>
            {children}
          </button>
        );
      }
      if (tag === 'span') return <span data-testid={testId}>{children}</span>;
      if (tag === 'table') return <table data-testid={testId}>{children}</table>;
      if (tag === 'thead') return <thead data-testid={testId}>{children}</thead>;
      if (tag === 'tbody') return <tbody data-testid={testId}>{children}</tbody>;
      if (tag === 'tr') return <tr data-testid={testId}>{children}</tr>;
      if (tag === 'th') return <th data-testid={testId}>{children}</th>;
      if (tag === 'td') return <td data-testid={testId}>{children}</td>;
      return <div data-testid={testId}>{children}</div>;
    }
    return MockUi;
  };
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    AlertTitle: passthrough('div'),
    Badge: passthrough('span'),
    Button: passthrough('button'),
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardDescription: passthrough('div'),
    CardFooter: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Checkbox: passthrough('span'),
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
    DialogContent: passthrough('div'),
    DialogDescription: passthrough('div'),
    DialogFooter: passthrough('div'),
    DialogHeader: passthrough('div'),
    DialogTitle: passthrough('div'),
    Empty: passthrough('div'),
    EmptyDescription: passthrough('div'),
    EmptyHeader: passthrough('div'),
    EmptyTitle: passthrough('div'),
    Label: passthrough('span'),
    Popover: passthrough('div'),
    PopoverContent: passthrough('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Skeleton: passthrough('div'),
    Table: passthrough('table'),
    TableBody: passthrough('tbody'),
    TableCell: passthrough('td'),
    TableHead: passthrough('th'),
    TableHeader: passthrough('thead'),
    TableRow: passthrough('tr'),
    Tabs: passthrough('div'),
    TabsContent: passthrough('div'),
    TabsList: passthrough('div'),
    TabsTrigger: passthrough('button'),
    Tooltip: passthrough('div'),
    TooltipContent: passthrough('div'),
    TooltipTrigger: passthrough('span'),
  };
});

vi.mock('@/lib/kit', () => ({
  NO_PARAMS: {},
  useCatalogParams: () => ({ catalog: { __sqlType: 'STRING', value: 'test_cat' } }),
  useKit: () => ({ workspaceUrl: 'https://example.databricks.com', catalog: 'test_cat', target: 'dev' }),
  useJson: () => ({ data: [], loading: false, error: null, nextAction: null, reload: () => {} }),
  workspaceLink: (_kit: unknown, p: string) => `https://example.databricks.com${p}`,
}));

vi.mock('@/lib/swr-query', () => ({
  useSwrAnalyticsQuery: (queryKey: string) =>
    queryState.get(queryKey) ?? {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    },
  useSwrReviewQueue: () => ({
    row: null,
    created: false,
    loading: false,
    warming: false,
    refreshing: false,
    asOf: null,
    error: null,
  }),
}));

import { EvalsPage } from '@/pages/Evals';

function okState<T>(data: T[]) {
  return { data, loading: false, warming: false, refreshing: false, asOf: null, error: null };
}

describe('EvalsPage metric lock notice (next5 Queue Item 7)', () => {
  it('shows PROMOTE_BASELINE_LOCK_NOTICE inside the Promote to Baseline drawer (next5 Queue Item 7)', () => {
    queryState.clear();
    capturedButtons.length = 0;
    queryState.set(
      'gate_results',
      okState([
        {
          run_id: 'job-promote-lock-1',
          suite: 'envs/dev/suites/own-work.yaml',
          harness: 'claude_code',
          model: 'coding_sonnet',
          verdict: 'improvement',
          pass_at_1: 0.9,
          baseline_pass_at_1: 0.7,
          delta: 0.2,
          valid_trials: 10,
          excluded_trials: 0,
          est_list_cost_per_success: 0.5,
          gated_at: '2026-12-09T11:00:00Z',
          card_verdict: 'better',
          card_better: 'true',
          card_costs_more: 'false',
          card_margin: '0.10',
          card_incomplete_kinds: '',
          card_review_provenance: 'none',
          card_comparison: null,
          card_arm: null,
        },
      ])
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter initialEntries={['/evals?run=job-promote-lock-1']}>
        <EvalsPage />
      </MemoryRouter>,
      dom.container
    );
    try {
      const promoteBtn = capturedButtons.find(
        (b) => typeof b.onClick === 'function' && (b.text.includes('Propose') || b.text.includes('Promote'))
      );
      expect(promoteBtn).toBeDefined();
      act(() => {
        promoteBtn!.onClick!();
      });
      expect(dom.container.textContent).toContain('Metric lock at Promote');
      expect(dom.container.textContent).toContain(PROMOTE_BASELINE_LOCK_NOTICE);
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });
});
