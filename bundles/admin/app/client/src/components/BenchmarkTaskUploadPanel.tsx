import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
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
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  FlaskConical,
  FolderUp,
  Layers,
  Plus,
  RefreshCw,
  Trash2,
  UploadCloud,
} from 'lucide-react';
import { Link } from 'react-router';
import { DraftRunWatch } from '@/components/DraftRunWatch';
import { StudioTaskAdoption } from './studio/StudioTaskAdoption';
import { SuiteGatewayRun } from './SuiteGatewayRun';
import { SuiteMetricLockBanner } from '@/components/SuiteMetricLockBanner';
import { TaskAdvancedEditor } from '@/components/TaskAdvancedEditor';
import { ExternalLink, Failed, Loading, Nothing, Panel, RunningNote, StatusBadge } from '@/components/ui';
import { ProofLogSummary } from '@/components/ProofLogSummary';
import { formatDiffValue, safeRelativeChangeUrl } from '@/lib/assistant';
import { describeUploadedProof } from '@/lib/benchmark-run-status';
import { AUTH_FAILURE_EVENT } from '@/lib/kit';
import { getStudy, StudyApiError } from '@/lib/studies';
import { buildQuickConfirmPayload } from '@/lib/quick-edit-payloads';
import {
  ACTIVE_PROOF_STATES,
  buildWorkTypeOptions,
  dedupeStagedEntriesForDisplay,
  findUnselectedProvenIds,
  formatDraftTargetSuiteHeading,
  isBatchPlacementReady,
  MAX_PROOF_POLL_RETRIES,
  mergeStagedEntries,
  parseStrictMargin,
  type StagedTaskEntry,
} from '@/lib/staged-tasks';
import type { PendingDraftProposal, StudyTaskFilesProposal } from '../../../shared/assistant-types';
import {
  BENCHMARK_SAFE_ID_RE,
  type BenchmarkRunStatusResponse,
  type BenchmarkSuiteSummary,
  type BenchmarkSuitesResponse,
  type CustomTaskEntry,
  type ParsedGenerateSummary,
  type StagedBenchmarkTaskListItem,
  type StagedBenchmarkTaskSummary,
  type StagedBenchmarkTasksResponse,
  type UploadedProofRunSummary,
  type UploadedProofRunsResponse,
} from '../../../shared/benchmark-types';

const MAX_BATCH_IMPORT_TASKS = 25;
const MAX_MARGIN_RATIONALE_CHARS = 300;

const PROVE_PLAIN_DESCRIPTION = "Runs the task's reference and empty solutions in a Sandbox; no model calls";

interface PendingProveRequest {
  payload: { stagingId: string; taskSlug?: string } | { taskRepo: string; taskSlug: string };
  busyKey: string;
  taskLabel: string;
}

interface ActiveProofRun {
  runId: number;
  proofId: string;
  taskSlug: string;
  stagingId?: string;
  state: string;
  result: string | null;
  url: string | null;
  summary: ParsedGenerateSummary | null;
  proofIssue?: BenchmarkRunStatusResponse['proofIssue'];
  error: string | null;
}

type RecentStagedEntry = StagedTaskEntry & { draft?: StudyTaskFilesProposal };

export type DraftStages = ReadonlyMap<StudyTaskFilesProposal, 'staged' | 'proven'>;

interface StudioScope {
  target: string;
  suitePath: string;
  plannedSlugs: string[];
}

type SuiteDestinationMode = 'general' | 'targeted' | 'standalone';

interface QuickConfirmResponse {
  runId: number;
  jobId: number;
  url: string | null;
  changeId: string;
  changeUrl: string;
}

function defaultTaskChangeId(prefix: string, slug: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
  const clean = slug
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24);
  return `${prefix}-${clean || 'task'}-${stamp}`;
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function extractApiError(raw: unknown, fallback: string): { error: string; nextAction: string | null } {
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>;
    const error = typeof rec.error === 'string' && rec.error.trim() ? rec.error.trim() : fallback;
    const nextAction = typeof rec.nextAction === 'string' && rec.nextAction.trim() ? rec.nextAction.trim() : null;
    return { error, nextAction };
  }
  return { error: fallback, nextAction: null };
}

function suiteNameFromEnvPath(suitePath: string): string | null {
  const m = /^envs\/[^/]+\/suites\/([^/]+)\.yaml$/.exec(suitePath.trim());
  return m ? m[1] : null;
}

export interface QuarantinedTaskRow {
  task_name: string;
  task_checksum: string;
  recorded_at?: string | null;
  source_run_id?: string | null;
  answered_by?: string | null;
  proof_status?: string | null;
}

