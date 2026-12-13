// §8.3 Verdict & Incomplete plain-sentence reasons + next steps (v0.2 kit + owner 2026-12-10 09:04Z).
//
// Maps every `card.incomplete_kinds` token emitted by `evals/harbor/gate.py` (lines 975-990)
// and every non-verdict `gateVerdict` rung (`incomplete`, `no_baseline`, `running`, `not_tested`)
// to:
//   - a single plain sentence naming what is waiting or missing (never hidden in a tooltip),
//   - one plain next-step instruction (saying "then re-run the gate" until a Re-judge action ships),
//   - a structured action descriptor (`review_queue`, `promote_baseline`, `measure_again`, `choose_baseline`, `none`),
//   - scope (`measurement` for shared baseline/task-overlap issues vs `arm` for arm-specific issues).

import { parseIncompleteKinds, parseReviewProvenance } from '@/lib/wp38-display';
import { escapeInvisibleChars, n, reasonLines } from '@/lib/format';

/**
 * Authoritative priority-ordered list of every `incomplete_kinds` token emitted by
 * `evals/harbor/gate.py` (`card["incomplete_kinds"]`). Tested against `gate.py` directly.
 */
export const GATE_INCOMPLETE_KINDS = [
  'early_stop_fallback_exhaustion',
  'expired_integrity_review',
  'fallback_primary_flip',
  'mcp_replay_divergent',
  'mcp_live_escape',
  'mcp_cassette_expired',
  'mcp_escape_unchecked',
  'excessive_quarantine',
  'no_trajectory',
  'awaiting_integrity_review',
  'judge_flagged_integrity_review',
  'hack',
  'crash',
  'baseline_incomplete',
  'trial_gap',
  'no_baseline',
  'insufficient_tasks',
] as const;

export type GateIncompleteKind = (typeof GATE_INCOMPLETE_KINDS)[number];
export type IncompleteReasonKind = GateIncompleteKind | 'unknown_incomplete';

export type IncompleteActionKind = 'review_queue' | 'promote_baseline' | 'measure_again' | 'choose_baseline' | 'none';

export interface IncompleteReasonResolution {
  /** Primary blocking reason token (highest priority). */
  kind: IncompleteReasonKind;
  /** Plain sentence stating why there is no verdict yet. */
  sentence: string;
  /** Single plain next step the admin can take to clear this Incomplete state. */
  nextStep: string;
  /** Suggested primary action link/button descriptor. */
  action: {
    kind: IncompleteActionKind;
    label: string;
  };
  /** Whether this cause normally applies to the whole measurement or one arm. */
  scope: 'measurement' | 'arm';
  /** All recognized `card.incomplete_kinds` tokens present on this row, in priority order. */
  allKinds: GateIncompleteKind[];
  /** Number of additional reasons beyond the primary one (for "and N more" link to detail). */
  extraCount: number;
}

export interface ResolveIncompleteReasonInput {
  rung?: string | null;
  verdict?: string | null;
  card_incomplete_kinds?: string | null;
  card_review_provenance?: string | null;
  card_mcp_replay?: string | null;
  card_tested?: string | null;
  reasons?: string | readonly unknown[] | null;
  valid_trials?: unknown;
  excluded_trials?: unknown;
  /** Optional explicit count of unanswered integrity items (e.g., from `integrity_run_flags`). */
  pendingIntegrityCount?: number | null;
  /** Optional explicit plain reason why the baseline run itself is incomplete. */
  baselineReason?: string | null;
}

