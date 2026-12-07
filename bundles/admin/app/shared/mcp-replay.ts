// Structured parser and neutral diagnostic formatter for `harbor_gate_results.labels['card.mcp_replay']`
// (`design-E8-v3.9.md` §1b + 4c `10:13Z` & `10:37Z` rulings + owner contract decisions).
//
// Exact producer format (full form for `ok` and `divergent`):
//   status=<ok|divergent|live_escape|cassette_expired>;rule=v1;source=<gateway_span|echo|mixed>;
//   arms=<a1>:<miss>/<n>(<rate>),<a2>:<miss>/<n>(<rate>);gap=<fraction>;p=<exact_p>;
//   fail_with_miss=<a1>:<k>/<m>,<a2>:<k>/<m>;fail_no_miss=<a1>:<k>/<m>,<a2>:<k>/<m>;
//   clean_tasks=<c>/<t>;clean_verdict=<verdict|na>;escape_rows=<n>
//
// Per-status required fields (owner 10:37Z decision #3):
// - `ok` & `divergent`: all fields required.
// - `live_escape`: `status`, `rule`, `source`, `escape_rows` required; rest optional.
// - `cassette_expired`: `status`, `rule`, `source` required; rest optional.
//
// Invariants:
// - Arm names may contain `:` and `,` (e.g. `skill:notes@v2`); parse every entry from its right-hand suffix.
// - S4: Derive unmatched rate strictly from `<miss>/<n>` counts (ignore parenthesized rate); never invent a rate when n === 0.
// - Decision #2: `gap` is a fraction in [0, 1] (`gap=0.12` -> "12 points").
// - S1: `cassette_expired` gets an amber Incomplete callout + badge with next step; `clean_verdict` shows ONLY on `status=ok`.
// - S2: Non-Incomplete verdict paired with `divergent` / `cassette_expired` / `live_escape` renders an explicit mismatch warning.
// - S3: `divergent`, `live_escape`, and `cassette_expired` suppress the effect/interval figure.
// - Unknown `clean_verdict` tokens render as "not shown" (never verbatim, never "improved").

export type McpReplayStatus = 'ok' | 'divergent' | 'live_escape' | 'cassette_expired';
export type McpReplaySource = 'gateway_span' | 'echo' | 'mixed';

export const MCP_REPLAY_INCOMPLETE_KINDS = [
  'mcp_replay_divergent',
  'mcp_live_escape',
  'mcp_cassette_expired',
  'mcp_escape_unchecked',
] as const;
export type McpReplayIncompleteKind = (typeof MCP_REPLAY_INCOMPLETE_KINDS)[number];
const MCP_REPLAY_INCOMPLETE_KIND_SET: ReadonlySet<string> = new Set(MCP_REPLAY_INCOMPLETE_KINDS);

export interface McpReplayArmStat {
  /** Neutral arm key verbatim from `arms=` (never relabelled as candidate/current). */
  arm: string;
  misses: number;
  total: number;
  /** Unmatched-call rate derived strictly from `misses / total * 100` (S4), or null when `total === 0`. */
  ratePct: number | null;
}

export interface McpReplayFailSplit {
  arm: string;
  failed: number;
  total: number;
}

export interface ParsedMcpReplayLabel {
  kind: 'parsed';
  status: McpReplayStatus;
  rule: string;
  source: McpReplaySource;
  arms: McpReplayArmStat[];
  /** Arm rate difference as a fraction in [0, 1] (`gap=0.12` -> 12 points), or null when `na` / omitted. */
  gapFraction: number | null;
  /** Exact paired p-value in [0, 1], or null when `na` / omitted. */
  pValue: number | null;
  failWithMiss: McpReplayFailSplit[];
  failNoMiss: McpReplayFailSplit[];
  cleanTasks: { clean: number; total: number } | null;
  /** Raw clean-task verdict token, or null when `na` / omitted. */
  cleanVerdict: string | null;
  escapeRows: number | null;
  /** True when `escape_rows=na` was emitted (live-escape watermark hadn't caught up yet; never show as 0). */
  escapeRowsUnchecked: boolean;
}

