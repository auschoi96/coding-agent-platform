import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { sql } from '@databricks/appkit-ui/js';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@databricks/appkit-ui/react';
import { Award, FlaskConical, Lock, Rocket, X } from 'lucide-react';
import { PROMOTE_BASELINE_LOCK_NOTICE } from '../../../shared/metric-lock';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';
import { BenchmarkTaskUploadPanel } from '@/components/BenchmarkTaskUploadPanel';
import { CompareView } from '@/components/CompareView';
import { DraftRunWatch } from '@/components/DraftRunWatch';
import {
  EvalsListView,
  type EvalsListFilterOptions,
  type EvalsListFilters,
  type EvalsListTab,
} from '@/components/EvalsListView';
import { MeasureCandidateModal, type MeasureCandidateTarget } from '@/components/MeasureCandidateModal';
import {
  MeasurementDetailView,
  type MeasurementDetailRow,
  type RejudgeUiState,
} from '@/components/MeasurementDetailView';
import { resolveIntegrityFlagsQueryRunId } from '@/lib/measurement-p2';
import {
  AppActionError,
  fetchFreshGateResults,
  getRejudgeStatus,
  isWatchTokenRejectedError,
  rejudgeEvalRun,
} from '@/lib/actions';
import { isTransientHttpStatus } from '@/lib/changes';
import {
  createVisibilityAwareScheduler,
  nextShortRunPollDelayMs,
  SHORT_RUN_INITIAL_POLL_MS,
} from '@/lib/poll-visibility';
import { buildRecentMeasurementRecords } from '@/lib/measure-duplicate';
import {
  buildWatchedStorageKey,
  createInitialMeasureRunWatch,
  gateRowsToMeasurementListItem,
  readWatchedMeasureRuns,
  removeWatchedMeasureRun,
  startMeasureRunWatch,
  type MeasureRunWatchController,
  type MeasureRunWatchState,
  type WatchedMeasureRunScope,
  type WatchedMeasureRunSpec,
} from '@/lib/measure-run-watch';
import {
  coerceFreshGateRows,
  completeRejudgeWithFreshFetch,
  MANUAL_REFRESH_COOLDOWN_MS,
  ManualRefreshGuard,
  mergeFreshGateRows,
  type GateResultRow,
} from '@/lib/rejudge-freshness';
import type { GateMetricCiRow } from '@/lib/metric-cis';
import { MeasurementGroupCard } from '@/components/MeasurementGroupCard';
import { Failed, PageHeader, Panel } from '@/components/ui';
import type { BundleView } from '../../../shared/cc-types';
import type { DraftStartResponse } from '../../../shared/draft-types';
import { buildCompareModel, type CompareArmInput, type CompareMeasurementInput } from '../../../shared/evals-compare';
import { buildConfigVersionMap, type ConfigVersionRow } from '../../../shared/evals-config-version';
import {
  buildMeasurementsPage,
  decodeCompareParam,
  DEFAULT_MEASUREMENTS_PAGE_SIZE,
  encodeCompareParam,
  MAX_COMPARE_MEASUREMENTS,
  MIN_COMPARE_MEASUREMENTS,
  readPinnedMeasurementIds,
  togglePinnedMeasurementId,
  type MeasurementListItem,
} from '../../../shared/evals-measurements';
import { extractMeasurementGroups, type MeasurementGroupChildRow } from '../../../shared/measurement-group';
import { isShakedownVariant } from '../../../shared/pilot-shakedown';
import type { PartsOverviewResponse } from '../../../shared/parts-types';
import type { ReviewSummaryResponse } from '../../../shared/review-types';
import {
  formatModelDestinationDisplayName,
  formatPlainArmName,
  parseTaskMovementLabel,
  type ArmTelemetryRow,
} from '@/lib/measurement-r1';
import {
  buildEvalStudies,
  isSandboxVoidRow,
  parseBehaviorHackCount,
  parseQuarantinedTasksLabel,
} from '@/lib/evals-study';
import { useCatalogParams, useJson, useKit, workspaceLink } from '@/lib/kit';
import {
  isClaudeCodeCandidateModelRow,
  resolveInstalledHarnessDefaultModel,
  ucSkillFqnToFolder,
  type InstalledHarnessDefaults,
  type PartMcpOption,
  type PartSkillOption,
} from '@/lib/measure-candidate';
import { useSwrAnalyticsQuery, useSwrReviewQueue } from '@/lib/swr-query';
import {
  evalMlflowRunPath,
  evalReviewQueueItemPath,
  evalReviewQueuesPath,
  parseReviewProvenance,
  resolveEvalExperimentId,
  resolveIntegrityFlagQueueId,
  resolveIntegrityReviewIncomplete,
  resolveIntegrityRunFlagsState,
  type IntegrityRunFlagRow,
} from '@/lib/wp38-display';
import { isLegacyWeightedBasis, LEGACY_WEIGHTED_BASIS_LABEL } from '@/lib/value-headline';
import { gateVerdict, pct, shortModel } from '@/lib/format';
import { parseDatabricksEvalRunId } from '../../../shared/action-types';

function resolveListTab(raw: string | null): EvalsListTab {
  if (raw === 'needs_you') return 'needs_you';
  if (raw === 'pinned') return 'pinned';
  return 'all';
}

function resolvePageNumber(raw: string | null): number {
  const parsed = Number.parseInt(raw ?? '', 10);
  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
}

// Legacy links can lose their last Runs parameter when the user clears a filter.
function runListParams(params: URLSearchParams) {
  const next = new URLSearchParams(params);
  if (!next.has('view')) next.set('view', 'evals');
  return next;
}

const PROMOTABLE_RUN_RE = /^job-[A-Za-z0-9._-]{1,64}$/;
const PROMOTABLE_RUNGS = new Set([
  'safe',
  'better',
  'improvement',
  'no_breakage',
  'no_baseline',
  'no_detectable_change',
]);

export { isShakedownVariant };

