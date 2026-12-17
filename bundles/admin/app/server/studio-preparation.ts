import { setTimeout as delay } from 'node:timers/promises';
import type { StudyTaskFilesProposal } from '../shared/assistant-types';
import type { StudioFailureCategory, StudioTaskReference } from '../shared/studio-operations';
import { legacyStudioTaskRepo, studioTaskRepo } from '../shared/studio-task-repo';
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

// Frozen output of the original Studio compiler. A matching parsed name
// alone would also accept custom settings, comments or a second name.
function studioMetadata(repo: string, taskSlug: string) {
  return `schema_version = "1.4"
artifacts = ["/app"]

[task]
name = "${repo}/${taskSlug}"
version = "1.0.0"
description = "Synthetic task drafted from a saved Study Studio plan."
authors = []

[metadata]
kind = "feature"
difficulty = "medium"
category = "programming"
tags = ["study-plan", "synthetic"]
source_kind = "study-plan"
license = "MIT"

[verifier]
timeout_sec = 300.0
environment_mode = "separate"

[agent]
timeout_sec = 900.0

[environment]
build_timeout_sec = 600.0
cpus = 1
memory_mb = 2048
storage_mb = 10240
gpus = 0
mcp_servers = []
`;
}

export function isLegacyStudioTask(proposal: StudyTaskFilesProposal, studyId: string, taskSlug: string) {
  const toml = proposal.files.find((file) => file.path === 'task.toml');
  return (
    proposal.studyId === studyId &&
    proposal.taskSlug === taskSlug &&
    toml?.content === studioMetadata(legacyStudioTaskRepo(sha256Hex(studyId)), taskSlug)
  );
}

interface Dependencies {
  draftStudioTask: DraftStudioTask;
  proveForStudio: ProveForStudio;
  findStudioProof?: StudioOperationsDeps['findStudioProof'];
  reader?: TaskVolumeReader;
  put?: ReturnType<typeof makeDefaultTaskVolumePutter>;
}

// Only the local limiter can signal that a turn has not been sent. Share
// its wait budget across the original draft and the one possible repair.
async function draftWhenAvailable(
  deps: Dependencies,
  context: StudioOperationContext,
  taskSlug: string
): Promise<{ draft: StudyTaskFilesProposal } | { category: StudioFailureCategory }> {
  const { req, study, signal } = context;
  let remainingSeconds = 65;
  let repair = false;
  while (true) {
    signal.throwIfAborted();
    try {
      const draft = await deps.draftStudioTask(req, study.study_id, study.revision_num, taskSlug, signal, repair);
      return { draft };
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof Error)) return { category: 'uncertain' };
      const status = 'status' in error ? error.status : undefined;
      if (status === 401 || status === 403 || error.message === 'Sign in to continue.')
        return { category: 'authorization' };
      if (status === 409) return { category: 'identity' };
      if ('noTaskProposal' in error && error.noTaskProposal === true) return { category: 'generation' };
      if (status === 429) {
        if (
          !('beforeStudioTurn' in error) ||
          error.beforeStudioTurn !== true ||
          !('retryAfterSec' in error) ||
          typeof error.retryAfterSec !== 'number' ||
          !Number.isSafeInteger(error.retryAfterSec) ||
          error.retryAfterSec < 1 ||
          error.retryAfterSec > remainingSeconds
        )
          return { category: 'rate_limit' };
        remainingSeconds -= error.retryAfterSec;
        await delay(error.retryAfterSec * 1000, undefined, { signal });
        await context.checkCurrent?.();
        continue;
      }
      const rejected = 'validationRejected' in error && error.validationRejected === true;
      const repairable = 'repairableDraft' in error && error.repairableDraft === true;
      if (
        (typeof status === 'number' && (status === 408 || status >= 500)) ||
        ('uncertainDraft' in error && error.uncertainDraft === true) ||
        error.name === 'AbortError' ||
        error.name === 'TimeoutError' ||
        error instanceof TypeError ||
        'code' in error ||
        ('timedOut' in error && error.timedOut) ||
        (!repairable && !rejected && error.message === 'No validated task proposal.')
      )
        return { category: 'uncertain' };
      if (rejected) {
        if ('refusalKind' in error && error.refusalKind === 'screening') return { category: 'screening' };
        return { category: 'validation' };
      }
      if (!repairable) return { category: 'generation' };
      if (repair) return { category: 'validation' };
      // This transition must win before sending a second turn. Never catch
      // a cancellation, a changed study or an ambiguous journal write here.
      await context.emit({ phase: 'repairing', taskSlug });
      repair = true;
    }
  }
}

