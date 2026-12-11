/**
 * Measurement-grouped list, server-pagination math, per-user localStorage pins,
 * and Compare URL selection codec for next7 Evals.
 *
 * Enforces owner fixes (a) & (c):
 * - (a) "Run void" means ONLY `sandbox_void`. Gateway failures stay "Incomplete".
 * - (c) The reference arm reads "current" or "Reference", never "Incomplete".
 *       A measurement's status comes strictly from its candidates (unless standalone).
 */

import { formatHarnessDisplay, formatModelShort, type ConfigVersionRow } from './evals-config-version';

export const DEFAULT_MEASUREMENTS_PAGE_SIZE = 25;
export const MAX_MEASUREMENTS_PAGE_SIZE = 100;
export const MIN_COMPARE_MEASUREMENTS = 2;
export const MAX_COMPARE_MEASUREMENTS = 4;
export const PINNED_MEASUREMENTS_STORAGE_KEY = 'cap-admin:evals:pinned-measurements:v1';

export type MeasurementVerdictStatus =
  | 'sandbox_void'
  | 'broken'
  | 'incomplete'
  | 'worse'
  | 'better'
  | 'safe'
  | 'no_breakage'
  | 'inconclusive'
  | 'no_baseline';

export interface EvalMeasurementListRow {
  measurement_id: string;
  latest_gated_at: string;
  measurement_started_at: string | null;
  suite_digest: string | null;
  needs_you: boolean;
  measurement_sandbox_void: boolean;
  needs_you_count: number;
  total_measurements: number;
  meas_row_num: number;
  is_reference: boolean;
  normalized_verdict: string;
  run_id: string;
  mlflow_run_id: string | null;
  harness: string;
  model: string;
  variant: string | null;
  suite: string;
  trigger: string;
  verdict: string;
  reasons: readonly string[];
  mde: number | null;
  pass_at_1: number | null;
  baseline_pass_at_1: number | null;
  delta: number | null;
  ci_low: number | null;
  ci_high: number | null;
  tasks: number | null;
  stable_tasks_broken: readonly string[];
  valid_trials: number | null;
  excluded_trials: number | null;
  est_list_cost_per_success: number | null;
  gated_at: string;
  card_verdict: string | null;
  card_better: string | null;
  card_costs_more: string | null;
  card_margin: string | null;
  card_broken: string | null;
  card_broken_kinds: string | null;
  card_incomplete_kinds: string | null;
  card_hack_class: string | null;
  card_behavior_hack_count: string | null;
  card_quarantined_tasks: string | null;
  card_quarantined_task_count: string | null;
  card_review_provenance: string | null;
  card_comparison: string | null;
  card_arm: string | null;
  card_cross_time_caveat: string | null;
  measurement_group: string | null;
  suite_role: string | null;
  card_launch_mode: string | null;
  pre_registered_claim: string | null;
  card_mcp_replay: string | null;
  card_fallback: string | null;
  card_tested: string | null;
  card_informative_tasks: string | null;
  card_task_movement: string | null;
  card_cost_basis: string | null;
  card_cost_priced: string | null;
  card_cost_left_out: string | null;
  card_cost_left_out_reason: string | null;
  card_price_list_version: string | null;
  pass_at_1_basis: string | null;
  skills: readonly string[];
}

export interface MeasurementArmSummary {
  runId: string;
  isReference: boolean;
  armLabel: string;
  status: MeasurementVerdictStatus;
  statusLabel: string;
  isSandboxVoid: boolean;
  isWithheld: boolean;
  harness: string;
  model: string;
  variant: string | null;
  passAt1: number | null;
  baselinePassAt1: number | null;
  delta: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  mde: number | null;
  tasks: number | null;
  validTrials: number | null;
  excludedTrials: number | null;
  estListCostPerSuccess: number | null;
  gatedAt: string;
  cardBrokenKinds: string | null;
  cardIncompleteKinds: string | null;
  cardQuarantinedTasks: string | null;
  skills: string[];
  configFingerprint: string | null;
  configVersionName: string | null;
}

export interface MeasurementListItem {
  measurementId: string;
  measRowNum: number;
  latestGatedAt: string;
  startedAt: string | null;
  suite: string;
  suiteDigest: string | null;
  suiteRole: string | null;
  measurementGroup: string | null;
  needsYou: boolean;
  isSandboxVoid: boolean;
  status: MeasurementVerdictStatus;
  statusLabel: string;
  referenceArm: MeasurementArmSummary | null;
  candidateArms: MeasurementArmSummary[];
  allArms: MeasurementArmSummary[];
  primaryCandidate: MeasurementArmSummary | null;
  harnesses: string[];
  models: string[];
  skills: string[];
}

