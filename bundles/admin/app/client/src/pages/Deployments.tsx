import { Link } from 'react-router';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@databricks/appkit-ui/react';
import { Package, ShieldCheck } from 'lucide-react';
import { DataState, ExternalLink, Failed, Loading, PageHeader, Panel, Stat, StatusBadge } from '@/components/ui';
import { useCatalogParams, useJson } from '@/lib/kit';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import type { BundleRow, WorkspaceStatusResponse } from '@/lib/types';
import { ago, ciEventLabel, conclusionTone, planCounts, sha, utc, type Tone } from '@/lib/format';

const commitUrl = (b: BundleRow) =>
  b.originUrl && b.commit && /^https:\/\/github\.com\//.test(b.originUrl)
    ? `${b.originUrl.replace(/\.git$/, '')}/commit/${b.commit}`
    : null;

function WorkspaceInstall({ ws }: { ws: ReturnType<typeof useJson<WorkspaceStatusResponse>> }) {
  if (ws.loading) {
    return (
      <Panel
        title="Workspace install record & recent approvals"
        description="Live cap-deploy install state and approved change envelopes"
        source="<kit_folder>/.cap-deploy/install.json and cap_obs.change_approvals_v1, read as you"
        icon={<ShieldCheck />}
      >
        <Loading rows={3} />
      </Panel>
    );
  }
  const rec = ws.data?.record ?? null;
  const approvals = ws.data?.approvals ?? [];
  const hasContent =
    ws.error !== null || rec !== null || !!ws.data?.recordError || !!ws.data?.approvalsError || approvals.length > 0;
  if (!hasContent) return null;

  const tone: Tone = !rec ? 'bad' : rec.status === 'finished' && rec.adminCodeAt !== null ? 'good' : 'warn';

  return (
    <Panel
      title="Workspace install record & recent approvals"
      description="Live cap-deploy release, inputs digest, last applied change, and recent change_approvals_v1 rows"
      source="<kit_folder>/.cap-deploy/install.json and cap_obs.change_approvals_v1, read as you"
      icon={<ShieldCheck />}
      iconTone={tone}
      action={
        <Link to="/change-sets" className="text-xs font-medium text-primary underline underline-offset-4">
          Open change sets
        </Link>
      }
    >
      <div className="space-y-4">
        {ws.error && <Failed error={ws.error} nextAction={ws.nextAction} />}
        {ws.data?.recordError && <Failed error={ws.data.recordError} nextAction={ws.data.recordNextAction} />}

        {rec && (
          <div className="space-y-2.5">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <Stat label="Install status" value={rec.status} tone={tone} />
              <Stat label="Installed release" value={<span className="font-mono text-base">{sha(rec.release)}</span>} />
              <Stat
                label="Inputs digest"
                value={
                  <span className="font-mono text-base">
                    {rec.inputsDigest ? sha(rec.inputsDigest) : 'as installed'}
                  </span>
                }
              />
              <Stat
                label="Last applied change"
                value={
                  rec.appliedChange ? (
                    <Link
                      to={`/change-sets/${encodeURIComponent(rec.appliedChange)}`}
                      className="font-mono text-base text-primary underline underline-offset-4"
                    >
                      {rec.appliedChange}
                    </Link>
                  ) : (
                    'initial install'
                  )
                }
                sub={rec.appliedAt ? `${ago(rec.appliedAt)} · ${utc(rec.appliedAt)}` : undefined}
              />
            </div>
            {rec.adminCodeAt === null && (
              <div className="rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-xs text-warning-foreground">
                Command center code deployment is owed (admin_code_at is null). Open{' '}
                {rec.appliedChange ? (
                  <Link
                    to={`/change-sets/${encodeURIComponent(rec.appliedChange)}`}
                    className="underline underline-offset-4 font-medium"
                  >
                    {rec.appliedChange}
                  </Link>
                ) : (
                  'the change set'
                )}{' '}
                and apply again with the same plan run to finish deploying the app.
              </div>
            )}
          </div>
        )}

        {ws.data?.approvalsError ? (
          <Failed error={ws.data.approvalsError} nextAction={ws.data.approvalsNextAction} />
        ) : approvals.length > 0 ? (
          <div className="rounded-md border border-border/70 overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/35 hover:bg-muted/35">
                  <TableHead className="pl-3">Approved</TableHead>
                  <TableHead>Change</TableHead>
                  <TableHead>Approver</TableHead>
                  <TableHead>Envelope</TableHead>
                  <TableHead className="pr-3">Note</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {approvals.map((a) => (
                  <TableRow key={`${a.changeId}-${a.envelopeSha}-${a.approvedAt ?? 'none'}`}>
                    <TableCell
                      className="pl-3 text-xs text-muted-foreground whitespace-nowrap"
                      title={utc(a.approvedAt)}
                    >
                      {ago(a.approvedAt)}
                    </TableCell>
                    <TableCell className="font-mono text-xs font-medium">
                      <Link
                        to={`/change-sets/${encodeURIComponent(a.changeId)}`}
                        className="text-primary underline underline-offset-4 hover:text-primary/80"
                      >
                        {a.changeId}
                      </Link>
                    </TableCell>
                    <TableCell className="text-xs">{a.approver ?? '—'}</TableCell>
                    <TableCell className="font-mono text-xs text-muted-foreground">{sha(a.envelopeSha)}</TableCell>
                    <TableCell className="pr-3 text-xs text-muted-foreground whitespace-normal break-words">
                      {a.note ?? '—'}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        ) : (
          rec && <div className="text-xs text-muted-foreground">No rows recorded in change_approvals_v1 yet.</div>
        )}
      </div>
    </Panel>
  );
}

function Bundles() {
  const { data, loading, error, nextAction } = useJson<BundleRow[]>('/api/cc/bundles');
  return (
    <Panel
      title="What each bundle has deployed"
      description="Read from each bundle's deployment state in the kit folder, so it shows the last deploy even when CI didn't record it"
      source="<kit_folder>/.bundle/<bundle>/<target>/state (deployment.json, metadata.json), as you"
      icon={<Package />}
      iconTone="primary"
    >
      <DataState data={data} loading={loading} error={error} nextAction={nextAction} empty="No bundle state found.">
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

function CiRuns({ workspaceMode }: { workspaceMode: boolean }) {
  const params = useCatalogParams();
  const { data, loading, error, asOf, refreshing, warming } = useSwrAnalyticsQuery('ci_runs', params);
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
      asOf={asOf}
      refreshing={refreshing}
      flush
    >
      <DataState
        data={data}
        loading={loading}
        warming={warming}
        error={error}
        empty={
          workspaceMode
            ? 'No GitHub Actions CI runs recorded — this environment deploys in workspace mode via cap-deploy (shown above).'
            : 'No CI run recorded yet.'
        }
      >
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
  const ws = useJson<WorkspaceStatusResponse>('/api/cc/workspace-status');
  return (
    <div className="space-y-5">
      <PageHeader
        title="Deployments"
        description="Live workspace install record, bundle deployment state in the kit folder, and recent CI plan and deploy runs."
      />
      <WorkspaceInstall ws={ws} />
      <Bundles />
      <CiRuns workspaceMode={ws.data?.mode === 'workspace'} />
    </div>
  );
}
