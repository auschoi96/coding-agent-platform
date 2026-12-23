import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { legacyStudioTaskRepo, studioTaskRepo } from '../../../../shared/studio-task-repo';
import { Button } from '@databricks/appkit-ui/react';
import { DraftRunWatch } from '@/components/DraftRunWatch';
import { escapeInvisibleChars, safeRelativeChangeUrl } from '@/lib/assistant';
import { AUTH_FAILURE_EVENT, useKit } from '@/lib/kit';
import {
  backgroundPollMs,
  CorrectionInputError,
  proveBatch,
  saveCaseCorrection,
  studioApi,
  taskReceipts,
  suiteChangeId,
  withStudioReadDeadline,
} from '@/lib/studio-operations';
import { useStudioPoll } from '@/lib/studio-visibility';
import { inspectFixture } from '@/lib/studio-fixtures';
import { studioText } from '@/lib/studio-language';
import { buildQuickConfirmPayload } from '@/lib/quick-edit-payloads';
import { ACTIVE_PROOF_STATES } from '@/lib/staged-tasks';
import { StudyApiError, type StudyDetailResponse } from '@/lib/studies';
import type { ContextView } from '@/lib/types';
import type { PendingDraftProposal, StudyTaskFilesProposal } from '../../../../shared/assistant-types';
import {
  BENCHMARK_SAFE_ID_RE,
  type BenchmarkRunStatusResponse,
  type BenchmarkSuitesResponse,
  type StagedBenchmarkTaskSummary,
  type UploadedProofRunsResponse,
} from '../../../../shared/benchmark-types';
import { studyTaskDraftMetrics, type StudySpecRevision } from '../../../../shared/study-types';
import type { DraftRunStatusResponse } from '../../../../shared/draft-types';
import { failedProofResult, sameStudioProof } from '../../../../shared/studio-operations';
import type {
  StudioExperienceResponse,
  StudioOperation,
  StudioProofReference,
  StudioTaskReference,
} from '../../../../shared/studio-operations';
import { planPreparedSuite, StudioTaskAdoption } from './StudioTaskAdoption';
import { CaseCorrection } from './CaseCorrection';

export type PreparedTask = StudioTaskReference;
export type RecoveredProof = StudioProofReference;

export interface PrepareTaskSuiteProps {
  study: StudySpecRevision;
  drafts: readonly StudyTaskFilesProposal[];
  prepared?: readonly PreparedTask[];
  recovered?: readonly RecoveredProof[];
  corrected?: readonly string[];
  onCorrected?: (op?: StudioOperation) => void;
  disabled: boolean;
  onApplied: () => void;
  onWorkingChange?: (busy: boolean) => void;
}
type Props = PrepareTaskSuiteProps;

type Proof = { run: number; proofId: string; taskSlug: string };
type Launch = { runId: number; changeId: string; url: string | null };
type Progress = {
  staged?: Pick<StagedBenchmarkTaskSummary, 'stagingId' | 'taskChecksum'>;
  submitted?: boolean;
  proof?: Proof;
  passed?: boolean;
  failed?: string;
  unresolved?: string;
};

const sha = /^[0-9a-f]{64}$/;
const validRun = (run: number) => Number.isSafeInteger(run) && run > 0;
const api = '/api/cc/benchmarks/';
const changed = 'The saved plan or your access changed. Reload the study and review the current tasks.';
const conflict = 'The installed suite or task names conflict with this plan. Check the task editor before continuing.';

function planKey(s: StudySpecRevision) {
  return JSON.stringify([
    s.study_id,
    s.revision_num,
    s.status,
    s.value_card_digest,
    s.claims_matrix,
    s.metrics,
    s.environment?.mode,
  ]);
}

function checkSuite(
  data: BenchmarkSuitesResponse,
  study: StudySpecRevision,
  drafts: Props['drafts'],
  suite: string,
  repo: string
) {
  const matrix = study.claims_matrix!;
  const rows = matrix.rows;
  if (
    data.problem ||
    data.proofQueryError ||
    !data.activeEvalSuite ||
    !sha.test(data.installInputsDigest ?? '') ||
    !Array.isArray(data.suites) ||
    !Array.isArray(data.customTasks)
  )
    throw new Error('Could not verify the installed tasks and default suite. Check again before staging.');
  const matches = data.suites.filter((s) => s.suitePath === matrix.suite_name || s.suiteName === suite);
  const existing = matches[0];
  if (
    data.activeEvalSuite === matrix.suite_name ||
    data.activeEvalSuite.endsWith('/' + suite + '.yaml') ||
    matches.length > 1 ||
    (existing &&
      (existing.suitePath !== matrix.suite_name ||
        existing.suiteName !== suite ||
        existing.group !== 'targeted' ||
        existing.isActiveDefault !== false ||
        !existing.isEditable ||
        existing.unprovenTasks.length))
  )
    throw new Error(conflict);
  const installed = new Set<string>();
  for (const path of existing ? existing.tasks : []) {
    const task = data.customTasks.find((t) => t.taskRelPath === path);
    if (
      !task ||
      installed.has(task.taskSlug) ||
      !rows.some((r) => r.task_slug === task.taskSlug) ||
      task.proofStatus !== 'proven' ||
      !task.oraclePassed ||
      !task.nopFailed ||
      !task.taskChecksum
    )
      throw new Error(conflict);
    installed.add(task.taskSlug);
  }
  const missing = rows.filter(
    (r) =>
      !installed.has(r.task_slug) &&
      r.origin === 'uploaded' &&
      !r.proof_status &&
      studyTaskDraftMetrics(r, study.metrics)
  );
  // Other suites may already contain the same slug, including legacy study/<slug>.
  const names = new Set(drafts.map((d) => repo + '/' + d.taskSlug));
  if (
    missing.length !== drafts.length ||
    missing.some((r) => !drafts.some((d) => d.taskSlug === r.task_slug)) ||
    data.customTasks.some(
      (t) =>
        names.has(t.taskRepo + '/' + t.taskSlug) ||
        names.has(t.taskName ?? '') ||
        drafts.some((d) => t.taskRelPath === 'tasks/' + repo + '/' + d.taskSlug)
    )
  )
    throw new Error(conflict);
}

