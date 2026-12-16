// Keep a submitted broker action across route changes in this app visit. Never
// retain a confirmation token, replay a POST or attach results to a new lock.
import { useContext, useSyncExternalStore } from 'react';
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
  function begin(kind: Kind, guided: boolean) {
    if (!user) return () => {};
    if (owner !== null && user !== owner) return null;
    owner = user;
    const prior = entries.get(key);
    if (prior && !(kind === 'calibration' && completedGraderCheck(prior))) return null;
    const entry: Submission = { kind, guided, state: 'pending' };
    update(key, entry);
    return (result?: ConfirmActionResponse, refused = false) => {
      if (entries.get(key) !== entry) return;
      if (refused) update(key);
      else update(key, { kind, guided, result, state: result ? 'received' : 'unknown' });
    };
  }
  function dismiss() {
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
  return { submission, begin, dismiss };
}

export function completedGraderCheck(prior: Submission) {
  return prior.kind === 'known_answer' && prior.result && !incompleteLaunch(prior.result);
}

export function incompleteLaunch(result: ConfirmActionResponse) {
  return Boolean(result.partial_launch || result.failed_children?.length);
}
