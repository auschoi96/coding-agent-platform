import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { installTestDom, mountReact } from '../lib/test-dom';

const jsonState = new Map<string, Record<string, unknown>>();
const capturedButtons: Array<{ onClick?: () => unknown; disabled?: boolean; text: string }> = [];

function extractNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return extractNodeText((node as { props?: { children?: ReactNode } }).props?.children);
  }
  return '';
}

vi.mock('@databricks/appkit-ui/react', async () => {
  const { createContext, useContext } = await import('react');
  const TabChange = createContext<((value: string) => void) | undefined>(undefined);
  const passthrough = (tag: 'div' | 'span' | 'button' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({ children, ref, ...rest }: { children?: ReactNode; ref?: unknown; [k: string]: unknown }) {
      const attrs: Record<string, unknown> = {};
      if (typeof rest.className === 'string') attrs.className = rest.className;
      if (typeof rest.title === 'string') attrs.title = rest.title;
      if (typeof rest.tabIndex === 'number') attrs.tabIndex = rest.tabIndex;
      for (const [k, v] of Object.entries(rest)) {
        if (k === 'role' || k.startsWith('aria-') || k.startsWith('data-')) attrs[k] = v;
      }
      if (tag === 'button') {
        const handler =
          typeof rest.onClick === 'function'
            ? (rest.onClick as () => unknown)
            : typeof rest.onSelect === 'function'
              ? (rest.onSelect as () => unknown)
              : undefined;
        capturedButtons.push({
          onClick: handler,
          disabled: typeof rest.disabled === 'boolean' ? rest.disabled : undefined,
          text: extractNodeText(children),
        });
        return (
          <button
            type="button"
            ref={ref as never}
            disabled={Boolean(rest.disabled)}
            onClick={handler as never}
            {...attrs}
          >
            {children}
          </button>
        );
      }
      if (tag === 'span') return <span {...attrs}>{children}</span>;
      if (tag === 'table') return <table {...attrs}>{children}</table>;
      if (tag === 'thead') return <thead {...attrs}>{children}</thead>;
      if (tag === 'tbody') return <tbody {...attrs}>{children}</tbody>;
      if (tag === 'tr')
        return (
          <tr ref={ref as never} onClick={rest.onClick as never} onKeyDown={rest.onKeyDown as never} {...attrs}>
            {children}
          </tr>
        );
      if (tag === 'th') return <th {...attrs}>{children}</th>;
      if (tag === 'td') return <td {...attrs}>{children}</td>;
      return <div {...attrs}>{children}</div>;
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
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div role="dialog">{children}</div> : null,
    DialogContent: passthrough('div'),
    DialogDescription: passthrough('div'),
    DialogHeader: passthrough('div'),
    DialogTitle: passthrough('div'),
    DropdownMenu: passthrough('div'),
    DropdownMenuContent: passthrough('div'),
    DropdownMenuItem: passthrough('button'),
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Empty: passthrough('div'),
    EmptyDescription: passthrough('div'),
    EmptyHeader: passthrough('div'),
    EmptyTitle: passthrough('div'),
    Popover: passthrough('div'),
    PopoverContent: passthrough('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Sheet: ({
      open,
      onOpenChange,
      children,
    }: {
      open?: boolean;
      onOpenChange?: (open: boolean) => void;
      children?: ReactNode;
    }) =>
      open ? (
        <div role="dialog" data-testid="mock-sheet-dialog">
          <button type="button" data-testid="mock-sheet-close" onClick={() => onOpenChange?.(false)}>
            Close
          </button>
          {children}
        </div>
      ) : null,
    SheetContent: passthrough('div'),
    SheetDescription: ({ asChild, children }: { asChild?: boolean; children?: ReactNode }) =>
      asChild ? <>{children}</> : <div>{children}</div>,
    SheetHeader: passthrough('div'),
    SheetTitle: passthrough('div'),
    Skeleton: passthrough('div'),
    Table: passthrough('table'),
    TableBody: passthrough('tbody'),
    TableCell: passthrough('td'),
    TableHead: passthrough('th'),
    TableHeader: passthrough('thead'),
    TableRow: passthrough('tr'),
    Tabs: ({
      value,
      children,
      onValueChange,
    }: {
      value?: string;
      children?: ReactNode;
      onValueChange?: (value: string) => void;
    }) => (
      <TabChange.Provider value={onValueChange}>
        <div data-active-tab={value}>{children}</div>
      </TabChange.Provider>
    ),
    TabsContent: ({ value, children }: { value?: string; children?: ReactNode }) => (
      <div data-tab-content={value}>{children}</div>
    ),
    TabsList: passthrough('div'),
    TabsTrigger: ({ value, children }: { value: string; children?: ReactNode }) => {
      const change = useContext(TabChange);
      return (
        <button type="button" data-tab-trigger={value} onClick={() => change?.(value)}>
          {children}
        </button>
      );
    },
  };
});

vi.mock('@/components/ValueSuiteBuilderPanel', () => ({
  ValueSuiteBuilderPanel: () => <div data-testid="mock-value-suite-builder">Value suite runbook body</div>,
}));

const quarantineQueryData: Array<Record<string, unknown>> = [];

vi.mock('@/lib/swr-query', () => ({
  useSwrAnalyticsQuery: (key: string) => {
    if (key === 'task_quarantine') {
      return { data: quarantineQueryData, loading: false, error: null, warming: false, asOf: null, refreshing: false };
    }
    return { data: [], loading: false, error: null, warming: false, asOf: null, refreshing: false };
  },
}));

vi.mock('@/lib/kit', () => ({
  useKit: () => ({ workspaceUrl: 'https://example.databricks.com', catalog: 'test_cat', target: 'dev' }),
  useCatalogParams: () => ({ catalog: 'test_cat' }),
  useJson: (url: string | null) => {
    if (!url) return { data: null, loading: false, error: null };
    if (url.startsWith('/api/cc/benchmarks/sessions')) {
      return (
        jsonState.get('sessions') ?? {
          data: { sessions: [], notes: [] },
          loading: false,
          error: null,
        }
      );
    }
    return (
      jsonState.get('examples') ?? {
        data: {
          user: 'admin',
          examples: [],
          runs: [],
          installBaseRelease: null,
          installInputsDigest: null,
          problem: null,
        },
        loading: false,
        error: null,
      }
    );
  },
}));

import { parseClusterFilterParams } from '@/lib/format';
import { BenchmarksPage } from '@/pages/Benchmarks';
import { StudioTasks } from '@/components/studio/StudioBenchmarks';
import type { StudySpecRevision } from '@app/shared/study-types';
import { COMMAND_PALETTE_DESTINATIONS } from '@/lib/navigation';
import { GETTING_STARTED_ITEMS_META, PAGE_PLAIN_COPY, TOUR_STOPS } from '@app/shared/tour-content';

