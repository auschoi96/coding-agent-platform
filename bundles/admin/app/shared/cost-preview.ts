// Pure TypeScript port of evals/harbor/cap_harbor/cost_preview.py's single-arm preview math (S6b).
// Pinned to evals/harbor/tests/fixtures/cost-preview-cases.json via cost-preview.test.ts.
// Rules: "unknown" outranks any number, always with a reason. Never $0, never a hard-coded default cost.

import type { CostPreviewResult, CostRateLimitPreview, CostTimingPreview } from './benchmark-types';

export const DEFAULT_MIN_TRIALS = 3;
export const DEFAULT_TIMEOUT_SECONDS = 7200;
export const TIMEOUT_RISK_FRACTION = 0.8;
export const RATE_LIMIT_RISK_FRACTION = 0.8;
export const DEFAULT_BURST_FACTOR = 1.5;

export interface PriceEntry {
  input: number;
  cache_read: number;
  output: number;
  kind?: string;
  source?: string;
}

export interface HistoryRow {
  model?: unknown;
  suite?: unknown;
  destination_models?: unknown;
  reward_valid?: unknown;
  reward?: unknown;
  input_tokens?: unknown;
  cache_tokens?: unknown;
  output_tokens?: unknown;
  duration_sec?: unknown;
  started_at?: unknown;
  finished_at?: unknown;
  model_requests?: unknown;
  requests?: unknown;
  gateway_requests?: unknown;
  total_requests?: unknown;
  requests_2xx?: unknown;
  requests_4xx?: unknown;
  requests_429?: unknown;
  requests_5xx?: unknown;
}

export interface PreviewOptions {
  tasks: number;
  attempts: number;
  model: string;
  prices: Record<string, PriceEntry>;
  history: HistoryRow[];
  suite?: string | null;
  minTrials?: number;
  nConcurrent?: number | null;
  timeoutSeconds?: number;
  rpmLimit?: number | null;
  burstFactor?: number;
}

const isFiniteNum = (v: unknown, nonNeg = false): v is number =>
  typeof v === 'number' && Number.isFinite(v) && (!nonNeg || v >= 0);

const roundTo = (v: number, digits: number): number => {
  const factor = 10 ** digits;
  return Math.round((v + Number.EPSILON) * factor) / factor;
};

// Half-up integer percentage rounding matching Python cost_preview._pct_round_half_up.
const pctRoundHalfUp = (ratio: number): number => Math.floor(ratio * 100 + 0.5 + 1e-12);

// Parse finite numeric value matching Python float(): rejects booleans and empty/whitespace strings.
function parseFiniteNum(raw: unknown): number | null {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null;
  if (typeof raw === 'string' && raw.trim() === '') return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

const median = (sorted: number[]): number => {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

// Nearest-rank percentile matching Python gate.trial_summary / cost_preview._percentile.
const percentile = (sorted: number[], pct: number): number =>
  sorted[Math.max(0, Math.ceil((pct * sorted.length) / 100) - 1)];

function inspectDestinations(row: HistoryRow): { single: string | null; isMixed: boolean; models: string[] } {
  let raw = row.destination_models;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw) as unknown;
    } catch {
      return { single: null, isMixed: false, models: [] };
    }
  }
  if (!Array.isArray(raw)) return { single: null, isMixed: false, models: [] };
  if (raw.length === 1) {
    const dest: unknown = raw[0];
    return {
      single: typeof dest === 'string' && dest.trim() ? dest : null,
      isMixed: false,
      models: typeof dest === 'string' && dest.trim() ? [dest] : [],
    };
  }
  const models = raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return { single: null, isMixed: models.length > 1, models };
}

function durationSec(row: HistoryRow): number | null {
  if (row.duration_sec !== undefined && row.duration_sec !== null && typeof row.duration_sec !== 'boolean') {
    const val = parseFiniteNum(row.duration_sec);
    return val !== null && val >= 0 ? val : null;
  }
  if (typeof row.started_at === 'string' && typeof row.finished_at === 'string') {
    const start = Date.parse(row.started_at);
    const end = Date.parse(row.finished_at);
    if (!Number.isNaN(start) && !Number.isNaN(end) && end >= start) return (end - start) / 1000;
  }
  return null;
}