export function studioPreparation(asUser: AsUser, env: KitEnv, deps: Dependencies): StudioOperationsDeps {
  const reader = deps.reader ?? makeDefaultOboVolumeReader(env.workspaceUrl, env.catalog);
  const put = deps.put ?? makeDefaultTaskVolumePutter(env.workspaceUrl, env.catalog);
  const review: NonNullable<StudioOperationsDeps['review']> = async ({
    req,
    study,
    actor,
    reference,
    metadataOnly,
  }) => {
    const { taskSlug, stagingId, taskChecksum } = reference;
    taskPlanContext(study, taskSlug);
    const hash = sha256Hex(study.study_id);
    const repo = studioTaskRepo(study.study_id, hash);
    const files: StudyTaskFilesProposal['files'] = [];
    const proposal = { studyId: study.study_id, expectedRevision: study.revision_num, taskSlug, files };
    if (metadataOnly) {
      // A bounded prefilter for polling only. Never used to authorize writes.
      const path = taskStagingVolumePath(env.catalog, stagingUserHashOf(actor), stagingId, 'task.toml');
      const bytes = await asUser(req, () => reader.getFile(path, { maxBytes: 4096 }));
      if (bytes) files.push({ path: 'task.toml', content: bytes.toString('utf8') });
      return proposal;
    }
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
    const legacy = record?.suggestedRepo === legacyStudioTaskRepo(hash);
    if (
      !record ||
      record.taskChecksum !== taskChecksum ||
      (legacy ? !isLegacyStudioTask(proposal, study.study_id, taskSlug) : record.suggestedRepo !== repo) ||
      record.suggestedSlug !== taskSlug ||
      record.taskName !== record.suggestedRepo + '/' + taskSlug ||
      !files.length
    )
      throw new Error('Tests have changed. Review the saved files again.');
    return proposal;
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
          const proposal = await review({ ...context, reference });
          if (isLegacyStudioTask(proposal, study.study_id, reference.taskSlug) !== !!context.resumeLegacyProof)
            return { status: 'failed' };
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

      let failed = false;
      const hash = sha256Hex(study.study_id);
      const repo = studioTaskRepo(study.study_id, hash);
      for (const taskSlug of command.taskSlugs ?? []) {
        signal.throwIfAborted();
        const saved = previousTasks.find((t) => t.taskSlug === taskSlug);
        let replacement: StudyTaskFilesProposal | undefined;
        if (saved) {
          const original = await review({ ...context, reference: saved });
          if (!isLegacyStudioTask(original, study.study_id, taskSlug)) continue;
          if (!command.refreshTaskNames) return { status: 'failed' };
          replacement = {
            ...original,
            files: original.files.map((file) =>
              file.path === 'task.toml' ? { ...file, content: studioMetadata(repo, taskSlug) } : file
            ),
          };
        }
        const blocked = context.blockedDrafts?.get(taskSlug);
        if (blocked) {
          await emit({ phase: 'failed', taskSlug, category: blocked });
          failed = true;
          continue;
        }
        await emit({ phase: 'preparing', taskSlug });
        const result = replacement ? { draft: replacement } : await draftWhenAvailable(deps, context, taskSlug);
        signal.throwIfAborted();
        if ('category' in result) {
          const { category } = result;
          await emit({ phase: 'failed', taskSlug, category });
          if (category === 'uncertain') return { status: 'reconcile' };
          if (category !== 'generation' && category !== 'validation') return { status: 'failed' };
          failed = true;
          continue;
        }
        await context.checkCurrent?.();
        const { draft } = result;
        let reference: StudioTaskReference;
        let category: StudioFailureCategory = 'identity';
        try {
          const normalized = normalizeUploadedTaskFiles(
            draft.files.map(({ path, content }) => ({ path, bytes: Buffer.from(content) }))
          );
          if (
            draft.studyId !== study.study_id ||
            draft.expectedRevision !== study.revision_num ||
            draft.taskSlug !== taskSlug ||
            normalized.suggestedSlug !== taskSlug ||
            normalized.suggestedRepo !== repo ||
            normalized.taskName !== repo + '/' + taskSlug
          )
            throw new Error('Draft identity changed.');
          category = 'staging';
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
          reference = { taskSlug, stagingId, taskChecksum: normalized.taskChecksum };
          await review({ ...context, reference });
        } catch {
          signal.throwIfAborted();
          await emit({ phase: 'failed', taskSlug, category });
          return { status: 'failed' };
        }
        await emit({ phase: 'ready', ...reference });
      }
      return { status: failed ? 'failed' : 'ready' };
    },
  };
}
