// Value Study Studio append-only OBO SQL store & server validators (Phase 1, P1-1).
//
// Pending Phase 0 (`infra/terraform/workspace/eval_results.tf` + `bundles/core/resources/volumes.yml`):
// - Reads & appends strictly to `<catalog>.cap_evals.study_specs_v1` (zero UPDATE/DELETE, zero updated_at).
// - Non-approver `eval_readers` read strictly from `<catalog>.cap_evals.study_specs_locked_v1`
//   (explicit 20-column view, `WHERE status != 'draft'`, hiding all drafts).
// - Reads calibration receipts from `<catalog>.cap_evals.study_calibration_v1`.
// - Reads runtime G6 customer-name denylist strictly OBO from
//   `/Volumes/<catalog>/cap_evals/study_config/scrub_denylist.txt` (zero kit.yaml denylist).
// - Zero `cap-admin` SP SQL warehouse access: every query runs inside `asUser(req, ...)`.

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getExecutionContext } from '@databricks/appkit';
import type { Application, Request, Response } from 'express';
import { z } from 'zod';
import type { SkillOverlayFilePreview } from '../shared/assistant-types';
import { defaultStudioEnvironment, hasStudioArmPins, READER_PIN, studioArmPinError } from '../shared/studio-arm-pins';
import { assertRegistryImage } from './assistant/studio-registry';
import { launchPreview } from './terminal-launch';
import { pilotEligible } from '../shared/study-calibration';
import {
  changesReusedWork,
  installedStudyTasks,
  reusedSuite,
  studioDestinationConflict,
} from '../shared/installed-study';
import { reviewStudyQuality } from '../shared/study-quality';
import { listBenchmarkSuitesAndTasks, taskStagingDirectory } from './tasks-staging';
import { stagingUserHashOf } from './skills-staging';
import { studioDispatchIds } from './studio-proof';
import { legacyStudioTaskRepo, studioTaskRepo } from '../shared/studio-task-repo';
import { lookupPlanError, lookupSpec } from './assistant/study-lookup';
import { assertCurrentInstallation, verifyInstalledLookups } from './assistant/studio-discovery';
import { questionDigest } from './assistant/question-contract';
import { sameStudioTask } from '../shared/studio-operations';
import { metastoreBlocked, parseStudioExecution, readerDiagnosis, studioSetupError } from '../shared/studio-readiness';
import { studyResultsResponseV1 } from '../shared/study-results';
import { READOUT_UNAVAILABLE } from '../shared/study-results-readout';
import {
  BYO_BUNDLE_SLUG_RE,
  BYO_CLAUDE_DROPIN_NAME_RE,
  BYO_COMBINED_SLUG_RE,
  BYO_RESERVED_CLAUDE_DROPIN_NAMES,
  BYO_SUBAGENT_FILENAME_RE,
  canonicalJsonStringify,
  findProductivityClaimViolations,
  isBannedG3Executable,
  isBaselineCard,
  matchesRequiredRule,
  MAX_STUDY_DENYLIST_BYTES,
  parseDenylistText,
  projectStudyArmsPlanToBrokerArms,
  requiredMetricRule,
  studyAttemptTextError,
  studyModeError,
  scanFileContentLineByLineForSensitiveTerms,
  scanTextForSensitiveTerms,
  STUDY_CALIBRATION_TABLE,
  STUDY_CONFIG_VOLUME_SUBPATH,
  STUDY_ID_RE,
  STUDY_SPECS_EXPLICIT_COLUMNS,
  STUDY_SPECS_LOCKED_VIEW,
  STUDY_SPECS_TABLE,
  STUDY_STATUSES,
  STUDY_SUBJECT_KINDS,
  STUDY_TASK_ORIGINS,
  STUDY_TASK_SLUG_RE,
  validateByoDriverArgvJson,
  validateByoEnvAllowlist,
  validateByoGovernedOverlayPath,
  validateByoRequirementsLock,
  validateByoRuntimeIntake,
  validateByoRuntimePin,
  validateStudyCardInput,
  primaryCasesMatch,
  validProtectedAnswer,
  protectedQuestions,
  validRequiredMetrics,
  type StudyArmsPlan,
  type StudyByoConfigStageResult,
  type StudyByoExecutionBrief,
  type StudyByoStagedFileInput,
  type StudyCalibrationReceipt,
  type StudyClaimsMatrix,
  type StudyEnvironmentSpec,
  type StudyDesign,
  type StudyPurposeBrief,
  type StudySpecRevision,
  type StudyReadoutResponse,
  type StudyStatus,
  type StudySubjectInput,
  type StudySubjectKind,
  type StudyValueCard,
} from '../shared/study-types';
import {
  ALLOWED_ARM_SPEC_KEYS,
  MAX_EVAL_ATTEMPTS,
  MAX_EVAL_CANDIDATE_ARMS,
  MAX_EVAL_CONCURRENT,
} from '../shared/action-types';
import {
  ActionRefused,
  APP_ACTIONS_TABLE,
  resolveCurrentUserObo,
  validatePrepareRequest,
  verifyApproverObo,
} from './actions/broker';
import { checkCsrfAndJson } from './actions/routes';
import { makeDefaultOboVolumeReader, putVolumeFileAsUser, type TaskVolumeReader } from './benchmarks';
import { parseDeploymentState, parseJsonStrict, parsePlainKitYaml } from './input-edits';
import {
  classifyDatabricksError,
  databricksRequest,
  nextActionForPermission,
  PLAIN_CATALOG_RE,
  runSqlStatement,
  type ApiCall,
  type AsUser,
  type SqlRunner,
} from './install-record';
import { errorMessage, type KitEnv } from './kit';
import { readStudyEvidence } from './study-readout';
import {
  CONTROLLED_QUERY_APPROVAL,
  matchingReaderPlan,
  readerApproval,
  readerProfile,
  reviewReaders,
  readerSource,
  type ReaderEnv,
  type ReaderSource,
  type ReadReaderFile,
} from './studio-readers';
import { validateMetricTemplates, type MetricTemplateSpec } from './metric-template';
import {
  VolumeReadError,
  classifyVolumeReadFailure,
  readVolumeStreamBounded,
  type ReadVolumeStreamOptions,
} from './volume-stream';

export class StudyRefused extends Error {
  readonly status: number;
  readonly nextAction: string;

  constructor(message: string, status = 400, nextAction = 'Review the study fields and retry.') {
    super(message);
    this.name = 'StudyRefused';
    this.status = status;
    this.nextAction = nextAction;
  }
}

export type ReadDenylistObo = (req: Request, volumePath: string) => Promise<string[]>;

export class StudioDestinationConflict extends StudyRefused {
  constructor() {
    super('The benchmark or a task name is already in use. Choose a new destination before continuing.', 409);
  }
}

/** Call under the signed-in user's authorization for a new preparation or proof
 * or a direct single-task request. One full inventory covers all names. */
export async function checkStudioDestination(
  study: StudySpecRevision,
  selected: string[],
  env: KitEnv,
  runSql: SqlRunner,
  suites = listBenchmarkSuitesAndTasks,
  apiCall: ApiCall = databricksRequest,
  legacy = false
) {
  const suite = study.claims_matrix?.suite_name;
  const prefix = 'envs/' + env.target + '/suites/';
  const name = suite?.slice(prefix.length, -5);
  if (!name || !STUDY_ID_RE.test(name) || suite !== prefix + name + '.yaml')
    throw new StudyRefused('Save a benchmark destination before preparing cases.', 409);
  const listing = await suites({
    studioInventory: name,
    catalog: env.catalog,
    target: env.target,
    kitFolder: env.kitFolder,
    readInputBytes: readVolumeStreamBounded,
    apiCall,
    runSql,
  });
  const check = installedStudyTasks(study, listing);
  if ((check.state !== 'missing' && check.state !== 'partial') || selected.some((slug) => check.installed.has(slug)))
    throw new StudyRefused('Review the installed cases and their proof receipts before continuing.', 409);
  const repo = legacy ? legacyStudioTaskRepo(createHash('sha256').update(study.study_id).digest('hex')) : undefined;
  if (studioDestinationConflict(study, listing, repo)) throw new StudioDestinationConflict();
}

export interface StudyRoutesDeps {
  installedSuites?: typeof listBenchmarkSuitesAndTasks;
  taskVolumeReader?: TaskVolumeReader;
  /** App SP metadata reader for Artifact Registry and metastore summary. No OBO fallback. */
  registryApiCall?: ApiCall;
  oboRunSql?: SqlRunner;
  readDenylistObo?: ReadDenylistObo;
  readReaderFile?: ReadReaderFile;
  readerModelEnabled?: ReaderSource['enabled'];
  putVolumeFile?: typeof putVolumeFileAsUser;
  getAuthenticate?: () => (headers: Headers) => Promise<void> | void;
  nowIso?: () => string;
}

const VALID_STATUS_SET = new Set<string>(STUDY_STATUSES);
const VALID_SUBJECT_KIND_SET = new Set<string>(STUDY_SUBJECT_KINDS);
const VALID_ORIGIN_SET = new Set<string>(STUDY_TASK_ORIGINS);
const ALLOWED_JOB_KEY_SET = new Set<string>(['cap_harbor_regression', 'cap_harbor_codex']);
const SAFE_CLI_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SAFE_ARM_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
// Reserve the controller's full approval window before the requested access duration.
const REGISTRATION_MARGIN_MINUTES = 10;
const REGISTRATION_WINDOW_SECONDS = 150;
const REGISTRATION_MARKER_LIMIT = 1024;
const registrationId = z.union([z.int().positive(), z.string().regex(/^[1-9][0-9]{0,18}$/)]).transform(String);
const principalId = z.string().regex(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

async function readerRegistrationRequest(env: ReaderEnv, studyId: string, input: unknown) {
  const invalid = () => new StudyRefused('Review the reader registration request in terminal Studio.', 400);
  if (
    !isPlainObject(input) ||
    Object.keys(input).length !== 4 ||
    typeof input.run !== 'string' ||
    !/^[1-9][0-9]{0,18}$/.test(input.run) ||
    typeof input.revision !== 'number' ||
    !Number.isSafeInteger(input.revision) ||
    input.revision <= 0 ||
    typeof input.profileDigest !== 'string' ||
    !READER_PIN.test(input.profileDigest) ||
    !isPlainObject(input.profile)
  )
    throw invalid();
  try {
    // Validate exactly the bytes the controller would store, without writing an enrollment.
    const bytes = Buffer.from(canonicalJsonStringify(input.profile), 'utf8');
    const { profile, pair, root } = await readerProfile(env, studyId, (_path, limit) => {
      if (bytes.length > limit) throw invalid();
      return Promise.resolve(bytes);
    });
    if (
      pair !== input.profileDigest ||
      profile.readers.some(
        (side) =>
          !('application_id' in side) ||
          side.label !== side.label.trim() ||
          ['users', 'account users', 'admins'].includes(side.label.toLowerCase())
      )
    )
      throw invalid();
    return { run: input.run, revision: input.revision, profileDigest: pair, profile, root };
  } catch {
    // Schema errors can include private object names and principal IDs.
    throw invalid();
  }
}

function registrationStudy(row: string[], revision: number, suite: string, model: string) {
  // The display decoder defaults unknown statuses to draft and malformed JSON to null.
  // Require the unmodified stored values and unambiguous study fields for registration.
  const changed = () => new StudyRefused('Refresh the current unsealed data comparison before submitting.', 409);
  if (
    row[1] !== String(revision) ||
    (row[2] !== 'draft' && row[2] !== 'card_locked') ||
    (row[16] !== null && row[16] !== '')
  )
    throw changed();
  try {
    for (const raw of [row[7], row[8], row[13], row[15]]) {
      if (raw && !isPlainObject(parseJsonStrict(raw, 'saved comparison'))) throw changed();
    }
  } catch {
    throw changed();
  }
  const study = rowToStudyRevision(row);
  const claims = study.value_card?.claims;
  const plan = study.arms_plan;
  const job = study.purpose_brief?.execution?.harness === 'codex' ? 'cap_harbor_codex' : 'cap_harbor_regression';
  if (
    study.claims_matrix?.suite_name !== suite ||
    (study.value_card &&
      (!Array.isArray(claims) ||
        !claims.length ||
        claims.some((c) => !['better', 'safe'].includes(c?.pre_registered_claim)))) ||
    (plan &&
      (plan.baseline_only || plan.job_key !== job || (plan.current_model != null && plan.current_model !== model)))
  )
    throw changed();
  return study;
}

function verifyRegistrationKit(env: KitEnv, kitYaml: Uint8Array) {
  const kit = parsePlainKitYaml(new TextDecoder('utf-8', { fatal: true }).decode(kitYaml));
  const ci = principalId.parse(kit.ci_client_id);
  const evaluation = principalId.parse(kit.eval_client_id);
  const trial = principalId.parse(kit.trial_client_id);
  if (new Set([ci, evaluation, trial]).size !== 3 || evaluation !== env.evalAppId || kit.kit_folder !== env.kitFolder)
    throw new Error();
}

// Only the operator Job can open this window. Read the protected file and the
// deployed resource ID as the signed-in user. Neither identifies the approver.
async function readRegistrationMarker(
  env: KitEnv & { warehouse: string },
  api: ApiCall,
  read: ReadReaderFile,
  root: string,
  run: string,
  nowIso: () => string
) {
  const exported = await api('GET', '/api/2.0/workspace/export', {
    path: env.kitFolder + '/.bundle/cap-evals/' + env.target + '/state/resources.json',
    format: 'SOURCE',
  });
  const { content } = z.object({ content: z.string().min(1) }).parse(exported);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const resources = parseDeploymentState(decoder.decode(Buffer.from(content, 'base64')));
  const { state } = z
    .object({
      state: z.object({
        'resources.jobs.cap_studio_reader_register': z.object({ __id__: registrationId }),
        'resources.jobs.cap_studio_reader_access': z.object({ __id__: registrationId }).optional(),
      }),
    })
    .parse(resources);
  const job = state['resources.jobs.cap_studio_reader_register'].__id__;
  if (job === state['resources.jobs.cap_studio_reader_access']?.__id__) throw new Error();

  const bytes = Buffer.from(await read(root + '/registration-open/' + run + '.json', REGISTRATION_MARKER_LIMIT));
  if (bytes.length > REGISTRATION_MARKER_LIMIT) throw new Error();
  const { opened_at } = z
    .object({ opened_at: z.int().nonnegative() })
    .parse(parseJsonStrict(decoder.decode(bytes), 'registration window'));
  const expires_at = opened_at + REGISTRATION_WINDOW_SECONDS;
  // Reconstruct every other field from trusted values. Byte equality also
  // rejects extra fields, coercions, duplicate keys and noncanonical encoding.
  const expected = canonicalJsonStringify({
    version: 1,
    workspace_id: env.workspaceId,
    catalog: env.catalog,
    env: env.target,
    warehouse_id: env.warehouse,
    job,
    run,
    opened_at,
    expires_at,
  });
  const now = Date.parse(nowIso()) / 1000;
  if (!(opened_at <= now && now < expires_at) || !bytes.equals(Buffer.from(expected, 'utf8'))) throw new Error();
  return bytes;
}

/**
 * Stage 1 Lock Digest (Step 3): deterministic SHA-256 over canonical `value_card_json`.
 */
export function computeValueCardDigest(card: StudyValueCard): string {
  return createHash('sha256').update(canonicalJsonStringify(card), 'utf8').digest('hex');
}

/**
 * Stage 2 Lock Digest (Step 7): deterministic SHA-256 over canonical
 * `{ value_card_digest, metrics_json, claims_matrix_json, environment_json, arms_plan_json }`.
 */
export function computeStudyLockDigest(input: {
  value_card_digest: string;
  metrics: MetricTemplateSpec[];
  claims_matrix: StudyClaimsMatrix;
  environment: StudyEnvironmentSpec;
  arms_plan: StudyArmsPlan;
}): string {
  const payload = {
    value_card_digest: input.value_card_digest,
    metrics_json: canonicalJsonStringify(input.metrics),
    claims_matrix_json: canonicalJsonStringify(input.claims_matrix),
    environment_json: canonicalJsonStringify(input.environment),
    arms_plan_json: canonicalJsonStringify(input.arms_plan),
  };
  return createHash('sha256').update(canonicalJsonStringify(payload), 'utf8').digest('hex');
}

export function validateStudyId(raw: unknown): string {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!id || !STUDY_ID_RE.test(id)) {
    throw new StudyRefused(
      `Invalid study_id ${JSON.stringify(raw)}; must match ${STUDY_ID_RE.source}.`,
      400,
      'Choose a lowercase slug (letters, digits, hyphens, underscores).'
    );
  }
  return id;
}

