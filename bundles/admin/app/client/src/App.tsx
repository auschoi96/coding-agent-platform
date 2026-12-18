import { useCallback, useEffect, useState, type CSSProperties } from 'react';
import {
  createBrowserRouter,
  Navigate,
  NavLink,
  Outlet,
  RouterProvider,
  useBlocker,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router';
import {
  Alert,
  Button,
  Kbd,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  TooltipProvider,
} from '@databricks/appkit-ui/react';
import {
  BarChart3,
  Check,
  Copy,
  FlaskConical,
  GitBranch,
  Home,
  Layers,
  LayoutGrid,
  Search,
  type LucideIcon,
} from 'lucide-react';
import { AccountMenu } from '@/components/AccountMenu';
import { AssistantDrawer } from '@/components/AssistantDrawer';
import { CommandPalette } from '@/components/CommandPalette';
import { CAP_OPEN_ASSISTANT_EVENT } from '@/components/GettingStartedCard';
import { GuidedTour } from '@/components/GuidedTour';
import { HubTabs } from '@/components/HubTabs';
import { KitProvider } from '@/components/KitProvider';
import { StaleBuildBanner } from '@/components/StaleBuildBanner';
import { StudyStudio } from '@/components/studio/StudyStudio';
import { Failed, Loading } from '@/components/ui';
import { AssistantAvailabilityProvider } from '@/lib/assistant-availability';
import { shouldToggleAssistantShortcut } from '@/lib/assistant';
import { useKit } from '@/lib/kit';
import { StudyProposalHandoffProvider } from '@/lib/study-proposal-handoff';
import {
  buildPreservedRedirectTarget,
  EVALS_HUB_TABS,
  evalsTabParams,
  isNavItemActive,
  OLD_ROUTE_REDIRECTS,
  PRIMARY_NAV_ITEMS,
  resolveEvalsHubView,
  resolveHubView,
  topBarInfoFor,
  USAGE_HUB_TABS,
  type NavId,
} from '@/lib/navigation';
import { useWarehouseWarmup } from '@/lib/warmup';
import { BenchmarksPage } from './pages/Benchmarks';
import { ChangeSetPage } from './pages/ChangeSet';
import { ChangeSetsPage } from './pages/ChangeSets';
import { EvalsPage } from './pages/Evals';
import { StudiesPage } from './pages/Studies';
import { FleetPage } from './pages/Fleet';
import { OverviewPage } from './pages/Overview';
import { PartsPage } from './pages/Parts';
import { ReviewPage } from './pages/Review';
import { ValuePage } from './pages/Value';

const NAV_ICONS: Record<NavId, LucideIcon> = {
  home: Home,
  usage: BarChart3,
  catalog: LayoutGrid,
  evals: FlaskConical,
  changes: GitBranch,
};

function UsageHub() {
  const [searchParams] = useSearchParams();
  const activeView = resolveHubView(searchParams, USAGE_HUB_TABS, 'overview');
  return (
    <div data-testid="hub-usage">
      <HubTabs tabs={USAGE_HUB_TABS} activeView={activeView} ariaLabel="Usage views" />
      {activeView === 'fleet' ? <FleetPage /> : <OverviewPage />}
    </div>
  );
}

function EvalsHub() {
  const [searchParams] = useSearchParams();
  const activeView = resolveEvalsHubView(searchParams);
  const inStudio = activeView === 'studio';
  const request: unknown = useLocation().state;
  const state = request && typeof request === 'object' ? (request as Record<string, unknown>) : null;
  const startPrompt = state?.kind === 'studio-example' && typeof state.prompt === 'string' ? state.prompt : undefined;
  const startInterview = request === 'start-studio' || Boolean(startPrompt);
  const requestedStudyId = inStudio ? (searchParams.get('studioStudy') ?? searchParams.get('study')) : null;
  const openStudy = requestedStudyId
    ? {
        id: requestedStudyId,
        ...(state?.kind === 'open-study' && state.studyId === requestedStudyId
          ? { revision: Number(state.revision), results: state.results === true }
          : { results: false }),
      }
    : undefined;
  const kit = useKit();
  const [navigationRisk, setNavigationRisk] = useState(false);
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => navigationRisk && currentLocation.pathname !== nextLocation.pathname
  );
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    if (window.confirm('Leave Studio and discard unsaved changes? Requests already submitted may continue.')) {
      blocker.proceed();
    } else {
      blocker.reset();
    }
  }, [blocker]);
  // Keep unsaved work in memory only for this visit to the Evals hub.
  const [visitedStudio, setVisitedStudio] = useState(inStudio);
  if (inStudio && !visitedStudio) setVisitedStudio(true);
  return (
    <div data-testid="hub-evals">
      <HubTabs tabs={EVALS_HUB_TABS} activeView={activeView} ariaLabel="Evals views" tabParams={evalsTabParams} />
      {(visitedStudio || inStudio) && (
        <div hidden={!inStudio} data-tour={inStudio ? 'evals' : undefined}>
          <StudyStudio
            key={JSON.stringify([kit.workspaceUrl, kit.catalog, kit.user])}
            startInterview={startInterview}
            startPrompt={startPrompt}
            openStudy={openStudy}
            onNavigationRiskChange={setNavigationRisk}
          />
        </div>
      )}
      {activeView === 'studies' && <StudiesPage key={JSON.stringify([kit.workspaceUrl, kit.catalog, kit.user])} />}
      {activeView === 'benchmarks' && <BenchmarksPage />}
      {(activeView === 'evals' || activeView === 'compare') && <EvalsPage />}
    </div>
  );
}

