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

export type StudioOperationCommand =
  | { kind: 'prepare'; taskSlugs?: string[] }
  | { kind: 'prove'; tasks: StudioTaskReference[] };

/** POST /api/cc/studies/:id/operations. The study ID comes only from the path. */
export interface StudioOperationRequest {
  revision: number;
  command: StudioOperationCommand;
  /** Explicit continuation of interrupted work. Never supplied on a transport retry. */
  resumeFrom?: string;
}

export type StudioOperationProgress =
  | { phase: 'preparing' | 'proving' | 'failed'; taskSlug: string }
  | ({ phase: 'ready' } & StudioTaskReference)
  | ({ phase: 'submitted' } & StudioProofReference);

/** Execution returns references only. Submitted proofs still need authoritative Job and receipt checks. */
export type StudioOperationResult =
  | { status: 'ready'; tasks?: StudioTaskReference[] }
  | { status: 'submitted'; tasks?: StudioProofReference[] }
  | { status: 'failed' | 'reconcile' };

export type StudioOperationStatus = 'running' | 'ready' | 'submitted' | 'failed' | 'cancelled' | 'reconcile';

export interface StudioOperationEvent {
  operationId: string;
  version: number;
  at: string;
  phase: StudioOperationProgress['phase'] | 'accepted' | 'cancelled' | 'reconcile';
  taskSlug?: string;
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
  pendingRuns: number[];
  latestEvent: StudioOperationEvent;
}

export interface StudioExperienceResponse {
  study: StudySpecRevision;
  operations: StudioOperation[];
  pendingRuns: number[];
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
