import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { StudyTaskImport } from '@/components/StudyTaskImport';
import { HarborExamples } from '@/components/HarborExamples';
import { generationPayload } from '@/lib/study-task-import';
import {
  newExampleId,
  exampleIdIssue,
  ingestSession,
  IntakeRejected,
  manualSessionSnapshot,
  sessionKey,
  snapshotFields,
  snapshotLabel,
  validSession,
  validSessionId,
  type WorkspacePick,
} from '@/lib/workspace-intake';
import { WorkspaceIntakeReview } from '@/components/WorkspaceIntakeReview';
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
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@databricks/appkit-ui/react';
import {
  CheckCircle2,
  ClipboardCopy,
  Compass,
  Database,
  DollarSign,
  FileUp,
  Play,
  RefreshCw,
  Rocket,
  RotateCcw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { AttemptsExplainerBlock } from '@/components/AttemptsExplainerBlock';
import { BenchmarkTaskUploadPanel } from '@/components/BenchmarkTaskUploadPanel';
import { ProofLogSummary } from '@/components/ProofLogSummary';
import { DraftRunWatch } from '@/components/DraftRunWatch';
import { FailureClustersSection } from '@/components/FailureClustersSection';
import { GeneratedTaskPreview } from '@/components/GeneratedTaskPreview';
import { CAP_OPEN_ASSISTANT_EVENT } from '@/components/GettingStartedCard';
import { ValueSuiteBuilderPanel } from '@/components/ValueSuiteBuilderPanel';
import { SidePanel } from '@/components/kit/SidePanel';
import { KitTableRow, TableRowOverflowMenu } from '@/components/kit/TableConventions';
import {
  ExternalLink,
  Failed,
  Loading,
  Nothing,
  PageHeader,
  Panel,
  RunningNote,
  Stat,
  StatusBadge,
  Stepper,
  type StepperStep,
} from '@/components/ui';
import {
  clearWizardState,
  readWizardState,
  resolveResumePlan,
  writeWizardState,
  type BenchmarkWizardScope,
  type PersistedWizardState,
  type ResumePlan,
  type WizardStep,
} from '@/lib/benchmark-resume';
import { formatRunEndedMessage, formatRunStatus } from '@/lib/benchmark-run-status';
import { ago, count, escapeInvisibleChars, parseClusterFilterParams, type Tone, utc } from '@/lib/format';
import { AUTH_FAILURE_EVENT, useCatalogParams, useJson, useKit } from '@/lib/kit';
import { resolveEvalsHubView } from '@/lib/navigation';
import { useSwrAnalyticsQuery } from '@/lib/swr-query';
import type {
  BenchmarkExample,
  BenchmarkExamplesResponse,
  BenchmarkLabel,
  BenchmarkMetricDirection,
  BenchmarkMetricKind,
  BenchmarkMetricProof,
  BenchmarkMetricSource,
  BenchmarkMetricSpec,
  BenchmarkRunStatusResponse,
  CostPreviewResponse,
  GeneratedTaskPreviewResponse,
  GeneratedTaskReportPreview,
  ParsedGenerateSummary,
  ParsedIntakeSummary,
  UploadSourceKind,
  WorkspaceSessionOption,
  WorkspaceSessionsResponse,
} from '../../../shared/benchmark-types';
import {
  createMetricDraftRow,
  formatMetricDeclarationSummary,
  isUnitIntervalRange,
  MAX_METRIC_DESCRIPTION_CHARS,
  MAX_METRIC_UNIT_CHARS,
  MAX_REQUESTED_METRICS,
  METRIC_DIRECTIONS,
  METRIC_KINDS,
  METRIC_SOURCES,
  metricDraftRowError,
  serializeMetricRowForWire,
  validateRequestedMetricsSpec,
  type MetricDraftRow,
} from '../../../shared/metric-spec-contract';
import type { DraftStartResponse } from '../../../shared/draft-types';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';
import { referencesSession } from '../../../shared/benchmark-types';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
const PICKER_READ_TIMEOUT_MS = 60_000;
const ACTIVE_STATES = ['QUEUED', 'PENDING', 'RUNNING', 'BLOCKED', 'TERMINATING', 'WAITING', 'WAITING_FOR_RETRY'];

function slugifyMetricName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/_+/g, '_')
    .replace(/_+$/, '')
    .slice(0, 64);
}

function formatMetricProofValue(score: number | null, metric: BenchmarkMetricProof): string {
  if (score === null || !Number.isFinite(score)) return '—';
  if (isUnitIntervalRange(metric.range) && !metric.unit) {
    return `${Math.round(score * 100)}%`;
  }
  const rounded = Math.abs(score) >= 100 ? score.toFixed(1) : score.toFixed(2);
  return metric.unit ? `${rounded} ${metric.unit}` : rounded;
}

const METRIC_KIND_LABELS: Record<BenchmarkMetricKind, string> = {
  gating: 'Gating (pass/fail)',
  side: 'Side (report-only)',
  continuous: 'Continuous',
};

const METRIC_DIRECTION_LABELS: Record<BenchmarkMetricDirection, string> = {
  higher_is_better: 'Higher is better',
  lower_is_better: 'Lower is better',
};

const METRIC_SOURCE_LABELS: Record<BenchmarkMetricSource, string> = {
  tests: 'Hidden tests',
  collector: 'Collector script',
};

type SourceMode = 'upload' | 'workspace' | 'existing';
type BenchmarksTab = 'suites' | 'create' | 'runs' | 'harbor';

function isBenchmarksTab(v: string | null): v is BenchmarksTab {
  return v === 'suites' || v === 'create' || v === 'runs' || v === 'harbor';
}

function getSafeSessionStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function getInitialResumePlan(scope: BenchmarkWizardScope): ResumePlan {
  if (typeof window === 'undefined' || !window.location) {
    return { step: 1, resumed: false, action: { kind: 'none' }, banner: null };
  }
  const persisted = readWizardState(window.location.search ?? '', getSafeSessionStorage(), scope);
  return resolveResumePlan(persisted, []);
}

function slugify(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/-+/g, '-')
    .slice(0, 48);
  return cleaned || `ex-${Date.now().toString(36)}`;
}

function labelTone(label: string): Tone {
  if (label === 'good') return 'good';
  if (label === 'bad') return 'bad';
  if (label === 'partly') return 'warn';
  return 'neutral';
}

function exampleExpiry(ex: BenchmarkExample) {
  return ex.retentionExpiresAt == null ? Infinity : Date.parse(ex.retentionExpiresAt);
}

function RegisteredExamples({
  examples,
  onSelect,
  onSelectMany,
}: {
  examples: BenchmarkExample[];
  onSelect: (id: string) => void;
  onSelectMany?: (ids: string[]) => void;
}) {
  const [checkedIds, setCheckedIds] = useState<string[]>([]);
  const valid = examples.filter((ex) => typeof ex.exampleId === 'string' && !exampleIdIssue(ex.exampleId, []));
  const selection = checkedIds.filter((id) => valid.some((ex) => ex.exampleId === id));
  // Timers may be delayed in a background tab. Recheck at the moment of adding.
  const add = (now: number, id?: string) => {
    const available = new Set(valid.filter((ex) => exampleExpiry(ex) > now).map((ex) => ex.exampleId));
    if (id) {
      if (available.has(id)) onSelect(id);
      return;
    }
    const ids = selection.filter((selected) => available.has(selected));
    if (ids.length) onSelectMany?.(ids);
  };
  if (!valid.length)
    return (
      <p className="text-sm text-muted-foreground">
        No registered examples are available. Choose a workspace session, upload a file or paste an export.
      </p>
    );
  return (
    <div className="min-w-0 space-y-2">
      {onSelectMany && (
        <p className="text-xs text-muted-foreground">
          Add one example directly or check several to add them together. No new job will run.
        </p>
      )}
      <ul className="max-h-64 divide-y overflow-y-auto rounded-md border">
        {valid.map(({ exampleId, label, harness, sourceKind, stepCount }) => (
          <li key={exampleId} className="flex flex-wrap items-center gap-2 p-2 text-sm">
            <label className="flex min-w-0 flex-1 items-center gap-2">
              {onSelectMany && (
                <input
                  type="checkbox"
                  className="size-4 shrink-0"
                  data-testid={`existing-example-${exampleId}`}
                  aria-label={`Select example ${exampleId}`}
                  checked={selection.includes(exampleId)}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setCheckedIds((ids) => (checked ? [...ids, exampleId] : ids.filter((id) => id !== exampleId)));
                  }}
                />
              )}
              <span className="min-w-0 break-all">
                <span className="font-mono">{exampleId}</span>
                <span className="block text-xs text-muted-foreground">
                  {[label, harness || sourceKind, stepCount != null ? `${stepCount} steps` : '']
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </span>
            </label>
            {!selection.length && (
              <Button type="button" size="sm" variant="outline" onClick={() => add(Date.now(), exampleId)}>
                Add<span className="sr-only"> example {exampleId}</span>
              </Button>
            )}
          </li>
        ))}
      </ul>
      {onSelectMany && selection.length > 0 && (
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" data-testid="existing-add-selected" onClick={() => add(Date.now())}>
            Add selected ({selection.length})
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setCheckedIds([])}>
            Clear selection
          </Button>
        </div>
      )}
    </div>
  );
}

function BenchmarkRunWatch({
  run,
  onDone,
  expectedExample,
  allowMissingSummary,
  onPause,
}: {
  run: number;
  onDone: (status: BenchmarkRunStatusResponse) => void;
  expectedExample?: string;
  allowMissingSummary?: boolean;
  onPause?: () => void;
}) {
  const [seen, setSeen] = useState<BenchmarkRunStatusResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const finish = useEffectEvent(onDone);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ctrl = new AbortController();
    const tick = async () => {
      try {
        const r = await fetch(`/api/cc/benchmarks/runs/${run}`, { signal: ctrl.signal });
        const body = (await r.json().catch(() => null)) as (BenchmarkRunStatusResponse & { error?: string }) | null;
        if (!live || ctrl.signal.aborted) return;
        if (expectedExample && r.status === 401) window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
        if (!r.ok || !body) throw new Error(body?.error ?? `HTTP ${r.status}`);
        if (
          expectedExample &&
          (body.run !== run ||
            body.job !== 'intake' ||
            (!ACTIVE_STATES.includes(body.state) &&
              !['TERMINATED', 'SKIPPED', 'INTERNAL_ERROR'].includes(body.state)) ||
            (body.state === 'TERMINATED' && !body.result) ||
            (body.state === 'TERMINATED' &&
              body.result === 'SUCCESS' &&
              !(allowMissingSummary && body.intakeSummary === null) &&
              body.intakeSummary?.exampleId !== expectedExample))
        ) {
          throw new Error(`Cannot confirm the result of intake run ${run} for ${expectedExample}.`);
        }
        setError(null);
        setSeen(body);
        if (ACTIVE_STATES.includes(body.state)) {
          timer = setTimeout(() => void tick(), 4000);
        } else {
          finish(body);
        }
      } catch (e) {
        if (!live || ctrl.signal.aborted || (e instanceof DOMException && e.name === 'AbortError')) return;
        setError(
          expectedExample
            ? `Couldn’t confirm intake run ${run}. Check this run again before retrying intake.`
            : e instanceof Error
              ? e.message
              : String(e)
        );
      }
    };
    void tick();
    return () => {
      live = false;
      ctrl.abort();
      if (timer !== null) clearTimeout(timer);
    };
  }, [run, attempt, expectedExample, allowMissingSummary]);

  if (error)
    return (
      <div className="space-y-2">
        <Failed error={error} />
        <Button
          variant="outline"
          data-testid="benchmark-retry-status"
          onClick={() => {
            setError(null);
            setAttempt((n) => n + 1);
          }}
        >
          Check run {run} again
        </Button>
        {onPause && (
          <Button variant="ghost" onClick={onPause}>
            Pause intake
          </Button>
        )}
      </div>
    );
  if (!seen) {
    return (
      <div className="space-y-2 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone="info" busy>
            Starting
          </StatusBadge>
          <span>Run {run}</span>
        </div>
        <RunningNote heading="Starting benchmark job..." data-testid="benchmark-run-running-note">
          {expectedExample
            ? 'Keep this page open to continue intake.'
            : 'This job is running in the background. You can leave this page; the status updates here while open.'}
        </RunningNote>
      </div>
    );
  }
  const runStatus = formatRunStatus(seen.state, seen.result);
  const isRunActive = ACTIVE_STATES.includes(seen.state);
  return (
    <div className="space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span title={seen.result ? `${seen.state} · ${seen.result}` : seen.state}>
          <StatusBadge tone={runStatus.tone} busy={isRunActive}>
            {runStatus.label}
          </StatusBadge>
        </span>
        <span>
          Run <ExternalLink href={seen.url}>{seen.run}</ExternalLink> (
          {seen.job === 'intake' ? 'cap-benchmark-intake' : 'cap-benchmark-generate'})
        </span>
      </div>
      {isRunActive && (
        <RunningNote heading="Running benchmark job..." data-testid="benchmark-run-running-note">
          {expectedExample
            ? 'Keep this page open to continue intake.'
            : 'This job is running in the background. You can leave this page; the status updates here while open.'}
        </RunningNote>
      )}
      {!expectedExample && seen.error && <div className="text-xs text-destructive break-words">{seen.error}</div>}
    </div>
  );
}

function parsePartDeepLink(raw: string | null | undefined): {
  raw: string;
  kind: 'skill' | 'mcp' | 'model';
  name: string;
} | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('..')) return null;
  const match = /^(skill|mcp|model):([A-Za-z0-9][A-Za-z0-9._-]{0,254})$/.exec(trimmed);
  if (!match) return null;
  return {
    raw: trimmed,
    kind: match[1] as 'skill' | 'mcp' | 'model',
    name: match[2],
  };
}

