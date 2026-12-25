import { useEffect, useRef, useState } from 'react';
import { BENCHMARK_SAFE_ID_RE, MAX_BATCH_IMPORT_TASKS } from '../../../../shared/benchmark-types';
import { legacyStudioTaskRepo, studioTaskRepo } from '../../../../shared/studio-task-repo';
import { Button } from '@databricks/appkit-ui/react';
import { extractActionError } from '@/lib/actions';
import {
  extractEvalRunIdFromNote,
  isStudioBatch,
  MAX_STUDIO_MANIFEST_FILES,
  short,
  shouldKeepRunVisible,
  verifyStudioManifest,
} from '@/lib/changes';
import { useKit } from '@/lib/kit';
import { withStudioReadDeadline } from '@/lib/studio-operations';
import type { ChangeDetail, PlanView, RunResult } from '@/lib/types';
import { ActionError, postChangeAction, renderWithVisibleUnicode, RunWatch } from '@/pages/ChangeSet';
import { summarizePlanCard } from '../../../../shared/plain-card';

type Props = {
  changeId: string;
  onApplied: () => void;
  preparedPlan?: PreparedPlan;
  recoveredDraft?: string;
  disabled?: boolean;
};
type PreparedPlan = { run: number; user: string; suite: string; count: number; draft: string };
type Job = { mode: 'plan' | 'apply'; run: number };
const sha = /^[a-f0-9]{64}$/;
const validRun = (n: number | undefined): n is number => Number.isSafeInteger(n) && Number(n) > 0;

function validSelection(slugs: string[]) {
  return (
    slugs.length > 0 &&
    slugs.length <= MAX_BATCH_IMPORT_TASKS &&
    new Set(slugs).size === slugs.length &&
    slugs.every((slug) => typeof slug === 'string' && BENCHMARK_SAFE_ID_RE.test(slug))
  );
}

function taskFiles(paths: string[], target: string, scoped: boolean) {
  // Ordinary summaries can be clipped even when they contain exactly 500 paths.
  if (!paths.length || (scoped ? paths.length > MAX_STUDIO_MANIFEST_FILES : paths.length >= 500)) return false;
  const unique = new Set(paths);
  if (unique.size !== paths.length) return false;
  const tasks = new Set<string>();
  const receipts: string[] = [];
  const suites = new Set<string>();
  const root = 'evals/harbor/envs/' + target + '/';
  for (const path of paths) {
    if (
      typeof path !== 'string' ||
      path.length > 512 ||
      path
        .split('/')
        .some((part) => !/^[\w.][\w.-]*$/.test(part) || part === '.' || part === '..' || part.toLowerCase() === '.git')
    )
      return false;
    const task = /^evals\/harbor\/tasks\/([^/]+\/[^/]+)\//.exec(path);
    if (task) {
      tasks.add(task[1]);
      continue;
    }
    if (!path.startsWith(root)) return false;
    const rel = path.slice(root.length);
    if (/^suites\/[a-z0-9][a-z0-9_-]*(?:\.profile)?\.yaml$/.test(rel)) {
      suites.add(rel);
      continue;
    }
    const proof = /^proofs\/([^/]+\/[^/]+)\.json$/.exec(rel);
    if (!proof) return false;
    receipts.push(proof[1]);
  }
  if (!tasks.size || !receipts.every((key) => tasks.has(key))) return false;
  if (!scoped) return true;
  const suite = [...suites].find((path) => !path.endsWith('.profile.yaml'));
  return (
    !!suite &&
    [...suites].every((path) => path === suite || path === suite.replace(/\.yaml$/, '.profile.yaml')) &&
    tasks.size <= MAX_BATCH_IMPORT_TASKS &&
    receipts.length === tasks.size &&
    [...tasks].every((name) => unique.has('evals/harbor/tasks/' + name + '/task.toml'))
  );
}

function readDetail(id: string, target: string, viewer: string | null, signal: AbortSignal) {
  return withStudioReadDeadline(signal, (readSignal) => fetchDetail(id, target, viewer, readSignal));
}

