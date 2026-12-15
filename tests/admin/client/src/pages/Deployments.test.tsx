import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const queryState = new Map<string, Record<string, unknown>>();
const queryCalls: Array<{ queryKey: string; options?: Record<string, unknown> }> = [];
const jsonState = new Map<string, Record<string, unknown>>();
let kitTarget = 'prod';

vi.mock('react-router', () => ({
  Link: ({ children, to }: { children?: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) {
      if (tag === 'button') {
        return (
          <button
            type="button"
            aria-pressed={typeof rest['aria-pressed'] === 'boolean' ? rest['aria-pressed'] : undefined}
            onClick={typeof rest.onClick === 'function' ? (rest.onClick as () => void) : undefined}
          >
            {children}
          </button>
        );
      }
      if (tag === 'span') return <span>{children}</span>;
      if (tag === 'table') return <table>{children}</table>;
      if (tag === 'thead') return <thead>{children}</thead>;
      if (tag === 'tbody') return <tbody>{children}</tbody>;
      if (tag === 'tr') return <tr>{children}</tr>;
      if (tag === 'th') return <th>{children}</th>;
      if (tag === 'td') return <td>{children}</td>;
      return <div>{children}</div>;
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
    Empty: passthrough('div'),
    EmptyDescription: passthrough('div'),
    EmptyHeader: passthrough('div'),
    EmptyTitle: passthrough('div'),
    Input: () => <input />,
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
  };
});

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }),
}));

vi.mock('@/lib/kit', () => ({
  useKit: () => ({
    catalog: 'test_cat',
    kitFolder: '/Workspace/kit',
    target: kitTarget,
    probeAppId: '',
    workspaceUrl: 'https://ws.example.invalid',
    user: 'admin@example.invalid',
  }),
  useCatalogParams: () => ({ catalog: { __sqlType: 'STRING', value: 'test_cat' } }),
  useJson: (path: string) =>
    jsonState.get(path) ?? {
      data: null,
      loading: false,
      error: null,
      nextAction: null,
    },
}));

vi.mock('@/lib/swr-query', () => ({
  useSwrAnalyticsQuery: (queryKey: string, _params?: unknown, options?: Record<string, unknown>) => {
    queryCalls.push({ queryKey, options });
    return (
      queryState.get(queryKey) ?? {
        data: null,
        loading: false,
        warming: false,
        refreshing: false,
        asOf: null,
        error: null,
      }
    );
  },
}));

import { installTestDom, mountReact } from '../lib/test-dom';
import { DeploymentsPage } from '@/pages/Deployments';

