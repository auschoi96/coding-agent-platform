// OBO SQL persistence for In-App Kit Assistant conversations against <catalog>.cap_assistant.assistant_sessions_v1.
//
// Security invariants:
// - Every SQL query runs strictly as the signed-in user (OBO) and filters
//   `WHERE owner_user = current_user() AND expires_at > current_timestamp() AND NOT deleted`
//   (expired sessions are hidden on read; Delete conversation removes the row, while Delta keeps history until VACUUM).
// - On read/resume, verifies the Delta commit author (`_metadata.row_commit_version` joined to `DESCRIBE HISTORY`)
//   matches `current_user()`. Any row committed by a different user (e.g. via direct SQL INSERT) is dropped and flagged.
// - formatReplayedHistory() wraps every replayed turn in `<untrusted_data source="prior_session_turn">`, bounded to
//   the last 20 turns and <= 32 KB total.

import { createHash } from 'node:crypto';
import type {
  AssistantMessage,
  AssistantSessionDetail,
  AssistantSessionSummary,
  AssistantUsageTotals,
} from '../../shared/assistant-types';
import { PLAIN_CATALOG_RE } from '../install-record';
import { wrapUntrustedData } from './hooks';

export const ASSISTANT_SESSIONS_TABLE = 'cap_assistant.assistant_sessions_v1';
export const SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const REPLAY_MAX_TURNS = 20;
export const REPLAY_MAX_BYTES = 32_768;
const MAX_TITLE_CHARS = 200;
const MAX_MESSAGES_JSON_BYTES = 512_000;

export type AssistantSqlCell = string | null;
export type AssistantSqlRunner = (statement: string, params?: Record<string, string>) => Promise<AssistantSqlCell[][]>;

export interface SessionStoreDeps {
  catalog: string;
  runSql: AssistantSqlRunner;
  now?: () => number;
}

export interface ListSessionsOptions {
  limit?: number;
}

export interface ListSessionsResult {
  sessions: AssistantSessionSummary[];
  droppedTamperedCount: number;
}

export interface GetSessionResult {
  session: AssistantSessionDetail | null;
  tampered: boolean;
  snapshot?: SessionSnapshot;
}

// Only the opaque version crosses the API. The write conditions come from
// the authenticated SQL read, never from a caller-supplied owner or hash.
export interface SessionSnapshot {
  sessionId: string;
  owner: string;
  updatedAt: string;
  expiresAtMs: number;
  messagesDigest: string;
  version: string;
}

export interface SaveSessionInput {
  sessionId: string;
  previous?: SessionSnapshot;
  title: string;
  createdAt: string;
  messages: AssistantMessage[];
  usage: AssistantUsageTotals;
}

export interface FormattedReplayHistory {
  text: string;
  includedTurns: number;
  truncated: boolean;
}

function sessionsTableName(catalog: string): string {
  if (!PLAIN_CATALOG_RE.test(catalog)) {
    throw new Error(`Invalid catalog name for assistant sessions: ${catalog || '(empty)'}`);
  }
  return `${catalog}.${ASSISTANT_SESSIONS_TABLE}`;
}

function assertValidSessionId(sessionId: string): void {
  if (!SESSION_ID_RE.test(sessionId)) {
    throw new Error('sessionId must match ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$');
  }
}

function normalizeUser(user: string | null | undefined): string {
  return (user ?? '').trim().toLowerCase();
}

function parseNonNegInt(raw: AssistantSqlCell | undefined): number {
  if (raw === null || raw === undefined || raw === '') return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseMessagesJson(raw: AssistantSqlCell | undefined, strict: boolean): AssistantMessage[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  if (strict && (parsed.length % 2 !== 0 || Buffer.byteLength(raw, 'utf8') > MAX_MESSAGES_JSON_BYTES)) return [];
  const messages: AssistantMessage[] = [];
  const ids = new Set<string>();
  for (const item of parsed) {
    // Studio continuation needs intact pairs. Never replay a partial parse
    // or fabricate a message ID to satisfy an expected last reply.
    if (strict) {
      if (
        !isPlainObject(item) ||
        item.role !== (messages.length % 2 === 0 ? 'user' : 'assistant') ||
        typeof item.text !== 'string' ||
        (item.role === 'user' && !item.text.trim()) ||
        typeof item.id !== 'string' ||
        !SESSION_ID_RE.test(item.id) ||
        ids.has(item.id)
      )
        return [];
      ids.add(item.id);
    }
    if (!isPlainObject(item)) continue;
    const role = item.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const id = typeof item.id === 'string' && item.id ? item.id : `msg-${messages.length + 1}`;
    const text = typeof item.text === 'string' ? item.text : '';
    const createdAt = typeof item.createdAt === 'string' ? item.createdAt : '';
    messages.push({
      id,
      role,
      text,
      createdAt,
    });
  }
  return messages;
}

function sanitizeTitle(title: string): string {
  let out = '';
  for (let i = 0; i < title.length; i++) {
    const code = title.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += ' ';
    } else if (code >= 0x20 && code !== 0x7f) {
      out += title[i];
    }
  }
  const trimmed = out.trim();
  return (trimmed || 'New chat').slice(0, MAX_TITLE_CHARS);
}

