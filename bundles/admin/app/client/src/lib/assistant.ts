// Client-side SSE parser, page-context extractor, usage/cost formatter, relative-URL guard,
// keyboard-shortcut predicate, and API client for the In-App Kit Assistant (PR-9).

import type { StudioSuiteReference } from '../../../shared/studio-suites';
import {
  KIT_YAML_COMMENTS_DROP_NOTICE,
  OFFER_SYSTEM_AI_ACK_LABEL,
  OFFER_SYSTEM_AI_WARNINGS,
  PRICES_UNKNOWN_NOTE,
  type AssistantDraftAction,
  type AssistantPageContext,
  type AssistantSessionDetail,
  type AssistantSessionSummary,
  type AssistantSseEvent,
  type AssistantUsageTotals,
} from '../../../shared/assistant-types';
import type { StudyByoConfigStageResult, StudyDesign } from '../../../shared/study-types';
import { studioExecution } from '../../../shared/studio-readiness';

export { KIT_YAML_COMMENTS_DROP_NOTICE, OFFER_SYSTEM_AI_ACK_LABEL, OFFER_SYSTEM_AI_WARNINGS, PRICES_UNKNOWN_NOTE };

export const DRAFT_EXPIRED_MESSAGE = 'Draft confirmation expired — ask the assistant to propose it again';
export const TRACE_TRANSPARENCY_NOTE =
  'Chats are saved when history is available. Unity Gateway may capture prompts and replies even when the kit cannot read transcripts';
export const MAX_CHAT_MESSAGE_BYTES = 8 * 1024;

const INVISIBLE_ESCAPE_RE = /[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Co}]/gu;

export interface EscapedTextSegment {
  offset: number;
  text: string;
  invisible: boolean;
}

export function splitInvisibleChars(text: string): EscapedTextSegment[] {
  const segments: EscapedTextSegment[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(INVISIBLE_ESCAPE_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      segments.push({ offset: lastIndex, text: text.slice(lastIndex, idx), invisible: false });
    }
    const cp = match[0].codePointAt(0) ?? 0;
    segments.push({
      offset: idx,
      text: `<U+${cp.toString(16).toUpperCase().padStart(4, '0')}>`,
      invisible: true,
    });
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < text.length) {
    segments.push({ offset: lastIndex, text: text.slice(lastIndex), invisible: false });
  }
  return segments;
}

export function escapeInvisibleChars(text: string): string {
  return text.replace(INVISIBLE_ESCAPE_RE, (ch) => {
    const cp = ch.codePointAt(0);
    return cp === undefined ? ch : `<U+${cp.toString(16).toUpperCase().padStart(4, '0')}>`;
  });
}

export function formatDiffValue(value: unknown, side: 'old' | 'new'): string {
  if (value === null || value === undefined) {
    return side === 'old' ? '(unset)' : '(deleted)';
  }
  if (typeof value === 'string') return escapeInvisibleChars(JSON.stringify(value));
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return escapeInvisibleChars(JSON.stringify(value));
  } catch {
    return '(unserializable)';
  }
}

const SAFE_CHANGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const EVAL_RUN_ID_RE = /^job-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_CHANGE_URL_RE = /^\/(?:change-sets|changes)\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const VALID_SSE_TYPES = new Set<AssistantSseEvent['type']>([
  'session',
  'delta',
  'tool',
  'subagent',
  'draft_proposal',
  'study_intake_proposal',
  'study_step_proposal',
  'study_task_proposal',
  'usage',
  'done',
  'error',
]);

export const EMPTY_USAGE_TOTALS: AssistantUsageTotals = {
  inputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  estimatedUsd: null,
  priceStatus: 'unknown',
};

export interface SessionsListResponse {
  sessions: AssistantSessionSummary[];
  droppedTamperedCount?: number;
  tableMissing?: boolean;
  setupNote?: string;
}

export interface ConfirmDraftResponse {
  runId: number;
  jobId: number;
  url: string | null;
  changeId: string;
  action: AssistantDraftAction;
  changeUrl: string;
  staged?: StudyByoConfigStageResult;
}

export class AssistantApiError extends Error {
  readonly status: number;
  readonly nextAction: string | null;
  readonly retryAfterSec: number | null;