export function validateStudySubject(raw: unknown): StudySubjectInput {
  if (!isPlainObject(raw)) {
    throw new StudyRefused('subject must be a JSON object.', 400);
  }
  const exampleIdsRaw = raw.example_ids;
  if (
    !Array.isArray(exampleIdsRaw) ||
    !exampleIdsRaw.every((v): v is string => typeof v === 'string' && v.trim().length > 0)
  ) {
    throw new StudyRefused('subject.example_ids must be an array of non-empty session example IDs.', 400);
  }
  const exampleIds: string[] = Array.from(new Set(exampleIdsRaw.map((v) => v.trim())));
  if (raw.example_source !== undefined && raw.example_source !== 'summary')
    throw new StudyRefused('Unsupported session example source.', 400);
  let subjectKind: StudySubjectKind | undefined;
  if (raw.subject_kind !== undefined) {
    if (typeof raw.subject_kind !== 'string' || !VALID_SUBJECT_KIND_SET.has(raw.subject_kind)) {
      throw new StudyRefused(`Invalid subject.subject_kind ${JSON.stringify(raw.subject_kind)}.`, 400);
    }
    subjectKind = raw.subject_kind as StudySubjectKind;
  }
  let subjectRef: string | null | undefined;
  if (raw.subject_ref !== undefined) {
    if (raw.subject_ref === null) subjectRef = null;
    else if (typeof raw.subject_ref === 'string') subjectRef = raw.subject_ref.trim();
    else throw new StudyRefused('subject.subject_ref must be a string or null.', 400);
  }
  let byoRuntime: StudySubjectInput['byo_runtime'];
  if (raw.byo_runtime !== undefined && raw.byo_runtime !== null) {
    const checked = validateByoRuntimeIntake(raw.byo_runtime);
    if (!checked.ok) {
      throw new StudyRefused(
        `Invalid BYO runtime intake: ${checked.errors.join(' ')}`,
        400,
        'Pin exact SDK versions with SHA-256, use a /opt/ or /usr/local/bin/ driver argv (no shell), and avoid secret env vars.'
      );
    }
    byoRuntime = checked.value;
  } else if (subjectKind === 'byo_agent_runtime') {
    throw new StudyRefused(
      "subject_kind='byo_agent_runtime' requires subject.byo_runtime intake details (runtime_kind, agent_dir_ref, driver_argv_json, and pinned SDK when using python_sdk).",
      400
    );
  }
  return {
    example_ids: exampleIds,
    ...(raw.example_source === 'summary' && exampleIds.length ? { example_source: 'summary' as const } : {}),
    ...(subjectKind !== undefined ? { subject_kind: subjectKind } : {}),
    ...(subjectRef !== undefined ? { subject_ref: subjectRef } : {}),
    ...(typeof raw.redaction_checked === 'boolean' ? { redaction_checked: raw.redaction_checked } : {}),
    ...(byoRuntime !== undefined ? { byo_runtime: byoRuntime } : {}),
  };
}

export function validatePurposeBrief(raw: unknown): StudyPurposeBrief {
  if (!isPlainObject(raw)) {
    throw new StudyRefused('purpose_brief must be a JSON object.', 400);
  }
  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  if (!summary) {
    throw new StudyRefused('purpose_brief.summary is required.', 400);
  }
  const citations = Array.isArray(raw.citations)
    ? raw.citations
        .filter((c): c is Record<string, unknown> => isPlainObject(c))
        .map((c) => ({
          source: typeof c.source === 'string' ? c.source.trim() : '',
          ref: typeof c.ref === 'string' ? c.ref.trim() : '',
          ...(typeof c.note === 'string' && c.note.trim() ? { note: c.note.trim() } : {}),
        }))
        .filter((c) => c.source && c.ref)
    : [];
  const pillars = Array.isArray(raw.pillars)
    ? raw.pillars
        .filter((p): p is Record<string, unknown> => isPlainObject(p))
        .map((p) => ({
          id: typeof p.id === 'string' ? p.id.trim() : '',
          title: typeof p.title === 'string' ? p.title.trim() : '',
          description: typeof p.description === 'string' ? p.description.trim() : '',
          ...(typeof p.citation === 'string' && p.citation.trim() ? { citation: p.citation.trim() } : {}),
        }))
        .filter((p) => p.id && p.title && p.description)
    : [];
  const outOfScope = Array.isArray(raw.out_of_scope)
    ? raw.out_of_scope.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim())
    : [];
  const discoveredGraders = Array.isArray(raw.discovered_graders)
    ? raw.discovered_graders
        .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        .map((v) => v.trim())
    : undefined;

  let execution: StudyPurposeBrief['execution'];
  if (raw.execution !== undefined) {
    try {
      execution = parseStudioExecution(raw.execution);
    } catch (error) {
      throw new StudyRefused(`Invalid purpose_brief.execution. ${errorMessage(error)}`, 400);
    }
  }

  let byoExecutionBrief: StudyByoExecutionBrief | undefined;
  if (raw.byo_execution_brief !== undefined && raw.byo_execution_brief !== null) {
    if (!isPlainObject(raw.byo_execution_brief)) {
      throw new StudyRefused('purpose_brief.byo_execution_brief must be an object.', 400);
    }
    const inv =
      typeof raw.byo_execution_brief.invocation_summary === 'string'
        ? raw.byo_execution_brief.invocation_summary.trim()
        : '';
    if (!inv) {
      throw new StudyRefused('purpose_brief.byo_execution_brief.invocation_summary is required.', 400);
    }
    if (raw.byo_execution_brief.gateway_auth_mode !== 'sandbox_token_command') {
      throw new StudyRefused(
        "purpose_brief.byo_execution_brief.gateway_auth_mode must be 'sandbox_token_command' (never static tokens).",
        400
      );
    }
    if (raw.byo_execution_brief.trajectory_source !== '/logs/agent/events.jsonl') {
      throw new StudyRefused(
        "purpose_brief.byo_execution_brief.trajectory_source must be '/logs/agent/events.jsonl'.",
        400
      );
    }
    if (raw.byo_execution_brief.usage_source !== '/logs/agent/usage.json') {
      throw new StudyRefused("purpose_brief.byo_execution_brief.usage_source must be '/logs/agent/usage.json'.", 400);
    }
    const volRoot =
      typeof raw.byo_execution_brief.governed_config_volume_root === 'string'
        ? raw.byo_execution_brief.governed_config_volume_root.trim()
        : '';
    const volErr = validateByoGovernedOverlayPath(
      volRoot,
      'purpose_brief.byo_execution_brief.governed_config_volume_root'
    );
    if (volErr) throw new StudyRefused(volErr, 400);
    byoExecutionBrief = {
      invocation_summary: inv,
      gateway_auth_mode: 'sandbox_token_command',
      trajectory_source: '/logs/agent/events.jsonl',
      usage_source: '/logs/agent/usage.json',
      governed_config_volume_root: volRoot,
    };
  }

  return {
    summary,
    citations,
    pillars,
    out_of_scope: outOfScope,
    ...(execution ? { execution } : {}),
    ...(discoveredGraders ? { discovered_graders: discoveredGraders } : {}),
    ...(byoExecutionBrief ? { byo_execution_brief: byoExecutionBrief } : {}),
  };
}

export function assertStudyAttemptText(attempts: number, brief: StudyPurposeBrief | null): void {
  const intake = brief?.citations?.filter((c) => c.source === 'Study intake').map((c) => c.ref) ?? [];
  for (const text of [brief?.summary, ...intake]) {
    if (!text) continue;
    const error = studyAttemptTextError(attempts, text);
    if (error) throw new StudyRefused(error, 400);
  }
}

function assertOutcomeCases(card: StudyValueCard | null, matrix: StudyClaimsMatrix | null) {
  if (card?.business_outcome && !primaryCasesMatch(card.business_outcome, matrix)) {
    throw new StudyRefused(
      'Use distinct primary business cases with required checks. Keep controls and alternate phrasings outside the measure.',
      400
    );
  }
}

function assertStudyPlan(card: StudyValueCard, plan: StudyArmsPlan | null, brief: StudyPurposeBrief | null): void {
  if (plan) {
    const modeError = studyModeError(card, plan);
    if (modeError) throw new StudyRefused(modeError, 400);
    const harness = plan.job_key === 'cap_harbor_codex' ? 'codex' : 'claude-code';
    if (brief?.execution && brief.execution.harness !== harness)
      throw new StudyRefused('Match the requested execution harness to the agent in the study plan.', 400);
  }
  const attempts = card.planned_attempts ?? plan?.attempts;
  if (attempts != null && attempts > MAX_EVAL_ATTEMPTS)
    throw new StudyRefused(`Choose at most ${MAX_EVAL_ATTEMPTS} attempts per case for this runner.`, 400);
  if (attempts != null) assertStudyAttemptText(attempts, brief);
}

// The browser can edit any preview. Validate every section again before the
// single draft append. A target path is a proposed destination, never evidence.
function initialWorkflowDesign(raw: unknown, subject: StudySubjectInput, studyId: string, target: string): StudyDesign {
  if (
    !isPlainObject(raw) ||
    subject.subject_kind !== 'workflow' ||
    subject.byo_runtime ||
    !subject.redaction_checked ||
    !subject.subject_ref
  )
    throw new StudyRefused('Review the workflow and its examples before saving the design.', 400);
  const brief = validatePurposeBrief(raw.purpose_brief);
  const card = validateStudyCardInput(raw.value_card);
  if (!card.ok) throw new StudyRefused(card.errors.join(' '), 400);
  const metrics = validateMetricTemplates(raw.metrics);
  if (!metrics.ok) throw new StudyRefused(metrics.errors.join(' '), 400);
  if (!metrics.value.some((m) => m.kind === 'gating') || metrics.value.some((m) => m.source !== 'tests'))
    throw new StudyRefused('Include a required test. Configure external checks in Manual setup.', 400);
  const claimIds = new Set(card.value.claims.map((c) => c.claim_id));
  const matrix = validateClaimsMatrix(raw.claims_matrix, claimIds, metrics.value);
  assertOutcomeCases(card.value, matrix);
  if (
    protectedQuestions(matrix) &&
    (brief.execution?.kind !== 'data' ||
      brief.execution.verification !== 'live_workspace' ||
      !card.value.business_outcome ||
      card.value.business_outcome.primary_cases.length !== matrix.rows.length ||
      ![1, 2].includes(card.value.planned_attempts ?? 0))
  ) {
    throw new StudyRefused(
      'Review the complete selected questions on the same two data sources with one or two attempts.',
      400
    );
  }
  if (
    matrix.suite_name ||
    matrix.rows.some(
      (r) => r.proof_status || !claimIds.has(r.claim_id) || r.claims_covered.some((c) => !claimIds.has(c))
    )
  )
    throw new StudyRefused('A new task list must use the proposed criteria without an existing suite or proof.', 400);
  const environment = validateEnvironmentSpec(raw.environment);
  const plan = raw.arms_plan === null ? null : validateArmsPlan(raw.arms_plan);
  if (
    brief.byo_execution_brief ||
    environment.mode !== 'default_ubuntu' ||
    environment.byo_runtime_pin ||
    !!plan !== isBaselineCard(card.value) ||
    (plan && !plan.baseline_only)
  )
    throw new StudyRefused('Check the measurement type. Configure custom environments and candidates separately.', 400);
  assertStudyPlan(card.value, plan, brief);
  const issue = lookupPlanError(brief, matrix.rows, !plan);
  if (issue) throw new StudyRefused(issue);
  return {
    purpose_brief: brief,
    value_card: card.value,
    metrics: metrics.value,
    claims_matrix: { ...matrix, suite_name: `envs/${target}/suites/${studyId}.yaml` },
    environment,
    arms_plan: plan,
  };
}

export function validateClaimsMatrix(
  raw: unknown,
  requiredClaimIds?: ReadonlySet<string>,
  catalog?: readonly MetricTemplateSpec[],
  mode: 'draft' | 'new_proposal' | 'seal' = 'draft'
): StudyClaimsMatrix {
  if (!isPlainObject(raw) || !Array.isArray(raw.rows) || raw.rows.length === 0) {
    throw new StudyRefused('claims_matrix.rows must include at least one task row.', 400);
  }
  const rows: StudyClaimsMatrix['rows'] = [];
  const coveredClaims = new Set<string>();
  const seenSlugs = new Set<string>();

  for (let i = 0; i < raw.rows.length; i += 1) {
    const item: unknown = raw.rows[i];
    if (!isPlainObject(item)) {
      throw new StudyRefused(`claims_matrix.rows[${i}] must be an object.`, 400);
    }
    const claimId = typeof item.claim_id === 'string' ? item.claim_id.trim() : '';
    const taskSlug = typeof item.task_slug === 'string' ? item.task_slug.trim() : '';
    const origin = typeof item.origin === 'string' ? item.origin.trim() : '';
    const workType = typeof item.work_type === 'string' ? item.work_type.trim() : '';
    const promptGoal = typeof item.prompt_goal === 'string' ? item.prompt_goal.trim() : '';
    const claimsCovered = Array.isArray(item.claims_covered)
      ? item.claims_covered
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v) => v.trim())
      : [];
    const reportOnly = Array.isArray(item.report_only_metrics)
      ? item.report_only_metrics
          .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          .map((v) => v.trim())
      : [];
    // Make the legacy default explicit in a new proposal, before review.
    // Never retrofit links onto a saved case or infer them from prose.
    const required =
      mode === 'new_proposal' && item.required_metrics === undefined && catalog?.length
        ? catalog.filter((m) => m.kind === 'gating').map((m) => m.name)
        : item.required_metrics;
    if (required !== undefined && !validRequiredMetrics(required, reportOnly, catalog)) {
      throw new StudyRefused(
        `claims_matrix.rows[${i}].required_metrics must list distinct gating names. Include at least one and check for missing or misclassified metrics.`,
        400
      );
    }
    const lookup = lookupSpec.optional().safeParse(item.lookup);
    if (item.protected_answer !== undefined && !validProtectedAnswer(item.protected_answer))
      throw new StudyRefused('Invalid public question ID, answer type, precision or source version.', 400);
    const question = item.protected_answer ? questionDigest(promptGoal, item.protected_answer) : undefined;
    if (item.question_digest !== question)
      throw new StudyRefused(
        'The original question or scoring contract changed. Reopen the source and review a new selection.',
        400
      );
    if (item.lookup !== undefined && origin !== 'uploaded') {
      throw new StudyRefused(
        'Lookup cases need the saved-plan generator. Use examples as context and create the lookup cases from a reviewed brief without attaching sessions.'
      );
    }
    if (!lookup.success || (lookup.data && !required?.includes(lookup.data.metric))) {
      throw new StudyRefused(
        `claims_matrix.rows[${i}] needs a required lookup metric, reference source, rule and distinct plausible alternative.`
      );
    }
    const reviewed = typeof item.gating_reward_rule === 'string' ? item.gating_reward_rule.trim() : '';
    // Saving a draft can refresh a linked rule. Sealing cannot replace what
    // the reviewer saw with a different threshold, operator or set of gates.
    if (
      mode === 'seal' &&
      catalog &&
      !matchesRequiredRule(
        {
          required_metrics: required,
          gating_reward_rule: reviewed,
          origin: origin as StudyClaimsMatrix['rows'][number]['origin'],
        },
        catalog
      )
    )
      throw new StudyRefused(
        'The pass rule differs from the required checks. Review and save the scoring rules in Step 5 before locking.',
        409
      );
    const gatingRule = required !== undefined && catalog ? requiredMetricRule(required, catalog) : reviewed;

    if (!claimId) throw new StudyRefused(`claims_matrix.rows[${i}].claim_id is required.`, 400);
    if (!taskSlug || !STUDY_TASK_SLUG_RE.test(taskSlug)) {
      throw new StudyRefused(`claims_matrix.rows[${i}].task_slug must match ${STUDY_TASK_SLUG_RE.source}.`, 400);
    }
    if (seenSlugs.has(taskSlug)) {
      throw new StudyRefused(`Duplicate task_slug '${taskSlug}' in claims_matrix.`, 400);
    }
    seenSlugs.add(taskSlug);
    if (!VALID_ORIGIN_SET.has(origin)) {
      throw new StudyRefused(`claims_matrix.rows[${i}].origin must be from_session, from_pr, or uploaded.`, 400);
    }
    if (!workType) throw new StudyRefused(`claims_matrix.rows[${i}].work_type is required.`, 400);
    if (claimsCovered.length === 0) {
      throw new StudyRefused(`claims_matrix.rows[${i}].claims_covered must reference at least one claim.`, 400);
    }
    if (!promptGoal) throw new StudyRefused(`claims_matrix.rows[${i}].prompt_goal is required.`, 400);
    if (!gatingRule) throw new StudyRefused(`claims_matrix.rows[${i}].gating_reward_rule is required.`, 400);

    for (const cid of claimsCovered) coveredClaims.add(cid);
    rows.push({
      claim_id: claimId,
      task_slug: taskSlug,
      origin: origin as StudyClaimsMatrix['rows'][number]['origin'],
      work_type: workType,
      claims_covered: claimsCovered,
      prompt_goal: promptGoal,
      gating_reward_rule: gatingRule,
      ...(required !== undefined ? { required_metrics: [...required] } : {}),
      ...(lookup.data && { lookup: lookup.data }),
      ...(item.protected_answer && {
        protected_answer: item.protected_answer,
        question_digest: question,
      }),
      report_only_metrics: reportOnly,
      ...(isPlainObject(item.proof_status)
        ? {
            proof_status: {
              good: Boolean(item.proof_status.good),
              weak: Boolean(item.proof_status.weak),
              nop: Boolean(item.proof_status.nop),
              integrity: Boolean(item.proof_status.integrity),
              ...(typeof item.proof_status.proof_id === 'string' ? { proof_id: item.proof_status.proof_id } : {}),
            },
          }
        : {}),
    });
  }

  if (requiredClaimIds && requiredClaimIds.size > 0) {
    const uncovered = Array.from(requiredClaimIds).filter((cid) => !coveredClaims.has(cid));
    if (uncovered.length > 0) {
      throw new StudyRefused(
        `Claims-to-Tasks Matrix leaves locked claim(s) uncovered: ${uncovered.join(', ')}.`,
        400,
        'Map at least one task to every locked Value Card claim before sealing Step 7.'
      );
    }
  }

  const suiteName = typeof raw.suite_name === 'string' && raw.suite_name.trim() ? raw.suite_name.trim() : null;
  if (
    rows.some((r) => r.protected_answer) &&
    (!protectedQuestions({ rows }) ||
      catalog?.length !== 1 ||
      catalog[0].name !== 'answer_correct' ||
      catalog[0].kind !== 'gating' ||
      catalog[0].source !== 'tests')
  )
    throw new StudyRefused(
      'Every selected question needs the same independent answer check and a distinct original ID.',
      400
    );
  return { ...(suiteName ? { suite_name: suiteName } : {}), rows };
}