export interface UnreadableMcpReplayLabel {
  kind: 'unreadable';
  text: typeof UNREADABLE_MCP_REPLAY_TEXT;
}

export type McpReplayParseResult = ParsedMcpReplayLabel | UnreadableMcpReplayLabel;

export const UNREADABLE_MCP_REPLAY_TEXT = 'MCP replay diagnostics: unreadable';
export const MCP_REPLAY_DIVERGENCE_BADGE = 'Replay divergence';
export const MCP_REPLAY_CASSETTE_EXPIRED_BADGE = 'Cassette expired';
export const MCP_REPLAY_ESCAPE_UNCHECKED_BADGE = 'Live-escape unchecked';
export const MCP_REPLAY_DIVERGENCE_TITLE = 'Replay divergence: Incomplete';
export const MCP_REPLAY_LIVE_ESCAPE_TITLE = 'Live MCP escape: trust failure (Incomplete)';
export const MCP_REPLAY_CASSETTE_EXPIRED_TITLE = 'Cassette expired: Incomplete';
export const MCP_REPLAY_CASSETTE_EXPIRED_SUBTITLE =
  'The recorded sessions are older than 30 days and were deleted. Record again from fresh sessions, then re-run.';
export const MCP_REPLAY_ESCAPE_UNCHECKED_TITLE = 'Live-escape check not done yet: Incomplete';
export const MCP_REPLAY_ESCAPE_UNCHECKED_SUBTITLE =
  'Live-escape check not possible yet; re-gate later once gateway request logs (or the calls view) catch up.';
export const MCP_REPLAY_ESCAPE_UNCHECKED_INLINE = 'live-escape check: not done yet';
export const MCP_REPLAY_SUPPRESSED_FIGURE_TEXT = "Not valid: the replay can't be trusted for this run.";
export const MCP_REPLAY_UNCHECKED_FIGURE_TEXT = "Not shown: the live-escape check hasn't run yet.";

const VALID_STATUSES: ReadonlySet<string> = new Set(['ok', 'divergent', 'live_escape', 'cassette_expired']);
const VALID_SOURCES: ReadonlySet<string> = new Set(['gateway_span', 'echo', 'mixed']);
const NON_NEG_INT_RE = /^\d+$/;
const RATIO_RE = /^(\d+)\/(\d+)$/;

const FULL_REQUIRED_KEYS = [
  'status',
  'rule',
  'source',
  'arms',
  'gap',
  'p',
  'fail_with_miss',
  'fail_no_miss',
  'clean_tasks',
  'clean_verdict',
  'escape_rows',
] as const;

const CLEAN_VERDICT_LABELS: Readonly<Record<string, string>> = {
  better: 'Better',
  safe: 'Safe',
  no_breakage: 'No breakage',
  inconclusive: 'Inconclusive',
  worse: 'Worse',
  broken: 'Broken',
  incomplete: 'Incomplete',
  no_baseline: 'No baseline',
};

const SOURCE_PLAIN_WORDS: Readonly<Record<McpReplaySource, string>> = {
  gateway_span: "recorded from the gateway's tool spans",
  echo: "echoed from the agent's own transcript",
  mixed: 'both gateway tool spans and agent transcripts',
};

/**
 * Right-anchored parser for `arms=<name>:<miss>/<n>(<rate>),...`.
 * Supports arbitrary `:` and `,` inside `<name>` (e.g. `skill:notes@v2` or `a,b:c`).
 * S4: Derives `ratePct` strictly from `misses / total * 100` (ignores the parenthesized number).
 */
