import type { DriftCheckSchedule } from '../../../shared/change-types';

import { hasMcpReplayIncompleteKind, resolveMcpReplayIncomplete } from '../../../shared/mcp-replay';

export type Tone = 'good' | 'bad' | 'warn' | 'neutral';

export const n = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};

export function count(v: unknown): string {
  const x = n(v);
  return x === null ? '—' : x.toLocaleString('en-US');
}

export function pctInt(v: unknown): number | null {
  const x = n(v);
  if (x === null) return null;
  const rounded = Number((x * 100).toFixed(0));
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function pct(v: unknown, digits = 0): string {
  const x = n(v);
  if (x === null) return '—';
  if (digits === 0) return `${pctInt(x)}%`;
  return `${(x * 100).toFixed(digits)}%`;
}

export function ratio(part: unknown, whole: unknown, digits = 1): string {
  const p = n(part);
  const w = n(whole);
  if (p === null || !w) return '—';
  const pctVal = (p / w) * 100;
  if (p < w && Number(pctVal.toFixed(digits)) >= 100) {
    const cap = digits === 0 ? '99' : (100 - Math.pow(10, -digits)).toFixed(digits);
    return `${cap}%`;
  }
  return `${pctVal.toFixed(digits)}%`;
}

export function money(v: unknown, currency: string | null = 'USD'): string {
  const x = n(v);
  if (x === null) return '—';
  const code = typeof currency === 'string' && currency.trim() ? currency.trim() : 'USD';
  try {
    return x.toLocaleString('en-US', { style: 'currency', currency: code, maximumFractionDigits: 2 });
  } catch {
    return `${x.toLocaleString('en-US', { maximumFractionDigits: 2 })} ${code}`;
  }
}

export function signed(v: unknown, digits = 2): string {
  const x = n(v);
  return x === null ? '—' : `${x > 0 ? '+' : ''}${x.toFixed(digits)}`;
}

export function utc(ts: string | null | undefined): string {
  if (typeof ts !== 'string' || !ts) return '—';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : `${d.toISOString().slice(0, 16).replace('T', ' ')}Z`;
}

export function ago(ts: string | null | undefined, now: number = Date.now()): string {
  if (typeof ts !== 'string' || !ts) return 'never';
  const t = new Date(ts).getTime();
  if (Number.isNaN(t)) return ts;
  const min = Math.round((now - t) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}

// The Scheduled probes card (clean room 4a): grey only when cap-probe made no request in the query's 30-day window (no probes set
// up, as in a workspace-mode install, or stopped for a month). A probe that stops (an expired secret, a revoked grant, a runner
// that's down) leaves no rows at all, so it reads red by its last success's age until that's a month old; requests with no
// success in the window are red too (the owner's review, #232).
export function probeStatus(
  requests: unknown,
  lastOk: string | null | undefined,
  now: number = Date.now()
): { tone: Tone; value: string; sub: string } {
  if (n(requests) === 0)
    return {
      tone: 'neutral',
      value: 'no probes set up',
      sub: 'no cap-probe request in 30 days: not set up here (probes run from CI, probes.yml), or stopped for a month',
    };
  if (!lastOk)
    return {
      tone: 'bad',
      value: 'none in 30 days',
      sub: `${count(requests)} cap-probe request${n(requests) === 1 ? '' : 's'}, none succeeded`,
    };
  const h = hoursSince(lastOk, now);
  return { tone: h === null ? 'bad' : h < 2 ? 'good' : h < 6 ? 'warn' : 'bad', value: ago(lastOk, now), sub: '' };
}

export function hoursSince(ts: string | null | undefined, now: number = Date.now()): number | null {
  if (!ts) return null;
  const t = new Date(ts).getTime();
  return Number.isNaN(t) ? null : (now - t) / 3600000;
}

export function duration(from: string | null | undefined, to: string | null | undefined): string {
  if (!from || !to) return '—';
  const s = Math.round((new Date(to).getTime() - new Date(from).getTime()) / 1000);
  if (!Number.isFinite(s) || s < 0) return '—';
  return s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`;
}

export interface RunTimes {
  started_at: string;
  last_seen_at: string;
  result_state: string | null;
  results: number | string | null;
  first_result_state: string | null;
  first_ended_at: string | null;
}

// A Job run's duration and result from the Lakeflow timeline (eval_runs). A repaired run has a result per attempt, and the time
// between its first attempt's end and the repair isn't running time, so the duration is the first attempt's and the note says so.
export function runTiming(r: RunTimes, now: string = new Date().toISOString()) {
  const results = Number(r.results ?? 0);
  if (results === 0) return { duration: `${duration(r.started_at, now)} so far`, state: 'running', note: null };
  const first = duration(r.started_at, r.first_ended_at ?? r.last_seen_at);
  const firstResult = r.first_result_state ?? 'unknown';
  if (!r.result_state) return { duration: first, state: 'repairing', note: `repair running; first ${firstResult}` };
  if (results === 1) return { duration: duration(r.started_at, r.last_seen_at), state: r.result_state, note: null };
  return { duration: first, state: r.result_state, note: `repaired; first ${firstResult}` };
}

export const sha = (v: string | null | undefined): string => (typeof v === 'string' && v ? v.slice(0, 7) : '—');

// "<catalog>.cap_gateway.coding_default" → "coding_default"; "system.ai.x" stays as is.
export function shortModel(v: string | null | undefined): string {
  if (typeof v !== 'string' || !v) return '—';
  return v.includes('.cap_gateway.') ? v.slice(v.lastIndexOf('.') + 1) : v;
}

export function agentLabel(v: string | null | undefined): string {
  if (typeof v !== 'string' || !v) return '—';
  return v
    .replace(/^CODING_AGENT_/, '')
    .toLowerCase()
    .replace(/_/g, ' ');
}

const HARNESS_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  CODING_AGENT_CLAUDE_CODE: 'Claude Code',
  CODING_AGENT_CODEX: 'Codex',
  CODING_AGENT_COPILOT_CLI: 'Copilot CLI',
  CODING_AGENT_CURSOR_AGENT: 'Cursor Agent',
  CODING_AGENT_GEMINI_CLI: 'Gemini CLI',
  CODING_AGENT_OPENCODE: 'OpenCode',
  CODING_AGENT_KILO: 'Kilo',
  CODING_AGENT_PI: 'Pi',
};

/** Plain display name for a coding-agent harness enum or slug (never raw CODING_AGENT_* or claude-code). */
export function formatHarnessDisplayName(v: string | null | undefined): string {
  if (typeof v !== 'string' || !v.trim()) return '—';
  const trimmed = v.trim();
  const normalizedKey = trimmed.toUpperCase().replace(/-/g, '_');
  const known =
    HARNESS_DISPLAY_NAMES[normalizedKey] ??
    HARNESS_DISPLAY_NAMES[normalizedKey.startsWith('CODING_AGENT_') ? normalizedKey : `CODING_AGENT_${normalizedKey}`];
  if (known) return known;
  return agentLabel(trimmed.replace(/-/g, '_'))
    .split(' ')
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

/** Shortens a backing model FQN for compact catalog subtitles ("system.ai.databricks-claude-sonnet-5-5" → "claude-sonnet-5-5"). */
export function shortBackingModel(v: string | null | undefined): string {
  if (typeof v !== 'string' || !v.trim()) return '—';
  return v
    .trim()
    .replace(/^system\.ai\.databricks-/i, '')
    .replace(/^system\.ai\./i, '');
}

/** Formats primary + fallback routing as one plain line ("claude-sonnet-5-5, then claude-sonnet-5"). */
export function formatRoutingSummary(
  destinations: readonly string[] | null | undefined,
  fallbacks: readonly string[] | null | undefined,
  options?: { healthStatus?: string | null }
): string {
  const primary = (destinations ?? []).filter(Boolean).map(shortBackingModel);
  const fb = (fallbacks ?? []).filter(Boolean).map(shortBackingModel);
  if (primary.length === 0) {
    return options?.healthStatus === 'unknown' ? "Couldn't read live routing" : 'Not in live Unity Catalog';
  }
  if (fb.length === 0) return primary.join(', ');
  return `${primary.join(', ')}, then ${fb.join(', ')}`;
}

// §8.3 Verdicts and the absence of one:
// Green for Safe / Better (and legacy improvement).
// Amber for Inconclusive / No breakage (and legacy no_detectable_change), plus Costs more.
// Red for Worse, Broken (and legacy regression).
// Neutral (with clock icon) for non-verdict states: Incomplete, No baseline, Running, Not tested.
export function verdictTone(verdict: string | null | undefined): Tone {
  if (verdict === 'regression' || verdict === 'worse' || verdict === 'broken') return 'bad';
  if (verdict === 'improvement' || verdict === 'safe' || verdict === 'better') return 'good';
  if (verdict === 'no_detectable_change' || verdict === 'no_breakage' || verdict === 'inconclusive') {
    return 'warn';
  }
  return 'neutral';
}

export function isNonVerdictRung(rung: string | null | undefined): boolean {
  if (!rung) return false;
  const norm = rung.trim().toLowerCase();
  return (
    norm === 'incomplete' || norm === 'no_baseline' || norm === 'running' || norm === 'waiting' || norm === 'not_tested'
  );
}

export const VERDICT_LEGEND =
  'Green: Safe (within margin) or Better. Amber: Inconclusive (interval wider than margin), No breakage (no margin set), or Costs more when token volume spikes. Red: Worse or Broken. Neutral (clock): Incomplete or No baseline (not a verdict yet).';

export interface GateVerdictInput {
  verdict: string | null | undefined;
  card_verdict?: string | null;
  card_better?: string | null;
  card_costs_more?: string | null;
  card_margin?: string | null;
  card_broken_kinds?: string | null;
  card_incomplete_kinds?: string | null;
  card_mcp_replay?: string | null;
  card_hack_class?: string | null;
  card_behavior_hack_count?: string | null;
  card_quarantined_tasks?: string | null;
  card_quarantined_task_count?: string | null;
}

export interface GateVerdictDisplay {
  rung: string;
  label: string;
  tone: Tone;
  /** True for verdicts (`better`, `safe`, `no_breakage`, `inconclusive`, `worse`, `broken`, legacy verdicts); false for non-verdict states (`incomplete`, `no_baseline`, `not_tested`, `running`). */
  isVerdict: boolean;
  tooltip: string;
  costsMore: string | null;
  tokenNote?: string | null;
}

const COSTS_MORE_PREFIX_RE = /^costs more:\s*/i;

/**
 * Splits `card.costs_more` into confirmed Costs more reasons vs neutral token notes (D8 / v3 §1b):
 * ONLY parts prefixed with `costs more:` count as a Costs more reason.
 * Every other non-empty token note (excluding boolean `'false'`) is returned as a neutral `tokenNote`.
 */
export function splitCostsMoreNotes(cardCostsMore: string | null | undefined): {
  costsMore: string | null;
  tokenNote: string | null;
} {
  if (typeof cardCostsMore !== 'string' || !cardCostsMore) return { costsMore: null, tokenNote: null };
  const raw = cardCostsMore.trim();
  if (!raw || raw.toLowerCase() === 'false') {
    return { costsMore: null, tokenNote: null };
  }

  const parts = raw
    .split(/;\s+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const flagged: string[] = [];
  const neutral: string[] = [];
  for (const part of parts) {
    if (part.toLowerCase() === 'false') continue;
    if (COSTS_MORE_PREFIX_RE.test(part)) {
      const stripped = part.replace(COSTS_MORE_PREFIX_RE, '').trim();
      if (stripped) flagged.push(stripped);
    } else {
      neutral.push(part);
    }
  }
  return {
    costsMore: flagged.length > 0 ? flagged.join('; ') : null,
    tokenNote: neutral.length > 0 ? neutral.join('; ') : null,
  };
}

export function costsMoreReason(cardCostsMore: string | null | undefined): string | null {
  return splitCostsMoreNotes(cardCostsMore).costsMore;
}

export function tokenUsageNote(cardCostsMore: string | null | undefined): string | null {
  return splitCostsMoreNotes(cardCostsMore).tokenNote;
}

function marginPoints(cardMargin: string | null | undefined): number | null {
  if (!cardMargin || cardMargin === 'none') return null;
  const x = n(cardMargin);
  return x !== null && x > 0 ? Math.round(x * 100) : null;
}

// Resolve a gate row's M16 ladder rung (labels['card.*']), with null-safe fallback to legacy harbor_gate_results.verdict for older rows.
export function gateVerdict(row: GateVerdictInput): GateVerdictDisplay {
  const { costsMore, tokenNote } = splitCostsMoreNotes(row.card_costs_more);
  const rawRung = typeof row.card_verdict === 'string' ? row.card_verdict.trim().toLowerCase() || null : null;
  const marginPts = marginPoints(row.card_margin);
  const attach = (
    d: Omit<GateVerdictDisplay, 'tokenNote' | 'isVerdict'> & { isVerdict?: boolean }
  ): GateVerdictDisplay => {
    const resolved: GateVerdictDisplay = {
      ...d,
      isVerdict: d.isVerdict ?? !isNonVerdictRung(d.rung),
    };
    return tokenNote ? { ...resolved, tokenNote } : resolved;
  };

  if (rawRung) {
    if (rawRung === 'safe') {
      if (typeof row.card_better === 'string' && row.card_better.trim().toLowerCase() === 'true') {
        return attach({
          rung: 'better',
          label: 'Better',
          tone: 'good',
          tooltip: 'Pass rate improved: the entire 95% confidence interval is above 0.',
          costsMore,
        });
      }
      return attach({
        rung: 'safe',
        label: 'Safe',
        tone: 'good',
        tooltip:
          marginPts !== null
            ? `Within margin: the 95% interval rules out a drop larger than ${marginPts} pts.`
            : 'No breakage and within the suite margin.',
        costsMore,
      });
    }
    if (rawRung === 'no_breakage') {
      return attach({
        rung: 'no_breakage',
        label: 'No breakage',
        tone: 'warn',
        tooltip:
          'No hard failure or detected regression, but this suite has no margin (or is regression-only), so Safe cannot be proved.',
        costsMore,
      });
    }
    if (rawRung === 'inconclusive') {
      return attach({
        rung: 'inconclusive',
        label: 'Inconclusive',
        tone: 'warn',
        tooltip:
          marginPts !== null
            ? `Interval too wide: cannot rule out a drop larger than the ${marginPts}-pt margin.`
            : 'Interval too wide to rule out a drop larger than the suite margin.',
        costsMore,
      });
    }
    if (rawRung === 'worse') {
      return attach({
        rung: 'worse',
        label: 'Worse',
        tone: 'bad',
        tooltip: 'Statistically significant drop in pass rate compared to baseline.',
        costsMore,
      });
    }
    if (rawRung === 'broken') {
      const brokenKinds =
        typeof row.card_broken_kinds === 'string'
          ? row.card_broken_kinds
              .split(',')
              .map((k) => k.trim().toLowerCase())
              .filter(Boolean)
          : [];
      const isSandboxVoid =
        brokenKinds.includes('sandbox_void') || (row.card_hack_class ?? '').trim().toLowerCase() === 'sandbox';
      return attach({
        rung: 'broken',
        label: 'Broken',
        tone: 'bad',
        tooltip: isSandboxVoid
          ? 'Run void: a confirmed sandbox exploit invalidated every arm in this run.'
          : 'Hard failure: canary passed, reward hack detected, harness crash rate spiked, or a stable task broke.',
        costsMore,
      });
    }
    if (rawRung === 'incomplete') {
      if (row.verdict === 'no_baseline') {
        return attach({
          rung: 'no_baseline',
          label: 'No baseline',
          tone: 'neutral',
          tooltip: 'No earlier baseline run in this slot yet.',
          costsMore,
        });
      }
      const incKinds =
        typeof row.card_incomplete_kinds === 'string'
          ? row.card_incomplete_kinds
              .split(',')
              .map((k) => k.trim().toLowerCase())
              .filter(Boolean)
          : [];
      if (incKinds.includes('excessive_quarantine')) {
        return attach({
          rung: 'incomplete',
          label: 'Incomplete',
          tone: 'neutral',
          isVerdict: false,
          tooltip:
            'Too many tasks in this suite are quarantined to judge the run. Fix and re-prove the quarantined tasks, then re-run.',
          costsMore,
        });
      }
      if (incKinds.includes('expired_integrity_review')) {
        return attach({
          rung: 'incomplete',
          label: 'Incomplete',
          tone: 'neutral',
          isVerdict: false,
          tooltip:
            'Unreviewed integrity flag(s) passed the 7-day window. The run stays Incomplete (blocking baseline promotion and Change Approve) until a reviewer marks each item in Integrity Review and repairs the gate task.',
          costsMore,
        });
      }
      if (incKinds.includes('fallback_primary_flip')) {
        return attach({
          rung: 'incomplete',
          label: 'Incomplete',
          tone: 'neutral',
          isVerdict: false,
          tooltip:
            'The configured primary model flipped to a fallback destination. The run stays Incomplete and blocks Change Approve until re-run.',
          costsMore,
        });
      }
      if (incKinds.includes('awaiting_integrity_review')) {
        return attach({
          rung: 'incomplete',
          label: 'Incomplete',
          tone: 'neutral',
          isVerdict: false,
          tooltip: 'Awaiting integrity review before this run can be judged or approved.',
          costsMore,
        });
      }
      const mcpIncomplete = resolveMcpReplayIncomplete(row.card_mcp_replay, rawRung, row.card_incomplete_kinds);
      if (mcpIncomplete) {
        return attach({
          rung: 'incomplete',
          label: 'Incomplete',
          tone: 'neutral',
          isVerdict: false,
          tooltip: mcpIncomplete.subtitle,
          costsMore,
        });
      }
      if (hasMcpReplayIncompleteKind(row.card_incomplete_kinds)) {
        return attach({
          rung: 'incomplete',
          label: 'Incomplete',
          tone: 'neutral',
          isVerdict: false,
          tooltip: 'MCP replay did not produce a usable comparison; this run stays Incomplete.',
          costsMore,
        });
      }
      if (incKinds.includes('baseline_incomplete')) {
        return attach({
          rung: 'incomplete',
          label: 'Incomplete',
          tone: 'neutral',
          isVerdict: false,
          tooltip:
            'The named baseline run is incomplete or unusable (for example, awaiting integrity review), so this comparison cannot be judged yet.',
          costsMore,
        });
      }
      return attach({
        rung: 'incomplete',
        label: 'Incomplete',
        tone: 'neutral',
        isVerdict: false,
        tooltip: 'Too few valid or shared trials to judge reliably.',
        costsMore,
      });
    }
    if (rawRung === 'not_tested') {
      return attach({
        rung: 'not_tested',
        label: 'Not tested',
        tone: 'neutral',
        tooltip: 'This run did not test the target setup.',
        costsMore,
      });
    }
    return attach({
      rung: rawRung,
      label: rawRung.replace(/_/g, ' '),
      tone: verdictTone(rawRung),
      tooltip: `Gate verdict: ${rawRung.replace(/_/g, ' ')}.`,
      costsMore,
    });
  }

  // Legacy rows written before M16 PR-J have no card.* labels.
  const legacy = typeof row.verdict === 'string' ? row.verdict : '';
  const legacyLabels: Record<string, { label: string; tooltip: string }> = {
    improvement: { label: 'Improvement', tooltip: 'Pass rate improved over baseline (legacy verdict).' },
    no_detectable_change: {
      label: 'No detectable change',
      tooltip: 'No regression detected, but smaller drops may be missed (legacy verdict).',
    },
    regression: { label: 'Regression', tooltip: 'Regression detected against baseline (legacy verdict).' },
    incomplete: { label: 'Incomplete', tooltip: 'Too few valid trials to judge (legacy verdict).' },
    no_baseline: { label: 'No baseline', tooltip: 'No earlier baseline run in this slot yet.' },
  };
  const info = legacyLabels[legacy];
  const rung = legacy || 'unknown';
  return {
    rung,
    label: info?.label ?? (legacy ? legacy.replace(/_/g, ' ') : '—'),
    tone: verdictTone(legacy || null),
    isVerdict: Boolean(legacy) && !isNonVerdictRung(rung),
    tooltip: info?.tooltip ?? 'Gate verdict.',
    costsMore,
  };
}

export interface ComparisonRowLike {
  run_id: string;
  card_comparison?: string | null;
  card_arm?: string | null;
}

export type GateDisplayEntry<T extends ComparisonRowLike> =
  | { kind: 'single'; row: T }
  | { kind: 'comparison'; comparisonId: string; rows: Array<{ row: T; arm: string; isCurrent: boolean }> };

function presentLabel(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return null;
  return trimmed;
}

// Group multi-arm comparison runs under card_comparison in newest-first order of their first appearance,
// putting the `current` arm first inside each comparison group. Single-arm runs stay flat.
export function groupGateRows<T extends ComparisonRowLike>(rows: readonly T[]): GateDisplayEntry<T>[] {
  const referencedParents = new Set<string>();
  for (const r of rows) {
    const comp = presentLabel(r.card_comparison);
    if (comp) referencedParents.add(comp);
  }

  const groupIdOf = (r: T): string | null => {
    const comp = presentLabel(r.card_comparison);
    if (comp) return comp;
    if (typeof r.run_id === 'string' && referencedParents.has(r.run_id)) return r.run_id;
    return null;
  };

  const buckets = new Map<string, T[]>();
  const order: Array<{ kind: 'single'; row: T } | { kind: 'comparison'; comparisonId: string }> = [];

  for (const r of rows) {
    const comp = groupIdOf(r);
    if (!comp) {
      order.push({ kind: 'single', row: r });
      continue;
    }
    const existing = buckets.get(comp);
    if (existing) {
      existing.push(r);
    } else {
      buckets.set(comp, [r]);
      order.push({ kind: 'comparison', comparisonId: comp });
    }
  }

  const out: GateDisplayEntry<T>[] = [];
  for (const item of order) {
    if (item.kind === 'single') {
      out.push(item);
      continue;
    }
    const members = buckets.get(item.comparisonId) ?? [];
    const annotated = members.map((row) => {
      const runId = typeof row.run_id === 'string' ? row.run_id : '';
      const explicitArm = presentLabel(row.card_arm);
      const isCurrent = explicitArm === 'current' || (!explicitArm && runId === item.comparisonId);
      const fallbackArm =
        runId === item.comparisonId
          ? 'current'
          : runId.startsWith(`${item.comparisonId}-`)
            ? runId.slice(item.comparisonId.length + 1)
            : runId || '—';
      return { row, arm: explicitArm || fallbackArm, isCurrent };
    });
    annotated.sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      return a.arm.localeCompare(b.arm);
    });
    out.push({ kind: 'comparison', comparisonId: item.comparisonId, rows: annotated });
  }
  return out;
}

export function missableDrop(verdict: string | null | undefined, mde: unknown): string | null {
  if (verdict === 'incomplete') return null;
  const x = n(mde);
  return verdictTone(verdict) === 'warn' && x !== null ? `could miss drops under ${Math.round(x * 100)} pts` : null;
}

export function reasonLines(reasons: readonly unknown[] | string | null | undefined): string[] {
  if (Array.isArray(reasons)) return reasons.map(String).filter(Boolean);
  if (typeof reasons === 'string' && reasons) return [reasons];
  return [];
}

export function firstReason(reasons: readonly unknown[] | string | null | undefined): string | null {
  const list = reasonLines(reasons);
  return list.length ? list[0] : null;
}

export function conclusionTone(conclusion: string | null | undefined): Tone {
  if (conclusion === 'success' || conclusion === 'SUCCEEDED') return 'good';
  if (!conclusion) return 'neutral';
  if (conclusion === 'cancelled' || conclusion === 'CANCELLED') return 'warn';
  return 'bad';
}

// pull_request rows only planned (on GitHub's test merge commit); pushes to main and manual runs deployed what their plan showed. A
// manual run deploys whatever branch it ran on. cap-deploy-plan rows are drift-check plans only (never deploys).
export function ciEventLabel(event: string | null | undefined, ref?: string | null, workflow?: string | null): string {
  if (event === 'schedule') return 'nightly check (plan only)';
  if (event === 'pull_request') return 'PR plan: would change';
  if (event === 'push') return 'deployed (merge to main)';
  if (event === 'workflow_dispatch') {
    if (workflow === 'cap-deploy-plan') return 'check run by an admin (plan only)';
    const branch = ref?.replace(/^refs\/heads\//, '');
    return branch && branch !== 'main' ? `deployed (manual run of ${branch})` : 'deployed (manual run)';
  }
  return event ?? '—';
}

export interface DriftCheckStageRow {
  stage: string;
  conclusion: string | null;
  plan_add: number | string | null;
  plan_change: number | string | null;
  plan_delete: number | string | null;
  event: string | null;
  ref: string | null;
  url: string | null;
  run_id: string | null;
  recorded_at: string;
}

export interface DriftCheckSummary {
  tone: Tone;
  headline: string;
  failedStages: Array<{ stage: string; url: string | null }>;
}

const DRIFT_STALE_HOURS = 26;

function formatScheduleWindow(schedule: DriftCheckSchedule): string {
  if (
    (!schedule.cron || schedule.cron === '0 30 3 * * ?') &&
    (!schedule.timezone || schedule.timezone.toUpperCase() === 'UTC')
  ) {
    return 'daily at 03:30 UTC';
  }
  return [schedule.cron, schedule.timezone].filter(Boolean).join(' ') || 'daily at 03:30 UTC';
}

// Summarizes the nightly drift-check Job schedule + latest cap-deploy-plan rows into the design-note states.
export function summarizeDriftCheck(
  schedule: DriftCheckSchedule | null | undefined,
  rows: readonly DriftCheckStageRow[] | null | undefined,
  now: number = Date.now(),
  target?: string | null
): DriftCheckSummary | null {
  const stageRows = rows ?? [];
  if (schedule?.state === 'not_set_up') {
    return {
      tone: 'neutral',
      headline: 'Nightly check: not set up (upgrade the install)',
      failedStages: [],
    };
  }
  if (schedule?.state === 'unknown') {
    return {
      tone: 'warn',
      headline: `Nightly check: schedule unavailable${schedule.error ? ` (${schedule.error})` : ''}`,
      failedStages: [],
    };
  }

  const failedStages = stageRows
    .filter((r) => conclusionTone(r.conclusion) === 'bad')
    .map((r) => ({ stage: escapeInvisibleUnicode(r.stage), url: r.url }));

  let latestIso: string | null = null;
  let latestMs = -Infinity;
  let latestRow: DriftCheckStageRow | null = null;
  for (const r of stageRows) {
    const t = new Date(r.recorded_at).getTime();
    if (Number.isFinite(t) && t > latestMs) {
      latestMs = t;
      latestIso = r.recorded_at;
      latestRow = r;
    } else if (!latestRow) {
      latestIso = r.recorded_at;
      latestRow = r;
    }
  }

  const age = latestIso ? ago(latestIso, now) : 'never';
  const triggerLabel = latestRow ? ciEventLabel(latestRow.event, latestRow.ref, 'cap-deploy-plan') : '';

  if (schedule?.state === 'paused') {
    if (stageRows.length === 0) {
      return {
        tone: 'neutral',
        headline: 'Nightly check: off (paused). No plan recorded yet.',
        failedStages: [],
      };
    }
    const base = `Nightly check: off (paused); last plan recorded ${age} (${triggerLabel})`;
    if (failedStages.length > 0) {
      return {
        tone: 'bad',
        headline: `${base}; the check couldn't plan ${failedStages.map((f) => f.stage).join(', ')}; open its run`,
        failedStages,
      };
    }
    const hasDrift = stageRows.some(
      (r) => (n(r.plan_add) ?? 0) + (n(r.plan_change) ?? 0) + (n(r.plan_delete) ?? 0) > 0
    );
    return {
      tone: hasDrift ? 'warn' : 'neutral',
      headline: base,
      failedStages: [],
    };
  }

  let totalAdd = 0;
  let totalChange = 0;
  let totalDelete = 0;
  let unknownCounts = false;
  const driftStages: string[] = [];

  for (const r of stageRows) {
    const a = n(r.plan_add);
    const c = n(r.plan_change);
    const d = n(r.plan_delete);
    if (a === null || c === null || d === null) {
      unknownCounts = true;
      continue;
    }
    totalAdd += a;
    totalChange += c;
    totalDelete += d;
    if (a + c + d > 0) {
      driftStages.push(escapeInvisibleUnicode(r.stage));
    }
  }

  if (!schedule || schedule.state === 'no_job' || schedule.state === 'not_kit_job') {
    const cleanTarget = target?.trim();
    const jobName = cleanTarget ? `cap-deploy-${escapeInvisibleUnicode(cleanTarget)}` : 'cap-deploy-<env>';
    const prefix =
      schedule?.state === 'no_job'
        ? `Nightly check: unknown (${jobName} not found)`
        : schedule?.state === 'not_kit_job'
          ? `Nightly check: unknown (a Job named ${jobName} exists but isn't the kit's (no cap_kit tag))`
          : 'Nightly check: unknown';
    if (stageRows.length === 0) {
      return {
        tone: 'warn',
        headline: prefix,
        failedStages: [],
      };
    }
    if (failedStages.length > 0) {
      return {
        tone: 'bad',
        headline: `${prefix}; last plan recorded ${age}; the check couldn't plan ${failedStages.map((f) => f.stage).join(', ')}; open its run`,
        failedStages,
      };
    }
    if (unknownCounts) {
      return {
        tone: 'warn',
        headline: `${prefix}; last plan recorded ${age}: plan counts unknown`,
        failedStages: [],
      };
    }
    if (totalAdd + totalChange + totalDelete === 0) {
      return {
        tone: 'warn',
        headline: `${prefix}; last plan recorded ${age} (last plan: no changes)`,
        failedStages: [],
      };
    }
    return {
      tone: 'warn',
      headline: `${prefix}; last plan recorded ${age}: drift in ${driftStages.join(', ')} (${totalAdd} add, ${totalChange} change, ${totalDelete} delete)`,
      failedStages: [],
    };
  }

  // Strictly schedule.state === 'unpaused'
  const windowLabel = formatScheduleWindow(schedule);
  const prefix = `Nightly check: on, ${windowLabel}`;

  if (stageRows.length === 0) {
    return {
      tone: 'warn',
      headline: `${prefix}; no plan recorded yet`,
      failedStages: [],
    };
  }

  if (failedStages.length > 0) {
    return {
      tone: 'bad',
      headline: `${prefix}; the check couldn't plan ${failedStages.map((f) => f.stage).join(', ')}; open its run`,
      failedStages,
    };
  }

  const ageHours = latestIso ? hoursSince(latestIso, now) : null;
  if (ageHours === null || ageHours > DRIFT_STALE_HOURS) {
    return {
      tone: 'warn',
      headline: `${prefix}; no plan recorded since ${age}`,
      failedStages: [],
    };
  }

  if (unknownCounts) {
    return {
      tone: 'neutral',
      headline: `${prefix}; last plan recorded ${age}: plan counts unknown`,
      failedStages: [],
    };
  }

  if (totalAdd + totalChange + totalDelete === 0) {
    return {
      tone: 'good',
      headline: `${prefix}; last plan recorded ${age}: no drift`,
      failedStages: [],
    };
  }

  return {
    tone: 'warn',
    headline: `${prefix}; last plan recorded ${age}: drift in ${driftStages.join(', ')} (${totalAdd} add, ${totalChange} change, ${totalDelete} delete)`,
    failedStages: [],
  };
}