export function validateEnvironmentSpec(raw: unknown): StudyEnvironmentSpec {
  if (!isPlainObject(raw)) {
    throw new StudyRefused('environment must be a JSON object.', 400);
  }
  if (hasStudioArmPins(raw)) throw new StudyRefused('Set study pins on the candidate arm only.', 400);
  const mode = raw.mode === 'custom_image' ? 'custom_image' : raw.mode === 'default_ubuntu' ? 'default_ubuntu' : null;
  if (!mode) {
    throw new StudyRefused("environment.mode must be 'default_ubuntu' or 'custom_image'.", 400);
  }
  const allowedCli: string[] = [];
  if (raw.allowed_cli_executables !== undefined) {
    if (!Array.isArray(raw.allowed_cli_executables)) {
      throw new StudyRefused('environment.allowed_cli_executables must be an array of executable basenames.', 400);
    }
    for (const bin of raw.allowed_cli_executables) {
      if (typeof bin !== 'string' || !SAFE_CLI_NAME_RE.test(bin.trim())) {
        throw new StudyRefused(`Invalid environment.allowed_cli_executables entry ${JSON.stringify(bin)}.`, 400);
      }
      if (isBannedG3Executable(bin.trim())) {
        throw new StudyRefused(
          `environment.allowed_cli_executables cannot allow banned shell/exec-wrapper/interpreter alias ${JSON.stringify(bin)} (G3).`,
          400
        );
      }
      allowedCli.push(bin.trim());
    }
  }
  if (mode === 'custom_image') {
    const slug = typeof raw.image_slug === 'string' ? raw.image_slug.trim() : '';
    if (!slug || !STUDY_ID_RE.test(slug)) {
      throw new StudyRefused('custom_image environment requires a valid image_slug.', 400);
    }
  }
  const baseImage = typeof raw.base_image === 'string' ? raw.base_image.trim() : undefined;
  let byoRuntimePin: StudyEnvironmentSpec['byo_runtime_pin'];
  if (raw.byo_runtime_pin !== undefined && raw.byo_runtime_pin !== null) {
    const pinCheck = validateByoRuntimePin(raw.byo_runtime_pin, mode, baseImage ?? null);
    if (!pinCheck.ok) {
      throw new StudyRefused(
        `Invalid Step 6 BYO runtime pin: ${pinCheck.errors.join(' ')}`,
        400,
        'Pin exact SDK versions with 64-hex SHA-256 digests in custom_image wheels or hash-pinned requirements.lock.'
      );
    }
    byoRuntimePin = pinCheck.value;
  }
  return {
    mode,
    ...(baseImage ? { base_image: baseImage } : {}),
    ...(typeof raw.image_slug === 'string' ? { image_slug: raw.image_slug.trim() } : {}),
    ...(typeof raw.change_id === 'string' ? { change_id: raw.change_id.trim() } : {}),
    ...(typeof raw.artifact_registry_uri === 'string'
      ? { artifact_registry_uri: raw.artifact_registry_uri.trim() }
      : {}),
    allowed_cli_executables: allowedCli,
    ...(byoRuntimePin !== undefined ? { byo_runtime_pin: byoRuntimePin } : {}),
  };
}

function preserveReusedWork(
  previous: StudySpecRevision,
  matrix: StudyClaimsMatrix | null,
  metrics: StudySpecRevision['metrics'],
  card: StudySpecRevision['value_card'],
  target: string
) {
  const source = reusedSuite(previous);
  if (!source) return;
  const fresh = `envs/${target}/suites/${previous.study_id}.yaml`;
  const original = previous.claims_matrix?.suite_name === source && matrix?.suite_name === source;
  if (
    !matrix ||
    (original
      ? changesReusedWork(previous, { claims_matrix: matrix, metrics, value_card: card })
      : matrix.suite_name !== fresh || fresh === source)
  ) {
    throw new StudyRefused(
      'This edit changes the copied benchmark. Save the revised work as a new suite and verify it separately.',
      409,
      'Use the new study ID for the new suite. The original benchmark remains unchanged.'
    );
  }
  // A newly detached draft cannot inherit the original proof checkboxes.
  // Leave unchanged, unstamped legacy work byte-for-byte intact.
  if (!original && previous.claims_matrix?.suite_name === source)
    for (const row of matrix.rows) delete row.proof_status;
  if (!original || previous.claims_matrix?.reused_suite) matrix.reused_suite = source;
}

export function validateArmsPlan(raw: unknown, catalog?: string): StudyArmsPlan {
  if (!isPlainObject(raw)) {
    throw new StudyRefused('arms_plan must be a JSON object.', 400);
  }
  if ('allow_apt_venv' in raw || 'command_allow_apt_venv' in raw) {
    throw new StudyRefused('allow_apt_venv / command_allow_apt_venv is refused on gated study arms plans.', 400);
  }
  const jobKey = typeof raw.job_key === 'string' ? raw.job_key.trim() : '';
  if (!ALLOWED_JOB_KEY_SET.has(jobKey)) {
    throw new StudyRefused("arms_plan.job_key must be 'cap_harbor_regression' or 'cap_harbor_codex'.", 400);
  }
  const baseAgent: 'claude-code' | 'codex' = jobKey === 'cap_harbor_codex' ? 'codex' : 'claude-code';
  if (raw.shipped_components !== undefined && raw.shipped_components !== 'none')
    throw new StudyRefused("Set arms_plan.shipped_components to 'none' or omit it to use published components.", 400);
  const attempts = typeof raw.attempts === 'number' && Number.isInteger(raw.attempts) ? raw.attempts : 0;
  if (attempts < 1 || attempts > MAX_EVAL_ATTEMPTS) {
    throw new StudyRefused(`arms_plan.attempts must be an integer between 1 and ${MAX_EVAL_ATTEMPTS}.`, 400);
  }
  let nConcurrent: number | undefined;
  if (raw.n_concurrent !== undefined) {
    if (
      typeof raw.n_concurrent !== 'number' ||
      !Number.isInteger(raw.n_concurrent) ||
      raw.n_concurrent < 1 ||
      raw.n_concurrent > MAX_EVAL_CONCURRENT
    ) {
      throw new StudyRefused(`arms_plan.n_concurrent must be an integer between 1 and ${MAX_EVAL_CONCURRENT}.`, 400);
    }
    nConcurrent = raw.n_concurrent;
  }
  if (raw.baseline_only !== undefined && raw.baseline_only !== true)
    throw new StudyRefused('Use baseline_only=true for a first measurement or omit the field.', 400);
  if (raw.baseline_only && (!Array.isArray(raw.arms) || raw.arms.length !== 0 || raw.report_pair !== undefined))
    throw new StudyRefused('A baseline measurement requires an empty candidate list and no direct comparison.', 400);
  if (
    !Array.isArray(raw.arms) ||
    (!raw.baseline_only && raw.arms.length < 1) ||
    raw.arms.length > MAX_EVAL_CANDIDATE_ARMS
  ) {
    throw new StudyRefused(`arms_plan.arms must include 1..${MAX_EVAL_CANDIDATE_ARMS} candidate arms.`, 400);
  }
  const seen = new Set<string>();
  const pinError = studioArmPinError({ ...raw, arms: raw.arms }, catalog);
  if (pinError) throw new StudyRefused(pinError, 400);
  const arms: StudyArmsPlan['arms'] = [];
  const selectedServices = new Set<string>();
  for (let i = 0; i < raw.arms.length; i += 1) {
    const a: unknown = raw.arms[i];
    if (!isPlainObject(a)) throw new StudyRefused(`arms_plan.arms[${i}] must be an object.`, 400);
    if ('shipped_components' in a)
      throw new StudyRefused('Set shipped_components on the arms plan only. It applies to every arm.', 400);
    if ('allow_apt_venv' in a || 'command_allow_apt_venv' in a) {
      throw new StudyRefused(`arms_plan.arms[${i}] cannot set allow_apt_venv / command_allow_apt_venv.`, 400);
    }
    if (Object.keys(a).some((key) => key !== 'kind' && !ALLOWED_ARM_SPEC_KEYS.has(key)))
      throw new StudyRefused(`Unknown field in arms_plan.arms[${i}].`, 400);
    const name = typeof a.name === 'string' ? a.name.trim() : '';
    if (!name || !SAFE_ARM_NAME_RE.test(name) || name === 'current') {
      throw new StudyRefused(`arms_plan.arms[${i}].name is invalid or reserved ('current').`, 400);
    }
    if (seen.has(name)) throw new StudyRefused(`Duplicate arm name '${name}' in arms_plan.`, 400);
    seen.add(name);

    const rawAgent = typeof a.agent === 'string' && a.agent.trim() ? a.agent.trim() : undefined;
    if (rawAgent !== undefined && rawAgent !== baseAgent && rawAgent !== 'command') {
      throw new StudyRefused(
        `arms_plan.arms[${i}].agent (${JSON.stringify(rawAgent)}) must be '${baseAgent}' or 'command' for ${jobKey}.`,
        400
      );
    }
    if ((a.kind === 'command' && rawAgent === baseAgent) || (a.kind === 'harness' && rawAgent === 'command'))
      throw new StudyRefused(`arms_plan.arms[${i}] has conflicting agent and kind fields.`, 400);
    const effectiveAgent: 'claude-code' | 'codex' | 'command' =
      rawAgent === 'command' || a.kind === 'command' ? 'command' : baseAgent;

    const subagentsDir = typeof a.subagents_dir === 'string' ? a.subagents_dir.trim() : '';
    const instructionsFile = typeof a.instructions_file === 'string' ? a.instructions_file.trim() : '';
    const claudeDropinsDir = typeof a.claude_dropins_dir === 'string' ? a.claude_dropins_dir.trim() : '';
    const services =
      typeof a.mcp_servers === 'string'
        ? a.mcp_servers
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
    if (
      a.mcp_servers !== undefined &&
      (typeof a.mcp_servers !== 'string' ||
        (!!a.mcp_servers.trim() && !services.length) ||
        services.some((s) => !/^[A-Za-z0-9_]{1,255}(?:\.[A-Za-z0-9_]{1,255}){2}$/.test(s)))
    )
      throw new StudyRefused('Each MCP service needs a three-part Unity Catalog name.', 400);
    if (new Set(services.map((s) => s.toLowerCase())).size !== services.length)
      throw new StudyRefused('List each MCP service only once per setup.', 400);
    for (const service of services) selectedServices.add(service);
    if (selectedServices.size > 32)
      throw new StudyRefused('Choose up to 32 distinct MCP services for this study.', 400);
    const mcpServers = services.join(',');
    const cmdArgv = typeof a.command_argv_json === 'string' ? a.command_argv_json.trim() : '';
    const cmdReqs = typeof a.command_setup_requirements === 'string' ? a.command_setup_requirements.trim() : '';
    const cmdWheelhouse = typeof a.command_pip_find_links === 'string' ? a.command_pip_find_links.trim() : '';
    const cmdConfigDir = typeof a.command_config_dir === 'string' ? a.command_config_dir.trim() : '';
    const hasCmdEnv = a.command_env_allowlist !== undefined;

    if (effectiveAgent === 'command') {
      if (!cmdArgv) {
        throw new StudyRefused(`arms_plan.arms[${i}] (command arm '${name}') requires command_argv_json.`, 400);
      }
      const argvErrs = validateByoDriverArgvJson(cmdArgv, `arms_plan.arms[${i}].command_argv_json`);
      if (argvErrs.length > 0) throw new StudyRefused(argvErrs.join(' '), 400);
      if (subagentsDir || instructionsFile || mcpServers) {
        throw new StudyRefused(
          `arms_plan.arms[${i}] (command arm '${name}') refuses subagents_dir, instructions_file, and mcp_servers.`,
          400
        );
      }
      if (cmdReqs) {
        const err = validateByoGovernedOverlayPath(cmdReqs, `arms_plan.arms[${i}].command_setup_requirements`);
        if (err) throw new StudyRefused(err, 400);
      }
      if (cmdWheelhouse) {
        const err = validateByoGovernedOverlayPath(cmdWheelhouse, `arms_plan.arms[${i}].command_pip_find_links`);
        if (err) throw new StudyRefused(err, 400);
      }
      if (cmdConfigDir) {
        const err = validateByoGovernedOverlayPath(cmdConfigDir, `arms_plan.arms[${i}].command_config_dir`);
        if (err) throw new StudyRefused(err, 400);
      }
      if (claudeDropinsDir) {
        const err = validateByoGovernedOverlayPath(claudeDropinsDir, `arms_plan.arms[${i}].claude_dropins_dir`);
        if (err) throw new StudyRefused(err, 400);
      }
      if (hasCmdEnv) {
        const envErrs = validateByoEnvAllowlist(a.command_env_allowlist, `arms_plan.arms[${i}].command_env_allowlist`);
        if (envErrs.length > 0) throw new StudyRefused(envErrs.join(' '), 400);
      }
    } else {
      if (cmdArgv || cmdReqs || cmdWheelhouse || cmdConfigDir || hasCmdEnv) {
        throw new StudyRefused(`arms_plan.arms[${i}] (non-command arm '${name}') refuses command_* fields.`, 400);
      }
      if (baseAgent === 'codex' && (subagentsDir || instructionsFile || claudeDropinsDir)) {
        throw new StudyRefused(
          `arms_plan.arms[${i}] (codex arm '${name}') refuses Claude-only subagents_dir, instructions_file, and claude_dropins_dir.`,
          400
        );
      }
      if (subagentsDir) {
        const err = validateByoGovernedOverlayPath(subagentsDir, `arms_plan.arms[${i}].subagents_dir`);
        if (err) throw new StudyRefused(err, 400);
      }
      if (instructionsFile) {
        const err = validateByoGovernedOverlayPath(instructionsFile, `arms_plan.arms[${i}].instructions_file`);
        if (err) throw new StudyRefused(err, 400);
      }
      if (claudeDropinsDir) {
        const err = validateByoGovernedOverlayPath(claudeDropinsDir, `arms_plan.arms[${i}].claude_dropins_dir`);
        if (err) throw new StudyRefused(err, 400);
      }
    }

    const envAllowlist =
      effectiveAgent === 'command' && Array.isArray(a.command_env_allowlist)
        ? a.command_env_allowlist
            .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
            .map((x) => x.trim())
        : undefined;

    arms.push({
      name,
      ...(rawAgent ? { agent: rawAgent } : effectiveAgent === 'command' ? { agent: 'command' } : {}),
      ...(typeof a.model === 'string' && a.model.trim() ? { model: a.model.trim() } : {}),
      ...(typeof a.skills === 'string' && a.skills.trim() ? { skills: a.skills.trim() } : {}),
      ...(mcpServers ? { mcp_servers: mcpServers } : {}),
      ...(typeof a.runtime_image === 'string' ? { runtime_image: a.runtime_image } : {}),
      ...(typeof a.sdk_package === 'string' ? { sdk_package: a.sdk_package } : {}),
      ...(typeof a.mcp_tools === 'string' ? { mcp_tools: a.mcp_tools } : {}),
      ...(typeof a.reader_pair === 'string' ? { reader_pair: a.reader_pair } : {}),
      ...(typeof a.variant === 'string' && a.variant.trim() ? { variant: a.variant.trim() } : {}),
      ...(subagentsDir ? { subagents_dir: subagentsDir } : {}),
      ...(instructionsFile ? { instructions_file: instructionsFile } : {}),
      ...(claudeDropinsDir ? { claude_dropins_dir: claudeDropinsDir } : {}),
      ...(cmdArgv ? { command_argv_json: cmdArgv } : {}),
      ...(cmdReqs ? { command_setup_requirements: cmdReqs } : {}),
      ...(cmdWheelhouse ? { command_pip_find_links: cmdWheelhouse } : {}),
      ...(cmdConfigDir ? { command_config_dir: cmdConfigDir } : {}),
      ...(envAllowlist && envAllowlist.length > 0 ? { command_env_allowlist: envAllowlist } : {}),
      ...(a.kind === 'command' || a.kind === 'harness' ? { kind: a.kind } : {}),
    });
  }
  let reportPair: StudyArmsPlan['report_pair'];
  if (raw.report_pair !== undefined) {
    const pair = raw.report_pair;
    if (
      !isPlainObject(pair) ||
      typeof pair.reference !== 'string' ||
      typeof pair.candidate !== 'string' ||
      !seen.has(pair.reference) ||
      !seen.has(pair.candidate) ||
      pair.reference === pair.candidate
    ) {
      throw new StudyRefused('Select two different named candidates for the direct comparison.', 400);
    }
    reportPair = { reference: pair.reference, candidate: pair.candidate };
  }
  return {
    ...(raw.baseline_only ? { baseline_only: true as const } : {}),
    ...(reportPair ? { report_pair: reportPair } : {}),
    job_key: jobKey as StudyArmsPlan['job_key'],
    ...(typeof raw.ontology_domain === 'string' ? { ontology_domain: raw.ontology_domain } : {}),
    ...(raw.shipped_components === 'none' ? { shipped_components: 'none' as const } : {}),
    attempts,
    ...(nConcurrent !== undefined ? { n_concurrent: nConcurrent } : {}),
    ...(typeof raw.current_model === 'string' ? { current_model: raw.current_model.trim() } : {}),
    ...(raw.reasoning_effort === 'high' ? { reasoning_effort: raw.reasoning_effort } : {}),
    arms,
    ...(typeof raw.estimated_cost_usd === 'number' && Number.isFinite(raw.estimated_cost_usd)
      ? { estimated_cost_usd: raw.estimated_cost_usd }
      : {}),
    ...(typeof raw.mde_note === 'string' && raw.mde_note.trim() ? { mde_note: raw.mde_note.trim() } : {}),
  };
}