function splitCsvInput(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function formatProofSubtitle(report: GeneratedTaskReportPreview | null | undefined): string {
  if (!report) return 'oracle=1, nop=0 (+ weak<1 when paired)';
  return report.hasWeak ? '3-point proof: oracle=1, weak<1, nop=0' : '2-point proof: oracle=1, nop=0 (no weak.sh)';
}

export interface BenchmarksPageInitialState {
  step?: WizardStep;
  primaryExampleId?: string;
  metrics?: Array<BenchmarkMetricSpec & { key?: string }>;
  previewData?: CostPreviewResponse | null;
  costConfirmed?: boolean;
  genSummary?: ParsedGenerateSummary | null;
  genStatus?: BenchmarkRunStatusResponse | null;
  taskPreview?: GeneratedTaskPreviewResponse | null;
  showGrader?: boolean;
}

type StudioMode =
  | { kind: 'example'; onSelect: (id: string) => void; onSelectMany?: (ids: string[]) => void; onClose?: () => void }
  | { kind: 'task'; studyId: string; revision: number; guided?: boolean; onAddExample?: () => void };

export function BenchmarksPage({
  initialState,
  studio,
}: { initialState?: BenchmarksPageInitialState; studio?: StudioMode } = {}) {
  const kit = useKit();
  const catalogParams = useCatalogParams();
  // Embedded workflows use only their own study and revision. Keep the separate
  // Benchmarks tab's URL, session storage and in-progress wizard untouched.
  const [routeParams, setSearchParams] = useSearchParams();
  const embedded = Boolean(studio);
  const selectExample = studio?.kind === 'example' ? studio.onSelect : undefined;
  const selectMany = studio?.kind === 'example' ? studio.onSelectMany : undefined;
  const closePicker = studio?.kind === 'example' ? studio.onClose : undefined;
  const picker = useRef<HTMLDivElement>(null);
  // Evals keeps the conversation mounted while other views are visible. A
  // session export and its intake queue belong only to the open picker.
  useLayoutEffect(() => {
    if (!closePicker) return;
    if (resolveEvalsHubView(routeParams) !== 'studio' || picker.current?.closest?.('[hidden]')) {
      closePicker();
      return;
    }
    window.addEventListener('pagehide', closePicker);
    window.addEventListener(AUTH_FAILURE_EVENT, closePicker);
    return () => {
      window.removeEventListener('pagehide', closePicker);
      window.removeEventListener(AUTH_FAILURE_EVENT, closePicker);
    };
  }, [closePicker, routeParams]);
  const allowMany = !embedded || Boolean(selectMany);
  const studyId = studio?.kind === 'task' ? studio.studyId : null;
  const revision = studio?.kind === 'task' ? studio.revision : null;
  const guidedTask = studio?.kind === 'task' && studio.guided;
  const searchParams = useMemo(() => {
    if (!embedded) return routeParams;
    const params = new URLSearchParams({ tab: 'create' });
    if (studyId && revision) {
      params.set('study', studyId);
      params.set('revision', String(revision));
    }
    return params;
  }, [embedded, routeParams, studyId, revision]);
  const partDeepLink = useMemo(() => parsePartDeepLink(searchParams.get('part')), [searchParams]);

  const wizardScope = useMemo<BenchmarkWizardScope>(
    () => ({
      workspaceUrl: kit.workspaceUrl,
      catalog: kit.catalog,
      user: kit.user ?? '',
    }),
    [kit.workspaceUrl, kit.catalog, kit.user]
  );

  const [initialPlan] = useState<ResumePlan>(() =>
    embedded ? { step: 1, resumed: false, action: { kind: 'none' }, banner: null } : getInitialResumePlan(wizardScope)
  );
  const [clusterFilter, setClusterFilter] = useState<{ rule: string | null; harness: string | null }>(() =>
    embedded || typeof window === 'undefined' || !window.location
      ? { rule: null, harness: null }
      : parseClusterFilterParams(window.location.search)
  );
  const hasClusterFilter = Boolean(clusterFilter.rule || clusterFilter.harness);
  const [step, setStep] = useState<WizardStep>(initialState?.step ?? initialPlan.step);
  const [activeTab, setActiveTab] = useState<BenchmarksTab>(() => {
    const paramTab = searchParams.get('tab');
    if (isBenchmarksTab(paramTab)) return paramTab;
    if (searchParams.get('section')?.trim().toLowerCase() === 'suites') return 'suites';
    const rawSearch = typeof window !== 'undefined' && window.location ? window.location.search : '';
    const hasWizardDeepLink =
      initialState !== undefined ||
      hasClusterFilter ||
      Boolean(partDeepLink) ||
      initialPlan.resumed ||
      /[?&](step|exampleId|rule|harness|part)=/.test(rawSearch);
    return hasWizardDeepLink ? 'create' : 'suites';
  });
  const taskQuarantine = useSwrAnalyticsQuery('task_quarantine', catalogParams, {
    autoStart: activeTab === 'suites',
  });
  const [runbookOpen, setRunbookOpen] = useState(() => searchParams.get('runbook') === 'value-suite');
  const [selectedRun, setSelectedRun] = useState<BenchmarkExamplesResponse['runs'][number] | null>(null);
  const [runTriggerEl, setRunTriggerEl] = useState<HTMLElement | null>(null);
  const runRowRefs = useRef<Map<number, HTMLTableRowElement>>(new Map());
  const handleRunbookOpenChange = useCallback(
    (nextOpen: boolean) => {
      setRunbookOpen(nextOpen);
      if (!nextOpen && searchParams.get('runbook')) {
        const qs = new URLSearchParams(searchParams);
        qs.delete('runbook');
        setSearchParams(qs, { replace: true });
      }
    },
    [searchParams, setSearchParams]
  );
  useEffect(() => {
    const paramTab = searchParams.get('tab');
    if (isBenchmarksTab(paramTab)) {
      setActiveTab((prev) => (prev === paramTab ? prev : paramTab));
      if (paramTab === 'create' && searchParams.get('runbook') !== 'value-suite') {
        setRunbookOpen(false);
      }
    } else if (searchParams.get('section')?.trim().toLowerCase() === 'suites') {
      setActiveTab((prev) => (prev === 'suites' ? prev : 'suites'));
    }
    if (searchParams.get('runbook') === 'value-suite') {
      setRunbookOpen(true);
    }
  }, [searchParams]);
  const handleTabChange = useCallback(
    (next: string) => {
      if (!isBenchmarksTab(next)) return;
      setActiveTab(next);
      const qs = new URLSearchParams(searchParams);
      qs.delete('section');
      if (next === 'suites') qs.delete('tab');
      else qs.set('tab', next);
      setSearchParams(qs, { replace: true });
    },
    [searchParams, setSearchParams]
  );
  const [resumeBanner, setResumeBanner] = useState<string | null>(initialPlan.banner);
  const [refreshTick, setRefreshTick] = useState(0);
  const reload = useCallback(() => setRefreshTick((n) => n + 1), []);

  const readTimeout = selectExample ? PICKER_READ_TIMEOUT_MS : undefined;
  const examplesRes = useJson<BenchmarkExamplesResponse>(
    activeTab === 'harbor' ? null : `/api/cc/benchmarks/examples?n=${refreshTick}`,
    readTimeout
  );
  const exampleUser = examplesRes.data?.user;
  useLayoutEffect(() => {
    if (closePicker && exampleUser && kit.user && exampleUser.toLowerCase() !== kit.user.toLowerCase())
      window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
  }, [closePicker, exampleUser, kit.user]);
  const sessionsUrl = useMemo(() => {
    const qs = new URLSearchParams({ n: String(refreshTick) });
    if (clusterFilter.rule) qs.set('rule', clusterFilter.rule);
    if (clusterFilter.harness) qs.set('harness', clusterFilter.harness);
    if (partDeepLink) qs.set('part', partDeepLink.raw);
    return `/api/cc/benchmarks/sessions?${qs.toString()}`;
  }, [refreshTick, clusterFilter.rule, clusterFilter.harness, partDeepLink]);
  const [requestedSessions, setRequestedSessions] = useState(!embedded);
  const sessionsRes = useJson<WorkspaceSessionsResponse>(
    requestedSessions && activeTab !== 'harbor' ? sessionsUrl : null,
    readTimeout
  );

  // Step 1 & 2 state: source + label
  const [sourceMode, setSourceMode] = useState<SourceMode>(() =>
    selectExample ? 'existing' : hasClusterFilter || partDeepLink ? 'workspace' : 'upload'
  );
  const [uploadKind, setUploadKind] = useState<UploadSourceKind>('claude_code');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [pastedExport, setPastedExport] = useState('');
  const [uploadReviewed, setUploadReviewed] = useState(false);
  const exportData = useMemo(
    () => uploadFile ?? (pastedExport.trim() ? new Blob([pastedExport]) : null),
    [uploadFile, pastedExport]
  );
  const exportName = uploadFile ? escapeInvisibleChars(uploadFile.name) : 'Pasted session';
  const fileError =
    exportData?.size === 0
      ? 'The selected file is empty.'
      : exportData && exportData.size > MAX_UPLOAD_BYTES
        ? `File is ${(exportData.size / (1024 * 1024)).toFixed(1)} MiB, which exceeds the 10 MiB staging limit.`
        : null;
  const [picks, setPicks] = useState<WorkspacePick[]>([]);
  const selectedSession = picks[0];
  const registered = picks.filter((pick) => pick.status === 'registered');
  const batch = sourceMode === 'workspace' && (picks.length > 1 || picks.some((pick) => pick.status !== 'ready'));
  const currentPick = picks.find((pick) => pick.status === 'running');
  const unconfirmed = picks.some((pick) => pick.status === 'unconfirmed');
  const intakeController = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => intakeController.current?.abort(), []);
  const [manualSource, setManualSource] = useState<WorkspaceSessionOption['sourceKind']>();
  const [manualSessionId, setManualSessionId] = useState('');
  const [manualSnapshot, setManualSnapshot] = useState<WorkspaceSessionOption>();

  const [exampleId, setExampleId] = useState(() => initialPlan.exampleId ?? newExampleId());
  const [label, setLabel] = useState<BenchmarkLabel>('good');
  const [workType, setWorkType] = useState('');
  const [suiteGoal, setSuiteGoal] = useState('');
  const [notes, setNotes] = useState('');
  const [metrics, setMetrics] = useState<MetricDraftRow[]>(() =>
    (initialState?.metrics ?? []).map((m, idx) => createMetricDraftRow(m.key ?? `init-${idx}`, m))
  );
  const metricKeyRef = useRef(0);

  const [intakeBusy, setIntakeBusy] = useState(false);
  const [intakeError, setIntakeError] = useState<string | null>(null);
  const [intakeRun, setIntakeRun] = useState<number | null>(
    initialPlan.action.kind === 'poll_intake' ? initialPlan.action.runId : null
  );
  const [intakeResult, setIntakeResult] = useState<ParsedIntakeSummary | null>(null);
  const intakeActive = intakeBusy || intakeRun !== null;

  // Step 3 state: cost preview + generate
  const [primaryExampleId, setPrimaryExampleId] = useState(
    initialState?.primaryExampleId ?? (initialPlan.step >= 3 ? (initialPlan.exampleId ?? '') : '')
  );
  const [recentlyRegistered, setRecentlyRegistered] = useState<WorkspacePick[]>([]);
  const [pairedIds, setPairedIds] = useState<string[]>([]);
  const [taskSlug, setTaskSlug] = useState(
    initialPlan.step >= 3 && initialPlan.exampleId ? slugify(`bench-${initialPlan.exampleId}`) : ''
  );
  const [model, setModel] = useState(() => `anthropic/${kit.catalog}.cap_gateway.coding_default`);
  const [genWorkType, setGenWorkType] = useState('');
  const [genSuiteGoal, setGenSuiteGoal] = useState('');

  const [previewState, setPreviewState] = useState<{
    loading: boolean;
    data: CostPreviewResponse | null;
    error: string | null;
  }>({ loading: false, data: initialState?.previewData ?? null, error: null });
  const [costConfirmed, setCostConfirmed] = useState(initialState?.costConfirmed ?? false);
  const [genBusy, setGenBusy] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [genRun, setGenRun] = useState<number | null>(
    initialPlan.action.kind === 'poll_generate' ? initialPlan.action.runId : null
  );

  // Step 4 & 5 state: review + adopt
  const [genStatus, setGenStatus] = useState<BenchmarkRunStatusResponse | null>(initialState?.genStatus ?? null);
  const [genSummary, setGenSummary] = useState<ParsedGenerateSummary | null>(initialState?.genSummary ?? null);
  const [showGrader, setShowGrader] = useState<boolean>(initialState?.showGrader ?? false);
  const [taskPreviewState, setTaskPreviewState] = useState<{
    loading: boolean;
    data: GeneratedTaskPreviewResponse | null;
    error: string | null;
  }>({ loading: false, data: initialState?.taskPreview ?? null, error: null });
  const taskPreviewAbortRef = useRef<AbortController | null>(null);
  const [genMeta, setGenMeta] = useState<{ genId: string; taskSlug: string; primaryExampleId: string } | null>(() =>
    initialPlan.genId || (initialPlan.step >= 4 && initialPlan.exampleId)
      ? {
          genId: initialPlan.genId ?? '',
          taskSlug: initialPlan.exampleId ? slugify(`bench-${initialPlan.exampleId}`) : '',
          primaryExampleId: initialPlan.exampleId ?? '',
        }
      : null
  );
  const [adoptSuite, setAdoptSuite] = useState('own-work');
  const [adoptRepo, setAdoptRepo] = useState('custom');
  const [adoptChangeId, setAdoptChangeId] = useState('');
  const [adoptWorkType, setAdoptWorkType] = useState('coding');
  const [adoptMargin, setAdoptMargin] = useState('0.10');
  const [adoptNote, setAdoptNote] = useState('');
  const [adoptCoversSkills, setAdoptCoversSkills] = useState(() =>
    partDeepLink?.kind === 'skill' ? partDeepLink.name : ''
  );
  const [adoptCoversMcps, setAdoptCoversMcps] = useState(() => (partDeepLink?.kind === 'mcp' ? partDeepLink.name : ''));
  const [adoptCoversHarnesses, setAdoptCoversHarnesses] = useState('');
  const [draftBusy, setDraftBusy] = useState(false);
  const [draftError, setDraftError] = useState<{ message: string; nextAction: string | null } | null>(null);
  const [draftRun, setDraftRun] = useState<DraftStartResponse | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const hydratedExamplesRef = useRef(false);

  // Keep the picker current while it stays open. A retention period can exceed
  // the browser's maximum timeout, so wake up again for a distant deadline.
  const [exampleNow, setExampleNow] = useState(Date.now);
  const registeredExamples = examplesRes.data?.examples ?? [];
  const examples = registeredExamples.filter((ex) => exampleExpiry(ex) > exampleNow);
  const nextExpiry = Math.min(...examples.map(exampleExpiry));
  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    const timer = setTimeout(() => setExampleNow(Date.now()), Math.min(nextExpiry - Date.now(), 2_147_483_647));
    return () => clearTimeout(timer);
  }, [nextExpiry, exampleNow]);

  // An expired example can still own its ID pending daily cleanup.
  const registeredIds = new Set(registeredExamples.map((ex) => ex.exampleId));
  // A confirmed intake can precede the refreshed list. A saved URL alone
  // cannot put a filtered-out example back into the available choices.
  const confirmed = intakeResult ? [intakeResult] : recentlyRegistered;
  const generationExamples = [...examples, ...confirmed.filter((pick) => !registeredIds.has(pick.exampleId))];
  const existingIds = [...registeredIds, ...confirmed.map((ex) => ex.exampleId)];
  const hasUnavailableSelection = (now: number) =>
    [primaryExampleId, ...pairedIds].some(
      (id) =>
        id &&
        !generationExamples.some(
          (ex) => ex.exampleId === id && (!('retentionExpiresAt' in ex) || exampleExpiry(ex) > now)
        )
    );
  const selectionUnavailable = hasUnavailableSelection(exampleNow);
  const privateIds =
    sourceMode === 'workspace' ? [...picks.map((pick) => pick.sessionId), manualSessionId.trim()].filter(Boolean) : [];
  const metadataIssue = privateIds.some((id) =>
    [workType, suiteGoal, notes].some((field) => referencesSession(field, id))
  );
  const pickIssues = picks.map((pick, index) =>
    pick.status === 'registered' || pick.status === 'unconfirmed'
      ? null
      : exampleIdIssue(
          pick.exampleId,
          [...existingIds, ...picks.filter((_, i) => i !== index).map((p) => p.exampleId)],
          privateIds
        )
  );
  const singleIssue =
    !batch && (sourceMode === 'workspace' || selectExample)
      ? exampleIdIssue(exampleId.trim(), existingIds, privateIds)
      : null;
  const filteredSessions = useMemo(() => {
    const all = sessionsRes.data?.sessions ?? [];
    const targetHarness = clusterFilter.harness?.toLowerCase();
    const seen = new Set<string>();
    return all.filter((s) => {
      if (targetHarness && s.codingAgent?.toLowerCase() !== targetHarness) return false;
      const key = sessionKey(s);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }, [sessionsRes.data?.sessions, clusterFilter.harness]);
  const sessionNotes = sessionsRes.data?.notes ?? [];
  const tracesDenied = Boolean(selectExample && sessionNotes.some((note) => /access denied.*agent_turns/i.test(note)));
  const reviewDenied = Boolean(
    selectExample && sessionNotes.some((note) => /access denied.*session_review/i.test(note))
  );
  const reviewAvailable = filteredSessions.some((row) => row.sourceKind === 'session_review');
  const manualSessionKind = manualSource ?? (tracesDenied && !reviewDenied ? 'session_review' : 'agent_turns');
  const manualSessionValid =
    !(manualSessionKind === 'agent_turns' ? tracesDenied : reviewDenied) &&
    validSessionId({ sourceKind: manualSessionKind, sessionId: manualSessionId });
  const reviewedSession =
    selectedSession ??
    (manualSessionValid &&
    manualSnapshot?.sessionId === manualSessionId.trim() &&
    manualSnapshot.sourceKind === manualSessionKind
      ? manualSnapshot
      : undefined);
  useEffect(() => {
    if (step !== 2 || sourceMode !== 'workspace' || selectedSession || !manualSessionValid) return;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), PICKER_READ_TIMEOUT_MS);
    let live = true;
    void manualSessionSnapshot(
      { sourceKind: manualSessionKind, sessionId: manualSessionId.trim() },
      controller.signal
    ).then(
      (snapshot) => {
        clearTimeout(timeout);
        if (live && !controller.signal.aborted) setManualSnapshot(snapshot);
      },
      (error) => {
        clearTimeout(timeout);
        if (!live) return;
        if (error instanceof IntakeRejected && error.status === 401)
          window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
        setIntakeError('Could not verify this session. Check access and choose the source again.');
      }
    );
    return () => {
      live = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [step, sourceMode, selectedSession, manualSessionValid, manualSessionKind, manualSessionId]);
  const installBaseRelease = examplesRes.data?.installBaseRelease ?? null;
  const installInputsDigest = examplesRes.data?.installInputsDigest ?? null;

  // Hydrate from loaded examples once after mount (e.g. Step 2 without active intakeRun -> Step 3, or metadata fill).
  useEffect(() => {
    if (hydratedExamplesRef.current || !examplesRes.data) return;
    hydratedExamplesRef.current = true;
    const now = Date.now();
    const loaded = examplesRes.data.examples.filter((ex) => exampleExpiry(ex) > now);
    if (initialPlan.step === 2 && !initialPlan.intakeRunId && initialPlan.exampleId) {
      const resolved = resolveResumePlan({ step: 2, exampleId: initialPlan.exampleId }, loaded);
      if (resolved.step === 3 && resolved.exampleId) {
        const matched = loaded.find((ex) => ex.exampleId === resolved.exampleId);
        setPrimaryExampleId(resolved.exampleId);
        setTaskSlug((prev) => prev || slugify(`bench-${resolved.exampleId}`));
        if (matched?.workType) setGenWorkType((prev) => prev || matched.workType || '');
        if (matched?.suiteGoal) setGenSuiteGoal((prev) => prev || matched.suiteGoal || '');
        setStep(3);
        setResumeBanner(resolved.banner);
        return;
      }
    }
    if (initialPlan.exampleId) {
      const matched = loaded.find((ex) => ex.exampleId === initialPlan.exampleId);
      if (matched) {
        if (matched.workType) setGenWorkType((prev) => prev || matched.workType || '');
        if (matched.suiteGoal) setGenSuiteGoal((prev) => prev || matched.suiteGoal || '');
      }
    }
  }, [examplesRes.data, initialPlan]);

  useEffect(() => {
    if (!batch || !intakeActive || typeof window === 'undefined' || !window.addEventListener) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [batch, intakeActive]);

  // Persist wizard state to URL search params (primary) and sessionStorage (secondary).
  useEffect(() => {
    if (embedded || typeof window === 'undefined' || !window.location) return;
    // A single run cannot restore the rest of a queue or a set of paired examples.
    if ((step === 2 && batch) || (step === 3 && pairedIds.length && !genRun)) {
      writeWizardState(
        { step: 2, batchInterrupted: true },
        window.history ?? null,
        getSafeSessionStorage(),
        window.location.href,
        wizardScope
      );
      return;
    }
    // Step 2 contains editable text, including invalid input before validation.
    const activeExampleId = step >= 3 ? primaryExampleId.trim() || undefined : undefined;
    const activeGenId = (genSummary?.genId || genMeta?.genId || '').trim() || undefined;
    const nextState: PersistedWizardState = {
      step,
      ...(activeExampleId ? { exampleId: activeExampleId } : {}),
      ...(intakeRun !== null ? { intakeRunId: String(intakeRun) } : {}),
      ...(activeGenId ? { genId: activeGenId } : {}),
      ...(genRun !== null ? { genRunId: String(genRun) } : {}),
    };
    writeWizardState(nextState, window.history ?? null, getSafeSessionStorage(), window.location.href, wizardScope);
  }, [step, primaryExampleId, intakeRun, genRun, genSummary, genMeta, wizardScope, embedded, batch, pairedIds.length]);

  const resetWizard = useCallback(() => {
    if (!embedded && typeof window !== 'undefined' && window.location) {
      clearWizardState(window.history ?? null, getSafeSessionStorage(), window.location.href, wizardScope);
    }
    setStep(1);
    setSourceMode('upload');
    setUploadFile(null);
    setPastedExport('');
    setUploadReviewed(false);
    setPicks([]);
    setRecentlyRegistered([]);
    setManualSessionId('');
    setExampleId(newExampleId());
    setIntakeBusy(false);
    setIntakeError(null);
    setIntakeRun(null);
    setIntakeResult(null);
    setPrimaryExampleId('');
    setPairedIds([]);
    setTaskSlug('');
    setGenWorkType('');
    setGenSuiteGoal('');
    setCostConfirmed(false);
    setGenBusy(false);
    setGenError(null);
    setGenRun(null);
    setGenStatus(null);
    setGenSummary(null);
    setGenMeta(null);
    setAdoptNote('');
    setDraftBusy(false);
    setDraftError(null);
    setDraftRun(null);
    setResumeBanner(null);
  }, [wizardScope, embedded]);

  // Fetch cost preview with AbortController so rapid typing or manual refresh cancels stale in-flight requests.
  const fetchPreview = useCallback(async (targetModel: string, signal?: AbortSignal) => {
    const trimmed = targetModel.trim();
    if (!trimmed) {
      setPreviewState({ loading: false, data: null, error: null });
      setCostConfirmed(false);
      return;
    }
    let activeSignal = signal;
    if (!activeSignal) {
      previewAbortRef.current?.abort();
      const ctrl = new AbortController();
      previewAbortRef.current = ctrl;
      activeSignal = ctrl.signal;
    }
    setPreviewState({ loading: true, data: null, error: null });
    setCostConfirmed(false);
    try {
      const r = await fetch(`/api/cc/benchmarks/cost-preview?model=${encodeURIComponent(trimmed)}&tasks=1&attempts=1`, {
        signal: activeSignal,
      });
      const body = (await r.json().catch(() => null)) as (CostPreviewResponse & { error?: string }) | null;
      if (activeSignal.aborted) return;
      if (!r.ok || !body || !body.preview) throw new Error(body?.error ?? `HTTP ${r.status}`);
      setPreviewState({ loading: false, data: body, error: null });
    } catch (e) {
      if (activeSignal.aborted || (e instanceof DOMException && e.name === 'AbortError')) return;
      setPreviewState({ loading: false, data: null, error: e instanceof Error ? e.message : String(e) });
    }
  }, []);

  useEffect(() => {
    if (step !== 3) {
      previewAbortRef.current?.abort();
      previewAbortRef.current = null;
      return;
    }
    const ctrl = new AbortController();
    previewAbortRef.current?.abort();
    previewAbortRef.current = ctrl;
    const timer = setTimeout(() => {
      void fetchPreview(model, ctrl.signal);
    }, 450);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [step, model, fetchPreview]);

  const handleFileChange = (file: File | null) => {
    setPastedExport('');
    setUploadReviewed(false);
    setUploadFile(file);
    if (file && !selectExample) setExampleId(newExampleId(existingIds));
  };

  const selectExistingExample = (ex: BenchmarkExample) => {
    if (!(exampleExpiry(ex) > Date.now())) return;
    setPrimaryExampleId(ex.exampleId);
    setPairedIds([]);
    setTaskSlug((prev) => prev || slugify(`bench-${ex.exampleId}`));
    setGenWorkType(ex.workType ?? '');
    setGenSuiteGoal(ex.suiteGoal ?? '');
    setStep(3);
  };

  const togglePaired = (id: string) => {
    if (id === primaryExampleId) return;
    setPairedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const toggleSession = (session: WorkspaceSessionOption) => {
    const key = sessionKey(session);
    const next = allowMany ? picks.filter((pick) => sessionKey(pick) !== key) : [];
    if (!allowMany || next.length === picks.length) {
      next.push({
        ...snapshotFields(session),
        exampleId: newExampleId([...existingIds, ...next.map((p) => p.exampleId)]),
        label,
        status: 'ready',
      });
    }
    setManualSessionId('');
    setIntakeError(null);
    setPicks(next);
    if (next.length) {
      setExampleId(next[0].exampleId);
      setLabel(next[0].label);
    }
  };

  const continueWithExamples = useCallback(
    (ids: string[], completed: WorkspacePick[] = []) => {
      if (completed.length) {
        setRecentlyRegistered(completed);
        setPicks([]);
        setExampleId('');
      }
      if (selectExample) {
        if (ids.length === 1) selectExample(ids[0]);
        else selectMany?.(ids);
        return;
      }
      setPrimaryExampleId(ids[0]);
      setPairedIds(ids.slice(1));
      setTaskSlug(slugify(`bench-${ids[0]}`));
      setGenWorkType(workType.trim());
      setGenSuiteGoal(suiteGoal.trim());
      setCostConfirmed(false);
      setStep(3);
    },
    [selectExample, selectMany, workType, suiteGoal]
  );

  // A click or a confirmed terminal run advances the queue. Re-renders never start a job.
  const advanceBatch = useCallback(
    async (rows: WorkspacePick[]) => {
      const controller = intakeController.current;
      if (!controller || controller.signal.aborted) return;
      setIntakeRun(null);
      const next = [...rows];
      for (const [index, pick] of rows.entries()) {
        if (pick.status !== 'ready' && pick.status !== 'unconfirmed') continue;
        const submission = pick.submission ?? {
          exampleId: pick.exampleId,
          label: pick.label,
          workType: workType.trim(),
          suiteGoal: suiteGoal.trim(),
          notes: notes.trim(),
          intakeRequestId: crypto.randomUUID(),
        };
        next[index] = { ...pick, submission, status: 'running', error: undefined };
        setPicks([...next]);
        try {
          const run = await ingestSession(pick, submission, controller.signal);
          if (!controller.signal.aborted) setIntakeRun(run);
          return;
        } catch (e) {
          if (controller.signal.aborted) return;
          if (selectExample && e instanceof IntakeRejected && e.status === 401) {
            window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
            next[index] = { ...pick, status: 'failed', error: 'Sign in again to register sessions.' };
            break;
          }
          if (e instanceof IntakeRejected && pick.status !== 'unconfirmed') {
            const error =
              e.status === 409
                ? 'The session or example changed. Select the source again and review its current version.'
                : !selectExample
                  ? e.message
                  : e.status === 403 || e.status === 404
                    ? 'Session unavailable. Choose a session you can read or upload an export.'
                    : 'Couldn’t register this session. Check the example ID and work type, then retry.';
            next[index] = { ...pick, status: 'failed', error };
            continue;
          }
          next[index] = {
            ...pick,
            submission,
            status: 'unconfirmed',
            error:
              'This job may have started. Resume with the same request to recover its run, or check Benchmarks → Recent runs.',
          };
          break;
        }
      }
      intakeController.current = null;
      setPicks(next);
      setIntakeBusy(false);
      if (!selectExample) reload();
      if (next.every((pick) => pick.status === 'registered'))
        continueWithExamples(
          next.map((pick) => pick.exampleId),
          next
        );
    },
    [workType, suiteGoal, notes, reload, selectExample, continueWithExamples]
  );

  const startIntake = async () => {
    if (
      intakeActive ||
      intakeController.current ||
      !hasIntakeSource ||
      (batch ? pickIssues.some(Boolean) : singleIssue)
    )
      return;
    const controller = new AbortController();
    intakeController.current = controller;
    setIntakeBusy(true);
    setIntakeError(null);
    setIntakeResult(null);
    // Single and manually entered Studio sessions need the same request identity
    // as batches. Only retry a lost submission with its original parameters.
    if (sourceMode === 'workspace' && reviewedSession && (batch || selectExample)) {
      const rows: WorkspacePick[] = batch
        ? picks
        : [
            {
              ...reviewedSession,
              exampleId: exampleId.trim(),
              label,
              status: 'ready',
            },
          ];
      return advanceBatch(
        rows.map((pick) =>
          pick.status === 'failed' && !unconfirmed
            ? { ...pick, status: 'ready', submission: undefined, error: undefined }
            : pick
        )
      );
    }
    try {
      if (sourceMode === 'upload') {
        if (!exportData) return;
        const qs = new URLSearchParams({
          example_id: exampleId.trim(),
          source_kind: uploadKind,
          label,
          // The upload route accepts metadata in its URL. Keep free text out
          // of Studio upload requests, including drafts from another source.
          ...(!selectExample && { work_type: workType.trim(), suite_goal: suiteGoal.trim(), notes: notes.trim() }),
        });
        const buf = await exportData.arrayBuffer();
        if (controller.signal.aborted) return;
        const r = await fetch(`/api/cc/benchmarks/upload?${qs.toString()}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream', 'X-CC-Action': 'upload' },
          body: buf,
          signal: controller.signal,
        });
        const body = (await r.json().catch(() => null)) as { run?: number; exampleId?: string; error?: string } | null;
        if (controller.signal.aborted) return;
        if (selectExample && r.status === 401) {
          window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
          return;
        }
        if (selectExample && r.status >= 400 && r.status < 500 && r.status !== 408)
          throw new IntakeRejected('Upload refused. Check your access, file size and example ID.', r.status);
        if (
          !r.ok ||
          !body?.run ||
          !Number.isSafeInteger(body.run) ||
          body.run < 1 ||
          (body.exampleId !== undefined && body.exampleId !== exampleId.trim())
        )
          throw new Error(body?.error ?? `HTTP ${r.status}`);
        setIntakeRun(body.run);
      } else if (reviewedSession) {
        const run = await ingestSession(
          reviewedSession,
          {
            exampleId: exampleId.trim(),
            label,
            workType: workType.trim(),
            suiteGoal: suiteGoal.trim(),
            notes: notes.trim(),
          },
          controller.signal
        );
        if (!controller.signal.aborted) setIntakeRun(run);
      }
    } catch (e) {
      if (controller.signal.aborted) return;
      if (selectExample) setUploadReviewed(false);
      setIntakeError(
        selectExample && !(e instanceof IntakeRejected)
          ? 'Couldn’t confirm the upload. Check Benchmarks → Recent runs before uploading again.'
          : e instanceof Error
            ? e.message
            : String(e)
      );
    } finally {
      if (!controller.signal.aborted) {
        intakeController.current = null;
        setIntakeBusy(false);
      }
    }
  };

  const onIntakeDone = useCallback(
    (status: BenchmarkRunStatusResponse) => {
      if (batch) {
        void advanceBatch(
          picks.map((pick) => {
            if (pick.status !== 'running') return pick;
            return status.state === 'TERMINATED' && status.result === 'SUCCESS'
              ? { ...pick, status: 'registered' }
              : {
                  ...pick,
                  status: 'failed',
                  error: selectExample
                    ? `Run ${status.run} did not register this example. Retry it or continue with registered examples.`
                    : formatRunEndedMessage('cap-benchmark-intake', status.state, status.result),
                };
          })
        );
        return;
      }
      setIntakeRun(null);
      if (!selectExample) reload();
      if (status.state === 'TERMINATED' && status.result === 'SUCCESS') {
        const resumed = initialPlan.intakeRunId === String(status.run);
        const expected = resumed ? '' : exampleId.trim();
        const resolvedId = status.intakeSummary?.exampleId || expected;
        if (
          status.job !== 'intake' ||
          status.run !== intakeRun ||
          (expected && resolvedId !== expected) ||
          exampleIdIssue(resolvedId, [])
        ) {
          setIntakeError('Intake finished with an invalid example ID. Check recent runs before retrying.');
          return;
        }
        setIntakeResult(status.intakeSummary);
        continueWithExamples([resolvedId]);
      } else {
        if (selectExample) setUploadReviewed(false);
        setIntakeError(
          selectExample
            ? 'The session wasn’t registered. Check the export format and file contents, then try again.'
            : (status.error ?? formatRunEndedMessage('cap-benchmark-intake', status.state, status.result))
        );
      }
    },
    [
      exampleId,
      reload,
      batch,
      picks,
      advanceBatch,
      selectExample,
      continueWithExamples,
      initialPlan.intakeRunId,
      intakeRun,
    ]
  );

  const metricErrors = useMemo(() => metrics.map((row, idx) => metricDraftRowError(row, idx, metrics)), [metrics]);
  const cleanedMetrics = useMemo(() => metrics.map((m) => serializeMetricRowForWire(m)), [metrics]);
  const metricsPayloadError = useMemo(() => {
    if (metrics.length === 0 || metricErrors.some(Boolean)) return null;
    const res = validateRequestedMetricsSpec(cleanedMetrics);
    return res.ok ? null : res.error;
  }, [metrics.length, metricErrors, cleanedMetrics]);
  const hasMetricError = metricErrors.some(Boolean) || Boolean(metricsPayloadError);

  const askAssistantForMetrics = useCallback(() => {
    if (metadataIssue || singleIssue) return;
    const sourceContext = sourceMode === 'upload' ? `uploaded ${uploadKind} file` : 'a workspace session';
    const prompt = [
      batch
        ? `Suggest 1-5 named benchmark metrics for ${picks.length} workspace sessions. Outcomes in selection order: ${picks.map((p) => p.label).join(', ')}.`
        : `Suggest 1-5 named benchmark metrics for example "${exampleId.trim() || 'new-example'}" (label: ${label}) from ${sourceContext}.`,
      workType.trim() ? `Work type: ${workType.trim()}.` : '',
      suiteGoal.trim() ? `Benchmark goal: ${suiteGoal.trim()}.` : '',
      'Return each metric as a snake_case slug (^[a-z0-9][a-z0-9_]{0,63}$), a plain description <= 200 chars, and optional kind (gating|side|continuous), direction (higher_is_better|lower_is_better), range [min, max], unit (<= 16 chars), and source (tests|collector; collector is only supported for side or continuous metrics with provenance in-container).',
    ]
      .filter(Boolean)
      .join(' ');
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent(CAP_OPEN_ASSISTANT_EVENT, { detail: { prompt } }));
    }
  }, [sourceMode, uploadKind, metadataIssue, singleIssue, batch, picks, exampleId, label, workType, suiteGoal]);

  const startGenerate = async () => {
    if (!previewState.data || !costConfirmed || hasMetricError) return;
    const now = Date.now();
    if (hasUnavailableSelection(now)) {
      setExampleNow(now);
      return;
    }
    setGenBusy(true);
    setGenError(null);
    setGenStatus(null);
    setGenSummary(null);
    try {
      const r = await fetch('/api/cc/benchmarks/generate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CC-Action': 'generate' },
        body: JSON.stringify(
          generationPayload({
            previewDigest: previewState.data.previewDigest,
            primaryExampleId,
            pairedIds,
            taskSlug,
            model,
            workType: genWorkType,
            suiteGoal: genSuiteGoal,
            metrics: cleanedMetrics,
          })
        ),
      });
      const body = (await r.json().catch(() => null)) as {
        run?: number;
        genId?: string;
        taskSlug?: string;
        primaryExampleId?: string;
        preview?: CostPreviewResponse['preview'];
        previewDigest?: string;
        pricesNote?: string | null;
        pricesWarning?: string | null;
        error?: string;
      } | null;
      if (r.status === 409 && body?.preview && body.previewDigest) {
        setPreviewState({
          loading: false,
          data: {
            preview: body.preview,
            previewDigest: body.previewDigest,
            pricesNote: body.pricesNote ?? null,
            pricesWarning: body.pricesWarning ?? null,
          },
          error: null,
        });
        setCostConfirmed(false);
        setGenError(body.error ?? 'Cost preview changed; review and re-confirm.');
        return;
      }
      if (!r.ok || !body?.run) throw new Error(body?.error ?? `HTTP ${r.status}`);
      setGenMeta({
        genId: body.genId ?? '',
        taskSlug: body.taskSlug ?? taskSlug.trim(),
        primaryExampleId: body.primaryExampleId ?? primaryExampleId.trim(),
      });
      setGenRun(body.run);
    } catch (e) {
      setGenError(e instanceof Error ? e.message : String(e));
    } finally {
      setGenBusy(false);
    }
  };

  const onGenerateDone = useCallback(
    (status: BenchmarkRunStatusResponse) => {
      setGenRun(null);
      setGenStatus(status);
      setGenSummary(status.generateSummary);
      const slug = status.generateSummary?.taskSlug || genMeta?.taskSlug || taskSlug.trim();
      setAdoptChangeId(`adopt-${slug || 'benchmark'}`.slice(0, 64));
      if (genWorkType.trim()) setAdoptWorkType(genWorkType.trim());
      reload();
      setStep(4);
    },
    [genMeta, taskSlug, genWorkType, reload]
  );

  const inspectExistingGenerateRun = (runId: number, params: Record<string, string>) => {
    setGenStatus(null);
    setGenSummary(null);
    setShowGrader(false);
    setTaskPreviewState({ loading: false, data: null, error: null });
    setGenMeta({
      genId: params.gen_id ?? '',
      taskSlug: params.task_slug ?? '',
      primaryExampleId: params.primary_example_id ?? '',
    });
    setGenRun(runId);
    setStep(4);
    setActiveTab('create');
  };

  const activeGenId = genSummary?.genId || genMeta?.genId || '<gen_id>';
  const activeTaskSlug = genSummary?.taskSlug || genMeta?.taskSlug || taskSlug || '<task_slug>';
  const activePrimaryId = genMeta?.primaryExampleId || primaryExampleId || '<example_id>';
  const generatedDir = `/Volumes/${kit.catalog}/cap_evals/benchmark_sessions/${activePrimaryId}/generated/${activeGenId}`;
  const resolvedChangeId = adoptChangeId.trim() || `adopt-${activeTaskSlug}`;
  const changeSetPath = /^[A-Za-z0-9._-]{1,64}$/.test(resolvedChangeId)
    ? `/change-sets/${encodeURIComponent(resolvedChangeId)}`
    : '/change-sets';
  const canAdopt = genSummary?.status === 'passed' && genSummary?.proofPassed === true;
  const hasRealAdoptIds =
    !activeGenId.startsWith('<') && !activeTaskSlug.startsWith('<') && !activePrimaryId.startsWith('<');
  const hasRealPreviewIds = !activeGenId.startsWith('<') && !activePrimaryId.startsWith('<');

  const fetchTaskPreview = useCallback(
    async (primaryId: string, genIdVal: string, includeGrader: boolean, signal?: AbortSignal) => {
      let activeSignal = signal;
      if (!activeSignal) {
        taskPreviewAbortRef.current?.abort();
        const ctrl = new AbortController();
        taskPreviewAbortRef.current = ctrl;
        activeSignal = ctrl.signal;
      }
      setTaskPreviewState((prev) => ({ loading: true, data: prev.data, error: null }));
      try {
        const qs = new URLSearchParams({
          primary_example_id: primaryId,
          gen_id: genIdVal,
          ...(includeGrader ? { include_grader: 'true' } : {}),
        });
        const r = await fetch(`/api/cc/benchmarks/generated-preview?${qs.toString()}`, {
          signal: activeSignal,
        });
        const body = (await r.json().catch(() => null)) as (GeneratedTaskPreviewResponse & { error?: string }) | null;
        if (activeSignal.aborted) return;
        if (!r.ok || !body || typeof body.genId !== 'string') {
          throw new Error(body?.error ?? `HTTP ${r.status}`);
        }
        setTaskPreviewState({ loading: false, data: body, error: null });
      } catch (e) {
        if (activeSignal.aborted || (e instanceof DOMException && e.name === 'AbortError')) return;
        setTaskPreviewState((prev) => ({
          loading: false,
          data: prev.data,
          error: e instanceof Error ? e.message : String(e),
        }));
      }
    },
    []
  );

  const prevPreviewKeyRef = useRef(`${activePrimaryId}:${activeGenId}`);
  useEffect(() => {
    const nextKey = `${activePrimaryId}:${activeGenId}`;
    if (prevPreviewKeyRef.current === nextKey) return;
    prevPreviewKeyRef.current = nextKey;
    setShowGrader(false);
    setTaskPreviewState({ loading: false, data: initialState?.taskPreview ?? null, error: null });
  }, [activePrimaryId, activeGenId, initialState?.taskPreview]);

  useEffect(() => {
    if (step !== 4 || genRun !== null || !hasRealPreviewIds) {
      taskPreviewAbortRef.current?.abort();
      taskPreviewAbortRef.current = null;
      return;
    }
    if (
      initialState?.taskPreview &&
      initialState.taskPreview.primaryExampleId === activePrimaryId &&
      initialState.taskPreview.genId === activeGenId &&
      initialState.taskPreview.graderIncluded === showGrader
    ) {
      return;
    }
    const ctrl = new AbortController();
    taskPreviewAbortRef.current?.abort();
    taskPreviewAbortRef.current = ctrl;
    void fetchTaskPreview(activePrimaryId, activeGenId, showGrader, ctrl.signal);
    return () => {
      ctrl.abort();
    };
  }, [
    step,
    genRun,
    hasRealPreviewIds,
    activePrimaryId,
    activeGenId,
    showGrader,
    fetchTaskPreview,
    initialState?.taskPreview,
  ]);
  const canLaunchDraftAdopt =
    canAdopt &&
    hasRealAdoptIds &&
    !draftBusy &&
    resolvedChangeId.length > 0 &&
    !resolvedChangeId.includes('<') &&
    adoptWorkType.trim().length > 0;
  const hasIntakeSource =
    sourceMode === 'upload'
      ? Boolean(exportData) && !fileError && (!selectExample || uploadReviewed)
      : sourceMode === 'workspace'
        ? Boolean(!metadataIssue && reviewedSession && validSession(reviewedSession) && picks.every(validSession))
        : false;

  const intakeButtonText = () => {
    if (sourceMode === 'upload') return selectExample ? 'Upload and register example' : 'Upload & run intake';
    if (!batch) return selectExample ? 'Register session' : 'Run intake';
    if (intakeActive) return 'Running intake…';
    if (unconfirmed) return 'Resume with the same request';
    if (!picks.some((pick) => pick.status === 'ready'))
      return picks.length === 1 ? 'Retry failed session' : 'Retry failed sessions';
    const remaining = picks.length - registered.length;
    if (selectExample) return `Register ${remaining} ${remaining === 1 ? 'session' : 'sessions'}`;
    return `Run intake for ${remaining} ${remaining === 1 ? 'session' : 'sessions'}`;
  };

  const startDraftAdopt = async () => {
    setDraftBusy(true);
    setDraftError(null);
    setDraftRun(null);
    try {
      const coversSkillsList = splitCsvInput(adoptCoversSkills);
      const coversMcpsList = splitCsvInput(adoptCoversMcps);
      const coversHarnessesList = splitCsvInput(adoptCoversHarnesses);
      const r = await fetch('/api/cc/draft/adopt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CC-Action': 'draft-adopt' },
        body: JSON.stringify({
          changeId: resolvedChangeId,
          primaryExampleId: activePrimaryId,
          genId: activeGenId,
          taskRepo: adoptRepo.trim() || 'custom',
          taskSlug: activeTaskSlug,
          suiteName: adoptSuite.trim() || 'own-work',
          workType: adoptWorkType.trim(),
          margin: adoptMargin.trim() || '0.10',
          note: adoptNote.trim(),
          ...(coversSkillsList.length > 0 ? { coversSkills: coversSkillsList } : {}),
          ...(coversMcpsList.length > 0 ? { coversMcpServers: coversMcpsList } : {}),
          ...(coversHarnessesList.length > 0 ? { coversHarnesses: coversHarnessesList } : {}),
        }),
      });
      const raw: unknown = await r.json().catch(() => null);
      const body = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
      if (!r.ok || !body || typeof body.run !== 'number') {
        const message = typeof body?.error === 'string' && body.error ? body.error : `HTTP ${r.status}`;
        const nextAction = typeof body?.nextAction === 'string' && body.nextAction ? body.nextAction : null;
        setDraftError({ message, nextAction });
        return;
      }
      setDraftRun({
        run: body.run,
        url: typeof body.url === 'string' ? body.url : null,
        changeId: typeof body.changeId === 'string' ? body.changeId : resolvedChangeId,
      });
    } catch (e) {
      setDraftError({
        message: e instanceof Error ? e.message : String(e),
        nextAction: 'Verify network connectivity and retry drafting the change set.',
      });
    } finally {
      setDraftBusy(false);
    }
  };

  const adoptCommand = useMemo(() => {
    const changeId = resolvedChangeId;
    const wt = (adoptWorkType.trim() || 'coding').replace(/["`$\\]/g, '');
    const baseRelease = installBaseRelease ?? '<installed_release_anchor>';
    const downloadInputsLines = installInputsDigest
      ? [
          `databricks fs cp -r "dbfs:/Volumes/${kit.catalog}/cap_ops/inputs/${kit.target}/${installInputsDigest}" "$D/installed"`,
        ]
      : [
          `mkdir -p "$D/installed/config/${kit.target}"`,
          'for f in kit.yaml coding-agent-config.json kill-switch.json client.json; do',
          `  databricks fs cp "dbfs:/Volumes/${kit.catalog}/cap_ops/releases/config/${kit.target}/$f" "$D/installed/config/${kit.target}/$f"`,
          'done',
        ];
    const adoptLines = [
      'python3 evals/harbor/cap_harbor/adopt_benchmark.py \\',
      '  --gen-dir "$D/gen" \\',
      '  --installed "$D/installed" \\',
      ...(installInputsDigest ? [`  --installed-digest ${installInputsDigest} \\`] : []),
      '  --release "$R" \\',
      '  --out "$D/draft" \\',
      `  --env ${kit.target} \\`,
      `  --id ${changeId} \\`,
      `  --base-release ${baseRelease} \\`,
      `  --task-repo ${adoptRepo.trim() || 'custom'} \\`,
      `  --task-slug ${activeTaskSlug} \\`,
      `  --suite ${adoptSuite.trim() || 'own-work'} \\`,
      `  --work-type "${wt}" \\`,
      `  --margin ${adoptMargin.trim() || '0.10'}`,
    ];
    return [
      '# 0. Working folder and verified release folder $R (see kit-admin change.md step 2)',
      'D="$(mktemp -d)"',
      'R="/path/to/verified-release"',
      '',
      '# 1. Download installed inputs and the proven generated task',
      ...downloadInputsLines,
      `databricks fs cp -r "dbfs:${generatedDir}" "$D/gen"`,
      '',
      "# 2. Draft the change set via the verified release's changes.py",
      ...adoptLines,
      '',
      '# 3. Upload the draft to cap_ops/changes',
      `databricks fs cp -r "$D/draft" "dbfs:/Volumes/${kit.catalog}/cap_ops/changes/${changeId}"`,
      '',
      `# 4. Open ${changeSetPath} in Command Center to Plan -> Approve -> Apply`,
    ].join('\n');
  }, [
    resolvedChangeId,
    adoptWorkType,
    installBaseRelease,
    installInputsDigest,
    kit.catalog,
    kit.target,
    generatedDir,
    adoptRepo,
    activeTaskSlug,
    adoptSuite,
    adoptMargin,
    changeSetPath,
  ]);

  const stepperSteps: StepperStep[] = useMemo(() => {
    const stepState = (n: WizardStep): StepperStep['state'] => {
      if (n === 4 && genSummary && !canAdopt) return step === 4 ? 'error' : 'warn';
      if (step === n) return 'active';
      if (step > n) return 'done';
      return 'pending';
    };
    return [
      { id: 'source', label: 'Source', sub: primaryExampleId || 'Upload, pick, or reuse', state: stepState(1) },
      {
        id: 'label',
        label: 'Label & Intake',
        sub: intakeResult ? `${intakeResult.stepCount ?? 0} steps` : 'Zero tokens',
        state: stepState(2),
      },
      { id: 'generate', label: 'Preview & Generate', sub: taskSlug || 'Cost check required', state: stepState(3) },
      {
        id: 'review',
        label: 'Review Proof',
        sub: genSummary ? genSummary.status : '3-point proof',
        state: stepState(4),
      },
      { id: 'adopt', label: 'Adopt', sub: 'Via changes.py draft', state: stepState(5) },
    ];
  }, [step, primaryExampleId, intakeResult, taskSlug, genSummary, canAdopt]);

  const copyCommand = async () => {
    setCopyError(null);
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(adoptCommand);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
      setCopyError('Clipboard unavailable — select and copy the commands below manually.');
    }
  };

  return (
    <div className="space-y-5" ref={picker}>
      {!embedded && (
        <>
          <div data-tour="benchmarks">
            <PageHeader
              title="Benchmarks"
              description="Reuse a suite or build cases and scoring rules from your own work."
              actions={
                <div className="flex flex-wrap items-center gap-2">
                  <Button asChild size="sm">
                    <Link to="/evals?view=studio" state="start-studio">
                      Create in Studio
                    </Link>
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    data-testid="open-value-suite-runbook-drawer"
                    onClick={() => setRunbookOpen(true)}
                  >
                    <Compass className="size-3.5 mr-1.5" />
                    Value-suite CLI runbook
                  </Button>
                  {(step > 1 || resumeBanner) && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={intakeActive}
                      onClick={resetWizard}
                      title="Clear resumed state and start over"
                    >
                      <RotateCcw className="size-3.5 mr-1" />
                      Start over
                    </Button>
                  )}
                </div>
              }
            />
          </div>

          <Dialog open={runbookOpen} onOpenChange={handleRunbookOpenChange}>
            <DialogContent className="sm:max-w-3xl max-h-[85vh] overflow-y-auto overflow-x-hidden">
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2">
                  <Compass className="size-4 text-primary" />
                  Value-suite CLI runbook
                </DialogTitle>
                <DialogDescription>
                  Six-step workflow to plan, draw, label, and adopt a seeded random-sample value suite from developer
                  sessions.
                </DialogDescription>
              </DialogHeader>
              <ValueSuiteBuilderPanel />
            </DialogContent>
          </Dialog>
        </>
      )}
      <Tabs value={activeTab} onValueChange={handleTabChange} className="space-y-4">
        {!embedded && (
          <>
            <TabsList className="h-auto max-w-full flex-wrap justify-start" data-testid="benchmarks-main-tabs">
              <TabsTrigger value="suites" disabled={batch && intakeActive}>
                Suites &amp; tasks
              </TabsTrigger>
              <TabsTrigger value="create">Create from sessions</TabsTrigger>
              <TabsTrigger value="runs" disabled={batch && intakeActive}>
                Recent runs
                {(examplesRes.data?.runs.length ?? 0) > 0 ? ` (${examplesRes.data?.runs.length})` : ''}
              </TabsTrigger>
              <TabsTrigger value="harbor" disabled={batch && intakeActive}>
                Harbor examples
              </TabsTrigger>
            </TabsList>
            <TabsContent value="harbor" className="mt-0">
              {activeTab === 'harbor' && (
                <HarborExamples
                  onAdapt={(prompt) =>
                    setSearchParams({ view: 'studio' }, { state: { kind: 'studio-example', prompt } })
                  }
                />
              )}
            </TabsContent>
            <TabsContent value="suites" className="mt-0 space-y-5">
              <div className="min-w-0 space-y-5" data-testid="evals-section-suites">
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-xs">
                  <div className="space-y-0.5 min-w-0">
                    <div className="font-semibold text-foreground">Create benchmarks from developer sessions</div>
                    <div className="text-muted-foreground">
                      Pick workspace sessions or upload examples, generate tasks with 3-point proof, and adopt into a
                      suite.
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
                <FailureClustersSection />
              </div>
            </TabsContent>
          </>
        )}
        <TabsContent value="create" className="mt-0 space-y-5">
          {activeTab === 'create' && searchParams.get('study') && step <= 3 && (
            <StudyTaskImport
              embedded={embedded}
              guided={guidedTask}
              onAddExample={studio?.kind === 'task' ? studio.onAddExample : undefined}
              examplesLoading={examplesRes.loading}
              examplesError={examplesRes.error}
              key={JSON.stringify([kit.user, kit.catalog, searchParams.get('study'), searchParams.get('revision')])}
              studyId={searchParams.get('study')!}
              revision={searchParams.get('revision')}
              target={kit.target}
              exampleIds={examples.map((ex) => ex.exampleId)}
              busy={intakeBusy || genBusy || intakeRun !== null || genRun !== null || draftBusy}
              hasDraft={Boolean(
                taskSlug ||
                  primaryExampleId ||
                  metrics.length ||
                  suiteGoal ||
                  notes ||
                  uploadFile ||
                  selectedSession ||
                  manualSessionId ||
                  (guidedTask && (genWorkType || genSuiteGoal || pairedIds.length || costConfirmed))
              )}
              onUse={(seed, example) => {
                hydratedExamplesRef.current = true;
                setSourceMode('existing');
                setPrimaryExampleId(example);
                setPairedIds([]);
                setTaskSlug(seed.taskSlug);
                setGenWorkType(seed.workType);
                setGenSuiteGoal(seed.suiteGoal);
                setAdoptSuite(seed.suiteName);
                setAdoptWorkType(seed.workType);
                setAdoptChangeId('');
                setAdoptNote('');
                setMetrics(seed.metrics);
                setCostConfirmed(false);
                setGenError(null);
                setGenSummary(null);
                setGenStatus(null);
                setGenMeta(null);
                setDraftRun(null);
                setStep(3);
                if (step === 3) void fetchPreview(model);
              }}
            />
          )}
          {!embedded && (
            <Stepper
              steps={stepperSteps}
              onStepClick={
                intakeActive
                  ? undefined
                  : (id) => {
                      const idx = stepperSteps.findIndex((s) => s.id === id);
                      if (idx >= 0) setStep((idx + 1) as WizardStep);
                    }
              }
            />
          )}

          {resumeBanner && (
            <Alert>
              <AlertTitle className="flex items-center justify-between gap-2">
                <span>{initialPlan.step === 1 ? 'Selection interrupted' : 'Session restored'}</span>
                <Button size="sm" variant="outline" disabled={intakeActive} onClick={resetWizard}>
                  <RotateCcw className="size-3.5 mr-1.5" />
                  Start over
                </Button>
              </AlertTitle>
              <AlertDescription className="text-xs break-words">{resumeBanner}</AlertDescription>
            </Alert>
          )}

          {examplesRes.data?.problem && (
            <Alert>
              <AlertTitle>
                {selectExample ? 'Some benchmark details are unavailable' : 'Partial data warning'}
              </AlertTitle>
              <AlertDescription className="text-xs break-words">
                {selectExample
                  ? 'You can still choose from the examples shown or use another source.'
                  : examplesRes.data.problem}
              </AlertDescription>
            </Alert>
          )}

          {/* ---- Step 1: Source ---- */}
          {step === 1 && !studyId && (
            <Panel
              title={embedded ? 'Choose a session' : '1. Choose a session source'}
              description={
                selectExample
                  ? 'Reuse a registered example or register a session you have permission to share.'
                  : 'Upload a local session export, pick traced workspace sessions, or reuse an already-redacted example.'
              }
              source={`${kit.catalog}.cap_evals.benchmark_examples and workspace trace tables, read as you (OBO)`}
              icon={<FileUp />}
              iconTone="primary"
            >
              {!selectExample && examples.length > 0 && (
                <div className="mb-4 rounded-md border border-border/70 bg-muted/30 p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-medium text-foreground">Resume existing example</span>
                    <span className="text-[11px] text-muted-foreground">Jump straight to Step 3</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {examples.slice(0, 6).map((ex) => (
                      <Button
                        key={ex.exampleId}
                        size="sm"
                        variant="outline"
                        className="h-7 text-xs font-mono"
                        onClick={() => selectExistingExample(ex)}
                      >
                        {ex.exampleId}
                        <span className="ml-1.5 font-sans text-[10px] text-muted-foreground">({ex.label})</span>
                      </Button>
                    ))}
                  </div>
                </div>
              )}
              <Tabs
                value={sourceMode}
                onValueChange={(v) => {
                  setSourceMode(v as SourceMode);
                  if (v === 'workspace') setRequestedSessions(true);
                  setIntakeError(null);
                }}
                className="space-y-4"
              >
                <TabsList className="h-auto max-w-full flex-wrap">
                  {selectExample ? (
                    <TabsTrigger value="existing" data-testid="existing-tab">
                      Saved examples{examplesRes.loading || examplesRes.error ? '' : ` (${examples.length})`}
                    </TabsTrigger>
                  ) : (
                    <TabsTrigger value="upload">Upload local file</TabsTrigger>
                  )}
                  <TabsTrigger value="workspace" data-testid="workspace-tab">
                    Pick from workspace
                  </TabsTrigger>
                  {selectExample ? (
                    <TabsTrigger value="upload" data-testid="upload-tab">
                      Upload or paste
                    </TabsTrigger>
                  ) : (
                    <TabsTrigger value="existing">Use existing example ({examples.length})</TabsTrigger>
                  )}
                </TabsList>

                <TabsContent value="upload" className="space-y-4">
                  {selectExample ? (
                    <p className="text-sm">
                      Choose a session export up to 10 MiB. Remove secrets and personal data first. Other approvers can
                      read the raw upload in temporary storage until cleanup. You’ll review the example before
                      uploading.
                    </p>
                  ) : (
                    <Alert>
                      <AlertTitle>Raw staging lifecycle (OBO PUT only)</AlertTitle>
                      <AlertDescription className="text-xs leading-relaxed">
                        <p>
                          Uploaded files are written directly under your Databricks identity to the ephemeral{' '}
                          <code>cap_evals.upload_inbox/_staging/&lt;example_id&gt;/</code> inbox (stored trajectories in{' '}
                          <code>benchmark_sessions</code> remain private to <code>cap-eval</code>). Raw bytes are
                          unredacted briefly until <code>cap-benchmark-intake</code> runs immediately to redact
                          credentials into ATIF-v1.7 and delete <code>_staging/</code>. Stale staging folders are swept
                          automatically. Maximum size: <strong>10 MiB</strong>.
                        </p>
                      </AlertDescription>
                    </Alert>
                  )}

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <label className="space-y-1.5 text-sm">
                      <span className="font-medium text-foreground">Export format</span>
                      <select
                        className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                        value={uploadKind}
                        data-testid="session-export-format"
                        onChange={(e) => setUploadKind(e.target.value as UploadSourceKind)}
                      >
                        <option value="claude_code">Claude Code session JSONL</option>
                        <option value="codex">Codex rollout JSONL</option>
                        <option value="mlflow">MLflow 3 trace export JSON</option>
                      </select>
                    </label>

                    <label className="space-y-1.5 text-sm">
                      <span className="font-medium text-foreground">Local file (max 10 MiB)</span>
                      <input
                        type="file"
                        accept=".jsonl,.json,.txt"
                        data-testid="session-export-file"
                        disabled={Boolean(pastedExport)}
                        className="w-full rounded-md border border-border bg-background px-3 py-1.5 text-sm file:mr-3 file:rounded file:border-0 file:bg-secondary file:px-2.5 file:py-1 file:text-xs file:font-medium"
                        onChange={(e) => {
                          handleFileChange(e.target.files?.[0] ?? null);
                          if (selectExample) e.target.value = '';
                        }}
                      />
                    </label>
                  </div>

                  {selectExample && !uploadFile && (
                    <label className="block space-y-1.5 text-sm">
                      <span className="font-medium">Or paste a session export</span>
                      <textarea
                        data-testid="session-export-paste"
                        rows={4}
                        spellCheck={false}
                        autoComplete="off"
                        className="block w-full min-w-0 resize-y rounded-md border bg-background px-3 py-2 font-mono text-xs"
                        placeholder="Paste JSONL or MLflow trace JSON here. It stays out of chat."
                        value={pastedExport}
                        onChange={(event) => setPastedExport(event.target.value)}
                      />
                    </label>
                  )}
                  {fileError && <Failed error={fileError} />}
                  {exportData && !fileError && (
                    <div className="break-all rounded-md border border-border bg-muted/35 px-3 py-2 text-xs text-muted-foreground">
                      <strong className="text-foreground">{exportName}</strong> ({(exportData.size / 1024).toFixed(1)}{' '}
                      KiB) · <code>{uploadKind}</code>
                    </div>
                  )}

                  <div className="flex flex-wrap justify-end gap-2">
                    {selectExample && (uploadFile || pastedExport) && (
                      <Button
                        type="button"
                        variant="ghost"
                        data-testid="session-export-remove"
                        onClick={() => handleFileChange(null)}
                      >
                        Remove export
                      </Button>
                    )}
                    <Button
                      type="button"
                      data-testid="session-export-review"
                      disabled={!exportData || !!fileError}
                      onClick={() => {
                        if (selectExample) {
                          setExampleId(newExampleId(existingIds));
                          setIntakeError(null);
                          setUploadReviewed(false);
                        }
                        setStep(2);
                      }}
                    >
                      {embedded ? 'Review example' : 'Continue to Step 2: Label & Intake'}
                    </Button>
                  </div>
                </TabsContent>

                <TabsContent value="workspace" className="space-y-4">
                  {hasClusterFilter && (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-muted-foreground">Cluster filter:</span>
                        {clusterFilter.rule && (
                          <Badge variant="outline" className="font-mono text-[11px]">
                            rule={clusterFilter.rule}
                          </Badge>
                        )}
                        {clusterFilter.harness && (
                          <Badge variant="outline" className="font-mono text-[11px]">
                            harness={clusterFilter.harness}
                          </Badge>
                        )}
                      </div>
                      <Button size="sm" variant="ghost" onClick={() => setClusterFilter({ rule: null, harness: null })}>
                        Clear filter
                      </Button>
                    </div>
                  )}
                  {partDeepLink && (
                    <div
                      data-testid="benchmarks-part-filter-banner"
                      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-primary/50 bg-primary/5 px-3 py-2 text-xs"
                    >
                      <span>
                        Pre-filtered workspace sessions using{' '}
                        <code className="font-mono font-semibold">{partDeepLink.raw}</code>
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="h-6 px-2 text-[11px]"
                        onClick={() => {
                          const next = new URLSearchParams(searchParams);
                          next.delete('part');
                          setSearchParams(next, { replace: true });
                        }}
                      >
                        Clear part filter
                      </Button>
                    </div>
                  )}
                  {selectExample && sessionNotes.length > 0 && (
                    <div
                      role="status"
                      className="rounded-md border bg-muted/35 p-3 text-sm"
                      data-testid="session-access"
                    >
                      {tracesDenied && 'Your account can’t read workspace traces (agent_turns). '}
                      {reviewDenied && 'Your account can’t read sessions from the review queue (session_review). '}
                      {!tracesDenied && !reviewDenied && 'Some workspace sessions couldn’t be loaded. '}
                      {tracesDenied && reviewAvailable
                        ? 'You can still select sessions from the review queue (session_review) below.'
                        : filteredSessions.length > 0
                          ? 'You can still select the available sessions below.'
                          : 'You can use a saved example or upload a session export.'}
                    </div>
                  )}
                  {!selectExample &&
                    sessionNotes.map((note) => (
                      <div
                        key={note}
                        className="rounded-md border border-border bg-muted/35 px-3 py-2 text-xs text-muted-foreground"
                      >
                        {note}
                      </div>
                    ))}

                  {allowMany && (filteredSessions.length > 0 || picks.length > 0) && (
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm text-muted-foreground mr-auto" role="status">
                        {picks.length
                          ? `${picks.length} selected`
                          : 'Check one or more sessions to review them together.'}
                      </span>
                      {picks.length > 0 && (
                        <Button size="sm" variant="ghost" data-testid="workspace-clear" onClick={() => setPicks([])}>
                          Clear selection
                        </Button>
                      )}
                      <Button
                        size="sm"
                        data-testid="workspace-review"
                        disabled={!picks.length}
                        onClick={() => {
                          setExampleId(picks[0].exampleId);
                          setLabel(picks[0].label);
                          setIntakeError(null);
                          setStep(2);
                        }}
                      >
                        Review selected ({picks.length})
                      </Button>
                    </div>
                  )}
                  {sessionsRes.loading ? (
                    <Loading rows={3} />
                  ) : sessionsRes.error ? (
                    selectExample ? (
                      <div role="alert" className="space-y-2 text-sm">
                        <p>Couldn’t load workspace sessions. You can still use a session ID or a local export.</p>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          data-testid="workspace-reload"
                          onClick={sessionsRes.reload}
                        >
                          Retry workspace sessions
                        </Button>
                      </div>
                    ) : (
                      <Failed error={sessionsRes.error} />
                    )
                  ) : filteredSessions.length > 0 ? (
                    <div
                      className={
                        selectExample
                          ? 'max-h-80 overflow-auto rounded-md border border-border'
                          : 'rounded-md border border-border overflow-x-auto'
                      }
                    >
                      <Table>
                        <TableHeader>
                          <TableRow>
                            {allowMany && (
                              <TableHead>
                                <span className="sr-only">Select sessions</span>
                              </TableHead>
                            )}
                            <TableHead>Session ID</TableHead>
                            <TableHead>Source</TableHead>
                            <TableHead>Agent</TableHead>
                            <TableHead>Model</TableHead>
                            <TableHead className="text-right">Turns</TableHead>
                            <TableHead>Last seen</TableHead>
                            {(!allowMany || !picks.length) && <TableHead />}
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {filteredSessions.map((s, index) => {
                            const isPicked = picks.some((pick) => sessionKey(pick) === sessionKey(s));
                            const valid = validSession(s);
                            return (
                              <TableRow key={sessionKey(s)} data-state={isPicked ? 'selected' : undefined}>
                                {allowMany && (
                                  <TableCell>
                                    <input
                                      type="checkbox"
                                      className="size-4 align-middle"
                                      data-testid={`workspace-session-${index}`}
                                      aria-label={`Select ${s.sourceKind} session ${s.sessionId}`}
                                      checked={isPicked}
                                      disabled={!valid}
                                      aria-describedby={valid ? undefined : `invalid-session-${index}`}
                                      onChange={() => toggleSession(s)}
                                    />
                                  </TableCell>
                                )}
                                <TableCell className="font-mono text-xs whitespace-normal break-all">
                                  {escapeInvisibleChars(s.sessionId)}
                                  {!valid && (
                                    <span id={`invalid-session-${index}`} className="block text-destructive">
                                      Session ID or revision unavailable
                                    </span>
                                  )}
                                </TableCell>
                                <TableCell>
                                  <Badge variant="secondary" className="text-[11px]">
                                    {selectExample
                                      ? s.sourceKind === 'session_review'
                                        ? 'Review queue'
                                        : 'Workspace trace'
                                      : s.sourceKind}
                                  </Badge>
                                </TableCell>
                                <TableCell className="text-xs">{s.codingAgent ?? '—'}</TableCell>
                                <TableCell className="font-mono text-xs whitespace-normal break-all">
                                  {s.model ?? '—'}
                                </TableCell>
                                <TableCell className="text-right tabular-nums text-xs">{count(s.turns)}</TableCell>
                                <TableCell className="text-xs text-muted-foreground">
                                  {s.lastTime ? ago(s.lastTime) : '—'}
                                </TableCell>
                                {(!allowMany || !picks.length) && (
                                  <TableCell className="text-right">
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      disabled={!valid}
                                      data-testid={`workspace-single-${index}`}
                                      onClick={() => {
                                        toggleSession(s);
                                        setStep(2);
                                      }}
                                    >
                                      Select
                                    </Button>
                                  </TableCell>
                                )}
                              </TableRow>
                            );
                          })}
                        </TableBody>
                      </Table>
                    </div>
                  ) : selectExample ? (
                    <p className="text-sm text-muted-foreground">
                      No sessions to show. Enter a session ID you can access, choose a saved example or upload an
                      export.
                    </p>
                  ) : (
                    <Nothing title="No workspace sessions are visible for this selection.">
                      If the kit cannot read Unity Gateway transcripts, this list stays empty even when usage and cost
                      data are available. Check the trace table status in Catalog → Policy. You can upload a local file,
                      reuse an example or draft a benchmark manually in Study Studio.
                    </Nothing>
                  )}

                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end pt-2 border-t border-border/60">
                    <label className="space-y-1 text-xs">
                      <span className="font-medium text-muted-foreground">Manual source table</span>
                      <select
                        className="w-full rounded-md border border-border bg-background px-2.5 py-2 text-sm"
                        data-testid="workspace-manual-kind"
                        value={manualSessionKind}
                        onChange={(e) => setManualSource(e.target.value as WorkspaceSessionOption['sourceKind'])}
                      >
                        <option value="agent_turns" disabled={tracesDenied}>
                          cap_traces.agent_turns
                        </option>
                        <option value="session_review" disabled={reviewDenied}>
                          cap_evals.session_review
                        </option>
                      </select>
                    </label>
                    <label className="space-y-1 text-xs">
                      <span className="font-medium text-muted-foreground">Session ID</span>
                      <input
                        type="text"
                        placeholder="sess-..."
                        data-testid="workspace-manual-id"
                        className="w-full rounded-md border border-border bg-background px-2.5 py-2 text-sm font-mono"
                        value={manualSessionId}
                        onChange={(e) => {
                          setPicks([]);
                          setIntakeError(null);
                          setManualSessionId(e.target.value);
                        }}
                      />
                      {manualSessionId.trim() &&
                        !validSessionId({ sourceKind: manualSessionKind, sessionId: manualSessionId }) && (
                          <span role="alert" className="text-destructive">
                            Use 1–160 letters, numbers or . _ : / -
                          </span>
                        )}
                    </label>
                    <Button
                      data-testid="workspace-manual-review"
                      disabled={!manualSessionValid}
                      onClick={() => {
                        setManualSource(manualSessionKind);
                        setExampleId(newExampleId(existingIds));
                        setManualSnapshot(undefined);
                        setIntakeError(null);
                        setStep(2);
                      }}
                    >
                      {embedded ? 'Label this example' : 'Continue to Step 2'}
                    </Button>
                  </div>
                </TabsContent>

                <TabsContent value="existing">
                  {examplesRes.loading ? (
                    <Loading rows={3} />
                  ) : selectExample && examplesRes.error ? (
                    <div role="alert" className="space-y-2 text-sm">
                      <p>Couldn’t load saved examples. You can still choose a workspace session or a local export.</p>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        data-testid="existing-reload"
                        onClick={examplesRes.reload}
                      >
                        Retry saved examples
                      </Button>
                    </div>
                  ) : selectExample ? (
                    <RegisteredExamples examples={examples} onSelect={selectExample} onSelectMany={selectMany} />
                  ) : examplesRes.error ? (
                    <Failed error={examplesRes.error} />
                  ) : examples.length === 0 ? (
                    <Nothing title={PAGE_PLAIN_COPY.benchmarks.emptyState} />
                  ) : (
                    <div className="rounded-md border border-border overflow-x-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead>Example ID</TableHead>
                            <TableHead>Label</TableHead>
                            <TableHead>Source</TableHead>
                            <TableHead>Work type / Goal</TableHead>
                            <TableHead className="text-right">Steps</TableHead>
                            <TableHead>Uploaded by</TableHead>
                            <TableHead>Uploaded</TableHead>
                            <TableHead />
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {examples.map((ex) => (
                            <TableRow key={ex.exampleId}>
                              <TableCell className="font-mono text-xs font-medium">{ex.exampleId}</TableCell>
                              <TableCell>
                                <StatusBadge tone={labelTone(ex.label)}>{ex.label}</StatusBadge>
                              </TableCell>
                              <TableCell className="text-xs">{ex.sourceKind}</TableCell>
                              <TableCell className="text-xs whitespace-normal max-w-xs">
                                {ex.workType && (
                                  <Badge variant="secondary" className="mr-1.5 text-[10px]">
                                    {ex.workType}
                                  </Badge>
                                )}
                                <span className="text-muted-foreground">{ex.suiteGoal ?? '—'}</span>
                              </TableCell>
                              <TableCell className="text-right tabular-nums text-xs">{count(ex.stepCount)}</TableCell>
                              <TableCell className="text-xs font-mono whitespace-normal break-all">
                                {ex.createdBy ?? '—'}
                              </TableCell>
                              <TableCell className="text-xs text-muted-foreground" title={utc(ex.createdAt)}>
                                {ago(ex.createdAt)}
                              </TableCell>
                              <TableCell className="text-right">
                                <Button size="sm" variant="outline" onClick={() => selectExistingExample(ex)}>
                                  Use in Step 3
                                </Button>
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  )}
                </TabsContent>
              </Tabs>
            </Panel>
          )}

          {/* ---- Step 2: Label & Intake ---- */}
          {step === 2 && (
            <Panel
              title={
                batch
                  ? picks.length === 1
                    ? 'Review workspace session'
                    : `Review ${picks.length} workspace sessions`
                  : embedded
                    ? 'Label and register your example'
                    : '2. Label example & run intake (zero model tokens)'
              }
              description={
                selectExample
                  ? 'Registration saves a reusable example under your account and removes detected credentials. Only register sessions you’re allowed to share. This runs a job without model calls.'
                  : batch
                    ? 'Intake redacts credentials and registers each session under your sign-in as a reusable example. It uses no model tokens.'
                    : 'Redacts credentials from the session, records it under your sign-in as a reusable benchmark example, and cleans up temporary upload files (zero model tokens).'
              }
              source="cap-benchmark-intake (zero tokens, no Sandbox); OBO PUT staging when uploading a file"
              icon={<Database />}
              iconTone="primary"
            >
              <div className="space-y-4">
                <div className="rounded-md border border-border/70 bg-muted/35 px-3 py-2 text-xs text-muted-foreground">
                  Source:{' '}
                  {sourceMode === 'upload' ? (
                    <strong className="text-foreground">
                      {exportData ? exportName : 'No file selected'} · {uploadKind}
                    </strong>
                  ) : batch ? (
                    <strong className="text-foreground">
                      {picks.length} workspace {picks.length === 1 ? 'session' : 'sessions'}
                    </strong>
                  ) : (
                    <strong className="text-foreground">
                      {selectedSession?.sourceKind ?? manualSessionKind} ·{' '}
                      <code>{reviewedSession?.sessionId ?? (manualSessionId || 'none')}</code>
                      {' · '}
                      {reviewedSession
                        ? snapshotLabel(reviewedSession)
                        : intakeError
                          ? 'Unavailable'
                          : 'Checking session…'}
                    </strong>
                  )}{' '}
                  · Recorded uploader (OBO): <strong className="text-foreground">{kit.user ?? 'signed-in user'}</strong>
                </div>

                {batch && (
                  <WorkspaceIntakeReview picks={picks} issues={pickIssues} busy={intakeActive} onChange={setPicks} />
                )}
                <fieldset disabled={intakeActive || (batch && unconfirmed)} className="space-y-4">
                  <div className={batch ? '' : 'grid grid-cols-1 md:grid-cols-3 gap-4'}>
                    {!batch && (
                      <>
                        <label className="space-y-1 text-sm">
                          <span className="font-medium">Example ID</span>
                          <input
                            type="text"
                            className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm font-mono"
                            value={exampleId}
                            data-testid="intake-example-id"
                            onChange={(e) => {
                              setExampleId(e.target.value);
                              if (sourceMode === 'workspace' && selectedSession)
                                setPicks([{ ...selectedSession, exampleId: e.target.value }]);
                            }}
                            placeholder="ex-fix-sql-nulls"
                          />
                          <span className="text-[11px] text-muted-foreground">
                            {singleIssue ? (
                              <span role="alert" className="text-destructive">
                                {singleIssue}
                              </span>
                            ) : (
                              'Lowercase letters, digits, hyphens, underscores.'
                            )}
                          </span>
                        </label>

                        <label className="space-y-1 text-sm">
                          <span className="font-medium">Session outcome label</span>
                          <select
                            className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                            value={label}
                            onChange={(e) => {
                              const outcome = e.target.value as BenchmarkLabel;
                              setLabel(outcome);
                              if (sourceMode === 'workspace' && selectedSession)
                                setPicks([{ ...selectedSession, label: outcome }]);
                            }}
                          >
                            <option value="good">good — agent solved it well (reference behavior)</option>
                            <option value="bad">bad — agent failed or regressed (catch this failure)</option>
                            <option value="partly">partly — partially correct (mixed signal)</option>
                          </select>
                        </label>
                      </>
                    )}

                    {!(selectExample && sourceMode === 'upload') && (
                      <label className="space-y-1 text-sm">
                        <span className="font-medium">Work type (optional)</span>
                        <input
                          type="text"
                          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                          value={workType}
                          onChange={(e) => setWorkType(e.target.value)}
                          placeholder="e.g. sql-migration, bug-fix"
                        />
                      </label>
                    )}
                  </div>

                  {selectExample && sourceMode === 'upload' ? (
                    <label className="flex items-start gap-2 text-sm">
                      <input
                        type="checkbox"
                        className="mt-1 shrink-0"
                        data-testid="session-export-consent"
                        checked={uploadReviewed}
                        onChange={(event) => setUploadReviewed(event.target.checked)}
                      />
                      I’ve reviewed this export and can share it. Other approvers can read the raw upload until cleanup.
                    </label>
                  ) : (
                    <>
                      <label className="block space-y-1 text-sm">
                        <span className="font-medium">
                          {selectExample
                            ? 'Goal to save with the example (optional)'
                            : 'Benchmark goal (what capability or failure mode should this test?)'}
                        </span>
                        <input
                          type="text"
                          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                          value={suiteGoal}
                          onChange={(e) => setSuiteGoal(e.target.value)}
                          placeholder="e.g. Catch silent schema drift when rewriting Unity Catalog views"
                        />
                      </label>

                      <label className="block space-y-1 text-sm">
                        <span className="font-medium">Notes (optional, credential-redacted on write)</span>
                        <textarea
                          rows={3}
                          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                          value={notes}
                          onChange={(e) => setNotes(e.target.value)}
                          placeholder="Key expectations, edge cases, or why this session was good/bad..."
                        />
                      </label>
                    </>
                  )}
                </fieldset>

                {!embedded && (
                  <div className="rounded-md border border-border/80 bg-muted/20 p-3 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="text-sm font-medium">What should this benchmark measure?</div>
                        <div className="text-xs text-muted-foreground">
                          Optional: name 1–5 metrics (gating, report-only side, or continuous) with custom ranges and
                          units. Defaults stay gating, higher is better, [0, 1], hidden tests.
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={metadataIssue || !!singleIssue}
                          onClick={askAssistantForMetrics}
                        >
                          <Sparkles className="size-3.5 mr-1.5" />
                          Ask assistant to suggest metrics
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={metrics.length >= MAX_REQUESTED_METRICS}
                          onClick={() => {
                            metricKeyRef.current += 1;
                            setMetrics((prev) => [...prev, createMetricDraftRow(`m-${metricKeyRef.current}`)]);
                          }}
                        >
                          Add metric ({metrics.length}/{MAX_REQUESTED_METRICS})
                        </Button>
                      </div>
                    </div>

                    {metrics.length > 0 && (
                      <div className="space-y-2.5">
                        {metrics.map((row, idx) => {
                          const rowErr = metricErrors[idx];
                          const rowSummary = formatMetricDeclarationSummary(serializeMetricRowForWire(row));
                          return (
                            <div
                              key={row.key}
                              data-testid={`wizard-metric-row-${idx}`}
                              className="rounded-md border border-border bg-background p-2.5 space-y-2"
                            >
                              <div className="grid grid-cols-1 md:grid-cols-12 gap-2 items-start">
                                <label className="md:col-span-4 space-y-1 text-xs">
                                  <span className="font-medium">Metric name (slug)</span>
                                  <input
                                    type="text"
                                    aria-label={`Metric ${idx + 1} name`}
                                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs font-mono"
                                    value={row.name}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      setMetrics((prev) => prev.map((m, i) => (i === idx ? { ...m, name: val } : m)));
                                    }}
                                    onBlur={(e) => {
                                      const slug = slugifyMetricName(e.target.value);
                                      if (slug && slug !== e.target.value) {
                                        setMetrics((prev) =>
                                          prev.map((m, i) => (i === idx ? { ...m, name: slug } : m))
                                        );
                                      }
                                    }}
                                    placeholder="schema_accuracy"
                                  />
                                </label>
                                <label className="md:col-span-7 space-y-1 text-xs">
                                  <span className="font-medium">Description (&lt;= 200 chars)</span>
                                  <input
                                    type="text"
                                    aria-label={`Metric ${idx + 1} description`}
                                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-xs"
                                    value={row.description}
                                    maxLength={MAX_METRIC_DESCRIPTION_CHARS}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      setMetrics((prev) =>
                                        prev.map((m, i) =>
                                          i === idx
                                            ? {
                                                ...m,
                                                description: val,
                                                name: m.name ? m.name : slugifyMetricName(val).slice(0, 32),
                                              }
                                            : m
                                        )
                                      );
                                    }}
                                    placeholder="Verifies output schema or quality property"
                                  />
                                </label>
                                <div className="md:col-span-1 pt-5 flex justify-end">
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    aria-label={`Remove metric ${idx + 1}`}
                                    onClick={() => setMetrics((prev) => prev.filter((_, i) => i !== idx))}
                                  >
                                    Remove
                                  </Button>
                                </div>
                              </div>

                              <details
                                data-testid={`metric-advanced-${idx}`}
                                className="rounded border border-border/60 bg-muted/15 px-2.5 py-1.5"
                              >
                                <summary className="cursor-pointer text-[11px] font-medium text-muted-foreground select-none">
                                  Advanced{rowSummary ? ` (${rowSummary})` : ' — kind, direction, source, range & unit'}
                                </summary>
                                <div className="mt-2 space-y-2">
                                  <div className="grid grid-cols-2 md:grid-cols-12 gap-2 items-start">
                                    <label className="md:col-span-3 space-y-1 text-xs">
                                      <span className="font-medium">Kind</span>
                                      <select
                                        aria-label={`Metric ${idx + 1} kind`}
                                        className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs"
                                        value={row.kind}
                                        onChange={(e) => {
                                          const nextKind = e.target.value as BenchmarkMetricKind;
                                          setMetrics((prev) =>
                                            prev.map((m, i) =>
                                              i === idx
                                                ? {
                                                    ...m,
                                                    kind: nextKind,
                                                    gatingThreshold: '',
                                                  }
                                                : m
                                            )
                                          );
                                        }}
                                      >
                                        {METRIC_KINDS.map((k) => (
                                          <option key={k} value={k}>
                                            {METRIC_KIND_LABELS[k]}
                                          </option>
                                        ))}
                                      </select>
                                    </label>

                                    <label className="md:col-span-3 space-y-1 text-xs">
                                      <span className="font-medium">Direction</span>
                                      <select
                                        aria-label={`Metric ${idx + 1} direction`}
                                        className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs"
                                        value={row.direction}
                                        onChange={(e) => {
                                          const nextDir = e.target.value as BenchmarkMetricDirection;
                                          setMetrics((prev) =>
                                            prev.map((m, i) => (i === idx ? { ...m, direction: nextDir } : m))
                                          );
                                        }}
                                      >
                                        {METRIC_DIRECTIONS.map((d) => (
                                          <option key={d} value={d}>
                                            {METRIC_DIRECTION_LABELS[d]}
                                          </option>
                                        ))}
                                      </select>
                                    </label>

                                    <label className="md:col-span-2 space-y-1 text-xs">
                                      <span className="font-medium">Source</span>
                                      <select
                                        aria-label={`Metric ${idx + 1} source`}
                                        className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs"
                                        value={row.source}
                                        onChange={(e) => {
                                          const nextSource = e.target.value as BenchmarkMetricSource;
                                          setMetrics((prev) =>
                                            prev.map((m, i) =>
                                              i === idx
                                                ? {
                                                    ...m,
                                                    source: nextSource,
                                                    gatingThreshold: '',
                                                  }
                                                : m
                                            )
                                          );
                                        }}
                                      >
                                        {METRIC_SOURCES.map((s) => (
                                          <option key={s} value={s}>
                                            {METRIC_SOURCE_LABELS[s]}
                                          </option>
                                        ))}
                                      </select>
                                    </label>

                                    <label className="md:col-span-1 space-y-1 text-xs">
                                      <span className="font-medium">Min</span>
                                      <input
                                        type="text"
                                        inputMode="decimal"
                                        aria-label={`Metric ${idx + 1} range min`}
                                        className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs font-mono"
                                        value={row.rangeMin}
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setMetrics((prev) =>
                                            prev.map((m, i) => (i === idx ? { ...m, rangeMin: val } : m))
                                          );
                                        }}
                                        placeholder="0"
                                      />
                                    </label>

                                    <label className="md:col-span-1 space-y-1 text-xs">
                                      <span className="font-medium">Max</span>
                                      <input
                                        type="text"
                                        inputMode="decimal"
                                        aria-label={`Metric ${idx + 1} range max`}
                                        className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs font-mono"
                                        value={row.rangeMax}
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setMetrics((prev) =>
                                            prev.map((m, i) => (i === idx ? { ...m, rangeMax: val } : m))
                                          );
                                        }}
                                        placeholder="1"
                                      />
                                    </label>

                                    <label className="md:col-span-2 space-y-1 text-xs">
                                      <span className="font-medium">Unit (&lt;= {MAX_METRIC_UNIT_CHARS})</span>
                                      <input
                                        type="text"
                                        aria-label={`Metric ${idx + 1} unit`}
                                        maxLength={MAX_METRIC_UNIT_CHARS}
                                        className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-xs font-mono"
                                        value={row.unit}
                                        onChange={(e) => {
                                          const val = e.target.value;
                                          setMetrics((prev) =>
                                            prev.map((m, i) => (i === idx ? { ...m, unit: val } : m))
                                          );
                                        }}
                                        placeholder="e.g. Å, ms"
                                      />
                                    </label>
                                  </div>

                                  {row.source === 'collector' && (
                                    <div
                                      data-testid={`metric-collector-provenance-${idx}`}
                                      className="text-[11px] text-muted-foreground"
                                    >
                                      Measured inside the task container (<code>provenance: in-container</code>, not
                                      tamper-proof); only <code>side</code> and <code>continuous</code> metrics may use{' '}
                                      <code>collector</code>.
                                    </div>
                                  )}
                                </div>
                              </details>

                              {rowErr && <div className="text-[11px] text-destructive">{rowErr}</div>}
                            </div>
                          );
                        })}
                        {metricsPayloadError && (
                          <div className="text-[11px] text-destructive">{metricsPayloadError}</div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {metadataIssue && <Failed error="Remove private session IDs from the work type, goal and notes." />}
                {intakeError && <Failed error={intakeError} />}
                {selectExample && intakeActive && (
                  <p role="status" className="text-sm">
                    Keep the picker open to attach the results. If you leave, submitted jobs may finish. Check
                    Benchmarks → Recent runs before retrying.
                  </p>
                )}
                {intakeRun !== null && (
                  <BenchmarkRunWatch
                    key={intakeRun}
                    run={intakeRun}
                    expectedExample={currentPick?.exampleId ?? (selectExample ? exampleId.trim() : undefined)}
                    allowMissingSummary={batch && picks.length === 1}
                    onDone={onIntakeDone}
                    onPause={
                      currentPick && !selectExample
                        ? () => {
                            intakeController.current?.abort();
                            intakeController.current = null;
                            setIntakeBusy(false);
                            setIntakeRun(null);
                            setPicks(
                              picks.map((pick) =>
                                pick === currentPick
                                  ? {
                                      ...pick,
                                      status: 'unconfirmed',
                                      error: `Run ${intakeRun} is unconfirmed. Resume to check the same run or see Benchmarks → Recent runs.`,
                                    }
                                  : pick
                              )
                            );
                          }
                        : undefined
                    }
                  />
                )}

                <div className="flex flex-wrap gap-2 items-center justify-between pt-2">
                  <Button
                    variant="outline"
                    disabled={intakeBusy || intakeRun !== null}
                    onClick={() => {
                      setUploadReviewed(false);
                      setStep(1);
                    }}
                  >
                    {embedded ? 'Change source' : 'Back to Step 1'}
                  </Button>
                  {batch && registered.length > 0 && !intakeActive && (
                    <Button
                      variant={registered.length === picks.length ? 'default' : 'outline'}
                      data-testid="workspace-continue"
                      onClick={() =>
                        continueWithExamples(
                          registered.map((pick) => pick.exampleId),
                          registered
                        )
                      }
                    >
                      Continue with {registered.length} registered
                    </Button>
                  )}
                  {(!batch || registered.length < picks.length) && (
                    <Button
                      data-testid={sourceMode === 'workspace' ? 'workspace-intake' : 'session-export-upload'}
                      disabled={
                        intakeActive ||
                        !hasIntakeSource ||
                        (batch ? pickIssues.some(Boolean) : !exampleId.trim() || Boolean(singleIssue))
                      }
                      onClick={() => void startIntake()}
                    >
                      <Play className="size-3.5 mr-1.5" />
                      {intakeButtonText()}
                    </Button>
                  )}
                </div>
              </div>
            </Panel>
          )}

          {/* ---- Step 3: Cost Preview & Generate ---- */}
          {step === 3 && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
              <div className="lg:col-span-7 space-y-4">
                <Panel
                  title={guidedTask ? 'Review test generation' : '3. Configure task generation'}
                  description="Builds a benchmark task and checks in isolated Sandboxes that a reference fix passes, a weak fix scores lower, and an empty attempt fails."
                  source="cap-benchmark-generate (runs under cap-eval; Sandboxes run as cap-trial)"
                  icon={<Sparkles />}
                  iconTone="primary"
                >
                  <div className="space-y-4">
                    {searchParams.get('study') && metrics.length > 0 && (
                      <div className="rounded border border-border p-3 text-xs">
                        <strong>Requested checks</strong>
                        <ul>
                          {metrics.map((m) => (
                            <li key={m.key}>
                              {escapeInvisibleChars(m.name)} · {m.kind} · {escapeInvisibleChars(m.description)}
                            </li>
                          ))}
                        </ul>
                        {metricsPayloadError && <p role="alert">{metricsPayloadError}</p>}
                      </div>
                    )}
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <label className="space-y-1 text-sm">
                        <span className="font-medium">Primary example ID</span>
                        <select
                          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm font-mono"
                          disabled={Boolean(studyId)}
                          data-testid="benchmark-primary-example"
                          value={primaryExampleId}
                          onChange={(e) => {
                            const id = e.target.value;
                            if (pairedIds.includes(id))
                              setPairedIds(
                                pairedIds.map((pair) => (pair === id ? primaryExampleId : pair)).filter(Boolean)
                              );
                            setPrimaryExampleId(e.target.value);
                            if (!taskSlug && e.target.value) setTaskSlug(slugify(`bench-${e.target.value}`));
                          }}
                        >
                          <option value="">Select a registered example…</option>
                          {generationExamples.map((ex) => (
                            <option key={ex.exampleId} value={ex.exampleId}>
                              {ex.exampleId} ({ex.label})
                            </option>
                          ))}
                        </select>
                      </label>

                      <label className="space-y-1 text-sm">
                        <span className="font-medium">Task slug</span>
                        <input
                          type="text"
                          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm font-mono"
                          value={taskSlug}
                          onChange={(e) => setTaskSlug(e.target.value)}
                          placeholder="fix-uc-view-drift"
                        />
                      </label>
                    </div>

                    <label className="block space-y-1 text-sm">
                      <span className="font-medium">Generator model</span>
                      <input
                        type="text"
                        className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm font-mono"
                        value={model}
                        onChange={(e) => {
                          setModel(e.target.value);
                          setCostConfirmed(false);
                        }}
                      />
                    </label>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <label className="space-y-1 text-sm">
                        <span className="font-medium">Work type (optional)</span>
                        <input
                          type="text"
                          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                          value={genWorkType}
                          onChange={(e) => setGenWorkType(e.target.value)}
                        />
                      </label>
                      <label className="space-y-1 text-sm">
                        <span className="font-medium">Suite goal (optional)</span>
                        <input
                          type="text"
                          className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm"
                          value={genSuiteGoal}
                          onChange={(e) => setGenSuiteGoal(e.target.value)}
                        />
                      </label>
                    </div>

                    {generationExamples.some((ex) => ex.exampleId !== primaryExampleId) && (
                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-muted-foreground">
                          Optional paired examples (e.g. good + bad pair)
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {generationExamples
                            .filter((ex) => ex.exampleId !== primaryExampleId)
                            .map((ex) => {
                              const on = pairedIds.includes(ex.exampleId);
                              return (
                                <Button
                                  key={ex.exampleId}
                                  size="sm"
                                  type="button"
                                  variant={on ? 'default' : 'outline'}
                                  aria-pressed={on}
                                  data-testid={`benchmark-pair-${ex.exampleId}`}
                                  onClick={() => togglePaired(ex.exampleId)}
                                >
                                  {ex.exampleId} ({ex.label})
                                </Button>
                              );
                            })}
                        </div>
                      </div>
                    )}
                    {cleanedMetrics.length > 0 && (
                      <div data-testid="step3-metrics-summary" className="space-y-1.5">
                        <div className="text-xs font-medium text-muted-foreground">
                          Requested metrics ({cleanedMetrics.length})
                        </div>
                        <div className="flex flex-wrap gap-1.5">
                          {cleanedMetrics.map((m, i) => {
                            const summary = formatMetricDeclarationSummary(m);
                            return (
                              <Badge key={m.name || i} variant="outline" className="font-mono text-[11px]">
                                {m.name || '(unnamed)'}
                                {summary ? ` · ${summary}` : ''}
                              </Badge>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                </Panel>
              </div>

              <div className="lg:col-span-5 space-y-4">
                <Panel
                  title="Cost preview & confirmation"
                  description="Cost is checked again right before launch; if it changes, you will be asked to confirm again."
                  source={`${kit.catalog}.cap_evals.harbor_trial_usage + installed prices.yaml (read as you)`}
                  icon={<DollarSign />}
                  iconTone={previewState.data?.preview.known ? 'good' : 'warn'}
                  action={
                    <Button size="sm" variant="outline" onClick={() => void fetchPreview(model)}>
                      <RefreshCw className="size-3.5 mr-1" />
                      Refresh
                    </Button>
                  }
                >
                  <div className="space-y-3 text-sm">
                    {previewState.loading ? (
                      <Loading rows={3} />
                    ) : previewState.error ? (
                      <Failed error={previewState.error} />
                    ) : previewState.data ? (
                      <>
                        <div className="grid grid-cols-2 gap-2.5">
                          <Stat
                            label="Estimated cost"
                            value={
                              previewState.data.preview.known
                                ? `$${previewState.data.preview.estimated_median_usd?.toFixed(2)}`
                                : 'unknown'
                            }
                            tone={previewState.data.preview.known ? 'good' : 'warn'}
                            sub={previewState.data.preview.display}
                          />
                          <Stat
                            label="Sample history"
                            value={`${previewState.data.preview.sample_trials} trials`}
                            sub={previewState.data.preview.destination_model ?? 'destination model unresolved'}
                          />
                        </div>
                        {previewState.data.pricesWarning && (
                          <Alert variant="destructive">
                            <AlertTitle>Pricing unavailable</AlertTitle>
                            <AlertDescription className="text-xs break-words">
                              {previewState.data.pricesWarning}
                            </AlertDescription>
                          </Alert>
                        )}
                        {previewState.data.pricesNote && (
                          <div className="rounded-md border border-border bg-muted/35 px-3 py-2 text-xs text-muted-foreground">
                            {previewState.data.pricesNote}
                          </div>
                        )}
                        {previewState.data.preview.reason && (
                          <div className="rounded-md border border-warning/35 bg-warning/15 px-3 py-2 text-xs text-warning-foreground">
                            {previewState.data.preview.reason}
                          </div>
                        )}
                        {previewState.data.preview.timing && (
                          <div className="text-xs text-muted-foreground">
                            Wall-clock estimate: <strong>{previewState.data.preview.timing.display}</strong>
                            {previewState.data.preview.timing.reason
                              ? ` — ${previewState.data.preview.timing.reason}`
                              : ''}
                          </div>
                        )}
                        <AttemptsExplainerBlock
                          testId="benchmarks-attempts-explainer"
                          compact
                          input={{
                            tasks: previewState.data.preview.tasks,
                            attempts: previewState.data.preview.attempts,
                            basePassRate: previewState.data.preview.base_pass_rate ?? null,
                          }}
                        />
                        <div className="font-mono text-[11px] text-muted-foreground">
                          Preview digest: {previewState.data.previewDigest.slice(0, 12)}
                        </div>

                        <label className="flex items-start gap-2.5 rounded-md border border-border bg-muted/35 p-3 text-xs cursor-pointer">
                          <input
                            type="checkbox"
                            className="mt-0.5 size-4 accent-primary"
                            checked={costConfirmed}
                            onChange={(e) => setCostConfirmed(e.target.checked)}
                          />
                          <span>
                            I have reviewed this cost preview (<strong>{previewState.data.preview.display}</strong>) and
                            confirm starting <code>cap-benchmark-generate</code>.
                          </span>
                        </label>
                      </>
                    ) : null}

                    {hasMetricError && (
                      <div className="text-xs text-destructive">
                        Fix the named metric validation errors in Step 2 before starting generation.
                      </div>
                    )}
                    {selectionUnavailable && !examplesRes.loading && (
                      <p role="alert" className="text-xs text-destructive">
                        A selected example is unavailable or has expired. Choose your examples again before starting
                        generation.
                      </p>
                    )}
                    {genError && <Failed error={genError} />}
                    {genRun !== null && <BenchmarkRunWatch run={genRun} onDone={onGenerateDone} />}

                    <Button
                      className="w-full"
                      disabled={
                        genBusy ||
                        genRun !== null ||
                        !costConfirmed ||
                        !previewState.data ||
                        selectionUnavailable ||
                        !primaryExampleId.trim() ||
                        !taskSlug.trim() ||
                        !model.trim() ||
                        hasMetricError
                      }
                      onClick={() => void startGenerate()}
                    >
                      <Play className="size-3.5 mr-1.5" />
                      Start generation &amp; 3-point proof
                    </Button>
                  </div>
                </Panel>
              </div>
            </div>
          )}

          {/* ---- Step 4: Review Proof ---- */}
          {step === 4 && (
            <Panel
              title="4. Review generated task & proof"
              description="Inspect the generated instruction, Dockerfile, solutions, and proof scores (2-point or 3-point when paired) before adopting."
              source="cap-benchmark-generate run output + OBO read of benchmark_sessions/<example>/generated/<gen_id>"
              icon={<ShieldCheck />}
              iconTone={genSummary?.proofPassed ? 'good' : genSummary || genStatus ? 'bad' : 'neutral'}
            >
              <div className="space-y-4">
                {genRun !== null && <BenchmarkRunWatch run={genRun} onDone={onGenerateDone} />}

                {genSummary ? (
                  <div className="space-y-4">
                    <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
                      <Stat
                        label="Generation status"
                        value={genSummary.status}
                        tone={genSummary.status === 'passed' ? 'good' : 'bad'}
                      />
                      <Stat
                        label={taskPreviewState.data?.report?.hasWeak === false ? '2-point proof' : '3-point proof'}
                        value={genSummary.proofPassed ? 'Passed' : 'Failed'}
                        tone={genSummary.proofPassed ? 'good' : 'bad'}
                        sub={formatProofSubtitle(taskPreviewState.data?.report)}
                      />
                      <Stat
                        label="Solvability advisories"
                        value={String(genSummary.advisories)}
                        tone={genSummary.advisories === 0 ? 'good' : 'warn'}
                        sub="AST public-symbol checks"
                      />
                      <Stat label="Task slug" value={genSummary.taskSlug} sub={genSummary.genId} />
                    </div>

                    <div className="rounded-md border border-border bg-muted/35 px-3 py-2 text-xs space-y-1">
                      <div>
                        Generated task directory: <code className="break-all">{generatedDir}</code>
                      </div>
                      {genStatus?.url && (
                        <div>
                          Job run: <ExternalLink href={genStatus.url}>Run {genStatus.run}</ExternalLink>
                        </div>
                      )}
                    </div>

                    {(hasRealPreviewIds || taskPreviewState.data !== null) && (
                      <GeneratedTaskPreview
                        loading={taskPreviewState.loading}
                        error={taskPreviewState.error}
                        preview={taskPreviewState.data}
                        showGrader={showGrader}
                        onToggleGrader={() => setShowGrader((prev) => !prev)}
                        onRefresh={() => {
                          if (hasRealPreviewIds) {
                            void fetchTaskPreview(activePrimaryId, activeGenId, showGrader);
                          }
                        }}
                      />
                    )}
                    <ProofLogSummary summary={genSummary} jobRunUrl={genStatus?.url} showMetrics={false} />

                    {genSummary.metrics && genSummary.metrics.length > 0 && (
                      <div className="rounded-md border border-border p-3 space-y-2">
                        <div className="text-sm font-medium">Named metrics</div>
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead>Metric</TableHead>
                              <TableHead>Hidden tests</TableHead>
                              <TableHead>good</TableHead>
                              <TableHead>weak</TableHead>
                              <TableHead>nop</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {genSummary.metrics.map((m) => (
                              <TableRow key={m.name}>
                                <TableCell>
                                  <div className="font-mono text-xs">{m.name}</div>
                                  <div className="text-xs text-muted-foreground">{m.description}</div>
                                </TableCell>
                                <TableCell className="font-mono text-[11px]">{m.tests.join(', ')}</TableCell>
                                <TableCell className="font-mono text-xs">{formatMetricProofValue(m.good, m)}</TableCell>
                                <TableCell className="font-mono text-xs">{formatMetricProofValue(m.weak, m)}</TableCell>
                                <TableCell className="font-mono text-xs">
                                  <div>{formatMetricProofValue(m.nop, m)}</div>
                                  {typeof m.nop === 'number' &&
                                    isUnitIntervalRange(m.range) &&
                                    m.direction !== 'lower_is_better' &&
                                    m.nop >= 1 && (
                                      <div className="font-sans text-[11px] text-warning-foreground">
                                        this metric passes even with no change
                                      </div>
                                    )}
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </div>
                    )}

                    {!canAdopt && (
                      <Alert variant="destructive" data-testid="benchmark-proof-failed-alert">
                        <AlertTitle>Proof did not pass</AlertTitle>
                        <AlertDescription className="text-xs space-y-1.5">
                          {genStatus?.error && <p className="font-mono break-words">{genStatus.error}</p>}
                          <p>
                            <code>cap-draft-change</code> fails closed unless <code>status=passed</code> and{' '}
                            <code>proof_passed=True</code>. Inspect the Job run logs, adjust the goal or example pair,
                            and regenerate.
                          </p>
                        </AlertDescription>
                      </Alert>
                    )}

                    <div className="flex items-center justify-between">
                      <Button variant="outline" onClick={() => setStep(3)}>
                        Back to Step 3
                      </Button>
                      <Button disabled={!canAdopt} onClick={() => setStep(5)}>
                        Continue to Step 5: Adopt
                      </Button>
                    </div>
                  </div>
                ) : genStatus ? (
                  <div className="space-y-4" data-testid="benchmark-generate-failed-state">
                    <Alert variant="destructive" data-testid="benchmark-generate-failed-alert">
                      <AlertTitle>Generation run failed before producing a task summary</AlertTitle>
                      <AlertDescription className="text-xs space-y-1.5">
                        <p className="font-mono break-words">
                          {genStatus.error ??
                            formatRunEndedMessage('cap-benchmark-generate', genStatus.state, genStatus.result)}
                        </p>
                        {genStatus.url && (
                          <p>
                            Job run:{' '}
                            <ExternalLink href={genStatus.url}>Open Run {genStatus.run} in Databricks</ExternalLink>
                          </p>
                        )}
                      </AlertDescription>
                    </Alert>
                    <div className="flex items-center justify-between">
                      <Button variant="outline" onClick={() => setStep(3)}>
                        Back to Step 3
                      </Button>
                    </div>
                  </div>
                ) : genRun === null ? (
                  <Nothing title={PAGE_PLAIN_COPY.benchmarks.generationEmptyState} />
                ) : null}
              </div>
            </Panel>
          )}

          {/* ---- Step 5: Adopt (Option A one-click draft + Option B CLI fallback) ---- */}
          {step === 5 && (
            <Panel
              title="5. Adopt via change set"
              description="Draft the governed change set directly in Databricks via cap-draft-change (zero terminal commands, zero model tokens), then Plan, Approve, and Apply in Command Center."
              source="cap-draft-change (runs under cap-eval; verified release changes.py draft) → Change sets page"
              icon={<CheckCircle2 />}
              iconTone="good"
            >
              <div className="space-y-4">
                <div className="rounded-md border border-border/70 bg-muted/35 px-3 py-2 text-xs text-muted-foreground flex flex-wrap gap-x-4 gap-y-1">
                  <span>
                    Base release:{' '}
                    <code className="text-foreground" title={installBaseRelease ?? undefined}>
                      {installBaseRelease ? `${installBaseRelease.slice(0, 12)}…` : 'not detected'}
                    </code>
                  </span>
                  <span>
                    Installed inputs:{' '}
                    <code className="text-foreground" title={installInputsDigest ?? undefined}>
                      {installInputsDigest ? `${installInputsDigest.slice(0, 12)}…` : 'version 0 (no prior change set)'}
                    </code>
                  </span>
                  <span>
                    Example: <code className="text-foreground">{activePrimaryId}</code>
                  </span>
                  <span>
                    Generation: <code className="text-foreground">{activeGenId}</code>
                  </span>
                  <span>
                    Task: <code className="text-foreground">{activeTaskSlug}</code>
                  </span>
                </div>

                {genSummary && !canAdopt && (
                  <Alert variant="destructive">
                    <AlertTitle>3-point proof did not pass</AlertTitle>
                    <AlertDescription className="text-xs">
                      <code>cap-draft-change</code> fails closed unless <code>status=passed</code> and{' '}
                      <code>proof_passed=True</code>. Return to Step 3/4 to regenerate a passing task before drafting.
                    </AlertDescription>
                  </Alert>
                )}

                <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-muted-foreground">Change ID</span>
                    <input
                      type="text"
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm font-mono"
                      value={adoptChangeId}
                      onChange={(e) => setAdoptChangeId(e.target.value)}
                      placeholder={`adopt-${activeTaskSlug}`}
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-muted-foreground">Suite name</span>
                    <input
                      type="text"
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm font-mono"
                      value={adoptSuite}
                      onChange={(e) => setAdoptSuite(e.target.value)}
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-muted-foreground">Task repo</span>
                    <input
                      type="text"
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm font-mono"
                      value={adoptRepo}
                      onChange={(e) => setAdoptRepo(e.target.value)}
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-muted-foreground">Work type</span>
                    <input
                      type="text"
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                      value={adoptWorkType}
                      onChange={(e) => setAdoptWorkType(e.target.value)}
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-muted-foreground">Margin</span>
                    <input
                      type="text"
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm font-mono"
                      value={adoptMargin}
                      onChange={(e) => setAdoptMargin(e.target.value)}
                    />
                  </label>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-muted-foreground">Covers skills (optional, comma-separated)</span>
                    <input
                      type="text"
                      aria-label="Covers skills"
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm font-mono"
                      value={adoptCoversSkills}
                      onChange={(e) => setAdoptCoversSkills(e.target.value)}
                      placeholder="release-notes, sql-tuning"
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-muted-foreground">
                      Covers MCP servers (optional, comma-separated)
                    </span>
                    <input
                      type="text"
                      aria-label="Covers MCP servers"
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm font-mono"
                      value={adoptCoversMcps}
                      onChange={(e) => setAdoptCoversMcps(e.target.value)}
                      placeholder="system.ai.databricks_docs"
                    />
                  </label>
                  <label className="space-y-1 text-xs">
                    <span className="font-medium text-muted-foreground">
                      Covers harnesses (optional, comma-separated)
                    </span>
                    <input
                      type="text"
                      aria-label="Covers harnesses"
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm font-mono"
                      value={adoptCoversHarnesses}
                      onChange={(e) => setAdoptCoversHarnesses(e.target.value)}
                      placeholder="claude-code, codex"
                    />
                  </label>
                </div>

                <label className="block space-y-1 text-xs">
                  <span className="font-medium text-muted-foreground">Audit note (optional, max 500 chars)</span>
                  <input
                    type="text"
                    maxLength={500}
                    className="w-full rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
                    value={adoptNote}
                    onChange={(e) => setAdoptNote(e.target.value)}
                    placeholder="Why this benchmark task is being added to the suite..."
                  />
                </label>

                <div className="flex flex-wrap items-center gap-3">
                  <Button disabled={!canLaunchDraftAdopt} onClick={() => void startDraftAdopt()}>
                    <Rocket className="size-3.5 mr-1.5" />
                    {draftBusy ? 'Starting cap-draft-change…' : 'Draft Change in Databricks'}
                  </Button>
                  {!hasRealAdoptIds && (
                    <span className="text-xs text-muted-foreground">
                      Complete or select a Step 3/4 generation run first so primary example, generation ID, and task
                      slug are populated.
                    </span>
                  )}
                </div>

                {draftError && <Failed error={draftError.message} nextAction={draftError.nextAction} />}

                {draftRun && (
                  <DraftRunWatch run={draftRun.run} initialUrl={draftRun.url} initialChangeId={draftRun.changeId} />
                )}

                <details className="rounded-lg border border-border bg-muted/25 p-3">
                  <summary className="cursor-pointer text-xs font-medium text-muted-foreground hover:text-foreground">
                    Manual CLI fallback (Option B)
                  </summary>
                  <div className="mt-3 space-y-3">
                    <p className="text-xs text-muted-foreground">
                      Note: <code>R=&quot;/path/to/verified-release&quot;</code> in the shell command snippet below is a
                      placeholder that you must replace with the local path to your unpacked verified release folder.
                    </p>

                    <div className="relative rounded-lg border border-border bg-muted/40 p-3.5">
                      <div className="flex items-center justify-between mb-2">
                        <span className="text-xs font-medium text-muted-foreground">
                          Run locally (or hand to the kit-admin agent) to download, draft, and upload the change set:
                        </span>
                        <Button size="sm" variant="outline" onClick={() => void copyCommand()}>
                          <ClipboardCopy className="size-3.5 mr-1.5" />
                          {copied ? 'Copied' : 'Copy commands'}
                        </Button>
                      </div>
                      {copyError && <div className="mb-2 text-xs text-warning-foreground">{copyError}</div>}
                      <pre className="overflow-x-auto text-xs font-mono leading-relaxed text-foreground">
                        {adoptCommand}
                      </pre>
                    </div>
                  </div>
                </details>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <Button variant="outline" onClick={() => setStep(4)}>
                    Back to Step 4
                  </Button>
                  <Button asChild variant="outline">
                    <Link to={changeSetPath}>Open {changeSetPath} to Plan, Approve &amp; Apply</Link>
                  </Button>
                </div>
              </div>
            </Panel>
          )}
        </TabsContent>

        <TabsContent value="runs" className="mt-0 space-y-4">
          {/* ---- Recent benchmark Job runs ---- */}
          <Panel
            title="Recent benchmark Job runs"
            description="Latest runs of cap-benchmark-intake and cap-benchmark-generate visible to cap-admin."
            source="Databricks Jobs API (cap-benchmark-runners CAN_MANAGE_RUN)"
            flush
          >
            {examplesRes.loading ? (
              <div className="p-4">
                <Loading rows={2} />
              </div>
            ) : (examplesRes.data?.runs.length ?? 0) === 0 ? (
              <Nothing title={PAGE_PLAIN_COPY.benchmarks.runsEmptyState} />
            ) : (
              <div className="w-full overflow-x-auto">
                <Table data-testid="recent-benchmark-runs-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="pl-4">Run</TableHead>
                      <TableHead>Job</TableHead>
                      <TableHead>Target</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead>Started</TableHead>
                      <TableHead className="pr-4 text-right">Action</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {examplesRes.data?.runs.slice(0, 10).map((r) => {
                      const status = formatRunStatus(r.state, r.result);
                      const targetLabel =
                        r.job === 'intake'
                          ? r.params.example_id || '—'
                          : `${r.params.task_slug || '—'} (${r.params.primary_example_id || '—'})`;
                      return (
                        <KitTableRow
                          key={r.run}
                          twoLine={false}
                          rowRef={(el) => {
                            if (el) runRowRefs.current.set(r.run, el);
                            else runRowRefs.current.delete(r.run);
                          }}
                          selected={selectedRun?.run === r.run}
                          onOpenDetail={(rowEl) => {
                            setRunTriggerEl(rowEl);
                            setSelectedRun(r);
                          }}
                        >
                          <TableCell className="pl-4 font-mono text-xs whitespace-nowrap">
                            <span onClick={(e) => e.stopPropagation()}>
                              <ExternalLink href={r.url}>{r.run}</ExternalLink>
                            </span>
                          </TableCell>
                          <TableCell className="whitespace-nowrap">
                            <Badge
                              variant="secondary"
                              className="text-xs"
                              title={r.job === 'intake' ? 'cap-benchmark-intake' : 'cap-benchmark-generate'}
                            >
                              {r.job === 'intake' ? 'Intake' : 'Generate'}
                            </Badge>
                          </TableCell>
                          <TableCell className="font-mono text-xs whitespace-normal break-words [overflow-wrap:anywhere] min-w-0 max-w-[220px]">
                            {targetLabel}
                          </TableCell>
                          <TableCell
                            className="whitespace-nowrap"
                            title={r.result ? `${r.state} · ${r.result}` : r.state}
                          >
                            <StatusBadge tone={status.tone}>{status.label}</StatusBadge>
                          </TableCell>
                          <TableCell className="text-xs text-muted-foreground whitespace-nowrap">
                            {r.startedAt ? ago(new Date(r.startedAt).toISOString()) : '—'}
                          </TableCell>
                          <TableCell className="pr-4 text-right whitespace-nowrap">
                            <TableRowOverflowMenu
                              rowLabel={`run ${r.run}`}
                              actions={[
                                {
                                  id: 'inspect',
                                  label: 'Inspect details',
                                  onSelect: (triggerEl) => {
                                    const rowEl =
                                      runRowRefs.current.get(r.run) ?? triggerEl?.closest?.('tr') ?? triggerEl ?? null;
                                    setRunTriggerEl(rowEl);
                                    setSelectedRun(r);
                                  },
                                },
                                ...(r.job === 'generate'
                                  ? [
                                      {
                                        id: 'review',
                                        label: 'Review',
                                        onSelect: () => inspectExistingGenerateRun(r.run, r.params),
                                      },
                                    ]
                                  : []),
                                ...(r.url
                                  ? (() => {
                                      const runUrl = r.url;
                                      return [
                                        {
                                          id: 'open-databricks',
                                          label: 'Open in Databricks',
                                          onSelect: () => {
                                            window.open(runUrl, '_blank', 'noopener,noreferrer');
                                          },
                                        },
                                      ];
                                    })()
                                  : []),
                              ]}
                            />
                          </TableCell>
                        </KitTableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </Panel>
          <SidePanel
            open={selectedRun !== null}
            onOpenChange={(open) => {
              if (!open) setSelectedRun(null);
            }}
            returnFocusTo={runTriggerEl}
            title={selectedRun ? `Run ${selectedRun.run}` : 'Run details'}
            titleMono
            statusChip={
              selectedRun
                ? (() => {
                    const s = formatRunStatus(selectedRun.state, selectedRun.result);
                    return <StatusBadge tone={s.tone}>{s.label}</StatusBadge>;
                  })()
                : undefined
            }
            subtitle={
              selectedRun
                ? selectedRun.job === 'intake'
                  ? 'cap-benchmark-intake'
                  : 'cap-benchmark-generate'
                : undefined
            }
            primaryAction={
              selectedRun?.job === 'generate' ? (
                <Button
                  type="button"
                  className="w-full"
                  onClick={() => {
                    const runToInspect = selectedRun;
                    setSelectedRun(null);
                    inspectExistingGenerateRun(runToInspect.run, runToInspect.params);
                  }}
                >
                  Review generated task
                </Button>
              ) : undefined
            }
            secondaryActions={
              selectedRun?.url ? (
                <Button asChild variant="outline" className="w-full">
                  <a href={selectedRun.url} target="_blank" rel="noopener noreferrer">
                    Open run in Databricks
                  </a>
                </Button>
              ) : undefined
            }
          >
            {selectedRun && (
              <div className="space-y-4">
                <dl className="space-y-2.5 text-sm">
                  <div className="flex items-baseline justify-between gap-4 border-b border-rule pb-2">
                    <dt className="text-xs text-muted-foreground">Started</dt>
                    <dd className="m-0 font-mono text-xs text-foreground">
                      {selectedRun.startedAt ? utc(new Date(selectedRun.startedAt).toISOString()) : 'Unknown'}
                    </dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-4 border-b border-rule pb-2">
                    <dt className="text-xs text-muted-foreground">Databricks state</dt>
                    <dd className="m-0 font-mono text-xs text-foreground">
                      {selectedRun.result ? `${selectedRun.state} (${selectedRun.result})` : selectedRun.state}
                    </dd>
                  </div>
                </dl>
                {Object.keys(selectedRun.params).length > 0 && (
                  <div className="space-y-2">
                    <div className="text-xs font-semibold text-foreground">Run parameters</div>
                    <dl className="rounded-lg border border-border bg-background/60 p-3 space-y-2 text-xs">
                      {Object.entries(selectedRun.params).map(([k, v]) => (
                        <div key={k} className="flex flex-col gap-0.5">
                          <dt className="text-muted-foreground">{k}</dt>
                          <dd className="m-0 font-mono text-foreground break-all">{v || '—'}</dd>
                        </div>
                      ))}
                    </dl>
                  </div>
                )}
              </div>
            )}
          </SidePanel>
        </TabsContent>
      </Tabs>
    </div>
  );
}