function buildUsageFromRow(
  inTok: AssistantSqlCell,
  cacheTok: AssistantSqlCell,
  outTok: AssistantSqlCell
): AssistantUsageTotals {
  return {
    inputTokens: parseNonNegInt(inTok),
    cacheCreationTokens: 0,
    cacheReadTokens: parseNonNegInt(cacheTok),
    outputTokens: parseNonNegInt(outTok),
    estimatedUsd: null,
    priceStatus: 'unknown',
  };
}

function buildCommitAuthorMap(historyRows: AssistantSqlCell[][]): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of historyRows) {
    const version = row[0];
    const userName = row[1];
    if (typeof version === 'string' && version.trim() && typeof userName === 'string' && userName.trim()) {
      map.set(version.trim(), userName.trim());
    }
  }
  return map;
}

function isCommitAuthorTrusted(
  commitVersion: AssistantSqlCell | undefined,
  currentUser: AssistantSqlCell | undefined,
  commitAuthors: Map<string, string>
): boolean {
  const me = normalizeUser(currentUser);
  if (!me) return false;
  if (typeof commitVersion !== 'string' || !commitVersion.trim()) return false;
  const author = commitAuthors.get(commitVersion.trim());
  if (!author) return false;
  return normalizeUser(author) === me;
}

export async function listSessions(
  deps: SessionStoreDeps,
  opts: ListSessionsOptions = {}
): Promise<ListSessionsResult> {
  const table = sessionsTableName(deps.catalog);
  const limit = Math.max(1, Math.min(100, Math.floor(opts.limit ?? 50)));
  const nowMs = (deps.now ?? (() => Date.now()))();

  const [rows, histRows] = await Promise.all([
    deps.runSql(
      'SELECT session_id, title, CAST(created_at AS STRING), CAST(updated_at AS STRING), CAST(expires_at AS STRING), ' +
        'CAST(total_input_tokens AS STRING), CAST(total_cache_read_tokens AS STRING), CAST(total_output_tokens AS STRING), ' +
        'CAST(_metadata.row_commit_version AS STRING), current_user() ' +
        'FROM IDENTIFIER(:tbl) ' +
        'WHERE owner_user = current_user() AND expires_at > current_timestamp() AND NOT deleted ' +
        `ORDER BY updated_at DESC LIMIT ${limit}`,
      { tbl: table }
    ),
    deps.runSql(`SELECT CAST(version AS STRING), userName FROM (DESCRIBE HISTORY ${table})`),
  ]);

  const commitAuthors = buildCommitAuthorMap(histRows);
  const sessions: AssistantSessionSummary[] = [];
  let droppedTamperedCount = 0;

  for (const row of rows) {
    const [sessionId, title, createdAt, updatedAt, expiresAt, inTok, cacheTok, outTok, commitVersion, currentUser] =
      row;
    if (!isCommitAuthorTrusted(commitVersion, currentUser, commitAuthors)) {
      droppedTamperedCount += 1;
      continue;
    }
    const expStr = String(expiresAt ?? '');
    const expMs = Date.parse(expStr);
    if (!Number.isNaN(expMs) && expMs <= nowMs) {
      continue;
    }
    sessions.push({
      sessionId: String(sessionId ?? ''),
      title: String(title ?? 'New chat'),
      createdAt: String(createdAt ?? ''),
      updatedAt: String(updatedAt ?? ''),
      expiresAt: expStr,
      usage: buildUsageFromRow(inTok, cacheTok, outTok),
    });
  }

  return { sessions, droppedTamperedCount };
}

