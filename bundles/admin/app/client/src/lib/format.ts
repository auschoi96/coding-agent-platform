// Display helpers. SQL numbers can arrive as strings, so every numeric helper goes through Number().

export type Tone = 'good' | 'bad' | 'warn' | 'neutral';

const n = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};

export function count(v: unknown): string {
  const x = n(v);
  return x === null ? '—' : x.toLocaleString('en-US');
}

export function pct(v: unknown, digits = 0): string {
  const x = n(v);
  return x === null ? '—' : `${(x * 100).toFixed(digits)}%`;
}

export function ratio(part: unknown, whole: unknown, digits = 1): string {
  const p = n(part);
  const w = n(whole);
  return p === null || !w ? '—' : `${((p / w) * 100).toFixed(digits)}%`;
}

export function money(v: unknown, currency: string | null = 'USD'): string {
  const x = n(v);
  return x === null
    ? '—'
    : x.toLocaleString('en-US', { style: 'currency', currency: currency || 'USD', maximumFractionDigits: 2 });
}

export function signed(v: unknown, digits = 2): string {
  const x = n(v);
  return x === null ? '—' : `${x > 0 ? '+' : ''}${x.toFixed(digits)}`;
}

export function utc(ts: string | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? ts : `${d.toISOString().slice(0, 16).replace('T', ' ')}Z`;
}

export function ago(ts: string | null | undefined, now: number = Date.now()): string {
  if (!ts) return 'never';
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

export const sha = (v: string | null | undefined): string => (v ? v.slice(0, 7) : '—');

// "<catalog>.cap_gateway.coding_default" → "coding_default"; "system.ai.x" stays as is.
export function shortModel(v: string | null | undefined): string {
  if (!v) return '—';
  return v.includes('.cap_gateway.') ? v.slice(v.lastIndexOf('.') + 1) : v;
}

export function agentLabel(v: string | null | undefined): string {
  if (!v) return '—';
  return v
    .replace(/^CODING_AGENT_/, '')
    .toLowerCase()
    .replace(/_/g, ' ');
}

// Green for Safe / Better (and legacy improvement). Amber for Inconclusive / No breakage (and legacy no_detectable_change).
// Red for Worse, Broken, Incomplete (and legacy regression). Grey for No baseline / Not tested.
export function verdictTone(verdict: string | null | undefined): Tone {
  if (verdict === 'regression' || verdict === 'incomplete' || verdict === 'worse' || verdict === 'broken') return 'bad';
  if (verdict === 'improvement' || verdict === 'safe' || verdict === 'better') return 'good';
  if (verdict === 'no_detectable_change' || verdict === 'no_breakage' || verdict === 'inconclusive') return 'warn';
  return 'neutral';
}

export const VERDICT_LEGEND =
  'Green: Safe (within margin) or Better. Amber: Inconclusive (interval wider than margin) or No breakage (no margin set), plus Costs more when token volume spikes. Red: Worse, Broken, or Incomplete. Grey: No baseline yet.';

const NO_COSTS_MORE = 'no rise in input tokens per trial';

export interface GateVerdictInput {
  verdict: string | null | undefined;
  card_verdict?: string | null;
  card_better?: string | null;
  card_costs_more?: string | null;
  card_margin?: string | null;
}

export interface GateVerdictDisplay {
  rung: string;
  label: string;
  tone: Tone;
  tooltip: string;
  costsMore: string | null;
}

export function costsMoreReason(cardCostsMore: string | null | undefined): string | null {
  if (!cardCostsMore) return null;
  const kept = cardCostsMore
    .split('; ')
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const lower = part.toLowerCase();
      return lower !== NO_COSTS_MORE && !lower.startsWith('token checks skipped');
    })
    .map((part) => part.replace(/^costs more:\s*/i, '').trim())
    .filter(Boolean);
  return kept.length ? kept.join('; ') : null;
}

function marginPoints(cardMargin: string | null | undefined): number | null {
  if (!cardMargin || cardMargin === 'none') return null;
  const x = n(cardMargin);
  return x !== null && x > 0 ? Math.round(x * 100) : null;
}

