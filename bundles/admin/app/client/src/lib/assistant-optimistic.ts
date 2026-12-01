import type { AssistantSessionSummary } from '../../../shared/assistant-types';

export interface OptimisticDeleteSnapshot {
  sessionId: string;
  removed: AssistantSessionSummary | null;
  index: number;
  wasActive: boolean;
}

export interface OptimisticDeleteResult {
  sessions: AssistantSessionSummary[];
  clearSelection: boolean;
  snapshot: OptimisticDeleteSnapshot;
}

export function beginOptimisticDelete(
  sessions: readonly AssistantSessionSummary[],
  targetSessionId: string,
  activeSessionId: string | null
): OptimisticDeleteResult {
  const index = sessions.findIndex((s) => s.sessionId === targetSessionId);
  const removed = index >= 0 ? sessions[index] : null;
  const nextSessions = index >= 0 ? [...sessions.slice(0, index), ...sessions.slice(index + 1)] : [...sessions];
  const wasActive = activeSessionId === targetSessionId;
  return {
    sessions: nextSessions,
    clearSelection: wasActive,
    snapshot: {
      sessionId: targetSessionId,
      removed,
      index,
      wasActive,
    },
  };
}

export function rollbackOptimisticDelete(
  sessions: readonly AssistantSessionSummary[],
  snapshot: OptimisticDeleteSnapshot
): AssistantSessionSummary[] {
  if (!snapshot.removed) return [...sessions];
  if (sessions.some((s) => s.sessionId === snapshot.sessionId)) return [...sessions];
  const insertAt = Math.max(0, Math.min(snapshot.index, sessions.length));
  return [...sessions.slice(0, insertAt), snapshot.removed, ...sessions.slice(insertAt)];
}

export interface OptimisticUpsertSnapshot {
  sessionId: string;
  previous: AssistantSessionSummary | null;
  previousIndex: number;
}

export interface OptimisticUpsertResult {
  sessions: AssistantSessionSummary[];
  snapshot: OptimisticUpsertSnapshot;
}

export function beginOptimisticUpsert(
  sessions: readonly AssistantSessionSummary[],
  entry: AssistantSessionSummary
): OptimisticUpsertResult {
  const previousIndex = sessions.findIndex((s) => s.sessionId === entry.sessionId);
  const previous = previousIndex >= 0 ? sessions[previousIndex] : null;
  const rest = sessions.filter((s) => s.sessionId !== entry.sessionId);
  return {
    sessions: [entry, ...rest],
    snapshot: {
      sessionId: entry.sessionId,
      previous,
      previousIndex,
    },
  };
}

export function rollbackOptimisticUpsert(
  sessions: readonly AssistantSessionSummary[],
  snapshot: OptimisticUpsertSnapshot
): AssistantSessionSummary[] {
  const without = sessions.filter((s) => s.sessionId !== snapshot.sessionId);
  if (!snapshot.previous) return without;
  const insertAt = Math.max(0, Math.min(snapshot.previousIndex, without.length));
  return [...without.slice(0, insertAt), snapshot.previous, ...without.slice(insertAt)];
}

export function reconcileSessions(
  serverSessions: readonly AssistantSessionSummary[],
  pendingDeleteIds: ReadonlySet<string>
): AssistantSessionSummary[] {
  if (pendingDeleteIds.size === 0) return [...serverSessions];
  return serverSessions.filter((s) => !pendingDeleteIds.has(s.sessionId));
}