  constructor(message: string, status: number, nextAction: string | null = null, retryAfterSec: number | null = null) {
    super(message);
    this.name = 'AssistantApiError';
    this.status = status;
    this.nextAction = nextAction;
    this.retryAfterSec = retryAfterSec;
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function hasPathMeta(value: string): boolean {
  return value === '.' || value === '..' || value.includes('..') || value.includes('/') || value.includes('\\');
}

export function extractPageContext(pathname: string, search = ''): AssistantPageContext {
  const safePath = pathname.startsWith('/') && !pathname.startsWith('//') ? pathname : '/';
  const ctx: AssistantPageContext = { pathname: safePath };

  const changePrefix = safePath.startsWith('/changes/')
    ? '/changes/'
    : safePath.startsWith('/change-sets/')
      ? '/change-sets/'
      : null;
  if (changePrefix) {
    const rawSegment = safePath.slice(changePrefix.length).split('/')[0] ?? '';
    let decoded = rawSegment;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      // Keep raw segment if malformed percent-encoding.
    }
    if (decoded && !hasPathMeta(decoded) && SAFE_CHANGE_ID_RE.test(decoded)) {
      ctx.changeId = decoded;
    }
  }

  if (search) {
    const params = new URLSearchParams(search);
    const ex = params.get('exampleId')?.trim() ?? '';
    if (ex && !hasPathMeta(ex) && SAFE_ID_RE.test(ex)) {
      ctx.exampleId = ex;
    }
    const run = params.get('runId')?.trim() ?? '';
    if (run && !hasPathMeta(run) && EVAL_RUN_ID_RE.test(run)) {
      ctx.runId = run;
    }
  }

  return ctx;
}

// Guard against open-redirect / arbitrary external URLs: accepts ONLY relative /change-sets/<safe-id> paths.
export function safeRelativeChangeUrl(url: string | null | undefined, fallbackChangeId?: string | null): string | null {
  if (typeof url === 'string') {
    const trimmed = url.trim();
    if (SAFE_CHANGE_URL_RE.test(trimmed) && !trimmed.includes('..')) {
      return trimmed;
    }
  }
  if (typeof fallbackChangeId === 'string') {
    const id = fallbackChangeId.trim();
    if (id && !hasPathMeta(id) && SAFE_CHANGE_ID_RE.test(id)) {
      return `/change-sets/${encodeURIComponent(id)}`;
    }
  }
  return null;
}

export function parseSseChunk(buffer: string): { events: AssistantSseEvent[]; remainder: string } {
  const normalized = buffer.replace(/\r\n/g, '\n');
  const frames = normalized.split('\n\n');
  const remainder = frames.pop() ?? '';
  const events: AssistantSseEvent[] = [];

  for (const frame of frames) {
    const trimmed = frame.trim();
    if (!trimmed) continue;
    const dataLines: string[] = [];
    for (const line of trimmed.split('\n')) {
      if (line.startsWith(':')) continue; // SSE comment
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(dataLines.join('\n'));
    } catch {
      continue;
    }
    if (
      isRecord(parsed) &&
      typeof parsed.type === 'string' &&
      VALID_SSE_TYPES.has(parsed.type as AssistantSseEvent['type'])
    ) {
      events.push(parsed as AssistantSseEvent);
    }
  }

  return { events, remainder };
}

function totalTokenCount(u: AssistantUsageTotals): number {
  return u.inputTokens + u.cacheCreationTokens + u.cacheReadTokens + u.outputTokens;
}

function roundUsd(value: number): number {
  return Math.round((value + Number.EPSILON) * 1_000_000) / 1_000_000;
}

// Accumulates session usage totals across turns (every turn already sums parent + subagent tokens from result.modelUsage).
// Preserves the invariant: unknown pricing outranks fitted pricing (never coerces unknown to $0).
export function addUsageTotals(base: AssistantUsageTotals, delta: AssistantUsageTotals): AssistantUsageTotals {
  const inputTokens = base.inputTokens + delta.inputTokens;
  const cacheCreationTokens = base.cacheCreationTokens + delta.cacheCreationTokens;
  const cacheReadTokens = base.cacheReadTokens + delta.cacheReadTokens;
  const outputTokens = base.outputTokens + delta.outputTokens;

  const baseHasTokens = totalTokenCount(base) > 0;
  const deltaHasTokens = totalTokenCount(delta) > 0;

  if (!baseHasTokens && !deltaHasTokens) {
    return {
      inputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      estimatedUsd: null,
      priceStatus: 'unknown',
    };
  }

  const baseUnknown = baseHasTokens && (base.priceStatus !== 'fitted' || base.estimatedUsd === null);
  const deltaUnknown = deltaHasTokens && (delta.priceStatus !== 'fitted' || delta.estimatedUsd === null);

  if (baseUnknown || deltaUnknown) {
    return {
      inputTokens,
      cacheCreationTokens,
      cacheReadTokens,
      outputTokens,
      estimatedUsd: null,
      priceStatus: 'unknown',
    };
  }

  const baseUsd = baseHasTokens && base.estimatedUsd !== null ? base.estimatedUsd : 0;
  const deltaUsd = deltaHasTokens && delta.estimatedUsd !== null ? delta.estimatedUsd : 0;
  return {
    inputTokens,
    cacheCreationTokens,
    cacheReadTokens,
    outputTokens,
    estimatedUsd: roundUsd(baseUsd + deltaUsd),
    priceStatus: 'fitted',
  };
}

export interface FormattedUsageFooter {
  totalTokens: number;
  tokensSummary: string;
  costLabel: string;
}

function fmtTokens(n: number): string {
  return Math.max(0, Math.floor(n)).toLocaleString('en-US');
}

// Formats running session usage (parent + subagents) for the drawer footer.
// Unpriced usage ALWAYS renders "cost unknown" — NEVER "$0.00".
export function formatUsageFooter(usage: AssistantUsageTotals): FormattedUsageFooter {
  const totalTokens = totalTokenCount(usage);
  const parts = [`in ${fmtTokens(usage.inputTokens)}`];
  if (usage.cacheCreationTokens > 0) {
    parts.push(`cache write ${fmtTokens(usage.cacheCreationTokens)}`);
  }
  parts.push(`cache read ${fmtTokens(usage.cacheReadTokens)}`);
  parts.push(`out ${fmtTokens(usage.outputTokens)}`);

  let costLabel = 'cost unknown';
  if (
    usage.priceStatus === 'fitted' &&
    usage.estimatedUsd !== null &&
    Number.isFinite(usage.estimatedUsd) &&
    usage.estimatedUsd >= 0
  ) {
    const formattedUsd =
      usage.estimatedUsd >= 1 ? `$${usage.estimatedUsd.toFixed(2)}` : `$${usage.estimatedUsd.toFixed(4)}`;
    costLabel = `est. ${formattedUsd}`;
  }

  return {
    totalTokens,
    tokensSummary: parts.join(' · '),
    costLabel,
  };
}

export function shortToolName(toolName: string): string {
  return toolName.startsWith('mcp__cap-kit__') ? toolName.slice('mcp__cap-kit__'.length) : toolName;
}

export function shouldToggleAssistantShortcut(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean },
  target: { tagName?: string; isContentEditable?: boolean } | null
): boolean {
  if (event.altKey || event.shiftKey) return false;
  const mod = event.metaKey || event.ctrlKey;
  if (!mod) return false;
  if (event.key.toLowerCase() !== 'k') return false;
  if (target) {
    if (target.isContentEditable) return false;
    const tag = (target.tagName ?? '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return false;
  }
  return true;
}

function parseErrorBody(raw: unknown, fallback: string): { error: string; nextAction: string | null } {
  if (isRecord(raw)) {
    const error = typeof raw.error === 'string' && raw.error.trim() ? raw.error.trim() : fallback;
    const nextAction = typeof raw.nextAction === 'string' && raw.nextAction.trim() ? raw.nextAction.trim() : null;
    return { error, nextAction };
  }
  return { error: fallback, nextAction: null };
}

export async function listAssistantSessions(): Promise<SessionsListResponse> {
  const res = await fetch('/api/cc/assistant/sessions');
  const raw: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const parsed = parseErrorBody(raw, `HTTP ${res.status}`);
    throw new AssistantApiError(parsed.error, res.status, parsed.nextAction);
  }
  return raw as SessionsListResponse;
}