export function BenchmarkTaskUploadPanel({
  quarantinedTasks = [],
  draftTask,
  draftDisabled,
  studio,
  onDraftStagesChange,
  onSuiteApplied,
}: {
  quarantinedTasks?: readonly QuarantinedTaskRow[];
  draftTask?: StudyTaskFilesProposal;
  draftDisabled?: boolean;
  studio?: StudioScope;
  onDraftStagesChange?: (stages: DraftStages) => void;
  onSuiteApplied?: () => void;
} = {}) {
  const [suitesRes, setSuitesRes] = useState<BenchmarkSuitesResponse | null>(null);
  const [suitesLoading, setSuitesLoading] = useState(true);
  const [suitesError, setSuitesError] = useState<string | null>(null);
  const [suiteSelection, setSuiteSelection] = useState<string | null>(null);
  const [membershipTask, setMembershipTask] = useState<string | null>(null);

  const [stagingBusy, setStagingBusy] = useState(false);
  const [draftAttempt, setDraftAttempt] = useState<StudyTaskFilesProposal>();
  const currentDraft = useRef<StudyTaskFilesProposal | undefined>(undefined);
  useEffect(() => {
    currentDraft.current = draftDisabled ? undefined : draftTask;
    return () => {
      currentDraft.current = undefined;
    };
  }, [draftTask, draftDisabled]);
  const [stageError, setStageError] = useState<{ error: string; nextAction: string | null } | null>(null);
  const [staged, setStaged] = useState<StagedBenchmarkTaskSummary | null>(null);
  const activeStagingIdRef = useRef<string | null>(null);
  activeStagingIdRef.current = staged?.stagingId ?? null;
  const [recentStaged, setRecentStaged] = useState<RecentStagedEntry[]>([]);
  const stagedDraft = draftTask && recentStaged.find((entry) => entry.draft === draftTask);
  const [volumeStaged, setVolumeStaged] = useState<StagedBenchmarkTaskListItem[]>([]);
  const [stagedLoading, setStagedLoading] = useState(false);
  const [stagedError, setStagedError] = useState<{ error: string; nextAction: string | null } | null>(null);

  const [taskRepo, setTaskRepo] = useState('custom');
  const [taskSlug, setTaskSlug] = useState('');
  const [overwriteTask, setOverwriteTask] = useState(false);
  const [destinationMode, setDestinationMode] = useState<SuiteDestinationMode>(studio ? 'targeted' : 'general');
  const [batchPlacementChosen, setBatchPlacementChosen] = useState(false);
  const [generalSuiteName, setGeneralSuiteName] = useState('own-work');
  const [customTargetedSuiteName, setTargetedSuiteName] = useState('');
  const [workType, setWorkType] = useState('general');
  const [batchWorkTypeByStagingId, setBatchWorkTypeByStagingId] = useState<Record<string, string>>({});
  const [customBatchWorkTypeIds, setCustomBatchWorkTypeIds] = useState<Record<string, boolean>>({});
  const [margin, setMargin] = useState('0.10');
  const [marginRationale, setMarginRationale] = useState('');
  const [manualProofId, setManualProofId] = useState('');
  const [manualProofIdByStagingId, setManualProofIdByStagingId] = useState<Record<string, string>>({});
  const [selectedBatchIds, setSelectedBatchIds] = useState<string[]>([]);
  const [advancedProofOpen, setAdvancedProofOpen] = useState(false);
  const [coversSkills, setCoversSkills] = useState('');
  const [coversMcps, setCoversMcps] = useState('');
  const [coversHarnesses, setCoversHarnesses] = useState('');
  const [changeId, setChangeId] = useState('');
  const [note, setNote] = useState('');

  const [previewBusy, setPreviewBusy] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [draftError, setDraftError] = useState<{ error: string; nextAction: string | null } | null>(null);
  const [proposal, setProposal] = useState<PendingDraftProposal | null>(null);
  const [proposalTargetSuite, setProposalTargetSuite] = useState<{
    destinationMode: SuiteDestinationMode;
    suiteName: string | null;
    taskCount: number;
  } | null>(null);
  const [launched, setLaunched] = useState<QuickConfirmResponse | null>(null);
  const [studioDraftResult, setStudioDraftResult] = useState<'drafted' | 'mismatch' | null>(null);
  const [uploadDialogOpen, setUploadDialogOpen] = useState(false);
  const [recoverOpen, setRecoverOpen] = useState(false);
  const previewRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (uploadDialogOpen && (proposal || draftError)) {
      previewRef.current?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [uploadDialogOpen, proposal, draftError]);

  const [provePending, setProvePending] = useState<PendingProveRequest | null>(null);
  const [proveBusyKey, setProveBusyKey] = useState<string | null>(null);
  const [proveError, setProveError] = useState<string | null>(null);
  const [proveRun, setProveRun] = useState<ActiveProofRun | null>(null);
  const [proofPollTick, setProofPollTick] = useState(0);
  const [proofPollFailures, setProofPollFailures] = useState(0);
  const [sessionProofsByStagingId, setSessionProofsByStagingId] = useState<Record<string, ActiveProofRun>>({});
  const [recentProofRuns, setRecentProofRuns] = useState<UploadedProofRunSummary[]>([]);
  const [proofRunsLoading, setProofRunsLoading] = useState(false);
  const [invalidatedProofByStagingId, setInvalidatedProofByStagingId] = useState<
    Record<string, { at: number; runIds: number[]; showBanner: boolean }>
  >({});

  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const zipInputRef = useRef<HTMLInputElement | null>(null);
  const generalSuiteInitializedRef = useRef(false);

  const loadSuites = useCallback(async () => {
    setSuitesLoading(true);
    setSuitesError(null);
    try {
      const r = await fetch('/api/cc/benchmarks/suites');
      const raw = (await r.json().catch(() => null)) as BenchmarkSuitesResponse & { error?: string };
      if (!r.ok || !raw || !Array.isArray(raw.suites)) {
        setSuitesError(raw?.error ?? `Failed to load suites (HTTP ${r.status}).`);
        return;
      }
      setSuitesRes(raw);
      const activeEnvSuiteName = suiteNameFromEnvPath(raw.activeEvalSuite);
      if (activeEnvSuiteName && !generalSuiteInitializedRef.current) {
        generalSuiteInitializedRef.current = true;
        setGeneralSuiteName(activeEnvSuiteName);
      }
    } catch (e) {
      setSuitesError(e instanceof Error ? e.message : String(e));
    } finally {
      setSuitesLoading(false);
    }
  }, []);

  const loadProofRuns = useCallback(async () => {
    setProofRunsLoading(true);
    try {
      const r = await fetch('/api/cc/benchmarks/proof-runs');
      const raw = (await r.json().catch(() => null)) as UploadedProofRunsResponse | null;
      if (!r.ok || !raw || !Array.isArray(raw.runs)) return;
      setRecentProofRuns(raw.runs);
    } catch {
      // Best-effort sync; keep existing list if unavailable.
    } finally {
      setProofRunsLoading(false);
    }
  }, []);

  const loadStagedTasks = useCallback(async () => {
    setStagedLoading(true);
    try {
      const r = await fetch('/api/cc/benchmarks/staged');
      const raw = (await r.json().catch(() => null)) as
        | (StagedBenchmarkTasksResponse & { error?: string; nextAction?: string })
        | null;
      if (!r.ok) {
        if (r.status === 403 || (typeof raw?.error === 'string' && raw.error.trim())) {
          setStagedError(extractApiError(raw, `Could not list staged tasks (HTTP ${r.status}).`));
        }
        return;
      }
      if (!raw || !Array.isArray(raw.tasks)) return;
      setStagedError(null);
      setVolumeStaged(raw.tasks);
      const volumeIdSet = new Set(raw.tasks.map((t) => t.stagingId));
      setRecentStaged((prev) => prev.filter((item) => volumeIdSet.has(item.staged.stagingId)));
      setSelectedBatchIds((prev) => prev.filter((id) => volumeIdSet.has(id)));
      setStaged((prev) => (prev && !volumeIdSet.has(prev.stagingId) ? null : prev));
    } catch {
      // Best-effort sync; keep in-session entries if unavailable.
    } finally {
      setStagedLoading(false);
    }
  }, []);

  const inStudio = !!studio;
  useEffect(() => {
    void loadSuites();
    if (inStudio) return;
    void loadProofRuns();
    void loadStagedTasks();
  }, [inStudio, loadSuites, loadProofRuns, loadStagedTasks]);

  useEffect(() => {
    if (uploadDialogOpen) {
      void loadProofRuns();
      if (!inStudio) void loadStagedTasks();
    }
  }, [inStudio, uploadDialogOpen, loadProofRuns, loadStagedTasks]);

  useEffect(() => {
    if (!proveRun || !ACTIVE_PROOF_STATES.has(proveRun.state)) return;
    if (proofPollFailures >= MAX_PROOF_POLL_RETRIES) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const r = await fetch(`/api/cc/benchmarks/runs/${proveRun.runId}`);
          const raw = (await r.json().catch(() => null)) as BenchmarkRunStatusResponse | null;
          if (cancelled) return;
          if (!r.ok || !raw) {
            setProofPollFailures((prev) => prev + 1);
            setProofPollTick((prev) => prev + 1);
            return;
          }
          setProofPollFailures(0);
          const done = !ACTIVE_PROOF_STATES.has(raw.state);
          const summary = raw.generateSummary;
          const mismatch =
            summary?.proofPassed === true &&
            (summary.genId !== proveRun.proofId ||
              summary.taskSlug !== proveRun.taskSlug ||
              summary.status !== 'passed' ||
              Boolean(summary.proofErrors?.length));
          const issue = mismatch ? 'summary_mismatch' : raw.proofIssue;
          const cleanJob = raw.state === 'TERMINATED' && raw.result === 'SUCCESS' && !raw.error;
          const updatedRun: ActiveProofRun = {
            ...proveRun,
            state: raw.state,
            result: raw.result,
            url: raw.url ?? proveRun.url,
            summary: issue || (summary?.proofPassed && !cleanJob) ? null : summary,
            proofIssue: issue,
            error: raw.error ?? null,
          };
          setProveRun((prev) => (prev && prev.runId === proveRun.runId ? updatedRun : prev));
          if (proveRun.stagingId) {
            const sid = proveRun.stagingId;
            setSessionProofsByStagingId((prev) => ({ ...prev, [sid]: updatedRun }));
          }
          if (done) {
            void loadSuites();
            void loadProofRuns();
          } else {
            setProofPollTick((prev) => prev + 1);
          }
        } catch {
          if (cancelled) return;
          setProofPollFailures((prev) => prev + 1);
          setProofPollTick((prev) => prev + 1);
        }
      })();
    }, 3000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [proveRun, proofPollTick, proofPollFailures, loadSuites, loadProofRuns]);

  const activeEnvSuiteName = useMemo(
    () => (suitesRes ? suiteNameFromEnvPath(suitesRes.activeEvalSuite) : null),
    [suitesRes]
  );

  const studySuite = studio && suitesRes?.suites.find((s) => s.suitePath === studio.suitePath);
  const studySuiteName = studio && suiteNameFromEnvPath(studio.suitePath);
  // The draft API takes only a basename in the current environment. Never
  // redirect a shipped, unset or foreign suite to the active default.
  const targetedSuiteName = !studio
    ? customTargetedSuiteName
    : studySuiteName &&
        studio.suitePath === `envs/${studio.target}/suites/${studySuiteName}.yaml` &&
        (!studySuite || studySuite.isEditable)
      ? studySuiteName
      : '';
  const installedForStudy = studio
    ? (suitesRes?.customTasks ?? []).filter(
        (task) => studySuite?.tasks.includes(task.taskRelPath) && studio.plannedSlugs.includes(task.taskSlug)
      )
    : [];

  const effectiveSuiteName = useMemo(() => {
    if (destinationMode === 'general') return generalSuiteName.trim();
    if (destinationMode === 'targeted') return targetedSuiteName.trim();
    return '';
  }, [destinationMode, generalSuiteName, targetedSuiteName]);

  const targetsActiveDefaultSuite = useMemo(() => {
    if (!suitesRes || !effectiveSuiteName) return false;
    if (studio) return studio.suitePath === suitesRes.activeEvalSuite;
    return activeEnvSuiteName !== null && effectiveSuiteName === activeEnvSuiteName;
  }, [suitesRes, activeEnvSuiteName, effectiveSuiteName, studio]);

  const targetSuiteWorkTypes = useMemo(() => {
    if (studio) return studySuite?.profile?.work_types ?? undefined;
    if (!suitesRes) return undefined;
    const match =
      (effectiveSuiteName
        ? suitesRes.suites.find((s) => s.suiteName === effectiveSuiteName)
        : suitesRes.suites.find((s) => s.isActiveDefault)) ?? null;
    return match?.profile?.work_types ?? undefined;
  }, [studio, studySuite, suitesRes, effectiveSuiteName]);

  const trimmedManualProofId = manualProofId.trim();
  const proofIdError = useMemo(() => {
    if (!trimmedManualProofId) return null;
    if (!BENCHMARK_SAFE_ID_RE.test(trimmedManualProofId)) {
      return 'Proof ID must start with a lowercase letter or digit and use only a-z, 0-9, -, or _ (max 64 chars).';
    }
    return null;
  }, [trimmedManualProofId]);

  const trimmedMarginRationale = marginRationale.trim();
  const marginRationaleError = useMemo(() => {
    if (!trimmedMarginRationale) return null;
    if (Array.from(trimmedMarginRationale).length > MAX_MARGIN_RATIONALE_CHARS) {
      return `Margin rationale must be at most ${MAX_MARGIN_RATIONALE_CHARS} characters.`;
    }
    return null;
  }, [trimmedMarginRationale]);

  const parsedMargin = useMemo(() => parseStrictMargin(margin), [margin]);

  const resolvePassingProofForEntry = useCallback(
    (sid: string, allowManual = true): { proofId: string; startedAt: number } | null => {
      const savedManual = (manualProofIdByStagingId[sid] ?? '').trim();
      if (allowManual && savedManual && BENCHMARK_SAFE_ID_RE.test(savedManual)) {
        return { proofId: savedManual, startedAt: Number.MAX_SAFE_INTEGER };
      }
      const sProof = proveRun?.stagingId === sid ? proveRun : (sessionProofsByStagingId[sid] ?? null);
      if (sProof && sProof.summary?.proofPassed === true) {
        return { proofId: sProof.proofId, startedAt: Number.MAX_SAFE_INTEGER - 1 };
      }
      const inv = invalidatedProofByStagingId[sid];
      let newest: UploadedProofRunSummary | null = null;
      for (const r of recentProofRuns) {
        if (r.stagingId !== sid || r.proofPassed !== true) continue;
        if (inv && (inv.runIds.includes(r.run) || (r.startedAt ?? 0) <= inv.at)) continue;
        if (!newest || (r.startedAt ?? 0) > (newest.startedAt ?? 0)) {
          newest = r;
        }
      }
      if (newest) {
        return { proofId: newest.proofId, startedAt: newest.startedAt ?? 0 };
      }
      return null;
    },
    [manualProofIdByStagingId, proveRun, sessionProofsByStagingId, recentProofRuns, invalidatedProofByStagingId]
  );

  const resolvePassingProofIdForEntry = useCallback(
    (sid: string): string | null => resolvePassingProofForEntry(sid)?.proofId ?? null,
    [resolvePassingProofForEntry]
  );

  const activeSessionProof = useMemo(() => {
    if (!staged) return null;
    const candidate =
      proveRun?.stagingId === staged.stagingId ? proveRun : (sessionProofsByStagingId[staged.stagingId] ?? null);
    return candidate && candidate.summary?.proofPassed === true ? candidate : null;
  }, [staged, proveRun, sessionProofsByStagingId]);

  const matchedServerProof = useMemo(() => {
    if (!staged) return null;
    const inv = invalidatedProofByStagingId[staged.stagingId];
    let newest: UploadedProofRunSummary | null = null;
    for (const r of recentProofRuns) {
      if (r.stagingId !== staged.stagingId || r.proofPassed !== true) continue;
      if (inv && (inv.runIds.includes(r.run) || (r.startedAt ?? 0) <= inv.at)) continue;
      if (!newest || (r.startedAt ?? 0) > (newest.startedAt ?? 0)) {
        newest = r;
      }
    }
    return newest;
  }, [staged, recentProofRuns, invalidatedProofByStagingId]);

  const effectiveProofId = useMemo(() => {
    if (trimmedManualProofId) {
      return proofIdError ? null : trimmedManualProofId;
    }
    if (activeSessionProof) return activeSessionProof.proofId;
    if (matchedServerProof) return matchedServerProof.proofId;
    return null;
  }, [trimmedManualProofId, proofIdError, activeSessionProof, matchedServerProof]);

  const hasValidProof = Boolean(effectiveProofId) && !proofIdError;
  const singleMarginError = destinationMode !== 'standalone' && hasValidProof ? parsedMargin.error : null;
  const singleMarginRationaleError = destinationMode !== 'standalone' && hasValidProof ? marginRationaleError : null;

  // Only files staged here or explicitly recovered belong in Studio's batch.
  // The volume listing contains no study or revision identifier.
  const allStagedEntries = useMemo(
    () => mergeStagedEntries(recentStaged, studio ? [] : volumeStaged),
    [recentStaged, studio, volumeStaged]
  );
  const recoverable =
    studio && recoverOpen
      ? mergeStagedEntries([], volumeStaged).filter(
          (entry) =>
            studio.plannedSlugs.includes(entry.taskSlug) &&
            !recentStaged.some((current) => current.staged.stagingId === entry.staged.stagingId)
        )
      : [];

  useEffect(() => {
    if (!onDraftStagesChange) return;
    const stages = new Map<StudyTaskFilesProposal, 'staged' | 'proven'>();
    for (const { draft, staged } of recentStaged) {
      if (draft) stages.set(draft, resolvePassingProofForEntry(staged.stagingId, false) ? 'proven' : 'staged');
    }
    onDraftStagesChange(stages);
  }, [recentStaged, resolvePassingProofForEntry, onDraftStagesChange]);
  useEffect(() => () => onDraftStagesChange?.(new Map()), [onDraftStagesChange]);

  const displayedStagedEntries = useMemo(
    () =>
      dedupeStagedEntriesForDisplay({
        entries: allStagedEntries,
        resolvePassingProof: resolvePassingProofForEntry,
        activeStagingId: staged?.stagingId ?? null,
      }),
    [allStagedEntries, resolvePassingProofForEntry, staged?.stagingId]
  );

  const provenStagedEntries = useMemo(
    () => displayedStagedEntries.filter((d) => d.canSelectForBatch && d.passingProofId !== null),
    [displayedStagedEntries]
  );

  const selectedBatchEntries = useMemo(() => {
    const selectedSet = new Set(selectedBatchIds);
    return provenStagedEntries.filter((d) => selectedSet.has(d.entry.staged.stagingId)).map((d) => d.entry);
  }, [provenStagedEntries, selectedBatchIds]);
  const batchMarginError =
    destinationMode !== 'standalone' && selectedBatchEntries.length >= 2 ? parsedMargin.error : null;
  const canEditMarginRationale =
    destinationMode !== 'standalone' && (hasValidProof || selectedBatchEntries.length >= 2);

  const unselectedProvenIds = useMemo(
    () => findUnselectedProvenIds(provenStagedEntries, selectedBatchIds),
    [provenStagedEntries, selectedBatchIds]
  );

  const batchPlacementReady = useMemo(
    () =>
      isBatchPlacementReady({
        placementChosen: batchPlacementChosen,
        destinationMode,
        generalSuiteName,
        targetedSuiteName,
      }),
    [batchPlacementChosen, destinationMode, generalSuiteName, targetedSuiteName]
  );

  const generalSuites = useMemo(() => (suitesRes?.suites ?? []).filter((s) => s.group === 'general'), [suitesRes]);
  const targetedSuites = useMemo(() => (suitesRes?.suites ?? []).filter((s) => s.group === 'targeted'), [suitesRes]);
  const shippedSuites = useMemo(() => (suitesRes?.suites ?? []).filter((s) => s.group === 'shipped'), [suitesRes]);
  const editableSuites = useMemo(() => (suitesRes?.suites ?? []).filter((s) => s.isEditable), [suitesRes]);

  function selectStaged(entry: RecentStagedEntry) {
    setStaged(entry.staged);
    setTaskRepo(entry.taskRepo);
    setTaskSlug(entry.taskSlug);
    setChangeId(defaultTaskChangeId('chg-task', entry.taskSlug));
    setManualProofId(manualProofIdByStagingId[entry.staged.stagingId] ?? '');
    setDraftError(null);
    setProposal(null);
    setProposalTargetSuite(null);
  }

  const stagePayload = async (payload: Record<string, unknown>, draft?: StudyTaskFilesProposal) => {
    setStagingBusy(true);
    setDraftAttempt(draft);
    setStageError(null);
    try {
      if (draft) {
        // The ordinary upload endpoint accepts files only. Recheck the saved
        // revision and edit access just before sending anything to staging.
        const { study, canEdit } = await getStudy(draft.studyId);
        if (currentDraft.current !== draft) return;
        if (!canEdit) throw new StudyApiError(403, 'You no longer have access to edit this study.');
        if (
          study.study_id !== draft.studyId ||
          study.revision_num !== draft.expectedRevision ||
          study.status !== 'card_locked' ||
          !study.claims_matrix?.rows.some((r) => r.task_slug === draft.taskSlug)
        )
          throw new Error('The saved study changed. Reload the study and draft tests from the current plan.');
      }
      const r = await fetch('/api/cc/benchmarks/stage-task', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CAP-Request': '1' },
        body: JSON.stringify(payload),
      });
      if (draft && (r.status === 401 || r.status === 403)) {
        window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
        return;
      }
      const raw = (await r.json().catch(() => null)) as {
        staged?: StagedBenchmarkTaskSummary;
        error?: string;
        nextAction?: string;
      } | null;
      if (!r.ok || !raw?.staged) {
        setStageError(extractApiError(raw, `Staging failed (HTTP ${r.status}).`));
        return;
      }
      const s = raw.staged;
      if (studio && (draft ? s.suggestedSlug !== draft.taskSlug : !studio.plannedSlugs.includes(s.suggestedSlug))) {
        setStageError({
          error: `The uploaded task “${s.suggestedSlug}” doesn't match the plan.`,
          nextAction: 'Use a planned task name in task.toml and upload again.',
        });
        return;
      }
      const entry = { staged: s, taskRepo: s.suggestedRepo, taskSlug: s.suggestedSlug, draft };
      selectStaged(entry);
      if (!studio) setLaunched(null);
      if (draft && currentDraft.current === draft) setUploadDialogOpen(true);
      setManualProofId('');
      setAdvancedProofOpen(false);
      setRecentStaged((prev) => [
        entry,
        ...prev
          .filter((item) => item.staged.stagingId !== s.stagingId)
          .slice(0, studio ? undefined : MAX_BATCH_IMPORT_TASKS - 1),
      ]);
    } catch (e) {
      if (draft && e instanceof StudyApiError && (e.status === 401 || e.status === 403)) {
        window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
        return;
      }
      setStageError({ error: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setStagingBusy(false);
    }
  };

  const stageTaskFiles = (draft: StudyTaskFilesProposal) => {
    if (stagingBusy || currentDraft.current !== draft) return;
    const encoder = new TextEncoder();
    const files = draft.files.map(({ path, content }) => ({
      path,
      contentBase64: uint8ToBase64(encoder.encode(content)),
    }));
    void stagePayload({ files }, draft);
  };

  const handleZipChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    const buf = new Uint8Array(await file.arrayBuffer());
    await stagePayload({ zipBase64: uint8ToBase64(buf) });
  };

  const handleFolderChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (fileList.length === 0) return;
    const files: Array<{ path: string; contentBase64: string }> = [];
    for (const f of fileList) {
      const rel = (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name;
      const buf = new Uint8Array(await f.arrayBuffer());
      files.push({ path: rel, contentBase64: uint8ToBase64(buf) });
    }
    await stagePayload({ files });
  };

  const requestQuickPreview = async (
    body: Record<string, unknown>,
    targetSuiteMeta?: { destinationMode: SuiteDestinationMode; suiteName: string | null; taskCount: number } | null
  ) => {
    setPreviewBusy(true);
    setDraftError(null);
    setProposal(null);
    setProposalTargetSuite(null);
    if (!studio) setLaunched(null);
    try {
      const r = await fetch('/api/cc/draft/quick-preview', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CC-Action': 'draft-quick-preview',
        },
        body: JSON.stringify(body),
      });
      const raw = (await r.json().catch(() => null)) as PendingDraftProposal & { error?: string; nextAction?: string };
      if (!r.ok || !raw?.proposalToken) {
        setDraftError(extractApiError(raw, `Draft preview failed (HTTP ${r.status}).`));
        return;
      }
      setProposal(raw);
      setProposalTargetSuite(targetSuiteMeta ?? null);
    } catch (e) {
      setDraftError({ error: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setPreviewBusy(false);
    }
  };

  const handlePreviewUploadDraft = async () => {
    if (!staged) return;
    if (studio && !effectiveSuiteName) return;
    if (effectiveSuiteName && hasValidProof && parsedMargin.value === null) return;
    const splitCsv = (raw: string) =>
      raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    await requestQuickPreview(
      {
        kind: 'draft_benchmark_task',
        changeId: changeId.trim() || defaultTaskChangeId('chg-task', taskSlug),
        stagingId: staged.stagingId,
        taskRepo: taskRepo.trim(),
        taskSlug: taskSlug.trim(),
        overwriteTask,
        ...(effectiveProofId ? { proofId: effectiveProofId } : {}),
        ...(effectiveSuiteName
          ? {
              suiteName: effectiveSuiteName,
              workType: workType.trim() || 'general',
              ...(hasValidProof && parsedMargin.value !== null ? { margin: parsedMargin.value } : {}),
              ...(hasValidProof && trimmedMarginRationale ? { marginRationale: trimmedMarginRationale } : {}),
            }
          : {}),
        coversSkills: splitCsv(coversSkills),
        coversMcpServers: splitCsv(coversMcps),
        coversHarnesses: splitCsv(coversHarnesses),
        note: note.trim(),
      },
      {
        destinationMode,
        suiteName: effectiveSuiteName || null,
        taskCount: 1,
      }
    );
  };

  const handlePreviewBatchDraft = async () => {
    if (selectedBatchEntries.length < 2 || !batchPlacementReady) return;
    if (effectiveSuiteName && parsedMargin.value === null) return;
    const splitCsv = (raw: string) =>
      raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    const sharedCoversSkills = splitCsv(coversSkills);
    const sharedCoversMcps = splitCsv(coversMcps);
    const sharedCoversHarnesses = splitCsv(coversHarnesses);
    const batchTasks = selectedBatchEntries.map((entry) => {
      const sid = entry.staged.stagingId;
      const proofId = resolvePassingProofIdForEntry(sid);
      const isCurrent = staged?.stagingId === sid;
      const rowWorkType = (batchWorkTypeByStagingId[sid] ?? workType).trim() || 'general';
      return {
        stagingId: sid,
        taskRepo: isCurrent ? taskRepo.trim() || entry.taskRepo : entry.taskRepo,
        taskSlug: isCurrent ? taskSlug.trim() || entry.taskSlug : entry.taskSlug,
        overwriteTask,
        ...(proofId ? { proofId } : {}),
        ...(effectiveSuiteName
          ? {
              suiteName: effectiveSuiteName,
              workType: rowWorkType,
              ...(proofId && parsedMargin.value !== null ? { margin: parsedMargin.value } : {}),
              ...(proofId && trimmedMarginRationale ? { marginRationale: trimmedMarginRationale } : {}),
            }
          : {}),
        coversSkills: sharedCoversSkills,
        coversMcpServers: sharedCoversMcps,
        coversHarnesses: sharedCoversHarnesses,
      };
    });
    await requestQuickPreview(
      {
        kind: 'draft_benchmark_task',
        changeId: defaultTaskChangeId('chg-batch', effectiveSuiteName || 'tasks'),
        tasks: batchTasks,
        note: note.trim() || `Batch adopt ${batchTasks.length} proven benchmark tasks`,
      },
      {
        destinationMode,
        suiteName: effectiveSuiteName || null,
        taskCount: batchTasks.length,
      }
    );
  };

  const handleToggleTaskInSuite = async (task: CustomTaskEntry, suiteObj: BenchmarkSuiteSummary, enable: boolean) => {
    await requestQuickPreview({
      kind: 'edit_eval_suite',
      changeId: defaultTaskChangeId(
        enable ? 'chg-enable-task' : 'chg-disable-task',
        `${suiteObj.suiteName}-${task.taskSlug}`
      ),
      toggleTask: {
        suiteName: suiteObj.suiteName,
        taskRelPath: task.taskRelPath,
        enable,
      },
      note: `${enable ? 'Enable' : 'Disable'} ${task.taskRelPath} in suite ${suiteObj.suiteName}`,
    });
  };

  const handleRemoveTask = async (task: CustomTaskEntry) => {
    await requestQuickPreview({
      kind: 'remove_benchmark_task',
      changeId: defaultTaskChangeId('chg-rm-task', task.taskSlug),
      taskRepo: task.taskRepo,
      taskSlug: task.taskSlug,
      detachFromSuites: 'all',
      note: `Remove custom benchmark task ${task.taskRepo}/${task.taskSlug}`,
    });
  };

  const handleProveUploaded = async (
    payload: { stagingId: string; taskSlug?: string } | { taskRepo: string; taskSlug: string },
    busyKey: string
  ) => {
    setProveBusyKey(busyKey);
    setProveError(null);
    try {
      const r = await fetch('/api/cc/benchmarks/prove-uploaded', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CC-Action': 'prove-uploaded',
        },
        body: JSON.stringify(payload),
      });
      const raw = (await r.json().catch(() => null)) as {
        run?: number;
        proofId?: string;
        taskSlug?: string;
        error?: string;
      } | null;
      if (!r.ok || typeof raw?.run !== 'number' || typeof raw?.proofId !== 'string') {
        setProveError(raw?.error ?? `Could not start proof run (HTTP ${r.status}).`);
        return;
      }
      const startedRun: ActiveProofRun = {
        runId: raw.run,
        proofId: raw.proofId,
        taskSlug: raw.taskSlug ?? ('taskSlug' in payload && payload.taskSlug ? payload.taskSlug : 'task'),
        ...('stagingId' in payload ? { stagingId: payload.stagingId } : {}),
        state: 'RUNNING',
        result: null,
        url: null,
        summary: null,
        error: null,
      };
      setProofPollFailures(0);
      setProofPollTick(0);
      setProveRun(startedRun);
      if ('stagingId' in payload && payload.stagingId) {
        const sid = payload.stagingId;
        setSessionProofsByStagingId((prev) => ({ ...prev, [sid]: startedRun }));
        setInvalidatedProofByStagingId((prev) => {
          const cur = prev[sid];
          return cur ? { ...prev, [sid]: { ...cur, showBanner: false } } : prev;
        });
      }
    } catch (e) {
      setProveError(e instanceof Error ? e.message : String(e));
    } finally {
      setProveBusyKey(null);
    }
  };

  const handleConfirmProposal = async () => {
    if (!proposal) return;
    setConfirmBusy(true);
    setDraftError(null);
    try {
      const r = await fetch('/api/cc/draft/quick-confirm', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-CC-Action': 'draft-quick-confirm',
        },
        body: JSON.stringify(buildQuickConfirmPayload(proposal.proposalToken)),
      });
      const raw = (await r.json().catch(() => null)) as QuickConfirmResponse & { error?: string; nextAction?: string };
      if (!r.ok || typeof raw?.runId !== 'number') {
        setDraftError(extractApiError(raw, `Draft launch failed (HTTP ${r.status}).`));
        return;
      }
      setStudioDraftResult(null);
      setLaunched(raw);
      setProposal(null);
      setProposalTargetSuite(null);
      setUploadDialogOpen(false);
    } catch (e) {
      setDraftError({ error: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setConfirmBusy(false);
    }
  };

  const renderRecentProofRuns = (allowPick: boolean) => {
    const runs = studio
      ? recentProofRuns.filter((run) => {
          if (!staged || run.stagingId !== staged.stagingId) return false;
          const invalidated = invalidatedProofByStagingId[staged.stagingId];
          return !invalidated || (!invalidated.runIds.includes(run.run) && (run.startedAt ?? 0) > invalidated.at);
        })
      : recentProofRuns;
    if (runs.length === 0) return null;
    const history = (
      <div
        className="rounded-md border border-border/80 bg-muted/15 p-3 space-y-2 text-xs"
        data-testid="recent-proof-runs"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="font-semibold text-foreground">
            {studio ? 'Proof runs for this upload' : 'Your recent proof runs (synced from Databricks Jobs)'}
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={proofRunsLoading}
            onClick={() => void loadProofRuns()}
          >
            <RefreshCw className="size-3 mr-1" />
            {proofRunsLoading ? 'Syncing…' : 'Sync runs'}
          </Button>
        </div>
        <div
          className={allowPick ? 'max-h-60 space-y-1.5 overflow-y-auto' : 'space-y-1.5'}
          data-testid="proof-run-list"
        >
          {runs.map((r) => {
            const status = describeUploadedProof({
              ...r,
              summary: { proofPassed: r.proofPassed, status: null },
              error: null,
            });
            return (
              <div
                key={r.run}
                data-testid={`recent-proof-run-${r.proofId}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/60 bg-background px-2.5 py-1.5"
              >
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 min-w-0">
                  <code className="font-mono font-medium text-foreground">{r.taskSlug}</code>
                  <code className="font-mono text-[11px] text-muted-foreground">{r.proofId}</code>
                  <StatusBadge tone={status.tone} busy={status.busy}>
                    {status.label}
                  </StatusBadge>
                  {r.url && <ExternalLink href={r.url}>Open Databricks Job run</ExternalLink>}
                </div>
                {allowPick && staged && r.proofPassed === true && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`use-proof-id-${r.proofId}`}
                    onClick={() => {
                      setManualProofId(r.proofId);
                      setManualProofIdByStagingId((prev) => ({ ...prev, [staged.stagingId]: r.proofId }));
                      setAdvancedProofOpen(true);
                    }}
                  >
                    Use proof ID
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
    if (!allowPick) return history;
    return (
      <details className="space-y-2 text-xs" data-testid="proof-run-history">
        <summary className="cursor-pointer font-medium text-link">Recent proof runs ({runs.length})</summary>
        {history}
      </details>
    );
  };

  const renderProposalStatus = () => (
    <>
      {draftError && (
        <div className="space-y-1">
          <Failed error={draftError.error} />
          {draftError.nextAction && <div className="text-xs text-muted-foreground">{draftError.nextAction}</div>}
          <div className="text-[11px] text-muted-foreground">
            If a draft is refused, the staging folder is cleaned automatically — fix the issue and re-upload your task
            folder or <code>.zip</code> archive.
          </div>
        </div>
      )}

      {proposal && (
        <div
          className="rounded-lg border border-primary/40 bg-primary/5 p-4 space-y-3"
          data-testid="task-draft-preview"
        >
          {proposalTargetSuite && (
            <div
              data-testid="proposal-target-suite"
              className="rounded-md border border-primary/40 bg-background px-3 py-2 text-base font-semibold text-foreground"
            >
              {formatDraftTargetSuiteHeading(proposalTargetSuite)}
            </div>
          )}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold text-foreground">{proposal.summary}</div>
            <Badge variant="outline" className="font-mono text-[11px]">
              {proposal.changeId}
            </Badge>
          </div>
          {(proposal.diffLines?.length ?? 0) > 0 && (
            <div
              className={`rounded border border-border/70 bg-background p-2.5 text-[11px] font-mono space-y-1 ${uploadDialogOpen ? 'max-h-60 overflow-y-auto' : ''}`}
            >
              {(proposal.diffLines ?? []).map((line) => (
                <div key={`${line.file}:${line.path}:${line.op}`} className="break-all">
                  <span className="font-semibold">{line.op}</span> {line.file} ({line.path}):{' '}
                  {formatDiffValue(line.oldValue, 'old')} → {formatDiffValue(line.newValue, 'new')}
                </div>
              ))}
            </div>
          )}
          {(proposal.caveats?.length ?? 0) > 0 && (
            <ul className="list-disc pl-5 text-xs text-muted-foreground space-y-1">
              {(proposal.caveats ?? []).map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setProposal(null);
                setProposalTargetSuite(null);
              }}
            >
              <ArrowLeft className="size-3.5 mr-1" />
              Cancel
            </Button>
            <Button
              type="button"
              size="sm"
              data-testid="confirm-task-draft"
              disabled={confirmBusy}
              onClick={() => void handleConfirmProposal()}
            >
              <CheckCircle2 className="size-3.5 mr-1.5" />
              {confirmBusy ? 'Starting cap-draft-change…' : 'Confirm & draft change set'}
            </Button>
          </div>
        </div>
      )}

      {!studio && launched && (
        <div className="space-y-2">
          <DraftRunWatch
            run={launched.runId}
            initialChangeId={launched.changeId}
            initialUrl={launched.url}
            onDone={() => void loadSuites()}
            onNavigateAway={() => setUploadDialogOpen(false)}
          />
          <div className="text-[11px] text-muted-foreground">
            If <code>cap-draft-change</code> refuses this upload, the staging folder is cleaned automatically — fix the
            reported issue and re-upload your task folder or <code>.zip</code> archive.
          </div>
          {safeRelativeChangeUrl(launched.changeUrl) && (
            <div className="text-xs">
              <Link to={safeRelativeChangeUrl(launched.changeUrl)!} className="underline font-medium text-primary">
                Open {launched.changeUrl} to Plan, Approve &amp; Apply
              </Link>
            </div>
          )}
        </div>
      )}
    </>
  );

  const suiteNotice = studio && (
    <p className="break-all text-sm">
      {effectiveSuiteName ? (
        <>
          Study suite · <code>{studio.suitePath}</code>
        </>
      ) : (
        'Choose an editable suite in Step 5 before previewing a change set.'
      )}
    </p>
  );
  const editor = (
    <>
      {draftTask && (
        <div className="space-y-3" data-testid="study-task-review">
          <p>
            {draftTask.files.length} synthetic task files ·{' '}
            {stagedDraft
              ? resolvePassingProofForEntry(stagedDraft.staged.stagingId, false)
                ? 'Proof passed. Review the change set before adoption.'
                : 'Staged. Review the files and proof before adoption.'
              : 'Unproven. Check the instructions, fixtures, solutions and tests against your criteria. Staging saves the files for a separate proof and change review.'}
          </p>
          <div className="divide-y divide-border rounded-md border border-border">
            {draftTask.files.map(({ path, content }) => (
              <details key={path} className="p-2">
                <summary className="cursor-pointer break-all font-mono text-xs text-link">{path}</summary>
                <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words bg-muted p-2 text-xs">
                  {content}
                </pre>
              </details>
            ))}
          </div>
          {stageError && draftAttempt === draftTask && (
            <p role="alert" className="text-destructive">
              {stageError.error} {stageError.nextAction}
            </p>
          )}
          {stagedDraft ? (
            <Button
              type="button"
              variant="outline"
              data-testid="review-staged-draft"
              onClick={() => {
                if (stagedDraft.staged.stagingId !== staged?.stagingId) selectStaged(stagedDraft);
                setUploadDialogOpen(true);
              }}
            >
              Review staged task
            </Button>
          ) : (
            <Button
              type="button"
              data-testid="stage-study-task"
              disabled={draftDisabled || stagingBusy}
              onClick={() => stageTaskFiles(draftTask)}
            >
              {stagingBusy ? 'Staging…' : 'Stage draft'}
            </Button>
          )}
        </div>
      )}
      {/* ---- Bring Your Own Benchmark upload dialog (opened via + Upload task) ---- */}
      <Dialog open={uploadDialogOpen} onOpenChange={setUploadDialogOpen}>
        <DialogContent className="sm:max-w-3xl max-h-[85vh] overflow-y-auto overflow-x-hidden">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <UploadCloud className="size-4 text-primary" />
              {studio ? 'Stage and prove planned tasks' : 'Upload benchmark task (Bring Your Own Benchmark)'}
            </DialogTitle>
            <DialogDescription>
              {studio
                ? `Use the planned task name in task.toml. Planned tasks · ${studio.plannedSlugs.join(', ')}`
                : 'Import a hand-built Harbor task through a governed change set — into the active default general suite for holistic harness evaluation, or a separate opt-in targeted suite when testing a specific tool, skill, or MCP server.'}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            {suiteNotice}
            {studySuite?.metricLock?.locked && <p className="text-sm">Metrics are locked for this suite.</p>}
            <Alert data-testid="utf8-text-only-notice">
              <AlertTriangle className="size-4 text-warning-foreground" />
              <AlertTitle className="text-xs font-semibold">UTF-8 text-only tasks (no binary files)</AlertTitle>
              <AlertDescription className="text-xs leading-relaxed">
                Uploaded benchmark tasks must contain <strong>UTF-8 text files only</strong> (max 128 files, 1 MB per
                file, 3 MB total / 4 MB <code>.zip</code>). Binary files (for example a <code>repo.tar.gz</code> archive
                in <code>environment/</code>) are refused by design — generate binary fixtures inside{' '}
                <code>environment/Dockerfile</code> instead. Required files: <code>task.toml</code>,{' '}
                <code>instruction.md</code>, <code>environment/Dockerfile</code>, <code>tests/test.sh</code>,{' '}
                <code>solution/solve.sh</code>.
              </AlertDescription>
            </Alert>

            <div className="flex flex-wrap items-center gap-3">
              <input
                ref={folderInputRef}
                type="file"
                multiple
                // @ts-expect-error webkitdirectory is standard in Chromium/WebKit/Firefox for folder upload
                webkitdirectory=""
                className="hidden"
                onChange={(e) => void handleFolderChange(e)}
              />
              <input
                ref={zipInputRef}
                type="file"
                accept=".zip"
                className="hidden"
                onChange={(e) => void handleZipChange(e)}
              />
              <Button
                type="button"
                variant="outline"
                disabled={stagingBusy}
                onClick={() => folderInputRef.current?.click()}
              >
                <FolderUp className="size-4 mr-1.5" />
                {stagingBusy ? 'Staging…' : 'Upload task folder'}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={stagingBusy}
                onClick={() => zipInputRef.current?.click()}
              >
                <UploadCloud className="size-4 mr-1.5" />
                {stagingBusy ? 'Staging…' : 'Upload .zip archive'}
              </Button>
              {studio && (
                <Button
                  type="button"
                  variant="outline"
                  aria-expanded={recoverOpen}
                  data-testid="studio-recover-uploads"
                  onClick={() => {
                    if (!recoverOpen) void loadStagedTasks();
                    setRecoverOpen(!recoverOpen);
                  }}
                >
                  {recoverOpen ? 'Hide previous uploads' : 'Find previous uploads'}
                </Button>
              )}
            </div>

            {studio && recoverOpen && (
              <div className="max-h-60 overflow-y-auto space-y-2 text-xs">
                <p>
                  These uploads match planned names and may come from another study. Check the files before using them.
                </p>
                {stagedLoading
                  ? 'Checking previous uploads…'
                  : !stagedError && !recoverable.length && 'No matching uploads.'}
                {recoverable.map((entry) => (
                  <div key={entry.staged.stagingId} className="flex flex-wrap items-center justify-between gap-2">
                    <code>
                      {entry.taskRepo}/{entry.taskSlug} · {entry.staged.stagingId} · {entry.staged.stagedAt}
                    </code>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid={`recover-staged-${entry.staged.stagingId}`}
                      onClick={() => {
                        setRecentStaged((prev) => [entry, ...prev]);
                        selectStaged(entry);
                      }}
                    >
                      Open for review
                    </Button>
                  </div>
                ))}
              </div>
            )}

            {stageError && !draftAttempt && (
              <div className="space-y-1">
                <Failed error={stageError.error} />
                {stageError.nextAction && <div className="text-xs text-muted-foreground">{stageError.nextAction}</div>}
              </div>
            )}

            {stagedError && (
              <div className="space-y-1" data-testid="staged-list-error">
                <Failed error={stagedError.error} />
                {stagedError.nextAction && (
                  <div className="text-xs text-muted-foreground">{stagedError.nextAction}</div>
                )}
              </div>
            )}

            {displayedStagedEntries.length > 0 && (
              <div
                className="rounded-md border border-border/80 bg-muted/15 p-3 space-y-2 text-xs"
                data-testid="recent-staged-tasks"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-semibold text-foreground">
                    Staged tasks ({displayedStagedEntries.length}){stagedLoading ? ' · syncing…' : ''} — select any task
                    to preview/prove, or check 2+ proven tasks to adopt together
                  </div>
                  {provenStagedEntries.length >= 2 && (
                    <div className="flex flex-wrap items-center gap-1.5" data-testid="batch-adopt-bar">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid="select-all-proven-btn"
                        onClick={() =>
                          setSelectedBatchIds(
                            provenStagedEntries.slice(0, MAX_BATCH_IMPORT_TASKS).map((d) => d.entry.staged.stagingId)
                          )
                        }
                      >
                        Select all proven ({provenStagedEntries.length})
                      </Button>
                      {selectedBatchEntries.length > 0 && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          data-testid="clear-batch-select-btn"
                          onClick={() => setSelectedBatchIds([])}
                        >
                          Clear
                        </Button>
                      )}
                      <Button
                        type="button"
                        size="sm"
                        data-testid="preview-batch-adopt-btn"
                        disabled={
                          previewBusy ||
                          selectedBatchEntries.length < 2 ||
                          !batchPlacementReady ||
                          Boolean(batchMarginError) ||
                          (destinationMode !== 'standalone' && Boolean(marginRationaleError)) ||
                          (destinationMode === 'targeted' && !targetedSuiteName.trim())
                        }
                        onClick={() => void handlePreviewBatchDraft()}
                      >
                        {previewBusy ? 'Preparing batch…' : `Preview batch change set (${selectedBatchEntries.length})`}
                      </Button>
                    </div>
                  )}
                </div>
                {provenStagedEntries.length >= 2 && (
                  <div
                    data-testid="batch-shared-controls"
                    className="rounded border border-border/70 bg-background p-2.5 space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-semibold text-foreground">
                        Batch suite placement &amp; shared settings{' '}
                        <span className="font-normal text-muted-foreground">(applies to every task in the batch)</span>
                      </div>
                      {!batchPlacementReady && (
                        <span
                          data-testid="batch-placement-required-hint"
                          className="text-[11px] font-medium text-warning-foreground"
                        >
                          Choose a suite placement before previewing the batch.
                        </span>
                      )}
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                      <div className="space-y-1">
                        <label htmlFor="batch-placement-mode" className="text-[11px] font-medium text-foreground">
                          Suite placement
                        </label>
                        <select
                          id="batch-placement-mode"
                          data-testid="batch-placement-mode"
                          aria-label="Batch suite placement"
                          value={batchPlacementChosen ? destinationMode : ''}
                          onChange={(e) => {
                            const val = e.target.value;
                            if (val === 'general' || val === 'targeted' || val === 'standalone') {
                              setDestinationMode(val);
                              setBatchPlacementChosen(true);
                            } else {
                              setBatchPlacementChosen(false);
                            }
                          }}
                          className="w-full rounded border border-border bg-background px-2 py-1 text-xs h-7"
                        >
                          <option value="">Choose suite placement…</option>
                          {studio ? (
                            <option value="targeted" disabled={!effectiveSuiteName}>
                              {studio.suitePath || 'No suite chosen'}
                            </option>
                          ) : (
                            <>
                              <option value="general">
                                Active default / general suite ({generalSuiteName.trim() || 'own-work'})
                              </option>
                              <option value="targeted">Separate opt-in targeted suite</option>
                              <option value="standalone">Standalone task only (no suite)</option>
                            </>
                          )}
                        </select>
                      </div>
                      {batchPlacementChosen && destinationMode === 'general' && (
                        <div className="space-y-1">
                          <label htmlFor="batch-general-suite-name" className="text-[11px] font-medium text-foreground">
                            General suite name
                          </label>
                          <input
                            id="batch-general-suite-name"
                            data-testid="batch-general-suite-input"
                            aria-label="Batch general suite name"
                            type="text"
                            value={generalSuiteName}
                            onChange={(e) => setGeneralSuiteName(e.target.value)}
                            placeholder="own-work"
                            className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs h-7"
                          />
                        </div>
                      )}
                      {!studio && batchPlacementChosen && destinationMode === 'targeted' && (
                        <div className="space-y-1">
                          <label
                            htmlFor="batch-targeted-suite-name"
                            className="text-[11px] font-medium text-foreground"
                          >
                            Opt-in targeted suite name
                          </label>
                          <input
                            id="batch-targeted-suite-name"
                            data-testid="batch-targeted-suite-input"
                            aria-label="Batch opt-in targeted suite name"
                            type="text"
                            value={targetedSuiteName}
                            onChange={(e) => setTargetedSuiteName(e.target.value)}
                            placeholder="e.g. sql-tool-checks"
                            className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs h-7"
                          />
                        </div>
                      )}
                      <div className="space-y-1">
                        <label htmlFor="batch-shared-margin" className="text-[11px] font-medium text-foreground">
                          Margin (0–1)
                        </label>
                        <input
                          id="batch-shared-margin"
                          data-testid="batch-shared-margin"
                          aria-label="Batch margin"
                          type="text"
                          value={margin}
                          onChange={(e) => setMargin(e.target.value)}
                          disabled={batchPlacementChosen && destinationMode === 'standalone'}
                          className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs h-7 disabled:opacity-60"
                        />
                      </div>
                    </div>
                    <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                      <div className="space-y-1">
                        <label htmlFor="batch-covers-skills" className="text-[11px] font-medium text-foreground">
                          Covers skills (optional)
                        </label>
                        <input
                          id="batch-covers-skills"
                          data-testid="batch-shared-covers-skills"
                          aria-label="Batch covers skills"
                          type="text"
                          value={coversSkills}
                          onChange={(e) => setCoversSkills(e.target.value)}
                          className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs h-7"
                        />
                      </div>
                      <div className="space-y-1">
                        <label htmlFor="batch-covers-mcps" className="text-[11px] font-medium text-foreground">
                          Covers MCP servers (optional)
                        </label>
                        <input
                          id="batch-covers-mcps"
                          data-testid="batch-shared-covers-mcps"
                          aria-label="Batch covers MCP servers"
                          type="text"
                          value={coversMcps}
                          onChange={(e) => setCoversMcps(e.target.value)}
                          className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs h-7"
                        />
                      </div>
                      <div className="space-y-1">
                        <label htmlFor="batch-covers-harnesses" className="text-[11px] font-medium text-foreground">
                          Covers harnesses (optional)
                        </label>
                        <input
                          id="batch-covers-harnesses"
                          data-testid="batch-shared-covers-harnesses"
                          aria-label="Batch covers harnesses"
                          type="text"
                          value={coversHarnesses}
                          onChange={(e) => setCoversHarnesses(e.target.value)}
                          className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs h-7"
                        />
                      </div>
                    </div>
                  </div>
                )}
                {selectedBatchEntries.length > 0 && unselectedProvenIds.length > 0 && (
                  <div
                    data-testid="unselected-proven-notice"
                    className="flex flex-wrap items-center justify-between gap-2 rounded border border-warning/50 bg-warning/10 px-2.5 py-1.5 text-xs"
                  >
                    <span className="font-medium text-foreground">
                      {unselectedProvenIds.length} proven not selected
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="add-unselected-proven-btn"
                      onClick={() =>
                        setSelectedBatchIds((prev) => {
                          const merged = [...prev];
                          for (const id of unselectedProvenIds) {
                            if (merged.length >= MAX_BATCH_IMPORT_TASKS) break;
                            if (!merged.includes(id)) merged.push(id);
                          }
                          return merged;
                        })
                      }
                    >
                      Add
                    </Button>
                  </div>
                )}
                <div className="max-h-60 overflow-y-auto space-y-1.5">
                  {displayedStagedEntries.map((item) => {
                    const entry = item.entry;
                    const sid = entry.staged.stagingId;
                    const isSelected = staged?.stagingId === sid;
                    const sProof = proveRun?.stagingId === sid ? proveRun : (sessionProofsByStagingId[sid] ?? null);
                    const srvProof = recentProofRuns.find((r) => r.stagingId === sid) ?? null;
                    const passingProofId = item.passingProofId;
                    const savedManualProof = (manualProofIdByStagingId[sid] ?? '').trim();
                    const isManualProof = Boolean(
                      savedManualProof &&
                        BENCHMARK_SAFE_ID_RE.test(savedManualProof) &&
                        passingProofId === savedManualProof
                    );
                    const displayProofId = passingProofId ?? sProof?.proofId ?? srvProof?.proofId ?? null;
                    const checkedForBatch = selectedBatchIds.includes(sid) && item.canSelectForBatch;
                    const rowWorkTypeValue = batchWorkTypeByStagingId[sid] ?? (workType.trim() || 'general');
                    const workTypeOptions = buildWorkTypeOptions({
                      sharedWorkType: workType.trim() || 'general',
                      suiteWorkTypes: targetSuiteWorkTypes,
                      currentRowWorkType: batchWorkTypeByStagingId[sid],
                    });
                    const isCustomRowWorkType = Boolean(customBatchWorkTypeIds[sid]);
                    const statusLabel =
                      studio && isManualProof
                        ? 'Manual proof ID'
                        : passingProofId !== null
                          ? 'Proof passed'
                          : sProof && ACTIVE_PROOF_STATES.has(sProof.state)
                            ? 'Proving…'
                            : srvProof && ACTIVE_PROOF_STATES.has(srvProof.state)
                              ? 'Proving…'
                              : sProof?.summary?.proofPassed === false || srvProof?.proofPassed === false
                                ? 'Proof failed'
                                : 'Not proven';
                    const statusTone =
                      statusLabel === 'Proof passed'
                        ? 'good'
                        : statusLabel === 'Proof failed'
                          ? 'bad'
                          : statusLabel === 'Proving…'
                            ? 'info'
                            : 'neutral';
                    return (
                      <div
                        key={sid}
                        data-testid={`recent-staged-row-${sid}`}
                        className={`flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 ${
                          isSelected ? 'border-primary/50 bg-primary/5' : 'border-border/60 bg-background'
                        }`}
                      >
                        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
                          <input
                            type="checkbox"
                            data-testid={`batch-select-${sid}`}
                            aria-label={`Select ${entry.taskSlug} for batch adopt`}
                            disabled={!item.canSelectForBatch}
                            title={
                              !item.canSelectForBatch
                                ? 'Prove this task (or link a passing Proof ID) to include in a batch change set'
                                : `Include ${entry.taskSlug} in batch change set`
                            }
                            checked={checkedForBatch}
                            onChange={(e) => {
                              const nextChecked = e.target.checked;
                              setSelectedBatchIds((prev) =>
                                nextChecked
                                  ? prev.includes(sid) || prev.length >= MAX_BATCH_IMPORT_TASKS
                                    ? prev
                                    : [...prev, sid]
                                  : prev.filter((id) => id !== sid)
                              );
                            }}
                          />
                          <code className="font-mono font-medium text-foreground">{entry.taskSlug}</code>
                          <span className="font-mono text-[11px] text-muted-foreground">{sid}</span>
                          {displayProofId && (
                            <span
                              data-testid={`staged-row-proof-${sid}`}
                              className="font-mono text-[11px] text-muted-foreground"
                            >
                              {isManualProof ? `proof: manual ${savedManualProof}` : `proof: ${displayProofId}`}
                            </span>
                          )}
                          <StatusBadge tone={statusTone}>{statusLabel}</StatusBadge>
                          {item.hiddenDuplicateCount > 0 && (
                            <span data-testid={`deduped-copies-${sid}`} className="text-[11px] text-muted-foreground">
                              (newest passing proof; {item.hiddenDuplicateCount} older/unproven{' '}
                              {item.hiddenDuplicateCount === 1 ? 'copy' : 'copies'} hidden)
                            </span>
                          )}
                          {checkedForBatch && destinationMode !== 'standalone' && (
                            <div className="flex items-center gap-1.5">
                              <select
                                data-testid={`batch-work-type-${sid}`}
                                aria-label={`Work type for ${entry.taskSlug}`}
                                value={isCustomRowWorkType ? '__custom__' : rowWorkTypeValue}
                                onChange={(e) => {
                                  const nextVal = e.target.value;
                                  if (nextVal === '__custom__') {
                                    setCustomBatchWorkTypeIds((prev) => ({ ...prev, [sid]: true }));
                                    setBatchWorkTypeByStagingId((prev) => ({
                                      ...prev,
                                      [sid]: prev[sid] ?? (workType.trim() || 'general'),
                                    }));
                                  } else {
                                    setCustomBatchWorkTypeIds((prev) => ({ ...prev, [sid]: false }));
                                    setBatchWorkTypeByStagingId((prev) => ({ ...prev, [sid]: nextVal }));
                                  }
                                }}
                                className="rounded border border-border bg-background px-1.5 py-0.5 text-[11px] h-6"
                              >
                                {workTypeOptions.map((opt) => (
                                  <option key={opt} value={opt}>
                                    {opt}
                                  </option>
                                ))}
                                <option value="__custom__">Custom…</option>
                              </select>
                              {isCustomRowWorkType && (
                                <input
                                  type="text"
                                  data-testid={`batch-work-type-custom-${sid}`}
                                  aria-label={`Custom work type for ${entry.taskSlug}`}
                                  value={batchWorkTypeByStagingId[sid] ?? ''}
                                  onChange={(e) =>
                                    setBatchWorkTypeByStagingId((prev) => ({ ...prev, [sid]: e.target.value }))
                                  }
                                  placeholder="custom-work-type"
                                  className="w-32 rounded border border-border bg-background px-1.5 py-0.5 text-[11px] h-6"
                                />
                              )}
                            </div>
                          )}
                        </div>
                        {isSelected ? (
                          <Badge variant="secondary" className="text-[10px]">
                            Selected
                          </Badge>
                        ) : (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            data-testid={`select-staged-${sid}`}
                            onClick={() => selectStaged(entry)}
                          >
                            Select
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {staged && (
              <div className="rounded-lg border border-border bg-muted/20 p-4 space-y-4" data-testid="staged-task-form">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs space-y-0.5">
                    <div className="font-semibold text-foreground">
                      Staged: <code>{staged.taskName ?? `${staged.suggestedRepo}/${staged.suggestedSlug}`}</code>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-muted-foreground">
                      {staged.files.length > 0 ? (
                        <>
                          <span>{staged.files.length} UTF-8 files</span>
                          <span>{(staged.totalBytes / 1024).toFixed(1)} KiB</span>
                        </>
                      ) : (
                        <span>Staged on volume</span>
                      )}
                      {staged.taskChecksum && (
                        <span>
                          checksum <code className="font-mono">{staged.taskChecksum.slice(0, 12)}</code>
                        </span>
                      )}
                      {staged.hasMetricsJson && <span>includes tests/metrics.json</span>}
                      {staged.usesFromSessionTemplate && <span>from-session template</span>}
                    </div>
                  </div>
                  <Badge variant="outline" className="text-xs">
                    {hasValidProof ? `Proof linked (${effectiveProofId})` : 'Not proven yet (static scan only)'}
                  </Badge>
                </div>

                <div
                  data-testid="staged-per-task-fields"
                  className="space-y-3 rounded-md border border-border/70 bg-background/70 p-3"
                >
                  <div className="text-xs font-semibold text-foreground">
                    This task only{' '}
                    <span className="font-normal text-muted-foreground">
                      (applies only to {staged.suggestedSlug}; work type is set per row for batches)
                    </span>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div className="space-y-1">
                      <label htmlFor="byob-task-repo" className="text-xs font-medium text-foreground">
                        Task repo folder
                      </label>
                      <input
                        id="byob-task-repo"
                        type="text"
                        value={taskRepo}
                        onChange={(e) => setTaskRepo(e.target.value)}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs h-8"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="byob-task-slug" className="text-xs font-medium text-foreground">
                        Task slug
                      </label>
                      <input
                        id="byob-task-slug"
                        type="text"
                        readOnly={!!studio}
                        value={taskSlug}
                        onChange={(e) => setTaskSlug(e.target.value)}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs h-8"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="byob-change-id" className="text-xs font-medium text-foreground">
                        Change ID
                      </label>
                      <input
                        id="byob-change-id"
                        type="text"
                        value={changeId}
                        onChange={(e) => setChangeId(e.target.value)}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs h-8"
                      />
                    </div>
                  </div>
                </div>

                {/* Shared across batch: suite placement, margin, covers, note */}
                <div
                  data-testid="staged-shared-fields"
                  className="space-y-3 rounded-md border border-border/70 bg-background/70 p-3"
                >
                  <div className="text-xs font-semibold text-foreground">
                    Shared settings{' '}
                    <span className="font-normal text-muted-foreground">
                      (applies to every task in the batch: suite, margin, covers, note)
                    </span>
                  </div>
                  {studio ? (
                    suiteNotice
                  ) : (
                    <fieldset className="space-y-2 rounded-md border border-border/80 bg-background p-3">
                      <legend className="px-1 text-xs font-semibold text-foreground">Suite placement</legend>
                      <div className="space-y-2 text-xs">
                        <label className="flex items-start gap-2 cursor-pointer">
                          <input
                            type="radio"
                            name="suite-destination"
                            checked={destinationMode === 'general'}
                            onChange={() => {
                              setDestinationMode('general');
                              setBatchPlacementChosen(true);
                            }}
                            className="mt-0.5"
                          />
                          <span>
                            <strong>Active default / general suite</strong> — holistic benchmark applicable to the
                            harness as a whole.
                          </span>
                        </label>
                        {destinationMode === 'general' && (
                          <div className="pl-6 max-w-sm">
                            <input
                              type="text"
                              aria-label="General suite name"
                              value={generalSuiteName}
                              onChange={(e) => {
                                setGeneralSuiteName(e.target.value);
                                setBatchPlacementChosen(true);
                              }}
                              placeholder="own-work"
                              className="w-full rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs h-8"
                            />
                          </div>
                        )}

                        <label className="flex items-start gap-2 cursor-pointer">
                          <input
                            type="radio"
                            name="suite-destination"
                            checked={destinationMode === 'targeted'}
                            onChange={() => {
                              setDestinationMode('targeted');
                              setBatchPlacementChosen(true);
                            }}
                            className="mt-0.5"
                          />
                          <span>
                            <strong>Separate opt-in targeted suite</strong> — use ONLY when this benchmark specifically
                            tests a particular tool, skill, or MCP server (keeps it separate from holistic default evals
                            and easy to turn off).
                          </span>
                        </label>
                        {destinationMode === 'targeted' && (
                          <div className="pl-6 max-w-sm">
                            <input
                              type="text"
                              aria-label="Opt-in targeted suite name"
                              value={targetedSuiteName}
                              onChange={(e) => {
                                setTargetedSuiteName(e.target.value);
                                setBatchPlacementChosen(true);
                              }}
                              placeholder="e.g. sql-tool-checks"
                              className="w-full rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs h-8"
                            />
                          </div>
                        )}

                        <label className="flex items-start gap-2 cursor-pointer">
                          <input
                            type="radio"
                            name="suite-destination"
                            checked={destinationMode === 'standalone'}
                            onChange={() => {
                              setDestinationMode('standalone');
                              setBatchPlacementChosen(true);
                            }}
                            className="mt-0.5"
                          />
                          <span>
                            <strong>Standalone task only</strong> — import task files without attaching to a suite yet.
                          </span>
                        </label>
                      </div>
                    </fieldset>
                  )}

                  {targetsActiveDefaultSuite && (
                    <Alert className="border-warning/50 bg-warning/10 py-2" data-testid="active-suite-baseline-warning">
                      <AlertTriangle className="size-4 text-warning-foreground" />
                      <AlertTitle className="text-xs font-semibold">
                        Active default suite baseline notice ({suitesRes?.activeEvalSuite})
                      </AlertTitle>
                      <AlertDescription className="text-[11px] leading-relaxed">
                        {overwriteTask ? (
                          <>
                            Replacing this task changes its checksum: prior rolling baselines stop matching it (listed
                            as <code>checksum changed</code> and excluded from the delta; fewer than 2 shared tasks
                            reads <code>Incomplete</code>), and older named <code>--baseline-run-ids</code> will no
                            longer match <code>suite_digest</code>.
                          </>
                        ) : (
                          <>
                            This new task has no baseline on its first gated runs (listed as <code>added</code> and
                            excluded from the delta; fewer than 2 shared tasks reads <code>Incomplete</code>), and older
                            named <code>--baseline-run-ids</code> will no longer match the updated{' '}
                            <code>suite_digest</code>. 2-arm Measure runs compare cleanly on the updated suite.
                          </>
                        )}
                      </AlertDescription>
                    </Alert>
                  )}

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div className="space-y-1">
                      <label htmlFor="byob-work-type" className="text-xs font-medium text-foreground">
                        Work type (default; per row in batch)
                      </label>
                      <input
                        id="byob-work-type"
                        type="text"
                        value={workType}
                        onChange={(e) => setWorkType(e.target.value)}
                        disabled={destinationMode === 'standalone'}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1 text-xs h-8"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="byob-margin" className="text-xs font-medium text-foreground">
                        Margin (0–1)
                      </label>
                      <input
                        id="byob-margin"
                        type="text"
                        value={margin}
                        onChange={(e) => setMargin(e.target.value)}
                        disabled={destinationMode === 'standalone' || !hasValidProof}
                        aria-describedby={!hasValidProof ? 'byob-margin-unproven-hint' : undefined}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs h-8 disabled:opacity-60 disabled:cursor-not-allowed"
                      />
                      {!hasValidProof ? (
                        <p
                          id="byob-margin-unproven-hint"
                          data-testid="byob-margin-unproven-hint"
                          className="text-[11px] text-muted-foreground leading-snug"
                        >
                          Unproven tasks join a suite as non-gating diagnostics; prove the task to set a gating margin.
                          Or paste a passing Proof ID under Advanced below.
                        </p>
                      ) : singleMarginError ? (
                        <p data-testid="byob-margin-error" className="text-[11px] text-destructive leading-snug">
                          {singleMarginError}
                        </p>
                      ) : null}
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="byob-note" className="text-xs font-medium text-foreground">
                        Change note (optional)
                      </label>
                      <input
                        id="byob-note"
                        type="text"
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                        placeholder="Why this benchmark is added"
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1 text-xs h-8"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div className="space-y-1">
                      <label htmlFor="byob-covers-skills" className="text-xs font-medium text-foreground">
                        Covers skills (comma-separated, optional)
                      </label>
                      <input
                        id="byob-covers-skills"
                        type="text"
                        value={coversSkills}
                        onChange={(e) => setCoversSkills(e.target.value)}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs h-8"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="byob-covers-mcps" className="text-xs font-medium text-foreground">
                        Covers MCP servers (optional)
                      </label>
                      <input
                        id="byob-covers-mcps"
                        type="text"
                        value={coversMcps}
                        onChange={(e) => setCoversMcps(e.target.value)}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs h-8"
                      />
                    </div>
                    <div className="space-y-1">
                      <label htmlFor="byob-covers-harnesses" className="text-xs font-medium text-foreground">
                        Covers harnesses (optional)
                      </label>
                      <input
                        id="byob-covers-harnesses"
                        type="text"
                        value={coversHarnesses}
                        onChange={(e) => setCoversHarnesses(e.target.value)}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs h-8"
                      />
                    </div>
                  </div>
                </div>

                <details
                  open={advancedProofOpen}
                  onToggle={(e) => setAdvancedProofOpen((e.currentTarget as HTMLDetailsElement).open)}
                  data-testid="byob-advanced-proof-id"
                  className="rounded-md border border-border/80 bg-background px-3 py-2 text-xs"
                >
                  <summary className="cursor-pointer font-medium text-foreground select-none">
                    Advanced — Proof ID &amp; margin rationale
                    {effectiveProofId ? ` (${effectiveProofId})` : ' (optional)'}
                  </summary>
                  <div className="mt-2.5 space-y-3">
                    <div className="space-y-1.5">
                      <label htmlFor="byob-proof-id" className="text-xs font-medium text-foreground block">
                        Proof ID (this task only)
                      </label>
                      <input
                        id="byob-proof-id"
                        aria-label="Proof ID"
                        type="text"
                        value={manualProofId}
                        onChange={(e) => {
                          const val = e.target.value;
                          setManualProofId(val);
                          if (staged) {
                            setManualProofIdByStagingId((prev) => ({ ...prev, [staged.stagingId]: val }));
                          }
                        }}
                        placeholder={effectiveProofId ?? 'e.g. proof-mxfvtvsq-b56b5a07'}
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs h-8"
                      />
                      {proofIdError ? (
                        <p data-testid="byob-proof-id-error" className="text-[11px] text-destructive">
                          {proofIdError}
                        </p>
                      ) : (
                        <p className="text-[11px] text-muted-foreground leading-snug">
                          A proof is bound to the folder&apos;s <code>files_manifest</code>, not the staging ID —
                          re-uploading the same unchanged folder can reuse an earlier passing Proof ID.{' '}
                          <code>cap-draft-change</code> verifies the manifest fail-closed before attaching a gating
                          margin.
                        </p>
                      )}
                    </div>

                    <div className="space-y-1.5">
                      <label htmlFor="byob-margin-rationale" className="text-xs font-medium text-foreground block">
                        Margin rationale (shared across batch, optional, &lt;= {MAX_MARGIN_RATIONALE_CHARS} chars)
                      </label>
                      <input
                        id="byob-margin-rationale"
                        aria-label="Margin rationale"
                        type="text"
                        maxLength={MAX_MARGIN_RATIONALE_CHARS}
                        value={marginRationale}
                        onChange={(e) => setMarginRationale(e.target.value)}
                        disabled={!canEditMarginRationale}
                        placeholder="Why this regression tolerance fits this suite"
                        className="w-full rounded-md border border-border bg-background px-2.5 py-1 text-xs h-8 disabled:opacity-60 disabled:cursor-not-allowed"
                      />
                      {canEditMarginRationale && marginRationaleError && (
                        <p data-testid="byob-margin-rationale-error" className="text-[11px] text-destructive">
                          {marginRationaleError}
                        </p>
                      )}
                    </div>
                  </div>
                </details>

                {invalidatedProofByStagingId[staged.stagingId]?.showBanner && (
                  <Alert className="border-warning/50 bg-warning/10 py-2" data-testid="proof-invalidated-banner">
                    <AlertTriangle className="size-4 text-warning-foreground" />
                    <AlertTitle className="text-xs font-semibold">Prior proof invalidated by edit</AlertTitle>
                    <AlertDescription className="text-[11px] leading-relaxed">
                      Task files were modified after staging — run <strong>Prove</strong> again before setting a gating
                      margin.
                    </AlertDescription>
                  </Alert>
                )}

                <TaskAdvancedEditor
                  staged={staged}
                  onTaskEdited={(updated, proofInvalidated) => {
                    setStaged((prev) => (prev?.stagingId === updated.stagingId ? updated : prev));
                    setRecentStaged((prev) =>
                      prev.map((item) =>
                        item.staged.stagingId === updated.stagingId
                          ? { ...item, staged: updated, draft: proofInvalidated ? undefined : item.draft }
                          : item
                      )
                    );
                    setVolumeStaged((prev) =>
                      prev.map((item) =>
                        item.stagingId === updated.stagingId
                          ? {
                              ...item,
                              taskChecksum: updated.taskChecksum,
                              fileCount: updated.files.length,
                              totalBytes: updated.totalBytes,
                              hasMetricsJson: updated.hasMetricsJson,
                              usesFromSessionTemplate: updated.usesFromSessionTemplate,
                            }
                          : item
                      )
                    );
                    if (proofInvalidated) {
                      const sid = updated.stagingId;
                      const priorServerRunIds = recentProofRuns.filter((r) => r.stagingId === sid).map((r) => r.run);
                      setInvalidatedProofByStagingId((prev) => ({
                        ...prev,
                        [sid]: {
                          at: Date.now(),
                          runIds: Array.from(new Set([...(prev[sid]?.runIds ?? []), ...priorServerRunIds])),
                          showBanner: true,
                        },
                      }));
                      if (activeStagingIdRef.current === sid) {
                        setProposal(null);
                        setManualProofId('');
                      }
                      setManualProofIdByStagingId((prev) => {
                        const next = { ...prev };
                        delete next[sid];
                        return next;
                      });
                      setSelectedBatchIds((prev) => prev.filter((id) => id !== sid));
                      setSessionProofsByStagingId((prev) => {
                        const next = { ...prev };
                        delete next[sid];
                        return next;
                      });
                      setProveRun((prev) => (prev && prev.stagingId === sid ? null : prev));
                    }
                  }}
                />

                <label className="flex items-center gap-2 text-xs cursor-pointer">
                  <input type="checkbox" checked={overwriteTask} onChange={(e) => setOverwriteTask(e.target.checked)} />
                  <span>Overwrite if this custom task path already exists in installed inputs</span>
                </label>

                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    data-testid="prove-staged-task-btn"
                    title={PROVE_PLAIN_DESCRIPTION}
                    disabled={proveBusyKey === `staged:${staged.stagingId}` || previewBusy}
                    onClick={() =>
                      setProvePending({
                        payload: {
                          stagingId: staged.stagingId,
                          taskSlug: taskSlug.trim() || staged.suggestedSlug,
                        },
                        busyKey: `staged:${staged.stagingId}`,
                        taskLabel: taskSlug.trim() || staged.suggestedSlug,
                      })
                    }
                  >
                    <FlaskConical className="size-3.5 mr-1.5" aria-hidden="true" />
                    {proveBusyKey === `staged:${staged.stagingId}` ? 'Starting proof…' : 'Prove'}
                  </Button>
                  <Button
                    type="button"
                    data-testid="preview-upload-draft-btn"
                    disabled={
                      previewBusy ||
                      !taskRepo.trim() ||
                      !taskSlug.trim() ||
                      (destinationMode === 'targeted' && !targetedSuiteName.trim()) ||
                      Boolean(proofIdError) ||
                      Boolean(singleMarginError) ||
                      Boolean(singleMarginRationaleError)
                    }
                    onClick={() => void handlePreviewUploadDraft()}
                  >
                    {previewBusy ? 'Preparing preview…' : 'Preview governed change set'}
                  </Button>
                </div>
              </div>
            )}

            {uploadDialogOpen && (proposal || draftError || (!studio && launched)) && (
              <div ref={previewRef}>{renderProposalStatus()}</div>
            )}
            {uploadDialogOpen && proveError && <Failed title="Prove refused" error={proveError} />}
            {uploadDialogOpen &&
              proveRun &&
              (!studio || (staged && proveRun.stagingId === staged.stagingId)) &&
              (() => {
                const status = describeUploadedProof(proveRun);
                return (
                  <div
                    data-testid="prove-uploaded-dialog-status"
                    className="rounded-lg border border-border bg-muted/25 px-3.5 py-2.5 text-xs space-y-1"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="font-medium text-foreground">
                        Started proof run <code className="font-mono">{proveRun.runId}</code> ({proveRun.proofId}) via{' '}
                        <code>cap-benchmark-generate</code> (<code>mode=prove_uploaded</code>)
                      </div>
                      <StatusBadge tone={status.tone} busy={status.busy}>
                        {status.label}
                      </StatusBadge>
                    </div>
                    {proveRun.url && <ExternalLink href={proveRun.url}>Open Databricks Job run</ExternalLink>}
                    {status.busy && (
                      <RunningNote heading="Proving uploaded task..." data-testid="proof-dialog-running-note">
                        This proof job is running in the background. Status updates here automatically while open.
                      </RunningNote>
                    )}
                    {status.detail && (
                      <div
                        data-testid="proof-dialog-summary-detail"
                        className={status.tone === 'bad' ? 'text-destructive' : 'text-muted-foreground'}
                      >
                        {status.detail}
                      </div>
                    )}
                    {proofPollFailures > 0 && (
                      <div data-testid="proof-dialog-poll-warning" className="text-warning-foreground">
                        {proofPollFailures >= MAX_PROOF_POLL_RETRIES
                          ? 'Could not refresh proof status after repeated errors; click Refresh or open the Databricks Job run.'
                          : 'Temporary status refresh error (retrying…)'}
                      </div>
                    )}
                    {proveRun.summary && (
                      <ProofLogSummary summary={proveRun.summary} jobRunUrl={proveRun.url} showJobLink={false} />
                    )}
                    {proveRun.error && <div className="text-destructive">{proveRun.error}</div>}
                  </div>
                );
              })()}
            {uploadDialogOpen && renderRecentProofRuns(true)}
          </div>
        </DialogContent>
      </Dialog>

      {/* ---- Prove confirmation dialog ---- */}
      <Dialog
        open={provePending !== null}
        onOpenChange={(open) => {
          if (!open) setProvePending(null);
        }}
      >
        <DialogContent className="sm:max-w-md" data-testid="prove-confirm-dialog">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <FlaskConical className="size-4 text-primary" aria-hidden="true" />
              <span>Prove {provePending?.taskLabel ?? 'task'}</span>
            </DialogTitle>
            <DialogDescription>{PROVE_PLAIN_DESCRIPTION}.</DialogDescription>
          </DialogHeader>
          <div className="flex items-center justify-end gap-2 pt-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setProvePending(null)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="default"
              size="sm"
              data-testid="prove-confirm-submit"
              disabled={proveBusyKey !== null || !provePending}
              onClick={() => {
                if (!provePending) return;
                const req = provePending;
                setProvePending(null);
                void handleProveUploaded(req.payload, req.busyKey);
              }}
            >
              Start proof
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );

  if (studio) {
    return (
      <div className="space-y-3" data-testid="benchmark-task-upload-section">
        {suiteNotice}
        {editor}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="open-upload-task-dialog"
            onClick={() => setUploadDialogOpen(true)}
          >
            Upload or recover files{recentStaged.length > 0 && ' · Review staged tasks and batches'}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={suitesLoading || stagedLoading || proofRunsLoading}
            onClick={() => {
              void loadSuites();
              void loadProofRuns();
              void loadStagedTasks();
              setProofPollFailures(0);
            }}
          >
            Refresh status
          </Button>
        </div>
        {!uploadDialogOpen && renderProposalStatus()}
        {/* Keep the watch and adoption here, independent of the dialog and selected proposal. */}
        {launched && (
          <div key={launched.runId} className="space-y-2" data-testid="studio-draft-status">
            {studioDraftResult === 'drafted' ? (
              <>
                <p role="status" className="text-sm">
                  Change set drafted · Run <ExternalLink href={launched.url}>{launched.runId}</ExternalLink>
                </p>
                <StudioTaskAdoption
                  changeId={launched.changeId}
                  onApplied={() => {
                    void loadSuites();
                    void loadStagedTasks();
                    onSuiteApplied?.();
                  }}
                />
              </>
            ) : studioDraftResult === 'mismatch' ? (
              <Failed error="The draft result did not match the requested change. Check the run before continuing." />
            ) : (
              <DraftRunWatch
                run={launched.runId}
                initialChangeId={launched.changeId}
                initialUrl={launched.url}
                onDone={(status) => {
                  if (status.refusedReason || status.result !== 'SUCCESS') return;
                  const matched =
                    status.state === 'TERMINATED' &&
                    status.run === launched.runId &&
                    status.changeId === launched.changeId &&
                    safeRelativeChangeUrl(status.changeUrl) === `/change-sets/${encodeURIComponent(launched.changeId)}`;
                  setStudioDraftResult(matched ? 'drafted' : 'mismatch');
                }}
              />
            )}
          </div>
        )}
        {!uploadDialogOpen && proveError && <Failed title="Prove refused" error={proveError} />}
        {!uploadDialogOpen &&
          proveRun &&
          (!draftTask || (stagedDraft && proveRun.stagingId === stagedDraft.staged.stagingId)) && (
            <p role="status" className="text-xs">
              {proveRun.taskSlug} · {describeUploadedProof(proveRun).label} · {proveRun.proofId}{' '}
              {proveRun.url && <ExternalLink href={proveRun.url}>Open Databricks Job run</ExternalLink>}
            </p>
          )}
        {suitesError && <Failed error={suitesError} />}
        {installedForStudy.length > 0 && (
          <details className="text-sm">
            <summary className="cursor-pointer text-link">
              Installed tasks in this plan ({installedForStudy.length})
            </summary>
            {installedForStudy.map((task) => (
              <div key={task.taskRelPath} className="mt-2 flex flex-wrap items-center gap-2">
                <code>{task.taskRelPath}</code>
                {task.proofStatus === 'proven' ? (
                  'Verified'
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid={`prove-task-${task.taskSlug}`}
                    disabled={proveBusyKey !== null || previewBusy}
                    onClick={() =>
                      setProvePending({
                        payload: { taskRepo: task.taskRepo, taskSlug: task.taskSlug },
                        busyKey: `task:${task.taskRelPath}`,
                        taskLabel: task.taskName ?? task.taskSlug,
                      })
                    }
                  >
                    Prove
                  </Button>
                )}
              </div>
            ))}
          </details>
        )}
      </div>
    );
  }

  // Use the exact suite and task paths. Different repositories can use the same
  // slug, and a task may belong to several suites.
  const suites = suitesRes?.suites ?? [];
  const tasks = suitesRes?.customTasks ?? [];
  const assignedPaths = new Set(suites.flatMap((suite) => suite.tasks));
  const unassigned = tasks.filter((task) => !assignedPaths.has(task.taskRelPath));
  const selectedSuite =
    suiteSelection === 'unassigned'
      ? undefined
      : (suites.find((suite) => suite.suitePath === suiteSelection) ??
        suites.find((suite) => suite.isActiveDefault) ??
        suites[0]);
  const selectedPaths = new Set(selectedSuite?.tasks);
  const visibleTasks = selectedSuite ? tasks.filter((task) => selectedPaths.has(task.taskRelPath)) : unassigned;

  function selectSuite(path: string) {
    setSuiteSelection(path);
    setMembershipTask(null);
  }

  function suiteGroup(title: string, group: BenchmarkSuiteSummary[]) {
    return (
      <section className="min-w-0 rounded-md border border-border p-3 space-y-2">
        <h3 className="font-semibold text-foreground">{title}</h3>
        {!group.length && <p className="text-muted-foreground">None</p>}
        <div className="max-h-64 space-y-1.5 overflow-y-auto p-1">
          {group.map((suite) => {
            const selected = selectedSuite?.suitePath === suite.suitePath;
            return (
              <Button
                key={suite.suitePath}
                type="button"
                variant={selected ? 'secondary' : 'ghost'}
                aria-pressed={selected}
                data-testid={`select-suite-${suite.suitePath}`}
                onClick={() => selectSuite(suite.suitePath)}
                className="h-auto w-full flex-wrap justify-between gap-1 whitespace-normal px-2 py-2 text-left text-xs aria-pressed:ring-1 aria-pressed:ring-primary"
              >
                <code className="min-w-0 break-all">{suite.suitePath}</code>
                <span className="flex flex-wrap items-center gap-1">
                  {suite.isActiveDefault && <Badge>Active</Badge>}
                  {suite.metricLock?.locked && <Badge variant="outline">Metrics locked</Badge>}
                  {suite.isEditable
                    ? `${suite.tasks.length} ${suite.tasks.length === 1 ? 'task' : 'tasks'}`
                    : 'Release'}
                </span>
              </Button>
            );
          })}
        </div>
      </section>
    );
  }

  return (
    <div className="space-y-4" data-testid="benchmark-task-upload-section">
      {editor}
      {/* ---- Card 2: Suites & Custom Tasks (toggle targeted suites on/off, honest proof badge, remove, + Upload task) ---- */}
      <Panel
        title="Suites & custom tasks"
        description="Select a suite to review its tasks. Use Manage membership to add or remove a task from editable suites through a governed change set."
        source="Installed INPUTS manifest + cap_evals.harbor_trials (oracle/nop proof status), read as you (OBO)"
        icon={<Layers />}
        iconTone="neutral"
        action={
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="open-upload-task-dialog"
              onClick={() => setUploadDialogOpen(true)}
            >
              <Plus className="size-3.5 mr-1" />
              Upload task
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => {
                void loadSuites();
                void loadProofRuns();
                void loadStagedTasks();
              }}
            >
              <RefreshCw className="size-3.5 mr-1.5" />
              Refresh
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          {!uploadDialogOpen && displayedStagedEntries.length > 0 && (
            <div
              data-testid="page-staged-uploads-summary"
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-muted/20 px-3 py-2 text-xs"
            >
              <div className="flex flex-wrap items-center gap-2 text-foreground">
                <UploadCloud className="size-3.5 text-primary shrink-0" aria-hidden="true" />
                <span className="font-medium">
                  {displayedStagedEntries.length} staged {displayedStagedEntries.length === 1 ? 'upload' : 'uploads'} (
                  {provenStagedEntries.length} proven)
                </span>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="open-staged-uploads-btn"
                onClick={() => setUploadDialogOpen(true)}
              >
                → Open
              </Button>
            </div>
          )}
          {!uploadDialogOpen && stagedError && (
            <div className="space-y-1" data-testid="page-staged-list-error">
              <Failed error={stagedError.error} />
              {stagedError.nextAction && <div className="text-xs text-muted-foreground">{stagedError.nextAction}</div>}
            </div>
          )}
          {!uploadDialogOpen && renderProposalStatus()}
          {proveError && <Failed title="Prove refused" error={proveError} />}
          {proveRun &&
            (() => {
              const status = describeUploadedProof(proveRun);
              return (
                <div
                  data-testid="prove-uploaded-status"
                  className="rounded-lg border border-border bg-muted/25 px-3.5 py-2.5 text-xs space-y-1"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-medium text-foreground">
                      Uploaded task proof: <code className="font-mono">{proveRun.taskSlug}</code>{' '}
                      <span className="font-mono text-muted-foreground">({proveRun.proofId})</span>
                    </div>
                    <StatusBadge tone={status.tone} busy={status.busy}>
                      {status.label}
                    </StatusBadge>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                    <span>
                      Job <code>cap-benchmark-generate</code> (<code>mode=prove_uploaded</code>), run{' '}
                      <code className="font-mono text-foreground">{proveRun.runId}</code>
                    </span>
                    {proveRun.url && <ExternalLink href={proveRun.url}>Open Databricks Job run</ExternalLink>}
                  </div>
                  {status.busy && (
                    <RunningNote heading="Proving uploaded task..." data-testid="proof-run-running-note">
                      This proof job is running in the background. You can leave this page; the status updates here
                      while open.
                    </RunningNote>
                  )}
                  {status.detail && (
                    <div
                      data-testid="proof-run-summary-detail"
                      className={status.tone === 'bad' ? 'text-destructive' : 'text-muted-foreground'}
                    >
                      {status.detail}
                    </div>
                  )}
                  {proofPollFailures > 0 && (
                    <div data-testid="proof-run-poll-warning" className="text-warning-foreground">
                      {proofPollFailures >= MAX_PROOF_POLL_RETRIES
                        ? 'Could not refresh proof status after repeated errors; click Refresh or open the Databricks Job run.'
                        : 'Temporary status refresh error (retrying…)'}
                    </div>
                  )}
                  {proveRun.summary && (
                    <ProofLogSummary summary={proveRun.summary} jobRunUrl={proveRun.url} showJobLink={false} />
                  )}
                  {proveRun.error && <div className="text-destructive">{proveRun.error}</div>}
                </div>
              );
            })()}
          {suitesLoading ? (
            <Loading rows={3} />
          ) : suitesError ? (
            <Failed error={suitesError} />
          ) : !suitesRes ? (
            <Nothing title="No suite metadata loaded yet." />
          ) : (
            <div className="space-y-4">
              {suitesRes.problem && (
                <Alert>
                  <AlertTitle className="text-xs font-semibold">Partial install metadata</AlertTitle>
                  <AlertDescription className="text-xs">{suitesRes.problem}</AlertDescription>
                </Alert>
              )}
              {suitesRes.proofQueryError && (
                <Alert className="border-warning/50 bg-warning/10 py-2">
                  <AlertTriangle className="size-4 text-warning-foreground" />
                  <AlertTitle className="text-xs font-semibold">Proof status unavailable</AlertTitle>
                  <AlertDescription className="text-xs">{suitesRes.proofQueryError}</AlertDescription>
                </Alert>
              )}

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                {suiteGroup('Active default & general suites', generalSuites)}
                {suiteGroup('Opt-in targeted suites', targetedSuites)}
                {suiteGroup('Shipped release suites', shippedSuites)}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="break-all text-sm font-semibold" aria-live="polite">
                  {selectedSuite?.suitePath ?? 'Unassigned'} · {visibleTasks.length} custom{' '}
                  {visibleTasks.length === 1 ? 'task' : 'tasks'}
                </h3>
                <Button
                  type="button"
                  size="sm"
                  variant={selectedSuite ? 'outline' : 'secondary'}
                  aria-pressed={!selectedSuite}
                  data-testid="select-unassigned"
                  onClick={() => selectSuite('unassigned')}
                >
                  Unassigned ({unassigned.length})
                </Button>
              </div>
              {selectedSuite?.metricLock?.locked && (
                <SuiteMetricLockBanner
                  key={selectedSuite.suitePath}
                  suiteName={selectedSuite.suiteName}
                  metricLock={selectedSuite.metricLock}
                />
              )}
              {selectedSuite && suitesRes.installInputsDigest && !suitesRes.problem && (
                <SuiteGatewayRun key={selectedSuite.suitePath} suite={selectedSuite} />
              )}

              {quarantinedTasks.length > 0 && (
                <Alert
                  data-testid="benchmarks-quarantined-tasks-banner"
                  className="border-warning/50 bg-warning/10 py-2.5"
                >
                  <AlertTriangle className="size-4 text-warning-foreground" />
                  <AlertTitle className="text-xs font-semibold">
                    {quarantinedTasks.length} quarantined {quarantinedTasks.length === 1 ? 'task' : 'tasks'} (excluded
                    from evals)
                  </AlertTitle>
                  <AlertDescription className="text-xs space-y-1">
                    <div>
                      Fix the task and re-prove it under a new checksum (oracle &gt;= 1.0, nop &lt;= 0.0) to lift
                      quarantine.
                    </div>
                    <ul className="list-disc pl-5 font-mono text-[11px] space-y-0.5">
                      {quarantinedTasks.map((q) => (
                        <li
                          key={`${q.task_name}:${q.task_checksum}`}
                          data-testid={`quarantined-task-item-${q.task_name}`}
                        >
                          {q.task_name}@{q.task_checksum.slice(0, 8)}
                          {q.source_run_id ? ` (from ${q.source_run_id})` : ''}
                          {q.proof_status === 'new_checksum_proven' ? ' — new checksum proven' : ' — needs re-proof'}
                        </li>
                      ))}
                    </ul>
                  </AlertDescription>
                </Alert>
              )}

              {visibleTasks.length === 0 ? (
                <Nothing
                  title={selectedSuite ? 'No custom tasks listed for this suite.' : 'No unassigned custom tasks.'}
                />
              ) : (
                <div className="w-full overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Task</TableHead>
                        <TableHead>Checksum</TableHead>
                        <TableHead>Proof status</TableHead>
                        <TableHead>Suites</TableHead>
                        <TableHead className="text-right">Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {visibleTasks.map((task) => {
                        const managing = membershipTask === task.taskRelPath;
                        const quarantinedEntry = quarantinedTasks.find(
                          (q) =>
                            (q.task_name === task.taskName ||
                              q.task_name === task.taskSlug ||
                              q.task_name === task.taskRelPath) &&
                            (!q.task_checksum ||
                              !task.taskChecksum ||
                              q.task_checksum === task.taskChecksum ||
                              task.taskChecksum.startsWith(q.task_checksum.slice(0, 8)))
                        );
                        return (
                          <TableRow key={task.taskRelPath}>
                            <TableCell className="text-xs whitespace-normal break-words [overflow-wrap:anywhere] min-w-0 max-w-[220px]">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-mono font-medium text-foreground">
                                  {task.taskName ?? task.taskRelPath}
                                </span>
                                {quarantinedEntry && (
                                  <span
                                    data-testid={`task-quarantined-badge-${task.taskSlug}`}
                                    title="Quarantined due to confirmed task exploit. Fix and re-prove under a new checksum (oracle >= 1.0, nop <= 0.0) to lift quarantine."
                                  >
                                    <StatusBadge tone="warn">Quarantined</StatusBadge>
                                  </span>
                                )}
                              </div>
                              <div className="font-mono text-[11px] text-muted-foreground">{task.taskRelPath}</div>
                            </TableCell>
                            <TableCell className="font-mono text-[11px] text-muted-foreground whitespace-nowrap">
                              {task.taskChecksum.slice(0, 12)}
                            </TableCell>
                            <TableCell className="whitespace-normal">
                              {task.proofStatus === 'proven' ? (
                                <StatusBadge tone="good">Verified</StatusBadge>
                              ) : (
                                <div className="space-y-0.5">
                                  <StatusBadge tone="warn">Not proven</StatusBadge>
                                  <div className="text-xs text-muted-foreground">
                                    oracle {task.oraclePassed ? 'pass' : 'missing'}, nop{' '}
                                    {task.nopFailed ? 'fail' : 'missing'}
                                  </div>
                                </div>
                              )}
                            </TableCell>
                            <TableCell className="text-xs whitespace-normal min-w-0 max-w-[220px] align-middle">
                              <div className="flex flex-wrap gap-1.5 min-w-0 max-w-[220px]">
                                {editableSuites.length === 0 ? (
                                  <span className="text-muted-foreground">No editable env suites</span>
                                ) : (
                                  <Button
                                    type="button"
                                    variant="outline"
                                    size="sm"
                                    aria-expanded={managing}
                                    aria-label={`${managing ? 'Hide' : 'Manage'} membership for ${task.taskRepo}/${task.taskSlug}`}
                                    data-testid={`manage-membership-${task.taskRelPath}`}
                                    onClick={() => setMembershipTask(managing ? null : task.taskRelPath)}
                                  >
                                    {managing ? 'Hide membership' : 'Manage membership'}
                                  </Button>
                                )}
                                {managing &&
                                  editableSuites.map((s) => {
                                    const included = s.tasks.includes(task.taskRelPath);
                                    const isLastInActive = included && s.isActiveDefault && s.tasks.length <= 1;
                                    return (
                                      <Button
                                        key={`${task.taskRelPath}-${s.suitePath}`}
                                        type="button"
                                        size="sm"
                                        variant={included ? 'secondary' : 'outline'}
                                        className="h-auto min-h-6 py-1 px-2 text-xs font-mono whitespace-normal break-words [overflow-wrap:anywhere] shrink min-w-0 max-w-full text-left"
                                        disabled={previewBusy || isLastInActive}
                                        title={
                                          isLastInActive
                                            ? 'Cannot disable the last remaining task in the active default suite'
                                            : included
                                              ? `Disable ${task.taskSlug} in ${s.suiteName}`
                                              : `Enable ${task.taskSlug} in ${s.suiteName}`
                                        }
                                        onClick={() => void handleToggleTaskInSuite(task, s, !included)}
                                      >
                                        {included ? `Disable in ${s.suiteName}` : `Enable in ${s.suiteName}`}
                                      </Button>
                                    );
                                  })}
                              </div>
                            </TableCell>
                            <TableCell className="pl-3 text-right whitespace-nowrap align-middle">
                              <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                                {task.proofStatus !== 'proven' && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    data-testid={`prove-task-${task.taskSlug}`}
                                    disabled={proveBusyKey === `task:${task.taskRelPath}` || previewBusy}
                                    title={PROVE_PLAIN_DESCRIPTION}
                                    onClick={() =>
                                      setProvePending({
                                        payload: { taskRepo: task.taskRepo, taskSlug: task.taskSlug },
                                        busyKey: `task:${task.taskRelPath}`,
                                        taskLabel: task.taskName ?? task.taskSlug,
                                      })
                                    }
                                  >
                                    <FlaskConical className="size-3.5 mr-1" aria-hidden="true" />
                                    {proveBusyKey === `task:${task.taskRelPath}` ? 'Proving…' : 'Prove'}
                                  </Button>
                                )}
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  disabled={previewBusy}
                                  title="Preview removing the task files and detaching this task from all suites"
                                  onClick={() => void handleRemoveTask(task)}
                                >
                                  <Trash2 className="size-3.5 mr-1" />
                                  Remove task everywhere
                                </Button>
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          )}
          {!uploadDialogOpen && renderRecentProofRuns(false)}
        </div>
      </Panel>
    </div>
  );
}
