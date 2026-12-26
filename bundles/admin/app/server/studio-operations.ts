import { getExecutionContext } from '@databricks/appkit';
import type { Application, Request, Response } from 'express';
import { z } from 'zod';
import type { StudyTaskFilesProposal } from '../shared/assistant-types';
import { editableCaseFile, sameStudioProof, sameStudioTask } from '../shared/studio-operations';
import { offlineBlocker } from '../shared/studio-readiness';
import type {
  StudioDraftPreview,
  StudioExperienceResponse,
  StudioFailureCategory,
  StudioOperationCommand,
  StudioOperationEventsResponse,
  StudioOperationProgress,
  StudioOperationResponse,
  StudioOperationResult,
  StudioProofReference,
  StudioTaskReference,
} from '../shared/studio-operations';
import {
  STUDY_ID_RE,
  STUDY_TASK_SLUG_RE,
  protectedQuestions,
  studyTaskDraftMetrics,
  type StudySpecRevision,
} from '../shared/study-types';
import { ActionRefused, resolveCurrentUserObo } from './actions/broker';
import { checkCsrfAndJson } from './actions/routes';
import { extractCallerUserId } from './assistant/routes';
import { ObservationDraftError, taskPlanContext, TaskHookError, unobservableDraft } from './assistant/study-task-files';
import { readProposalSnapshot } from './assistant/study-tools';
import { makeDefaultOboVolumeReader, Refused, type TaskVolumeReader } from './benchmarks';
import { mapWithConcurrency } from './changes';
import { PLAIN_CATALOG_RE, runSqlStatement, type AsUser, type SqlRunner } from './install-record';
import type { KitEnv } from './kit';
import {
  checkStudioDestination,
  computeValueCardDigest,
  StudioDestinationConflict,
  StudyRefused,
  withStudyWriteLock,
} from './studies';
import {
  digest,
  eventsOf,
  JournalError,
  operationRequest,
  proofReference,
  slugsOf,
  StudioJournal,
} from './studio-journal';
import { isLegacyStudioTask, questionUpdate } from './studio-preparation';
import {
  type listBenchmarkSuitesAndTasks,
  makeDefaultTaskVolumePutter,
  MAX_STAGED_TASKS_PER_USER,
} from './tasks-staging';
import { STAGING_ID_RE, SHA256_RE } from './input-edits';

interface AuthorizedStudy {
  req: Request;
  study: StudySpecRevision;
  actor: string;
}

export interface StudioOperationContext extends AuthorizedStudy {
  operationId: string;
  command: StudioOperationCommand;
  checkpoint?: boolean;
  signal: AbortSignal;
  /** References only. Re-read and compare with current caller-owned files before reuse. */
  previousTasks: StudioTaskReference[];
  /** Only a verified continuation of the same unsubmitted proof inputs. */
  resumeLegacyProof?: boolean;
  /** Interrupted dispatches and spent repair budgets survive explicit continuation. */
  blockedDrafts?: ReadonlyMap<string, StudioFailureCategory>;
  /** Recheck the owner, revision and cancellation before writing after a long draft. */
  checkCurrent?: () => Promise<void>;
  /** Await preparing/repairing/proving immediately before dispatch, then emit the receipt.
   * For proofs, emit failure ONLY if submission definitely did not occur. */
  emit: (progress: StudioOperationProgress) => Promise<void>;
}

export interface StudioOperationsDeps {
  installedSuites?: typeof listBenchmarkSuitesAndTasks;
  discover?: (context: AuthorizedStudy) => Promise<{
    candidates: NonNullable<StudioExperienceResponse['savedDrafts']>;
    incomplete: boolean;
  }>;
  preview?: (context: AuthorizedStudy, taskSlug: string, stagingId: string) => Promise<StudioDraftPreview>;
  saveCopy?: (
    context: AuthorizedStudy,
    preview: StudioDraftPreview,
    purpose?: 'correction'
  ) => Promise<StudioTaskReference>;
  prepareCorrection?: (
    context: AuthorizedStudy,
    original: StudioDraftPreview,
    edits: StudioDraftPreview['files']
  ) => Promise<StudioDraftPreview | null>;
  checkFailedStudioProof?: import('./studio-proof').CheckFailedStudioProof;
  inspectStudioProof?: import('./studio-proof').InspectStudioProof;
  refreshQuestion?: (context: AuthorizedStudy, ref: StudioTaskReference) => Promise<StudioDraftPreview | null>;
  findStudioProof?: import('./studio-proof').FindStudioProof;
  unsubmittedForStudio?: import('./studio-proof').UnsubmittedForStudio;
  execute: (context: StudioOperationContext) => Promise<StudioOperationResult>;
  review?: (
    context: AuthorizedStudy & {
      reference: StudioTaskReference;
      metadataOnly?: boolean;
    }
  ) => Promise<StudyTaskFilesProposal>;
  oboRunSql?: SqlRunner;
  taskVolumeReader?: TaskVolumeReader;
  createDirectory?: (root: string) => Promise<unknown>;
  putVolumeFile?: ReturnType<typeof makeDefaultTaskVolumePutter>;
  now?: () => number;
}

const cancelRequest = z.strictObject({ revision: z.int().positive(), version: z.int().positive() });
const copyRequest = z.strictObject({
  revision: z.int().positive(),
  taskChecksum: z.string().regex(SHA256_RE),
  proposedChecksum: z.string().regex(SHA256_RE),
});
const correctionRequest = z.union([
  z.strictObject({
    revision: z.int().positive(),
    proof: proofReference,
    edits: z
      .array(z.strictObject({ path: z.string().min(1).max(160), content: z.string().max(16000) }))
      .min(1)
      .max(14),
  }),
  z.strictObject({
    revision: z.int().positive(),
    proof: proofReference,
    proposedChecksum: z.string().regex(SHA256_RE),
  }),
]);
const stale = () => new JournalError(409, 'The study changed. Refresh and review the current version.');
const conflict = () => new JournalError(409, 'The activity changed. Check its progress before continuing.');
class OwnerRequired extends JournalError {}

