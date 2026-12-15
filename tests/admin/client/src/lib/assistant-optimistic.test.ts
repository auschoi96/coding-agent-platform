import { describe, expect, it } from 'vitest';
import type { AssistantSessionSummary, AssistantUsageTotals } from '@app/shared/assistant-types';
import {
  beginOptimisticDelete,
  beginOptimisticUpsert,
  reconcileSessions,
  rollbackOptimisticDelete,
  rollbackOptimisticUpsert,
} from '@/lib/assistant-optimistic';

const USAGE: AssistantUsageTotals = {
  inputTokens: 10,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 5,
  estimatedUsd: null,
  priceStatus: 'unknown',
};

function makeSession(id: string, title = `Title ${id}`): AssistantSessionSummary {
  return {
    sessionId: id,
    title,
    createdAt: '2026-11-30T00:00:00Z',
    updatedAt: '2026-11-30T00:01:00Z',
    expiresAt: '2026-12-07T00:00:00Z',
    usage: USAGE,
  };
}

describe('assistant-optimistic', () => {
  it('optimistically removes target session and rolls back to exact index', () => {
    const s1 = makeSession('s1');
    const s2 = makeSession('s2');
    const s3 = makeSession('s3');

    const { sessions, clearSelection, snapshot } = beginOptimisticDelete([s1, s2, s3], 's2', 's2');
    expect(sessions.map((s) => s.sessionId)).toEqual(['s1', 's3']);
    expect(clearSelection).toBe(true);

    const restored = rollbackOptimisticDelete(sessions, snapshot);
    expect(restored.map((s) => s.sessionId)).toEqual(['s1', 's2', 's3']);
  });

  it('does not clear selection when deleting a non-active session', () => {
    const s1 = makeSession('s1');
    const s2 = makeSession('s2');

    const { sessions, clearSelection, snapshot } = beginOptimisticDelete([s1, s2], 's1', 's2');
    expect(sessions.map((s) => s.sessionId)).toEqual(['s2']);
    expect(clearSelection).toBe(false);
    expect(snapshot.wasActive).toBe(false);
  });

  it('optimistically upserts new and existing sessions and rolls back cleanly', () => {
    const s1 = makeSession('s1', 'First');
    const s2 = makeSession('s2', 'Second');

    // New session upsert + rollback
    const s3 = makeSession('s3', 'Third');
    const upNew = beginOptimisticUpsert([s1, s2], s3);
    expect(upNew.sessions.map((s) => s.sessionId)).toEqual(['s3', 's1', 's2']);
    expect(rollbackOptimisticUpsert(upNew.sessions, upNew.snapshot).map((s) => s.sessionId)).toEqual(['s1', 's2']);

    // Existing session update + rollback to previous index & title
    const s2Updated = makeSession('s2', 'Second updated');
    const upExisting = beginOptimisticUpsert([s1, s2], s2Updated);
    expect(upExisting.sessions.map((s) => s.sessionId)).toEqual(['s2', 's1']);
    expect(upExisting.sessions[0]?.title).toBe('Second updated');

    const rolledBack = rollbackOptimisticUpsert(upExisting.sessions, upExisting.snapshot);
    expect(rolledBack.map((s) => s.sessionId)).toEqual(['s1', 's2']);
    expect(rolledBack[1]?.title).toBe('Second');
  });

  it('reconcileSessions filters out sessions with pending deletes', () => {
    const s1 = makeSession('s1');
    const s2 = makeSession('s2');
    const pending = new Set(['s1']);
    expect(reconcileSessions([s1, s2], pending).map((s) => s.sessionId)).toEqual(['s2']);
  });
});
