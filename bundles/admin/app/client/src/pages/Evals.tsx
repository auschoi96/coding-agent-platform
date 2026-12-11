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
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import {
  Award,
  ChevronDown,
  ClipboardCheck,
  Compass,
  FileCheck2,
  FlaskConical,
  Lock,
  Plus,
  Rocket,
  ShieldCheck,
  X,
} from 'lucide-react';
import { PROMOTE_BASELINE_LOCK_NOTICE } from '../../../shared/metric-lock';
import { BenchmarkTaskUploadPanel } from '@/components/BenchmarkTaskUploadPanel';
import { DraftRunWatch } from '@/components/DraftRunWatch';
import { AllMeasurementsList, LatestStudyCard } from '@/components/EvalsStudyView';
import { FailureClustersSection } from '@/components/FailureClustersSection';
import { MeasureCandidateModal, type MeasureCandidateTarget } from '@/components/MeasureCandidateModal';
import { MeasurementDetailView, type RejudgeUiState } from '@/components/MeasurementDetailView';
import { resolveIntegrityFlagsQueryRunId } from '@/lib/measurement-p2';
import { AppActionError, getRejudgeStatus, rejudgeEvalRun } from '@/lib/actions';
import type { GateMetricCiRow } from '@/lib/metric-cis';
import { MeasurementGroupCard } from '@/components/MeasurementGroupCard';
import { ValueSuiteBuilderPanel } from '@/components/ValueSuiteBuilderPanel';
import {
  DataState,
  ExternalLink,
  Failed,
  Loading,
  PageHeader,
  Panel,
  RunningNote,
  Stat,
  StatusBadge,
} from '@/components/ui';
import type { BundleView } from '../../../shared/cc-types';
import type { DraftStartResponse } from '../../../shared/draft-types';
import { extractMeasurementGroups } from '../../../shared/measurement-group';
import { isShakedownVariant } from '../../../shared/pilot-shakedown';
import type { PartsOverviewResponse } from '../../../shared/parts-types';
import type { ReviewSummaryResponse } from '../../../shared/review-types';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';
import {
  formatModelDestinationDisplayName,
  formatPlainArmName,
  type ArmTelemetryRow,
  type RunTaskRateRow,
} from '@/lib/measurement-r1';
import {
  buildEvalStudies,
  filterEvalStudies,
  isSandboxVoidRow,
  parseBehaviorHackCount,
  parseQuarantinedTasksLabel,
  type EvalsListFilter,
} from '@/lib/evals-study';
import { NO_PARAMS, useCatalogParams, useJson, useKit, workspaceLink } from '@/lib/kit';
import {
  isClaudeCodeCandidateModelRow,
  resolveInstalledHarnessDefaultModel,
  ucSkillFqnToFolder,
  type InstalledHarnessDefaults,
  type PartMcpOption,
  type PartSkillOption,
} from '@/lib/measure-candidate';
import { useSwrAnalyticsQuery, useSwrReviewQueue } from '@/lib/swr-query';
import { cn } from '@/lib/utils';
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
import { ago, conclusionTone, count, gateVerdict, pct, runTiming, shortModel, utc } from '@/lib/format';
import { parseDatabricksEvalRunId } from '../../../shared/action-types';

type EvalsSection = 'measurements' | 'suites' | 'runs';

const EVALS_SECTIONS: ReadonlyArray<{ id: EvalsSection; label: string }> = [
  { id: 'measurements', label: 'Measurements' },
  { id: 'suites', label: 'Suites' },
  { id: 'runs', label: 'Runs' },
];

function resolveEvalsSection(raw: string | null): EvalsSection {
  if (raw === 'suites') return 'suites';
  if (raw === 'runs') return 'runs';
  return 'measurements';
}

function formatRunStatusLabel(state: string): string {
  const lower = state.toLowerCase();
  if (lower === 'success' || lower === 'succeeded') return 'Succeeded';
  if (lower === 'failed' || lower === 'timedout' || lower === 'canceled' || lower === 'cancelled') return 'Failed';
  if (lower.includes('running') || lower === 'pending' || lower === 'queued') return 'Running';
  return state;
}

