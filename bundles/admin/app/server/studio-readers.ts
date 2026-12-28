import { createHash } from 'node:crypto';
import { z } from 'zod';
import { readerPlan, type ReaderReview, type ReaderSide, type ReaderStudy } from '../shared/studio-readers';
import { READER_PIN, studioArmPinError } from '../shared/studio-arm-pins';
import { canonicalJsonStringify, STUDY_ID_RE, type StudyArmsPlan } from '../shared/study-types';
import { ENV_NAME_RE, parseJsonStrict } from './input-edits';
import { PLAIN_CATALOG_RE, type ApiCall, type SqlRunner } from './install-record';
import { readerModelEnabled } from './assistant/studio-discovery';
import { VolumeReadError } from './volume-stream';
import { protectedQuestions } from '../shared/study-types';

// Approvers and cap-eval can READ the policy and lease journal. Neither can
// change them. A separate create-only OBO file records the human decision.
// There is no customer-supplied path, secret, endpoint, grant, or Job ID.
export type ReadReaderFile = (path: string, limit: number) => Promise<Uint8Array>;
export type ReaderSource = {
  read: ReadReaderFile;
  enabled: (model: string) => Promise<boolean>;
  metastore?: () => Promise<'metastore' | undefined>;
};

// Fixed app-service read only. Neither a different owner nor an unavailable
// summary establishes isolation. The governed reader checks remain mandatory.
async function metastoreFinding(service: ApiCall) {
  try {
    const result = await service('GET', '/api/2.1/unity-catalog/metastore_summary');
    const summary = z.object({ owner: z.string() }).safeParse(result);
    if (summary.success && summary.data.owner.trim().toLowerCase() === 'account users') return 'metastore' as const;
  } catch {
    // Never retry as the caller or expose the response.
  }
  return undefined;
}

export function readerSource(
  env: ReaderEnv & { kitFolder: string },
  apiCall: ApiCall,
  read: ReadReaderFile,
  check?: ReaderSource['enabled'],
  service?: ApiCall
): ReaderSource {
  return {
    read,
    ...(service && { metastore: () => metastoreFinding(service) }),
    enabled:
      check ??
      ((model) => readerModelEnabled({ ...env, apiCall, readVolumeFileBytesObo: read }, env.workspaceId ?? '', model)),
  };
}
export type ReaderEnv = { workspaceId?: string; catalog: string; target: string; warehouse: string };
const id = z.string().regex(/^[1-9][0-9]{0,18}$/);
const tables = z
  .array(z.string().regex(/^[a-z][a-z0-9_]{0,127}(?:\.[a-z][a-z0-9_]{0,127}){2}$/))
  .min(1)
  .max(64);
