import { createHash } from 'node:crypto';
import type { Request } from 'express';
import { z } from 'zod';
import { BENCHMARK_SAFE_ID_RE } from '../shared/benchmark-types';
import type { StudioProofReference, StudioTaskReference } from '../shared/studio-operations';
import { STAGING_ID_RE, SHA256_RE } from './input-edits';

const staged = z.object({
  stagingId: z.string().regex(STAGING_ID_RE),
  taskSlug: z.string().regex(BENCHMARK_SAFE_ID_RE),
  taskChecksum: z.string().regex(SHA256_RE),
});
export const studioProofInput = staged.extend({ operationId: z.string().trim().min(1).max(256) });
export const studioProofQuery = staged.extend({ proofId: z.string().regex(/^proof-[a-f0-9]{20}-[a-f0-9]{32}$/) });
export const adoptionProofQuery = staged.strict();
export type StudioProofInput = z.infer<typeof studioProofInput>;
export type StudioProofReceipt = { run: number; proofId: string; taskSlug: string };
export type CheckFailedStudioProof = (req: Request, receipt: StudioProofReference) => Promise<boolean>;
export type StudioProofState = 'checking' | 'passed' | 'failed' | 'screened' | 'checksum' | 'unconfirmed';
export type InspectStudioProof = (
  req: Request,
  receipt: StudioProofReference,
  includeSuccess?: boolean
) => Promise<StudioProofState>;
export type UnsubmittedForStudio = (req: Request, task: StudioTaskReference) => Promise<boolean>;
export type FindStudioProof = (req: Request, task: StudioProofInput) => Promise<StudioProofReceipt | null>;
export type ProveForStudio = (req: Request, task: StudioProofInput) => Promise<StudioProofReceipt>;

// Only errors raised before calling Jobs can release the dispatch slot.
export class ProofNotStarted extends Error {
  constructor(readonly status: number) {
    super('The verification request did not reach Jobs.');
  }
}

const hash = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

// The run's proof_id binds its operation and exact input. Recovery can check the
// input half from Jobs metadata even when the browser no longer has operationId.
// Leave room under the 64-character limit for the worker's "-good" suffix.
export function studioProofId(operation: string, taskDir: string, task: z.infer<typeof staged>) {
  return 'proof-' + operation + '-' + hash(operation, taskDir, task.taskSlug, task.taskChecksum).slice(0, 32);
}

export function studioDispatch(task: StudioProofInput, taskDir: string, target: string) {
  const operation = hash('studio-proof', target, task.operationId).slice(0, 20);
  const proofId = studioProofId(operation, taskDir, task);
  return { proofId, token: hash('prove_uploaded', proofId) };
}

// A recoverable package can also be submitted in the manual editor. Both
// routes must present the same Jobs idempotency key for the same bytes,
// including after a lost response, a restart or a new study revision.
export function stagedDispatch(task: z.infer<typeof staged>, taskDir: string, target: string) {
  return studioDispatch(
    { ...task, operationId: hash('studio-package', target, taskDir, task.taskSlug, task.taskChecksum) },
    taskDir,
    target
  );
}

// Before installation we can recover the dispatch from Jobs. After adoption
// consumes staging, the governed receipt must bind one of the same IDs.
export function studioDispatchIds(task: StudioProofInput, taskDir: string, target: string, repo: string) {
  const ids = new Set([studioDispatch(task, taskDir, target).proofId]);
  if (!repo.startsWith('study-')) ids.add(stagedDispatch(task, taskDir, target).proofId);
  return ids;
}