function request<T>(signal: AbortSignal, path: string, body?: unknown, action?: string): Promise<T> {
  if (body) return send<T>(signal, path, body, action);
  return withStudioReadDeadline(signal, (readSignal) => send<T>(readSignal, path));
}

async function send<T>(signal: AbortSignal, path: string, body?: unknown, action?: string): Promise<T> {
  signal.throwIfAborted();
  const response = await fetch(path, {
    signal,
    cache: 'no-store',
    ...(body
      ? {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(action ? { 'X-CC-Action': action } : { 'X-CAP-Request': '1' }),
          },
          body: JSON.stringify(body),
        }
      : { headers: { 'X-CAP-Request': '1', 'X-Requested-With': 'fetch' } }),
  });
  signal.throwIfAborted();
  if (response.status === 401 || response.status === 403) throw new StudyApiError(response.status, changed);
  const raw = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  signal.throwIfAborted();
  if (!response.ok || !raw)
    throw new Error(
      typeof raw?.error === 'string' ? raw.error : 'Could not verify the response. Check the run before continuing.'
    );
  return raw;
}

function encodeFiles(draft: StudyTaskFilesProposal) {
  return draft.files.map(({ path, content }) => {
    const bytes = new TextEncoder().encode(content);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return { path, contentBase64: btoa(binary) };
  });
}

