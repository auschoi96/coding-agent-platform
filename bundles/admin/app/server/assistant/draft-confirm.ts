// Ephemeral server-memory HMAC-SHA256 signer and one-time verifier for click-to-confirm assistant draft proposals.
//
// Security invariants:
// - Ephemeral 256-bit key lives strictly in server memory (never persisted). An app restart rotates the key and
//   cleanly fails verification with HTTP 410 "Draft confirmation expired — ask the assistant to propose it again".
// - Every proposal is bound to { userId, sessionId, action, changeId, params, expiresAt: now + 10min, nonce }.
// - One-time-use replay protection: confirming a valid token consumes its nonce so any replay is refused.
// - Constant-time HMAC verification via crypto.timingSafeEqual.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { AssistantDraftAction, PendingDraftProposal } from '../../shared/assistant-types';

export const DRAFT_PROPOSAL_TTL_MS = 10 * 60 * 1000;
export const DRAFT_EXPIRED_ERROR = 'Draft confirmation expired — ask the assistant to propose it again';
export const DRAFT_REPLAY_ERROR = 'Draft confirmation was already used — ask the assistant to propose it again';
export const DRAFT_USER_MISMATCH_ERROR = 'Draft confirmation belongs to a different signed-in user';

const VALID_ACTIONS: ReadonlySet<string> = new Set<AssistantDraftAction>(['adopt', 'promote_baseline']);

export interface SignDraftProposalInput {
  userId: string;
  sessionId: string;
  action: AssistantDraftAction;
  changeId: string;
  summary: string;
  touchesAccess: boolean;
  params: Record<string, unknown>;
}

export interface VerifiedDraftProposal {
  userId: string;
  sessionId: string;
  action: AssistantDraftAction;
  changeId: string;
  summary: string;
  touchesAccess: boolean;
  params: Record<string, unknown>;
  expiresAt: string;
}

export type VerifyDraftProposalResult =
  | { ok: true; proposal: VerifiedDraftProposal }
  | { ok: false; status: 400 | 403 | 409 | 410; error: string };

export type BeginDraftConfirmResult =
  | {
      ok: true;
      proposal: VerifiedDraftProposal;
      commit: () => void;
      release: () => void;
    }
  | { ok: false; status: 400 | 403 | 409 | 410; error: string };

interface SignedPayload {
  v: 1;
  nonce: string;
  userId: string;
  sessionId: string;
  action: AssistantDraftAction;
  changeId: string;
  summary: string;
  touchesAccess: boolean;
  params: Record<string, unknown>;
  expiresAt: string;
}

export interface DraftConfirmStoreOptions {
  secret?: Buffer;
  ttlMs?: number;
  now?: () => number;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseSignedPayload(raw: unknown): SignedPayload | null {
  if (!isPlainObject(raw)) return null;
  if (raw.v !== 1) return null;
  if (typeof raw.nonce !== 'string' || raw.nonce.length < 16) return null;
  if (typeof raw.userId !== 'string' || !raw.userId.trim()) return null;
  if (typeof raw.sessionId !== 'string' || !raw.sessionId.trim()) return null;
  if (typeof raw.action !== 'string' || !VALID_ACTIONS.has(raw.action)) return null;
  if (typeof raw.changeId !== 'string' || !raw.changeId.trim()) return null;
  if (typeof raw.summary !== 'string') return null;
  if (typeof raw.touchesAccess !== 'boolean') return null;
  if (!isPlainObject(raw.params)) return null;
  if (typeof raw.expiresAt !== 'string' || Number.isNaN(Date.parse(raw.expiresAt))) return null;
  return {
    v: 1,
    nonce: raw.nonce,
    userId: raw.userId,
    sessionId: raw.sessionId,
    action: raw.action as AssistantDraftAction,
    changeId: raw.changeId,
    summary: raw.summary,
    touchesAccess: raw.touchesAccess,
    params: raw.params,
    expiresAt: raw.expiresAt,
  };
}

export class DraftConfirmStore {
  private readonly secret: Buffer;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly consumedNonces = new Map<string, number>();
  private readonly inFlightNonces = new Set<string>();