describe('BenchmarksPage (III-6 cluster deep-link)', () => {
  it('sanitizes and validates ?rule= and ?harness= query parameters', () => {
    expect(parseClusterFilterParams('?rule=looped&harness=claude-code')).toEqual({
      rule: 'looped',
      harness: 'claude-code',
    });
    expect(parseClusterFilterParams('?rule=<script>alert(1)</script>&harness=codex;DROP')).toEqual({
      rule: null,
      harness: null,
    });
    expect(parseClusterFilterParams('')).toEqual({ rule: null, harness: null });
  });

  it('pre-filters Step 1 sessions by ?rule= and ?harness= from window.location.search', () => {
    vi.stubGlobal('window', {
      location: {
        search: '?rule=looped&harness=claude-code',
        href: 'https://app.local/benchmarks?rule=looped&harness=claude-code',
      },
      history: { replaceState: vi.fn() },
      sessionStorage: undefined,
    });
    jsonState.set('sessions', {
      data: {
        sessions: [
          {
            sourceKind: 'session_review',
            sessionId: 'sess-claude-1',
            sourceRevision: 'a'.repeat(64),
            codingAgent: 'claude-code',
            model: 'm1',
            turns: 5,
            lastTime: null,
          },
          {
            sourceKind: 'session_review',
            sessionId: 'sess-codex-2',
            sourceRevision: 'b'.repeat(64),
            codingAgent: 'codex',
            model: 'm2',
            turns: 4,
            lastTime: null,
          },
        ],
        notes: [],
      },
      loading: false,
      error: null,
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage />
      </MemoryRouter>
    );

    expect(html).toContain('rule=looped');
    expect(html).toContain('harness=claude-code');
    expect(html).toContain('sess-claude-1');
    expect(html).not.toContain('sess-codex-2');
    expect(html).not.toContain('If the kit cannot read Unity Gateway transcripts');
    vi.unstubAllGlobals();
  });

  it('fresh install, no data: renders clean empty state with no sessions or examples', () => {
    jsonState.set('sessions', {
      data: { sessions: [], notes: [] },
      loading: false,
      error: null,
    });
    jsonState.set('examples', {
      data: {
        user: 'admin',
        examples: [],
        runs: [],
        installBaseRelease: null,
        installInputsDigest: null,
        problem: null,
      },
      loading: false,
      error: null,
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage />
      </MemoryRouter>
    );

    expect(html).toContain('Choose a session source');
    expect(html).toContain('If the kit cannot read Unity Gateway transcripts');
    expect(html).toContain('usage and cost');
    expect(html).toContain('draft a benchmark manually in Study Studio');
    expect(html).toContain('Upload local file');
    expect(html).not.toContain('have a developer run a session');
  });

  it('renders Step 2 named metrics controls and Step 4 proof table when step=2/4', () => {
    jsonState.set('sessions', { data: { sessions: [], notes: [] }, loading: false, error: null });
    jsonState.set('examples', {
      data: {
        user: 'admin',
        examples: [
          {
            exampleId: 'ex-1',
            sourceKind: 'claude_code',
            harness: 'claude-code',
            label: 'good',
            suiteGoal: 'Test goal',
            workType: 'coding',
            notes: null,
            volumePath: '/Volumes/cat/cap_evals/benchmark_sessions/ex-1',
            stepCount: 5,
            createdAt: '2026-12-01T00:00:00Z',
            createdBy: 'admin',
            adoptedAt: null,
            retentionExpiresAt: null,
          },
        ],
        runs: [],
        installBaseRelease: null,
        installInputsDigest: null,
        problem: null,
      },
      loading: false,
      error: null,
    });

    // Step 2 check via window.location.search mock
    const origWin = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        location: { search: '?step=2&intakeRunId=400' },
        sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      },
    });
    try {
      const htmlStep2 = renderToStaticMarkup(
        <MemoryRouter>
          <BenchmarksPage />
        </MemoryRouter>
      );
      expect(htmlStep2).toContain('What should this benchmark measure?');
      expect(htmlStep2).toContain('Ask assistant to suggest metrics');
      expect(htmlStep2).toContain('Add metric (0/5)');
    } finally {
      Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: origWin });
    }
  });

  it('blocks launch when a metric has a validation error and never calls fetch', async () => {
    capturedButtons.length = 0;
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const html = renderToStaticMarkup(
        <MemoryRouter>
          <BenchmarksPage
            initialState={{
              step: 3,
              metrics: [{ name: 'Bad-Name', description: 'ok' }],
              costConfirmed: true,
              previewData: {
                previewDigest: 'a'.repeat(64),
                pricesNote: null,
                pricesWarning: null,
                preview: {
                  model: 'anthropic/test_cat.cap_gateway.coding_default',
                  destination_model: 'claude-sonnet',
                  suite: null,
                  tasks: 1,
                  attempts: 1,
                  planned_trials: 1,
                  sample_trials: 5,
                  history_scope: 'model_all_suites',
                  timing: null,
                  known: true,
                  per_trial_median_usd: 1.25,
                  per_trial_p75_usd: 1.5,
                  estimated_median_usd: 1.25,
                  estimated_p75_usd: 1.5,
                  price_kind: 'list',
                  price_source: 'prices.yaml',
                  display: '$1.25',
                  reason: '',
                },
              },
            }}
          />
        </MemoryRouter>
      );
      expect(html).toContain('Fix the named metric validation errors in Step 2 before starting generation.');
      const launchBtn = capturedButtons.find((b) => b.text.includes('Start generation'));
      expect(launchBtn).toBeDefined();
      expect(launchBtn?.disabled).toBe(true);
      await launchBtn?.onClick?.();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows a one-line note in Step 4 when a metric nop score is 1.0', () => {
    const htmlNopPass = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage
          initialState={{
            step: 4,
            genSummary: {
              genId: 'gen-1',
              taskSlug: 'fix-schema',
              status: 'passed',
              proofPassed: true,
              advisories: 0,
              metrics: [
                {
                  name: 'always_pass',
                  description: 'Always passes on nop',
                  tests: ['t1'],
                  good: 1.0,
                  weak: 1.0,
                  nop: 1.0,
                },
              ],
            },
          }}
        />
      </MemoryRouter>
    );
    expect(htmlNopPass).toContain('this metric passes even with no change');

    const htmlNopFail = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage
          initialState={{
            step: 4,
            genSummary: {
              genId: 'gen-1',
              taskSlug: 'fix-schema',
              status: 'passed',
              proofPassed: true,
              advisories: 0,
              metrics: [
                {
                  name: 'discriminating',
                  description: 'Fails on nop',
                  tests: ['t1'],
                  good: 1.0,
                  weak: 0.0,
                  nop: 0.0,
                },
              ],
            },
          }}
        />
      </MemoryRouter>
    );
    expect(htmlNopFail).not.toContain('this metric passes even with no change');
  });

  it('S1: renders Suites & tasks, Create from sessions, and Recent runs tabs, defaults clean visits to suites, auto-selects create on deep links, and hides CLI runbook until opened', () => {
    const htmlDefault = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/benchmarks']}>
        <BenchmarksPage />
      </MemoryRouter>
    );
    expect(htmlDefault).toContain('data-active-tab="suites"');
    expect(htmlDefault).toContain('data-tab-trigger="suites">Suites &amp; tasks');
    expect(htmlDefault).toContain('data-tab-trigger="create">Create from sessions');
    expect(htmlDefault).toContain('data-tab-trigger="runs">Recent runs');
    expect(htmlDefault).toContain('Value-suite CLI runbook');
    // Value-suite CLI runbook drawer is closed by default
    expect(htmlDefault).not.toContain('data-testid="mock-value-suite-builder"');

    // Deep-link ?tab=runs selects runs; ?part=skill:triage selects create
    const htmlRuns = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/benchmarks?tab=runs']}>
        <BenchmarksPage />
      </MemoryRouter>
    );
    expect(htmlRuns).toContain('data-active-tab="runs"');

    const htmlPart = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/benchmarks?part=skill:triage']}>
        <BenchmarksPage />
      </MemoryRouter>
    );
    expect(htmlPart).toContain('data-active-tab="create"');
  });

  it('T1: Recent runs table uses compact Job and Status labels without wide min-w floors so Started and Review stay visible', () => {
    jsonState.set('examples', {
      data: {
        user: 'admin',
        examples: [],
        runs: [
          {
            run: 245546066856025,
            job: 'generate',
            state: 'TERMINATED',
            result: 'SUCCESS',
            startedAt: Date.now() - 3600_000,
            url: 'https://example.databricks.com/jobs/20/runs/245546066856025',
            params: { task_slug: 'bench-orders-pipeline-2', primary_example_id: 'orders-pipeline-2' },
          },
          {
            run: 254829128118530,
            job: 'intake',
            state: 'RUNNING',
            result: null,
            startedAt: Date.now() - 120_000,
            url: 'https://example.databricks.com/jobs/10/runs/254829128118530',
            params: { example_id: 'orders-pipeline-2' },
          },
          {
            run: 254829128118531,
            job: 'generate',
            state: 'TERMINATED',
            result: 'RUN_EXECUTION_ERROR',
            startedAt: Date.now() - 240_000,
            url: 'https://example.databricks.com/jobs/20/runs/254829128118531',
            params: { task_slug: 'bench-err', primary_example_id: 'ex-err' },
          },
          {
            run: 254829128118532,
            job: 'intake',
            state: 'TERMINATED',
            result: 'USER_CANCELED',
            startedAt: Date.now() - 360_000,
            url: 'https://example.databricks.com/jobs/10/runs/254829128118532',
            params: { example_id: 'ex-cancel' },
          },
          {
            run: 254829128118534,
            job: 'intake',
            state: 'TERMINATED',
            result: 'SKIPPED',
            startedAt: Date.now() - 420_000,
            url: 'https://example.databricks.com/jobs/10/runs/254829128118534',
            params: { example_id: 'ex-skipped' },
          },
          {
            run: 254829128118535,
            job: 'intake',
            state: 'TERMINATED',
            result: 'CANCELED',
            startedAt: Date.now() - 450_000,
            url: 'https://example.databricks.com/jobs/10/runs/254829128118535',
            params: { example_id: 'ex-platform-cancel' },
          },
          {
            run: 254829128118533,
            job: 'intake',
            state: 'FUTURE_STATE',
            result: 'SOME_CODE',
            startedAt: Date.now() - 480_000,
            url: 'https://example.databricks.com/jobs/10/runs/254829128118533',
            params: { example_id: 'ex-unknown' },
          },
        ],
        installBaseRelease: null,
        installInputsDigest: null,
        problem: null,
      },
      loading: false,
      error: null,
    });

    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/benchmarks?tab=runs']}>
        <BenchmarksPage />
      </MemoryRouter>
    );

    expect(html).toContain('Started');
    expect(html).toContain('Review');
    expect(html).toContain('Generate');
    expect(html).toContain('Intake');
    expect(html).toContain('Succeeded');
    expect(html).toContain('Running');
    expect(html).toContain('Failed');
    expect(html).toContain('Canceled');
    expect(html).toContain('Canceled by Databricks');
    expect(html).toContain('Not run');
    expect(html).toContain('Unknown');
    // Non-error terminal states (USER_CANCELED, SKIPPED, CANCELED) must NOT render with destructive (red) classes,
    // and non-terminal active states (RUNNING) render with the info tone (blue), not warn (amber).
    expect(html).toMatch(/bg-muted[^>]*>Canceled</);
    expect(html).toMatch(/bg-info-subtle[^>]*>.*?Running</);
    expect(html).not.toMatch(/bg-warning-subtle[^>]*>.*?Running</);
    expect(html).toMatch(/bg-warning-subtle[^>]*>.*?Not run</);
    expect(html).toMatch(/bg-warning-subtle[^>]*>.*?Canceled by Databricks</);
    expect(html).toMatch(/bg-destructive-subtle[^>]*>.*?Failed</);
    // Raw Jobs 2.2 codes stay in title attributes, never as visible table status text.
    const runsTableMatch = html.match(/<table[^>]*>[\s\S]*?<\/table>/g)?.pop() ?? '';
    const visibleTableText = runsTableMatch.replace(/<[^>]+>/g, ' ');
    expect(visibleTableText).not.toContain('·');
    expect(visibleTableText).not.toMatch(
      /\b(?:TERMINATED|RUN_EXECUTION_ERROR|USER_CANCELED|SKIPPED|CANCELED|FUTURE_STATE|SOME_CODE)\b/
    );
    expect(html).not.toContain('min-w-[200px]');
  });

  it('Step 3 S1 & S2: real-DOM Benchmarks Recent runs opens SidePanel via row click/Enter and overflow menu Inspect, restores focus to connected row on close, and never hijacks child keydowns', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              activeEvalSuite: 'envs/dev/suites/own-work.yaml',
              suites: [],
              customTasks: [],
              installInputsDigest: null,
              proofQueryError: null,
              problem: null,
            }),
        })
      )
    );
    jsonState.set('examples', {
      data: {
        user: 'admin',
        examples: [],
        runs: [
          {
            run: 245546066856025,
            job: 'generate',
            state: 'TERMINATED',
            result: 'SUCCESS',
            startedAt: Date.now() - 3600_000,
            url: 'https://example.databricks.com/jobs/20/runs/245546066856025',
            params: { task_slug: 'bench-orders-pipeline-2', primary_example_id: 'orders-pipeline-2' },
          },
        ],
        installBaseRelease: null,
        installInputsDigest: null,
        problem: null,
      },
      loading: false,
      error: null,
    });

    type TreeNode = {
      tagName?: string;
      textContent?: string;
      isConnected?: boolean;
      childNodes?: ReadonlyArray<unknown>;
      getAttribute?: (name: string) => string | null;
    };
    const isTreeNode = (v: unknown): v is TreeNode => typeof v === 'object' && v !== null;
    const findAll = (root: unknown, pred: (el: TreeNode) => boolean, out: TreeNode[] = []): TreeNode[] => {
      if (!isTreeNode(root)) return out;
      if (pred(root)) out.push(root);
      for (const child of root.childNodes ?? []) findAll(child, pred, out);
      return out;
    };
    const reactPropsOf = (el: TreeNode): { onClick?: (e: unknown) => void; onKeyDown?: (e: unknown) => void } => {
      const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
      return entry ? (entry[1] as { onClick?: (e: unknown) => void; onKeyDown?: (e: unknown) => void }) : {};
    };

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter initialEntries={['/benchmarks?tab=runs']}>
        <BenchmarksPage />
      </MemoryRouter>,
      dom.container
    );

    const table = findAll(dom.container, (el) => el.getAttribute?.('data-testid') === 'recent-benchmark-runs-table')[0];
    expect(table).toBeDefined();
    const bodyRows = findAll(
      table,
      (el) =>
        (el.tagName === 'TR' && el.getAttribute?.('tabindex') !== null) ||
        (el.tagName === 'TR' && typeof reactPropsOf(el).onKeyDown === 'function')
    );
    expect(bodyRows.length).toBeGreaterThanOrEqual(1);
    const runRow = bodyRows[0];
    expect(runRow.isConnected).toBe(true);

    // S1: Enter on child run-id <a> link must NOT be prevented and must NOT open SidePanel
    const runLink = findAll(runRow, (el) => el.tagName === 'A')[0];
    expect(runLink).toBeDefined();
    const linkPrevent = vi.fn();
    act(() => {
      reactPropsOf(runRow).onKeyDown?.({
        key: 'Enter',
        target: runLink,
        currentTarget: runRow,
        preventDefault: linkPrevent,
      });
    });
    expect(linkPrevent).not.toHaveBeenCalled();
    expect(findAll(dom.container, (el) => el.getAttribute?.('data-testid') === 'mock-sheet-dialog')).toHaveLength(0);

    // S2 Path 1: Enter directly on the row opens SidePanel; closing restores focus to the real connected <tr>
    const rowPrevent = vi.fn();
    act(() => {
      reactPropsOf(runRow).onKeyDown?.({
        key: 'Enter',
        target: runRow,
        currentTarget: runRow,
        preventDefault: rowPrevent,
      });
    });
    expect(rowPrevent).toHaveBeenCalledTimes(1);
    const dialog1 = findAll(dom.container, (el) => el.getAttribute?.('data-testid') === 'mock-sheet-dialog')[0];
    expect(dialog1).toBeDefined();
    expect(dialog1.textContent).toContain('Run 245546066856025');
    const closeBtn1 = findAll(dialog1, (el) => el.getAttribute?.('data-testid') === 'mock-sheet-close')[0];
    dom.document.activeElement = null;
    act(() => {
      reactPropsOf(closeBtn1).onClick?.({});
    });
    expect(findAll(dom.container, (el) => el.getAttribute?.('data-testid') === 'mock-sheet-dialog')).toHaveLength(0);
    expect(dom.document.activeElement).toBe(runRow);

    // S2 Path 2: Overflow menu -> "Inspect details" when active menu item unmounts (Radix behavior) still restores focus to connected <tr>
    const unmountedMenuItem = dom.document.createElement('button');
    dom.container.appendChild(unmountedMenuItem);
    unmountedMenuItem.focus();
    dom.container.removeChild(unmountedMenuItem);
    expect(unmountedMenuItem.isConnected).toBe(false);

    const inspectBtn = findAll(
      runRow,
      (el) => el.tagName === 'BUTTON' && (el.textContent ?? '').includes('Inspect details')
    )[0];
    expect(inspectBtn).toBeDefined();
    act(() => {
      reactPropsOf(inspectBtn).onClick?.({});
    });
    const dialog2 = findAll(dom.container, (el) => el.getAttribute?.('data-testid') === 'mock-sheet-dialog')[0];
    expect(dialog2).toBeDefined();
    expect(dialog2.textContent).toContain('Run 245546066856025');
    const closeBtn2 = findAll(dialog2, (el) => el.getAttribute?.('data-testid') === 'mock-sheet-close')[0];
    act(() => {
      reactPropsOf(closeBtn2).onClick?.({});
    });
    expect(findAll(dom.container, (el) => el.getAttribute?.('data-testid') === 'mock-sheet-dialog')).toHaveLength(0);
    expect(dom.document.activeElement).toBe(runRow);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    mounted.unmount();
    dom.cleanup();
    vi.unstubAllGlobals();
  });

  it('A2b: collapses v2 metric controls under per-metric Advanced disclosure by default, refuses gating+collector, and formats raw unit proofs', () => {
    const htmlStep2 = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage
          initialState={{
            step: 2,
            metrics: [
              {
                name: 'rmsd_angstrom',
                description: 'Heavy-atom backbone RMSD',
                kind: 'continuous',
                direction: 'lower_is_better',
                range: [0, 20],
                unit: 'Å',
                source: 'collector',
                provenance: 'in-container',
              },
              {
                name: 'valid_structure',
                description: 'Output parses with zero clashes',
                kind: 'gating',
                direction: 'higher_is_better',
                range: [0, 1],
                source: 'tests',
              },
            ],
          }}
        />
      </MemoryRouter>
    );

    // Per-metric Advanced disclosure is collapsed by default (no `open` attribute on <details>)
    expect(htmlStep2).toContain('<details data-testid="metric-advanced-0"');
    expect(htmlStep2).not.toContain('<details open="" data-testid="metric-advanced-0"');
    expect(htmlStep2).toContain('<details data-testid="metric-advanced-1"');
    expect(htmlStep2).not.toContain('<details open="" data-testid="metric-advanced-1"');
    expect(htmlStep2).toContain('aria-label="Metric 1 kind"');
    expect(htmlStep2).toContain('aria-label="Metric 1 direction"');
    expect(htmlStep2).toContain('aria-label="Metric 1 source"');
    expect(htmlStep2).toContain('aria-label="Metric 1 range min"');
    expect(htmlStep2).toContain('aria-label="Metric 1 range max"');
    expect(htmlStep2).toContain('aria-label="Metric 1 unit"');
    expect(htmlStep2).toContain('value="Å"');
    // Collector provenance note appears for collector metric (Metric 1), NOT tests metric (Metric 2)
    expect(htmlStep2).toContain('data-testid="metric-collector-provenance-0"');
    expect(htmlStep2).toContain('provenance: in-container');
    expect(htmlStep2).not.toContain('data-testid="metric-collector-provenance-1"');

    // Step 3 shows configured metrics summary and blocks launch if kind='gating' && source='collector'
    const htmlStep3Bad = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage
          initialState={{
            step: 3,
            metrics: [
              {
                name: 'energy_gate',
                description: 'Collector gating refused until A1b',
                kind: 'gating',
                source: 'collector',
                range: [-100, 0],
                unit: 'kcal/mol',
              },
            ],
          }}
        />
      </MemoryRouter>
    );
    expect(htmlStep3Bad).toContain('data-testid="step3-metrics-summary"');
    expect(htmlStep3Bad).toContain('Fix the named metric validation errors in Step 2 before starting generation.');

    // Step 4 formats raw unit proof scores without multiplying by 100% or falsely warning on lower_is_better nop >= 1
    const htmlStep4 = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage
          initialState={{
            step: 4,
            genSummary: {
              genId: 'gen-fold',
              taskSlug: 'fold-check',
              status: 'passed',
              proofPassed: true,
              advisories: 0,
              metrics: [
                {
                  name: 'rmsd_angstrom',
                  description: 'Heavy-atom RMSD',
                  kind: 'continuous',
                  direction: 'lower_is_better',
                  range: [0, 20],
                  unit: 'Å',
                  source: 'collector',
                  provenance: 'in-container',
                  tests: [],
                  good: 1.45,
                  weak: 4.2,
                  nop: 12.5,
                },
              ],
            },
          }}
        />
      </MemoryRouter>
    );
    expect(htmlStep4).toContain('1.45 Å');
    expect(htmlStep4).toContain('4.20 Å');
    expect(htmlStep4).toContain('12.50 Å');
    expect(htmlStep4).not.toContain('this metric passes even with no change');
  });

  it('P0-1: routes every session-builder entry point to /evals?view=benchmarks&tab=create and opens the create tab', () => {
    const htmlCreate = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/evals?view=benchmarks&tab=create']}>
        <BenchmarksPage />
      </MemoryRouter>
    );
    expect(htmlCreate).toContain('data-active-tab="create"');

    const tourStop = TOUR_STOPS.find((s) => s.id === 'benchmarks');
    expect(tourStop?.route).toBe('/evals?view=benchmarks&tab=create');

    const gettingStartedItem = GETTING_STARTED_ITEMS_META.find((i) => i.id === 'first_benchmark_added');
    expect(gettingStartedItem?.actionPath).toBe('/evals?view=benchmarks&tab=create');

    const startChangeSetRow = PAGE_PLAIN_COPY.changeSets.startChangeSet.rows.find((r) => r.id === 'benchmarks');
    expect(startChangeSetRow?.to).toBe('/evals?view=benchmarks&tab=create');

    const paletteDest = COMMAND_PALETTE_DESTINATIONS.find((d) => d.id === 'evals-benchmarks');
    expect(paletteDest?.to).toBe('/evals?view=benchmarks&tab=create');
  });

  it('P0-2: Step 4 surfaces early generation crashes (genSummary === null) instead of swallowing them behind empty-state copy', () => {
    // Crash before summary line -> genSummary is null, genStatus has error & url.
    const crashHtml = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage
          initialState={{
            step: 4,
            genSummary: null,
            genStatus: {
              run: 987654,
              job: 'generate',
              state: 'TERMINATED',
              result: 'FAILED',
              url: 'https://example.databricks.com/jobs/20/runs/987654',
              intakeSummary: null,
              generateSummary: null,
              error: 'Sandbox creation timed out after 600s',
            },
          }}
        />
      </MemoryRouter>
    );
    expect(crashHtml).toContain('data-testid="benchmark-generate-failed-alert"');
    expect(crashHtml).toContain('Generation run failed before producing a task summary');
    expect(crashHtml).toContain('Sandbox creation timed out after 600s');
    expect(crashHtml).toContain('Open Run 987654 in Databricks');
    expect(crashHtml).toContain('Back to Step 3');
    expect(crashHtml).not.toContain('No task-generation run selected yet');

    // Crash with null error falls back to formatted run-ended message (still never empty state).
    const crashFallbackHtml = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage
          initialState={{
            step: 4,
            genSummary: null,
            genStatus: {
              run: 987655,
              job: 'generate',
              state: 'TERMINATED',
              result: 'TIMEDOUT',
              url: null,
              intakeSummary: null,
              generateSummary: null,
              error: null,
            },
          }}
        />
      </MemoryRouter>
    );
    expect(crashFallbackHtml).toContain('data-testid="benchmark-generate-failed-alert"');
    expect(crashFallbackHtml).toContain('cap-benchmark-generate');
    expect(crashFallbackHtml).not.toContain('No task-generation run selected yet');

    // Proof failure with summary surfaces genStatus.error and cites cap-draft-change (not adopt_benchmark.py).
    const proofFailHtml = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage
          initialState={{
            step: 4,
            genSummary: {
              genId: 'gen-fail-1',
              taskSlug: 'fix-schema',
              status: 'failed_proof',
              proofPassed: false,
              advisories: 0,
            },
            genStatus: {
              run: 987656,
              job: 'generate',
              state: 'TERMINATED',
              result: 'FAILED',
              url: 'https://example.databricks.com/jobs/20/runs/987656',
              intakeSummary: null,
              generateSummary: null,
              error: 'proof failed for fix-schema (gen-fail-1): weak solution scored 1.0',
            },
          }}
        />
      </MemoryRouter>
    );
    expect(proofFailHtml).toContain('data-testid="benchmark-proof-failed-alert"');
    expect(proofFailHtml).toContain('proof failed for fix-schema (gen-fail-1): weak solution scored 1.0');
    expect(proofFailHtml).toContain('cap-draft-change');
    expect(proofFailHtml).not.toContain('adopt_benchmark.py');

    // Clean Step 4 with neither summary nor status still shows the empty state.
    const emptyHtml = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage initialState={{ step: 4, genSummary: null, genStatus: null }} />
      </MemoryRouter>
    );
    expect(emptyHtml).toContain('No task-generation run selected yet');
    expect(emptyHtml).not.toContain('data-testid="benchmark-generate-failed-alert"');
  });

  it('P1-4: Step 4 previews instruction.md, Dockerfile, solve.sh, weak.sh, report.json proof scores & advisories, fixes 2-point proof copy, and hides grader tests until toggled', () => {
    // 2-point proof (no weak.sh): must NOT hard-code "oracle=1, weak<1, nop=0" and hides grader by default.
    const twoPointHtml = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage
          initialState={{
            step: 4,
            genSummary: {
              genId: 'gen-2pt',
              taskSlug: 'fix-sql',
              status: 'passed',
              proofPassed: true,
              advisories: 1,
            },
            taskPreview: {
              primaryExampleId: 'ex-sql',
              genId: 'gen-2pt',
              taskDir: '/Volumes/cat/cap_evals/benchmark_sessions/ex-sql/generated/gen-2pt/task',
              report: {
                status: 'passed',
                proofPassed: true,
                hasWeak: false,
                proof: {
                  good: { reward: 1, integrity: 1 },
                  weak: null,
                  nop: { reward: 0, integrity: 1 },
                  errors: [],
                },
                advisories: ['Helper function normalize_sql is imported by hidden test'],
                staticIssues: [],
                lintErrors: [],
                errorTail: [],
              },
              instruction: {
                path: 'instruction.md',
                content: '# Fix SQL drift\nUpdate parser.',
                truncated: false,
                bytes: 32,
              },
              dockerfile: { path: 'environment/Dockerfile', content: 'FROM ubuntu:24.04', truncated: false, bytes: 17 },
              solveSh: {
                path: 'solution/solve.sh',
                content: '#!/usr/bin/env bash\necho ok',
                truncated: false,
                bytes: 27,
              },
              weakSh: null,
              graderIncluded: false,
              graderFiles: [],
            },
          }}
        />
      </MemoryRouter>
    );
    expect(twoPointHtml).toContain('2-point proof: oracle=1, nop=0 (no weak.sh)');
    expect(twoPointHtml).not.toContain('oracle=1, weak&lt;1, nop=0');
    expect(twoPointHtml).toContain('reward=1.00, integrity=1.00');
    expect(twoPointHtml).toContain('reward=0.00, integrity=1.00');
    expect(twoPointHtml).toContain('Not included (2-point proof)');
    expect(twoPointHtml).toContain('Helper function normalize_sql is imported by hidden test');
    expect(twoPointHtml).toContain('# Fix SQL drift');
    expect(twoPointHtml).toContain('FROM ubuntu:24.04');
    expect(twoPointHtml).toContain('echo ok');
    expect(twoPointHtml).toContain('Show grader');
    expect(twoPointHtml).toContain('data-testid="generated-task-grader-hidden-note"');
    expect(twoPointHtml).not.toContain('data-testid="generated-task-grader-preview"');

    // 3-point proof (with weak.sh) + showGrader=true: shows weak.sh, 3-point label, and grader files.
    const threePointGraderHtml = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage
          initialState={{
            step: 4,
            showGrader: true,
            genSummary: {
              genId: 'gen-3pt',
              taskSlug: 'fix-sql',
              status: 'passed',
              proofPassed: true,
              advisories: 0,
            },
            taskPreview: {
              primaryExampleId: 'ex-sql',
              genId: 'gen-3pt',
              taskDir: '/Volumes/cat/cap_evals/benchmark_sessions/ex-sql/generated/gen-3pt/task',
              report: {
                status: 'passed',
                proofPassed: true,
                hasWeak: true,
                proof: {
                  good: { reward: 1, integrity: 1 },
                  weak: { reward: 0.25, integrity: 1 },
                  nop: { reward: 0, integrity: 1 },
                  errors: [],
                },
                advisories: [],
                staticIssues: [],
                lintErrors: [],
                errorTail: [],
              },
              instruction: { path: 'instruction.md', content: '# Fix SQL drift', truncated: false, bytes: 15 },
              dockerfile: { path: 'environment/Dockerfile', content: 'FROM ubuntu:24.04', truncated: false, bytes: 17 },
              solveSh: { path: 'solution/solve.sh', content: 'echo solve', truncated: false, bytes: 10 },
              weakSh: { path: 'solution/weak.sh', content: 'echo weak', truncated: false, bytes: 9 },
              graderIncluded: true,
              graderFiles: [
                { path: 'tests/test.sh', content: 'exec bash verify.sh', truncated: false, bytes: 19 },
                {
                  path: 'tests/hidden/test_sql.py',
                  content: 'def test_sql(): assert True',
                  truncated: false,
                  bytes: 27,
                },
              ],
            },
          }}
        />
      </MemoryRouter>
    );
    expect(threePointGraderHtml).toContain('3-point proof: oracle=1, weak&lt;1, nop=0');
    expect(threePointGraderHtml).toContain('reward=0.25, integrity=1.00');
    expect(threePointGraderHtml).toContain('solution/weak.sh');
    expect(threePointGraderHtml).toContain('echo weak');
    expect(threePointGraderHtml).toContain('Hide grader');
    expect(threePointGraderHtml).toContain('data-testid="generated-task-grader-preview"');
    expect(threePointGraderHtml).toContain('tests/hidden/test_sql.py');
    expect(threePointGraderHtml).toContain('def test_sql(): assert True');
  });

  it('P1-4 interactive DOM: fetches /api/cc/benchmarks/generated-preview without include_grader by default and re-fetches with include_grader=true when Show grader is clicked', async () => {
    const requestedUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) => {
        const url = String(input);
        requestedUrls.push(url);
        const includeGrader = url.includes('include_grader=true');
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              primaryExampleId: 'ex-dom',
              genId: 'gen-dom',
              taskDir: '/Volumes/cat/cap_evals/benchmark_sessions/ex-dom/generated/gen-dom/task',
              report: {
                status: 'passed',
                proofPassed: true,
                hasWeak: false,
                proof: {
                  good: { reward: 1, integrity: 1 },
                  weak: null,
                  nop: { reward: 0, integrity: 1 },
                  errors: [],
                },
                advisories: [],
                staticIssues: [],
                lintErrors: [],
                errorTail: [],
              },
              instruction: { path: 'instruction.md', content: '# DOM preview prompt', truncated: false, bytes: 20 },
              dockerfile: { path: 'environment/Dockerfile', content: 'FROM ubuntu:24.04', truncated: false, bytes: 17 },
              solveSh: { path: 'solution/solve.sh', content: 'echo ok', truncated: false, bytes: 7 },
              weakSh: null,
              graderIncluded: includeGrader,
              graderFiles: includeGrader
                ? [{ path: 'tests/hidden/test_dom.py', content: 'assert 1 == 1', truncated: false, bytes: 13 }]
                : [],
            }),
        });
      })
    );

    type TreeNode = {
      tagName?: string;
      textContent?: string;
      childNodes?: ReadonlyArray<unknown>;
      getAttribute?: (name: string) => string | null;
    };
    const isTreeNode = (v: unknown): v is TreeNode => typeof v === 'object' && v !== null;
    const findAll = (root: unknown, pred: (el: TreeNode) => boolean, out: TreeNode[] = []): TreeNode[] => {
      if (!isTreeNode(root)) return out;
      if (pred(root)) out.push(root);
      for (const child of root.childNodes ?? []) findAll(child, pred, out);
      return out;
    };
    const reactPropsOf = (el: TreeNode): { onClick?: (e: unknown) => void } => {
      const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
      return entry ? (entry[1] as { onClick?: (e: unknown) => void }) : {};
    };

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter initialEntries={['/evals?view=benchmarks&tab=create']}>
        <BenchmarksPage
          initialState={{
            step: 4,
            primaryExampleId: 'ex-dom',
            genSummary: {
              genId: 'gen-dom',
              taskSlug: 'bench-ex-dom',
              status: 'passed',
              proofPassed: true,
              advisories: 0,
            },
          }}
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const previewUrlsBefore = requestedUrls.filter((u) => u.includes('/api/cc/benchmarks/generated-preview'));
    expect(previewUrlsBefore).toHaveLength(1);
    expect(previewUrlsBefore[0]).toContain('primary_example_id=ex-dom');
    expect(previewUrlsBefore[0]).toContain('gen_id=gen-dom');
    expect(previewUrlsBefore[0]).not.toContain('include_grader=true');
    expect(dom.container.textContent).toContain('# DOM preview prompt');
    expect(dom.container.textContent).not.toContain('assert 1 == 1');

    const toggleBtn = findAll(dom.container, (el) => el.getAttribute?.('data-testid') === 'toggle-show-grader')[0];
    expect(toggleBtn).toBeDefined();
    await act(async () => {
      reactPropsOf(toggleBtn).onClick?.({});
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const previewUrlsAfter = requestedUrls.filter((u) => u.includes('/api/cc/benchmarks/generated-preview'));
    expect(previewUrlsAfter.some((u) => u.includes('include_grader=true'))).toBe(true);
    expect(dom.container.textContent).toContain('tests/hidden/test_dom.py');
    expect(dom.container.textContent).toContain('assert 1 == 1');

    mounted.unmount();
    dom.cleanup();
    vi.unstubAllGlobals();
  });

  it('NIT: inspectExistingGenerateRun clears stale genStatus and genSummary immediately before polling a different run', async () => {
    jsonState.set('examples', {
      data: {
        user: 'admin',
        examples: [],
        runs: [
          {
            run: 777001,
            job: 'generate',
            state: 'TERMINATED',
            result: 'SUCCESS',
            startedAt: Date.now() - 60_000,
            url: 'https://example.databricks.com/jobs/20/runs/777001',
            params: { gen_id: 'gen-new', task_slug: 'bench-new', primary_example_id: 'ex-new' },
          },
        ],
        installBaseRelease: null,
        installInputsDigest: null,
        problem: null,
      },
      loading: false,
      error: null,
    });

    // Keep /api/cc/benchmarks/runs/777001 pending so we observe the in-flight polling state before it resolves.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise(() => {
            // intentionally pending
          })
      )
    );

    type TreeNode = {
      tagName?: string;
      textContent?: string;
      childNodes?: ReadonlyArray<unknown>;
      getAttribute?: (name: string) => string | null;
    };
    const isTreeNode = (v: unknown): v is TreeNode => typeof v === 'object' && v !== null;
    const findAll = (root: unknown, pred: (el: TreeNode) => boolean, out: TreeNode[] = []): TreeNode[] => {
      if (!isTreeNode(root)) return out;
      if (pred(root)) out.push(root);
      for (const child of root.childNodes ?? []) findAll(child, pred, out);
      return out;
    };
    const reactPropsOf = (el: TreeNode): { onClick?: (e: unknown) => void } => {
      const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
      return entry ? (entry[1] as { onClick?: (e: unknown) => void }) : {};
    };

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter initialEntries={['/evals?view=benchmarks&tab=runs']}>
        <BenchmarksPage
          initialState={{
            step: 4,
            genSummary: null,
            genStatus: {
              run: 111000,
              job: 'generate',
              state: 'TERMINATED',
              result: 'FAILED',
              url: 'https://example.databricks.com/jobs/20/runs/111000',
              intakeSummary: null,
              generateSummary: null,
              error: 'Stale earlier failure that must not flash',
            },
          }}
        />
      </MemoryRouter>,
      dom.container
    );

    // Before clicking Review on run 777001, the stale failure alert is present in the mounted create tab content.
    expect(dom.container.textContent).toContain('Stale earlier failure that must not flash');

    const reviewBtn = findAll(
      dom.container,
      (el) => el.tagName === 'BUTTON' && (el.textContent ?? '').trim() === 'Review'
    )[0];
    expect(reviewBtn).toBeDefined();

    await act(async () => {
      reactPropsOf(reviewBtn).onClick?.({ stopPropagation: () => undefined });
      await Promise.resolve();
    });

    // While polling run 777001, stale failure alert & error text must be cleared immediately.
    expect(
      findAll(dom.container, (el) => el.getAttribute?.('data-testid') === 'benchmark-generate-failed-alert')
    ).toHaveLength(0);
    expect(dom.container.textContent).not.toContain('Stale earlier failure that must not flash');
    expect(dom.container.textContent).toContain('Run 777001');

    mounted.unmount();
    dom.cleanup();
    vi.unstubAllGlobals();
  });
});

