// Shared types for Option A deterministic change-set drafting (cap-draft-change).
// Never carries secret values; audit text fields (note, reason, by) are never used for path construction.

export type DraftAction = 'adopt' | 'promote_baseline';

export interface DraftAdoptRequest {
  changeId: string;
  primaryExampleId: string;
  genId: string;
  taskRepo?: string;
  taskSlug: string;
  suiteName?: string;
  workType: string;
  margin?: string;
  note?: string;
}

export interface DraftPromoteBaselineRequest {
  changeId: string;
  runId: string;
  acceptedOn: string;
  reason: string;
  note?: string;
}

export interface DraftStartResponse {
  run: number;
  url: string | null;
  changeId: string;
}

export interface DraftRunStatusResponse {
  run: number;
  state: string;
  result: string | null;
  url: string | null;
  steps: Array<Record<string, unknown>>;
  changeId: string | null;
  changeUrl: string | null;
  refusedReason: string | null;
  nextAction: string | null;
}