async function fetchDetail(id: string, target: string, viewer: string | null, signal: AbortSignal) {
  const scoped = isStudioBatch(id);
  const path = '/api/cc/change-sets/' + encodeURIComponent(id) + (scoped ? '?studioReview=1' : '');
  let response: Response;
  let data: unknown;
  try {
    response = await fetch(path, { cache: 'no-store', signal });
    if (scoped && !response.ok) throw new Error();
    data = await response.json();
  } catch (error) {
    signal.throwIfAborted();
    if (scoped) throw new Error('Could not read the complete installation. Check the change in Change sets.');
    throw error;
  }
  signal.throwIfAborted();
  if (!response.ok) throw new Error(extractActionError(data, 'Could not read the change set.').error);
  const detail = data as ChangeDetail;
  if (!detail?.change?.tree || !detail.change.base) throw new Error('Missing change details.');
  const { change, jobRelease, record, user } = detail;
  if (scoped && (!user || user !== viewer || (change.author != null && change.author !== user)))
    throw new Error('Could not verify this installation for the signed-in account. Review the tests again.');
  if (
    change.id !== id ||
    !user ||
    change.upgrade !== false ||
    !sha.test(change.tree.release) ||
    change.base.release !== change.tree.release ||
    jobRelease !== change.tree.release ||
    record?.release !== jobRelease ||
    record.status !== 'finished' ||
    record.adminCodeAt === null ||
    !sha.test(change.base.inputs) ||
    !sha.test(change.tree.inputs) ||
    change.tree.inputs === change.base.inputs ||
    !Array.isArray(change.files) ||
    !taskFiles(change.files, target, scoped) ||
    !Array.isArray(detail.active) ||
    !Array.isArray(detail.approvals) ||
    !detail.can
  )
    throw new Error('Studio can only adopt task files, their proofs and suites on the installed release.');
  if (detail.plan) {
    const { flags, stages, envelopeStages } = detail.plan;
    if (!Array.isArray(flags) || !flags.every((flag) => typeof flag === 'string'))
      throw new Error('Missing input diff.');
    if (stages && envelopeStages) {
      // Never display an incomplete or inconsistent resource summary as zero impact.
      for (const stage of new Set([...Object.keys(stages), ...Object.keys(envelopeStages)])) {
        const card = stages[stage];
        const entries = envelopeStages[stage];
        if (
          !card ||
          !Array.isArray(entries) ||
          !entries.every((item) => typeof item === 'string') ||
          !Array.isArray(card.access) ||
          !Array.isArray(card.deletes_and_replaces) ||
          Object.values(card.counts).reduce((sum, n) => sum + n, 0) !== entries.length
        ) {
          throw new Error('The plan card and envelope disagree. Check the change set.');
        }
      }
    }
  }
  const applied = change.status === 'applied';
  if (
    applied !== (record.appliedChange === id) ||
    record.inputsDigest !== (applied ? change.tree.inputs : change.base.inputs)
  ) {
    throw new Error('The installed inputs no longer match this change. Check the install record before continuing.');
  }
  if (scoped) await verifyStudioManifest(detail, signal);
  return detail;
}

function impact(plan: PlanView) {
  if (!plan.stages || !plan.envelopeStages) return null;
  return summarizePlanCard({
    cardStages: plan.stages,
    envelopeStages: plan.envelopeStages,
    flags: plan.flags,
    remoteDrift: plan.remoteDrift,
  });
}

function approvalFor(d: ChangeDetail) {
  return d.approvals.find(
    (a) =>
      a.envelopeSha === d.plan?.envelopeSha &&
      a.approver &&
      d.plan?.approvers?.includes(a.approver) &&
      a.approvedAt &&
      Date.parse(a.approvedAt) <= Date.now() &&
      a.expiresAt &&
      Date.parse(a.expiresAt) > Date.now()
  );
}