/**
 * Expand a model or UC gateway service identifier into ordered lookup keys from most specific
 * to most normalized (deduplicated). Derives from:
 * - `evals/harbor/harbor_job.py` (`resolve_configured_routing` / `_routing_destination_model`):
 *   generic leading `<prefix>/` stripping (no hard-coded provider prefixes).
 * - `server/assistant/runtime.ts` (`lookupPrice`, shared with `server/actions/broker.ts`):
 *   `system.ai.`, `databricks-`, and trailing `-YYYYMMDD` / `@YYYYMMDD` date-suffix stripping.
 */
export function expandModelLookupKeys(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (value: string) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    out.push(value);
  };
  const pushWithDateStrip = (value: string) => {
    if (!value) return;
    push(value);
    const noDate = value.replace(/(?:-|@)\d{8}$/, '');
    if (noDate !== value && noDate) push(noDate);
  };
  const pushCanonical = (value: string) => {
    pushWithDateStrip(value);
    const noSystemAi = value.replace(/^system\.ai\./, '');
    if (noSystemAi !== value) pushWithDateStrip(noSystemAi);
    const noDatabricks = noSystemAi.replace(/^databricks-/, '');
    if (noDatabricks !== noSystemAi) pushWithDateStrip(noDatabricks);
  };

  pushCanonical(trimmed);
  let rest = trimmed;
  while (rest.includes('/')) {
    rest = rest.slice(rest.indexOf('/') + 1).trim();
    if (!rest) break;
    pushCanonical(rest);
  }
  return out;
}

function modelKeysMatch(queryKeys: ReadonlySet<string>, candidate: unknown): boolean {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  if (queryKeys.has(trimmed)) return true;
  for (const key of expandModelLookupKeys(trimmed)) {
    if (queryKeys.has(key)) return true;
  }
  return false;
}

function resolvePriceEntryForDest(dest: string, prices: Record<string, PriceEntry>): PriceEntry | null {
  for (const key of expandModelLookupKeys(dest)) {
    if (!Object.prototype.hasOwnProperty.call(prices, key)) continue;
    const entry = prices[key];
    if (entry) return entry;
  }
  return null;
}

function trialCost(row: HistoryRow, dest: string, prices: Record<string, PriceEntry>): number | null {
  const entry = resolvePriceEntryForDest(dest, prices);
  if (!entry) return null;
  const inp = Number(row.input_tokens);
  const out = Number(row.output_tokens);
  const cache = row.cache_tokens === null || row.cache_tokens === undefined ? 0 : Number(row.cache_tokens);
  if (!isFiniteNum(inp, true) || !isFiniteNum(out, true) || !isFiniteNum(cache, true)) return null;
  return (Math.max(0, inp - cache) * entry.input + cache * entry.cache_read + out * entry.output) / 1_000_000;
}

function resolvePrimary(cands: Array<{ row: HistoryRow; dest: string }>): {
  clean: HistoryRow[];
  primary: string | null;
  tied: string[];
} {
  if (!cands.length) return { clean: [], primary: null, tied: [] };
  const counts = new Map<string, number>();
  for (const { dest } of cands) counts.set(dest, (counts.get(dest) ?? 0) + 1);
  let top = 0;
  for (const c of counts.values()) if (c > top) top = c;
  const topDests = [...counts.entries()]
    .filter(([, c]) => c === top)
    .map(([d]) => d)
    .sort();
  if (topDests.length > 1) return { clean: [], primary: null, tied: topDests };
  const primary = topDests[0];
  return { clean: cands.filter((c) => c.dest === primary).map((c) => c.row), primary, tied: [] };
}