function normalize(study: StudySpecRevision, input: StudioOperationCommand): StudioOperationCommand {
  if (
    study.status !== 'card_locked' ||
    !study.value_card ||
    !study.value_card_digest ||
    study.value_card_digest !== computeValueCardDigest(study.value_card) ||
    !study.claims_matrix?.rows.length
  )
    throw stale();
  if (input.kind === 'prepare') {
    const reason = offlineBlocker(study);
    if (reason) throw new JournalError(409, reason);
    if (input.batch && input.batch.criteriaDigest !== study.value_card_digest) throw stale();
    if (input.batch && (study.subject.byo_runtime || study.subject.subject_kind === 'byo_agent_runtime'))
      throw new JournalError(409, 'This runtime needs its own verified tests.');
  }
  const { rows } = study.claims_matrix;
  const command: StudioOperationCommand =
    input.kind === 'prove'
      ? { kind: 'prove', tasks: [...input.tasks].sort((a, b) => a.taskSlug.localeCompare(b.taskSlug)) }
      : {
          kind: 'prepare',
          ...(input.batch && {
            batch: {
              ...input.batch,
              ...(input.batch.retryTaskSlugs && { retryTaskSlugs: [...input.batch.retryTaskSlugs].sort() }),
            },
          }),
          ...(input.refreshTaskNames && { refreshTaskNames: true }),
          ...(input.reuse && { reuse: [...input.reuse].sort((a, b) => a.taskSlug.localeCompare(b.taskSlug)) }),
          ...(input.replaceUnconfirmed && { replaceUnconfirmed: true }),
          ...(input.replaceUnobservable && { replaceUnobservable: input.replaceUnobservable }),
          taskSlugs: [
            ...(input.taskSlugs ??
              rows
                .filter((r) => r.origin === 'uploaded' && !r.proof_status && studyTaskDraftMetrics(r, study.metrics))
                .map((r) => r.task_slug)),
          ].sort(),
        };
  const names = slugsOf(command);
  if (!names.length || names.length > MAX_STAGED_TASKS_PER_USER || new Set(names).size !== names.length)
    throw new JournalError(400, 'Choose distinct tasks from this study.');
  if (
    command.kind === 'prepare' &&
    command.batch &&
    names.some((name) => rows.filter((row) => row.task_slug === name).length !== 1)
  )
    throw stale();
  if (command.kind === 'prepare' && command.reuse) {
    const refs = command.reuse;
    if (
      command.refreshTaskNames ||
      study.subject.byo_runtime ||
      refs.some((r) => !names.includes(r.taskSlug)) ||
      new Set(refs.map((r) => r.taskSlug)).size !== refs.length ||
      new Set(refs.map((r) => r.stagingId)).size !== refs.length
    )
      throw conflict();
  }
  try {
    for (const name of names) taskPlanContext(study, name);
  } catch {
    throw new JournalError(409, 'Review the saved tasks and checks before continuing.');
  }
  return command;
}

interface AuthorizedJournal extends AuthorizedStudy {
  journal: StudioJournal;
  checkCurrent: () => Promise<void>;
}