function blocked(d: ChangeDetail): string | null {
  const { plan, change, can } = d;
  const approved = change.status === 'approved';
  if (d.active.length) return 'Wait for the active deployment to finish.';
  if (
    !plan ||
    !validRun(plan.run) ||
    !plan.envelopeSha ||
    !sha.test(plan.envelopeSha) ||
    plan.state !== 'TERMINATED' ||
    plan.result !== 'SUCCESS' ||
    plan.problem
  ) {
    return plan?.problem || 'Run a successful plan before reviewing this change.';
  }
  const reason = approved ? can.apply : can.approve;
  if (reason !== null || !d.user || !plan.approvers?.includes(d.user) || plan.approversProblem) {
    return reason || plan.approversProblem || 'A direct member of the approvers group must continue.';
  }
  // The bound plan reports one operation per changed input, including batches larger than the file preview limit.
  const paths = plan.flags.map((line) => /^(?:add|modify) (\S+)(?: |$)/.exec(line)?.[1]);
  const inputs = new Set(change.files);
  if (
    !change.files ||
    paths.length !== change.files.length ||
    new Set(paths).size !== paths.length ||
    paths.some((path) => !path || !inputs.has(path))
  ) {
    return 'The plan must match every draft file and contain only additions or modifications.';
  }
  const summary = impact(plan);
  if (
    !summary ||
    !plan.envelopeStages ||
    !Object.keys(plan.envelopeStages).length ||
    summary.accessChanges.length ||
    summary.destructiveChanges.length ||
    summary.remoteDriftWarnings.length ||
    summary.gateWeakeningWarnings.length ||
    summary.buckets.some((b) => b.id !== 'eval_jobs') ||
    Object.entries(plan.envelopeStages).some(([stage, entries]) =>
      entries.some((entry) => stage !== 'evals' || !/^update resources\.jobs\.[\w-]+$/.test(entry))
    )
  ) {
    return 'This plan needs review outside task adoption. Check the full impact in Change sets.';
  }
  if (approved) return approvalFor(d) ? null : 'No current approval matches this plan.';
  if (
    !['planned', 'approved_older'].includes(change.status) ||
    !plan.approveBy ||
    plan.approveBy <= Date.now() ||
    can.apply !== 'approve the latest plan first' ||
    approvalFor(d)
  ) {
    return 'The plan or approval state is uncertain. Refresh before continuing.';
  }
  return null;
}

function draftBinding(d: ChangeDetail) {
  const { id, base, tree, files, note, verdictId, author, manifestDigest } = d.change;
  // Only scoped reads have independently verified the commitment over every path and its metadata.
  const inputs = isStudioBatch(id) ? manifestDigest : files;
  return JSON.stringify([d.user, id, base, tree, inputs, note, verdictId, author]);
}

function binding(d: ChangeDetail) {
  return JSON.stringify([draftBinding(d), d.plan]);
}

// Continuation of the user's explicit draft-and-plan action. Never called on mount.
export async function planPreparedSuite(options: {
  changeId: string;
  target: string;
  user: string;
  suite: string;
  repo: string;
  slugs: string[];
  installedDigest: string;
  baseRelease: string;
  signal: AbortSignal;
  taskFiles: string[];
}): Promise<PreparedPlan> {
  const { changeId, target, user, suite, repo, slugs, installedDigest, baseRelease, signal } = options;
  if (!validSelection(slugs) || options.taskFiles.some((path) => !slugs.includes(path.split('/')[0])))
    throw new Error('Check the selected tests and suite before planning.');
  // End the read deadline before dispatch so it cannot discard the plan receipt.
  const d = await readDetail(changeId, target, user, signal);
  signal.throwIfAborted();
  const { change } = d;
  const suiteFile = 'evals/harbor/envs/' + target + '/suites/' + suite;
  const files = new Set(change.files);
  files.delete(suiteFile + '.profile.yaml');
  const required = new Set([suiteFile + '.yaml']);
  for (const path of options.taskFiles) required.add('evals/harbor/tasks/' + repo + '/' + path);
  for (const slug of slugs) {
    const receipt = 'evals/harbor/envs/' + target + '/proofs/' + repo + '/' + slug + '.json';
    required.add(receipt);
    required.add('evals/harbor/tasks/' + repo + '/' + slug + '/task.toml');
  }
  if (
    d.user !== user ||
    change.status !== 'drafted' ||
    change.base.inputs !== installedDigest ||
    change.base.release !== baseRelease ||
    d.active.length ||
    d.plan ||
    d.lastApply ||
    d.approvals.length ||
    d.can.plan !== null ||
    files.size !== required.size ||
    [...required].some((path) => !files.has(path))
  )
    throw new Error('The saved changes do not match the tests you reviewed. Planning stopped.');
  const { run } = await postChangeAction(changeId, 'plan', {});
  if (!validRun(run)) throw new Error('I could not confirm whether planning started.');
  return { run, draft: draftBinding(d), user, suite, count: slugs.length };
}

