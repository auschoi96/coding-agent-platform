// Keep a submitted broker action across route changes in this app visit. Never
// retain a confirmation token, replay a POST or attach results to a new lock.
import {
  environmentGuidance,
  graderBlocker,
  studioLaunchHistory,
  unsettledLaunch,
  type StudioLaunchRecord as LaunchRecord,
} from '../../../shared/studio-launch-history';
import { createVisibilityAwareScheduler, nextMeasureWatchPollDelayMs } from './poll-visibility';
import { useContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { KitContext } from './kit';
import type { ContextView } from './types';
import type { ConfirmActionResponse } from '../../../shared/action-types';
import { protectedQuestions, type StudySpecRevision } from '../../../shared/study-types';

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

class ActivityReadError extends Error {
  readonly status: number;
  constructor(status: number) {
    super('Unable to check recent activity.');
    this.status = status;
  }
}

function activityReadProblem(status: number) {
  if (status === 401) return 'Sign in again and reload this study to check your run. It may still be running.';
  if (status === 403)
    return 'Your account can’t read this study’s run history. Ask a workspace admin to check Studio approver access, then reload this page. Your run may still be active.';
  return 'I couldn’t verify recent activity. Starting another run could duplicate work.';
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
  if (!res.ok) throw new ActivityReadError(res.status);
  const data = studioLaunchHistory.parse(await res.json());
  if (
    data.studyId !== study.study_id ||
    data.revision !== study.revision_num ||
    data.studyLockDigest !== study.study_lock_digest ||
    data.valueCardDigest !== study.value_card_digest
  )
    throw new Error('Study changed.');
  return data;
}

// Only the workspace can resolve an uncertain submit. A successful POST is a tracking
// handle, never a completed check. Do not persist tokens or reissue either POST.
export function useStudyActivity(study: StudySpecRevision, enabled: boolean, phase: 'trust' | 'measurement') {
  const { key, submission } = useStudySubmission(study, phase);
  const [reload, setReload] = useState(0);
  const run = String(submission?.result?.run_id ?? '').replace(/^job-/, '');
  const requested = submission?.kind;
  const protectedCheck = requested === 'known_answer' && phase === 'trust' && protectedQuestions(study.claims_matrix);
  const scope = JSON.stringify([key, enabled, reload, requested, submission?.state, run]);
  const [snapshot, setSnapshot] = useState<{
    scope: string;
    records?: LaunchRecord[];
    checkedAt?: number;
    error?: string;
  }>();
  const active = useRef<AbortController | null>(null);
  // A later empty history cannot clear a previously seen reservation.
  const unresolved = useRef<{ key: string; records: LaunchRecord[] } | null>(null);
  if (!enabled && snapshot) setSnapshot(undefined);
  const { study_id, revision_num, study_lock_digest, value_card_digest } = study;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    let reads = 0;
    let failures = 0;
    let finalReads = 0;
    let unverifiedReads = 0;
    const scheduler = createVisibilityAwareScheduler(() => void check());
    const deadline = setTimeout(
      () => {
        controller.abort();
        scheduler.stop();
        setSnapshot({ scope, error: 'Automatic status checks paused. Check again to see whether the run finished.' });
      },
      // A measurement or calibration can run for four hours before downstream scoring.
      8 * 60 * 60 * 1000
    );
    async function check() {
      try {
        const { launches: records, refusedReservations } = await readActivity(
          { study_id, revision_num, study_lock_digest, value_card_digest },
          signal
        );
        if (signal.aborted) return;
        const expected = records.find((r) => r.kind === requested);
        // A separately confirmed retry can originate in the terminal. Only
        // the server's verified predecessor chain can supersede this tab's ID.
        const replaced = protectedCheck && run && expected?.replacesChecks?.includes(run);
        const waiting = requested && (!expected || (run && run !== expected.runId && !replaced));
        if (waiting && expected?.runId) throw new Error('Another request was recorded.');
        const prior = unresolved.current;
        if (prior?.key === key) {
          for (const priorRecord of prior.records) {
            if (records.some((r) => r.kind === priorRecord.kind)) continue;
            // Only the paired audit outcome can release a pending reservation.
            if (
              priorRecord.status === 'pending' &&
              priorRecord.reservation &&
              refusedReservations?.includes(priorRecord.reservation)
            )
              continue;
            throw new Error('Missing launch receipt.');
          }
        }
        const uncertain = records.some((r) => r.status === 'unknown' || r.status === 'pending');
        unresolved.current = { key, records: records.filter((r) => r.status !== 'succeeded') };
        // Missing dispatch receipts can lag briefly. Only a verified live Job
        // warrants hours of automatic observation. Keep manual checks available.
        if (waiting || uncertain) {
          if (++unverifiedReads >= 6) {
            clearTimeout(deadline);
            scheduler.stop();
            setSnapshot({ scope, error: 'Automatic checks paused. Check again before starting any other work.' });
            return;
          }
        } else unverifiedReads = 0;
        failures = 0;
        setSnapshot({ scope, records, checkedAt: Date.now() });
        if (waiting || uncertain || records.some((r) => r.status === 'running')) {
          // Quiet during long model runs. At the end, shorten the wait for a
          // verified terminal state without polling gateway activity more often.
          const finishing = records.some(
            (r) =>
              (r.calibration ?? r.measurement)?.phase === 'finishing' ||
              (r.progress && r.progress.completed === r.progress.total)
          );
          const scoring = records.some((r) => (r.calibration ?? r.measurement)?.phase === 'scoring');
          finalReads = finishing ? finalReads + 1 : 0;
          reads++;
          const delay =
            finishing && finalReads <= 6 ? 5_000 : finishing || scoring ? 15_000 : nextMeasureWatchPollDelayMs(reads);
          scheduler.schedule(delay);
        } else {
          clearTimeout(deadline);
          scheduler.stop();
        }
      } catch (e) {
        if (signal.aborted) return;
        const status = e instanceof ActivityReadError ? e.status : 0;
        // Retry only transient GET failures. Never repeat a launch, refresh a forbidden
        // request automatically or let the last successful response authorize another run.
        if ((status >= 500 || status === 408 || status === 429 || e instanceof TypeError) && ++failures <= 3) {
          setSnapshot({ scope, error: 'Run status is temporarily unavailable. I’ll check again automatically.' });
          scheduler.schedule(nextMeasureWatchPollDelayMs(failures));
          return;
        }
        clearTimeout(deadline);
        scheduler.stop();
        setSnapshot({ scope, error: activityReadProblem(status) });
      }
    }
    scheduler.runNow();
    return () => {
      controller.abort();
      scheduler.stop();
      clearTimeout(deadline);
    };
  }, [
    scope,
    enabled,
    key,
    phase,
    requested,
    run,
    study_id,
    revision_num,
    study_lock_digest,
    value_card_digest,
    protectedCheck,
  ]);

  const current = enabled && snapshot?.scope === scope ? snapshot : undefined;
  const records = current?.records;
  const known = records?.find((r) => r.kind === 'known_answer');
  const calibration = records?.find((r) => r.kind === 'calibration');
  const measurement = records?.find((r) => r.kind === 'measurement');
  const awaiting = requested && !records?.some((r) => r.kind === requested);
  const pending = records && unsettledLaunch(records);
  const problem = !enabled
    ? null
    : current?.error
      ? current.error
      : !records
        ? 'Checking recent activity…'
        : (submission?.result && incompleteLaunch(submission.result)) || pending?.status === 'partial'
          ? 'Only part of the work started. The result is incomplete. Starting again could duplicate paid work.'
          : pending?.environmentIssue
            ? environmentGuidance(pending.environmentIssue) +
              ' Keep measurement on hold. Reuse the setup after resolving the issue.'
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
                  : calibration || measurement || !known
                    ? null
                    : (graderBlocker(
                        known.grader,
                        new Set(study.claims_matrix?.rows.map((r) => r.task_slug)).size,
                        study.claims_matrix?.sealed_suite_digest
                      ) ?? null);

  async function verify() {
    const signal = active.current?.signal;
    if (!enabled) return true;
    if (!signal || signal.aborted || !records || problem || measurement) return false;
    try {
      const { launches: latest } = await readActivity(study, signal);
      if (signal.aborted) return false;
      // Both reads verified the same user, revision and locks. Display-only
      // observations can lag or disappear without changing a launch receipt.
      if (
        latest.length === records.length &&
        records.every((r) =>
          latest.some(
            (n) =>
              n.kind === r.kind &&
              n.runId === r.runId &&
              n.status === r.status &&
              n.grader?.state === r.grader?.state &&
              n.grader?.references === r.grader?.references
          )
        )
      )
        return true;
    } catch (error) {
      if (!signal.aborted && error instanceof ActivityReadError && (error.status === 401 || error.status === 403)) {
        setSnapshot({ scope, error: activityReadProblem(error.status) });
        return false;
      }
      // Pause on a failed or stale preflight. A fresh read cannot authorize a write.
    }
    if (!signal.aborted) setReload((n) => n + 1);
    return false;
  }
  const progress = pending?.kind === 'known_answer' && pending.status === 'running' ? pending.progress : undefined;
  const liveMeasurement =
    measurement?.status === 'running' &&
    measurement.runId &&
    records?.every((r) => r === measurement || r.status === 'succeeded') &&
    !(submission?.result && incompleteLaunch(submission.result))
      ? {
          runId: measurement.runId,
          details: measurement.measurement,
          checkedAt: current?.checkedAt,
          access: measurement.access,
        }
      : undefined;
  return {
    known,
    calibration,
    measurement,
    liveMeasurement,
    pendingMeasurement:
      !!records &&
      !(submission?.result && incompleteLaunch(submission.result)) &&
      ((pending?.kind === 'measurement' && pending.status === 'pending') ||
        (!pending && awaiting && requested === 'measurement' && submission?.state === 'received')),
    problem,
    progress,
    verify,
    refresh: () => setReload((n) => n + 1),
  };
}
