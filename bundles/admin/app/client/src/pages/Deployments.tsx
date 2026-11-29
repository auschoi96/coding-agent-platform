import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useAnalyticsQuery,
} from '@databricks/appkit-ui/react';
import { Package } from 'lucide-react';
import { DataState, ExternalLink, PageHeader, Panel, StatusBadge } from '@/components/ui';
import { useCatalogParams, useJson } from '@/lib/kit';
import type { BundleRow } from '@/lib/types';
import { ago, ciEventLabel, conclusionTone, planCounts, sha, utc } from '@/lib/format';

const commitUrl = (b: BundleRow) =>
  b.originUrl && b.commit && /^https:\/\/github\.com\//.test(b.originUrl)
    ? `${b.originUrl.replace(/\.git$/, '')}/commit/${b.commit}`
    : null;

function Bundles() {
  const { data, loading, error } = useJson<BundleRow[]>('/api/cc/bundles');
  return (
    <Panel
      title="What each bundle has deployed"
      description="Read from each bundle's deployment state in the kit folder, so it shows the last deploy even when CI didn't record it"
      source="<kit_folder>/.bundle/<bundle>/<target>/state (deployment.json, metadata.json), as you"
      icon={<Package />}
      iconTone="primary"
    >
      <DataState data={data} loading={loading} error={error} empty="No bundle state found.">
        {(rows) => (
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
            {rows.map((b) => (
              <div
                key={b.bundle}
                className="flex flex-col justify-between rounded-lg border border-border/70 bg-muted/25 p-3.5 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-sm">{b.bundle}</span>
                  <StatusBadge tone={b.deployed ? 'good' : b.error ? 'bad' : 'neutral'}>
                    {b.deployed ? 'Deployed' : b.error ? 'Error' : 'Not deployed'}
                  </StatusBadge>
                </div>
                {b.deployed ? (
                  <div className="space-y-1 text-xs">
                    <div className="font-mono">
                      <ExternalLink href={commitUrl(b)}>{sha(b.commit)}</ExternalLink>
                      {b.branch && <span className="ml-1.5 font-sans text-muted-foreground">· {b.branch}</span>}
                    </div>
                    <div className="text-muted-foreground tabular-nums" title={utc(b.timestamp)}>
                      Deploy #{b.seq ?? '—'} · {ago(b.timestamp)}
                    </div>
                    <div className="text-[11px] text-muted-foreground font-mono">CLI {b.cliVersion ?? '—'}</div>
                  </div>
                ) : (
                  <div className="text-xs text-muted-foreground break-words">
                    {b.error ? `Couldn't read its state: ${b.error}` : 'Not deployed yet'}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </DataState>
    </Panel>
  );
}

function CiRuns() {
  const params = useCatalogParams();
  const { data, loading, error } = useAnalyticsQuery('ci_runs', params);
  return (
    <Panel
      title="CI runs that plan or deploy, newest first"
      description={
        <>
          A pull-request row is a plan on GitHub&apos;s test merge commit: what that PR would change. A merge to main or
          a manual run is what was deployed (a manual run deploys the branch it ran on). bundles/evals always plans 3
          changes: its Jobs carry the commit as a parameter.
        </>
      }
      source="cap_obs.ci_runs (the last step of the bundles and terraform-workspace workflows, as cap-ci)"
      flush
    >
      <DataState data={data} loading={loading} error={error} empty="No CI run recorded yet.">
        {(rows) => (
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/35 hover:bg-muted/35">
                <TableHead className="pl-4">When</TableHead>
                <TableHead>Target</TableHead>
                <TableHead>What</TableHead>
                <TableHead>Plan</TableHead>
                <TableHead>Commit</TableHead>
                <TableHead className="pr-4">Result</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={`${r.url}-${r.target}-${r.run_attempt}`}>
                  <TableCell className="pl-4 text-muted-foreground" title={utc(r.recorded_at)}>
                    {ago(r.recorded_at)}
                  </TableCell>
                  <TableCell className="font-medium">{r.target}</TableCell>
                  <TableCell>{ciEventLabel(r.event, r.ref)}</TableCell>
                  <TableCell className="font-mono text-xs tabular-nums text-muted-foreground">
                    {planCounts(r.plan_add, r.plan_change, r.plan_delete)}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    <ExternalLink href={r.url}>{sha(r.commit_sha)}</ExternalLink>
                  </TableCell>
                  <TableCell className="pr-4">
                    <StatusBadge tone={conclusionTone(r.conclusion)}>{r.conclusion}</StatusBadge>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </DataState>
    </Panel>
  );
}

export function DeploymentsPage() {
  return (
    <div className="space-y-5">
      <PageHeader
        title="Deployments"
        description="Live bundle deployment state in the kit folder and recent CI plan and deploy runs."
      />
      <Bundles />
      <CiRuns />
    </div>
  );
}
