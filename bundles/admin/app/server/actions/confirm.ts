// Ephemeral server-memory HMAC-SHA256 signer and one-shot verifier for App Actions confirmation.
//
// Security invariants:
// - Ephemeral 256-bit key lives strictly in server memory (never persisted).
// - Every token is bound to { confirm_token_id, clicked_by, action_name, job_key, target_resource,
//   job_id, params_sha256, params_summary, estimated_cost_usd, validated_params, expires_at }.
// - Single-use replay protection: confirming a valid token consumes confirm_token_id so any second use
//   is refused with HTTP 409.
// - Constant-time HMAC verification via crypto.timingSafeEqual.

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  ALLOWED_APP_ACTIONS,
  ALLOWED_EVAL_JOB_KEYS,
  ALLOWED_REASONING_EFFORTS,
  type AppActionName,
  type EvalArmSpec,
  type EvalJobKey,
  type LaunchEvalRunInput,
  type ReasoningEffort,
} from '../../shared/action-types';

export const ACTION_CONFIRM_TTL_MS = 10 * 60 * 1000;
export const ACTION_CONFIRM_EXPIRED_ERROR = 'Action confirmation expired — prepare the action again';
export const ACTION_CONFIRM_REPLAY_ERROR = 'Action confirmation was already used — prepare the action again';
export const ACTION_CONFIRM_USER_MISMATCH_ERROR = 'Action confirmation belongs to a different signed-in user';
export const ACTION_CONFIRM_INVALID_ERROR = 'Invalid action confirmation token';

const MAX_CONSUMED_TOKENS = 10_000;
const VALID_ACTIONS: ReadonlySet<string> = new Set(ALLOWED_APP_ACTIONS);
const VALID_JOB_KEYS: ReadonlySet<string> = new Set(ALLOWED_EVAL_JOB_KEYS);
const VALID_EFFORTS: ReadonlySet<string> = new Set(ALLOWED_REASONING_EFFORTS);
const ARM_KEYS = new Set(['name', 'model', 'skills', 'mcp_servers', 'variant']);

function parseArmSpecs(rawArms: unknown): EvalArmSpec[] | null {
  if (!Array.isArray(rawArms) || rawArms.length > 1) return null;
  const out: EvalArmSpec[] = [];
  for (const item of rawArms) {
    if (!isPlainObject(item) || typeof item.name !== 'string' || !item.name) return null;
    for (const k of Object.keys(item)) {
      if (!ARM_KEYS.has(k)) return null;
      if (typeof item[k] !== 'string') return null;
    }
    const spec: EvalArmSpec = { name: item.name };
    if (typeof item.model === 'string') spec.model = item.model;
    if (typeof item.skills === 'string') spec.skills = item.skills;
    if (typeof item.mcp_servers === 'string') spec.mcp_servers = item.mcp_servers;
    if (typeof item.variant === 'string') spec.variant = item.variant;
    out.push(spec);
  }
  return out;
}

export interface SignActionConfirmInput {
  clicked_by: string;
  action_name: AppActionName;
  job_key: EvalJobKey;
  target_resource: string;
  job_id: string;
  params_sha256: string;
  params_summary: string;
  estimated_cost_usd: number | null;
  validated_params: LaunchEvalRunInput;
}

export interface SignedActionConfirmPayload extends SignActionConfirmInput {
  v: 1;
  confirm_token_id: string;
  expires_at: string;
}

export type ConsumeActionConfirmResult =
  | { ok: true; payload: SignedActionConfirmPayload }
  | { ok: false; status: 400 | 403 | 409 | 410; error: string };

export interface ActionConfirmStoreOptions {
  secret?: Buffer;
  ttlMs?: number;
  now?: () => number;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseSignedPayload(raw: unknown): SignedActionConfirmPayload | null {
  if (!isPlainObject(raw)) return null;
  if (raw.v !== 1) return null;
  if (typeof raw.confirm_token_id !== 'string' || raw.confirm_token_id.length < 16) return null;
  if (typeof raw.clicked_by !== 'string' || !raw.clicked_by.trim()) return null;
  if (typeof raw.action_name !== 'string' || !VALID_ACTIONS.has(raw.action_name)) return null;
  if (typeof raw.job_key !== 'string' || !VALID_JOB_KEYS.has(raw.job_key)) return null;
  if (typeof raw.target_resource !== 'string' || !raw.target_resource.trim()) return null;
  if (typeof raw.job_id !== 'string' || !raw.job_id.trim()) return null;
  if (typeof raw.params_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.params_sha256)) return null;
  if (typeof raw.params_summary !== 'string' || !raw.params_summary.trim()) return null;
  if (
    raw.estimated_cost_usd !== null &&
    (typeof raw.estimated_cost_usd !== 'number' ||
      !Number.isFinite(raw.estimated_cost_usd) ||
      raw.estimated_cost_usd < 0)
  ) {
    return null;
  }
  if (typeof raw.expires_at !== 'string' || Number.isNaN(Date.parse(raw.expires_at))) return null;
  if (!isPlainObject(raw.validated_params)) return null;

