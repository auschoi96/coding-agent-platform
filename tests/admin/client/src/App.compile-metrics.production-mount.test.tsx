import type { ReactNode } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { clearSwrCache } from '@/lib/swr-query';
import { installTestDom, mountReact } from './lib/test-dom';

// Production-mount test driving the real <App /> on /benchmarks through
// BenchmarkTaskUploadPanel -> TaskAdvancedEditor ->
// POST /api/cc/benchmarks/staged-task/:stagingId/compile-metrics
// with fetch-only mocks (zero injected child props).

const routerHarness = vi.hoisted(() => ({
  initialRouteEntry: '/evals?view=benchmarks',
  capturedRoutes: null as Parameters<typeof import('react-router').createMemoryRouter>[0] | null,
}));

vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router');
  const React = await import('react');
  return {
    ...actual,
    createBrowserRouter: (routes: Parameters<typeof actual.createMemoryRouter>[0]) => {
      routerHarness.capturedRoutes = routes;
      return actual.createMemoryRouter(routes, { initialEntries: [routerHarness.initialRouteEntry] });
    },
    RouterProvider: (props: Parameters<typeof actual.RouterProvider>[0]) => {
      const freshRouter = React.useMemo(
        () =>
          routerHarness.capturedRoutes
            ? actual.createMemoryRouter(routerHarness.capturedRoutes, {
                initialEntries: [routerHarness.initialRouteEntry],
              })
            : props.router,
        [props.router]
      );
      return React.createElement(actual.RouterProvider, { ...props, router: freshRouter });
    },
  };
});

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', theme: 'light', setTheme: vi.fn() }),
}));

vi.mock('@databricks/appkit-ui/js', () => ({
  sql: {
    string: (v: string) => v,
    number: (v: number) => v,
    date: (v: string) => v,
  },
}));

