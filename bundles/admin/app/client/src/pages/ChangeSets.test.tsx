import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, MemoryStorage, mountReact } from '../lib/test-dom';
import type { ChangeList } from '../lib/types';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({ children }: { children?: ReactNode; [k: string]: unknown }) {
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
  };
});

vi.mock('react-router', () => ({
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
    <a href={to} onClick={onClick} data-testid={rest['data-testid'] as string | undefined}>
      {children}
    </a>
  ),
}));

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }),
}));

vi.mock('@/lib/kit', async () => {
  const actual = await vi.importActual<typeof import('../lib/kit')>('../lib/kit');
  return {
    ...actual,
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
import { SWR_KEY_PREFIX, writeSwrCache } from '../lib/swr-cache';
import { ChangeSetsPage } from './ChangeSets';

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
      params: '/api/cc/change-sets',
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
      params: '/api/cc/change-sets',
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

    const toggle = findByTestId(dom.container, 'how-change-sets-work-toggle');
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute?.('aria-expanded')).toBe('true');

    const stepsList = findByTestId(dom.container, 'how-change-sets-work-steps');
    expect(stepsList).not.toBeNull();
    const stepsText = stepsList?.textContent ?? '';
    for (const label of ['Draft', 'Plan', 'Approve', 'Apply', 'Check']) {
      expect(stepsText).toContain(label);
    }
    expect(stepsText).toContain('cap-ci');
    expect(stepsText).toContain('Approve envelope <fingerprint>');
    expect(stepsText).toContain('Open the Changes log for the record.');
    expect(stepsText).not.toContain('click Plan again');
    expect(stepsText).not.toContain('`cap-ci`'); // inline backticks rendered as <code>, never raw backticks

    clickNode(toggle);
    expect(toggle?.getAttribute?.('aria-expanded')).toBe('false');
    expect(findByTestId(dom.container, 'how-change-sets-work-steps')).toBeNull();

    mounted.unmount();
  });

  it('collapses "How a change set works" by default when change sets exist, and expands on click', async () => {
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

    // First synchronous paint (no await / no microtask flush): button is already present, no placeholder, no sessions fetch.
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

  it('N-1: renders Start a change set in header (0 or N changes) and empty state, opens the navigation-only chooser with all 7 rows + footer, and makes zero writes', async () => {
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
    expect(headerBtn?.textContent).toContain('Start a change set');
    expect(findByTestId(dom.container, 'start-change-set-dialog')).toBeNull();

    clickNode(headerBtn);
    const dialog = findByTestId(dom.container, 'start-change-set-dialog');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('What do you want to change?');

    // All 6 guided rows resolve to their exact destinations
    expect(findByTestId(dialog!, 'start-change-set-row-models')?.getAttribute?.('href')).toBe('/catalog');
    expect(findByTestId(dialog!, 'start-change-set-row-harnesses')?.getAttribute?.('href')).toBe(
      '/catalog?tab=harnesses'
    );
    expect(findByTestId(dialog!, 'start-change-set-row-mcp')?.getAttribute?.('href')).toBe('/catalog?tab=mcp');
    expect(findByTestId(dialog!, 'start-change-set-row-skills')?.getAttribute?.('href')).toBe('/catalog?tab=skills');
    expect(findByTestId(dialog!, 'start-change-set-row-benchmarks')?.getAttribute?.('href')).toBe(
      '/evals?view=benchmarks'
    );
    expect(findByTestId(dialog!, 'start-change-set-row-evals')?.getAttribute?.('href')).toBe('/evals');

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
});