export async function getSession(
  deps: SessionStoreDeps,
  sessionId: string,
  studioUser?: string
): Promise<GetSessionResult> {
  assertValidSessionId(sessionId);
  const table = sessionsTableName(deps.catalog);

  const [rows, histRows] = await Promise.all([
    deps.runSql(
      'SELECT session_id, title, CAST(created_at AS STRING), CAST(updated_at AS STRING), CAST(expires_at AS STRING), ' +
        'messages_json, CAST(total_input_tokens AS STRING), CAST(total_cache_read_tokens AS STRING), ' +
        'CAST(total_output_tokens AS STRING), CAST(_metadata.row_commit_version AS STRING), current_user() ' +
        'FROM IDENTIFIER(:tbl) ' +
        'WHERE session_id = :sid AND owner_user = current_user() AND expires_at > current_timestamp() AND NOT deleted ' +
        'LIMIT 2',
      { tbl: table, sid: sessionId }
    ),
    deps.runSql(`SELECT CAST(version AS STRING), userName FROM (DESCRIBE HISTORY ${table})`),
  ]);

  const row = rows[0];
  if (!row) {
    return { session: null, tampered: false };
  }

  const [
    sid,
    title,
    createdAt,
    updatedAt,
    expiresAt,
    messagesJson,
    inTok,
    cacheTok,
    outTok,
    commitVersion,
    currentUser,
  ] = row;
  const commitAuthors = buildCommitAuthorMap(histRows);

  const strict = studioUser !== undefined;
  if (
    rows.length !== 1 ||
    sid !== sessionId ||
    !currentUser ||
    !isCommitAuthorTrusted(commitVersion, currentUser, commitAuthors) ||
    (strict && normalizeUser(currentUser) !== normalizeUser(studioUser))
  ) {
    return { session: null, tampered: true };
  }

  const expStr = String(expiresAt ?? '');
  const expMs = Date.parse(expStr);
  if (!Number.isFinite(expMs) || expMs <= (deps.now ?? Date.now)()) {
    return { session: null, tampered: false };
  }
  const messages = parseMessagesJson(messagesJson, strict);
  if (strict && (!messages.length || !createdAt || !updatedAt)) return { session: null, tampered: true };
  const messagesDigest = createHash('sha256')
    .update(messagesJson ?? '')
    .digest('hex');
  const version = createHash('sha256')
    .update(JSON.stringify([sid, currentUser, commitVersion, createdAt, updatedAt, messagesDigest]))
    .digest('hex');

  return {
    snapshot: {
      sessionId,
      owner: currentUser,
      updatedAt: updatedAt ?? '',
      expiresAtMs: expMs,
      messagesDigest,
      version,
    },
    session: {
      sessionId,
      title: String(title ?? 'New chat'),
      createdAt: String(createdAt ?? ''),
      updatedAt: String(updatedAt ?? ''),
      expiresAt: expStr,
      usage: buildUsageFromRow(inTok, cacheTok, outTok),
      messages,
    },
    tampered: false,
  };
}

export async function saveSession(deps: SessionStoreDeps, input: SaveSessionInput): Promise<void> {
  assertValidSessionId(input.sessionId);
  const table = sessionsTableName(deps.catalog);
  const title = sanitizeTitle(input.title);
  const serialized = JSON.stringify(
    input.messages.map((m) => ({
      id: m.id,
      role: m.role,
      text: m.text,
      createdAt: m.createdAt,
    }))
  );
  if (Buffer.byteLength(serialized, 'utf8') > MAX_MESSAGES_JSON_BYTES) {
    throw new Error(`Session transcript exceeds maximum size of ${MAX_MESSAGES_JSON_BYTES} bytes`);
  }

  const createdIso = Number.isNaN(Date.parse(input.createdAt)) ? new Date().toISOString() : input.createdAt;
  const inTok = String(Math.max(0, Math.floor(input.usage.inputTokens)));
  const cacheTok = String(Math.max(0, Math.floor(input.usage.cacheReadTokens)));
  const outTok = String(Math.max(0, Math.floor(input.usage.outputTokens)));

  // A continuation can only update the live row read before the model ran.
  // No insert on delete, no revival on expiry, and no last-writer-wins merge.
  const previous = input.previous;
  if (previous && (previous.sessionId !== input.sessionId || previous.expiresAtMs <= (deps.now ?? Date.now)()))
    throw new Error('Conversation changed before saving.');
  const mutation = previous
    ? 'WHEN MATCHED AND t.owner_user = :expected_owner AND NOT t.deleted AND t.expires_at > current_timestamp() ' +
      'AND t.created_at = s.created_at AND CAST(t.updated_at AS STRING) = :expected_updated_at ' +
      'AND sha2(t.messages_json, 256) = :expected_messages_digest THEN UPDATE SET ' +
      'title = s.title, updated_at = s.updated_at, expires_at = s.expires_at, messages_json = s.messages_json, ' +
      'total_input_tokens = s.total_input_tokens, total_cache_read_tokens = s.total_cache_read_tokens, ' +
      'total_output_tokens = s.total_output_tokens'
    : 'WHEN NOT MATCHED THEN INSERT (session_id, owner_user, title, created_at, updated_at, expires_at, ' +
      'messages_json, total_input_tokens, total_cache_read_tokens, total_output_tokens, deleted) ' +
      'VALUES (s.session_id, s.owner_user, s.title, s.created_at, s.updated_at, s.expires_at, ' +
      's.messages_json, s.total_input_tokens, s.total_cache_read_tokens, s.total_output_tokens, s.deleted)';
  await deps.runSql(
    'MERGE INTO IDENTIFIER(:tbl) AS t ' +
      'USING (SELECT :sid AS session_id, current_user() AS owner_user, :title AS title, ' +
      'CAST(:created_at AS TIMESTAMP) AS created_at, current_timestamp() AS updated_at, ' +
      'current_timestamp() + INTERVAL 90 DAYS AS expires_at, :messages_json AS messages_json, ' +
      'CAST(:in_tok AS BIGINT) AS total_input_tokens, CAST(:cache_tok AS BIGINT) AS total_cache_read_tokens, ' +
      'CAST(:out_tok AS BIGINT) AS total_output_tokens, false AS deleted) AS s ' +
      'ON t.session_id = s.session_id AND t.owner_user = current_user() ' +
      mutation,
    {
      tbl: table,
      sid: input.sessionId,
      ...(previous && {
        expected_owner: previous.owner,
        expected_updated_at: previous.updatedAt,
        expected_messages_digest: previous.messagesDigest,
      }),
      title,
      created_at: createdIso,
      messages_json: serialized,
      in_tok: inTok,
      cache_tok: cacheTok,
      out_tok: outTok,
    }
  );
}