// ---------------------------------------------------------------------------
// P3-4 Governed `study_config` OBO staging for BYO agent config & driver files
// ---------------------------------------------------------------------------

export const BYO_STAGE_MAX_FILES = 32;
export const BYO_STAGE_MAX_FILE_BYTES = 64 * 1024;
export const BYO_STAGE_MAX_TOTAL_BYTES = 256 * 1024;

const BYO_SAFE_REL_SEG_RE = /^[A-Za-z0-9._-]+$/;
const BYO_BLOCKED_STAGE_FILENAME_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.databrickscfg|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|credentials(?:\.json)?|secrets?\.(?:ya?ml|json|toml)|.*\.pem|.*\.key|.*\.p12|.*\.pfx)$/i;

export interface PreparedByoStudyConfigStage {
  studyId: string;
  bundleSlug: string;
  combinedSlug: string;
  rootVolumePath: string;
  overlayFiles: SkillOverlayFilePreview[];
  resultPreview: StudyByoConfigStageResult;
}

/**
 * Validates and prepares customer BYO runtime files for governed staging in P3-3's flat 1-slug
 * `cap_evals.study_config` layout (`combinedSlug = <study_id>-<bundle_slug>` matching
 * `^[a-z0-9][a-z0-9_-]{0,63}$`, zero dots):
 * - `config/<subpath>`       -> `/Volumes/<catalog>/cap_evals/study_config/byo/<slug>/config/<subpath>`
 * - `requirements.lock`      -> `/Volumes/<catalog>/cap_evals/study_config/byo/<slug>/requirements.lock`
 * - `dropins/5[6-9]-*.json`  -> `/Volumes/<catalog>/cap_evals/study_config/byo/<slug>/dropins/<name>`
 *                               (refusing `56-trial-attribution.json`)
 * - `subagents/<name>.md`    -> `/Volumes/<catalog>/cap_evals/study_config/subagents/<slug>/<name>.md`
 * - `instructions/CLAUDE.md` -> `/Volumes/<catalog>/cap_evals/study_config/instructions/<slug>/CLAUDE.md`
 *
 * Security invariants:
 * - Full-file UTF-8 + G6 secret & denylist scan BEFORE signing or writing; refusals report 1-based line
 *   number and category label only — matched secret/denylist text is NEVER echoed.
 * - `requirements.lock` enforces exact `pkg==version --hash=sha256:<64-hex>` (mirroring `command_agent.py`).
 */
export function validateAndPrepareByoStudyConfigStage(input: {
  catalog: string;
  studyId: string;
  bundleSlug: string;
  files: StudyByoStagedFileInput[];
  denylistTerms?: readonly string[];
}): PreparedByoStudyConfigStage {
  if (!PLAIN_CATALOG_RE.test(input.catalog)) {
    throw new StudyRefused(`Invalid catalog name: ${input.catalog || '(empty)'}`, 400);
  }
  const studyId = validateStudyId(input.studyId);
  const bundleSlug = typeof input.bundleSlug === 'string' ? input.bundleSlug.trim() : '';
  if (!BYO_BUNDLE_SLUG_RE.test(bundleSlug)) {
    throw new StudyRefused(
      `Invalid bundle_slug ${JSON.stringify(input.bundleSlug)}; must match ${BYO_BUNDLE_SLUG_RE.source}.`,
      400
    );
  }
  const combinedSlug = `${studyId}-${bundleSlug}`;
  if (!BYO_COMBINED_SLUG_RE.test(combinedSlug)) {
    throw new StudyRefused(
      `Combined study_config slug ${JSON.stringify(combinedSlug)} (${combinedSlug.length} chars) must match ${BYO_COMBINED_SLUG_RE.source} (max 64 chars, lowercase [a-z0-9_-], no dots).`,
      400,
      'Use a shorter study_id or bundle_slug so <study_id>-<bundle_slug> fits within 64 characters.'
    );
  }
  if (!Array.isArray(input.files) || input.files.length === 0 || input.files.length > BYO_STAGE_MAX_FILES) {
    throw new StudyRefused(`files must include 1..${BYO_STAGE_MAX_FILES} governed UTF-8 files.`, 400);
  }

  const denylist = input.denylistTerms ?? [];
  const studyConfigRoot = `/Volumes/${input.catalog}/cap_evals/study_config`;
  const rootVolumePath = `${studyConfigRoot}/byo/${combinedSlug}`;
  const seenRelPaths = new Set<string>();
  const overlayFiles: SkillOverlayFilePreview[] = [];
  const previewFiles: StudyByoConfigStageResult['files'] = [];
  let totalBytes = 0;

  let hasConfigDir = false;
  let hasRequirements = false;
  let hasDropinsDir = false;
  let hasSubagentsDir = false;
  let hasInstructionsFile = false;

  for (let i = 0; i < input.files.length; i += 1) {
    const rawFile = input.files[i];
    if (!rawFile || typeof rawFile.relPath !== 'string' || typeof rawFile.content !== 'string') {
      throw new StudyRefused(`files[${i}] must include string relPath and string content.`, 400);
    }
    const relPath = rawFile.relPath.trim();
    if (
      !relPath ||
      relPath.startsWith('/') ||
      relPath.endsWith('/') ||
      relPath.includes('\\') ||
      relPath.includes('\0')
    ) {
      throw new StudyRefused(
        `files[${i}].relPath (${JSON.stringify(rawFile.relPath)}) must be a clean relative POSIX path.`,
        400
      );
    }
    const segs = relPath.split('/');
    for (const seg of segs) {
      if (!seg || seg === '.' || seg === '..' || !BYO_SAFE_REL_SEG_RE.test(seg)) {
        throw new StudyRefused(
          `files[${i}].relPath (${JSON.stringify(relPath)}) contains forbidden path segment.`,
          400
        );
      }
    }
    if (BYO_BLOCKED_STAGE_FILENAME_RE.test(relPath)) {
      throw new StudyRefused(`Refused secret-bearing filename ${JSON.stringify(relPath)}.`, 400);
    }
    if (seenRelPaths.has(relPath)) {
      throw new StudyRefused(`Duplicate staged file path ${JSON.stringify(relPath)}.`, 400);
    }
    seenRelPaths.add(relPath);

    // Closed governed destination mapping (strictly aligned with P3-3 broker.ts flat 1-slug layout)
    let volumePath = '';
    if (relPath === 'requirements.lock') {
      hasRequirements = true;
      volumePath = `${rootVolumePath}/requirements.lock`;
    } else if (relPath === 'instructions/CLAUDE.md') {
      hasInstructionsFile = true;
      volumePath = `${studyConfigRoot}/instructions/${combinedSlug}/CLAUDE.md`;
    } else if (segs[0] === 'config' && segs.length >= 2) {
      hasConfigDir = true;
      volumePath = `${rootVolumePath}/${relPath}`;
    } else if (segs[0] === 'dropins' && segs.length === 2) {
      const dropName = segs[1];
      if (BYO_RESERVED_CLAUDE_DROPIN_NAMES.has(dropName)) {
        throw new StudyRefused(
          `File ${JSON.stringify(relPath)} is reserved (${dropName} is managed by Harbor trial attribution).`,
          400
        );
      }
      if (!BYO_CLAUDE_DROPIN_NAME_RE.test(dropName)) {
        throw new StudyRefused(
          `File ${JSON.stringify(relPath)} must match dropins/5[6-9]-*.json (excluding 56-trial-attribution.json).`,
          400
        );
      }
      hasDropinsDir = true;
      volumePath = `${rootVolumePath}/dropins/${dropName}`;
    } else if (segs[0] === 'subagents' && segs.length === 2) {
      const subName = segs[1];
      if (!BYO_SUBAGENT_FILENAME_RE.test(subName)) {
        throw new StudyRefused(`File ${JSON.stringify(relPath)} must match subagents/[a-z0-9][a-z0-9_-]*.md.`, 400);
      }
      hasSubagentsDir = true;
      volumePath = `${studyConfigRoot}/subagents/${combinedSlug}/${subName}`;
    } else {
      throw new StudyRefused(
        `File ${JSON.stringify(relPath)} is outside governed study_config prefixes (allowed: config/*, requirements.lock, dropins/5[6-9]-*.json, subagents/*.md, instructions/CLAUDE.md).`,
        400
      );
    }

    const buf = Buffer.from(rawFile.content, 'utf8');
    if (buf.byteLength === 0) {
      throw new StudyRefused(`File ${JSON.stringify(relPath)} cannot be empty.`, 400);
    }
    if (buf.includes(0)) {
      throw new StudyRefused(`File ${JSON.stringify(relPath)} appears to be binary (NUL byte refused).`, 400);
    }
    if (buf.byteLength > BYO_STAGE_MAX_FILE_BYTES) {
      throw new StudyRefused(`File ${JSON.stringify(relPath)} exceeds ${BYO_STAGE_MAX_FILE_BYTES} byte limit.`, 400);
    }
    totalBytes += buf.byteLength;
    if (totalBytes > BYO_STAGE_MAX_TOTAL_BYTES) {
      throw new StudyRefused(`Total staged BYO bundle exceeds ${BYO_STAGE_MAX_TOTAL_BYTES} byte limit.`, 400);
    }

    // Condition 3: full-file secret & denylist scan BEFORE signing or writing; report 1-based line number, NEVER echo match.
    const sensitiveHits = scanFileContentLineByLineForSensitiveTerms(rawFile.content, denylist);
    if (sensitiveHits.length > 0) {
      const first = sensitiveHits[0];
      throw new StudyRefused(
        `Blocked by G6 secret/denylist scan in ${JSON.stringify(relPath)} at line ${first.line}: ${first.label} detected (matched value masked).`,
        400,
        'Remove secrets, tokens, corporate emails, internal hosts, or denylisted terms and retry.'
      );
    }

    if (relPath === 'requirements.lock') {
      const lockErrs = validateByoRequirementsLock(rawFile.content, 'requirements.lock');
      if (lockErrs.length > 0) {
        throw new StudyRefused(`Invalid requirements.lock: ${lockErrs.join(' ')}`, 400);
      }
    } else if (segs[0] === 'dropins') {
      let parsedDropin: unknown;
      try {
        parsedDropin = JSON.parse(rawFile.content) as unknown;
      } catch {
        throw new StudyRefused(`Drop-in file ${JSON.stringify(relPath)} must be valid JSON.`, 400);
      }
      if (!isPlainObject(parsedDropin)) {
        throw new StudyRefused(`Drop-in file ${JSON.stringify(relPath)} must be a JSON object.`, 400);
      }
    }

    const sha256 = createHash('sha256').update(buf).digest('hex');
    overlayFiles.push({
      path: relPath,
      bytes: buf.byteLength,
      sha256,
      content: rawFile.content,
    });
    previewFiles.push({
      relPath,
      volumePath,
      bytes: buf.byteLength,
      sha256,
    });
  }

  // Deterministic sorted order so SHA-256 preview and HMAC token are canonical.
  overlayFiles.sort((a, b) => a.path.localeCompare(b.path));
  previewFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));

  return {
    studyId,
    bundleSlug,
    combinedSlug,
    rootVolumePath,
    overlayFiles,
    resultPreview: {
      study_id: studyId,
      bundle_slug: bundleSlug,
      combined_slug: combinedSlug,
      root_volume_path: rootVolumePath,
      command_config_dir: hasConfigDir ? `${rootVolumePath}/config` : null,
      command_setup_requirements: hasRequirements ? `${rootVolumePath}/requirements.lock` : null,
      claude_dropins_dir: hasDropinsDir ? `${rootVolumePath}/dropins` : null,
      subagents_dir: hasSubagentsDir ? `${studyConfigRoot}/subagents/${combinedSlug}` : null,
      instructions_file: hasInstructionsFile ? `${studyConfigRoot}/instructions/${combinedSlug}/CLAUDE.md` : null,
      files: previewFiles,
    },
  };
}

/**
 * Writes validated BYO runtime config/driver files strictly OBO as the human approver into
 * `/Volumes/<catalog>/cap_evals/study_config/byo/<study_id>/<bundle_slug>/...`.
 * NEVER falls back to service principal credentials; permission errors return HTTP 403 cleanly.
 */
export async function executeStageByoStudyConfigObo(opts: {
  workspaceUrl: string;
  catalog: string;
  prepared: PreparedByoStudyConfigStage;
  authenticate: (headers: Headers) => Promise<void> | void;
  putVolumeFile?: typeof putVolumeFileAsUser;
}): Promise<StudyByoConfigStageResult> {
  const putImpl = opts.putVolumeFile ?? putVolumeFileAsUser;
  const contentByRel = new Map(opts.prepared.overlayFiles.map((f) => [f.path, f]));
  for (const fileMeta of opts.prepared.resultPreview.files) {
    const fileEntry = contentByRel.get(fileMeta.relPath);
    if (!fileEntry) {
      throw new StudyRefused(`Missing prepared file payload for ${fileMeta.relPath}.`, 400);
    }
    const buf = Buffer.from(fileEntry.content, 'utf8');
    const actualSha = createHash('sha256').update(buf).digest('hex');
    if (actualSha !== fileMeta.sha256) {
      throw new StudyRefused(`SHA-256 mismatch for ${fileMeta.relPath} before OBO staging.`, 400);
    }
    try {
      await putImpl({
        workspaceUrl: opts.workspaceUrl,
        volumePath: fileMeta.volumePath,
        catalog: opts.catalog,
        body: buf,
        authenticate: opts.authenticate,
        overwrite: true,
        principalKind: 'user',
      });
    } catch (e) {
      if (classifyDatabricksError(e) === 'permission_denied' || /\b403\b|PERMISSION_DENIED/i.test(errorMessage(e))) {
        throw new StudyRefused(
          `OBO write to ${fileMeta.volumePath} was denied (only cap-approvers hold WRITE_VOLUME on cap_evals.study_config; no SP fallback).`,
          403,
          'Ensure you are a direct member of cap-approvers-<workspace_id>-<env> with WRITE_VOLUME on cap_evals.study_config.'
        );
      }
      throw e;
    }
  }
  return opts.prepared.resultPreview;
}

