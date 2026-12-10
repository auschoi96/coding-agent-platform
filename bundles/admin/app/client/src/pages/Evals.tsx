import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { sql } from '@databricks/appkit-ui/js';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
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
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@databricks/appkit-ui/react';
import {
  Award,
  ChevronDown,
  ClipboardCheck,
  Compass,
  FileCheck2,
  FlaskConical,
  HelpCircle,
  Lock,
  Plus,
  Rocket,
  ShieldCheck,
  X,
} from 'lucide-react';
import { PROMOTE_BASELINE_LOCK_NOTICE } from '../../../shared/metric-lock';
import { AttemptsExplainerBlock } from '@/components/AttemptsExplainerBlock';
import { BenchmarkTaskUploadPanel } from '@/components/BenchmarkTaskUploadPanel';
import { DraftRunWatch } from '@/components/DraftRunWatch';
import { FailureClustersSection } from '@/components/FailureClustersSection';
import { MeasureCandidateModal, type MeasureCandidateTarget } from '@/components/MeasureCandidateModal';
import { MeasurementDetailView, type RejudgeUiState } from '@/components/MeasurementDetailView';
import { AppActionError, getRejudgeStatus, rejudgeEvalRun } from '@/lib/actions';
import type { GateMetricCiRow } from '@/lib/metric-cis';
import { MeasurementGroupCard } from '@/components/MeasurementGroupCard';
import { ValueSuiteBuilderPanel } from '@/components/ValueSuiteBuilderPanel';
import { McpReplayIncompleteBadge, McpReplayPanel } from '@/components/McpReplayPanel';
import { formatFallbackCardNotice } from '../../../shared/fallback-card';
import { formatInvalidAttemptsNotice } from '../../../shared/invalid-attempts';
import { getSuppressedReplayEffectFigureText, shouldSuppressReplayEffectFigure } from '../../../shared/mcp-replay';
import {
  IntegrityReviewIncompleteBadge,
  IntegrityReviewIncompleteCallout,
  ReviewProvenancePill,
} from '@/components/Wp38AuditPanels';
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
  SwrBadge,
} from '@/components/ui';
import type { BundleView } from '../../../shared/cc-types';
import type { DraftStartResponse } from '../../../shared/draft-types';
import { extractMeasurementGroups } from '../../../shared/measurement-group';
import { isShakedownVariant } from '../../../shared/pilot-shakedown';
import type { PartsOverviewResponse } from '../../../shared/parts-types';
import type { ReviewSummaryResponse } from '../../../shared/review-types';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';
import { NO_PARAMS, useCatalogParams, useJson, useKit, workspaceLink } from '@/lib/kit';
import {
  isClaudeCodeCandidateModelRow,
  resolveInstalledHarnessDefaultModel,
  type InstalledHarnessDefaults,
} from '@/lib/measure-candidate';
import { useSwrAnalyticsQuery, useSwrReviewQueue } from '@/lib/swr-query';
import { cn } from '@/lib/utils';
import {
  evalMlflowRunPath,
  evalReviewQueuesPath,
  MLFLOW_RUN_LINK_LABEL,
  parseReviewProvenance,
  resolveEvalExperimentId,
  resolveIntegrityReviewIncomplete,
  resolveIntegrityRunFlagsState,
} from '@/lib/wp38-display';
import {
  formatSignedPtsOneDecimal,
  formatVerdictBasisDetail,
  isLegacyWeightedBasis,
  LEGACY_WEIGHTED_BASIS_LABEL,
} from '@/lib/value-headline';
import {
  ago,
  conclusionTone,
  costPerPass,
  count,
  durationSec,
  firstReason,
  gateVerdict,
  groupGateRows,
  missableDrop,
  pct,
  reasonLines,
  runTiming,
  shortModel,
  signed,
  utc,
  VERDICT_LEGEND,
} from '@/lib/format';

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
  const kit = useKit();
  const bundlesRes = useJson<BundleView[]>('/api/cc/bundles');
  const evalExperimentId = resolveEvalExperimentId(bundlesRes.data);
  const reviewQueuesPath = evalReviewQueuesPath(evalExperimentId);
  const reviewQueuesHref = reviewQueuesPath ? workspaceLink(kit, reviewQueuesPath) : undefined;
  const partsRes = useJson<PartsOverviewResponse>('/api/cc/parts');
  const reviewSummaryRes = useJson<ReviewSummaryResponse>('/api/cc/review/summary');
  const reviewStatus =
    reviewSummaryRes.data && !Array.isArray(reviewSummaryRes.data) && typeof reviewSummaryRes.data.queue === 'string'
      ? reviewSummaryRes.data
      : null;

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
  const selectedRunNeedsFlags = useMemo(() => {
    if (!selectedRunRow) return false;
    const rung = gateVerdict(selectedRunRow).rung;
    return (
      resolveIntegrityReviewIncomplete(selectedRunRow.card_incomplete_kinds, rung) !== null ||
      parseReviewProvenance(selectedRunRow.card_review_provenance) !== null
    );
  }, [selectedRunRow]);
  const detailReviewDataset = useSwrAnalyticsQuery('review_dataset', params, { autoStart: selectedRunNeedsFlags });
  const detailReviewDatasetCreated = (detailReviewDataset.data?.[0]?.present ?? 0) > 0;
  const detailFlagParams = useMemo(
    () => ({ catalog: sql.string(kit.catalog), run_id: sql.string(selectedRunRow?.run_id ?? '') }),
    [kit.catalog, selectedRunRow?.run_id]
  );
  const detailIntegrityFlagsQuery = useSwrAnalyticsQuery('integrity_run_flags', detailFlagParams, {
    autoStart: selectedRunNeedsFlags && detailReviewDatasetCreated && Boolean(selectedRunRow?.run_id),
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

  const renderRow = (
    r: NonNullable<typeof gate.data>[number],
    armMeta?: { arm: string; isCurrent: boolean; comparisonId: string; currentRunId?: string }
  ) => {
    const v = gateVerdict(r);
    const suppressedEffectText = getSuppressedReplayEffectFigureText(
      r.card_mcp_replay,
      r.card_incomplete_kinds,
      v.rung
    );
    const suppressEffect = suppressedEffectText !== null;
    const reasonTip = [v.tooltip, ...reasonLines(r.reasons)].join('\n');
    const missable = missableDrop(v.rung, r.mde);
    const primaryReason = v.tone === 'bad' || v.rung === 'incomplete' ? firstReason(r.reasons) : null;
    const isGrouped = Boolean(armMeta);
    const suiteLabel = (typeof r.suite === 'string' ? r.suite : '').replace(/^suites\//, '') || '—';
    const isPilot = isShakedownVariant(r.variant);
    const promotable = isPromotableRun(r.run_id, v.rung, r.variant);
    const runLatency = latencyByRun.get(r.run_id);
    const latencyLabel = runLatency ? `${durationSec(runLatency.p50_sec)} / ${durationSec(runLatency.p95_sec)}` : '—';
    const costLabel = suppressEffect ? '—' : costPerPass(r.est_list_cost_per_success);
    const rowMetrics = metricsByRun.get(r.run_id) ?? [];
    const currentMetricsByName = new Map(
      (armMeta?.currentRunId ? (metricsByRun.get(armMeta.currentRunId) ?? []) : []).map((m) => [m.metric_name, m])
    );
    const mlflowRunPath = evalMlflowRunPath(evalExperimentId, r.mlflow_run_id);
    const mlflowRunHref = mlflowRunPath ? workspaceLink(kit, mlflowRunPath) : undefined;
    return (
      <TableRow key={r.run_id} className={cn(isGrouped ? 'bg-muted/25' : undefined, 'hover:bg-muted/35')}>
        <TableCell title={utc(r.gated_at)} className={cn(isGrouped ? 'border-l-2 border-l-primary pl-6' : 'pl-4')}>
          <div className="flex items-center gap-1.5">
            {armMeta && (
              <Badge variant={armMeta.isCurrent ? 'secondary' : 'outline'} className="whitespace-nowrap">
                {armMeta.arm}
              </Badge>
            )}
            <button
              type="button"
              data-testid={`open-measurement-${r.run_id}`}
              onClick={() => openRunDetail(r.run_id)}
              className="font-mono text-xs font-medium text-link underline-offset-4 hover:underline cursor-pointer text-left"
            >
              {r.run_id}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
            <span>{ago(r.gated_at)}</span>
            {mlflowRunHref && (
              <span data-testid={`eval-row-mlflow-link-${r.run_id}`} title={MLFLOW_RUN_LINK_LABEL}>
                <ExternalLink href={mlflowRunHref}>MLflow run</ExternalLink>
              </span>
            )}
          </div>
        </TableCell>
        <TableCell className="text-xs">
          <div>{r.harness}</div>
          <div className="font-mono text-muted-foreground">{shortModel(r.model)}</div>
        </TableCell>
        <TableCell className="max-w-64 truncate" title={`${r.suite ?? ''} ${r.variant ?? ''}`.trim()}>
          <span className="font-mono text-xs">{suiteLabel}</span>
          {r.variant && <div className="text-xs text-muted-foreground truncate">{r.variant}</div>}
        </TableCell>
        <TableCell className="text-xs text-muted-foreground">
          {r.trigger === 'periodic' ? 'canary' : r.trigger}
        </TableCell>
        <TableCell className="text-right font-medium tabular-nums">
          {suppressEffect ? (
            <span className="text-muted-foreground">—</span>
          ) : isLegacyWeightedBasis(r.pass_at_1_basis) ? (
            <>
              <div>{pct(r.pass_at_1)}</div>
              <div className="text-xs font-normal text-muted-foreground">{LEGACY_WEIGHTED_BASIS_LABEL}</div>
            </>
          ) : (
            <div>{pct(r.pass_at_1)}</div>
          )}
          {!suppressEffect && rowMetrics.length > 0 && (
            <div className="mt-1 space-y-0.5 text-xs font-normal text-muted-foreground">
              {rowMetrics.map((m) => (
                <div key={m.metric_name} className="whitespace-nowrap">
                  <span className="font-mono">metric.{m.metric_name}</span>: {pct(m.avg_score)} (n={m.trial_count})
                </div>
              ))}
            </div>
          )}
        </TableCell>
        <TableCell className="text-right tabular-nums">
          {suppressEffect ? (
            <span className="text-muted-foreground">—</span>
          ) : r.delta !== null && isLegacyWeightedBasis(r.pass_at_1_basis) ? (
            <>
              <div>{formatSignedPtsOneDecimal(r.delta)}</div>
              <div className="text-xs text-muted-foreground">
                {[
                  armMeta && !armMeta.isCurrent ? 'vs current, per-task mean' : 'per-task mean',
                  formatVerdictBasisDetail({ mde: r.mde }),
                ]
                  .filter(Boolean)
                  .join(', ')}
              </div>
            </>
          ) : (
            <>
              <div>{signed(r.delta)}</div>
              {armMeta && !armMeta.isCurrent && <div className="text-xs text-muted-foreground">vs current</div>}
            </>
          )}
          {!suppressEffect && armMeta && !armMeta.isCurrent && rowMetrics.length > 0 && (
            <div className="mt-1 space-y-0.5 text-xs text-muted-foreground">
              {rowMetrics.map((m) => {
                const cur = currentMetricsByName.get(m.metric_name);
                if (!cur) return null;
                const diff = m.avg_score - cur.avg_score;
                const label = `${signed(diff)} vs current on ${m.trial_count} trials (report-only)`;
                return (
                  <div key={m.metric_name} className="whitespace-nowrap">
                    <span className="font-mono">{m.metric_name}</span>: {label}
                  </div>
                );
              })}
            </div>
          )}
        </TableCell>
        <TableCell className="text-right text-xs tabular-nums whitespace-nowrap">
          {count(r.valid_trials)} valid, {count(r.excluded_trials)} excl.
        </TableCell>
        <TableCell
          className="text-right tabular-nums text-xs whitespace-nowrap"
          title={runLatency ? `${count(runLatency.trial_count)} trials` : 'No trial timing rows'}
        >
          {latencyLabel}
        </TableCell>
        <TableCell
          className="text-right tabular-nums text-xs whitespace-nowrap"
          title={suppressedEffectText ?? undefined}
        >
          {suppressEffect ? (
            <span className="text-muted-foreground" title={suppressedEffectText ?? undefined}>
              —
            </span>
          ) : (
            costLabel
          )}
        </TableCell>
        <TableCell className="max-w-72 whitespace-normal" title={reasonTip}>
          <div className="flex flex-wrap items-center gap-1">
            <StatusBadge tone={v.tone}>{v.label}</StatusBadge>
            {isPilot && (
              <Badge variant="outline" className="text-xs">
                Pilot (discarded)
              </Badge>
            )}
            <IntegrityReviewIncompleteBadge cardIncompleteKinds={r.card_incomplete_kinds} rung={v.rung} />
            {reviewQueuesHref && resolveIntegrityReviewIncomplete(r.card_incomplete_kinds, v.rung) && (
              <span className="text-xs font-medium" data-testid="gate-row-review-queues-link">
                <ExternalLink href={reviewQueuesHref}>Review queues</ExternalLink>
              </span>
            )}
            <McpReplayIncompleteBadge
              cardMcpReplay={r.card_mcp_replay}
              cardIncompleteKinds={r.card_incomplete_kinds}
              rung={v.rung}
            />
            {v.costsMore && (
              <span title={v.costsMore}>
                <StatusBadge tone="warn">Costs more</StatusBadge>
              </span>
            )}
            {(() => {
              const fb = formatFallbackCardNotice(r.card_fallback, r.card_incomplete_kinds);
              return fb ? (
                <span title={fb.summary}>
                  <StatusBadge tone={fb.tone}>{fb.badge}</StatusBadge>
                </span>
              ) : null;
            })()}
            {(() => {
              const inv = formatInvalidAttemptsNotice(r.card_tested);
              return inv?.flagged ? (
                <span title={inv.summary}>
                  <StatusBadge tone="warn">{inv.badge}</StatusBadge>
                </span>
              ) : null;
            })()}
          </div>
          {r.card_review_provenance && (
            <div className="mt-1">
              <ReviewProvenancePill provenance={r.card_review_provenance} />
            </div>
          )}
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
            <Button size="sm" variant="outline" onClick={() => openPromoteDrawer(r, v.label)}>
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
    <div className="min-w-0 max-w-full space-y-5">
      <div data-tour="evals">
        <PageHeader
          title={PAGE_PLAIN_COPY.evals.title}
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

      {/* ---- Measurement detail view (`board-evals-measurement.png`) ---- */}
      {selectedRunRow && (
        <MeasurementDetailView
          row={selectedRunRow}
          measurementGroup={selectedRunGroup}
          reviewStatus={reviewStatus}
          reviewQueuesHref={reviewQueuesHref}
          mlflowRunHref={(() => {
            const p = evalMlflowRunPath(evalExperimentId, selectedRunRow.mlflow_run_id);
            return p ? workspaceLink(kit, p) : undefined;
          })()}
          integrityFlags={selectedRunIntegrityFlags}
          latency={latencyByRun.get(selectedRunRow.run_id) ?? null}
          metrics={metricsByRun.get(selectedRunRow.run_id) ?? []}
          metricCis={metricCisByRun.get(selectedRunRow.run_id) ?? []}
          pilotTaskRates={isShakedownVariant(selectedRunRow.variant) ? (pilotTaskRates.data ?? []) : []}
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
      )}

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

          {latest && latestVerdict && (
            <Card className={cn('gap-0 py-0 overflow-hidden shadow-xs border-l-4', borderByTone[latestVerdict.tone])}>
              <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 border-b border-border/60 px-4 py-3">
                <div className="min-w-0 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <CardTitle className="text-sm font-semibold">Latest Gate Verdict</CardTitle>
                    <StatusBadge tone={latestVerdict.tone}>{latestVerdict.label}</StatusBadge>
                    {isShakedownVariant(latest.variant) && (
                      <Badge variant="outline" className="text-xs">
                        Pilot (discarded)
                      </Badge>
                    )}
                    <IntegrityReviewIncompleteBadge
                      cardIncompleteKinds={latest.card_incomplete_kinds}
                      rung={latestVerdict.rung}
                    />
                    <McpReplayIncompleteBadge
                      cardMcpReplay={latest.card_mcp_replay}
                      cardIncompleteKinds={latest.card_incomplete_kinds}
                      rung={latestVerdict.rung}
                    />
                    {latestVerdict.costsMore && <StatusBadge tone="warn">Costs more</StatusBadge>}
                    <Badge variant="secondary" className="font-mono text-xs">
                      {latest.run_id}
                    </Badge>
                    <Badge variant="outline" className="text-xs">
                      {latest.harness}
                    </Badge>
                    <Badge variant="outline" className="font-mono text-xs">
                      {shortModel(latest.model)}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                    <span>
                      Suite <span className="font-mono">{(latest.suite ?? '').replace(/^suites\//, '') || '—'}</span>
                    </span>
                    {latest.variant && <span>Variant {latest.variant}</span>}
                    <span>Trigger {latest.trigger === 'periodic' ? 'canary' : latest.trigger}</span>
                    <ReviewProvenancePill provenance={latest.card_review_provenance} />
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    data-testid="latest-inspect-measurement"
                    onClick={() => openRunDetail(latest.run_id)}
                  >
                    Inspect measurement
                  </Button>
                  {isPromotableRun(latest.run_id, latestVerdict.rung, latest.variant) && (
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
                <IntegrityReviewIncompleteCallout
                  cardIncompleteKinds={latest.card_incomplete_kinds}
                  rung={latestVerdict.rung}
                  reviewQueuesHref={reviewQueuesHref}
                />
                <McpReplayPanel
                  cardMcpReplay={latest.card_mcp_replay}
                  cardIncompleteKinds={latest.card_incomplete_kinds}
                  rung={latestVerdict.rung}
                  verdictLabel={latestVerdict.label}
                />
                <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
                  {shouldSuppressReplayEffectFigure(
                    latest.card_mcp_replay,
                    latest.card_incomplete_kinds,
                    latestVerdict.rung
                  ) ? null : isLegacyWeightedBasis(latest.pass_at_1_basis) ? (
                    <>
                      <Stat
                        label="Single-attempt pass rate (pass@1)"
                        value={pct(latest.pass_at_1)}
                        sub={LEGACY_WEIGHTED_BASIS_LABEL}
                      />
                      <Stat
                        label="vs baseline (per-task mean)"
                        value={latest.delta !== null ? formatSignedPtsOneDecimal(latest.delta) : '—'}
                        sub={latestMissable ?? undefined}
                      />
                    </>
                  ) : (
                    <>
                      <Stat label="Single-attempt pass rate (pass@1)" value={pct(latest.pass_at_1)} />
                      <Stat label="vs baseline" value={signed(latest.delta)} sub={latestMissable ?? undefined} />
                    </>
                  )}
                  <Stat label="Valid trials" value={count(latest.valid_trials)} />
                  <Stat label="Excluded trials" value={count(latest.excluded_trials)} />
                </div>
                <AttemptsExplainerBlock
                  testId="latest-gate-attempts-explainer"
                  compact
                  input={{
                    tasks: latest.tasks,
                    validTrials: latest.valid_trials,
                    basePassRate: latest.baseline_pass_at_1 ?? latest.pass_at_1,
                    measuredCiLow: latest.ci_low,
                    measuredCiHigh: latest.ci_high,
                    measuredMde: latest.mde,
                    margin:
                      latest.card_margin && latest.card_margin !== 'none' && Number.isFinite(Number(latest.card_margin))
                        ? Number(latest.card_margin)
                        : null,
                    cardInformativeTasks: latest.card_informative_tasks,
                    reasons: latest.reasons,
                    suppressMeasuredEffect: shouldSuppressReplayEffectFigure(
                      latest.card_mcp_replay,
                      latest.card_incomplete_kinds,
                      latestVerdict.rung
                    ),
                  }}
                />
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
              <CardFooter className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/35 px-4 py-1.5 text-xs text-muted-foreground">
                <span className="truncate">Source: cap_evals.harbor_gate_results (latest gated run; advisory)</span>
                <SwrBadge asOf={gate.asOf} refreshing={gate.refreshing} />
              </CardFooter>
            </Card>
          )}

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
                <div className="w-full overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="bg-muted/35 hover:bg-muted/35">
                        <TableHead className="pl-4 text-xs">Run</TableHead>
                        <TableHead className="text-xs">Harness, model</TableHead>
                        <TableHead className="text-xs">Suite, variant</TableHead>
                        <TableHead className="text-xs">Trigger</TableHead>
                        <TableHead className="text-right text-xs">Single-attempt pass rate (pass@1)</TableHead>
                        <TableHead className="text-right text-xs">vs baseline</TableHead>
                        <TableHead className="text-right text-xs">Trials</TableHead>
                        <TableHead className="text-right text-xs">p50 / p95</TableHead>
                        <TableHead className="text-right text-xs">$/pass</TableHead>
                        <TableHead className="text-xs">Verdict</TableHead>
                        <TableHead className="pr-4 text-right text-xs">Action</TableHead>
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
                                Comparison {entry.comparisonId}, {entry.rows.length}{' '}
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
                </div>
              )}
            </DataState>
          </Panel>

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
          <BenchmarkTaskUploadPanel />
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
      />
    </div>
  );
}
