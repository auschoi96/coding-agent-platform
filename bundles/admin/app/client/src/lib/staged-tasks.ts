import type { StagedBenchmarkTaskListItem, StagedBenchmarkTaskSummary } from '../../../shared/benchmark-types';

export const DEFAULT_WORK_TYPE_OPTIONS: readonly string[] = ['general'];

export interface StagedTaskEntry {
  staged: StagedBenchmarkTaskSummary;
  taskRepo: string;
  taskSlug: string;
  fromVolume?: boolean;
}

export interface DisplayedStagedTaskEntry {
  entry: StagedTaskEntry;
  passingProofId: string | null;
  passingProofStartedAt: number | null;
  canSelectForBatch: boolean;
  hiddenDuplicateCount: number;
}

export function listItemToStagedSummary(item: StagedBenchmarkTaskListItem): StagedBenchmarkTaskSummary {
  return {
    stagingId: item.stagingId,
    suggestedRepo: item.suggestedRepo,
    suggestedSlug: item.suggestedSlug,
    taskName: item.taskName,
    taskChecksum: item.taskChecksum ?? '',
    files: [],
    totalBytes: item.totalBytes ?? 0,
    hasMetricsJson: item.hasMetricsJson ?? false,
    usesFromSessionTemplate: item.usesFromSessionTemplate ?? false,
    stagedAt: item.stagedAt,
    expiresAt: '',
  };
}

/**
 * Merges in-session uploaded entries (which include full local metadata) with volume-listed
 * staged folders from `GET /api/cc/benchmarks/staged`, deduplicated by `stagingId` and ordered
 * newest-first.
 */
export function mergeStagedEntries(
  sessionEntries: readonly StagedTaskEntry[],
  volumeItems: readonly StagedBenchmarkTaskListItem[]
): StagedTaskEntry[] {
  const byId = new Map<string, StagedTaskEntry>();
  for (const entry of sessionEntries) {
    byId.set(entry.staged.stagingId, entry);
  }
  for (const item of volumeItems) {
    if (!byId.has(item.stagingId)) {
      byId.set(item.stagingId, {
        staged: listItemToStagedSummary(item),
        taskRepo: item.suggestedRepo,
        taskSlug: item.suggestedSlug,
        fromVolume: true,
      });
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    const ta = Date.parse(a.staged.stagedAt) || 0;
    const tb = Date.parse(b.staged.stagedAt) || 0;
    return tb - ta;
  });
}

/**
 * Applies duplicate-target deduplication for staged uploads:
 * - Matching stays keyed by `stagingId`.
 * - When a target (`taskRepo/taskSlug`) has duplicate uploads and at least one copy has a passing
 *   proof, hide unproven duplicate copies and collapse multiple proven copies to ONE checkbox
 *   pointing to the copy with the newest passing proof.
 * - If the user currently has a different copy selected/open in the upload form (`activeStagingId`),
 *   keep that copy visible so their active edit does not vanish, without giving it a second batch
 *   checkbox for the same target.
 */
export function dedupeStagedEntriesForDisplay(opts: {
  entries: readonly StagedTaskEntry[];
  resolvePassingProof: (stagingId: string) => { proofId: string; startedAt: number } | null;
  activeStagingId?: string | null;
}): DisplayedStagedTaskEntry[] {
  const groups = new Map<string, StagedTaskEntry[]>();
  const targetOrder: string[] = [];

  for (const entry of opts.entries) {
    const key = `${entry.taskRepo}/${entry.taskSlug}`;
    const existing = groups.get(key);
    if (existing) {
      existing.push(entry);
    } else {
      groups.set(key, [entry]);
      targetOrder.push(key);
    }
  }

  const out: DisplayedStagedTaskEntry[] = [];
  for (const key of targetOrder) {
    const group = groups.get(key) ?? [];
    const proven = group
      .map((entry) => {
        const proof = opts.resolvePassingProof(entry.staged.stagingId);
        return proof ? { entry, proof } : null;
      })
      .filter((x): x is { entry: StagedTaskEntry; proof: { proofId: string; startedAt: number } } => x !== null);

    if (proven.length > 0) {
      proven.sort((a, b) => {
        if (b.proof.startedAt !== a.proof.startedAt) return b.proof.startedAt - a.proof.startedAt;
        const ta = Date.parse(a.entry.staged.stagedAt) || 0;
        const tb = Date.parse(b.entry.staged.stagedAt) || 0;
        return tb - ta;
      });
      const winner = proven[0];
      out.push({
        entry: winner.entry,
        passingProofId: winner.proof.proofId,
        passingProofStartedAt: winner.proof.startedAt,
        canSelectForBatch: true,
        hiddenDuplicateCount: Math.max(0, group.length - 1),
      });
      if (opts.activeStagingId && opts.activeStagingId !== winner.entry.staged.stagingId) {
        const activeEntry = group.find((e) => e.staged.stagingId === opts.activeStagingId);
        if (activeEntry) {
          const activeProof = opts.resolvePassingProof(activeEntry.staged.stagingId);
          out.push({
            entry: activeEntry,
            passingProofId: activeProof?.proofId ?? null,
            passingProofStartedAt: activeProof?.startedAt ?? null,
            canSelectForBatch: false,
            hiddenDuplicateCount: 0,
          });
        }
      }
      continue;
    }

    for (const entry of group) {
      out.push({
        entry,
        passingProofId: null,
        passingProofStartedAt: null,
        canSelectForBatch: false,
        hiddenDuplicateCount: 0,
      });
    }
  }

  return out;
}