function assertCleanG2AndG6(payload: unknown, denylistTerms: readonly string[]): void {
  const serialized = canonicalJsonStringify(payload);
  const g2 = findProductivityClaimViolations(serialized);
  if (g2.length > 0) {
    throw new StudyRefused(
      `Blocked by G2 non-productivity guardrail: ${g2[0].reason}`,
      400,
      'Remove assumed hours-saved, velocity multiplier, or dollar ROI wording and measure task outcomes directly.'
    );
  }
  const g6 = scanTextForSensitiveTerms(serialized, denylistTerms);
  if (g6.length > 0) {
    const categories = Array.from(new Set(g6.map((f) => f.label))).join(', ');
    throw new StudyRefused(
      `Blocked by G6 sensitive-term / PII guardrail (${categories}).`,
      400,
      'Remove customer names, corporate emails, internal hosts, or credentials before saving.'
    );
  }
}

function parseJsonOrNull<T>(raw: unknown): T | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function strOrNull(v: string | number | null | undefined): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s : null;
}

function numOrZero(v: string | number | null | undefined): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

function numOrNull(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

export function rowToStudyRevision(row: readonly (string | null | undefined)[]): StudySpecRevision {
  const rawStatus = strOrNull(row[2]) ?? 'draft';
  const status: StudyStatus = VALID_STATUS_SET.has(rawStatus) ? (rawStatus as StudyStatus) : 'draft';
  const subject = parseJsonOrNull<StudySubjectInput>(row[6]) ?? { example_ids: [] };
  return {
    study_id: row[0] ?? '',
    revision_num: numOrZero(row[1]),
    status,
    current_step: numOrZero(row[3]) || 1,
    owner_user: row[4] ?? '',
    assistant_session_id: strOrNull(row[5]),
    subject,
    purpose_brief: parseJsonOrNull<StudyPurposeBrief>(row[7]),
    value_card: parseJsonOrNull<StudyValueCard>(row[8]),
    value_card_digest: strOrNull(row[9]),
    card_locked_at: strOrNull(row[10]),
    card_locked_by: strOrNull(row[11]),
    metrics: parseJsonOrNull<MetricTemplateSpec[]>(row[12]),
    claims_matrix: parseJsonOrNull<StudyClaimsMatrix>(row[13]),
    environment: parseJsonOrNull<StudyEnvironmentSpec>(row[14]),
    arms_plan: parseJsonOrNull<StudyArmsPlan>(row[15]),
    study_lock_digest: strOrNull(row[16]),
    study_locked_at: strOrNull(row[17]),
    study_locked_by: strOrNull(row[18]),
    created_at: row[19] ?? '',
  };
}

function rowToCalibrationReceipt(row: readonly (string | null | undefined)[]): StudyCalibrationReceipt {
  const rawTrust = (strOrNull(row[13]) ?? 'fail').toLowerCase();
  const overall: 'pass' | 'warn' | 'fail' = rawTrust === 'pass' || rawTrust === 'warn' ? rawTrust : 'fail';
  return {
    calibration_id: row[0] ?? '',
    study_id: row[1] ?? '',
    value_card_digest: row[2] ?? '',
    study_lock_digest: row[3] ?? '',
    suite_digest: row[4] ?? '',
    known_answer_job_run_id: numOrNull(row[5]),
    known_answer_fp_upper_bound: numOrNull(row[6]),
    known_answer_reference_pass: numOrNull(row[7]),
    known_answer_nop_pass: numOrNull(row[8]),
    gate_cal_run_id: strOrNull(row[9]),
    aa_verdict: strOrNull(row[10]),
    known_bad_verdict: strOrNull(row[11]),
    known_good_verdict: strOrNull(row[12]),
    overall_trust_status: overall,
    recorded_at: row[14] ?? '',
    recorded_by: row[15] ?? '',
  };
}

/**
 * Default OBO reader for `/Volumes/<catalog>/cap_evals/study_config/scrub_denylist.txt`.
 * Uses the shared `raw: true` streaming reader with a strict 64 KiB cap (early abort).
 * Returns `[]` ONLY when the optional denylist file itself is missing inside an existing Volume;
 * missing Phase 0 Volume / Schema / Catalog fails closed with HTTP 503 and Phase 0 nextAction.
 */
export function createDefaultReadDenylistObo(asUser: AsUser, streamOpts?: ReadVolumeStreamOptions): ReadDenylistObo {
  return async (req: Request, volumePath: string): Promise<string[]> => {
    try {
      const bytes = await asUser(req, () => readVolumeStreamBounded(volumePath, MAX_STUDY_DENYLIST_BYTES, streamOpts));
      return parseDenylistText(Buffer.from(bytes).toString('utf8'));
    } catch (e) {
      if (e instanceof StudyRefused) throw e;
      const classified = e instanceof VolumeReadError ? e : classifyVolumeReadFailure(e, volumePath);
      if (classified.kind === 'missing_file') return [];
      throw new StudyRefused(classified.message, classified.status, classified.nextAction);
    }
  };
}

const EXPLICIT_COLS_SQL = STUDY_SPECS_EXPLICIT_COLUMNS.join(', ');

const INSERT_REVISION_SQL = `INSERT INTO IDENTIFIER(:table) (
  study_id,
  revision_num,
  status,
  current_step,
  owner_user,
  assistant_session_id,
  subject_json,
  purpose_brief_json,
  value_card_json,
  value_card_digest,
  card_locked_at,
  card_locked_by,
  metrics_json,
  claims_matrix_json,
  environment_json,
  arms_plan_json,
  study_lock_digest,
  study_locked_at,
  study_locked_by,
  created_at
) VALUES (
  :study_id,
  CAST(:revision_num AS INT),
  :status,
  CAST(:current_step AS INT),
  :owner_user,
  NULLIF(:assistant_session_id, ''),
  :subject_json,
  NULLIF(:purpose_brief_json, ''),
  NULLIF(:value_card_json, ''),
  NULLIF(:value_card_digest, ''),
  CAST(NULLIF(:card_locked_at, '') AS TIMESTAMP),
  NULLIF(:card_locked_by, ''),
  NULLIF(:metrics_json, ''),
  NULLIF(:claims_matrix_json, ''),
  NULLIF(:environment_json, ''),
  NULLIF(:arms_plan_json, ''),
  NULLIF(:study_lock_digest, ''),
  CAST(NULLIF(:study_locked_at, '') AS TIMESTAMP),
  NULLIF(:study_locked_by, ''),
  CAST(:created_at AS TIMESTAMP)
)`;

// Use the same locked identity, calibration and integrity checks for chat and the report.
export async function readVerifiedStudyResults(
  oboRunSql: SqlRunner,
  catalog: string,
  studyId: string,
  latest: StudySpecRevision
): Promise<StudyReadoutResponse> {
  const { value_card, value_card_digest, metrics, claims_matrix, environment, arms_plan, study_lock_digest } = latest;
  if (
    latest.study_id !== studyId ||
    !Number.isSafeInteger(latest.revision_num) ||
    latest.revision_num < 1 ||
    !['study_locked', 'calibrated', 'running', 'completed'].includes(latest.status) ||
    !value_card ||
    !value_card_digest ||
    !metrics ||
    !claims_matrix ||
    !environment ||
    !arms_plan ||
    computeValueCardDigest(value_card) !== value_card_digest ||
    computeStudyLockDigest({ value_card_digest, metrics, claims_matrix, environment, arms_plan }) !== study_lock_digest
  ) {
    return {
      state: 'unavailable',
      studyId,
      reason: READOUT_UNAVAILABLE.lock,
    } satisfies StudyReadoutResponse;
  }
  return await readStudyEvidence(oboRunSql, catalog, {
    studyId,
    revision: latest.revision_num,
    lockDigest: study_lock_digest,
    cardDigest: value_card_digest,
    ...(claims_matrix.measurement_mode === 'pilot' && { pilotSuite: claims_matrix.sealed_suite_digest ?? '' }),
    ...(protectedQuestions(claims_matrix) && { protectedGrading: true }),
    armsPlan: arms_plan,
    reportPair: arms_plan.report_pair,
    baselineOnly: arms_plan.baseline_only,
    metrics,
  });
}

// Both checks use the caller's OBO SQL runner and neither reads study data. Every write requires both checks.
// Keep identity failures first even when membership fails faster. Only a verified human
// who fails the membership check with 403 may fall back to the locked view.
export async function verifyStudyAccess(
  sql: SqlRunner,
  env: Pick<KitEnv, 'workspaceId' | 'target'>,
  policy: 'allow-locked-view' | 'require-approver'
) {
  const [identity, membership] = await Promise.allSettled([
    resolveCurrentUserObo(sql),
    verifyApproverObo(sql, env.workspaceId, env.target),
  ]);
  if (identity.status === 'rejected') throw identity.reason;
  if (membership.status === 'rejected') {
    const error: unknown = membership.reason;
    if (policy !== 'allow-locked-view' || !(error instanceof ActionRefused) || error.status !== 403) throw error;
  }
  return { user: identity.value, isApprover: membership.status === 'fulfilled' };
}

// Revisions must wait for earlier claims, and later claims must see a
// completed revision. Claims can validate in parallel with one another:
// their create-only journal already decides which competing claim wins.
const studyLocks = new Map<string, { write?: Promise<void>; claims: Set<Promise<void>> }>();
export async function withStudyWriteLock<T>(
  id: string,
  fn: () => Promise<T>,
  kind: 'revision' | 'claim' = 'revision'
): Promise<T> {
  const lock = studyLocks.get(id) ?? { write: undefined, claims: new Set<Promise<void>>() };
  studyLocks.set(id, lock);
  const previous = kind === 'revision' ? Promise.all([lock.write, ...lock.claims]) : lock.write;
  let release!: () => void;
  const tail = new Promise<void>((resolve) => {
    release = resolve;
  });
  if (kind === 'revision') lock.write = tail;
  else lock.claims.add(tail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (lock.write === tail) delete lock.write;
    lock.claims.delete(tail);
    if (!lock.write && !lock.claims.size) studyLocks.delete(id);
  }
}

export function registerStudyRoutes(
  app: Application,
  asUser: AsUser,
  env: KitEnv & { warehouse: string },
  deps: StudyRoutesDeps = {}
): void {
  const rawSqlRunner: SqlRunner =
    deps.oboRunSql ??
    ((statement, params = {}) => runSqlStatement(env.warehouse, statement, params, databricksRequest));
  const readDenylistObo: ReadDenylistObo = deps.readDenylistObo ?? createDefaultReadDenylistObo(asUser);
  const nowIso = deps.nowIso ?? (() => new Date().toISOString());

  const specsTable = `${env.catalog}.${STUDY_SPECS_TABLE}`;
  const lockedView = `${env.catalog}.${STUDY_SPECS_LOCKED_VIEW}`;
  const calibrationTable = `${env.catalog}.${STUDY_CALIBRATION_TABLE}`;
  const denylistVolumePath = `/Volumes/${env.catalog}/${STUDY_CONFIG_VOLUME_SUBPATH}`;

  const oboSqlFor =
    (req: Request): SqlRunner =>
    (statement, params = {}) =>
      asUser(req, () => rawSqlRunner(statement, params));

  const requireReadyCatalog = () => {
    if (!PLAIN_CATALOG_RE.test(env.catalog) || !env.warehouse) {
      throw new StudyRefused(
        'Study Studio is not configured (missing valid catalog or SQL warehouse).',
        503,
        'Verify DATABRICKS_WAREHOUSE_ID and CAP_CATALOG.'
      );
    }
  };

  async function fetchLatestRow(oboRunSql: SqlRunner, studyId: string, includeDrafts: boolean) {
    const sourceTable = includeDrafts ? specsTable : lockedView;
    const rows = await oboRunSql(
      `SELECT ${EXPLICIT_COLS_SQL}
       FROM IDENTIFIER(:table)
       WHERE study_id = :study_id
       ORDER BY revision_num DESC, created_at DESC LIMIT 2`,
      { table: sourceTable, study_id: studyId }
    );
    if (rows.length === 0) return null;
    if (rows.length > 1 && rows[0][1] === rows[1][1]) {
      throw new StudyRefused('Ambiguous latest study revision.', 409);
    }
    return rows[0];
  }

  async function fetchLatestRevision(oboRunSql: SqlRunner, studyId: string, includeDrafts: boolean) {
    const row = await fetchLatestRow(oboRunSql, studyId, includeDrafts);
    return row && rowToStudyRevision(row);
  }

  function installationReader(req: Request): Parameters<typeof verifyInstalledLookups>[0] {
    return {
      ...env,
      apiCall: (method, path, query, body) => asUser(req, () => databricksRequest(method, path, query, body)),
      readVolumeFileBytesObo: (path, limit) => asUser(req, () => readVolumeStreamBounded(path, limit)),
    };
  }
  function installedForRevision(req: Request, path: string | null | undefined) {
    const prefix = 'envs/' + env.target + '/suites/';
    const name = path?.slice(prefix.length, -5);
    if (!name || !STUDY_ID_RE.test(name) || path !== prefix + name + '.yaml') return null;
    return asUser(req, () =>
      (deps.installedSuites ?? listBenchmarkSuitesAndTasks)({
        studySuite: name,
        catalog: env.catalog,
        target: env.target,
        kitFolder: env.kitFolder,
        readInputBytes: readVolumeStreamBounded,
        apiCall: databricksRequest,
        runSql: rawSqlRunner,
      })
    );
  }

  // The operation API scopes both the directory and the caller's checkpoint
  // history to one revision. Even an arms-only append loses that recovery
  // path. Read the same journal, never a client progress flag.
  async function checkRevisionWork(req: Request, study: StudySpecRevision, next: StudySpecRevision) {
    if (study.status !== 'card_locked' || !study.claims_matrix?.rows.length) return;
    if (next.owner_user !== study.owner_user)
      throw new StudyRefused('Only the study owner can check outstanding work before saving this revision.', 403);
    const id = study.study_id;
    const revision = study.revision_num;
    const advice =
      'Check eval cases ' +
      id +
      '. Finish verification and run eval install ' +
      id +
      ' on revision ' +
      revision +
      ' before saving changes.';
    // The journal builds its schemas from task-staging constants at module
    // initialization. Resolve it after the studies / staging imports settle.
    const { digest: journalDigest, StudioJournal } = await import('./studio-journal');
    const owner = journalDigest([env.workspaceId, env.target, env.catalog, study.owner_user]);
    const root =
      '/Volumes/' +
      env.catalog +
      '/cap_evals/upload_inbox/_studio_operations/' +
      owner +
      '/' +
      journalDigest(id) +
      '/' +
      revision;
    const reader =
      deps.taskVolumeReader ??
      makeDefaultOboVolumeReader(env.workspaceUrl, env.catalog, undefined, { requireComplete: true });
    const journal = new StudioJournal(
      {
        listDir: (path) => asUser(req, () => reader.listDir(path)),
        getFile: (path, options) => asUser(req, () => reader.getFile(path, options)),
        create: () => Promise.reject(new Error('Read-only journal.')),
      },
      root,
      journalDigest({ owner, study }),
      study,
      () => Date.parse(nowIso())
    );
    try {
      await journal.load();
      const operations = journal.operations();
      if (operations.some((op) => op.status === 'running'))
        throw new StudyRefused(
          'Preparation or verification is active on revision ' + revision + '. Wait for it to finish before saving.',
          409,
          'Follow progress with eval watch ' + id + '.'
        );
      if (journal.pendingUploads().length)
        throw new StudyRefused(
          'Review the interrupted upload on revision ' + revision + ' before saving.',
          409,
          'Use eval recover ' + id + '. ' + advice
        );
      if (!operations.some((op) => op.tasks.length || op.command === 'prove' || op.status === 'reconcile')) return;

      // Submitted Job IDs remain in the journal even after installation.
      // Only a complete, proven installation can release that revision.
      const path = study.claims_matrix.suite_name;
      const blocked = () =>
        new StudyRefused(
          'Keep revision ' + revision + ' open. Install its saved cases before changing the study.',
          409,
          advice
        );
      const listing = await installedForRevision(req, path);
      if (
        !listing?.installInputsDigest ||
        !listing.installRelease ||
        installedStudyTasks(study, listing).state !== 'ready'
      )
        throw blocked();
      // A different proven package under the same slug does not release
      // the original journal. Bind the latest staging reference, the actual
      // proof ID and the checksum after the governed adoption stamp.
      const current = journal.previousTasks();
      if (!current.length) throw blocked();
      const members = listing.suites.find((s) => s.suitePath === path)?.tasks;
      for (const item of current) {
        const adopted = listing.customTasks.find(
          (task) => task.taskSlug === item.taskSlug && members?.includes(task.taskRelPath)
        );
        if (!adopted?.studioAdoptionDigest) throw blocked();
        const matches = (proofId: string) =>
          adopted.studioAdoptionDigest === journalDigest([proofId, item.taskChecksum, adopted.taskChecksum]);
        const proof = operations
          .filter((op) => op.command === 'prove')
          .flatMap((op) => op.tasks)
          .find((t) => sameStudioTask(item, t));
        if (proof) {
          if (!('proofId' in proof) || !matches(proof.proofId)) throw blocked();
          continue;
        }
        // A read-only poll can recover a dropped Job response without
        // changing the journal. Once installation consumes the upload, bind
        // the verified receipt directly to that exact attempted dispatch.
        // Never infer a pass or authorize another submission from the log.
        const operationId = journal.lostDispatch(item);
        const hash = createHash('sha256').update(id).digest('hex');
        if (
          !operationId ||
          journal.missingDispatches(operationId).length !== 1 ||
          ![studioTaskRepo(id, hash), legacyStudioTaskRepo(hash)].includes(adopted.taskRepo)
        )
          throw blocked();
        const dir = taskStagingDirectory(env.catalog, stagingUserHashOf(study.owner_user), item.stagingId);
        const ids = studioDispatchIds({ ...item, operationId }, dir, env.target, adopted.taskRepo);
        if (![...ids].some(matches)) throw blocked();
      }
      if (
        next.claims_matrix &&
        next.claims_matrix.suite_name === path &&
        (canonicalJsonStringify(next.claims_matrix.rows) !== canonicalJsonStringify(study.claims_matrix.rows) ||
          canonicalJsonStringify(next.metrics) !== canonicalJsonStringify(study.metrics))
      )
        throw new StudyRefused('Verify changes to installed cases and metrics separately in a new study.', 409);
      // A correction or a new claim can arrive during the installation lookup.
      await journal.load();
      if (journalDigest(journal.operations()) !== journalDigest(operations)) throw blocked();
      await assertCurrentInstallation(installationReader(req), {
        inputs: listing.installInputsDigest,
        release: listing.installRelease,
      });
    } catch (error) {
      if (error instanceof StudyRefused) throw error;
      throw new StudyRefused(
        'Could not verify saved activity on revision ' + revision + '. Reopen the study.',
        503,
        advice
      );
    }
  }

  async function appendRevision(oboRunSql: SqlRunner, rev: StudySpecRevision): Promise<StudySpecRevision> {
    if (
      rev.arms_plan?.arms.some(hasStudioArmPins) &&
      (rev.subject.byo_runtime || (rev.environment && !defaultStudioEnvironment(rev.environment)))
    )
      throw new StudyRefused(
        'Isolated candidates require the default Ubuntu task environment without a BYO runtime.',
        400
      );
    await oboRunSql(INSERT_REVISION_SQL, {
      table: specsTable,
      study_id: rev.study_id,
      revision_num: String(rev.revision_num),
      status: rev.status,
      current_step: String(rev.current_step),
      owner_user: rev.owner_user,
      assistant_session_id: rev.assistant_session_id ?? '',
      subject_json: canonicalJsonStringify(rev.subject),
      purpose_brief_json: rev.purpose_brief ? canonicalJsonStringify(rev.purpose_brief) : '',
      value_card_json: rev.value_card ? canonicalJsonStringify(rev.value_card) : '',
      value_card_digest: rev.value_card_digest ?? '',
      card_locked_at: rev.card_locked_at ?? '',
      card_locked_by: rev.card_locked_by ?? '',
      metrics_json: rev.metrics ? canonicalJsonStringify(rev.metrics) : '',
      claims_matrix_json: rev.claims_matrix ? canonicalJsonStringify(rev.claims_matrix) : '',
      environment_json: rev.environment ? canonicalJsonStringify(rev.environment) : '',
      arms_plan_json: rev.arms_plan ? canonicalJsonStringify(rev.arms_plan) : '',
      study_lock_digest: rev.study_lock_digest ?? '',
      study_locked_at: rev.study_locked_at ?? '',
      study_locked_by: rev.study_locked_by ?? '',
      created_at: rev.created_at,
    });
    return rev;
  }

  const send = async (res: Response, statusOnOk: number, fn: () => Promise<unknown>): Promise<void> => {
    try {
      const body = await fn();
      res.status(statusOnOk).json(body);
    } catch (e) {
      if (e instanceof StudyRefused || e instanceof ActionRefused) {
        res.status(e.status).json({ error: errorMessage(e), nextAction: e.nextAction });
        return;
      }
      if (classifyDatabricksError(e) === 'permission_denied') {
        res.status(403).json({
          error: errorMessage(e),
          nextAction: nextActionForPermission(e, { catalog: env.catalog, kitFolder: env.kitFolder }),
        });
        return;
      }
      res.status(502).json({
        error: errorMessage(e),
        nextAction: 'Verify Phase 0 Study Studio tables are deployed and retry.',
      });
    }
  };

  function checkReaderAuthority(review?: Awaited<ReturnType<typeof reviewReaders>>) {
    if (metastoreBlocked(review))
      throw new StudyRefused(
        readerDiagnosis.metastore,
        409,
        review?.protectedGrading
          ? 'Reuse the question design in a new study and request fresh registration with --prepare-readers.'
          : 'Keep reader setup on hold until isolation is verified.'
      );
  }

  const readerFiles = (req: Request) =>
    readerSource(
      env,
      (method, path, query, body) => asUser(req, () => databricksRequest(method, path, query, body)),
      (path, limit) => asUser(req, () => (deps.readReaderFile ?? readVolumeStreamBounded)(path, limit)),
      deps.readerModelEnabled,
      deps.registryApiCall
    );

  const putReaderDecision = (req: Request, volumePath: string, body: Buffer) =>
    asUser(req, async () => {
      const authenticate =
        deps.getAuthenticate?.() ?? ((headers: Headers) => getExecutionContext().client.config.authenticate(headers));
      await (deps.putVolumeFile ?? putVolumeFileAsUser)({
        workspaceUrl: env.workspaceUrl,
        catalog: env.catalog,
        volumePath,
        body,
        authenticate,
        overwrite: false,
        principalKind: 'user',
        orgId: env.workspaceId,
      });
    });

  // A terminal operator submits a decision for one already-started run. The
  // registration Job independently verifies its run and the Delta author.
  async function submitReaderRegistration(req: Request, studyId: string) {
    const sql = oboSqlFor(req);
    const { user } = await verifyStudyAccess(sql, env, 'require-approver');
    const owner = createHash('sha256').update(user, 'utf8').digest('hex');
    // The general identity helper trims its result. Bind the packet to the exact SQL identity.
    const admins = await sql("SELECT is_member('admins') WHERE sha2(current_user(), 256) = :owner", { owner });
    const admin: unknown = admins[0]?.[0];
    if (admins.length !== 1 || !(admin === true || (typeof admin === 'string' && admin.toLowerCase() === 'true')))
      throw new StudyRefused('Reader registration requires a signed-in workspace administrator.', 403);

    const { run, revision, profileDigest, profile, root } = await readerRegistrationRequest(env, studyId, req.body);
    const row = await fetchLatestRow(sql, studyId, true);
    if (!row || row[0] !== studyId || row[4] !== user)
      throw new StudyRefused('Only the study owner can submit a reader registration.', 403);
    const study = registrationStudy(row, revision, profile.suite, profile.model);
    if (
      profile.controlled_query &&
      study.arms_plan &&
      'reasoning_effort' in study.arms_plan &&
      study.arms_plan.reasoning_effort !== 'high'
    )
      throw new StudyRefused('Review the Codex High setup before registering controlled queries.', 409);
    // Match the registration Job before recording an operator decision. Only sealing sets the pilot mode.
    const matrix = study.claims_matrix;
    if (
      (profile.grading || matrix?.rows?.some((row) => row.protected_answer !== undefined)) &&
      (!profile.grading || matrix?.measurement_mode !== undefined || !protectedQuestions(matrix))
    )
      throw new StudyRefused('Match the protected questions and grading table before registering readers.', 409);
    const api = installationReader(req).apiCall;
    // Reuse the exact kit.yaml bytes authenticated by the model policy's INPUTS
    // manifest. A failed or incomplete policy read cannot supply identity pins.
    let kitYaml: Uint8Array | undefined;
    const files = readerSource(
      env,
      api,
      async (name, limit) => {
        const bytes = await asUser(req, () => (deps.readReaderFile ?? readVolumeStreamBounded)(name, limit));
        if (name.endsWith('/config/' + env.target + '/kit.yaml')) kitYaml = bytes;
        return bytes;
      },
      undefined,
      deps.registryApiCall
    );
    const review = await reviewReaders(env, study, files, Date.parse(nowIso()));
    checkReaderAuthority(review);
    const codex = study.purpose_brief?.execution?.harness === 'codex';
    if (review.broadMetastoreOwner && (codex ? !profile.controlled_query : !profile.restricted_sandbox))
      throw new StudyRefused(
        readerDiagnosis.metastore,
        409,
        codex
          ? 'Review a fresh request with --prepare-readers --controlled-query.'
          : 'Use --prepare-readers for a new restricted Sandbox registration.'
      );
    if (
      review.state !== 'missing' ||
      review.modelPolicy !== 'enabled' ||
      review.registration?.model !== profile.model ||
      !kitYaml
    )
      throw new StudyRefused('Check the live data comparison, reader status and installed model policy.', 409);

    const path = '/Volumes/' + env.catalog + '/cap_evals/study_config/reader-registration-' + run + '.json';
    const missing = await files.read(path, 65536).then(
      () => false,
      (e: unknown) => e instanceof VolumeReadError && e.kind === 'missing_file'
    );
    if (!missing) throw new StudyRefused('This run is already in use or could not be checked.', 409);
    const now = Date.parse(nowIso()) / 1000;
    if (
      !Number.isFinite(now) ||
      profile.expires_at <= now + (profile.minutes + REGISTRATION_MARGIN_MINUTES) * 60 ||
      profile.expires_at > now + 86400
    )
      throw new StudyRefused('Review the reader deadline and access duration in terminal Studio.', 400);

    const packet = Buffer.from(canonicalJsonStringify({ version: 1, run, revision, owner, profile }), 'utf8');
    const digest = createHash('sha256').update(packet).digest('hex');
    const readMarker = () => readRegistrationMarker(env, api, files.read, root, run, nowIso);
    let marker: Buffer;
    try {
      verifyRegistrationKit(env, kitYaml);
      marker = await readMarker();
    } catch {
      throw new StudyRefused('Could not verify an open registration window. Check the run in terminal Studio.', 409);
    }
    try {
      await sql(
        `INSERT INTO IDENTIFIER(:table)
         (action_id, clicked_at, clicked_by, action_name, target_resource, params_sha256, params_summary, confirm_token_id, status)
         SELECT :digest, current_timestamp(), current_user(), 'register_studio_readers', 'studio-reader-registration',
                :digest, 'one reader registration', :digest, 'approved'
         WHERE NOT EXISTS (SELECT 1 FROM IDENTIFIER(:table) WHERE action_name = 'register_studio_readers' AND action_id = :digest)`,
        { table: env.catalog + '.' + APP_ACTIONS_TABLE, digest }
      );
      if (!marker.equals(await readMarker())) throw new Error();
      await putReaderDecision(req, path, packet);
    } catch {
      throw new StudyRefused('Could not confirm the request was recorded. Check the run in terminal Studio.', 409);
    }
    return {
      state: 'recorded',
      studyId,
      revision,
      run,
      profileDigest,
      ...(profile.controlled_query && { restrictedSandbox: true, controlledQuery: true }),
    };
  }

  app.post('/api/cc/studies/:id/reader-registration', (req, res) =>
    send(res, 200, async () => {
      res.setHeader('Cache-Control', 'private, no-store');
      try {
        checkCsrfAndJson(req);
        requireReadyCatalog();
        const id = req.params.id;
        if (typeof id !== 'string' || !STUDY_ID_RE.test(id)) throw new StudyRefused('Invalid study ID.', 400);
        return await withStudyWriteLock(id, () => submitReaderRegistration(req, id));
      } catch (error) {
        if (error instanceof StudyRefused) throw error;
        const status =
          error instanceof ActionRefused
            ? error.status
            : classifyDatabricksError(error) === 'permission_denied'
              ? 403
              : 502;
        throw new StudyRefused(
          'Could not verify the reader registration request.',
          status,
          'Check your sign-in, workspace admin and kit approver roles in terminal Studio.'
        );
      }
    })
  );

  // The only write is the human's decision in study_config. Admin enrollment,
  // trial credentials and actual grants are never writable by this surface.
  async function readerAccess(req: Request, approving: boolean) {
    requireReadyCatalog();
    const studyId = validateStudyId(req.params.id);
    const sql = oboSqlFor(req);
    const { user } = await verifyStudyAccess(sql, env, 'require-approver');
    const study = await fetchLatestRevision(sql, studyId, true);
    if (!study || study.owner_user !== user || study.purpose_brief?.execution?.kind !== 'data')
      throw new StudyRefused('Only the owner of a saved data comparison can review its readers.', 403);
    const read = readerFiles(req);
    const review = await reviewReaders(env, study, read, Date.parse(nowIso()));
    if (!approving) return review;
    checkReaderAuthority(review);
    const consent = {
      approve: true,
      revision: study.revision_num,
      pair: review.pair,
      ...(review.protectedGrading && { protectedGrading: true, verifyBeforeLaunch: true }),
      ...(review.allowSyntheticNames && { allowSyntheticNames: true }),
      ...(review.restrictedSandbox && { restrictedSandbox: true }),
      ...(review.controlledQuery && { controlledQuery: true }),
    };
    if (
      !review.pair ||
      !isDeepStrictEqual(req.body, consent) ||
      study.status !== 'study_locked' ||
      study.study_locked_by !== user ||
      !study.value_card ||
      !study.value_card_digest ||
      !study.metrics ||
      !study.claims_matrix ||
      !study.environment ||
      !study.arms_plan ||
      computeValueCardDigest(study.value_card) !== study.value_card_digest ||
      computeStudyLockDigest({
        value_card_digest: study.value_card_digest,
        metrics: study.metrics,
        claims_matrix: study.claims_matrix,
        environment: study.environment,
        arms_plan: study.arms_plan,
      }) !== study.study_lock_digest ||
      !matchingReaderPlan(review, study.arms_plan, study.claims_matrix.suite_name)
    )
      throw new StudyRefused('The reader plan changed or has already been reviewed. Refresh this study.', 409);
    const approval = readerApproval(
      env,
      study,
      review.pair,
      review.allowSyntheticNames,
      review.restrictedSandbox,
      review.controlledQuery
    );
    try {
      // The volume is shared by approvers. The immutable audit commit's
      // author, checked by the operator Job, is the authority for this click.
      const digest = createHash('sha256').update(approval.body).digest('hex');
      await sql(
        `INSERT INTO IDENTIFIER(:table)
         (action_id, clicked_at, clicked_by, action_name, target_resource, params_sha256, params_summary, confirm_token_id, status)
         SELECT :digest, current_timestamp(), current_user(), 'approve_reader_access', 'studio-readers',
                :digest, :summary, :digest, 'approved'
         WHERE NOT EXISTS (SELECT 1 FROM IDENTIFIER(:table) WHERE action_name = 'approve_reader_access' AND action_id = :digest)`,
        {
          table: env.catalog + '.cap_obs.app_actions_v1',
          digest,
          summary: review.controlledQuery
            ? CONTROLLED_QUERY_APPROVAL
            : review.protectedGrading
              ? 'verify access before launch and one measurement'
              : 'one measurement',
        }
      );
      await putReaderDecision(req, approval.path, approval.body);
    } catch {
      throw new StudyRefused(
        'I could not confirm the approval was saved. Refresh the access review before trying again.',
        409
      );
    }
    return reviewReaders(env, study, read, Date.parse(nowIso()));
  }
  app.get('/api/cc/studies/:id/reader-access', (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    return send(res, 200, () => readerAccess(req, false));
  });
  app.post('/api/cc/studies/:id/reader-access', (req, res) =>
    send(res, 200, async () => {
      checkCsrfAndJson(req);
      return withStudyWriteLock(validateStudyId(req.params.id), () => readerAccess(req, true));
    })
  );

  // List latest revision of each study (approvers see drafts via study_specs_v1; eval_readers see locked-only view).
  app.get('/api/cc/studies', (req, res) =>
    send(res, 200, async () => {
      requireReadyCatalog();
      const oboRunSql = oboSqlFor(req);
      const { isApprover } = await verifyStudyAccess(oboRunSql, env, 'allow-locked-view');
      const sourceTable = isApprover ? specsTable : lockedView;
      const rows = await oboRunSql(
        `SELECT ${EXPLICIT_COLS_SQL}
         FROM IDENTIFIER(:table)
         QUALIFY row_number() OVER (PARTITION BY study_id ORDER BY revision_num DESC, created_at DESC) = 1`,
        { table: sourceTable }
      );
      return {
        studies: rows.map(rowToStudyRevision),
        canEdit: isApprover,
      };
    })
  );

  // Both representations use the same caller, visible revision and evidence
  // reads. Never look up a second revision while preparing the export.
  function studyReport(req: Request, res: Response, format: 'readout' | 'results') {
    res.setHeader('Cache-Control', 'private, no-store');
    return send(res, 200, async () => {
      requireReadyCatalog();
      const studyId = validateStudyId(req.params.id);
      const oboRunSql = oboSqlFor(req);
      let latest: StudySpecRevision | null = null;
      try {
        const { isApprover } = await verifyStudyAccess(oboRunSql, env, 'allow-locked-view');
        latest = await fetchLatestRevision(oboRunSql, studyId, isApprover);
        if (!latest) {
          throw new StudyRefused(`Study '${studyId}' was not found.`, 404, 'Check the study ID or create a new study.');
        }
        if (
          format === 'results' &&
          (latest.study_id !== studyId || !Number.isSafeInteger(latest.revision_num) || latest.revision_num < 1)
        )
          throw new StudyRefused('Unable to verify the study revision.', 502, 'Reload the study and retry.');
        const readout = await readVerifiedStudyResults(oboRunSql, env.catalog, studyId, latest);
        return format === 'results' ? studyResultsResponseV1(latest, readout) : readout;
      } catch (error) {
        if (error instanceof StudyRefused) throw error;
        const failure = {
          state: 'query_failed',
          studyId,
          reason: 'Unable to verify study evidence. Check read access and retry.',
        } satisfies StudyReadoutResponse;
        if (format === 'readout') {
          if (error instanceof ActionRefused && error.status < 500) throw error;
          return failure;
        }
        // A results response must identify a visible revision. Do not invent
        // a revision or disclose the warehouse error when access checks fail.
        const denied = classifyDatabricksError(error) === 'permission_denied';
        if (error instanceof ActionRefused || !latest || denied) {
          const status = error instanceof ActionRefused ? error.status : denied ? 403 : 502;
          throw new StudyRefused(failure.reason, status, 'Check your sign-in and study access before retrying.');
        }
        return studyResultsResponseV1(latest, failure);
      }
    });
  }
  app.get('/api/cc/studies/:id/readout', (req, res) => studyReport(req, res, 'readout'));
  app.get('/api/cc/studies/:id/results', (req, res) => studyReport(req, res, 'results'));

  // Get single study latest revision + calibration receipts (drafts hidden from non-approvers).
  app.get('/api/cc/studies/:id', (req, res) =>
    send(res, 200, async () => {
      requireReadyCatalog();
      const studyId = validateStudyId(req.params.id);
      const oboRunSql = oboSqlFor(req);
      const { isApprover, user } = await verifyStudyAccess(oboRunSql, env, 'allow-locked-view');
      const latest = await fetchLatestRevision(oboRunSql, studyId, isApprover);
      if (!latest) {
        throw new StudyRefused(`Study '${studyId}' was not found.`, 404, 'Check the study ID or create a new study.');
      }
      const calRows = await oboRunSql(
        `SELECT calibration_id, study_id, value_card_digest, study_lock_digest, suite_digest,
                known_answer_job_run_id, known_answer_fp_upper_bound, known_answer_reference_pass,
                known_answer_nop_pass, gate_cal_run_id, aa_verdict, known_bad_verdict,
                known_good_verdict, overall_trust_status, recorded_at, recorded_by
         FROM IDENTIFIER(:table)
         WHERE study_id = :study_id
         ORDER BY recorded_at DESC`,
        { table: calibrationTable, study_id: studyId }
      ).catch((err: unknown) => {
        if (
          classifyDatabricksError(err) === 'not_found' &&
          /TABLE_OR_VIEW_NOT_FOUND|study_calibration_v1/i.test(errorMessage(err))
        ) {
          return [] as string[][];
        }
        throw err;
      });
      const calibrations = calRows.map(rowToCalibrationReceipt);
      // Inspect the exact installed files on demand. A draft's task names
      // and the journal cannot certify proof or scoring-rule compatibility.
      let benchmark;
      if (req.query?.benchmark === '1') {
        if (!isApprover) throw new StudyRefused('Only approvers may review benchmark installation.', 403);
        const prefix = `envs/${env.target}/suites/`;
        const suite = latest.claims_matrix?.suite_name ?? '';
        const name = suite.slice(prefix.length, -5);
        if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) || suite !== prefix + name + '.yaml') {
          benchmark = { state: 'manual', installed: [] };
        } else {
          const preparing = latest.status === 'card_locked';
          const listing = await asUser(req, () =>
            (deps.installedSuites ?? listBenchmarkSuitesAndTasks)({
              ...(preparing ? { studioInventory: name } : { studySuite: name }),
              catalog: env.catalog,
              target: env.target,
              kitFolder: env.kitFolder,
              readInputBytes: readVolumeStreamBounded,
              apiCall: databricksRequest,
              runSql: rawSqlRunner,
            })
          );
          const check = installedStudyTasks(latest, listing);
          const conflict =
            preparing &&
            (check.state === 'partial' || check.state === 'missing') &&
            studioDestinationConflict(latest, listing);
          benchmark = {
            state: conflict ? 'destination_conflict' : check.state,
            installed: 'installed' in check ? [...check.installed] : [],
            inputsDigest: listing.installInputsDigest,
            release: listing.installRelease,
            ...(check.state === 'ready' && { suiteDigest: check.suiteDigest }),
          };
        }
      }
      const intent = req.query?.launch;
      if (intent !== undefined && !isApprover) throw new StudyRefused('Only approvers may review a launch.', 403);
      const readers =
        intent !== undefined &&
        latest.owner_user === user &&
        latest.study_lock_digest &&
        latest.purpose_brief?.execution?.kind === 'data' &&
        latest.arms_plan?.arms[0]?.reader_pair
          ? await reviewReaders(env, latest, readerFiles(req), Date.parse(nowIso()))
          : undefined;
      checkReaderAuthority(readers);
      if (readers && protectedQuestions(latest.claims_matrix) && ['changed', 'unavailable'].includes(readers.state))
        throw new StudyRefused('Refresh the reader review before preparing this first readout.', 409);
      return {
        study: latest,
        calibrations,
        ...(req.query?.quality === '1' && { quality: reviewStudyQuality(latest) }),
        ...(benchmark && { benchmark }),
        ...(intent !== undefined && {
          launch: launchPreview(
            latest,
            calibrations,
            env.catalog,
            intent,
            req.query.workers,
            readers?.allowSyntheticNames,
            readers?.restrictedSandbox,
            readers?.controlledQuery
          ),
        }),
        canEdit: isApprover,
      };
    })
  );

  // Create new study (appends revision 1 as status='draft'). Strictly approver OBO + CSRF + G2/G6.
  app.post('/api/cc/studies', (req, res) =>
    send(res, 201, async () => {
      requireReadyCatalog();
      checkCsrfAndJson(req);
      const oboRunSql = oboSqlFor(req);
      const { user } = await verifyStudyAccess(oboRunSql, env, 'require-approver');

      const body = isPlainObject(req.body) ? req.body : null;
      if (!body) throw new StudyRefused('Request body must be a JSON object.', 400);
      const studyId = validateStudyId(body.study_id);
      return withStudyWriteLock(studyId, async () => {
        const existing = await fetchLatestRevision(oboRunSql, studyId, true);
        if (existing) {
          throw new StudyRefused(
            `Study '${studyId}' already exists (revision ${existing.revision_num}).`,
            409,
            'Append a new revision or choose a different study_id.'
          );
        }

        let source: StudySpecRevision | null = null;
        if (body.reuse_from !== undefined) {
          if (
            !isPlainObject(body.reuse_from) ||
            Object.keys(body).some((k) => k !== 'study_id' && k !== 'reuse_from' && k !== 'attempts') ||
            (body.attempts !== undefined && body.attempts !== 1 && body.attempts !== 2)
          ) {
            throw new StudyRefused(
              'Provide a new study ID, a saved study reference and optionally one or two attempts for the copy.',
              400
            );
          }
          const id = validateStudyId(body.reuse_from.study_id);
          const revision = body.reuse_from.revision_num;
          if (
            id === studyId ||
            typeof revision !== 'number' ||
            !Number.isSafeInteger(revision) ||
            revision < 1 ||
            Object.keys(body.reuse_from).some((k) => k !== 'study_id' && k !== 'revision_num')
          ) {
            throw new StudyRefused('Choose a different study ID and a valid saved revision.', 400);
          }
          source = await fetchLatestRevision(oboRunSql, id, true);
          if (!source || source.study_id !== id) throw new StudyRefused('Saved study not found.', 404);
          if (source.revision_num !== revision)
            throw new StudyRefused('The source study changed. Refresh before reusing it.', 409);
        }
        const subject = validateStudySubject(source ? { ...source.subject, redaction_checked: false } : body.subject);
        const assistantSessionId =
          typeof body.assistant_session_id === 'string' && body.assistant_session_id.trim()
            ? body.assistant_session_id.trim()
            : null;
        const denylist = await readDenylistObo(req, denylistVolumePath);
        assertCleanG2AndG6({ study_id: studyId, subject }, denylist);

        const rev1: StudySpecRevision = {
          study_id: studyId,
          revision_num: 1,
          status: 'draft',
          current_step: 1,
          owner_user: user,
          assistant_session_id: assistantSessionId,
          subject,
          purpose_brief: null,
          value_card: null,
          value_card_digest: null,
          card_locked_at: null,
          card_locked_by: null,
          metrics: null,
          claims_matrix: null,
          environment: null,
          arms_plan: null,
          study_lock_digest: null,
          study_locked_at: null,
          study_locked_by: null,
          created_at: nowIso(),
        };
        if (body.design !== undefined) {
          const design = initialWorkflowDesign(body.design, subject, studyId, env.target);
          assertCleanG2AndG6(design, denylist);
          Object.assign(rev1, design);
          rev1.current_step = 3;
        }
        // Reuse inputs only. The new study must establish its own locks and prove its own tasks.
        if (source) {
          const environment = source.environment ? validateEnvironmentSpec(source.environment) : null;
          const metrics = source.metrics
            ? validateMetricTemplates(source.metrics, {
                subjectAllowedExecutables: environment?.allowed_cli_executables ?? [],
              })
            : null;
          if (metrics && !metrics.ok) throw new StudyRefused(metrics.errors.join(' '), 400);
          const card = source.value_card ? validateStudyCardInput(source.value_card) : null;
          if (card && !card.ok) throw new StudyRefused(card.errors.join(' '), 400);
          const matrix = source.claims_matrix
            ? validateClaimsMatrix(source.claims_matrix, undefined, metrics?.value ?? [])
            : null;
          if (matrix) delete matrix.measurement_mode;
          assertOutcomeCases(card?.value ?? null, matrix);
          if (matrix) for (const row of matrix.rows) delete row.proof_status;
          if (matrix?.suite_name) matrix.reused_suite = matrix.suite_name;
          // A reader pair and its approval belong to the original study. Reuse the
          // benchmark without carrying any part of that execution plan forward.
          const plan = source.arms_plan;
          const hasReader =
            Array.isArray(plan?.arms) && plan.arms.some((arm) => isPlainObject(arm) && 'reader_pair' in arm);
          if (body.attempts !== undefined && (!plan || !card || hasReader || !matrix?.suite_name?.startsWith('envs/')))
            throw new StudyRefused('Review the source study and its benchmark before changing the attempt count.', 400);
          const count = body.attempts === 1 || body.attempts === 2 ? body.attempts : undefined;
          const recipe = {
            purpose_brief: source.purpose_brief ? validatePurposeBrief(source.purpose_brief) : null,
            value_card: count && card ? { ...card.value, planned_attempts: count } : (card?.value ?? null),
            metrics: metrics?.value ?? null,
            claims_matrix: matrix,
            environment,
            arms_plan:
              plan && !hasReader ? validateArmsPlan(count ? { ...plan, attempts: count } : plan, env.catalog) : null,
          };
          assertCleanG2AndG6(recipe, denylist);
          Object.assign(rev1, recipe);
        }
        return { study: await appendRevision(oboRunSql, rev1) };
      });
    })
  );

  // Append an immutable draft/progress revision (revision_num + 1). Refuses mutating locked artifacts (409).
  app.post('/api/cc/studies/:id/revisions', (req, res) =>
    send(res, 200, async () => {
      requireReadyCatalog();
      checkCsrfAndJson(req);
      const studyId = validateStudyId(req.params.id);
      const oboRunSql = oboSqlFor(req);
      const { user } = await verifyStudyAccess(oboRunSql, env, 'require-approver');

      const body = isPlainObject(req.body) ? req.body : null;
      if (!body) throw new StudyRefused('Request body must be a JSON object.', 400);
      const expectedRevision = body.expected_revision;
      if (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
        throw new StudyRefused('expected_revision must be a positive integer.', 400);
      }

      return withStudyWriteLock(studyId, async () => {
        const latest = await fetchLatestRevision(oboRunSql, studyId, true);
        if (!latest) throw new StudyRefused(`Study '${studyId}' was not found.`, 404);
        if (latest.revision_num !== expectedRevision) {
          throw new StudyRefused('Study has changed. Refresh before saving this revision.', 409);
        }

        const isCardLocked = latest.status !== 'draft';
        const isStudyLocked =
          latest.status === 'study_locked' ||
          latest.status === 'calibrated' ||
          latest.status === 'running' ||
          latest.status === 'completed' ||
          latest.status === 'archived';

        if (isCardLocked && body.value_card !== undefined) {
          const nextCardJson = canonicalJsonStringify(body.value_card);
          const existingCardJson = latest.value_card ? canonicalJsonStringify(latest.value_card) : '';
          if (nextCardJson !== existingCardJson) {
            throw new StudyRefused(
              `Value Card is locked (${latest.value_card_digest?.slice(0, 12)}) and cannot be modified (G1).`,
              409,
              'Create a new study to change pre-registered claims.'
            );
          }
        }

        if (
          isStudyLocked &&
          (body.metrics !== undefined ||
            body.claims_matrix !== undefined ||
            body.environment !== undefined ||
            body.arms_plan !== undefined)
        ) {
          throw new StudyRefused(
            `Study lock (${latest.study_lock_digest?.slice(0, 12)}) is sealed and cannot be modified (G1).`,
            409,
            'Create a new study to change metrics, tasks, environment, or arms after Step 7.'
          );
        }

        const subject = body.subject !== undefined ? validateStudySubject(body.subject) : latest.subject;
        const purposeBrief =
          body.purpose_brief !== undefined
            ? body.purpose_brief === null
              ? null
              : validatePurposeBrief(body.purpose_brief)
            : latest.purpose_brief;
        const valueCard =
          body.value_card !== undefined
            ? body.value_card === null
              ? null
              : (() => {
                  const check = validateStudyCardInput(body.value_card);
                  if (!check.ok) throw new StudyRefused(check.errors.join(' '), 400);
                  return check.value;
                })()
            : latest.value_card;
        const environment =
          body.environment !== undefined
            ? body.environment === null
              ? null
              : validateEnvironmentSpec(body.environment)
            : latest.environment;
        const candidateMetrics = body.metrics !== undefined ? body.metrics : latest.metrics;
        let metrics = latest.metrics;
        if (candidateMetrics === null) {
          metrics = null;
        } else if (body.metrics !== undefined || body.environment !== undefined) {
          const check = validateMetricTemplates(candidateMetrics, {
            subjectAllowedExecutables: environment?.allowed_cli_executables ?? [],
          });
          if (!check.ok) throw new StudyRefused(check.errors.join(' '), 400);
          metrics = check.value;
        }
        let claimsMatrix = latest.claims_matrix;
        if (body.claims_matrix !== undefined) {
          claimsMatrix =
            body.claims_matrix === null ? null : validateClaimsMatrix(body.claims_matrix, undefined, metrics ?? []);
        } else if (body.metrics !== undefined && claimsMatrix?.rows.some((row) => row.required_metrics !== undefined)) {
          claimsMatrix = validateClaimsMatrix(claimsMatrix, undefined, metrics ?? []);
        }
        if (
          protectedQuestions(latest.claims_matrix) &&
          (canonicalJsonStringify(latest.claims_matrix?.rows) !== canonicalJsonStringify(claimsMatrix?.rows) ||
            purposeBrief?.execution?.kind !== 'data' ||
            !valueCard?.business_outcome ||
            valueCard.business_outcome.primary_cases.length !== claimsMatrix?.rows.length)
        )
          throw new StudyRefused(
            'Keep the selected questions and the matched sources. Start a new selection to change the benchmark.',
            409
          );
        assertOutcomeCases(valueCard, claimsMatrix);
        preserveReusedWork(latest, claimsMatrix, metrics, valueCard, env.target);
        const armsPlan =
          body.arms_plan !== undefined
            ? body.arms_plan === null
              ? null
              : validateArmsPlan(body.arms_plan, env.catalog)
            : latest.arms_plan;

        const currentStep =
          typeof body.current_step === 'number' &&
          Number.isInteger(body.current_step) &&
          body.current_step >= 1 &&
          body.current_step <= 10
            ? body.current_step
            : latest.current_step;

        const denylist = await readDenylistObo(req, denylistVolumePath);
        assertCleanG2AndG6(
          {
            subject,
            purpose_brief: purposeBrief,
            value_card: valueCard,
            metrics,
            claims_matrix: claimsMatrix,
            environment,
            arms_plan: armsPlan,
          },
          denylist
        );

        const nextRev: StudySpecRevision = {
          ...latest,
          revision_num: latest.revision_num + 1,
          current_step: currentStep,
          owner_user: user,
          assistant_session_id:
            typeof body.assistant_session_id === 'string' && body.assistant_session_id.trim()
              ? body.assistant_session_id.trim()
              : latest.assistant_session_id,
          subject,
          purpose_brief: purposeBrief,
          value_card: valueCard,
          metrics,
          claims_matrix: claimsMatrix,
          environment,
          arms_plan: armsPlan,
          created_at: nowIso(),
        };
        await checkRevisionWork(req, latest, nextRev);
        return { study: await appendRevision(oboRunSql, nextRev) };
      });
    })
  );

  // Stage 1 Lock (Step 3): seals immutable `value_card_digest` and advances status to `card_locked`.
  app.post('/api/cc/studies/:id/lock-card', (req, res) =>
    send(res, 200, async () => {
      requireReadyCatalog();
      checkCsrfAndJson(req);
      const studyId = validateStudyId(req.params.id);
      const oboRunSql = oboSqlFor(req);
      const { user } = await verifyStudyAccess(oboRunSql, env, 'require-approver');

      const body = isPlainObject(req.body) ? req.body : {};
      const expectedRevision = body.expected_revision;
      if (
        expectedRevision !== undefined &&
        (typeof expectedRevision !== 'number' || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
      ) {
        throw new StudyRefused('expected_revision must be a positive integer.', 400);
      }

      return withStudyWriteLock(studyId, async () => {
        const latest = await fetchLatestRevision(oboRunSql, studyId, true);
        if (!latest) throw new StudyRefused(`Study '${studyId}' was not found.`, 404);
        if (expectedRevision !== undefined && latest.revision_num !== expectedRevision) {
          throw new StudyRefused('Study has changed. Refresh before locking the Value Card.', 409);
        }
        if (latest.status !== 'draft') {
          throw new StudyRefused(
            `Value Card is already locked at revision ${latest.revision_num} (${latest.value_card_digest?.slice(0, 12)}).`,
            409,
            'Proceed to Step 4–7 or start a new study.'
          );
        }

        const candidateCard = body.value_card !== undefined ? body.value_card : latest.value_card;
        const cardCheck = validateStudyCardInput(candidateCard);
        if (!cardCheck.ok) {
          throw new StudyRefused(
            `Cannot lock Value Card (G1): ${cardCheck.errors.join(' ')}`,
            400,
            'Populate claim_text, estimand, ground_truth_source, ground_truth_ref, and falsifier_rule for every claim.'
          );
        }

        const denylist = await readDenylistObo(req, denylistVolumePath);
        if (latest.subject.byo_runtime && isBaselineCard(cardCheck.value))
          throw new StudyRefused('A custom runtime requires a named candidate against the published harness.', 400);
        assertCleanG2AndG6(cardCheck.value, denylist);

        assertStudyPlan(cardCheck.value, null, latest.purpose_brief);
        assertOutcomeCases(cardCheck.value, latest.claims_matrix);
        preserveReusedWork(latest, latest.claims_matrix, latest.metrics, cardCheck.value, env.target);
        const digest = computeValueCardDigest(cardCheck.value);
        const ts = nowIso();
        const lockedRev: StudySpecRevision = {
          ...latest,
          revision_num: latest.revision_num + 1,
          status: 'card_locked',
          current_step: Math.max(latest.current_step, 4),
          owner_user: user,
          value_card: cardCheck.value,
          value_card_digest: digest,
          card_locked_at: ts,
          card_locked_by: user,
          created_at: ts,
        };
        return { study: await appendRevision(oboRunSql, lockedRev) };
      });
    })
  );

  // Stage 2 Seal (Step 7): seals immutable `study_lock_digest` and advances status to `study_locked`.
  app.post('/api/cc/studies/:id/lock-study', (req, res) =>
    send(res, 200, async () => {
      requireReadyCatalog();
      checkCsrfAndJson(req);
      const studyId = validateStudyId(req.params.id);
      const oboRunSql = oboSqlFor(req);
      const { user } = await verifyStudyAccess(oboRunSql, env, 'require-approver');

      return withStudyWriteLock(studyId, async () => {
        const latest = await fetchLatestRevision(oboRunSql, studyId, true);
        if (!latest) throw new StudyRefused(`Study '${studyId}' was not found.`, 404);
        if (latest.status !== 'card_locked' || !latest.value_card_digest || !latest.value_card) {
          throw new StudyRefused(
            `Study '${studyId}' must have a locked Value Card (Step 3) before sealing Step 7 (current status: ${latest.status}).`,
            409,
            'Lock the Value Card in Step 3 first.'
          );
        }

        const body = isPlainObject(req.body) ? req.body : {};
        if (body.expected_revision !== undefined && body.expected_revision !== latest.revision_num)
          throw new StudyRefused('Study changed. Refresh the design before locking it.', 409);
        const environment = validateEnvironmentSpec(
          body.environment !== undefined ? body.environment : latest.environment
        );
        const metricsCheck = validateMetricTemplates(body.metrics !== undefined ? body.metrics : latest.metrics, {
          subjectAllowedExecutables: environment.allowed_cli_executables ?? [],
        });
        if (!metricsCheck.ok) {
          throw new StudyRefused(`Cannot seal Study Lock (G3): ${metricsCheck.errors.join(' ')}`, 400);
        }
        const lockedClaimIds = new Set(latest.value_card.claims.map((c) => c.claim_id));
        const claimsMatrix = validateClaimsMatrix(
          body.claims_matrix !== undefined ? body.claims_matrix : latest.claims_matrix,
          lockedClaimIds,
          metricsCheck.value,
          'seal'
        );
        assertOutcomeCases(latest.value_card, claimsMatrix);
        preserveReusedWork(latest, claimsMatrix, metricsCheck.value, latest.value_card, env.target);
        const armsPlan = validateArmsPlan(
          body.arms_plan !== undefined ? body.arms_plan : latest.arms_plan,
          env.catalog
        );
        assertStudyPlan(latest.value_card, armsPlan, latest.purpose_brief);
        const unsupported = studioSetupError(
          { ...latest, environment, claims_matrix: claimsMatrix, metrics: metricsCheck.value, arms_plan: armsPlan },
          armsPlan
        );
        if (unsupported) throw new StudyRefused(unsupported, 400);
        if (armsPlan.arms[0]?.reader_pair) {
          if (latest.owner_user !== user) throw new StudyRefused('Only the study owner can review its readers.', 403);
          const reviewed = await reviewReaders(env, latest, readerFiles(req), Date.parse(nowIso()));
          checkReaderAuthority(reviewed);
          if (!matchingReaderPlan(reviewed, armsPlan, claimsMatrix.suite_name))
            throw new StudyRefused(
              'The registered readers, benchmark or access window changed. Review access again.',
              409
            );
        }
        if (armsPlan.baseline_only && (latest.subject.byo_runtime || environment.byo_runtime_pin))
          throw new StudyRefused(
            'A current-only measurement uses the published harness. A custom runtime requires a named candidate.',
            400
          );

        const denylist = await readDenylistObo(req, denylistVolumePath);
        assertCleanG2AndG6(
          { metrics: metricsCheck.value, claims_matrix: claimsMatrix, environment, arms_plan: armsPlan },
          denylist
        );

        // Once sealed, the suite and arms cannot be corrected in place. Run the
        // broker's pure request validator now, without preparing or launching a job.
        validatePrepareRequest(
          {
            action_name: 'launch_eval_run',
            params: {
              job_key: armsPlan.job_key,
              ...(armsPlan.shipped_components
                ? { study_id: studyId, shipped_components: armsPlan.shipped_components }
                : {}),
              suite: claimsMatrix.suite_name,
              attempts: armsPlan.attempts,
              n_concurrent: armsPlan.n_concurrent ?? 2,
              ...(armsPlan.current_model ? { model: armsPlan.current_model } : {}),
              ...(armsPlan.reasoning_effort ? { reasoning_effort: armsPlan.reasoning_effort } : {}),
              arms: projectStudyArmsPlanToBrokerArms(armsPlan),
            },
          },
          env.catalog,
          env.target
        );

        const issue = lookupPlanError(latest.purpose_brief, claimsMatrix.rows, !armsPlan.baseline_only);
        if (issue) throw new StudyRefused(issue);
        if (latest.claims_matrix?.rows.some((row) => row.lookup) && !claimsMatrix.rows.some((row) => row.lookup)) {
          throw new StudyRefused(
            'The saved plan contains lookup cases. Review a revised plan before removing all of them.'
          );
        }
        const installer = installationReader(req);
        let verified;
        try {
          verified = await verifyInstalledLookups(
            installer,
            claimsMatrix,
            Boolean(armsPlan.arms[0]?.mcp_tools),
            metricsCheck.value,
            environment.allowed_cli_executables,
            true
          );
          if (!verified) throw new Error();
          claimsMatrix.sealed_suite_digest = verified.suiteDigest;
          // Matching metric names and slugs alone cannot distinguish a
          // separately proved edit from a suite pointing at the source files.
          if (claimsMatrix.reused_suite && claimsMatrix.suite_name !== claimsMatrix.reused_suite) {
            const listing = await installedForRevision(req, claimsMatrix.suite_name);
            const candidate = { ...latest, claims_matrix: claimsMatrix, metrics: metricsCheck.value };
            if (
              !listing ||
              listing.installInputsDigest !== verified.inputs ||
              listing.installRelease !== verified.release ||
              installedStudyTasks(candidate, listing).state !== 'ready'
            )
              throw new Error();
          }
        } catch {
          throw new StudyRefused(
            'I could not match the installed cases to the reviewed scoring rules. Check the suite version, metrics and lookup rules before locking.',
            409,
            'In Manual setup, check each case’s required and report-only metrics. Recompile and prove changed task files before installing them.'
          );
        }
        if (body.expected_suite_digest !== verified.suiteDigest) {
          throw new StudyRefused(
            'The installed tests changed or their reviewed version is missing.',
            409,
            'Reopen the benchmark and review the current cases before locking. No measurement was started.'
          );
        }
        const image = armsPlan.arms[0]?.runtime_image;
        if (image) {
          // Run outside asUser, after OBO approver, study and scrub checks.
          if (!deps.registryApiCall) throw new StudyRefused('Image verification is unavailable.', 503);
          try {
            await assertRegistryImage(deps.registryApiCall, env.catalog, image);
          } catch {
            throw new StudyRefused(
              'The runtime image could not be verified. Check the digest and acceleration status.',
              409
            );
          }
        }
        if (
          protectedQuestions(claimsMatrix) &&
          (latest.purpose_brief?.execution?.kind !== 'data' ||
            body.measurement_mode !== 'pilot' ||
            !armsPlan.arms[0]?.reader_pair ||
            canonicalJsonStringify(latest.claims_matrix?.rows) !== canonicalJsonStringify(claimsMatrix.rows))
        )
          throw new StudyRefused(
            'Use the registered pair and lock a first readout of the same reviewed questions.',
            400
          );
        if (body.measurement_mode !== undefined) {
          if (
            body.measurement_mode !== 'pilot' ||
            !pilotEligible(latest.value_card, armsPlan, claimsMatrix) ||
            (latest.purpose_brief?.execution?.kind === 'data') !== protectedQuestions(claimsMatrix) ||
            !claimsMatrix.sealed_suite_digest ||
            claimsMatrix.sealed_suite_digest !== body.expected_suite_digest ||
            body.expected_revision !== latest.revision_num
          )
            throw new StudyRefused(
              'A first readout needs a verified installed suite, one or two attempts and fixed cases. Use full confirmation for separate readers.',
              400
            );
          claimsMatrix.measurement_mode = 'pilot';
        }
        const studyDigest = computeStudyLockDigest({
          value_card_digest: latest.value_card_digest,
          metrics: metricsCheck.value,
          claims_matrix: claimsMatrix,
          environment,
          arms_plan: armsPlan,
        });
        const ts = nowIso();
        const sealedRev: StudySpecRevision = {
          ...latest,
          revision_num: latest.revision_num + 1,
          status: 'study_locked',
          current_step: Math.max(latest.current_step, 8),
          owner_user: user,
          metrics: metricsCheck.value,
          claims_matrix: claimsMatrix,
          environment,
          arms_plan: armsPlan,
          study_lock_digest: studyDigest,
          study_locked_at: ts,
          study_locked_by: user,
          created_at: ts,
        };
        await checkRevisionWork(req, latest, sealedRev);
        try {
          await assertCurrentInstallation(installer, verified);
        } catch {
          throw new StudyRefused(
            'Could not confirm the same installed tests. Review the benchmark again before locking.',
            409
          );
        }
        return { study: await appendRevision(oboRunSql, sealedRev) };
      });
    })
  );

  // P3-4 OBO staging of customer BYO agent config, driver, lockfile, drop-ins, or subagents into `study_config`.
  // Strictly OBO as the human approver (non-approvers get HTTP 403; never falls back to SP).
  app.post('/api/cc/studies/:id/byo-config-stage', (req, res) =>
    send(res, 200, async () => {
      requireReadyCatalog();
      checkCsrfAndJson(req);
      const studyId = validateStudyId(req.params.id);
      const oboRunSql = oboSqlFor(req);
      await verifyStudyAccess(oboRunSql, env, 'require-approver');

      const body = isPlainObject(req.body) ? req.body : null;
      if (!body) throw new StudyRefused('Request body must be a JSON object.', 400);
      const bundleSlug = typeof body.bundle_slug === 'string' ? body.bundle_slug.trim() : '';
      const files = Array.isArray(body.files) ? (body.files as StudyByoStagedFileInput[]) : [];

      const denylist = await readDenylistObo(req, denylistVolumePath);
      const prepared = validateAndPrepareByoStudyConfigStage({
        catalog: env.catalog,
        studyId,
        bundleSlug,
        files,
        denylistTerms: denylist,
      });

      const staged = await asUser(req, async () => {
        const auth =
          deps.getAuthenticate?.() ??
          (() => {
            const cfg = getExecutionContext().client.config;
            return (headers: Headers) => cfg.authenticate(headers);
          })();
        return executeStageByoStudyConfigObo({
          workspaceUrl: env.workspaceUrl,
          catalog: env.catalog,
          prepared,
          authenticate: auth,
          putVolumeFile: deps.putVolumeFile,
        });
      });

      return { staged };
    })
  );
}
