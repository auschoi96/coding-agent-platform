import { useEffect, useState, type ReactNode } from 'react';
import { createBrowserRouter, Navigate, NavLink, Outlet, RouterProvider, useLocation } from 'react-router';
import {
  Avatar,
  AvatarFallback,
  Badge,
  Button,
  Kbd,
  Separator,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@databricks/appkit-ui/react';
import {
  Cpu,
  FlaskConical,
  GitPullRequest,
  History,
  Layers,
  LayoutDashboard,
  Rocket,
  Sparkles,
  TrendingUp,
  Users,
  type LucideIcon,
} from 'lucide-react';
import { Failed, Loading, ThemeToggle } from '@/components/ui';
import { AssistantDrawer } from '@/components/AssistantDrawer';
import { CAP_OPEN_ASSISTANT_EVENT } from '@/components/GettingStartedCard';
import { GuidedTour } from '@/components/GuidedTour';
import { HelpMenu } from '@/components/HelpMenu';
import { KitProvider } from '@/components/KitProvider';
import { AssistantAvailabilityProvider } from '@/lib/assistant-availability';
import { shouldToggleAssistantShortcut } from '@/lib/assistant';
import { useKit } from '@/lib/kit';
import { useWarehouseWarmup } from '@/lib/warmup';
import { ValuePage } from './pages/Value';
import { OverviewPage } from './pages/Overview';
import { EvalsPage } from './pages/Evals';
import { DeploymentsPage } from './pages/Deployments';
import { PartsPage } from './pages/Parts';
import { FleetPage } from './pages/Fleet';
import { ChangesPage } from './pages/Changes';
import { ChangeSetsPage } from './pages/ChangeSets';
import { ChangeSetPage } from './pages/ChangeSet';
import { BenchmarksPage } from './pages/Benchmarks';

interface NavPage {
  path: string;
  label: string;
  group: 'Monitor' | 'Operate';
  icon: LucideIcon;
  element: ReactNode;
}

const PAGES: NavPage[] = [
  { path: '/', label: 'Value', group: 'Monitor', icon: TrendingUp, element: <ValuePage /> },
  { path: '/overview', label: 'Overview', group: 'Monitor', icon: LayoutDashboard, element: <OverviewPage /> },
  { path: '/evals', label: 'Evals', group: 'Monitor', icon: FlaskConical, element: <EvalsPage /> },
  { path: '/fleet', label: 'Fleet', group: 'Monitor', icon: Users, element: <FleetPage /> },
  { path: '/parts', label: 'Parts & access', group: 'Operate', icon: Cpu, element: <PartsPage /> },
  { path: '/change-sets', label: 'Change sets', group: 'Operate', icon: GitPullRequest, element: <ChangeSetsPage /> },
  { path: '/benchmarks', label: 'Benchmarks', group: 'Operate', icon: Sparkles, element: <BenchmarksPage /> },
  { path: '/deployments', label: 'Deployments', group: 'Operate', icon: Rocket, element: <DeploymentsPage /> },
  { path: '/changes', label: 'Changes', group: 'Operate', icon: History, element: <ChangesPage /> },
];

const GROUPS: ('Monitor' | 'Operate')[] = ['Monitor', 'Operate'];

function initials(user: string | null | undefined): string {
  if (!user) return 'U';
  const local = user.split('@')[0] ?? user;
  const parts = local.split(/[._-]+/).filter(Boolean);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return local.slice(0, 2).toUpperCase();
}

function crumbFor(pathname: string): { group: string; page: string; detail?: string } {
  if (pathname.startsWith('/change-sets/')) {
    const raw = pathname.slice('/change-sets/'.length);
    let detail = raw;
    try {
      detail = decodeURIComponent(raw);
    } catch {
      // Keep raw segment if malformed.
    }
    return { group: 'Operate', page: 'Change sets', detail };
  }
  if (pathname === '/models') {
    return { group: 'Operate', page: 'Parts & access' };
  }
  const match = PAGES.find((p) => (p.path === '/' ? pathname === '/' : pathname === p.path));
  return match ? { group: match.group, page: match.label } : { group: 'Monitor', page: 'Value' };
}

function Layout() {
  const kit = useKit();
  useWarehouseWarmup(kit.catalog);
  const { pathname } = useLocation();
  const crumb = crumbFor(pathname);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [assistantPrefill, setAssistantPrefill] = useState<string | null>(null);
  const [tourActive, setTourActive] = useState(false);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (shouldToggleAssistantShortcut(e, target)) {
        e.preventDefault();
        setAssistantOpen((prev) => !prev);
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
      setAssistantOpen(true);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener(CAP_OPEN_ASSISTANT_EVENT, onOpenAssistant);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener(CAP_OPEN_ASSISTANT_EVENT, onOpenAssistant);
    };
  }, []);

  const signedInNote = `${
    kit.user ? `Signed in as ${kit.user}` : 'Signed in'
  }: tables, config and deploy state are read as you, and an approval is inserted as you`;

  return (
    <TooltipProvider delayDuration={200}>
      <SidebarProvider defaultOpen>
        <Sidebar collapsible="icon">
          <SidebarHeader className="h-14 justify-center border-b border-sidebar-border px-3">
            <div className="flex items-center gap-2.5 overflow-hidden">
              <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary text-primary-foreground shadow-xs">
                <Layers className="size-4" />
              </div>
              <div className="min-w-0 leading-tight group-data-[collapsible=icon]:hidden">
                <div className="truncate text-sm font-semibold tracking-tight text-sidebar-foreground">
                  Coding-Agent Platform
                </div>
                <div className="truncate text-[11px] text-muted-foreground">Command Center</div>
              </div>
            </div>
          </SidebarHeader>

          <SidebarContent className="px-2 py-3">
            {GROUPS.map((group) => (
              <SidebarGroup key={group} className="px-0 py-1.5">
                <SidebarGroupLabel className="px-2.5 text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground">
                  {group}
                </SidebarGroupLabel>
                <SidebarGroupContent>
                  <SidebarMenu>
                    {PAGES.filter((p) => p.group === group).map((p) => {
                      const Icon = p.icon;
                      const active =
                        p.path === '/'
                          ? pathname === '/'
                          : pathname === p.path || (p.path === '/change-sets' && pathname.startsWith('/change-sets/'));
                      return (
                        <SidebarMenuItem key={p.path}>
                          <SidebarMenuButton
                            asChild
                            isActive={active}
                            tooltip={p.label}
                            className="data-[active=true]:bg-primary/10 data-[active=true]:text-foreground data-[active=true]:font-semibold data-[active=true]:[&_svg]:text-primary"
                          >
                            <NavLink to={p.path} end={p.path === '/'}>
                              <Icon className="size-4" />
                              <span>{p.label}</span>
                            </NavLink>
                          </SidebarMenuButton>
                        </SidebarMenuItem>
                      );
                    })}
                  </SidebarMenu>
                </SidebarGroupContent>
              </SidebarGroup>
            ))}
          </SidebarContent>

          <SidebarFooter className="border-t border-sidebar-border p-3 group-data-[collapsible=icon]:p-2">
            <div className="rounded-md border border-border bg-card px-2.5 py-2 shadow-xs group-data-[collapsible=icon]:hidden">
              <div className="truncate font-mono text-[11px] font-semibold text-foreground" title={kit.catalog}>
                {kit.catalog}
              </div>
              <div className="truncate text-[11px] text-muted-foreground mt-0.5">approvals are yours</div>
            </div>
          </SidebarFooter>
          <SidebarRail />
        </Sidebar>

        <SidebarInset className="min-w-0 bg-background">
          <header className="sticky top-0 z-20 flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border bg-card/90 px-4 md:px-6 backdrop-blur-md">
            <div
              className="flex flex-1 min-w-0 overflow-hidden items-center gap-2.5"
              data-testid="header-breadcrumb-group"
            >
              <SidebarTrigger className="size-8 shrink-0" />
              <Separator orientation="vertical" className="h-4 shrink-0" />
              <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-1.5 text-sm overflow-hidden">
                <span className="text-muted-foreground hidden xl:inline shrink-0 whitespace-nowrap">{crumb.group}</span>
                <span className="text-muted-foreground hidden xl:inline shrink-0">/</span>
                <span
                  className={
                    crumb.detail
                      ? 'text-muted-foreground shrink-0 whitespace-nowrap'
                      : 'font-semibold text-foreground truncate whitespace-nowrap'
                  }
                >
                  {crumb.page}
                </span>
                {crumb.detail && (
                  <>
                    <span className="text-muted-foreground shrink-0">/</span>
                    <span
                      className="min-w-0 font-mono text-xs font-semibold text-foreground truncate"
                      title={crumb.detail}
                    >
                      {crumb.detail}
                    </span>
                  </>
                )}
              </nav>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <Badge
                variant="secondary"
                className="hidden xl:inline-flex max-w-44 truncate font-mono text-[11px]"
                title={kit.catalog}
              >
                {kit.catalog}
              </Badge>
              <Badge variant="outline" className="hidden 2xl:inline-flex shrink-0 whitespace-nowrap text-[11px]">
                approvals are yours
              </Badge>
              <Tooltip>
                <TooltipTrigger asChild>
                  <div className="inline-flex items-center gap-2 rounded-full border border-border bg-muted/40 py-0.5 pl-1 pr-2.5 text-xs text-foreground cursor-default">
                    <Avatar className="size-6">
                      <AvatarFallback className="text-[10px] font-semibold bg-secondary text-secondary-foreground">
                        {initials(kit.user)}
                      </AvatarFallback>
                    </Avatar>
                    <span className="hidden sm:inline max-w-44 truncate">{kit.user ?? 'Signed in'}</span>
                  </div>
                </TooltipTrigger>
                <TooltipContent side="bottom" align="end" className="max-w-xs text-xs">
                  {signedInNote}
                </TooltipContent>
              </Tooltip>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 gap-1.5 px-2.5 text-xs"
                onClick={() => setAssistantOpen(true)}
                aria-label="Open Kit Assistant"
                data-tour="assistant"
              >
                <Sparkles className="size-3.5 text-primary" />
                <span className="hidden sm:inline">Ask Assistant</span>
                <Kbd className="hidden md:inline-flex text-[10px]">⌘K</Kbd>
              </Button>
              <HelpMenu />
              <ThemeToggle />
            </div>
          </header>

          <main className="flex-1 px-4 py-5 md:px-6 md:py-6 w-full max-w-[1600px] mx-auto">
            <Outlet />
          </main>
          <AssistantDrawer
            open={assistantOpen}
            onOpenChange={setAssistantOpen}
            nonModal={tourActive}
            prefillPrompt={assistantPrefill}
            onPrefillConsumed={() => setAssistantPrefill(null)}
          />
          <GuidedTour onOpenAssistant={setAssistantOpen} onTourActiveChange={setTourActive} />
        </SidebarInset>
      </SidebarProvider>
    </TooltipProvider>
  );
}

const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      ...PAGES.map(({ path, element }) => ({ path, element })),
      { path: '/models', element: <Navigate to="/parts?tab=models" replace /> },
      { path: '/change-sets/:id', element: <ChangeSetPage /> }, // one change set: its plan, Approve and Apply (M7)
    ],
  },
]);

export default function App() {
  return (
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
  );
}