vi.mock('@databricks/appkit-ui/react', async () => {
  const React = await import('react');
  const h = React.createElement;
  type Props = Record<string, unknown> & { children?: ReactNode };

  const passthrough = (tag: 'div' | 'span' | 'main' | 'label' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    const Comp = ({ children, ...rest }: Props) => {
      const safe: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rest)) {
        if (
          k === 'className' ||
          k === 'id' ||
          k === 'role' ||
          k === 'title' ||
          k === 'htmlFor' ||
          k.startsWith('data-') ||
          k.startsWith('aria-')
        ) {
          safe[k] = v;
        }
      }
      return h(tag, safe, children);
    };
    return Comp;
  };

  const Button = ({ children, asChild, onClick, disabled, type, ...rest }: Props) => {
    if (asChild) return h('span', { 'data-as-child': 'true' }, children);
    const safe: Record<string, unknown> = {
      type: (type as string | undefined) ?? 'button',
      disabled: Boolean(disabled),
      onClick: onClick as ((e: unknown) => void) | undefined,
    };
    for (const [k, v] of Object.entries(rest)) {
      if (k === 'className' || k === 'id' || k === 'title' || k.startsWith('data-') || k.startsWith('aria-')) {
        safe[k] = v;
      }
    }
    return h('button', safe, children);
  };

  const OpenGated = ({ open, children }: Props) => (open ? h('div', null, children) : null);

  const Input = ({ value, onChange, disabled, id, type, placeholder, ...rest }: Props) =>
    h('input', {
      id: id as string | undefined,
      type: (type as string | undefined) ?? 'text',
      value: (value as string | undefined) ?? '',
      disabled: Boolean(disabled),
      placeholder: placeholder as string | undefined,
      onChange: onChange as ((e: unknown) => void) | undefined,
      'data-testid': rest['data-testid'] as string | undefined,
      'aria-label': rest['aria-label'] as string | undefined,
    });

  const Textarea = ({ value, onChange, disabled, id, placeholder, ...rest }: Props) =>
    h('textarea', {
      id: id as string | undefined,
      value: (value as string | undefined) ?? '',
      disabled: Boolean(disabled),
      placeholder: placeholder as string | undefined,
      onChange: onChange as ((e: unknown) => void) | undefined,
      'data-testid': rest['data-testid'] as string | undefined,
      'aria-label': rest['aria-label'] as string | undefined,
    });

  const Checkbox = ({ checked, onCheckedChange, ...rest }: Props) =>
    h('input', {
      type: 'checkbox',
      checked: Boolean(checked),
      onChange: (e: { target?: { checked?: boolean } }) => {
        const fn = onCheckedChange as ((v: boolean) => void) | undefined;
        fn?.(Boolean(e.target?.checked));
      },
      'aria-label': rest['aria-label'] as string | undefined,
      'data-testid': rest['data-testid'] as string | undefined,
    });

  const DropdownMenuItem = ({ children, onSelect, onClick, disabled, ...rest }: Props) =>
    h(
      'button',
      {
        type: 'button',
        disabled: Boolean(disabled),
        onClick: (e: unknown) => {
          (onSelect as ((ev: unknown) => void) | undefined)?.(e);
          (onClick as ((ev: unknown) => void) | undefined)?.(e);
        },
        'data-testid': rest['data-testid'] as string | undefined,
      },
      children
    );

  const Div = passthrough('div');
  const Span = passthrough('span');
  const Label = passthrough('label');
  const FragmentWrap = ({ children }: Props) => h(React.Fragment, null, children);
  const stableAnalytics = { data: [] as unknown[], loading: false, error: null, refetch: () => {} };

  return {
    Alert: Div,
    AlertDescription: Div,
    AlertTitle: Div,
    Avatar: Div,
    AvatarFallback: Span,
    Badge: Span,
    Button,
    Card: Div,
    CardContent: Div,
    CardDescription: Div,
    CardFooter: Div,
    CardHeader: Div,
    CardTitle: Div,
    Checkbox,
    Collapsible: Div,
    CollapsibleContent: Div,
    CollapsibleTrigger: Button,
    CommandDialog: OpenGated,
    CommandEmpty: Div,
    CommandGroup: Div,
    CommandInput: Input,
    CommandItem: Button,
    CommandList: Div,
    CommandSeparator: Div,
    Dialog: OpenGated,
    DialogContent: Div,
    DialogDescription: Div,
    DialogFooter: Div,
    DialogHeader: Div,
    DialogTitle: Div,
    DropdownMenu: Div,
    DropdownMenuContent: Div,
    DropdownMenuItem,
    DropdownMenuLabel: Div,
    DropdownMenuSeparator: Div,
    DropdownMenuTrigger: FragmentWrap,
    Empty: Div,
    EmptyDescription: Div,
    EmptyHeader: Div,
    EmptyTitle: Div,
    Input,
    Kbd: Span,
    Label,
    Popover: Div,
    PopoverContent: Div,
    PopoverTrigger: FragmentWrap,
    ResourceStatusIndicator: () => null,
    ResourceStatusProvider: Div,
    Select: Div,
    SelectContent: Div,
    SelectItem: Div,
    SelectTrigger: Div,
    SelectValue: Span,
    Separator: Div,
    Sheet: OpenGated,
    SheetContent: Div,
    SheetDescription: Div,
    SheetHeader: Div,
    SheetTitle: Div,
    Sidebar: Div,
    SidebarContent: Div,
    SidebarFooter: Div,
    SidebarHeader: Div,
    SidebarInset: passthrough('main'),
    SidebarMenu: Div,
    SidebarMenuButton: ({ children }: Props) => h('div', null, children),
    SidebarMenuItem: Div,
    SidebarProvider: Div,
    SidebarRail: () => null,
    SidebarTrigger: () => h('button', { type: 'button', 'aria-label': 'Toggle sidebar', onClick: () => {} }),
    Skeleton: Div,
    Spinner: Span,
    Table: passthrough('table'),
    TableBody: passthrough('tbody'),
    TableCell: passthrough('td'),
    TableHead: passthrough('th'),
    TableHeader: passthrough('thead'),
    TableRow: passthrough('tr'),
    Tabs: Div,
    TabsContent: Div,
    TabsList: Div,
    TabsTrigger: Button,
    Textarea,
    Tooltip: FragmentWrap,
    TooltipContent: () => null,
    TooltipProvider: FragmentWrap,
    TooltipTrigger: FragmentWrap,
    useAnalyticsQuery: () => stableAnalytics,
  };
});

