import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, MemoryStorage, mountReact } from '../lib/test-dom';
import type { ChangeList } from '@/lib/types';

const analyticsQueryState = new Map<string, { data: unknown[] | null; loading: boolean; error: string | null }>();

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) {
      const testId = typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined;
      const cls = typeof rest.className === 'string' ? rest.className : undefined;
      if (tag === 'span')
        return (
          <span data-testid={testId} className={cls}>
            {children}
          </span>
        );
      if (tag === 'table')
        return (
          <table data-testid={testId} className={cls}>
            {children}
          </table>
        );
      if (tag === 'thead')
        return (
          <thead data-testid={testId} className={cls}>
            {children}
          </thead>
        );
      if (tag === 'tbody')
        return (
          <tbody data-testid={testId} className={cls}>
            {children}
          </tbody>
        );
      if (tag === 'tr')
        return (
          <tr data-testid={testId} className={cls} onClick={rest.onClick as ((e: unknown) => void) | undefined}>
            {children}
          </tr>
        );
      if (tag === 'th')
        return (
          <th
            data-testid={testId}
            className={cls}
            aria-sort={rest['aria-sort'] as 'none' | 'ascending' | 'descending' | undefined}
          >
            {children}
          </th>
        );
      if (tag === 'td')
        return (
          <td data-testid={testId} className={cls}>
            {children}
          </td>
        );
      return (
        <div data-testid={testId} className={cls}>
          {children}
        </div>
      );
    }
    return MockUi;
  };
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    AlertTitle: passthrough('div'),
    Badge: passthrough('span'),
    Button: ({ children, onClick, ...rest }: { children?: ReactNode; onClick?: () => void; [k: string]: unknown }) => (
      <button type="button" onClick={onClick} data-testid={rest['data-testid'] as string | undefined}>
        {children}
      </button>
    ),
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardDescription: passthrough('div'),
    CardFooter: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div role="dialog">{children}</div> : null,
    DialogContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
      <div data-testid={rest['data-testid'] as string | undefined}>{children}</div>
    ),
    DialogDescription: passthrough('div'),
    DialogHeader: passthrough('div'),
    DialogTitle: passthrough('div'),
    DropdownMenu: passthrough('div'),
    DropdownMenuContent: passthrough('div'),
    DropdownMenuItem: ({
      children,
      onSelect,
    }: {
      children?: ReactNode;
      onSelect?: () => void;
      [k: string]: unknown;
    }) => (
      <button type="button" onClick={onSelect}>
        {children}
      </button>
    ),
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Empty: passthrough('div'),
    EmptyDescription: passthrough('div'),
    EmptyHeader: passthrough('div'),
    EmptyTitle: passthrough('div'),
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
    useAnalyticsQuery: (queryKey: string, _params?: unknown, options?: { autoStart?: boolean }) => {
      if (options?.autoStart === false) {
        return { data: null, loading: false, error: null, errorCode: null, warehouseStatus: null };
      }
      const entry = analyticsQueryState.get(queryKey);
      return {
        data: entry ? entry.data : null,
        loading: entry ? entry.loading : false,
        error: entry ? entry.error : null,
        errorCode: null,
        warehouseStatus: null,
      };
    },
  };
});

const mockLocation = { pathname: '/changes', search: '?view=change-sets', hash: '' };
const mockNavigate = vi.fn();

vi.mock('react-router', () => ({
  useNavigate: () => mockNavigate,
  useLocation: () => mockLocation,
  Link: ({
    children,
    to,
    onClick,
    ...rest
  }: {
    children?: ReactNode;
    to: string;
    onClick?: () => void;
    [k: string]: unknown;
  }) => (
    <a
      href={to}
      onClick={onClick}
      title={typeof rest.title === 'string' ? rest.title : undefined}
      className={typeof rest.className === 'string' ? rest.className : undefined}
      data-testid={rest['data-testid'] as string | undefined}
    >
      {children}
    </a>
  ),
}));

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }),
}));

vi.mock('@/lib/kit', async () => {
  const actual = await vi.importActual<typeof import('@/lib/kit')>('@/lib/kit');
  return {
    ...actual,
    useCatalogParams: () => ({ catalog: { __sqlType: 'STRING', value: 'prod_cat' } }),
    useCatalogAndEnvParams: () => ({
      catalog: { __sqlType: 'STRING', value: 'prod_cat' },
      env: { __sqlType: 'STRING', value: 'prod' },
    }),
    useKit: () => ({
      catalog: 'prod_cat',
      kitFolder: '/Workspace/kit',
      target: 'prod',
      probeAppId: 'probe-1',
      workspaceUrl: 'https://ws.example.com',
      user: 'alice@example.com',
    }),
  };
});

import { CAP_OPEN_ASSISTANT_EVENT } from '@/components/GettingStartedCard';
import {
  AssistantAvailabilityProvider,
  resetAssistantAvailabilityCache,
  seedAssistantAvailabilityCache,
} from '@/lib/assistant-availability';
import { scopedSwrParams, SWR_KEY_PREFIX, writeSwrCache } from '@/lib/swr-cache';
vi.mock('@/pages/Changes', () => ({
  ChangesPage: ({ embedded }: { embedded?: boolean }) => (
    <div data-testid="embedded-history-view" data-embedded={String(Boolean(embedded))}>
      History view
    </div>
  ),
}));

vi.mock('@/pages/Deployments', () => ({
  DeploymentsPage: ({ embedded }: { embedded?: boolean }) => (
    <div data-testid="embedded-deployments-view" data-embedded={String(Boolean(embedded))}>
      Deployments view
    </div>
  ),
}));

import { ChangeSetsPage } from '@/pages/ChangeSets';

