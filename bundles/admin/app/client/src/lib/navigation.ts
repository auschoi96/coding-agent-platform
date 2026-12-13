// Canonical 5-item Command Center navigation, interim hub views (?view=),
// and old-route redirect table (preserving search params and hash).

export type NavId = 'home' | 'usage' | 'catalog' | 'evals' | 'changes';

export interface PrimaryNavItem {
  id: NavId;
  path: string;
  label: string;
}

export const PRIMARY_NAV_ITEMS: readonly PrimaryNavItem[] = [
  { id: 'home', path: '/', label: 'Home' },
  { id: 'usage', path: '/usage', label: 'Usage' },
  { id: 'catalog', path: '/catalog', label: 'Catalog' },
  { id: 'evals', path: '/evals', label: 'Evals' },
  { id: 'changes', path: '/changes', label: 'Changes' },
] as const;

export interface HubTabDef {
  view: string;
  label: string;
  isDefault?: boolean;
}

export const USAGE_HUB_TABS: readonly HubTabDef[] = [
  { view: 'overview', label: 'Overview', isDefault: true },
  { view: 'fleet', label: 'Fleet' },
] as const;

export const EVALS_HUB_TABS: readonly HubTabDef[] = [
  { view: 'evals', label: 'Evaluations', isDefault: true },
  { view: 'benchmarks', label: 'Benchmarks' },
  { view: 'studio', label: 'Study Studio' },
] as const;

// B11: bare /changes defaults to the historical Changes view so existing bookmarks
// stay on the exact surface they opened before the hub consolidation.
export const CHANGES_HUB_TABS: readonly HubTabDef[] = [
  { view: 'change-sets', label: 'Change sets' },
  { view: 'deployments', label: 'Deployments' },
  { view: 'history', label: 'History', isDefault: true },
] as const;

export interface CommandPaletteDestination {
  id: string;
  label: string;
  section: string;
  to: string;
  keywords: readonly string[];
}

export const COMMAND_PALETTE_DESTINATIONS: readonly CommandPaletteDestination[] = [
  {
    id: 'home',
    label: 'Home',
    section: 'Pages',
    to: '/',
    keywords: ['value', 'adoption', 'spend', 'business value', 'headline'],
  },
  {
    id: 'usage-overview',
    label: 'Usage — Overview',
    section: 'Usage',
    to: '/usage',
    keywords: ['overview', 'health', 'gateway', 'canary', 'getting started', 'secrets'],
  },
  {
    id: 'usage-fleet',
    label: 'Usage — Fleet',
    section: 'Usage',
    to: '/usage?view=fleet',
    keywords: ['fleet', 'harnesses', 'developers', 'sessions', 'versions'],
  },
  {
    id: 'catalog-models',
    label: 'Catalog — Models',
    section: 'Catalog',
    to: '/catalog',
    keywords: ['models', 'parts', 'gateway', 'routing', 'fallback', 'kill switch'],
  },
  {
    id: 'catalog-tools',
    label: 'Catalog — Tools (MCP)',
    section: 'Catalog',
    to: '/catalog?tab=mcp',
    keywords: ['tools', 'mcp', 'servers'],
  },
  {
    id: 'catalog-skills',
    label: 'Catalog — Skills',
    section: 'Catalog',
    to: '/catalog?tab=skills',
    keywords: ['skills', 'versions'],
  },
  {
    id: 'catalog-policy',
    label: 'Catalog — Harnesses & policy',
    section: 'Catalog',
    to: '/catalog?tab=harnesses',
    keywords: ['policy', 'harnesses', 'access', 'permissions', 'spend cap'],
  },
  {
    id: 'evals-measurements',
    label: 'Evals — Evaluations',
    section: 'Evals',
    to: '/evals',
    keywords: ['evals', 'evaluations', 'measurements', 'baseline', 'verdict', 'integrity'],
  },
  {
    id: 'evals-benchmarks',
    label: 'Evals — Benchmarks',
    section: 'Evals',
    to: '/evals?view=benchmarks&tab=create',
    keywords: ['benchmarks', 'suites', 'tasks', 'create from sessions', 'wizard'],
  },
  {
    id: 'evals-studio',
    label: 'Evals — Study Studio',
    section: 'Evals',
    to: '/evals?view=studio',
    keywords: ['studio', 'study', 'value card', 'claims', 'metrics', 'lock', 'pre-registration'],
  },
  {
    id: 'changes-sets',
    label: 'Changes — Change sets',
    section: 'Changes',
    to: '/changes?view=change-sets',
    keywords: ['change sets', 'plan', 'approve', 'apply', 'proposals', 'draft'],
  },
  {
    id: 'changes-deployments',
    label: 'Changes — Deployments',
    section: 'Changes',
    to: '/changes?view=deployments',
    keywords: ['deployments', 'release', 'bundles', 'install'],
  },
  {
    id: 'changes-history',
    label: 'Changes — History',
    section: 'Changes',
    to: '/changes',
    keywords: ['history', 'audit', 'approvals', 'secrets', 'expirations'],
  },
] as const;

