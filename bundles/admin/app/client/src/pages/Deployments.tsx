import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useAnalyticsQuery,
} from '@databricks/appkit-ui/react';
import { DataState, ExternalLink, Panel, StatusBadge } from '@/components/ui';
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
    >
      <DataState data={data} loading={loading} error={error} empty="No bundle state found.">
        {(rows) => (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Bundle</TableHead>
                <TableHead>Commit</TableHead>
                <TableHead>Branch</TableHead>
                <TableHead>Deployed</TableHead>
                <TableHead className="text-right">Deploy #</TableHead>
                <TableHead>CLI</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((b) => (
                <TableRow key={b.bundle}>
                  <TableCell className="font-medium">{b.bundle}</TableCell>
                  {b.deployed ? (
                    <>
                      <TableCell>
                        <ExternalLink href={commitUrl(b)}>{sha(b.commit)}</ExternalLink>
                      </TableCell>
                      <TableCell>{b.branch ?? '—'}</TableCell>
                      <TableCell title={utc(b.timestamp)}>{ago(b.timestamp)}</TableCell>
                      <TableCell className="text-right tabular-nums">{b.seq ?? '—'}</TableCell>
                      <TableCell>{b.cliVersion ?? '—'}</TableCell>
                    </>
                  ) : (
                    <TableCell colSpan={5} className="text-muted-foreground">
                      {b.error ? `Couldn't read its state: ${b.error}` : 'Not deployed yet'}
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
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
    >
      <DataState data={data} loading={loading} error={error} empty="No CI run recorded yet.">
        {(rows) => (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>When</TableHead>
                <TableHead>Target</TableHead>
                <TableHead>What</TableHead>
                <TableHead>Plan</TableHead>
                <TableHead>Commit</TableHead>
                <TableHead>Result</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={`${r.url}-${r.target}-${r.run_attempt}`}>
                  <TableCell title={utc(r.recorded_at)}>{ago(r.recorded_at)}</TableCell>
                  <TableCell className="font-medium">{r.target}</TableCell>
                  <TableCell>{ciEventLabel(r.event, r.ref)}</TableCell>
                  <TableCell className="tabular-nums">{planCounts(r.plan_add, r.plan_change, r.plan_delete)}</TableCell>
                  <TableCell>
                    <ExternalLink href={r.url}>{sha(r.commit_sha)}</ExternalLink>
                  </TableCell>
                  <TableCell>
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
    <div className="space-y-4">
      <Bundles />
      <CiRuns />
    </div>
  );
}