export function isPromotableRun(runId: string | null | undefined, rung: string, variant?: string | null): boolean {
  if (isShakedownVariant(variant)) return false;
  return (
    typeof runId === 'string' &&
    PROMOTABLE_RUN_RE.test(runId) &&
    !runId.includes('..') &&
    PROMOTABLE_RUNGS.has(rung) &&
    !isShakedownVariant(variant)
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
  const [searchParams, setSearchParams] = useSearchParams();
  const isLegacySuitesLink = searchParams.get('section')?.trim().toLowerCase() === 'suites';
  const activeTab = resolveListTab(searchParams.get('tab'));
  const currentPage = resolvePageNumber(searchParams.get('page'));
  const filters: EvalsListFilters = useMemo(
    () => ({
      search: searchParams.get('q') ?? '',
      harness: searchParams.get('harness') ?? '',
      suite: searchParams.get('suite') ?? '',
      model: searchParams.get('model') ?? '',
      skill: searchParams.get('skill') ?? '',
      verdict: searchParams.get('verdict') ?? '',
    }),
    [searchParams]
  );
  const selectedCompareIds = useMemo(() => decodeCompareParam(searchParams.get('compare')), [searchParams]);
  const isCompareMode =
    searchParams.get('mode') === 'compare' &&
    !searchParams.get('run') &&
    selectedCompareIds.length >= MIN_COMPARE_MEASUREMENTS;
  const selectingRuns = !isCompareMode && searchParams.get('view') === 'compare' && !searchParams.get('run');

  const params = useCatalogParams();
  const kit = useKit();
  const currentUser = kit.user ?? '';
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => readPinnedMeasurementIds(currentUser));
  useEffect(() => {
    setPinnedIds(readPinnedMeasurementIds(currentUser));
  }, [currentUser]);
  const [compareLinkCopied, setCompareLinkCopied] = useState(false);

  const listQueryParams = useMemo(
    () => ({
      catalog: sql.string(kit.catalog),
      harness: sql.string(filters.harness),
      suite: sql.string(filters.suite),
      model: sql.string(filters.model),
      skill: sql.string(filters.skill),
      verdict: sql.string(filters.verdict),
      search: sql.string(filters.search.trim()),
      tab: sql.string(activeTab === 'needs_you' ? 'needs_you' : 'all'),
      page_size: sql.number(DEFAULT_MEASUREMENTS_PAGE_SIZE),
      page_offset: sql.number((currentPage - 1) * DEFAULT_MEASUREMENTS_PAGE_SIZE),
    }),
    [kit.catalog, filters, activeTab, currentPage]
  );
  const measurementsListQuery = useSwrAnalyticsQuery('eval_measurements_list', listQueryParams, {
    autoStart: !isLegacySuitesLink,
  });
  const configVersionsQuery = useSwrAnalyticsQuery('eval_config_versions', params, {
    autoStart: !isLegacySuitesLink,
  });
  const configByRunId = useMemo(
    () => buildConfigVersionMap(configVersionsQuery.data ?? []),
    [configVersionsQuery.data]
  );

  const compareQueryParams = useMemo(
    () => ({
      catalog: sql.string(kit.catalog),
      measurement_ids: sql.string(encodeCompareParam(selectedCompareIds)),
    }),
    [kit.catalog, selectedCompareIds]
  );
  const compareTasksQuery = useSwrAnalyticsQuery('eval_compare_tasks', compareQueryParams, {
    autoStart: isCompareMode && selectedCompareIds.length >= MIN_COMPARE_MEASUREMENTS,
  });

  const gate = useSwrAnalyticsQuery('gate_results', params);
  // Best-effort OBO read of PARTIAL_GROUP_LAUNCH audit rows: fails soft when viewer lacks SELECT on cap_obs.app_actions_v1.
  const partialLaunches = useSwrAnalyticsQuery('partial_group_launches', params);
  const latency = useSwrAnalyticsQuery('eval_arm_latency', params);
  const runMetrics = useSwrAnalyticsQuery('eval_run_metrics', params);
  const tablePresence = useSwrAnalyticsQuery('value_table_presence', params);
  const hasGateMetricResults = useMemo(
    () => (tablePresence.data ?? []).some((r) => r.table_name === 'harbor_gate_metric_results'),
    [tablePresence.data]
  );
  // Presence-gated OBO read of per-metric paired CIs: skips query on workspaces without harbor_gate_metric_results.
  const gateMetricCis = useSwrAnalyticsQuery('eval_gate_metric_cis', params, { autoStart: hasGateMetricResults });
  const hasAnyShakedownRun = useMemo(() => (gate.data ?? []).some((r) => isShakedownVariant(r.variant)), [gate.data]);
  const pilotTaskRates = useSwrAnalyticsQuery('eval_pilot_task_rates', params, { autoStart: hasAnyShakedownRun });
  const reviewQueueSummary = useSwrReviewQueue();
  // Presence-gated OBO aggregate count of PASSING trials awaiting integrity review (Austin R3 narrow owner rule #3).
  const passingPendingIntegrity = useSwrAnalyticsQuery('eval_passing_pending_integrity', params, {
    autoStart: reviewQueueSummary.created,
  });
  const passingPendingByRun = useMemo(() => {
    const map = new Map<string, number>();
    if (passingPendingIntegrity.error || !passingPendingIntegrity.data) return map;
    for (const row of passingPendingIntegrity.data) {
      if (row.run_id && Number(row.passing_pending_count) > 0) {
        map.set(row.run_id, Number(row.passing_pending_count));
      }
    }
    return map;
  }, [passingPendingIntegrity.data, passingPendingIntegrity.error]);
  const bundlesRes = useJson<BundleView[]>('/api/cc/bundles');
  const evalExperimentId = resolveEvalExperimentId(bundlesRes.data);
  const reviewQueuesPath = evalReviewQueuesPath(evalExperimentId);
  const reviewQueuesHref = reviewQueuesPath ? workspaceLink(kit, reviewQueuesPath) : undefined;
  const integrityQueueRes = useJson<{ queueId: string | null; queueName: string }>(
    evalExperimentId
      ? `/api/cc/evals/integrity-review-queue?experimentId=${encodeURIComponent(evalExperimentId)}`
      : null
  );
  const integrityReviewQueueId =
    integrityQueueRes.data && typeof integrityQueueRes.data.queueId === 'string' && integrityQueueRes.data.queueId
      ? integrityQueueRes.data.queueId
      : null;
  const resolveIntegrityFlagHref = (row: IntegrityRunFlagRow) => {
    const link = evalReviewQueueItemPath({
      experimentId: evalExperimentId,
      workspaceId: kit.workspaceId,
      queueId: resolveIntegrityFlagQueueId(row.queue_id, integrityReviewQueueId),
      datasetRecordId: row.dataset_record_id,
    });
    return link.path ? { href: workspaceLink(kit, link.path), isExactItem: link.isExactItem } : null;
  };
  const partsRes = useJson<PartsOverviewResponse>('/api/cc/parts');
  const reviewSummaryRes = useJson<ReviewSummaryResponse>('/api/cc/review/summary');
  const reviewStatus =
    reviewSummaryRes.data && !Array.isArray(reviewSummaryRes.data) && typeof reviewSummaryRes.data.queue === 'string'
      ? reviewSummaryRes.data
      : null;

  const latencyByRun = useMemo(() => {
    const map = new Map<string, ArmTelemetryRow>();
    for (const row of latency.data ?? []) {
      map.set(row.run_id, row);
    }
    return map;
  }, [latency.data]);

  const metricsByRun = useMemo(() => {
    const map = new Map<string, Array<{ metric_name: string; avg_score: number; trial_count: number }>>();
    if (runMetrics.error || runMetrics.isStale) return map;
    for (const row of runMetrics.data ?? []) {
      const list = map.get(row.run_id) ?? [];
      list.push(row);
      map.set(row.run_id, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.metric_name.localeCompare(b.metric_name));
    }
    return map;
  }, [runMetrics.data, runMetrics.error, runMetrics.isStale]);

  const metricCisByRun = useMemo(() => {
    const map = new Map<string, GateMetricCiRow[]>();
    if (gateMetricCis.error || gateMetricCis.isStale || !gateMetricCis.data) return map;
    for (const row of gateMetricCis.data) {
      const list = map.get(row.run_id) ?? [];
      list.push(row);
      map.set(row.run_id, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.metric_name.localeCompare(b.metric_name));
    }
    return map;
  }, [gateMetricCis.data, gateMetricCis.error, gateMetricCis.isStale]);

  const metricQueries = hasGateMetricResults ? [runMetrics, tablePresence, gateMetricCis] : [runMetrics, tablePresence];
  const metricState = metricQueries.some((q) => q.error)
    ? 'error'
    : metricQueries.some((q) => q.loading || q.isStale || q.refreshing || !q.data)
      ? 'loading'
      : !hasGateMetricResults
        ? 'legacy'
        : (gateMetricCis.data?.length ?? 0) >= 1000
          ? 'limited'
          : 'ready';

  const mergedGateRows = useMemo(() => {
    const byId = new Map<string, MeasurementDetailRow & MeasurementGroupChildRow>();
    for (const r of gate.data ?? []) {
      byId.set(r.run_id, r);
    }
    for (const r of measurementsListQuery.data ?? []) {
      if (!byId.has(r.run_id)) {
        byId.set(r.run_id, r);
      }
    }
    return [...byId.values()];
  }, [gate.data, measurementsListQuery.data]);

  // Both lists are bounded. A link to an older run needs one viewer-scoped
  // read, never a change to the current page or the shared gate cache.
  const runIds = searchParams.getAll('run');
  const runId = runIds.length === 1 ? runIds[0] : null;
  const listedRun = runId ? mergedGateRows.find((row) => row.run_id === runId) : undefined;
  const lookupId =
    runId &&
    !listedRun &&
    !isLegacySuitesLink &&
    !isCompareMode &&
    /^[A-Za-z0-9._:-]{1,128}$/.test(runId) &&
    !runId.includes('..') &&
    gate.data &&
    !gate.loading &&
    !gate.isStale &&
    measurementsListQuery.data &&
    !measurementsListQuery.loading &&
    !measurementsListQuery.isStale
      ? runId
      : null;
  const lookupKey = lookupId ? JSON.stringify([kit.workspaceUrl, kit.catalog, currentUser, lookupId]) : null;
  const [linkedRun, setLinkedRun] = useState<{ key: string; row: GateResultRow; fetchedAt: number } | null>(null);
  useEffect(() => {
    setLinkedRun(null);
    if (!lookupId || !lookupKey) return;
    const controller = new AbortController();
    const { signal } = controller;
    void fetchFreshGateResults(lookupId, { signal })
      .then((result) => {
        if (signal.aborted || result.run_id !== lookupId) return;
        // The endpoint also matches card.comparison. Siblings cannot stand in for the requested run.
        const matches = result.rows.filter((row) => row.run_id === lookupId);
        if (matches.length !== 1) return;
        const [row] = coerceFreshGateRows(matches);
        if (row) setLinkedRun({ key: lookupKey, row, fetchedAt: Date.parse(result.fetched_at) || Date.now() });
      })
      .catch(() => {
        // A stale link, denied read or rate limit leaves the loaded results intact.
      });
    return () => controller.abort();
  }, [lookupId, lookupKey]);

  const linked = linkedRun?.key === lookupKey ? linkedRun : null;
  const selectedRunRow = listedRun ?? linked?.row ?? null;
  const detailRows = useMemo(
    () => (linked ? [...mergedGateRows, linked.row] : mergedGateRows),
    [mergedGateRows, linked]
  );

  const recentMeasurementsForModal = useMemo(
    () => buildRecentMeasurementRecords(mergedGateRows, configByRunId),
    [mergedGateRows, configByRunId]
  );

  const studies = useMemo(
    () => buildEvalStudies(detailRows, { metricsByRun, passingPendingByRun }),
    [detailRows, metricsByRun, passingPendingByRun]
  );

  const measurementsPage = useMemo(
    () =>
      buildMeasurementsPage(measurementsListQuery.data ?? [], {
        page: currentPage,
        pageSize: DEFAULT_MEASUREMENTS_PAGE_SIZE,
        configByRunId,
      }),
    [measurementsListQuery.data, currentPage, configByRunId]
  );

  const isUnfilteredAll =
    activeTab === 'all' &&
    !filters.search.trim() &&
    !filters.harness &&
    !filters.suite &&
    !filters.model &&
    !filters.skill &&
    !filters.verdict;
  const [unfilteredAllCount, setUnfilteredAllCount] = useState<number | null>(null);
  useEffect(() => {
    if (isUnfilteredAll && measurementsListQuery.data) {
      setUnfilteredAllCount(measurementsPage.totalMeasurements);
    }
  }, [isUnfilteredAll, measurementsListQuery.data, measurementsPage.totalMeasurements]);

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
    () => extractMeasurementGroups(detailRows, partialLaunchByGroup),
    [detailRows, partialLaunchByGroup]
  );

  const openRunDetail = (runId: string) => {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('run', runId);
    setSearchParams(nextParams, { replace: true });
  };

  const closeRunDetail = () => {
    if (searchParams.has('run')) {
      const nextParams = runListParams(searchParams);
      nextParams.delete('run');
      setSearchParams(nextParams, { replace: true });
    }
  };
  const [newMeasurePickerOpen, setNewMeasurePickerOpen] = useState(false);
  const [measureTarget, setMeasureTarget] = useState<MeasureCandidateTarget | null>(null);

  const [promoteTarget, setPromoteTarget] = useState<PromoteTarget | null>(null);
  const [promoteChangeId, setPromoteChangeId] = useState('');
  const [promoteAcceptedOn, setPromoteAcceptedOn] = useState(() => todayUtc());
  const [promoteReason, setPromoteReason] = useState('');
  const [promoteNote, setPromoteNote] = useState('');
  const [promoteBusy, setPromoteBusy] = useState(false);
  const [promoteError, setPromoteError] = useState<{ message: string; nextAction: string | null } | null>(null);
  const [promoteRun, setPromoteRun] = useState<DraftStartResponse | null>(null);

  const [rejudgeByRun, setRejudgeByRun] = useState<Record<string, RejudgeUiState>>({});
  const [refreshingResultsByRun, setRefreshingResultsByRun] = useState<Record<string, boolean>>({});
  const [refreshCooldownByRun, setRefreshCooldownByRun] = useState<Record<string, boolean>>({});
  const [freshResultsAsOfByRun, setFreshResultsAsOfByRun] = useState<Record<string, number>>({});
  const rejudgeTimersRef = useRef<Map<string, () => void>>(new Map());
  const refreshCooldownTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const manualRefreshGuardRef = useRef<ManualRefreshGuard>(new ManualRefreshGuard(MANUAL_REFRESH_COOLDOWN_MS));
  const mountedRef = useRef(true);

  const watchScope: WatchedMeasureRunScope = useMemo(
    () => ({
      workspaceUrl: kit.workspaceUrl ?? '',
      catalog: kit.catalog ?? '',
      user: currentUser,
    }),
    [kit.workspaceUrl, kit.catalog, currentUser]
  );
  const watchScopeKey = useMemo(() => buildWatchedStorageKey(watchScope) ?? '', [watchScope]);
  const [watchedSpecs, setWatchedSpecs] = useState<WatchedMeasureRunSpec[]>(() => readWatchedMeasureRuns(watchScope));
  const [watchStateById, setWatchStateById] = useState<Record<string, MeasureRunWatchState>>({});
  const [landedById, setLandedById] = useState<Record<string, MeasurementListItem>>({});
  const [watchNowMs, setWatchNowMs] = useState<number>(() => Date.now());
  const watchControllersRef = useRef<Map<string, MeasureRunWatchController>>(new Map());
  const gateRef = useRef(gate);
  const configByRunIdRef = useRef(configByRunId);
  const watchScopeRef = useRef(watchScope);
  const prevWatchScopeKeyRef = useRef(watchScopeKey);
  useEffect(() => {
    gateRef.current = gate;
  }, [gate]);
  useEffect(() => {
    configByRunIdRef.current = configByRunId;
  }, [configByRunId]);
  useEffect(() => {
    watchScopeRef.current = watchScope;
  }, [watchScope]);

  // Reset in-memory watch state and reload scoped storage whenever (workspaceUrl, catalog, user) changes.
  useEffect(() => {
    if (prevWatchScopeKeyRef.current === watchScopeKey) return;
    prevWatchScopeKeyRef.current = watchScopeKey;
    for (const ctrl of watchControllersRef.current.values()) {
      ctrl.stop();
    }
    watchControllersRef.current.clear();
    setWatchStateById({});
    setLandedById({});
    setWatchedSpecs(readWatchedMeasureRuns(watchScopeRef.current));
  }, [watchScopeKey]);

  useEffect(() => {
    mountedRef.current = true;
    const timers = rejudgeTimersRef.current;
    const cooldownTimers = refreshCooldownTimersRef.current;
    const watchControllers = watchControllersRef.current;
    return () => {
      mountedRef.current = false;
      for (const stopRejudge of timers.values()) {
        stopRejudge();
      }
      timers.clear();
      for (const timer of cooldownTimers.values()) {
        clearTimeout(timer);
      }
      cooldownTimers.clear();
      for (const ctrl of watchControllers.values()) {
        ctrl.stop();
      }
      watchControllers.clear();
    };
  }, []);

  // Auto-prune watched runs and landed overlays once the server-paged list includes them.
  const serverListMeasurementIds = useMemo(
    () => new Set(measurementsPage.items.map((m) => m.measurementId)),
    [measurementsPage.items]
  );
  useEffect(() => {
    if (serverListMeasurementIds.size === 0) return;
    setWatchedSpecs((prev) => {
      const filtered = prev.filter((s) => !serverListMeasurementIds.has(s.measurementId));
      if (filtered.length === prev.length) return prev;
      for (const removed of prev) {
        if (serverListMeasurementIds.has(removed.measurementId)) {
          removeWatchedMeasureRun(watchScopeRef.current, removed.measurementId);
        }
      }
      return filtered;
    });
    setLandedById((prev) => {
      const next: Record<string, MeasurementListItem> = {};
      let changed = false;
      for (const [id, item] of Object.entries(prev)) {
        if (serverListMeasurementIds.has(id)) {
          changed = true;
        } else {
          next[id] = item;
        }
      }
      return changed ? next : prev;
    });
  }, [watchScopeKey, serverListMeasurementIds]);

  // Manage one live polling controller per watched measurement run (stops cleanly on unmount/prune).
  useEffect(() => {
    const activeIds = new Set(watchedSpecs.map((s) => s.measurementId));
    for (const [id, ctrl] of watchControllersRef.current.entries()) {
      if (!activeIds.has(id)) {
        ctrl.stop();
        watchControllersRef.current.delete(id);
      }
    }

    for (const spec of watchedSpecs) {
      if (watchControllersRef.current.has(spec.measurementId)) continue;
      if (serverListMeasurementIds.has(spec.measurementId)) continue;
      const ctrl = startMeasureRunWatch(spec, {
        onState(nextState) {
          if (!mountedRef.current) return;
          setWatchStateById((prev) => ({ ...prev, [spec.measurementId]: nextState }));
        },
        onLanded(landedSpec, freshRows, fetchedAtMs) {
          if (!mountedRef.current) return;
          gateRef.current.patchData?.(
            (prev) => mergeFreshGateRows(prev, freshRows as NonNullable<typeof gate.data>),
            fetchedAtMs
          );
          const item = gateRowsToMeasurementListItem(freshRows, landedSpec.measurementId, configByRunIdRef.current);
          if (item) {
            setLandedById((prev) => ({ ...prev, [landedSpec.measurementId]: item }));
          }
          removeWatchedMeasureRun(watchScopeRef.current, landedSpec.measurementId);
          setWatchedSpecs((prev) => prev.filter((s) => s.measurementId !== landedSpec.measurementId));
        },
      });
      watchControllersRef.current.set(spec.measurementId, ctrl);
    }
  }, [watchedSpecs, watchScopeKey, serverListMeasurementIds]);

  const orderedWatchedRuns = useMemo(
    () => watchedSpecs.map((spec) => watchStateById[spec.measurementId] ?? createInitialMeasureRunWatch(spec)),
    [watchedSpecs, watchStateById]
  );

  const hasActiveMeasureWatch = useMemo(
    () => orderedWatchedRuns.some((w) => w.phase === 'running' || w.phase === 'refreshing'),
    [orderedWatchedRuns]
  );

  useEffect(() => {
    if (!hasActiveMeasureWatch) return;
    setWatchNowMs(Date.now());
    const id = setInterval(() => {
      setWatchNowMs(Date.now());
    }, 1_000);
    return () => clearInterval(id);
  }, [hasActiveMeasureWatch]);

  const orderedLandedItems = useMemo(() => Object.values(landedById), [landedById]);

  const handleMeasureLaunched = useCallback((specs: WatchedMeasureRunSpec[]) => {
    if (specs.length === 0) return;
    setWatchNowMs(Date.now());
    setWatchedSpecs((prev) => {
      const incomingIds = new Set(specs.map((s) => s.measurementId));
      return [...specs, ...prev.filter((s) => !incomingIds.has(s.measurementId))];
    });
  }, []);

  const handleDismissWatchedRun = useCallback((measurementId: string) => {
    const ctrl = watchControllersRef.current.get(measurementId);
    if (ctrl) {
      ctrl.stop();
      watchControllersRef.current.delete(measurementId);
    }
    removeWatchedMeasureRun(watchScopeRef.current, measurementId);
    setWatchedSpecs((prev) => prev.filter((s) => s.measurementId !== measurementId));
    setWatchStateById((prev) => {
      if (!(measurementId in prev)) return prev;
      const next = { ...prev };
      delete next[measurementId];
      return next;
    });
  }, []);

  const refreshRunGateResults = useCallback(
    async (runId: string) => {
      if (!manualRefreshGuardRef.current.tryStart(runId, Date.now())) {
        return;
      }
      setRefreshingResultsByRun((prev) => ({ ...prev, [runId]: true }));
      let retryAfterSec: number | null = null;
      try {
        const res = await fetchFreshGateResults(runId);
        if (!mountedRef.current) return;
        const freshRows = coerceFreshGateRows(res.rows);
        const parsedMs = Date.parse(res.fetched_at);
        const fetchedAtMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();
        if (freshRows.length > 0) {
          gate.patchData?.((prev) => mergeFreshGateRows(prev, freshRows), fetchedAtMs);
        }
        setFreshResultsAsOfByRun((prev) => ({ ...prev, [runId]: fetchedAtMs }));
      } catch (err) {
        if (err instanceof AppActionError && err.retryAfterSec !== null) {
          retryAfterSec = err.retryAfterSec;
        }
        // Fall back silently to the cached snapshot on manual refresh error; user can retry Refresh after cooldown.
      } finally {
        const nowMs = Date.now();
        const cooldownUntilMs = manualRefreshGuardRef.current.finish(runId, nowMs, retryAfterSec);
        if (mountedRef.current) {
          setRefreshingResultsByRun((prev) => ({ ...prev, [runId]: false }));
          const waitMs = Math.max(0, cooldownUntilMs - nowMs);
          if (waitMs > 0) {
            setRefreshCooldownByRun((prev) => ({ ...prev, [runId]: true }));
            const prevTimer = refreshCooldownTimersRef.current.get(runId);
            if (prevTimer) clearTimeout(prevTimer);
            const timer = setTimeout(() => {
              refreshCooldownTimersRef.current.delete(runId);
              if (mountedRef.current) {
                setRefreshCooldownByRun((prev) => ({ ...prev, [runId]: false }));
              }
            }, waitMs);
            refreshCooldownTimersRef.current.set(runId, timer);
          }
        }
      }
    },
    [gate]
  );

  const startRejudge = useCallback(
    async (row: MeasurementDetailRow) => {
      const runId = row.run_id;
      const initialGatedAt = row.gated_at ?? null;
      const existingStop = rejudgeTimersRef.current.get(runId);
      if (existingStop) {
        existingStop();
        rejudgeTimersRef.current.delete(runId);
      }
      setRejudgeByRun((prev) => ({
        ...prev,
        [runId]: { phase: 'submitting' },
      }));
      try {
        const res = await rejudgeEvalRun(runId);
        if (!mountedRef.current) return;
        setRejudgeByRun((prev) => ({
          ...prev,
          [runId]: {
            phase: 'running',
            databricksRunId: res.databricks_run_id,
            repairId: res.repair_id,
            runPageUrl: res.run_page_url,
            statusLabel: 'PENDING',
          },
        }));

        let consecutiveErrors = 0;
        let watchToken: string | null = null;
        const startedAtMs = Date.now();
        let active = true;

        const poll = async () => {
          if (!active || !mountedRef.current) return;
          const sentToken = watchToken;
          try {
            let st;
            try {
              st = await getRejudgeStatus(
                res.databricks_run_id,
                res.repair_id,
                sentToken ? { watchToken: sentToken } : undefined
              );
            } catch (firstErr) {
              if (!active || !mountedRef.current) return;
              if (sentToken && isWatchTokenRejectedError(firstErr)) {
                watchToken = null;
                st = await getRejudgeStatus(res.databricks_run_id, res.repair_id);
              } else {
                throw firstErr;
              }
            }
            if (!active || !mountedRef.current) return;
            if (typeof st.watch_token === 'string' && st.watch_token) {
              watchToken = st.watch_token;
            }
            consecutiveErrors = 0;
            if (!st.done) {
              setRejudgeByRun((prev) => ({
                ...prev,
                [runId]: {
                  ...(prev[runId] ?? { phase: 'running' as const }),
                  phase: 'running',
                  runPageUrl: st.run_page_url ?? res.run_page_url,
                  statusLabel: st.life_cycle_state,
                },
              }));
              scheduler.schedule(nextShortRunPollDelayMs(st.life_cycle_state, Date.now() - startedAtMs));
              return;
            }
            scheduler.stop();
            rejudgeTimersRef.current.delete(runId);
            if (!st.succeeded) {
              setRejudgeByRun((prev) => ({
                ...prev,
                [runId]: {
                  ...(prev[runId] ?? { phase: 'error' as const }),
                  phase: 'error',
                  runPageUrl: st.run_page_url ?? res.run_page_url,
                  error: `Gate task ended with ${st.result_state ?? st.life_cycle_state}${st.state_message ? `: ${st.state_message}` : ''}.`,
                  nextAction: 'Inspect the Job run in Databricks Workflows for the gate task logs.',
                },
              }));
              return;
            }
            setRejudgeByRun((prev) => ({
              ...prev,
              [runId]: {
                ...(prev[runId] ?? { phase: 'refreshing' as const }),
                phase: 'refreshing',
                runPageUrl: st.run_page_url ?? res.run_page_url,
                statusLabel: 'SUCCESS',
              },
            }));
            const freshOutcome = await completeRejudgeWithFreshFetch<NonNullable<typeof gate.data>[number]>({
              runId,
              initialGatedAt,
              fetchFresh: fetchFreshGateResults,
              coerceRows: coerceFreshGateRows,
              isCancelled: () => !mountedRef.current,
            });
            if (!mountedRef.current) return;
            if (freshOutcome.ok) {
              if (freshOutcome.rows.length > 0) {
                gate.patchData?.((prev) => mergeFreshGateRows(prev, freshOutcome.rows), freshOutcome.fetchedAtMs);
              }
              setFreshResultsAsOfByRun((prev) => ({ ...prev, [runId]: freshOutcome.fetchedAtMs }));
              const nextVerdict = freshOutcome.matchedRow ? gateVerdict(freshOutcome.matchedRow).label : null;
              setRejudgeByRun((prev) => ({
                ...prev,
                [runId]: {
                  ...(prev[runId] ?? { phase: 'succeeded' as const }),
                  phase: 'succeeded',
                  newVerdictLabel: nextVerdict,
                  freshFetchFailed: false,
                  fetchedAt: freshOutcome.fetchedAtIso,
                  error: null,
                  nextAction: null,
                },
              }));
            } else {
              setRejudgeByRun((prev) => ({
                ...prev,
                [runId]: {
                  ...(prev[runId] ?? { phase: 'succeeded' as const }),
                  phase: 'succeeded',
                  newVerdictLabel: null,
                  freshFetchFailed: true,
                  error: null,
                  nextAction: null,
                },
              }));
            }
          } catch (err) {
            if (!active || !mountedRef.current) return;
            const status = err instanceof AppActionError ? err.status : null;
            const isTransient = status === null || isTransientHttpStatus(status);
            consecutiveErrors += 1;
            if (isTransient && consecutiveErrors < 3) {
              scheduler.schedule(SHORT_RUN_INITIAL_POLL_MS);
              return;
            }
            watchToken = null;
            scheduler.stop();
            rejudgeTimersRef.current.delete(runId);
            const msg = err instanceof Error ? err.message : String(err);
            const nextAction =
              err instanceof AppActionError
                ? err.nextAction
                : 'Refresh the page in a minute to check whether the new gate row has landed.';
            setRejudgeByRun((prev) => ({
              ...prev,
              [runId]: {
                ...(prev[runId] ?? { phase: 'error' as const }),
                phase: 'error',
                error: msg,
                nextAction,
              },
            }));
          }
        };

        const scheduler = createVisibilityAwareScheduler(() => {
          void poll();
        });
        rejudgeTimersRef.current.set(runId, () => {
          active = false;
          watchToken = null;
          scheduler.stop();
        });
        scheduler.schedule(SHORT_RUN_INITIAL_POLL_MS);
      } catch (err) {
        if (!mountedRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        const nextAction =
          err instanceof AppActionError ? err.nextAction : 'Retry in a few seconds or verify approver permissions.';
        setRejudgeByRun((prev) => ({
          ...prev,
          [runId]: {
            phase: 'error',
            error: msg,
            nextAction,
          },
        }));
      }
    },
    [gate]
  );

  const parts = partsRes.data;
  const catalog = parts?.catalog?.trim() || '';
  const targetEnv = parts?.target?.trim() || '';
  const workspaceUrl = parts?.workspaceUrl || '';
  const modelRows = useMemo(() => parts?.models?.rows ?? [], [parts]);
  const modelDisplayByService = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of modelRows) {
      const dest = m.pricingDestinationModel ?? m.repo.destinations[0] ?? null;
      const pretty = formatModelDestinationDisplayName(dest);
      if (pretty && m.shortName) map.set(m.shortName, pretty);
    }
    return map;
  }, [modelRows]);
  const knownSkills = useMemo(() => {
    const set = new Set<string>();
    for (const s of parts?.skills?.rows ?? []) {
      if (s.skillName) set.add(s.skillName.trim().toLowerCase());
    }
    return set;
  }, [parts]);
  const measureSkillOptions = useMemo<PartSkillOption[]>(
    () =>
      (parts?.skills?.rows ?? []).map((s) => ({
        fqn: s.fqn,
        skillName: s.skillName,
        version: s.version,
        folder: ucSkillFqnToFolder(s.fqn),
        inConfig: s.inConfig,
        inRepoOverlay: s.inRepoOverlay,
      })),
    [parts]
  );
  const measureMcpOptions = useMemo<PartMcpOption[]>(
    () =>
      (parts?.mcp?.rows ?? []).map((m) => ({
        fqn: m.fqn,
        shortName: m.shortName,
        inConfig: m.status === 'live' || m.status === 'config_only',
      })),
    [parts]
  );
  const publishedAgents = useMemo(
    () =>
      (parts?.harnesses?.enabledAgents ?? []).map((a) => ({
        agent: a.agent,
        models: a.modelServices,
        defaults: a.defaultModels,
      })),
    [parts]
  );

  const installedHarnessDefaults: InstalledHarnessDefaults = useMemo(
    () => ({
      cap_harbor_regression: resolveInstalledHarnessDefaultModel({
        jobKey: 'cap_harbor_regression',
        enabledAgents: publishedAgents,
        modelRows,
        catalog,
      }).fqn,
      cap_harbor_codex: resolveInstalledHarnessDefaultModel({
        jobKey: 'cap_harbor_codex',
        enabledAgents: publishedAgents,
        modelRows,
        catalog,
      }).fqn,
    }),
    [publishedAgents, modelRows, catalog]
  );

  const currentDefaultLiveModel = useMemo(() => {
    const resolved = resolveInstalledHarnessDefaultModel({
      jobKey: 'cap_harbor_regression',
      enabledAgents: publishedAgents,
      modelRows,
      catalog,
    });
    return resolved.pricingDestinationModel ?? modelRows[0]?.pricingDestinationModel ?? null;
  }, [publishedAgents, modelRows, catalog]);

  // Positive check: only live, non-admin, non-killed, non-unknown services supporting
  // the Anthropic messages API are eligible Claude Code 2-arm candidates.
  const candidateModelOptions = useMemo(() => modelRows.filter((r) => isClaudeCodeCandidateModelRow(r)), [modelRows]);
  const excludedUnavailableModels = useMemo(
    () =>
      modelRows.filter(
        (r) => !r.isAdminOnly && (r.killed || r.healthStatus === 'killed' || r.healthStatus === 'unknown')
      ),
    [modelRows]
  );
  const excludedIncompatibleModels = useMemo(
    () =>
      modelRows.filter(
        (r) =>
          !r.isAdminOnly &&
          !r.killed &&
          r.healthStatus !== 'killed' &&
          r.healthStatus !== 'unknown' &&
          !isClaudeCodeCandidateModelRow(r)
      ),
    [modelRows]
  );
  const candidateSkillOptions = useMemo(() => (parts?.skills?.rows ?? []).filter((sk) => sk.inRepoOverlay), [parts]);
  const candidateMcpOptions = useMemo(() => parts?.mcp?.rows ?? [], [parts]);

  const defaultSuite = parts?.harnesses?.evalSuite ?? (targetEnv ? `envs/${targetEnv}/suites/own-work.yaml` : '');
  const allowEvalLaunch = parts?.harnesses?.allowEvalLaunch ?? false;

  const filterOptions: EvalsListFilterOptions = useMemo(() => {
    const harnesses = new Set<string>();
    const suites = new Set<string>();
    const models = new Set<string>();
    const skills = new Set<string>();
    for (const r of measurementsListQuery.data ?? []) {
      if (r.harness) harnesses.add(r.harness);
      if (r.suite) suites.add(r.suite);
      if (r.model) models.add(r.model);
      for (const sk of r.skills ?? []) {
        if (sk) skills.add(sk.split('@')[0]);
      }
    }
    for (const c of configVersionsQuery.data ?? []) {
      if (c.harness) harnesses.add(c.harness);
      if (c.model) models.add(c.model);
      for (const sk of c.skills ?? []) {
        if (sk) skills.add(sk.split('@')[0]);
      }
    }
    for (const s of parts?.skills?.rows ?? []) {
      if (s.skillName) skills.add(s.skillName);
    }
    if (filters.harness) harnesses.add(filters.harness);
    if (filters.suite) suites.add(filters.suite);
    if (filters.model) models.add(filters.model);
    if (filters.skill) skills.add(filters.skill);
    return {
      harnesses: [...harnesses].sort(),
      suites: [...suites].sort(),
      models: [...models].sort(),
      skills: [...skills].sort(),
    };
  }, [measurementsListQuery.data, configVersionsQuery.data, parts, filters]);

  const handleTabChange = useCallback(
    (nextTab: EvalsListTab) => {
      const nextParams = runListParams(searchParams);
      nextParams.delete('page');
      if (nextTab === 'all') nextParams.delete('tab');
      else nextParams.set('tab', nextTab);
      setSearchParams(nextParams, { replace: true });
    },
    [searchParams, setSearchParams]
  );

  const handleFilterChange = useCallback(
    (patch: Partial<EvalsListFilters>) => {
      const nextParams = runListParams(searchParams);
      nextParams.delete('page');
      const setOrDelete = (paramKey: string, val: string | undefined) => {
        if (val === undefined) return;
        const clean = val.trim();
        if (clean) nextParams.set(paramKey, clean);
        else nextParams.delete(paramKey);
      };
      setOrDelete('q', patch.search);
      setOrDelete('harness', patch.harness);
      setOrDelete('suite', patch.suite);
      setOrDelete('model', patch.model);
      setOrDelete('skill', patch.skill);
      setOrDelete('verdict', patch.verdict);
      setSearchParams(nextParams, { replace: true });
    },
    [searchParams, setSearchParams]
  );

  const handleClearFilters = useCallback(() => {
    const nextParams = runListParams(searchParams);
    for (const k of ['q', 'harness', 'suite', 'model', 'skill', 'verdict', 'page']) {
      nextParams.delete(k);
    }
    setSearchParams(nextParams, { replace: true });
  }, [searchParams, setSearchParams]);

  const handlePageChange = useCallback(
    (nextPage: number) => {
      const safe = Math.max(1, Math.trunc(nextPage));
      const nextParams = runListParams(searchParams);
      if (safe <= 1) nextParams.delete('page');
      else nextParams.set('page', String(safe));
      setSearchParams(nextParams, { replace: true });
    },
    [searchParams, setSearchParams]
  );

  const handleTogglePin = useCallback(
    (measurementId: string) => {
      setPinnedIds(togglePinnedMeasurementId(currentUser, measurementId));
    },
    [currentUser]
  );

  const handleToggleSelectCompare = useCallback(
    (measurementId: string) => {
      const exists = selectedCompareIds.includes(measurementId);
      const next = exists
        ? selectedCompareIds.filter((id) => id !== measurementId)
        : selectedCompareIds.length < MAX_COMPARE_MEASUREMENTS
          ? [...selectedCompareIds, measurementId]
          : selectedCompareIds;
      const nextParams = runListParams(searchParams);
      const encoded = encodeCompareParam(next);
      if (encoded) nextParams.set('compare', encoded);
      else nextParams.delete('compare');
      setSearchParams(nextParams, { replace: true });
    },
    [searchParams, selectedCompareIds, setSearchParams]
  );

  const handleClearCompareSelection = useCallback(() => {
    const nextParams = runListParams(searchParams);
    nextParams.delete('compare');
    nextParams.delete('mode');
    setSearchParams(nextParams, { replace: true });
  }, [searchParams, setSearchParams]);

  const handleOpenCompare = useCallback(() => {
    if (selectedCompareIds.length < MIN_COMPARE_MEASUREMENTS) return;
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('compare', encodeCompareParam(selectedCompareIds));
    nextParams.set('mode', 'compare');
    nextParams.set('view', 'compare');
    nextParams.delete('run');
    setSearchParams(nextParams, { replace: true });
  }, [searchParams, selectedCompareIds, setSearchParams]);

  const handleCloseCompare = useCallback(() => {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('mode');
    nextParams.set('view', 'evals');
    setSearchParams(nextParams, { replace: true });
  }, [searchParams, setSearchParams]);

  const handleCompareMatching = useCallback(
    (matchingIds: readonly string[]) => {
      const encoded = encodeCompareParam(matchingIds);
      const nextParams = runListParams(searchParams);
      if (encoded) {
        nextParams.set('compare', encoded);
        nextParams.set('mode', 'compare');
      } else {
        nextParams.delete('compare');
        nextParams.delete('mode');
      }
      setSearchParams(nextParams, { replace: true });
    },
    [searchParams, setSearchParams]
  );

  const handleFilterByConfig = useCallback(
    (cfg: ConfigVersionRow) => {
      const nextParams = new URLSearchParams({ view: 'evals' });
      if (cfg.harness.trim()) nextParams.set('harness', cfg.harness.trim());
      if (cfg.model.trim()) nextParams.set('model', cfg.model.trim());
      if (cfg.skills.length > 0 && cfg.skills[0]?.trim()) {
        nextParams.set('skill', cfg.skills[0].trim());
      }
      setSearchParams(nextParams, { replace: true });
    },
    [setSearchParams]
  );

  const handleCopyCompareLink = useCallback(() => {
    if (typeof window === 'undefined' || !navigator.clipboard) return;
    const shareUrl = new URL(window.location.href);
    if (selectedCompareIds.length >= MIN_COMPARE_MEASUREMENTS) {
      shareUrl.searchParams.set('compare', encodeCompareParam(selectedCompareIds));
      shareUrl.searchParams.set('mode', 'compare');
    }
    void navigator.clipboard.writeText(shareUrl.toString()).then(() => {
      setCompareLinkCopied(true);
      setTimeout(() => setCompareLinkCopied(false), 1500);
    });
  }, [selectedCompareIds]);

  const measurementsById = useMemo(() => {
    const map = new Map<string, MeasurementListItem>();
    for (const item of measurementsPage.items) {
      map.set(item.measurementId, item);
    }
    return map;
  }, [measurementsPage.items]);

  const compareQueries = [compareTasksQuery, measurementsListQuery, gate];
  const compareLoading = compareQueries.some((q) => q.loading || q.refreshing);
  const compareSourceError =
    compareTasksQuery.error ??
    measurementsListQuery.error ??
    gate.error ??
    ((compareTasksQuery.data?.length ?? 0) >= 4000
      ? 'This comparison reached the task limit. Select fewer runs to avoid comparing a partial set.'
      : null);
  const compareBlocked =
    compareLoading || Boolean(compareSourceError) || compareQueries.some((q) => q.isStale || !q.data);

  const compareModel = useMemo(() => {
    if (!isCompareMode) return null;
    const unavailable = () => buildCompareModel({ measurements: [], taskRows: [] });
    if (compareBlocked) return unavailable();
    const taskRows = compareTasksQuery.data ?? [];
    const measurements: CompareMeasurementInput[] = [];

    // One run can have many tasks, but it must identify exactly one selected arm.
    const taskByRun = new Map<string, (typeof taskRows)[number]>();
    for (const row of taskRows) {
      if (!selectedCompareIds.includes(row.measurement_id) || !row.run_id?.trim() || !row.gated_at?.trim())
        return unavailable();
      const prior = taskByRun.get(row.run_id);
      if (
        prior &&
        (prior.measurement_id !== row.measurement_id ||
          prior.gated_at !== row.gated_at ||
          prior.card_task_movement !== row.card_task_movement ||
          prior.suite !== row.suite ||
          prior.suite_digest !== row.suite_digest ||
          prior.is_reference !== row.is_reference ||
          prior.is_sandbox_void !== row.is_sandbox_void ||
          prior.is_withheld !== row.is_withheld)
      )
        return unavailable();
      taskByRun.set(row.run_id, row);
    }

    // The 25 most recent gate rows can cover only part of an off-page measurement.
    // Enrich known arms by run ID without letting that window define membership.
    const gateRows = gate.data ?? [];
    const gateByRun = new Map<string, (typeof gateRows)[number]>();
    for (const row of gateRows) {
      const mid = row.card_comparison?.trim() || row.run_id;
      const task = taskByRun.get(row.run_id);
      if (!task && !selectedCompareIds.includes(mid)) continue;
      const isReference =
        row.card_arm?.toLowerCase() === 'current' ||
        (row.run_id === mid && row.verdict?.toLowerCase() === 'no_baseline');
      if (
        !task ||
        task.measurement_id !== mid ||
        task.gated_at !== row.gated_at ||
        task.is_reference !== isReference ||
        gateByRun.has(row.run_id)
      )
        return unavailable();
      gateByRun.set(row.run_id, row);
    }

    for (const mid of selectedCompareIds) {
      const taskArms = [...taskByRun.values()].filter((row) => row.measurement_id === mid);
      const firstTask = taskArms[0];
      if (
        !firstTask ||
        taskArms.some((row) => row.suite !== firstTask.suite || row.suite_digest !== firstTask.suite_digest)
      ) {
        return unavailable();
      }
      // Use the same scope whether or not the run happens to be on the current list page.
      const candidates = taskArms.filter((row) => !row.is_reference);
      const allCandidatesWithheld = candidates.length > 0 && candidates.every((row) => row.is_withheld);
      const fromList = measurementsById.get(mid);
      if (fromList) {
        // The list pages whole measurements, so its arm set must agree in both directions.
        const listedIds = new Set(fromList.allArms.map((arm) => arm.runId));
        if (
          listedIds.size !== fromList.allArms.length ||
          listedIds.size !== taskArms.length ||
          taskArms.some((row) => !listedIds.has(row.run_id)) ||
          fromList.allArms.some((arm) => {
            const task = taskByRun.get(arm.runId);
            return task?.is_reference !== arm.isReference || task.gated_at !== arm.gatedAt;
          }) ||
          (fromList.suiteDigest && firstTask.suite_digest && fromList.suiteDigest !== firstTask.suite_digest)
        )
          return unavailable();
        const arms: CompareArmInput[] = fromList.allArms.map((arm) => {
          const cfg = configByRunId.get(arm.runId);
          return {
            runId: arm.runId,
            isReference: arm.isReference,
            armLabel: arm.armLabel,
            isWithheld: arm.isWithheld,
            isSandboxVoid: arm.isSandboxVoid,
            configFingerprint: arm.configFingerprint ?? cfg?.config_fingerprint ?? null,
            configVersionName: arm.configVersionName ?? cfg?.config_version_name ?? null,
            configSnapshot: cfg ?? null,
            gatedPassAt1: arm.passAt1,
            gatedBaselinePassAt1: arm.baselinePassAt1,
            gatedDelta: arm.isWithheld || arm.isSandboxVoid ? null : arm.delta,
            gatedTasks: parseTaskMovementLabel(taskByRun.get(arm.runId)?.card_task_movement)?.total ?? null,
            estListCostPerSuccess: arm.estListCostPerSuccess,
          };
        });
        measurements.push({
          measurementId: fromList.measurementId,
          suite: fromList.suite,
          suiteDigest: fromList.suiteDigest,
          latestGatedAt: fromList.latestGatedAt,
          isSandboxVoid: fromList.isSandboxVoid,
          isWithheld: allCandidatesWithheld,
          arms,
        });
        continue;
      }

      // CMP-3 also covers older links with no remaining gate rows.
      const firstGate = gateRows.find((row) => (row.card_comparison?.trim() || row.run_id) === mid);
      const arms: CompareArmInput[] = taskArms.map((tr) => {
        const runId = tr.run_id;
        const row = gateByRun.get(runId);
        const cfg = configByRunId.get(runId);
        const isRef = tr.is_reference === true;
        const isVoid = tr.is_sandbox_void === true || Boolean(row && isSandboxVoidRow(row));
        const verdict = row?.verdict?.trim().toLowerCase();
        const isWithheld =
          tr.is_withheld === true ||
          ((row?.card_verdict ?? verdict)?.trim().toLowerCase() === 'incomplete' && verdict !== 'no_baseline');
        return {
          runId,
          isReference: isRef,
          armLabel:
            row?.card_arm?.trim() ||
            (isRef ? 'current' : cfg?.variant?.replace(/^arm:/, '') || row?.model || cfg?.model || runId),
          isWithheld,
          isSandboxVoid: isVoid,
          configFingerprint: cfg?.config_fingerprint ?? null,
          configVersionName: cfg?.config_version_name ?? null,
          configSnapshot: cfg ?? null,
          gatedPassAt1: row?.pass_at_1 ?? null,
          gatedBaselinePassAt1: row?.baseline_pass_at_1 ?? null,
          gatedDelta: isWithheld || isVoid ? null : (row?.delta ?? null),
          gatedTasks: parseTaskMovementLabel(tr.card_task_movement)?.total ?? null,
          estListCostPerSuccess: row?.est_list_cost_per_success ?? null,
        };
      });
      measurements.push({
        measurementId: mid,
        suite: firstTask.suite ?? '',
        suiteDigest: firstTask.suite_digest ?? null,
        latestGatedAt: firstGate?.gated_at ?? '',
        isSandboxVoid: arms.some((a) => a.isSandboxVoid),
        isWithheld: allCandidatesWithheld,
        arms,
      });
    }

    return buildCompareModel({ measurements, taskRows });
  }, [
    isCompareMode,
    compareBlocked,
    selectedCompareIds,
    measurementsById,
    configByRunId,
    gate.data,
    compareTasksQuery.data,
  ]);

  const selectedParentStudy = useMemo(
    () =>
      selectedRunRow
        ? (studies.find((s) =>
            s.measurements.some((m) => m.arms.some((a) => a.row.run_id === selectedRunRow.run_id))
          ) ?? null)
        : null,
    [studies, selectedRunRow]
  );
  const selectedParentMeasurement = useMemo(
    () =>
      selectedRunRow && selectedParentStudy
        ? (selectedParentStudy.measurements.find((m) => m.arms.some((a) => a.row.run_id === selectedRunRow.run_id)) ??
          null)
        : null,
    [selectedParentStudy, selectedRunRow]
  );
  const versionMeasurement = selectedRunRow?.card_comparison?.trim() || selectedRunRow?.run_id || '';
  const versionParams = useMemo(
    () => ({ catalog: sql.string(kit.catalog), measurement_ids: sql.string(versionMeasurement) }),
    [kit.catalog, versionMeasurement]
  );
  const versionTasks = useSwrAnalyticsQuery('eval_compare_tasks', versionParams, {
    autoStart: Boolean(versionMeasurement && !isCompareMode),
  });
  const taskData = versionTasks.data;
  const taskDataPending = versionTasks.loading || versionTasks.refreshing;
  const taskDataUnavailable = taskDataPending || Boolean(versionTasks.error || versionTasks.isStale);
  const verifiedDetailTasks = useMemo(() => {
    type TaskRows = NonNullable<typeof taskData>;
    const unavailable = () => new Map<string, TaskRows>();
    if (!selectedRunRow || taskDataUnavailable || !taskData || taskData.length >= 4000) return unavailable();
    const expected = new Map(
      selectedParentMeasurement?.arms.map((a) => [a.row.run_id, a.row]) ?? [[selectedRunRow.run_id, selectedRunRow]]
    );
    const byRun = new Map<string, TaskRows>();
    const versions = new Map<string, Set<string>>();
    const seen = new Set<string>();
    for (const task of taskData) {
      const row = expected.get(task.run_id);
      if (task.measurement_id !== versionMeasurement) return unavailable();
      if (!row) continue;
      const current =
        row.card_arm?.trim().toLowerCase() === 'current' ||
        (row.run_id === versionMeasurement && row.verdict?.trim().toLowerCase() === 'no_baseline');
      if (row.gated_at !== task.gated_at || row.suite !== task.suite || task.is_reference !== current)
        return unavailable();
      const key = JSON.stringify([task.run_id, task.task_name]);
      if (seen.has(key)) return unavailable();
      seen.add(key);
      if (task.score_status !== 'verified' || task.is_quarantined || task.is_withheld || task.is_sandbox_void) continue;
      if (
        !task.task_checksum?.trim() ||
        !task.suite_digest?.trim() ||
        !Number.isSafeInteger(task.trial_count) ||
        task.trial_count < 0 ||
        !Number.isSafeInteger(task.pass_count) ||
        task.pass_count < 0 ||
        task.pass_count > task.trial_count
      )
        return unavailable();
      const checksums = versions.get(task.task_name) ?? new Set<string>();
      checksums.add(task.task_checksum);
      versions.set(task.task_name, checksums);
      const tasks = byRun.get(task.run_id) ?? [];
      tasks.push(task);
      byRun.set(task.run_id, tasks);
    }
    // Both the detail table and the direct version comparison use the same verified rows.
    // A changed task cannot become a regression against an older version with the same name.
    for (const [runId, tasks] of byRun) {
      byRun.set(
        runId,
        tasks.filter((task) => versions.get(task.task_name)?.size === 1)
      );
    }
    return byRun;
  }, [selectedRunRow, selectedParentMeasurement, versionMeasurement, taskData, taskDataUnavailable]);
  const taskQuarantine = useSwrAnalyticsQuery('task_quarantine', params, {
    autoStart: isLegacySuitesLink,
  });
  const selectedRunNeedsFlags = useMemo(() => {
    if (!selectedRunRow) return false;
    const rowsToCheck =
      selectedParentMeasurement && selectedParentMeasurement.arms.length > 0
        ? selectedParentMeasurement.arms.map((a) => a.row)
        : [selectedRunRow];
    return rowsToCheck.some((r) => {
      const rung = gateVerdict(r).rung;
      return (
        rung === 'broken' ||
        resolveIntegrityReviewIncomplete(r.card_incomplete_kinds, rung) !== null ||
        parseReviewProvenance(r.card_review_provenance) !== null ||
        parseBehaviorHackCount(r.card_behavior_hack_count) > 0 ||
        isSandboxVoidRow(r) ||
        parseQuarantinedTasksLabel(r.card_quarantined_tasks).length > 0
      );
    });
  }, [selectedParentMeasurement, selectedRunRow]);
  const detailReviewDataset = useSwrAnalyticsQuery('review_dataset', params, { autoStart: selectedRunNeedsFlags });
  const detailReviewDatasetCreated = (detailReviewDataset.data?.[0]?.present ?? 0) > 0;
  const flagsQueryRunId = useMemo(() => resolveIntegrityFlagsQueryRunId(selectedRunRow), [selectedRunRow]);
  const detailFlagParams = useMemo(
    () => ({ catalog: sql.string(kit.catalog), run_id: sql.string(flagsQueryRunId) }),
    [kit.catalog, flagsQueryRunId]
  );
  const detailIntegrityFlagsQuery = useSwrAnalyticsQuery('integrity_run_flags', detailFlagParams, {
    autoStart: selectedRunNeedsFlags && detailReviewDatasetCreated && Boolean(flagsQueryRunId),
  });
  const selectedRunIntegrityFlags = useMemo(
    () =>
      selectedRunNeedsFlags
        ? resolveIntegrityRunFlagsState({
            datasetLoading: detailReviewDataset.loading || !detailReviewDataset.data,
            datasetCreated: detailReviewDatasetCreated,
            datasetError: detailReviewDataset.error,
            flagsLoading: detailIntegrityFlagsQuery.loading,
            flagsError: detailIntegrityFlagsQuery.error,
            flagsData: detailIntegrityFlagsQuery.data,
          })
        : null,
    [
      selectedRunNeedsFlags,
      detailReviewDataset.loading,
      detailReviewDataset.data,
      detailReviewDatasetCreated,
      detailReviewDataset.error,
      detailIntegrityFlagsQuery.loading,
      detailIntegrityFlagsQuery.error,
      detailIntegrityFlagsQuery.data,
    ]
  );
  const selectedRunGroup = useMemo(() => {
    const groupId = selectedRunRow?.measurement_group?.trim();
    if (!groupId) return null;
    return measurementGroups.find((g) => g.groupId === groupId) ?? null;
  }, [measurementGroups, selectedRunRow]);

  const openPromoteDrawer = (r: MeasurementDetailRow, verdictLabel: string) => {
    const suiteLabel = (r.suite ?? '').replace(/^suites\//, '') || 'default';
    setPromoteTarget({
      runId: r.run_id,
      harness: r.harness ?? '—',
      model: shortModel(r.model),
      suite: suiteLabel,
      passAt1: isLegacyWeightedBasis(r.pass_at_1_basis)
        ? `${pct(r.pass_at_1)} (${LEGACY_WEIGHTED_BASIS_LABEL})`
        : pct(r.pass_at_1),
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

  const openMeasureTargetFromRun = (r: MeasurementDetailRow) => {
    const modelShort = shortModel(r.model);
    const matchedModel = candidateModelOptions.find((m) => m.shortName === modelShort || m.fqn === r.model);
    if (matchedModel) {
      setMeasureTarget({
        kind: 'model',
        name: matchedModel.shortName,
        candidateValue: matchedModel.fqn,
        livePricingModel: matchedModel.pricingDestinationModel,
        currentLivePricingModel: currentDefaultLiveModel,
        declaredTaskCount: 0,
        declaredTasks: [],
      });
      return;
    }
    setNewMeasurePickerOpen(true);
  };

  return (
    <div className="min-w-0 max-w-full space-y-5">
      <div data-tour="evals">
        <PageHeader
          title={
            selectedRunRow
              ? 'Run details'
              : isCompareMode || selectingRuns
                ? 'Compare runs'
                : PAGE_PLAIN_COPY.evals.title
          }
          description={
            selectingRuns
              ? 'Select two to four measurements of the same benchmark to compare task outcomes.'
              : !isCompareMode && !selectedRunRow
                ? 'Inspect measured outcomes, configurations, cost and reliability.'
                : undefined
          }
          actions={
            !selectedRunRow &&
            !isCompareMode && (
              <Link to="/evals?view=studies" className="text-sm font-medium text-link hover:underline">
                View business metrics by study
              </Link>
            )
          }
        />
      </div>

      {/* ---- Measurement detail view (`results-view-r1.png` / `board-evals-measurement.png`) ---- */}
      {selectedRunRow &&
        (() => {
          const parentStudy = selectedParentStudy;
          const parentMeasurement = selectedParentMeasurement;
          const referenceArm =
            parentMeasurement?.arms.find((a) => a.isReference && a.row.run_id !== selectedRunRow.run_id)?.row ?? null;
          const studyRunOptions =
            parentStudy && parentStudy.measurements.length >= 2
              ? parentStudy.measurements.map((m) => {
                  const targetRunId = m.openRunId;
                  const targetRow = m.arms.find((a) => a.row.run_id === targetRunId)?.row ?? m.arms[0]?.row;
                  const targetModelShort = shortModel(targetRow?.model);
                  return {
                    runId: targetRunId,
                    label:
                      (targetModelShort !== '—' ? modelDisplayByService.get(targetModelShort) : undefined) ??
                      targetModelShort,
                    active: m.arms.some((a) => a.row.run_id === selectedRunRow.run_id),
                  };
                })
              : [];
          return (
            <MeasurementDetailView
              row={selectedRunRow}
              configVersionName={configByRunId.get(selectedRunRow.run_id)?.config_version_name ?? null}
              referenceConfigVersionName={
                referenceArm ? (configByRunId.get(referenceArm.run_id)?.config_version_name ?? null) : null
              }
              configByRunId={configByRunId}
              onFilterByConfig={handleFilterByConfig}
              measurementGroup={selectedRunGroup}
              reviewStatus={reviewStatus}
              reviewQueuesHref={reviewQueuesHref}
              mlflowRunHref={(() => {
                const p = evalMlflowRunPath(evalExperimentId, selectedRunRow.mlflow_run_id);
                return p ? workspaceLink(kit, p) : undefined;
              })()}
              jobRunHref={(() => {
                const jobId = parseDatabricksEvalRunId(selectedRunRow.run_id);
                return jobId !== null ? workspaceLink(kit, `/jobs/runs/${jobId}`) : undefined;
              })()}
              onSelectArm={openRunDetail}
              integrityFlags={selectedRunIntegrityFlags}
              resolveIntegrityFlagHref={resolveIntegrityFlagHref}
              latency={latencyByRun.get(selectedRunRow.run_id) ?? null}
              metrics={metricsByRun.get(selectedRunRow.run_id) ?? []}
              metricCis={metricCisByRun.get(selectedRunRow.run_id) ?? []}
              pilotTaskRates={isShakedownVariant(selectedRunRow.variant) ? (pilotTaskRates.data ?? []) : []}
              studyRunOptions={studyRunOptions}
              onSelectStudyRun={openRunDetail}
              referenceRow={referenceArm}
              referenceLatency={referenceArm ? (latencyByRun.get(referenceArm.run_id) ?? null) : null}
              referenceMetrics={referenceArm ? (metricsByRun.get(referenceArm.run_id) ?? []) : []}
              modelDisplayByService={modelDisplayByService}
              knownSkills={knownSkills}
              measurementArms={
                parentMeasurement
                  ? parentMeasurement.arms
                      .filter((a) => !a.descriptiveSuppressed)
                      .map((a) => {
                        const armCfg = configByRunId.get(a.row.run_id);
                        return {
                          runId: a.row.run_id,
                          row: a.row,
                          label: formatPlainArmName({
                            model: a.row.model,
                            variant: a.row.variant,
                            cardArm: a.row.card_arm,
                            modelDisplayByService,
                            knownSkills,
                            isReference: a.isReference,
                          }),
                          configVersionName: armCfg?.config_version_name ?? null,
                          configFingerprint: armCfg?.config_fingerprint ?? null,
                          isReference: a.isReference,
                          metrics: metricsByRun.get(a.row.run_id) ?? [],
                          metricEvidence: metricCisByRun.get(a.row.run_id) ?? [],
                          metricState,
                          telemetry: latencyByRun.get(a.row.run_id) ?? null,
                          taskRates: verifiedDetailTasks.get(a.row.run_id) ?? [],
                          pendingPassingTrials: passingPendingByRun.get(a.row.run_id),
                          versionTasks: verifiedDetailTasks.get(a.row.run_id) ?? [],
                          descriptiveSuppressed: a.descriptiveSuppressed,
                          comparisonWithheld: a.isReference
                            ? a.comparisonWithheld && a.verdict.rung !== 'no_baseline'
                            : a.comparisonWithheld,
                        };
                      })
                  : undefined
              }
              runTaskRates={verifiedDetailTasks.get(selectedRunRow.run_id) ?? []}
              referenceTaskRates={referenceArm ? (verifiedDetailTasks.get(referenceArm.run_id) ?? []) : []}
              taskEvidenceNote={
                !verifiedDetailTasks.get(selectedRunRow.run_id)?.length
                  ? taskDataPending
                    ? 'Checking verified task scores…'
                    : 'Verified task scores are unavailable for this scoring decision. The recorded verdict is unchanged.'
                  : undefined
              }
              passingPendingIntegrityCount={passingPendingByRun.get(selectedRunRow.run_id) ?? null}
              asOf={gate.asOf}
              refreshing={gate.refreshing}
              resultsAsOfMs={
                linked?.fetchedAt ??
                freshResultsAsOfByRun[selectedRunRow.run_id] ??
                gate.lastSucceededAt ??
                gate.cachedAt
              }
              refreshingResults={Boolean(refreshingResultsByRun[selectedRunRow.run_id])}
              refreshCooldownActive={Boolean(refreshCooldownByRun[selectedRunRow.run_id])}
              onRefreshResults={() => {
                void refreshRunGateResults(selectedRunRow.run_id);
                void versionTasks.revalidate?.();
              }}
              promotable={
                isPromotableRun(selectedRunRow.run_id, gateVerdict(selectedRunRow).rung, selectedRunRow.variant) &&
                (!selectedRunGroup || selectedRunGroup.canApprove)
              }
              canMeasureAgain
              rejudgeState={rejudgeByRun[selectedRunRow.run_id] ?? null}
              onBack={closeRunDetail}
              onMeasureAgain={() => openMeasureTargetFromRun(selectedRunRow)}
              onProposeChange={() => openPromoteDrawer(selectedRunRow, gateVerdict(selectedRunRow).label)}
              onRejudge={() => void startRejudge(selectedRunRow)}
            />
          );
        })()}

      {/* ---- Promote to Baseline drawer (works from both list and detail view) ---- */}
      {promoteTarget && (
        <Panel
          title={`Promote ${promoteTarget.runId} to accepted baseline`}
          description="Creates a change set to save this run as the new baseline (zero model tokens, no Sandbox), then opens Change sets to Plan, Approve, and Apply."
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
                Target: <strong className="text-foreground">{promoteTarget.harness}</strong>,{' '}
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

            <Alert className="border-warning/50 bg-warning/10 py-2" data-testid="promote-metric-lock-notice">
              <Lock className="size-4 text-warning-foreground" />
              <AlertTitle className="text-xs font-semibold">Metric lock at Promote</AlertTitle>
              <AlertDescription className="text-xs leading-relaxed">{PROMOTE_BASELINE_LOCK_NOTICE}</AlertDescription>
            </Alert>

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
                variant="outline"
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

      {/* ---- COMPARE VIEW (Fable CompareView / CompareRefused, Head C) ---- */}
      {!selectedRunRow && !isLegacySuitesLink && isCompareMode && compareModel && (
        <CompareView
          model={compareModel}
          measurementsById={measurementsById}
          configByRunId={configByRunId}
          onBackToList={handleCloseCompare}
          onCompareMatching={handleCompareMatching}
          onOpenMeasurement={(runId) => {
            const nextParams = new URLSearchParams(searchParams);
            nextParams.set('view', 'compare');
            nextParams.set('run', runId);
            setSearchParams(nextParams);
          }}
          onCopyLink={handleCopyCompareLink}
          linkCopied={compareLinkCopied}
          onFilterByConfig={handleFilterByConfig}
          reviewQueuesHref={reviewQueuesHref}
          loading={compareLoading}
          onRefresh={() => {
            for (const query of compareQueries) void query.revalidate?.();
          }}
          error={
            compareSourceError ??
            (!compareLoading &&
            (compareModel.status === 'insufficient_selection' ||
              (compareModel.status === 'ready' &&
                compareModel.selectedMeasurementIds.length !== selectedCompareIds.length))
              ? 'Some selected runs are unavailable or have changed. Refresh to check the latest scores, or select other runs.'
              : null)
          }
        />
      )}

      {/* ---- EVALS LIST (Fable EvalsList board: All / Needs you / Pinned, 25/page, 5 filters, per-user pins) ---- */}
      {!selectedRunRow && !isLegacySuitesLink && !isCompareMode && (
        <div className="min-w-0 space-y-5" data-testid="evals-section-measurements">
          {!selectingRuns && measurementGroups.length > 0 && (
            <div className="space-y-3" data-testid="evals-measurement-groups">
              {measurementGroups.map((group) => (
                <MeasurementGroupCard
                  key={group.groupId}
                  summary={group}
                  isStale={Boolean(gate.asOf)}
                  reviewQueuesHref={reviewQueuesHref}
                />
              ))}
            </div>
          )}

          <EvalsListView
            page={measurementsPage}
            selectingRuns={selectingRuns}
            activeTab={activeTab}
            onTabChange={handleTabChange}
            pinnedIds={pinnedIds}
            onTogglePin={handleTogglePin}
            selectedCompareIds={selectedCompareIds}
            onToggleSelectCompare={handleToggleSelectCompare}
            onClearCompareSelection={handleClearCompareSelection}
            onOpenCompare={handleOpenCompare}
            onCopyCompareLink={handleCopyCompareLink}
            compareLinkCopied={compareLinkCopied}
            filters={filters}
            filterOptions={filterOptions}
            onFilterChange={handleFilterChange}
            onClearFilters={handleClearFilters}
            onPageChange={handlePageChange}
            onOpenMeasurement={openRunDetail}
            onNewMeasurement={() => setNewMeasurePickerOpen(true)}
            onStartStudio={() => setSearchParams({ view: 'studio' }, { state: 'start-studio' })}
            onRejudge={(runId) => {
              const target = mergedGateRows.find((r) => r.run_id === runId);
              if (target) void startRejudge(target);
            }}
            reviewQueuesHref={reviewQueuesHref}
            loading={measurementsListQuery.loading}
            error={measurementsListQuery.error}
            asOf={measurementsListQuery.asOf}
            refreshing={measurementsListQuery.refreshing}
            allTotalCount={unfilteredAllCount}
            configByRunId={configByRunId}
            onFilterByConfig={handleFilterByConfig}
            watchedRuns={orderedWatchedRuns}
            landedItems={orderedLandedItems}
            onDismissWatchedRun={handleDismissWatchedRun}
            nowMs={watchNowMs}
          />
        </div>
      )}

      {/* ---- Legacy `/evals?section=suites` standalone bridge (when mounted outside EvalsHub) ---- */}
      {!selectedRunRow && isLegacySuitesLink && (
        <div className="min-w-0 space-y-5" data-testid="evals-section-suites">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-xs">
            <div className="space-y-0.5 min-w-0">
              <div className="font-semibold text-foreground">Suites now live under Benchmarks</div>
              <div className="text-muted-foreground">
                Pick workspace sessions or upload examples, generate tasks with 3-point proof, and adopt into a suite.
              </div>
            </div>
            <Link
              to="/evals?view=benchmarks&tab=create"
              className="shrink-0 font-medium text-link underline-offset-4 hover:underline"
            >
              Open session benchmark builder
            </Link>
          </div>
          <BenchmarkTaskUploadPanel quarantinedTasks={taskQuarantine.data ?? []} />
        </div>
      )}

      {/* ---- New measurement candidate picker dialog (excludes Codex-only models per broker.ts:651-657) ---- */}
      <Dialog open={newMeasurePickerOpen} onOpenChange={setNewMeasurePickerOpen}>
        <DialogContent className="sm:max-w-lg max-h-[85vh] overflow-y-auto" data-testid="new-measurement-picker">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FlaskConical className="size-4 text-primary" aria-hidden="true" />
              <span>New measurement</span>
            </DialogTitle>
            <DialogDescription>
              Choose a model service, skill, or MCP tool to compare against current on a benchmark suite.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 text-xs">
            <div className="space-y-2">
              <div className="font-semibold text-foreground">Model services (Claude Code 2-arm comparison)</div>
              {candidateModelOptions.length === 0 ? (
                <div className="text-muted-foreground">No Claude Code candidate model services available yet.</div>
              ) : (
                <div className="space-y-1.5">
                  {candidateModelOptions.map((m) => (
                    <button
                      key={m.shortName}
                      type="button"
                      data-testid={`pick-measure-model-${m.shortName}`}
                      onClick={() => {
                        setNewMeasurePickerOpen(false);
                        setMeasureTarget({
                          kind: 'model',
                          name: m.shortName,
                          candidateValue: m.fqn,
                          livePricingModel: m.pricingDestinationModel,
                          currentLivePricingModel: currentDefaultLiveModel,
                          declaredTaskCount: 0,
                          declaredTasks: [],
                        });
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-left hover:bg-muted/40 cursor-pointer"
                    >
                      <span className="font-mono font-medium text-foreground">{m.shortName}</span>
                      <span className="text-muted-foreground truncate">
                        {shortModel(m.live?.destinations[0] ?? m.fqn)}
                      </span>
                    </button>
                  ))}
                </div>
              )}
              {excludedUnavailableModels.length > 0 && (
                <div
                  data-testid="unavailable-models-excluded-note"
                  className="rounded-md border border-rule bg-muted/25 px-3 py-2 text-xs text-muted-foreground"
                >
                  Turned-off or unknown-status model services (
                  {excludedUnavailableModels.map((m) => m.shortName).join(', ')}) are excluded from measurements.
                </div>
              )}
              {excludedIncompatibleModels.length > 0 && (
                <div
                  data-testid="codex-models-excluded-note"
                  className="rounded-md border border-rule bg-muted/25 px-3 py-2 text-xs text-muted-foreground"
                >
                  Services without the Anthropic messages API (
                  {excludedIncompatibleModels.map((m) => m.shortName).join(', ')}) are not offered for Claude Code 2-arm
                  comparisons.
                </div>
              )}
            </div>

            {candidateSkillOptions.length > 0 && (
              <div className="space-y-2">
                <div className="font-semibold text-foreground">Skills in eval wheel</div>
                <div className="space-y-1.5">
                  {candidateSkillOptions.map((sk) => (
                    <button
                      key={sk.fqn}
                      type="button"
                      onClick={() => {
                        setNewMeasurePickerOpen(false);
                        setMeasureTarget({
                          kind: 'skill',
                          name: sk.skillName,
                          candidateValue: sk.fqn,
                          livePricingModel: currentDefaultLiveModel,
                          currentLivePricingModel: currentDefaultLiveModel,
                          declaredTaskCount: 0,
                          declaredTasks: [],
                        });
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-left hover:bg-muted/40 cursor-pointer"
                    >
                      <span className="font-mono font-medium text-foreground">{sk.skillName}</span>
                      <span className="text-muted-foreground">{sk.version ?? sk.channel}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            {candidateMcpOptions.length > 0 && (
              <div className="space-y-2">
                <div className="font-semibold text-foreground">MCP tools</div>
                <div className="space-y-1.5">
                  {candidateMcpOptions.map((mcp) => (
                    <button
                      key={mcp.fqn}
                      type="button"
                      onClick={() => {
                        setNewMeasurePickerOpen(false);
                        setMeasureTarget({
                          kind: 'mcp',
                          name: mcp.shortName,
                          candidateValue: mcp.fqn,
                          livePricingModel: currentDefaultLiveModel,
                          currentLivePricingModel: currentDefaultLiveModel,
                          declaredTaskCount: 0,
                          declaredTasks: [],
                        });
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-left hover:bg-muted/40 cursor-pointer"
                    >
                      <span className="font-mono font-medium text-foreground">{mcp.shortName}</span>
                      <span className="text-muted-foreground">{mcp.status}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <DialogFooter>
            <Button type="button" variant="outline" size="sm" onClick={() => setNewMeasurePickerOpen(false)}>
              Cancel
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <MeasureCandidateModal
        open={measureTarget !== null}
        onOpenChange={(open) => {
          if (!open) setMeasureTarget(null);
        }}
        target={measureTarget}
        defaultSuite={defaultSuite}
        allowEvalLaunch={allowEvalLaunch}
        workspaceUrl={workspaceUrl || kit.workspaceUrl || ''}
        regressionJobId={parts?.harnesses?.regressionJobId ?? null}
        codexJobId={parts?.harnesses?.codexJobId ?? null}
        modelOptions={modelRows}
        enabledAgents={publishedAgents}
        installedHarnessDefaults={installedHarnessDefaults}
        skillOptions={measureSkillOptions}
        mcpOptions={measureMcpOptions}
        recentMeasurements={recentMeasurementsForModal}
        watchCatalog={kit.catalog ?? ''}
        currentUser={currentUser}
        onLaunched={handleMeasureLaunched}
      />
    </div>
  );
}
