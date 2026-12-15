import { act, useEffect, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useNavigate, useSearchParams } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';

const dialogState = vi.hoisted(() => ({
  onOpenChange: null as ((open: boolean) => void) | null,
}));

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'label') => {
    function MockUi({
      children,
      disabled,
      onClick,
      'data-testid': testId,
      className,
    }: {
      children?: ReactNode;
      disabled?: boolean;
      onClick?: () => void;
      'data-testid'?: string;
      className?: string;
      [k: string]: unknown;
    }) {
      if (tag === 'button') {
        return (
          <button
            type="button"
            disabled={Boolean(disabled)}
            onClick={onClick}
            data-testid={testId}
            className={className}
          >
            {children}
          </button>
        );
      }
      if (tag === 'span') return <span data-testid={testId}>{children}</span>;
      if (tag === 'label') return <label data-testid={testId}>{children}</label>;
      return <div data-testid={testId}>{children}</div>;
    }
    return MockUi;
  };

  function MockDialog({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (v: boolean) => void;
    children?: ReactNode;
  }) {
    useEffect(() => {
      dialogState.onOpenChange = onOpenChange ?? null;
      return () => {
        if (dialogState.onOpenChange === onOpenChange) {
          dialogState.onOpenChange = null;
        }
      };
    }, [onOpenChange]);
    if (!open) return null;
    return (
      <div data-testid="mock-dialog" data-open="true">
        <button type="button" data-testid="mock-dialog-close" onClick={() => onOpenChange?.(false)}>
          Close
        </button>
        {children}
      </div>
    );
  }

  function MockTabs({
    value,
    children,
  }: {
    value?: string;
    onValueChange?: (v: string) => void;
    children?: ReactNode;
    className?: string;
  }) {
    return (
      <div data-testid="benchmarks-tabs-root" data-active-tab={value}>
        {children}
      </div>
    );
  }

  function MockTabsTrigger({ value, children }: { value: string; children?: ReactNode }) {
    return (
      <button type="button" data-testid={`benchmarks-tab-trigger-${value}`}>
        {children}
      </button>
    );
  }

  function MockTabsContent({ value, children }: { value: string; children?: ReactNode; className?: string }) {
    return <div data-testid={`benchmarks-tab-content-${value}`}>{children}</div>;
  }

  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    AlertTitle: passthrough('div'),
    Badge: passthrough('span'),
    Button: passthrough('button'),
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardDescription: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Dialog: MockDialog,
    DialogContent: passthrough('div'),
    DialogDescription: passthrough('div'),
    DialogFooter: passthrough('div'),
    DialogHeader: passthrough('div'),
    DialogTitle: passthrough('div'),
    Empty: passthrough('div'),
    EmptyDescription: passthrough('div'),
    EmptyHeader: passthrough('div'),
    EmptyTitle: passthrough('div'),
    Input: () => <input />,
    Label: passthrough('label'),
    Popover: passthrough('div'),
    PopoverContent: passthrough('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
    SheetContent: passthrough('div'),
    SheetDescription: passthrough('div'),
    SheetFooter: passthrough('div'),
    SheetHeader: passthrough('div'),
    SheetTitle: passthrough('div'),
    Skeleton: passthrough('div'),
    Table: passthrough('div'),
    TableBody: passthrough('div'),
    TableCell: passthrough('div'),
    TableHead: passthrough('div'),
    TableHeader: passthrough('div'),
    TableRow: passthrough('div'),
    Tabs: MockTabs,
    TabsContent: MockTabsContent,
    TabsList: passthrough('div'),
    TabsTrigger: MockTabsTrigger,
  };
});

vi.mock('@/components/BenchmarkTaskUploadPanel', () => ({
  BenchmarkTaskUploadPanel: () => <div data-testid="mock-benchmark-upload-panel" />,
}));

vi.mock('@/components/FailureClustersSection', () => ({
  FailureClustersSection: () => <section id="where-agents-struggle" data-testid="failure-clusters-section" />,
}));

vi.mock('@/components/ValueSuiteBuilderPanel', () => ({
  ValueSuiteBuilderPanel: () => <section id="build-value-suite" data-testid="value-suite-builder-panel" />,
}));

vi.mock('@/components/GeneratedTaskPreview', () => ({
  GeneratedTaskPreview: () => <div />,
}));

vi.mock('@/components/TaskAdvancedEditor', () => ({
  TaskAdvancedEditor: () => <div />,
}));

vi.mock('@/components/ProofLogSummary', () => ({
  ProofLogSummary: () => <div />,
}));