const common = {
  label: z.string().regex(/^[A-Za-z][A-Za-z0-9 _-]{0,47}$/),
  tables,
  domain: z.union([z.literal('tools'), z.string().regex(READER_PIN)]),
};
const side = z.union([
  z.strictObject({ ...common, application_id: z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/) }),
  z.strictObject({ ...common, temporary_group_id: id }),
]);
const enrollment = z.strictObject({
  version: z.literal(1),
  workspace_id: id,
  study_id: z.string().regex(STUDY_ID_RE),
  warehouse_id: z.string().regex(/^[a-f0-9]{16}$/),
  suite: z.string().max(200),
  model: z.string().max(320),
  expires_at: z.int().positive(),
  minutes: z.int().min(15).max(240),
  readers: z.tuple([side, side]),
  protected: tables,
  allow_synthetic_names: z.literal(true).optional(),
  restricted_sandbox: z.literal(true).optional(),
  controlled_query: z.literal(true).optional(),
  grading: z
    .strictObject({
      table_id: z.string().regex(/^(?!0{8}(?:-0{4}){3}-0{12}$)[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/),
    })
    .optional(),
});
const grants = z.array(z.enum(['warehouse', 'catalog', 'schema', 'model'])).max(4);
const statusRecord = z.strictObject({
  version: z.literal(1),
  pair: z.string().regex(READER_PIN),
  lock: z.string().regex(READER_PIN),
  revision: z.int().positive(),
  allowSyntheticNames: z.literal(true).optional(),
  restrictedSandbox: z.literal(true).optional(),
  controlledQuery: z.literal(true).optional(),
  visibility: z.enum(['hidden', 'names_only']).optional(),
  state: z.enum(['preparing', 'checking', 'running', 'cleaning', 'released', 'attention', 'blocked']),
  issue: z
    .enum([
      'reader',
      'membership',
      'execution',
      'credential',
      'identity',
      'warehouse',
      'model',
      'tools',
      'isolation',
      'metastore',
      'sandbox_scope',
      'metadata',
      'definition',
      'sql_definition',
      'sql_columns',
      'mcp_definition',
      'access',
      'grader',
      'approval',
      'cleanup',
      'timeout',
      'handoff',
    ])
    .optional(),
  seconds: z.int().nonnegative(),
});
function validVisibility(
  entry: Pick<
    z.infer<typeof statusRecord>,
    'state' | 'visibility' | 'allowSyntheticNames' | 'restrictedSandbox' | 'controlledQuery'
  >
) {
  if (entry.controlledQuery && !entry.restrictedSandbox) return false;
  if (entry.restrictedSandbox)
    return (
      !entry.allowSyntheticNames &&
      (entry.visibility === 'hidden' || (entry.state !== 'released' && entry.visibility === undefined))
    );
  return entry.allowSyntheticNames ? entry.state !== 'released' || !!entry.visibility : entry.visibility === undefined;
}
const preflight = statusRecord
  .extend({
    run: id,
    seconds: statusRecord.shape.seconds.max(14400),
    side: z.enum(['current', 'modeled-data']).optional(),
  })
  .refine((entry) => !entry.side || !!entry.issue)
  .refine((entry) => entry.state !== 'blocked' || !!entry.issue)
  .refine(validVisibility);
const progress = statusRecord
  .extend({
    seconds: statusRecord.shape.seconds.optional(),
    needed: z.tuple([grants, grants]).optional(),
    handoff: id.optional(),
  })
  .refine(validVisibility);
const sha = (text: string | Uint8Array) => createHash('sha256').update(text).digest('hex');
const dataCatalog = (name: string) => name.split('.')[0];

export async function readerProfile(env: ReaderEnv, studyId: string, read: ReadReaderFile) {
  if (
    !PLAIN_CATALOG_RE.test(env.catalog) ||
    !ENV_NAME_RE.test(env.target) ||
    !STUDY_ID_RE.test(studyId) ||
    !env.workspaceId ||
    !/^[1-9][0-9]{0,18}$/.test(env.workspaceId)
  )
    throw new Error('Invalid reader environment.');
  const root = '/Volumes/' + env.catalog + '/cap_ops/inputs/_studio_readers/' + env.target;
  const bytes = await read(root + '/profiles/' + studyId + '.json', 65536);
  const profile = enrollment.parse(
    parseJsonStrict(new TextDecoder('utf-8', { fatal: true }).decode(bytes), 'reader profile')
  );
  const [left, right] = profile.readers;
  if (profile.readers.some((s) => 'application_id' in s && /^(cap-|databricks|app-)/i.test(s.label)))
    throw new Error('Use dedicated data readers.');
  const key = (s: z.infer<typeof side>) => ('application_id' in s ? s.application_id : s.temporary_group_id);
  const catalogs = new Set(profile.readers.map((s) => dataCatalog(s.tables[0])));
  const protectedCatalogs = new Set(profile.protected.map(dataCatalog));
  if (
    profile.study_id !== studyId ||
    profile.workspace_id !== env.workspaceId ||
    profile.warehouse_id !== env.warehouse ||
    left.tables.length + right.tables.length + profile.protected.length > 64 ||
    new Set(profile.protected).size !== profile.protected.length ||
    (profile.grading && profile.protected.length !== 1) ||
    (profile.controlled_query &&
      (!profile.restricted_sandbox ||
        profile.model !== 'openai/' + env.catalog + '.cap_gateway.coding_astra' ||
        !Buffer.from(canonicalJsonStringify(profile)).equals(bytes))) ||
    (profile.allow_synthetic_names && profile.restricted_sandbox) ||
    ((profile.allow_synthetic_names || profile.restricted_sandbox) &&
      (!profile.grading || !profile.readers.every((s) => 'application_id' in s))) ||
    !profile.suite.startsWith('envs/' + env.target + '/suites/') ||
    !/^[a-z0-9][a-z0-9_-]{0,63}\.yaml$/.test(profile.suite.slice(('envs/' + env.target + '/suites/').length)) ||
    catalogs.size !== 2 ||
    key(left) === key(right) ||
    left.label.trim().toLowerCase() === right.label.trim().toLowerCase() ||
    Array.from(protectedCatalogs).some((name) => catalogs.has(name)) ||
    [env.catalog.toLowerCase(), 'system', 'hive_metastore', 'samples'].some(
      (name) => catalogs.has(name) || protectedCatalogs.has(name)
    ) ||
    profile.readers.some(
      (s) =>
        s.tables.some((t) => dataCatalog(t) !== dataCatalog(s.tables[0])) || new Set(s.tables).size !== s.tables.length
    )
  )
    throw new Error('Mismatched reader profile.');
  return { profile, pair: sha(bytes), root };
}

export function controlledQueryPlan(study: ReaderStudy, catalog: string) {
  const plan = study.arms_plan;
  const execution = study.purpose_brief?.execution;
  return (
    execution?.kind === 'data' &&
    execution.verification === 'live_workspace' &&
    execution.harness === 'codex' &&
    plan?.job_key === 'cap_harbor_codex' &&
    !!plan.arms[0]?.reader_pair &&
    !studioArmPinError(plan, catalog)
  );
}

export const READER_CHECK_NOTICE =
  'This model-free check temporarily activates both readers and the protected grader, verifies their access and removes the added access before testing the controls. Measurement requires separate approval. Compute charges may apply.';

export const SYNTHETIC_NAMES_NOTICE =
  'You confirmed this study uses synthetic data. Both readers must have equivalent visibility of known object names. Neither may see the other side’s data or definitions, or the answer key.';

export const CONTROLLED_QUERY_APPROVAL =
  'verify access before launch and one measurement restricted_sandbox=true controlled_query=true';

export function readerApproval(
  env: ReaderEnv,
  study: ReaderStudy,
  pair: string,
  allowSyntheticNames?: true,
  restrictedSandbox?: true,
  controlledQuery?: true
) {
  const lock = study.study_lock_digest;
  if (!lock || !READER_PIN.test(lock) || !READER_PIN.test(pair) || !study.owner_user)
    throw new Error('Missing study seal.');
  const grading = protectedQuestions(study.claims_matrix);
  if (
    (controlledQuery &&
      (!restrictedSandbox ||
        !controlledQueryPlan(study, env.catalog) ||
        study.arms_plan?.arms[0]?.reader_pair !== pair)) ||
    (allowSyntheticNames && restrictedSandbox) ||
    ((allowSyntheticNames || restrictedSandbox) && (!grading || study.claims_matrix?.measurement_mode !== 'pilot'))
  )
    throw new Error('Choose one reader policy for a protected first readout.');
  const record = {
    version: controlledQuery ? 5 : restrictedSandbox ? 4 : allowSyntheticNames ? 3 : grading ? 2 : 1,
    ...(grading && { verifyBeforeLaunch: true }),
    ...(allowSyntheticNames && { allowSyntheticNames }),
    ...(restrictedSandbox && { restrictedSandbox }),
    ...(controlledQuery && { controlledQuery }),
    study_id: study.study_id,
    revision: study.revision_num,
    lock,
    pair,
    owner: sha(study.owner_user),
  };
  return {
    // Decisions are create-only. Leave earlier measurement-only approvals intact.
    path:
      '/Volumes/' +
      env.catalog +
      '/cap_evals/study_config/reader-approval-' +
      (grading ? 'v' + record.version + '-' : '') +
      lock +
      '-' +
      pair +
      '.json',
    body: Buffer.from(canonicalJsonStringify(record), 'utf8'),
  };
}

// The approval file is on a shared volume. Also require the owner's recorded
// decision. The controller independently verifies the Delta commit author.
export async function hasReaderApproval(
  env: ReaderEnv,
  study: ReaderStudy,
  pair: string,
  sql: SqlRunner,
  allowSyntheticNames?: true,
  restrictedSandbox?: true,
  controlledQuery?: true
) {
  const digest = sha(readerApproval(env, study, pair, allowSyntheticNames, restrictedSandbox, controlledQuery).body);
  const rows = await sql(
    `SELECT clicked_by, params_summary FROM IDENTIFIER(:table)
      WHERE action_name = 'approve_reader_access' AND action_id = :digest
        AND params_sha256 = :digest AND target_resource = 'studio-readers'
        AND status = 'approved' AND clicked_by = current_user() LIMIT 2`,
    { table: env.catalog + '.cap_obs.app_actions_v1', digest }
  );
  if (rows.length !== 1 || rows[0][0] !== study.owner_user) return false;
  const summary = rows[0][1] ?? '';
  return controlledQuery ? summary === CONTROLLED_QUERY_APPROVAL : !/(?:^|\s)controlled_query=/.test(summary);
}

async function optional(read: ReadReaderFile, path: string) {
  try {
    return Buffer.from(await read(path, 2048));
  } catch (error) {
    if (error instanceof VolumeReadError && error.kind === 'missing_file') return null;
    throw error;
  }
}

export async function reviewReaders(
  env: ReaderEnv,
  study: ReaderStudy,
  { read, enabled, metastore }: ReaderSource,
  now = Date.now()
): Promise<ReaderReview> {
  const ref: Pick<
    ReaderReview,
    | 'studyId'
    | 'revision'
    | 'preflight'
    | 'allowSyntheticNames'
    | 'restrictedSandbox'
    | 'controlledQuery'
    | 'broadMetastoreOwner'
  > = {
    studyId: study.study_id,
    revision: study.revision_num,
  };
  if (
    study.purpose_brief?.execution?.kind !== 'data' ||
    study.purpose_brief.execution.verification !== 'live_workspace' ||
    !['codex', 'claude-code'].includes(study.purpose_brief.execution.harness)
  )
    return { ...ref, state: 'unavailable' };
  try {
    // The controller must still be able to report incomplete cleanup after
    // the administrator removes an enrollment or replaces its readers.
    const pinned = study.arms_plan?.arms?.[0]?.reader_pair;
    const lock = study.study_lock_digest;
    const grading = protectedQuestions(study.claims_matrix);
    const protectedPilot = grading && study.claims_matrix?.measurement_mode === 'pilot';
    if (
      lock &&
      READER_PIN.test(lock) &&
      pinned &&
      READER_PIN.test(pinned) &&
      PLAIN_CATALOG_RE.test(env.catalog) &&
      ENV_NAME_RE.test(env.target)
    ) {
      const dir = '/Volumes/' + env.catalog + '/cap_ops/inputs/_studio_readers/' + env.target + '/status/';
      const name = lock + '-' + pinned + '.json';
      const status = await optional(read, dir + name);
      if (status) {
        const live = progress.parse(parseJsonStrict(status.toString('utf8'), 'reader progress'));
        if (
          live.pair !== pinned ||
          live.lock !== lock ||
          live.revision !== study.revision_num ||
          (live.controlledQuery && !controlledQueryPlan(study, env.catalog)) ||
          ((live.allowSyntheticNames || live.restrictedSandbox) && !protectedPilot)
        )
          return { ...ref, state: 'changed' };
        // A retired enrollment must not hide cleanup. Where the pinned profile
        // still exists, reject a status written for a different query policy.
        if (protectedPilot && study.purpose_brief.execution.harness === 'codex') {
          const current = await readerProfile(env, study.study_id, read).catch(() => undefined);
          if (current?.pair === pinned && live.controlledQuery !== current.profile.controlled_query)
            return { ...ref, state: 'changed', issue: 'approval' };
        }
        return {
          ...ref,
          state: live.state,
          ...(live.allowSyntheticNames && { allowSyntheticNames: true }),
          ...(live.restrictedSandbox && { restrictedSandbox: true }),
          ...(live.controlledQuery && { controlledQuery: true }),
          ...(live.visibility && { visibility: live.visibility }),
          issue: live.issue,
          seconds: live.seconds,
          needed: live.needed,
          handoff: live.handoff,
        };
      }
      // A check has its own lease. Its release never consumes the measurement.
      if (grading) {
        const bytes = await optional(read, dir + 'check-' + name);
        if (bytes) {
          const check = preflight.parse(parseJsonStrict(bytes.toString('utf8'), 'reader check'));
          if (
            check.pair !== pinned ||
            check.lock !== lock ||
            check.revision !== study.revision_num ||
            (check.controlledQuery && !controlledQueryPlan(study, env.catalog)) ||
            ((check.allowSyntheticNames || check.restrictedSandbox) && !protectedPilot)
          )
            return { ...ref, state: 'changed' };
          const { run, state, seconds, issue, side, visibility } = check;
          if (check.allowSyntheticNames) ref.allowSyntheticNames = true;
          if (check.restrictedSandbox) ref.restrictedSandbox = true;
          if (check.controlledQuery) ref.controlledQuery = true;
          ref.preflight = {
            run,
            state,
            seconds,
            ...(issue && { issue }),
            ...(side && { side }),
            ...(visibility && { visibility }),
          };
        }
      }
    }
    // Keep in-flight access and cleanup visible. A completed check remains
    // evidence of its own run even when the next launch is now blocked.
    const prior = ref.preflight;
    if (
      (!prior || ((prior.state === 'blocked' || prior.state === 'released') && prior.issue !== 'cleanup')) &&
      (await metastore?.()) === 'metastore'
    ) {
      if (!grading) return { ...ref, state: 'blocked', issue: 'metastore' };
      // Missing protected registrations can still choose the strict Sandbox.
      // A broad owner can never turn an older profile into a restricted one.
      ref.broadMetastoreOwner = true;
    }
    const { profile, pair } = await readerProfile(env, study.study_id, read);
    if (!!profile.grading !== grading) return { ...ref, state: 'changed', issue: 'grader' };
    if (
      (lock && (profile.allow_synthetic_names || profile.restricted_sandbox) && !protectedPilot) ||
      (profile.controlled_query && !lock && study.claims_matrix?.measurement_mode !== undefined) ||
      (ref.preflight &&
        (ref.allowSyntheticNames !== profile.allow_synthetic_names ||
          ref.restrictedSandbox !== profile.restricted_sandbox ||
          ref.controlledQuery !== profile.controlled_query))
    )
      return { studyId: ref.studyId, revision: ref.revision, state: 'changed', issue: 'approval' };
    if (ref.broadMetastoreOwner && !profile.restricted_sandbox)
      return { ...ref, protectedGrading: true, state: 'blocked', issue: 'metastore' };
    const suite = study.claims_matrix?.suite_name ?? 'envs/' + env.target + '/suites/' + study.study_id + '.yaml';
    const model =
      study.purpose_brief.execution.harness === 'codex'
        ? 'openai/' + env.catalog + '.cap_gateway.coding_astra'
        : 'anthropic/' + env.catalog + '.cap_gateway.coding_default';
    if (profile.suite !== suite || profile.model !== model) return { ...ref, state: 'changed' };
    const plan = readerPlan(study, pair, profile.model);
    if (studioArmPinError(plan, env.catalog) || !plan.attempts || plan.attempts > 5)
      return { ...ref, state: 'changed' };
    if ((await enabled(profile.model).catch(() => false)) !== true)
      return { ...ref, state: 'unavailable', issue: 'model' };
    const describe = (s: z.infer<typeof side>): ReaderSide => ({
      label: s.label,
      catalog: dataCatalog(s.tables[0]),
      objects: s.tables.length,
      mode: 'application_id' in s ? 'existing' : 'temporary',
    });
    const details = {
      ...ref,
      pair,
      ...(profile.grading && { protectedGrading: true as const }),
      ...(profile.allow_synthetic_names && { allowSyntheticNames: true as const }),
      ...(profile.restricted_sandbox && { restrictedSandbox: true as const }),
      ...(profile.controlled_query && { controlledQuery: true as const }),
      plan,
      suite: profile.suite,
      readers: profile.readers.map(describe) as [ReaderSide, ReaderSide],
      warehouse: 'cap-evals',
      minutes: profile.minutes,
      expiresAt: profile.expires_at,
    };
    if (!Number.isFinite(now)) return { ...ref, state: 'unavailable' };
    if (study.study_lock_digest) {
      const lock = study.study_lock_digest;
      if (
        !READER_PIN.test(lock) ||
        study.arms_plan?.arms[0]?.reader_pair !== pair ||
        study.claims_matrix?.suite_name !== profile.suite ||
        canonicalJsonStringify(study.arms_plan) !== canonicalJsonStringify(plan)
      )
        return { ...ref, state: 'changed' };
      const record = readerApproval(
        env,
        study,
        pair,
        profile.allow_synthetic_names,
        profile.restricted_sandbox,
        profile.controlled_query
      );
      const approved = await optional(read, record.path);
      if (approved && !approved.equals(record.body)) return { ...ref, state: 'changed' };
      if (profile.expires_at * 1000 <= now + profile.minutes * 60000) return { ...details, state: 'expired' };
      if (approved) return { ...details, state: 'approved' };
    }
    return { ...details, state: profile.expires_at * 1000 > now + profile.minutes * 60000 ? 'available' : 'expired' };
  } catch (error) {
    if (error instanceof VolumeReadError && error.kind === 'missing_file' && study.study_lock_digest)
      return { ...ref, state: 'missing' };
    if (
      error instanceof VolumeReadError &&
      error.kind === 'missing_file' &&
      env.workspaceId &&
      /^[a-f0-9]{16}$/.test(env.warehouse) &&
      !study.study_lock_digest
    ) {
      const model =
        study.purpose_brief.execution.harness === 'codex'
          ? 'openai/' + env.catalog + '.cap_gateway.coding_astra'
          : 'anthropic/' + env.catalog + '.cap_gateway.coding_default';
      const suite = study.claims_matrix?.suite_name ?? 'envs/' + env.target + '/suites/' + study.study_id + '.yaml';
      let modelPolicy: ReaderReview['modelPolicy'] = 'unverified';
      try {
        const configured = await enabled(model);
        if (configured === true) modelPolicy = 'enabled';
        if (configured === false) modelPolicy = 'not_enabled';
      } catch {
        // A failed policy read leaves the enrollment missing and the request template usable.
      }
      return {
        ...ref,
        state: 'missing',
        modelPolicy,
        ...(protectedQuestions(study.claims_matrix) && { protectedGrading: true }),
        registration: { workspace: env.workspaceId, warehouse: env.warehouse, model, suite },
      };
    }
    return { ...ref, state: 'unavailable' };
  }
}

export function matchingReaderPlan(review: ReaderReview, plan: StudyArmsPlan, suite?: string | null) {
  return (
    review.state === 'available' &&
    !review.issue &&
    !review.preflight &&
    review.suite === suite &&
    !!review.plan &&
    canonicalJsonStringify(review.plan) === canonicalJsonStringify(plan)
  );
}
