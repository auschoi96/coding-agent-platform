// Keep a submitted broker action across route changes in this app visit. Never
// retain a confirmation token, replay a POST or attach results to a new lock.
import { studioLaunchHistory, type StudioLaunchRecord as LaunchRecord } from '../../../shared/studio-launch-history';
import { createVisibilityAwareScheduler, nextMeasureWatchPollDelayMs } from './poll-visibility';
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { KitContext } from './kit';
import type { ContextView } from './types';
import type { ConfirmActionResponse } from '../../../shared/action-types';
import type { StudySpecRevision } from '../../../shared/study-types';

type Kind = 'measurement' | 'known_answer' | 'calibration';
interface Submission {
  kind: Kind;
  guided: boolean;
  state: 'pending' | 'unknown' | 'received';
  result?: ConfirmActionResponse;
}

// KitProvider replaces its value on tab return. A fresh object for the same
// identity must still see the submitted run and block a duplicate confirmation.
const entries = new Map<string, Submission>();
const listeners = new Set<() => void>();
let owner: string | null = null;
function identity(kit: ContextView) {
  return JSON.stringify([kit.workspaceUrl, kit.catalog, kit.target, kit.user]);
}
function notifyAll() {
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function clearStudySubmissions() {
  owner = null;
  entries.clear();
  notifyAll();
}
export function syncStudySubmissions(kit: ContextView) {
  const next = identity(kit);
  if (owner !== null && owner !== next) clearStudySubmissions();
  owner = next;
}
function update(key: string, next?: Submission) {
  if (next) entries.set(key, next);
  else entries.delete(key);
  notifyAll();
}
export function useStudySubmission(study: StudySpecRevision | null, phase: 'trust' | 'measurement') {
  const kit = useContext(KitContext);
  const user = kit && identity(kit);
  const key = JSON.stringify([
    user,
    study?.study_id,
    study?.revision_num,
    study?.value_card_digest,
    study?.study_lock_digest,
    phase,
  ]);
  const submission = useSyncExternalStore(
    subscribe,
    () => (user ? entries.get(key) : undefined),
    () => undefined
  );
  function begin(kind: Kind, guided: boolean, verifiedKnownAnswer = false) {
    if (!user) return () => {};
    if (owner !== null && user !== owner) return null;
    owner = user;
    const prior = entries.get(key);
    if (
      prior &&
      !(
        kind === 'calibration' &&
        prior.kind === 'known_answer' &&
        (verifiedKnownAnswer || (!guided && !kit?.studioConversation && completedGraderCheck(prior)))
      )
    )
      return null;
    const entry: Submission = { kind, guided, state: 'pending' };
    update(key, entry);
    return (result?: ConfirmActionResponse, refused = false) => {
      if (entries.get(key) !== entry) return;
      if (refused) update(key);
      else update(key, { kind, guided, result, state: result ? 'received' : 'unknown' });
    };
  }
  function dismiss() {
    if (kit?.studioConversation && submission?.state === 'unknown') return false;
    if (
      submission?.state === 'unknown' &&
      !window.confirm(
        'The workspace may have started a paid run. Have you checked recent runs and confirmed it did not start?'
      )
    )
      return false;
    if (submission && submission.state !== 'pending' && entries.get(key) === submission) update(key);
    return true;
  }
  return { submission, begin, dismiss, key };
}

export function completedGraderCheck(prior: Submission) {
  return prior.kind === 'known_answer' && prior.result && !incompleteLaunch(prior.result);
}

export function incompleteLaunch(result: ConfirmActionResponse) {
  return Boolean(result.partial_launch || result.failed_children?.length);
}

// Reject simultaneous clicks across tabs instead of queueing a second POST.
// The workspace audit remains authoritative after a tab closes or on another device.
export async function withLaunchLock(digest: string, work: () => Promise<void>): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.locks) {
    await work();
    return true;
  }
  return navigator.locks.request('study-launch:' + digest, { ifAvailable: true }, async (lock) => {
    if (!lock) return false;
    await work();
    return true;
  });
}

export function useStudyIdentity() {
  const kit = useContext(KitContext);
  return kit ? identity(kit) : '';
}

// On conversation-enabled installations a view switch must never change the
// broker reservation, history preflight or receipt validation policy.
export function useStudioOnce(guided: boolean) {
  const kit = useContext(KitContext);
  return guided || kit?.studioConversation === true;
}