function timingPreview(
  matched: HistoryRow[],
  plannedTrials: number,
  minTrials: number,
  nConcurrent: number | null,
  timeoutSeconds: number,
  blockReason: string
): CostTimingPreview | null {
  if (nConcurrent === null) return null;
  const waves = Math.ceil(plannedTrials / nConcurrent);
  const durs = matched
    .map(durationSec)
    .filter((d): d is number => d !== null)
    .sort((a, b) => a - b);
  if (blockReason || durs.length < minTrials) {
    return {
      known: false,
      n_concurrent: nConcurrent,
      timeout_seconds: timeoutSeconds,
      waves,
      per_trial_median_sec: null,
      per_trial_p75_sec: null,
      wall_median_sec: null,
      wall_p75_sec: null,
      timeout_risk: null,
      sample_trials: durs.length,
      display: 'unknown',
      reason:
        blockReason ||
        `insufficient timing history (${durs.length} trial${durs.length === 1 ? '' : 's'}; need at least ${minTrials})`,
    };
  }
  const p50 = median(durs);
  const p75 = percentile(durs, 75);
  const wallP50 = roundTo(waves * p50, 1);
  const wallP75 = roundTo(waves * p75, 1);
  const risk = waves * p75 > TIMEOUT_RISK_FRACTION * timeoutSeconds;
  return {
    known: true,
    n_concurrent: nConcurrent,
    timeout_seconds: timeoutSeconds,
    waves,
    per_trial_median_sec: roundTo(p50, 1),
    per_trial_p75_sec: roundTo(p75, 1),
    wall_median_sec: wallP50,
    wall_p75_sec: wallP75,
    timeout_risk: risk,
    sample_trials: durs.length,
    display: `${(wallP50 / 60).toFixed(1)} min median / ${(wallP75 / 60).toFixed(1)} min p75 (${waves} waves @ ${nConcurrent} workers)`,
    reason: risk
      ? `p75 wall-clock (${(wallP75 / 60).toFixed(1)} min) exceeds ${Math.round(TIMEOUT_RISK_FRACTION * 100)}% of ${Math.round(timeoutSeconds / 60)} min timeout`
      : '',
  };
}

function trialRequests(row: HistoryRow): number | null {
  for (const raw of [row.model_requests, row.requests, row.gateway_requests, row.total_requests]) {
    if (raw !== undefined && raw !== null && typeof raw !== 'boolean') {
      const num = parseFiniteNum(raw);
      return num !== null && num > 0 ? num : null;
    }
  }
  const parts = [row.requests_2xx, row.requests_4xx, row.requests_429, row.requests_5xx];
  if (parts.some((p) => p !== undefined && p !== null)) {
    let total = 0;
    for (const p of parts) {
      if (p === undefined || p === null) continue;
      const num = parseFiniteNum(p);
      if (num === null || num < 0) return null;
      total += num;
    }
    return total > 0 ? total : null;
  }
  return null;
}

function trialRpm(row: HistoryRow): number | null {
  const req = trialRequests(row);
  const dur = durationSec(row);
  if (req === null || dur === null || dur <= 0) return null;
  const rpm = req / (dur / 60);
  return Number.isFinite(rpm) && rpm > 0 ? rpm : null;
}

function rateLimitPreview(
  matched: HistoryRow[],
  minTrials: number,
  nConcurrent: number | null,
  rpmLimit: number | null,
  burstFactor: number,
  blockReason: string
): CostRateLimitPreview | null {
  if (nConcurrent === null || rpmLimit === null) return null;
  if (!isFiniteNum(rpmLimit) || rpmLimit <= 0) {
    throw new Error(`rpmLimit must be a positive finite number, got ${String(rpmLimit)}`);
  }
  if (!isFiniteNum(burstFactor) || burstFactor < 1) {
    throw new Error(`burstFactor must be a finite number >= 1.0, got ${String(burstFactor)}`);
  }
  const rpms = matched
    .map(trialRpm)
    .filter((v): v is number => v !== null)
    .sort((a, b) => a - b);
  if (blockReason || rpms.length < minTrials) {
    return {
      known: false,
      n_concurrent: nConcurrent,
      rpm_limit: rpmLimit,
      burst_factor: burstFactor,
      per_trial_median_rpm: null,
      per_trial_p75_rpm: null,
      projected_median_rpm: null,
      projected_p75_rpm: null,
      projected_peak_rpm: null,
      utilization_p75: null,
      utilization_peak: null,
      rate_limit_risk: null,
      recommended_max_n_concurrent: null,
      sample_trials: rpms.length,
      display: 'unknown',
      reason:
        blockReason ||
        `insufficient request-rate history (${rpms.length} trial${rpms.length === 1 ? '' : 's'}; need at least ${minTrials})`,
    };
  }
  const p50 = median(rpms);
  const p75 = percentile(rpms, 75);
  const projP50Raw = nConcurrent * p50;
  const projP75Raw = nConcurrent * p75;
  const projPeakRaw = projP75Raw * burstFactor;
  const projP50 = roundTo(projP50Raw, 1);
  const projP75 = roundTo(projP75Raw, 1);
  const projPeak = roundTo(projPeakRaw, 1);
  const utilP75 = roundTo(projP75Raw / rpmLimit, 3);
  const utilPeak = roundTo(projPeakRaw / rpmLimit, 3);
  const risk = projPeakRaw > RATE_LIMIT_RISK_FRACTION * rpmLimit;
  const recMax = Math.max(1, Math.floor((RATE_LIMIT_RISK_FRACTION * rpmLimit) / (p75 * burstFactor)));
  const utilPct = pctRoundHalfUp(utilPeak);
  return {
    known: true,
    n_concurrent: nConcurrent,
    rpm_limit: rpmLimit,
    burst_factor: burstFactor,
    per_trial_median_rpm: roundTo(p50, 2),
    per_trial_p75_rpm: roundTo(p75, 2),
    projected_median_rpm: projP50,
    projected_p75_rpm: projP75,
    projected_peak_rpm: projPeak,
    utilization_p75: utilP75,
    utilization_peak: utilPeak,
    rate_limit_risk: risk,
    recommended_max_n_concurrent: recMax,
    sample_trials: rpms.length,
    display: `${projP50.toFixed(1)} median / ${projP75.toFixed(1)} p75 / ${projPeak.toFixed(1)} peak RPM vs ${rpmLimit} RPM limit (${utilPct}% peak; ${nConcurrent} workers)`,
    reason: risk
      ? `projected peak RPM (${projPeak.toFixed(1)}) exceeds ${pctRoundHalfUp(RATE_LIMIT_RISK_FRACTION)}% of ${rpmLimit} RPM limit (recommend n_concurrent <= ${recMax})`
      : '',
  };
}