// Only recover a change with the expected task namespace, complete matching
// proof set and exact target suite. A fresh read and human review are still required.
export async function recoverInstallation(options: {
  changeId: string;
  target: string;
  user: string;
  studyId: string;
  revision: number;
  suitePath: string;
  slugs: string[];
  signal: AbortSignal;
}) {
  const { changeId, target, user, studyId, revision, suitePath, slugs, signal } = options;
  if (!validSelection(slugs)) throw new Error('Cannot verify this installation.');
  const data = await readDetail(changeId, target, user, signal);
  signal.throwIfAborted();
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(studyId));
  signal.throwIfAborted();
  const studyHash = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
  const prefix = 'evals/harbor/';
  const suite = prefix + suitePath;
  const files = new Set(data.change.files);
  const oldRepo = legacyStudioTaskRepo(studyHash);
  const repo = slugs.every((slug) => files.has(prefix + 'tasks/' + oldRepo + '/' + slug + '/task.toml'))
    ? oldRepo
    : studioTaskRepo(studyId, studyHash);
  const note = 'Add proven tasks for study ' + studyId + ' revision ' + revision;
  // The draft job prefixes the authenticated author. Legacy drafts kept the literal note.
  if (
    data.user !== user ||
    (data.change.note !== note && data.change.note !== 'by ' + user + ': ' + note) ||
    !suite.startsWith(prefix + 'envs/' + target + '/suites/') ||
    !files.has(suite)
  )
    throw new Error('Cannot verify this installation.');
  files.delete(suite);
  files.delete(suite.replace(/\.yaml$/, '.profile.yaml'));
  for (const slug of slugs) {
    if (
      !files.delete(prefix + 'envs/' + target + '/proofs/' + repo + '/' + slug + '.json') ||
      !files.has(prefix + 'tasks/' + repo + '/' + slug + '/task.toml')
    )
      throw new Error('Missing task or proof.');
    for (const path of files) if (path.startsWith(prefix + 'tasks/' + repo + '/' + slug + '/')) files.delete(path);
  }
  if (files.size) throw new Error('Unexpected files.');
  return draftBinding(data);
}

export function StudioTaskAdoption(props: Props) {
  const { target, user } = useKit();
  if (props.preparedPlan && user !== props.preparedPlan.user)
    return <p role="alert">The signed-in account changed. Review the tests again.</p>;
  return (
    <Adoption
      key={JSON.stringify([user, target, props.changeId, props.preparedPlan?.run])}
      {...props}
      target={target}
      user={user}
    />
  );
}

