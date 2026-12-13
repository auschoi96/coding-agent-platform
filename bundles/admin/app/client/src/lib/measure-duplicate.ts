// Pure client-side pre-launch advisories for MeasureCandidateModal (next10):
// 1. Duplicate-measurement warning (zero new SQL queries: reuses already-loaded eval history + config versions).
// 2. 1-task-suite comparison warning (2+ arm comparisons on a 1-task suite cannot compute a paired interval
//    and are structurally guaranteed `incomplete` before launch).
// Both advisories are strictly non-blocking warnings — they NEVER disable the Propose button.

import { normalizeMcpList, normalizeSkillList, stripHarborModelProvider } from '@/lib/measure-candidate';
import type { EvalJobKey } from '../../../shared/action-types';
import type { ConfigVersionRow } from '../../../shared/evals-config-version';
import { encodeCompareParam } from '../../../shared/evals-measurements';
import { isShakedownVariant } from '../../../shared/pilot-shakedown';

/** Default lookback window for duplicate-measurement warnings (7 days). */
export const DUPLICATE_LOOKBACK_HOURS = 168;

/** Warning shown before Propose when any selected suite has exactly 1 task in a multi-arm comparison. */
export const ONE_TASK_SUITE_WARNING_TEXT =
  '1-task suites cannot compute a paired interval (needs ≥ 2 tasks), so candidate comparisons will be marked incomplete.';

export interface RecentMeasurementRecord {
  runId: string;
  measurementId: string;
  suite: string;
  harness: string;
  model: string;
  skills: readonly string[];
  mcpServers: readonly string[];
  variant?: string | null;
  verdict?: string | null;
  normalizedVerdict?: string | null;
  passAt1?: number | null;
  validTrials?: number | null;
  gatedAt?: string | null;
  startedAt?: string | null;
}

export interface RecentMeasurementMatch {
  runId: string;
  measurementId: string;
  suite: string;
  ageHours: number;
  ageLabel: string;
  passSummary: string | null;
  openHref: string;
  compareHref: string | null;
}

export interface FindRecentMatchingRunInput {
  suite: string;
  jobKey: EvalJobKey;
  candidateModel: string;
  candidateSkills: readonly string[];
  candidateMcpServers: readonly string[];
  candidateVariant?: string | null;
  recentRuns: ReadonlyArray<RecentMeasurementRecord>;
  nowMs?: number;
  lookbackHours?: number;
}

export interface OneTaskSuiteCandidate {
  suitePath: string;
  taskCount: number | null;
}

export interface OneTaskSuiteWarning {
  affectedSuites: string[];
  message: string;
}

export function harnessForDuplicateMatch(jobKey: EvalJobKey): string {
  return jobKey === 'cap_harbor_codex' ? 'codex' : 'claude-code';
}

export function canonicalizeModelForDuplicate(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return '';
  return stripHarborModelProvider(raw).trim().toLowerCase();
}

export function canonicalizeSkillsForDuplicate(values: readonly string[] | null | undefined): string[] {
  if (!values || values.length === 0) return [];
  return normalizeSkillList(values)
    .map((s) => s.toLowerCase())
    .sort();
}

