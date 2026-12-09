// Shared helpers for discarded pilot ("shakedown-*") runs in Measure and Evaluations.
// Matches `evals/harbor/gate.py` (`NON_BASELINE_VARIANT_PREFIXES = ("shakedown-",)`)
// and `server/actions/broker.ts` (`VARIANT_RE = /^[a-z0-9][a-z0-9._:@/+-]{0,79}$/`).

import { MAX_ARM_NAME_CHARS, MAX_REASON_CHARS } from './action-types';

export const SHAKEDOWN_VARIANT_PREFIX = 'shakedown-';
/**
 * Capped at 35 chars (slug <= 14) so `arms.py:76` `f"{variant}+arm:{name}"`
 * (up to `+5 + MAX_ARM_NAME_CHARS (40) = +45` chars) always stays within `harbor_job.py:98`'s 80-char total limit.
 */
export const MAX_SHAKEDOWN_VARIANT_CHARS = 80 - ('+arm:'.length + MAX_ARM_NAME_CHARS);
export const PILOT_SKIP_REASON_PREFIX = 'skip-pilot: ';
export const PILOT_NO_AUTO_DROP_NOTE = 'Advisory only — no task is auto-dropped.';

export type PilotTaskAdvisoryFlag = 'aced_all_arms' | 'failed_all_arms' | null;

export const PILOT_ADVISORY_LABELS: Record<Exclude<PilotTaskAdvisoryFlag, null>, string> = {
  aced_all_arms: 'aced by every arm',
  failed_all_arms: 'failed by every arm',
};

export interface PilotSuiteSignal {
  hasContinuousMetrics?: boolean;
  profile?: {
    suite_role?: string | null;
  } | null;
}

export interface PilotRecommendation {
  recommended: boolean;
  reasons: string[];
}

export interface PilotTaskRateSqlRow {
  run_id: string;
  comparison: string | null;
  arm: string;
  task_name: string;
  pass_count: number;
  trial_count: number;
}

export interface PilotTaskArmStat {
  arm: string;
  passCount: number;
  trialCount: number;
  passRate: number | null;
}

export interface PilotTaskReadoutRow {
  taskName: string;
  byArm: Record<string, PilotTaskArmStat>;
  flag: PilotTaskAdvisoryFlag;
  flagLabel: string | null;
}

export interface PilotTaskReadoutSummary {
  arms: string[];
  tasks: PilotTaskReadoutRow[];
  acedCount: number;
  failedCount: number;
}

/**
 * True when a variant designates a discarded shakedown pilot run (`shakedown` or `shakedown-*`),
 * mirroring `evals/harbor/gate.py:is_non_baseline_variant`.
 */
export function isShakedownVariant(variant: string | null | undefined): boolean {
  if (typeof variant !== 'string') return false;
  const norm = variant.trim().toLowerCase();
  return norm === 'shakedown' || norm.startsWith(SHAKEDOWN_VARIANT_PREFIX);
}

/**
 * Formats the canonical discarded pilot variant `shakedown-<suite-slug>-<YYYY-MM-DD>` (UTC).
 * Capped at `MAX_SHAKEDOWN_VARIANT_CHARS` (35 chars, slug <= 14) so `arms.py` `+arm:<name>` stays <= 80 chars.
 */
export function buildShakedownVariant(suitePath: string, now: Date = new Date()): string {
  const utcDate = now.toISOString().slice(0, 10);
  const rawBase = (suitePath || '').trim().split('/').pop() ?? '';
  const withoutExt = rawBase.replace(/\.ya?ml$/i, '');
  const rawSlug = withoutExt
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  const maxSlugLen = MAX_SHAKEDOWN_VARIANT_CHARS - SHAKEDOWN_VARIANT_PREFIX.length - 1 - utcDate.length;
  const boundedSlug = (rawSlug || 'suite').slice(0, maxSlugLen).replace(/-+$/g, '') || 'suite';
  return `${SHAKEDOWN_VARIANT_PREFIX}${boundedSlug}-${utcDate}`;
}

/**
 * Mirrors `eval_pilot_task_rates.obo.sql` (`COALESCE(try_element_at(t.rewards, 'integrity'), 1) <> 0`)
 * and `gate.py:2729`: only explicit `integrity === 0` is a failure; a missing `integrity` key is valid.
 */
export function isPilotTrialIntegrityValid(rewards: Readonly<Record<string, number>> | null | undefined): boolean {
  if (!rewards || !('integrity' in rewards) || rewards.integrity === undefined || rewards.integrity === null) {
    return true;
  }
  return rewards.integrity !== 0;
}

/**
 * Fail-soft check for whether a task's `tests/metrics.json` declares any `kind: "continuous"` metric.
 * Supports canonical object-keyed maps (`{ "<metric_name>": { kind: "continuous", ... } }`) as well as
 * list or `{ metrics: [...] }` shapes.
 */