function parseArms(raw: string): McpReplayArmStat[] | null {
  const src = raw.trim();
  if (!src) return null;
  const suffixRe = /:(\d+)\/(\d+)\(([^()]+)\)(?=,|$)/g;
  const out: McpReplayArmStat[] = [];
  let cursor = 0;

  for (let m = suffixRe.exec(src); m !== null; m = suffixRe.exec(src)) {
    if (cursor > 0) {
      if (src[cursor] !== ',') return null;
      cursor += 1;
    }
    const arm = src.slice(cursor, m.index).trim();
    if (!arm) return null;
    const misses = Number(m[1]);
    const total = Number(m[2]);
    if (!Number.isSafeInteger(misses) || !Number.isSafeInteger(total) || misses < 0 || total < 0 || misses > total) {
      return null;
    }
    // S4: derive strictly from counts; never trust the parenthesized number.
    const ratePct = total > 0 ? (misses / total) * 100 : null;
    out.push({ arm, misses, total, ratePct });
    cursor = m.index + m[0].length;
  }

  if (out.length === 0 || cursor !== src.length) return null;
  return out;
}

/**
 * Right-anchored parser for `fail_with_miss` / `fail_no_miss` (`<name>:<k>/<m>,...`).
 * Supports arbitrary `:` and `,` inside `<name>`.
 */
function parseFailSplits(raw: string | undefined): McpReplayFailSplit[] | null {
  if (raw === undefined) return [];
  const src = raw.trim();
  if (!src || src.toLowerCase() === 'na') return [];
  const suffixRe = /:(\d+)\/(\d+)(?=,|$)/g;
  const out: McpReplayFailSplit[] = [];
  let cursor = 0;

  for (let m = suffixRe.exec(src); m !== null; m = suffixRe.exec(src)) {
    if (cursor > 0) {
      if (src[cursor] !== ',') return null;
      cursor += 1;
    }
    const arm = src.slice(cursor, m.index).trim();
    if (!arm) return null;
    const failed = Number(m[1]);
    const total = Number(m[2]);
    if (!Number.isSafeInteger(failed) || !Number.isSafeInteger(total) || failed > total) return null;
    out.push({ arm, failed, total });
    cursor = m.index + m[0].length;
  }

  if (out.length === 0 || cursor !== src.length) return null;
  return out;
}

/**
 * Decision #2: `gap` is a fraction in [0, 1] (`gap=0.12` means 12 points).
 */
function parseOptionalGapFraction(raw: string | undefined): { ok: true; value: number | null } | { ok: false } {
  if (raw === undefined) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'na') return { ok: true, value: null };
  const val = Number(trimmed);
  if (!Number.isFinite(val) || val < 0 || val > 1) return { ok: false };
  return { ok: true, value: val };
}

function parseOptionalPValue(raw: string | undefined): { ok: true; value: number | null } | { ok: false } {
  if (raw === undefined) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'na') return { ok: true, value: null };
  const val = Number(trimmed);
  if (!Number.isFinite(val) || val < 0 || val > 1) return { ok: false };
  return { ok: true, value: val };
}

function parseOptionalCleanTasks(
  raw: string | undefined
): { ok: true; value: { clean: number; total: number } | null } | { ok: false } {
  if (raw === undefined) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'na') return { ok: true, value: null };
  const m = RATIO_RE.exec(trimmed);
  if (!m) return { ok: false };
  const clean = Number(m[1]);
  const total = Number(m[2]);
  if (!Number.isSafeInteger(clean) || !Number.isSafeInteger(total) || clean > total) return { ok: false };
  return { ok: true, value: { clean, total } };
}

function parseOptionalEscapeRows(raw: string | undefined): { ok: true; value: number | null } | { ok: false } {
  if (raw === undefined) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'na') return { ok: true, value: null };
  if (!NON_NEG_INT_RE.test(trimmed)) return { ok: false };
  const val = Number(trimmed);
  if (!Number.isSafeInteger(val)) return { ok: false };
  return { ok: true, value: val };
}

/**
 * Parses `harbor_gate_results.labels['card.mcp_replay']` enforcing per-status required fields
 * (Decision #3):
 * - `ok` & `divergent`: all fields required.
 * - `live_escape`: `status`, `rule`, `source`, `escape_rows` required; rest optional.
 * - `cassette_expired`: `status`, `rule`, `source` required; rest optional.
 * - Absent, empty, or `"none"` -> `null` (hide display).
 * - Any missing required field or malformed value -> `{ kind: 'unreadable', text: 'MCP replay diagnostics: unreadable' }`.
 */