export function planCounts(add: unknown, change: unknown, del: unknown): string {
  if (n(add) === null && n(change) === null && n(del) === null) return 'no plan';
  return `${count(add)} add · ${count(change)} change · ${count(del)} delete`;
}

export function expiryTone(daysLeft: unknown): Tone {
  const d = n(daysLeft);
  if (d === null) return 'neutral';
  if (d < 7) return 'bad';
  if (d < 21) return 'warn';
  return 'good';
}

export function durationSec(sec: unknown): string {
  const x = n(sec);
  if (x === null || x < 0) return '—';
  const rounded = Math.round(x);
  if (rounded < 60) return `${rounded}s`;
  if (rounded < 3600) {
    const m = Math.floor(rounded / 60);
    const s = rounded % 60;
    return s === 0 ? `${m}m` : `${m}m ${s}s`;
  }
  return `${(x / 3600).toFixed(1)}h`;
}

export function costPerPass(v: unknown): string {
  const x = n(v);
  if (x === null) return 'unknown';
  return money(x);
}

const INVISIBLE_OR_PUA_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Co}]/gu;

export function escapeInvisibleChars(v: string | null | undefined): string {
  if (!v) return '';
  return v.replace(INVISIBLE_OR_PUA_RE, (ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    return `<U+${cp.toString(16).toUpperCase().padStart(4, '0')}>`;
  });
}

