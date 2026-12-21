import type { StudySpecRevision } from './study-types';

export interface StudioTaskReference {
  taskSlug: string;
  stagingId: string;
  taskChecksum: string;
}

export interface StudioProofReference extends StudioTaskReference {
  run: number;
  proofId: string;
}

export function sameStudioTask(a: StudioTaskReference, b: StudioTaskReference) {
  return a.taskSlug === b.taskSlug && a.stagingId === b.stagingId && a.taskChecksum === b.taskChecksum;
}

export function sameStudioProof(a: StudioProofReference, b: StudioProofReference) {
  return sameStudioTask(a, b) && a.run === b.run && a.proofId === b.proofId;
}

// Jobs 2.2 status.termination_details.code for a failed Python wheel task.
// A code alone is insufficient. The caller also checks the scoped output.
export function failedProofResult(code: string | null | undefined) {
  return code === 'FAILED' || code === 'RUN_EXECUTION_ERROR';
}

// Only an existing fixture or example can be corrected in place in the design.
// The stored package is immutable. The server rebuilds and checks a new one.
export function editableCaseFile(path: string) {
  return path.startsWith('environment/base/') || path === 'solution/solve.sh' || path === 'solution/weak.sh';
}

export type StudioOperationCommand =
  | {
      kind: 'prepare';
      taskSlugs?: string[];
      refreshTaskNames?: true;
      reuse?: StudioTaskReference[];
      replaceUnconfirmed?: true;
      /** Redraft only this checked package, before any proof request. */
      replaceUnobservable?: StudioTaskReference;
    }
  | { kind: 'prove'; tasks: StudioTaskReference[] };

/** POST /api/cc/studies/:id/operations. The study ID comes only from the path. */
export interface StudioOperationRequest {
  revision: number;
  command: StudioOperationCommand;
  /** Older servers reject this field instead of starting an unbounded batch. */
  checkpoint?: 1;
  /** Explicit continuation of interrupted work. Never supplied on a transport retry. */
  resumeFrom?: string;
}

export const studioFailureCategories = [
  'generation',
  'draft_interrupted',
  'draft_invalid',
  'screening',
  'validation',
  'repair_exhausted',
  'uncertain',
  'rate_limit',
  'authorization',
  'identity',
  'staging',
] as const;
export type StudioFailureCategory = (typeof studioFailureCategories)[number];

export function canResumeStudioDraft(category: StudioFailureCategory) {
  return (
    category === 'generation' ||
    category === 'draft_interrupted' ||
    category === 'draft_invalid' ||
    category === 'authorization' ||
    category === 'rate_limit'
  );
}

export type StudioOperationProgress =
  | { phase: 'preparing' | 'repairing' | 'proving'; taskSlug: string }
  | ({ phase: 'staging' } & StudioTaskReference)
  | { phase: 'failed'; taskSlug: string; category?: StudioFailureCategory }
  | ({ phase: 'ready' } & StudioTaskReference)
  | ({ phase: 'submitted' } & StudioProofReference);

/** Execution returns references only. Submitted proofs still need authoritative Job and receipt checks. */
export type StudioOperationResult =
  | { status: 'ready'; tasks?: StudioTaskReference[] }
  | { status: 'submitted'; tasks?: StudioProofReference[] }
  | { status: 'failed' | 'reconcile' };

export type StudioOperationStatus = 'running' | 'paused' | 'ready' | 'submitted' | 'failed' | 'cancelled' | 'reconcile';

export interface StudioOperationEvent {
  operationId: string;
  version: number;
  at: string;
  phase: StudioOperationProgress['phase'] | 'accepted' | 'paused' | 'cancelled' | 'reconcile';
  taskSlug?: string;
  category?: StudioFailureCategory;
  stagingId?: string;
  taskChecksum?: string;
  run?: number;
  proofId?: string;
}

/** Journal hints only. Revalidate staged content, proof receipts and Job state before use. */
export interface StudioOperation {
  operationId: string;
  studyId: string;
  revision: number;
  command: StudioOperationCommand['kind'];
  status: StudioOperationStatus;
  version: number;
  leaseExpiresAt: string | null;
  startedAt: string;
  updatedAt: string;
  tasks: Array<StudioTaskReference | StudioProofReference>;
  /** Fixed categories only. Never include model output or upstream errors. */
  failures?: Array<{ taskSlug: string; category: StudioFailureCategory }>;
  pendingRuns: number[];
  /** Untouched portion of this exact request after a successful checkpoint. */
  remainingTaskSlugs?: string[];
  replacedDraft?: string;
  replacingUnobservable?: string;
  canRetryReplacement?: true;
  /** The exact failed submission superseded by this single reviewed copy. */
  corrects?: StudioProofReference;
  latestEvent: StudioOperationEvent;
}

export interface StudioExperienceResponse {
  /** Only a complete lookup may start new drafting from design approval. */
  draftDiscovery?: 'complete' | 'partial' | 'unavailable';
  /** Caller-scoped hints only. A separate read validates the full package before review. */
  savedDrafts?: Pick<StudioTaskReference, 'taskSlug' | 'stagingId'>[];
  savedDraftsUnavailable?: true;
  /** Only an explicit new draft may replace one of these stalled preparations. */
  replaceableDrafts?: string[];
  /** An upload intent without a matching save. Check the exact bytes before reattaching it. */
  pendingUploads?: StudioTaskReference[];
  /** Requested cases without a per-task event. The journal rechecks every continuation. */
  unstartedDrafts?: string[];
  refreshTaskNames?: true;
  study: StudySpecRevision;
  operations: StudioOperation[];
  pendingRuns: number[];
}

export interface StudioDraftPreview extends StudioTaskReference {
  studyId: string;
  revision: number;
  instruction: string;
  files: { path: string; content: string }[];
  /** Explicitly reviewed proposal only. Source identifiers always name the original. */
  replacement?: {
    proposedChecksum: string;
    changes: { line: number; condition: string; before: string; after: string }[];
  };
  /** Reopening a saved observation copy still requires a deliberate choice. */
  requiresReview?: true;
}

/** Both POST endpoints return this envelope. Check status even on HTTP success. */
export interface StudioOperationResponse {
  operation: StudioOperation;
  replayed: boolean;
}

/** GET /api/cc/studies/:id/operations/:op/events?after=<version>, initially 0. */
export interface StudioOperationEventsResponse {
  operation: StudioOperation;
  events: StudioOperationEvent[];
  nextCursor: number;
  hasMore: boolean;
}

export interface StudioOperationCancelRequest {
  revision: number;
  version: number;
}