export function parseMcpReplayLabel(raw: string | null | undefined): McpReplayParseResult | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;

  const kv = new Map<string, string>();
  for (const part of trimmed.split(';')) {
    const chunk = part.trim();
    if (!chunk) continue;
    const eq = chunk.indexOf('=');
    if (eq <= 0) return { kind: 'unreadable', text: UNREADABLE_MCP_REPLAY_TEXT };
    const key = chunk.slice(0, eq).trim().toLowerCase();
    const val = chunk.slice(eq + 1).trim();
    if (!key || kv.has(key)) return { kind: 'unreadable', text: UNREADABLE_MCP_REPLAY_TEXT };
    kv.set(key, val);
  }

  const rawStatus = kv.get('status') ?? '';
  const rule = kv.get('rule') ?? '';
  const rawSource = kv.get('source') ?? '';
  if (!VALID_STATUSES.has(rawStatus) || !rule || !VALID_SOURCES.has(rawSource)) {
    return { kind: 'unreadable', text: UNREADABLE_MCP_REPLAY_TEXT };
  }
  const status = rawStatus as McpReplayStatus;
  const source = rawSource as McpReplaySource;

  // Decision #3: enforce per-status required fields.
  if (status === 'ok' || status === 'divergent') {
    for (const reqKey of FULL_REQUIRED_KEYS) {
      if (!kv.has(reqKey) || !(kv.get(reqKey) ?? '').trim()) {
        return { kind: 'unreadable', text: UNREADABLE_MCP_REPLAY_TEXT };
      }
    }
  } else if (status === 'live_escape') {
    const rawEsc = kv.get('escape_rows');
    if (rawEsc === undefined || !NON_NEG_INT_RE.test(rawEsc)) {
      return { kind: 'unreadable', text: UNREADABLE_MCP_REPLAY_TEXT };
    }
  }

  let arms: McpReplayArmStat[] = [];
  const rawArms = kv.get('arms');
  if (rawArms !== undefined) {
    if (rawArms.toLowerCase() === 'na') {
      if (status === 'ok' || status === 'divergent') {
        return { kind: 'unreadable', text: UNREADABLE_MCP_REPLAY_TEXT };
      }
      arms = [];
    } else {
      const parsedArms = parseArms(rawArms);
      if (!parsedArms) return { kind: 'unreadable', text: UNREADABLE_MCP_REPLAY_TEXT };
      arms = parsedArms;
    }
  } else if (status === 'ok' || status === 'divergent') {
    return { kind: 'unreadable', text: UNREADABLE_MCP_REPLAY_TEXT };
  }

  const gapRes = parseOptionalGapFraction(kv.get('gap'));
  const pRes = parseOptionalPValue(kv.get('p'));
  const failWithMiss = parseFailSplits(kv.get('fail_with_miss'));
  const failNoMiss = parseFailSplits(kv.get('fail_no_miss'));
  const cleanTasksRes = parseOptionalCleanTasks(kv.get('clean_tasks'));
  const escapeRowsRes = parseOptionalEscapeRows(kv.get('escape_rows'));
  if (
    !gapRes.ok ||
    !pRes.ok ||
    failWithMiss === null ||
    failNoMiss === null ||
    !cleanTasksRes.ok ||
    !escapeRowsRes.ok
  ) {
    return { kind: 'unreadable', text: UNREADABLE_MCP_REPLAY_TEXT };
  }

  const rawCleanVerdict = (kv.get('clean_verdict') ?? '').trim();
  const cleanVerdict = !rawCleanVerdict || rawCleanVerdict.toLowerCase() === 'na' ? null : rawCleanVerdict;
  const rawEscape = (kv.get('escape_rows') ?? '').trim().toLowerCase();
  const escapeRowsUnchecked = rawEscape === 'na';

  return {
    kind: 'parsed',
    status,
    rule,
    source,
    arms,
    gapFraction: gapRes.value,
    pValue: pRes.value,
    failWithMiss,
    failNoMiss,
    cleanTasks: cleanTasksRes.value,
    cleanVerdict,
    escapeRows: escapeRowsRes.value,
    escapeRowsUnchecked,
  };
}

