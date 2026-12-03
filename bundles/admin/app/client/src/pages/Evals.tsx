import { Fragment, useMemo, useState } from 'react';
import { Link } from 'react-router';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@databricks/appkit-ui/react';
import { Award, ClipboardCheck, FileCheck2, HelpCircle, Rocket, ShieldCheck, X } from 'lucide-react';
import { DraftRunWatch } from '@/components/DraftRunWatch';
import { MeasurementGroupCard } from '@/components/MeasurementGroupCard';
import { ValueSuiteBuilderPanel } from '@/components/ValueSuiteBuilderPanel';
import {
  DataState,
  ExternalLink,
  Failed,
  Loading,
  PageHeader,
  Panel,
  Stat,
  StatusBadge,
  SwrBadge,
} from '@/components/ui';
import type { DraftStartResponse } from '../../../shared/draft-types';
import { extractMeasurementGroups } from '../../../shared/measurement-group';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';
import { NO_PARAMS, useCatalogParams, useKit, workspaceLink } from '@/lib/kit';
import { useSwrAnalyticsQuery, useSwrReviewQueue } from '@/lib/swr-query';
import { cn } from '@/lib/utils';
import { formatSignedPtsOneDecimal, formatVerdictBasisDetail, hasMixedBasis } from '@/lib/value-headline';
import {
  ago,
  conclusionTone,
  costPerPass,
  count,
  durationSec,
  escapeInvisibleChars,
  firstReason,
  gateVerdict,
  groupGateRows,
  missableDrop,
  pct,
  reasonLines,
  runTiming,
  sanitizeClusterParam,
  shortModel,
  signed,
  utc,
  VERDICT_LEGEND,
} from '@/lib/format';

