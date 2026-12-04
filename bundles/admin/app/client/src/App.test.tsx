import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, MemoryStorage, mountReact } from '@/lib/test-dom';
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

const capturedRoutes = vi.hoisted(() => [] as Array<{ children?: Array<{ path?: string; element?: ReactNode }> }>);
const capturedNavLinks = vi.hoisted(() => [] as Array<{ to: string; label: string }>);
vi.mock('react-router', () => ({
  createBrowserRouter: (routes: Array<{ children?: Array<{ path?: string; element?: ReactNode }> }>) => {
    capturedRoutes.splice(0, capturedRoutes.length, ...routes);
    return routes;
  },
  RouterProvider: ({ router }: { router: Array<{ element: ReactNode }> }) => router[0]?.element ?? null,
  Navigate: ({ to, replace }: { to: string; replace?: boolean }) => (
    <div data-redirect={to} data-replace={replace ? 'true' : 'false'} />
  ),
  NavLink: ({ children, to }: { children?: ReactNode; to: string }) => {
    const label = renderToStaticMarkup(<>{children}</>)
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .trim();
    capturedNavLinks.push({ to, label });
    return <a data-nav-to={to}>{children}</a>;
  },
  Outlet: () => <div data-testid="outlet" />,
  useLocation: () => ({ pathname: '/' }),
}));

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button') =>
    function MockUi({ children }: { children?: ReactNode }) {
      const Tag = tag;
      return <Tag>{children}</Tag>;
    };
  return {
    Avatar: passthrough('div'),
    AvatarFallback: passthrough('span'),
    Badge: passthrough('span'),
    Button: passthrough('button'),
    Kbd: passthrough('span'),
    Separator: passthrough('div'),
    Sidebar: passthrough('div'),
    SidebarContent: passthrough('div'),
    SidebarFooter: passthrough('div'),
    SidebarGroup: passthrough('div'),
    SidebarGroupContent: passthrough('div'),
    SidebarGroupLabel: passthrough('div'),
    SidebarHeader: passthrough('div'),
    SidebarInset: passthrough('div'),
    SidebarMenu: passthrough('div'),
    SidebarMenuButton: passthrough('button'),
    SidebarMenuItem: passthrough('div'),
    SidebarProvider: passthrough('div'),
    SidebarRail: passthrough('div'),
    SidebarTrigger: passthrough('button'),
    Tooltip: passthrough('div'),
    TooltipContent: passthrough('div'),
    TooltipProvider: passthrough('div'),
    TooltipTrigger: passthrough('div'),
  };
});

vi.mock('lucide-react', () => {
  const icon = (name: string) =>
    function MockIcon() {
      return <span data-icon={name} />;
    };
  return {
    Cpu: icon('Cpu'),
    FlaskConical: icon('FlaskConical'),
    GitPullRequest: icon('GitPullRequest'),
    History: icon('History'),
    Layers: icon('Layers'),
    LayoutDashboard: icon('LayoutDashboard'),
    Rocket: icon('Rocket'),
    Sparkles: icon('Sparkles'),
    TrendingUp: icon('TrendingUp'),
    Users: icon('Users'),
  };
});

vi.mock('@/components/ui', () => ({
  Failed: () => <div>failed</div>,
  Loading: () => <div>loading</div>,
  ThemeToggle: () => <div />,
}));

vi.mock('@/components/AssistantDrawer', () => ({
  AssistantDrawer: () => null,
}));

vi.mock('@/components/GuidedTour', () => ({
  GuidedTour: () => null,
}));

vi.mock('@/components/HelpMenu', () => ({
  HelpMenu: () => null,
}));

vi.mock('@/components/KitProvider', () => ({
  KitProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

vi.mock('@/lib/kit', () => ({
  useKit: () => TEST_KIT,
  useJson: () => ({ data: null, loading: false, error: null, nextAction: null, reload: vi.fn() }),
}));

vi.mock('./pages/Value', () => ({ ValuePage: () => <div data-page="value" /> }));
vi.mock('./pages/Overview', () => ({ OverviewPage: () => <div data-page="overview" /> }));
vi.mock('./pages/Evals', () => ({ EvalsPage: () => null }));
vi.mock('./pages/Deployments', () => ({ DeploymentsPage: () => null }));
vi.mock('./pages/Models', () => ({ ModelsPage: () => null }));
vi.mock('./pages/Parts', () => ({ PartsPage: () => null }));
vi.mock('./pages/Fleet', () => ({ FleetPage: () => null }));
vi.mock('./pages/Changes', () => ({ ChangesPage: () => null }));
vi.mock('./pages/ChangeSets', () => ({ ChangeSetsPage: () => null }));
vi.mock('./pages/ChangeSet', () => ({ ChangeSetPage: () => null }));
vi.mock('./pages/Benchmarks', () => ({ BenchmarksPage: () => null }));

import App from './App';

describe('App warehouse warm-up wiring (A1)', () => {
  let dom: ReturnType<typeof installTestDom>;
  let store: MemoryStorage;

  beforeEach(() => {
    store = new MemoryStorage();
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

  it('pins exact Monitor/Operate nav order, / to Value, /overview to Overview, and /models redirect to /parts?tab=models', () => {
    capturedNavLinks.length = 0;
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchMock);
    const m = mountReact(<App />, dom.container);
    expect(capturedNavLinks).toEqual([
      { to: '/', label: 'Value' },
      { to: '/overview', label: 'Overview' },
      { to: '/evals', label: 'Evals' },
      { to: '/fleet', label: 'Fleet' },
      { to: '/parts', label: 'Parts & access' },
      { to: '/change-sets', label: 'Change sets' },
      { to: '/benchmarks', label: 'Benchmarks' },
      { to: '/deployments', label: 'Deployments' },
      { to: '/changes', label: 'Changes' },
    ]);
    const children = capturedRoutes[0]?.children ?? [];
    const rootRoute = children.find((c) => c.path === '/');
    const overviewRoute = children.find((c) => c.path === '/overview');
    const modelsRedirect = children.find((c) => c.path === '/models');
    expect(rootRoute).toBeDefined();
    expect(overviewRoute).toBeDefined();
    expect(modelsRedirect).toBeDefined();
    expect(renderToStaticMarkup(<>{rootRoute!.element}</>)).toContain('data-page="value"');
    expect(renderToStaticMarkup(<>{overviewRoute!.element}</>)).toContain('data-page="overview"');
    expect(renderToStaticMarkup(<>{modelsRedirect!.element}</>)).toContain('data-redirect="/parts?tab=models"');
    m.unmount();
  });

  it('Q3: renders catalog and "approvals are yours" once in the sidebar footer, not duplicated in the top header', () => {
    const html = renderToStaticMarkup(<App />);
    const headerMatch = html.match(/<header\b[^>]*>[\s\S]*?<\/header>/);
    expect(headerMatch).not.toBeNull();
    expect(headerMatch![0]).not.toContain('prod_cat');
    expect(headerMatch![0]).not.toContain('approvals are yours');
    expect(html.match(/approvals are yours/g)?.length).toBe(1);
    expect(html.match(/>prod_cat</g)?.length).toBe(1);
  });
});
