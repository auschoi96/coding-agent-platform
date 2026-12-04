import { useMemo } from 'react';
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
import { AlertTriangle, ChevronDown, GitCommitHorizontal, Info, Layers, Target, TrendingUp } from 'lucide-react';
import { CompactEmptySection, DataState, KpiCard, PageHeader, Panel, StatusBadge } from '@/components/ui';
import { AttentionList } from '@/components/kit/AttentionList';
import { EvidenceChip } from '@/components/kit/EvidenceChip';
import type { AttentionItemData } from '@/components/kit/helpers';
import { ValueHeadlineCard } from '@/components/ValueHeadlineCard';
import { useCatalogAndEnvParams, useCatalogParams } from '@/lib/kit';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import {
  buildValueHeadlineModel,
  formatSampleSizeLabel,
  formatSignedPtsOneDecimal,
  formatVerdictBasisDetail,
  hasMixedBasis,
  isValueSuiteRole,
  normalizeNonValueCounts,
  VALUE_SUITES_ONLY,
} from '@/lib/value-headline';
import { ON_CHANGE_CROSS_TIME_CAVEAT, rowHasCrossTimeCaveat } from '../../../shared/measurement-group';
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

export function ValuePage() {
  const params = useCatalogParams();
  const catalogAndEnvParams = useCatalogAndEnvParams();

  const tablePresence = useSwrAnalyticsQuery('value_table_presence', params);
  const presenceReady = tablePresence.data !== null && !tablePresence.error;
  const presentTables = useMemo(
    () => new Set((tablePresence.data ?? []).map((r) => r.table_name)),
    [tablePresence.data]
  );
  const hasSessionReview = presenceReady && presentTables.has('session_review');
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
  const nonValueCountsQuery = useSwrAnalyticsQuery('value_non_value_counts', params, { autoStart: hasGateResults });
  const workTypeChips = useSwrAnalyticsQuery('value_work_type_chips', params, { autoStart: hasBenchmarkExamples });
  const adoption = useSwrAnalyticsQuery('value_adoption_7d', params);
  const serviceUsage = useSwrAnalyticsQuery('service_usage_7d', params);
  const gateway24h = useSwrAnalyticsQuery('gateway_24h', params);
  const sessions7d = useSwrAnalyticsQuery('sessions_7d', params);
  const failureClusters = useSwrAnalyticsQuery('session_failure_clusters', params, { autoStart: hasSessionReview });
  const benchmarkMetrics = useSwrAnalyticsQuery('eval_run_metrics', params, { autoStart: hasGateResults });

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
            if (o.sampled_cost !== null && o.sampled_cost !== undefined) {
              preCost += o.sampled_cost;
              preCostCount += 1;
            }
          } else if (ts >= deployMs && ts < deployMs + windowMs) {
            postJudged += o.sampled_judged ?? 0;
            postDone += o.sampled_done ?? 0;
            if (o.sampled_cost !== null && o.sampled_cost !== undefined) {
              postCost += o.sampled_cost;
              postCostCount += 1;
            }
          }
        }
      }

      const isLinkedGateRow = Boolean(r.verdict_id && r.gate_run_id && r.verdict_id === r.gate_run_id && r.verdict);
      const isCausallyLinked = isLinkedGateRow && isValueSuiteRole(r.suite_role, VALUE_SUITES_ONLY);
      const isNonValueLinked = isLinkedGateRow && !isCausallyLinked;
      return {
        ...r,
        isCausallyLinked,
        isNonValueLinked,
        preJudged,
        preDoneShare: preJudged > 0 ? preDone / preJudged : null,
        preCostPerDone: preDone > 0 && preCostCount > 0 ? preCost / preDone : null,
        postJudged,
        postDoneShare: postJudged > 0 ? postDone / postJudged : null,
        postCostPerDone: postDone > 0 && postCostCount > 0 ? postCost / postDone : null,
      };
    });
  }, [activeChangeEffects.data, outcomeRows]);

  // E10: defensively filter workTypes rows to value suites only (matching value_work_types.obo.sql WHERE suite_role = 'value').
  const valueWorkTypeRows = useMemo(() => {
    if (presenceReady && !hasGateResults) return [];
    return (workTypes.data ?? []).filter((r) => isValueSuiteRole(r.suite_role, VALUE_SUITES_ONLY));
  }, [hasGateResults, presenceReady, workTypes.data]);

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
    const rows = valueWorkTypeRows;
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
  }, [hasGateResults, presenceReady, valueWorkTypeRows, workTypeChips.data, workTypeChips.error]);

  // Adoption & spend aggregation (numeric SQL columns are coerced once at useSwrAnalyticsQuery).
  const adoptionStats = useMemo(() => {
    const rows = adoption.data ?? [];
    const summary = rows.find((r) => r.kind === 'summary');
    const total30d = rows.find((r) => r.kind === 'total_30d')?.sessions_30d ?? 0;
    const components = rows
      .filter((r) => r.kind === 'component' && (r.sessions_30d ?? 0) > 0)
      .sort((a, b) => (b.sessions_30d ?? 0) - (a.sessions_30d ?? 0))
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
        requests: r.requests_7d ?? 0,
      }));
    const humanSessions7d =
      sessions7d.data !== null
        ? sessions7d.data.filter((r) => r.requester_type === 'USER').reduce((acc, r) => acc + (r.sessions ?? 0), 0)
        : null;

    const gwRows = gateway24h.data;
    let gwReqsSum = 0;
    let gwSucc = 0;
    for (const r of gwRows ?? []) {
      gwReqsSum += r.requests ?? 0;
      gwSucc += r.succeeded ?? 0;
    }
    const gwReqs = gwRows !== null ? gwReqsSum : null;
    const gwSuccessRate = gwReqs !== null && gwReqs > 0 ? gwSucc / gwReqs : null;

    const services = (serviceUsage.data ?? []).slice(0, 6);
    const totalServiceReqs = services.reduce((acc, s) => acc + (s.requests ?? 0), 0);

    const unpricedCostRows7d = summary?.unpriced_cost_rows_7d ?? 0;
    const pricedDevDays7d = summary?.priced_dev_days_7d ?? 0;
    const activeDevDays7d = summary?.active_dev_days_7d ?? 0;
    const partlyPriced = unpricedCostRows7d > 0 || (pricedDevDays7d > 0 && pricedDevDays7d < activeDevDays7d);
    const activeDevs7d = adoption.data !== null ? (summary?.active_devs_7d ?? 0) : null;

    return {
      activeDevs7d,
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
        (activeDevs7d ?? 0) > 0 ||
        (summary?.requests_7d ?? 0) > 0 ||
        (humanSessions7d ?? 0) > 0 ||
        services.length > 0 ||
        components.length > 0 ||
        silentHarnesses.length > 0,
    };
  }, [adoption.data, gateway24h.data, serviceUsage.data, sessions7d.data]);

  const changeEffectsLoading =
    tablePresence.loading || activeChangeEffects.loading || (hasSessionReview && sessionOutcomes.loading);
  const panelAError =
    tablePresence.error || activeChangeEffects.error || (hasSessionReview ? sessionOutcomes.error : null);
  const workTypesLoading =
    tablePresence.loading || (hasGateResults && (workTypes.loading || nonValueCountsQuery.loading));
  const workTypesError = tablePresence.error || (hasGateResults ? workTypes.error || nonValueCountsQuery.error : null);
  const failureClustersLoading = tablePresence.loading || (hasSessionReview && failureClusters.loading);
  const failureClustersEffectiveError = tablePresence.error || (hasSessionReview ? failureClusters.error : null);
  const failureClustersEffectiveData = presenceReady && !hasSessionReview ? [] : failureClusters.data;
  const benchmarkMetricsLoading = tablePresence.loading || (hasGateResults && benchmarkMetrics.loading);
  const benchmarkMetricsEffectiveError = tablePresence.error || (hasGateResults ? benchmarkMetrics.error : null);
  const benchmarkMetricsEffectiveData = useMemo(
    () => (presenceReady && !hasGateResults ? [] : benchmarkMetrics.data),
    [benchmarkMetrics.data, hasGateResults, presenceReady]
  );

  // Panel (e): Named benchmark capability metrics from eval_run_metrics joined with value_work_types on run_id.
  // E10: when VALUE_SUITES_ONLY is active, exclude metric rows from non-value (guard/diagnostic/targeted/unlabelled) runs.
  const benchmarkMetricRows = useMemo(() => {
    if (presenceReady && !hasGateResults) return [];
    if (benchmarkMetricsEffectiveData === null) return null;

    const chipsBySlug = new Map<string, string[]>();
    if (!workTypeChips.error) {
      for (const chip of workTypeChips.data ?? []) {
        if (chip.suite_slug && Array.isArray(chip.work_types) && chip.work_types.length > 0) {
          chipsBySlug.set(chip.suite_slug, chip.work_types.filter(Boolean));
        }
      }
    }

    const workTypeByRunId = new Map<string, (typeof valueWorkTypeRows)[number]>();
    for (const wt of valueWorkTypeRows) {
      if (wt.run_id) workTypeByRunId.set(wt.run_id, wt);
    }

    type MetricRunPoint = {
      run_id: string;
      gated_at: string;
      avg_score: number;
      trial_count: number;
      verdict: string | null;
      card_verdict: string | null;
      card_better: string | null;
      trustedGate: boolean;
    };

    const grouped = new Map<
      string,
      {
        key: string;
        suiteSlug: string;
        suiteName: string;
        suiteDigest: string | null;
        harness: string | null;
        model: string | null;
        reasoningEffort: string | null;
        variant: string | null;
        metricName: string;
        workTypeTags: string[];
        points: MetricRunPoint[];
      }
    >();

    for (const m of benchmarkMetricsEffectiveData) {
      const wt = workTypeByRunId.get(m.run_id);
      if (VALUE_SUITES_ONLY && !wt) continue;
      const suiteSlug = wt ? wt.suite_slug || wt.suite || m.run_id : m.run_id;
      const suiteName = wt ? (wt.suite ? wt.suite.replace(/^suites\//, '') : suiteSlug) : m.run_id;
      const key = wt
        ? `${suiteSlug}::${wt.suite_digest ?? ''}::${wt.harness ?? ''}::${wt.model ?? ''}::${wt.reasoning_effort ?? ''}::${wt.variant ?? ''}::${m.metric_name}`
        : `run::${m.run_id}::${m.metric_name}`;
      let entry = grouped.get(key);
      if (!entry) {
        entry = {
          key,
          suiteSlug,
          suiteName,
          suiteDigest: wt?.suite_digest ?? null,
          harness: wt?.harness ?? null,
          model: wt?.model ?? null,
          reasoningEffort: wt?.reasoning_effort ?? null,
          variant: wt?.variant ?? null,
          metricName: m.metric_name,
          workTypeTags: wt ? (chipsBySlug.get(wt.suite_slug) ?? []) : [],
          points: [],
        };
        grouped.set(key, entry);
      }
      entry.points.push({
        run_id: m.run_id,
        gated_at: wt?.gated_at ?? '',
        avg_score: m.avg_score,
        trial_count: m.trial_count,
        verdict: wt?.verdict ?? null,
        card_verdict: wt?.card_verdict ?? null,
        card_better: wt?.card_better ?? null,
        trustedGate: Boolean(wt),
      });
    }

    return Array.from(grouped.values())
      .map((g) => {
        const sortedAsc = [...g.points].sort((a, b) => {
          const cmp = a.gated_at.localeCompare(b.gated_at);
          return cmp !== 0 ? cmp : a.run_id.localeCompare(b.run_id);
        });
        const latest = sortedAsc[sortedAsc.length - 1];
        const prev = sortedAsc.length >= 2 ? sortedAsc[sortedAsc.length - 2] : null;
        const delta = prev ? latest.avg_score - prev.avg_score : null;
        const v = latest.trustedGate
          ? gateVerdict({
              verdict: latest.verdict,
              card_verdict: latest.card_verdict,
              card_better: latest.card_better,
            })
          : null;
        const canSayImproved = delta !== null && delta > 0 && (v?.rung === 'better' || v?.rung === 'safe');
        return {
          key: g.key,
          suiteSlug: g.suiteSlug,
          suiteName: g.suiteName,
          suiteDigest: g.suiteDigest,
          harness: g.harness,
          model: g.model,
          reasoningEffort: g.reasoningEffort,
          variant: g.variant,
          metricName: g.metricName,
          workTypeTags: g.workTypeTags,
          sparkline: sortedAsc.map((p) => p.avg_score),
          latest,
          delta,
          canSayImproved,
        };
      })
      .sort((a, b) => {
        const cmp = b.latest.gated_at.localeCompare(a.latest.gated_at);
        return cmp !== 0 ? cmp : a.metricName.localeCompare(b.metricName);
      });
  }, [
    benchmarkMetricsEffectiveData,
    hasGateResults,
    presenceReady,
    valueWorkTypeRows,
    workTypeChips.data,
    workTypeChips.error,
  ]);

  const headlineModel = useMemo(() => {
    const chipsBySlug = new Map<string, string[]>();
    if (!workTypeChips.error) {
      for (const chip of workTypeChips.data ?? []) {
        if (chip.suite_slug && Array.isArray(chip.work_types) && chip.work_types.length > 0) {
          chipsBySlug.set(chip.suite_slug, chip.work_types.filter(Boolean));
        }
      }
    }
    const linkedChangeByRunId = new Map<string, string>();
    for (const r of changeRowsWithOutcomes) {
      if (r.isCausallyLinked && r.gate_run_id && r.change_id && !linkedChangeByRunId.has(r.gate_run_id)) {
        linkedChangeByRunId.set(r.gate_run_id, r.change_id);
      }
    }
    const nonValueCounts =
      presenceReady && !hasGateResults
        ? normalizeNonValueCounts(null)
        : normalizeNonValueCounts(nonValueCountsQuery.data?.[0]);
    return buildValueHeadlineModel({
      gateRows: presenceReady && !hasGateResults ? [] : (workTypes.data ?? []),
      workTypeChipsBySlug: chipsBySlug,
      linkedChangeByRunId,
      nonValueCounts,
      valueSuitesOnly: VALUE_SUITES_ONLY,
      observedUsage: {
        hasAnyActivity: adoptionStats.hasAnyActivity,
        activeDevs7d: adoptionStats.activeDevs7d,
        humanSessions7d: adoptionStats.humanSessions7d,
        sessionsLoading: sessions7d.loading,
        sessionsError: Boolean(sessions7d.error),
        sessionsAsOf: sessions7d.asOf,
        costPerActiveDevDay: adoptionStats.costPerActiveDevDay,
      },
    });
  }, [
    adoptionStats.activeDevs7d,
    adoptionStats.costPerActiveDevDay,
    adoptionStats.hasAnyActivity,
    adoptionStats.humanSessions7d,
    changeRowsWithOutcomes,
    hasGateResults,
    nonValueCountsQuery.data,
    presenceReady,
    sessions7d.asOf,
    sessions7d.error,
    sessions7d.loading,
    workTypeChips.data,
    workTypeChips.error,
    workTypes.data,
  ]);

  const coreAdoptionLoading = adoption.loading || serviceUsage.loading || gateway24h.loading;
  const coreAdoptionError = adoption.error || serviceUsage.error || gateway24h.error;
  const adoptionLoading = coreAdoptionLoading || sessions7d.loading;
  const adoptionError = coreAdoptionError || sessions7d.error;
  const adoptionWarming = adoption.warming || sessions7d.warming;
  const adoptionIsEmpty = !adoptionLoading && !adoptionWarming && !adoptionError && !adoptionStats.hasAnyActivity;
  const changeEffectsIsEmpty =
    !changeEffectsLoading && !activeChangeEffects.warming && !panelAError && changeRowsWithOutcomes.length === 0;
  const workTypesIsEmpty = !workTypesLoading && !workTypes.warming && !workTypesError && suiteCards.length === 0;
  const struggleIsEmpty =
    !failureClustersLoading &&
    !failureClusters.warming &&
    !failureClustersEffectiveError &&
    (failureClustersEffectiveData?.length ?? 0) === 0;
  const metricsIsEmpty =
    !benchmarkMetricsLoading &&
    !benchmarkMetrics.warming &&
    !benchmarkMetricsEffectiveError &&
    (benchmarkMetricRows?.length ?? 0) === 0;

  const renderChangeEffectTable = (rows: typeof changeRowsWithOutcomes) => (
    <div className="w-full overflow-x-auto">
      <Table>
        <TableHeader>
          <TableRow className="bg-muted/35 hover:bg-muted/35">
            <TableHead className="pl-4">Change</TableHead>
            <TableHead>
              <div className="flex flex-wrap items-center gap-1.5">
                <span>Sandbox eval</span>
                <Badge variant="outline" className="text-[10px] font-normal">
                  Causal · Sandbox eval
                </Badge>
              </div>
            </TableHead>
            <TableHead className="pr-4">
              <div className="flex flex-wrap items-center gap-1.5">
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
              ? gateVerdict({
                  verdict: r.verdict,
                  card_verdict: r.card_verdict,
                  card_better: r.card_better,
                  card_costs_more: r.card_costs_more,
                })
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
                <TableCell className="pl-4 align-top whitespace-normal break-words max-w-[260px]">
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
                <TableCell className="align-top whitespace-normal">
                  {r.isCausallyLinked && v ? (
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <StatusBadge tone={v.tone}>{v.label}</StatusBadge>
                        <Badge variant="outline" className="text-[10px]">
                          Causal · Sandbox eval (linked at approval)
                        </Badge>
                      </div>
                      <div className="text-[11px] text-muted-foreground flex flex-wrap gap-x-2.5">
                        {r.delta !== null && hasMixedBasis(r.pass_at_1, r.baseline_pass_at_1, r.delta) ? (
                          <span>{formatSignedPtsOneDecimal(r.delta)} vs baseline (per-task mean)</span>
                        ) : (
                          <span>
                            pass@1 {pct(r.pass_at_1)}
                            {r.delta !== null ? ` (${signed(r.delta)})` : ''}
                          </span>
                        )}
                        <span>{formatSampleSizeLabel(r.tasks, r.valid_trials)}</span>
                        <span>$/pass {costPerPass(r.est_list_cost_per_success)}</span>
                      </div>
                      {rowHasCrossTimeCaveat(r) && (
                        <div
                          className="text-[11px] text-muted-foreground"
                          data-testid={`change-effect-cross-time-${r.gate_run_id}`}
                        >
                          {ON_CHANGE_CROSS_TIME_CAVEAT}
                        </div>
                      )}
                    </div>
                  ) : r.isNonValueLinked ? (
                    <div className="space-y-1" data-testid={`change-effect-non-value-${r.gate_run_id}`}>
                      <StatusBadge tone="neutral">
                        Non-value suite ({escapeInvisibleChars((r.suite_role ?? 'unlabelled').trim() || 'unlabelled')})
                      </StatusBadge>
                      <div className="text-[11px] text-muted-foreground">
                        Excluded from Value page —{' '}
                        <Link to="/evals" className="text-primary underline underline-offset-4 hover:text-primary/80">
                          view in Evaluations
                        </Link>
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
                <TableCell className="pr-4 align-top whitespace-normal">
                  <div className="grid grid-cols-2 xl:grid-cols-4 gap-x-3 gap-y-1.5 text-xs">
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
    </div>
  );

  return (
    <div className="space-y-6">
      <div data-tour="value">
        <PageHeader
          title="Home"
          description="Did your coding-agent harness improve real engineering work — and at what cost?"
          actions={
            <>
              <Button asChild variant="outline" size="sm">
                <Link to="/overview">Ops overview</Link>
              </Button>
              <Button asChild variant="outline" size="sm">
                <Link to="/benchmarks">Create benchmark</Link>
              </Button>
            </>
          }
        />
      </div>

      <Alert className="border-border/80 bg-muted/40">
        <Info className="size-4 text-muted-foreground" />
        <AlertDescription className="text-xs text-muted-foreground leading-relaxed">
          Sandbox eval verdicts compare a change with the current setup on the same tasks, so they measure its effect on
          those tasks. Live before-and-after numbers are{' '}
          <strong className="text-foreground font-semibold">observed</strong> only and may reflect workload or team mix.
        </AlertDescription>
      </Alert>

      {/* O-1: Top business-value headline strip (above Adoption & spend) */}
      <ValueHeadlineCard model={headlineModel} loading={workTypesLoading} />

      {/* Panel (c): Adoption & spend (top panel per N-3) */}
      {adoptionIsEmpty ? (
        <CompactEmptySection
          testId="value-empty-adoption"
          title="Adoption & spend"
          message="No developer activity yet (usage rows arrive ~25–27 min after first request). Share your generated developer guide so your pilot pod can launch with ug claude."
        />
      ) : (
        <Panel
          title="Adoption & spend"
          evidenceChip={
            adoptionStats.partlyPriced ? (
              <EvidenceChip level="Partial" note="some models unpriced" />
            ) : (
              <EvidenceChip level="Observed" />
            )
          }
          description="Active human developers, 7-day sessions, observed gateway list cost per active developer-day, model mix, and 30-day skill & MCP use."
          source="cap_obs.gateway_daily, cap_obs.gateway_cost_daily, cap_obs.gateway_requests, cap_obs.agent_sessions"
          icon={<TrendingUp />}
          iconTone="primary"
          asOf={adoption.asOf ?? sessions7d.asOf}
          refreshing={adoption.refreshing || sessions7d.refreshing}
        >
          <DataState
            data={adoptionStats.hasAnyActivity ? [adoptionStats] : []}
            loading={coreAdoptionLoading || (!adoptionStats.hasAnyActivity && sessions7d.loading)}
            warming={adoptionWarming}
            error={coreAdoptionError || (!adoptionStats.hasAnyActivity ? sessions7d.error : null)}
            empty="No developer activity yet (usage rows arrive ~25–27 min after first request). Share your generated developer guide so your pilot pod can launch with ug claude."
          >
            {() => (
              <div className="space-y-4">
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                  <KpiCard
                    label="Active devs (7d)"
                    value={adoptionStats.activeDevs7d !== null ? count(adoptionStats.activeDevs7d) : null}
                    unknown={adoptionStats.activeDevs7d === null}
                    unknownReason="Active developer count unavailable"
                    sub="Human developers (requester_type = USER)"
                    source="cap_obs.gateway_daily"
                  />
                  <KpiCard
                    label="Sessions (7d)"
                    value={adoptionStats.humanSessions7d !== null ? count(adoptionStats.humanSessions7d) : null}
                    loading={adoptionStats.humanSessions7d === null && sessions7d.loading}
                    unknown={adoptionStats.humanSessions7d === null && !sessions7d.loading}
                    unknownReason="Sessions query unavailable"
                    sub={
                      adoptionStats.humanSessions7d !== null
                        ? sessions7d.error
                          ? 'Showing cached sessions (refresh failed)'
                          : 'Completed & in-flight developer sessions'
                        : sessions7d.loading
                          ? sessions7d.warming
                            ? 'Warming the SQL warehouse…'
                            : 'Loading sessions…'
                          : 'Sessions query unavailable'
                    }
                    source="cap_obs.agent_sessions"
                    asOf={sessions7d.asOf}
                    refreshing={sessions7d.refreshing}
                  />
                  <KpiCard
                    label="Spend / active dev / day"
                    value={adoptionStats.costPerActiveDevDay !== null ? money(adoptionStats.costPerActiveDevDay) : null}
                    unknown={adoptionStats.costPerActiveDevDay === null}
                    unknownReason={
                      adoptionStats.partlyPriced
                        ? 'Observed gateway list cost (7d completed UTC days, partly priced)'
                        : 'Observed gateway list cost (7d completed UTC days)'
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
                    value={adoptionStats.gwSuccessRate !== null ? pct(adoptionStats.gwSuccessRate) : null}
                    unknown={adoptionStats.gwSuccessRate === null}
                    unknownReason={
                      adoptionStats.gwReqs !== null
                        ? `${count(adoptionStats.gwReqs)} requests (24h)`
                        : 'Requests unavailable'
                    }
                    sub={
                      adoptionStats.gwReqs !== null
                        ? `${count(adoptionStats.gwReqs)} requests (24h)`
                        : 'Requests unavailable'
                    }
                    source="cap_obs.gateway_requests"
                  />
                </div>

                {adoptionStats.silentHarnesses.length > 0 && (
                  <AttentionList
                    title="Needs attention"
                    overflowTo="/usage?view=fleet"
                    items={[...adoptionStats.silentHarnesses]
                      .sort((a, b) => b.requests - a.requests)
                      .map(
                        (h, idx): AttentionItemData => ({
                          id: `silent-harness-${h.harness}`,
                          severity: 'caution',
                          rank: idx,
                          sentence: `Sessions not reported by ${escapeInvisibleChars(h.harness)} (${count(h.requests)} requests carry no session id). Requests and active developers still count.`,
                          linkLabel: 'See fleet sessions',
                          to: '/usage?view=fleet',
                        })
                      )}
                  />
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
                          const share = adoptionStats.total30d > 0 ? (c.sessions_30d ?? 0) / adoptionStats.total30d : 0;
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
      )}

      {/* Panel (a): Change, then effect */}
      {changeEffectsIsEmpty ? (
        <CompactEmptySection
          testId="value-empty-change-effects"
          title="Change, then effect"
          message="No applied changes with before/after sessions yet. Apply a change set, let developers run sessions, and review 10 sampled sessions in MLflow (session-review) to see observed Done share and Cost per done session."
        />
      ) : (
        <Panel
          title="Change, then effect"
          description="Applied changes alongside their linked Sandbox eval verdict and 7-day before/after developer sessions."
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
            {(rows) => {
              const evaluatedOrLive = rows.filter(
                (r) =>
                  r.isCausallyLinked ||
                  r.isNonValueLinked ||
                  r.preJudged > 0 ||
                  r.postJudged > 0 ||
                  (r.pre_sessions ?? 0) > 0 ||
                  (r.post_sessions ?? 0) > 0 ||
                  (r.pre_active_devs ?? 0) > 0 ||
                  (r.post_active_devs ?? 0) > 0
              );
              const unevaluatedNoLive = rows.filter((r) => !evaluatedOrLive.includes(r));
              return (
                <div>
                  {evaluatedOrLive.length > 0 && renderChangeEffectTable(evaluatedOrLive)}
                  {unevaluatedNoLive.length > 0 && (
                    <details
                      data-testid="unevaluated-changes-collapse"
                      className={evaluatedOrLive.length > 0 ? 'border-t border-border/60' : undefined}
                    >
                      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-4 py-2.5 text-xs text-muted-foreground hover:bg-muted/30 [&::-webkit-details-marker]:hidden">
                        <span>
                          <span className="font-medium text-foreground">
                            {unevaluatedNoLive.length} {unevaluatedNoLive.length === 1 ? 'change' : 'changes'} not yet
                            evaluated
                          </span>{' '}
                          · no linked verdict and no live session data yet
                        </span>
                        <ChevronDown className="size-3.5 shrink-0" />
                      </summary>
                      <div className="border-t border-border/60">{renderChangeEffectTable(unevaluatedNoLive)}</div>
                    </details>
                  )}
                </div>
              );
            }}
          </DataState>
        </Panel>
      )}

      {/* Panel (b): By work type */}
      {workTypesIsEmpty ? (
        <CompactEmptySection
          testId="value-empty-work-types"
          title="By work type"
          message="No own-work benchmark suites measured yet. Only suites labelled value appear here; build a value suite from your sessions, then click Measure it first."
          action={
            <Link to="/benchmarks" className="font-medium text-primary hover:underline whitespace-nowrap">
              Create benchmark →
            </Link>
          }
        />
      ) : (
        <Panel
          title="By work type"
          description="Pass rate, cost per solved task, sample size (n), and speed on value-labelled suites of your own work (guard and diagnostic suites are shown in Evals)."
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
            empty="No own-work benchmark suites measured yet. Only suites labelled value appear here; build a value suite from your sessions, then click Measure it first."
          >
            {(cards) => (
              <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {cards.map((card) => {
                  const v = gateVerdict({
                    verdict: card.latest.verdict,
                    card_verdict: card.latest.card_verdict,
                    card_better: card.latest.card_better,
                    card_costs_more: card.latest.card_costs_more,
                  });
                  const costsMoreReason = v.costsMore;
                  const measuredTrials = card.latest.valid_trials ?? card.latest.trial_count;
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
                          {card.latest.delta !== null &&
                          hasMixedBasis(card.latest.pass_at_1, card.latest.baseline_pass_at_1, card.latest.delta) ? (
                            <div>
                              <div className="text-lg font-semibold tabular-nums leading-none">
                                {formatSignedPtsOneDecimal(card.latest.delta)}
                              </div>
                              <div className="text-[11px] text-muted-foreground mt-1">
                                {['vs baseline (per-task mean)', formatVerdictBasisDetail(card.latest)]
                                  .filter(Boolean)
                                  .join(' · ')}
                              </div>
                            </div>
                          ) : (
                            <div>
                              <div className="text-lg font-semibold tabular-nums leading-none">
                                {pct(card.latest.pass_at_1)}
                              </div>
                              <div className="text-[11px] text-muted-foreground mt-1">
                                {card.latest.delta !== null
                                  ? `${signed(card.latest.delta)} vs baseline`
                                  : 'no baseline'}
                              </div>
                            </div>
                          )}
                          <Sparkline values={card.sparkline} />
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                          <span>$/pass {costPerPass(card.latest.est_list_cost_per_success)}</span>
                          {card.latest.tasks !== null && card.latest.tasks !== undefined && card.latest.tasks > 0 && (
                            <span>
                              n={count(card.latest.tasks)} {card.latest.tasks === 1 ? 'task' : 'tasks'}
                            </span>
                          )}
                          {measuredTrials !== null && measuredTrials !== undefined && (
                            <span>measured on {count(measuredTrials)} trials</span>
                          )}
                          <span>
                            p50 / p95 {durationSec(card.latest.p50_sec)} / {durationSec(card.latest.p95_sec)}
                          </span>
                          {costsMoreReason && (
                            <Badge
                              variant="outline"
                              title={costsMoreReason}
                              className="bg-warning/15 text-warning-foreground border-warning/35 text-[10px]"
                            >
                              Costs more
                            </Badge>
                          )}
                        </div>
                        {card.latest.sample_seed && card.latest.sample_seed.trim() && (
                          <p className="text-[11px] text-muted-foreground">
                            random sample of your sessions (seed {escapeInvisibleChars(card.latest.sample_seed.trim())})
                          </p>
                        )}
                        {rowHasCrossTimeCaveat(card.latest) && (
                          <p
                            className="text-[11px] text-muted-foreground"
                            data-testid={`work-type-cross-time-${card.latest.run_id}`}
                          >
                            {ON_CHANGE_CROSS_TIME_CAVEAT}
                          </p>
                        )}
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
      )}

      <div className={struggleIsEmpty && metricsIsEmpty ? 'space-y-2.5' : 'grid gap-6 xl:grid-cols-2'}>
        {/* Panel (d): Where agents struggle */}
        {struggleIsEmpty ? (
          <CompactEmptySection
            testId="value-empty-struggle"
            title="Where agents struggle"
            message="No flagged failure clusters yet. Enable cap-session-review once pilot sessions are running to surface loops, tool errors, and credential touches with one-click benchmark creation."
          />
        ) : (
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
        )}

        {/* Panel (e): Your metrics */}
        {metricsIsEmpty ? (
          <CompactEmptySection
            testId="value-empty-metrics"
            title="Your metrics"
            message="No named benchmark metrics recorded yet. Name 1–5 capability metrics in Step 2 of the Benchmarks wizard to track domain-specific pass rates here."
            action={
              <Link to="/benchmarks" className="font-medium text-primary hover:underline whitespace-nowrap">
                Name metrics in Benchmarks
              </Link>
            }
          />
        ) : (
          <Panel
            title="Your metrics"
            description="Custom capability metrics from gated value-suite runs (the overall gate verdict still uses task scores and integrity checks)."
            source="cap_evals.harbor_trials (metric.*)"
            icon={<Target />}
            iconTone="good"
            asOf={benchmarkMetrics.asOf}
            refreshing={benchmarkMetrics.refreshing}
            flush
          >
            <DataState
              data={benchmarkMetricRows}
              loading={benchmarkMetricsLoading}
              warming={benchmarkMetrics.warming}
              error={benchmarkMetricsEffectiveError}
              empty="No named benchmark metrics recorded yet. Name 1–5 capability metrics in Step 2 of the Benchmarks wizard to track domain-specific pass rates here."
              emptyAction={
                <Button asChild size="sm" variant="outline" className="mt-2">
                  <Link to="/benchmarks">Name metrics in Benchmarks</Link>
                </Button>
              }
            >
              {(rows) => (
                <div>
                  <Table>
                    <TableHeader>
                      <TableRow className="bg-muted/35 hover:bg-muted/35">
                        <TableHead className="pl-4">Metric</TableHead>
                        <TableHead>Suite</TableHead>
                        <TableHead className="text-right">Score</TableHead>
                        <TableHead className="pr-4 text-right">Change</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((m) => {
                        const pp = m.delta !== null ? m.delta * 100 : null;
                        const ppText = pp !== null ? `${pp > 0 ? '+' : ''}${pp.toFixed(1)} pp` : null;
                        const changeLabel =
                          ppText === null
                            ? '—'
                            : m.canSayImproved
                              ? `improved ${ppText} (n=${count(m.latest.trial_count)})`
                              : `${ppText} — measured on ${count(m.latest.trial_count)} trials`;
                        const slotParts = [
                          m.harness ? escapeInvisibleChars(m.harness) : null,
                          m.model ? escapeInvisibleChars(shortModel(m.model)) : null,
                          m.reasoningEffort ? escapeInvisibleChars(m.reasoningEffort) : null,
                          m.variant ? escapeInvisibleChars(m.variant) : null,
                        ].filter(Boolean);
                        return (
                          <TableRow key={m.key}>
                            <TableCell className="pl-4 align-top">
                              <div className="font-mono text-xs font-medium text-foreground">
                                {escapeInvisibleChars(m.metricName)}
                              </div>
                            </TableCell>
                            <TableCell className="align-top">
                              <div className="text-xs text-foreground">{escapeInvisibleChars(m.suiteName)}</div>
                              {slotParts.length > 0 && (
                                <div className="mt-0.5 font-mono text-[11px] text-muted-foreground">
                                  {slotParts.join(' · ')}
                                </div>
                              )}
                              {m.workTypeTags.length > 0 && (
                                <div className="mt-1 flex flex-wrap gap-1">
                                  {m.workTypeTags.map((wt) => (
                                    <Badge key={wt} variant="secondary" className="text-[10px] font-mono">
                                      {escapeInvisibleChars(wt)}
                                    </Badge>
                                  ))}
                                </div>
                              )}
                            </TableCell>
                            <TableCell className="text-right align-top tabular-nums">
                              <div className="flex items-center justify-end gap-2">
                                <Sparkline values={m.sparkline} />
                                <span className="text-xs font-semibold">
                                  {pct(m.latest.avg_score)} (n={count(m.latest.trial_count)})
                                </span>
                              </div>
                            </TableCell>
                            <TableCell className="pr-4 text-right align-top text-xs tabular-nums text-muted-foreground">
                              {changeLabel}
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                  <p className="border-t border-border/60 px-4 py-2 text-[11px] text-muted-foreground">
                    Hack marks made in review after a run was gated apply from that run&apos;s next gate.
                  </p>
                </div>
              )}
            </DataState>
          </Panel>
        )}
      </div>
    </div>
  );
}