export async function deleteSession(deps: SessionStoreDeps, sessionId: string): Promise<void> {
  assertValidSessionId(sessionId);
  const table = sessionsTableName(deps.catalog);
  await deps.runSql('DELETE FROM IDENTIFIER(:tbl) WHERE session_id = :sid AND owner_user = current_user()', {
    tbl: table,
    sid: sessionId,
  });
}

// Wrap every replayed turn in <untrusted_data source="prior_session_turn"> bounded to the last 20 turns and <= 32 KB.
export function formatReplayedHistory(
  messages: readonly AssistantMessage[],
  opts: { maxTurns?: number; maxBytes?: number } = {}
): FormattedReplayHistory {
  const maxTurns = Math.max(1, Math.floor(opts.maxTurns ?? REPLAY_MAX_TURNS));
  const maxBytes = Math.max(256, Math.floor(opts.maxBytes ?? REPLAY_MAX_BYTES));

  if (messages.length === 0) {
    return { text: '', includedTurns: 0, truncated: false };
  }

  let truncated = messages.length > maxTurns;
  const recent = messages.slice(-maxTurns);

  // Build newest-to-oldest so the latest context always wins if we hit the 32 KB cap.
  const keptReversed: string[] = [];
  let usedBytes = 0;
  const sepBytes = 1; // '\n'

  for (let i = recent.length - 1; i >= 0; i--) {
    const msg = recent[i];
    const header = msg.createdAt ? `[${msg.role} ${msg.createdAt}]` : `[${msg.role}]`;
    const rawTurn = `${header}\n${msg.text}`;
    const wrapped = wrapUntrustedData('prior_session_turn', rawTurn);
    const entryBytes = Buffer.byteLength(wrapped.text, 'utf8');
    const needed = keptReversed.length === 0 ? entryBytes : entryBytes + sepBytes;

    if (usedBytes + needed <= maxBytes) {
      keptReversed.push(wrapped.text);
      usedBytes += needed;
      if (wrapped.truncated) truncated = true;
      continue;
    }

    // If even the newest single turn exceeds maxBytes, truncate it tightly so total stays <= maxBytes.
    if (keptReversed.length === 0) {
      const overhead = Buffer.byteLength(
        '<untrusted_data source="prior_session_turn">\n\n...[truncated]\n</untrusted_data>',
        'utf8'
      );
      const tightBudget = Math.max(0, maxBytes - overhead);
      const shrunk = wrapUntrustedData('prior_session_turn', rawTurn, tightBudget);
      keptReversed.push(shrunk.text);
      usedBytes = Buffer.byteLength(shrunk.text, 'utf8');
    }
    truncated = true;
    break;
  }

  keptReversed.reverse();
  return {
    text: keptReversed.join('\n'),
    includedTurns: keptReversed.length,
    truncated,
  };
}
