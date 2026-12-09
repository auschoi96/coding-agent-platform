import type { StagedBenchmarkTaskListItem, StagedBenchmarkTaskSummary } from '../../../shared/benchmark-types';

export const DEFAULT_WORK_TYPE_OPTIONS: readonly string[] = [
  'general',
  'software-engineering',
  'debugging-and-files',
  'data-and-science',
  'security-and-access',
  'migrations-and-ops',
  'code-review',
  'testing-and-qa',
  'documentation',
];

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