describe('DeploymentsPage (IV-4 Last plan recorded & nightly drift check)', () => {
  beforeEach(() => {
    queryState.clear();
    queryCalls.length = 0;
    jsonState.clear();
    kitTarget = 'prod';
  });

  it('renders fresh install, no data empty state with neutral tone', () => {
    jsonState.set('/api/cc/workspace-status', { data: null, loading: false, error: null, nextAction: null });
    jsonState.set('/api/cc/bundles', { data: [], loading: false, error: null, nextAction: null });
    queryState.set('ci_runs', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    queryState.set('drift_check_latest', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const html = renderToStaticMarkup(<DeploymentsPage />);
    expect(html).toContain('Last plan recorded');
    expect(html).toContain('No plans recorded yet');
    expect(html).toContain('Run a CI plan or deploy workflow to record runs here.');
    // F3: no data must never get a good/green tone
    expect(html).not.toContain('bg-success/12');
    expect(html).toContain('bg-muted text-muted-foreground');
  });

  it('renders unknown (never 0 changes in the last plan) and neutral tone when plan counts are null (F2/F3)', () => {
    const recentIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    jsonState.set('/api/cc/workspace-status', { data: null, loading: false, error: null, nextAction: null });
    jsonState.set('/api/cc/bundles', { data: [], loading: false, error: null, nextAction: null });
    queryState.set('ci_runs', {
      data: [
        {
          recorded_at: recentIso,
          workflow: 'bundles',
          target: 'prod',
          event: 'workflow_dispatch',
          conclusion: 'success',
          plan_add: null,
          plan_change: null,
          plan_delete: null,
          commit_sha: 'abc1234',
          ref: 'refs/heads/main',
          url: null,
          run_attempt: 1,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: recentIso,
      error: null,
    });
    queryState.set('drift_check_latest', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: recentIso,
      error: null,
    });

    const html = renderToStaticMarkup(<DeploymentsPage />);
    expect(html).toContain('Plan changes');
    expect(html).toContain('unknown');
    expect(html).not.toContain('0 changes in the last plan');
    expect(html).not.toContain('0 pending changes');
    // F3: unknown counts must never get a good/green tone
    expect(html).not.toContain('bg-success/12');
    expect(html).toContain('bg-muted text-muted-foreground');
  });

  it('renders "0 changes in the last plan" when plan counts are all zero', () => {
    const recentIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    jsonState.set('/api/cc/workspace-status', { data: null, loading: false, error: null, nextAction: null });
    jsonState.set('/api/cc/bundles', { data: [], loading: false, error: null, nextAction: null });
    queryState.set('ci_runs', {
      data: [
        {
          recorded_at: recentIso,
          workflow: 'bundles',
          target: 'prod',
          event: 'push',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 0,
          plan_delete: 0,
          commit_sha: 'abc1234',
          ref: 'refs/heads/main',
          url: null,
          run_attempt: 1,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: recentIso,
      error: null,
    });
    queryState.set('drift_check_latest', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: recentIso,
      error: null,
    });

    const html = renderToStaticMarkup(<DeploymentsPage />);
    expect(html).toContain('0 changes in the last plan');
    expect(html).not.toContain('0 pending changes');
  });

  it('pins all six nightly drift check schedule states and cap-deploy-plan row labels', () => {
    const recentIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    const stale28hIso = new Date(Date.now() - 28 * 3600 * 1000).toISOString();

    const setup = (driftCheckSchedule: Record<string, unknown> | null, driftRows: Array<Record<string, unknown>>) => {
      jsonState.set('/api/cc/workspace-status', {
        data: { mode: 'workspace', record: null, approvals: [], driftCheckSchedule },
        loading: false,
        error: null,
        nextAction: null,
      });
      jsonState.set('/api/cc/bundles', { data: [], loading: false, error: null, nextAction: null });
      queryState.set('ci_runs', {
        data: [],
        loading: false,
        warming: false,
        refreshing: false,
        asOf: recentIso,
        error: null,
      });
      queryState.set('drift_check_latest', {
        data: driftRows,
        loading: false,
        warming: false,
        refreshing: false,
        asOf: recentIso,
        error: null,
      });
      return renderToStaticMarkup(<DeploymentsPage />);
    };

    // 1. no schedule -> not set up (upgrade the install)
    const notSetUp = setup({ state: 'not_set_up', jobId: 1, cron: null, timezone: null, error: null }, []);
    expect(notSetUp).toContain('Nightly check: not set up (upgrade the install)');

    // 2. PAUSED with no rows
    const pausedEmpty = setup({ state: 'paused', jobId: 1, cron: '0 30 3 * * ?', timezone: 'UTC', error: null }, []);
    expect(pausedEmpty).toContain('Nightly check: off (paused). No plan recorded yet.');

    // 3. PAUSED with rows (manual admin check)
    const pausedWithRows = setup({ state: 'paused', jobId: 1, cron: '0 30 3 * * ?', timezone: 'UTC', error: null }, [
      {
        stage: 'core',
        conclusion: 'success',
        plan_add: 0,
        plan_change: 0,
        plan_delete: 0,
        event: 'workflow_dispatch',
        ref: 'refs/heads/main',
        url: 'https://ws.example.invalid/run/1',
        run_id: '1',
        recorded_at: recentIso,
      },
    ]);
    expect(pausedWithRows).toContain(
      'Nightly check: off (paused); last plan recorded 2 h ago (check run by an admin (plan only))'
    );

    // 4a. UNPAUSED no drift
    const activeNoDrift = setup({ state: 'unpaused', jobId: 1, cron: '0 30 3 * * ?', timezone: 'UTC', error: null }, [
      {
        stage: 'core',
        conclusion: 'success',
        plan_add: 0,
        plan_change: 0,
        plan_delete: 0,
        event: 'schedule',
        ref: 'refs/heads/main',
        url: 'https://ws.example.invalid/run/2',
        run_id: '2',
        recorded_at: recentIso,
      },
    ]);
    expect(activeNoDrift).toContain('Nightly check: on, daily at 03:30 UTC; last plan recorded 2 h ago: no drift');

    // 4b. UNPAUSED with drift
    const activeDrift = setup({ state: 'unpaused', jobId: 1, cron: '0 30 3 * * ?', timezone: 'UTC', error: null }, [
      {
        stage: 'core',
        conclusion: 'success',
        plan_add: 1,
        plan_change: 2,
        plan_delete: 0,
        event: 'schedule',
        ref: 'refs/heads/main',
        url: 'https://ws.example.invalid/run/3',
        run_id: '3',
        recorded_at: recentIso,
      },
    ]);
    expect(activeDrift).toContain(
      'Nightly check: on, daily at 03:30 UTC; last plan recorded 2 h ago: drift in core (1 add, 2 change, 0 delete)'
    );

    // 5. UNPAUSED with last row older than 26 h -> amber
    const activeStale = setup({ state: 'unpaused', jobId: 1, cron: '0 30 3 * * ?', timezone: 'UTC', error: null }, [
      {
        stage: 'core',
        conclusion: 'success',
        plan_add: 0,
        plan_change: 0,
        plan_delete: 0,
        event: 'schedule',
        ref: 'refs/heads/main',
        url: null,
        run_id: '4',
        recorded_at: stale28hIso,
      },
    ]);
    expect(activeStale).toContain('no plan recorded since 28 h ago');
    expect(activeStale).toContain('bg-warning/15');

    // 6. Stage failure
    const stageFailed = setup({ state: 'unpaused', jobId: 1, cron: '0 30 3 * * ?', timezone: 'UTC', error: null }, [
      {
        stage: 'admin',
        conclusion: 'failure',
        plan_add: null,
        plan_change: null,
        plan_delete: null,
        event: 'schedule',
        ref: 'refs/heads/main',
        url: 'https://ws.example.invalid/run/5',
        run_id: '5',
        recorded_at: recentIso,
      },
    ]);
    expect(stageFailed).toContain('the check couldn&#x27;t plan admin; open its run');
    expect(stageFailed).toContain('https://ws.example.invalid/run/5');
  });

  it('warns and dims when the last recorded plan is older than 7 days', () => {
    const staleIso = new Date(Date.now() - 14 * 24 * 3600 * 1000).toISOString();
    jsonState.set('/api/cc/workspace-status', { data: null, loading: false, error: null, nextAction: null });
    jsonState.set('/api/cc/bundles', { data: [], loading: false, error: null, nextAction: null });
    queryState.set('drift_check_latest', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: staleIso,
      error: null,
    });
    queryState.set('ci_runs', {
      data: [
        {
          recorded_at: staleIso,
          workflow: 'terraform-workspace',
          target: 'prod',
          event: 'pull_request',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 0,
          plan_delete: 0,
          commit_sha: 'abc1234',
          ref: 'refs/heads/main',
          url: null,
          run_attempt: 1,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: staleIso,
      error: null,
    });

    const html = renderToStaticMarkup(<DeploymentsPage />);
    expect(html).toContain('14 days ago');
    expect(html).toContain('stale (&gt;7d)');
  });

  it('renders latest ci_runs plan status and escapes invisible/control unicode', () => {
    const recentIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    jsonState.set('/api/cc/workspace-status', { data: null, loading: false, error: null, nextAction: null });
    jsonState.set('/api/cc/bundles', {
      data: [
        {
          bundle: 'evals',
          deployed: true,
          commit: 'abc1234',
          branch: 'main',
          timestamp: recentIso,
          seq: 3,
          cliVersion: '0.250.0',
          error: null,
        },
        {
          bundle: 'admin\u200B',
          deployed: false,
          commit: null,
          branch: null,
          timestamp: null,
          seq: null,
          cliVersion: null,
          error: 'bad\uE000state',
        },
      ],
      loading: false,
      error: null,
      nextAction: null,
    });
    queryState.set('ci_runs', {
      data: [
        {
          recorded_at: recentIso,
          workflow: 'terraform-workspace',
          target: 'workspace\u202E',
          event: 'pull_request',
          conclusion: 'success',
          plan_add: 1,
          plan_change: 2,
          plan_delete: 0,
          commit_sha: 'deadbeef1234',
          ref: 'refs/heads/main',
          url: 'https://github.com/org/repo/actions/runs/1',
          run_attempt: 1,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: recentIso,
      error: null,
    });

    const html = renderToStaticMarkup(<DeploymentsPage />);
    expect(html).toContain('Last plan recorded');
    expect(html).toContain('2 h ago');
    expect(html).toContain('3 pending changes');
    expect(html).toContain('1 add · 2 change · 0 delete');
    expect(html).toContain('Live bundle state: 1/2 bundles deployed');
    expect(html).toContain('workspace&lt;U+202E&gt;');
    expect(html).toContain('admin&lt;U+200B&gt;');
    expect(html).toContain('bad&lt;U+E000&gt;state');
    expect(html).not.toContain('\u202E');
    expect(html).not.toContain('\u200B');
    expect(html).not.toContain('\uE000');
  });

  it('never renders "Nightly check: on" or good tone when schedule is undefined, null, or no_job with plan rows present', () => {
    const recentIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    const driftRows = [
      {
        stage: 'core',
        conclusion: 'success',
        plan_add: 0,
        plan_change: 0,
        plan_delete: 0,
        event: 'schedule',
        ref: 'refs/heads/main',
        url: 'https://ws.example.invalid/run/10',
        run_id: '10',
        recorded_at: recentIso,
      },
    ];

    const renderWithWs = (wsData: Record<string, unknown> | null) => {
      jsonState.set('/api/cc/workspace-status', { data: wsData, loading: false, error: null, nextAction: null });
      jsonState.set('/api/cc/bundles', { data: [], loading: false, error: null, nextAction: null });
      queryState.set('ci_runs', {
        data: [],
        loading: false,
        warming: false,
        refreshing: false,
        asOf: recentIso,
        error: null,
      });
      queryState.set('drift_check_latest', {
        data: driftRows,
        loading: false,
        warming: false,
        refreshing: false,
        asOf: recentIso,
        error: null,
      });
      return renderToStaticMarkup(<DeploymentsPage />);
    };

    // schedule = undefined
    const undefHtml = renderWithWs({ mode: 'workspace', record: null, approvals: [] });
    expect(undefHtml).toContain('Nightly check: unknown; last plan recorded 2 h ago (last plan: no changes)');
    expect(undefHtml).not.toContain('no drift');
    expect(undefHtml).not.toContain('Nightly check: on');
    expect(undefHtml).not.toContain('bg-success/12');

    // schedule = null
    const nullHtml = renderWithWs({ mode: 'workspace', record: null, approvals: [], driftCheckSchedule: null });
    expect(nullHtml).toContain('Nightly check: unknown; last plan recorded 2 h ago (last plan: no changes)');
    expect(nullHtml).not.toContain('no drift');
    expect(nullHtml).not.toContain('Nightly check: on');
    expect(nullHtml).not.toContain('bg-success/12');

    // schedule.state = 'no_job'
    const noJobHtml = renderWithWs({
      mode: 'workspace',
      record: null,
      approvals: [],
      driftCheckSchedule: { state: 'no_job', jobId: null, cron: null, timezone: null, error: null },
    });
    expect(noJobHtml).toContain(
      'Nightly check: unknown (cap-deploy-prod not found); last plan recorded 2 h ago (last plan: no changes)'
    );
    expect(noJobHtml).not.toContain('Nightly check: on');
    expect(noJobHtml).not.toContain('bg-success/12');
    expect(noJobHtml).toContain('bg-warning/15');
  });

  it('shows "Nightly check: unknown (cap-deploy-<env> not found)" when schedule.state is no_job and there are no plan rows', () => {
    kitTarget = 'staging';
    jsonState.set('/api/cc/workspace-status', {
      data: {
        mode: 'workspace',
        record: null,
        approvals: [],
        driftCheckSchedule: { state: 'no_job', jobId: null, cron: null, timezone: null, error: null },
      },
      loading: false,
      error: null,
      nextAction: null,
    });
    jsonState.set('/api/cc/bundles', { data: [], loading: false, error: null, nextAction: null });
    queryState.set('ci_runs', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    queryState.set('drift_check_latest', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const html = renderToStaticMarkup(<DeploymentsPage />);
    expect(html).toContain('Nightly check: unknown (cap-deploy-staging not found)');
    expect(html).toContain('bg-warning/15');
    expect(html).not.toContain('bg-success/12');
  });

  it('shows untagged cap-deploy-<env> label when schedule.state is not_kit_job and unknown banner when schedule is null with no rows', () => {
    kitTarget = 'prod';
    jsonState.set('/api/cc/workspace-status', {
      data: {
        mode: 'workspace',
        record: null,
        approvals: [],
        driftCheckSchedule: { state: 'not_kit_job', jobId: null, cron: null, timezone: null, error: null },
      },
      loading: false,
      error: null,
    });
    queryState.set('drift_check_latest', { data: [], loading: false, error: null });
    const untaggedHtml = renderToStaticMarkup(<DeploymentsPage />);
    expect(untaggedHtml).toContain('a Job named cap-deploy-prod exists but isn&#x27;t the kit&#x27;s (no cap_kit tag)');
    expect(untaggedHtml).toContain('bg-warning/15');

    jsonState.set('/api/cc/workspace-status', {
      data: { mode: 'workspace', record: null, approvals: [], driftCheckSchedule: null },
      loading: false,
      error: null,
    });
    const nullEmptyHtml = renderToStaticMarkup(<DeploymentsPage />);
    expect(nullEmptyHtml).toContain('Nightly check: unknown');
    expect(nullEmptyHtml).toContain('bg-warning/15');
    expect(nullEmptyHtml).not.toContain('bg-success/12');
  });

  it('excludes cap-deploy-plan rows from default history and toggles Nightly checks with ciEventLabel workflow propagation (V10)', () => {
    const recentIso = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
    const olderIso = new Date(Date.now() - 4 * 3600 * 1000).toISOString();
    const schedIso = new Date(Date.now() - 6 * 3600 * 1000).toISOString();
    jsonState.set('/api/cc/workspace-status', { data: null, loading: false, error: null, nextAction: null });
    jsonState.set('/api/cc/bundles', { data: [], loading: false, error: null, nextAction: null });
    queryState.set('drift_check_latest', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: recentIso,
      error: null,
    });
    queryState.set('ci_runs', {
      data: [
        {
          recorded_at: recentIso,
          workflow: 'bundles',
          target: 'prod',
          event: 'push',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 0,
          plan_delete: 0,
          commit_sha: '1111111',
          ref: 'refs/heads/main',
          url: 'https://github.com/org/repo/actions/runs/10',
          run_attempt: 1,
        },
        // Even if a stale cached ci_runs snapshot contained a cap-deploy-plan row, default history excludes it.
        {
          recorded_at: olderIso,
          workflow: 'cap-deploy-plan',
          target: 'leaked-plan-target',
          event: 'workflow_dispatch',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 0,
          plan_delete: 0,
          commit_sha: '9999999',
          ref: 'refs/heads/main',
          url: 'https://ws.example.invalid/jobs/1/runs/19',
          run_attempt: 1,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: recentIso,
      error: null,
    });
    queryState.set('drift_check_history', {
      data: [
        {
          recorded_at: olderIso,
          workflow: 'cap-deploy-plan',
          target: 'core',
          event: 'workflow_dispatch',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 0,
          plan_delete: 0,
          commit_sha: '2222222',
          ref: 'refs/heads/main',
          url: 'https://ws.example.invalid/jobs/1/runs/20',
          run_id: '20',
          run_attempt: 1,
        },
        {
          recorded_at: schedIso,
          workflow: 'cap-deploy-plan',
          target: 'admin',
          event: 'schedule',
          conclusion: 'success',
          plan_add: 0,
          plan_change: 1,
          plan_delete: 0,
          commit_sha: null,
          ref: 'refs/heads/main',
          url: 'https://ws.example.invalid/jobs/1/runs/21',
          run_id: '21',
          run_attempt: 1,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: recentIso,
      error: null,
    });

    interface DomNode {
      nodeType: number;
      tagName?: string;
      textContent?: string;
      childNodes?: DomNode[];
    }
    const findButton = (root: DomNode, label: string): DomNode => {
      const stack: DomNode[] = [root];
      while (stack.length > 0) {
        const node = stack.shift()!;
        if (node.nodeType === 1 && node.tagName === 'BUTTON' && (node.textContent ?? '').includes(label)) {
          return node;
        }
        for (const child of node.childNodes ?? []) stack.push(child);
      }
      throw new Error(`Missing button "${label}" in "${root.textContent}"`);
    };
    const click = (el: DomNode) => {
      const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
      const props = entry?.[1] as { onClick?: () => void } | undefined;
      expect(typeof props?.onClick).toBe('function');
      act(() => {
        props!.onClick!();
      });
    };

    const dom = installTestDom();
    try {
      const mounted = mountReact(<DeploymentsPage />, dom.container);
      try {
        // 1. Default history view excludes cap-deploy-plan rows and does not auto-start drift_check_history
        const defaultText = dom.container.textContent;
        expect(defaultText).toContain('Deployments and plans, newest first');
        expect(defaultText).toContain('Show nightly checks');
        expect(defaultText).toContain('deployed (merge to main)');
        expect(defaultText).not.toContain('leaked-plan-target');
        expect(defaultText).not.toContain('check run by an admin (plan only)');
        expect(defaultText).not.toContain('nightly check (plan only)');
        expect(defaultText).not.toMatch(/\bDBU\b/i);
        const initialHistoryCall = queryCalls.find((c) => c.queryKey === 'drift_check_history');
        expect(initialHistoryCall?.options).toEqual({ autoStart: false });

        // 2. Toggling "Show nightly checks" switches to drift_check_history and formats rows with ciEventLabel(..., r.workflow) (V10)
        queryCalls.length = 0;
        click(findButton(dom.container, 'Show nightly checks'));

        const nightlyText = dom.container.textContent;
        expect(nightlyText).toContain('Nightly drift checks, newest first');
        expect(nightlyText).toContain('Show deployments & plans');
        expect(nightlyText).toContain('check run by an admin (plan only)');
        expect(nightlyText).toContain('nightly check (plan only)');
        expect(nightlyText).not.toContain('deployed (manual run)');
        expect(nightlyText).not.toMatch(/\bDBU\b/i);
        const toggledHistoryCall = queryCalls.find((c) => c.queryKey === 'drift_check_history');
        expect(toggledHistoryCall?.options).toEqual({ autoStart: true });

        // 3. Toggling back restores default deploy & PR plan history
        click(findButton(dom.container, 'Show deployments & plans'));
        expect(dom.container.textContent).toContain('Deployments and plans, newest first');
        expect(dom.container.textContent).not.toContain('check run by an admin (plan only)');
      } finally {
        mounted.unmount();
      }
    } finally {
      dom.cleanup();
    }
  });
});