export function hasContinuousMetricInMetricsJson(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object') return false;
  let entries: unknown[];
  if (Array.isArray(parsed)) {
    entries = parsed;
  } else {
    const rec = parsed as Record<string, unknown>;
    entries = Array.isArray(rec.metrics) ? rec.metrics : Object.values(rec);
  }
  for (const item of entries) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const kind = (item as Record<string, unknown>).kind;
    if (typeof kind === 'string' && kind.trim().toLowerCase() === 'continuous') {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates whether the discarded pilot toggle should be pre-ticked ("recommended").
 * Default is OFF for curated binary suites; recommended (pre-ticked) ONLY when the suite
 * declares continuous metrics OR is a population value suite (`suite_role === 'value'`).
 */
export function evaluatePilotRecommendation(opts: {
  suiteInfo?: PilotSuiteSignal | null;
  groupSuites?: ReadonlyArray<{ role?: string | null; suiteInfo?: PilotSuiteSignal | null }>;
}): PilotRecommendation {
  const reasons: string[] = [];
  const signals: PilotSuiteSignal[] = [];

  if (opts.groupSuites && opts.groupSuites.length > 0) {
    let hasValueRole = false;
    for (const g of opts.groupSuites) {
      if (g.role === 'value' || g.suiteInfo?.profile?.suite_role === 'value') {
        hasValueRole = true;
      }
      if (g.suiteInfo) signals.push(g.suiteInfo);
    }
    if (signals.some((s) => s.hasContinuousMetrics === true)) {
      reasons.push('suite declares continuous metrics');
    }
    if (hasValueRole) {
      reasons.push('population value suite');
    }
  } else if (opts.suiteInfo) {
    if (opts.suiteInfo.hasContinuousMetrics === true) {
      reasons.push('suite declares continuous metrics');
    }
    if (opts.suiteInfo.profile?.suite_role === 'value') {
      reasons.push('population value suite');
    }
  }

  return {
    recommended: reasons.length > 0,
    reasons,
  };
}

/**
 * Formats an audit reason for skipping a recommended pilot, capped cleanly to `MAX_REASON_CHARS`.
 */
export function formatSkipPilotReason(rawReason: string): string {
  const cleaned = rawReason.trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';
  const prefixed = cleaned.toLowerCase().startsWith(PILOT_SKIP_REASON_PREFIX)
    ? cleaned
    : `${PILOT_SKIP_REASON_PREFIX}${cleaned}`;
  return prefixed.slice(0, MAX_REASON_CHARS);
}

/**
 * Aggregates per-task pass rates across all arms of a discarded pilot run and computes
 * advisory "aced by every arm" / "failed by every arm" flags.
 * Never drops or filters out any task (Austin's 00:56Z rule).
 */
export function summarizePilotTaskReadout(
  rows: ReadonlyArray<PilotTaskRateSqlRow>,
  opts: { selectedRunId: string; comparisonId?: string | null }
): PilotTaskReadoutSummary {
  const compId = opts.comparisonId?.trim() || '';
  const matched = rows.filter((r) => {
    if (!r || typeof r.task_name !== 'string' || !r.task_name.trim()) return false;
    if (compId) {
      return (r.comparison?.trim() || '') === compId || r.run_id === opts.selectedRunId;
    }
    return r.run_id === opts.selectedRunId;
  });

  if (matched.length === 0) {
    return { arms: [], tasks: [], acedCount: 0, failedCount: 0 };
  }

  const armSet = new Set<string>();
  const taskMap = new Map<string, Map<string, { passCount: number; trialCount: number }>>();

  for (const r of matched) {
    const taskName = r.task_name.trim();
    const arm = (r.arm || 'current').trim() || 'current';
    const trials = Number.isFinite(r.trial_count) && r.trial_count > 0 ? Math.floor(r.trial_count) : 0;
    const passes = Number.isFinite(r.pass_count) && r.pass_count > 0 ? Math.min(trials, Math.floor(r.pass_count)) : 0;
    if (trials <= 0) continue;

    armSet.add(arm);
    let perArm = taskMap.get(taskName);
    if (!perArm) {
      perArm = new Map();
      taskMap.set(taskName, perArm);
    }
    const prev = perArm.get(arm) ?? { passCount: 0, trialCount: 0 };
    perArm.set(arm, {
      passCount: prev.passCount + passes,
      trialCount: prev.trialCount + trials,
    });
  }

  const arms = Array.from(armSet).sort((a, b) => {
    if (a === 'current' && b !== 'current') return -1;
    if (b === 'current' && a !== 'current') return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });

  const taskNames = Array.from(taskMap.keys()).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  let acedCount = 0;
  let failedCount = 0;

  const tasks: PilotTaskReadoutRow[] = taskNames.map((taskName) => {
    const perArm = taskMap.get(taskName)!;
    const byArm: Record<string, PilotTaskArmStat> = {};
    let armsWithTrials = 0;
    let allAced = true;
    let allFailed = true;

    for (const arm of arms) {
      const counts = perArm.get(arm);
      const passCount = counts?.passCount ?? 0;
      const trialCount = counts?.trialCount ?? 0;
      const passRate = trialCount > 0 ? passCount / trialCount : null;
      byArm[arm] = { arm, passCount, trialCount, passRate };
      if (trialCount > 0) {
        armsWithTrials += 1;
        if (passCount < trialCount) allAced = false;
        if (passCount > 0) allFailed = false;
      } else {
        allAced = false;
        allFailed = false;
      }
    }

    let flag: PilotTaskAdvisoryFlag = null;
    if (arms.length > 0 && armsWithTrials === arms.length) {
      if (allAced) {
        flag = 'aced_all_arms';
        acedCount += 1;
      } else if (allFailed) {
        flag = 'failed_all_arms';
        failedCount += 1;
      }
    }

    return {
      taskName,
      byArm,
      flag,
      flagLabel: flag ? PILOT_ADVISORY_LABELS[flag] : null,
    };
  });

  return { arms, tasks, acedCount, failedCount };
}