interface TestDomNode {
  tagName?: string;
  textContent?: string | null;
  childNodes?: unknown[];
  getAttribute?: (name: string) => string | null;
}

function reactPropsOf(node: TestDomNode | null | undefined): Record<string, unknown> | undefined {
  if (!node || typeof node !== 'object') return undefined;
  const k = Object.keys(node).find((x) => x.startsWith('__reactProps$'));
  return (k ? Object.getOwnPropertyDescriptor(node, k)?.value : undefined) as Record<string, unknown> | undefined;
}

function findByTestId(root: TestDomNode, testId: string): TestDomNode | undefined {
  const stack: TestDomNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.shift()!;
    if (cur.getAttribute?.('data-testid') === testId) return cur;
    for (const c of cur.childNodes ?? []) {
      if (c && typeof c === 'object') stack.push(c as TestDomNode);
    }
  }
  return undefined;
}

async function flushMicrotasks(rounds = 10): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  });
}

async function clickNode(node: TestDomNode | undefined, label: string): Promise<void> {
  if (!node) throw new Error(`Missing clickable node: ${label}`);
  const onClick = reactPropsOf(node)?.onClick as ((e?: unknown) => unknown) | undefined;
  if (typeof onClick !== 'function') throw new Error(`Node ${label} has no onClick handler`);
  await act(async () => {
    await onClick({ preventDefault: () => {}, stopPropagation: () => {} });
    await Promise.resolve();
  });
}