const SAFE_CLUSTER_PARAM_RE = /^[a-z0-9][a-z0-9_.+-]{0,63}$/i;

export function sanitizeClusterParam(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  return SAFE_CLUSTER_PARAM_RE.test(trimmed) ? trimmed : null;
}

export function parseClusterFilterParams(search: string): { rule: string | null; harness: string | null } {
  const qs = new URLSearchParams(search.startsWith('?') ? search.slice(1) : search);
  return {
    rule: sanitizeClusterParam(qs.get('rule')),
    harness: sanitizeClusterParam(qs.get('harness')),
  };
}

const INVISIBLE_UNICODE_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Co}]/gu;

export function escapeInvisibleUnicode(value: string | null | undefined): string {
  if (!value) return '';
  return value.replace(INVISIBLE_UNICODE_RE, (ch) => {
    const hex = (ch.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
    return `<U+${hex}>`;
  });
}

const BREAKABLE_DELIMITER_RE = /(?<=[._/:+])(?=[^\s])/;

/**
 * Splits long identifier tokens (e.g. `catalog.schema.service_name` or `variant+arm:model`)
 * after `.`, `_`, `/`, `:`, and `+` so callers can insert `<wbr />` break opportunities at
 * natural segment boundaries without altering copied/selected text.
 */
export function splitBreakableIdentifier(value: string | null | undefined): string[] {
  const escaped = escapeInvisibleChars(value);
  if (!escaped) return [];
  return escaped.split(BREAKABLE_DELIMITER_RE);
}

export function splitBreakableIdentifierKeyed(value: string | null | undefined): Array<{ key: string; text: string }> {
  const parts = splitBreakableIdentifier(value);
  const out: Array<{ key: string; text: string }> = [];
  let offset = 0;
  for (const text of parts) {
    out.push({ key: `${offset}:${text}`, text });
    offset += text.length;
  }
  return out;
}