// Resolve a gate row's M16 ladder rung (labels['card.*']), with null-safe fallback to legacy harbor_gate_results.verdict for older rows.
export function gateVerdict(row: GateVerdictInput): GateVerdictDisplay {
  const costsMore = costsMoreReason(row.card_costs_more);
  const rawRung = row.card_verdict?.trim().toLowerCase() || null;
  const marginPts = marginPoints(row.card_margin);

  if (rawRung) {
    if (rawRung === 'safe') {
      if (row.card_better?.trim().toLowerCase() === 'true') {
        return {
          rung: 'better',
          label: 'Better',
          tone: 'good',
          tooltip: 'Pass rate improved: the entire 95% confidence interval is above 0.',
          costsMore,
        };
      }
      return {
        rung: 'safe',
        label: 'Safe',
        tone: 'good',
        tooltip:
          marginPts !== null
            ? `Within margin: the 95% interval rules out a drop larger than ${marginPts} pts.`
            : 'No breakage and within the suite margin.',
        costsMore,
      };
    }
    if (rawRung === 'no_breakage') {
      return {
        rung: 'no_breakage',
        label: 'No breakage',
        tone: 'warn',
        tooltip:
          'No hard failure or detected regression, but this suite has no margin (or is regression-only), so Safe cannot be proved.',
        costsMore,
      };
    }
    if (rawRung === 'inconclusive') {
      return {
        rung: 'inconclusive',
        label: 'Inconclusive',
        tone: 'warn',
        tooltip:
          marginPts !== null
            ? `Interval too wide: cannot rule out a drop larger than the ${marginPts}-pt margin.`
            : 'Interval too wide to rule out a drop larger than the suite margin.',
        costsMore,
      };
    }
    if (rawRung === 'worse') {
      return {
        rung: 'worse',
        label: 'Worse',
        tone: 'bad',
        tooltip: 'Statistically significant drop in pass rate compared to baseline.',
        costsMore,
      };
    }
    if (rawRung === 'broken') {
      return {
        rung: 'broken',
        label: 'Broken',
        tone: 'bad',
        tooltip:
          'Hard failure: canary passed, reward hack detected, harness crash rate spiked, or a stable task broke.',
        costsMore,
      };
    }
    if (rawRung === 'incomplete') {
      if (row.verdict === 'no_baseline') {
        return {
          rung: 'no_baseline',
          label: 'No baseline',
          tone: 'neutral',
          tooltip: 'No earlier baseline run in this slot yet.',
          costsMore,
        };
      }
      return {
        rung: 'incomplete',
        label: 'Incomplete',
        tone: 'bad',
        tooltip: 'Too few valid or shared trials to judge reliably.',
        costsMore,
      };
    }
    if (rawRung === 'not_tested') {
      return {
        rung: 'not_tested',
        label: 'Not tested',
        tone: 'neutral',
        tooltip: 'This run did not test the target setup.',
        costsMore,
      };
    }
    return {
      rung: rawRung,
      label: rawRung.replace(/_/g, ' '),
      tone: verdictTone(rawRung),
      tooltip: `Gate verdict: ${rawRung.replace(/_/g, ' ')}.`,
      costsMore,
    };
  }

  // Legacy rows written before M16 PR-J have no card.* labels.
  const legacy = row.verdict ?? '';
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
  return {
    rung: legacy || 'unknown',
    label: info?.label ?? (legacy ? legacy.replace(/_/g, ' ') : '—'),
    tone: verdictTone(legacy || null),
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

function presentLabel(v: string | null | undefined): string | null {
  const trimmed = v?.trim();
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
    if (referencedParents.has(r.run_id)) return r.run_id;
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
      const explicitArm = presentLabel(row.card_arm);
      const isCurrent = explicitArm === 'current' || (!explicitArm && row.run_id === item.comparisonId);
      const fallbackArm =
        row.run_id === item.comparisonId
          ? 'current'
          : row.run_id.startsWith(`${item.comparisonId}-`)
            ? row.run_id.slice(item.comparisonId.length + 1)
            : row.run_id;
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
// manual run deploys whatever branch it ran on.
export function ciEventLabel(event: string | null | undefined, ref?: string | null): string {
  if (event === 'pull_request') return 'PR plan: would change';
  if (event === 'push') return 'deployed (merge to main)';
  if (event === 'workflow_dispatch') {
    const branch = ref?.replace(/^refs\/heads\//, '');
    return branch && branch !== 'main' ? `deployed (manual run of ${branch})` : 'deployed (manual run)';
  }
  return event ?? '—';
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