function ChangesHub() {
  return (
    <div data-testid="hub-changes">
      <ChangeSetsPage />
    </div>
  );
}

function PreserveRedirect({
  toPath,
  defaultParams,
}: {
  toPath: string;
  defaultParams?: Readonly<Record<string, string>>;
}) {
  const location = useLocation();
  const target = buildPreservedRedirectTarget(toPath, location.search, location.hash, defaultParams);
  return <Navigate to={target} replace />;
}

function RedirectChangeSetDetail() {
  const { id } = useParams();
  const location = useLocation();
  const encodedId = id ? encodeURIComponent(id) : '';
  const toPath = encodedId ? `/changes/${encodedId}` : '/changes';
  const target = buildPreservedRedirectTarget(
    toPath,
    location.search,
    location.hash,
    encodedId ? undefined : { view: 'change-sets' }
  );
  return <Navigate to={target} replace />;
}

function Layout() {
  const kit = useKit();
  useWarehouseWarmup(kit.catalog);
  const { pathname, search } = useLocation();
  const navigate = useNavigate();
  const topBar = topBarInfoFor(pathname);
  const inStudio = pathname === '/evals' && resolveEvalsHubView(new URLSearchParams(search)) === 'studio';
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [assistantPrefill, setAssistantPrefill] = useState<string | null>(null);
  const [tourActive, setTourActive] = useState(false);
  const [catalogCopied, setCatalogCopied] = useState(false);

  const navigateToStudio = useCallback(() => {
    const params = new URLSearchParams(search);
    if (pathname !== '/evals' || params.get('view') !== 'studio') {
      void navigate('/evals?view=studio');
    }
  }, [navigate, pathname, search]);

  const openAssistantWithPrompt = useCallback((prompt?: string) => {
    if (prompt) {
      setAssistantPrefill(prompt);
    }
    setAssistantOpen(true);
  }, []);

  const copyCatalog = useCallback(() => {
    if (!kit.catalog || typeof navigator === 'undefined' || !navigator.clipboard) return;
    void navigator.clipboard.writeText(kit.catalog).then(() => {
      setCatalogCopied(true);
      setTimeout(() => setCatalogCopied(false), 1500);
    });
  }, [kit.catalog]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (shouldToggleAssistantShortcut(e, target)) {
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
      }
    };
    const onOpenAssistant = (ev: Event) => {
      const detail =
        typeof CustomEvent !== 'undefined' && ev instanceof CustomEvent && ev.detail && typeof ev.detail === 'object'
          ? (ev.detail as Record<string, unknown>)
          : null;
      if (detail && typeof detail.prompt === 'string') {
        setAssistantPrefill(detail.prompt);
      }
      setPaletteOpen(false);
      setAssistantOpen(true);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener(CAP_OPEN_ASSISTANT_EVENT, onOpenAssistant);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener(CAP_OPEN_ASSISTANT_EVENT, onOpenAssistant);
    };
  }, []);

  const sidebarStyle = { '--sidebar-width': '220px' } as CSSProperties;

  return (
    <TooltipProvider delayDuration={200}>
      <SidebarProvider defaultOpen style={sidebarStyle}>
        <Sidebar collapsible="icon">
          <SidebarHeader className="h-[60px] justify-center px-3">
            <div className="flex items-center gap-2.5 overflow-hidden">
              <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-brand text-brand-foreground">
                <Layers className="size-4" />
              </div>
              <div className="min-w-0 leading-tight group-data-[collapsible=icon]:hidden">
                <div className="text-sm font-semibold tracking-tight text-foreground">Coding-Agent Platform</div>
                <div className="text-xs text-muted-foreground">Command Center</div>
              </div>
            </div>
          </SidebarHeader>

          <SidebarContent className="px-2 py-3">
            <SidebarMenu className="gap-1">
              {PRIMARY_NAV_ITEMS.map((item) => {
                const Icon = NAV_ICONS[item.id];
                const active = isNavItemActive(item.path, pathname);
                return (
                  <SidebarMenuItem key={item.path}>
                    <SidebarMenuButton
                      asChild
                      isActive={active}
                      tooltip={item.label}
                      className="h-11 px-3 text-sm text-sidebar-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground data-[active=true]:bg-sidebar-accent data-[active=true]:text-sidebar-accent-foreground data-[active=true]:font-medium data-[active=true]:[&_svg]:text-brand"
                    >
                      <NavLink to={item.path} end={item.path === '/'}>
                        <Icon className="size-4 shrink-0" />
                        <span>{item.label}</span>
                      </NavLink>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarContent>

          <SidebarFooter className="p-3 group-data-[collapsible=icon]:p-2">
            <div
              className="rounded-lg border border-border bg-card px-2.5 py-2 space-y-1 group-data-[collapsible=icon]:hidden"
              data-testid="sidebar-env-card"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-foreground">{kit.target || 'Workspace'}</span>
                {kit.catalog && (
                  <button
                    type="button"
                    onClick={copyCatalog}
                    aria-label="Copy catalog name"
                    title="Copy catalog name"
                    className="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground cursor-pointer"
                  >
                    {catalogCopied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                  </button>
                )}
              </div>
              <div className="font-mono text-xs text-muted-foreground break-all leading-snug">{kit.catalog}</div>
            </div>
          </SidebarFooter>
          <SidebarRail />
        </Sidebar>

        <SidebarInset className="min-w-0 bg-background">
          <header className="sticky top-0 z-20 flex h-[60px] shrink-0 items-center justify-between gap-3 border-b border-border bg-card px-4 md:px-8">
            <div className="flex flex-1 min-w-0 items-center gap-2.5 overflow-hidden" data-testid="header-title-group">
              <SidebarTrigger className="size-8 shrink-0" />
              <div className="flex min-w-0 items-baseline gap-2 overflow-hidden">
                <span className="text-base font-semibold text-foreground whitespace-nowrap">{topBar.title}</span>
                {topBar.detail && (
                  <>
                    <span className="text-muted-foreground shrink-0">/</span>
                    <span className="min-w-0 font-mono text-xs text-muted-foreground break-all" title={topBar.detail}>
                      {topBar.detail}
                    </span>
                  </>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-9 gap-2 px-3 text-[13px] font-normal text-muted-foreground bg-card border-border hover:bg-accent/50 hover:text-foreground"
                onClick={() => setPaletteOpen(true)}
                aria-label="Search or ask"
                data-tour="assistant"
                data-testid="search-or-ask-trigger"
              >
                <Search className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="hidden sm:inline">Search or ask</span>
                <Kbd className="hidden md:inline-flex text-xs">⌘K</Kbd>
              </Button>
              <AccountMenu />
            </div>
          </header>

          <StudyProposalHandoffProvider
            onNavigateToStudio={navigateToStudio}
            onOpenAssistantWithPrompt={openAssistantWithPrompt}
          >
            <div
              className={`flex-1 min-w-0 w-full mx-auto px-4 py-6 md:px-8 ${inStudio ? 'max-w-[1344px]' : 'max-w-[1160px]'}`}
            >
              <Outlet />
            </div>

            <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} onAskAssistant={openAssistantWithPrompt} />
            <AssistantDrawer
              open={assistantOpen}
              onOpenChange={setAssistantOpen}
              nonModal={tourActive}
              prefillPrompt={assistantPrefill}
              onPrefillConsumed={() => setAssistantPrefill(null)}
            />
          </StudyProposalHandoffProvider>
          <GuidedTour onOpenAssistant={setAssistantOpen} onTourActiveChange={setTourActive} />
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  );
}

/**
 * Route-level error fallback rendered inside the Layout shell so any unexpected page render
 * exception keeps navigation intact and never exposes React Router's raw stack-trace page.
 */
export function RouteErrorFallback({ onRetry }: { onRetry?: () => void }) {
  const location = useLocation();
  const navigate = useNavigate();
  const hubTitle = topBarInfoFor(location.pathname).title;
  const handleRetry = onRetry ?? (() => navigate(0));
  return (
    <Alert variant="destructive" className="max-w-xl" data-testid="route-error-fallback">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm font-medium text-foreground">
          {hubTitle} couldn&apos;t load. Retry, or pick another view from the sidebar.
        </p>
        <Button type="button" variant="outline" size="sm" onClick={handleRetry}>
          Retry
        </Button>
      </div>
    </Alert>
  );
}

const router = createBrowserRouter([
  {
    element: <Layout />,
    errorElement: <RouteErrorFallback />,
    children: [
      {
        errorElement: <RouteErrorFallback />,
        children: [
          { path: '/', element: <ValuePage /> },
          { path: '/usage', element: <UsageHub /> },
          { path: '/catalog', element: <PartsPage /> },
          { path: '/evals', element: <EvalsHub /> },
          { path: '/changes', element: <ChangesHub /> },
          { path: '/changes/:id', element: <ChangeSetPage /> },
          { path: '/review', element: <ReviewPage /> },
          ...OLD_ROUTE_REDIRECTS.map(({ from, toPath, defaultParams }) => ({
            path: from,
            element: <PreserveRedirect toPath={toPath} defaultParams={defaultParams} />,
          })),
          { path: '/change-sets/:id', element: <RedirectChangeSetDetail /> },
        ],
      },
    ],
  },
]);

export default function App() {
  return (
    <>
      <StaleBuildBanner />
      <KitProvider
        fallback={({ data, error }) => (
          <div className="max-w-xl mx-auto mt-16 px-4">
            {error ? (
              <Failed error={error} />
            ) : data ? (
              <Failed error="The app has no catalog configured (CAP_CATALOG); redeploy bundles/admin." />
            ) : (
              <Loading />
            )}
          </div>
        )}
      >
        <AssistantAvailabilityProvider>
          <RouterProvider router={router} />
        </AssistantAvailabilityProvider>
      </KitProvider>
    </>
  );
}