export function canonicalizeMcpForDuplicate(values: readonly string[] | null | undefined): string[] {
  if (!values || values.length === 0) return [];
  return normalizeMcpList(values)
    .map((m) => m.toLowerCase())
    .sort();
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isExcludedDuplicateVerdict(verdict?: string | null, normalizedVerdict?: string | null): boolean {
  const raw = (verdict ?? '').trim().toLowerCase();
  const norm = (normalizedVerdict ?? '').trim().toLowerCase();
  return raw === 'broken' || raw === 'incomplete' || norm === 'broken' || norm === 'incomplete';
}

export function formatDuplicateAgeLabel(ageHours: number): string {
  if (!Number.isFinite(ageHours) || ageHours < 1) return '< 1 hour ago';
  const roundedHours = Math.round(ageHours);
  if (roundedHours <= 1) return '1 hour ago';
  if (roundedHours < 48) return `${roundedHours} hours ago`;
  const roundedDays = Math.round(ageHours / 24);
  return roundedDays <= 1 ? '1 day ago' : `${roundedDays} days ago`;
}

function formatPassSummary(passAt1: number | null | undefined, validTrials: number | null | undefined): string | null {
  const hasPass = typeof passAt1 === 'number' && Number.isFinite(passAt1);
  const hasTrials = typeof validTrials === 'number' && Number.isFinite(validTrials) && validTrials > 0;
  if (!hasPass && !hasTrials) return null;
  const pct = hasPass ? `${Math.round(passAt1 * 100)}%` : null;
  if (pct && hasTrials) return `${pct} pass@1 across ${Math.round(validTrials)} valid trials`;
  if (pct) return `${pct} pass@1`;
  return `${Math.round(validTrials!)} valid trials`;
}

function parseTimestampMs(row: RecentMeasurementRecord): number | null {
  for (const candidate of [row.gatedAt, row.startedAt]) {
    if (typeof candidate === 'string' && candidate.trim()) {
      const parsed = Date.parse(candidate.trim());
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

/**
 * Finds the most recent completed (non-`broken`, non-`incomplete`) measurement matching
 * `(suite, harness, model, skills, mcp_servers)` within `lookbackHours` (default 7 days).
 */
export function findRecentMatchingRun(input: FindRecentMatchingRunInput): RecentMeasurementMatch | null {
  const targetSuite = input.suite.trim();
  const targetModel = canonicalizeModelForDuplicate(input.candidateModel);
  if (!targetSuite || !targetModel || input.recentRuns.length === 0) return null;

  const targetHarness = harnessForDuplicateMatch(input.jobKey);
  const targetSkills = canonicalizeSkillsForDuplicate(input.candidateSkills);
  const targetMcp = canonicalizeMcpForDuplicate(input.candidateMcpServers);
  const targetShakedown = isShakedownVariant(input.candidateVariant);
  const nowMs = input.nowMs ?? Date.now();
  const lookbackMs = (input.lookbackHours ?? DUPLICATE_LOOKBACK_HOURS) * 60 * 60 * 1000;
  const maxFutureSkewMs = 5 * 60 * 1000;

  let bestRow: RecentMeasurementRecord | null = null;
  let bestTs = -Infinity;

  for (const row of input.recentRuns) {
    if (!row.runId?.trim()) continue;
    if (isExcludedDuplicateVerdict(row.verdict, row.normalizedVerdict)) continue;
    if (row.suite.trim() !== targetSuite) continue;
    if (row.harness.trim().toLowerCase() !== targetHarness) continue;
    if (canonicalizeModelForDuplicate(row.model) !== targetModel) continue;
    if (isShakedownVariant(row.variant) !== targetShakedown) continue;

    const rowSkills = canonicalizeSkillsForDuplicate(row.skills);
    if (!arraysEqual(rowSkills, targetSkills)) continue;

    const rowMcp = canonicalizeMcpForDuplicate(row.mcpServers);
    if (!arraysEqual(rowMcp, targetMcp)) continue;

    const ts = parseTimestampMs(row);
    if (ts === null) continue;
    const ageMs = nowMs - ts;
    if (ageMs < -maxFutureSkewMs || ageMs > lookbackMs) continue;

    if (ts > bestTs) {
      bestTs = ts;
      bestRow = row;
    }
  }

  if (!bestRow) return null;

  const ageHours = Math.max(0, (nowMs - bestTs) / (60 * 60 * 1000));
  const bestMeasurementId = bestRow.measurementId.trim() || bestRow.runId.trim();

  // Offer a direct "Compare runs" link when >= 2 comparable non-broken/non-incomplete measurements exist on the same suite.
  const otherComparable = input.recentRuns
    .filter(
      (r) =>
        !isExcludedDuplicateVerdict(r.verdict, r.normalizedVerdict) &&
        r.suite.trim() === targetSuite &&
        (r.measurementId.trim() || r.runId.trim()) !== bestMeasurementId
    )
    .sort((a, b) => (parseTimestampMs(b) ?? 0) - (parseTimestampMs(a) ?? 0))[0];

  const compareIds = otherComparable
    ? encodeCompareParam([bestMeasurementId, otherComparable.measurementId.trim() || otherComparable.runId.trim()])
    : '';

  return {
    runId: bestRow.runId.trim(),
    measurementId: bestMeasurementId,
    suite: targetSuite,
    ageHours,
    ageLabel: formatDuplicateAgeLabel(ageHours),
    passSummary: formatPassSummary(bestRow.passAt1, bestRow.validTrials),
    openHref: `/evals?run=${encodeURIComponent(bestRow.runId.trim())}`,
    compareHref: compareIds ? `/evals?mode=compare&compare=${encodeURIComponent(compareIds)}` : null,
  };
}

/**
 * Returns a non-blocking warning whenever a 2+ arm comparison targets any known 1-task suite,
 * because a paired confidence interval requires >= 2 tasks (so the gate marks the run `incomplete`).
 */
export function detectOneTaskSuiteWarning(input: {
  suites: readonly OneTaskSuiteCandidate[];
  totalArmCount: number;
}): OneTaskSuiteWarning | null {
  if (input.totalArmCount < 2) return null;
  const affectedSuites: string[] = [];
  const seen = new Set<string>();
  for (const s of input.suites) {
    const suitePath = s.suitePath.trim();
    if (!suitePath || s.taskCount !== 1 || seen.has(suitePath)) continue;
    seen.add(suitePath);
    affectedSuites.push(suitePath);
  }
  if (affectedSuites.length === 0) return null;
  const suffix = affectedSuites.length === 1 ? ` (${affectedSuites[0]})` : ` (${affectedSuites.join(', ')})`;
  return {
    affectedSuites,
    message: `${ONE_TASK_SUITE_WARNING_TEXT}${suffix}`,
  };
}

/**
 * Projects already-loaded Evals page rows (`mergedGateRows` + `configByRunId`) into
 * `RecentMeasurementRecord[]` with zero additional SQL queries.
 */
export function buildRecentMeasurementRecords(
  rows: ReadonlyArray<{
    run_id: string;
    measurement_id?: string | null;
    card_comparison?: string | null;
    suite?: string | null;
    harness?: string | null;
    model?: string | null;
    variant?: string | null;
    verdict?: string | null;
    card_verdict?: string | null;
    normalized_verdict?: string | null;
    pass_at_1?: number | null;
    valid_trials?: number | null;
    gated_at?: string | null;
    skills?: readonly string[] | null;
  }>,
  configByRunId: ReadonlyMap<string, ConfigVersionRow>
): RecentMeasurementRecord[] {
  const out: RecentMeasurementRecord[] = [];
  for (const r of rows) {
    const runId = typeof r.run_id === 'string' ? r.run_id.trim() : '';
    if (!runId) continue;
    const cfg = configByRunId.get(runId);
    const measurementId =
      (typeof r.measurement_id === 'string' && r.measurement_id.trim()) ||
      (typeof r.card_comparison === 'string' && r.card_comparison.trim()) ||
      (cfg?.measurement_id?.trim() ?? '') ||
      runId;
    out.push({
      runId,
      measurementId,
      suite: typeof r.suite === 'string' ? r.suite : '',
      harness: cfg?.harness || (typeof r.harness === 'string' ? r.harness : ''),
      model: cfg?.model || (typeof r.model === 'string' ? r.model : ''),
      skills: cfg?.skills ?? r.skills ?? [],
      mcpServers: cfg?.mcp_servers ?? [],
      variant: cfg?.variant ?? r.variant ?? null,
      verdict: r.card_verdict ?? r.verdict ?? null,
      normalizedVerdict: r.normalized_verdict ?? null,
      passAt1: typeof r.pass_at_1 === 'number' ? r.pass_at_1 : null,
      validTrials: typeof r.valid_trials === 'number' ? r.valid_trials : null,
      gatedAt: r.gated_at ?? null,
      startedAt: cfg?.run_started_at ?? null,
    });
  }
  return out;
}