export interface PageBounds {
  page: number;
  pageSize: number;
  pageOffset: number;
  totalItems: number;
  totalPages: number;
  rangeStart: number;
  rangeEnd: number;
  hasPrevPage: boolean;
  hasNextPage: boolean;
}

export interface MeasurementListPage extends PageBounds {
  items: MeasurementListItem[];
  totalMeasurements: number;
  needsYouCount: number;
}

const STATUS_LABELS: Record<MeasurementVerdictStatus, string> = {
  sandbox_void: 'Run void',
  broken: 'Broken',
  incomplete: 'Incomplete',
  worse: 'Worse',
  better: 'Better',
  safe: 'Safe',
  no_breakage: 'No breakage',
  inconclusive: 'Inconclusive',
  no_baseline: 'Baseline',
};

const STATUS_SEVERITY_ORDER: readonly MeasurementVerdictStatus[] = [
  'sandbox_void',
  'broken',
  'incomplete',
  'worse',
  'better',
  'safe',
  'no_breakage',
  'inconclusive',
  'no_baseline',
];

export function formatMeasurementStatusLabel(status: MeasurementVerdictStatus): string {
  return STATUS_LABELS[status];
}

/**
 * Owner fix (a): "Run void" means ONLY `sandbox_void`.
 * Gateway failures and all other incomplete kinds remain `incomplete` ("Incomplete").
 */
export function isSandboxVoidBrokenKinds(cardBrokenKinds: string | null | undefined): boolean {
  if (!cardBrokenKinds) return false;
  return cardBrokenKinds
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .includes('sandbox_void');
}

export function normalizeArmStatus(row: {
  normalized_verdict?: string | null;
  card_verdict?: string | null;
  card_better?: string | null;
  card_broken_kinds?: string | null;
  verdict?: string | null;
  is_reference?: boolean;
}): MeasurementVerdictStatus {
  if (isSandboxVoidBrokenKinds(row.card_broken_kinds)) {
    return 'sandbox_void';
  }
  const cv = (row.card_verdict ?? '').trim().toLowerCase();
  const v = (row.verdict ?? '').trim().toLowerCase();
  // MF-2: gate.py emits card.verdict='incomplete' together with verdict='no_baseline' on clean no-baseline runs.
  // Check verdict='no_baseline' BEFORE the card_verdict='incomplete' branch (while keeping broken above it).
  if (cv === 'broken') return 'broken';
  if (v === 'no_baseline') return 'no_baseline';
  const raw = (row.normalized_verdict ?? '').trim().toLowerCase();
  if (
    raw === 'broken' ||
    raw === 'incomplete' ||
    raw === 'worse' ||
    raw === 'better' ||
    raw === 'safe' ||
    raw === 'no_breakage' ||
    raw === 'inconclusive' ||
    raw === 'no_baseline'
  ) {
    return raw;
  }
  if (cv === 'incomplete') return 'incomplete';
  if (cv === 'worse') return 'worse';
  if (cv === 'safe') return (row.card_better ?? '').trim().toLowerCase() === 'true' ? 'better' : 'safe';
  if (cv === 'no_breakage') return 'no_breakage';
  if (cv === 'inconclusive') return 'inconclusive';
  if (cv === 'no_baseline') return 'no_baseline';
  if (v === 'improvement') return 'better';
  if (v === 'regression') return 'worse';
  if (v === 'incomplete') return 'incomplete';
  return 'inconclusive';
}

/**
 * Owner fix (c): The reference arm reads "current" or "Reference", NEVER "Incomplete".
 */
export function resolveArmDisplayLabel(arm: {
  isReference: boolean;
  cardArm?: string | null;
  variant?: string | null;
}): string {
  if (arm.isReference) {
    const rawArm = (arm.cardArm ?? '').trim();
    return rawArm.toLowerCase() === 'current' ? 'current' : 'Reference';
  }
  const candidateArm = (arm.cardArm ?? '').trim();
  if (candidateArm && candidateArm.toLowerCase() !== 'incomplete') {
    return candidateArm;
  }
  const variant = (arm.variant ?? '').trim();
  if (variant && variant.toLowerCase() !== 'incomplete') {
    return variant;
  }
  return 'Candidate';
}

