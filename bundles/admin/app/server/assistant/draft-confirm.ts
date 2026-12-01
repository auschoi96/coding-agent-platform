// Ephemeral server-memory HMAC-SHA256 signer and one-time verifier for click-to-confirm assistant draft proposals.
//
// Security invariants:
// - Ephemeral 256-bit key lives strictly in server memory (never persisted). An app restart rotates the key and
//   cleanly fails verification with HTTP 410 "Draft confirmation expired — ask the assistant to propose it again".
// - Every proposal is bound to { userId, sessionId, action, changeId, params, expiresAt: now + 10min, nonce }.
// - One-time-use replay protection: confirming a valid token consumes its nonce so any replay is refused.
// - Constant-time HMAC verification via crypto.timingSafeEqual.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type {
  AssistantDraftAction,
  InputEditDiffLine,
  InputEditOpName,
  PendingDraftProposal,
} from '../../shared/assistant-types';
import { MAX_EDITS_BYTES, SHA256_RE } from '../input-edits';

export const DRAFT_PROPOSAL_TTL_MS = 10 * 60 * 1000;
export const DRAFT_EXPIRED_ERROR = 'Draft confirmation expired — ask the assistant to propose it again';
export const DRAFT_REPLAY_ERROR = 'Draft confirmation was already used — ask the assistant to propose it again';
export const DRAFT_USER_MISMATCH_ERROR = 'Draft confirmation belongs to a different signed-in user';
export const DRAFT_FALLBACK_ACK_REQUIRED_ERROR =
  'Explicit fallback compatibility acknowledgement (acknowledgedFallbackCompatibility: true) is required when fallback_model is set';

const VALID_ACTIONS: ReadonlySet<string> = new Set<AssistantDraftAction>([
  'adopt',
  'promote_baseline',
  'edit_inputs',
  'set_harness_models',
  'add_model_service',
  'rollback_part',
]);
const VALID_EDIT_OPS: ReadonlySet<string> = new Set<InputEditOpName>(['set', 'delete', 'add_unique', 'remove']);

function isInputEditAction(action: AssistantDraftAction): boolean {
  return (
    action === 'edit_inputs' ||
    action === 'set_harness_models' ||
    action === 'add_model_service' ||
    action === 'rollback_part'
  );
}

export interface SignDraftProposalInput {
  userId: string;
  sessionId: string;
  action: AssistantDraftAction;
  displayAction?: string;
  changeId: string;
  summary: string;
  touchesAccess: boolean;
  params: Record<string, unknown>;
  editsJson?: string;
  installedDigest?: string;
  baseRelease?: string;
  diffLines?: InputEditDiffLine[];
  kitYamlHasComments?: boolean;
  warnings?: string[];
  hasInvisibleUnicode?: boolean;
  requiresFallbackCompatibilityAck?: boolean;
}

export interface VerifiedDraftProposal {
  userId: string;
  sessionId: string;
  action: AssistantDraftAction;
  displayAction?: string;
  changeId: string;
  summary: string;
  touchesAccess: boolean;
  params: Record<string, unknown>;
  editsJson?: string;
  installedDigest?: string;
  baseRelease?: string;
  diffLines?: InputEditDiffLine[];
  kitYamlHasComments?: boolean;
  warnings?: string[];
  hasInvisibleUnicode?: boolean;
  requiresFallbackCompatibilityAck?: boolean;
  expiresAt: string;
}

export interface ConfirmDraftOptions {
  acknowledgedFallbackCompatibility?: unknown;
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
  displayAction?: string;
  changeId: string;
  summary: string;
  touchesAccess: boolean;
  params: Record<string, unknown>;
  editsJson?: string;
  installedDigest?: string;
  baseRelease?: string;
  diffLines?: InputEditDiffLine[];
  kitYamlHasComments?: boolean;
  warnings?: string[];
  hasInvisibleUnicode?: boolean;
  requiresFallbackCompatibilityAck?: boolean;
  expiresAt: string;
}