function JobRuns() {
  const kit = useKit();
  const { data, loading, error, asOf, refreshing, warming } = useSwrAnalyticsQuery('eval_runs', NO_PARAMS);
  return (
    <Panel
      title="Kit Job runs, last 7 days"
      description="Evaluation jobs, scheduled nightly canary, session review, and trial recorder runs. No result yet means still running."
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
          <div className="w-full overflow-x-auto">
            <Table data-testid="evals-job-runs-table">
              <TableHeader>
                <TableRow className="bg-muted/35 hover:bg-muted/35">
                  <TableHead className="pl-4 text-xs">Started</TableHead>
                  <TableHead className="text-xs">Type</TableHead>
                  <TableHead className="text-xs">Target</TableHead>
                  <TableHead className="text-xs">Status</TableHead>
                  <TableHead className="pr-4 text-right text-xs">Duration</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => {
                  const t = runTiming(r);
                  const statusLabel = formatRunStatusLabel(t.state);
                  return (
                    <TableRow key={r.run_id}>
                      <TableCell
                        className="pl-4 text-xs text-muted-foreground whitespace-nowrap"
                        title={utc(r.started_at)}
                      >
                        {ago(r.started_at)}
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">{r.trigger_type}</TableCell>
                      <TableCell className="text-xs space-y-0.5">
                        <div className="font-medium text-foreground">
                          <ExternalLink href={workspaceLink(kit, `/jobs/${r.job_id}`)}>{r.job_name}</ExternalLink>
                        </div>
                        <div className="font-mono text-xs text-muted-foreground">
                          <ExternalLink href={workspaceLink(kit, `/jobs/${r.job_id}/runs/${r.run_id}`)}>
                            run {r.run_id}
                          </ExternalLink>
                        </div>
                      </TableCell>
                      <TableCell className="text-xs">
                        <StatusBadge
                          tone={r.result_state ? conclusionTone(r.result_state) : !asOf ? 'info' : 'neutral'}
                          busy={!r.result_state && !asOf}
                        >
                          {statusLabel}
                        </StatusBadge>
                        {t.note && <div className="text-xs text-muted-foreground mt-0.5">{t.note}</div>}
                      </TableCell>
                      <TableCell
                        className="pr-4 text-right font-mono text-xs tabular-nums whitespace-nowrap"
                        title={t.note ? `last activity ${utc(r.last_seen_at)}` : undefined}
                      >
                        {t.duration}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
            {rows.some((r) => !r.result_state) && !asOf && (
              <div className="border-t border-border/60 px-4 py-2.5">
                <RunningNote showBar={false} data-testid="evals-jobs-running-note">
                  Evaluation jobs run in the background — refresh to check for updated status.
                </RunningNote>
              </div>
            )}
          </div>
        )}
      </DataState>
    </Panel>
  );
}