async function changeNode(node: TestDomNode | undefined, value: string, label: string): Promise<void> {
  if (!node) throw new Error(`Missing input node: ${label}`);
  const onChange = reactPropsOf(node)?.onChange as ((e: { target: { value: string } }) => void) | undefined;
  if (typeof onChange !== 'function') throw new Error(`Node ${label} has no onChange handler`);
  await act(async () => {
    onChange({ target: { value } });
    await Promise.resolve();
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('App production-mount — compile-metrics caller through real <App /> on /benchmarks', () => {
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    dom = installTestDom();
    if (typeof HTMLElement !== 'undefined' && !HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = vi.fn();
    }
  });

  afterEach(() => {
    dom.cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('drives /benchmarks -> Upload task -> Select staged task -> TaskAdvancedEditor -> POST /compile-metrics and updates task buffers & proof banner', async () => {
    const stagingId = 'stg-999999999999999999999999';
    const initialChecksum = '1'.repeat(64);
    const compiledChecksum = '9'.repeat(64);
    const calls: Array<{ method: string; url: string; headers?: Record<string, string>; body?: unknown }> = [];

    let compiledOnDisk = false;
    const compiledMetricsDoc = {
      schema_version: 2,
      metrics: {
        unit_pass_ratio: {
          kind: 'gating',
          direction: 'higher_is_better',
          range: [0, 1],
          unit: null,
          source: 'tests',
          tests: ['tests/hidden/test_core.py::test_ok'],
          description: 'Unit test ratio',
        },
        ruff_gate_ratio: {
          kind: 'gating',
          direction: 'higher_is_better',
          range: [0, 1],
          unit: null,
          source: 'collector',
          provenance: 'parent-process',
          description: 'Ruff clean ratio',
        },
      },
    };
    const compiledCollectorsDoc = {
      schema_version: 1,
      allowed_cli_executables: ['sdk-cli'],
      collectors: [
        {
          name: 'ruff_gate_ratio',
          source: 'collector',
          provenance: 'parent-process',
          gating_threshold: 1.0,
        },
      ],
    };

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      let parsedBody: unknown;
      if (typeof init?.body === 'string') {
        try {
          parsedBody = JSON.parse(init.body) as unknown;
        } catch {
          parsedBody = init.body;
        }
      }
      calls.push({
        method,
        url,
        headers: init?.headers as Record<string, string> | undefined,
        body: parsedBody,
      });

      if (url === '/api/cc/context') {
        return Promise.resolve(
          jsonResponse({
            catalog: 'test_cat',
            kitFolder: '/Workspace/kit',
            target: 'dev',
            probeAppId: 'probe-1',
            workspaceUrl: 'https://ws.example.com',
            user: 'admin@example.com',
          })
        );
      }
      if (url === '/api/cc/warmup') {
        return Promise.resolve(jsonResponse({ ok: true }));
      }
      if (url === '/api/cc/build') {
        return Promise.resolve(jsonResponse({ buildId: 'test-build' }));
      }
      if (url === '/api/cc/benchmarks/suites') {
        return Promise.resolve(
          jsonResponse({
            activeEvalSuite: 'own-work',
            suites: [],
            customTasks: [],
            installInputsDigest: 'a'.repeat(64),
            proofQueryError: null,
            problem: null,
          })
        );
      }
      if (url === '/api/cc/benchmarks/proof-runs') {
        return Promise.resolve(jsonResponse({ runs: [], problem: null }));
      }
      if (url === '/api/cc/benchmarks/staged') {
        return Promise.resolve(
          jsonResponse({
            tasks: [
              {
                stagingId,
                suggestedRepo: 'custom',
                suggestedSlug: 'metric-compile-task',
                taskName: 'custom/metric-compile-task',
                stagedAt: '2026-12-13T17:00:00Z',
                taskChecksum: initialChecksum,
                fileCount: 5,
                totalBytes: 420,
                hasMetricsJson: false,
                usesFromSessionTemplate: false,
              },
            ],
            problem: null,
          })
        );
      }
      if (url === `/api/cc/benchmarks/staged-task/${stagingId}/files` && method === 'GET') {
        const baseFiles = [
          {
            relPath: 'instruction.md',
            content: '# Fix the schema bug\n',
            bytes: 21,
            sha256: '2'.repeat(64),
          },
        ];
        if (compiledOnDisk) {
          const metricsText = `${JSON.stringify(compiledMetricsDoc, null, 2)}\n`;
          const collectorsText = `${JSON.stringify(compiledCollectorsDoc, null, 2)}\n`;
          baseFiles.push(
            { relPath: 'tests/metrics.json', content: metricsText, bytes: metricsText.length, sha256: '3'.repeat(64) },
            {
              relPath: 'tests/collectors.json',
              content: collectorsText,
              bytes: collectorsText.length,
              sha256: '4'.repeat(64),
            }
          );
        }
        return Promise.resolve(
          jsonResponse({
            stagingId,
            studioGenerated: false,
            taskChecksum: compiledOnDisk ? compiledChecksum : initialChecksum,
            files: baseFiles,
          })
        );
      }
      if (url === `/api/cc/benchmarks/staged-task/${stagingId}/compile-metrics` && method === 'POST') {
        compiledOnDisk = true;
        return Promise.resolve(
          jsonResponse({
            staged: {
              stagingId,
              suggestedRepo: 'custom',
              suggestedSlug: 'metric-compile-task',
              taskName: 'custom/metric-compile-task',
              taskChecksum: compiledChecksum,
              files: [
                { relPath: 'instruction.md', bytes: 21, sha256: '2'.repeat(64) },
                { relPath: 'tests/metrics.json', bytes: 145, sha256: '3'.repeat(64) },
                { relPath: 'tests/collectors.json', bytes: 185, sha256: '4'.repeat(64) },
              ],
              totalBytes: 351,
              hasMetricsJson: true,
              usesFromSessionTemplate: false,
              stagedAt: '2026-12-13T17:00:00Z',
              expiresAt: '2026-12-13T17:30:00Z',
            },
            changed: true,
            proofInvalidated: true,
            previousChecksum: initialChecksum,
            newChecksum: compiledChecksum,
            metricsDoc: compiledMetricsDoc,
            collectorsDoc: compiledCollectorsDoc,
            provenanceByMetric: {
              unit_pass_ratio: 'tests',
              ruff_gate_ratio: 'parent-process',
            },
          })
        );
      }
      if (url.startsWith('/api/cc/benchmarks/examples')) {
        return Promise.resolve(jsonResponse({ examples: [], runs: [], total: 0, problem: null }));
      }
      if (url.startsWith('/api/cc/benchmarks/sessions')) {
        return Promise.resolve(
          jsonResponse({ sessions: [], notes: [], harnesses: [], workTypes: [], total: 0, problem: null })
        );
      }
      if (url.startsWith('/api/cc/benchmarks/quarantine')) {
        return Promise.resolve(jsonResponse({ tasks: [] }));
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    clearSwrCache();
    routerHarness.initialRouteEntry = '/evals?view=benchmarks';
    const container = dom.document.createElement('div');
    const mounted = mountReact(<App />, container);

    try {
      await flushMicrotasks(12);

      // 1. Open Upload task dialog on /benchmarks
      await clickNode(findByTestId(container, 'open-upload-task-dialog'), 'open-upload-task-dialog');
      await flushMicrotasks(8);

      // 2. Select the staged task so TaskAdvancedEditor mounts inside staged-task-form
      await clickNode(findByTestId(container, `select-staged-${stagingId}`), `select-staged-${stagingId}`);
      await flushMicrotasks(6);

      // 3. Open TaskAdvancedEditor disclosure
      const details = findByTestId(container, 'task-advanced-editor');
      expect(details).toBeTruthy();
      await act(async () => {
        const onToggle = reactPropsOf(details)?.onToggle as
          | ((e: { currentTarget: { open: boolean } }) => void)
          | undefined;
        onToggle?.({ currentTarget: { open: true } });
        await Promise.resolve();
      });
      await flushMicrotasks(6);

      // 4. Verify CLI allowlist is hidden in study mode; enter Study ID + per-task test IDs and compile
      expect(findByTestId(container, 'compile-metrics-cli-allowlist-input')).toBeUndefined();
      await changeNode(
        findByTestId(container, 'compile-metrics-study-id-input'),
        'study-prod-mount-1',
        'compile-metrics-study-id-input'
      );
      await changeNode(
        findByTestId(container, 'compile-metrics-test-ids-input'),
        JSON.stringify({ unit_pass_ratio: ['tests/hidden/test_core.py::test_ok'] }),
        'compile-metrics-test-ids-input'
      );
      await clickNode(findByTestId(container, 'compile-metrics-submit-btn'), 'compile-metrics-submit-btn');
      await flushMicrotasks(6);

      // 5. Verify POST /api/cc/benchmarks/staged-task/:stagingId/compile-metrics fired with CSRF + payload (no CLI override)
      const compileCall = calls.find(
        (c) => c.method === 'POST' && c.url === `/api/cc/benchmarks/staged-task/${stagingId}/compile-metrics`
      );
      expect(compileCall).toBeDefined();
      expect(compileCall?.headers?.['X-CAP-Request']).toBe('1');
      expect(compileCall?.body).toEqual({
        study_id: 'study-prod-mount-1',
        test_ids_by_metric: { unit_pass_ratio: ['tests/hidden/test_core.py::test_ok'] },
      });
      const filesReloads = calls.filter(
        (c) => c.method === 'GET' && c.url === `/api/cc/benchmarks/staged-task/${stagingId}/files`
      );
      expect(filesReloads.length).toBeGreaterThanOrEqual(2);

      // 6. Verify UI updated: notice rendered, both files in editor tabs, metrics.json selected, proof banner shown
      const compileNotice = findByTestId(container, 'task-compile-metrics-notice');
      expect(compileNotice?.textContent ?? '').toContain('tests/metrics.json + tests/collectors.json');
      expect(compileNotice?.textContent ?? '').toContain('ruff_gate_ratio=parent-process');
      expect(compileNotice?.textContent ?? '').toContain('unit_pass_ratio=tests');
      expect(compileNotice?.textContent ?? '').toContain(compiledChecksum.slice(0, 12));
      expect(findByTestId(container, 'task-edit-file-tests/metrics.json')).toBeTruthy();
      expect(findByTestId(container, 'task-edit-file-tests/collectors.json')).toBeTruthy();
      expect(findByTestId(container, 'proof-invalidated-banner')).toBeTruthy();
      const textarea = findByTestId(container, 'task-edit-textarea');
      const rawTextareaVal = reactPropsOf(textarea)?.value;
      const textareaValue = typeof rawTextareaVal === 'string' ? rawTextareaVal : '';
      expect(textareaValue).toContain('"schema_version": 2');
      expect(textareaValue).toContain('"ruff_gate_ratio"');
      expect(textareaValue).toContain('tests/hidden/test_core.py::test_ok');
    } finally {
      mounted.unmount();
    }
  });

  it('ignores a delayed compile-metrics response for task A after switching to task B in BenchmarkTaskUploadPanel', async () => {
    const stagingIdA = 'stg-aaaaaaaaaaaaaaaaaaaaaaaa';
    const stagingIdB = 'stg-bbbbbbbbbbbbbbbbbbbbbbbb';
    const checksumA = 'a'.repeat(64);
    const checksumB = 'b'.repeat(64);
    const newChecksumA = 'e'.repeat(64);

    let resolveDelayedA!: (r: Response) => void;
    const delayedAPromise = new Promise<Response>((resolve) => {
      resolveDelayedA = resolve;
    });

    const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/cc/context') {
        return Promise.resolve(
          jsonResponse({
            catalog: 'test_cat',
            kitFolder: '/Workspace/kit',
            target: 'dev',
            probeAppId: 'probe-1',
            workspaceUrl: 'https://ws.example.com',
            user: 'admin@example.com',
          })
        );
      }
      if (url === '/api/cc/warmup') return Promise.resolve(jsonResponse({ ok: true }));
      if (url === '/api/cc/build') return Promise.resolve(jsonResponse({ buildId: 'test-build' }));
      if (url === '/api/cc/benchmarks/suites') {
        return Promise.resolve(
          jsonResponse({
            activeEvalSuite: 'own-work',
            suites: [],
            customTasks: [],
            installInputsDigest: 'a'.repeat(64),
            proofQueryError: null,
            problem: null,
          })
        );
      }
      if (url === '/api/cc/benchmarks/proof-runs') return Promise.resolve(jsonResponse({ runs: [], problem: null }));
      if (url === '/api/cc/benchmarks/staged') {
        return Promise.resolve(
          jsonResponse({
            tasks: [
              {
                stagingId: stagingIdA,
                suggestedRepo: 'custom',
                suggestedSlug: 'task-alpha',
                taskName: 'custom/task-alpha',
                stagedAt: '2026-12-13T17:00:00Z',
                taskChecksum: checksumA,
                fileCount: 5,
                totalBytes: 420,
                hasMetricsJson: false,
                usesFromSessionTemplate: false,
              },
              {
                stagingId: stagingIdB,
                suggestedRepo: 'custom',
                suggestedSlug: 'task-beta',
                taskName: 'custom/task-beta',
                stagedAt: '2026-12-13T17:05:00Z',
                taskChecksum: checksumB,
                fileCount: 5,
                totalBytes: 450,
                hasMetricsJson: false,
                usesFromSessionTemplate: false,
              },
            ],
            problem: null,
          })
        );
      }
      if (url === `/api/cc/benchmarks/staged-task/${stagingIdA}/files` && method === 'GET') {
        return Promise.resolve(
          jsonResponse({
            stagingId: stagingIdA,
            studioGenerated: false,
            taskChecksum: checksumA,
            files: [{ relPath: 'instruction.md', content: '# Alpha\n', bytes: 8, sha256: '1'.repeat(64) }],
          })
        );
      }
      if (url === `/api/cc/benchmarks/staged-task/${stagingIdB}/files` && method === 'GET') {
        return Promise.resolve(
          jsonResponse({
            stagingId: stagingIdB,
            studioGenerated: false,
            taskChecksum: checksumB,
            files: [{ relPath: 'instruction.md', content: '# Beta\n', bytes: 7, sha256: '2'.repeat(64) }],
          })
        );
      }
      if (url === `/api/cc/benchmarks/staged-task/${stagingIdA}/compile-metrics` && method === 'POST') {
        return delayedAPromise;
      }
      if (url.startsWith('/api/cc/benchmarks/examples')) {
        return Promise.resolve(jsonResponse({ examples: [], runs: [], total: 0, problem: null }));
      }
      if (url.startsWith('/api/cc/benchmarks/sessions')) {
        return Promise.resolve(
          jsonResponse({ sessions: [], notes: [], harnesses: [], workTypes: [], total: 0, problem: null })
        );
      }
      if (url.startsWith('/api/cc/benchmarks/quarantine')) {
        return Promise.resolve(jsonResponse({ tasks: [] }));
      }
      return Promise.resolve(jsonResponse({ ok: true }));
    });
    vi.stubGlobal('fetch', fetchMock);

    clearSwrCache();
    routerHarness.initialRouteEntry = '/evals?view=benchmarks';
    const container = dom.document.createElement('div');
    const mounted = mountReact(<App />, container);

    try {
      await flushMicrotasks(12);
      await clickNode(findByTestId(container, 'open-upload-task-dialog'), 'open-upload-task-dialog');
      await flushMicrotasks(8);

      // Select Task A and start an in-flight compile
      await clickNode(findByTestId(container, `select-staged-${stagingIdA}`), `select-staged-${stagingIdA}`);
      await flushMicrotasks(6);
      const detailsA = findByTestId(container, 'task-advanced-editor');
      await act(async () => {
        (reactPropsOf(detailsA)?.onToggle as ((e: { currentTarget: { open: boolean } }) => void) | undefined)?.({
          currentTarget: { open: true },
        });
        await Promise.resolve();
      });
      await flushMicrotasks(6);
      await changeNode(
        findByTestId(container, 'compile-metrics-study-id-input'),
        'study-delay-1',
        'compile-metrics-study-id-input'
      );
      const submitBtn = findByTestId(container, 'compile-metrics-submit-btn');
      act(() => {
        void (reactPropsOf(submitBtn)?.onClick as (() => unknown) | undefined)?.();
      });

      // Switch to Task B while Task A's compile is still pending
      await clickNode(findByTestId(container, `select-staged-${stagingIdB}`), `select-staged-${stagingIdB}`);
      await flushMicrotasks(6);
      const formBefore = findByTestId(container, 'staged-task-form');
      expect(formBefore?.textContent ?? '').toContain(checksumB.slice(0, 12));

      // Now resolve Task A's delayed compile response
      await act(async () => {
        resolveDelayedA(
          jsonResponse({
            staged: {
              stagingId: stagingIdA,
              suggestedRepo: 'custom',
              suggestedSlug: 'task-alpha',
              taskName: 'custom/task-alpha',
              taskChecksum: newChecksumA,
              files: [{ relPath: 'instruction.md', bytes: 8, sha256: '1'.repeat(64) }],
              totalBytes: 8,
              hasMetricsJson: true,
              usesFromSessionTemplate: false,
              stagedAt: '2026-12-13T17:00:00Z',
              expiresAt: '2026-12-13T17:30:00Z',
            },
            changed: true,
            proofInvalidated: true,
            previousChecksum: checksumA,
            newChecksum: newChecksumA,
            metricsDoc: { schema_version: 2, metrics: {} },
            collectorsDoc: null,
            provenanceByMetric: {},
          })
        );
        await Promise.resolve();
      });
      await flushMicrotasks(8);

      // Task B must remain selected (Task A must NOT hijack selection or show proof-invalidated banner on B)
      const formAfter = findByTestId(container, 'staged-task-form');
      expect(formAfter?.textContent ?? '').toContain(checksumB.slice(0, 12));
      expect(formAfter?.textContent ?? '').not.toContain(newChecksumA.slice(0, 12));
      expect(findByTestId(container, 'proof-invalidated-banner')).toBeUndefined();
    } finally {
      mounted.unmount();
    }
  });
});