/**
 * Owner fix (c): Measurement status comes strictly from candidate arms whenever candidates exist.
 * The reference arm NEVER marks a multi-arm measurement Incomplete.
 */
export function resolveMeasurementStatus(arms: readonly MeasurementArmSummary[]): {
  status: MeasurementVerdictStatus;
  label: string;
} {
  if (arms.length === 0) {
    return { status: 'inconclusive', label: STATUS_LABELS.inconclusive };
  }
  const candidates = arms.filter((a) => !a.isReference);
  const decidingArms = candidates.length > 0 ? candidates : arms;

  if (decidingArms.some((a) => a.isSandboxVoid)) {
    return { status: 'sandbox_void', label: STATUS_LABELS.sandbox_void };
  }

  for (const status of STATUS_SEVERITY_ORDER) {
    if (decidingArms.some((a) => a.status === status)) {
      return { status, label: STATUS_LABELS[status] };
    }
  }
  return { status: 'inconclusive', label: STATUS_LABELS.inconclusive };
}

export function clampPageSize(pageSize?: number): number {
  if (typeof pageSize !== 'number' || !Number.isFinite(pageSize)) {
    return DEFAULT_MEASUREMENTS_PAGE_SIZE;
  }
  const int = Math.trunc(pageSize);
  return Math.min(MAX_MEASUREMENTS_PAGE_SIZE, Math.max(1, int));
}

/**
 * Exact 1-indexed page bounds for server-side (`page_offset`, `page_size`) and client-side slicing.
 * Guarantees consecutive pages partition `0 .. totalItems - 1` with zero gaps and zero overlaps.
 */
export function computePageBounds(page: number, pageSize: number, totalItems: number): PageBounds {
  const safeSize = clampPageSize(pageSize);
  const safeTotal = Number.isFinite(totalItems) ? Math.max(0, Math.trunc(totalItems)) : 0;
  const totalPages = safeTotal === 0 ? 1 : Math.ceil(safeTotal / safeSize);
  const rawPage = Number.isFinite(page) ? Math.trunc(page) : 1;
  const safePage = Math.min(totalPages, Math.max(1, rawPage));
  const pageOffset = (safePage - 1) * safeSize;
  const rangeStart = safeTotal === 0 ? 0 : pageOffset + 1;
  const rangeEnd = safeTotal === 0 ? 0 : Math.min(safeTotal, pageOffset + safeSize);

  return {
    page: safePage,
    pageSize: safeSize,
    pageOffset,
    totalItems: safeTotal,
    totalPages,
    rangeStart,
    rangeEnd,
    hasPrevPage: safePage > 1,
    hasNextPage: safePage < totalPages,
  };
}

/** Pure contiguous slice helper mirroring SQL `meas_row_num > page_offset AND meas_row_num <= page_offset + page_size`. */
export function paginateMeasurementList<T>(
  items: readonly T[],
  opts: { page: number; pageSize?: number }
): PageBounds & { items: T[] } {
  const bounds = computePageBounds(opts.page, clampPageSize(opts.pageSize), items.length);
  const sliced = items.slice(bounds.pageOffset, bounds.pageOffset + bounds.pageSize);
  return { ...bounds, items: sliced };
}