async function readActivity(
  study: Pick<StudySpecRevision, 'study_id' | 'revision_num' | 'study_lock_digest' | 'value_card_digest'>,
  signal: AbortSignal
) {
  const res = await fetch(`/api/cc/studies/${encodeURIComponent(study.study_id)}/launch-history`, {
    headers: { 'X-CAP-Request': '1', 'X-Requested-With': 'fetch' },
    cache: 'no-store',
    signal,
  });
  if (!res.ok) throw new Error('Unable to check recent activity.');
  const data = studioLaunchHistory.parse(await res.json());
  if (
    data.studyId !== study.study_id ||
    data.revision !== study.revision_num ||
    data.studyLockDigest !== study.study_lock_digest ||
    data.valueCardDigest !== study.value_card_digest
  )
    throw new Error('Study changed.');
  return data.launches;
}

// Only the workspace can resolve an uncertain submit. A successful POST is a tracking
// handle, never a completed check. Do not persist tokens or reissue either POST.
export function useStudyActivity(study: StudySpecRevision, enabled: boolean, phase: 'trust' | 'measurement') {
  const { key, submission } = useStudySubmission(study, phase);
  const [reload, setReload] = useState(0);
  const run = String(submission?.result?.run_id ?? '').replace(/^job-/, '');
  const requested = submission?.kind;
  const scope = JSON.stringify([key, enabled, reload, requested, submission?.state, run]);
  const [snapshot, setSnapshot] = useState<{ scope: string; records?: LaunchRecord[]; error?: boolean }>();
  const active = useRef<AbortController | null>(null);
  const { study_id, revision_num, study_lock_digest, value_card_digest } = study;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    let reads = 0;
    const scheduler = createVisibilityAwareScheduler(() => void check());
    const deadline = setTimeout(
      () => {
        controller.abort();
        scheduler.stop();
        setSnapshot({ scope, error: true });
      },
      2 * 60 * 60 * 1000
    );
    async function check() {
      try {
        const records = await readActivity({ study_id, revision_num, study_lock_digest, value_card_digest }, signal);
        if (signal.aborted) return;
        const expected = records.find((r) => r.kind === requested);
        const waiting = requested && (!expected || (run && run !== expected.runId));
        if (waiting && expected?.runId) throw new Error('Another request was recorded.');
        setSnapshot({ scope, records });
        if (waiting || records.some((r) => ['unknown', 'pending', 'running'].includes(r.status))) {
          scheduler.schedule(nextMeasureWatchPollDelayMs(++reads));
        } else clearTimeout(deadline);
      } catch {
        clearTimeout(deadline);
        if (!signal.aborted) setSnapshot({ scope, error: true });
      }
    }
    scheduler.runNow();
    return () => {
      controller.abort();
      scheduler.stop();
      clearTimeout(deadline);
    };
  }, [scope, enabled, requested, run, study_id, revision_num, study_lock_digest, value_card_digest]);

  const current = enabled && snapshot?.scope === scope ? snapshot : undefined;
  const records = current?.records;
  const known = records?.find((r) => r.kind === 'known_answer');
  const calibration = records?.find((r) => r.kind === 'calibration');
  const measurement = records?.find((r) => r.kind === 'measurement');
  const awaiting = requested && !records?.some((r) => r.kind === requested);
  const pending =
    records?.find((r) => ['partial', 'failed', 'unknown'].includes(r.status)) ??
    records?.find((r) => r.status !== 'succeeded');
  const problem = !enabled
    ? null
    : current?.error
      ? 'I couldn’t verify recent activity. Starting another run could duplicate work.'
      : !records
        ? 'Checking recent activity…'
        : (submission?.result && incompleteLaunch(submission.result)) || pending?.status === 'partial'
          ? 'Only part of the work started. The result is incomplete. Starting again could duplicate paid work.'
          : pending?.status === 'failed'
            ? 'A previous check or measurement failed. Review the failure before starting again.'
            : pending?.status === 'unknown' || (awaiting && submission?.state === 'unknown')
              ? 'The request may have started. I’m checking its status before offering another run.'
              : awaiting || pending
                ? (pending?.kind ?? requested) === 'known_answer'
                  ? 'Checking known answers…'
                  : (pending?.kind ?? requested) === 'measurement'
                    ? 'Measurement submitted. Checking progress…'
                    : 'Checking consistency across repeated attempts…'
                : null;

  async function verify() {
    const signal = active.current?.signal;
    if (!enabled) return true;
    if (!signal || signal.aborted || !records || problem || measurement) return false;
    try {
      const latest = await readActivity(study, signal);
      if (signal.aborted) return false;
      if (JSON.stringify(latest) === JSON.stringify(records)) return true;
    } catch {
      // Pause on a failed or stale preflight. A fresh read cannot authorize a write.
    }
    if (!signal.aborted) setReload((n) => n + 1);
    return false;
  }
  const progress = pending?.kind === 'known_answer' && pending.status === 'running' ? pending.progress : undefined;
  return { known, calibration, measurement, problem, progress, verify, refresh: () => setReload((n) => n + 1) };
}
