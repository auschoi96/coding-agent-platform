import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildPreservedRedirectTarget, OLD_ROUTE_REDIRECTS, PRIMARY_NAV_ITEMS } from '@/lib/navigation';
import { installTestDom, MemoryStorage, mountReact } from './lib/test-dom';
import type { ContextView } from '@/lib/types';
import { warmupStorageKey } from '@/lib/warmup';

const TEST_KIT: ContextView = {
  catalog: 'prod_cat',
  kitFolder: '/Workspace/Users/admin/kit',
  target: 'prod',
  probeAppId: 'probe-1',
  workspaceUrl: 'https://ws.example.com',
  user: 'admin@example.com',
};

interface CapturedRoute {
  path?: string;
  element?: ReactNode;
  errorElement?: ReactNode;
  children?: CapturedRoute[];
}

const mockLocation = vi.hoisted(() => ({ pathname: '/', search: '', hash: '' }));
const mockParams = vi.hoisted(() => ({ id: 'chg-demo-1' }));
const mockNavigate = vi.hoisted(() => vi.fn());
const capturedRoutes = vi.hoisted(() => [] as CapturedRoute[]);
const capturedNavLinks = vi.hoisted(() => [] as Array<{ to: string; label: string }>);

vi.mock('react-router', () => ({
  createBrowserRouter: (routes: CapturedRoute[]) => {
    capturedRoutes.splice(0, capturedRoutes.length, ...routes);
    return routes;
  },
  RouterProvider: ({ router }: { router: CapturedRoute[] }) => router[0]?.element ?? null,
  Navigate: ({
    to,
    replace,
  }: {
    to: string | { pathname?: string; search?: string; hash?: string };
    replace?: boolean;
  }) => {
    const serialized = typeof to === 'string' ? to : `${to.pathname ?? ''}${to.search ?? ''}${to.hash ?? ''}`;
    return <div data-redirect={serialized} data-replace={replace ? 'true' : 'false'} />;
  },
  NavLink: ({ children, to }: { children?: ReactNode; to: string }) => {
    const label = renderToStaticMarkup(<>{children}</>)
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .trim();
    capturedNavLinks.push({ to, label });
    return <a data-nav-to={to}>{children}</a>;
  },
  Outlet: () => <div data-testid="outlet" />,
  useBlocker: () => ({ state: 'unblocked' }),
  useLocation: () => mockLocation,
  useNavigate: () => mockNavigate,
  useParams: () => mockParams,
  useSearchParams: () => [new URLSearchParams(mockLocation.search), vi.fn()],
}));

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'main') =>
    function MockUi({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) {
      const Tag = tag;
      const domProps: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rest)) {
        if (k === 'className' || k.startsWith('data-') || k.startsWith('aria-') || k === 'onClick') {
          domProps[k] = v;
        }
      }
      return <Tag {...domProps}>{children}</Tag>;
    };
  return {
    Alert: passthrough('div'),
    Avatar: passthrough('div'),
    AvatarFallback: passthrough('span'),
    Badge: passthrough('span'),
    Button: passthrough('button'),
    CommandDialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
      open ? <div data-testid="command-dialog">{children}</div> : null,
    CommandEmpty: passthrough('div'),
    CommandGroup: passthrough('div'),
    CommandInput: () => <input />,
    CommandItem: passthrough('div'),
    CommandList: passthrough('div'),
    CommandSeparator: passthrough('div'),
    DropdownMenu: passthrough('div'),
    DropdownMenuContent: passthrough('div'),
    DropdownMenuItem: passthrough('div'),
    DropdownMenuLabel: passthrough('div'),
    DropdownMenuSeparator: passthrough('div'),
    DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Kbd: passthrough('span'),
    Sidebar: passthrough('div'),
    SidebarContent: passthrough('div'),
    SidebarFooter: passthrough('div'),
    SidebarHeader: passthrough('div'),
    SidebarInset: passthrough('main'),
    SidebarMenu: passthrough('div'),
    SidebarMenuButton: passthrough('button'),
    SidebarMenuItem: passthrough('div'),
    SidebarProvider: passthrough('div'),
    SidebarRail: passthrough('div'),
    SidebarTrigger: passthrough('button'),
    TooltipProvider: passthrough('div'),
  };
});

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }),
}));

