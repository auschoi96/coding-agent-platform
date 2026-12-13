// Ephemeral server-only HMAC-SHA256 watch tokens for long-running Jobs API status polling.
//
// Why this exists:
// - `cap-evals` is a Serverless SQL warehouse with `auto_stop_mins: 5`.
// - Status endpoints (`GET /api/cc/actions/rejudge/:runId/status` and
//   `GET /api/cc/change-sets/:id/runs/:run`) fetch all live run state from the Databricks Jobs REST API
//   (`runs/get`), which requires NO SQL warehouse. Previously they ran 2 OBO SQL auth queries on every
//   5-20 s poll (60-240 SQL queries per 10 min), keeping the warehouse warm for entire multi-hour runs.
//
// Security invariants:
// - The 256-bit HMAC key is derived strictly server-side (`crypto.randomBytes(32)` in a private field)
//   and is NEVER persisted, logged, exported, or sent to any client.
// - Every token is bound to `(caller_hash, run_id, scope, iat, exp)` where `caller_hash` is a SHA-256
//   digest of the caller's forwarded Databricks Apps identity headers (`x-forwarded-email` /
//   `x-forwarded-preferred-username` / `x-forwarded-user` AND `x-forwarded-access-token` / Bearer).
// - Constant-time verification (`crypto.timingSafeEqual`) is used for both the HMAC signature and
//   `caller_hash`.
// - Negative authorization results are NEVER cached: `WatchTokenStore` holds no cache map at all and
//   only mints a token after a live OBO SQL authorization check succeeds.
// - Missing caller headers, caller mismatch, run mismatch, scope mismatch, or tampered tokens fail
//   closed immediately (`status: 'invalid'`, HTTP 403) without invoking the Jobs API.
// - Expired tokens with a valid signature and matching `(caller_hash, run_id, scope)` return
//   `status: 'expired'` so the route re-verifies authorization via live OBO SQL (every 10 min > 5 min
//   warehouse auto-stop) and mints a fresh token only if the caller is still authorized.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request } from 'express';
import { WATCH_TOKEN_REJECTED_CODE } from '../shared/action-types';

export { WATCH_TOKEN_REJECTED_CODE };
export const WATCH_TOKEN_HEADER = 'x-cap-watch-token';
/** Re-verify OBO SQL authorization every 10 minutes (> 5 min SQL warehouse auto-stop). */
export const WATCH_TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_WATCH_TOKEN_CHARS = 2048;
const ALLOWED_PAYLOAD_KEYS = new Set(['v', 'caller_hash', 'run_id', 'scope', 'iat', 'exp']);

export interface WatchCallerIdentity {
  email: string;
  hasAccessToken: boolean;
  hash: string;
}

export interface WatchTokenPayload {
  v: 1;
  caller_hash: string;
  run_id: string;
  scope: string;
  iat: number;
  exp: number;
}

export interface WatchTokenBinding {
  runId: string;
  scope: string;
}

export interface MintWatchTokenInput extends WatchTokenBinding {
  /** Optional OBO SQL `current_user()` email; if both header email and verifiedUser exist they must match. */
  verifiedUser?: string | null;
}

export type VerifyWatchTokenResult =
  | { status: 'valid'; payload: WatchTokenPayload }
  | { status: 'expired'; payload: WatchTokenPayload }
  | { status: 'invalid'; reason: string };

export interface WatchTokenStoreOptions {
  /** Override 256-bit HMAC key (tests only; defaults to ephemeral `crypto.randomBytes(32)`). */
  secret?: Buffer;
  ttlMs?: number;
  now?: () => number;
}

function extractForwardedEmail(req: Request): string {
  const email = req.header('x-forwarded-email')?.trim();
  if (email) return email.toLowerCase();
  const preferred = req.header('x-forwarded-preferred-username')?.trim();
  if (preferred) return preferred.toLowerCase();
  const user = req.header('x-forwarded-user')?.trim();
  if (user) return user.toLowerCase();
  return '';
}

function extractForwardedAccessToken(req: Request): string {
  const forwarded = req.header('x-forwarded-access-token')?.trim();
  if (forwarded) return forwarded;
  const auth = req.header('authorization')?.trim() ?? '';
  const match = /^Bearer\s+(\S+)$/i.exec(auth);
  return match?.[1] ?? '';
}

/**
 * Derives a deterministic, non-reversible SHA-256 identity hash from the current request's
 * Databricks Apps forwarded OBO access token (required) and optional email/username header.
 * Returns `null` when no access token is present — email-only requests are never accepted
 * for watch token minting or verification.
 */
export function extractWatchCallerIdentity(req: Request): WatchCallerIdentity | null {
  const email = extractForwardedEmail(req);
  const accessToken = extractForwardedAccessToken(req);
  if (!accessToken) return null;
  const tokenDigest = createHash('sha256').update(accessToken, 'utf8').digest('hex');
  const hash = createHash('sha256').update(`cap-watch-caller-v1\0${email}\0${tokenDigest}`, 'utf8').digest('hex');
  return { email, hasAccessToken: true, hash };
}