export interface McpReplayIncompleteInfo {
  status: 'divergent' | 'live_escape' | 'cassette_expired' | 'escape_unchecked';
  /** Severity for the replay notice itself: `live_escape` is a trust failure (`risk`), never softer than `divergent` (`caution`). */
  severity: 'caution' | 'risk';
  badgeText: string;
  badgeTone: 'warn' | 'bad';
  calloutTitle: string;
  subtitle: string;
  escapeRows: number | null;
}

export function resolveMcpReplayStatusFromKinds(
  cardIncompleteKinds: string | null | undefined
): 'live_escape' | 'divergent' | 'cassette_expired' | 'escape_unchecked' | null {
  if (typeof cardIncompleteKinds !== 'string' || !cardIncompleteKinds.trim()) return null;
  const kinds = new Set(cardIncompleteKinds.split(',').map((k) => k.trim().toLowerCase()));
  if (kinds.has('mcp_live_escape')) return 'live_escape';
  if (kinds.has('mcp_replay_divergent')) return 'divergent';
  if (kinds.has('mcp_cassette_expired')) return 'cassette_expired';
  if (kinds.has('mcp_escape_unchecked')) return 'escape_unchecked';
  return null;
}

function buildIncompleteInfoForStatus(
  status: 'divergent' | 'live_escape' | 'cassette_expired' | 'escape_unchecked',
  escapeRows: number | null
): McpReplayIncompleteInfo {
  if (status === 'divergent') {
    return {
      status: 'divergent',
      severity: 'caution',
      badgeText: MCP_REPLAY_DIVERGENCE_BADGE,
      badgeTone: 'warn',
      calloutTitle: MCP_REPLAY_DIVERGENCE_TITLE,
      subtitle:
        'Unmatched replayed MCP calls diverged past the frozen threshold. This run stays Incomplete — never Better or Worse — because replay coverage differed between setups.',
      escapeRows,
    };
  }
  if (status === 'cassette_expired') {
    return {
      status: 'cassette_expired',
      severity: 'caution',
      badgeText: MCP_REPLAY_CASSETTE_EXPIRED_BADGE,
      badgeTone: 'warn',
      calloutTitle: MCP_REPLAY_CASSETTE_EXPIRED_TITLE,
      subtitle: MCP_REPLAY_CASSETTE_EXPIRED_SUBTITLE,
      escapeRows,
    };
  }
  if (status === 'escape_unchecked') {
    return {
      status: 'escape_unchecked',
      severity: 'caution',
      badgeText: MCP_REPLAY_ESCAPE_UNCHECKED_BADGE,
      badgeTone: 'warn',
      calloutTitle: MCP_REPLAY_ESCAPE_UNCHECKED_TITLE,
      subtitle: MCP_REPLAY_ESCAPE_UNCHECKED_SUBTITLE,
      escapeRows,
    };
  }
  const countPart =
    escapeRows !== null
      ? `${escapeRows} live MCP_SERVICE gateway ${escapeRows === 1 ? 'row' : 'rows'}`
      : 'Live MCP_SERVICE gateway traffic';
  const badgeText =
    escapeRows !== null ? `Live MCP escape (${escapeRows} ${escapeRows === 1 ? 'row' : 'rows'})` : 'Live MCP escape';
  return {
    status: 'live_escape',
    severity: 'risk',
    badgeText,
    badgeTone: 'bad',
    calloutTitle: MCP_REPLAY_LIVE_ESCAPE_TITLE,
    subtitle: `Trust failure: ${countPart} ran inside a trial window during replay. Replayed results cannot be trusted, so this run stays Incomplete — never Better or Worse.`,
    escapeRows,
  };
}

