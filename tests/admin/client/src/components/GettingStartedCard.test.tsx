import { act, type ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span') => {
    function MockBox({ children }: { children?: ReactNode; [k: string]: unknown }) {
      return tag === 'span' ? <span>{children}</span> : <div>{children}</div>;
    }
    return MockBox;
  };
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    AlertTitle: passthrough('div'),
    Badge: passthrough('span'),
    Button: ({
      children,
      onClick,
      disabled,
      ...rest
    }: {
      children?: ReactNode;
      onClick?: () => void;
      disabled?: boolean;
      [k: string]: unknown;
    }) => (
      <button
        type="button"
        disabled={Boolean(disabled)}
        aria-label={typeof rest['aria-label'] === 'string' ? rest['aria-label'] : undefined}
        onClick={onClick}
      >
        {children}
      </button>
    ),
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
    Popover: passthrough('div'),
    PopoverContent: passthrough('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Skeleton: passthrough('div'),
  };
});

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }),
}));

vi.mock('@databricks/appkit-ui/js', () => ({
  sql: { string: (v: string) => ({ __sqlType: 'STRING', value: v }) },
}));

import { KitContext } from '@/lib/kit';
import { installTestDom, MemoryStorage, mountReact } from '../lib/test-dom';
import type { ContextView } from '@/lib/types';
import {
  GETTING_STARTED_ITEMS_META,
  GETTING_STARTED_UI_COPY,
  type GettingStartedItemId,
  type GettingStartedResponse,
} from '@app/shared/tour-content';
import {
  CAP_OPEN_ASSISTANT_EVENT,
  CAP_RECHECK_SETUP_EVENT,
  GettingStartedCard,
  gettingStartedStorageKey,
  isSetupCompletedOrDismissed,
  readGettingStartedPersistedState,
  triggerRecheckSetup,
} from '@/components/GettingStartedCard';

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

interface TestDomNode {
  nodeType: number;
  tagName?: string;
  textContent?: string;
  childNodes?: TestDomNode[];
  getAttribute?: (name: string) => string | null;
}

function findElements(root: TestDomNode, predicate: (el: TestDomNode) => boolean): TestDomNode[] {
  const out: TestDomNode[] = [];
  const visit = (node: TestDomNode) => {
    if (node.nodeType === 1 && predicate(node)) {
      out.push(node);
    }
    for (const child of node.childNodes ?? []) {
      visit(child);
    }
  };
  visit(root);
  return out;
}

function findButtonContainingText(root: TestDomNode, label: string): TestDomNode {
  const matches = findElements(root, (el) => el.tagName === 'BUTTON' && (el.textContent ?? '').includes(label));
  if (matches.length === 0) {
    throw new Error(`Could not find <button> containing "${label}" in "${root.textContent}"`);
  }
  return matches[0];
}

function clickElement(el: TestDomNode): void {
  const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
  const rawProps: unknown = entry ? entry[1] : undefined;
  const props =
    rawProps && typeof rawProps === 'object'
      ? (rawProps as { onClick?: (e: unknown) => void; disabled?: boolean })
      : undefined;
  if (!props || props.disabled || typeof props.onClick !== 'function') {
    throw new Error(`Element <${el.tagName}> ("${el.textContent}") has no enabled React onClick handler`);
  }
  act(() => {
    props.onClick!({ preventDefault: () => {}, stopPropagation: () => {} });
  });
}

function makeChecklistPayload(doneIds: readonly GettingStartedItemId[]): GettingStartedResponse {
  const doneSet = new Set(doneIds);
  const items = GETTING_STARTED_ITEMS_META.map((meta) => ({
    id: meta.id,
    done: doneSet.has(meta.id),
    detail: doneSet.has(meta.id) ? `${meta.title} verified.` : `${meta.title} pending.`,
    checked: true,
  }));
  return {
    items,
    completedCount: doneSet.size,
    totalCount: 7,
    allDone: doneSet.size === 7,
    checkedAt: '2026-11-30T12:00:00.000Z',
  };
}

function makeKitContext(catalog = 'prod_cat', user = 'Alice@Example.com'): ContextView {
  return {
    catalog,
    kitFolder: '/Workspace/Users/admin/kit',
    target: 'prod',
    probeAppId: 'probe-1',
    workspaceUrl: 'https://ws.example.com',
    user,
  };
}