/**
 * Extracts the raw `X-CAP-Watch-Token` request header if present and non-empty.
 */
export function readWatchTokenHeader(req: Request): string | null {
  const raw = req.header(WATCH_TOKEN_HEADER);
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export class WatchTokenStore {
  readonly #secret: Buffer;
  readonly #ttlMs: number;
  readonly #now: () => number;

  constructor(opts: WatchTokenStoreOptions = {}) {
    if (opts.secret !== undefined) {
      if (!Buffer.isBuffer(opts.secret) || opts.secret.length < 32) {
        throw new Error('WatchTokenStore secret must be a Buffer of at least 32 bytes');
      }
      this.#secret = Buffer.from(opts.secret);
    } else {
      this.#secret = randomBytes(32);
    }
    this.#ttlMs = opts.ttlMs ?? WATCH_TOKEN_TTL_MS;
    this.#now = opts.now ?? Date.now;
  }

  /**
   * Mints a signed read-only watch token after a live OBO SQL authorization check has succeeded.
   * Returns `undefined` if the request lacks forwarded caller identity headers or if the header
   * email disagrees with the verified OBO SQL user.
   */
  mint(req: Request, input: MintWatchTokenInput): string | undefined {
    const identity = extractWatchCallerIdentity(req);
    if (!identity) return undefined;
    const verifiedEmail = typeof input.verifiedUser === 'string' ? input.verifiedUser.trim().toLowerCase() : '';
    if (identity.email && verifiedEmail && identity.email !== verifiedEmail) {
      return undefined;
    }
    const runId = input.runId.trim();
    const scope = input.scope.trim();
    if (!runId || !scope) return undefined;

    const iat = Math.floor(this.#now());
    const payload: WatchTokenPayload = {
      v: 1,
      caller_hash: identity.hash,
      run_id: runId,
      scope,
      iat,
      exp: iat + this.#ttlMs,
    };
    const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sigB64 = createHmac('sha256', this.#secret).update(payloadB64, 'utf8').digest('base64url');
    return `${payloadB64}.${sigB64}`;
  }

  /**
   * Verifies a client-supplied `X-CAP-Watch-Token` against the current request's caller identity,
   * target run ID, and route scope. Never caches failures.
   */
  verify(req: Request, rawToken: string, expected: WatchTokenBinding): VerifyWatchTokenResult {
    if (typeof rawToken !== 'string' || rawToken.length === 0 || rawToken.length > MAX_WATCH_TOKEN_CHARS) {
      return { status: 'invalid', reason: 'malformed watch token' };
    }
    const identity = extractWatchCallerIdentity(req);
    if (!identity) {
      return { status: 'invalid', reason: 'missing caller identity headers' };
    }
    const dot = rawToken.indexOf('.');
    if (dot <= 0 || dot === rawToken.length - 1 || rawToken.indexOf('.', dot + 1) !== -1) {
      return { status: 'invalid', reason: 'malformed watch token format' };
    }
    const payloadB64 = rawToken.slice(0, dot);
    const sigB64 = rawToken.slice(dot + 1);

    const expectedSigB64 = createHmac('sha256', this.#secret).update(payloadB64, 'utf8').digest('base64url');
    if (!constantTimeStringEqual(sigB64, expectedSigB64)) {
      return { status: 'invalid', reason: 'invalid watch token signature' };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    } catch {
      return { status: 'invalid', reason: 'invalid watch token payload' };
    }
    if (!isPlainObject(parsed)) {
      return { status: 'invalid', reason: 'invalid watch token payload' };
    }
    const keys = Object.keys(parsed);
    if (keys.length !== ALLOWED_PAYLOAD_KEYS.size || keys.some((k) => !ALLOWED_PAYLOAD_KEYS.has(k))) {
      return { status: 'invalid', reason: 'unexpected watch token payload fields' };
    }

    const { v, caller_hash, run_id, scope, iat, exp } = parsed;
    if (
      v !== 1 ||
      typeof caller_hash !== 'string' ||
      !/^[0-9a-f]{64}$/.test(caller_hash) ||
      typeof run_id !== 'string' ||
      typeof scope !== 'string' ||
      typeof iat !== 'number' ||
      typeof exp !== 'number' ||
      !Number.isSafeInteger(iat) ||
      !Number.isSafeInteger(exp) ||
      exp <= iat ||
      exp - iat > this.#ttlMs
    ) {
      return { status: 'invalid', reason: 'invalid watch token claims' };
    }

    if (!constantTimeStringEqual(caller_hash, identity.hash)) {
      return { status: 'invalid', reason: 'watch token belongs to a different caller' };
    }
    if (run_id !== expected.runId.trim()) {
      return { status: 'invalid', reason: 'watch token belongs to a different run' };
    }
    if (scope !== expected.scope.trim()) {
      return { status: 'invalid', reason: 'watch token belongs to a different scope' };
    }

    const payload: WatchTokenPayload = { v: 1, caller_hash, run_id, scope, iat, exp };
    if (this.#now() >= exp) {
      return { status: 'expired', payload };
    }
    return { status: 'valid', payload };
  }
}