/**
 * Builds the selectable work-type list for per-row batch dropdowns:
 * includes default work types, any work types already declared on the target suite profile,
 * the shared workType value, and any current per-row override.
 */
export function buildWorkTypeOptions(opts: {
  sharedWorkType: string;
  suiteWorkTypes?: readonly string[];
  currentRowWorkType?: string;
}): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw?: string) => {
    const trimmed = (raw ?? '').trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  add(opts.sharedWorkType);
  add(opts.currentRowWorkType);
  for (const wt of opts.suiteWorkTypes ?? []) add(wt);
  for (const wt of DEFAULT_WORK_TYPE_OPTIONS) add(wt);
  return out;
}

export type BatchDestinationMode = 'general' | 'targeted' | 'standalone';

/**
 * True ONLY when the user has explicitly chosen a batch suite placement and the chosen mode has
 * a non-empty target suite name (when not standalone). Prevents silently drafting batches into
 * the default `own-work` suite.
 */
export function isBatchPlacementReady(opts: {
  placementChosen: boolean;
  destinationMode: BatchDestinationMode;
  generalSuiteName: string;
  targetedSuiteName: string;
}): boolean {
  if (!opts.placementChosen) return false;
  if (opts.destinationMode === 'standalone') return true;
  if (opts.destinationMode === 'general') return Boolean(opts.generalSuiteName.trim());
  return Boolean(opts.targetedSuiteName.trim());
}

/**
 * Returns displayed proven staging IDs that are eligible for batch adoption but not yet in
 * `selectedBatchIds` (for example, a task that became proven after the user clicked
 * "Select all proven").
 */
export function findUnselectedProvenIds(
  provenEntries: readonly DisplayedStagedTaskEntry[],
  selectedBatchIds: readonly string[]
): string[] {
  const selected = new Set(selectedBatchIds);
  return provenEntries
    .filter((d) => d.canSelectForBatch && d.passingProofId !== null && !selected.has(d.entry.staged.stagingId))
    .map((d) => d.entry.staged.stagingId);
}

/**
 * Prominent target-suite confirmation line rendered in the draft preview/confirm step.
 */
export function formatDraftTargetSuiteHeading(opts: {
  destinationMode: BatchDestinationMode;
  suiteName: string | null;
  taskCount: number;
}): string {
  const countLabel = opts.taskCount === 1 ? '1 task' : `${opts.taskCount} tasks`;
  if (opts.destinationMode === 'standalone' || !opts.suiteName?.trim()) {
    return `Adopting ${countLabel} as standalone (no suite)`;
  }
  return `Adopting ${countLabel} into suite ${opts.suiteName.trim()}`;
}

export const ACTIVE_PROOF_STATES = new Set(['QUEUED', 'PENDING', 'RUNNING', 'BLOCKED', 'TERMINATING', 'WAITING']);
export const MAX_PROOF_POLL_RETRIES = 5;

export interface ParsedStrictMargin {
  value: number | null;
  error: string | null;
}

/**
 * Strictly parses a gating safety margin strictly in (0, 1). Never coerces invalid or
 * out-of-range strings (e.g. "0", "abc", "1") into a fallback value.
 */
export function parseStrictMargin(raw: string): ParsedStrictMargin {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { value: null, error: 'Margin must be a number strictly between 0 and 1 (e.g. 0.10).' };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed >= 1) {
    return { value: null, error: 'Margin must be a number strictly between 0 and 1 (e.g. 0.10).' };
  }
  return { value: parsed, error: null };
}

export interface ProofRunStatusView {
  tone: 'good' | 'bad' | 'info' | 'neutral';
  label: string;
  busy: boolean;
  detail: string | null;
}

/**
 * Computes consistent badge tone, label, spinner state, and detail for an uploaded-task
 * proof run across both the upload dialog and the outer Suites & Custom Tasks panel.
 * Specifically marks `proofPassed === false` (including exit-0 `TERMINATED (SUCCESS)`)
 * as a red "Proof failed" badge with the failure summary detail.
 */
export function describeProofRunStatus(run: {
  state: string;
  result: string | null;
  summary: { proofPassed: boolean | null; status: string | null } | null;
  error: string | null;
}): ProofRunStatusView {
  const active = ACTIVE_PROOF_STATES.has(run.state);
  if (run.summary?.proofPassed === true) {
    return { tone: 'good', label: 'Proof passed', busy: false, detail: run.summary.status ?? null };
  }
  if (run.summary?.proofPassed === false) {
    return {
      tone: 'bad',
      label: 'Proof failed',
      busy: false,
      detail: run.summary.status ?? 'Proof checks did not pass (inspect oracle/weak/nop scores in the job run).',
    };
  }
  if (run.error || (run.result && run.result !== 'SUCCESS')) {
    return {
      tone: 'bad',
      label: run.result ? `${run.state} (${run.result})` : run.state,
      busy: false,
      detail: run.summary?.status ?? null,
    };
  }
  if (active) {
    return { tone: 'info', label: run.state, busy: true, detail: null };
  }
  return {
    tone: 'neutral',
    label: run.result ? `${run.state} (${run.result})` : run.state,
    busy: false,
    detail: run.summary?.status ?? null,
  };
}