/** Groups `eval_measurements_list.obo.sql` arm rows into ordered measurements preserving SQL page order. */
export function buildMeasurementsPage(
  rows: readonly EvalMeasurementListRow[],
  opts: {
    page: number;
    pageSize?: number;
    configByRunId?: ReadonlyMap<string, ConfigVersionRow>;
  }
): MeasurementListPage {
  const safeSize = clampPageSize(opts.pageSize);
  const totalMeasurements = rows.length > 0 ? Math.max(0, Number(rows[0].total_measurements) || 0) : 0;
  const needsYouCount = rows.length > 0 ? Math.max(0, Number(rows[0].needs_you_count) || 0) : 0;
  const bounds = computePageBounds(opts.page, safeSize, totalMeasurements);

  const grouped = new Map<string, EvalMeasurementListRow[]>();
  for (const row of rows) {
    const bucket = grouped.get(row.measurement_id);
    if (bucket) {
      bucket.push(row);
    } else {
      grouped.set(row.measurement_id, [row]);
    }
  }

  const items: MeasurementListItem[] = [];
  for (const [measurementId, armRows] of grouped.entries()) {
    const first = armRows[0];
    const allArms: MeasurementArmSummary[] = armRows.map((r) => {
      const isSandboxVoid = isSandboxVoidBrokenKinds(r.card_broken_kinds);
      const rawStatus = normalizeArmStatus(r);
      // Owner fix (c): reference arm never shows "Incomplete" as its label.
      const status: MeasurementVerdictStatus = r.is_reference && rawStatus === 'incomplete' ? 'no_baseline' : rawStatus;
      const armLabel = resolveArmDisplayLabel({
        isReference: r.is_reference,
        cardArm: r.card_arm,
        variant: r.variant,
      });
      const statusLabel = r.is_reference ? armLabel : formatMeasurementStatusLabel(status);
      const cfg = opts.configByRunId?.get(r.run_id);
      return {
        runId: r.run_id,
        isReference: Boolean(r.is_reference),
        armLabel,
        status,
        statusLabel,
        isSandboxVoid,
        isWithheld: !r.is_reference && status === 'incomplete',
        harness: r.harness,
        model: r.model,
        variant: r.variant ?? null,
        passAt1: r.pass_at_1,
        baselinePassAt1: r.baseline_pass_at_1,
        delta: r.delta,
        ciLow: r.ci_low,
        ciHigh: r.ci_high,
        mde: r.mde,
        tasks: r.tasks,
        validTrials: r.valid_trials,
        excludedTrials: r.excluded_trials,
        estListCostPerSuccess: r.est_list_cost_per_success,
        gatedAt: r.gated_at,
        cardBrokenKinds: r.card_broken_kinds ?? null,
        cardIncompleteKinds: r.card_incomplete_kinds ?? null,
        cardQuarantinedTasks: r.card_quarantined_tasks ?? null,
        skills: Array.isArray(r.skills) ? Array.from(r.skills, (s) => String(s)) : [],
        configFingerprint: cfg?.config_fingerprint ?? null,
        configVersionName: cfg?.config_version_name ?? null,
      };
    });

    const referenceArm = allArms.find((a) => a.isReference) ?? null;
    const candidateArms = allArms.filter((a) => !a.isReference);
    const primaryCandidate = candidateArms[0] ?? null;
    const resolved = resolveMeasurementStatus(allArms);

    const harnesses = [...new Set(allArms.map((a) => a.harness).filter(Boolean))];
    const models = [...new Set(allArms.map((a) => a.model).filter(Boolean))];
    const skills = [...new Set(allArms.flatMap((a) => a.skills).filter(Boolean))].sort();

    items.push({
      measurementId,
      measRowNum: Number(first.meas_row_num) || 0,
      latestGatedAt: first.latest_gated_at,
      startedAt: first.measurement_started_at ?? null,
      suite: first.suite,
      suiteDigest: first.suite_digest ?? null,
      suiteRole: first.suite_role ?? null,
      measurementGroup: first.measurement_group ?? null,
      needsYou: Boolean(first.needs_you),
      isSandboxVoid: resolved.status === 'sandbox_void' || Boolean(first.measurement_sandbox_void),
      status: resolved.status,
      statusLabel: resolved.label,
      referenceArm,
      candidateArms,
      allArms,
      primaryCandidate,
      harnesses,
      models,
      skills,
    });
  }

  items.sort((a, b) => a.measRowNum - b.measRowNum);

  return {
    ...bounds,
    items,
    totalMeasurements,
    needsYouCount,
  };
}

function resolveLocalStorage(storage?: Storage | null): Storage | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof globalThis === 'undefined' || !('localStorage' in globalThis)) return null;
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Builds the per-user localStorage key so pinned measurements never leak across users. */
export function buildPinnedStorageKey(user: string | null | undefined): string | null {
  const clean = typeof user === 'string' ? user.trim().toLowerCase() : '';
  if (!clean) return null;
  return `${PINNED_MEASUREMENTS_STORAGE_KEY}:${encodeURIComponent(clean)}`;
}