function Adoption({
  changeId,
  onApplied,
  target,
  user,
  preparedPlan,
  recoveredDraft,
  disabled = false,
}: Props & { target: string; user: string | null }) {
  const [detail, setDetail] = useState<ChangeDetail | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [job, setJob] = useState<Job | null>(preparedPlan ? { mode: 'plan', run: preparedPlan.run } : null);
  const [reviewed, setReviewed] = useState(false);
  const [hackWarning, setHackWarning] = useState('');
  const [ack, setAck] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const pendingSync = useRef<Job | null>(null);
  const expectedDraft = preparedPlan?.draft ?? recoveredDraft;
  const expectedPlan = useRef(preparedPlan?.run);
  const uncertain = useRef<'plan' | 'approve' | 'apply' | null>(null);
  const controller = useRef<AbortController | null>(null);
  const locked = useRef(false);
  const notified = useRef(false);
  const callback = useRef(onApplied);
  callback.current = onApplied;

  useEffect(() => {
    if (job) return;
    const request = new AbortController();
    controller.current = request;
    const { signal } = request;
    let timer: ReturnType<typeof setTimeout>;
    async function load(attempt = 0) {
      try {
        const next = await readDetail(changeId, target, user, signal);
        if (signal.aborted) return;
        if (expectedDraft && draftBinding(next) !== expectedDraft)
          throw new Error('The saved changes or signed-in account changed. Review the tests again.');
        if (uncertain.current && next.change.status !== 'applied') {
          if (uncertain.current !== 'approve' || next.change.status !== 'approved' || blocked(next)) {
            throw new Error(
              'The previous ' + uncertain.current + ' request is unresolved. Verify the outcome in Change sets.'
            );
          }
          // Only a new, explicit apply is possible once a committed approval is visible.
          uncertain.current = null;
        }
        // runs/list and the install record can briefly lag runs/get. Only reads may repeat.
        const finished = pendingSync.current;
        if (
          finished &&
          (next.active.length ||
            (finished.mode === 'plan'
              ? next.plan?.run !== finished.run
              : next.change.status !== 'applied' ||
                next.lastApply?.run !== finished.run ||
                next.lastApply.change !== changeId ||
                next.lastApply.mode !== 'apply' ||
                next.lastApply.state !== 'TERMINATED' ||
                next.lastApply.result !== 'SUCCESS'))
        ) {
          if (attempt >= 6) throw new Error('The finished run has not been confirmed. Refresh its status.');
          timer = setTimeout(() => void load(attempt + 1), 1500);
          return;
        }
        if (preparedPlan && next.plan?.run !== expectedPlan.current)
          throw new Error('The installation plan changed. Review the new plan before continuing.');
        pendingSync.current = null;
        setDetail(next);
        setError('');
        setBusy('');
        locked.current = false;
        if (next.change.status === 'applied' && !notified.current) {
          notified.current = true;
          callback.current();
        }
      } catch (e) {
        if (!signal.aborted) {
          setError(String(e));
          setBusy('');
        }
      }
    }
    void load();
    return () => {
      request.abort();
      clearTimeout(timer);
    };
  }, [changeId, target, user, refresh, job, expectedDraft, preparedPlan]);

  const plan = detail?.plan;
  const approved = detail?.change.status === 'approved';
  const verdict = detail?.change.verdictId || extractEvalRunIdFromNote(detail?.change.note);

  function resetReview() {
    setReviewed(false);
    setHackWarning('');
    setAck(false);
    setDetail(null);
    setError('');
  }

  async function submit(action: 'plan' | 'adopt') {
    const signal = controller.current?.signal;
    if (disabled || !signal || signal.aborted || !detail || locked.current || detail.active.length) return;
    if (action === 'plan' ? detail.can.plan !== null : !reviewed || blocked(detail) || (hackWarning && !ack)) return;
    locked.current = true;
    setBusy('Checking the change…');
    let writing: 'approve' | 'apply' | 'plan' | null = null;
    try {
      const fresh = await readDetail(changeId, target, user, signal);
      if (signal.aborted) return;
      if (binding(fresh) !== binding(detail) || fresh.active.length || fresh.change.status !== detail.change.status) {
        throw new Error('The reviewed change moved. Refresh and review the new plan.');
      }
      if (action === 'plan') {
        if (fresh.can.plan !== null) throw new Error(fresh.can.plan);
      } else {
        const reason = blocked(fresh);
        if (reason || !plan?.envelopeSha) throw new Error(reason || 'Missing plan.');
        if (!approved) {
          writing = 'approve';
          setBusy('Recording your approval…');
          const receipt = await postChangeAction(changeId, 'approve', {
            plan_run: String(plan.run),
            sha256: plan.envelopeSha,
            ...(verdict ? { verdict_id: verdict } : {}),
            ...(hackWarning && ack ? { acknowledgeBehaviorHack: true } : {}),
          });
          if (signal.aborted) return;
          if (
            receipt.approved !== changeId ||
            receipt.plan_run !== plan.run ||
            receipt.sha256 !== plan.envelopeSha ||
            (receipt.verdict?.run_id ?? null) !== (verdict ?? null)
          ) {
            throw new Error('The approval receipt does not match your plan.');
          }
          uncertain.current = 'approve';
          writing = null;
          setBusy('Verifying your approval…');
          const after = await readDetail(changeId, target, user, signal);
          if (signal.aborted) return;
          const approval = approvalFor(after);
          if (
            binding(after) !== binding(detail) ||
            after.change.status !== 'approved' ||
            blocked(after) ||
            !approval?.byYou ||
            approval.approver !== fresh.user ||
            (approval.verdictId ?? null) !== (verdict ?? null) ||
            fresh.approvals.some((a) => a.envelopeSha === approval.envelopeSha && a.approvedAt === approval.approvedAt)
          ) {
            throw new Error('Could not verify your approval and permission to apply. Apply was not requested.');
          }
          uncertain.current = null;
        } else if (JSON.stringify(approvalFor(fresh)) !== JSON.stringify(approvalFor(detail))) {
          throw new Error('The approval has changed. Review it again.');
        }
      }
      writing = action === 'plan' ? 'plan' : 'apply';
      setBusy(writing === 'plan' ? 'Starting plan…' : 'Starting apply…');
      const { run } = await postChangeAction(
        changeId,
        writing,
        writing === 'plan' ? {} : { plan_run: String(plan!.run) }
      );
      if (signal.aborted) return;
      if (!validRun(run) || run === plan?.run || run === detail.lastApply?.run)
        throw new Error('Missing or reused run ID.');
      if (writing === 'plan') expectedPlan.current = run;
      resetReview();
      setBusy('');
      setJob({ mode: writing, run });
    } catch (e) {
      if (signal.aborted) return;
      setBusy('');
      if (
        writing === 'approve' &&
        e instanceof ActionError &&
        e.status === 409 &&
        e.code === 'BEHAVIOR_HACK_ACK_REQUIRED' &&
        verdict &&
        !ack
      ) {
        setHackWarning(e.message);
        locked.current = false;
        return;
      }
      resetReview();
      const message = e instanceof Error ? e.message : String(e);
      if (writing && !(e instanceof ActionError && [400, 403, 409].includes(e.status ?? 0))) {
        uncertain.current = writing;
      }
      setError(
        writing
          ? message + ' Check the ' + writing + ' outcome before doing anything else. No retry was sent.'
          : message
      );
    }
  }

  function ended(result: RunResult) {
    if (
      !job ||
      result.run !== job.run ||
      result.change !== changeId ||
      result.mode !== job.mode ||
      result.state !== 'TERMINATED' ||
      shouldKeepRunVisible(result)
    ) {
      setError('Could not confirm the requested run succeeded. Check its status before continuing.');
      return;
    }
    pendingSync.current = job;
    setJob(null);
    setRefresh((n) => n + 1);
  }

  const summary = plan && impact(plan);
  const reason = detail && blocked(detail);
  const approval = detail && approvalFor(detail);
  return (
    <section
      className="space-y-3 rounded-lg border border-border bg-card p-4 text-sm"
      data-testid="studio-task-adoption"
    >
      <h3 className="font-semibold">
        {preparedPlan
          ? preparedPlan.suite + ' · ' + preparedPlan.count + ' verified tests'
          : 'Adopt benchmark tasks · ' + changeId}
      </h3>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {job && (
        <>
          {preparedPlan && !error && (
            <p role="status">{job.mode === 'plan' ? 'Checking workspace impact…' : 'Installing the reviewed tests…'}</p>
          )}
          <details open={!preparedPlan || !!error}>
            <summary className="cursor-pointer">Activity</summary>
            <RunWatch key={job.run} id={changeId} run={job.run} onEnd={ended} />
          </details>
        </>
      )}
      {busy && <p role="status">{busy}</p>}
      {!detail && !job && !error && <p role="status">Checking change status…</p>}
      {detail?.change.status === 'applied' ? (
        <p role="status">Tasks applied. The install record confirms the new inputs.</p>
      ) : (
        detail && (
          <>
            <details open={!preparedPlan} className="space-y-2">
              <summary className="cursor-pointer">Review change details</summary>
              <p>{detail.change.detail}</p>
              <p className="font-mono text-xs">
                Release {short(detail.change.tree.release)} · Inputs {short(detail.change.base.inputs)} →{' '}
                {short(detail.change.tree.inputs)}
              </p>
            </details>
            {plan && (
              <>
                <details open={!preparedPlan}>
                  <summary className="cursor-pointer">Plan identity</summary>
                  <h4 className="font-semibold">
                    Plan {plan.run} · {plan.result ?? plan.state}
                  </h4>
                  <p className="break-all font-mono text-xs">Envelope SHA-256 {plan.envelopeSha ?? 'unavailable'}</p>
                </details>
                <h4 className="font-medium">Workspace impact</h4>
                {summary && (
                  <div className={summary.expandRawByDefault ? 'text-destructive' : ''}>
                    {summary.totalChanges} resource changes · {summary.accessChanges.length} access changes ·{' '}
                    {summary.destructiveChanges.length} deletes or replacements
                    {summary.remoteDriftWarnings.map((line) => (
                      <p key={line}>{renderWithVisibleUnicode(line)}</p>
                    ))}
                    <details open={!preparedPlan}>
                      <summary className="cursor-pointer">Workspace changes</summary>
                      {Object.entries(plan.envelopeStages ?? {}).map(([stage, entries]) =>
                        entries.map((entry) => (
                          <p key={stage + entry}>
                            {stage} · {renderWithVisibleUnicode(entry)}
                          </p>
                        ))
                      )}
                    </details>
                  </div>
                )}
                <p>Applying saves these tests for future evaluations. No evaluation will start.</p>
                <details open={!preparedPlan}>
                  <summary className="font-medium cursor-pointer">Input changes ({plan.flags.length})</summary>
                  <ul className="max-h-64 overflow-auto rounded border bg-muted/30 p-2 font-mono text-xs break-all">
                    {plan.flags.map((line) => (
                      <li key={line}>{renderWithVisibleUnicode(line)}</li>
                    ))}
                  </ul>
                </details>
                {plan.approvers?.length === 1 && plan.approvers[0] === detail.user && (
                  <p>You are the only listed approver. There is no second reviewer.</p>
                )}
                {verdict && <p>Linked evaluation {verdict}</p>}
                {approved && approval && (
                  <p>
                    Approved by {approval.approver} until {approval.expiresAt}.
                  </p>
                )}
                {reason ? (
                  <p role="alert">{reason}</p>
                ) : (
                  <>
                    <label className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        data-testid="studio-review"
                        disabled={disabled || !!busy}
                        checked={reviewed}
                        onChange={(e) => setReviewed(e.target.checked)}
                      />
                      I reviewed this plan, its input changes and workspace impact.
                    </label>
                    {hackWarning && (
                      <label className="flex items-start gap-2 text-destructive">
                        <input
                          type="checkbox"
                          data-testid="studio-ack"
                          disabled={disabled || !!busy}
                          checked={ack}
                          onChange={(e) => setAck(e.target.checked)}
                        />
                        {hackWarning} I acknowledge the confirmed behaviour hacks in {verdict}.
                      </label>
                    )}
                    <Button
                      type="button"
                      data-testid="studio-adopt"
                      disabled={disabled || !!busy || !reviewed || (!!hackWarning && !ack)}
                      onClick={() => void submit('adopt')}
                    >
                      {approved ? 'Apply approved plan' : 'Approve and apply'}
                    </Button>
                  </>
                )}
              </>
            )}
            {!plan && (
              <p>Plan to review the proposed changes to {detail.change.files?.length} files before adoption.</p>
            )}
            {(!preparedPlan || !!reason) && (
              <Button
                type="button"
                variant="outline"
                disabled={disabled || !!busy || !!detail.active.length || detail.can.plan !== null}
                data-testid="studio-plan"
                onClick={() => void submit('plan')}
              >
                {plan ? 'Re-plan' : 'Plan'}
              </Button>
            )}
            {detail.can.plan && (!preparedPlan || !!reason) && <p>{detail.can.plan}</p>}
          </>
        )
      )}
      {!busy && !job && (error || (detail && detail.change.status !== 'applied' && (!preparedPlan || reason))) && (
        <Button
          type="button"
          variant="outline"
          data-testid="studio-refresh"
          onClick={() => {
            resetReview();
            setRefresh((n) => n + 1);
          }}
        >
          Refresh status
        </Button>
      )}
    </section>
  );
}
