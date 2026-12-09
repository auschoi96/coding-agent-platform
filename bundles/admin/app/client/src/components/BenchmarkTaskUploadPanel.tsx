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
import { ExternalLink, Failed, Loading, Nothing, Panel, RunningNote, StatusBadge } from '@/components/ui';
import { ProofLogSummary } from '@/components/ProofLogSummary';
import { formatDiffValue, safeRelativeChangeUrl } from '@/lib/assistant';
import { buildQuickConfirmPayload } from '@/lib/quick-edit-payloads';
import type { PendingDraftProposal } from '../../../shared/assistant-types';
import type {
  BenchmarkRunStatusResponse,
  BenchmarkSuiteSummary,
  BenchmarkSuitesResponse,
  CustomTaskEntry,
  ParsedGenerateSummary,
  StagedBenchmarkTaskSummary,
} from '../../../shared/benchmark-types';

const ACTIVE_PROOF_STATES = new Set(['QUEUED', 'PENDING', 'RUNNING', 'BLOCKED', 'TERMINATING', 'WAITING']);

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
  error: string | null;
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

export function BenchmarkTaskUploadPanel() {
  const [suitesRes, setSuitesRes] = useState<BenchmarkSuitesResponse | null>(null);
  const [suitesLoading, setSuitesLoading] = useState(true);
  const [suitesError, setSuitesError] = useState<string | null>(null);

  const [stagingBusy, setStagingBusy] = useState(false);
  const [stageError, setStageError] = useState<{ error: string; nextAction: string | null } | null>(null);
  const [staged, setStaged] = useState<StagedBenchmarkTaskSummary | null>(null);

  const [taskRepo, setTaskRepo] = useState('custom');
  const [taskSlug, setTaskSlug] = useState('');
  const [overwriteTask, setOverwriteTask] = useState(false);
  const [destinationMode, setDestinationMode] = useState<SuiteDestinationMode>('general');
  const [generalSuiteName, setGeneralSuiteName] = useState('own-work');
  const [targetedSuiteName, setTargetedSuiteName] = useState('');
  const [workType, setWorkType] = useState('general');
  const [margin, setMargin] = useState('0.10');
  const [coversSkills, setCoversSkills] = useState('');
  const [coversMcps, setCoversMcps] = useState('');
  const [coversHarnesses, setCoversHarnesses] = useState('');
  const [changeId, setChangeId] = useState('');
  const [note, setNote] = useState('');

  const [previewBusy, setPreviewBusy] = useState(false);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [draftError, setDraftError] = useState<{ error: string; nextAction: string | null } | null>(null);
  const [proposal, setProposal] = useState<PendingDraftProposal | null>(null);
  const [launched, setLaunched] = useState<QuickConfirmResponse | null>(null);
  const [uploadDialogOpen, setUploadDialogOpen] = useState(false);

  const [provePending, setProvePending] = useState<PendingProveRequest | null>(null);
  const [proveBusyKey, setProveBusyKey] = useState<string | null>(null);
  const [proveError, setProveError] = useState<string | null>(null);
  const [proveRun, setProveRun] = useState<ActiveProofRun | null>(null);

  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const zipInputRef = useRef<HTMLInputElement | null>(null);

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
      if (activeEnvSuiteName) {
        setGeneralSuiteName(activeEnvSuiteName);
      }
    } catch (e) {
      setSuitesError(e instanceof Error ? e.message : String(e));
    } finally {
      setSuitesLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSuites();
  }, [loadSuites]);

  useEffect(() => {
    if (!proveRun || !ACTIVE_PROOF_STATES.has(proveRun.state)) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const r = await fetch(`/api/cc/benchmarks/runs/${proveRun.runId}`);
          const raw = (await r.json().catch(() => null)) as BenchmarkRunStatusResponse | null;
          if (cancelled || !r.ok || !raw) return;
          const done = !ACTIVE_PROOF_STATES.has(raw.state);
          setProveRun((prev) =>
            prev && prev.runId === proveRun.runId
              ? {
                  ...prev,
                  state: raw.state,
                  result: raw.result,
                  url: raw.url ?? prev.url,
                  summary: raw.generateSummary ?? prev.summary,
                  error: raw.error ?? prev.error,
                }
              : prev
          );
          if (done) void loadSuites();
        } catch {
          // Keep last known status; user can Refresh suites manually.
        }
      })();
    }, 3000);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [proveRun, loadSuites]);

  const activeEnvSuiteName = useMemo(
    () => (suitesRes ? suiteNameFromEnvPath(suitesRes.activeEvalSuite) : null),
    [suitesRes]
  );

  const effectiveSuiteName = useMemo(() => {
    if (destinationMode === 'general') return generalSuiteName.trim();
    if (destinationMode === 'targeted') return targetedSuiteName.trim();
    return '';
  }, [destinationMode, generalSuiteName, targetedSuiteName]);

  const targetsActiveDefaultSuite = useMemo(() => {
    if (!suitesRes || !effectiveSuiteName) return false;
    return activeEnvSuiteName !== null && effectiveSuiteName === activeEnvSuiteName;
  }, [suitesRes, activeEnvSuiteName, effectiveSuiteName]);

  const hasSessionProof = Boolean(
    staged && proveRun && proveRun.stagingId === staged.stagingId && proveRun.summary?.proofPassed === true
  );

  const generalSuites = useMemo(() => (suitesRes?.suites ?? []).filter((s) => s.group === 'general'), [suitesRes]);
  const targetedSuites = useMemo(() => (suitesRes?.suites ?? []).filter((s) => s.group === 'targeted'), [suitesRes]);
  const shippedSuites = useMemo(() => (suitesRes?.suites ?? []).filter((s) => s.group === 'shipped'), [suitesRes]);
  const editableSuites = useMemo(() => (suitesRes?.suites ?? []).filter((s) => s.isEditable), [suitesRes]);

  const stagePayload = async (payload: Record<string, unknown>) => {
    setStagingBusy(true);
    setStageError(null);
    setDraftError(null);
    setProposal(null);
    setLaunched(null);
    try {
      const r = await fetch('/api/cc/benchmarks/stage-task', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CAP-Request': '1' },
        body: JSON.stringify(payload),
      });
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
      setStaged(s);
      setTaskRepo(s.suggestedRepo);
      setTaskSlug(s.suggestedSlug);
      setChangeId(defaultTaskChangeId('chg-task', s.suggestedSlug));
    } catch (e) {
      setStageError({ error: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setStagingBusy(false);
    }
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

  const requestQuickPreview = async (body: Record<string, unknown>) => {
    setPreviewBusy(true);
    setDraftError(null);
    setProposal(null);
    setLaunched(null);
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
    } catch (e) {
      setDraftError({ error: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setPreviewBusy(false);
    }
  };

  const handlePreviewUploadDraft = async () => {
    if (!staged) return;
    const splitCsv = (raw: string) =>
      raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    await requestQuickPreview({
      kind: 'draft_benchmark_task',
      changeId: changeId.trim() || defaultTaskChangeId('chg-task', taskSlug),
      stagingId: staged.stagingId,
      taskRepo: taskRepo.trim(),
      taskSlug: taskSlug.trim(),
      overwriteTask,
      ...(effectiveSuiteName
        ? {
            suiteName: effectiveSuiteName,
            workType: workType.trim() || 'general',
            ...(hasSessionProof ? { margin: Number(margin) || 0.1 } : {}),
          }
        : {}),
      coversSkills: splitCsv(coversSkills),
      coversMcpServers: splitCsv(coversMcps),
      coversHarnesses: splitCsv(coversHarnesses),
      note: note.trim(),
    });
  };

  const handleToggleTaskInSuite = async (task: CustomTaskEntry, suiteObj: BenchmarkSuiteSummary, enable: boolean) => {
    const nextTasks = enable
      ? [...suiteObj.tasks, task.taskRelPath]
      : suiteObj.tasks.filter((tp) => tp !== task.taskRelPath);
    await requestQuickPreview({
      kind: 'edit_eval_suite',
      changeId: defaultTaskChangeId(
        enable ? 'chg-enable-task' : 'chg-disable-task',
        `${suiteObj.suiteName}-${task.taskSlug}`
      ),
      payload: {
        suite_name: suiteObj.suiteName,
        suite: { tasks: nextTasks.map((p) => ({ path: p })) },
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
      setProveRun({
        runId: raw.run,
        proofId: raw.proofId,
        taskSlug: raw.taskSlug ?? ('taskSlug' in payload && payload.taskSlug ? payload.taskSlug : 'task'),
        ...('stagingId' in payload ? { stagingId: payload.stagingId } : {}),
        state: 'RUNNING',
        result: null,
        url: null,
        summary: null,
        error: null,
      });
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
      setLaunched(raw);
      setProposal(null);
      setUploadDialogOpen(false);
    } catch (e) {
      setDraftError({ error: e instanceof Error ? e.message : String(e), nextAction: null });
    } finally {
      setConfirmBusy(false);
    }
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold text-foreground">{proposal.summary}</div>
            <Badge variant="outline" className="font-mono text-[11px]">
              {proposal.changeId}
            </Badge>
          </div>
          {(proposal.diffLines?.length ?? 0) > 0 && (
            <div className="rounded border border-border/70 bg-background p-2.5 text-[11px] font-mono space-y-1">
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
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setProposal(null)}>
              <ArrowLeft className="size-3.5 mr-1" />
              Cancel
            </Button>
            <Button type="button" size="sm" disabled={confirmBusy} onClick={() => void handleConfirmProposal()}>
              <CheckCircle2 className="size-3.5 mr-1.5" />
              {confirmBusy ? 'Starting cap-draft-change…' : 'Confirm & draft change set'}
            </Button>
          </div>
        </div>
      )}

      {launched && (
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

  return (
    <div className="space-y-4" data-testid="benchmark-task-upload-section">
      {/* ---- Bring Your Own Benchmark upload dialog (opened via + Upload task) ---- */}
      <Dialog open={uploadDialogOpen} onOpenChange={setUploadDialogOpen}>
        <DialogContent className="sm:max-w-3xl max-h-[85vh] overflow-y-auto overflow-x-hidden">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <UploadCloud className="size-4 text-primary" />
              Upload benchmark task (Bring Your Own Benchmark)
            </DialogTitle>
            <DialogDescription>
              Import a hand-built Harbor task through a governed change set — into the active default general suite for
              holistic harness evaluation, or a separate opt-in targeted suite when testing a specific tool, skill, or
              MCP server.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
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
            </div>

            {stageError && (
              <div className="space-y-1">
                <Failed error={stageError.error} />
                {stageError.nextAction && <div className="text-xs text-muted-foreground">{stageError.nextAction}</div>}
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
                      <span>{staged.files.length} UTF-8 files</span>
                      <span>{(staged.totalBytes / 1024).toFixed(1)} KiB</span>
                      <span>
                        checksum <code className="font-mono">{staged.taskChecksum.slice(0, 12)}</code>
                      </span>
                      {staged.hasMetricsJson && <span>includes tests/metrics.json</span>}
                      {staged.usesFromSessionTemplate && <span>from-session template</span>}
                    </div>
                  </div>
                  <Badge variant="outline" className="text-xs">
                    Not proven yet (static scan only)
                  </Badge>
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

                {/* Suite destination choice: holistic general default vs separate opt-in targeted */}
                <fieldset className="space-y-2 rounded-md border border-border/80 bg-background p-3">
                  <legend className="px-1 text-xs font-semibold text-foreground">Suite placement</legend>
                  <div className="space-y-2 text-xs">
                    <label className="flex items-start gap-2 cursor-pointer">
                      <input
                        type="radio"
                        name="suite-destination"
                        checked={destinationMode === 'general'}
                        onChange={() => setDestinationMode('general')}
                        className="mt-0.5"
                      />
                      <span>
                        <strong>Active default / general suite</strong> — holistic benchmark applicable to the harness
                        as a whole.
                      </span>
                    </label>
                    {destinationMode === 'general' && (
                      <div className="pl-6 max-w-sm">
                        <input
                          type="text"
                          aria-label="General suite name"
                          value={generalSuiteName}
                          onChange={(e) => setGeneralSuiteName(e.target.value)}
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
                        onChange={() => setDestinationMode('targeted')}
                        className="mt-0.5"
                      />
                      <span>
                        <strong>Separate opt-in targeted suite</strong> — use ONLY when this benchmark specifically
                        tests a particular tool, skill, or MCP server (keeps it separate from holistic default evals and
                        easy to turn off).
                      </span>
                    </label>
                    {destinationMode === 'targeted' && (
                      <div className="pl-6 max-w-sm">
                        <input
                          type="text"
                          aria-label="Opt-in targeted suite name"
                          value={targetedSuiteName}
                          onChange={(e) => setTargetedSuiteName(e.target.value)}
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
                        onChange={() => setDestinationMode('standalone')}
                        className="mt-0.5"
                      />
                      <span>
                        <strong>Standalone task only</strong> — import task files without attaching to a suite yet.
                      </span>
                    </label>
                  </div>
                </fieldset>

                {targetsActiveDefaultSuite && (
                  <Alert className="border-warning/50 bg-warning/10 py-2" data-testid="active-suite-baseline-warning">
                    <AlertTriangle className="size-4 text-warning-foreground" />
                    <AlertTitle className="text-xs font-semibold">
                      Active default suite baseline notice ({suitesRes?.activeEvalSuite})
                    </AlertTitle>
                    <AlertDescription className="text-[11px] leading-relaxed">
                      {overwriteTask ? (
                        <>
                          Replacing this task changes its checksum: prior rolling baselines stop matching it (listed as{' '}
                          <code>checksum changed</code> and excluded from the delta; fewer than 2 shared tasks reads{' '}
                          <code>Incomplete</code>), and older named <code>--baseline-run-ids</code> will no longer match{' '}
                          <code>suite_digest</code>.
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
                      Work type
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
                      disabled={destinationMode === 'standalone' || !hasSessionProof}
                      aria-describedby={!hasSessionProof ? 'byob-margin-unproven-hint' : undefined}
                      className="w-full rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs h-8 disabled:opacity-60 disabled:cursor-not-allowed"
                    />
                    {!hasSessionProof && (
                      <p
                        id="byob-margin-unproven-hint"
                        data-testid="byob-margin-unproven-hint"
                        className="text-[11px] text-muted-foreground leading-snug"
                      >
                        Unproven tasks join a suite as non-gating diagnostics; prove the task to set a gating margin.
                      </p>
                    )}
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
                    disabled={proveBusyKey !== null || previewBusy}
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
                    disabled={
                      previewBusy ||
                      !taskRepo.trim() ||
                      !taskSlug.trim() ||
                      (destinationMode === 'targeted' && !targetedSuiteName.trim())
                    }
                    onClick={() => void handlePreviewUploadDraft()}
                  >
                    {previewBusy ? 'Preparing preview…' : 'Preview governed change set'}
                  </Button>
                </div>
              </div>
            )}

            {uploadDialogOpen && proveError && <Failed title="Prove refused" error={proveError} />}
            {uploadDialogOpen && proveRun && (
              <div
                data-testid="prove-uploaded-dialog-status"
                className="rounded-lg border border-border bg-muted/25 px-3.5 py-2.5 text-xs space-y-1"
              >
                <div className="font-medium text-foreground">
                  Started proof run <code className="font-mono">{proveRun.runId}</code> ({proveRun.proofId}) via{' '}
                  <code>cap-benchmark-generate</code> (<code>mode=prove_uploaded</code>)
                </div>
                {proveRun.url && <ExternalLink href={proveRun.url}>Open Databricks Job run</ExternalLink>}
                {proveRun.summary && (
                  <ProofLogSummary summary={proveRun.summary} jobRunUrl={proveRun.url} showJobLink={false} />
                )}
              </div>
            )}
            {uploadDialogOpen && renderProposalStatus()}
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

      {/* ---- Card 2: Suites & Custom Tasks (toggle targeted suites on/off, honest proof badge, remove, + Upload task) ---- */}
      <Panel
        title="Suites & custom tasks"
        description="Review active default suites, opt-in targeted suites, and installed custom tasks. Toggle custom tasks in or out of editable suites, or upload/remove a custom task via a governed change set."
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
            <Button type="button" size="sm" variant="outline" onClick={() => void loadSuites()}>
              <RefreshCw className="size-3.5 mr-1.5" />
              Refresh
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          {!uploadDialogOpen && renderProposalStatus()}
          {proveError && <Failed title="Prove refused" error={proveError} />}
          {proveRun && (
            <div
              data-testid="prove-uploaded-status"
              className="rounded-lg border border-border bg-muted/25 px-3.5 py-2.5 text-xs space-y-1"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-medium text-foreground">
                  Uploaded task proof: <code className="font-mono">{proveRun.taskSlug}</code>{' '}
                  <span className="font-mono text-muted-foreground">({proveRun.proofId})</span>
                </div>
                <StatusBadge
                  tone={
                    proveRun.summary?.proofPassed
                      ? 'good'
                      : proveRun.error || (proveRun.result && proveRun.result !== 'SUCCESS')
                        ? 'bad'
                        : ACTIVE_PROOF_STATES.has(proveRun.state)
                          ? 'info'
                          : 'neutral'
                  }
                  busy={!proveRun.error && ACTIVE_PROOF_STATES.has(proveRun.state)}
                >
                  {proveRun.summary?.proofPassed
                    ? 'Proof passed'
                    : proveRun.result
                      ? `${proveRun.state} (${proveRun.result})`
                      : proveRun.state}
                </StatusBadge>
              </div>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                <span>
                  Job <code>cap-benchmark-generate</code> (<code>mode=prove_uploaded</code>), run{' '}
                  <code className="font-mono text-foreground">{proveRun.runId}</code>
                </span>
                {proveRun.url && <ExternalLink href={proveRun.url}>Open Databricks Job run</ExternalLink>}
              </div>
              {!proveRun.error && ACTIVE_PROOF_STATES.has(proveRun.state) && (
                <RunningNote heading="Proving uploaded task..." data-testid="proof-run-running-note">
                  This proof job is running in the background. You can leave this page; the status updates here while
                  open.
                </RunningNote>
              )}
              {proveRun.summary && (
                <ProofLogSummary summary={proveRun.summary} jobRunUrl={proveRun.url} showJobLink={false} />
              )}
              {proveRun.error && <div className="text-destructive">{proveRun.error}</div>}
            </div>
          )}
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

              {/* Suite groups summary */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                <div className="rounded-md border border-border p-3 space-y-1.5">
                  <div className="font-semibold text-foreground">Active default &amp; general suites</div>
                  {generalSuites.length === 0 ? (
                    <div className="text-muted-foreground">None</div>
                  ) : (
                    generalSuites.map((s) => (
                      <div key={s.suitePath} className="flex items-center justify-between gap-2">
                        <code className="break-all">{s.suitePath}</code>
                        <Badge variant="default" className="text-[10px]">
                          active
                        </Badge>
                      </div>
                    ))
                  )}
                </div>

                <div className="rounded-md border border-border p-3 space-y-1.5">
                  <div className="font-semibold text-foreground">Opt-in targeted suites</div>
                  {targetedSuites.length === 0 ? (
                    <div className="text-muted-foreground">No opt-in targeted suites yet.</div>
                  ) : (
                    targetedSuites.map((s) => (
                      <div key={s.suitePath} className="flex items-center justify-between gap-2">
                        <code className="break-all">{s.suitePath}</code>
                        <Badge variant="secondary" className="text-[10px]">
                          {s.tasks.length} {s.tasks.length === 1 ? 'task' : 'tasks'}
                        </Badge>
                      </div>
                    ))
                  )}
                </div>

                <div className="rounded-md border border-border p-3 space-y-1.5">
                  <div className="font-semibold text-foreground">Shipped release suites</div>
                  {shippedSuites.map((s) => (
                    <div key={s.suitePath} className="flex items-center justify-between gap-2">
                      <code className="break-all">{s.suitePath}</code>
                      <Badge variant="outline" className="text-[10px]">
                        release
                      </Badge>
                    </div>
                  ))}
                </div>
              </div>

              {/* Installed custom tasks table */}
              {suitesRes.customTasks.length === 0 ? (
                <Nothing title="No custom benchmark tasks are installed yet." />
              ) : (
                <div className="w-full overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Task</TableHead>
                        <TableHead>Checksum</TableHead>
                        <TableHead>Proof status</TableHead>
                        <TableHead>Suites (toggle on/off)</TableHead>
                        <TableHead className="text-right">Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {suitesRes.customTasks.map((task) => (
                        <TableRow key={task.taskRelPath}>
                          <TableCell className="text-xs whitespace-normal break-words [overflow-wrap:anywhere] min-w-0 max-w-[220px]">
                            <div className="font-mono font-medium text-foreground">
                              {task.taskName ?? task.taskRelPath}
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
                                })
                              )}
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
                                  disabled={proveBusyKey !== null || previewBusy}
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
                                onClick={() => void handleRemoveTask(task)}
                              >
                                <Trash2 className="size-3.5 mr-1" />
                                Remove task
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )}
            </div>
          )}
        </div>
      </Panel>
    </div>
  );
}
