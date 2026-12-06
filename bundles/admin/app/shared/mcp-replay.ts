// Structured parser and neutral diagnostic formatter for `harbor_gate_results.labels['card.mcp_replay']`
// (`design-E8-v3.9.md` §1b + 4c `10:13Z` rules).
//
// Exact producer format:
//   status=<ok|divergent|live_escape|cassette_expired>;rule=v1;source=<gateway_span|echo|mixed>;
//   arms=<a1>:<miss>/<n>(<rate>),<a2>:<miss>/<n>(<rate>);gap=<pp>;p=<exact_p>;
//   fail_with_miss=<a1>:<k>/<m>,<a2>:<k>/<m>;fail_no_miss=<a1>:<k>/<m>,<a2>:<k>/<m>;
//   clean_tasks=<c>/<t>;clean_verdict=<verdict|na>;escape_rows=<n>
//
// Invariants:
// - Arm names may contain `:` and `,` (e.g. `skill:notes@v2`); parse every entry from its right-hand suffix.
// - Never invents a rate when denominator is 0 or rate is `na` / non-finite.
// - Never frames setups as candidate vs current/baseline; preserves exact neutral arm keys in producer order.
// - Diagnostic counts only: never pass/fail, never "improved".
// - `clean_verdict` renders as a plain sentence (no chip, no color) and is hidden on `divergent` / `live_escape`.
// - `live_escape` is a trust failure (severity 'risk' with escape_rows count, never softer than `divergent`).

export type McpReplayStatus = 'ok' | 'divergent' | 'live_escape' | 'cassette_expired';
export type McpReplaySource = 'gateway_span' | 'echo' | 'mixed';

export interface McpReplayArmStat {
  /** Neutral arm key verbatim from `arms=` (never relabelled as candidate/current). */
  arm: string;
  misses: number;
  total: number;
  /** Unmatched-call rate as a percentage in [0, 100], or null when uncomputable (`total === 0` or `na`). */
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
  /** Arm rate difference in percentage points, or null when `na` / uncomputable. */
  gapPts: number | null;
  /** Exact paired p-value in [0, 1], or null when `na` / uncomputable. */
  pValue: number | null;
  failWithMiss: McpReplayFailSplit[];
  failNoMiss: McpReplayFailSplit[];
  cleanTasks: { clean: number; total: number } | null;
  /** Raw clean-task verdict token, or null when `na` / omitted. */
  cleanVerdict: string | null;
  escapeRows: number | null;
}

export interface UnreadableMcpReplayLabel {
  kind: 'unreadable';
  text: typeof UNREADABLE_MCP_REPLAY_TEXT;
}

export type McpReplayParseResult = ParsedMcpReplayLabel | UnreadableMcpReplayLabel;

export const UNREADABLE_MCP_REPLAY_TEXT = 'MCP replay diagnostics: unreadable';
export const MCP_REPLAY_DIVERGENCE_BADGE = 'Replay divergence';
export const MCP_REPLAY_DIVERGENCE_TITLE = 'Replay divergence: Incomplete';
export const MCP_REPLAY_LIVE_ESCAPE_TITLE = 'Live MCP escape: trust failure (Incomplete)';

const VALID_STATUSES: ReadonlySet<string> = new Set(['ok', 'divergent', 'live_escape', 'cassette_expired']);
const VALID_SOURCES: ReadonlySet<string> = new Set(['gateway_span', 'echo', 'mixed']);
const NON_NEG_INT_RE = /^\d+$/;
const RATIO_RE = /^(\d+)\/(\d+)$/;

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