vi.mock('lucide-react', () => {
  const icon = (name: string) =>
    function MockIcon() {
      return <span data-icon={name} />;
    };
  return {
    ArrowRight: icon('ArrowRight'),
    BarChart3: icon('BarChart3'),
    BookOpen: icon('BookOpen'),
    Check: icon('Check'),
    Compass: icon('Compass'),
    Copy: icon('Copy'),
    FlaskConical: icon('FlaskConical'),
    GitBranch: icon('GitBranch'),
    Home: icon('Home'),
    Layers: icon('Layers'),
    LayoutGrid: icon('LayoutGrid'),
    MessageSquare: icon('MessageSquare'),
    Moon: icon('Moon'),
    RefreshCw: icon('RefreshCw'),
    Search: icon('Search'),
    Sun: icon('Sun'),
    X: icon('X'),
  };
});

vi.mock('@/components/ui', () => ({
  Failed: ({ error, nextAction }: { error?: string; nextAction?: string }) => (
    <div data-testid="failed-alert">
      <span>{error ?? 'failed'}</span>
      {nextAction && <span>{nextAction}</span>}
    </div>
  ),
  Loading: () => <div>loading</div>,
}));

vi.mock('@/components/AssistantDrawer', () => ({
  AssistantDrawer: () => null,
}));

vi.mock('@/components/GuidedTour', () => ({
  GuidedTour: () => null,
  triggerReplayTour: vi.fn(),
}));

