import { useEffect, useMemo, useState } from 'react';
import { Badge, Button } from '@databricks/appkit-ui/react';
import { SourceInfoPopover, SwrBadge } from '@/components/ui';
import { AttentionList } from '@/components/kit/AttentionList';
import { SectionEvidenceHeader } from '@/components/kit/EvidenceChip';
import { KitBanner } from '@/components/kit/KitBanner';
import { KitStat, KitStatStrip } from '@/components/kit/KitStat';
import { expandDailyChangeMarkers, HomeSpendCard, isSpendCardLoading } from '@/components/HomeSpendCard';
import { plainUsageError } from '@/components/UsageWorkbench';
import { ValueHeadlineCard, type HomeWorkTypeBar } from '@/components/ValueHeadlineCard';
import {
  buildHomeAttentionItems,
  classifyCheckError,
  summarizeAttentionChecks,
  type AttentionCheckStatus,
  type HomeAttentionCheck,
} from '@/lib/home-attention';
import { useCatalogAndEnvParams, useCatalogParams } from '@/lib/kit';
import { isAuthFailure } from '@/lib/swr-cache';
import { formatMetricCiSummary, metricToneClass, type GateMetricCiRow } from '@/lib/metric-cis';
import { useSwrAnalyticsQuery, useSwrJson, type SwrAnalyticsQueryResult, type SwrResult } from '@/lib/swr-query';
import {
  buildValueHeadlineModel,
  splitValueAttempts,
  hasRecordedSampleSeed,
  isValueSuiteRole,
  normalizeNonValueCounts,
  VALUE_SUITES_ONLY,
} from '@/lib/value-headline';
import { buildValueStatement, evaluateValueStatementD6, selectValueStatementSelection } from '@/lib/value-statement';
import { count, escapeInvisibleChars, gateVerdict, money, pct, shortModel } from '@/lib/format';
import { shouldSuppressReplayEffectFigure } from '../../../shared/mcp-replay';
import type { ChangeList } from '@/lib/types';
import { cn } from '@/lib/utils';
import type { AppActionsStatusResponse } from '../../../shared/action-types';
import type { ReviewSummaryResponse } from '../../../shared/review-types';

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

function humanSessionCount(rows: SwrResult<'fleet_sessions_fast'> | null) {
  if (!Array.isArray(rows) || !rows.length) return null;
  let total = 0;
  for (const row of rows) {
    if (!row?.requester_type || !Number.isSafeInteger(row.sessions) || row.sessions <= 0) return null;
    if (row.requester_type === 'USER') total += row.sessions;
  }
  return total;
}

function readable<T>(query: SwrAnalyticsQueryResult<T>) {
  if (isAuthFailure(query.error, query.errorCode)) {
    return {
      ...query,
      data: null,
      asOf: null,
      isStale: false,
      loading: false,
      warming: false,
      error: query.error || 'Access denied.',
    };
  }
  return query;
}