function parseArmRatePct(rawRate: string, misses: number, total: number): number | null {
  if (total <= 0 || misses > total) return null;
  const trimmed = rawRate.trim();
  if (!trimmed || trimmed.toLowerCase() === 'na') return null;

  if (trimmed.endsWith('%')) {
    const val = Number(trimmed.slice(0, -1).trim());
    if (!Number.isFinite(val) || val < 0 || val > 100) return null;
    return val;
  }

  const val = Number(trimmed);
  if (!Number.isFinite(val) || val < 0) return null;

  const expectedFrac = misses / total;
  const expectedPct = expectedFrac * 100;
  if (val <= 1) {
    if (Math.abs(val - expectedFrac) <= 0.02 || expectedFrac === 0) {
      return val * 100;
    }
    if (Math.abs(val - expectedPct) <= 0.5) {
      return val;
    }
    return val * 100;
  }
  if (val <= 100 && Math.abs(val - expectedPct) <= 1.0) {
    return val;
  }
  return null;
}

/**
 * Right-anchored parser for `arms=<name>:<miss>/<n>(<rate>),...`.
 * Supports arbitrary `:` and `,` inside `<name>` (e.g. `skill:notes@v2` or `a,b:c`).
 */
function parseArms(raw: string | undefined): McpReplayArmStat[] | null {
  if (!raw || !raw.trim()) return null;
  const src = raw.trim();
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
    if (!Number.isSafeInteger(misses) || !Number.isSafeInteger(total) || misses < 0 || total < 0) return null;
    out.push({
      arm,
      misses,
      total,
      ratePct: parseArmRatePct(m[3], misses, total),
    });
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

function parseOptionalGapPts(raw: string | undefined): { ok: true; value: number | null } | { ok: false } {
  if (raw === undefined) return { ok: true, value: null };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === 'na') return { ok: true, value: null };
  const cleaned = trimmed.replace(/(?:pp|pts?)$/i, '').trim();
  const val = Number(cleaned);
  if (!Number.isFinite(val)) return { ok: false };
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
 * Parses `harbor_gate_results.labels['card.mcp_replay']`.
 * - Absent, empty, or `"none"` -> `null` (hide display).
 * - Valid producer format -> `{ kind: 'parsed', ... }`.
 * - Any non-empty malformed string -> `{ kind: 'unreadable', text: 'MCP replay diagnostics: unreadable' }`.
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

  const status = kv.get('status') ?? '';
  const rule = kv.get('rule') ?? '';
  const source = kv.get('source') ?? '';
  if (!VALID_STATUSES.has(status) || !rule || !VALID_SOURCES.has(source)) {
    return { kind: 'unreadable', text: UNREADABLE_MCP_REPLAY_TEXT };
  }

  const arms = parseArms(kv.get('arms'));
  if (!arms) return { kind: 'unreadable', text: UNREADABLE_MCP_REPLAY_TEXT };

  const gapRes = parseOptionalGapPts(kv.get('gap'));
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

  return {
    kind: 'parsed',
    status: status as McpReplayStatus,
    rule,
    source: source as McpReplaySource,
    arms,
    gapPts: gapRes.value,
    pValue: pRes.value,
    failWithMiss,
    failNoMiss,
    cleanTasks: cleanTasksRes.value,
    cleanVerdict,
    escapeRows: escapeRowsRes.value,
  };
}

export interface McpReplayIncompleteInfo {
  status: 'divergent' | 'live_escape';
  /** Severity for the replay notice itself: `live_escape` is a trust failure (`risk`), never softer than `divergent` (`caution`). */
  severity: 'caution' | 'risk';
  badgeText: string;
  badgeTone: 'warn' | 'bad';
  calloutTitle: string;
  subtitle: string;
  escapeRows: number | null;
}

/**
 * Resolves the Incomplete badge & explanation when `card.mcp_replay` caused an Incomplete verdict
 * (`status=divergent` or `status=live_escape`).
 * - The Incomplete verdict badge itself keeps its own amber `'warn'` tone (never Better's `'good'` or Worse's `'bad'`).
 * - `live_escape` is a trust failure and displays as a risk (`severity: 'risk'`, `badgeTone: 'bad'`) naming `escape_rows`,
 *   never softer than `divergent`.
 */