  const vp = raw.validated_params;
  const parsedArms = parseArmSpecs(vp.arms);
  if (
    typeof vp.job_key !== 'string' ||
    !VALID_JOB_KEYS.has(vp.job_key) ||
    typeof vp.suite !== 'string' ||
    parsedArms === null ||
    typeof vp.attempts !== 'number' ||
    typeof vp.n_concurrent !== 'number'
  ) {
    return null;
  }
  if (
    vp.reasoning_effort !== undefined &&
    (typeof vp.reasoning_effort !== 'string' || !VALID_EFFORTS.has(vp.reasoning_effort))
  ) {
    return null;
  }

  return {
    v: 1,
    confirm_token_id: raw.confirm_token_id,
    clicked_by: raw.clicked_by,
    action_name: raw.action_name as AppActionName,
    job_key: raw.job_key as EvalJobKey,
    target_resource: raw.target_resource,
    job_id: raw.job_id,
    params_sha256: raw.params_sha256,
    params_summary: raw.params_summary,
    estimated_cost_usd: raw.estimated_cost_usd,
    validated_params: {
      job_key: vp.job_key as EvalJobKey,
      suite: vp.suite,
      arms: parsedArms,
      attempts: vp.attempts,
      n_concurrent: vp.n_concurrent,
      ...(typeof vp.model === 'string' ? { model: vp.model } : {}),
      ...(typeof vp.skills === 'string' ? { skills: vp.skills } : {}),
      ...(typeof vp.mcp_servers === 'string' ? { mcp_servers: vp.mcp_servers } : {}),
      ...(typeof vp.variant === 'string' ? { variant: vp.variant } : {}),
      ...(typeof vp.reasoning_effort === 'string' ? { reasoning_effort: vp.reasoning_effort as ReasoningEffort } : {}),
      ...(typeof vp.reason === 'string' ? { reason: vp.reason } : {}),
      ...(typeof vp.target_part === 'string' ? { target_part: vp.target_part } : {}),
    },
    expires_at: raw.expires_at,
  };
}

export class ActionConfirmStore {
  private readonly secret: Buffer;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly consumedIds = new Set<string>();

  constructor(options: ActionConfirmStoreOptions = {}) {
    this.secret = options.secret ? Buffer.from(options.secret) : randomBytes(32);
    this.ttlMs = options.ttlMs ?? ACTION_CONFIRM_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private signBody(encodedPayload: string): string {
    return createHmac('sha256', this.secret).update(encodedPayload, 'utf8').digest('base64url');
  }

  sign(input: SignActionConfirmInput): {
    confirmToken: string;
    confirmTokenId: string;
    expiresAt: string;
  } {
    const confirmTokenId = randomUUID();
    const expiresAt = new Date(this.now() + this.ttlMs).toISOString();
    const payload: SignedActionConfirmPayload = {
      v: 1,
      confirm_token_id: confirmTokenId,
      clicked_by: input.clicked_by,
      action_name: input.action_name,
      job_key: input.job_key,
      target_resource: input.target_resource,
      job_id: input.job_id,
      params_sha256: input.params_sha256,
      params_summary: input.params_summary,
      estimated_cost_usd: input.estimated_cost_usd,
      validated_params: input.validated_params,
      expires_at: expiresAt,
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = this.signBody(encoded);
    return {
      confirmToken: `${encoded}.${sig}`,
      confirmTokenId,
      expiresAt,
    };
  }

  consume(token: unknown, currentUser: string): ConsumeActionConfirmResult {
    if (typeof token !== 'string') {
      return { ok: false, status: 400, error: ACTION_CONFIRM_INVALID_ERROR };
    }
    const trimmed = token.trim();
    const dotIdx = trimmed.indexOf('.');
    if (dotIdx <= 0 || dotIdx === trimmed.length - 1 || trimmed.indexOf('.', dotIdx + 1) !== -1) {
      return { ok: false, status: 400, error: ACTION_CONFIRM_INVALID_ERROR };
    }

    const encoded = trimmed.slice(0, dotIdx);
    const providedSig = trimmed.slice(dotIdx + 1);
    const expectedSig = this.signBody(encoded);
    const providedBuf = Buffer.from(providedSig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
      return { ok: false, status: 400, error: ACTION_CONFIRM_INVALID_ERROR };
    }

    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    } catch {
      return { ok: false, status: 400, error: ACTION_CONFIRM_INVALID_ERROR };
    }

    const payload = parseSignedPayload(parsedRaw);
    if (!payload) {
      return { ok: false, status: 400, error: ACTION_CONFIRM_INVALID_ERROR };
    }

    if (Date.parse(payload.expires_at) <= this.now()) {
      return { ok: false, status: 410, error: ACTION_CONFIRM_EXPIRED_ERROR };
    }

    if (payload.clicked_by !== currentUser) {
      return { ok: false, status: 403, error: ACTION_CONFIRM_USER_MISMATCH_ERROR };
    }

    if (this.consumedIds.has(payload.confirm_token_id)) {
      return { ok: false, status: 409, error: ACTION_CONFIRM_REPLAY_ERROR };
    }

    if (this.consumedIds.size >= MAX_CONSUMED_TOKENS) {
      const oldest = this.consumedIds.values().next().value;
      if (oldest !== undefined) this.consumedIds.delete(oldest);
    }
    this.consumedIds.add(payload.confirm_token_id);

    return { ok: true, payload };
  }
}