/**
 * Resolves the Incomplete badge & explanation when `card.mcp_replay` OR `card.incomplete_kinds`
 * caused an Incomplete verdict (`divergent`/`mcp_replay_divergent`, `live_escape`/`mcp_live_escape`,
 * or `cassette_expired`/`mcp_cassette_expired`).
 * - The Incomplete verdict badge itself keeps its own amber `'warn'` tone (never Better's `'good'` or Worse's `'bad'`).
 * - `live_escape` is a trust failure and displays as a risk (`severity: 'risk'`, `badgeTone: 'bad'`) naming `escape_rows`,
 *   never softer than `divergent`.
 * - S1: `cassette_expired` renders an amber caution badge + callout with next step.
 * - 4c 11:04Z #2: when `card.mcp_replay` is absent, falls back to `card.incomplete_kinds` using the exact same words.
 */
export function resolveMcpReplayIncomplete(
  cardMcpReplay: string | null | undefined,
  rung?: string | null,
  cardIncompleteKinds?: string | null
): McpReplayIncompleteInfo | null {
  if (rung !== undefined && rung !== null && rung.trim().toLowerCase() !== 'incomplete') {
    return null;
  }
  const parsed = parseMcpReplayLabel(cardMcpReplay);
  if (parsed && parsed.kind === 'parsed') {
    if (parsed.status === 'divergent' || parsed.status === 'cassette_expired' || parsed.status === 'live_escape') {
      return buildIncompleteInfoForStatus(parsed.status, parsed.escapeRows);
    }
    if (parsed.escapeRowsUnchecked) {
      return buildIncompleteInfoForStatus('escape_unchecked', null);
    }
  }
  const kindStatus = resolveMcpReplayStatusFromKinds(cardIncompleteKinds);
  if (kindStatus) {
    return buildIncompleteInfoForStatus(kindStatus, null);
  }
  return null;
}

export interface McpReplayMismatchInfo {
  status: 'divergent' | 'live_escape' | 'cassette_expired' | 'escape_unchecked';
  severity: 'caution' | 'risk';
  title: string;
  message: string;
}

/**
 * S2 (4c 10:37Z + 11:04Z #2 + 11:19Z): Detects when `card.mcp_replay` (or `card.incomplete_kinds` when the label is absent or `ok`)
 * reports a problem status (`divergent`, `cassette_expired`, `live_escape`, or `escape_unchecked`) while the gate verdict
 * does NOT read Incomplete (e.g. a Better verdict paired with `status=divergent` or `mcp_escape_unchecked`).
 */
export function resolveMcpReplayMismatch(
  cardMcpReplay: string | null | undefined,
  rung: string | null | undefined,
  verdictLabel?: string | null,
  cardIncompleteKinds?: string | null
): McpReplayMismatchInfo | null {
  const normRung = (rung ?? '').trim().toLowerCase();
  if (!normRung || normRung === 'incomplete') return null;
  const parsed = parseMcpReplayLabel(cardMcpReplay);
  let problemStatus: 'divergent' | 'live_escape' | 'cassette_expired' | 'escape_unchecked' | null = null;
  let escapeRows: number | null = null;
  if (
    parsed &&
    parsed.kind === 'parsed' &&
    (parsed.status === 'divergent' || parsed.status === 'live_escape' || parsed.status === 'cassette_expired')
  ) {
    problemStatus = parsed.status;
    escapeRows = parsed.escapeRows;
  } else if (parsed && parsed.kind === 'parsed' && parsed.escapeRowsUnchecked) {
    problemStatus = 'escape_unchecked';
  } else if (!parsed || (parsed.kind === 'parsed' && parsed.status === 'ok')) {
    problemStatus = resolveMcpReplayStatusFromKinds(cardIncompleteKinds);
  }
  if (!problemStatus) return null;
  const shownVerdict = verdictLabel?.trim() || CLEAN_VERDICT_LABELS[normRung] || normRung.replace(/_/g, ' ');

  if (problemStatus === 'live_escape') {
    const rowsLabel =
      escapeRows !== null
        ? `${escapeRows} live MCP_SERVICE gateway ${escapeRows === 1 ? 'row' : 'rows'}`
        : 'live MCP traffic';
    return {
      status: 'live_escape',
      severity: 'risk',
      title: 'Trust failure: replay and verdict disagree',
      message: `This label reports ${rowsLabel} during replay, but the verdict reads ${shownVerdict}. Don't act on the verdict.`,
    };
  }
  if (problemStatus === 'cassette_expired') {
    return {
      status: 'cassette_expired',
      severity: 'caution',
      title: 'Replay and verdict disagree',
      message: `This label reports an expired replay cassette, but the verdict reads ${shownVerdict}. Don't act on the verdict.`,
    };
  }
  if (problemStatus === 'escape_unchecked') {
    return {
      status: 'escape_unchecked',
      severity: 'caution',
      title: 'Replay and verdict disagree',
      message: `Live-escape check has not run yet, but the verdict reads ${shownVerdict}. Don't act on the verdict.`,
    };
  }
  return {
    status: 'divergent',
    severity: 'caution',
    title: 'Replay and verdict disagree',
    message: `This label reports replay divergence, but the verdict reads ${shownVerdict}. Don't act on the verdict.`,
  };
}

