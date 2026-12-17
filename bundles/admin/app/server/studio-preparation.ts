import { setTimeout as delay } from 'node:timers/promises';
import type { StudyTaskFilesProposal } from '../shared/assistant-types';
import type { DraftStudioTask } from './assistant/routes';
import { taskPlanContext } from './assistant/study-task-files';
import { makeDefaultOboVolumeReader, type TaskVolumeReader } from './benchmarks';
import { sha256Hex } from './input-edits';
import type { AsUser } from './install-record';
import type { KitEnv } from './kit';
import { stagingUserHashOf } from './skills-staging';
import type { StudioOperationContext, StudioOperationsDeps } from './studio-operations';
import type { ProveForStudio } from './studio-proof';
import {
  generateTaskStagingId,
  makeDefaultTaskVolumePutter,
  normalizeUploadedTaskFiles,
  rehydrateStagedTaskFromVolume,
  taskStagingVolumePath,
} from './tasks-staging';

interface Dependencies {
  draftStudioTask: DraftStudioTask;
  proveForStudio: ProveForStudio;
  findStudioProof?: StudioOperationsDeps['findStudioProof'];
  reader?: TaskVolumeReader;
  put?: ReturnType<typeof makeDefaultTaskVolumePutter>;
}

// Only our local limiter can signal that a turn has not been sent. Do not
// retry model errors, ambiguous dispatches, proof Jobs or a changed revision.
async function draftWhenAvailable(deps: Dependencies, context: StudioOperationContext, taskSlug: string) {
  const { req, study, signal } = context;
  let remainingSeconds = 65;
  while (true) {
    signal.throwIfAborted();
    try {
      return await deps.draftStudioTask(req, study.study_id, study.revision_num, taskSlug, signal);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !('beforeStudioTurn' in error) ||
        error.beforeStudioTurn !== true ||
        !('status' in error) ||
        error.status !== 429 ||
        !('retryAfterSec' in error) ||
        typeof error.retryAfterSec !== 'number' ||
        !Number.isSafeInteger(error.retryAfterSec) ||
        error.retryAfterSec < 1 ||
        error.retryAfterSec > remainingSeconds
      )
        throw error;
      remainingSeconds -= error.retryAfterSec;
      await delay(error.retryAfterSec * 1000, undefined, { signal });
      await context.checkCurrent?.();
    }
  }
}

export function studioPreparation(asUser: AsUser, env: KitEnv, deps: Dependencies): StudioOperationsDeps {
  const reader = deps.reader ?? makeDefaultOboVolumeReader(env.workspaceUrl, env.catalog);
  const put = deps.put ?? makeDefaultTaskVolumePutter(env.workspaceUrl, env.catalog);
  const review: NonNullable<StudioOperationsDeps['review']> = async ({ req, study, actor, reference }) => {
    const { taskSlug, stagingId, taskChecksum } = reference;
    taskPlanContext(study, taskSlug);
    const files: StudyTaskFilesProposal['files'] = [];
    const record = await asUser(req, () =>
      rehydrateStagedTaskFromVolume({
        catalog: env.catalog,
        target: env.target,
        callerUserId: actor,
        stagingId,
        reader,
        onValidatedFiles: (entries) => {
          for (const { relPath, bytes } of entries) files.push({ path: relPath, content: bytes.toString('utf8') });
        },
      })
    );
    const repo = 'study-' + sha256Hex(study.study_id).slice(0, 32);
    if (
      !record ||
      record.taskChecksum !== taskChecksum ||
      record.suggestedRepo !== repo ||
      record.suggestedSlug !== taskSlug ||
      record.taskName !== repo + '/' + taskSlug ||
      !files.length
    )
      throw new Error('Tests have changed. Review the saved files again.');
    return { studyId: study.study_id, expectedRevision: study.revision_num, taskSlug, files };
  };
  return {
    review,
    findStudioProof: deps.findStudioProof,
    async execute(context) {
      const { command, signal, emit, study, actor, req, previousTasks, operationId } = context;
      if (command.kind === 'prove') {
        // Verify the entire reviewed set before starting any work. The proof
        // service independently re-reads each input immediately before submission.
        for (const reference of command.tasks) {
          const known = previousTasks.find((t) => t.taskSlug === reference.taskSlug);
          if (!known || known.stagingId !== reference.stagingId || known.taskChecksum !== reference.taskChecksum)
            return { status: 'failed' };
          await review({ ...context, reference });
        }
        for (const reference of command.tasks) {
          signal.throwIfAborted();
          await emit({ phase: 'proving', taskSlug: reference.taskSlug });
          signal.throwIfAborted();
          const { run, proofId, taskSlug } = await deps.proveForStudio(req, { ...reference, operationId });
          if (taskSlug !== reference.taskSlug) return { status: 'reconcile' };
          await emit({ phase: 'submitted', ...reference, run, proofId });
        }
        return { status: 'submitted' };
      }

      for (const taskSlug of command.taskSlugs ?? []) {
        signal.throwIfAborted();
        const saved = previousTasks.find((t) => t.taskSlug === taskSlug);
        if (saved) {
          await review({ ...context, reference: saved });
          continue;
        }
        await emit({ phase: 'preparing', taskSlug });
        try {
          const draft = await draftWhenAvailable(deps, context, taskSlug);
          await context.checkCurrent?.();
          const normalized = normalizeUploadedTaskFiles(
            draft.files.map(({ path, content }) => ({ path, bytes: Buffer.from(content) }))
          );
          if (
            draft.studyId !== study.study_id ||
            draft.expectedRevision !== study.revision_num ||
            draft.taskSlug !== taskSlug ||
            normalized.suggestedSlug !== taskSlug ||
            normalized.suggestedRepo !== 'study-' + sha256Hex(study.study_id).slice(0, 32)
          )
            throw new Error('Draft identity changed.');
          const stagingId = generateTaskStagingId();
          const owner = stagingUserHashOf(actor);
          await asUser(req, async () => {
            for (const file of normalized.files) {
              signal.throwIfAborted();
              await put(taskStagingVolumePath(env.catalog, owner, stagingId, file.relPath), file.bytes, {
                overwrite: false,
              });
            }
          });
          const reference = { taskSlug, stagingId, taskChecksum: normalized.taskChecksum };
          await review({ ...context, reference });
          await emit({ phase: 'ready', ...reference });
        } catch {
          signal.throwIfAborted();
          await emit({ phase: 'failed', taskSlug });
          return { status: 'failed' };
        }
      }
      return { status: 'ready' };
    },
  };
}