// Remember only whether this mount has revealed the strip. Never keep a
// second copy of query results across retries or access changes.
function useInitialStatsLoading(pending: boolean) {
  const [open, setOpen] = useState(!pending);
  useEffect(() => {
    if (open) return;
    const timer = setTimeout(() => setOpen(true), 12_000);
    return () => clearTimeout(timer);
  }, [open]);
  if (!pending && !open) setOpen(true);
  return pending && !open;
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
  const hasGateMetricResults = presenceReady && presentTables.has('harbor_gate_metric_results');
  const hasBenchmarkExamples = presenceReady && presentTables.has('benchmark_examples');
  const hasCiRunsChangeId = presenceReady && presentTables.has('ci_runs_change_id');

  const changeEffects = useSwrAnalyticsQuery('value_change_effects', catalogAndEnvParams, {
    autoStart: hasCiRunsChangeId,
  });
  const changeEffectsUnlinked = useSwrAnalyticsQuery('value_change_effects_unlinked', params, {
    autoStart: presenceReady && !hasCiRunsChangeId,
  });
  const activeChangeEffects = hasCiRunsChangeId ? changeEffects : changeEffectsUnlinked;
  const workTypes = useSwrAnalyticsQuery('value_work_types', params, { autoStart: hasGateResults });
  const nonValueCountsQuery = useSwrAnalyticsQuery('value_non_value_counts', params, { autoStart: hasGateResults });
  const workTypeChips = useSwrAnalyticsQuery('value_work_type_chips', params, { autoStart: hasBenchmarkExamples });
  const adoption = readable(useSwrAnalyticsQuery('home_adoption_7d', params));
  const serviceUsage = useSwrAnalyticsQuery('service_usage_7d', params);
  const serviceUsageDaily = useSwrAnalyticsQuery('service_usage_daily_7d', params);
  const changeMarkersDaily = useSwrAnalyticsQuery('change_markers_daily', params);
  const gateway24h = readable(useSwrAnalyticsQuery('gateway_24h', params));
  const sessions7d = readable(useSwrAnalyticsQuery('sessions_7d', params));
  const tracePending = sessions7d.loading || sessions7d.isStale || (!sessions7d.error && sessions7d.data === null);
  const traceCount = humanSessionCount(sessions7d.data);
  const tracesMissing = !tracePending && (Boolean(sessions7d.error) || traceCount === null);

  // Only use rows the scoped query hook still exposes. A failed trace read
  // never authorizes recovering old data directly from browser storage.
  const needGateway = tracesMissing && traceCount === null;
  const fastSessions = readable(useSwrAnalyticsQuery('fleet_sessions_fast', params, { autoStart: needGateway }));
  const gatewayCount = needGateway && !fastSessions.error ? humanSessionCount(fastSessions.data) : null;
  const provisional = gatewayCount !== null && gatewayCount > 0;
  const displayedSessions = traceCount ?? (provisional ? gatewayCount : null);
  const sessionSource = provisional ? fastSessions : sessions7d;
  // AppKit's idle frame has neither rows nor a loading flag. Include it
  // when the fallback first becomes eligible, without restarting the wait.
  const adoptionPending = adoption.data === null && !adoption.error;
  const gatewayPending = gateway24h.data === null && !gateway24h.error;
  const sessionLoading = tracePending || (needGateway && fastSessions.data === null && !fastSessions.error);
  const sessionsPending = displayedSessions === null && sessionLoading;
  const statsPending = adoptionPending || gatewayPending || sessionsPending;
  const waiting = useInitialStatsLoading(statsPending);
  const warming = adoption.warming || gateway24h.warming || sessions7d.warming || (needGateway && fastSessions.warming);
  const traceChecksUnavailable = tracesMissing || tracePending;
  const verifiedSessions = traceChecksUnavailable ? null : traceCount;
  const failureClusters = useSwrAnalyticsQuery('session_failure_clusters', params, { autoStart: hasSessionReview });
  const benchmarkMetrics = useSwrAnalyticsQuery('eval_run_metrics', params, { autoStart: hasGateResults });
  const gateMetricCis = useSwrAnalyticsQuery('eval_gate_metric_cis', params, { autoStart: hasGateMetricResults });
  const driftLatest = useSwrAnalyticsQuery('drift_check_latest', params);

  // Needs-attention JSON checks (approvals waiting + daily eval spend cap).
  // Per-check status is tracked explicitly so failures or permission denials never produce a false all-clear.
  const changeSetsList = useSwrJson<ChangeList>('/api/cc/change-sets', 'cc_change_sets');
  const actionsStatus = useSwrJson<AppActionsStatusResponse>('/api/cc/actions/status', 'cc_actions_status');
  const reviewSummaryRes = useSwrJson<ReviewSummaryResponse>('/api/cc/review/summary', 'cc_review_summary');

  const changeRows = useMemo(() => {
    const rows = activeChangeEffects.data ?? [];
    return rows.map((r) => {
      const isLinkedGateRow = Boolean(r.verdict_id && r.gate_run_id && r.verdict_id === r.gate_run_id && r.verdict);
      const isCausallyLinked = isLinkedGateRow && isValueSuiteRole(r.suite_role, VALUE_SUITES_ONLY);
      return {
        ...r,
        isCausallyLinked,
      };
    });
  }, [activeChangeEffects.data]);

  // E10: defensively filter workTypes rows to value suites only (matching value_work_types.obo.sql WHERE suite_role = 'value').
  const allValueAttempts = useMemo(() => {
    const rows = presenceReady && !hasGateResults ? [] : (workTypes.data ?? []);
    return rows.filter((r) => isValueSuiteRole(r.suite_role, VALUE_SUITES_ONLY));
  }, [hasGateResults, presenceReady, workTypes.data]);

  const { completed: valueWorkTypeRows, warnings: unfinishedAttempts } = useMemo(
    () => splitValueAttempts(allValueAttempts),
    [allValueAttempts]
  );

  // Work-type chips by suite slug (approver-only table; degrade cleanly if unreadable).
  const chipsBySlug = useMemo(() => {
    const map = new Map<string, string[]>();
    if (!workTypeChips.error) {
      for (const chip of workTypeChips.data ?? []) {
        if (chip.suite_slug && Array.isArray(chip.work_types) && chip.work_types.length > 0) {
          map.set(chip.suite_slug, chip.work_types.filter(Boolean));
        }
      }
    }
    return map;
  }, [workTypeChips.data, workTypeChips.error]);

  // Latest work-type bars for the measured Home hero right panel (up to 4 bars).
  // WP0.2: exclude suites whose latest gated run has no recorded sample_seed.
  const workTypeBars = useMemo<HomeWorkTypeBar[]>(() => {
    if (presenceReady && !hasGateResults) return [];
    const bySuite = new Map<string, typeof valueWorkTypeRows>();
    for (const r of valueWorkTypeRows) {
      const suiteKey = r.suite ?? '';
      const list = bySuite.get(suiteKey) ?? [];
      list.push(r);
      bySuite.set(suiteKey, list);
    }
    const items: HomeWorkTypeBar[] = [];
    for (const [suite, runs] of bySuite.entries()) {
      const sortedDesc = [...runs].sort((a, b) => b.gated_at.localeCompare(a.gated_at));
      const latest = sortedDesc[0];
      if (VALUE_SUITES_ONLY && !hasRecordedSampleSeed(latest.sample_seed)) continue;
      if (shouldSuppressReplayEffectFigure(null, null, gateVerdict(latest).rung)) continue;
      const tags = Array.from(new Set(runs.flatMap((x) => chipsBySlug.get(x.suite_slug) ?? []))).filter(Boolean);
      const displayName = suite.replace(/^suites\//, '') || 'unknown';
      items.push({
        suite,
        label: tags.length > 0 ? tags.join(' / ') : displayName,
        passAt1: latest.pass_at_1,
        baselinePassAt1: latest.baseline_pass_at_1 ?? null,
        delta: latest.delta ?? null,
        ciLow: latest.ci_low ?? null,
        ciHigh: latest.ci_high ?? null,
        mde: latest.mde ?? null,
        tasks: latest.tasks ?? null,
        gatedAt: latest.gated_at,
        hasWorkTypeChips: tags.length > 0,
        passAt1Basis: latest.pass_at_1_basis ?? null,
      });
    }
    return items.sort((a, b) => {
      if (a.hasWorkTypeChips !== b.hasWorkTypeChips) return a.hasWorkTypeChips ? -1 : 1;
      return b.gatedAt.localeCompare(a.gatedAt);
    });
  }, [chipsBySlug, hasGateResults, presenceReady, valueWorkTypeRows]);

  // Adoption & spend aggregation (numeric SQL columns are coerced once at useSwrAnalyticsQuery).
  const adoptionStats = useMemo(() => {
    const rows = adoption.data ?? [];
    const summary = rows.find((r) => r.kind === 'summary');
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
      }))
      .sort((a, b) => b.requests - a.requests);

    const gwRows = gateway24h.data;
    let gwReqsSum = 0;
    let gwSucc = 0;
    let lastRequestAt: string | null = null;
    for (const r of gwRows ?? []) {
      gwReqsSum += r.requests ?? 0;
      gwSucc += r.succeeded ?? 0;
      if (r.last_request_at && (!lastRequestAt || r.last_request_at > lastRequestAt)) {
        lastRequestAt = r.last_request_at;
      }
    }
    const gwReqs = gwRows?.length ? gwReqsSum : null;
    const gwSuccessRate = gwReqs !== null && gwReqs > 0 ? gwSucc / gwReqs : null;

    const unpricedCostRows7d = summary?.unpriced_cost_rows_7d ?? 0;
    const unpricedModels = unpricedCostRows7d > 0;
    const pricedDevDays7d = summary?.priced_dev_days_7d ?? 0;
    const activeDevDays7d = summary?.active_dev_days_7d ?? 0;
    const costPerActiveDevDay = summary?.cost_per_active_dev_day ?? null;
    const partlyPriced =
      costPerActiveDevDay !== null && (unpricedModels || (pricedDevDays7d > 0 && pricedDevDays7d < activeDevDays7d));
    const activeDevs7d = summary?.active_devs_7d ?? null;
    const services = serviceUsage.data ?? [];

    return {
      activeDevs7d,
      costPerActiveDevDay,
      partlyPriced,
      unpricedModels,
      gwSuccessRate,
      gwReqs,
      lastRequestAt,
      silentHarnesses,
      services,
      hasAnyActivity:
        (activeDevs7d ?? 0) > 0 ||
        (summary?.requests_7d ?? 0) > 0 ||
        (gwReqs ?? 0) > 0 ||
        (displayedSessions ?? 0) > 0 ||
        services.length > 0 ||
        silentHarnesses.length > 0,
    };
  }, [adoption.data, gateway24h.data, serviceUsage.data, displayedSessions]);
  const missingSessionEvidence = tracesMissing && !sessions7d.error;
  const missingSummary = !adoption.loading && !adoption.error && adoptionStats.activeDevs7d === null;

  const workTypesLoading =
    tablePresence.loading || (hasGateResults && (workTypes.loading || nonValueCountsQuery.loading));
  const workTypesError = tablePresence.error || (hasGateResults ? workTypes.error || nonValueCountsQuery.error : null);
  const benchmarkMetricsLoading = tablePresence.loading || (hasGateResults && benchmarkMetrics.loading);
  const benchmarkMetricsEffectiveError = tablePresence.error || (hasGateResults ? benchmarkMetrics.error : null);
  const benchmarkMetricsEffectiveData = useMemo(
    () => (presenceReady && !hasGateResults ? [] : benchmarkMetrics.data),
    [benchmarkMetrics.data, hasGateResults, presenceReady]
  );

  // Named benchmark capability metrics from eval_run_metrics joined with value_work_types on run_id.
  // E10 + WP0.2: when VALUE_SUITES_ONLY is active, exclude metric rows from non-value runs and
  // from value-labelled suites without a recorded sample_seed.
  const benchmarkMetricRows = useMemo(() => {
    if (presenceReady && !hasGateResults) return [];
    if (benchmarkMetricsEffectiveData === null) return null;

    const latestBySuite = new Map<string, (typeof allValueAttempts)[number]>();
    for (const wt of allValueAttempts) {
      const key = wt.suite ?? wt.suite_slug;
      const prev = latestBySuite.get(key);
      if (!prev || wt.gated_at.localeCompare(prev.gated_at) > 0) {
        latestBySuite.set(key, wt);
      }
    }
    const seededSuiteKeys = new Set<string>();
    for (const [key, latest] of latestBySuite.entries()) {
      if (!VALUE_SUITES_ONLY || hasRecordedSampleSeed(latest.sample_seed)) {
        seededSuiteKeys.add(key);
      }
    }

    const workTypeByRunId = new Map<string, (typeof allValueAttempts)[number]>();
    for (const wt of allValueAttempts) {
      const key = wt.suite ?? wt.suite_slug;
      if (VALUE_SUITES_ONLY && (!hasRecordedSampleSeed(wt.sample_seed) || !seededSuiteKeys.has(key))) continue;
      if (wt.run_id) workTypeByRunId.set(wt.run_id, wt);
    }

    type MetricRunPoint = {
      run_id: string;
      gated_at: string;
      avg_score: number;
      trial_count: number;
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
          prev,
        };
      })
      .sort((a, b) => {
        const cmp = b.latest.gated_at.localeCompare(a.latest.gated_at);
        return cmp !== 0 ? cmp : a.metricName.localeCompare(b.metricName);
      });
  }, [benchmarkMetricsEffectiveData, chipsBySlug, hasGateResults, presenceReady, allValueAttempts]);

  const metricCiByRunAndName = useMemo(() => {
    const map = new Map<string, GateMetricCiRow>();
    if (!hasGateMetricResults || gateMetricCis.error) return map;
    for (const row of gateMetricCis.data ?? []) {
      map.set(`${row.run_id}::${row.metric_name}`, row);
    }
    return map;
  }, [gateMetricCis.data, gateMetricCis.error, hasGateMetricResults]);

  const headlineModel = useMemo(() => {
    const linkedChangeByRunId = new Map<string, string>();
    for (const r of changeRows) {
      if (r.isCausallyLinked && r.gate_run_id && r.change_id && !linkedChangeByRunId.has(r.gate_run_id)) {
        linkedChangeByRunId.set(r.gate_run_id, r.change_id);
      }
    }
    const nonValueCounts =
      presenceReady && hasGateResults && !nonValueCountsQuery.error && (nonValueCountsQuery.data?.length ?? 0) > 0
        ? normalizeNonValueCounts(nonValueCountsQuery.data![0])
        : null;
    return buildValueHeadlineModel({
      gateRows: valueWorkTypeRows,
      workTypeChipsBySlug: chipsBySlug,
      linkedChangeByRunId,
      nonValueCounts,
      observedUsage: {
        hasAnyActivity: adoptionStats.hasAnyActivity,
        activeDevs7d: adoptionStats.activeDevs7d,
        humanSessions7d: verifiedSessions,
        sessionsLoading: tracePending,
        sessionsAsOf: sessions7d.asOf,
        costPerActiveDevDay: adoptionStats.costPerActiveDevDay,
      },
    });
  }, [
    adoptionStats.activeDevs7d,
    adoptionStats.costPerActiveDevDay,
    adoptionStats.hasAnyActivity,
    verifiedSessions,
    changeRows,
    chipsBySlug,
    hasGateResults,
    nonValueCountsQuery.data,
    nonValueCountsQuery.error,
    presenceReady,
    sessions7d.asOf,
    tracePending,
    valueWorkTypeRows,
  ]);

  const attentionItems = useMemo(() => {
    const spendCap =
      actionsStatus.data && !actionsStatus.error && !actionsStatus.data.problem && actionsStatus.data.auditTableReady
        ? {
            dailyUsdCap: actionsStatus.data.dailyUsdCap,
            dailySpentUsd: actionsStatus.data.dailySpentUsd,
          }
        : null;
    const pendingChanges =
      changeSetsList.data && !changeSetsList.error && !changeSetsList.data.problem
        ? changeSetsList.data.changes.map((c) => ({ id: c.id, status: c.status }))
        : [];
    const clusters = presenceReady && hasSessionReview && !failureClusters.error ? (failureClusters.data ?? []) : [];
    const driftRows = !driftLatest.error ? (driftLatest.data ?? []) : [];
    const reviewSummary =
      reviewSummaryRes.data && !reviewSummaryRes.error && typeof reviewSummaryRes.data.queue === 'string'
        ? reviewSummaryRes.data
        : null;

    return buildHomeAttentionItems({
      services: serviceUsage.error ? [] : adoptionStats.services,
      changes: tablePresence.error || activeChangeEffects.error ? [] : changeRows,
      sessions: traceChecksUnavailable ? [] : (sessions7d.data ?? []),
      failureClusters: clusters,
      driftRows,
      pendingChanges,
      spendCap,
      silentHarnesses: adoption.error ? [] : adoptionStats.silentHarnesses,
      reviewSummary,
    });
  }, [
    actionsStatus.data,
    actionsStatus.error,
    activeChangeEffects.error,
    adoption.error,
    adoptionStats.services,
    adoptionStats.silentHarnesses,
    changeRows,
    changeSetsList.data,
    changeSetsList.error,
    driftLatest.data,
    driftLatest.error,
    failureClusters.data,
    failureClusters.error,
    hasSessionReview,
    presenceReady,
    reviewSummaryRes.data,
    reviewSummaryRes.error,
    serviceUsage.error,
    sessions7d.data,
    traceChecksUnavailable,
    tablePresence.error,
  ]);

  const attentionChecks = useMemo<HomeAttentionCheck[]>(() => {
    const sqlStatus = (q: {
      data: unknown;
      loading: boolean;
      error: string | null;
      errorCode?: string | null;
    }): AttentionCheckStatus => {
      if (q.error) return classifyCheckError(q.error, q.errorCode);
      if (q.loading) return 'loading';
      return q.data === null ? 'failed' : 'ok';
    };

    const spendCapStatus: AttentionCheckStatus = actionsStatus.error
      ? classifyCheckError(actionsStatus.error)
      : actionsStatus.loading
        ? 'loading'
        : !actionsStatus.data
          ? 'failed'
          : actionsStatus.data.problem
            ? classifyCheckError(actionsStatus.data.problem)
            : !actionsStatus.data.auditTableReady
              ? 'failed'
              : 'ok';

    const approvalsStatus: AttentionCheckStatus = changeSetsList.error
      ? classifyCheckError(changeSetsList.error)
      : changeSetsList.loading
        ? 'loading'
        : !changeSetsList.data
          ? 'failed'
          : changeSetsList.data.problem
            ? classifyCheckError(changeSetsList.data.problem)
            : 'ok';

    const changesStatus: AttentionCheckStatus = tablePresence.error
      ? classifyCheckError(tablePresence.error, tablePresence.errorCode)
      : tablePresence.loading
        ? 'loading'
        : !presenceReady
          ? 'failed'
          : sqlStatus(activeChangeEffects);

    const sessionsStatus: AttentionCheckStatus = sessions7d.error
      ? classifyCheckError(sessions7d.error, sessions7d.errorCode)
      : tablePresence.error
        ? classifyCheckError(tablePresence.error, tablePresence.errorCode)
        : hasSessionReview && failureClusters.error
          ? classifyCheckError(failureClusters.error, failureClusters.errorCode)
          : tracePending || tablePresence.loading || (hasSessionReview && failureClusters.loading)
            ? 'loading'
            : missingSessionEvidence || !presenceReady || (hasSessionReview && failureClusters.data === null)
              ? 'failed'
              : 'ok';

    return [
      { id: 'drift', label: 'workspace drift', status: sqlStatus(driftLatest) },
      { id: 'spend_cap', label: 'spend cap', status: spendCapStatus },
      { id: 'approvals', label: 'approvals', status: approvalsStatus },
      { id: 'rate_limits', label: 'rate limits', status: sqlStatus(serviceUsage) },
      { id: 'changes', label: 'changes', status: changesStatus },
      {
        id: 'sessions',
        label: missingSessionEvidence ? 'sessions (trace data unavailable)' : 'sessions',
        status: sessionsStatus,
      },
      { id: 'silent_harnesses', label: 'silent harnesses', status: missingSummary ? 'failed' : sqlStatus(adoption) },
    ];
  }, [
    actionsStatus.data,
    actionsStatus.error,
    actionsStatus.loading,
    activeChangeEffects,
    adoption,
    changeSetsList.data,
    changeSetsList.error,
    changeSetsList.loading,
    driftLatest,
    failureClusters.data,
    failureClusters.error,
    failureClusters.errorCode,
    failureClusters.loading,
    hasSessionReview,
    missingSessionEvidence,
    missingSummary,
    presenceReady,
    serviceUsage,
    sessions7d.error,
    sessions7d.errorCode,
    tracePending,
    tablePresence.error,
    tablePresence.errorCode,
    tablePresence.loading,
  ]);

  const attentionCheckSummary = useMemo(() => summarizeAttentionChecks(attentionChecks), [attentionChecks]);

  // Recreating identical parameters does not restart an AppKit request.
  function handleRetrySql() {
    for (const query of [
      tablePresence,
      workTypes,
      nonValueCountsQuery,
      adoption,
      serviceUsage,
      serviceUsageDaily,
      gateway24h,
      benchmarkMetrics,
      driftLatest,
      activeChangeEffects,
      failureClusters,
      ...(needGateway ? [fastSessions] : []),
    ]) {
      if (query.error && !query.refreshing) void query.revalidate?.();
    }
    if (sessions7d.error && !sessions7d.refreshing) void sessions7d.revalidate?.();
  }

  function handleRetryUnchecked() {
    for (const check of attentionChecks) {
      if (check.status !== 'failed' && check.status !== 'not_permitted') continue;
      if (check.id === 'spend_cap') actionsStatus.reload();
      if (check.id === 'approvals') changeSetsList.reload();
    }
    if (missingSummary && !adoption.refreshing) void adoption.revalidate?.();
    if (missingSessionEvidence && !sessions7d.refreshing) void sessions7d.revalidate?.();
    handleRetrySql();
  }

  const coreAdoptionLoading = adoption.loading || serviceUsage.loading || gateway24h.loading;
  const coreAdoptionError = [adoption.error, serviceUsage.error, gateway24h.error].filter(Boolean).join(' · ');
  const spendCardLoading = isSpendCardLoading(serviceUsageDaily, serviceUsage);
  const spendCardError = serviceUsageDaily.error && serviceUsage.error ? serviceUsage.error : null;
  const changeDates = useMemo(
    () => expandDailyChangeMarkers(changeMarkersDaily.error ? null : changeMarkersDaily.data),
    [changeMarkersDaily.data, changeMarkersDaily.error]
  );

  // 4c S2: consolidate failed Home SQL query groups into ONE error banner with one Retry and raw details behind a disclosure.
  const homeErrorGroup = useMemo(() => {
    const failed: Array<{ id: string; label: string; raw: string }> = [];
    if (workTypesError) failed.push({ id: 'value_runs', label: 'value evaluations', raw: workTypesError });
    if (coreAdoptionError) failed.push({ id: 'adoption', label: 'adoption and spend', raw: coreAdoptionError });
    if (sessions7d.error) failed.push({ id: 'sessions', label: 'session trace checks', raw: sessions7d.error });
    if (needGateway && fastSessions.error) {
      failed.push({ id: 'gateway_sessions', label: 'Gateway session IDs', raw: fastSessions.error });
    }
    if (spendCardError && !coreAdoptionError) {
      failed.push({ id: 'gateway_activity', label: 'gateway activity', raw: spendCardError });
    }
    if (
      benchmarkMetricsEffectiveError &&
      !(tablePresence.error && benchmarkMetricsEffectiveError === tablePresence.error)
    ) {
      failed.push({ id: 'metrics', label: 'named metrics', raw: benchmarkMetricsEffectiveError });
    }
    return failed;
  }, [
    benchmarkMetricsEffectiveError,
    coreAdoptionError,
    needGateway,
    fastSessions.error,
    sessions7d.error,
    spendCardError,
    tablePresence.error,
    workTypesError,
  ]);

  const onlyTraceError = homeErrorGroup.length === 1 && homeErrorGroup[0].id === 'sessions';
  const silentNamesText = useMemo(() => {
    const names = adoptionStats.silentHarnesses.slice(0, 2).map((h) => escapeInvisibleChars(h.harness));
    if (names.length === 0) return '';
    if (names.length === 1) return names[0];
    if (adoptionStats.silentHarnesses.length === 2) return `${names[0]} and ${names[1]}`;
    return `${names[0]}, ${names[1]} and ${adoptionStats.silentHarnesses.length - 2} more`;
  }, [adoptionStats.silentHarnesses]);

  const sessionNote = [
    provisional ? 'Provisional count from Gateway session IDs for human users over the last 7 days.' : null,
    traceChecksUnavailable && displayedSessions !== null && !provisional
      ? sessions7d.error
        ? 'Showing cached sessions (refresh failed)'
        : 'Showing cached sessions from the last successful check.'
      : null,
    tracesMissing ? 'Trace checks unavailable.' : null,
    silentNamesText
      ? `Partial coverage because ${silentNamesText} ${adoptionStats.silentHarnesses.length === 1 ? "doesn't" : "don't"} report session IDs.`
      : null,
  ]
    .filter(Boolean)
    .join(' ');

  const spendUnknownReason =
    adoption.error || adoptionStats.activeDevs7d === null
      ? 'Spend query unavailable'
      : 'No priced cost rows in the last 7 days';

  const spendSubLine = adoptionStats.partlyPriced
    ? `List price, partly priced with ${adoptionStats.unpricedModels ? 'some models unpriced' : 'some developer-days unpriced'}. Billing lags about a day.`
    : 'List price. Billing lags about a day.';

  const showMetricsSection =
    !benchmarkMetricsLoading &&
    !benchmarkMetricsEffectiveError &&
    benchmarkMetricRows !== null &&
    benchmarkMetricRows.length > 0;

  const statementSelection = useMemo(() => selectValueStatementSelection(valueWorkTypeRows), [valueWorkTypeRows]);
  const primaryStatementRow = statementSelection.primaryRow;
  const valueStatementD6 = useMemo(
    () =>
      evaluateValueStatementD6(primaryStatementRow, {
        loading: workTypesLoading,
        failed: Boolean(workTypesError),
      }),
    [primaryStatementRow, workTypesError, workTypesLoading]
  );
  const valueStatementDoc = useMemo(
    () =>
      primaryStatementRow && valueStatementD6.eligible
        ? buildValueStatement(primaryStatementRow, {
            otherSeededSuitesCount: statementSelection.otherSeededSuitesCount,
          })
        : null,
    [primaryStatementRow, statementSelection.otherSeededSuitesCount, valueStatementD6.eligible]
  );

  return (
    <div className="space-y-7">
      {/* 1. Hero Value card (unmeasured with 3-step progress, or measured with work-type bars) */}
      <div data-tour="value">
        {!workTypesError &&
          unfinishedAttempts.map(({ attempt, previous }) => (
            <div
              key={attempt.run_id}
              role="status"
              data-testid="value-incomplete-attempt"
              className="mb-3 rounded-lg border border-warning-line bg-warning-subtle p-3 text-sm"
            >
              <strong>{escapeInvisibleChars(attempt.suite_slug)} · Latest attempt incomplete</strong>
              <p>
                {escapeInvisibleChars(attempt.run_id)} · {attempt.gated_at}
              </p>
              <p>
                {previous
                  ? `Last completed result for this suite (${escapeInvisibleChars(previous.run_id)}, ${previous.gated_at}).`
                  : 'No completed result for this suite.'}
              </p>
            </div>
          ))}
        <ValueHeadlineCard
          model={headlineModel}
          loading={workTypesLoading}
          sessions7dCount={verifiedSessions}
          sessionsLoading={tracePending}
          sessionsFailed={Boolean(sessions7d.error)}
          valueRunsFailed={Boolean(workTypesError)}
          onRetryValueRuns={handleRetrySql}
          workTypeBars={workTypeBars}
          valueStatementD6={valueStatementD6}
          valueStatement={valueStatementDoc}
        />
      </div>

      {/* Single consolidated error banner for failed Home query groups (4c S2, kit §8.2) */}
      {homeErrorGroup.length > 0 && (
        <div data-testid="home-error-banner">
          <KitBanner
            variant={onlyTraceError && displayedSessions !== null ? 'caution' : 'risk'}
            title={
              onlyTraceError
                ? 'Session trace checks unavailable.'
                : `Couldn't load: ${homeErrorGroup.map((g) => g.label).join(', ')}.`
            }
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={onlyTraceError ? () => void sessions7d.revalidate?.() : handleRetrySql}
                disabled={onlyTraceError && sessions7d.refreshing}
              >
                {onlyTraceError ? 'Retry traces' : 'Retry'}
              </Button>
            }
          >
            {onlyTraceError && provisional && (
              <p>
                The session count uses Gateway session IDs. Tool activity and error checks need access to the configured
                trace source.
              </p>
            )}
            <details data-testid="home-error-details" className="text-xs break-words">
              <summary className="cursor-pointer font-medium">Show technical details</summary>
              <ul className="mt-1.5 space-y-1 font-mono text-xs">
                {homeErrorGroup.map((g) => (
                  <li key={g.id}>
                    {g.label}: {g.raw}
                  </li>
                ))}
              </ul>
            </details>
          </KitBanner>
        </div>
      )}

      {/* 2. Adoption and spend: 4 headline stats on the page background (no card wrapper, one ⓘ for the group per 4c S4) */}
      <section aria-label="Adoption and spend" data-testid="home-adoption-section" className="space-y-4">
        <SectionEvidenceHeader
          title="Adoption and spend"
          evidence="Observed"
          source={
            'cap_obs.gateway_daily, cap_obs.gateway_cost_daily, cap_obs.gateway_requests' +
            (provisional ? '' : ', cap_obs.agent_sessions')
          }
          updatedAt={waiting ? null : adoptionStats.lastRequestAt}
          freshness={waiting ? null : (adoption.asOf ?? gateway24h.asOf ?? sessionSource.asOf)}
          action={
            statsPending && (
              <span className="text-xs text-muted-foreground" role="status">
                {waiting
                  ? warming
                    ? 'Warming the SQL warehouse…'
                    : 'Loading adoption and spend…'
                  : 'Some metrics are still loading…'}
              </span>
            )
          }
        />

        {!statsPending &&
        coreAdoptionError &&
        !adoptionStats.hasAnyActivity &&
        adoptionStats.activeDevs7d === null &&
        displayedSessions === null ? (
          <p className="text-sm text-muted-foreground" data-testid="home-adoption-unavailable">
            Adoption and spend data is unavailable. Retry above to reload.
          </p>
        ) : !statsPending &&
          !coreAdoptionLoading &&
          !coreAdoptionError &&
          !sessionLoading &&
          !sessions7d.error &&
          adoptionStats.activeDevs7d === 0 &&
          !adoptionStats.hasAnyActivity ? (
          <p className="text-sm text-muted-foreground" data-testid="value-empty-adoption">
            No developer activity in gateway usage yet. Usage rows arrive about 25 minutes after the first request.
            {missingSessionEvidence && ' Session trace data unavailable.'}
          </p>
        ) : (
          <KitStatStrip columns={4} testId="home-adoption-strip">
            <KitStat
              testId="home-stat-active-devs"
              label="Active developers"
              value={adoptionStats.activeDevs7d !== null ? count(adoptionStats.activeDevs7d) : null}
              loading={waiting || adoptionPending}
              unknown={adoptionStats.activeDevs7d === null && !adoption.loading}
              unknownReason="Adoption summary unavailable"
              comparison="Human developers, last 7 completed UTC days"
            />
            <KitStat
              testId="home-stat-sessions"
              label="Sessions"
              value={displayedSessions !== null ? count(displayedSessions) : null}
              loading={waiting || sessionsPending}
              unknown={displayedSessions === null && !sessionLoading}
              unknownReason={
                sessions7d.error
                  ? 'Sessions query unavailable. Trace checks unavailable.'
                  : 'Session trace data unavailable'
              }
              partial={Boolean(sessionNote) && displayedSessions !== null}
              caveat={sessionNote || undefined}
              comparison="Human sessions, last 7 days"
              asOf={waiting ? null : sessionSource.asOf}
              refreshing={sessionSource.refreshing}
            />
            <KitStat
              testId="home-stat-spend-per-dev-day"
              label="Spend per developer-day"
              value={adoptionStats.costPerActiveDevDay !== null ? money(adoptionStats.costPerActiveDevDay) : null}
              loading={waiting || adoptionPending}
              partial={adoptionStats.partlyPriced}
              unknown={adoptionStats.costPerActiveDevDay === null && !adoption.loading}
              unknownReason={spendUnknownReason}
              caveat={spendSubLine}
            />
            <KitStat
              testId="home-stat-gateway-success"
              label="Gateway success"
              value={adoptionStats.gwSuccessRate !== null ? pct(adoptionStats.gwSuccessRate) : null}
              loading={waiting || gatewayPending}
              unknown={adoptionStats.gwSuccessRate === null && !gateway24h.loading}
              unknownReason={
                gateway24h.error
                  ? 'Gateway query unavailable'
                  : adoptionStats.gwReqs !== null
                    ? `${count(adoptionStats.gwReqs)} requests in the last 24 hours`
                    : 'Gateway requests unavailable'
              }
              comparison={
                adoptionStats.gwReqs !== null
                  ? `Last 24 hours, ${count(adoptionStats.gwReqs)} requests`
                  : 'Requests unavailable'
              }
            />
          </KitStatStrip>
        )}
      </section>

      {/* 3. Lower 2-column row: Spend/Requests/Errors daily stacked chart + page-level Needs attention */}
      <div className="grid gap-6 lg:grid-cols-12 items-start">
        <HomeSpendCard
          className="lg:col-span-7"
          dailyRows={serviceUsageDaily.error ? null : serviceUsageDaily.data}
          aggregateRows={serviceUsage.error ? null : serviceUsage.data}
          changeDates={changeDates}
          loading={spendCardLoading}
          error={plainUsageError('daily gateway activity', spendCardError)}
          suppressErrorBanner={homeErrorGroup.length > 0}
        />
        <AttentionList
          className="lg:col-span-5"
          title="Needs attention"
          items={attentionItems}
          loading={attentionCheckSummary.anyLoading}
          error={null}
          uncheckedLabels={attentionCheckSummary.uncheckedLabels}
          onRetryUnchecked={attentionCheckSummary.uncheckedLabels.length ? handleRetryUnchecked : undefined}
          emptyText="Nothing needs you right now."
        />
      </div>

      {/* 4. Your metrics (full-width non-table list, shown only when named metrics exist) */}
      {showMetricsSection &&
        (() => {
          const hasVisibleMetricCis = (benchmarkMetricRows ?? []).some((m) =>
            metricCiByRunAndName.has(`${m.latest.run_id}::${m.metricName}`)
          );
          const metricsPopoverSource = hasVisibleMetricCis
            ? "cap_evals.harbor_trials (metric.*) and cap_evals.harbor_gate_metric_results. Per-metric CIs are report-only; the gate judges the pass rate. Per-metric CIs compare this run against the gate's baseline runs (named, accepted, or rolling last 3)."
            : 'cap_evals.harbor_trials (metric.*). Named metrics are report-only. The gate judges the pass rate, not this metric. Raw averages weight each trial equally.';
          return (
            <section
              aria-label="Your metrics"
              data-testid="home-your-metrics"
              className="rounded-xl border border-border bg-card overflow-hidden"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule px-5 py-3.5">
                <div className="flex items-center gap-2">
                  <h3 className="text-[15px] font-semibold leading-snug text-foreground">Your metrics</h3>
                  <SourceInfoPopover source={metricsPopoverSource} compact />
                </div>
                <SwrBadge asOf={benchmarkMetrics.asOf} refreshing={benchmarkMetrics.refreshing} />
              </div>

              <ul className="divide-y divide-rule">
                {(benchmarkMetricRows ?? []).map((m) => {
                  const ciRow = metricCiByRunAndName.get(`${m.latest.run_id}::${m.metricName}`) ?? null;
                  const ciSummary = ciRow ? formatMetricCiSummary(ciRow) : null;
                  const slotParts = [
                    m.harness ? { key: 'harness', value: escapeInvisibleChars(m.harness) } : null,
                    m.model ? { key: 'model', value: escapeInvisibleChars(shortModel(m.model)) } : null,
                    m.reasoningEffort ? { key: 'reasoning', value: escapeInvisibleChars(m.reasoningEffort) } : null,
                    m.variant ? { key: 'variant', value: escapeInvisibleChars(m.variant) } : null,
                  ].filter((p): p is { key: string; value: string } => p !== null);

                  return (
                    <li
                      key={m.key}
                      data-testid={`home-metric-row-${m.metricName}`}
                      className="flex flex-wrap items-start justify-between gap-4 px-5 py-3.5"
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-xs font-medium text-foreground">
                            {escapeInvisibleChars(m.metricName)}
                          </span>
                          {ciSummary?.kindBadge && (
                            <span title={ciSummary.kindBadgeTooltip ?? undefined}>
                              <Badge variant="outline" className="text-[10.5px]">
                                {ciSummary.kindBadge}
                              </Badge>
                            </span>
                          )}
                          {ciSummary?.directionHint && (
                            <span className="text-[11px] text-muted-foreground">{ciSummary.directionHint}</span>
                          )}
                          {ciSummary?.provenanceNote && (
                            <span data-testid="home-metric-provenance" className="text-[11px] text-warning-foreground">
                              {ciSummary.provenanceNote}
                            </span>
                          )}
                        </div>
                        <div className="text-xs text-muted-foreground">{escapeInvisibleChars(m.suiteName)}</div>
                        {slotParts.length > 0 && (
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-xs text-muted-foreground">
                            {slotParts.map((part) => (
                              <span key={part.key}>{part.value}</span>
                            ))}
                          </div>
                        )}
                        {m.workTypeTags.length > 0 && (
                          <div className="flex flex-wrap gap-1 pt-0.5">
                            {m.workTypeTags.map((wt) => (
                              <Badge key={wt} variant="secondary" className="text-xs font-mono">
                                {escapeInvisibleChars(wt)}
                              </Badge>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="shrink-0 text-right space-y-1">
                        {ciSummary ? (
                          <>
                            <div className="flex items-center justify-end gap-2 tabular-nums">
                              <Sparkline values={m.sparkline} />
                              <span className="text-sm font-semibold text-foreground">
                                {ciSummary.beforeAfterText ?? ciSummary.effectText}
                              </span>
                            </div>
                            {ciSummary.beforeAfterText && (
                              <div className={cn('text-xs font-mono tabular-nums', metricToneClass(ciSummary.tone))}>
                                {ciSummary.effectText}
                              </div>
                            )}
                            <div className="text-[11px] tabular-nums text-muted-foreground">
                              {ciSummary.sampleText} · {ciSummary.multiplicityNote}
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="flex items-center justify-end gap-2 tabular-nums">
                              <Sparkline values={m.sparkline} />
                              <span className="text-sm font-semibold text-foreground">
                                Latest raw average {pct(m.latest.avg_score)} (n={count(m.latest.trial_count)})
                              </span>
                            </div>
                            <div className="text-xs tabular-nums text-muted-foreground">
                              {m.prev ? (
                                <>
                                  <div>
                                    Previous raw average {pct(m.prev.avg_score)} (n={count(m.prev.trial_count)})
                                  </div>
                                  Unpaired (report-only). Differences in task coverage can skew raw averages.
                                </>
                              ) : (
                                'First run (report-only)'
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
              <p className="border-t border-rule px-5 py-2.5 text-xs text-muted-foreground">
                Hack marks made in review after a run was gated apply from that run&apos;s next gate.
              </p>
            </section>
          );
        })()}
    </div>
  );
}
