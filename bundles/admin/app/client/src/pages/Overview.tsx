import { useMemo } from 'react';
import { useAnalyticsQuery } from '@databricks/appkit-ui/react';
import { sql } from '@databricks/appkit-ui/js';
import { DataState, ExternalLink, Failed, Loading, Panel, Stat, StatusBadge } from '@/components/ui';
import { NO_PARAMS, useCatalogParams, useJson, useKit, useReviewQueue, workspaceLink } from '@/lib/kit';
import type { BundleRow, ConfigView } from '@/lib/types';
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
  const { data, loading, error } = useAnalyticsQuery('canary_latest', params);
  return (
    <Panel
      title="Nightly canary"
      description={`The latest as-shipped gate verdict per harness. ${VERDICT_LEGEND}`}
      source="cap_evals.harbor_gate_results (periodic runs)"
    >
      <DataState data={data} loading={loading} error={error} empty="No nightly run gated in the last 7 days.">
        {(rows) => (
          <div className="space-y-3">
            {rows.map((r) => {
              const v = gateVerdict(r);
              const reasonTip = [v.tooltip, ...reasonLines(r.reasons)].join('\n');
              const missable = missableDrop(v.rung, r.mde);
              const primaryReason = v.tone === 'bad' ? firstReason(r.reasons) : null;
              return (
                <div key={r.harness} className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-medium">{r.harness}</div>
                    <div className="text-xs text-muted-foreground truncate">
                      {shortModel(r.model)} · pass@1 {pct(r.pass_at_1)} · {count(r.valid_trials)} valid ·{' '}
                      {count(r.excluded_trials)} excluded · {ago(r.gated_at)}
                    </div>
                    {missable && <div className="text-xs text-muted-foreground">{missable}</div>}
                    {v.costsMore && (
                      <div className="text-xs text-muted-foreground truncate" title={v.costsMore}>
                        {v.costsMore}
                      </div>
                    )}
                    {primaryReason && (
                      <div className="text-xs text-muted-foreground truncate" title={reasonTip}>
                        {primaryReason}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1" title={reasonTip}>
                    <StatusBadge tone={v.tone}>{v.label}</StatusBadge>
                    {v.costsMore && (
                      <span title={v.costsMore}>
                        <StatusBadge tone="warn">Costs more</StatusBadge>
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </DataState>
    </Panel>
  );
}

function Gateway() {
  const params = useCatalogParams();
  const { data, loading, error } = useAnalyticsQuery('gateway_24h', params);
  const r = data?.[0];
  const judged = r ? Number(r.requests) - Number(r.denied) - Number(r.throttled) : 0;
  const rate = r && judged > 0 ? Number(r.succeeded) / judged : null;
  const tone: Tone = rate === null ? 'neutral' : rate >= 0.99 ? 'good' : rate >= 0.95 ? 'warn' : 'bad';
  return (
    <Panel
      title="Gateway, last 24 hours"
      description="Success rate: 2xx out of all requests except 403 and 429"
      source="cap_obs.gateway_requests (about 25 minutes behind)"
    >
      {error ? (
        <Failed error={error} />
      ) : loading || !r ? (
        <Loading />
      ) : (
        <div className="grid grid-cols-2 gap-4">
          <Stat label="Success" value={rate === null ? 'no traffic' : ratio(r.succeeded, judged)} tone={tone} />
          <Stat label="Requests" value={count(r.requests)} sub={`last ${ago(r.last_request_at)}`} />
          <Stat label="Throttled (429)" value={count(r.throttled)} />
          <Stat label="Server errors (5xx)" value={count(r.server_errors)} />
        </div>
      )}
    </Panel>
  );
}

function Probes() {
  const { catalog, probeAppId } = useKit();
  const params = useMemo(
    () => ({ catalog: sql.string(catalog), probe: sql.string(probeAppId) }),
    [catalog, probeAppId]
  );
  const { data, loading, error } = useAnalyticsQuery('probe_freshness', params);
  const r = data?.[0];
  const s = r && probeStatus(r.probe_requests, r.last_probe_ok);
  return (
    <Panel
      title="Scheduled probes"
      description="The CI probes run every 30 minutes as cap-probe; a silent gap means CI or its runner is down"
      source="cap_obs.gateway_requests over the last 30 days: cap-probe's requests and its last 2xx (grey only with none in 30 days)"
    >
      {error ? (
        <Failed error={error} />
      ) : loading || !r || !s ? (
        <Loading />
      ) : (
        <div className="grid grid-cols-2 gap-4">
          <Stat
            label="Last successful probe"
            value={s.value}
            tone={s.tone}
            sub={r.last_probe_ok ? utc(r.last_probe_ok) : s.sub}
          />
          <Stat label="Newest usage row" value={ago(r.last_usage_row)} sub="the feed itself lags about 25 minutes" />
        </div>
      )}
    </Panel>
  );
}

function Secrets() {
  const params = useCatalogParams();
  const { data, loading, error } = useAnalyticsQuery('secret_expiry', params);
  return (
    <Panel
      title="Service-principal secrets"
      description="Each kit SP's newest recorded secret; rotate before it expires"
      source="cap_obs.secret_expiry (recorded by the admin at mint time)"
    >
      <DataState
        data={data?.filter((r) => String(r.newest) === 'true')}
        loading={loading}
        error={error}
        empty="No secret recorded yet (quickstart section 9)."
      >
        {(rows) => (
          <div className="space-y-2">
            {rows.map((r) => (
              <div key={r.secret_id} className="flex items-center justify-between gap-2">
                <span className="font-medium">{r.principal_name}</span>
                <StatusBadge tone={expiryTone(r.days_left)}>
                  {Number(r.days_left) < 0 ? 'expired' : `${count(r.days_left)} days`} ·{' '}
                  {utc(r.expire_time).slice(0, 10)}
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
  const runs = useAnalyticsQuery('eval_runs', NO_PARAMS);
  const reviews = useReviewQueue();
  const running = runs.data?.filter((r) => !r.result_state) ?? [];
  const failed = runs.data?.filter((r) => r.result_state && r.result_state !== 'SUCCEEDED') ?? [];
  return (
    <Panel
      title="Evals right now"
      description="Kit Job runs over the last 7 days, and integrity reviews waiting for a person"
      source="system.lakeflow.job_run_timeline (minutes behind), cap_evals.integrity_review"
    >
      {runs.error ? (
        <Failed error={runs.error} hint="Needs SELECT on system.lakeflow (docs/prerequisites.md)." />
      ) : runs.loading ? (
        <Loading />
      ) : (
        <div className="grid grid-cols-3 gap-4">
          <Stat
            label="Running"
            value={count(running.length)}
            sub={running.map((r) => r.job_name).join(', ') || 'none'}
          />
          <Stat label="Not succeeded (7 days)" value={count(failed.length)} tone={failed.length ? 'warn' : 'good'} />
          <Stat
            label="Reviews pending"
            value={reviews.error ? '—' : reviews.loading ? '…' : count(reviews.created ? reviews.row?.pending : 0)}
            sub={
              reviews.error
                ? 'review queue not readable'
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

function Deploys() {
  const params = useCatalogParams();
  const { data, loading, error } = useAnalyticsQuery('latest_deploys', params);
  return (
    <Panel
      title="Latest deploys"
      description="The last deploy per target, from a merge to main or a manual run: what its plan applied"
      source="cap_obs.ci_runs (written by the bundles and terraform-workspace workflows)"
      className="lg:col-span-2"
    >
      <DataState data={data} loading={loading} error={error} empty="No deploy recorded yet.">
        {(rows) => (
          <div className="space-y-2">
            {rows.map((r) => (
              <div key={r.target} className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <span className="font-medium">{r.target}</span>{' '}
                  <span className="text-xs text-muted-foreground">
                    <ExternalLink href={r.url}>{sha(r.commit_sha)}</ExternalLink>
                    {r.ref && r.ref !== 'refs/heads/main' && ` (${r.ref.replace(/^refs\/heads\//, '')})`} ·{' '}
                    {ago(r.recorded_at)} · {planCounts(r.plan_add, r.plan_change, r.plan_delete)}
                  </span>
                </div>
                <StatusBadge tone={conclusionTone(r.conclusion)}>{r.conclusion}</StatusBadge>
              </div>
            ))}
          </div>
        )}
      </DataState>
    </Panel>
  );
}

function Config() {
  const { data, loading, error } = useJson<ConfigView | null>('/api/cc/config');
  return (
    <Panel
      title="Published coding-agent config"
      description="What ug configure hands developers"
      source="coding-agent config API, as you"
    >
      {error ? (
        <Failed error={error} />
      ) : loading ? (
        <Loading />
      ) : !data ? (
        <Failed error="No coding-agent config is published in this workspace." />
      ) : (
        <div className="space-y-2 text-sm">
          <div>
            Last published <span className="font-medium">{ago(data.updateTime)}</span>{' '}
            <span className="text-muted-foreground">({utc(data.updateTime)})</span>
          </div>
          {data.agents.map((a) => (
            <div key={a.agent} className="text-muted-foreground">
              <span className="text-foreground font-medium">{agentLabel(a.agent)}</span>:{' '}
              {a.models.map(shortModel).join(', ') || a.source}
            </div>
          ))}
          <div className="text-xs text-muted-foreground">
            A change reaches a machine at its next ug configure, not at launch (gap 65).
          </div>
        </div>
      )}
    </Panel>
  );
}

function Links() {
  const kit = useKit();
  const { data, loading, error } = useJson<BundleRow[]>('/api/cc/bundles');
  const id = (key: string) => data?.map((b) => b.ids[key]).find(Boolean);
  const links: [string, string | undefined][] = [
    [
      'Gateway dashboard (T0)',
      id('dashboards.t0') && workspaceLink(kit, `/dashboardsv3/${id('dashboards.t0')}/published`),
    ],
    [
      'Eval dashboard',
      id('dashboards.evals') && workspaceLink(kit, `/dashboardsv3/${id('dashboards.evals')}/published`),
    ],
    [
      'Gateway Genie space',
      id('genie_spaces.gateway_debug') && workspaceLink(kit, `/genie/rooms/${id('genie_spaces.gateway_debug')}`),
    ],
    [
      'Eval experiment (review queues)',
      id('experiments.cap_evals') && workspaceLink(kit, `/ml/experiments/${id('experiments.cap_evals')}`),
    ],
  ];
  return (
    <Panel
      title="Open in Databricks"
      description="The dashboards and review queues stay where they live"
      source="bundle deployment state in the kit folder"
    >
      {error ? (
        <Failed error={error} />
      ) : loading ? (
        <Loading />
      ) : (
        <ul className="space-y-1 text-sm">
          {links.map(([label, href]) => (
            <li key={label}>
              {href ? (
                <ExternalLink href={href}>{label}</ExternalLink>
              ) : (
                <span className="text-muted-foreground">{label}: not deployed</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

export function OverviewPage() {
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        <Canary />
        <Gateway />
        <Probes />
        <Secrets />
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <EvalsNow />
        <Deploys />
      </div>
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Config />
        <Links />
      </div>
    </div>
  );
}
