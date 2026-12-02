import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import {
  Alert,
  AlertDescription,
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
} from '@databricks/appkit-ui/react';
import {
  AlertTriangle,
  ArrowUpRight,
  BarChart3,
  CheckCircle2,
  GitCommitHorizontal,
  HelpCircle,
  Info,
  Layers,
  Sparkles,
  TrendingUp,
} from 'lucide-react';
import { DataState, KpiCard, PageHeader, Panel, StatusBadge } from '@/components/ui';
import { useCatalogAndEnvParams, useCatalogParams, useJson, useKit, workspaceLink } from '@/lib/kit';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import {
  ago,
  costPerPass,
  count,
  durationSec,
  escapeInvisibleChars,
  gateVerdict,
  money,
  pct,
  sanitizeClusterParam,
  shortModel,
  signed,
  utc,
} from '@/lib/format';
import { cn } from '@/lib/utils';

function Sparkline({ values, className }: { values: number[]; className?: string }) {
  if (values.length < 2) return null;
  const width = 76;
  const height = 22;
  const min = Math.min(...values, 0);
  const max = Math.max(...values, 1);
  const span = max - min || 1;
  const pts = values
    .map((v, i) => {
      const x = (i / (values.length - 1)) * (width - 4) + 2;
      const y = height - 3 - ((v - min) / span) * (height - 6);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  const rising = values[values.length - 1] >= values[0];
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={cn('shrink-0', rising ? 'text-success' : 'text-warning-foreground', className)}
      aria-hidden="true"
    >
      <polyline
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        points={pts}
      />
    </svg>
  );
}

function formatMetricValue(value: number, unit: string | null | undefined): string {
  if (!Number.isFinite(value)) return 'unknown';
  if (unit === 'ratio') return `${(value * 100).toFixed(1)}%`;
  if (unit === 'percent') return `${value.toFixed(1)}%`;
  if (unit === 'usd') return money(value);
  if (unit === 'seconds') return durationSec(value);
  if (unit === 'count') return count(Math.round(value));
  return `${value.toFixed(2).replace(/\.00$/, '')}${unit ? ` ${unit}` : ''}`;
}

export function ValuePage() {
  const kit = useKit();
  const params = useCatalogParams();
  const catalogAndEnvParams = useCatalogAndEnvParams();
  const [showMetricHelp, setShowMetricHelp] = useState(false);

  const bundles = useJson<Array<{ ids?: Record<string, string> }>>('/api/cc/bundles');
  const tablePresence = useSwrAnalyticsQuery('value_table_presence', params);
  const presenceReady = tablePresence.data !== null && !tablePresence.error;
  const presentTables = useMemo(
    () => new Set((tablePresence.data ?? []).map((r) => r.table_name)),
    [tablePresence.data]
  );
  const hasSessionReview = presenceReady && presentTables.has('session_review');
  const hasCustomMetrics = presenceReady && presentTables.has('custom_metrics');
  const hasGateResults = presenceReady && presentTables.has('harbor_gate_results');
  const hasBenchmarkExamples = presenceReady && presentTables.has('benchmark_examples');
  const hasCiRunsChangeId = presenceReady && presentTables.has('ci_runs_change_id');

  const changeEffects = useSwrAnalyticsQuery('value_change_effects', catalogAndEnvParams, {
    autoStart: hasCiRunsChangeId,
  });
  const changeEffectsUnlinked = useSwrAnalyticsQuery('value_change_effects_unlinked', params, {
    autoStart: presenceReady && !hasCiRunsChangeId,
  });
  const activeChangeEffects = hasCiRunsChangeId ? changeEffects : changeEffectsUnlinked;
  const sessionOutcomes = useSwrAnalyticsQuery('value_session_outcomes', params, { autoStart: hasSessionReview });
  const workTypes = useSwrAnalyticsQuery('value_work_types', params, { autoStart: hasGateResults });
  const workTypeChips = useSwrAnalyticsQuery('value_work_type_chips', params, { autoStart: hasBenchmarkExamples });
  const adoption = useSwrAnalyticsQuery('value_adoption_7d', params);
  const serviceUsage = useSwrAnalyticsQuery('service_usage_7d', params);
  const gateway24h = useSwrAnalyticsQuery('gateway_24h', params);
  const sessions7d = useSwrAnalyticsQuery('sessions_7d', params);
  const failureClusters = useSwrAnalyticsQuery('session_failure_clusters', params, { autoStart: hasSessionReview });
  const customMetrics = useSwrAnalyticsQuery('custom_metrics', params, { autoStart: hasCustomMetrics });

  const genieSpaceId = bundles.data?.map((b) => b.ids?.['genie_spaces.value_what_improved']).find(Boolean);
  const genieUrl = genieSpaceId
    ? workspaceLink(kit, `/genie/rooms/${encodeURIComponent(genieSpaceId)}`)
    : workspaceLink(kit, '/genie');

  const outcomeRows = useMemo(() => {
    if (!hasSessionReview) return [];
    return sessionOutcomes.data ?? [];
  }, [hasSessionReview, sessionOutcomes.data]);

  const changeRowsWithOutcomes = useMemo(() => {
    const rows = activeChangeEffects.data ?? [];
    return rows.map((r) => {
      const deployMs = Date.parse(r.recorded_at);
      const windowMs = 7 * 24 * 60 * 60 * 1000;
      let preJudged = 0;
      let preDone = 0;
      let preCost = 0;
      let preCostCount = 0;
      let postJudged = 0;
      let postDone = 0;
      let postCost = 0;
      let postCostCount = 0;

      if (Number.isFinite(deployMs)) {
        for (const o of outcomeRows) {
          const ts = Date.parse(o.started_at);
          if (!Number.isFinite(ts)) continue;
          if (ts >= deployMs - windowMs && ts < deployMs) {
            preJudged += o.sampled_judged ?? 0;
            preDone += o.sampled_done ?? 0;
            if (o.sampled_cost !== null && o.sampled_cost !== undefined && Number.isFinite(o.sampled_cost)) {
              preCost += o.sampled_cost;
              preCostCount += 1;
            }
          } else if (ts >= deployMs && ts < deployMs + windowMs) {
            postJudged += o.sampled_judged ?? 0;
            postDone += o.sampled_done ?? 0;
            if (o.sampled_cost !== null && o.sampled_cost !== undefined && Number.isFinite(o.sampled_cost)) {
              postCost += o.sampled_cost;
              postCostCount += 1;
            }
          }
        }
      }

      const isCausallyLinked = Boolean(r.verdict_id && r.gate_run_id && r.verdict_id === r.gate_run_id && r.verdict);
      return {
        ...r,
        isCausallyLinked,
        preJudged,
        preDoneShare: preJudged > 0 ? preDone / preJudged : null,
        preCostPerDone: preDone > 0 && preCostCount > 0 ? preCost / preDone : null,
        postJudged,
        postDoneShare: postJudged > 0 ? postDone / postJudged : null,
        postCostPerDone: postDone > 0 && postCostCount > 0 ? postCost / postDone : null,
      };
    });
  }, [activeChangeEffects.data, outcomeRows]);

  // Group work-type suites (own-work suites sorted first).
  // benchmark_examples is approver-only; if workTypeChips errors or isn't readable, render suites without chips.
  const suiteCards = useMemo(() => {
    if (presenceReady && !hasGateResults) return [];
    const chipsBySlug = new Map<string, string[]>();
    if (!workTypeChips.error) {
      for (const chip of workTypeChips.data ?? []) {
        if (chip.suite_slug && Array.isArray(chip.work_types) && chip.work_types.length > 0) {
          chipsBySlug.set(chip.suite_slug, chip.work_types.filter(Boolean));
        }
      }
    }
    const rows = workTypes.data ?? [];
    const bySuite = new Map<string, typeof rows>();
    for (const r of rows) {
      const suiteKey = r.suite ?? '';
      const list = bySuite.get(suiteKey) ?? [];
      list.push(r);
      bySuite.set(suiteKey, list);
    }
    const cards = Array.from(bySuite.entries()).map(([suite, runs]) => {
      const sortedDesc = [...runs].sort((a, b) => b.gated_at.localeCompare(a.gated_at));
      const latest = sortedDesc[0];
      const sparkline = [...sortedDesc].reverse().map((x) => x.pass_at_1);
      const workTypeTags = Array.from(new Set(runs.flatMap((x) => chipsBySlug.get(x.suite_slug) ?? []))).filter(
        Boolean
      );
      const hasOwnWork = workTypeTags.length > 0;
      return {
        suite,
        displayName: suite.replace(/^suites\//, '') || 'unknown',
        latest,
        sparkline,
        workTypeTags,
        hasOwnWork,
      };
    });
    return cards.sort((a, b) => {
      if (a.hasOwnWork !== b.hasOwnWork) return a.hasOwnWork ? -1 : 1;
      return b.latest.gated_at.localeCompare(a.latest.gated_at);
    });
  }, [hasGateResults, presenceReady, workTypeChips.data, workTypeChips.error, workTypes.data]);

  // Adoption & spend aggregation.
  const adoptionStats = useMemo(() => {
    const rows = adoption.data ?? [];
    const summary = rows.find((r) => r.kind === 'summary');
    const total30d = rows.find((r) => r.kind === 'total_30d')?.sessions_30d ?? 0;
    const components = rows
      .filter((r) => r.kind === 'component' && r.sessions_30d > 0)
      .sort((a, b) => b.sessions_30d - a.sessions_30d)
      .slice(0, 8);
    const silentHarnesses = rows
      .filter(
        (r) =>
          r.kind === 'harness_reporting' &&
          (r.requests_7d ?? 0) > 0 &&
          (r.null_session_requests_7d ?? 0) === (r.requests_7d ?? 0)
      )
      .map((r) => ({
        harness: r.component,
        requests: r.requests_7d,
      }));
    const humanSessions7d = (sessions7d.data ?? [])
      .filter((r) => r.requester_type === 'USER')
      .reduce((acc, r) => acc + (r.sessions ?? 0), 0);

    const gwRows = gateway24h.data ?? [];
    let gwReqs = 0;
    let gwSucc = 0;
    for (const r of gwRows) {
      gwReqs += r.requests ?? 0;
      gwSucc += r.succeeded ?? 0;
    }
    const gwSuccessRate = gwReqs > 0 ? gwSucc / gwReqs : null;

    const services = (serviceUsage.data ?? []).slice(0, 6);
    const totalServiceReqs = services.reduce((acc, s) => acc + (s.requests ?? 0), 0);

    const unpricedCostRows7d = summary?.unpriced_cost_rows_7d ?? 0;
    const pricedDevDays7d = summary?.priced_dev_days_7d ?? 0;
    const activeDevDays7d = summary?.active_dev_days_7d ?? 0;
    const partlyPriced = unpricedCostRows7d > 0 || (pricedDevDays7d > 0 && pricedDevDays7d < activeDevDays7d);

    return {
      activeDevs7d: summary?.active_devs_7d ?? 0,
      humanSessions7d,
      costPerActiveDevDay: summary?.cost_per_active_dev_day ?? null,
      partlyPriced,
      gwSuccessRate,
      gwReqs,
      total30d,
      components,
      silentHarnesses,
      services,
      totalServiceReqs,
      hasAnyActivity:
        (summary?.active_devs_7d ?? 0) > 0 ||
        (summary?.requests_7d ?? 0) > 0 ||
        humanSessions7d > 0 ||
        services.length > 0 ||
        components.length > 0 ||
        silentHarnesses.length > 0,
    };
  }, [adoption.data, gateway24h.data, serviceUsage.data, sessions7d.data]);

  // Custom metrics grouped by (metric, work_type).
  const customMetricGroups = useMemo(() => {
    if (!hasCustomMetrics) return [];
    const rows = customMetrics.data ?? [];
    const map = new Map<
      string,
      {
        key: string;
        metric: string;
        workType: string | null;
        unit: string | null;
        latest: (typeof rows)[number];
        points: number[];
        refIds: Set<string>;
      }
    >();
    for (const r of rows) {
      const key = `${r.metric}::${r.work_type ?? ''}`;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          key,
          metric: r.metric,
          workType: r.work_type,
          unit: r.unit,
          latest: r,
          points: [r.value],
          refIds: new Set([r.ref_id]),
        });
      } else {
        if (r.recorded_at > existing.latest.recorded_at) {
          existing.latest = r;
          existing.unit = r.unit;
        }
        existing.points.push(r.value);
        existing.refIds.add(r.ref_id);
      }
    }
    return Array.from(map.values()).map((g) => ({
      ...g,
      trend: [...g.points].reverse(),
      sampleCount: g.refIds.size,
    }));
  }, [customMetrics.data, hasCustomMetrics]);

  const changeEffectsLoading = tablePresence.loading || activeChangeEffects.loading;
  const panelAError =
    tablePresence.error || activeChangeEffects.error || (hasSessionReview ? sessionOutcomes.error : null);
  const workTypesLoading = tablePresence.loading || (hasGateResults && workTypes.loading);
  const workTypesError = tablePresence.error || (hasGateResults ? workTypes.error : null);
  const customMetricsLoading = tablePresence.loading || (hasCustomMetrics && customMetrics.loading);
  const customMetricsEffectiveError = tablePresence.error || (hasCustomMetrics ? customMetrics.error : null);
  const customMetricsEffectiveData = presenceReady && !hasCustomMetrics ? [] : customMetrics.data;
  const failureClustersLoading = tablePresence.loading || (hasSessionReview && failureClusters.loading);
  const failureClustersEffectiveError = tablePresence.error || (hasSessionReview ? failureClusters.error : null);
  const failureClustersEffectiveData = presenceReady && !hasSessionReview ? [] : failureClusters.data;

  return (
    <div className="space-y-6">
      <div data-tour="value">
        <PageHeader
          title="Value"
          description="Did your coding-agent harness improve real engineering work — and at what cost?"
          actions={
            <>
              <Button asChild variant="outline" size="sm">
                <Link to="/overview">Ops overview</Link>
              </Button>
              <Button asChild variant="outline" size="sm">
                <Link to="/benchmarks">Create benchmark</Link>
              </Button>
              <Button asChild size="sm">
                <a
                  href={genieUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5"
                >
                  <Sparkles className="size-3.5" />
                  <span>Explore in Genie</span>
                  <ArrowUpRight className="size-3.5" />
                </a>
              </Button>
            </>
          }
        />
      </div>

      <Alert className="border-border/80 bg-muted/40">
        <Info className="size-4 text-muted-foreground" />
        <AlertDescription className="text-xs text-muted-foreground leading-relaxed">
          Controlled eval verdicts in isolated Sandboxes prove whether a change caused an improvement. Before-and-after
          numbers on live developer sessions are <strong className="text-foreground font-semibold">observed</strong> and
          may reflect workload or team mix.
        </AlertDescription>
      </Alert>

      {/* Panel (a): Change, then effect */}
      <Panel
        title="Change, then effect"
        description="Applied changes beside their strictly linked Sandbox eval verdict (verdict_id) and 7-day before/after live developer sessions."
        source="cap_obs.ci_runs, cap_obs.change_approvals_v1, cap_evals.harbor_gate_results, cap_obs.agent_sessions, cap_evals.session_review"
        icon={<GitCommitHorizontal />}
        iconTone="primary"
        asOf={activeChangeEffects.asOf}
        refreshing={activeChangeEffects.refreshing}
        flush
      >
        <DataState
          data={changeRowsWithOutcomes}
          loading={changeEffectsLoading}
          warming={activeChangeEffects.warming}
          error={panelAError}
          empty="No applied changes with before/after sessions yet. Apply a change set, let developers run sessions, and review 10 sampled sessions in MLflow (session-review) to see observed Done share and Cost per done session."
        >
          {(rows) => (
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/35 hover:bg-muted/35">
                  <TableHead className="pl-4">Change</TableHead>
                  <TableHead>
                    <div className="flex items-center gap-1.5">
                      <span>Sandbox eval</span>
                      <Badge variant="outline" className="text-[10px] font-normal">
                        Causal · Sandbox eval
                      </Badge>
                    </div>
                  </TableHead>
                  <TableHead className="pr-4">
                    <div className="flex items-center gap-1.5">
                      <span>Live sessions (7d before → 7d after)</span>
                      <Badge variant="secondary" className="text-[10px] font-normal">
                        Observed · may be confounded
                      </Badge>
                    </div>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => {
                  const v = r.isCausallyLinked
                    ? gateVerdict({ verdict: r.verdict, card_verdict: r.card_verdict })
                    : null;
                  const planSummary = [
                    r.plan_add !== null ? `+${r.plan_add}` : null,
                    r.plan_change !== null ? `~${r.plan_change}` : null,
                    r.plan_delete !== null ? `-${r.plan_delete}` : null,
                  ]
                    .filter(Boolean)
                    .join(' ');
                  return (
                    <TableRow key={`${r.recorded_at}-${r.target}-${r.commit_sha ?? ''}`}>
                      <TableCell className="pl-4 align-top">
                        <div className="font-medium text-xs text-foreground">
                          {escapeInvisibleChars(r.change_id || r.target || r.workflow)}
                        </div>
                        <div className="text-[11px] text-muted-foreground mt-0.5 flex flex-wrap items-center gap-1.5">
                          <span title={utc(r.recorded_at)}>{ago(r.recorded_at)}</span>
                          {r.commit_sha && <code className="font-mono">{r.commit_sha.slice(0, 7)}</code>}
                          {planSummary && <span>({planSummary})</span>}
                        </div>
                        {r.note && (
                          <div className="text-[11px] text-muted-foreground mt-0.5">{escapeInvisibleChars(r.note)}</div>
                        )}
                      </TableCell>
                      <TableCell className="align-top">
                        {r.isCausallyLinked && v ? (
                          <div className="space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <StatusBadge tone={v.tone}>{v.label}</StatusBadge>
                              <Badge variant="outline" className="text-[10px]">
                                Causal · Sandbox eval (linked at approval)
                              </Badge>
                            </div>
                            <div className="text-[11px] text-muted-foreground flex flex-wrap gap-x-2.5">
                              <span>
                                pass@1 {pct(r.pass_at_1)}
                                {r.delta !== null ? ` (${signed(r.delta)})` : ''}
                              </span>
                              <span>$/pass {costPerPass(r.est_list_cost_per_success)}</span>
                            </div>
                          </div>
                        ) : (
                          <div className="space-y-1">
                            <StatusBadge tone="neutral">Not evaluated</StatusBadge>
                            <div className="text-[11px] text-muted-foreground">
                              {hasCiRunsChangeId ? (
                                <>
                                  No linked <code>verdict_id</code>
                                </>
                              ) : (
                                "Links appear after this release's Terraform stage"
                              )}
                            </div>
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="pr-4 align-top">
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
                          <div>
                            <div className="text-[10px] text-muted-foreground">Done share</div>
                            <div className="font-medium tabular-nums">
                              {r.preDoneShare !== null ? pct(r.preDoneShare) : '—'} →{' '}
                              {r.postDoneShare !== null ? pct(r.postDoneShare) : '—'}
                            </div>
                            <div className="text-[10px] text-muted-foreground tabular-nums">
                              n={r.preJudged} → {r.postJudged}
                            </div>
                          </div>
                          <div>
                            <div className="text-[10px] text-muted-foreground">Cost / done</div>
                            <div className="font-medium tabular-nums">
                              {r.preCostPerDone !== null ? costPerPass(r.preCostPerDone) : 'unknown'} →{' '}
                              {r.postCostPerDone !== null ? costPerPass(r.postCostPerDone) : 'unknown'}
                            </div>
                            <div className="text-[10px] text-muted-foreground">
                              billing lags ~1 day; recent days may be low
                            </div>
                          </div>
                          <div>
                            <div className="text-[10px] text-muted-foreground">Sessions</div>
                            <div className="font-medium tabular-nums">
                              {count(r.pre_sessions)} → {count(r.post_sessions)}
                            </div>
                          </div>
                          <div>
                            <div className="text-[10px] text-muted-foreground">Active devs</div>
                            <div className="font-medium tabular-nums">
                              {count(r.pre_active_devs)} → {count(r.post_active_devs)}
                            </div>
                          </div>
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </DataState>
      </Panel>

      {/* Panel (b): By work type */}
      <Panel
        title="By work type"
        description="Controlled eval pass rates, trend, cost per pass, and latency per suite — own-work suites sorted first."
        source="cap_evals.harbor_gate_results, cap_evals.harbor_trials, cap_evals.benchmark_examples"
        icon={<Layers />}
        iconTone="good"
        asOf={workTypes.asOf}
        refreshing={workTypes.refreshing}
      >
        <DataState
          data={suiteCards}
          loading={workTypesLoading}
          warming={workTypes.warming}
          error={workTypesError}
          empty="No own-work benchmark suites measured yet. Run your first benchmark by turning real sessions into a work_type suite in Benchmarks, then click Measure it first."
        >
          {(cards) => (
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
              {cards.map((card) => {
                const v = gateVerdict({ verdict: card.latest.verdict, card_verdict: card.latest.card_verdict });
                const costsMore = card.latest.card_costs_more === 'true' || card.latest.card_costs_more === 'yes';
                return (
                  <Card key={card.suite} className="flex flex-col justify-between shadow-none border-border/80">
                    <CardHeader className="pb-2 pt-3 px-3.5">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-1">
                            {card.workTypeTags.map((wt) => (
                              <Badge key={wt} variant="secondary" className="text-[10px] font-mono">
                                {escapeInvisibleChars(wt)}
                              </Badge>
                            ))}
                          </div>
                          <CardTitle className="text-sm font-semibold truncate">{card.displayName}</CardTitle>
                        </div>
                        <StatusBadge tone={v.tone}>{v.label}</StatusBadge>
                      </div>
                    </CardHeader>
                    <CardContent className="px-3.5 py-2 space-y-2">
                      <div className="flex items-center justify-between gap-3">
                        <div>
                          <div className="text-lg font-semibold tabular-nums leading-none">
                            {pct(card.latest.pass_at_1)}
                          </div>
                          <div className="text-[11px] text-muted-foreground mt-1">
                            {card.latest.delta !== null ? `${signed(card.latest.delta)} vs baseline` : 'no baseline'}
                          </div>
                        </div>
                        <Sparkline values={card.sparkline} />
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                        <span>$/pass {costPerPass(card.latest.est_list_cost_per_success)}</span>
                        <span>
                          p50 / p95 {durationSec(card.latest.p50_sec)} / {durationSec(card.latest.p95_sec)}
                        </span>
                        {costsMore && (
                          <Badge
                            variant="outline"
                            className="bg-warning/15 text-warning-foreground border-warning/35 text-[10px]"
                          >
                            Costs more
                          </Badge>
                        )}
                      </div>
                    </CardContent>
                    <CardFooter className="border-t border-border/60 px-3.5 py-2 flex items-center justify-between text-xs">
                      <Link to="/evals" className="text-primary hover:underline font-medium">
                        View runs
                      </Link>
                      <Link to="/benchmarks" className="text-muted-foreground hover:text-foreground">
                        Add example
                      </Link>
                    </CardFooter>
                  </Card>
                );
              })}
            </div>
          )}
        </DataState>
      </Panel>

      {/* Panel (c): Adoption & spend */}
      <Panel
        title="Adoption & spend"
        description="Active human developers, 7-day sessions, observed gateway list cost per active developer-day, model mix, and 30-day skill & MCP adoption."
        source="cap_obs.gateway_daily, cap_obs.gateway_cost_daily, cap_obs.gateway_requests, cap_obs.agent_sessions"
        icon={<TrendingUp />}
        iconTone="primary"
        asOf={adoption.asOf}
        refreshing={adoption.refreshing}
      >
        <DataState
          data={adoptionStats.hasAnyActivity ? [adoptionStats] : []}
          loading={adoption.loading || serviceUsage.loading || gateway24h.loading}
          warming={adoption.warming}
          error={adoption.error || serviceUsage.error || gateway24h.error}
          empty="No developer activity yet (usage rows arrive ~25–27 min after first request). Share your generated developer guide so your pilot pod can launch with ug claude."
        >
          {() => (
            <div className="space-y-4">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <KpiCard
                  label="Active devs (7d)"
                  value={count(adoptionStats.activeDevs7d)}
                  sub="Human developers (requester_type = USER)"
                  source="cap_obs.gateway_daily"
                />
                <KpiCard
                  label="Sessions (7d)"
                  value={count(adoptionStats.humanSessions7d)}
                  sub="Completed & in-flight developer sessions"
                  source="cap_obs.agent_sessions"
                />
                <KpiCard
                  label="Spend / active dev / day"
                  value={
                    adoptionStats.costPerActiveDevDay !== null ? money(adoptionStats.costPerActiveDevDay) : 'unknown'
                  }
                  sub={
                    adoptionStats.partlyPriced
                      ? 'Observed gateway list cost (7d completed UTC days, partly priced)'
                      : 'Observed gateway list cost (7d completed UTC days)'
                  }
                  source="cap_obs.gateway_cost_daily"
                />
                <KpiCard
                  label="24h gateway success"
                  value={adoptionStats.gwSuccessRate !== null ? pct(adoptionStats.gwSuccessRate) : '—'}
                  sub={`${count(adoptionStats.gwReqs)} requests (24h)`}
                  source="cap_obs.gateway_requests"
                />
              </div>

              {adoptionStats.silentHarnesses.length > 0 && (
                <div className="space-y-1">
                  {adoptionStats.silentHarnesses.map((h) => (
                    <p key={h.harness} className="text-xs text-muted-foreground">
                      Sessions not reported by {escapeInvisibleChars(h.harness)} ({count(h.requests)} requests carry no
                      session id). Requests and active developers still count.
                    </p>
                  ))}
                </div>
              )}

              <div className="grid gap-4 md:grid-cols-2">
                <div className="rounded-md border border-border/80 p-3 space-y-2.5">
                  <div className="text-xs font-semibold text-foreground">Model mix (7d)</div>
                  {adoptionStats.services.length === 0 ? (
                    <div className="text-xs text-muted-foreground">No model service usage in the last 7 days.</div>
                  ) : (
                    <div className="space-y-2">
                      {adoptionStats.services.map((s) => {
                        const share =
                          adoptionStats.totalServiceReqs > 0 ? (s.requests ?? 0) / adoptionStats.totalServiceReqs : 0;
                        return (
                          <div key={s.service_name} className="space-y-1">
                            <div className="flex items-center justify-between text-xs">
                              <span className="font-mono truncate">{shortModel(s.service_name)}</span>
                              <span className="text-muted-foreground tabular-nums shrink-0">
                                {pct(share)} ·{' '}
                                {s.list_cost !== null && s.list_cost !== undefined ? money(s.list_cost) : 'unknown'}
                              </span>
                            </div>
                            <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                              <div
                                className="h-full rounded-full bg-primary"
                                style={{ width: `${Math.max(4, Math.round(share * 100))}%` }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="rounded-md border border-border/80 p-3 space-y-2.5">
                  <div className="text-xs font-semibold text-foreground">Skill & MCP adoption (30d)</div>
                  {adoptionStats.components.length === 0 ? (
                    <div className="text-xs text-muted-foreground">
                      No shipped skill or MCP calls recorded in human sessions over the last 30 days.
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {adoptionStats.components.map((c) => {
                        const share = adoptionStats.total30d > 0 ? c.sessions_30d / adoptionStats.total30d : 0;
                        return (
                          <div key={c.component} className="space-y-1">
                            <div className="flex items-center justify-between text-xs">
                              <span className="font-mono truncate">{c.component}</span>
                              <span className="text-muted-foreground tabular-nums shrink-0">
                                {count(c.sessions_30d)} sessions ({pct(share)})
                              </span>
                            </div>
                            <div className="h-1.5 rounded-full bg-muted overflow-hidden">
                              <div
                                className="h-full rounded-full bg-success"
                                style={{ width: `${Math.max(4, Math.round(share * 100))}%` }}
                              />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </DataState>
      </Panel>

      {/* Panel (d) & Panel (e) side by side on wide screens */}
      <div className="grid gap-6 xl:grid-cols-2">
        {/* Panel (d): Where agents struggle */}
        <Panel
          title="Where agents struggle"
          description="Deterministic failure clusters from reviewed sessions — convert any cluster into a regression benchmark."
          source="cap_evals.session_review"
          icon={<AlertTriangle />}
          iconTone="warn"
          asOf={failureClusters.asOf}
          refreshing={failureClusters.refreshing}
          flush
        >
          <DataState
            data={failureClustersEffectiveData?.slice(0, 8) ?? null}
            loading={failureClustersLoading}
            warming={failureClusters.warming}
            error={failureClustersEffectiveError}
            empty="No flagged failure clusters yet. Enable cap-session-review once pilot sessions are running to surface loops, tool errors, and credential touches with one-click benchmark creation."
          >
            {(rows) => (
              <Table>
                <TableHeader>
                  <TableRow className="bg-muted/35 hover:bg-muted/35">
                    <TableHead className="pl-4">Signal</TableHead>
                    <TableHead>Harness</TableHead>
                    <TableHead>Tools</TableHead>
                    <TableHead className="text-right">Sessions</TableHead>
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
                      ? `/benchmarks?rule=${encodeURIComponent(safeRuleParam)}${
                          safeHarnessParam ? `&harness=${encodeURIComponent(safeHarnessParam)}` : ''
                        }`
                      : '/benchmarks';
                    return (
                      <TableRow key={`${c.rule}::${c.harness}::${c.tool_signature}`}>
                        <TableCell className="pl-4">
                          <Badge variant="outline" className="font-mono text-[11px]">
                            {safeRule}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs">
                          <Badge variant="secondary" className="text-[11px]">
                            {safeHarness}
                          </Badge>
                        </TableCell>
                        <TableCell className="font-mono text-[11px] text-muted-foreground max-w-44 truncate">
                          {safeSig}
                        </TableCell>
                        <TableCell className="text-right text-xs tabular-nums">
                          <div className="font-medium">{count(c.session_count)}</div>
                          <div className="text-[10px] text-muted-foreground">{ago(c.latest_at)}</div>
                        </TableCell>
                        <TableCell className="pr-4 text-right">
                          <Button asChild size="sm" variant="outline" className="h-7 text-xs">
                            <Link to={wizardUrl}>Turn into a benchmark</Link>
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            )}
          </DataState>
        </Panel>

        {/* Panel (e): Your metrics */}
        <Panel
          title="Your metrics"
          description="Deterministic domain-specific business metrics over traces."
          source={`${kit.catalog || '<catalog>'}.cap_evals.custom_metrics`}
          icon={<BarChart3 />}
          iconTone="good"
          asOf={customMetrics.asOf}
          refreshing={customMetrics.refreshing}
          action={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              onClick={() => setShowMetricHelp((v) => !v)}
            >
              <HelpCircle className="size-3.5" />
              <span>How to add a metric</span>
            </Button>
          }
        >
          {showMetricHelp && (
            <div className="mb-3 rounded-md border border-border bg-muted/40 p-3 text-xs space-y-1.5">
              <div className="font-semibold text-foreground flex items-center gap-1.5">
                <CheckCircle2 className="size-3.5 text-success" />
                <span>Two paths to add deterministic custom metrics (docs/custom-metrics.md):</span>
              </div>
              <p className="text-muted-foreground">
                1. <strong>Declarative YAML via Change set:</strong> Add a metric spec under{' '}
                <code>envs/&lt;env&gt;/metrics/*.yaml</code> and unpause <code>cap-custom-metrics</code>.
              </p>
              <p className="text-muted-foreground">
                2. <strong>Your own scorer principal:</strong> Grant <code>MODIFY</code> on{' '}
                <code>{kit.catalog || '<catalog>'}.cap_evals.custom_metrics</code> to your job/MLflow scorer principal
                and write rows matching the table contract.
              </p>
            </div>
          )}

          <DataState
            data={
              presenceReady && !hasCustomMetrics
                ? []
                : customMetricsEffectiveData && customMetricsEffectiveData.length > 0
                  ? customMetricGroups
                  : customMetricsEffectiveData === null
                    ? null
                    : []
            }
            loading={customMetricsLoading}
            warming={customMetrics.warming}
            error={customMetricsEffectiveError}
            empty={`No custom metrics recorded yet. Define a metric in YAML under envs/<env>/metrics/ by change set and unpause cap-custom-metrics, or write from your own scorer into ${
              kit.catalog || '<catalog>'
            }.cap_evals.custom_metrics.`}
          >
            {(groups) => (
              <div className="space-y-2.5">
                {groups.map((g) => (
                  <div
                    key={g.key}
                    className="rounded-md border border-border/80 p-3 flex flex-wrap items-center justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-xs font-semibold text-foreground">
                          {escapeInvisibleChars(g.metric)}
                        </span>
                        {g.workType && (
                          <Badge variant="secondary" className="text-[10px] font-mono">
                            {escapeInvisibleChars(g.workType)}
                          </Badge>
                        )}
                        <Badge variant="outline" className="text-[10px]">
                          {escapeInvisibleChars(g.latest.scope)}
                        </Badge>
                      </div>
                      <div className="text-[11px] text-muted-foreground flex flex-wrap items-center gap-2">
                        <span>{count(g.sampleCount)} samples</span>
                        <span>·</span>
                        <span className="font-mono">{escapeInvisibleChars(g.latest.scorer_name)}</span>
                        <span>·</span>
                        <span title={utc(g.latest.recorded_at)}>{ago(g.latest.recorded_at)}</span>
                      </div>
                    </div>
                    <div className="flex items-center gap-3 shrink-0">
                      <Sparkline values={g.trend} />
                      <div className="text-right">
                        <div className="text-base font-semibold tabular-nums">
                          {formatMetricValue(g.latest.value, g.unit ? escapeInvisibleChars(g.unit) : g.unit)}
                        </div>
                        {g.unit && (
                          <div className="text-[10px] text-muted-foreground">{escapeInvisibleChars(g.unit)}</div>
                        )}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </DataState>
        </Panel>
      </div>
    </div>
  );
}