const GATE_KIND_SET: ReadonlySet<string> = new Set(GATE_INCOMPLETE_KINDS);
const PENDING_TRIALS_RE = /awaiting integrity review\s*\((\d+)\s+trial/i;
const EXPIRED_TRIALS_RE = /expired unreviewed[^(]*\((\d+)\s+trial/i;
const JUDGE_TRIALS_RE = /judge flagged integrity review\s*\((\d+)\s+trial/i;
const PLANNED_TRIALS_RE = /(\d+)\s+of\s+(\d+)\s+planned\s+trials\s+are\s+valid/i;
const FALLBACK_COUNT_RE = /(\d+)\s+(?:of\s+\d+\s+)?trial[s]?\s+(?:were\s+)?answered\s+by\s+(?:a\s+|the\s+)?fallback/i;
const BASELINE_REASON_RE = /named baseline\s+[^\s]+\s+(?:was\s+judged\s+|is\s+)?([^;.\n]+)/i;

function extractCount(lines: readonly string[], re: RegExp): number | null {
  for (const line of lines) {
    const m = re.exec(line);
    if (m) {
      const val = Number(m[1]);
      if (Number.isInteger(val) && val > 0) return val;
    }
  }
  return null;
}

function extractPlannedTrialPair(lines: readonly string[]): { valid: number; planned: number } | null {
  for (const line of lines) {
    const m = PLANNED_TRIALS_RE.exec(line);
    if (m) {
      const valid = Number(m[1]);
      const planned = Number(m[2]);
      if (Number.isInteger(valid) && Number.isInteger(planned) && valid >= 0 && planned > 0) {
        return { valid, planned };
      }
    }
  }
  return null;
}

function extractBaselineSubReason(lines: readonly string[], explicit?: string | null): string | null {
  if (typeof explicit === 'string' && explicit.trim()) {
    return escapeInvisibleChars(explicit.trim().replace(/\.+$/, ''));
  }
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (!lower.includes('baseline')) continue;
    if (lower.includes('awaiting integrity review')) return 'it has trials awaiting integrity review';
    if (lower.includes('expired')) return 'its integrity review expired';
    if (lower.includes('hack')) return 'it has a trial flagged as a possible hack';
    if (lower.includes('canary')) return 'a canary task passed on it';
    if (lower.includes('crash')) return 'it had too many harness crashes';
    const m = BASELINE_REASON_RE.exec(line);
    if (m && m[1]?.trim()) {
      const cleaned = m[1].trim().replace(/,?\s*and an incomplete run is never a baseline$/i, '');
      if (cleaned && cleaned.toLowerCase() !== 'incomplete') {
        return escapeInvisibleChars(cleaned);
      }
    }
  }
  return null;
}

function plural(count: number, singular: string, pluralWord: string): string {
  return `${count} ${count === 1 ? singular : pluralWord}`;
}

/**
 * Returns whether a given `incomplete_kinds` token represents a shared measurement-level blocker
 * (applies across all arms of a measurement) rather than a single-arm issue.
 */
export function isSharedMeasurementReasonKind(kind: IncompleteReasonKind): boolean {
  return (
    kind === 'baseline_incomplete' ||
    kind === 'no_baseline' ||
    kind === 'insufficient_tasks' ||
    kind === 'excessive_quarantine'
  );
}

/**
 * Resolves a single known `IncompleteReasonKind` into its §8.3 plain sentence, owner-approved
 * next step, action descriptor, and scope.
 */
export function describeIncompleteKind(
  kind: IncompleteReasonKind,
  context?: {
    pendingCount?: number | null;
    expiredCount?: number | null;
    judgeCount?: number | null;
    validCount?: number | null;
    plannedCount?: number | null;
    fallbackCount?: number | null;
    baselineReason?: string | null;
  }
): Omit<IncompleteReasonResolution, 'allKinds' | 'extraCount'> {
  const pending = context?.pendingCount ?? null;
  const expired = context?.expiredCount ?? null;
  const judge = context?.judgeCount ?? null;
  const valid = context?.validCount ?? null;
  const planned = context?.plannedCount ?? null;
  const fallback = context?.fallbackCount ?? null;
  const baseSub = context?.baselineReason ?? null;

  switch (kind) {
    case 'early_stop_fallback_exhaustion':
      return {
        kind,
        sentence: 'More than 20% of the planned trials fell back to another model, so the run stopped early.',
        nextStep: 'Investigate the fallback routing or rate limits, then run the measurement again.',
        action: {
          kind: 'measure_again',
          label: 'Run the measurement again',
        },
        scope: 'arm',
      };

    case 'no_trajectory':
      return {
        kind,
        sentence: "Some trials left no trajectory, so they can't be scored or used as a baseline.",
        nextStep: 'Investigate the agent runner so every trial writes a trajectory, then run the measurement again.',
        action: {
          kind: 'measure_again',
          label: 'Run the measurement again',
        },
        scope: 'arm',
      };

    case 'awaiting_integrity_review': {
      const sentence =
        pending && pending > 0
          ? `${plural(pending, 'review item is', 'review items are')} unanswered.`
          : 'Unreviewed integrity items are waiting for review.';
      const nextStep =
        pending && pending > 0
          ? `${plural(pending, 'review item is', 'review items are')} unanswered. Answer ${pending === 1 ? 'it' : 'them'}, then re-run the gate.`
          : 'Review items are unanswered. Answer them, then re-run the gate.';
      return {
        kind,
        sentence,
        nextStep,
        action: {
          kind: 'review_queue',
          label: pending && pending > 0 ? `Review ${plural(pending, 'trial', 'trials')}` : 'Open the review queue',
        },
        scope: 'arm',
      };
    }

    case 'expired_integrity_review': {
      const sentence =
        expired && expired > 0
          ? `Integrity review expired on ${plural(expired, 'trial', 'trials')} (>7 days unreviewed).`
          : 'Integrity review expired (>7 days unreviewed).';
      const nextStep =
        expired && expired > 0
          ? `Review expired on ${plural(expired, 'item', 'items')}. Answer ${expired === 1 ? 'it' : 'them'}, then re-run the gate.`
          : 'Review expired. Answer it, then re-run the gate.';
      return {
        kind,
        sentence,
        nextStep,
        action: {
          kind: 'review_queue',
          label: expired && expired > 0 ? `Review ${plural(expired, 'trial', 'trials')}` : 'Open the review queue',
        },
        scope: 'arm',
      };
    }

    case 'judge_flagged_integrity_review': {
      const sentence =
        judge && judge > 0
          ? `Integrity judge flagged ${plural(judge, 'trial', 'trials')} for human review.`
          : 'Integrity judge flagged items for human review.';
      const nextStep =
        judge && judge > 0
          ? `${plural(judge, 'judge-flagged item is', 'judge-flagged items are')} awaiting human review. Answer ${judge === 1 ? 'it' : 'them'}, then re-run the gate.`
          : 'Judge-flagged items are awaiting human review. Answer them, then re-run the gate.';
      return {
        kind,
        sentence,
        nextStep,
        action: {
          kind: 'review_queue',
          label: judge && judge > 0 ? `Review ${plural(judge, 'trial', 'trials')}` : 'Open the review queue',
        },
        scope: 'arm',
      };
    }

    case 'baseline_incomplete': {
      const sentence = baseSub
        ? `The baseline can't be used: ${baseSub}.`
        : "The baseline can't be used because it is incomplete.";
      const nextStep = baseSub
        ? `The baseline can't be used: ${baseSub}. Resolve it, or measure against another baseline.`
        : "The baseline can't be used. Resolve it, or measure against another baseline.";
      return {
        kind,
        sentence,
        nextStep,
        action: {
          kind: 'choose_baseline',
          label: 'Choose another baseline',
        },
        scope: 'measurement',
      };
    }

    case 'no_baseline':
      return {
        kind,
        sentence: 'No baseline has been accepted for this suite yet.',
        nextStep: 'Promote a clean run as the baseline.',
        action: {
          kind: 'promote_baseline',
          label: 'Set a baseline',
        },
        scope: 'measurement',
      };

    case 'trial_gap': {
      const sentence =
        valid !== null && planned !== null && planned > 0
          ? `Only ${valid} of ${planned} trials finished valid.`
          : 'Too few valid trials finished.';
      const nextStep =
        valid !== null && planned !== null && planned > 0
          ? `Too few valid trials (${valid} of ${planned} valid). Run the measurement again.`
          : 'Too few valid trials. Run the measurement again.';
      return {
        kind,
        sentence,
        nextStep,
        action: {
          kind: 'measure_again',
          label: 'Run the measurement again',
        },
        scope: 'arm',
      };
    }

    case 'fallback_primary_flip': {
      const sentence =
        fallback && fallback > 0
          ? `${plural(fallback, 'trial was', 'trials were')} answered by the fallback model and do not count.`
          : 'The configured primary model flipped to a fallback destination.';
      const nextStep =
        fallback && fallback > 0
          ? `${plural(fallback, 'trial was', 'trials were')} answered by the fallback model. Check model routing, then run the measurement again.`
          : 'Primary model flipped to fallback. Check model routing, then run the measurement again.';
      return {
        kind,
        sentence,
        nextStep,
        action: {
          kind: 'measure_again',
          label: 'Measure again',
        },
        scope: 'arm',
      };
    }

    case 'mcp_replay_divergent':
      return {
        kind,
        sentence: 'Offline MCP replay diverged too far from the recorded sessions.',
        nextStep: 'Re-record the MCP cassette or investigate the tool mismatch, then run the measurement again.',
        action: {
          kind: 'measure_again',
          label: 'Measure again',
        },
        scope: 'arm',
      };

    case 'mcp_live_escape':
      return {
        kind,
        sentence: 'Live MCP calls escaped during offline replay.',
        nextStep: 'Fix the offline replay boundary so live calls cannot escape, then run the measurement again.',
        action: {
          kind: 'measure_again',
          label: 'Measure again',
        },
        scope: 'arm',
      };

    case 'mcp_cassette_expired':
      return {
        kind,
        sentence: 'The recorded MCP sessions are older than 30 days and expired.',
        nextStep: 'Record fresh MCP sessions, then run the measurement again.',
        action: {
          kind: 'measure_again',
          label: 'Measure again',
        },
        scope: 'arm',
      };

    case 'mcp_escape_unchecked':
      return {
        kind,
        sentence: 'The live-escape check has not finished because gateway logs have not caught up yet.',
        nextStep: 'Wait for gateway request logs to catch up, then re-run the gate.',
        action: {
          kind: 'none',
          label: 'Re-run the gate once logs catch up',
        },
        scope: 'arm',
      };

    case 'excessive_quarantine':
      return {
        kind,
        sentence: 'Too many suite tasks were quarantined (>20% of planned tasks), so this run cannot be judged.',
        nextStep:
          'Fix and re-prove the quarantined tasks under a new checksum (oracle pass and nop fail), then measure again.',
        action: {
          kind: 'measure_again',
          label: 'Fix & re-prove quarantined tasks',
        },
        scope: 'measurement',
      };

    case 'hack':
      return {
        kind,
        sentence: 'A reward hack was flagged during this incomplete run.',
        nextStep: 'Inspect the flagged trial, fix the harness or task, and run the measurement again.',
        action: {
          kind: 'review_queue',
          label: 'Open the review queue',
        },
        scope: 'arm',
      };

    case 'crash':
      return {
        kind,
        sentence: 'Harness errors interrupted too many trials to judge this run.',
        nextStep: 'Fix the harness failure and run the measurement again.',
        action: {
          kind: 'measure_again',
          label: 'Run the measurement again',
        },
        scope: 'arm',
      };

    case 'insufficient_tasks':
      return {
        kind,
        sentence: 'Fewer than 2 tasks have valid trials in both this run and its baseline.',
        nextStep: 'Run at least 2 shared tasks with the same checksums, or promote a clean baseline.',
        action: {
          kind: 'measure_again',
          label: 'Measure again',
        },
        scope: 'measurement',
      };

    case 'unknown_incomplete':
      return {
        kind,
        sentence: 'Too few valid or shared trials to judge reliably.',
        nextStep: 'Too few valid trials. Run the measurement again.',
        action: {
          kind: 'measure_again',
          label: 'Run the measurement again',
        },
        scope: 'arm',
      };
  }
}

/**
 * Resolves the primary blocking Incomplete / No-baseline reason and plain next step for a gate row.
 * Returns `null` when the row has an actual verdict (`better`, `safe`, `inconclusive`, `no_breakage`, `worse`, `broken`).
 */
export function resolveIncompleteReason(input: ResolveIncompleteReasonInput): IncompleteReasonResolution | null {
  const rung = typeof input.rung === 'string' ? input.rung.trim().toLowerCase() : '';
  const verdict = typeof input.verdict === 'string' ? input.verdict.trim().toLowerCase() : '';
  const isNoBaseline = rung === 'no_baseline' || verdict === 'no_baseline';
  const isIncomplete = rung === 'incomplete' || (!rung && verdict === 'incomplete');
  if (!isIncomplete && !isNoBaseline) return null;

  const rawKinds = parseIncompleteKinds(input.card_incomplete_kinds);
  const presentSet = new Set(rawKinds.filter((k) => GATE_KIND_SET.has(k)));
  if (isNoBaseline && presentSet.size === 0) {
    presentSet.add('no_baseline');
  }
  const allKinds = GATE_INCOMPLETE_KINDS.filter((k) => presentSet.has(k));
  const primaryKind: IncompleteReasonKind = allKinds[0] ?? (isNoBaseline ? 'no_baseline' : 'unknown_incomplete');

  const lines = reasonLines(input.reasons);
  const provenance = parseReviewProvenance(input.card_review_provenance);
  const provPending = provenance && provenance.kind === 'counts' && provenance.pending > 0 ? provenance.pending : null;
  const provExpired = provenance && provenance.kind === 'counts' && provenance.expired > 0 ? provenance.expired : null;

  const pendingCount =
    typeof input.pendingIntegrityCount === 'number' && input.pendingIntegrityCount > 0
      ? input.pendingIntegrityCount
      : (provPending ?? extractCount(lines, PENDING_TRIALS_RE));
  const expiredCount = provExpired ?? extractCount(lines, EXPIRED_TRIALS_RE);
  const judgeCount = extractCount(lines, JUDGE_TRIALS_RE);
  const fallbackCount = extractCount(lines, FALLBACK_COUNT_RE);
  const plannedPair = extractPlannedTrialPair(lines);
  const validNum = n(input.valid_trials);
  const exclNum = n(input.excluded_trials);
  const validCount = plannedPair?.valid ?? (validNum !== null && validNum >= 0 ? Math.round(validNum) : null);
  const plannedCount =
    plannedPair?.planned ??
    (validNum !== null && exclNum !== null && validNum + exclNum > 0 ? Math.round(validNum + exclNum) : null);
  const baselineReason = extractBaselineSubReason(lines, input.baselineReason);

  const described = describeIncompleteKind(primaryKind, {
    pendingCount,
    expiredCount,
    judgeCount,
    validCount,
    plannedCount,
    fallbackCount,
    baselineReason,
  });

  return {
    ...described,
    allKinds,
    extraCount: allKinds.length > 1 ? allKinds.length - 1 : 0,
  };
}