export function hasMcpReplayIncompleteKind(cardIncompleteKinds: string | null | undefined): boolean {
  if (typeof cardIncompleteKinds !== 'string' || !cardIncompleteKinds.trim()) return false;
  return cardIncompleteKinds
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .some((k) => MCP_REPLAY_INCOMPLETE_KIND_SET.has(k));
}

export function hasMcpEscapeUncheckedKind(cardIncompleteKinds: string | null | undefined): boolean {
  if (typeof cardIncompleteKinds !== 'string' || !cardIncompleteKinds.trim()) return false;
  return cardIncompleteKinds
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .includes('mcp_escape_unchecked');
}

export function isMcpReplayIncomplete(
  cardMcpReplay: string | null | undefined,
  rung?: string | null,
  cardIncompleteKinds?: string | null
): boolean {
  if (resolveMcpReplayIncomplete(cardMcpReplay, rung, cardIncompleteKinds) !== null) return true;
  if (rung !== undefined && rung !== null && rung.trim().toLowerCase() !== 'incomplete') return false;
  return hasMcpReplayIncompleteKind(cardIncompleteKinds);
}

export const INCOMPLETE_SUPPRESSED_FIGURE_TEXT = 'Not reached: incomplete came first.';

/**
 * Formats `card.worse` for display on Incomplete rows using the card's own wording
 * (e.g. "Not reached: incomplete came first.") while stripping any parenthetical
 * statistical figures (`(sign-flip p = ...; the 95% interval's lower bound is ...)`).
 */
export function formatIncompleteCardWorseText(cardWorse: string | null | undefined): string {
  if (typeof cardWorse !== 'string') return INCOMPLETE_SUPPRESSED_FIGURE_TEXT;
  const trimmed = cardWorse.trim();
  if (!trimmed) return INCOMPLETE_SUPPRESSED_FIGURE_TEXT;
  const parenIdx = trimmed.indexOf('(');
  const base = (parenIdx >= 0 ? trimmed.slice(0, parenIdx) : trimmed).trim().replace(/[.:\s]+$/, '');
  if (!base) return INCOMPLETE_SUPPRESSED_FIGURE_TEXT;
  return `${base.charAt(0).toUpperCase()}${base.slice(1)}.`;
}

/**
 * S3 + 4c 11:51Z N-1 + Release Z item 1: Returns the replacement message when effect/interval
 * figures should be suppressed for a gate row, or `null` when figures should render normally:
 * - `divergent`, `live_escape`, or `cassette_expired` (by label or kind) -> "Not valid: the replay can't be trusted for this run."
 * - `mcp_escape_unchecked` or `escape_rows=na` only -> "Not shown: the live-escape check hasn't run yet."
 * - Any other `rung === 'incomplete'` row -> card.worse words (e.g. "Not reached: incomplete came first.").
 */