async function sha256(content: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function verifyFiles(draft: StudyTaskFilesProposal, staged: StagedBenchmarkTaskSummary, repo: string) {
  const manifest = new Map(staged.files.map((f) => [f.relPath, f.sha256]));
  if (
    !/^stg-[0-9a-f]{24}$/.test(staged.stagingId) ||
    staged.suggestedRepo !== repo ||
    staged.taskName !== repo + '/' + draft.taskSlug ||
    staged.suggestedSlug !== draft.taskSlug ||
    !sha.test(staged.taskChecksum) ||
    manifest.size !== draft.files.length ||
    staged.files.length !== manifest.size
  )
    throw new Error('The staged task does not match the reviewed draft.');
  for (const { path, content } of draft.files) {
    if ((await sha256(content)) !== manifest.get(path))
      throw new Error('Staged file differs from the reviewed draft at ' + path);
  }
}

class FailedProof extends Error {}

type Poll = ReturnType<typeof useStudioPoll>;
const runPollMs = 3500;
const runWatchMs = 2 * 60 * 60_000;
const maxRunReads = Math.ceil(runWatchMs / runPollMs);

async function draftReady(signal: AbortSignal, launch: Launch) {
  const status = await request<DraftRunStatusResponse>(signal, '/api/cc/draft/runs/' + launch.runId);
  if (status.run !== launch.runId || status.refusedReason) throw new Error('I couldn’t confirm the draft.');
  if (ACTIVE_PROOF_STATES.has(status.state)) return false;
  if (
    status.state !== 'TERMINATED' ||
    status.result !== 'SUCCESS' ||
    status.changeId !== launch.changeId ||
    safeRelativeChangeUrl(status.changeUrl) !== '/change-sets/' + launch.changeId
  )
    throw new Error('The draft run did not match this installation.');
  return true;
}

async function watchProof(signal: AbortSignal, poll: Poll, proof: Proof, stagingId: string, taskChecksum?: string) {
  const scope = taskChecksum
    ? '?' +
      new URLSearchParams({ stagingId, taskChecksum, taskSlug: proof.taskSlug, proofId: proof.proofId }).toString()
    : '';
  const deadline = Date.now() + runWatchMs;
  for (let reads = 0; ; reads++) {
    if (reads >= maxRunReads || Date.now() >= deadline)
      throw new Error('Automatic checks paused. Check this proof run again.');
    await poll(signal, reads ? runPollMs : 0);
    const status = await request<
      BenchmarkRunStatusResponse & { studioVerified?: boolean; studioCorrectable?: boolean }
    >(signal, api + 'runs/' + proof.run + scope);
    if (status.run !== proof.run || status.job !== 'generate') throw new Error('The proof run identity changed.');
    if (!ACTIVE_PROOF_STATES.has(status.state)) {
      const summary = status.generateSummary;
      if (scope) {
        if (status.proofIssue === 'passed_summary_only')
          throw new Error(
            'The checks reported a pass, but reporting did not finish cleanly. Reconcile this run before continuing.'
          );
        if (status.proofIssue || summary?.genId !== proof.proofId || summary.taskSlug !== proof.taskSlug)
          throw new Error('I couldn’t match the result to this case. Check the existing run again.');
        if (
          (status.state === 'TERMINATED' || status.state === 'INTERNAL_ERROR') &&
          status.studioCorrectable === true &&
          failedProofResult(status.result) &&
          summary.proofPassed === false &&
          ['failed_proof', 'failed_lint'].includes(summary.status)
        ) {
          const points = summary.proofPoints;
          if (summary.proofErrors?.includes('studio_lookup_metric'))
            throw new FailedProof(
              'The lookup check must accept the reference and reject the competing interpretation. Review the rule, sample records and weak answer.'
            );
          if (summary.proofErrors?.some((reason) => reason.includes('studio_incomplete')))
            throw new FailedProof(
              'The grader couldn’t complete all required checks. Review the sample data and example answers.'
            );
          const reasons = [
            summary.status === 'failed_lint' && 'The files failed validation.',
            points?.good?.status === 'fail' && 'The reference answer failed its check.',
            points?.weak?.status === 'fail' && 'The weak answer failed its check.',
            points?.nop?.status === 'fail' && 'The empty answer failed its check.',
            points?.integrity === 'fail' && 'An integrity check failed.',
          ].filter(Boolean);
          throw new FailedProof(reasons.join(' ') || 'The test failed verification.');
        }
      }
      if (
        status.state !== 'TERMINATED' ||
        status.result !== 'SUCCESS' ||
        status.error ||
        summary?.status !== 'passed' ||
        summary.proofPassed !== true ||
        summary.genId !== proof.proofId ||
        summary.taskSlug !== proof.taskSlug ||
        summary.proofErrors?.length ||
        status.proofIssue ||
        (scope && status.studioVerified !== true)
      )
        throw new Error(
          scope
            ? 'I couldn’t confirm a clean result. Check this run again before continuing.'
            : 'Proof did not show a clean pass. Check run ' + proof.run + ' and the task files in the editor.'
        );
      if (scope) return;
      break;
    }
  }
  // The run log lacks a staging ID. Cross-check the caller-scoped Job parameters too.
  const list = await request<UploadedProofRunsResponse>(signal, api + 'proof-runs');
  const matches = list.runs.filter((r) => r.run === proof.run || r.proofId === proof.proofId);
  const receipt = matches[0];
  if (
    list.problem ||
    matches.length !== 1 ||
    receipt.stagingId !== stagingId ||
    receipt.run !== proof.run ||
    receipt.taskSlug !== proof.taskSlug ||
    receipt.proofId !== proof.proofId ||
    receipt.state !== 'TERMINATED' ||
    receipt.result !== 'SUCCESS' ||
    receipt.proofPassed !== true
  )
    throw new Error('Could not match the passing proof to these staged files. Check the existing run again.');
}

function checkProofs(tasks: readonly PreparedTask[], proofs: readonly RecoveredProof[]) {
  const runs = new Set<number>();
  const ids = new Set<string>();
  const bySlug = new Map<string, RecoveredProof>();
  for (const proof of proofs) {
    const task = tasks.find((t) => t.taskSlug === proof.taskSlug);
    if (
      !task ||
      task.stagingId !== proof.stagingId ||
      task.taskChecksum !== proof.taskChecksum ||
      !validRun(proof.run) ||
      !/^proof-[a-f0-9]{20}-[a-f0-9]{32}$/.test(proof.proofId) ||
      runs.has(proof.run) ||
      ids.has(proof.proofId) ||
      bySlug.has(proof.taskSlug)
    )
      throw new Error('The saved verification records do not match these tests. Review the saved activity.');
    runs.add(proof.run);
    ids.add(proof.proofId);
    bySlug.set(proof.taskSlug, proof);
  }
  return bySlug;
}

/** A read-only observer shared by page restoration and explicit verification.
 * Only the scoped Job reader establishes a verdict. One failing case must not
 * hide subsequent outcomes or block later results from appearing. */
async function observeProofs(
  signal: AbortSignal,
  poll: Poll,
  tasks: readonly PreparedTask[],
  receipts: readonly RecoveredProof[],
  next: Map<string, Progress>,
  update: (items: Map<string, Progress>) => void
) {
  const proofs = checkProofs(tasks, receipts);
  for (const [name, proof] of proofs) {
    if (!next.has(name)) next.set(name, { staged: proof, proof, submitted: true });
  }
  update(new Map(next));
  const pending = tasks.filter(
    (t) => proofs.has(t.taskSlug) && !next.get(t.taskSlug)?.passed && !next.get(t.taskSlug)?.failed
  );
  let cursor = 0;
  async function worker() {
    while (cursor < pending.length) {
      signal.throwIfAborted();
      const task = pending[cursor++];
      const item = next.get(task.taskSlug)!;
      try {
        await watchProof(signal, poll, proofs.get(task.taskSlug)!, task.stagingId, task.taskChecksum);
        signal.throwIfAborted();
        next.set(task.taskSlug, { ...item, passed: true, unresolved: undefined });
      } catch (error) {
        if (signal.aborted || error instanceof StudyApiError) throw error;
        next.set(
          task.taskSlug,
          error instanceof FailedProof
            ? { ...item, failed: error.message, unresolved: undefined }
            : { ...item, unresolved: error instanceof Error ? error.message : 'Verification is unresolved.' }
        );
      }
      update(new Map(next));
    }
  }
  await Promise.all(Array.from({ length: Math.min(3, pending.length) }, worker));
  return proofs;
}

function checkPreview(
  p: PendingDraftProposal,
  changeId: string,
  suitePath: string,
  repo: string,
  slugs: string[],
  digest: string | null
) {
  const expected = new Set(slugs.map((slug) => 'tasks/' + repo + '/' + slug));
  const additions = new Set(expected);
  const invalid = 'The proposed change does not match the reviewed tasks and suite. No draft was submitted.';
  if (
    !p.proposalToken ||
    p.action !== 'draft_benchmark_task' ||
    p.changeId !== changeId ||
    p.params?.suiteName !== suitePath.split('/').pop()?.slice(0, -5) ||
    p.params.batchTaskCount !== slugs.length ||
    p.params.mode !== 'import_task' ||
    p.touchesAccess !== false ||
    p.requiresRiskAcknowledgement ||
    p.requiresFallbackCompatibilityAck ||
    p.installedDigest !== digest ||
    !Array.isArray(p.diffLines)
  )
    throw new Error(invalid);
  for (const line of p.diffLines) {
    if (line.accessImpact || line.oldValue !== null) throw new Error(invalid);
    if (
      line.op === 'add' &&
      line.file === 'evals/harbor/tasks/' + String(line.newValue) &&
      line.file.startsWith('evals/harbor/') &&
      expected.delete(line.file.slice('evals/harbor/'.length))
    )
      continue;
    if (
      line.op === 'add_unique' &&
      line.file === 'evals/harbor/' + suitePath &&
      line.path === 'tasks' &&
      typeof line.newValue === 'string' &&
      additions.delete(line.newValue)
    )
      continue;
    throw new Error(invalid);
  }
  if (expected.size || additions.size) throw new Error(invalid);
}

function fileLabel(path: string) {
  if (path.startsWith('environment/base/')) return 'Fixture';
  if (path === 'solution/solve.sh') return 'Reference solution';
  if (path === 'solution/weak.sh') return 'Weak solution';
  if (path === 'tests/hidden/checks/test_task.py') return 'Independent checks';
  if (path === 'tests/metrics.json') return 'Metric definitions';
  return '';
}

export function TaskFilePreview({
  path,
  content,
  label = fileLabel(path),
}: {
  path: string;
  content: string;
  label?: string;
}) {
  return (
    <details className="mt-2">
      <summary className="cursor-pointer break-all">
        {label && <span>{label} </span>}
        {escapeInvisibleChars(path)}
      </summary>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all bg-muted p-2 text-xs">
        {content.split('\n').map(escapeInvisibleChars).join('\n')}
      </pre>
    </details>
  );
}

export function PrepareTaskSuite(props: Props) {
  const { study, drafts } = props;
  const kit = useKit();
  // The parent may rebuild the array on every progress update. Reset only when its contents change.
  const snapshot = JSON.stringify([
    kit.user,
    kit.target,
    kit.catalog,
    kit.workspaceId,
    planKey(study),
    drafts,
    props.prepared,
    props.recovered,
    props.corrected,
  ]);
  const [scope, setScope] = useState({ snapshot, epoch: 0 });
  if (snapshot !== scope.snapshot) setScope({ snapshot, epoch: scope.epoch + 1 });
  if (!kit.user || !drafts.length) return null;
  return <Suite key={scope.epoch} {...props} kit={kit} />;
}

function Suite({
  study,
  drafts,
  disabled,
  onApplied,
  onWorkingChange,
  kit,
  prepared,
  recovered,
  corrected,
  onCorrected,
}: Props & { kit: ContextView }) {
  const [progress, setProgress] = useState<Map<string, Progress>>(new Map());
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [blocked, setBlocked] = useState(false);
  const [expired, setExpired] = useState(false);
  const [preview, setPreview] = useState<PendingDraftProposal>();
  const previewHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (!preview) return;
    previewHeading.current?.focus?.({ preventScroll: true });
    previewHeading.current?.scrollIntoView?.({ block: 'nearest' });
  }, [preview]);
  const [launch, setLaunch] = useState<Launch>();
  const [draftCheck, setDraftCheck] = useState<'running' | 'ready'>();
  const [drafted, setDrafted] = useState(false);
  const [preparedPlan, setPreparedPlan] = useState<Awaited<ReturnType<typeof planPreparedSuite>>>();
  const [checking, setChecking] = useState(false);
  const acceptedProof = useRef<StudioOperation | null>(null);
  const [editing, setEditing] = useState('');
  const [saveIssue, setSaveIssue] = useState('');
  const recoveryMessage = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!saveIssue && !error) return;
    recoveryMessage.current?.focus?.({ preventScroll: true });
    recoveryMessage.current?.scrollIntoView?.({ block: 'center' });
  }, [saveIssue, error]);
  const current = useRef<AbortController | null>(null);
  const passivePoll = useStudioPoll();
  const notify = useRef(onWorkingChange);
  useLayoutEffect(() => {
    notify.current = onWorkingChange;
  });
  useLayoutEffect(() => {
    function stop() {
      current.current?.abort();
      if (current.current) notify.current?.(false);
      current.current = null;
    }
    function invalidate() {
      stop();
      setExpired(true);
    }
    window.addEventListener(AUTH_FAILURE_EVENT, invalidate);
    return () => {
      window.removeEventListener(AUTH_FAILURE_EVENT, invalidate);
      stop();
    };
  }, []);

  const path = study.claims_matrix?.suite_name ?? '';
  const suite = /^envs\/([^/]+)\/suites\/([^/]+)\.yaml$/.exec(path);
  const suiteName = suite?.[2] ?? '';
  const rows = study.claims_matrix?.rows ?? [];
  const slugs = drafts.map((d) => d.taskSlug);
  const savedProofs = recovered?.filter((p) => slugs.includes(p.taskSlug)) ?? [];
  const remaining = prepared?.filter(
    (t) => !progress.get(t.taskSlug)?.proof && !savedProofs.some((p) => p.taskSlug === t.taskSlug)
  );
  const failed = slugs.filter((s) => progress.get(s)?.failed);
  const passed = slugs.filter((s) => progress.get(s)?.passed).length;
  const invalid =
    (recovered !== undefined && !prepared) ||
    suite?.[1] !== kit.target ||
    !BENCHMARK_SAFE_ID_RE.test(study.study_id) ||
    !BENCHMARK_SAFE_ID_RE.test(suiteName) ||
    study.status !== 'card_locked' ||
    !study.value_card_digest ||
    study.environment?.mode !== 'default_ubuntu' ||
    drafts.length > 25 ||
    new Set(slugs).size !== drafts.length ||
    new Set(rows.map((r) => r.task_slug)).size !== rows.length ||
    drafts.some((d) => {
      const row = rows.find((r) => r.task_slug === d.taskSlug);
      return (
        !row ||
        row.origin !== 'uploaded' ||
        row.proof_status ||
        !row.work_type.trim() ||
        !studyTaskDraftMetrics(row, study.metrics) ||
        d.studyId !== study.study_id ||
        d.expectedRevision !== study.revision_num ||
        !BENCHMARK_SAFE_ID_RE.test(d.taskSlug) ||
        !d.files.length ||
        new Set(d.files.map((f) => f.path)).size !== d.files.length
      );
    });
  // Suite is keyed by owner, workspace, study, files and receipts. A remount
  // can only recover those exact Jobs. No preview, proof or plan POST here.
  const initial = useRef({ prepared, savedProofs });
  const [restoring, setRestoring] = useState(!!prepared && savedProofs.length > 0);
  useEffect(() => {
    const { prepared, savedProofs } = initial.current;
    if (invalid || expired || !prepared || !savedProofs.length) return;
    const controller = new AbortController();
    current.current = controller;
    void observeProofs(controller.signal, passivePoll, prepared, savedProofs, new Map(), setProgress)
      .catch((error: unknown) => {
        if (!controller.signal.aborted && error instanceof StudyApiError) {
          window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
          return;
        }
        if (!controller.signal.aborted)
          setError(error instanceof Error ? error.message : 'Check the saved runs again.');
      })
      .finally(() => {
        if (current.current === controller) {
          current.current = null;
          setRestoring(false);
        }
      });
    return () => controller.abort();
  }, [expired, invalid, passivePoll]);
  if (expired) return <p role="alert">{changed}</p>;
  if (invalid)
    return (
      <p role="alert">Review the saved task plan and targeted suite in the editor before preparing these files.</p>
    );

  async function saveCorrection(edits: StudyTaskFilesProposal['files']) {
    const item = progress.get(editing);
    if (disabled || current.current || !onCorrected || !item?.failed || !item.staged || !item.proof) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy('Saving the corrected copy…');
    setSaveIssue('');
    try {
      const proof = { ...item.staged, ...item.proof };
      const op = await saveCaseCorrection(study, proof, edits, controller.signal);
      if (!controller.signal.aborted) onCorrected(op);
    } catch (error) {
      if (!controller.signal.aborted)
        setSaveIssue(
          error instanceof CorrectionInputError
            ? error.message
            : 'I couldn’t confirm whether the corrected copy was saved. Check the saved files before trying again.'
        );
    } finally {
      if (current.current === controller) {
        current.current = null;
        setBusy('');
      }
    }
  }

  // This path has no proposal or plan continuation. A late response can only
  // verify the existing run and point to its change set.
  async function checkDraft() {
    if (!launch || current.current || disabled || !blocked) return;
    const controller = new AbortController();
    current.current = controller;
    setBusy('Checking the existing draft…');
    setError('');
    setDraftCheck(undefined);
    try {
      const ready = await draftReady(controller.signal, launch);
      if (!controller.signal.aborted) setDraftCheck(ready ? 'ready' : 'running');
    } catch (error) {
      if (controller.signal.aborted) return;
      if (error instanceof StudyApiError) window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
      else setError('I couldn’t verify this draft run. Check the existing change set before continuing.');
    } finally {
      if (current.current === controller) {
        current.current = null;
        setBusy('');
      }
    }
  }

  async function run(confirm?: PendingDraftProposal) {
    if (disabled || restoring || current.current || blocked || launch || editing) return;
    const controller = new AbortController();
    current.current = controller;
    const { signal } = controller;
    const poll: Poll = (signal, delay) => passivePoll(signal, delay, backgroundPollMs);
    const next = new Map(progress);
    let uncertain = '';
    let requestingProof = false;
    let slug = '';
    const save = (item: Progress) => {
      next.set(slug, item);
      setProgress(new Map(next));
    };
    async function recheck() {
      const [context, detail] = await Promise.all([
        request<ContextView>(signal, '/api/cc/context'),
        request<StudyDetailResponse>(signal, studioApi(study)),
      ]);
      signal.throwIfAborted();
      if (
        context.user !== kit.user ||
        context.target !== kit.target ||
        context.catalog !== kit.catalog ||
        context.workspaceId !== kit.workspaceId ||
        detail.canEdit !== true
      )
        throw new StudyApiError(403, changed);
      if (planKey(detail.study) !== planKey(study)) throw new Error(changed);
    }
    async function installed(repo: string) {
      const data = await request<BenchmarkSuitesResponse>(signal, api + 'suites');
      checkSuite(data, study, drafts, suiteName, repo);
      return data.installInputsDigest;
    }
    setError('');
    setBusy('Checking the saved study…');
    notify.current?.(true);
    try {
      await recheck();
      // Independently derive the server compiler's repo from the saved ID, never from a folder name.
      const studyHash = await sha256(study.study_id);
      const oldRepo = legacyStudioTaskRepo(studyHash);
      const legacy =
        drafts.length > 0 &&
        drafts.every((draft) =>
          draft.files
            .find((file) => file.path === 'task.toml')
            ?.content.split(/\r?\n/)
            .includes('name = "' + oldRepo + '/' + draft.taskSlug + '"')
        );
      const repo = legacy ? oldRepo : studioTaskRepo(study.study_id, studyHash);
      if (!confirm) {
        await installed(repo);
        if (prepared && remaining) {
          if (
            prepared.length !== slugs.length ||
            new Set(prepared.map((t) => t.stagingId)).size !== slugs.length ||
            prepared.some((t) => !/^stg-[0-9a-f]{24}$/.test(t.stagingId) || !sha.test(t.taskChecksum)) ||
            slugs.some((s) => !prepared.some((t) => t.taskSlug === s))
          )
            throw new Error(changed);
          const known = checkProofs(prepared, savedProofs);
          for (const item of next.values()) {
            if (item.proof && item.staged) known.set(item.proof.taskSlug, { ...item.staged, ...item.proof });
          }
          let receipts = [...known.values()];
          if (remaining.length || (checking && acceptedProof.current)) {
            // Remember dispatch separately from the verdict. Empty or older
            // journal reads must never turn an accepted request into a new POST.
            const remember = (op: StudioOperation) => {
              const prior = acceptedProof.current;
              if (!prior) acceptedProof.current = op;
              if (
                !validRun(op.version) ||
                (prior && (op.operationId !== prior.operationId || op.version < prior.version))
              )
                throw new Error('Waiting for the saved verification request.');
              const partial = checkProofs(
                prepared,
                op.tasks.filter((ref): ref is RecoveredProof => 'run' in ref)
              );
              for (const ref of prior?.tasks ?? []) {
                const current = partial.get(ref.taskSlug);
                if ('run' in ref && (!current || !sameStudioProof(ref, current))) throw new Error(changed);
              }
              const size = next.size;
              for (const [name, proof] of partial) {
                const previous = known.get(name);
                if (previous && !sameStudioProof(previous, proof)) throw new Error(changed);
                if (!next.has(name)) next.set(name, { staged: proof, proof, submitted: true });
              }
              acceptedProof.current = op;
              if (next.size !== size) setProgress(new Map(next));
            };
            if (checking) {
              // An interrupted POST can have committed some or all receipts. A status check never dispatches.
              setBusy('Checking saved verification requests…');
              const data = await request<StudioExperienceResponse>(signal, studioApi(study) + '/experience');
              const { submitted, prepared: saved } = taskReceipts(study, data);
              const previous = data.operations.find((op) => op.command === 'prove');
              if (acceptedProof.current && !previous) throw new Error('Waiting for the saved verification request.');
              // After a lost POST reply the journal may be our first evidence of dispatch.
              if (
                previous &&
                (acceptedProof.current || previous.status === 'running' || previous.status === 'reconcile')
              )
                remember(previous);
              // An earlier operation may already cover part of this batch.
              // Check every receipt against the staged bytes before observing it.
              for (const task of remaining) {
                const proof = submitted.get(task.taskSlug);
                if (proof) receipts.push(proof);
              }
              // An older submission does not cover a newer copy. Only a
              // separate explicit click may ask for verification again.
              const newerCopy =
                previous?.status === 'submitted' &&
                remaining.every((task) => {
                  if (submitted.has(task.taskSlug)) return true;
                  const current = saved.get(task.taskSlug);
                  return (
                    current?.op.corrects &&
                    current.ref.stagingId === task.stagingId &&
                    current.ref.taskChecksum === task.taskChecksum &&
                    data.operations.indexOf(current.op) < data.operations.indexOf(previous)
                  );
                });
              const stopped = previous?.status === 'failed' || previous?.status === 'cancelled';
              if (stopped || (!acceptedProof.current && (!previous || newerCopy))) {
                acceptedProof.current = null;
                setChecking(false);
              }
            } else {
              setBusy('Requesting verification…');
              setChecking(true);
              requestingProof = true;
              receipts = receipts.concat(
                await proveBatch(
                  study,
                  remaining,
                  signal,
                  (n) => setBusy('Requesting verification · ' + n + ' of ' + remaining.length + ' submitted'),
                  remember
                )
              );
              requestingProof = false;
            }
          }
          setBusy('Checking verification results…');
          const proofs = await observeProofs(signal, poll, prepared, receipts, next, setProgress);
          signal.throwIfAborted();
          if (proofs.size !== prepared.length) {
            const missing = slugs.filter((name) => !proofs.has(name));
            throw new Error(
              'No confirmed verification request for ' + missing.join(', ') + '. Check Activity before continuing.'
            );
          }
          if (acceptedProof.current && acceptedProof.current.status !== 'submitted')
            throw new Error('Waiting for the saved verification request.');
          acceptedProof.current = null;
          setChecking(false);
          if ([...next.values()].some((t) => !t.passed)) return;
        } else {
          for (const [index, draft] of drafts.entries()) {
            slug = draft.taskSlug;
            let item = next.get(slug) ?? {};
            if (item.passed) continue;
            const position = index + 1 + ' of ' + drafts.length + ' · ' + slug;
            if (!item.staged) {
              setBusy('Staging ' + position);
              await recheck();
              uncertain = 'Staging may have completed. Check the task editor before submitting again.';
              const { staged } = await request<{ staged: StagedBenchmarkTaskSummary }>(signal, api + 'stage-task', {
                files: encodeFiles(draft),
              });
              await verifyFiles(draft, staged, repo);
              signal.throwIfAborted();
              if ([...next.values()].some((x) => x.staged?.stagingId === staged.stagingId))
                throw new Error('The staging ID was reused.');
              item = { staged };
              save(item);
              uncertain = '';
            }
            const stagingId = item.staged!.stagingId;
            setBusy('Verifying ' + position);
            if (!item.proof) {
              await recheck();
              let proof: Proof;
              if (item.submitted) {
                // A lost POST reply is ambiguous. Only reconnect to a unique run for this fresh upload.
                const list = await request<UploadedProofRunsResponse>(signal, api + 'proof-runs');
                const matches = list.runs.filter((r) => r.stagingId === stagingId);
                if (list.problem || matches.length !== 1)
                  throw new Error('Could not identify one proof run for this upload. No duplicate request was sent.');
                proof = matches[0];
              } else {
                save({ ...item, submitted: true });
                proof = await request<Proof>(
                  signal,
                  api + 'prove-uploaded',
                  { stagingId, taskSlug: slug },
                  'prove-uploaded'
                );
              }
              if (
                !validRun(proof.run) ||
                proof.taskSlug !== slug ||
                !proof.proofId ||
                !BENCHMARK_SAFE_ID_RE.test(proof.proofId) ||
                [...next.values()].some(
                  (x) => x.proof && (x.proof.run === proof.run || x.proof.proofId === proof.proofId)
                )
              )
                throw new Error('Could not verify the proof submission. Check its status before continuing.');
              item = { ...item, proof };
              save(item);
            }
            await watchProof(signal, poll, item.proof!, stagingId);
            signal.throwIfAborted();
            save({ ...item, passed: true });
          }
        }
      }
      slug = '';
      setBusy(confirm ? 'Checking the proposed change…' : 'Checking the proven files…');
      const tasks = [];
      const reviewedProofs = [];
      for (const taskSlug of slugs) {
        const item = next.get(taskSlug);
        if (!item?.passed || !item.staged || !item.proof) throw new Error('Every task needs a verified proof.');
        const { stagingId, taskChecksum } = item.staged;
        const files = await request<Pick<StagedBenchmarkTaskSummary, 'stagingId' | 'taskChecksum'>>(
          signal,
          api + 'staged-task/' + stagingId + '/files'
        );
        if (files.stagingId !== stagingId || files.taskChecksum !== taskChecksum)
          throw new Error('Staged files changed. Review and prove the current files.');
        reviewedProofs.push({ taskSlug, stagingId, taskChecksum, proofId: item.proof.proofId });
        tasks.push({
          stagingId,
          taskSlug,
          taskRepo: repo,
          proofId: item.proof.proofId,
          overwriteTask: false,
          suiteName,
          workType: rows.find((r) => r.task_slug === taskSlug)!.work_type,
        });
      }
      const digest = await installed(repo);
      await recheck();
      if (!confirm) {
        setBusy('Preparing one change preview…');
        const changeId = prepared ? await suiteChangeId(study, reviewedProofs) : 'chg-batch-' + crypto.randomUUID();
        const proposal = await request<PendingDraftProposal>(
          signal,
          '/api/cc/draft/quick-preview',
          {
            kind: 'draft_benchmark_task',
            changeId,
            tasks,
            note: 'Add proven tasks for study ' + study.study_id + ' revision ' + study.revision_num,
          },
          'draft-quick-preview'
        );
        checkPreview(proposal, changeId, path, repo, slugs, digest);
        if (prepared && !sha.test(proposal.baseRelease ?? '')) throw new Error(changed);
        setPreview(proposal);
      } else {
        checkPreview(confirm, confirm.changeId, path, repo, slugs, digest);
        if (!(Date.parse(confirm.expiresAt) > Date.now()))
          throw new Error('The preview expired. Review a fresh preview.');
        setBusy('Submitting the reviewed change…');
        uncertain = 'Check change set ' + confirm.changeId + ' before continuing. No retry was sent.';
        const result = await request<Launch>(
          signal,
          '/api/cc/draft/quick-confirm',
          buildQuickConfirmPayload(confirm.proposalToken),
          'draft-quick-confirm'
        );
        if (!validRun(result.runId) || result.changeId !== confirm.changeId)
          throw new Error('Could not verify the draft run.');
        setLaunch(result);
        setPreview(undefined);
        if (prepared) {
          uncertain = 'Check the existing draft ' + result.changeId + ' before continuing.';
          setBusy('Preparing the reviewed tests for installation…');
          // Only this explicit confirmation can continue to a plan. A watcher remount must never start one.
          const deadline = Date.now() + runWatchMs;
          for (let reads = 0; ; reads++) {
            if (reads >= maxRunReads || Date.now() >= deadline) throw new Error('Automatic draft checks paused.');
            await poll(signal, reads ? runPollMs : 0);
            if (await draftReady(signal, result)) break;
          }
          await recheck();
          if ((await installed(repo)) !== digest || !digest || !kit.user || !confirm.baseRelease)
            throw new Error(changed);
          uncertain = 'Check the planning status of ' + result.changeId + '. No retry was sent.';
          setBusy('Requesting an installation plan…');
          const plan = await planPreparedSuite({
            changeId: result.changeId,
            target: kit.target,
            user: kit.user,
            suite: suiteName,
            repo,
            slugs,
            installedDigest: digest,
            baseRelease: confirm.baseRelease,
            signal,
            taskFiles: drafts.flatMap((d) => d.files.map((f) => d.taskSlug + '/' + f.path)),
          });
          signal.throwIfAborted();
          setPreparedPlan(plan);
          setDrafted(true);
        }
      }
    } catch (e) {
      if (signal.aborted) return;
      if (e instanceof StudyApiError && [401, 403].includes(e.status)) {
        window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
        return;
      }
      if (uncertain) setBlocked(true);
      setPreview(undefined);
      setError(
        requestingProof
          ? 'I couldn’t confirm the request. Verification may have started. Check verification to look up the saved runs without starting another one.'
          : [slug, e instanceof Error ? e.message : 'Could not prepare the suite.', uncertain]
              .filter(Boolean)
              .join(' · ')
      );
    } finally {
      if (current.current === controller) {
        current.current = null;
        setBusy('');
        notify.current?.(false);
      }
    }
  }

  const fixing = drafts.find((d) => d.taskSlug === editing);
  const correctedOnly = !!remaining?.length && remaining.every((t) => corrected?.includes(t.taskSlug));
  const fixed = correctedOnly ? remaining.map((t) => t.taskSlug) : [];
  const unresolved = [...progress.values()].some((t) => t.unresolved);
  const canContinue =
    !preview && !blocked && !launch && !editing && (!failed.length || remaining?.length || unresolved);
  const action = canContinue && (
    <Button
      type="button"
      disabled={disabled || !!busy || restoring}
      data-testid="suite-prepare"
      className="h-auto min-h-10 max-w-full whitespace-normal break-all"
      onClick={() => void run()}
    >
      {prepared
        ? restoring
          ? 'Checking saved runs…'
          : passed === drafts.length
            ? 'Review installation'
            : checking || !remaining?.length
              ? 'Check verification'
              : fixed.length
                ? fixed.length === 1
                  ? 'Verify ' + fixed[0]
                  : 'Verify ' + fixed.length + ' corrected tests'
                : remaining.length < prepared.length
                  ? 'Verify remaining tests'
                  : 'Verify tests'
        : progress.size
          ? 'Resume and verify tasks'
          : 'Stage and prove all ' + drafts.length + ' tasks'}
    </Button>
  );
  return (
    <section
      className="min-w-0 space-y-3 rounded-lg border border-border bg-card p-4 text-sm"
      data-testid="prepare-task-suite"
    >
      <h3 className="font-semibold">
        {prepared
          ? progress.size
            ? passed + ' of ' + drafts.length + ' tests verified'
            : restoring
              ? 'Restoring verification'
              : 'Review the tests'
          : 'Review all ' + drafts.length + ' tasks'}
      </h3>
      {restoring && <p role="status">Checking the saved runs. No new verification will start.</p>}
      {!restoring && !failed.length && (
        <p>
          {fixed.length
            ? 'Corrected copy saved for ' +
              fixed.join(', ') +
              '. Only the corrected files need verification. This uses compute and makes no model calls.'
            : prepared && passed === drafts.length
              ? 'All tests passed. Review the proposed installation before making any workspace change.'
              : prepared
                ? 'Check the examples, expected answers and grading rules. Verification uses compute to test correct, weak and empty answers. It makes no model calls.'
                : 'Check the fixtures, reference solutions and independent checks before staging. Each Sandbox tests the reference, weak and empty solutions. Proof uses compute and makes no model calls.'}
        </p>
      )}
      {!!failed.length && (
        <div className="space-y-3">
          <p>
            Installation is paused. {passed > 0 && 'Your passing results are saved. '}Only corrected cases need fresh
            verification.
          </p>
          {failed.map((name) => {
            const draft = drafts.find((d) => d.taskSlug === name)!;
            const item = progress.get(name)!;
            const issues = draft.files.reduce((n, file) => n + inspectFixture(file).length, 0);
            return (
              <div key={name} className="min-w-0 space-y-2 rounded-md border p-3">
                <p role="alert" className="break-words">
                  <strong>{name}</strong> · {studioText(item.failed!)}
                </p>
                {issues > 0 && !editing && (
                  <p>
                    {issues} {issues === 1 ? 'CSV row has' : 'CSV rows have'} a different field count from the header.
                    Check the sample data first.
                  </p>
                )}
                {editing !== name && onCorrected && (
                  <Button
                    type="button"
                    className="h-auto min-h-10 max-w-full whitespace-normal break-all"
                    data-testid={'fix-case-' + name}
                    disabled={disabled || !!busy || restoring || !!editing}
                    onClick={() => {
                      setEditing(name);
                      setSaveIssue('');
                      setError('');
                    }}
                  >
                    Fix {name}
                  </Button>
                )}
                {fixing?.taskSlug === name && (
                  <CaseCorrection
                    key={name}
                    draft={fixing}
                    disabled={disabled || !!busy || restoring}
                    onSave={(edits) => void saveCorrection(edits)}
                    onCancel={() => {
                      setEditing('');
                      setSaveIssue('');
                    }}
                  />
                )}
                {item.proof && kit.workspaceUrl && (
                  <a
                    className="block text-xs text-link underline"
                    href={kit.workspaceUrl + '/jobs/runs/' + item.proof.run}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    View verification run {item.proof.run}
                  </a>
                )}
              </div>
            );
          })}
          {saveIssue && (
            <div role="alert" className="space-y-2">
              <p ref={recoveryMessage} tabIndex={-1}>
                {saveIssue} No verification was requested.
              </p>
              <Button type="button" variant="outline" disabled={!!busy || disabled} onClick={() => onCorrected?.()}>
                Check saved files
              </Button>
            </div>
          )}
        </div>
      )}
      {busy && <p role="status">{busy}</p>}
      {error && (
        <p role="alert" ref={recoveryMessage} tabIndex={-1} className="break-words text-destructive">
          {prepared ? studioText(error) : error}
        </p>
      )}
      {prepared && (!!progress.size || !!error) && action}
      {prepared && launch && blocked && !drafted && (
        <div className="space-y-2">
          {draftCheck === 'ready' ? (
            <p role="status">
              Draft verified.{' '}
              <a className="underline" href={'/change-sets/' + encodeURIComponent(launch.changeId)}>
                Review change set {launch.changeId}
              </a>
            </p>
          ) : (
            <>
              {draftCheck === 'running' && <p role="status">The draft is still running.</p>}
              <Button
                type="button"
                variant="outline"
                data-testid="suite-check-draft"
                disabled={disabled || !!busy}
                onClick={() => void checkDraft()}
              >
                Check draft status
              </Button>
            </>
          )}
        </div>
      )}
      {!prepared && (
        <p className="break-all">
          Target suite · {path} · Revision {study.revision_num}
        </p>
      )}
      {slugs.map((name) => {
        const item = progress.get(name);
        const issue = item?.unresolved;
        return (
          issue && (
            <p role="alert" key={name}>
              {name} · {studioText(issue)}
            </p>
          )
        );
      })}
      {preview && (
        <div className="space-y-2">
          {prepared && (
            <h4 className="scroll-mt-24 font-medium" tabIndex={-1} ref={previewHeading}>
              Review installation
            </h4>
          )}
          {prepared && (
            <p>
              These tests will be added to {suiteName}. You’ll review the workspace impact before approving
              installation. The default suite stays unchanged.
            </p>
          )}
          <details open={!prepared}>
            <summary className="cursor-pointer">Inspect changes</summary>
            <h4 className="font-semibold">{preview.summary}</h4>
            <p className="[overflow-wrap:anywhere]">
              {preview.changeId} · Review the proposed additions. Existing suite settings and kit defaults apply. Plan,
              approval and apply are separate steps.
            </p>
            <ul className="max-h-64 overflow-auto text-xs">
              {preview.diffLines?.map((line) => (
                <li key={line.file + String(line.newValue)} className="break-all">
                  {line.op} · {line.file} · {String(line.newValue)}
                </li>
              ))}
            </ul>
            {preview.caveats?.map((text) => (
              <p key={text}>{text}</p>
            ))}
          </details>
          {[...(preview.warnings ?? []), ...(preview.gateWeakeningWarnings ?? [])].map((text) => (
            <p key={text}>{text}</p>
          ))}
          <Button
            type="button"
            disabled={disabled || !!busy}
            data-testid="suite-confirm"
            onClick={() => void run(preview)}
          >
            {prepared ? 'Prepare installation plan' : 'Confirm and draft change set'}
          </Button>
        </div>
      )}
      {drafts.map(({ taskSlug, files }) => {
        const item = progress.get(taskSlug);
        return (
          <details key={taskSlug} className="rounded border p-2">
            <summary className="cursor-pointer break-words">
              {taskSlug} · {rows.find((r) => r.task_slug === taskSlug)?.work_type} ·{' '}
              {item?.failed
                ? 'Verification failed'
                : item?.unresolved
                  ? 'Result unconfirmed'
                  : item?.passed
                    ? 'Proof passed'
                    : item?.proof || recovered?.some((t) => t.taskSlug === taskSlug)
                      ? 'Verification requested'
                      : item?.submitted
                        ? 'Checking submission'
                        : item?.staged
                          ? 'Staged'
                          : fixed.includes(taskSlug)
                            ? 'Corrected copy ready for review'
                            : 'Ready for review'}
            </summary>
            {item?.staged && (
              <p className="break-all text-xs">
                {item.staged.stagingId} {item.proof && ' · Run ' + item.proof.run + ' · ' + item.proof.proofId}
              </p>
            )}
            {files.map(({ path, content }) => (
              <TaskFilePreview key={path} path={path} content={content} />
            ))}
          </details>
        );
      })}
      {(!prepared || (!progress.size && !error)) && action}
      {launch && !drafted && !prepared && (
        <DraftRunWatch
          run={launch.runId}
          initialUrl={launch.url}
          initialChangeId={launch.changeId}
          onDone={(status) => {
            if (status.result !== 'SUCCESS' || status.refusedReason) return;
            if (
              status.state !== 'TERMINATED' ||
              status.run !== launch.runId ||
              status.changeId !== launch.changeId ||
              safeRelativeChangeUrl(status.changeUrl) !== '/change-sets/' + launch.changeId
            ) {
              setError('The draft run did not match this change set. Check the result before continuing.');
              return;
            }
            setDrafted(true);
          }}
        />
      )}
      {launch && drafted && (
        <StudioTaskAdoption
          changeId={launch.changeId}
          preparedPlan={preparedPlan}
          onApplied={onApplied}
          disabled={disabled}
        />
      )}
    </section>
  );
}
