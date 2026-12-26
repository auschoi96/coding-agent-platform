import { setTimeout as delay } from 'node:timers/promises';
import type { StudyTaskFilesProposal } from '../shared/assistant-types';
import { editableCaseFile, sameStudioTask } from '../shared/studio-operations';
import type { StudioDraftPreview, StudioFailureCategory, StudioTaskReference } from '../shared/studio-operations';
import { legacyStudioTaskRepo, studioTaskRepo } from '../shared/studio-task-repo';
import type { DraftStudioTask } from './assistant/routes';
import {
  compileStudyTaskFiles,
  taskPlanContext,
  validateReusableDraft,
  TaskHookError,
  unobservableDraft,
} from './assistant/study-task-files';
import { proposeObservationCopy } from './assistant/study-observation-copy';
import { protectedQuestions, STUDY_CONFIG_VOLUME_SUBPATH, type StudySpecRevision } from '../shared/study-types';
import { questionDigest } from './assistant/question-contract';
import { createDefaultReadDenylistObo, type ReadDenylistObo } from './studies';
import { makeDefaultOboVolumeReader, type TaskVolumeReader } from './benchmarks';
import { mapWithConcurrency } from './changes';
import { sha256Hex } from './input-edits';
import type { AsUser } from './install-record';
import type { KitEnv } from './kit';
import { stagingUserHashOf } from './skills-staging';
import type { StudioOperationContext, StudioOperationsDeps } from './studio-operations';
import { ProofNotStarted, type ProveForStudio } from './studio-proof';
import {
  generateTaskStagingId,
  listStagedTasksFromVolume,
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

// Reproduce both packages from the locked public inputs. No file supplied
// by the client is ever edited or trusted as a compiler template.
export function questionUpdate(
  study: StudySpecRevision,
  ref: StudioTaskReference,
  denylist: readonly string[] = []
): StudioDraftPreview | null {
  if (study.status !== 'card_locked' || !protectedQuestions(study.claims_matrix)) return null;
  const row = study.claims_matrix?.rows.find((r) => r.task_slug === ref.taskSlug);
  if (!row?.protected_answer || questionDigest(row.prompt_goal, row.protected_answer) !== row.question_digest)
    return null;
  const { files } = compileStudyTaskFiles(study, ref.taskSlug, null, denylist);
  const checksum = (prior: boolean) =>
    normalizeUploadedTaskFiles(
      files.map(({ path, content }) => ({
        path,
        bytes: Buffer.from(
          prior && path === 'task.toml'
            ? content.replace(/^studio_answer_source_digest = /m, 'studio_answer_source = ')
            : content
        ),
      }))
    ).taskChecksum;
  if (ref.taskChecksum !== checksum(true)) return null;
  const proposedChecksum = checksum(false);
  if (proposedChecksum === ref.taskChecksum) return null;
  return {
    studyId: study.study_id,
    revision: study.revision_num,
    taskSlug: ref.taskSlug,
    stagingId: ref.stagingId,
    taskChecksum: ref.taskChecksum,
    instruction: files.find((f) => f.path === 'instruction.md')!.content,
    files,
    replacement: { proposedChecksum, changes: [] },
  };
}

interface Dependencies {
  readDenylist?: ReadDenylistObo;
  draftStudioTask: DraftStudioTask;
  proveForStudio: ProveForStudio;
  findStudioProof?: StudioOperationsDeps['findStudioProof'];
  checkFailedStudioProof?: StudioOperationsDeps['checkFailedStudioProof'];
  inspectStudioProof?: StudioOperationsDeps['inspectStudioProof'];
  unsubmittedForStudio?: StudioOperationsDeps['unsubmittedForStudio'];
  reader?: TaskVolumeReader;
  put?: ReturnType<typeof makeDefaultTaskVolumePutter>;
}

// Only the local limiter can signal that a turn has not been sent. Share
// its wait budget across the original draft and the one possible repair.
async function draftWhenAvailable(
  deps: Dependencies,
  context: StudioOperationContext,
  taskSlug: string,
  budget: { repairs: number }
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
      if ('noTaskProposal' in error && error.noTaskProposal === true) return { category: 'generation' };
      if (!repairable) {
        // An unclassified exception in a batch may have followed a paid turn.
        // Preserve browser recovery semantics but stop unattended work.
        return { category: context.command.kind === 'prepare' && context.command.batch ? 'uncertain' : 'generation' };
      }
      if (repair || budget.repairs === 0) return { category: 'validation' };
      // This transition must win before sending a second turn. Never catch
      // a cancellation, a changed study or an ambiguous journal write here.
      await context.emit({ phase: 'repairing', taskSlug });
      budget.repairs--;
      repair = true;
    }
  }
}