export function getSuppressedReplayEffectFigureText(
  cardMcpReplay: string | null | undefined,
  cardIncompleteKinds?: string | null,
  rung?: string | null,
  cardWorse?: string | null
): string | null {
  const parsed = parseMcpReplayLabel(cardMcpReplay);
  if (
    parsed?.kind === 'parsed' &&
    (parsed.status === 'divergent' || parsed.status === 'live_escape' || parsed.status === 'cassette_expired')
  ) {
    return MCP_REPLAY_SUPPRESSED_FIGURE_TEXT;
  }
  const kindStatus = resolveMcpReplayStatusFromKinds(cardIncompleteKinds);
  if (kindStatus === 'live_escape' || kindStatus === 'divergent' || kindStatus === 'cassette_expired') {
    return MCP_REPLAY_SUPPRESSED_FIGURE_TEXT;
  }
  if ((parsed?.kind === 'parsed' && parsed.escapeRowsUnchecked) || kindStatus === 'escape_unchecked') {
    return MCP_REPLAY_UNCHECKED_FIGURE_TEXT;
  }
  if (typeof rung === 'string' && rung.trim().toLowerCase() === 'incomplete') {
    return formatIncompleteCardWorseText(cardWorse);
  }
  return null;
}

/**
 * S3 + Release Z item 1: Single helper answering whether effect figures (`pass_at_1`,
 * `baseline_pass_at_1`, `delta`, `ci_low`, `ci_high`, `mde`) must be suppressed for a gate row
 * (`rung === 'incomplete'` OR any of the four MCP-replay suppression states).
 */
export function shouldSuppressReplayEffectFigure(
  cardMcpReplay: string | null | undefined,
  cardIncompleteKinds?: string | null,
  rung?: string | null
): boolean {
  return getSuppressedReplayEffectFigureText(cardMcpReplay, cardIncompleteKinds, rung) !== null;
}

/** Formats one arm's unmatched-call count & derived rate without inventing a rate when uncomputable. */
export function formatMcpReplayArmStat(stat: McpReplayArmStat): string {
  if (stat.ratePct === null) {
    return `${stat.arm}: ${stat.misses}/${stat.total} (rate not computed)`;
  }
  return `${stat.arm}: ${stat.misses}/${stat.total} (${stat.ratePct.toFixed(1)}%)`;
}

/** Decision #2: formats fractional `gap` as points (`0.12` -> `"12 points"`). */
export function formatMcpReplayGap(gapFraction: number | null): string {
  if (gapFraction === null || !Number.isFinite(gapFraction)) return '—';
  const pts = gapFraction * 100;
  const rounded = Math.round(pts * 10) / 10;
  const numStr = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return `${numStr} ${rounded === 1 ? 'point' : 'points'}`;
}

export function formatMcpReplayPValue(pValue: number | null): string {
  if (pValue === null || !Number.isFinite(pValue)) return '—';
  if (pValue < 0.001) return '< 0.001';
  return pValue.toFixed(3);
}

/** Plain description for `source` (optional 4c polish; paired with plain `source=<val>`, zero trust icons). */
export function formatMcpReplaySourceDescription(source: McpReplaySource): string {
  return SOURCE_PLAIN_WORDS[source];
}

/** Plain label for `clean_verdict` (optional 4c polish: unknown tokens render as "not shown", never verbatim or "improved"). */
export function formatMcpReplayCleanVerdict(raw: string | null): string {
  if (!raw) return '—';
  const key = raw.trim().toLowerCase();
  if (key in CLEAN_VERDICT_LABELS) return CLEAN_VERDICT_LABELS[key];
  return 'not shown';
}

/**
 * Formats `clean_verdict` as a plain diagnostic sentence (no chip, no color).
 * S1: Shown ONLY when `status === 'ok'` (hidden on `divergent`, `live_escape`, and `cassette_expired`).
 */
export function formatMcpReplayCleanVerdictSentence(parsed: ParsedMcpReplayLabel): string | null {
  if (parsed.status !== 'ok' || parsed.escapeRowsUnchecked) return null;
  if (!parsed.cleanVerdict) return null;
  const label = formatMcpReplayCleanVerdict(parsed.cleanVerdict);
  if (parsed.cleanTasks) {
    return `On clean tasks (${parsed.cleanTasks.clean} of ${parsed.cleanTasks.total} with zero unmatched calls in both setups), the paired check reads ${label}.`;
  }
  return `On clean tasks with zero unmatched calls in both setups, the paired check reads ${label}.`;
}