describe('Studio task builder', () => {
  const study: StudySpecRevision = {
    study_id: 'sdk',
    revision_num: 2,
    status: 'card_locked',
    current_step: 6,
    owner_user: 'tester',
    assistant_session_id: null,
    created_at: '2026-12-13T01:00:00Z',
    purpose_brief: null,
    value_card: null,
    value_card_digest: 'a'.repeat(64),
    card_locked_by: null,
    card_locked_at: null,
    study_lock_digest: null,
    study_locked_at: null,
    study_locked_by: null,
    environment: null,
    metrics: null,
    arms_plan: null,
    subject: { example_ids: ['missing', 'saved'] },
    claims_matrix: {
      suite_name: 'envs/dev/suites/sdk.yaml',
      rows: [
        {
          task_slug: 'repair',
          claim_id: 'C1',
          claims_covered: ['C1'],
          origin: 'from_session',
          work_type: 'fix',
          prompt_goal: 'Repair the parser',
          gating_reward_rule: 'All inputs parse',
          report_only_metrics: [],
        },
      ],
    },
  };

  it('opens the single matching session at cost review, preserves edits and never submits', async () => {
    const dom = installTestDom();
    vi.useFakeTimers();
    capturedButtons.length = 0;
    const request = vi.fn((url: string, _init?: RequestInit) =>
      Promise.resolve(
        url === '/api/cc/studies/sdk'
          ? Response.json({ canEdit: true, study })
          : Response.json({ previewDigest: 'a'.repeat(64), preview: { tasks: 1, attempts: 1, display: 'unknown' } })
      )
    );
    vi.stubGlobal('fetch', request);
    jsonState.set('examples', {
      data: {
        examples: [{ exampleId: 'other' }, { exampleId: 'saved' }],
        runs: [],
      },
    });
    const mounted = mountReact(
      <MemoryRouter>
        <StudioTasks guided study={study} onSelectStep={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    onTestFinished(() => {
      mounted.unmount();
      dom.cleanup();
      jsonState.clear();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(dom.container.textContent).toContain('Cost preview & confirmation');
    expect(dom.container.textContent).toContain('I have reviewed this cost preview');
    expect(dom.container.textContent).not.toContain('Replace the current generation draft');
    const lastButton = (text: string) => capturedButtons.filter((button) => button.text.includes(text)).at(-1);
    expect(lastButton('Start generation')?.disabled).toBe(true);
    function inputs(node: typeof dom.container): (typeof dom.container)[] {
      if (node.tagName === 'INPUT') return [node];
      return node.childNodes.flatMap((child) => ('tagName' in child ? inputs(child as typeof dom.container) : []));
    }
    const fields = inputs(dom.container);
    expect(fields.map((field) => field.value)).toEqual(
      expect.arrayContaining(['repair', 'fix', 'Repair the parser\nAcceptance check — All inputs parse'])
    );
    const slug = fields.find((field) => field.value === 'repair')!;
    const props = Object.entries(slug).find(([key]) => key.startsWith('__reactProps$'))![1] as {
      onChange: (e: { target: { value: string } }) => void;
    };
    act(() => props.onChange({ target: { value: 'edited' } }));
    act(() => {
      lastButton('Hide task builder')!.onClick!();
    });
    act(() => {
      lastButton('Build from a saved session')!.onClick!();
    });
    expect(inputs(dom.container).some((field) => field.value === 'edited')).toBe(true);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      '/api/cc/studies/sdk',
      '/api/cc/studies/sdk',
      expect.stringContaining('/api/cc/benchmarks/cost-preview?'),
    ]);
    expect(request.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
  });

  it('leaves the manual builder closed and directs planned uploads to the editor without staging', () => {
    const manual = renderToStaticMarkup(<StudioTasks study={study} onSelectStep={vi.fn()} />);
    expect(manual).toContain('Build from a saved session');
    expect(manual).not.toContain('study-task-import');
    const upload = {
      ...study,
      claims_matrix: {
        rows: [{ ...study.claims_matrix!.rows[0], origin: 'uploaded' as const }],
      },
    };
    const guided = renderToStaticMarkup(<StudioTasks guided study={upload} onSelectStep={vi.fn()} />);
    expect(guided).toContain('Harbor task folder or ZIP');
    expect(guided).toContain('Open task editor');
    expect(guided).not.toContain('study-task-import');
    expect(guided).not.toContain('benchmark-task-upload-section');
  });
});

describe('Pick from workspace', () => {
  function mountPicker(
    mode: 'studio' | 'single' | 'wizard' = 'studio',
    examples: { exampleId: string; label: string; retentionExpiresAt?: string | null }[] = [
      { exampleId: 'fix-sql', label: 'good' },
    ]
  ) {
    const dom = installTestDom();
    const replaceState = vi.fn();
    Object.assign(dom.windowTarget, {
      location: { search: '', href: 'http://localhost/benchmarks?tab=create' },
      history: { replaceState },
    });
    const onSelect = vi.fn();
    const onSelectMany = vi.fn();
    const request = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
    vi.stubGlobal('fetch', request);
    jsonState.set('sessions', {
      data: {
        sessions: [
          { sourceKind: 'agent_turns', sessionId: 'Fix.SQL', turns: 3, sourceRevision: 'a'.repeat(64) },
          { sourceKind: 'session_review', sessionId: 'Fix.SQL', turns: 4, sourceRevision: 'b'.repeat(64) },
          { sourceKind: 'agent_turns', sessionId: 'Fix/SQL', turns: 1, sourceRevision: 'c'.repeat(64) },
          { sourceKind: 'agent_turns', sessionId: 'bad session', sourceRevision: 'c'.repeat(64) },
          { sourceKind: 'agent_turns', sessionId: 'missing-revision' },
          { sourceKind: 'agent_turns', sessionId: 'workspace-secret-14', sourceRevision: 'd'.repeat(64) },
        ],
        notes: [],
      },
    });
    jsonState.set('examples', { data: { examples, runs: [] } });
    const mounted = mountReact(
      <MemoryRouter initialEntries={['/benchmarks?tab=create']}>
        <BenchmarksPage
          studio={
            mode === 'wizard'
              ? undefined
              : {
                  kind: 'example',
                  onSelect,
                  onSelectMany: mode === 'studio' ? onSelectMany : undefined,
                }
          }
        />
      </MemoryRouter>,
      dom.container
    );
    onTestFinished(() => {
      mounted.unmount();
      dom.cleanup();
      jsonState.clear();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    type Props = {
      'data-testid'?: string;
      'data-tab-trigger'?: string;
      'aria-pressed'?: boolean;
      value?: string;
      type?: string;
      checked?: boolean;
      disabled?: boolean;
      onClick?: () => void;
      onChange?: (event: { target: { value: string; checked: boolean } }) => void;
    };
    function props(id: string) {
      function find(node: object): Props | undefined {
        const entry = Object.entries(node).find(([k]) => k.startsWith('__reactProps$'));
        const p = entry?.[1] as Props | undefined;
        if (
          p &&
          (p['data-testid'] === id ||
            p['data-tab-trigger'] === id ||
            (id === 'confirm' && p.type === 'checkbox') ||
            (id === 'generate' && p.onClick && (node as HTMLElement).textContent?.includes('Start generation')))
        )
          return p;
        for (const child of (node as { childNodes?: object[] }).childNodes ?? []) {
          const found = find(child);
          if (found) return found;
        }
        return undefined;
      }
      const result = find(dom.container);
      if (!result) throw new Error('Missing control ' + id);
      return result;
    }
    const click = async (id: string) => {
      const p = props(id);
      expect(p.disabled).not.toBe(true);
      await act(async () => {
        p.onClick!();
        await Promise.resolve();
      });
    };
    const change = (id: string, value = '') => {
      const p = props(id);
      expect(p.disabled).not.toBe(true);
      act(() => p.onChange!({ target: { value, checked: !p.checked } }));
    };
    act(() => props('workspace').onClick!());
    const review = async (...indices: number[]) => {
      for (const i of indices) change('workspace-session-' + i);
      await click('workspace-review');
      return indices.map((_, i) => {
        const id = props(indices.length === 1 ? 'intake-example-id' : 'workspace-example-' + i).value!;
        expect(id).toMatch(/^ex-[a-f0-9]{16}$/);
        return id;
      });
    };
    const posts = () =>
      request.mock.calls
        .filter(([, init]) => init?.method === 'POST')
        .map(([, init]) => JSON.parse(init?.body as string) as Record<string, unknown>);
    const manualReview = async (sessionId: string, sourceRevision = 'e'.repeat(64)) => {
      const beforeLookup = request.mock.calls.length;
      request.mockResolvedValueOnce(
        Response.json({ sessions: [{ sourceKind: 'agent_turns', sessionId, turns: 5, sourceRevision }], notes: [] })
      );
      await click('workspace-manual-review');
      await act(async () => {
        await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(beforeLookup + 1));
      });
      expect(request.mock.calls[beforeLookup][0]).toMatch(
        /^\/api\/cc\/benchmarks\/sessions\?sourceKind=agent_turns&sessionKey=[a-f0-9]{64}$/
      );
      expect(posts()).toEqual([]);
    };
    return {
      replaceState,
      props,
      change,
      click,
      review,
      manualReview,
      posts,
      request,
      onSelect,
      onSelectMany,
      container: dom.container,
    };
  }

  const started = (run: number) => Response.json({ run });
  const ended = (run: number, exampleId: string | null, result = 'SUCCESS') =>
    Response.json({
      run,
      job: 'intake',
      state: 'TERMINATED',
      result,
      intakeSummary: exampleId ? { exampleId } : null,
    });

  it('omits expired active rows and drops a checked example when it expires while the picker is open', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T08:00:00Z'));
    const ui = mountPicker('studio', [
      { exampleId: 'fix-sql', label: 'good', retentionExpiresAt: '2026-12-21T23:59:59-08:00' },
      { exampleId: 'expiring', label: 'partly', retentionExpiresAt: '2026-12-22T00:00:01-08:00' },
      { exampleId: 'valid', label: 'bad', retentionExpiresAt: '2026-12-23T08:00:00Z' },
      { exampleId: 'new', label: 'good', retentionExpiresAt: null },
    ]);
    await ui.click('existing');
    expect(ui.container.textContent).not.toContain('fix-sql');
    ui.change('existing-example-expiring');
    ui.change('existing-example-valid');
    ui.change('existing-example-new');
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(ui.container.textContent).not.toContain('expiring');
    await ui.click('existing-add-selected');
    expect(ui.onSelectMany).toHaveBeenCalledExactlyOnceWith(['valid', 'new']);
    expect(ui.onSelect).not.toHaveBeenCalled();
    await ui.click('workspace');
    await ui.review(0);
    expect(ui.props('intake-example-id').value).toMatch(/^ex-[a-f0-9]{16}$/);
    expect(ui.request).not.toHaveBeenCalled();
  });

  it('checks expiry again when a background tab resumes before its timer fires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-22T08:00:00Z'));
    const ui = mountPicker('studio', [
      { exampleId: 'expiring', label: 'bad', retentionExpiresAt: '2026-12-22T08:01:00Z' },
      { exampleId: 'valid', label: 'good', retentionExpiresAt: null },
    ]);
    await ui.click('existing');
    const addOne = capturedButtons.filter((button) => button.text === 'Add example expiring').at(-1);
    ui.change('existing-example-expiring');
    ui.change('existing-example-valid');
    vi.setSystemTime(new Date('2026-12-22T08:01:00Z'));
    addOne!.onClick!();
    expect(ui.onSelect).not.toHaveBeenCalled();
    await ui.click('existing-add-selected');
    expect(ui.onSelectMany).toHaveBeenCalledExactlyOnceWith(['valid']);
  });

  it.each(['old', 'no-longer-listed'])('does not restore the unavailable primary %s on the generation step', (id) => {
    jsonState.set('examples', {
      data: {
        examples: [
          { exampleId: 'old', label: 'bad', retentionExpiresAt: '2000-01-01T00:00:00Z' },
          { exampleId: 'valid', label: 'good', retentionExpiresAt: null },
        ],
        runs: [],
      },
    });
    onTestFinished(() => jsonState.clear());
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage initialState={{ step: 3, primaryExampleId: id }} />
      </MemoryRouter>
    );
    expect(html).toContain('A selected example is unavailable or has expired');
    expect(html).not.toContain(`<option value="${id}"`);
    expect(html).toContain('<option value="valid"');
  });

  it('reviews selections by source and session, disambiguates IDs, and blocks invalid or duplicate edits before POST', async () => {
    const ui = mountPicker();
    expect(ui.props('workspace-session-3').disabled).toBe(true);
    expect(ui.props('workspace-session-4').disabled).toBe(true);
    ui.change('workspace-session-0');
    ui.change('workspace-session-1');
    ui.change('workspace-session-0');
    expect(ui.props('workspace-session-1').checked).toBe(true);
    await ui.click('workspace-clear');
    expect(ui.props('workspace-review').disabled).toBe(true);
    const ids = await ui.review(1, 0, 2);
    expect(new Set(ids).size).toBe(3);
    for (const invalid of ['../bad', 'a'.repeat(65), ids[0], 'fix-sql', 'fix-sql-2', 'fix_sql', '']) {
      ui.change('workspace-example-1', invalid);
      expect(ui.props('workspace-intake').disabled).toBe(true);
    }
    ui.change('workspace-example-1', 'custom');
    expect(ui.props('workspace-intake').disabled).toBe(false);
    expect(ui.request).not.toHaveBeenCalled();
  });

  it.each(['manual', 'listed'])(
    'keeps %s session IDs out of drafts, run links and public example names',
    async (mode) => {
      const ui = mountPicker('wizard');
      const sid = 'workspace-secret-14';
      if (mode === 'manual') {
        ui.change('workspace-manual-id', sid);
        await ui.manualReview(sid);
      } else await ui.click('workspace-single-5');
      const neutral = ui.props('intake-example-id').value!;
      expect(neutral).toMatch(/^ex-[a-f0-9]{16}$/);
      for (const copy of [sid, 'workspace_secret_14', sid + '-2']) {
        ui.change('intake-example-id', copy);
        expect(ui.props('workspace-intake').disabled).toBe(true);
        expect(ui.container.textContent).toContain('unrelated to the private session ID');
      }
      expect(ui.posts()).toHaveLength(0);
      ui.change('intake-example-id', neutral);
      ui.request
        .mockResolvedValueOnce(started(88))
        .mockResolvedValueOnce(Response.json({ run: 88, job: 'intake', state: 'RUNNING' }));
      await ui.click('workspace-intake');
      expect(ui.posts()).toHaveLength(1);
      expect(ui.posts()[0].exampleId).toBe(neutral);
      expect(JSON.stringify(ui.replaceState.mock.calls)).not.toMatch(/workspace[-_]secret|exampleId|sourceRevision/);
      expect(ui.replaceState.mock.calls.at(-1)?.[2]).toContain('intakeRunId=88');
      expect(ui.request.mock.calls.some(([url]) => url.includes(sid))).toBe(false);
    }
  );

  it('blocks copying a different selected session into another row of the batch', async () => {
    const ui = mountPicker();
    await ui.review(0, 5);
    ui.change('workspace-example-0', 'workspace-secret-14');
    expect(ui.props('workspace-intake').disabled).toBe(true);
    expect(ui.posts()).toEqual([]);
  });

  it('waits for each terminal run, retries failed jobs only, and returns all IDs to Studio once in selection order', async () => {
    const ui = mountPicker();
    const [first, , last] = await ui.review(1, 0, 2);
    ui.change('workspace-label-1', 'bad');
    ui.change('workspace-example-1', 'custom');
    vi.useFakeTimers();
    ui.request
      .mockResolvedValueOnce(started(10))
      .mockResolvedValueOnce(Response.json({ run: 10, job: 'intake', state: 'RUNNING' }))
      .mockResolvedValueOnce(ended(10, first))
      .mockResolvedValueOnce(started(11))
      .mockResolvedValueOnce(ended(11, null, 'FAILED'))
      .mockResolvedValueOnce(started(12))
      .mockResolvedValueOnce(ended(12, last));
    await ui.click('workspace-intake');
    expect(ui.props('workspace-intake').disabled).toBe(true);
    expect(ui.posts()).toHaveLength(1);
    expect(ui.posts()[0]).toMatchObject({
      sourceKind: 'session_review',
      sourceSessionId: 'Fix.SQL',
      sourceRevision: 'b'.repeat(64),
      exampleId: first,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(ui.request.mock.calls.map(([url]) => url.split('/').pop())).toEqual([
      'ingest',
      '10',
      '10',
      'ingest',
      '11',
      'ingest',
      '12',
    ]);
    expect(ui.posts()[1]).toMatchObject({
      sourceKind: 'agent_turns',
      sourceRevision: 'a'.repeat(64),
      exampleId: 'custom',
      label: 'bad',
    });
    expect(ui.container.textContent).toContain('2 of 3 registered');
    expect(ui.container.textContent).toContain('Retry failed sessions');
    expect(ui.onSelectMany).not.toHaveBeenCalled();
    ui.request.mockResolvedValueOnce(started(13)).mockResolvedValueOnce(ended(13, 'custom'));
    await ui.click('workspace-intake');
    expect(ui.posts().map((p) => p.exampleId)).toEqual([first, 'custom', last, 'custom']);
    expect(ui.posts()[1].intakeRequestId).not.toBe(ui.posts()[3].intakeRequestId);
    expect(ui.onSelectMany).toHaveBeenCalledExactlyOnceWith([first, 'custom', last]);
    expect(ui.onSelect).not.toHaveBeenCalled();
  });

  it('rechecks an uncertain run without a second POST and allows explicit continuation after a rejected intake', async () => {
    const ui = mountPicker();
    const [first] = await ui.review(0, 1);
    ui.request
      .mockResolvedValueOnce(started(20))
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce(ended(20, first))
      .mockResolvedValueOnce(Response.json({ error: 'Session unavailable' }, { status: 403 }));
    await ui.click('workspace-intake');
    expect(ui.posts()).toHaveLength(1);
    await ui.click('benchmark-retry-status');
    expect(ui.request.mock.calls.map(([url]) => url.split('/').pop())).toEqual(['ingest', '20', '20', 'ingest']);
    expect(ui.container.textContent).toContain('Session unavailable');
    expect(ui.onSelect).not.toHaveBeenCalled();
    await ui.click('workspace-continue');
    expect(ui.onSelect).toHaveBeenCalledExactlyOnceWith(first);
    expect(ui.onSelectMany).not.toHaveBeenCalled();
  });

  it('pauses on a lost submission response and preserves successes when resuming', async () => {
    const ui = mountPicker();
    const ids = await ui.review(0, 1, 2);
    ui.request
      .mockResolvedValueOnce(started(23))
      .mockResolvedValueOnce(ended(23, ids[0]))
      .mockRejectedValueOnce(new Error('Lost response'))
      .mockResolvedValueOnce(started(24))
      .mockResolvedValueOnce(ended(24, ids[1]))
      .mockResolvedValueOnce(started(25))
      .mockResolvedValueOnce(ended(25, ids[2]));
    await ui.click('workspace-intake');
    expect(ui.posts()).toHaveLength(2);
    expect(ui.container.textContent).toContain('This job may have started');
    expect(ui.onSelectMany).not.toHaveBeenCalled();
    await ui.click('workspace-intake');
    // The repeated HTTP request carries the original Jobs idempotency key.
    expect(ui.posts()[1].intakeRequestId).toEqual(expect.any(String));
    expect(ui.posts()[2]).toEqual(ui.posts()[1]);
    expect(new Set(ui.posts().map((p) => p.intakeRequestId)).size).toBe(3);
    expect(ui.request.mock.calls.filter(([url]) => url.endsWith('/24'))).toHaveLength(1);
    expect(ui.onSelectMany).toHaveBeenCalledExactlyOnceWith(ids);
  });

  it('waits through a retry and continues after skipped and internal-error runs without registering them', async () => {
    const ui = mountPicker();
    const [, , last] = await ui.review(0, 1, 2);
    vi.useFakeTimers();
    ui.request
      .mockResolvedValueOnce(started(51))
      .mockResolvedValueOnce(Response.json({ run: 51, job: 'intake', state: 'WAITING_FOR_RETRY' }))
      .mockResolvedValueOnce(Response.json({ run: 51, job: 'intake', state: 'SKIPPED', result: null }))
      .mockResolvedValueOnce(started(52))
      .mockResolvedValueOnce(Response.json({ run: 52, job: 'intake', state: 'INTERNAL_ERROR', result: null }))
      .mockResolvedValueOnce(started(53))
      .mockResolvedValueOnce(ended(53, last));
    await ui.click('workspace-intake');
    expect(ui.posts()).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(ui.container.textContent).toContain('1 of 3 registered · 2 failed');
    await ui.click('workspace-continue');
    expect(ui.onSelect).toHaveBeenCalledExactlyOnceWith(last);
  });

  it('persists an interruption warning instead of a single intake run for a batch', async () => {
    const ui = mountPicker('wizard');
    await ui.review(0, 1);
    ui.request
      .mockResolvedValueOnce(started(61))
      .mockResolvedValueOnce(Response.json({ run: 61, job: 'intake', state: 'RUNNING' }));
    await ui.click('workspace-intake');
    const saved = String(ui.replaceState.mock.calls.at(-1)?.[2]);
    expect(saved).toContain('batchInterrupted');
    expect(saved).not.toMatch(/intakeRunId|exampleId|fix-sql/);
  });

  it('does not accept a mismatched intake result or start the next session until status is confirmed', async () => {
    const ui = mountPicker();
    const ids = await ui.review(1, 0);
    ui.request
      .mockResolvedValueOnce(started(26))
      .mockResolvedValueOnce(
        Response.json({
          run: 26,
          state: 'TERMINATED',
          result: 'SUCCESS',
          job: 'intake',
          intakeSummary: { exampleId: '../unexpected' },
        })
      )
      .mockResolvedValueOnce(ended(26, null))
      .mockResolvedValueOnce(ended(26, ids[0]))
      .mockResolvedValueOnce(started(27))
      .mockResolvedValueOnce(ended(27, ids[1]));
    await ui.click('workspace-intake');
    expect(ui.posts()).toHaveLength(1);
    expect(ui.onSelectMany).not.toHaveBeenCalled();
    await ui.click('benchmark-retry-status');
    expect(ui.posts()).toHaveLength(1);
    await ui.click('benchmark-retry-status');
    expect(ui.posts()).toHaveLength(2);
    expect(ui.onSelectMany).toHaveBeenCalledExactlyOnceWith(ids);
  });

  it.each(['single', 'manual', 'checked', 'wizard'])('keeps the %s single-session flow', async (source) => {
    const ui = mountPicker(source === 'single' || source === 'wizard' ? source : 'studio');
    if (source === 'manual') {
      ui.change('workspace-session-0');
      ui.change('workspace-manual-id', ' My:manual ');
      expect(ui.props('workspace-session-0').checked).toBe(false);
      await ui.manualReview('My:manual');
    } else if (source === 'checked') await ui.review(0);
    else await ui.click('workspace-single-0');
    expect(ui.container.textContent).toContain('revision ' + (source === 'manual' ? 'e' : 'a').repeat(12));
    const id = ui.props('intake-example-id').value!;
    expect(id).toMatch(/^ex-[a-f0-9]{16}$/);
    expect(ui.posts()).toEqual([]);
    ui.request.mockResolvedValueOnce(started(30)).mockResolvedValueOnce(ended(30, null));
    await ui.click('workspace-intake');
    expect(ui.posts()[0].sourceSessionId).toBe(source === 'manual' ? 'My:manual' : 'Fix.SQL');
    expect(ui.posts()[0].sourceRevision).toBe((source === 'manual' ? 'e' : 'a').repeat(64));
    if (source === 'wizard') expect(ui.onSelect).not.toHaveBeenCalled();
    else expect(ui.onSelect).toHaveBeenCalledExactlyOnceWith(id);
    expect(ui.onSelectMany).not.toHaveBeenCalled();
  });

  it.each(['unbound', 'different'])('blocks an %s manual lookup before intake', async (failure) => {
    const ui = mountPicker();
    ui.change('workspace-manual-id', 'Private:One');
    await ui.manualReview(
      failure === 'different' ? 'Private:Two' : 'Private:One',
      failure === 'unbound' ? '' : 'a'.repeat(64)
    );
    expect(ui.props('workspace-intake').disabled).toBe(true);
    expect(ui.container.textContent).toContain('Could not verify this session.');
    expect(ui.posts()).toHaveLength(0);
  });

  it('keeps a selected revision through a lost response and never silently upgrades a stale selection', async () => {
    const ui = mountPicker();
    await ui.click('workspace-single-0');
    ui.request.mockRejectedValueOnce(new Error('Lost')).mockResolvedValueOnce(Response.json({}, { status: 409 }));
    await ui.click('workspace-intake');
    jsonState.set('sessions', {
      data: { sessions: [{ sourceKind: 'agent_turns', sessionId: 'Fix.SQL', sourceRevision: 'f'.repeat(64) }] },
    });
    await ui.click('workspace-intake');
    expect(ui.posts()).toHaveLength(2);
    expect(ui.posts()[0].sourceRevision).toBe('a'.repeat(64));
    expect(ui.posts()[1]).toEqual(ui.posts()[0]);
    expect(ui.onSelect).not.toHaveBeenCalled();
  });

  it('recovers a lost single submission with its original ID, then retries just a failed run with a fresh ID', async () => {
    const ui = mountPicker();
    await ui.click('workspace-single-0');
    ui.request
      .mockRejectedValueOnce(new Error('Lost response'))
      .mockResolvedValueOnce(started(31))
      .mockResolvedValueOnce(ended(31, null, 'FAILED'))
      .mockResolvedValueOnce(started(32))
      .mockResolvedValueOnce(ended(32, 'corrected'));
    await ui.click('workspace-intake');
    expect(ui.container.textContent).toContain('Resume with the same request');
    expect(ui.posts()[0].intakeRequestId).toEqual(expect.any(String));
    expect(ui.onSelect).not.toHaveBeenCalled();
    await ui.click('workspace-intake');
    expect(ui.posts()[1]).toEqual(ui.posts()[0]);
    expect(ui.container.textContent).toContain('Retry failed session');
    expect(ui.onSelect).not.toHaveBeenCalled();
    ui.change('workspace-example-0', 'corrected');
    await ui.click('workspace-intake');
    expect(ui.posts()).toHaveLength(3);
    expect(ui.posts()[2].intakeRequestId).not.toBe(ui.posts()[0].intakeRequestId);
    expect(ui.onSelect).toHaveBeenCalledExactlyOnceWith('corrected');
    expect(ui.replaceState).not.toHaveBeenCalled();
  });

  it('never attaches another example from a mismatched single receipt or starts a new job to check status', async () => {
    const ui = mountPicker();
    ui.change('workspace-manual-id', 'Private:One');
    await ui.manualReview('Private:One');
    const id = ui.props('intake-example-id').value!;
    ui.request
      .mockResolvedValueOnce(Response.json({ run: 33, exampleId: 'other' }))
      .mockResolvedValueOnce(started(34))
      .mockResolvedValueOnce(ended(33, id))
      .mockResolvedValueOnce(ended(34, 'other'))
      .mockResolvedValueOnce(ended(34, id));
    await ui.click('workspace-intake');
    expect(ui.request).toHaveBeenCalledTimes(2);
    await ui.click('workspace-intake');
    expect(ui.posts()[1]).toEqual(ui.posts()[0]);
    await ui.click('benchmark-retry-status');
    expect(ui.onSelect).not.toHaveBeenCalled();
    await ui.click('benchmark-retry-status');
    expect(ui.posts()).toHaveLength(2);
    expect(ui.onSelect).toHaveBeenCalledExactlyOnceWith(id);
  });

  it('passes only successful examples into generation even before the refreshed example list catches up', async () => {
    const ui = mountPicker('wizard');
    const [, second, third] = await ui.review(0, 1, 2);
    vi.useFakeTimers();
    ui.request
      .mockResolvedValueOnce(started(40))
      .mockResolvedValueOnce(ended(40, null, 'FAILED'))
      .mockResolvedValueOnce(started(41))
      .mockResolvedValueOnce(ended(41, second))
      .mockResolvedValueOnce(started(42))
      .mockResolvedValueOnce(ended(42, third))
      .mockResolvedValueOnce(
        Response.json({ previewDigest: 'a'.repeat(64), preview: { tasks: 1, attempts: 1, display: 'unknown' } })
      )
      .mockResolvedValueOnce(Response.json({ error: 'test ends at submission' }, { status: 400 }));
    await ui.click('workspace-intake');
    await ui.click('workspace-continue');
    expect(ui.props('benchmark-primary-example').value).toBe(second);
    expect(ui.props('benchmark-pair-' + third)['aria-pressed']).toBe(true);
    ui.change('benchmark-primary-example', third);
    expect(ui.props('benchmark-pair-' + second)['aria-pressed']).toBe(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(450);
    });
    expect(ui.props('generate').disabled).toBe(true);
    ui.change('confirm');
    await ui.click('generate');
    expect(ui.request.mock.calls.at(-1)?.[0]).toBe('/api/cc/benchmarks/generate');
    expect(ui.posts().at(-1)).toMatchObject({ primaryExampleId: third, exampleIds: [third, second] });
  });
});