function hasFallbackModelInAddService(editsJson: string | undefined, params: Record<string, unknown>): boolean {
  const fromParams = params.fallbackModel ?? params.fallback_model;
  if (typeof fromParams === 'string' && fromParams.trim().length > 0) {
    return true;
  }
  if (typeof editsJson === 'string' && editsJson.trim()) {
    try {
      const parsed: unknown = JSON.parse(editsJson);
      if (isPlainObject(parsed)) {
        const fb = parsed.fallback_model ?? parsed.fallbackModel;
        if (typeof fb === 'string' && fb.trim().length > 0) return true;
      }
    } catch {
      // Handled by JSON validation elsewhere.
    }
  }
  return false;
}

export interface DraftConfirmStoreOptions {
  secret?: Buffer;
  ttlMs?: number;
  now?: () => number;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseDiffLines(raw: unknown): InputEditDiffLine[] | null {
  if (!Array.isArray(raw)) return null;
  const out: InputEditDiffLine[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return null;
    if (typeof item.file !== 'string' || !item.file.trim()) return null;
    if (typeof item.path !== 'string' || !item.path.trim()) return null;
    if (typeof item.op !== 'string' || !VALID_EDIT_OPS.has(item.op)) return null;
    if (typeof item.accessImpact !== 'boolean') return null;
    if (!Object.prototype.hasOwnProperty.call(item, 'oldValue')) return null;
    if (!Object.prototype.hasOwnProperty.call(item, 'newValue')) return null;
    out.push({
      file: item.file,
      path: item.path,
      op: item.op as InputEditOpName,
      oldValue: item.oldValue,
      newValue: item.newValue,
      accessImpact: item.accessImpact,
    });
  }
  return out;
}

function parseSignedPayload(raw: unknown): SignedPayload | null {
  if (!isPlainObject(raw)) return null;
  if (raw.v !== 1) return null;
  if (typeof raw.nonce !== 'string' || raw.nonce.length < 16) return null;
  if (typeof raw.userId !== 'string' || !raw.userId.trim()) return null;
  if (typeof raw.sessionId !== 'string' || !raw.sessionId.trim()) return null;
  if (typeof raw.action !== 'string' || !VALID_ACTIONS.has(raw.action)) return null;
  if (raw.displayAction !== undefined && (typeof raw.displayAction !== 'string' || !raw.displayAction.trim())) {
    return null;
  }
  if (typeof raw.changeId !== 'string' || !raw.changeId.trim()) return null;
  if (typeof raw.summary !== 'string') return null;
  if (typeof raw.touchesAccess !== 'boolean') return null;
  if (!isPlainObject(raw.params)) return null;
  if (typeof raw.expiresAt !== 'string' || Number.isNaN(Date.parse(raw.expiresAt))) return null;

  const action = raw.action as AssistantDraftAction;
  let editsJson: string | undefined;
  let installedDigest: string | undefined;
  let baseRelease: string | undefined;
  let diffLines: InputEditDiffLine[] | undefined;
  let kitYamlHasComments: boolean | undefined;
  let warnings: string[] | undefined;
  let hasInvisibleUnicode: boolean | undefined;
  let requiresFallbackCompatibilityAck: boolean | undefined;

  if (raw.editsJson !== undefined) {
    if (typeof raw.editsJson !== 'string' || !raw.editsJson.trim()) return null;
    if (Buffer.byteLength(raw.editsJson, 'utf8') > MAX_EDITS_BYTES) return null;
    editsJson = raw.editsJson;
  }
  if (raw.installedDigest !== undefined) {
    if (typeof raw.installedDigest !== 'string') return null;
    if (raw.installedDigest !== '' && !SHA256_RE.test(raw.installedDigest)) return null;
    installedDigest = raw.installedDigest;
  }
  if (raw.baseRelease !== undefined) {
    if (typeof raw.baseRelease !== 'string' || !SHA256_RE.test(raw.baseRelease)) return null;
    baseRelease = raw.baseRelease;
  }
  if (raw.diffLines !== undefined) {
    const parsedDiff = parseDiffLines(raw.diffLines);
    if (!parsedDiff) return null;
    diffLines = parsedDiff;
  }
  if (raw.kitYamlHasComments !== undefined) {
    if (typeof raw.kitYamlHasComments !== 'boolean') return null;
    kitYamlHasComments = raw.kitYamlHasComments;
  }
  if (raw.warnings !== undefined) {
    if (!Array.isArray(raw.warnings) || !raw.warnings.every((w) => typeof w === 'string')) return null;
    warnings = raw.warnings;
  }
  if (raw.hasInvisibleUnicode !== undefined) {
    if (typeof raw.hasInvisibleUnicode !== 'boolean') return null;
    hasInvisibleUnicode = raw.hasInvisibleUnicode;
  }
  if (raw.requiresFallbackCompatibilityAck !== undefined) {
    if (typeof raw.requiresFallbackCompatibilityAck !== 'boolean') return null;
    requiresFallbackCompatibilityAck = raw.requiresFallbackCompatibilityAck;
  }

  if (isInputEditAction(action)) {
    if (!editsJson || !installedDigest || !baseRelease || !diffLines || diffLines.length === 0) {
      return null;
    }
    if (kitYamlHasComments === undefined) {
      return null;
    }
  }
  if (action === 'add_model_service' && hasFallbackModelInAddService(editsJson, raw.params)) {
    if (requiresFallbackCompatibilityAck !== true) {
      return null;
    }
  }

  return {
    v: 1,
    nonce: raw.nonce,
    userId: raw.userId,
    sessionId: raw.sessionId,
    action,
    ...(raw.displayAction !== undefined ? { displayAction: raw.displayAction } : {}),
    changeId: raw.changeId,
    summary: raw.summary,
    touchesAccess: raw.touchesAccess,
    params: raw.params,
    ...(editsJson !== undefined ? { editsJson } : {}),
    ...(installedDigest !== undefined ? { installedDigest } : {}),
    ...(baseRelease !== undefined ? { baseRelease } : {}),
    ...(diffLines !== undefined ? { diffLines } : {}),
    ...(kitYamlHasComments !== undefined ? { kitYamlHasComments } : {}),
    ...(warnings !== undefined ? { warnings } : {}),
    ...(hasInvisibleUnicode !== undefined ? { hasInvisibleUnicode } : {}),
    ...(requiresFallbackCompatibilityAck !== undefined ? { requiresFallbackCompatibilityAck } : {}),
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

    if (isInputEditAction(input.action)) {
      if (typeof input.editsJson !== 'string' || !input.editsJson.trim()) {
        throw new Error(`editsJson is required to sign a ${input.action} proposal`);
      }
      if (Buffer.byteLength(input.editsJson, 'utf8') > MAX_EDITS_BYTES) {
        throw new Error(`editsJson exceeds maximum size of ${MAX_EDITS_BYTES} bytes`);
      }
      if (typeof input.baseRelease !== 'string' || !SHA256_RE.test(input.baseRelease)) {
        throw new Error(`baseRelease SHA-256 is required to sign a ${input.action} proposal`);
      }
      if (typeof input.installedDigest !== 'string' || !SHA256_RE.test(input.installedDigest)) {
        throw new Error(`installedDigest SHA-256 is required to sign a ${input.action} proposal`);
      }
      if (!Array.isArray(input.diffLines) || input.diffLines.length === 0) {
        throw new Error(`non-empty diffLines are required to sign a ${input.action} proposal`);
      }
      if (typeof input.kitYamlHasComments !== 'boolean') {
        throw new Error(`kitYamlHasComments boolean is required to sign a ${input.action} proposal`);
      }
    }

    const hasFallback =
      input.action === 'add_model_service' && hasFallbackModelInAddService(input.editsJson, input.params);
    if (hasFallback && input.requiresFallbackCompatibilityAck === false) {
      throw new Error(
        'add_model_service proposals with fallback_model must set requiresFallbackCompatibilityAck: true'
      );
    }
    const requiresFallbackCompatibilityAck = hasFallback ? true : input.requiresFallbackCompatibilityAck;

    const expiresAt = new Date(this.now() + this.ttlMs).toISOString();
    const payload: SignedPayload = {
      v: 1,
      nonce: randomBytes(16).toString('hex'),
      userId: input.userId,
      sessionId: input.sessionId,
      action: input.action,
      ...(input.displayAction ? { displayAction: input.displayAction } : {}),
      changeId: input.changeId,
      summary: input.summary,
      touchesAccess: input.touchesAccess,
      params: input.params,
      ...(input.editsJson !== undefined ? { editsJson: input.editsJson } : {}),
      ...(input.installedDigest !== undefined ? { installedDigest: input.installedDigest } : {}),
      ...(input.baseRelease !== undefined ? { baseRelease: input.baseRelease } : {}),
      ...(input.diffLines !== undefined ? { diffLines: input.diffLines } : {}),
      ...(input.kitYamlHasComments !== undefined ? { kitYamlHasComments: input.kitYamlHasComments } : {}),
      ...(input.warnings !== undefined ? { warnings: input.warnings } : {}),
      ...(input.hasInvisibleUnicode !== undefined ? { hasInvisibleUnicode: input.hasInvisibleUnicode } : {}),
      ...(requiresFallbackCompatibilityAck !== undefined ? { requiresFallbackCompatibilityAck } : {}),
      expiresAt,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sigB64 = createHmac('sha256', this.secret).update(payloadB64).digest().toString('base64url');
    return {
      proposalToken: `${payloadB64}.${sigB64}`,
      action: input.action,
      ...(input.displayAction ? { displayAction: input.displayAction } : {}),
      changeId: input.changeId,
      summary: input.summary,
      touchesAccess: input.touchesAccess,
      params: input.params,
      ...(input.diffLines !== undefined ? { diffLines: input.diffLines } : {}),
      ...(input.kitYamlHasComments !== undefined ? { kitYamlHasComments: input.kitYamlHasComments } : {}),
      ...(input.warnings !== undefined ? { warnings: input.warnings } : {}),
      ...(input.hasInvisibleUnicode !== undefined ? { hasInvisibleUnicode: input.hasInvisibleUnicode } : {}),
      ...(requiresFallbackCompatibilityAck !== undefined ? { requiresFallbackCompatibilityAck } : {}),
      ...(input.installedDigest !== undefined ? { installedDigest: input.installedDigest } : {}),
      ...(input.baseRelease !== undefined ? { baseRelease: input.baseRelease } : {}),
      expiresAt,
    };
  }

  beginDraftConfirm(
    proposalToken: string,
    expectedUserId: string,
    expectedSessionId?: string,
    options?: ConfirmDraftOptions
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
    if (payload.requiresFallbackCompatibilityAck === true && options?.acknowledgedFallbackCompatibility !== true) {
      return { ok: false, status: 400, error: DRAFT_FALLBACK_ACK_REQUIRED_ERROR };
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
        ...(payload.displayAction !== undefined ? { displayAction: payload.displayAction } : {}),
        changeId: payload.changeId,
        summary: payload.summary,
        touchesAccess: payload.touchesAccess,
        params: payload.params,
        ...(payload.editsJson !== undefined ? { editsJson: payload.editsJson } : {}),
        ...(payload.installedDigest !== undefined ? { installedDigest: payload.installedDigest } : {}),
        ...(payload.baseRelease !== undefined ? { baseRelease: payload.baseRelease } : {}),
        ...(payload.diffLines !== undefined ? { diffLines: payload.diffLines } : {}),
        ...(payload.kitYamlHasComments !== undefined ? { kitYamlHasComments: payload.kitYamlHasComments } : {}),
        ...(payload.warnings !== undefined ? { warnings: payload.warnings } : {}),
        ...(payload.hasInvisibleUnicode !== undefined ? { hasInvisibleUnicode: payload.hasInvisibleUnicode } : {}),
        ...(payload.requiresFallbackCompatibilityAck !== undefined
          ? { requiresFallbackCompatibilityAck: payload.requiresFallbackCompatibilityAck }
          : {}),
        expiresAt: payload.expiresAt,
      },
      commit,
      release,
    };
  }

  verifyDraftProposal(
    proposalToken: string,
    expectedUserId: string,
    expectedSessionId?: string,
    options?: ConfirmDraftOptions
  ): VerifyDraftProposalResult {
    const started = this.beginDraftConfirm(proposalToken, expectedUserId, expectedSessionId, options);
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
  expectedSessionId?: string,
  options?: ConfirmDraftOptions
): VerifyDraftProposalResult {
  return defaultStore.verifyDraftProposal(proposalToken, expectedUserId, expectedSessionId, options);
}
