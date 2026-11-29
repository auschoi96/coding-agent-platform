import { createBrowserRouter, NavLink, Outlet, RouterProvider } from 'react-router';
import { Badge } from '@databricks/appkit-ui/react';
import { Failed, Loading } from '@/components/ui';
import { KitProvider } from '@/components/KitProvider';
import { useKit } from '@/lib/kit';
import { OverviewPage } from './pages/Overview';
import { EvalsPage } from './pages/Evals';
import { DeploymentsPage } from './pages/Deployments';
import { ModelsPage } from './pages/Models';
import { FleetPage } from './pages/Fleet';
import { ChangesPage } from './pages/Changes';
import { ChangeSetsPage } from './pages/ChangeSets';
import { ChangeSetPage } from './pages/ChangeSet';

const PAGES = [
  { path: '/', label: 'Overview', element: <OverviewPage /> },
  { path: '/evals', label: 'Evals', element: <EvalsPage /> },
  { path: '/deployments', label: 'Deployments', element: <DeploymentsPage /> },
  { path: '/models', label: 'Models & access', element: <ModelsPage /> },
  { path: '/fleet', label: 'Fleet', element: <FleetPage /> },
  { path: '/changes', label: 'Changes', element: <ChangesPage /> },
  { path: '/change-sets', label: 'Change sets', element: <ChangeSetsPage /> },
];

const navClass = ({ isActive }: { isActive: boolean }) =>
  `px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
    isActive ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'
  }`;

function Layout() {
  const kit = useKit();
  return (
    <div className="min-h-screen bg-background flex flex-col">
      <header className="border-b px-4 md:px-6 py-3 flex flex-wrap items-center gap-x-6 gap-y-2">
        <h1 className="text-lg font-semibold text-foreground">Coding-agent command center</h1>
        <nav className="flex flex-wrap gap-1">
          {PAGES.map((p) => (
            <NavLink key={p.path} to={p.path} end={p.path === '/'} className={navClass}>
              {p.label}
            </NavLink>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
          <Badge variant="outline">approvals are yours</Badge>
          <span>
            {kit.user ? `Signed in as ${kit.user}` : 'Signed in'}: tables, config and deploy state are read as you, and
            an approval is inserted as you
          </span>
          <span>· {kit.catalog}</span>
        </div>
      </header>
      <main className="flex-1 p-4 md:p-6 w-full max-w-[1600px] mx-auto">
        <Outlet />
      </main>
    </div>
  );
}

const router = createBrowserRouter([
  {
    element: <Layout />,
    children: [
      ...PAGES.map(({ path, element }) => ({ path, element })),
      { path: '/change-sets/:id', element: <ChangeSetPage /> }, // one change set: its plan, Approve and Apply (M7)
    ],
  },
]);

export default function App() {
  return (
    <KitProvider
      fallback={({ data, error }) => (
        <div className="max-w-xl mx-auto mt-16">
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
      <RouterProvider router={router} />
    </KitProvider>
  );
}
