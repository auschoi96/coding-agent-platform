import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '@/lib/test-dom';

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

vi.mock('@databricks/appkit-ui/react', () => {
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
          <button type="button" ref={ref as never} onClick={handler as never} {...attrs}>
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
    Tabs: ({ value, children }: { value?: string; children?: ReactNode }) => (
      <div data-active-tab={value}>{children}</div>
    ),
    TabsContent: ({ value, children }: { value?: string; children?: ReactNode }) => (
      <div data-tab-content={value}>{children}</div>
    ),
    TabsList: passthrough('div'),
    TabsTrigger: ({ value, children }: { value?: string; children?: ReactNode }) => (
      <button type="button" data-tab-trigger={value}>
        {children}
      </button>
    ),
  };
});

vi.mock('@/components/ValueSuiteBuilderPanel', () => ({
  ValueSuiteBuilderPanel: () => <div data-testid="mock-value-suite-builder">Value suite runbook body</div>,
}));

vi.mock('@/lib/kit', () => ({
  useKit: () => ({ workspaceUrl: 'https://example.databricks.com', catalog: 'test_cat', target: 'dev' }),
  useJson: (url: string) => {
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
import { BenchmarksPage } from './Benchmarks';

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
            codingAgent: 'claude-code',
            model: 'm1',
            turns: 5,
            lastTime: null,
          },
          {
            sourceKind: 'session_review',
            sessionId: 'sess-codex-2',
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
        location: { search: '?step=2&exampleId=ex-1' },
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
    expect(html).toMatch(/bg-secondary[^>]*>Canceled</);
    expect(html).toMatch(/bg-info-subtle[^>]*>.*?Running</);
    expect(html).not.toMatch(/bg-warning\/15[^>]*>.*?Running</);
    expect(html).toMatch(/bg-warning\/15[^>]*>.*?Not run</);
    expect(html).toMatch(/bg-warning\/15[^>]*>.*?Canceled by Databricks</);
    expect(html).toMatch(/bg-destructive\/12[^>]*>.*?Failed</);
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
});