export async function getAssistantSession(sessionId: string, signal?: AbortSignal): Promise<AssistantSessionDetail> {
  const res = await fetch(`/api/cc/assistant/sessions/${encodeURIComponent(sessionId)}`, { signal, cache: 'no-store' });
  const raw: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const parsed = parseErrorBody(raw, `HTTP ${res.status}`);
    throw new AssistantApiError(parsed.error, res.status, parsed.nextAction);
  }
  return raw as AssistantSessionDetail;
}

export async function deleteAssistantSession(sessionId: string): Promise<void> {
  const res = await fetch(`/api/cc/assistant/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
  const raw: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const parsed = parseErrorBody(raw, `HTTP ${res.status}`);
    throw new AssistantApiError(parsed.error, res.status, parsed.nextAction);
  }
}

export async function confirmAssistantDraft(
  proposalToken: string,
  options?: { acknowledgedRisks?: boolean; acknowledgedFallbackCompatibility?: boolean }
): Promise<ConfirmDraftResponse> {
  const res = await fetch('/api/cc/assistant/confirm-draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      proposalToken,
      ...(options?.acknowledgedRisks !== undefined ? { acknowledgedRisks: options.acknowledgedRisks } : {}),
      ...(options?.acknowledgedFallbackCompatibility === true ? { acknowledgedFallbackCompatibility: true } : {}),
    }),
  });
  const raw: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const parsed = parseErrorBody(raw, res.status === 410 ? DRAFT_EXPIRED_MESSAGE : `HTTP ${res.status}`);
    throw new AssistantApiError(parsed.error, res.status, parsed.nextAction);
  }
  return raw as ConfirmDraftResponse;
}

export interface StreamChatParams {
  studySuite?: StudioSuiteReference;
  studyExampleIds?: string[];
  visibleDesign?: StudyDesign;
  requestOffline?: boolean;
  studyTaskSlug?: string;
  studyDocument?: { name: string; text: string };
  sessionId?: string | null;
  message: string;
  pageContext?: AssistantPageContext;
  signal?: AbortSignal;
  onRateLimitRemaining?: (remaining: number) => void;
  onEvent: (event: AssistantSseEvent) => void;
}

export async function streamAssistantChat(params: StreamChatParams): Promise<void> {
  // Only send the still-visible proposal's goal, checks and briefs. Never replay approvals,
  // runtime files, command lines, inventory, citations or proof receipts.
  const design = params.sessionId && params.pageContext?.studio === 'new' ? params.visibleDesign : undefined;
  const studyDraft = design && {
    ...(params.requestOffline ? { requestOffline: true } : {}),
    goal: design.purpose_brief.summary,
    mode: design.arms_plan?.baseline_only ? 'current' : 'compare',
    execution: studioExecution(design),
    attempts: design.value_card.planned_attempts ?? design.arms_plan?.attempts,
    ...(design.value_card.business_outcome && { business_outcome: design.value_card.business_outcome }),
    checks: design.metrics.map(({ name, description, kind }, i) => ({
      name,
      description,
      required: kind === 'gating',
      verify: design.value_card.claims[i]?.ground_truth_ref,
      fail: design.value_card.claims[i]?.falsifier_rule,
    })),
    tasks: design.claims_matrix.rows.map((row) => ({
      slug: row.task_slug,
      work: row.work_type,
      goal: row.prompt_goal,
      ...(row.lookup && { lookup: row.lookup }),
      checks: [...(row.required_metrics ?? []), ...row.report_only_metrics],
    })),
  };
  const res = await fetch('/api/cc/assistant/chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
    },
    body: JSON.stringify({
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      message: params.message,
      ...(params.studySuite && { studySuite: params.studySuite }),
      ...(params.studyExampleIds?.length ? { studyExampleIds: params.studyExampleIds } : {}),
      ...(params.studyTaskSlug ? { studyTaskSlug: params.studyTaskSlug } : {}),
      ...(params.studyDocument ? { studyDocument: params.studyDocument } : {}),
      ...(studyDraft ? { studyDraft } : {}),
      ...(params.pageContext ? { pageContext: params.pageContext } : {}),
    }),
    signal: params.signal,
  });

  const remHeader = res.headers.get('x-ratelimit-remaining');
  if (remHeader !== null) {
    const parsedRem = Number(remHeader);
    if (Number.isFinite(parsedRem) && parsedRem >= 0) {
      params.onRateLimitRemaining?.(parsedRem);
    }
  }

  if (!res.ok) {
    const raw: unknown = await res.json().catch(() => null);
    const parsed = parseErrorBody(raw, `HTTP ${res.status}`);
    const retryHeader = res.headers.get('retry-after');
    const retryAfterSec = retryHeader && Number.isFinite(Number(retryHeader)) ? Number(retryHeader) : null;
    throw new AssistantApiError(parsed.error, res.status, parsed.nextAction, retryAfterSec);
  }

  if (!res.body) {
    throw new AssistantApiError('Assistant stream returned an empty response body', 502);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      buffer += decoder.decode(step.value, { stream: true });
      const { events, remainder } = parseSseChunk(buffer);
      buffer = remainder;
      for (const evt of events) {
        params.onEvent(evt);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      const { events } = parseSseChunk(`${buffer}\n\n`);
      for (const evt of events) {
        params.onEvent(evt);
      }
    }
  } finally {
    reader.releaseLock();
  }
}
