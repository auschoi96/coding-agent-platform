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

// Green only when the gate showed the run did better. "No detectable change" is amber: drops smaller than the MDE can still be there.
// Incomplete is red: the run measured too little to judge, which is as much news as a regression.
export function verdictTone(verdict: string | null | undefined): Tone {
  if (verdict === 'regression' || verdict === 'incomplete') return 'bad';
  if (verdict === 'improvement') return 'good';
  if (verdict === 'no_detectable_change') return 'warn';
  return 'neutral';
}

export const VERDICT_LEGEND =
  'Green: did better. Amber: no drop seen, but a smaller drop could be missed (the row says how small). Red: regression, or incomplete (measured too little). Grey: nothing to compare yet.';

export function missableDrop(verdict: string | null | undefined, mde: number | null | undefined): string | null {
  return verdictTone(verdict) === 'warn' && mde != null
    ? `could miss drops under ${Math.round(Number(mde) * 100)} pts`
    : null;
}

export function firstReason(reasons: readonly unknown[] | string | null | undefined): string | null {
  const list = Array.isArray(reasons) ? reasons : typeof reasons === 'string' && reasons ? [reasons] : [];
  return list.length ? String(list[0]) : null;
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