export function resolveMcpReplayIncomplete(
  cardMcpReplay: string | null | undefined,
  rung?: string | null
): McpReplayIncompleteInfo | null {
  if (rung !== undefined && rung !== null && rung.trim().toLowerCase() !== 'incomplete') {
    return null;
  }
  const parsed = parseMcpReplayLabel(cardMcpReplay);
  if (!parsed || parsed.kind !== 'parsed') return null;
  if (parsed.status === 'divergent') {
    return {
      status: 'divergent',
      severity: 'caution',
      badgeText: MCP_REPLAY_DIVERGENCE_BADGE,
      badgeTone: 'warn',
      calloutTitle: MCP_REPLAY_DIVERGENCE_TITLE,
      subtitle: `Unmatched replayed MCP calls diverged past the frozen threshold (rule=${parsed.rule}). This run stays Incomplete — never Better or Worse — because replay coverage differed between setups.`,
      escapeRows: parsed.escapeRows,
    };
  }
  if (parsed.status === 'live_escape') {
    const countPart =
      parsed.escapeRows !== null
        ? `${parsed.escapeRows} live MCP_SERVICE gateway ${parsed.escapeRows === 1 ? 'row' : 'rows'}`
        : 'Live MCP_SERVICE gateway traffic';
    const badgeText =
      parsed.escapeRows !== null
        ? `Live MCP escape (${parsed.escapeRows} ${parsed.escapeRows === 1 ? 'row' : 'rows'})`
        : 'Live MCP escape';
    return {
      status: 'live_escape',
      severity: 'risk',
      badgeText,
      badgeTone: 'bad',
      calloutTitle: MCP_REPLAY_LIVE_ESCAPE_TITLE,
      subtitle: `Trust failure: ${countPart} ran inside a trial window during replay (rule=${parsed.rule}). Replayed results cannot be trusted, so this run stays Incomplete — never Better or Worse.`,
      escapeRows: parsed.escapeRows,
    };
  }
  return null;
}

export function isMcpReplayIncomplete(cardMcpReplay: string | null | undefined, rung?: string | null): boolean {
  return resolveMcpReplayIncomplete(cardMcpReplay, rung) !== null;
}

/** Formats one arm's unmatched-call count & rate without inventing a rate when uncomputable. */
export function formatMcpReplayArmStat(stat: McpReplayArmStat): string {
  if (stat.ratePct === null) {
    return `${stat.arm}: ${stat.misses}/${stat.total} (rate not computed)`;
  }
  return `${stat.arm}: ${stat.misses}/${stat.total} (${stat.ratePct.toFixed(1)}%)`;
}

export function formatMcpReplayGap(gapPts: number | null): string {
  if (gapPts === null || !Number.isFinite(gapPts)) return '—';
  return `${gapPts.toFixed(1)} pts`;
}

export function formatMcpReplayPValue(pValue: number | null): string {
  if (pValue === null || !Number.isFinite(pValue)) return '—';
  if (pValue < 0.001) return '< 0.001';
  return pValue.toFixed(3);
}

/** Plain label for `clean_verdict` (never says "improved"). */
export function formatMcpReplayCleanVerdict(raw: string | null): string {
  if (!raw) return '—';
  const key = raw.trim().toLowerCase();
  if (key in CLEAN_VERDICT_LABELS) return CLEAN_VERDICT_LABELS[key];
  return raw.replace(/_/g, ' ');
}

/**
 * Formats `clean_verdict` as a plain diagnostic sentence (no chip, no color).
 * Returns `null` when `status` is `divergent` or `live_escape` (4c 10:13Z rule #2) or when `cleanVerdict` is absent/`na`.
 */
export function formatMcpReplayCleanVerdictSentence(parsed: ParsedMcpReplayLabel): string | null {
  if (parsed.status === 'divergent' || parsed.status === 'live_escape') return null;
  if (!parsed.cleanVerdict) return null;
  const label = formatMcpReplayCleanVerdict(parsed.cleanVerdict);
  if (parsed.cleanTasks) {
    return `On clean tasks (${parsed.cleanTasks.clean} of ${parsed.cleanTasks.total} with zero unmatched calls in both setups), the paired check reads ${label}.`;
  }
  return `On clean tasks with zero unmatched calls in both setups, the paired check reads ${label}.`;
}
