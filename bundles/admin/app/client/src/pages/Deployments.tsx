import { useState, type FormEvent } from 'react';
import { Link } from 'react-router';
import {
  Button,
  Input,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import { GitCompareArrows, Package, ShieldCheck, UserCheck } from 'lucide-react';
import { DataState, ExternalLink, Failed, Loading, PageHeader, Panel, Stat, StatusBadge } from '@/components/ui';
import { useCatalogParams, useJson, useKit } from '@/lib/kit';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import type {
  BundleRow,
  ViewerReadinessCheckStatus,
  ViewerReadinessResponse,
  WorkspaceStatusResponse,
} from '@/lib/types';
import {
  ago,
  ciEventLabel,
  conclusionTone,
  escapeInvisibleUnicode,
  hoursSince,
  planCounts,
  sha,
  summarizeDriftCheck,
  utc,
  type Tone,
} from '@/lib/format';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';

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

function Bundles({ bundles }: { bundles: ReturnType<typeof useJson<BundleRow[]>> }) {
  const { data, loading, error, nextAction } = bundles;
  return (
    <Panel
      title="What each bundle has deployed"
      description="Read from each bundle's deployment state in the kit folder, so it shows the last deploy even when CI didn't record it"
      source="<kit_folder>/.bundle/<bundle>/<target>/state (deployment.json, metadata.json), as you"
      icon={<Package />}
      iconTone="primary"
    >
      <DataState
        data={data}
        loading={loading}
        error={error}
        nextAction={nextAction}
        empty={PAGE_PLAIN_COPY.deployments.bundlesEmptyState}
      >
        {(rows) => (
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
            {rows.map((b) => (
              <div
                key={b.bundle}
                className="flex flex-col justify-between rounded-lg border border-border/70 bg-muted/25 p-3.5 space-y-2.5"
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-sm">{escapeInvisibleUnicode(b.bundle)}</span>
                  <StatusBadge tone={b.deployed ? 'good' : b.error ? 'bad' : 'neutral'}>
                    {b.deployed ? 'Deployed' : b.error ? 'Error' : 'Not deployed'}
                  </StatusBadge>
                </div>
                {b.deployed ? (
                  <div className="space-y-1 text-xs">
                    <div className="font-mono">
                      <ExternalLink href={commitUrl(b)}>{sha(b.commit)}</ExternalLink>
                      {b.branch && (
                        <span className="ml-1.5 font-sans text-muted-foreground">
                          · {escapeInvisibleUnicode(b.branch)}
                        </span>
                      )}
                    </div>
                    <div className="text-muted-foreground tabular-nums" title={utc(b.timestamp)}>
                      Deploy #{b.seq ?? '—'} · {ago(b.timestamp)}
                    </div>
                    <div className="text-[11px] text-muted-foreground font-mono">
                      CLI {escapeInvisibleUnicode(b.cliVersion) || '—'}
                    </div>
                  </div>
                ) : (
                  <div className="text-xs text-muted-foreground break-words">
                    {b.error ? `Couldn't read its state: ${escapeInvisibleUnicode(b.error)}` : 'Not deployed yet'}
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

const STALE_PLAN_HOURS = 7 * 24;

const DRIFT_BANNER_CLASSES: Record<Tone, string> = {
  good: 'border-success/40 bg-success/12 text-success-foreground',
  warn: 'border-warning/40 bg-warning/15 text-warning-foreground',
  bad: 'border-destructive/40 bg-destructive/15 text-destructive-foreground',
  neutral: 'border-border/70 bg-muted/35 text-muted-foreground',
};

function LastPlanRecordedPanel({
  ciRuns,
  driftCheck,
  bundles,
  ws,
  target,
}: {
  ciRuns: ReturnType<typeof useSwrAnalyticsQuery<'ci_runs'>>;
  driftCheck: ReturnType<typeof useSwrAnalyticsQuery<'drift_check_latest'>>;
  bundles: ReturnType<typeof useJson<BundleRow[]>>;
  ws: ReturnType<typeof useJson<WorkspaceStatusResponse>>;
  target: string;
}) {
  const rows = ciRuns.data ? ciRuns.data.filter((r) => r.workflow !== 'cap-deploy-plan') : null;
  const latest = rows && rows.length > 0 ? rows[0] : null;
  const bundleRows = bundles.data ?? [];
  const deployedBundles = bundleRows.filter((b) => b.deployed).length;
  const bundleErrors = bundleRows.filter((b) => Boolean(b.error));
  const driftSummary = summarizeDriftCheck(ws.data?.driftCheckSchedule, driftCheck.data, undefined, target);

  const planAdd = latest?.plan_add;
  const planChange = latest?.plan_change;
  const planDelete = latest?.plan_delete;
  const hasPlanCounts =
    latest !== null &&
    planAdd !== null &&
    planAdd !== undefined &&
    planChange !== null &&
    planChange !== undefined &&
    planDelete !== null &&
    planDelete !== undefined &&
    Number.isFinite(Number(planAdd)) &&
    Number.isFinite(Number(planChange)) &&
    Number.isFinite(Number(planDelete));
  const pendingCount = hasPlanCounts ? Number(planAdd) + Number(planChange) + Number(planDelete) : null;

  const ageHours = latest ? hoursSince(latest.recorded_at) : null;
  const isStale = latest !== null && (ageHours === null || ageHours > STALE_PLAN_HOURS);

  const tone: Tone =
    driftSummary?.tone === 'bad'
      ? 'bad'
      : !latest
        ? bundleErrors.length > 0
          ? 'bad'
          : driftSummary?.tone === 'warn'
            ? 'warn'
            : 'neutral'
        : conclusionTone(latest.conclusion) === 'bad' || bundleErrors.length > 0
          ? 'bad'
          : (pendingCount !== null && pendingCount > 0) ||
              conclusionTone(latest.conclusion) === 'warn' ||
              isStale ||
              driftSummary?.tone === 'warn'
            ? 'warn'
            : pendingCount === null
              ? 'neutral'
              : 'good';

  return (
    <Panel
      title="Last plan recorded"
      description="Nightly drift check schedule and latest CI plan or deploy recorded in cap_obs.ci_runs paired with live bundle deployment state"
      source="cap_obs.ci_runs, cap-deploy-<env> schedule, and <kit_folder>/.bundle/<bundle>/<target>/state"
      icon={<GitCompareArrows />}
      iconTone={tone}
      asOf={ciRuns.asOf}
      refreshing={ciRuns.refreshing || driftCheck.refreshing}
    >
      <div className="space-y-3">
        {driftSummary && (
          <div className={`rounded-md border px-3 py-2 text-xs ${DRIFT_BANNER_CLASSES[driftSummary.tone]}`}>
            <span>{driftSummary.headline}</span>
            {driftSummary.failedStages.length > 0 && (
              <span className="ml-2 inline-flex flex-wrap gap-2">
                {driftSummary.failedStages.map((f) =>
                  f.url ? (
                    <ExternalLink key={f.stage} href={f.url}>
                      Open {f.stage} run
                    </ExternalLink>
                  ) : null
                )}
              </span>
            )}
          </div>
        )}

        {ciRuns.loading && rows === null ? (
          <Loading rows={2} />
        ) : ciRuns.error ? (
          <Failed error={ciRuns.error} />
        ) : !latest ? (
          <div className="space-y-2 text-xs text-muted-foreground">
            <div className="font-medium text-foreground">No plans recorded yet</div>
            <div>
              {bundleRows.length > 0
                ? `Live bundle state: ${deployedBundles}/${bundleRows.length} bundles deployed.`
                : 'Run a CI plan or deploy workflow to record runs here.'}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <Stat
                label="Last plan recorded"
                value={ago(latest.recorded_at)}
                sub={isStale ? `${utc(latest.recorded_at)} · stale (>7d)` : utc(latest.recorded_at)}
                tone={tone}
              />
              <Stat
                label="Target"
                value={<span className="font-mono text-base">{escapeInvisibleUnicode(latest.target) || '—'}</span>}
                sub={escapeInvisibleUnicode(ciEventLabel(latest.event, latest.ref, latest.workflow))}
              />
              <Stat
                label="Status"
                value={
                  <StatusBadge tone={conclusionTone(latest.conclusion)}>
                    {escapeInvisibleUnicode(latest.conclusion) || 'unknown'}
                  </StatusBadge>
                }
                sub={latest.commit_sha ? `Commit ${sha(latest.commit_sha)}` : undefined}
              />
              <Stat
                label="Plan changes"
                value={
                  pendingCount === null
                    ? 'unknown'
                    : pendingCount === 0
                      ? '0 changes in the last plan'
                      : `${pendingCount} pending change${pendingCount === 1 ? '' : 's'}`
                }
                sub={hasPlanCounts ? planCounts(latest.plan_add, latest.plan_change, latest.plan_delete) : undefined}
                tone={pendingCount !== null && pendingCount > 0 ? 'warn' : 'neutral'}
              />
            </div>
            {bundleRows.length > 0 && (
              <div className="text-xs text-muted-foreground">
                Live bundle state: {deployedBundles}/{bundleRows.length} bundles deployed
                {bundleErrors.length > 0 &&
                  ` · errors: ${bundleErrors
                    .map((b) => `${escapeInvisibleUnicode(b.bundle)} (${escapeInvisibleUnicode(b.error)})`)
                    .join(', ')}`}
              </div>
            )}
          </div>
        )}
      </div>
    </Panel>
  );
}

interface HistoryRow {
  recorded_at: string;
  workflow: string;
  target: string;
  event: string;
  conclusion: string;
  plan_add: number | null;
  plan_change: number | null;
  plan_delete: number | null;
  commit_sha: string | null;
  ref: string | null;
  url: string | null;
  run_id?: string | null;
  run_attempt: number | null;
}

function CiRuns({
  ciRuns,
  nightlyChecks,
  showNightlyChecks,
  onToggleNightlyChecks,
}: {
  ciRuns: ReturnType<typeof useSwrAnalyticsQuery<'ci_runs'>>;
  nightlyChecks: ReturnType<typeof useSwrAnalyticsQuery<'drift_check_history'>>;
  showNightlyChecks: boolean;
  onToggleNightlyChecks: () => void;
}) {
  const activeQuery = showNightlyChecks ? nightlyChecks : ciRuns;
  const rows: HistoryRow[] | null = showNightlyChecks
    ? nightlyChecks.data
    : ciRuns.data
      ? ciRuns.data.filter((r) => r.workflow !== 'cap-deploy-plan')
      : null;

  return (
    <Panel
      title={showNightlyChecks ? 'Nightly checks, newest first' : 'CI runs that plan or deploy, newest first'}
      description={
        showNightlyChecks ? (
          <>
            Plan-only drift checks from <code className="font-mono">cap-deploy</code> (
            <code className="font-mono">workflow = &apos;cap-deploy-plan&apos;</code>), kept separate so nightly checks
            do not push deployments out of the 60-row history.
          </>
        ) : (
          <>
            A pull-request row is a plan on GitHub&apos;s test merge commit: what that PR would change. A merge to main
            or a manual run is what was deployed (a manual run deploys the branch it ran on). bundles/evals always plans
            3 changes: its Jobs carry the commit as a parameter.
          </>
        )
      }
      source={
        showNightlyChecks
          ? "cap_obs.ci_runs (workflow = 'cap-deploy-plan', written by cap-deploy)"
          : 'cap_obs.ci_runs (the last step of the bundles and terraform-workspace workflows, as cap-ci)'
      }
      action={
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 px-2.5 text-xs"
          aria-pressed={showNightlyChecks}
          onClick={onToggleNightlyChecks}
        >
          {showNightlyChecks ? 'Show deploys & PR plans' : 'Show nightly checks'}
        </Button>
      }
      asOf={activeQuery.asOf}
      refreshing={activeQuery.refreshing}
      flush
    >
      <DataState
        data={rows}
        loading={activeQuery.loading}
        warming={activeQuery.warming}
        error={activeQuery.error}
        empty={
          showNightlyChecks ? 'No nightly drift-check plans recorded yet.' : PAGE_PLAIN_COPY.deployments.emptyState
        }
      >
        {(items) => (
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
              {items.map((r) => (
                <TableRow key={`${r.url ?? ''}-${r.target}-${r.recorded_at}-${r.run_id ?? ''}-${r.run_attempt ?? ''}`}>
                  <TableCell className="pl-4 text-muted-foreground" title={utc(r.recorded_at)}>
                    {ago(r.recorded_at)}
                  </TableCell>
                  <TableCell className="font-medium">{escapeInvisibleUnicode(r.target)}</TableCell>
                  <TableCell>{escapeInvisibleUnicode(ciEventLabel(r.event, r.ref, r.workflow))}</TableCell>
                  <TableCell className="font-mono text-xs tabular-nums text-muted-foreground">
                    {planCounts(r.plan_add, r.plan_change, r.plan_delete)}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    <ExternalLink href={r.url}>
                      {r.commit_sha ? sha(r.commit_sha) : r.url ? 'Open run' : '—'}
                    </ExternalLink>
                  </TableCell>
                  <TableCell className="pr-4">
                    <StatusBadge tone={conclusionTone(r.conclusion)}>
                      {escapeInvisibleUnicode(r.conclusion)}
                    </StatusBadge>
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

function checkTone(status: ViewerReadinessCheckStatus): Tone {
  if (status === 'granted') return 'good';
  if (status === 'missing') return 'bad';
  return 'warn';
}

function ViewerReadinessPanel() {
  const [principal, setPrincipal] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nextAction, setNextAction] = useState<string | null>(null);
  const [result, setResult] = useState<ViewerReadinessResponse | null>(null);

  const onCheck = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = principal.trim();
    if (!trimmed) return;
    setLoading(true);
    setError(null);
    setNextAction(null);
    try {
      const res = await fetch(`/api/cc/viewer-readiness?principal=${encodeURIComponent(trimmed)}`);
      const body = (await res.json()) as ViewerReadinessResponse & { error?: string; nextAction?: string };
      if (!res.ok) {
        setResult(null);
        setError(body.error ?? `HTTP ${res.status}`);
        setNextAction(body.nextAction ?? null);
        return;
      }
      setResult(body);
    } catch (err) {
      setResult(null);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const overallTone: Tone = !result
    ? 'neutral'
    : result.ready === true
      ? 'good'
      : result.ready === false
        ? 'bad'
        : 'warn';

  return (
    <Panel
      title="Check viewer access"
      description="Read-only check for whether a non-workspace-admin user or group can open the Command Center (app, warehouse, kit_folder, and obs_readers)."
      source="GET /api/cc/viewer-readiness (read-only OBO check; never modifies permissions)"
      icon={<UserCheck />}
      iconTone={overallTone}
    >
      <div className="space-y-3">
        <form
          onSubmit={(e) => {
            void onCheck(e);
          }}
          className="flex flex-wrap items-center gap-2"
        >
          <Input
            type="text"
            value={principal}
            onChange={(e) => setPrincipal(e.target.value)}
            placeholder="User email or group name (e.g. alice@example.com or cap-viewers)"
            className="max-w-md text-xs"
            aria-label="Viewer user email or group name"
          />
          <Button type="submit" size="sm" variant="outline" disabled={loading || !principal.trim()}>
            {loading ? 'Checking…' : 'Check viewer access'}
          </Button>
        </form>

        {error && <Failed error={error} nextAction={nextAction} />}

        <p className="text-[11px] text-muted-foreground">
          If <code className="font-mono">kit_folder</code> is a dedicated subfolder under a user&apos;s home (for
          example <code className="font-mono">/Workspace/Users/&lt;user&gt;/cap-kit</code>), other users can open it
          only by direct path (they cannot browse the owner&apos;s home folder).
        </p>

        {result && (
          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-medium text-foreground font-mono">{result.principal}</span>
              <StatusBadge tone={overallTone}>
                {result.ready === true ? 'Ready' : result.ready === false ? 'Missing grants' : 'Partially verified'}
              </StatusBadge>
            </div>

            {result.homeFolderWarning && result.homeFolderWarningMessage && (
              <div className="rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-xs text-warning-foreground">
                {result.homeFolderWarningMessage}
              </div>
            )}

            <div className="space-y-2">
              {result.checks.map((c) => (
                <div key={c.id} className="rounded-md border border-border/70 bg-muted/25 px-3 py-2 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">{c.label}</span>
                    <StatusBadge tone={checkTone(c.status)}>{c.status}</StatusBadge>
                  </div>
                  <div className="text-xs text-muted-foreground break-words">{c.detail}</div>
                  {c.exactRemediation && (
                    <div className="text-[11px] font-mono text-muted-foreground break-words pt-0.5">
                      {c.exactRemediation}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </Panel>
  );
}

export function DeploymentsPage() {
  const { target } = useKit();
  const [showNightlyChecks, setShowNightlyChecks] = useState(false);
  const ws = useJson<WorkspaceStatusResponse>('/api/cc/workspace-status');
  const bundles = useJson<BundleRow[]>('/api/cc/bundles');
  const params = useCatalogParams();
  const ciRuns = useSwrAnalyticsQuery('ci_runs', params);
  const driftCheck = useSwrAnalyticsQuery('drift_check_latest', params);
  const nightlyChecks = useSwrAnalyticsQuery('drift_check_history', params, { autoStart: showNightlyChecks });
  return (
    <div className="space-y-5">
      <div data-tour="deployments">
        <PageHeader title={PAGE_PLAIN_COPY.deployments.title} description={PAGE_PLAIN_COPY.deployments.subtitle} />
      </div>
      <WorkspaceInstall ws={ws} />
      <LastPlanRecordedPanel ciRuns={ciRuns} driftCheck={driftCheck} bundles={bundles} ws={ws} target={target} />
      <ViewerReadinessPanel />
      <Bundles bundles={bundles} />
      <CiRuns
        ciRuns={ciRuns}
        nightlyChecks={nightlyChecks}
        showNightlyChecks={showNightlyChecks}
        onToggleNightlyChecks={() => setShowNightlyChecks((prev) => !prev)}
      />
    </div>
  );
}