vi.mock('@/components/KitProvider', () => ({
  KitProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

vi.mock('@/lib/kit', () => ({
  useKit: () => TEST_KIT,
  useJson: () => ({ data: null, loading: false, error: null, nextAction: null, reload: vi.fn() }),
}));

vi.mock('@/pages/Value', () => ({ ValuePage: () => <div data-page="value" /> }));
vi.mock('@/pages/Overview', () => ({ OverviewPage: () => <div data-page="overview" /> }));
vi.mock('@/pages/Evals', () => ({ EvalsPage: () => <div data-page="evals" /> }));
vi.mock('@/components/studio/StudyStudio', () => ({ StudyStudio: () => <div data-page="studio" /> }));
vi.mock('@/pages/Studies', () => ({ StudiesPage: () => <div data-page="studies" /> }));
vi.mock('@/pages/Deployments', () => ({ DeploymentsPage: () => <div data-page="deployments" /> }));
vi.mock('@/pages/Parts', () => ({ PartsPage: () => <div data-page="parts" /> }));
vi.mock('@/pages/Fleet', () => ({ FleetPage: () => <div data-page="fleet" /> }));
vi.mock('@/pages/Changes', () => ({ ChangesPage: () => <div data-page="changes" /> }));
vi.mock('@/pages/ChangeSets', () => ({ ChangeSetsPage: () => <div data-page="change-sets" /> }));
vi.mock('@/pages/ChangeSet', () => ({ ChangeSetPage: () => <div data-page="change-set-detail" /> }));
vi.mock('@/pages/Benchmarks', () => ({ BenchmarksPage: () => <div data-page="benchmarks" /> }));

import App, { RouteErrorFallback } from '@/App';

describe('App shell, 5-item nav, redirects, and warehouse warm-up wiring', () => {
  let dom: ReturnType<typeof installTestDom>;
  let store: MemoryStorage;

  beforeEach(() => {
    store = new MemoryStorage();
    mockLocation.pathname = '/';
    mockLocation.search = '';
    mockLocation.hash = '';
    mockParams.id = 'chg-demo-1';
    vi.stubGlobal('sessionStorage', store);
    dom = installTestDom();
  });

  afterEach(() => {
    dom.cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('wires useWarehouseWarmup into App.tsx and fires GET /api/cc/warmup once per tab', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);

    const m1 = mountReact(<App />, dom.container);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit | undefined];
    expect(url).toBe('/api/cc/warmup');
    expect(init?.method).toBe('GET');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    await Promise.resolve();
    await Promise.resolve();
    expect(store.getItem(warmupStorageKey('prod_cat'))).toBe('1');
    m1.unmount();

    // Mounting App again in the same tab session does not re-fire warm-up.
    const m2 = mountReact(<App />, dom.container);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    m2.unmount();
  });

  it('renders the exact 5-item nav in kit order with no group labels, and Search or ask + Account menu in top bar', () => {
    capturedNavLinks.length = 0;
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    const html = renderToStaticMarkup(<App />);

    expect(capturedNavLinks).toEqual([
      { to: '/', label: 'Home' },
      { to: '/usage', label: 'Usage' },
      { to: '/catalog', label: 'Catalog' },
      { to: '/evals', label: 'Evals' },
      { to: '/changes', label: 'Changes' },
    ]);
    expect(PRIMARY_NAV_ITEMS).toHaveLength(5);

    // No Monitor/Operate sidebar group labels
    expect(html).not.toContain('>Monitor<');
    expect(html).not.toContain('>Operate<');

    // Top bar has Search or ask (⌘K) and Account menu (holding help, theme, signed-in note),
    // and NO fake static "Last 7 days" pill (T2).
    const headerMatch = html.match(/<header\b[^>]*>[\s\S]*?<\/header>/);
    expect(headerMatch).not.toBeNull();
    expect(headerMatch![0]).toContain('Search or ask');
    expect(headerMatch![0]).toContain('⌘K');
    expect(headerMatch![0]).not.toContain('Last 7 days');
    expect(headerMatch![0]).toContain('data-testid="account-menu-trigger"');
    expect(headerMatch![0]).toContain('Switch to dark theme');
    expect(headerMatch![0]).toContain('Replay tour');
    expect(headerMatch![0]).toContain('tables, config and deploy state are read as you');
    // Single <main> landmark: AppKit's SidebarInset owns <main>; no nested <main> inside Layout.
    expect(html.match(/<main\b/g)?.length).toBe(1);
  });

  it('S1: configures a shell-preserving route errorElement naming the hub in one line with Retry and no stack trace', () => {
    mockLocation.pathname = '/catalog';
    renderToStaticMarkup(<App />);
    const layoutRoute = capturedRoutes[0];
    expect(layoutRoute?.errorElement).toBeDefined();
    const boundaryRoute = layoutRoute?.children?.[0];
    expect(boundaryRoute?.errorElement).toBeDefined();
    expect(boundaryRoute?.children?.length).toBeGreaterThan(0);

    const html = renderToStaticMarkup(<>{boundaryRoute!.errorElement}</>).replace(/&#x27;|&#39;/g, "'");
    expect(html).toContain("Catalog couldn't load. Retry, or pick another view from the sidebar.");
    expect(html).toContain('Retry');
    expect(html).not.toContain("Couldn't load this");
    expect(html).not.toContain('Unexpected Application Error');
    expect(html).not.toContain('Hey developer');
    expect(html).not.toContain('Error:');

    mockLocation.pathname = '/evals';
    const retryFn = vi.fn();
    const fallbackHtml = renderToStaticMarkup(<RouteErrorFallback onRetry={retryFn} />).replace(/&#x27;|&#39;/g, "'");
    expect(fallbackHtml).toContain("Evals couldn't load");
    expect(fallbackHtml).toContain('Retry');
  });

  it('B5/Q3: renders env target and catalog once in sidebar footer only, with no unverified approver claim', () => {
    const html = renderToStaticMarkup(<App />);
    const headerMatch = html.match(/<header\b[^>]*>[\s\S]*?<\/header>/);
    expect(headerMatch).not.toBeNull();
    expect(headerMatch![0]).not.toContain('prod_cat');
    expect(html).not.toContain('approvals are yours');
    expect(html).not.toContain('You can approve changes');
    expect(html).toContain('data-testid="sidebar-env-card"');
    expect(html.match(/>prod_cat</g)?.length).toBe(1);
    expect(html).toContain('>prod<');
  });

  it('maps every hub route to its default view and preserves run links and ?view= switching', () => {
    renderToStaticMarkup(<App />);
    const children = capturedRoutes[0]?.children?.[0]?.children ?? [];

    const renderRoute = (path: string, search = '') => {
      mockLocation.pathname = path;
      mockLocation.search = search;
      const route = children.find((c) => c.path === path);
      expect(route, `missing route ${path}`).toBeDefined();
      return renderToStaticMarkup(<>{route!.element}</>);
    };

    expect(renderRoute('/')).toContain('data-page="value"');
    expect(renderRoute('/usage')).toContain('data-page="overview"');
    expect(renderRoute('/usage', '?view=fleet')).toContain('data-page="fleet"');
    expect(renderRoute('/catalog')).toContain('data-page="parts"');
    expect(renderRoute('/evals')).toContain('data-page="studio"');
    expect(renderRoute('/evals', '?view=studies')).toContain('data-page="studies"');
    expect(renderRoute('/evals', '?run=job-1')).toContain('data-page="evals"');
    expect(renderRoute('/evals', '?view=compare')).toContain('data-page="evals"');
    expect(renderRoute('/evals', '?view=benchmarks')).toContain('data-page="benchmarks"');
    // Fable Changes list redesign: /changes renders the single-tab-row ChangeSetsPage directly
    // (no outer HubTabs; Deployments and History live under Shipped, and ?view=deployments/?view=history
    // route cleanly inside ChangeSetsPage).
    const changesDefaultHtml = renderRoute('/changes');
    expect(changesDefaultHtml).toContain('data-page="change-sets"');
    expect(changesDefaultHtml).not.toContain('aria-label="Changes views"');
    expect(renderRoute('/changes', '?view=change-sets')).toContain('data-page="change-sets"');
    expect(renderRoute('/changes', '?view=deployments')).toContain('data-page="change-sets"');
    expect(renderRoute('/changes/:id')).toContain('data-page="change-set-detail"');
    // B_M3 guard (Owner fix b): /evals?section=suites resolves to BenchmarksPage so old Suites links stay working.
    expect(renderRoute('/evals', '?section=suites')).toContain('data-page="benchmarks"');
  });

  it('B11: redirects every old route while preserving search params and hash', () => {
    renderToStaticMarkup(<App />);
    const children = capturedRoutes[0]?.children?.[0]?.children ?? [];

    const checkRedirect = (from: string, search: string, hash: string, expected: string) => {
      mockLocation.pathname = from;
      mockLocation.search = search;
      mockLocation.hash = hash;
      const route = children.find((c) => c.path === from);
      expect(route, `missing redirect route ${from}`).toBeDefined();
      const html = renderToStaticMarkup(<>{route!.element}</>);
      expect(html).toContain(`data-redirect="${expected}"`);
      expect(html).toContain('data-replace="true"');
    };

    checkRedirect('/value', '', '#top', '/#top');
    checkRedirect('/overview', '?from=mail', '#health', '/usage?from=mail#health');
    checkRedirect('/fleet', '?harness=codex', '#sessions', '/usage?harness=codex&amp;view=fleet#sessions');
    checkRedirect('/parts', '?tab=mcp', '#servers', '/catalog?tab=mcp#servers');
    checkRedirect('/models', '?foo=1', '', '/catalog?foo=1&amp;tab=models');
    checkRedirect(
      '/benchmarks',
      '?part=skill:triage&tab=runs',
      '#wizard',
      '/evals?part=skill%3Atriage&amp;tab=runs&amp;view=benchmarks#wizard'
    );
    checkRedirect('/change-sets', '?filter=open', '', '/changes?filter=open&amp;view=change-sets');
    checkRedirect('/deployments', '', '#bundles', '/changes?view=deployments#bundles');

    mockParams.id = 'chg-123';
    checkRedirect('/change-sets/:id', '?plan=1', '#approve', '/changes/chg-123?plan=1#approve');

    expect(OLD_ROUTE_REDIRECTS).toHaveLength(8);
    expect(buildPreservedRedirectTarget('/evals', '?tab=runs', '#top', { view: 'benchmarks' })).toEqual({
      pathname: '/evals',
      search: '?tab=runs&view=benchmarks',
      hash: '#top',
    });
  });
});