/** Austin decision #2: per-user pins live in browser localStorage scoped by user identity (no server write path). */
export function readPinnedMeasurementIds(user: string | null | undefined, storage?: Storage | null): string[] {
  const key = buildPinnedStorageKey(user);
  const store = resolveLocalStorage(storage);
  if (!key || !store) return [];
  try {
    const raw = store.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const entry of parsed) {
      if (typeof entry === 'string') {
        const clean = entry.trim();
        if (clean && !seen.has(clean)) {
          seen.add(clean);
          out.push(clean);
        }
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function writePinnedMeasurementIds(
  user: string | null | undefined,
  ids: readonly string[],
  storage?: Storage | null
): string[] {
  const key = buildPinnedStorageKey(user);
  const deduped = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
  const store = resolveLocalStorage(storage);
  if (key && store) {
    try {
      store.setItem(key, JSON.stringify(deduped));
    } catch {
      // Storage quota / private mode: return deduped in-memory state cleanly.
    }
  }
  return deduped;
}

export function togglePinnedMeasurementId(
  user: string | null | undefined,
  measurementId: string,
  storage?: Storage | null
): string[] {
  const clean = measurementId.trim();
  if (!clean) return readPinnedMeasurementIds(user, storage);
  const current = readPinnedMeasurementIds(user, storage);
  const next = current.includes(clean) ? current.filter((id) => id !== clean) : [clean, ...current];
  return writePinnedMeasurementIds(user, next, storage);
}

/** Stable sort placing pinned measurements first while preserving server order within each group. */
export function orderPinnedFirst<T extends { measurementId: string }>(
  items: readonly T[],
  pinnedIds: readonly string[]
): T[] {
  if (pinnedIds.length === 0) return [...items];
  const pinnedSet = new Set(pinnedIds);
  const pinned: T[] = [];
  const rest: T[] = [];
  for (const item of items) {
    if (pinnedSet.has(item.measurementId)) {
      pinned.push(item);
    } else {
      rest.push(item);
    }
  }
  return [...pinned, ...rest];
}

/** Austin decision #2: Copy link keeps Compare selection in URL query param (`compare=id1,id2,...`). */
export function encodeCompareParam(measurementIds: readonly string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of measurementIds) {
    const clean = id.trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
      if (out.length >= MAX_COMPARE_MEASUREMENTS) break;
    }
  }
  return out.join(',');
}

export function decodeCompareParam(raw: string | null | undefined): string[] {
  if (!raw) return [];
  return encodeCompareParam(raw.split(',')).split(',').filter(Boolean);
}

/** Strips trailing first-seen date (` · Dec 10`) and optional `#<hex>` collision suffix from a config version name. */
export function stripConfigDateSuffix(raw: string): string {
  return raw.replace(/\s*·\s*[A-Z][a-z]{2}\s+\d{1,2}(?:\s+·\s+#[0-9a-f]{4,8}|\s+#[0-9a-f]{4,8})?$/u, '').trim();
}

/** Formats a short model identifier for plain-English measurement titles (e.g. `claude-sonnet-5-5` -> `Sonnet 5.5`). */
export function formatModelTitleName(model: string | null | undefined): string {
  const short = formatModelShort(model, model);
  if (!short || short === 'Unknown model') return '';
  const claudeMatch = /^claude-(sonnet|opus|haiku)-(\d+)(?:-(\d+))?(?:-\d{8})?$/i.exec(short);
  if (claudeMatch) {
    const family = claudeMatch[1].charAt(0).toUpperCase() + claudeMatch[1].slice(1).toLowerCase();
    const ver = claudeMatch[3] ? `${claudeMatch[2]}.${claudeMatch[3]}` : claudeMatch[2];
    return `${family} ${ver}`;
  }
  return short;
}

/**
 * Shared measurement title builder used by both EvalsListView and CompareView.
 * Always includes the model name when naming a candidate change so two measurements
 * differing only in model never collide on the same title.
 */
export function formatMeasurementListTitle(item: MeasurementListItem): string {
  const cand = item.primaryCandidate;
  const ref = item.referenceArm;
  if (cand) {
    const candLabel = stripConfigDateSuffix(cand.configVersionName || cand.armLabel);
    const modelName = formatModelTitleName(cand.model || ref?.model);
    const harnessName = formatHarnessDisplay(cand.harness);
    const plusIdx = candLabel.indexOf(' + ');
    if (plusIdx > 0) {
      const diffPart = candLabel.slice(plusIdx + 3).trim();
      return modelName
        ? `Does ${diffPart} help ${harnessName} on ${modelName}?`
        : `Does ${diffPart} help ${harnessName}?`;
    }
    return `${candLabel} vs ${ref?.armLabel ?? 'current'}`;
  }
  if (ref) {
    return `${ref.configVersionName || ref.armLabel} (${item.suite})`;
  }
  return item.measurementId;
}
