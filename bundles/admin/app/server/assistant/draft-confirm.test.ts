import { describe, expect, it } from 'vitest';
import { DRAFT_EXPIRED_ERROR, DRAFT_PROPOSAL_TTL_MS, DRAFT_REPLAY_ERROR, DraftConfirmStore } from './draft-confirm';

describe('DraftConfirmStore (ephemeral HMAC-SHA256 & replay protection)', () => {
  it('verifies a valid proposal exactly once and rejects replay', () => {
    const clock = 1_700_000_000_000;
    const store = new DraftConfirmStore({ now: () => clock });

    const proposal = store.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'sess-123',
      action: 'adopt',
      changeId: 'chg-adopt-1',
      summary: 'Adopt benchmark task foo into suite',
      touchesAccess: false,
      params: { primaryExampleId: 'ex-1', genId: 'gen-1', taskSlug: 'foo', workType: 'bugfix' },
    });

    expect(proposal.action).toBe('adopt');
    expect(proposal.changeId).toBe('chg-adopt-1');
    expect(proposal.touchesAccess).toBe(false);
    expect(Date.parse(proposal.expiresAt)).toBe(clock + DRAFT_PROPOSAL_TTL_MS);

    // First confirmation succeeds.
    const first = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'sess-123');
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.proposal.userId).toBe('alice@example.com');
      expect(first.proposal.changeId).toBe('chg-adopt-1');
      expect(first.proposal.params).toEqual(proposal.params);
    }

    // Second confirmation with the same token (replay) fails.
    const replay = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'sess-123');
    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.status).toBe(409);
    }
  });

  it('rejects confirmation by a different userId or sessionId with 403', () => {
    const store = new DraftConfirmStore();
    const proposal = store.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'sess-1',
      action: 'promote_baseline',
      changeId: 'chg-promote-1',
      summary: 'Promote baseline run',
      touchesAccess: false,
      params: { runId: 'job-123', acceptedOn: '2026-11-30', reason: 'clean pass' },
    });

    const wrongUser = store.verifyDraftProposal(proposal.proposalToken, 'bob@example.com', 'sess-1');
    expect(wrongUser.ok).toBe(false);
    if (!wrongUser.ok) {
      expect(wrongUser.status).toBe(403);
    }

    const wrongSession = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'sess-other');
    expect(wrongSession.ok).toBe(false);
    if (!wrongSession.ok) {
      expect(wrongSession.status).toBe(403);
    }

    // Nonce was NOT consumed by failed checks, so Alice on sess-1 can still confirm once.
    const valid = store.verifyDraftProposal(proposal.proposalToken, 'alice@example.com', 'sess-1');
    expect(valid.ok).toBe(true);
  });

  it('returns HTTP 410 with exact message when expired or when server restarts with a new ephemeral key', () => {
    let clock = 1_700_000_000_000;
    const storeBeforeRestart = new DraftConfirmStore({ now: () => clock });
    const proposal = storeBeforeRestart.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'sess-1',
      action: 'promote_baseline',
      changeId: 'chg-base-1',
      summary: 'Promote run job-123',
      touchesAccess: false,
      params: { runId: 'job-123', acceptedOn: '2026-11-30', reason: 'clean pass' },
    });

    // Simulate app restart (new store -> new random ephemeral HMAC key).
    const storeAfterRestart = new DraftConfirmStore({ now: () => clock });
    const afterRestart = storeAfterRestart.verifyDraftProposal(proposal.proposalToken, 'alice@example.com');
    expect(afterRestart).toEqual({
      ok: false,
      status: 410,
      error: DRAFT_EXPIRED_ERROR,
    });
    expect(afterRestart.ok ? '' : afterRestart.error).toBe(
      'Draft confirmation expired — ask the assistant to propose it again'
    );

    // Advance clock past 10-minute TTL on original store.
    clock += DRAFT_PROPOSAL_TTL_MS + 1;
    const expired = storeBeforeRestart.verifyDraftProposal(proposal.proposalToken, 'alice@example.com');
    expect(expired).toEqual({
      ok: false,
      status: 410,
      error: 'Draft confirmation expired — ask the assistant to propose it again',
    });
  });

  it('rejects tampered payloads and malformed tokens', () => {
    const store = new DraftConfirmStore();
    const proposal = store.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'sess-1',
      action: 'adopt',
      changeId: 'chg-1',
      summary: 'Adopt task',
      touchesAccess: false,
      params: { taskSlug: 'task-a' },
    });

    const [, sig] = proposal.proposalToken.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({
        v: 1,
        nonce: '0123456789abcdef0123456789abcdef',
        userId: 'alice@example.com',
        sessionId: 'sess-1',
        action: 'set_model_service_users',
        changeId: 'chg-forged',
        summary: 'Forged',
        touchesAccess: true,
        params: { principals: ['everyone'] },
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
      'utf8'
    ).toString('base64url');

    const tampered = store.verifyDraftProposal(`${forgedPayload}.${sig}`, 'alice@example.com');
    expect(tampered).toEqual({
      ok: false,
      status: 410,
      error: 'Draft confirmation expired — ask the assistant to propose it again',
    });

    const malformed = store.verifyDraftProposal('not-even-a-token', 'alice@example.com');
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.status).toBe(400);
    }
  });

  it('tracks in-flight confirms: blocks concurrent replay, releases on failure, and consumes on commit', () => {
    const store = new DraftConfirmStore();
    const proposal = store.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'sess-1',
      action: 'adopt',
      changeId: 'chg-inflight',
      summary: 'Adopt task',
      touchesAccess: false,
      params: { primaryExampleId: 'ex-1', genId: 'gen-1' },
    });

    const first = store.beginDraftConfirm(proposal.proposalToken, 'alice@example.com');
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected ok');

    // Concurrent confirm while first is in flight is refused with 409.
    const concurrent = store.beginDraftConfirm(proposal.proposalToken, 'alice@example.com');
    expect(concurrent).toEqual({
      ok: false,
      status: 409,
      error: DRAFT_REPLAY_ERROR,
    });

    // Release on transient failure lets a retry succeed.
    first.release();
    const retry = store.beginDraftConfirm(proposal.proposalToken, 'alice@example.com');
    expect(retry.ok).toBe(true);
    if (!retry.ok) throw new Error('expected retry ok');

    // Commit permanently consumes the nonce.
    retry.commit();
    const afterCommit = store.beginDraftConfirm(proposal.proposalToken, 'alice@example.com');
    expect(afterCommit).toEqual({
      ok: false,
      status: 409,
      error: DRAFT_REPLAY_ERROR,
    });
  });
});