function makeChangeList(id: string, note: string): ChangeList {
  return {
    user: 'alice@example.com',
    problem: null,
    changes: [
      {
        id,
        base: { release: 'v1.0.0', inputs: '111111111111' },
        tree: { release: 'v1.0.0', inputs: '222222222222' },
        note,
        upgrade: false,
        status: 'planned',
        detail: 'Ready for approval',
      },
    ],
  };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

type MiniDomNode = {
  childNodes?: unknown[];
  textContent?: string;
  getAttribute?: (k: string) => string | null;
};

function collectTitles(node: MiniDomNode): string[] {
  const out: string[] = [];
  const t = node.getAttribute?.('title');
  if (t) out.push(t);
  for (const c of node.childNodes ?? []) {
    if (c && typeof c === 'object') out.push(...collectTitles(c as MiniDomNode));
  }
  return out;
}

function collectClasses(node: MiniDomNode): string[] {
  const out: string[] = [];
  const cls = node.getAttribute?.('class');
  if (cls) out.push(cls);
  for (const c of node.childNodes ?? []) {
    if (c && typeof c === 'object') out.push(...collectClasses(c as MiniDomNode));
  }
  return out;
}

function findByTestId(node: MiniDomNode, id: string): MiniDomNode | null {
  if (node.getAttribute?.('data-testid') === id) return node;
  for (const c of node.childNodes ?? []) {
    if (c && typeof c === 'object') {
      const hit = findByTestId(c as MiniDomNode, id);
      if (hit) return hit;
    }
  }
  return null;
}

function clickNode(el: MiniDomNode | null): void {
  expect(el).not.toBeNull();
  const entry = Object.entries(el as Record<string, unknown>).find(([k]) => k.startsWith('__reactProps$'));
  const props = entry?.[1] as { onClick?: () => void } | undefined;
  expect(typeof props?.onClick).toBe('function');
  act(() => {
    props!.onClick!();
  });
}

describe('ChangeSetsPage SWR caching', () => {
  let store: MemoryStorage;
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    analyticsQueryState.clear();
    resetAssistantAvailabilityCache();
    store = new MemoryStorage();
    vi.stubGlobal('sessionStorage', store);
    dom = installTestDom();
  });

  afterEach(() => {
    resetAssistantAvailabilityCache();
    dom.cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders cached ChangeList immediately with asOf and refreshing while fetching live data, then updates', async () => {
    const cached = makeChangeList('chg-cached', 'Cached note');
    const live = makeChangeList('chg-live', 'Live note');
    writeSwrCache({
      catalog: 'prod_cat',
      user: 'alice@example.com',
      queryKey: 'cc_change_sets',
      params: scopedSwrParams({ workspaceUrl: 'https://ws.example.com', target: 'prod' }, '/api/cc/change-sets'),
      data: cached,
      storage: store,
    });

    let resolveFetch!: (value: Response) => void;
    const fetchMock = vi.fn((url: string) => {
      if (url === '/api/cc/assistant/sessions') {
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'Forbidden' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      }
      return new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const mounted = mountReact(<ChangeSetsPage />, dom.container);
    await flushMicrotasks();

    const initialText = dom.container.textContent;
    expect(initialText).toContain('chg-cached');
    expect(initialText).toContain('Cached note');
    expect(initialText).toContain('as of just now');
    expect(collectTitles(dom.container)).toEqual(
      expect.arrayContaining(['Showing cached summary while refreshing in the background'])
    );
    expect(fetchMock).toHaveBeenCalledWith('/api/cc/change-sets');

    await act(async () => {
      resolveFetch(
        new Response(JSON.stringify(live), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
      await Promise.resolve();
    });
    await flushMicrotasks();

    const updatedText = dom.container.textContent;
    expect(updatedText).toContain('chg-live');
    expect(updatedText).toContain('Live note');
    expect(updatedText).not.toContain('chg-cached');
    expect(updatedText).not.toContain('as of just now');

    mounted.unmount();
  });

  it('clears SWR cache and hides cached ChangeList on 401/403 auth failure', async () => {
    store.setItem('unrelated-key', 'keep');
    writeSwrCache({
      catalog: 'prod_cat',
      user: 'alice@example.com',
      queryKey: 'cc_change_sets',
      params: scopedSwrParams({ workspaceUrl: 'https://ws.example.com', target: 'prod' }, '/api/cc/change-sets'),
      data: makeChangeList('chg-secret', 'Secret note'),
      storage: store,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: 'HTTP 403 Forbidden' }), {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          })
        )
      )
    );

    const mounted = mountReact(<ChangeSetsPage />, dom.container);
    await flushMicrotasks();

    const text = dom.container.textContent;
    expect(text).toContain('HTTP 403 Forbidden');
    expect(text).not.toContain('chg-secret');

    const remainingSwrKeys: string[] = [];
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (k && k.startsWith(SWR_KEY_PREFIX)) remainingSwrKeys.push(k);
    }
    expect(remainingSwrKeys).toEqual([]);
    expect(store.getItem('unrelated-key')).toBe('keep');

    mounted.unmount();
  });

  it('opens "How a change set works" by default when the list is empty, shows all 5 steps, and collapses on click', async () => {
    const emptyList: ChangeList = { user: 'alice@example.com', problem: null, changes: [] };
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(emptyList), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        )
      )
    );

    const mounted = mountReact(<ChangeSetsPage />, dom.container);
    await flushMicrotasks();

    // When the list is empty, "How a change set works" opens directly (no extra info toggle button needed).
    const stepsList = findByTestId(dom.container, 'how-change-sets-work-steps');
    expect(stepsList).not.toBeNull();
    const stepsText = stepsList?.textContent ?? '';
    for (const label of ['Draft', 'Plan', 'Approve', 'Apply', 'Check']) {
      expect(stepsText).toContain(label);
    }
    expect(stepsText).toContain('cap-ci');
    expect(stepsText).toContain('Approve plan');
    expect(stepsText).toContain('Open the Changes log for the record.');
    expect(stepsText).not.toContain('click Plan again');
    expect(stepsText).not.toContain('`cap-ci`'); // inline backticks rendered as <code>, never raw backticks

    mounted.unmount();
  });

  it('hides "How a change set works" behind the info button when change sets exist, and opens on click', async () => {
    const nonEmpty = makeChangeList('chg-1', 'Some change');
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(nonEmpty), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        )
      )
    );

    const mounted = mountReact(<ChangeSetsPage />, dom.container);
    await flushMicrotasks();

    const toggle = findByTestId(dom.container, 'how-change-sets-work-toggle');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute?.('aria-expanded')).toBe('false');
    expect(findByTestId(dom.container, 'how-change-sets-work-steps')).toBeNull();

    clickNode(toggle);
    expect(toggle?.getAttribute?.('aria-expanded')).toBe('true');
    expect(findByTestId(dom.container, 'how-change-sets-work-steps')?.textContent).toContain('Check');

    clickNode(toggle);
    expect(toggle?.getAttribute?.('aria-expanded')).toBe('false');
    expect(findByTestId(dom.container, 'how-change-sets-work-steps')).toBeNull();

    mounted.unmount();
  });

  it('shows "Ask the assistant to explain this" when assistant is available and dispatches CAP_OPEN_ASSISTANT_EVENT with the list prompt', async () => {
    const emptyList: ChangeList = { user: 'alice@example.com', problem: null, changes: [] };
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url === '/api/cc/assistant/sessions') {
          return Promise.resolve(
            new Response(JSON.stringify({ sessions: [], tableMissing: false }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify(emptyList), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      })
    );

    const dispatched: Array<string | null> = [];
    const onOpen = (ev: Event) => {
      const detail = ev instanceof CustomEvent ? (ev.detail as { prompt?: string } | null) : null;
      dispatched.push(detail?.prompt ?? null);
    };
    dom.windowTarget.addEventListener(CAP_OPEN_ASSISTANT_EVENT, onOpen);

    const mounted = mountReact(<ChangeSetsPage />, dom.container);
    await flushMicrotasks();

    const askBtn = findByTestId(dom.container, 'ask-assistant-explain-change-sets');
    expect(askBtn).not.toBeNull();
    expect(askBtn?.textContent).toContain('Ask the assistant to explain this');

    clickNode(askBtn);
    expect(dispatched).toEqual(['Explain how a change set works, in plain words']);

    dom.windowTarget.removeEventListener(CAP_OPEN_ASSISTANT_EVENT, onOpen);
    mounted.unmount();
  });

  it('hides "Ask the assistant to explain this" for non-approvers (403) or when assistant is unavailable (tableMissing), keeping panel copy intact', async () => {
    const emptyList: ChangeList = { user: 'viewer@example.com', problem: null, changes: [] };
    for (const assistantResponse of [
      () => new Response(JSON.stringify({ error: 'PERMISSION_DENIED' }), { status: 403 }),
      () => new Response(JSON.stringify({ sessions: [], tableMissing: true }), { status: 200 }),
    ]) {
      resetAssistantAvailabilityCache();
      vi.stubGlobal(
        'fetch',
        vi.fn((url: string) =>
          Promise.resolve(
            url === '/api/cc/assistant/sessions'
              ? assistantResponse()
              : new Response(JSON.stringify(emptyList), {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                })
          )
        )
      );

      const mounted = mountReact(<ChangeSetsPage />, dom.container);
      await flushMicrotasks();

      expect(findByTestId(dom.container, 'ask-assistant-explain-change-sets')).toBeNull();
      expect(findByTestId(dom.container, 'ask-assistant-explain-placeholder')).toBeNull();
      expect(findByTestId(dom.container, 'how-change-sets-work-steps')?.textContent).toContain('Draft');
      mounted.unmount();
    }
  });

  it('renders "Ask the assistant to explain this" on first paint with zero extra probe when availability is cached', () => {
    const emptyList: ChangeList = { user: 'alice@example.com', problem: null, changes: [] };
    seedAssistantAvailabilityCache('available');
    const fetchMock = vi.fn((_url: string) =>
      Promise.resolve(
        new Response(JSON.stringify(emptyList), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
    );
    vi.stubGlobal('fetch', fetchMock);

    const mounted = mountReact(
      <AssistantAvailabilityProvider initialStatus="available">
        <ChangeSetsPage />
      </AssistantAvailabilityProvider>,
      dom.container
    );

    // Open the info toggle synchronously on first paint (no await / no microtask flush): button is already present, no placeholder, no sessions fetch.
    clickNode(findByTestId(dom.container, 'how-change-sets-work-toggle'));
    const askBtn = findByTestId(dom.container, 'ask-assistant-explain-change-sets');
    expect(askBtn).not.toBeNull();
    expect(askBtn?.textContent).toContain('Ask the assistant to explain this');
    expect(findByTestId(dom.container, 'ask-assistant-explain-placeholder')).toBeNull();
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/cc/assistant/sessions')).toBe(false);

    mounted.unmount();
  });

  it('holds the button space with a quiet placeholder while availability is unknown, then swaps cleanly without shift', async () => {
    const emptyList: ChangeList = { user: 'alice@example.com', problem: null, changes: [] };
    let resolveAssistant!: (value: Response) => void;
    const fetchMock = vi.fn((url: string) => {
      if (url === '/api/cc/assistant/sessions') {
        return new Promise<Response>((resolve) => {
          resolveAssistant = resolve;
        });
      }
      return Promise.resolve(
        new Response(JSON.stringify(emptyList), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const mounted = mountReact(<ChangeSetsPage />, dom.container);
    await flushMicrotasks();

    // While /api/cc/assistant/sessions is in flight, quiet placeholder holds exact label/button footprint.
    expect(findByTestId(dom.container, 'ask-assistant-explain-change-sets')).toBeNull();
    const placeholder = findByTestId(dom.container, 'ask-assistant-explain-placeholder');
    expect(placeholder).not.toBeNull();
    expect(placeholder?.getAttribute?.('aria-hidden')).toBe('true');
    expect(placeholder?.textContent).toContain('Ask the assistant to explain this');

    // Once availability resolves to available, the real button replaces the placeholder in the same slot.
    await act(async () => {
      resolveAssistant(
        new Response(JSON.stringify({ sessions: [], tableMissing: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(findByTestId(dom.container, 'ask-assistant-explain-placeholder')).toBeNull();
    expect(findByTestId(dom.container, 'ask-assistant-explain-change-sets')).not.toBeNull();

    mounted.unmount();
  });

  it('N-1: renders Start a change in header (0 or N changes) and empty state, opens the navigation-only chooser with all 7 rows + footer, and makes zero writes', async () => {
    const nonEmpty = makeChangeList('chg-1', 'Existing change');
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method && init.method.toUpperCase() !== 'GET') {
        throw new Error(`Unexpected write fetch: ${init.method} ${url}`);
      }
      return Promise.resolve(
        new Response(JSON.stringify(nonEmpty), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const dispatched: Array<string | null> = [];
    const onOpen = (ev: Event) => {
      const detail = ev instanceof CustomEvent ? (ev.detail as { prompt?: string } | null) : null;
      dispatched.push(detail?.prompt ?? null);
    };
    dom.windowTarget.addEventListener(CAP_OPEN_ASSISTANT_EVENT, onOpen);

    // 1. Non-empty list: header button is visible and opens the dialog with Assistant available
    const mounted = mountReact(
      <AssistantAvailabilityProvider initialStatus="available">
        <ChangeSetsPage />
      </AssistantAvailabilityProvider>,
      dom.container
    );
    await flushMicrotasks();

    const headerBtn = findByTestId(dom.container, 'start-change-set-header-btn');
    expect(headerBtn).not.toBeNull();
    expect(headerBtn?.textContent).toContain('Start a change');
    expect(headerBtn?.textContent).not.toContain('Start a change set');
    expect(findByTestId(dom.container, 'start-change-set-dialog')).toBeNull();

    clickNode(headerBtn);
    const dialog = findByTestId(dom.container, 'start-change-set-dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('What do you want to change?');
    expect(collectClasses(dialog!).join(' ')).not.toContain('uppercase');

    // All 6 guided rows resolve to their exact destinations
    expect(findByTestId(dialog!, 'start-change-set-row-models')?.getAttribute?.('href')).toBe('/catalog');
    expect(findByTestId(dialog!, 'start-change-set-row-harnesses')?.getAttribute?.('href')).toBe(
      '/catalog?tab=harnesses'
    );
    expect(findByTestId(dialog!, 'start-change-set-row-mcp')?.getAttribute?.('href')).toBe('/catalog?tab=mcp');
    expect(findByTestId(dialog!, 'start-change-set-row-skills')?.getAttribute?.('href')).toBe('/catalog?tab=skills');
    expect(findByTestId(dialog!, 'start-change-set-row-benchmarks')?.getAttribute?.('href')).toBe(
      '/evals?view=benchmarks&tab=create'
    );
    expect(findByTestId(dialog!, 'start-change-set-row-evals')?.getAttribute?.('href')).toBe('/evals?view=evals');

    // Outside-the-app footer rows + Check installed release link
    expect(findByTestId(dialog!, 'start-change-set-outside-upgrade')?.textContent).toContain('cap-bootstrap-<release>');
    expect(findByTestId(dialog!, 'start-change-set-outside-link-upgrade')?.getAttribute?.('href')).toBe(
      '/changes?view=deployments'
    );
    expect(findByTestId(dialog!, 'start-change-set-outside-outside')?.textContent).toContain('docs/admin-playbook.md');
    expect(findByTestId(dialog!, 'start-change-set-permission-note')?.textContent).toContain('approvers group');

    // Row 7 Assistant button dispatches CAP_OPEN_ASSISTANT_EVENT and closes dialog
    const assistantBtn = findByTestId(dialog!, 'start-change-set-assistant-btn');
    expect(assistantBtn).not.toBeNull();
    expect(assistantBtn?.textContent).toContain('Ask the assistant to help me draft it');
    // The manual way stays visible beside the assistant, never replaced by it.
    expect(findByTestId(dialog!, 'start-change-set-assistant-manual')?.textContent).toContain('kit-admin');
    clickNode(assistantBtn);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toContain('rate limits');
    expect(findByTestId(dom.container, 'start-change-set-dialog')).toBeNull();

    // Zero write calls occurred
    expect(fetchMock.mock.calls.every(([, init]) => !init?.method || init.method.toUpperCase() === 'GET')).toBe(true);
    mounted.unmount();

    // 2. Empty state + unavailable assistant + access problem: replaces stale 3-bullet list, hides assistant button, promotes permission callout
    const emptyProblem: ChangeList = {
      user: 'viewer@example.com',
      problem: 'Permission denied reading cap_ops/changes',
      changes: [],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(emptyProblem), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        )
      )
    );

    const mountedEmpty = mountReact(
      <AssistantAvailabilityProvider initialStatus="unavailable">
        <ChangeSetsPage />
      </AssistantAvailabilityProvider>,
      dom.container
    );
    await flushMicrotasks();

    // Stale copy is gone; empty-state CTA opens the exact same dialog
    expect(dom.container.textContent).not.toContain('Step 5: Draft change');
    expect(dom.container.textContent).not.toContain('Promote Baseline');
    const emptyBtn = findByTestId(dom.container, 'start-change-set-empty-btn');
    expect(emptyBtn).not.toBeNull();
    clickNode(emptyBtn);

    const viewerDialog = findByTestId(dom.container, 'start-change-set-dialog');
    expect(viewerDialog).not.toBeNull();
    expect(findByTestId(viewerDialog!, 'start-change-set-assistant-btn')).toBeNull();
    expect(findByTestId(viewerDialog!, 'start-change-set-row-assistant')?.textContent).toContain(
      "The assistant isn't available to you here"
    );
    expect(findByTestId(viewerDialog!, 'start-change-set-assistant-manual')?.textContent).toContain('cap-draft-change');
    expect(findByTestId(viewerDialog!, 'start-change-set-permission-callout')?.textContent).toContain(
      'approvers group'
    );

    dom.windowTarget.removeEventListener(CAP_OPEN_ASSISTANT_EVENT, onOpen);
    mountedEmpty.unmount();
  });

  it('R2: renders relocated Change, then effect panel collapsed to its one-line summary with causal vs observed labels', async () => {
    analyticsQueryState.set('value_table_presence', {
      data: [{ table_name: 'ci_runs_change_id' }, { table_name: 'session_review' }],
      loading: false,
      error: null,
    });
    analyticsQueryState.set('value_change_effects', {
      data: [
        {
          recorded_at: '2026-12-01T12:00:00Z',
          workflow: 'cap-deploy',
          target: 'chg-101',
          conclusion: 'success',
          plan_add: 1,
          plan_change: 0,
          plan_delete: 0,
          commit_sha: 'abcdef1234567',
          url: null,
          change_id: 'chg-101',
          verdict_id: 'job-999',
          note: 'Enable domain skill',
          gate_run_id: 'job-999',
          suite: 'suites/own-work.yaml',
          verdict: 'improvement',
          pass_at_1: 0.85,
          baseline_pass_at_1: 0.72,
          delta: 0.13,
          est_list_cost_per_success: null,
          gated_at: '2026-12-01T11:30:00Z',
          suite_role: 'value',
          card_verdict: 'Better',
          card_costs_more: 'false',
          pre_sessions: 40,
          pre_active_devs: 8,
          post_sessions: 52,
          post_active_devs: 10,
        },
      ],
      loading: false,
      error: null,
    });
    analyticsQueryState.set('value_session_outcomes', { data: [], loading: false, error: null });

    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(makeChangeList('chg-101', 'Enable domain skill')), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        )
      )
    );

    const mounted = mountReact(
      <AssistantAvailabilityProvider initialStatus="unavailable">
        <ChangeSetsPage />
      </AssistantAvailabilityProvider>,
      dom.container
    );
    await flushMicrotasks();

    // Change, then effect lives under Shipped -> Shipped changes (owner 00:20Z)
    expect(findByTestId(dom.container, 'change-effect-section')).toBeNull();
    clickNode(findByTestId(dom.container, 'change-sets-tab-shipped'));

    const section = findByTestId(dom.container, 'change-effect-section');
    expect(section).not.toBeNull();
    const collapse = findByTestId(dom.container, 'change-effect-collapse');
    expect(collapse).not.toBeNull();
    // Collapsed by default to its one-line summary
    expect(collapse!.getAttribute?.('open')).toBeNull();
    const text = section!.textContent ?? '';
    expect(text).toContain('Change, then effect');
    expect(text).toContain('1 applied change (1 with linked eval or live session data)');
    expect(text).toContain('Causal · Sandbox eval');
    expect(text).toContain('Observed · may be confounded');
    expect(text).toContain('unknown');
    expect(text).not.toContain('$0');

    mounted.unmount();
  });

  it('Fable ChangesList: filters across All active / Needs you / In flight / Shipped / Out of date with overflow menu per row', async () => {
    const multiList: ChangeList = {
      user: 'alice@example.com',
      problem: null,
      changes: [
        {
          id: 'chg-review-1',
          base: { release: 'v1.0.0', inputs: '111111111111' },
          tree: { release: 'v1.0.0', inputs: '222222222222' },
          note: 'Enable SQL skill',
          upgrade: false,
          status: 'planned',
          detail: 'Planned 10m ago',
        },
        {
          id: 'chg-draft-1',
          base: { release: 'v1.0.0', inputs: '111111111111' },
          tree: { release: 'v1.0.0', inputs: '333333333333' },
          note: 'Raise spend cap',
          upgrade: false,
          status: 'drafted',
          detail: 'Drafted',
        },
        {
          id: 'chg-shipped-1',
          base: { release: 'v1.0.0', inputs: '000000000000' },
          tree: { release: 'v1.0.1', inputs: '111111111111' },
          note: 'Upgrade kit release',
          upgrade: true,
          status: 'applied',
          detail: 'Applied yesterday',
        },
        {
          id: 'chg-stale-1',
          base: { release: 'v0.9.0', inputs: '000000000000' },
          tree: { release: 'v0.9.0', inputs: '999999999999' },
          note: 'Old stale draft',
          upgrade: false,
          status: 'stale',
          detail: 'Install moved on',
        },
      ],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(multiList), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        )
      )
    );

    const mounted = mountReact(
      <AssistantAvailabilityProvider initialStatus="unavailable">
        <ChangeSetsPage />
      </AssistantAvailabilityProvider>,
      dom.container
    );
    await flushMicrotasks();

    const listCard = findByTestId(dom.container, 'change-sets-list-card');
    expect(listCard).not.toBeNull();
    // All active includes planned, drafted, applied — strictly EXCLUDING stale!
    expect(listCard!.textContent).toContain('Enable SQL skill');
    expect(listCard!.textContent).toContain('Raise spend cap');
    expect(listCard!.textContent).toContain('Upgrade kit release');
    expect(listCard!.textContent).not.toContain('Old stale draft');
    expect(findByTestId(dom.container, 'all-active-out-of-date-banner')?.textContent).toContain(
      '1 draft is out of date because the install has moved on since it was drafted.'
    );
    expect(findByTestId(dom.container, 'row-overflow-chg-review-1')).not.toBeNull();

    // Click Needs you -> shows only planned change
    clickNode(findByTestId(dom.container, 'change-sets-tab-needs_you'));
    expect(listCard!.textContent).toContain('Enable SQL skill');
    expect(listCard!.textContent).not.toContain('Raise spend cap');
    expect(listCard!.textContent).not.toContain('Upgrade kit release');

    // Click In flight -> shows only drafted change (never stale!)
    clickNode(findByTestId(dom.container, 'change-sets-tab-in_flight'));
    expect(listCard!.textContent).toContain('Raise spend cap');
    expect(listCard!.textContent).not.toContain('Enable SQL skill');
    expect(listCard!.textContent).not.toContain('Old stale draft');

    // Click Shipped -> shows only applied change + Deployments/History subviews
    clickNode(findByTestId(dom.container, 'change-sets-tab-shipped'));
    expect(listCard!.textContent).toContain('Upgrade kit release');
    expect(listCard!.textContent).not.toContain('Enable SQL skill');
    clickNode(findByTestId(dom.container, 'shipped-subview-deployments'));
    expect(findByTestId(dom.container, 'embedded-deployments-view')).not.toBeNull();
    clickNode(findByTestId(dom.container, 'shipped-subview-history'));
    expect(findByTestId(dom.container, 'embedded-history-view')).not.toBeNull();

    // Click Out of date -> display-only view with NO Discard / NO Redraft / NO checkboxes
    clickNode(findByTestId(dom.container, 'change-sets-tab-out_of_date'));
    const outCard = findByTestId(dom.container, 'change-sets-out-of-date-card');
    expect(outCard).not.toBeNull();
    expect(outCard!.textContent).toContain('1 draft is out of date.');
    expect(outCard!.textContent).toContain('Old stale draft');
    expect(outCard!.textContent).not.toContain('Discard');
    expect(outCard!.textContent).not.toContain('Redraft');

    mounted.unmount();
  });

  it('S1: renders Fable plain-word status chips (Awaiting your approval, Ready to apply, Applied) with one line per cell', async () => {
    const list: ChangeList = {
      user: 'alice@example.com',
      problem: null,
      changes: [
        {
          id: 'chg-dup-1',
          base: { release: 'v1.0.0', inputs: '111111111111' },
          tree: { release: 'v1.0.0', inputs: '222222222222' },
          note: 'Approved change with legacy detail',
          upgrade: false,
          status: 'approved',
          detail: 'approved: apply it',
        },
        {
          id: 'chg-applied-dup-1',
          base: { release: 'v1.0.0', inputs: '111111111111' },
          tree: { release: 'v1.0.0', inputs: '444444444444' },
          note: 'Applied change with boilerplate detail',
          upgrade: false,
          status: 'applied',
          detail: 'applied: the install record names it',
        },
        {
          id: 'chg-distinct-1',
          base: { release: 'v1.0.0', inputs: '111111111111' },
          tree: { release: 'v1.0.0', inputs: '333333333333' },
          note: 'Planned change with approver window',
          upgrade: false,
          status: 'planned',
          detail: 'planned by run 42; approve by 2026-12-06T00:00:00Z',
        },
      ],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(list), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        )
      )
    );

    const mounted = mountReact(
      <AssistantAvailabilityProvider initialStatus="unavailable">
        <ChangeSetsPage />
      </AssistantAvailabilityProvider>,
      dom.container
    );
    await flushMicrotasks();

    const listCard = findByTestId(dom.container, 'change-sets-list-card');
    expect(listCard).not.toBeNull();
    expect(findByTestId(dom.container, 'change-status-chg-dup-1')?.textContent).toBe('Ready to apply');
    expect(findByTestId(dom.container, 'change-status-chg-applied-dup-1')?.textContent).toBe('Applied');
    expect(findByTestId(dom.container, 'change-status-chg-distinct-1')?.textContent).toBe('Awaiting your approval');
    expect(listCard!.textContent).not.toContain('approved: apply it');
    expect(listCard!.textContent).not.toContain('applied: the install record names it');
    // Author absent -> "—"
    expect(findByTestId(dom.container, 'change-author-chg-dup-1')?.textContent).toBe('—');

    mounted.unmount();
  });

  it('S5: scrolls #change-then-effect into view only after the change-sets list finishes loading', async () => {
    mockLocation.hash = '#change-then-effect';
    let resolveList!: (res: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveList = resolve;
          })
      )
    );

    try {
      const mounted = mountReact(
        <AssistantAvailabilityProvider initialStatus="unavailable">
          <ChangeSetsPage />
        </AssistantAvailabilityProvider>,
        dom.container
      );
      await flushMicrotasks();

      const effectSection = findByTestId(dom.container, 'change-effect-section');
      expect(effectSection).not.toBeNull();
      const scrollSpy = vi.fn();
      Reflect.set(effectSection!, 'scrollIntoView', scrollSpy);

      // While list is still loading, hash scroll has not fired yet
      expect(scrollSpy).not.toHaveBeenCalled();

      // Resolve list load -> table renders and #change-then-effect scrolls into view
      resolveList(
        new Response(
          JSON.stringify({
            user: 'alice@example.com',
            problem: null,
            changes: [
              {
                id: 'chg-loaded-1',
                base: { release: 'v1.0.0', inputs: '111111111111' },
                tree: { release: 'v1.0.0', inputs: '222222222222' },
                note: 'Loaded change',
                upgrade: false,
                status: 'applied',
                detail: 'Applied yesterday',
              },
            ],
          } satisfies ChangeList),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      await flushMicrotasks();

      expect(scrollSpy).toHaveBeenCalledTimes(1);
      expect(scrollSpy).toHaveBeenCalledWith({ behavior: 'auto', block: 'start' });

      mounted.unmount();
    } finally {
      mockLocation.hash = '';
    }
  });

  it('Step 5b (Kit §9.5): renders Evaluation (verdict chip or Not measured + Measure), Author, Updated, 64px rows, Lava tab underline, and syncs ?tab= in URL', async () => {
    mockNavigate.mockClear();
    mockLocation.search = '?view=change-sets&tab=needs_review';
    analyticsQueryState.set('gate_results', {
      data: [
        {
          run_id: 'job-9001',
          suite: 'suites/own-work.yaml',
          verdict: 'improvement',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: 'false',
          gated_at: '2026-12-05T04:00:00Z',
        },
      ],
      loading: false,
      error: null,
    });

    const list: ChangeList = {
      user: 'alice@example.com',
      problem: null,
      changes: [
        {
          id: 'chg-eval-1',
          base: { release: 'v1.0.0', inputs: '111111111111' },
          tree: { release: 'v1.0.0', inputs: '222222222222' },
          note: 'Raise model fallback (job-9001)',
          upgrade: false,
          status: 'planned',
          detail: 'Ready for approval',
          author: 'bob@example.com',
          updatedAt: '2026-12-05T04:15:00Z',
          verdictId: 'job-9001',
        },
        {
          id: 'chg-unmeasured-1',
          base: { release: 'v1.0.0', inputs: '111111111111' },
          tree: { release: 'v1.0.0', inputs: '333333333333' },
          note: 'Adjust rate limit',
          upgrade: false,
          status: 'planned',
          detail: 'Ready for approval',
          author: 'carol@example.com',
          updatedAt: '2026-12-05T03:00:00Z',
          verdictId: null,
        },
        {
          id: 'chg-shipped-2',
          base: { release: 'v1.0.0', inputs: '000000000000' },
          tree: { release: 'v1.0.0', inputs: '111111111111' },
          note: 'Already shipped',
          upgrade: false,
          status: 'applied',
          detail: 'Applied',
          author: 'dave@example.com',
          updatedAt: '2026-12-04T10:00:00Z',
          verdictId: null,
        },
      ],
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(list), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        )
      )
    );

    try {
      const mounted = mountReact(
        <AssistantAvailabilityProvider initialStatus="unavailable">
          <ChangeSetsPage />
        </AssistantAvailabilityProvider>,
        dom.container
      );
      await flushMicrotasks();

      // Starts on legacy ?tab=needs_review -> maps to Needs you (excludes Already shipped)
      const needsYouTab = findByTestId(dom.container, 'change-sets-tab-needs_you');
      expect(needsYouTab?.getAttribute?.('aria-selected')).toBe('true');
      expect(needsYouTab?.getAttribute?.('class') ?? '').toContain('border-brand');

      const table = findByTestId(dom.container, 'change-sets-table');
      expect(table).not.toBeNull();
      const text = table!.textContent ?? '';
      expect(text).toContain('Evaluation');
      expect(text).toContain('Author');
      expect(text).toContain('Updated');
      expect(text).toContain('bob@example.com');
      expect(text).toContain('carol@example.com');
      expect(text).not.toContain('Already shipped');

      // Measured row renders verdict chip; unmeasured Policy/Model row renders "Not measured" + Measure link
      expect(findByTestId(dom.container, 'change-eval-chg-eval-1')?.textContent).toContain('Better');
      const unmeasuredEval = findByTestId(dom.container, 'change-eval-chg-unmeasured-1');
      expect(unmeasuredEval?.textContent).toContain('Not measured');
      expect(unmeasuredEval?.textContent).toContain('Measure');

      // Clicking Shipped updates URL search to ?tab=shipped via navigate
      clickNode(findByTestId(dom.container, 'change-sets-tab-shipped'));
      expect(mockNavigate).toHaveBeenCalledWith(
        { pathname: '/changes', search: '?tab=shipped', hash: '' },
        { replace: true }
      );
      expect(findByTestId(dom.container, 'change-sets-table')?.textContent).toContain('Already shipped');

      mounted.unmount();
    } finally {
      mockLocation.search = '?view=change-sets';
    }
  });

  it('Step 5b 4c L1 + shoulds: drops inputs-a->inputs-b from Type, uses table-fixed + line-clamp-2, renders Verdict not found, note-inferred tooltip, grouped Blocked chip over child Better, and links to /evals', async () => {
    mockLocation.search = '?view=change-sets';
    analyticsQueryState.set('gate_results', {
      data: [
        {
          run_id: 'job-grp-val',
          suite: 'suites/value.yaml',
          suite_role: 'value',
          measurement_group: 'grp-blocked-99',
          measurement_group_roles: 'value,guard',
          verdict: 'improvement',
          card_verdict: 'safe',
          card_better: 'true',
          card_costs_more: 'false',
          gated_at: '2026-12-05T04:00:00Z',
        },
        {
          run_id: 'job-grp-grd',
          suite: 'suites/guard.yaml',
          suite_role: 'guard',
          measurement_group: 'grp-blocked-99',
          measurement_group_roles: 'value,guard',
          verdict: 'regression',
          card_verdict: 'worse',
          card_better: 'false',
          card_costs_more: 'false',
          gated_at: '2026-12-05T04:01:00Z',
        },
        {
          run_id: 'job-77001',
          suite: 'suites/own-work.yaml',
          verdict: 'no_detectable_change',
          card_verdict: 'safe',
          card_better: 'false',
          card_costs_more: 'false',
          gated_at: '2026-12-05T04:02:00Z',
        },
      ],
      loading: false,
      error: null,
    });

    const list: ChangeList = {
      user: 'alice@example.com',
      problem: null,
      changes: [
        {
          id: 'chg-grouped-1',
          base: { release: 'v1.0.0', inputs: 'aaaa1111bbbb' },
          tree: { release: 'v1.0.0', inputs: 'cccc2222dddd' },
          note: 'Candidate model with blocked guard',
          upgrade: false,
          status: 'planned',
          detail: 'Planned by run 101; waiting for review',
          author: 'alice@example.com',
          updatedAt: '2026-12-05T04:15:00Z',
          verdictId: 'job-grp-val',
        },
        {
          id: 'chg-note-inferred',
          base: { release: 'v1.0.0', inputs: 'aaaa1111bbbb' },
          tree: { release: 'v1.0.0', inputs: 'eeee3333ffff' },
          note: 'Measured in job-77001 before rollout',
          upgrade: false,
          status: 'planned',
          detail: 'Ready for approval',
          author: 'bob@example.com',
          updatedAt: '2026-12-05T04:10:00Z',
          verdictId: null,
        },
        {
          id: 'chg-missing-verdict',
          base: { release: 'v1.0.0', inputs: 'aaaa1111bbbb' },
          tree: { release: 'v1.0.0', inputs: '999988887777' },
          note: 'Linked to missing run',
          upgrade: false,
          status: 'planned',
          detail: 'Ready for approval',
          author: 'carol@example.com',
          updatedAt: '2026-12-05T04:05:00Z',
          verdictId: 'job-missing-404',
        },
      ],
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify(list), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        )
      )
    );

    const mounted = mountReact(
      <AssistantAvailabilityProvider initialStatus="unavailable">
        <ChangeSetsPage />
      </AssistantAvailabilityProvider>,
      dom.container
    );
    await flushMicrotasks();

    const table = findByTestId(dom.container, 'change-sets-table');
    expect(table).not.toBeNull();
    // L1: table-fixed layout, no inputs-a -> inputs-b digest arrow in Type
    expect(table!.getAttribute?.('class') ?? '').toContain('table-fixed');
    expect(table!.textContent ?? '').not.toContain('aaaa1111');
    expect(table!.textContent ?? '').not.toContain('cccc2222');

    // Grouped run leads with Blocked group status, NEVER bare child "Better", and deep-links to /evals?run=
    const groupedCell = findByTestId(dom.container, 'change-eval-chg-grouped-1');
    expect(groupedCell?.textContent).toContain('Blocked');
    expect(groupedCell?.textContent).not.toContain('Better');
    const groupedAnchor = (groupedCell?.childNodes ?? []).find((n) => (n as { tagName?: string }).tagName === 'A') as
      | { getAttribute?: (name: string) => string | null }
      | undefined;
    expect(groupedAnchor?.getAttribute?.('href')).toBe('/evals?run=job-grp-val');

    // Note-inferred verdict says "(from note)" visibly AND has tooltip "Named in the change's note" + deep link
    const noteCell = findByTestId(dom.container, 'change-eval-chg-note-inferred');
    expect(noteCell?.textContent).toContain('Safe (from note)');
    const noteAnchor = (noteCell?.childNodes ?? []).find((n) => (n as { tagName?: string }).tagName === 'A') as
      | { getAttribute?: (name: string) => string | null }
      | undefined;
    expect(noteAnchor?.getAttribute?.('title')).toBe("Named in the change's note");
    expect(noteAnchor?.getAttribute?.('href')).toBe('/evals?run=job-77001');

    // Linked run with no gate row reads "Verdict not found", not the bare id
    const missingCell = findByTestId(dom.container, 'change-eval-chg-missing-verdict');
    expect(missingCell?.textContent).toContain('Verdict not found');
    expect(missingCell?.textContent).not.toContain('job-missing-404');

    // Single-line navy titles + mono IDs, sortable headers, single tab row with horizontal scroll
    const filterTabsEl = findByTestId(dom.container, 'change-sets-filter-tabs');
    expect(filterTabsEl?.getAttribute?.('class') ?? '').toContain('flex-nowrap');
    expect(filterTabsEl?.getAttribute?.('class') ?? '').toContain('overflow-x-auto');
    expect(findByTestId(dom.container, 'change-sort-updated')).not.toBeNull();
    expect(findByTestId(dom.container, 'change-sort-status')).not.toBeNull();

    mounted.unmount();
  });

  it('Fable ChangesStale (live 33-change shape, DISPLAY ONLY): hides 32 out-of-date drafts from All active, folds 13 superseded upgrades, renders zero Discard/Redraft/checkboxes, gates Evaluation, and paginates at 25', async () => {
    const installedRel = '65cd2d2520ba0000000000000000000000000000000000000000000000000000';
    const olderRel = '20e459bc67ea0000000000000000000000000000000000000000000000000000';
    const changes: ChangeList['changes'] = [
      // 1 active shipped policy change + 1 active access change (empty eval) + 1 active prices change (empty eval)
      {
        id: 'enable-eval-launch-20261210',
        base: { release: installedRel, inputs: 'a'.repeat(64) },
        tree: { release: installedRel, inputs: 'b'.repeat(64) },
        note: 'Enable in-app Re-judge and Measure',
        upgrade: false,
        status: 'applied',
        detail: 'Applied',
        author: 'alice@example.com',
        updatedAt: '2026-12-10T19:52:33Z',
        files: ['config/prod/kit.yaml'],
      },
      {
        id: 'add-testers-viewers-20261210',
        base: { release: installedRel, inputs: 'b'.repeat(64) },
        tree: { release: installedRel, inputs: 'c'.repeat(64) },
        note: 'Let 4 testers read Command Center data',
        upgrade: false,
        status: 'planned',
        detail: 'Planned',
        author: 'alice@example.com',
        updatedAt: '2026-12-10T20:00:00Z',
        files: ['config/prod/kit.yaml'],
      },
      {
        id: 'chg-prices-20261210',
        base: { release: installedRel, inputs: 'b'.repeat(64) },
        tree: { release: installedRel, inputs: 'd'.repeat(64) },
        note: 'Add fitted prices',
        upgrade: false,
        status: 'planned',
        detail: 'Planned',
        author: null,
        updatedAt: '2026-12-10T19:00:00Z',
        files: ['evals/harbor/envs/prod/prices.yaml'],
      },
      // 19 regular stale config drafts
      ...Array.from({ length: 19 }, (_, i) => ({
        id: `chg-stale-cfg-${String(i + 1).padStart(2, '0')}`,
        base: { release: olderRel, inputs: '1'.repeat(64) },
        tree: { release: olderRel, inputs: '2'.repeat(64) },
        note: `Stale config draft ${i + 1}`,
        upgrade: false,
        status: 'stale' as const,
        detail: 'Install moved on',
        author: null,
        updatedAt: `2026-12-08T${String(i).padStart(2, '0')}:00:00Z`,
        draftedAt: `2026-12-08T${String(i).padStart(2, '0')}:00:00Z`,
        files: ['config/prod/kit.yaml'],
      })),
      // 13 superseded upgrade drafts
      ...Array.from({ length: 13 }, (_, i) => ({
        id: `up-old${String(i + 1).padStart(2, '0')}-next${String(i + 1).padStart(2, '0')}`,
        base: { release: olderRel, inputs: '1'.repeat(64) },
        tree: { release: installedRel, inputs: '1'.repeat(64) },
        note: `upgrade 20e459bc67ea to 65cd2d2520ba, drafted by the bootstrap notebook`,
        upgrade: true,
        status: 'stale' as const,
        detail: 'Install moved on',
        author: null,
        updatedAt: `2026-12-07T${String(i).padStart(2, '0')}:00:00Z`,
        draftedAt: `2026-12-07T${String(i).padStart(2, '0')}:00:00Z`,
        files: [],
      })),
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              user: 'alice@example.com',
              problem: null,
              installedRelease: installedRel,
              changes,
            } satisfies ChangeList),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        )
      )
    );

    const mounted = mountReact(
      <AssistantAvailabilityProvider initialStatus="unavailable">
        <ChangeSetsPage />
      </AssistantAvailabilityProvider>,
      dom.container
    );
    await flushMicrotasks();

    // 1. All active has 3 active changes; Out of date has 32 (19 regular + 13 superseded upgrades).
    expect(findByTestId(dom.container, 'change-sets-tab-all_active')?.textContent).toContain('3');
    expect(findByTestId(dom.container, 'change-sets-tab-out_of_date')?.textContent).toContain('32');
    expect(findByTestId(dom.container, 'change-sets-tab-in_flight')?.textContent).toContain('0');

    // Access & Prices have EMPTY Evaluation cells (never "Not measured / Measure")!
    expect(findByTestId(dom.container, 'change-type-add-testers-viewers-20261210')?.textContent).toBe('Access');
    expect(findByTestId(dom.container, 'change-eval-add-testers-viewers-20261210')?.textContent).toBe('');
    expect(findByTestId(dom.container, 'change-type-chg-prices-20261210')?.textContent).toBe('Prices');
    expect(findByTestId(dom.container, 'change-eval-chg-prices-20261210')?.textContent).toBe('');

    // Banner under All active names 32 drafts and clicking "Review them" opens Out of date tab
    const banner = findByTestId(dom.container, 'all-active-out-of-date-banner');
    expect(banner?.textContent).toContain(
      '32 drafts are out of date because the install has moved on since they were drafted.'
    );
    clickNode(findByTestId(dom.container, 'review-out-of-date-link'));

    const outCard = findByTestId(dom.container, 'change-sets-out-of-date-card');
    expect(outCard).not.toBeNull();
    expect(findByTestId(dom.container, 'out-of-date-heading')?.textContent).toBe('32 drafts are out of date.');
    // Austin 00:22Z DISPLAY ONLY: NO Discard, NO Redraft, NO checkboxes anywhere!
    expect(outCard!.textContent).not.toContain('Discard');
    expect(outCard!.textContent).not.toContain('Redraft');
    expect(outCard!.textContent).toContain('Stale config draft 19');
    expect(findByTestId(dom.container, 'out-of-date-superseded-row')?.textContent).toContain(
      '13 upgrade drafts were superseded by a newer upgrade.'
    );
    expect(findByTestId(dom.container, 'superseded-upgrades-table')).toBeNull();

    // Expand superseded upgrades -> shows all 13 formatted as "Upgrade to 65cd2d2" / "from 20e459b"
    clickNode(findByTestId(dom.container, 'toggle-superseded-upgrades'));
    const supTable = findByTestId(dom.container, 'superseded-upgrades-table');
    expect(supTable).not.toBeNull();
    expect(supTable!.textContent).toContain('Upgrade to 65cd2d2');
    expect(supTable!.textContent).toContain('from 20e459b');

    mounted.unmount();
  });

  it('shows "Couldn\'t load result" (with error tooltip) instead of "Unknown" when gate_results query fails on a linked eval', async () => {
    mockLocation.search = '?view=change-sets';
    analyticsQueryState.set('gate_results', {
      data: null,
      loading: false,
      error: 'warehouse timeout reading harbor_gate_results',
    });

    const list: ChangeList = {
      user: 'alice@example.com',
      problem: null,
      changes: [
        {
          id: 'chg-eval-err-1',
          base: { release: 'a'.repeat(64), inputs: 'b'.repeat(64) },
          tree: { release: 'a'.repeat(64), inputs: 'c'.repeat(64) },
          note: 'Try new Opus routing',
          upgrade: false,
          status: 'planned',
          detail: 'Planned by run 101; waiting for approval',
          author: 'sam.k@example.com',
          updatedAt: '2026-12-10T10:00:00Z',
          verdictId: 'job-99100',
          files: ['bundles/core/resources/model_services_prod.yml'],
        },
      ],
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/cc/change-sets') {
        return Promise.resolve(
          new Response(JSON.stringify(list), { status: 200, headers: { 'Content-Type': 'application/json' } })
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({}), { status: 404, headers: { 'Content-Type': 'application/json' } })
      );
    });

    const mounted = mountReact(
      <AssistantAvailabilityProvider initialStatus="unavailable">
        <ChangeSetsPage />
      </AssistantAvailabilityProvider>,
      dom.container
    );
    await flushMicrotasks();

    const evalCell = findByTestId(dom.container, 'change-eval-chg-eval-err-1');
    expect(evalCell?.textContent).toBe("Couldn't load result");
    expect(evalCell?.textContent).not.toContain('Unknown');
    const spanChild = (evalCell?.childNodes ?? []).find((c): c is MiniDomNode =>
      Boolean(c && typeof c === 'object' && (c as MiniDomNode).textContent === "Couldn't load result")
    );
    expect(spanChild?.getAttribute?.('title')).toBe('warehouse timeout reading harbor_gate_results');

    mounted.unmount();
  });
});