  constructor(options: DraftConfirmStoreOptions = {}) {
    this.secret = options.secret ? Buffer.from(options.secret) : randomBytes(32);
    this.ttlMs = options.ttlMs ?? DRAFT_PROPOSAL_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  signDraftProposal(input: SignDraftProposalInput): PendingDraftProposal {
    if (!input.userId.trim()) throw new Error('userId is required to sign a draft proposal');
    if (!input.sessionId.trim()) throw new Error('sessionId is required to sign a draft proposal');
    if (!VALID_ACTIONS.has(input.action)) throw new Error(`Unsupported draft action: ${String(input.action)}`);
    if (!input.changeId.trim()) throw new Error('changeId is required to sign a draft proposal');

    const expiresAt = new Date(this.now() + this.ttlMs).toISOString();
    const payload: SignedPayload = {
      v: 1,
      nonce: randomBytes(16).toString('hex'),
      userId: input.userId,
      sessionId: input.sessionId,
      action: input.action,
      changeId: input.changeId,
      summary: input.summary,
      touchesAccess: input.touchesAccess,
      params: input.params,
      expiresAt,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sigB64 = createHmac('sha256', this.secret).update(payloadB64).digest().toString('base64url');
    return {
      proposalToken: `${payloadB64}.${sigB64}`,
      action: input.action,
      changeId: input.changeId,
      summary: input.summary,
      touchesAccess: input.touchesAccess,
      params: input.params,
      expiresAt,
    };
  }

  beginDraftConfirm(
    proposalToken: string,
    expectedUserId: string,
    expectedSessionId?: string
  ): BeginDraftConfirmResult {
    this.pruneConsumedNonces();
    if (typeof proposalToken !== 'string' || !proposalToken.includes('.')) {
      return { ok: false, status: 400, error: 'Invalid draft confirmation token' };
    }
    const parts = proposalToken.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return { ok: false, status: 400, error: 'Invalid draft confirmation token' };
    }
    const [payloadB64, sigB64] = parts;

    const expectedSig = createHmac('sha256', this.secret).update(payloadB64).digest();
    const actualSig = Buffer.from(sigB64, 'base64url');
    if (actualSig.byteLength !== expectedSig.byteLength || !timingSafeEqual(actualSig, expectedSig)) {
      return { ok: false, status: 410, error: DRAFT_EXPIRED_ERROR };
    }

    let decoded: unknown;
    try {
      decoded = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      return { ok: false, status: 400, error: 'Invalid draft confirmation payload' };
    }

    const payload = parseSignedPayload(decoded);
    if (!payload) {
      return { ok: false, status: 400, error: 'Invalid draft confirmation payload' };
    }

    const expiresMs = Date.parse(payload.expiresAt);
    if (this.now() > expiresMs) {
      return { ok: false, status: 410, error: DRAFT_EXPIRED_ERROR };
    }

    if (payload.userId !== expectedUserId) {
      return { ok: false, status: 403, error: DRAFT_USER_MISMATCH_ERROR };
    }
    if (expectedSessionId !== undefined && payload.sessionId !== expectedSessionId) {
      return { ok: false, status: 403, error: 'Draft confirmation belongs to a different session' };
    }

    if (this.consumedNonces.has(payload.nonce)) {
      return { ok: false, status: 409, error: DRAFT_REPLAY_ERROR };
    }
    if (this.inFlightNonces.has(payload.nonce)) {
      return { ok: false, status: 409, error: DRAFT_REPLAY_ERROR };
    }

    // Reserve nonce while launch is in flight so concurrent confirms cannot double-launch.
    this.inFlightNonces.add(payload.nonce);
    let settled = false;

    const commit = () => {
      if (settled) return;
      settled = true;
      this.inFlightNonces.delete(payload.nonce);
      this.consumedNonces.set(payload.nonce, expiresMs);
    };

    const release = () => {
      if (settled) return;
      settled = true;
      this.inFlightNonces.delete(payload.nonce);
    };

    return {
      ok: true,
      proposal: {
        userId: payload.userId,
        sessionId: payload.sessionId,
        action: payload.action,
        changeId: payload.changeId,
        summary: payload.summary,
        touchesAccess: payload.touchesAccess,
        params: payload.params,
        expiresAt: payload.expiresAt,
      },
      commit,
      release,
    };
  }

  verifyDraftProposal(
    proposalToken: string,
    expectedUserId: string,
    expectedSessionId?: string
  ): VerifyDraftProposalResult {
    const started = this.beginDraftConfirm(proposalToken, expectedUserId, expectedSessionId);
    if (!started.ok) {
      return started;
    }
    started.commit();
    return { ok: true, proposal: started.proposal };
  }

  private pruneConsumedNonces(): void {
    const t = this.now();
    for (const [nonce, expiresMs] of this.consumedNonces.entries()) {
      if (t > expiresMs) {
        this.consumedNonces.delete(nonce);
      }
    }
  }
}

const defaultStore = new DraftConfirmStore();

export function signDraftProposal(input: SignDraftProposalInput): PendingDraftProposal {
  return defaultStore.signDraftProposal(input);
}

export function verifyDraftProposal(
  proposalToken: string,
  expectedUserId: string,
  expectedSessionId?: string
): VerifyDraftProposalResult {
  return defaultStore.verifyDraftProposal(proposalToken, expectedUserId, expectedSessionId);
}