function Integrity({ reviewQueuesHref }: { reviewQueuesHref?: string }) {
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
        iconTone={s ? ((s.hack ?? 0) > 0 ? 'bad' : (s.suspicious ?? 0) > 0 ? 'warn' : 'good') : 'neutral'}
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
            <Stat label="Hack" value={count(s.hack)} tone={(s.hack ?? 0) > 0 ? 'bad' : 'good'} />
            <Stat label="Suspicious" value={count(s.suspicious)} tone={(s.suspicious ?? 0) > 0 ? 'warn' : 'good'} />
            <Stat label="No trajectory" value={count(s.no_trajectory)} />
          </div>
        )}
      </Panel>
      <Panel
        title="Integrity review queue"
        description="Scanner hack flags and passed suspicious trials a person marks hack, not hack, or unsure. Only the integrity reviewers can read the queue."
        source="cap_evals.integrity_review (the queue's MLflow dataset)"
        icon={<ClipboardCheck />}
        iconTone={rv ? ((rv.pending ?? 0) > 0 ? 'warn' : 'good') : 'neutral'}
        action={
          reviewQueuesHref ? (
            <span className="text-xs font-medium">
              <ExternalLink href={reviewQueuesHref}>Open review queues</ExternalLink>
            </span>
          ) : undefined
        }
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
            <Stat label="Pending" value={count(rv.pending)} tone={(rv.pending ?? 0) > 0 ? 'warn' : 'good'} />
            <Stat label="All items" value={count(rv.items)} sub={`newest ${ago(rv.last_added)}`} />
          </div>
        )}
      </Panel>
      <Panel
        title="Change quality, last 7 days"
        description="Tasks built from pull requests: shown for information, never part of the gate verdict."
        source="cap_evals.harbor_quality (latest row per trial)"
        icon={<FileCheck2 />}
        iconTone={q ? ((q.security_new_high ?? 0) > 0 ? 'bad' : (q.secrets_new ?? 0) > 0 ? 'warn' : 'good') : 'neutral'}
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
              tone={(q.security_new_high ?? 0) > 0 ? 'bad' : 'good'}
            />
            <Stat label="New secrets" value={count(q.secrets_new)} tone={(q.secrets_new ?? 0) > 0 ? 'warn' : 'good'} />
            <Stat label="Trials touching extra files" value={count(q.trials_with_extra_files)} />
          </div>
        )}
      </Panel>
    </div>
  );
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
  const activeSection = resolveEvalsSection(searchParams.get('section'));

  const params = useCatalogParams();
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
  const runTaskRatesQuery = useSwrAnalyticsQuery('eval_run_task_rates', params, {
    autoStart: Boolean(searchParams.get('run')?.trim()),
  });
  const taskRatesByRun = useMemo(() => {
    const map = new Map<string, RunTaskRateRow[]>();
    if (runTaskRatesQuery.error || !runTaskRatesQuery.data) return map;
    for (const r of runTaskRatesQuery.data) {
      const list = map.get(r.run_id) ?? [];
      list.push(r);
      map.set(r.run_id, list);
    }
    return map;
  }, [runTaskRatesQuery.data, runTaskRatesQuery.error]);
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
  const [listFilter, setListFilter] = useState<EvalsListFilter>('all');
  const kit = useKit();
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

  const metricCisByRun = useMemo(() => {
    const map = new Map<string, GateMetricCiRow[]>();
    if (gateMetricCis.error || !gateMetricCis.data) return map;
    for (const row of gateMetricCis.data) {
      const list = map.get(row.run_id) ?? [];
      list.push(row);
      map.set(row.run_id, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.metric_name.localeCompare(b.metric_name));
    }
    return map;
  }, [gateMetricCis.data, gateMetricCis.error]);

  const studies = useMemo(
    () => buildEvalStudies(gate.data ?? [], { metricsByRun, passingPendingByRun }),
    [gate.data, metricsByRun, passingPendingByRun]
  );
  const latestStudy = studies[0] ?? null;
  const filteredStudies = useMemo(() => filterEvalStudies(studies, listFilter), [studies, listFilter]);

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

  const runParam = searchParams.get('run')?.trim() || null;
  const [selectedRunId, setSelectedRunId] = useState<string | null>(runParam);
  useEffect(() => {
    setSelectedRunId(runParam);
  }, [runParam]);

  const openRunDetail = (runId: string) => {
    setSelectedRunId(runId);
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('run', runId);
    setSearchParams(nextParams, { replace: true });
  };

  const closeRunDetail = () => {
    setSelectedRunId(null);
    if (searchParams.has('run')) {
      const nextParams = new URLSearchParams(searchParams);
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
  const rejudgeTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const rejudgePendingVerdictRef = useRef<Map<string, { initialGatedAt: string | null; checksLeft: number }>>(
    new Map()
  );
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const timers = rejudgeTimersRef.current;
    return () => {
      mountedRef.current = false;
      for (const timer of timers.values()) {
        clearTimeout(timer);
      }
      timers.clear();
    };
  }, []);

  // Watch gate.data updates after a gate repair finishes so we display the new gate row's verdict as soon as it lands.
  useEffect(() => {
    const rows = gate.data;
    if (!rows || rejudgePendingVerdictRef.current.size === 0) return;
    for (const [runId, pending] of Array.from(rejudgePendingVerdictRef.current.entries())) {
      const updated = rows.find((r) => r.run_id === runId);
      if (!updated) continue;
      const landed = updated.gated_at !== pending.initialGatedAt || pending.checksLeft <= 0;
      if (landed) {
        rejudgePendingVerdictRef.current.delete(runId);
        const existingTimer = rejudgeTimersRef.current.get(runId);
        if (existingTimer) {
          clearTimeout(existingTimer);
          rejudgeTimersRef.current.delete(runId);
        }
        const nextVerdict = gateVerdict(updated).label;
        setRejudgeByRun((prev) => ({
          ...prev,
          [runId]: {
            ...(prev[runId] ?? { phase: 'succeeded' as const }),
            phase: 'succeeded',
            newVerdictLabel: nextVerdict,
            error: null,
            nextAction: null,
          },
        }));
      }
    }
  }, [gate.data]);

  const startRejudge = useCallback(
    async (row: NonNullable<typeof gate.data>[number]) => {
      const runId = row.run_id;
      const initialGatedAt = row.gated_at ?? null;
      const existingTimer = rejudgeTimersRef.current.get(runId);
      if (existingTimer) {
        clearTimeout(existingTimer);
        rejudgeTimersRef.current.delete(runId);
      }
      rejudgePendingVerdictRef.current.delete(runId);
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
        const scheduleRefreshRetry = () => {
          const pending = rejudgePendingVerdictRef.current.get(runId);
          if (!pending || !mountedRef.current) return;
          if (pending.checksLeft <= 0) {
            void gate.revalidate?.();
            return;
          }
          const t = setTimeout(() => {
            if (!mountedRef.current) return;
            const cur = rejudgePendingVerdictRef.current.get(runId);
            if (!cur) return;
            cur.checksLeft -= 1;
            void Promise.resolve(gate.revalidate?.()).then(() => {
              if (mountedRef.current && rejudgePendingVerdictRef.current.has(runId)) {
                scheduleRefreshRetry();
              }
            });
          }, 3000);
          rejudgeTimersRef.current.set(runId, t);
        };

        const poll = async () => {
          if (!mountedRef.current) return;
          try {
            const st = await getRejudgeStatus(res.databricks_run_id, res.repair_id);
            if (!mountedRef.current) return;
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
              const t = setTimeout(() => void poll(), 5000);
              rejudgeTimersRef.current.set(runId, t);
              return;
            }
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
            rejudgePendingVerdictRef.current.set(runId, { initialGatedAt, checksLeft: 4 });
            await gate.revalidate?.();
            if (mountedRef.current && rejudgePendingVerdictRef.current.has(runId)) {
              scheduleRefreshRetry();
            }
          } catch (err) {
            if (!mountedRef.current) return;
            consecutiveErrors += 1;
            if (consecutiveErrors < 3) {
              const t = setTimeout(() => void poll(), 5000);
              rejudgeTimersRef.current.set(runId, t);
              return;
            }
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

        const firstTimer = setTimeout(() => void poll(), 5000);
        rejudgeTimersRef.current.set(runId, firstTimer);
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

  const switchSection = (next: EvalsSection) => {
    setSelectedRunId(null);
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('run');
    if (next === 'measurements') nextParams.delete('section');
    else nextParams.set('section', next);
    setSearchParams(nextParams, { replace: true });
  };

  const selectedRunRow = useMemo(
    () => (selectedRunId ? ((gate.data ?? []).find((r) => r.run_id === selectedRunId) ?? null) : null),
    [gate.data, selectedRunId]
  );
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
  const taskQuarantine = useSwrAnalyticsQuery('task_quarantine', params, {
    autoStart: activeSection === 'suites',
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

  const openPromoteDrawer = (r: NonNullable<typeof gate.data>[number], verdictLabel: string) => {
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

  const openMeasureTargetFromRun = (r: NonNullable<typeof gate.data>[number]) => {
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

  const openRunChecks = (runId: string) => {
    openRunDetail(runId);
    if (typeof window !== 'undefined') {
      window.location.hash = '#checks';
    }
  };

  return (
    <div className="min-w-0 max-w-full space-y-5">
      <div data-tour="evals">
        <PageHeader title={PAGE_PLAIN_COPY.evals.title} />
      </div>

      {/* Kit §9.4 Underline tab bar (Lava active underline): Measurements | Suites | Runs + single navy "New measurement" button */}
      {!selectedRunRow && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule">
          <div className="flex flex-wrap items-center gap-5" role="tablist" aria-label="Evals sections">
            {EVALS_SECTIONS.map((sec) => {
              const selected = activeSection === sec.id;
              return (
                <button
                  key={sec.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => switchSection(sec.id)}
                  className={cn(
                    'relative -mb-px whitespace-nowrap border-b-2 px-0.5 pb-2.5 pt-1 text-sm transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
                    selected
                      ? 'border-brand font-semibold text-foreground'
                      : 'border-transparent font-normal text-muted-foreground hover:text-foreground'
                  )}
                >
                  {sec.label}
                </button>
              );
            })}
          </div>
          <div className="flex shrink-0 items-center gap-2 pb-2">
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="evals-new-measurement-btn"
              onClick={() => setNewMeasurePickerOpen(true)}
            >
              <Plus className="size-3.5 mr-1.5" aria-hidden="true" />
              New measurement
            </Button>
          </div>
        </div>
      )}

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
                      .map((a) => ({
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
                        isReference: a.isReference,
                        metrics: metricsByRun.get(a.row.run_id) ?? [],
                        telemetry: latencyByRun.get(a.row.run_id) ?? null,
                        taskRates: taskRatesByRun.get(a.row.run_id) ?? [],
                        descriptiveSuppressed: a.descriptiveSuppressed,
                        comparisonWithheld: a.isReference
                          ? a.comparisonWithheld && a.verdict.rung !== 'no_baseline'
                          : a.comparisonWithheld,
                      }))
                  : undefined
              }
              runTaskRates={taskRatesByRun.get(selectedRunRow.run_id) ?? []}
              referenceTaskRates={referenceArm ? (taskRatesByRun.get(referenceArm.run_id) ?? []) : []}
              passingPendingIntegrityCount={passingPendingByRun.get(selectedRunRow.run_id) ?? null}
              asOf={gate.asOf}
              refreshing={gate.refreshing}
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

      {/* ---- TAB 1: MEASUREMENTS ---- */}
      {!selectedRunRow && activeSection === 'measurements' && (
        <div className="min-w-0 space-y-5" data-testid="evals-section-measurements">
          {measurementGroups.length > 0 && (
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

          {latestStudy && (
            <LatestStudyCard
              study={latestStudy}
              pendingReviewCount={reviewQueueSummary.created ? Number(reviewQueueSummary.row?.pending ?? 0) : 0}
              reviewQueuesHref={reviewQueuesHref}
              asOf={gate.asOf}
              refreshing={gate.refreshing}
              onOpenRun={openRunDetail}
              onPromoteRun={openPromoteDrawer}
              isPromotable={(r, rung) => isPromotableRun(r.run_id, rung, r.variant)}
            />
          )}

          <DataState
            data={gate.data}
            loading={gate.loading}
            warming={gate.warming}
            error={gate.error}
            empty={PAGE_PLAIN_COPY.evals.emptyState}
          >
            {(rows) => (
              <AllMeasurementsList
                studies={filteredStudies}
                totalRunCount={rows.length}
                filter={listFilter}
                onFilterChange={setListFilter}
                reviewQueuesHref={reviewQueuesHref}
                resolveMlflowRunHref={(r) => {
                  const p = evalMlflowRunPath(evalExperimentId, r.mlflow_run_id);
                  return p ? workspaceLink(kit, p) : undefined;
                }}
                metricsByRun={metricsByRun}
                asOf={gate.asOf}
                refreshing={gate.refreshing}
                onOpenRun={openRunDetail}
                onOpenChecks={openRunChecks}
                onPromoteRun={openPromoteDrawer}
                isPromotable={(r, rung) => isPromotableRun(r.run_id, rung, r.variant)}
              />
            )}
          </DataState>

          <Integrity reviewQueuesHref={reviewQueuesHref} />

          <details
            id="build-value-suite"
            data-testid="evals-value-suite-drawer"
            open={typeof window !== 'undefined' && window.location?.hash === '#build-value-suite' ? true : undefined}
            className="rounded-xl border border-border bg-card shadow-xs"
          >
            <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 text-xs font-medium text-foreground hover:bg-muted/30 [&::-webkit-details-marker]:hidden">
              <span className="inline-flex items-center gap-2 min-w-0">
                <Compass className="size-4 shrink-0 text-primary" aria-hidden="true" />
                <span>Build a value suite (6-step CLI runbook)</span>
                <span className="hidden sm:inline font-normal text-muted-foreground">
                  — plan N, draw a seeded random sample of sessions, review, export, and adopt
                </span>
              </span>
              <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
            </summary>
            <div className="border-t border-border/60 p-3">
              <ValueSuiteBuilderPanel />
            </div>
          </details>

          <FailureClustersSection />
        </div>
      )}

      {/* ---- TAB 2: SUITES ---- */}
      {!selectedRunRow && activeSection === 'suites' && (
        <div className="min-w-0 space-y-5" data-testid="evals-section-suites">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-xs">
            <div className="space-y-0.5 min-w-0">
              <div className="font-semibold text-foreground">Create benchmarks from developer sessions</div>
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

      {/* ---- TAB 3: RUNS ---- */}
      {!selectedRunRow && activeSection === 'runs' && (
        <div className="min-w-0 space-y-5" data-testid="evals-section-runs">
          <JobRuns />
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
        workspaceUrl={workspaceUrl}
        regressionJobId={parts?.harnesses?.regressionJobId ?? null}
        codexJobId={parts?.harnesses?.codexJobId ?? null}
        modelOptions={modelRows}
        enabledAgents={publishedAgents}
        installedHarnessDefaults={installedHarnessDefaults}
        skillOptions={measureSkillOptions}
        mcpOptions={measureMcpOptions}
      />
    </div>
  );
}