export interface OldRouteRedirectSpec {
  from: string;
  toPath: string;
  defaultParams?: Readonly<Record<string, string>>;
}

export const OLD_ROUTE_REDIRECTS: readonly OldRouteRedirectSpec[] = [
  { from: '/value', toPath: '/' },
  { from: '/overview', toPath: '/usage' },
  { from: '/fleet', toPath: '/usage', defaultParams: { view: 'fleet' } },
  { from: '/parts', toPath: '/catalog' },
  { from: '/models', toPath: '/catalog', defaultParams: { tab: 'models' } },
  { from: '/benchmarks', toPath: '/evals', defaultParams: { view: 'benchmarks' } },
  { from: '/change-sets', toPath: '/changes', defaultParams: { view: 'change-sets' } },
  { from: '/deployments', toPath: '/changes', defaultParams: { view: 'deployments' } },
] as const;

export const REDIRECTING_PATHS: ReadonlySet<string> = new Set([
  ...OLD_ROUTE_REDIRECTS.map((r) => r.from),
  '/change-sets/:id',
]);

/**
 * Builds a redirect target preserving existing query params and hash,
 * injecting defaultParams (such as `?view=fleet`) only when not already present.
 */
export function buildPreservedRedirectTarget(
  toPath: string,
  search: string,
  hash: string,
  defaultParams?: Readonly<Record<string, string>>
): { pathname: string; search: string; hash: string } {
  const params = new URLSearchParams(search);
  if (defaultParams) {
    for (const [k, v] of Object.entries(defaultParams)) {
      if (!params.has(k)) {
        params.set(k, v);
      }
    }
  }
  const qs = params.toString();
  return {
    pathname: toPath,
    search: qs ? `?${qs}` : '',
    hash: hash || '',
  };
}

export function isNavItemActive(itemPath: string, pathname: string): boolean {
  if (itemPath === '/') return pathname === '/';
  return pathname === itemPath || pathname.startsWith(`${itemPath}/`);
}

export function resolveHubView(
  searchParams: URLSearchParams,
  tabs: readonly HubTabDef[],
  fallbackView: string
): string {
  const raw = searchParams.get('view');
  if (raw && tabs.some((t) => t.view === raw)) return raw;
  return fallbackView;
}

/**
 * Resolves the active Evals hub view (`evals`, `benchmarks`, or `studio`).
 * Owner fix (b): Suites moved under Benchmarks while keeping `/evals?section=suites` working.
 */
export function resolveEvalsHubView(searchParams: URLSearchParams): 'evals' | 'benchmarks' | 'studio' {
  const rawView = searchParams.get('view');
  if (rawView === 'studio') return 'studio';
  if (rawView === 'benchmarks') return 'benchmarks';
  if (rawView === 'evals') return 'evals';
  if (searchParams.get('section')?.trim().toLowerCase() === 'suites') return 'benchmarks';
  return 'evals';
}

export function topBarInfoFor(pathname: string): { title: string; detail?: string } {
  if (pathname === '/review' || pathname.startsWith('/review/')) {
    return { title: 'Review' };
  }
  if (pathname.startsWith('/changes/') && pathname.length > '/changes/'.length) {
    const raw = pathname.slice('/changes/'.length);
    let detail = raw;
    try {
      detail = decodeURIComponent(raw);
    } catch {
      // Keep raw segment if malformed.
    }
    return { title: 'Changes', detail };
  }
  const item = PRIMARY_NAV_ITEMS.find((p) => isNavItemActive(p.path, pathname));
  return item ? { title: item.label } : { title: 'Home' };
}
