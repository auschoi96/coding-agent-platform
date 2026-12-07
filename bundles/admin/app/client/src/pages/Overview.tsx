import { useMemo, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import {
  Badge,
  Button,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import { sql } from '@databricks/appkit-ui/js';
import {
  Activity,
  ArrowUpRight,
  BarChart3,
  ChevronDown,
  ClipboardList,
  FlaskConical,
  KeyRound,
  Radio,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { GettingStartedCard } from '@/components/GettingStartedCard';
import { isLegacyWeightedBasis, LEGACY_WEIGHTED_BASIS_LABEL } from '@/lib/value-headline';
import { shouldSuppressReplayEffectFigure } from '../../../shared/mcp-replay';
import { QuickEditDraftDialog, type QuickEditInitialState } from '@/components/QuickEditDraftDialog';
import { UsageAdoptionBreakdown } from '@/components/UsageAdoptionBreakdown';
import { UsageWorkbench } from '@/components/UsageWorkbench';
import {
  DataState,
  ExternalLink,
  Failed,
  Loading,
  Nothing,
  PageHeader,
  Panel,
  Stat,
  StatusBadge,
} from '@/components/ui';
import { NO_PARAMS, useCatalogParams, useJson, useKit, workspaceLink } from '@/lib/kit';
import { useSwrAnalyticsQuery, useSwrReviewQueue } from '@/lib/swr-query';
import type { BundleRow, ConfigView, WorkspaceStatusResponse } from '@/lib/types';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';
import {
  ago,
  agentLabel,
  conclusionTone,
  count,
  expiryTone,
  firstReason,
  gateVerdict,
  missableDrop,
  pct,
  planCounts,
  probeStatus,
  ratio,
  reasonLines,
  sha,
  shortModel,
  utc,
  VERDICT_LEGEND,
  type Tone,
} from '@/lib/format';

function Canary() {
  const params = useCatalogParams();
  const { data, loading, error, asOf, refreshing, warming } = useSwrAnalyticsQuery('canary_latest', params);
  const worstTone: Tone = data?.some((r) => gateVerdict(r).tone === 'bad')
    ? 'bad'
    : data?.some((r) => gateVerdict(r).tone === 'warn')
      ? 'warn'
      : data?.length
        ? 'good'
        : 'neutral';
  return (
    <Panel
      title={PAGE_PLAIN_COPY.overview.cards.nightlyCanary.title}
      description={PAGE_PLAIN_COPY.overview.cards.nightlyCanary.subtitle}
      source="cap_evals.harbor_gate_results (periodic runs)"
      icon={<ShieldCheck />}
      iconTone={worstTone}
      asOf={asOf}
      refreshing={refreshing}
    >
      <div className="space-y-3">
        <DataState
          data={data}
          loading={loading}
          warming={warming}
          error={error}
          empty={PAGE_PLAIN_COPY.overview.cards.nightlyCanary.emptyState}
        >
          {(rows) => (
            <div className="space-y-2.5">
              {rows.map((r) => {
                const v = gateVerdict(r);
                const suppressEffect = shouldSuppressReplayEffectFigure(
                  r.card_mcp_replay,
                  r.card_incomplete_kinds,
                  v.rung
                );
                const reasonTip = [v.tooltip, ...reasonLines(r.reasons)].join('\n');
                const missable = missableDrop(v.rung, r.mde);
                const primaryReason = v.tone === 'bad' || v.rung === 'incomplete' ? firstReason(r.reasons) : null;
                return (
                  <div
                    key={r.harness}
                    className="rounded-md border border-border/60 bg-muted/30 px-3 py-2.5 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-sm font-semibold">{r.harness}</div>
                      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1" title={reasonTip}>
                        <StatusBadge tone={v.tone}>{v.label}</StatusBadge>
                        {v.costsMore && (
                          <span title={v.costsMore}>
                            <StatusBadge tone="warn">Costs more</StatusBadge>
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2.5 text-xs text-muted-foreground tabular-nums">
                      <span className="font-mono text-foreground">{shortModel(r.model)}</span>
                      {!suppressEffect && (
                        <span>
                          pass@1 <span className="font-medium text-foreground">{pct(r.pass_at_1)}</span>
                          {isLegacyWeightedBasis(r.pass_at_1_basis) ? ` (${LEGACY_WEIGHTED_BASIS_LABEL})` : ''}
                        </span>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-2.5 text-xs text-muted-foreground tabular-nums">
                      <span>{count(r.valid_trials)} valid</span>
                      <span>{count(r.excluded_trials)} excluded</span>
                      <span>{ago(r.gated_at)}</span>
                    </div>
                    {missable && <div className="text-xs text-muted-foreground">{missable}</div>}
                    {v.costsMore && (
                      <div className="text-xs text-muted-foreground break-words" title={v.costsMore}>
                        {v.costsMore}
                      </div>
                    )}
                    {primaryReason && (
                      <div className="text-xs text-muted-foreground break-words" title={reasonTip}>
                        {primaryReason}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </DataState>
        <p className="border-t border-border/60 pt-2.5 text-[11px] leading-relaxed text-muted-foreground">
          {VERDICT_LEGEND}
        </p>
      </div>
    </Panel>
  );
}

function Gateway({ onQuickKillRestore }: { onQuickKillRestore: () => void }) {
  const params = useCatalogParams();
  const { data, loading, error, asOf, refreshing, warming } = useSwrAnalyticsQuery('gateway_24h', params);
  const r = data?.[0];
  const judged = r ? (r.requests ?? 0) - (r.denied ?? 0) - (r.throttled ?? 0) : 0;
  const rate = r && judged > 0 ? (r.succeeded ?? 0) / judged : null;
  const tone: Tone = rate === null ? 'neutral' : rate >= 0.99 ? 'good' : rate >= 0.95 ? 'warn' : 'bad';
  return (
    <Panel
      title={PAGE_PLAIN_COPY.overview.cards.gateway24h.title}
      description={PAGE_PLAIN_COPY.overview.cards.gateway24h.subtitle}
      source="cap_obs.gateway_requests (about 25 minutes behind)"
      icon={<Activity />}
      iconTone={tone}
      asOf={asOf}
      refreshing={refreshing}
      action={
        <Button type="button" size="sm" variant="outline" className="h-6 px-2 text-[11px]" onClick={onQuickKillRestore}>
          Kill / Restore service
        </Button>
      }
    >
      {error ? (
        <Failed error={error} />
      ) : loading || !r ? (
        <Loading warming={warming} />
      ) : (
        <div className="space-y-2.5">
          <div className="grid grid-cols-2 gap-2.5">
            <Stat label="Success" value={rate === null ? 'no traffic' : ratio(r.succeeded, judged)} tone={tone} />
            <Stat label="Requests" value={count(r.requests)} sub={`last ${ago(r.last_request_at)}`} />
            <Stat label="Throttled (429)" value={count(r.throttled)} />
            <Stat label="Server errors (5xx)" value={count(r.server_errors)} />
          </div>
          {(r.requests ?? 0) === 0 && (
            <p className="text-xs text-muted-foreground leading-relaxed">
              {PAGE_PLAIN_COPY.overview.cards.gateway24h.emptyState}
            </p>
          )}
        </div>
      )}
    </Panel>
  );
}

function Probes({ query }: { query: ReturnType<typeof useSwrAnalyticsQuery<'probe_freshness'>> }) {
  const { data, loading, error, asOf, refreshing, warming } = query;
  const r = data?.[0];
  const s = r && probeStatus(r.probe_requests, r.last_probe_ok);
  return (
    <Panel
      title={PAGE_PLAIN_COPY.overview.cards.scheduledProbes.title}
      description={PAGE_PLAIN_COPY.overview.cards.scheduledProbes.subtitle}
      source="cap_obs.gateway_requests over the last 30 days"
      icon={<Radio />}
      iconTone={s?.tone ?? 'neutral'}
      asOf={asOf}
      refreshing={refreshing}
    >
      {error ? (
        <Failed error={error} />
      ) : loading || !r || !s ? (
        <Loading warming={warming} />
      ) : (
        <div className="space-y-2.5">
          <div className="grid grid-cols-2 gap-2.5">
            <Stat
              label="Last successful probe"
              value={s.value}
              tone={s.tone}
              sub={r.last_probe_ok ? utc(r.last_probe_ok) : s.sub}
            />
            <Stat label="Newest usage row" value={ago(r.last_usage_row)} sub="the feed itself lags about 25 minutes" />
          </div>
          {(r.probe_requests ?? 0) === 0 && (
            <p className="text-xs text-muted-foreground leading-relaxed">
              {PAGE_PLAIN_COPY.overview.cards.scheduledProbes.emptyState}
            </p>
          )}
        </div>
      )}
    </Panel>
  );
}

function Secrets() {
  const params = useCatalogParams();
  const { data, loading, error, asOf, refreshing, warming } = useSwrAnalyticsQuery('secret_expiry', params);
  const newest = data?.filter((r) => String(r.newest) === 'true');
  const worstTone: Tone = newest?.some((r) => expiryTone(r.days_left) === 'bad')
    ? 'bad'
    : newest?.some((r) => expiryTone(r.days_left) === 'warn')
      ? 'warn'
      : newest?.length
        ? 'good'
        : 'neutral';
  return (
    <Panel
      title={PAGE_PLAIN_COPY.overview.cards.servicePrincipalSecrets.title}
      description={PAGE_PLAIN_COPY.overview.cards.servicePrincipalSecrets.subtitle}
      source="cap_obs.secret_expiry (recorded by the admin at mint time)"
      icon={<KeyRound />}
      iconTone={worstTone}
      asOf={asOf}
      refreshing={refreshing}
    >
      <DataState
        data={newest}
        loading={loading}
        warming={warming}
        error={error}
        empty={PAGE_PLAIN_COPY.overview.cards.servicePrincipalSecrets.emptyState}
      >
        {(rows) => (
          <div className="space-y-2">
            {rows.map((r) => (
              <div
                key={r.secret_id}
                className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/30 px-3 py-2"
              >
                <div className="min-w-0">
                  <div className="font-mono text-xs font-medium text-foreground truncate">{r.principal_name}</div>
                  <div className="text-[11px] text-muted-foreground tabular-nums">
                    expires {utc(r.expire_time).slice(0, 10)}
                  </div>
                </div>
                <StatusBadge tone={expiryTone(r.days_left)}>
                  {r.days_left !== null && r.days_left < 0 ? 'expired' : `${count(r.days_left)} days`}
                </StatusBadge>
              </div>
            ))}
          </div>
        )}
      </DataState>
    </Panel>
  );
}

function EvalsNow() {
  const runs = useSwrAnalyticsQuery('eval_runs', NO_PARAMS);
  const reviews = useSwrReviewQueue();
  const running = runs.data?.filter((r) => !r.result_state) ?? [];
  const failed = runs.data?.filter((r) => r.result_state && r.result_state !== 'SUCCEEDED') ?? [];
  const pendingCount = reviews.created ? (reviews.row?.pending ?? 0) : 0;
  return (
    <Panel
      title={PAGE_PLAIN_COPY.overview.cards.evalsNow.title}
      description={PAGE_PLAIN_COPY.overview.cards.evalsNow.subtitle}
      source="system.lakeflow.job_run_timeline (minutes behind), cap_evals.integrity_review"
      action={pendingCount > 0 ? <StatusBadge tone="warn">{count(pendingCount)} pending</StatusBadge> : undefined}
      asOf={runs.asOf ?? reviews.asOf}
      refreshing={runs.refreshing || reviews.refreshing}
    >
      {runs.error ? (
        <Failed error={runs.error} hint="Needs SELECT on system.lakeflow (docs/prerequisites.md)." />
      ) : runs.loading ? (
        <Loading warming={runs.warming} />
      ) : (
        <div className="grid grid-cols-3 gap-2.5">
          <Stat
            label="Running"
            value={count(running.length)}
            sub={running.map((r) => r.job_name).join(', ') || 'none'}
          />
          <Stat label="Not succeeded (7 days)" value={count(failed.length)} tone={failed.length ? 'warn' : 'good'} />
          <Stat
            label="Reviews pending"
            value={reviews.error ? '—' : reviews.loading ? '…' : count(reviews.created ? reviews.row?.pending : 0)}
            tone={!reviews.error && !reviews.loading && pendingCount > 0 ? 'warn' : undefined}
            sub={
              reviews.error
                ? 'review queue not readable'
                : reviews.loading && reviews.warming
                  ? 'Warming the SQL warehouse…'
                  : reviews.created
                    ? 'integrity-review queue'
                    : 'nothing queued yet, or not shared with you'
            }
          />
        </div>
      )}
    </Panel>
  );
}

function Deploys({ ws }: { ws: ReturnType<typeof useJson<WorkspaceStatusResponse>> }) {
  const params = useCatalogParams();
  const { data, loading, error, asOf, refreshing, warming } = useSwrAnalyticsQuery('latest_deploys', params);
  const rec = ws.data?.record ?? null;
  const hasCiRows = (data?.length ?? 0) > 0;
  const showWorkspaceMode = !hasCiRows && (rec !== null || ws.error !== null || !!ws.data?.recordError);

  if (showWorkspaceMode) {
    const tone: Tone = !rec ? 'bad' : rec.status === 'finished' && rec.adminCodeAt !== null ? 'good' : 'warn';
    const latestApproval = ws.data?.approvals[0] ?? null;
    return (
      <Panel
        title={PAGE_PLAIN_COPY.overview.cards.latestDeploys.title}
        description={PAGE_PLAIN_COPY.overview.cards.latestDeploys.subtitle}
        source="<kit_folder>/.cap-deploy/install.json and cap_obs.change_approvals_v1, read as you"
        className="lg:col-span-2"
        action={
          <Link to="/change-sets" className="text-xs font-medium text-primary underline underline-offset-4">
            Change sets
          </Link>
        }
      >
        <div className="space-y-3 text-sm">
          {ws.error ? (
            <Failed error={ws.error} nextAction={ws.nextAction} />
          ) : ws.data?.recordError ? (
            <Failed error={ws.data.recordError} nextAction={ws.data.recordNextAction} />
          ) : rec ? (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                <Stat label="Status" value={rec.status} tone={tone} />
                <Stat label="Release" value={<span className="font-mono text-base">{sha(rec.release)}</span>} />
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
                  sub={rec.appliedAt ? ago(rec.appliedAt) : undefined}
                />
              </div>
              {rec.adminCodeAt === null && (
                <div className="rounded-md border border-warning/40 bg-warning/15 px-3 py-2 text-xs text-warning-foreground">
                  Command center code deployment is still owed (admin_code_at is null). Open{' '}
                  {rec.appliedChange ? (
                    <Link
                      to={`/change-sets/${encodeURIComponent(rec.appliedChange)}`}
                      className="underline underline-offset-4 font-medium"
                    >
                      {rec.appliedChange}
                    </Link>
                  ) : (
                    'the latest change set'
                  )}{' '}
                  and click Apply with the same plan run.
                </div>
              )}
              {ws.data?.approvalsError ? (
                <Failed error={ws.data.approvalsError} nextAction={ws.data.approvalsNextAction} />
              ) : latestApproval ? (
                <div className="rounded-md border border-border/60 bg-muted/25 px-3 py-2 text-xs text-muted-foreground">
                  Latest approval:{' '}
                  <Link
                    to={`/change-sets/${encodeURIComponent(latestApproval.changeId)}`}
                    className="font-mono font-medium text-foreground underline underline-offset-4"
                  >
                    {latestApproval.changeId}
                  </Link>{' '}
                  by <span className="text-foreground">{latestApproval.approver ?? 'an approver'}</span>
                  {latestApproval.approvedAt ? ` (${ago(latestApproval.approvedAt)})` : ''}, envelope{' '}
                  <span className="font-mono">{sha(latestApproval.envelopeSha)}</span> ({ws.data?.approvals.length ?? 0}{' '}
                  recent)
                </div>
              ) : (
                <div className="text-xs text-muted-foreground">No change approvals recorded yet.</div>
              )}
            </>
          ) : (
            <Loading />
          )}
        </div>
      </Panel>
    );
  }

  return (
    <Panel
      title={PAGE_PLAIN_COPY.overview.cards.latestDeploys.title}
      description={PAGE_PLAIN_COPY.overview.cards.latestDeploys.subtitle}
      source="cap_obs.ci_runs (recorded by cap-deploy and CI workflows)"
      className="lg:col-span-2"
      asOf={asOf}
      refreshing={refreshing}
      flush
    >
      <DataState
        data={data}
        loading={loading || (!hasCiRows && ws.loading)}
        warming={warming}
        error={error}
        empty={PAGE_PLAIN_COPY.overview.cards.latestDeploys.emptyState}
      >
        {(rows) => (
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/35 hover:bg-muted/35">
                <TableHead className="pl-4">Target</TableHead>
                <TableHead>Commit</TableHead>
                <TableHead>Plan</TableHead>
                <TableHead>Recorded</TableHead>
                <TableHead className="pr-4 text-right">Result</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.target}>
                  <TableCell className="pl-4 font-medium">{r.target}</TableCell>
                  <TableCell className="font-mono text-xs">
                    <ExternalLink href={r.url}>{sha(r.commit_sha)}</ExternalLink>
                    {r.ref && r.ref !== 'refs/heads/main' && (
                      <span className="ml-1.5 font-sans text-muted-foreground">
                        ({r.ref.replace(/^refs\/heads\//, '')})
                      </span>
                    )}
                  </TableCell>
                  <TableCell className="font-mono text-xs tabular-nums text-muted-foreground">
                    {planCounts(r.plan_add, r.plan_change, r.plan_delete)}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground" title={utc(r.recorded_at)}>
                    {ago(r.recorded_at)}
                  </TableCell>
                  <TableCell className="pr-4 text-right">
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

function Config() {
  const { data, loading, error } = useJson<ConfigView | null>('/api/cc/config');
  return (
    <Panel
      title={PAGE_PLAIN_COPY.overview.cards.publishedConfig.title}
      description={PAGE_PLAIN_COPY.overview.cards.publishedConfig.subtitle}
      source="coding-agent config API, as you"
      action={data ? <Badge variant="secondary">{data.agents.length} harnesses</Badge> : undefined}
    >
      {error ? (
        <Failed error={error} />
      ) : loading ? (
        <Loading />
      ) : !data ? (
        <Nothing title={PAGE_PLAIN_COPY.overview.cards.publishedConfig.emptyState} />
      ) : (
        <div className="space-y-3 text-sm">
          <div className="text-xs text-muted-foreground">
            Last published <span className="font-medium text-foreground">{ago(data.updateTime)}</span> (
            {utc(data.updateTime)})
          </div>
          <div className="space-y-2">
            {data.agents.map((a) => (
              <div
                key={a.agent}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/30 px-3 py-2"
              >
                <span className="font-medium capitalize text-foreground">{agentLabel(a.agent)}</span>
                <div className="flex flex-wrap gap-1">
                  {a.models.length > 0 ? (
                    a.models.map((m) => (
                      <Badge key={m} variant="outline" className="font-mono text-[11px]">
                        {shortModel(m)}
                      </Badge>
                    ))
                  ) : (
                    <Badge variant="outline" className="text-[11px]">
                      {a.source}
                    </Badge>
                  )}
                </div>
              </div>
            ))}
          </div>
          {PAGE_PLAIN_COPY.overview.cards.publishedConfig.note && (
            <div className="text-xs text-muted-foreground">{PAGE_PLAIN_COPY.overview.cards.publishedConfig.note}</div>
          )}
        </div>
      )}
    </Panel>
  );
}

function Links() {
  const kit = useKit();
  const { data, loading, error } = useJson<BundleRow[]>('/api/cc/bundles');
  const id = (key: string) => data?.map((b) => b.ids[key]).find(Boolean);
  const links: { label: string; sub: string; icon: ReactNode; href: string | undefined }[] = [
    {
      label: 'Gateway dashboard (T0)',
      sub: 'Usage, 429s and latency',
      icon: <BarChart3 className="size-4" />,
      href: id('dashboards.t0') && workspaceLink(kit, `/dashboardsv3/${id('dashboards.t0')}/published`),
    },
    {
      label: 'Eval dashboard',
      sub: 'pass@1 and trends',
      icon: <FlaskConical className="size-4" />,
      href: id('dashboards.evals') && workspaceLink(kit, `/dashboardsv3/${id('dashboards.evals')}/published`),
    },
    {
      label: 'Gateway Genie space',
      sub: 'Ask usage questions',
      icon: <Sparkles className="size-4" />,
      href: id('genie_spaces.gateway_debug') && workspaceLink(kit, `/genie/rooms/${id('genie_spaces.gateway_debug')}`),
    },
    {
      label: 'Eval experiment (review queues)',
      sub: 'Runs and integrity reviews',
      icon: <ClipboardList className="size-4" />,
      href: id('experiments.cap_evals') && workspaceLink(kit, `/ml/experiments/${id('experiments.cap_evals')}`),
    },
  ];
  return (
    <Panel
      title={PAGE_PLAIN_COPY.overview.cards.openInDatabricks.title}
      description={PAGE_PLAIN_COPY.overview.cards.openInDatabricks.subtitle}
      source="bundle deployment state in the kit folder"
    >
      {error ? (
        <Failed error={error} />
      ) : loading ? (
        <Loading />
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {links.map((item) =>
            item.href ? (
              <a
                key={item.label}
                href={item.href}
                target="_blank"
                rel="noopener noreferrer"
                className="group flex items-center justify-between gap-2.5 rounded-lg border border-border/70 bg-muted/30 px-3 py-2.5 transition-colors hover:border-primary/40 hover:bg-muted/60"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-md bg-primary/10 text-primary">
                    {item.icon}
                  </span>
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium text-foreground">{item.label}</div>
                    <div className="truncate text-xs text-muted-foreground">{item.sub}</div>
                  </div>
                </div>
                <ArrowUpRight className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5 group-hover:text-primary" />
              </a>
            ) : (
              <div
                key={item.label}
                className="flex items-center justify-between gap-2.5 rounded-lg border border-dashed border-border/70 bg-muted/15 px-3 py-2.5 text-muted-foreground"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="inline-flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                    {item.icon}
                  </span>
                  <div className="min-w-0">
                    <div className="truncate text-sm font-medium">{item.label}</div>
                    <div className="truncate text-xs">not deployed</div>
                  </div>
                </div>
              </div>
            )
          )}
        </div>
      )}
    </Panel>
  );
}

export function OverviewPage() {
  const [quickEdit, setQuickEdit] = useState<QuickEditInitialState | null>(null);
  const { catalog, probeAppId } = useKit();
  const probeParams = useMemo(
    () => ({ catalog: sql.string(catalog), probe: sql.string(probeAppId) }),
    [catalog, probeAppId]
  );
  const probeQuery = useSwrAnalyticsQuery('probe_freshness', probeParams);
  const ws = useJson<WorkspaceStatusResponse>('/api/cc/workspace-status');
  const hideProbes =
    Boolean(ws.data?.record) &&
    !probeQuery.loading &&
    !probeQuery.error &&
    (probeQuery.data?.[0]?.probe_requests ?? 0) === 0;
  return (
    <div className="space-y-5">
      <div data-tour="overview">
        <PageHeader title="Usage" />
      </div>
      <UsageWorkbench />
      <details data-testid="usage-ops-health" className="rounded-xl border border-border bg-card shadow-xs">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-xs font-medium text-foreground hover:bg-muted/30 [&::-webkit-details-marker]:hidden">
          <span>Workspace health &amp; operations (canary, gateway, secrets, deploys, and adoption summary)</span>
          <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </summary>
        <div className="space-y-5 border-t border-rule p-4">
          <GettingStartedCard />
          <div className={`grid grid-cols-1 md:grid-cols-2 ${hideProbes ? 'xl:grid-cols-3' : 'xl:grid-cols-4'} gap-4`}>
            <Canary />
            <Gateway onQuickKillRestore={() => setQuickEdit({ kind: 'kill_model_service' })} />
            {!hideProbes && <Probes query={probeQuery} />}
            <Secrets />
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <EvalsNow />
            <Deploys ws={ws} />
          </div>
          <UsageAdoptionBreakdown />
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Config />
            <Links />
          </div>
        </div>
      </details>
      <QuickEditDraftDialog
        open={quickEdit !== null}
        onOpenChange={(open) => {
          if (!open) setQuickEdit(null);
        }}
        initial={quickEdit}
      />
    </div>
  );
}