describe('GettingStartedCard behavioural tests (createRoot + act)', () => {
  let store: MemoryStorage;
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    store = new MemoryStorage();
    vi.stubGlobal('localStorage', store);
    dom = installTestDom();
  });

  afterEach(() => {
    dom.cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function renderCard(
    opts: {
      catalog?: string;
      user?: string;
      onPathChange?: (path: string) => void;
      onOpenAssistant?: () => void;
    } = {}
  ) {
    const ctx = makeKitContext(opts.catalog ?? 'prod_cat', opts.user ?? 'Alice@Example.com');

    function PathObserver() {
      const loc = useLocation();
      opts.onPathChange?.(`${loc.pathname}${loc.search}`);
      return null;
    }

    return mountReact(
      <KitContext.Provider value={ctx}>
        <MemoryRouter initialEntries={['/']}>
          <PathObserver />
          <GettingStartedCard onOpenAssistant={opts.onOpenAssistant} />
        </MemoryRouter>
      </KitContext.Provider>,
      dom.container
    );
  }

  it('renders 7 checklist items from GET /api/cc/getting-started, collapses completed items, and wires route + assistant actions', async () => {
    const fetchCalls: string[] = [];
    const payload = makeChecklistPayload(['install_healthy', 'model_access_set', 'secret_expiry_recorded']);
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        fetchCalls.push(url);
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(payload),
        });
      })
    );

    let currentPath = '/';
    const assistantEvents: number[] = [];
    window.addEventListener(CAP_OPEN_ASSISTANT_EVENT, () => assistantEvents.push(1));

    const mounted = renderCard({
      onPathChange: (p) => {
        currentPath = p;
      },
    });
    await flushMicrotasks();

    expect(fetchCalls).toEqual(['/api/cc/getting-started']);
    expect(dom.container.textContent).toContain('3 of 7 complete');

    // Incomplete 4 items are shown prominently; completed 3 items are collapsed until toggled
    expect(dom.container.textContent).toContain('First benchmark task added');
    expect(dom.container.textContent).toContain('A baseline is accepted');
    expect(dom.container.textContent).toContain('A developer ran a coding agent');
    expect(dom.container.textContent).toContain('Tried the Command Center assistant');
    expect(dom.container.textContent).not.toContain('Install is healthy');
    expect(dom.container.textContent).toContain('Completed (3)');

    // Expand "Completed (3)" -> shows the 3 completed items
    clickElement(findButtonContainingText(dom.container, 'Completed (3)'));
    expect(dom.container.textContent).toContain('Install is healthy');
    expect(dom.container.textContent).toContain('Model access is set');
    expect(dom.container.textContent).toContain('Service-principal secret expiry recorded');

    // Collapse again -> hides completed items
    clickElement(findButtonContainingText(dom.container, 'Completed (3)'));
    expect(dom.container.textContent).not.toContain('Install is healthy');

    // Clicking "Open Evals (Benchmarks)" navigates to /evals?view=benchmarks&tab=create; clicking "Ask the Assistant" dispatches CAP_OPEN_ASSISTANT_EVENT
    clickElement(findButtonContainingText(dom.container, 'Open Evals (Benchmarks)'));
    expect(currentPath).toBe('/evals?view=benchmarks&tab=create');

    clickElement(findButtonContainingText(dom.container, 'Ask the Assistant'));
    expect(assistantEvents).toHaveLength(1);

    mounted.unmount();
  });

  it('persists "Dismiss checklist" to localStorage per catalog+user and skips fetch on next mount', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: () => Promise.resolve(makeChecklistPayload(['install_healthy'])),
    });
    vi.stubGlobal('fetch', fetchSpy);

    const m1 = renderCard({ catalog: 'prod_cat', user: '  Alice@Example.com  ' });
    await flushMicrotasks();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(dom.container.textContent).toContain('1 of 7 complete');

    // Click "Dismiss checklist" -> hides immediately & stores dismissed state
    clickElement(findButtonContainingText(dom.container, GETTING_STARTED_UI_COPY.dismissButton));
    expect(dom.container.textContent).toBe('');
    expect(gettingStartedStorageKey('prod_cat', '  Alice@Example.com  ')).toBe(
      'cap-admin:getting-started:v1:prod_cat:alice@example.com'
    );
    expect(readGettingStartedPersistedState('prod_cat', 'alice@example.com', store)).toBe('dismissed');
    expect(isSetupCompletedOrDismissed('prod_cat', 'alice@example.com', store)).toBe(true);
    m1.unmount();

    // Next mount for same user & catalog skips fetch completely (still 1 call total!)
    const m2 = renderCard({ catalog: 'prod_cat', user: 'alice@example.com' });
    await flushMicrotasks();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(dom.container.textContent).toBe('');
    m2.unmount();

    // Different user in same catalog is NOT dismissed and fetches normally
    const mOther = renderCard({ catalog: 'prod_cat', user: 'bob@example.com' });
    await flushMicrotasks();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(dom.container.textContent).toContain('1 of 7 complete');
    mOther.unmount();
  });

  it('persists allDone=true to localStorage (skipping fetch on next mount) and re-fetches when CAP_RECHECK_SETUP_EVENT fires', async () => {
    const allIds = GETTING_STARTED_ITEMS_META.map((m) => m.id);
    let nextPayload = makeChecklistPayload(allIds);
    const fetchSpy = vi.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve(nextPayload),
      })
    );
    vi.stubGlobal('fetch', fetchSpy);

    // First mount -> all 7 complete -> persists all_done to localStorage
    const m1 = renderCard({ catalog: 'prod_cat', user: 'alice@example.com' });
    await flushMicrotasks();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(dom.container.textContent).toContain('7 of 7 complete');
    expect(readGettingStartedPersistedState('prod_cat', 'alice@example.com', store)).toBe('all_done');
    m1.unmount();

    // Second mount -> sees all_done in localStorage -> skips fetch (still 1 call total) and hides card
    const m2 = renderCard({ catalog: 'prod_cat', user: 'alice@example.com' });
    await flushMicrotasks();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(dom.container.textContent).toBe('');

    // Fire CAP_RECHECK_SETUP_EVENT ("Re-check setup") -> clears cache and triggers fresh GET /api/cc/getting-started!
    nextPayload = makeChecklistPayload(['install_healthy', 'model_access_set']);
    act(() => {
      triggerRecheckSetup('prod_cat', 'alice@example.com', store);
    });
    await flushMicrotasks();

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(readGettingStartedPersistedState('prod_cat', 'alice@example.com', store)).toBeNull();
    expect(dom.container.textContent).toContain(CAP_RECHECK_SETUP_EVENT ? '2 of 7 complete' : '');

    m2.unmount();
  });
});