export function registerStudioOperations(
  app: Application,
  asUser: AsUser,
  env: KitEnv & { warehouse: string },
  deps: StudioOperationsDeps
) {
  const now = deps.now ?? Date.now;
  const reader =
    deps.taskVolumeReader ??
    makeDefaultOboVolumeReader(env.workspaceUrl, env.catalog, undefined, { requireComplete: true });
  const put = deps.putVolumeFile ?? makeDefaultTaskVolumePutter(env.workspaceUrl, env.catalog);
  const mkdir =
    deps.createDirectory ??
    ((root: string) => getExecutionContext().client.files.createDirectory({ directory_path: root }));
  const sql: SqlRunner = deps.oboRunSql ?? ((statement, params) => runSqlStatement(env.warehouse, statement, params));
  // Only a live cancellation hint. The conditional transition in the journal
  // still fences the next dispatch on a different app process.
  const active = new Map<string, AbortController>();

  // Use the newest receipt per slug. A GET is only a hint. A fresh claim
  // must independently check every saved package before mixing in new work.
  async function legacyTasks(context: AuthorizedJournal, command?: StudioOperationCommand) {
    const { journal, study, req, actor } = context;
    const hint = !command;
    const previous = journal.previousTasks();
    const matches = async (reference: StudioTaskReference, metadataOnly: boolean) => {
      try {
        if (!deps.review) throw conflict();
        const proposal = await deps.review({ req, actor, study, reference, metadataOnly });
        if (
          proposal.expectedRevision !== study.revision_num ||
          proposal.studyId !== study.study_id ||
          proposal.taskSlug !== reference.taskSlug
        )
          throw conflict();
        // Refuse before a proof claim can consume the pre-proof repair path.
        // A stale client or a partial proof request must not strand a case.
        if (command?.kind === 'prove' && unobservableDraft(proposal)) throw new ObservationDraftError();
        if (
          command?.kind === 'prepare' &&
          command.replaceUnobservable?.taskSlug === reference.taskSlug &&
          (!sameStudioTask(command.replaceUnobservable, reference) || !unobservableDraft(proposal))
        )
          throw conflict();
        return isLegacyStudioTask(proposal, study.study_id, reference.taskSlug);
      } catch (error) {
        if (error instanceof ObservationDraftError) throw error;
        if (!hint) throw conflict();
        return false;
      }
    };
    const candidates = await mapWithConcurrency(previous, 4, (ref) => matches(ref, hint));
    const legacy = new Set<string>();
    for (const [index, ref] of previous.entries()) {
      if (!candidates[index] || (hint && !(await matches(ref, false)))) continue;
      legacy.add(ref.taskSlug);
      if (hint) break;
    }
    return legacy;
  }

  async function authorize(req: Request, revision?: number, id = String(req.params.id)): Promise<AuthorizedJournal> {
    if (!STUDY_ID_RE.test(id)) throw new JournalError(400, 'Invalid study.');
    if (!PLAIN_CATALOG_RE.test(env.catalog) || !env.warehouse)
      throw new JournalError(503, 'Study storage is unavailable.');
    const snapshot = () =>
      asUser(req, async () => {
        const actor = await resolveCurrentUserObo(sql);
        const { latest: study } = await readProposalSnapshot({ ...env, runSql: sql }, id);
        if (study.owner_user !== actor) throw new OwnerRequired(403, 'Only the study owner can access this activity.');
        if (revision !== undefined && study.revision_num !== revision) throw stale();
        return { actor, study };
      });
    const { actor, study } = await snapshot();
    const owner = digest([env.workspaceId, env.target, env.catalog, actor]);
    const root =
      '/Volumes/' +
      env.catalog +
      '/cap_evals/upload_inbox/_studio_operations/' +
      owner +
      '/' +
      digest(id) +
      '/' +
      study.revision_num;
    const scope = digest({ owner, study });
    const journal = new StudioJournal(
      {
        listDir: (path) => asUser(req, () => reader.listDir(path)),
        getFile: (path, opts) => asUser(req, () => reader.getFile(path, opts)),
        create: (path, bytes) =>
          asUser(req, async () => {
            // The Files API promises recursive, idempotent creation for directories.
            // Only a POST reaching the first write may create this path.
            if (path === root + '/0001.json') await mkdir(root);
            await put(path, bytes, { overwrite: false });
          }),
      },
      root,
      scope,
      study,
      now
    );
    await journal.load();
    async function checkCurrent() {
      const current = await snapshot();
      if (current.actor !== actor || digest({ owner, study: current.study }) !== scope) throw stale();
    }
    return { req, study, actor, journal, checkCurrent };
  }

  async function respond(res: Response, fn: () => Promise<unknown>) {
    res.setHeader('Cache-Control', 'private, no-store');
    try {
      const result = await fn();
      if (!res.destroyed) res.json(result);
    } catch (error) {
      if (res.destroyed) return;
      if (error instanceof ObservationDraftError) {
        res.status(422).json({ error: error.message, reason: 'unobservable' });
        return;
      }
      if (error instanceof StudioDestinationConflict) {
        res.status(409).json({ error: error.message, code: 'STUDIO_DESTINATION_CONFLICT' });
        return;
      }
      const status =
        error instanceof JournalError || error instanceof ActionRefused || error instanceof Refused
          ? error.status
          : 503;
      const message =
        error instanceof JournalError
          ? error.message
          : 'Could not verify study activity. Check the current study before continuing.';
      res
        .status(status)
        .json({ error: message, ...(error instanceof OwnerRequired && { code: 'STUDY_OWNER_REQUIRED' }) });
    }
  }

  // The journal is a restart hint, never the authority for a failed proof.
  // Require an exact Job result and recompile the caller's original package.
  async function failedSource(ctx: AuthorizedStudy, proof: StudioProofReference) {
    if (protectedQuestions(ctx.study.claims_matrix)) {
      // inspectStudioProof checks the signed-in owner, exact staged bytes,
      // original Job, terminal failure and sole checksum diagnostic.
      const update = await deps.refreshQuestion?.(ctx, proof);
      if (
        !update?.replacement ||
        !sameStudioTask(update, proof) ||
        (await deps.inspectStudioProof?.(ctx.req, proof)) !== 'checksum'
      )
        throw conflict();
      return update;
    }
    if (!deps.preview || !(await deps.checkFailedStudioProof?.(ctx.req, proof)))
      throw new JournalError(409, 'I couldn’t confirm a failed verification for these files. Check the original run.');
    return currentPackage(ctx, proof);
  }

  // Only the latest submitted package for each case can be repaired. Ordinary
  // studies never need extra Jobs reads when opening or polling the page.
  function currentProofs(journal: StudioJournal, operations: StudioExperienceResponse['operations']) {
    const submitted = new Map<string, StudioProofReference>();
    for (const op of operations) {
      if (op.command !== 'prove') continue;
      for (const ref of op.tasks) if ('run' in ref && !submitted.has(ref.taskSlug)) submitted.set(ref.taskSlug, ref);
    }
    return journal.previousTasks().flatMap((task) => {
      const proof = submitted.get(task.taskSlug);
      return proof && sameStudioTask(task, proof) ? [proof] : [];
    });
  }

  function priorQuestion(study: StudySpecRevision, proof: StudioProofReference) {
    try {
      return questionUpdate(study, proof)?.replacement?.proposedChecksum;
    } catch {
      return undefined;
    }
  }

  async function availableUpdates(
    { req, journal, study }: AuthorizedJournal,
    operations: StudioExperienceResponse['operations']
  ) {
    if (!deps.inspectStudioProof || !deps.refreshQuestion || !protectedQuestions(study.claims_matrix)) return [];
    const candidates = currentProofs(journal, operations).flatMap((proof) => {
      const proposedChecksum = priorQuestion(study, proof);
      return proposedChecksum && (journal.correctionSource(proof) || journal.lostDispatch(proof))
        ? [{ proof, proposedChecksum }]
        : [];
    });
    const verified = await mapWithConcurrency(
      candidates,
      3,
      async ({ proof }) => (await deps.inspectStudioProof?.(req, proof)) === 'checksum'
    );
    return candidates.filter((_, i) => verified[i]);
  }

  // A setup step is not evidence of what happened to a verification Job.
  // Give the conversation only fixed guidance and counts, never run output.
  async function verificationContext(req: Request, id: string, revision: number) {
    const context = await authorize(req, revision, id);
    const { study, journal, checkCurrent } = context;
    if (study.status !== 'card_locked' || !deps.inspectStudioProof) return '';
    const reconciled = await reconcileDispatches(context, false);
    const proofs = currentProofs(journal, reconciled);
    if (!proofs.length && reconciled[0]?.corrects && reconciled[0].status === 'ready')
      return (
        'Corrected copies are saved. Review eval prove ' +
        id +
        ' to verify them. Earlier results belong to the originals.'
      );
    if (!proofs.length)
      return 'Criteria are locked. No verification receipt matches the current packages. Inspect eval cases before requesting verification.';
    if (proofs.length > 25)
      return 'Check the current verification batch with eval status. Do not infer a result from the saved step.';
    const states = await mapWithConcurrency(proofs, 3, async (proof) => {
      const state = await deps.inspectStudioProof!(req, proof);
      return state === 'checksum' && !priorQuestion(study, proof) ? 'screened' : state;
    });
    await checkCurrent();
    const count = (state: string) => states.filter((s) => s === state).length;
    const progress =
      'Criteria are locked. The benchmark needs verification before the measurement plan can be sealed. ' +
      count('passed') +
      ' of ' +
      states.length +
      ' submitted packages passed. ' +
      count('checking') +
      ' still running. ';
    if (count('checksum'))
      return (
        progress +
        count('checksum') +
        ' generated packages stopped before Sandbox checks because Studio mislabeled the public source checksum. Use Update question files in Studio or eval prepare ' +
        id +
        ' to review corrected copies. Then review eval prove ' +
        id +
        '. Keep the originals and the grading rules. No change to success criteria or reader permissions is needed for this repair.'
      );
    if (count('screened'))
      return (
        progress +
        'File screening rejected a package. Review the flagged files with the owner before proceeding. The screening result cannot serve as proof.'
      );
    if (count('failed'))
      return (
        progress +
        'Verification or lint failed. Inspect eval cases ' +
        id +
        ' for the affected checks. Keep passed cases and verify any corrected copies separately.'
      );
    if (count('unconfirmed'))
      return progress + 'The cause could not be verified. Check the existing run with eval cases before any retry.';
    return (
      progress +
      (count('checking')
        ? 'Use eval watch ' + id + '. Do not resubmit.'
        : 'Review eval cases ' + id + ' and check installation status. This is not a measurement result.')
    );
  }

  async function currentPackage(ctx: AuthorizedStudy, ref: StudioTaskReference) {
    const saved = await deps.preview?.(ctx, ref.taskSlug, ref.stagingId).catch(() => null);
    if (
      !saved ||
      saved.replacement ||
      !sameStudioTask(saved, ref) ||
      saved.studyId !== ctx.study.study_id ||
      saved.revision !== ctx.study.revision_num
    )
      throw conflict();
    return saved;
  }

  async function checkCorrection(ctx: AuthorizedStudy, source: StudioDraftPreview, copy: StudioTaskReference) {
    const saved = await currentPackage(ctx, copy);
    if (source.replacement && source.replacement.proposedChecksum !== copy.taskChecksum) throw conflict();
    const before = new Map(source.files.map((f) => [f.path, f.content]));
    if (
      source.taskSlug !== copy.taskSlug ||
      source.taskChecksum === copy.taskChecksum ||
      source.stagingId === copy.stagingId ||
      before.size !== saved.files.length ||
      saved.files.some(
        (f) =>
          !before.has(f.path) || ((source.replacement || !editableCaseFile(f.path)) && before.get(f.path) !== f.content)
      )
    )
      throw conflict();
  }

  async function reconcileDispatches(context: AuthorizedJournal, persist: boolean) {
    const { req, journal } = context;
    const operations = journal.operations();
    // An expired lease or a lost response is not permission to submit a
    // second Job. Resolve only the original, caller-bound dispatch. The
    // normal proof watcher will separately verify completion and scoring.
    for (const op of operations) {
      if (op.command !== 'prove' || !['reconcile', 'cancelled'].includes(op.status)) continue;
      const entry = journal.entry(op.operationId);
      if (entry.command.kind !== 'prove') continue;
      const attempted = journal.missingDispatches(op.operationId);
      if (attempted.length > 1) continue;
      if (attempted.length) {
        if (!deps.findStudioProof) continue;
        const task = attempted[0];
        const receipt = await deps.findStudioProof(req, { ...task, operationId: op.operationId }).catch(() => null);
        if (
          !receipt ||
          receipt.taskSlug !== task.taskSlug ||
          !Number.isSafeInteger(receipt.run) ||
          receipt.run <= 0 ||
          !/^proof-[a-f0-9]{20}-[a-f0-9]{32}$/.test(receipt.proofId)
        )
          continue;
        const recovered = { ...task, run: receipt.run, proofId: receipt.proofId };
        if (persist) {
          // On an explicit correction or proof request, preserve the receipt
          // even after it leaves the bounded Jobs listing. This records a
          // dispatch only. The scoped watcher must still check the outcome.
          await context.checkCurrent();
          if (!(await journal.append(op.operationId, { phase: 'submitted', ...recovered, recovered: true })))
            throw conflict();
        }
        op.tasks.push(recovered);
        op.pendingRuns.push(receipt.run);
      }
      // An explicitly resumed remainder must contain only untouched cases.
      if (op.status === 'reconcile')
        op.status = op.tasks.length === entry.command.tasks.length ? 'submitted' : 'failed';
    }
    return operations;
  }

  app.post('/api/cc/studies/:id/corrections', (req, res) =>
    respond(res, async (): Promise<StudioOperationResponse> => {
      checkCsrfAndJson(req);
      const parsed = correctionRequest.safeParse(req.body);
      if (!parsed.success) throw new JournalError(400, 'Choose the failed case and review its changed files.');
      const { proof, revision } = parsed.data;
      const ctx = await authorize(req, revision);
      const { journal, checkCurrent } = ctx;
      normalize(ctx.study, { kind: 'prepare', taskSlugs: [proof.taskSlug] });
      if (!deps.saveCopy || !deps.prepareCorrection) throw conflict();
      const replay = () => journal.operations().find((op) => op.corrects && sameStudioProof(op.corrects, proof));
      const lost = journal.lostDispatch(proof);
      if (!journal.correctionSource(proof) && !lost && !replay()) throw conflict();
      const original = await failedSource(ctx, proof);
      const proposed =
        'proposedChecksum' in parsed.data
          ? original.replacement?.proposedChecksum === parsed.data.proposedChecksum
            ? original
            : null
          : original.replacement
            ? null
            : await deps.prepareCorrection(ctx, original, parsed.data.edits);
      if (
        !proposed?.replacement ||
        !sameStudioTask(proposed, proof) ||
        proposed.replacement.proposedChecksum === proof.taskChecksum
      )
        throw new JournalError(
          422,
          'Check the changed example files. Use synthetic data and keep the original checks and instructions.'
        );
      const checksum = proposed.replacement.proposedChecksum;
      await checkCurrent();
      await journal.load();
      if (lost && journal.lostDispatch(proof) === lost) {
        await journal.append(lost, { phase: 'submitted', ...proof, recovered: true });
      }
      const existing = replay();
      if (existing) {
        const [saved] = existing.tasks;
        if (saved.taskChecksum !== checksum || !journal.previousTasks().some((t) => sameStudioTask(t, saved)))
          throw conflict();
        await checkCorrection(ctx, original, saved);
        return { operation: existing, replayed: true };
      }
      if (!journal.correctionSource(proof)) throw conflict();
      await reconcileDispatches(ctx, true);
      const copy = await deps.saveCopy(ctx, proposed, 'correction');
      if (copy.taskChecksum !== checksum || !STAGING_ID_RE.test(copy.stagingId) || !SHA256_RE.test(checksum))
        throw conflict();
      await Promise.all([
        original.replacement ? failedSource(ctx, proof) : currentPackage(ctx, proof),
        checkCorrection(ctx, original, copy),
      ]);
      return withStudyWriteLock(
        ctx.study.study_id,
        async () => {
          await checkCurrent();
          await journal.load();
          if ((await journal.priorProofUploads()).has(copy.stagingId)) throw conflict();
          return journal.attachCorrection(proof, copy);
        },
        'claim'
      );
    })
  );

  app.get('/api/cc/studies/:id/experience', (req, res) =>
    respond(res, async (): Promise<StudioExperienceResponse> => {
      const context = await authorize(req);
      const { study, journal } = context;
      const operations = await reconcileDispatches(context, false);
      const questionUpdates = await availableUpdates(context, operations);
      const refreshTaskNames =
        study.status === 'card_locked' &&
        !operations.some((op) => op.command === 'prove' || op.status === 'running') &&
        (await legacyTasks(context)).size > 0;
      const unstartedDrafts = journal.unstartedDrafts();
      const resumableProofs = journal.resumableProofs();
      const replaceableDrafts = journal.replaceableDrafts();
      const pendingUploads = journal.pendingUploads();
      // Only look for unattached drafts before preparation starts. Polling
      // a running batch must not enumerate the user's staging folders.
      let recovery: Pick<StudioExperienceResponse, 'savedDrafts' | 'savedDraftsUnavailable' | 'draftDiscovery'> = {};
      if (!operations.length && study.status === 'card_locked' && !study.subject.byo_runtime && deps.discover) {
        try {
          const { candidates, incomplete } = await deps.discover(context);
          recovery = {
            draftDiscovery: incomplete ? 'partial' : 'complete',
            ...(candidates.length && { savedDrafts: candidates }),
          };
        } catch {
          recovery = { savedDraftsUnavailable: true, draftDiscovery: 'unavailable' };
        }
      }
      return {
        study,
        operations,
        ...(questionUpdates.length && { questionUpdates }),
        ...(replaceableDrafts.length && { replaceableDrafts }),
        ...(pendingUploads.length && { pendingUploads }),
        ...recovery,
        ...(unstartedDrafts.length && { unstartedDrafts }),
        ...(resumableProofs.length && { resumableProofs }),
        pendingRuns: [...new Set(operations.flatMap((op) => op.pendingRuns))],
        ...(refreshTaskNames && { refreshTaskNames: true }),
      };
    })
  );

  app.get('/api/cc/studies/:id/saved-tests/:taskSlug/:stagingId', (req, res) =>
    respond(res, async () => {
      const context = await authorize(req);
      const taskSlug = String(req.params.taskSlug);
      const stagingId = String(req.params.stagingId);
      if (
        !deps.preview ||
        !STAGING_ID_RE.test(stagingId) ||
        !STUDY_TASK_SLUG_RE.test(taskSlug) ||
        context.journal.operations().length
      )
        throw conflict();
      normalize(context.study, { kind: 'prepare', taskSlugs: [taskSlug] });
      if ((await context.journal.priorProofUploads()).has(stagingId))
        throw new JournalError(
          409,
          'This upload was selected for verification in an earlier version. Check that run before continuing.'
        );
      try {
        return await deps.preview(context, taskSlug, stagingId);
      } catch (error) {
        if (error instanceof ObservationDraftError) throw error;
        if (error instanceof TaskHookError)
          throw new JournalError(422, 'Harbor cannot verify a draft with skipped tests or test framework overrides.');
        throw new JournalError(409, 'These files could not be verified against this study. Check the saved case.');
      }
    })
  );

  app.get('/api/cc/studies/:id/operations/:op/events', (req, res) =>
    respond(res, async (): Promise<StudioOperationEventsResponse> => {
      const raw = req.query.after ?? '0';
      if (typeof raw !== 'string' || !/^([0-9]|[1-9][0-9]{1,5})$/.test(raw))
        throw new JournalError(400, 'Invalid activity cursor.');
      const { journal } = await authorize(req);
      const operation = journal.operation(String(req.params.op));
      const after = Number(raw);
      if (after > operation.version) throw conflict();
      const events = eventsOf(journal.entry(operation.operationId)).slice(after, after + 32);
      const nextCursor = after + events.length;
      return { operation, events, nextCursor, hasMore: nextCursor < operation.version };
    })
  );

  app.post('/api/cc/studies/:id/saved-tests/:taskSlug/:stagingId/copy', (req, res) =>
    respond(res, async () => {
      checkCsrfAndJson(req);
      const input = copyRequest.safeParse(req.body);
      if (!input.success) throw new JournalError(400, 'Review the original and proposed checksums.');
      const { revision, taskChecksum, proposedChecksum } = input.data;
      const ctx = await authorize(req, revision);
      const taskSlug = String(req.params.taskSlug);
      const stagingId = String(req.params.stagingId);
      if (
        !deps.preview ||
        !deps.saveCopy ||
        !STAGING_ID_RE.test(stagingId) ||
        !STUDY_TASK_SLUG_RE.test(taskSlug) ||
        ctx.journal.operations().length ||
        (await ctx.journal.priorProofUploads()).has(stagingId) ||
        taskChecksum === proposedChecksum
      )
        throw conflict();
      normalize(ctx.study, { kind: 'prepare', taskSlugs: [taskSlug] });
      const original = await deps.preview(ctx, taskSlug, stagingId).catch(() => null);
      const current = (item: StudioDraftPreview | null) =>
        item &&
        item.studyId === ctx.study.study_id &&
        item.revision === revision &&
        item.taskSlug === taskSlug &&
        item.stagingId === stagingId &&
        item.taskChecksum === taskChecksum &&
        item.replacement?.proposedChecksum === proposedChecksum;
      if (!original || !current(original)) throw conflict();
      await ctx.checkCurrent();
      await ctx.journal.load();
      if (ctx.journal.operations().length) throw conflict();
      const ref = await deps.saveCopy(ctx, original);
      if (
        !STAGING_ID_RE.test(ref.stagingId) ||
        ref.stagingId === stagingId ||
        ref.taskSlug !== taskSlug ||
        ref.taskChecksum !== proposedChecksum
      )
        throw conflict();
      const [saved, source] = await Promise.all([
        deps.preview(ctx, taskSlug, ref.stagingId),
        deps.preview(ctx, taskSlug, stagingId),
      ]);
      if (
        !current(source) ||
        saved.replacement ||
        saved.taskChecksum !== proposedChecksum ||
        saved.studyId !== ctx.study.study_id ||
        saved.revision !== revision ||
        saved.taskSlug !== taskSlug ||
        saved.stagingId !== ref.stagingId
      )
        throw conflict();
      await ctx.checkCurrent();
      await ctx.journal.load();
      if (ctx.journal.operations().length || (await ctx.journal.priorProofUploads()).has(ref.stagingId))
        throw conflict();
      return { ...ref, studyId: ctx.study.study_id, revision };
    })
  );

  app.get('/api/cc/studies/:id/operations/:op/tasks/:taskSlug', (req, res) =>
    respond(res, async () => {
      const { actor, study, journal } = await authorize(req);
      const op = journal.operation(String(req.params.op));
      const taskSlug = String(req.params.taskSlug);
      const reference = op.tasks.find((t) => t.taskSlug === taskSlug);
      if (!deps.review || !STUDY_TASK_SLUG_RE.test(taskSlug) || !reference)
        throw new JournalError(404, 'This task is unavailable.');
      const proposal = await deps.review({ req, actor, study, reference });
      if (
        proposal.studyId !== study.study_id ||
        proposal.expectedRevision !== study.revision_num ||
        proposal.taskSlug !== taskSlug
      )
        throw stale();
      if (!unobservableDraft(proposal)) return proposal;
      const canRedraft =
        !journal.operations().some((o) => o.command === 'prove' || o.status === 'running') &&
        journal.previousTasks().some((t) => sameStudioTask(t, reference)) &&
        !(await journal.priorProofUploads()).has(reference.stagingId) &&
        (await deps.unsubmittedForStudio?.(req, reference)) === true;
      return { ...proposal, unobservable: true, canRedraft };
    })
  );

  app.post('/api/cc/studies/:id/operations/:op/cancel', (req, res) =>
    respond(res, async (): Promise<StudioOperationResponse> => {
      checkCsrfAndJson(req);
      const input = cancelRequest.safeParse(req.body);
      if (!input.success) throw new JournalError(400, 'Specify the current study revision and activity version.');
      const { journal } = await authorize(req, input.data.revision);
      const id = String(req.params.op);
      const op = journal.operation(id);
      if (op.status === 'cancelled') return { operation: op, replayed: true };
      if (op.version !== input.data.version || op.status !== 'running') throw conflict();
      const won = await journal.append(id, { phase: 'cancelled' });
      const operation = journal.operation(id);
      if (operation.status !== 'cancelled') throw conflict();
      active.get(id)?.abort();
      return { operation, replayed: !won };
    })
  );

  app.post('/api/cc/studies/:id/operations', (req, res) =>
    respond(res, async (): Promise<StudioOperationResponse> => {
      checkCsrfAndJson(req);
      const input = operationRequest.safeParse(req.body);
      if (!input.success)
        throw new JournalError(400, 'Specify the current study revision and the tasks to prepare or verify.');
      const batch = input.data.command.kind === 'prepare' ? input.data.command.batch : undefined;
      if (batch) {
        if (req.header('Prefer') !== 'respond-async' || req.header('X-CAP-Checkpoint') !== '1')
          throw new JournalError(400, 'Use asynchronous preparation with checkpoints for a batch.');
        if (!req.header('x-forwarded-access-token')?.trim() || !extractCallerUserId(req))
          throw new JournalError(401, 'Sign in to authorize this preparation.');
      }
      const context = await authorize(req, input.data.revision);
      const { actor, study, journal, checkCurrent } = context;
      // The assistant limits turns by the forwarded identity. Bind it to the
      // human returned by OBO SQL before claiming any unattended work.
      if (batch && extractCallerUserId(req) !== actor.toLowerCase())
        throw new JournalError(403, 'The signed-in user does not match the study owner.');
      const command = normalize(study, input.data.command);
      const { resumeFrom } = input.data;
      const checkpoint = command.kind === 'prepare' && !command.refreshTaskNames;
      const operationId = journal.key(command, resumeFrom);
      const previousTasks = journal.previousTasks();
      let legacy = new Set<string>();
      const checkNames = async () => {
        if (command.kind === 'prepare' && req.header('X-CAP-Checkpoint') !== '1')
          throw new JournalError(409, 'Reload Studio to use the current preparation protocol.');
        // A destination may have changed while drafting or while a proof was
        // paused. Check every saved package, even for a single-case retry.
        // claim() handles exact replays before invoking this callback.
        const checkDestination = async (selected: string[], legacyRepo = false) => {
          const planned = [...previousTasks.map((task) => task.taskSlug), ...selected];
          try {
            await asUser(req, () =>
              checkStudioDestination(study, planned, env, sql, deps.installedSuites, undefined, legacyRepo)
            );
          } catch (error) {
            if (error instanceof StudioDestinationConflict) throw error;
            if (error instanceof StudyRefused) throw new JournalError(error.status, error.message);
            throw error;
          }
          await checkCurrent();
        };
        if (command.kind === 'prepare')
          await checkDestination(command.reuse?.map((task) => task.taskSlug) ?? slugsOf(command));
        if (command.kind === 'prepare' && command.reuse) {
          const preview = deps.preview;
          if (!preview || !checkpoint) throw conflict();
          const previouslyRequested = await journal.priorProofUploads();
          if (command.reuse.some((ref) => previouslyRequested.has(ref.stagingId))) throw conflict();
          // Re-read all files as the caller. An earlier preview, a directory
          // listing or a journal record never authorizes an attachment.
          await mapWithConcurrency(command.reuse, 4, async (ref) => {
            const current = await preview(context, ref.taskSlug, ref.stagingId).catch(() => null);
            if (
              !current ||
              current.replacement ||
              current.studyId !== study.study_id ||
              current.revision !== study.revision_num ||
              current.taskSlug !== ref.taskSlug ||
              current.stagingId !== ref.stagingId ||
              current.taskChecksum !== ref.taskChecksum
            )
              throw conflict();
          });
          await checkCurrent();
          return;
        }
        // A stale tab must not consume the proof slot for a newer receipt.
        if (command.kind === 'prove') {
          for (const task of command.tasks) {
            const latest = previousTasks.find((t) => t.taskSlug === task.taskSlug);
            if (!latest || latest.stagingId !== task.stagingId || latest.taskChecksum !== task.taskChecksum)
              throw conflict();
            const source = journal.correctionFor(task);
            if (source) {
              const original = await failedSource(context, source);
              await checkCorrection(context, original, task);
              await checkCurrent();
            }
          }
        }
        if (command.kind === 'prepare' && command.replaceUnobservable) {
          if (
            input.data.checkpoint !== 1 ||
            (await journal.priorProofUploads()).has(command.replaceUnobservable.stagingId)
          )
            throw conflict();
        }
        legacy = await legacyTasks(context, command);
        // claim() checks the exact prior proof inputs and excludes every
        // submitted or possibly dispatched task, even across older attempts.
        const resumingLegacy =
          command.kind === 'prove' &&
          resumeFrom &&
          legacy.size > 0 &&
          legacy.size === previousTasks.length &&
          command.tasks.every((t) => legacy.has(t.taskSlug));
        const refresh = command.kind === 'prepare' && command.refreshTaskNames === true;
        const needsRefresh = legacy.size > 0;
        if (!resumingLegacy && refresh !== needsRefresh)
          throw new JournalError(409, 'Review the current task names before continuing.');
        if (command.kind === 'prepare' && command.replaceUnobservable) {
          if ((await deps.unsubmittedForStudio?.(req, command.replaceUnobservable)) !== true)
            throw new JournalError(409, 'Could not rule out prior verification. Review this upload’s run history.');
          await checkCurrent();
        }
        if (command.kind === 'prove') {
          await checkDestination(slugsOf(command), !!resumingLegacy);
          await reconcileDispatches(context, true);
        }
        if (batch) await checkCurrent();
      };
      // A save may have won since authorize(). Serialize the final revision
      // check and create-only claim with saves, never the actual execution.
      const claimed = await withStudyWriteLock(
        study.study_id,
        async () => {
          await checkCurrent();
          return journal.claim(command, resumeFrom, checkNames, checkpoint);
        },
        'claim'
      );
      if (!claimed) {
        const operation = journal.operations().find((o) => o.operationId === operationId);
        if (!operation) throw conflict();
        return { operation, replayed: true };
      }
      if (command.kind === 'prepare' && command.reuse)
        return { operation: journal.operation(operationId), replayed: false };
      // Only this POST's explicit approval can authorize the whole selection.
      // Ordinary asynchronous browser requests still stop after one case.
      const compileSelection =
        command.kind === 'prepare' && !command.refreshTaskNames && protectedQuestions(study.claims_matrix);
      const chunk =
        !batch && !compileSelection && checkpoint && command.kind === 'prepare' && (command.taskSlugs?.length ?? 0) > 1;
      const dispatch =
        command.kind !== 'prepare' || batch || compileSelection
          ? command
          : command.refreshTaskNames
            ? { ...command, taskSlugs: slugsOf(command).filter((slug) => legacy.has(slug)) }
            : { ...command, taskSlugs: slugsOf(command).slice(0, 1) };
      // Acknowledge only after the create-only claim has succeeded. Never persist a
      // caller credential. An expired caller or an interrupted process leaves the
      // last verified task available for explicit continuation on a fresh request.
      const executeClaim = async (): Promise<StudioOperationResponse> => {
        const controller = new AbortController();
        active.set(operationId, controller);
        const deadline = batch ? Date.parse(batch.expiresAt) : undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        // Bound in-flight turns as well as future dispatches. A slow worker
        // must stop before a fresh caller can take over an expired lease.
        const limitTurn = () => {
          if (deadline === undefined) return;
          const lease = journal.operation(operationId).leaseExpiresAt;
          if (!lease) throw conflict();
          clearTimeout(timer);
          timer = setTimeout(() => controller.abort(), Math.min(deadline, Date.parse(lease)) - now());
        };
        const checkLive = () => {
          controller.signal.throwIfAborted();
          if (
            deadline !== undefined &&
            (now() >= deadline ||
              !req.header('x-forwarded-access-token')?.trim() ||
              extractCallerUserId(req) !== actor.toLowerCase())
          )
            throw conflict();
        };
        const checkExecution = async () => {
          checkLive();
          await checkCurrent();
          await journal.checkRunning(operationId);
          checkLive();
        };
        let outcome: 'ready' | 'paused' | 'submitted' | 'failed' | 'reconcile' = 'reconcile';
        try {
          checkLive();
          limitTurn();
          const result = await deps.execute({
            req,
            actor,
            study,
            operationId,
            command: dispatch,
            checkpoint,
            previousTasks,
            resumeLegacyProof: command.kind === 'prove' && legacy.size > 0,
            blockedDrafts: journal.blockedDrafts(),
            signal: controller.signal,
            checkCurrent: checkExecution,
            emit: async (progress) => {
              const draft = progress.phase === 'preparing' || progress.phase === 'repairing';
              if (draft || progress.phase === 'proving') {
                checkLive();
                await checkCurrent();
                checkLive();
              }
              await journal.progress(operationId, progress);
              limitTurn();
              // A slow create can outlive the approval or race a cancellation
              // on another instance. Recheck before releasing the model or PUT.
              if (batch && (draft || progress.phase === 'staging')) await checkExecution();
              // Once the proof intent is visible, a newer revision will refuse
              // to attach the same package. Fence the handoff in both orders.
              if (progress.phase === 'proving') {
                try {
                  await checkExecution();
                } catch (error) {
                  // No Jobs request has begun. Record that distinction while
                  // the current caller can still write the journal.
                  await journal.progress(operationId, {
                    phase: 'failed',
                    taskSlug: progress.taskSlug,
                    ...(!controller.signal.aborted &&
                      journal.operation(operationId).status !== 'cancelled' && { category: 'authorization' as const }),
                  });
                  throw error;
                }
              }
            },
          });
          const completed = new Set(journal.operation(operationId).tasks.map((t) => t.taskSlug));
          if (command.kind === 'prepare' && !command.replaceUnobservable)
            for (const task of previousTasks) if (!legacy.has(task.taskSlug)) completed.add(task.taskSlug);
          if (result.status === 'failed' || result.status === 'reconcile') outcome = result.status;
          else if (
            result.status === (command.kind === 'prepare' ? 'ready' : 'submitted') &&
            slugsOf(dispatch).every((s) => completed.has(s))
          )
            outcome = chunk ? 'paused' : result.status;
        } catch {
          // The outcome of a dispatched action is unknown, even on disconnect.
          // Never copy an upstream response, caller input or credentials to the journal.
        } finally {
          clearTimeout(timer);
          active.delete(operationId);
        }
        const last = journal.operation(operationId);
        if (last.status === 'running') {
          if (last.latestEvent.phase === 'proving') outcome = 'reconcile';
          if (command.kind === 'prove' && last.latestEvent.phase === 'failed') outcome = 'failed';
          await journal.append(operationId, { phase: outcome });
        }
        return { operation: journal.operation(operationId), replayed: false };
      };
      if (req.header('Prefer') === 'respond-async') {
        const accepted = journal.operation(operationId);
        void executeClaim().catch(() => {
          // No upstream exception text or user content in operational logs.
          console.error(JSON.stringify({ event: 'studio_checkpoint_unconfirmed', operationId }));
        });
        res.status(202);
        return { operation: accepted, replayed: false };
      }
      return executeClaim();
    })
  );
  return { verificationContext };
}