export function studioPreparation(asUser: AsUser, env: KitEnv, deps: Dependencies): StudioOperationsDeps {
  const reader =
    deps.reader ?? makeDefaultOboVolumeReader(env.workspaceUrl, env.catalog, undefined, { requireComplete: true });
  const put = deps.put ?? makeDefaultTaskVolumePutter(env.workspaceUrl, env.catalog);
  const readDenylist = deps.readDenylist ?? createDefaultReadDenylistObo(asUser);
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
        strictStudio: true,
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
    async discover({ req, actor, study }) {
      const repo = studioTaskRepo(study.study_id, sha256Hex(study.study_id));
      const eligible = new Set<string>();
      for (const { task_slug } of study.claims_matrix?.rows ?? []) {
        try {
          taskPlanContext(study, task_slug);
          eligible.add(task_slug);
        } catch {
          // Other environments and already proven tasks cannot be attached.
        }
      }
      if (!eligible.size) return { candidates: [], incomplete: false };
      let incomplete = false;
      const listing = await asUser(req, () =>
        listStagedTasksFromVolume({
          catalog: env.catalog,
          target: env.target,
          callerUserId: actor,
          reader,
          onIncomplete: () => {
            incomplete = true;
          },
        })
      );
      if (listing.problem) throw new Error('Saved drafts unavailable.');
      const candidates = listing.tasks
        .filter(
          (t) =>
            eligible.has(t.suggestedSlug) && t.suggestedRepo === repo && t.taskName === repo + '/' + t.suggestedSlug
        )
        .map((t) => ({ taskSlug: t.suggestedSlug, stagingId: t.stagingId }));
      return { candidates, incomplete };
    },
    async preview({ req, actor, study }, taskSlug, stagingId) {
      taskPlanContext(study, taskSlug);
      const files: StudyTaskFilesProposal['files'] = [];
      const rec = await asUser(req, () =>
        rehydrateStagedTaskFromVolume({
          catalog: env.catalog,
          target: env.target,
          callerUserId: actor,
          stagingId,
          reader,
          strictStudio: true,
          onValidatedFiles: (entries) => {
            for (const f of entries) files.push({ path: f.relPath, content: f.bytes.toString('utf8') });
          },
        })
      );
      const repo = studioTaskRepo(study.study_id, sha256Hex(study.study_id));
      if (
        !rec ||
        rec.suggestedRepo !== repo ||
        rec.suggestedSlug !== taskSlug ||
        rec.taskName !== repo + '/' + taskSlug
      )
        throw new Error('Saved draft mismatch.');
      const denylist = await readDenylist(req, `/Volumes/${env.catalog}/${STUDY_CONFIG_VOLUME_SUBPATH}`);
      const proposal = { studyId: study.study_id, expectedRevision: study.revision_num, taskSlug, files };
      let prepared;
      try {
        validateReusableDraft(study, proposal, denylist);
        // An interrupted copy may be listed beside the original. A copy
        // recovered on its own still needs an explicit choice on this page.
        const observation = files.some(
          (f) =>
            f.path === 'tests/hidden/checks/test_task.py' &&
            /\b(?:MissingObservation|cap_observation)\b/.test(f.content)
        );
        prepared = { files, ...(observation && { requiresReview: true as const }) };
      } catch (error) {
        if (!(error instanceof TaskHookError)) throw error;
        prepared = proposeObservationCopy(study, proposal, denylist);
      }
      const instruction = files.find((f) => f.path === 'instruction.md')?.content;
      if (!instruction) throw new Error('Missing instruction.');
      return {
        taskSlug,
        stagingId,
        taskChecksum: rec.taskChecksum,
        studyId: study.study_id,
        revision: study.revision_num,
        instruction,
        ...prepared,
      };
    },
    async prepareCorrection({ req, study }, original, edits) {
      const changes = new Map(edits.map((f) => [f.path, f.content]));
      if (!edits.length || changes.size !== edits.length || edits.some((f) => !editableCaseFile(f.path))) return null;
      const files = original.files.map((file) => {
        const content = changes.get(file.path);
        if (content === undefined || content === file.content) return file;
        changes.delete(file.path);
        return { path: file.path, content };
      });
      // Never add paths, touch checks/metrics or accept an unchanged edit.
      if (changes.size) return null;
      const denylist = await readDenylist(req, `/Volumes/${env.catalog}/${STUDY_CONFIG_VOLUME_SUBPATH}`);
      try {
        validateReusableDraft(
          study,
          {
            studyId: study.study_id,
            expectedRevision: study.revision_num,
            taskSlug: original.taskSlug,
            files,
          },
          denylist
        );
        const { taskChecksum } = normalizeUploadedTaskFiles(
          files.map(({ path, content }) => ({ path, bytes: Buffer.from(content) }))
        );
        return { ...original, files, replacement: { proposedChecksum: taskChecksum, changes: [] } };
      } catch {
        return null;
      }
    },
    async saveCopy({ actor, study, req }, preview, purpose) {
      const { taskSlug, stagingId: source, taskChecksum: original, replacement } = preview;
      if (!replacement) throw new Error('Review a proposed copy first.');
      const folder = stagingUserHashOf(actor);
      const { files, taskChecksum } = normalizeUploadedTaskFiles(
        preview.files.map(({ path, content }) => ({ path, bytes: Buffer.from(content) }))
      );
      if (taskChecksum !== replacement.proposedChecksum) throw new Error('The proposal has changed.');
      const stagingId =
        'stg-' +
        sha256Hex(
          JSON.stringify([
            purpose === 'correction' ? 'studio-correction-v1' : 'studio-observation-v1',
            env.catalog,
            env.target,
            folder,
            study.study_id,
            study.revision_num,
            taskSlug,
            source,
            original,
            taskChecksum,
          ])
        ).slice(0, 24);
      if (stagingId === source) throw new Error('The source must be preserved.');
      // Publish metadata last. Retrying a lost response can finish this
      // exact copy, but cannot overwrite even one byte of an existing file.
      await asUser(req, async () => {
        for (const f of [...files].sort(
          (a, b) => Number(a.relPath === 'task.toml') - Number(b.relPath === 'task.toml')
        )) {
          const path = taskStagingVolumePath(env.catalog, folder, stagingId, f.relPath);
          try {
            await put(path, f.bytes, { overwrite: false });
          } catch {
            const existing = await reader.getFile(path, { maxBytes: Math.max(1, f.bytes.length) });
            if (!existing?.equals(f.bytes)) throw new Error('Could not verify the proposed copy.');
          }
        }
      });
      return { taskSlug, stagingId, taskChecksum };
    },
    review,
    findStudioProof: deps.findStudioProof,
    checkFailedStudioProof: deps.checkFailedStudioProof,
    inspectStudioProof: deps.inspectStudioProof,
    async refreshQuestion({ req, study }, ref) {
      const denylist = await readDenylist(req, `/Volumes/${env.catalog}/${STUDY_CONFIG_VOLUME_SUBPATH}`);
      return questionUpdate(study, ref, denylist);
    },
    unsubmittedForStudio: deps.unsubmittedForStudio,
    async execute(context) {
      const { command, signal, emit, study, actor, req, previousTasks, operationId } = context;
      if (command.kind === 'prove') {
        // Verify the entire reviewed set before starting any work. The proof
        // service independently re-reads each input immediately before submission.
        const checked = await mapWithConcurrency(command.tasks, 4, async (reference) => {
          signal.throwIfAborted();
          const known = previousTasks.find((t) => t.taskSlug === reference.taskSlug);
          if (!known || known.stagingId !== reference.stagingId || known.taskChecksum !== reference.taskChecksum)
            return false;
          const proposal = await review({ ...context, reference });
          if (unobservableDraft(proposal)) return false;
          return isLegacyStudioTask(proposal, study.study_id, reference.taskSlug) === !!context.resumeLegacyProof;
        });
        if (!checked.every(Boolean)) return { status: 'failed' };
        for (const reference of command.tasks) {
          signal.throwIfAborted();
          await emit({ phase: 'proving', taskSlug: reference.taskSlug });
          // Cancellation can also land between the final intent check and
          // this continuation. Nothing has reached Jobs for this case yet.
          if (signal.aborted) {
            await emit({ phase: 'failed', taskSlug: reference.taskSlug });
            return { status: 'failed' };
          }
          try {
            const { run, proofId, taskSlug } = await deps.proveForStudio(req, { ...reference, operationId });
            if (taskSlug !== reference.taskSlug) return { status: 'reconcile' };
            await emit({ phase: 'submitted', ...reference, run, proofId });
          } catch (error) {
            if (!(error instanceof ProofNotStarted)) throw error;
            await emit({ phase: 'failed', taskSlug: reference.taskSlug });
            return { status: 'failed' };
          }
        }
        return { status: 'submitted' };
      }

      let failed = false;
      const selection = command.taskSlugs ?? [];
      const fixedQuestions = study.claims_matrix?.rows.some((row) => row.protected_answer);
      const restrictions = fixedQuestions
        ? await readDenylist(req, `/Volumes/${env.catalog}/${STUDY_CONFIG_VOLUME_SUBPATH}`)
        : [];
      if (fixedQuestions && !Array.isArray(restrictions)) throw new Error('Could not screen the public questions.');
      const budget = { repairs: command.batch?.maxRepairs ?? selection.length };
      const hash = sha256Hex(study.study_id);
      const repo = studioTaskRepo(study.study_id, hash);
      for (const taskSlug of selection) {
        signal.throwIfAborted();
        const saved = previousTasks.find((t) => t.taskSlug === taskSlug);
        // Renaming is a file operation. Missing cases require a fresh, scoped
        // preparation request under current caller authorization.
        if (command.refreshTaskNames && !saved) continue;
        let replacement: StudyTaskFilesProposal | undefined;
        if (command.replaceUnobservable) {
          if (!saved || !sameStudioTask(command.replaceUnobservable, saved)) return { status: 'failed' };
          const original = await review({ ...context, reference: saved });
          if (!unobservableDraft(original) || isLegacyStudioTask(original, study.study_id, taskSlug))
            return { status: 'failed' };
          // Fresh generation uses the locked design. Never pass the rejected
          // files to the model or modify the original upload.
        } else if (saved) {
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
        const result = fixedQuestions
          ? { draft: compileStudyTaskFiles(study, taskSlug, null, restrictions) }
          : replacement
            ? { draft: replacement }
            : await draftWhenAvailable(deps, context, taskSlug, budget);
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
        if (!replacement && unobservableDraft(draft)) {
          await emit({ phase: 'failed', taskSlug, category: 'validation' });
          return { status: 'failed' };
        }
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
          // Establish the write boundary before uploading any bytes. A lost
          // draft checkpoint can be retried explicitly. A lost upload needs
          // reconciliation against this exact ID and checksum.
          if (context.checkpoint)
            await emit({ phase: 'staging', taskSlug, stagingId, taskChecksum: normalized.taskChecksum });
          reference = { taskSlug, stagingId, taskChecksum: normalized.taskChecksum };
          try {
            await asUser(req, async () => {
              for (const file of normalized.files) {
                signal.throwIfAborted();
                await put(taskStagingVolumePath(env.catalog, owner, stagingId, file.relPath), file.bytes, {
                  overwrite: false,
                });
              }
            });
          } catch (error) {
            if (!command.batch) throw error;
            // A lost final PUT response may still leave the entire package.
            // Never resend bytes. Only exact caller-owned readback can save it.
            signal.throwIfAborted();
            await context.checkCurrent?.();
          }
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