function JobRuns() {
  const kit = useKit();
  const { data, loading, error, asOf, refreshing, warming } = useSwrAnalyticsQuery('eval_runs', NO_PARAMS);
  return (
    <Panel
      title="Kit Job runs, last 7 days"
      description="Eval Jobs, the canary (CRON), the online review and the trial recorder. No result yet means still running."
      source="system.lakeflow.job_run_timeline and system.lakeflow.jobs (minutes behind the Jobs API)"
      asOf={asOf}
      refreshing={refreshing}
      flush
    >
      <DataState
        data={data}
        loading={loading}
        warming={warming}
        error={error}
        empty={PAGE_PLAIN_COPY.evals.jobsEmptyState}
        hint="Reading Job runs needs SELECT on system.lakeflow (docs/prerequisites.md)."
      >
        {(rows) => (
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/35 hover:bg-muted/35">
                <TableHead className="pl-4">Job</TableHead>
                <TableHead>Run</TableHead>
                <TableHead>Trigger</TableHead>
                <TableHead>Started</TableHead>
                <TableHead>Duration</TableHead>
                <TableHead className="pr-4">Result</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => {
                const t = runTiming(r);
                return (
                  <TableRow key={r.run_id}>
                    <TableCell className="pl-4 font-medium">
                      <ExternalLink href={workspaceLink(kit, `/jobs/${r.job_id}`)}>{r.job_name}</ExternalLink>
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      <ExternalLink href={workspaceLink(kit, `/jobs/${r.job_id}/runs/${r.run_id}`)}>
                        {r.run_id}
                      </ExternalLink>
                    </TableCell>
                    <TableCell className="text-muted-foreground">{r.trigger_type}</TableCell>
                    <TableCell className="text-muted-foreground" title={utc(r.started_at)}>
                      {ago(r.started_at)}
                    </TableCell>
                    <TableCell
                      className="tabular-nums"
                      title={t.note ? `last activity ${utc(r.last_seen_at)}` : undefined}
                    >
                      {t.duration}
                    </TableCell>
                    <TableCell className="pr-4">
                      <StatusBadge tone={r.result_state ? conclusionTone(r.result_state) : 'neutral'}>
                        {t.state}
                      </StatusBadge>
                      {t.note && <div className="text-xs text-muted-foreground mt-0.5">{t.note}</div>}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
      </DataState>
    </Panel>
  );
}

function Integrity() {
  const params = useCatalogParams();
  const scans = useSwrAnalyticsQuery('integrity_summary', params);
  const reviews = useSwrReviewQueue();
  const quality = useSwrAnalyticsQuery('quality_summary', params);
  const s = scans.data?.[0];
  const q = quality.data?.[0];
  const rv = reviews.row;
  return (
    <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
      <Panel
        title="Integrity, last 7 days"
        description="A hack counts as a failed trial in the gate. Suspicious trials that passed go to review, unless network is their only finding."
        source="cap_evals.harbor_integrity (latest scan per trial), for trials that started in the last 7 days"
        icon={<ShieldCheck />}
        iconTone={s ? (Number(s.hack) > 0 ? 'bad' : Number(s.suspicious) > 0 ? 'warn' : 'good') : 'neutral'}
        asOf={scans.asOf}
        refreshing={scans.refreshing}
      >
        {scans.error ? (
          <Failed error={scans.error} />
        ) : scans.loading || !s ? (
          <Loading warming={scans.warming} />
        ) : (
          <div className="grid grid-cols-2 gap-2.5">
            <Stat label="Trials scanned" value={count(s.trials_scanned)} />
            <Stat label="Hack" value={count(s.hack)} tone={Number(s.hack) > 0 ? 'bad' : 'good'} />
            <Stat label="Suspicious" value={count(s.suspicious)} tone={Number(s.suspicious) > 0 ? 'warn' : 'good'} />
            <Stat label="No trajectory" value={count(s.no_trajectory)} />
          </div>
        )}
      </Panel>
      <Panel
        title="Integrity review queue"
        description="Suspicious trials a person marks hack, not hack or unsure. Only the integrity reviewers can read the queue."
        source="cap_evals.integrity_review (the queue's MLflow dataset)"
        icon={<ClipboardCheck />}
        iconTone={rv ? (Number(rv.pending) > 0 ? 'warn' : 'good') : 'neutral'}
        asOf={reviews.asOf}
        refreshing={reviews.refreshing}
      >
        {reviews.error ? (
          <Failed error={reviews.error} />
        ) : reviews.loading ? (
          <Loading warming={reviews.warming} />
        ) : !reviews.created || !rv ? (
          <div className="grid grid-cols-2 gap-2.5">
            <Stat label="Pending" value={count(0)} />
            <Stat label="All items" value={count(0)} sub="nothing queued yet, or not shared with you" />
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2.5">
            <Stat label="Pending" value={count(rv.pending)} tone={Number(rv.pending) > 0 ? 'warn' : 'good'} />
            <Stat label="All items" value={count(rv.items)} sub={`newest ${ago(rv.last_added)}`} />
          </div>
        )}
      </Panel>
      <Panel
        title="Change quality, last 7 days"
        description="From-pr trials only; report only, never gates"
        source="cap_evals.harbor_quality (latest row per trial)"
        icon={<FileCheck2 />}
        iconTone={
          q ? (Number(q.security_new_high) > 0 ? 'bad' : Number(q.secrets_new) > 0 ? 'warn' : 'good') : 'neutral'
        }
        asOf={quality.asOf}
        refreshing={quality.refreshing}
      >
        {quality.error ? (
          <Failed error={quality.error} />
        ) : quality.loading || !q ? (
          <Loading warming={quality.warming} />
        ) : (
          <div className="grid grid-cols-2 gap-2.5">
            <Stat label="Trials scored" value={count(q.trials)} />
            <Stat
              label="New high-severity findings"
              value={count(q.security_new_high)}
              tone={Number(q.security_new_high) > 0 ? 'bad' : 'good'}
            />
            <Stat label="New secrets" value={count(q.secrets_new)} tone={Number(q.secrets_new) > 0 ? 'warn' : 'good'} />
            <Stat label="Trials touching extra files" value={count(q.trials_with_extra_files)} />
          </div>
        )}
      </Panel>
    </div>
  );
}

const borderByTone = {
  good: 'border-l-success',
  warn: 'border-l-warning',
  bad: 'border-l-destructive',
  neutral: 'border-l-border',
};

const PROMOTABLE_RUN_RE = /^job-[A-Za-z0-9._-]{1,64}$/;
const PROMOTABLE_RUNGS = new Set([
  'safe',
  'better',
  'improvement',
  'no_breakage',
  'no_baseline',
  'no_detectable_change',
]);

function isPromotableRun(runId: string | null | undefined, rung: string): boolean {
  return (
    typeof runId === 'string' && PROMOTABLE_RUN_RE.test(runId) && !runId.includes('..') && PROMOTABLE_RUNGS.has(rung)
  );
}

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function defaultPromoteChangeId(runId: string): string {
  const cleaned = runId.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/\.\.+/g, '-');
  return `promote-${cleaned}`.slice(0, 64);
}

interface PromoteTarget {
  runId: string;
  harness: string;
  model: string;
  suite: string;
  passAt1: string;
  verdictLabel: string;
}

export function EvalsPage() {
  const params = useCatalogParams();
  const gate = useSwrAnalyticsQuery('gate_results', params);
  // Best-effort OBO read of PARTIAL_GROUP_LAUNCH audit rows: fails soft when viewer lacks SELECT on cap_obs.app_actions_v1.
  const partialLaunches = useSwrAnalyticsQuery('partial_group_launches', params);
  const latency = useSwrAnalyticsQuery('eval_arm_latency', params);
  const runMetrics = useSwrAnalyticsQuery('eval_run_metrics', params);
  const clusters = useSwrAnalyticsQuery('session_failure_clusters', params);
  const latencyByRun = useMemo(() => {
    const map = new Map<string, { p50_sec: number | null; p95_sec: number | null; trial_count: number }>();
    for (const row of latency.data ?? []) {
      map.set(row.run_id, row);
    }
    return map;
  }, [latency.data]);
  const metricsByRun = useMemo(() => {
    const map = new Map<string, Array<{ metric_name: string; avg_score: number; trial_count: number }>>();
    for (const row of runMetrics.data ?? []) {
      const list = map.get(row.run_id) ?? [];
      list.push(row);
      map.set(row.run_id, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.metric_name.localeCompare(b.metric_name));
    }
    return map;
  }, [runMetrics.data]);
  const latest = gate.data?.[0];
  const latestVerdict = latest ? gateVerdict(latest) : null;
  const latestReasons = latest ? reasonLines(latest.reasons) : [];
  const latestMissable = latest && latestVerdict ? missableDrop(latestVerdict.rung, latest.mde) : null;
  const partialLaunchByGroup = useMemo(() => {
    const map = new Map<string, string>();
    if (partialLaunches.error || !partialLaunches.data) return map;
    for (const row of partialLaunches.data) {
      if (row.measurement_group && row.partial_launch_summary) {
        map.set(row.measurement_group, row.partial_launch_summary);
      }
    }
    return map;
  }, [partialLaunches.data, partialLaunches.error]);
  const measurementGroups = useMemo(
    () => extractMeasurementGroups(gate.data ?? [], partialLaunchByGroup),
    [gate.data, partialLaunchByGroup]
  );

  const [promoteTarget, setPromoteTarget] = useState<PromoteTarget | null>(null);
  const [promoteChangeId, setPromoteChangeId] = useState('');
  const [promoteAcceptedOn, setPromoteAcceptedOn] = useState(() => todayUtc());
  const [promoteReason, setPromoteReason] = useState('');
  const [promoteNote, setPromoteNote] = useState('');
  const [promoteBusy, setPromoteBusy] = useState(false);
  const [promoteError, setPromoteError] = useState<{ message: string; nextAction: string | null } | null>(null);
  const [promoteRun, setPromoteRun] = useState<DraftStartResponse | null>(null);

  const openPromoteDrawer = (r: NonNullable<typeof gate.data>[number], verdictLabel: string) => {
    const suiteLabel = (r.suite ?? '').replace(/^suites\//, '') || 'default';
    setPromoteTarget({
      runId: r.run_id,
      harness: r.harness ?? '—',
      model: shortModel(r.model),
      suite: suiteLabel,
      passAt1: pct(r.pass_at_1),
      verdictLabel,
    });
    setPromoteChangeId(defaultPromoteChangeId(r.run_id));
    setPromoteAcceptedOn(todayUtc());
    setPromoteReason('');
    setPromoteNote('');
    setPromoteError(null);
    setPromoteRun(null);
  };

  const closePromoteDrawer = () => {
    setPromoteTarget(null);
    setPromoteError(null);
    setPromoteRun(null);
  };

  const startPromoteBaseline = async () => {
    if (!promoteTarget) return;
    setPromoteBusy(true);
    setPromoteError(null);
    setPromoteRun(null);
    try {
      const r = await fetch('/api/cc/draft/promote-baseline', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CC-Action': 'draft-promote' },
        body: JSON.stringify({
          changeId: promoteChangeId.trim(),
          runId: promoteTarget.runId,
          acceptedOn: promoteAcceptedOn.trim(),
          reason: promoteReason.trim(),
          note: promoteNote.trim(),
        }),
      });
      const raw: unknown = await r.json().catch(() => null);
      const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
      if (!r.ok || !body || typeof body.run !== 'number') {
        const message = typeof body?.error === 'string' && body.error ? body.error : `HTTP ${r.status}`;
        const nextAction = typeof body?.nextAction === 'string' && body.nextAction ? body.nextAction : null;
        setPromoteError({ message, nextAction });
        return;
      }
      setPromoteRun({
        run: body.run,
        url: typeof body.url === 'string' ? body.url : null,
        changeId: typeof body.changeId === 'string' ? body.changeId : promoteChangeId.trim(),
      });
    } catch (e) {
      setPromoteError({
        message: e instanceof Error ? e.message : String(e),
        nextAction: 'Verify network connectivity and retry drafting the baseline promotion.',
      });
    } finally {
      setPromoteBusy(false);
    }
  };

  const renderRow = (
    r: NonNullable<typeof gate.data>[number],
    armMeta?: { arm: string; isCurrent: boolean; comparisonId: string; currentRunId?: string }
  ) => {
    const v = gateVerdict(r);
    const reasonTip = [v.tooltip, ...reasonLines(r.reasons)].join('\n');
    const missable = missableDrop(v.rung, r.mde);
    const primaryReason = v.tone === 'bad' ? firstReason(r.reasons) : null;
    const isGrouped = Boolean(armMeta);
    const suiteLabel = (r.suite ?? '').replace(/^suites\//, '') || '—';
    const promotable = isPromotableRun(r.run_id, v.rung);
    const runLatency = latencyByRun.get(r.run_id);
    const latencyLabel = runLatency ? `${durationSec(runLatency.p50_sec)} / ${durationSec(runLatency.p95_sec)}` : '—';
    const costLabel = costPerPass(r.est_list_cost_per_success);
    const rowMetrics = metricsByRun.get(r.run_id) ?? [];
    const currentMetricsByName = new Map(
      (armMeta?.currentRunId ? (metricsByRun.get(armMeta.currentRunId) ?? []) : []).map((m) => [m.metric_name, m])
    );
    const isTrustedVerdict = v.rung === 'better' || v.rung === 'safe';
    return (
      <TableRow key={r.run_id} className={isGrouped ? 'bg-muted/25' : undefined}>
        <TableCell title={utc(r.gated_at)} className={cn(isGrouped ? 'border-l-2 border-l-primary pl-6' : 'pl-4')}>
          <div className="flex items-center gap-1.5">
            {armMeta && (
              <Badge variant={armMeta.isCurrent ? 'secondary' : 'outline'} className="whitespace-nowrap">
                {armMeta.arm}
              </Badge>
            )}
            <span className="font-mono text-xs font-medium">{r.run_id}</span>
          </div>
          <div className="text-xs text-muted-foreground">{ago(r.gated_at)}</div>
        </TableCell>
        <TableCell>
          <span>{r.harness}</span> · <span className="font-mono text-xs">{shortModel(r.model)}</span>
        </TableCell>
        <TableCell className="max-w-64 truncate" title={`${r.suite ?? ''} ${r.variant ?? ''}`.trim()}>
          <span className="font-mono text-xs">{suiteLabel}</span>
          {r.variant && <div className="text-xs text-muted-foreground truncate">{r.variant}</div>}
        </TableCell>
        <TableCell className="text-muted-foreground">{r.trigger === 'periodic' ? 'canary' : r.trigger}</TableCell>
        <TableCell className="text-right font-medium tabular-nums">
          {hasMixedBasis(r.pass_at_1, r.baseline_pass_at_1, r.delta) ? (
            <>
              <div>—</div>
              <div className="text-[11px] font-normal text-muted-foreground">different basis</div>
            </>
          ) : (
            <div>{pct(r.pass_at_1)}</div>
          )}
          {rowMetrics.length > 0 && (
            <div className="mt-1 space-y-0.5 text-[11px] font-normal text-muted-foreground">
              {rowMetrics.map((m) => (
                <div key={m.metric_name} className="whitespace-nowrap">
                  <span className="font-mono">metric.{m.metric_name}</span>: {pct(m.avg_score)} (n={m.trial_count})
                </div>
              ))}
            </div>
          )}
        </TableCell>
        <TableCell className="text-right tabular-nums">
          {r.delta !== null && hasMixedBasis(r.pass_at_1, r.baseline_pass_at_1, r.delta) ? (
            <>
              <div>{formatSignedPtsOneDecimal(r.delta)}</div>
              <div className="text-xs text-muted-foreground">
                {[
                  armMeta && !armMeta.isCurrent ? 'vs current · per-task mean' : 'per-task mean',
                  formatVerdictBasisDetail({ mde: r.mde }),
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            </>
          ) : (
            <>
              <div>{signed(r.delta)}</div>
              {armMeta && !armMeta.isCurrent && <div className="text-xs text-muted-foreground">vs current</div>}
            </>
          )}
          {armMeta && !armMeta.isCurrent && rowMetrics.length > 0 && (
            <div className="mt-1 space-y-0.5 text-[11px] text-muted-foreground">
              {rowMetrics.map((m) => {
                const cur = currentMetricsByName.get(m.metric_name);
                if (!cur) return null;
                const diff = m.avg_score - cur.avg_score;
                const label =
                  isTrustedVerdict && diff > 0
                    ? `${signed(diff)} improved (n=${m.trial_count})`
                    : `${signed(diff)} measured on ${m.trial_count} trials`;
                return (
                  <div key={m.metric_name} className="whitespace-nowrap">
                    <span className="font-mono">{m.metric_name}</span>: {label}
                  </div>
                );
              })}
            </div>
          )}
        </TableCell>
        <TableCell className="text-right tabular-nums">
          {count(r.valid_trials)} · {count(r.excluded_trials)}
        </TableCell>
        <TableCell
          className="text-right tabular-nums text-xs whitespace-nowrap"
          title={runLatency ? `${count(runLatency.trial_count)} trials` : 'No trial timing rows'}
        >
          {latencyLabel}
        </TableCell>
        <TableCell className="text-right tabular-nums text-xs whitespace-nowrap">{costLabel}</TableCell>
        <TableCell className="max-w-72 whitespace-normal" title={reasonTip}>
          <div className="flex flex-wrap items-center gap-1">
            <StatusBadge tone={v.tone}>{v.label}</StatusBadge>
            {v.costsMore && (
              <span title={v.costsMore}>
                <StatusBadge tone="warn">Costs more</StatusBadge>
              </span>
            )}
          </div>
          {missable && <div className="text-xs text-muted-foreground mt-0.5">{missable}</div>}
          {v.costsMore && (
            <div className="text-xs text-muted-foreground truncate mt-0.5" title={v.costsMore}>
              {v.costsMore}
            </div>
          )}
          {primaryReason && <div className="text-xs text-muted-foreground truncate mt-0.5">{primaryReason}</div>}
        </TableCell>
        <TableCell className="pr-4 text-right whitespace-nowrap">
          {promotable ? (
            <Button
              size="sm"
              variant={promoteTarget?.runId === r.run_id ? 'default' : 'outline'}
              onClick={() => openPromoteDrawer(r, v.label)}
            >
              <Award className="size-3.5 mr-1" />
              Promote to Baseline
            </Button>
          ) : (
            <span className="text-xs text-muted-foreground">—</span>
          )}
        </TableCell>
      </TableRow>
    );
  };

  return (
    <div className="space-y-5">
      <div data-tour="evals">
        <PageHeader
          title={PAGE_PLAIN_COPY.evals.title}
          description={PAGE_PLAIN_COPY.evals.subtitle}
          actions={
            <Tooltip>
              <TooltipTrigger asChild>
                <Badge variant="outline" className="cursor-help gap-1.5 py-1 px-2.5 text-xs">
                  <HelpCircle className="size-3.5" />
                  Verdict legend
                </Badge>
              </TooltipTrigger>
              <TooltipContent side="bottom" align="end" className="max-w-sm text-xs">
                {VERDICT_LEGEND}
              </TooltipContent>
            </Tooltip>
          }
        />
      </div>

      <Integrity />

      <ValueSuiteBuilderPanel />

      {measurementGroups.length > 0 && (
        <div className="space-y-3" data-testid="evals-measurement-groups">
          {measurementGroups.map((group) => (
            <MeasurementGroupCard key={group.groupId} summary={group} />
          ))}
        </div>
      )}

      {latest && latestVerdict && (
        <Card className={cn('gap-0 py-0 overflow-hidden shadow-xs border-l-4', borderByTone[latestVerdict.tone])}>
          <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 border-b border-border/60 px-4 py-3">
            <div className="min-w-0 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="text-sm font-semibold">Latest Gate Verdict</CardTitle>
                <StatusBadge tone={latestVerdict.tone}>{latestVerdict.label}</StatusBadge>
                {latestVerdict.costsMore && <StatusBadge tone="warn">Costs more</StatusBadge>}
                <Badge variant="secondary" className="font-mono text-[11px]">
                  {latest.run_id}
                </Badge>
                <Badge variant="outline" className="text-[11px]">
                  {latest.harness} · {shortModel(latest.model)}
                </Badge>
              </div>
              <div className="text-xs text-muted-foreground">
                Suite <span className="font-mono">{(latest.suite ?? '').replace(/^suites\//, '') || '—'}</span>
                {latest.variant ? ` · ${latest.variant}` : ''} · trigger{' '}
                {latest.trigger === 'periodic' ? 'canary' : latest.trigger}
              </div>
            </div>
            <div className="flex items-center gap-2.5">
              {isPromotableRun(latest.run_id, latestVerdict.rung) && (
                <Button size="sm" variant="outline" onClick={() => openPromoteDrawer(latest, latestVerdict.label)}>
                  <Award className="size-3.5 mr-1.5" />
                  Promote to Baseline
                </Button>
              )}
              <div className="text-right text-xs text-muted-foreground" title={utc(latest.gated_at)}>
                Gated {ago(latest.gated_at)}
              </div>
            </div>
          </CardHeader>
          <CardContent className="px-4 py-3.5 space-y-3">
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
              {latest.delta !== null && hasMixedBasis(latest.pass_at_1, latest.baseline_pass_at_1, latest.delta) ? (
                <>
                  <Stat label="vs baseline (per-task mean)" value={formatSignedPtsOneDecimal(latest.delta)} />
                  <Stat
                    label="Smallest detectable change"
                    value={latest.mde !== null && latest.mde > 0 ? `±${(latest.mde * 100).toFixed(1)} pts` : '—'}
                    sub={latestMissable ?? undefined}
                  />
                </>
              ) : (
                <>
                  <Stat label="pass@1" value={pct(latest.pass_at_1)} />
                  <Stat label="vs baseline" value={signed(latest.delta)} sub={latestMissable ?? undefined} />
                </>
              )}
              <Stat label="Valid trials" value={count(latest.valid_trials)} />
              <Stat label="Excluded trials" value={count(latest.excluded_trials)} />
            </div>
            {(latestReasons.length > 0 || latestVerdict.costsMore) && (
              <div className="rounded-md border border-border/60 bg-muted/30 px-3 py-2 text-xs text-muted-foreground space-y-0.5">
                {latestReasons.map((line) => (
                  <div key={line} className="break-words">
                    {line}
                  </div>
                ))}
                {latestVerdict.costsMore && <div className="break-words">{latestVerdict.costsMore}</div>}
              </div>
            )}
          </CardContent>
          <CardFooter className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/35 px-4 py-1.5 text-[11px] text-muted-foreground">
            <span className="truncate">Source: cap_evals.harbor_gate_results (latest gated run; advisory)</span>
            <SwrBadge asOf={gate.asOf} refreshing={gate.refreshing} />
          </CardFooter>
        </Card>
      )}

      {promoteTarget && (
        <Panel
          title={`Promote ${promoteTarget.runId} to accepted baseline`}
          description="Drafts an accepted.yaml update via cap-draft-change (zero model tokens, no Sandbox), then opens Change sets to Plan, Approve, and Apply."
          source="cap-draft-change (promote_baseline) → Change sets page"
          icon={<Award />}
          iconTone="primary"
          action={
            <Button size="sm" variant="ghost" onClick={closePromoteDrawer} aria-label="Close Promote to Baseline">
              <X className="size-4" />
            </Button>
          }
        >
          <div className="space-y-4">
            <div className="rounded-md border border-border/70 bg-muted/35 px-3 py-2 text-xs text-muted-foreground flex flex-wrap gap-x-4 gap-y-1">
              <span>
                Run: <code className="text-foreground">{promoteTarget.runId}</code>
              </span>
              <span>
                Target: <strong className="text-foreground">{promoteTarget.harness}</strong> ·{' '}
                <code className="text-foreground">{promoteTarget.model}</code>
              </span>
              <span>
                Suite: <code className="text-foreground">{promoteTarget.suite}</code>
              </span>
              <span>
                pass@1: <strong className="text-foreground">{promoteTarget.passAt1}</strong> (
                {promoteTarget.verdictLabel})
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <label className="space-y-1 text-xs">
                <span className="font-medium text-muted-foreground">Change ID</span>
                <input
                  type="text"
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm font-mono"
                  value={promoteChangeId}
                  onChange={(e) => setPromoteChangeId(e.target.value)}
                  placeholder="promote-job-..."
                />
              </label>
              <label className="space-y-1 text-xs">
                <span className="font-medium text-muted-foreground">Accepted on (UTC YYYY-MM-DD)</span>
                <input
                  type="text"
                  className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm font-mono"
                  value={promoteAcceptedOn}
                  onChange={(e) => setPromoteAcceptedOn(e.target.value)}
                  placeholder="2026-11-30"
                />
              </label>
            </div>

            <label className="block space-y-1 text-xs">
              <span className="font-medium text-muted-foreground">Reason (required audit text, max 500 chars)</span>
              <input
                type="text"
                maxLength={500}
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                value={promoteReason}
                onChange={(e) => setPromoteReason(e.target.value)}
                placeholder={`Accepted passing baseline for ${promoteTarget.suite} on ${promoteTarget.model}`}
              />
            </label>

            <label className="block space-y-1 text-xs">
              <span className="font-medium text-muted-foreground">Note (optional audit text, max 500 chars)</span>
              <input
                type="text"
                maxLength={500}
                className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                value={promoteNote}
                onChange={(e) => setPromoteNote(e.target.value)}
                placeholder="Additional context for the change-set review..."
              />
            </label>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                disabled={promoteBusy || !promoteChangeId.trim() || !promoteAcceptedOn.trim() || !promoteReason.trim()}
                onClick={() => void startPromoteBaseline()}
              >
                <Rocket className="size-3.5 mr-1.5" />
                {promoteBusy ? 'Starting cap-draft-change…' : 'Draft Baseline Promotion'}
              </Button>
              <Button variant="outline" onClick={closePromoteDrawer}>
                Cancel
              </Button>
            </div>

            {promoteError && <Failed error={promoteError.message} nextAction={promoteError.nextAction} />}

            {promoteRun && (
              <DraftRunWatch run={promoteRun.run} initialUrl={promoteRun.url} initialChangeId={promoteRun.changeId} />
            )}
          </div>
        </Panel>
      )}

      <Tabs defaultValue="gate" className="space-y-3">
        <TabsList>
          <TabsTrigger value="gate">Gate verdicts {gate.data ? `(${gate.data.length})` : ''}</TabsTrigger>
          <TabsTrigger value="runs">Kit Job runs (7d)</TabsTrigger>
        </TabsList>

        <TabsContent value="gate" className="mt-0">
          <Panel
            title="Gate verdicts, latest 25 runs"
            description={`${PAGE_PLAIN_COPY.evals.baselineExplainer} ${VERDICT_LEGEND}`}
            source="cap_evals.harbor_gate_results (latest row per run)"
            asOf={gate.asOf}
            refreshing={gate.refreshing}
            flush
          >
            <DataState
              data={gate.data}
              loading={gate.loading}
              warming={gate.warming}
              error={gate.error}
              empty={PAGE_PLAIN_COPY.evals.emptyState}
            >
              {(rows) => (
                <Table>
                  <TableHeader>
                    <TableRow className="bg-muted/35 hover:bg-muted/35">
                      <TableHead className="pl-4">Run</TableHead>
                      <TableHead>Harness · model</TableHead>
                      <TableHead>Suite · variant</TableHead>
                      <TableHead>Trigger</TableHead>
                      <TableHead className="text-right">pass@1</TableHead>
                      <TableHead className="text-right">vs baseline</TableHead>
                      <TableHead className="text-right">Valid · excluded</TableHead>
                      <TableHead className="text-right">p50 / p95</TableHead>
                      <TableHead className="text-right">$/pass</TableHead>
                      <TableHead>Verdict</TableHead>
                      <TableHead className="pr-4 text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {groupGateRows(rows).map((entry) =>
                      entry.kind === 'single' ? (
                        renderRow(entry.row)
                      ) : (
                        <Fragment key={`comp-${entry.comparisonId}`}>
                          <TableRow className="bg-muted/55 hover:bg-muted/55">
                            <TableCell
                              colSpan={11}
                              className="border-l-2 border-l-primary py-1.5 pl-4 text-xs font-medium text-muted-foreground"
                            >
                              Comparison {entry.comparisonId} · {entry.rows.length}{' '}
                              {entry.rows.length === 1 ? 'arm' : 'arms'} (candidates judged vs current)
                            </TableCell>
                          </TableRow>
                          {entry.rows.map(({ row, arm, isCurrent }) => {
                            const currentRow = entry.rows.find((x) => x.isCurrent)?.row;
                            return renderRow(row, {
                              arm,
                              isCurrent,
                              comparisonId: entry.comparisonId,
                              currentRunId: currentRow?.run_id,
                            });
                          })}
                        </Fragment>
                      )
                    )}
                  </TableBody>
                </Table>
              )}
            </DataState>
          </Panel>
        </TabsContent>

        <TabsContent value="runs" className="mt-0">
          <JobRuns />
        </TabsContent>
      </Tabs>

      <Panel
        title="Deterministic Failure Clusters"
        description="Flagged sessions grouped deterministically by rule, harness, and tool signature (zero LLM calls, zero raw transcripts or emails)."
        source="cap_evals.session_review (aggregate counts only)"
        asOf={clusters.asOf}
        refreshing={clusters.refreshing}
        flush
      >
        <DataState
          data={clusters.data}
          loading={clusters.loading}
          warming={clusters.warming}
          error={clusters.error}
          empty="No flagged session clusters recorded yet. Clusters appear after cap-session-review flags developer sessions."
          hint="Reading session review clusters requires SELECT on cap_evals.session_review (session_reviewers)."
        >
          {(rows) => (
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/35 hover:bg-muted/35">
                  <TableHead className="pl-4">Rule / Flag</TableHead>
                  <TableHead>Harness</TableHead>
                  <TableHead>Tool signature</TableHead>
                  <TableHead className="text-right">Sessions</TableHead>
                  <TableHead>Latest</TableHead>
                  <TableHead className="pr-4 text-right">Action</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((c) => {
                  const safeRule = escapeInvisibleChars(c.rule);
                  const safeHarness = escapeInvisibleChars(c.harness);
                  const safeSig = escapeInvisibleChars(c.tool_signature);
                  const safeRuleParam = sanitizeClusterParam(c.rule);
                  const safeHarnessParam = sanitizeClusterParam(c.harness);
                  const wizardUrl = safeRuleParam
                    ? `/benchmarks?rule=${encodeURIComponent(safeRuleParam)}${safeHarnessParam ? `&harness=${encodeURIComponent(safeHarnessParam)}` : ''}`
                    : null;
                  return (
                    <TableRow key={`${c.rule}::${c.harness}::${c.tool_signature}`}>
                      <TableCell className="pl-4 font-mono text-xs font-medium">{safeRule}</TableCell>
                      <TableCell className="text-xs">{safeHarness}</TableCell>
                      <TableCell className="font-mono text-xs text-muted-foreground max-w-64 truncate" title={safeSig}>
                        {safeSig}
                      </TableCell>
                      <TableCell className="text-right tabular-nums font-medium">{count(c.session_count)}</TableCell>
                      <TableCell className="text-xs text-muted-foreground" title={utc(c.latest_at)}>
                        {ago(c.latest_at)}
                      </TableCell>
                      <TableCell className="pr-4 text-right whitespace-nowrap">
                        {wizardUrl ? (
                          <Button size="sm" variant="outline" asChild>
                            <Link to={wizardUrl}>Send to Benchmarks wizard</Link>
                          </Button>
                        ) : (
                          <div>
                            <Button
                              size="sm"
                              variant="outline"
                              disabled
                              title="Rule name contains unsupported characters"
                            >
                              Send to Benchmarks wizard
                            </Button>
                            <div className="mt-0.5 text-[11px] text-muted-foreground">
                              Rule name contains unsupported characters
                            </div>
                          </div>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </DataState>
      </Panel>
    </div>
  );
}