vi.mock('@/lib/kit', () => ({
  useCatalogParams: () => ({ catalog: 'test_cat' }),
  useKit: () => ({
    context: {
      catalog: 'test_cat',
      target: 'dev',
      workspaceUrl: 'https://example.databricks.com',
      user: 'admin@example.com',
      isApprover: true,
    },
    loading: false,
    error: null,
  }),
  useJson: () => ({ data: null, loading: false, error: null, reload: vi.fn() }),
  workspaceLink: () => null,
}));

vi.mock('@/lib/swr-query', () => ({
  useSwrAnalyticsQuery: () => ({ data: [], loading: false, error: null, refresh: vi.fn() }),
}));

import { installTestDom, mountReact } from '../lib/test-dom';
import { resolveEvalsHubView } from '@/lib/navigation';
import { BenchmarksPage } from '@/pages/Benchmarks';

function EvalsHubHarness({ onReady }: { onReady?: (go: (to: string) => void) => void }) {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  onReady?.((to) => {
    void navigate(to);
  });
  const view = resolveEvalsHubView(searchParams);
  return (
    <>
      <span data-testid="current-search">{searchParams.toString()}</span>
      {view === 'benchmarks' ? <BenchmarksPage /> : <div data-testid="evals-default-view" />}
    </>
  );
}

interface MiniNodeLike {
  nodeType: number;
  textContent?: string;
  getAttribute?: (name: string) => string | null;
  childNodes?: ReadonlyArray<MiniNodeLike>;
}

function findByTestId(root: MiniNodeLike, id: string): MiniNodeLike | null {
  if (typeof root.getAttribute === 'function' && root.getAttribute('data-testid') === id) return root;
  for (const child of root.childNodes ?? []) {
    const found = findByTestId(child, id);
    if (found) return found;
  }
  return null;
}

describe('BenchmarksPage in-app URL navigation sync (tab=create & runbook=value-suite)', () => {
  let cleanupDom: (() => void) | null = null;
  let unmount: (() => void) | null = null;

  afterEach(() => {
    unmount?.();
    unmount = null;
    cleanupDom?.();
    cleanupDom = null;
    dialogState.onOpenChange = null;
  });

  it('switches activeTab from suites to create when navigating /evals?section=suites -> /evals?view=benchmarks&tab=create within one mounted router', () => {
    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    let go: ((to: string) => void) | null = null;
    const mounted = mountReact(
      <MemoryRouter initialEntries={['/evals?section=suites']}>
        <Routes>
          <Route
            path="/evals"
            element={
              <EvalsHubHarness
                onReady={(fn) => {
                  go = fn;
                }}
              />
            }
          />
        </Routes>
      </MemoryRouter>,
      dom.container
    );
    unmount = mounted.unmount;

    const tabsRoot = findByTestId(dom.container, 'benchmarks-tabs-root');
    expect(tabsRoot?.getAttribute?.('data-active-tab')).toBe('suites');

    // Navigate via React Router (same mounted BenchmarksPage instance) to /evals?view=benchmarks&tab=create
    act(() => {
      go?.('/evals?view=benchmarks&tab=create');
    });

    const updatedTabsRoot = findByTestId(dom.container, 'benchmarks-tabs-root');
    expect(updatedTabsRoot?.getAttribute?.('data-active-tab')).toBe('create');
  });

  it('opens the Value-suite CLI runbook dialog on /evals?view=benchmarks&runbook=value-suite and clears ?runbook on close', () => {
    const dom = installTestDom();
    cleanupDom = dom.cleanup;

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/evals?view=benchmarks&runbook=value-suite']}>
        <Routes>
          <Route path="/evals" element={<EvalsHubHarness />} />
        </Routes>
      </MemoryRouter>,
      dom.container
    );
    unmount = mounted.unmount;

    expect(findByTestId(dom.container, 'mock-dialog')).toBeTruthy();
    expect(findByTestId(dom.container, 'mock-dialog-close')).toBeTruthy();
    expect(findByTestId(dom.container, 'value-suite-builder-panel')).toBeTruthy();
    expect(findByTestId(dom.container, 'current-search')?.textContent).toContain('runbook=value-suite');
    expect(dialogState.onOpenChange).toBeTypeOf('function');

    // Closing the dialog clears ?runbook=value-suite from the URL and keeps the dialog closed.
    act(() => {
      dialogState.onOpenChange?.(false);
    });

    expect(findByTestId(dom.container, 'mock-dialog')).toBeNull();
    expect(findByTestId(dom.container, 'current-search')?.textContent).toBe('view=benchmarks');
  });
});
