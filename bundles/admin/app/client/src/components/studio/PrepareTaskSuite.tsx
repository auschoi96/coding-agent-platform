import { useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { DraftRunWatch } from '@/components/DraftRunWatch';
import { escapeInvisibleChars, safeRelativeChangeUrl } from '@/lib/assistant';
import { AUTH_FAILURE_EVENT, useKit } from '@/lib/kit';
import { buildQuickConfirmPayload } from '@/lib/quick-edit-payloads';
import { ACTIVE_PROOF_STATES } from '@/lib/staged-tasks';
import { getStudy, StudyApiError } from '@/lib/studies';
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
import { StudioTaskAdoption } from './StudioTaskAdoption';

interface Props {
  study: StudySpecRevision;
  drafts: readonly StudyTaskFilesProposal[];
  disabled: boolean;
  onApplied: () => void;
  onWorkingChange?: (busy: boolean) => void;
}

type Proof = { run: number; proofId: string; taskSlug: string };
type Launch = { runId: number; changeId: string; url: string | null };
type Progress = {
  staged?: StagedBenchmarkTaskSummary;
  submitted?: boolean;
  proof?: Proof;
  passed?: boolean;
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

async function request<T>(signal: AbortSignal, path: string, body?: unknown, action?: string): Promise<T> {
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
      : {}),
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

async function watchProof(signal: AbortSignal, proof: Proof, stagingId: string) {
  while (true) {
    const status = await request<BenchmarkRunStatusResponse>(signal, api + 'runs/' + proof.run);
    if (status.run !== proof.run || status.job !== 'generate') throw new Error('The proof run identity changed.');
    if (!ACTIVE_PROOF_STATES.has(status.state)) {
      const summary = status.generateSummary;
      if (
        status.state !== 'TERMINATED' ||
        status.result !== 'SUCCESS' ||
        status.error ||
        summary?.status !== 'passed' ||
        summary.proofPassed !== true ||
        summary.genId !== proof.proofId ||
        summary.taskSlug !== proof.taskSlug ||
        summary.proofErrors?.length
      )
        throw new Error(
          'Proof did not show a clean pass. Check run ' + proof.run + ' and the task files in the editor.'
        );
      break;
    }
    await new Promise<void>((resolve) => {
      const abort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', abort);
        resolve();
      }, 3500);
      signal.addEventListener('abort', abort, { once: true });
    });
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

export function PrepareTaskSuite(props: Props) {
  const { study, drafts } = props;
  const kit = useKit();
  // The parent may rebuild the array on every progress update. Reset only when its contents change.
  const snapshot = JSON.stringify([kit.user, kit.target, kit.catalog, kit.workspaceId, planKey(study), drafts]);
  const [scope, setScope] = useState({ snapshot, epoch: 0 });
  if (snapshot !== scope.snapshot) setScope({ snapshot, epoch: scope.epoch + 1 });
  if (!kit.user || !drafts.length) return null;
  return <Suite key={scope.epoch} {...props} kit={kit} />;
}

function Suite({ study, drafts, disabled, onApplied, onWorkingChange, kit }: Props & { kit: ContextView }) {
  const [progress, setProgress] = useState<Map<string, Progress>>(new Map());
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [blocked, setBlocked] = useState(false);
  const [expired, setExpired] = useState(false);
  const [preview, setPreview] = useState<PendingDraftProposal>();
  const [launch, setLaunch] = useState<Launch>();
  const [drafted, setDrafted] = useState(false);
  const current = useRef<AbortController | null>(null);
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
  if (expired) return <p role="alert">{changed}</p>;
  if (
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
    })
  )
    return (
      <p role="alert">Review the saved task plan and targeted suite in the editor before preparing these files.</p>
    );

  async function run(confirm?: PendingDraftProposal) {
    if (disabled || current.current || blocked || launch) return;
    const controller = new AbortController();
    current.current = controller;
    const { signal } = controller;
    const next = new Map(progress);
    let uncertain = '';
    let slug = '';
    const save = (item: Progress) => {
      next.set(slug, item);
      setProgress(new Map(next));
    };
    async function recheck() {
      const [context, detail] = await Promise.all([
        request<ContextView>(signal, '/api/cc/context'),
        getStudy(study.study_id),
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
      const repo = 'study-' + (await sha256(study.study_id)).slice(0, 32);
      if (!confirm) {
        await installed(repo);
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
          setBusy('Proving ' + position);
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
          await watchProof(signal, item.proof!, stagingId);
          signal.throwIfAborted();
          save({ ...item, passed: true });
        }
      }
      slug = '';
      setBusy(confirm ? 'Checking the proposed change…' : 'Checking the proven files…');
      const tasks = [];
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
        const changeId = 'chg-batch-' + crypto.randomUUID();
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
        [slug, e instanceof Error ? e.message : 'Could not prepare the suite.', uncertain].filter(Boolean).join(' · ')
      );
    } finally {
      if (current.current === controller) {
        current.current = null;
        setBusy('');
        notify.current?.(false);
      }
    }
  }

  return (
    <section className="space-y-3 rounded-lg border border-border bg-card p-4 text-sm" data-testid="prepare-task-suite">
      <h3 className="font-semibold">Review all {drafts.length} tasks</h3>
      <p>
        Check the fixtures, reference solutions and independent checks before staging. Each Sandbox tests the reference,
        weak and empty solutions. Proof uses compute and makes no model calls.
      </p>
      <p className="break-all">
        Target suite · {path} · Revision {study.revision_num}
      </p>
      {drafts.map(({ taskSlug, files }) => {
        const item = progress.get(taskSlug);
        return (
          <details key={taskSlug} className="rounded border p-2">
            <summary className="cursor-pointer break-words">
              {taskSlug} · {rows.find((r) => r.task_slug === taskSlug)?.work_type} ·{' '}
              {item?.passed
                ? 'Proof passed'
                : item?.proof
                  ? 'Proof submitted'
                  : item?.submitted
                    ? 'Checking submission'
                    : item?.staged
                      ? 'Staged'
                      : 'Ready for review'}
            </summary>
            {item?.staged && (
              <p className="break-all text-xs">
                {item.staged.stagingId} {item.proof && ' · Run ' + item.proof.run + ' · ' + item.proof.proofId}
              </p>
            )}
            {files.map(({ path, content }) => (
              <details key={path} className="mt-2">
                <summary className="cursor-pointer break-all">
                  {fileLabel(path)} {escapeInvisibleChars(path)}
                </summary>
                <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-all bg-muted p-2 text-xs">
                  {content.split('\n').map(escapeInvisibleChars).join('\n')}
                </pre>
              </details>
            ))}
          </details>
        );
      })}
      {busy && <p role="status">{busy}</p>}
      {error && (
        <p role="alert" className="break-words text-destructive">
          {error}
        </p>
      )}
      {preview && (
        <div className="space-y-2">
          <h4 className="font-semibold">{preview.summary}</h4>
          <p>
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
          {[...(preview.warnings ?? []), ...(preview.caveats ?? []), ...(preview.gateWeakeningWarnings ?? [])].map(
            (text) => (
              <p key={text}>{text}</p>
            )
          )}
          <Button
            type="button"
            disabled={disabled || !!busy}
            data-testid="suite-confirm"
            onClick={() => void run(preview)}
          >
            Confirm and draft change set
          </Button>
        </div>
      )}
      {!preview && !blocked && !launch && (
        <Button type="button" disabled={disabled || !!busy} data-testid="suite-prepare" onClick={() => void run()}>
          {progress.size ? 'Resume and verify tasks' : 'Stage and prove all ' + drafts.length + ' tasks'}
        </Button>
      )}
      {launch && !drafted && (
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
      {launch && drafted && <StudioTaskAdoption changeId={launch.changeId} onApplied={onApplied} />}
    </section>
  );
}