export function previewCost({
  tasks,
  attempts,
  model,
  prices,
  history,
  suite = null,
  minTrials = DEFAULT_MIN_TRIALS,
  nConcurrent = null,
  timeoutSeconds = DEFAULT_TIMEOUT_SECONDS,
  rpmLimit = null,
  burstFactor = DEFAULT_BURST_FACTOR,
}: PreviewOptions): CostPreviewResult {
  const m = model.trim();
  const queryKeys = new Set(expandModelLookupKeys(m));
  const plannedTrials = tasks * attempts;
  const byService: Array<{ row: HistoryRow; dest: string }> = [];
  const byDest: Array<{ row: HistoryRow; dest: string }> = [];
  let mixedModelsSkipped = 0;
  for (const row of history) {
    if (row.reward_valid !== true || !isFiniteNum(row.reward)) continue;
    if (!isFiniteNum(row.input_tokens, true) || !isFiniteNum(row.output_tokens, true)) continue;
    if (row.cache_tokens !== null && row.cache_tokens !== undefined && !isFiniteNum(row.cache_tokens, true)) continue;
    const { single: dest, isMixed, models } = inspectDestinations(row);
    if (!dest) {
      if (isMixed && (modelKeysMatch(queryKeys, row.model) || models.some((dm) => modelKeysMatch(queryKeys, dm)))) {
        mixedModelsSkipped += 1;
      }
      continue;
    }
    if (modelKeysMatch(queryKeys, row.model)) byService.push({ row, dest });
    else if (modelKeysMatch(queryKeys, dest)) byDest.push({ row, dest });
  }
  const cands = byService.length ? byService : byDest;

  let matched: HistoryRow[] = [];
  let destModel: string | null = null;
  let scope: CostPreviewResult['history_scope'] = 'insufficient';
  let scopeReason = '';

  if (cands.length) {
    let decided = false;
    if (suite) {
      const ss = cands.filter((c) => c.row.suite === suite);
      const r = resolvePrimary(ss);
      if (r.tied.length && ss.length >= minTrials) {
        scope = 'ambiguous';
        scopeReason = `ambiguous destination model for ${m} in suite ${suite}: tied between ${r.tied.join(', ')}`;
        decided = true;
      } else if (r.clean.length >= minTrials) {
        matched = r.clean;
        destModel = r.primary;
        scope = 'suite';
        decided = true;
      }
    }
    if (!decided) {
      const r = resolvePrimary(cands);
      if (r.tied.length) {
        scope = 'ambiguous';
        scopeReason = `ambiguous destination model for ${m}: tied between ${r.tied.join(', ')}`;
      } else {
        matched = r.clean;
        destModel = r.primary;
        scope = r.clean.length >= minTrials ? 'model_all_suites' : 'insufficient';
      }
    }
  }

  const timing = timingPreview(matched, plannedTrials, minTrials, nConcurrent, timeoutSeconds, scopeReason);
  const validRewards = matched.map((r) => Number(r.reward)).filter((v) => Number.isFinite(v) && v >= 0 && v <= 1);
  const basePassRate =
    !scopeReason && validRewards.length >= minTrials
      ? roundTo(validRewards.reduce((acc, v) => acc + v, 0) / validRewards.length, 4)
      : null;
  const rateLimit = rateLimitPreview(matched, minTrials, nConcurrent, rpmLimit, burstFactor, scopeReason);
  const base = {
    model: m,
    destination_model: destModel,
    suite,
    tasks,
    attempts,
    planned_trials: plannedTrials,
    sample_trials: matched.length,
    base_pass_rate: basePassRate,
    history_scope: scope,
    timing,
    rate_limit: rateLimit,
  };

  if (scopeReason || matched.length < minTrials || !destModel) {
    return {
      ...base,
      known: false,
      per_trial_median_usd: null,
      per_trial_p75_usd: null,
      estimated_median_usd: null,
      estimated_p75_usd: null,
      price_kind: null,
      price_source: null,
      display: 'unknown',
      reason:
        scopeReason ||
        `insufficient usage history for ${m} (${matched.length} valid single-model trial${matched.length === 1 ? '' : 's'}${mixedModelsSkipped > 0 ? `; ${mixedModelsSkipped} skipped for mixed models` : ''}; need at least ${minTrials})`,
    };
  }

  const priceEntry = resolvePriceEntryForDest(destModel, prices);
  if (!priceEntry) {
    return {
      ...base,
      known: false,
      per_trial_median_usd: null,
      per_trial_p75_usd: null,
      estimated_median_usd: null,
      estimated_p75_usd: null,
      price_kind: null,
      price_source: null,
      display: 'unknown',
      reason: `${destModel} has no price in prices.yaml`,
    };
  }

  const costs = matched
    .map((r) => trialCost(r, destModel, prices))
    .filter((c): c is number => c !== null)
    .sort((a, b) => a - b);
  if (costs.length < minTrials) {
    return {
      ...base,
      sample_trials: costs.length,
      known: false,
      per_trial_median_usd: null,
      per_trial_p75_usd: null,
      estimated_median_usd: null,
      estimated_p75_usd: null,
      price_kind: priceEntry.kind ?? null,
      price_source: priceEntry.source ?? null,
      display: 'unknown',
      reason: `insufficient priceable trials for ${m} (${costs.length}; need at least ${minTrials})`,
    };
  }

  const p50 = median(costs);
  const p75 = percentile(costs, 75);
  const estP50 = roundTo(p50 * plannedTrials, 2);
  const estP75 = roundTo(p75 * plannedTrials, 2);
  const scopeNote = suite && scope === 'model_all_suites' ? ', cross-suite' : '';
  return {
    ...base,
    sample_trials: costs.length,
    known: true,
    per_trial_median_usd: roundTo(p50, 4),
    per_trial_p75_usd: roundTo(p75, 4),
    estimated_median_usd: estP50,
    estimated_p75_usd: estP75,
    price_kind: priceEntry.kind ?? null,
    price_source: priceEntry.source ?? null,
    display: `$${estP50.toFixed(2)} median / $${estP75.toFixed(2)} p75 (${plannedTrials} trials; ${priceEntry.kind ?? 'fitted'} prices, n=${costs.length}${scopeNote})`,
    reason: '',
  };
}

// Canonical deterministic JSON string for server-side cost-preview confirmation digest (independent of key order).
export function canonicalCostPreviewPayload(p: CostPreviewResult): string {
  return JSON.stringify({
    model: p.model,
    destination_model: p.destination_model,
    tasks: p.tasks,
    attempts: p.attempts,
    known: p.known,
    sample_trials: p.sample_trials,
    estimated_median_usd: p.estimated_median_usd,
    estimated_p75_usd: p.estimated_p75_usd,
    display: p.display,
    reason: p.reason,
  });
}
