// Value Study Studio assistant MCP tools (Phase 1, P1-2):
// - get_study_template           (read-only, closed template library allowlist)
// - read_workspace_file_obo      (read-only, OBO workspace.workspace:read, <= 64 KiB UTF-8, blocks .env/secrets/traversal)
// - inspect_volume_artifact_obo  (read-only, OBO files.files, bounded ZIP central-directory reader for .whl, zero execution)
// - read_uploaded_session_summary (read-only, OBO SQL benchmark_examples, redacted & fenced)
// - get_study_state              (read-only, OBO SQL study_specs_v1 / study_specs_locked_v1 + study_calibration_v1)
// - propose_study_step           (proposal-only JSON validated via G1/G2/G3/G6; zero DB writes; never approves/applies)

import { studioSetupError, type StudioInventory } from '../../shared/studio-readiness';
import { codexDefaults } from '../../shared/studio-provision';
import { createHash } from 'node:crypto';
import { tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { AssistantPageContext, PendingDraftProposal, StudyTaskFilesProposal } from '../../shared/assistant-types';
import { MAX_METRIC_DESCRIPTION_CHARS, MAX_REQUESTED_METRICS } from '../../shared/metric-spec-contract';
import {
  canonicalJsonStringify,
  isBaselineCard,
  isSafeObservedName,
  findProductivityClaimViolations,
  MAX_STUDY_DENYLIST_BYTES,
  parseDenylistText,
  scanTextForSensitiveTerms,
  STUDY_CALIBRATION_TABLE,
  STUDY_CONFIG_VOLUME_SUBPATH,
  STUDY_SPECS_EXPLICIT_COLUMNS,
  STUDY_SPECS_LOCKED_VIEW,
  STUDY_SPECS_TABLE,
  STUDY_TASK_SLUG_RE,
  validateStudyCardInput,
  validateByoRequirementsLock,
  studyModeError,
  type StudyIntakeProposal,
  type StudyMetricTemplateSpec,
  type StudyObservedSetup,
  type StudyRunEvidence,
  type StudySpecRevision,
  type StudyStepProposal,
} from '../../shared/study-types';
import { verifyApproverObo } from '../actions/broker';
import { classifyDatabricksError, PLAIN_CATALOG_RE, type ApiCall, type SqlRunner } from '../install-record';
import { errorMessage } from '../kit';
import { validateMetricTemplates } from '../metric-template';
import {
  validateAndPrepareByoStudyConfigStage,
  validateArmsPlan,
  validateClaimsMatrix,
  validateEnvironmentSpec,
  validatePurposeBrief,
  validateStudyId,
  validateStudySubject,
  rowToStudyRevision,
  readVerifiedStudyResults,
} from '../studies';
import {
  classifyVolumeReadFailure,
  readVolumeStreamBounded,
  VolumeReadError,
  type RawVolumeRequester,
} from '../volume-stream';
import { inspectWheelZipBounded, MAX_ZIP_ARCHIVE_BYTES } from './bounded-zip';
import type { SignDraftProposalInput } from './draft-confirm';
import { studyResultsResponseV1 } from '../../shared/study-results';
import { questionDigest } from './question-contract';
import { bindQuestions, type QuestionSet } from './public-questions';
import { reviewedOutcome, compileStudyDesign, compileRemainingDesign, STUDY_DESIGN_GUIDE } from './study-design';
import { getStudyTemplateAsset, STEP_4_GUIDE, STUDY_TEMPLATE_IDS } from './study-templates';
import { reviewStudyQuality } from '../../shared/study-quality';
import {
  compileStudyTaskFiles,
  studyTaskDraftSchema,
  correctMapping,
  type StudioTaskDraft,
  ObservationDraftError,
  TaskLayoutError,
  TaskHookError,
  TaskScreeningError,
  TaskMappingError,
} from './study-task-files';
import { redactSecrets } from './hooks';
import { LookupDraftError } from './study-lookup';
import { hasMeasurementRows, unsettledLaunch, type StudioLaunchHistory } from '../../shared/studio-launch-history';
import type { visibleDraftContext } from './studio-skills';

// Use only the readout's verified, sanitized projection. A missing tool log is
// different from a complete log showing no calls. Keep task text and IDs out.
function setupSummary(setup: StudyObservedSetup | undefined) {
  if (!setup) return null;
  const names = (list: string[] | null) => (list && list.length <= 4 ? list : null);
  return {
    noPriorBaseline: setup.noPriorBaseline,
    harness: setup.harness,
    modelService: setup.modelService,
    destinationModels: names(setup.destinationModels),
    gatewayVerifiedTrials: setup.gatewayVerifiedTrials,
    trials: setup.trials,
    configuredSdk: setup.sdkPackage,
    configuredSdkExclusion: setup.absentSdkPackage,
    ontologyReadOnly: setup.ontologyReadOnly,
    readerPairRevision: setup.readerPairRevision,
    startupFailure: setup.startupFailure,
    configuredSkills: names(setup.skills),
    configuredMcpServers: names(setup.mcpServers),
    mcpCalls: setup.mcpUsage
      ? {
          trialsWithRecords: setup.mcpUsage.knownTrials,
          trialsWithCalls: setup.mcpUsage.usedTrials,
        }
      : null,
    ...(setup.ontologyReadOnly &&
      setup.mcpUsage && {
        ontology: {
          completeRecords: setup.mcpUsage.knownTrials === setup.trials,
          searchTrials: ontologyTrials(setup, 'ontology_search'),
          assetTrials: ontologyTrials(setup, 'ontology_get_asset_info'),
        },
      }),
  };
}

function ontologyTrials(setup: StudyObservedSetup, tool: string) {
  const server = setup.mcpServers?.[0];
  if (!server || !setup.mcpUsage) return null;
  return setup.mcpUsage.services.find((s) => s.name === server)?.tools.find((t) => t.name === tool)?.trials ?? 0;
}

// Only a verified candidate retains a baseline rate in the readout. Never
// reconstruct a comparison from separate scores or optional setup telemetry.
function pairedComparison(evidence: StudyRunEvidence | undefined) {
  if (!evidence || evidence.arm === 'current') return;
  const { baselineRate, passRate, delta, low, high } = evidence;
  if (baselineRate === null || passRate === null || delta === null) return;
  const interval =
    low !== null && high !== null && -1 <= low && low < high && low <= delta && delta <= high && high <= 1;
  return {
    currentPassRate: baselineRate,
    maximumPossibleLift: 1 - baselineRate,
    candidatePassRate: passRate,
    delta,
    low: interval ? low : null,
    high: interval ? high : null,
  };
}

const MAX_WORKSPACE_FILE_BYTES = 64 * 1024;
const MAX_TEXT_VOLUME_ARTIFACT_BYTES = 64 * 1024;
const BLOCKED_SECRET_FILENAME_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.databrickscfg|id_rsa(?:\.pub)?|id_ed25519(?:\.pub)?|credentials(?:\.json)?|secrets?\.(?:ya?ml|json|toml)|.*\.pem|.*\.key|.*\.p12|.*\.pfx)$/i;
const ALLOWED_TEXT_EXT_RE = /\.(?:md|markdown|json|ya?ml|txt|toml)$/i;

type TextToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

export interface StudyToolDeps {
  evidenceOnly?: boolean;
  customerMessage?: string;
  studyQuestions?: QuestionSet;
  selectedExampleIds?: string[];
  published?: StudioInventory['published'];
  catalog: string;
  target: string;
  workspaceId?: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  readVolumeFileBytesObo?: (volumePath: string, maxBytes?: number) => Promise<Uint8Array>;
  requestRawVolume?: RawVolumeRequester;
  readDenylistObo?: () => Promise<string[]>;
  studio?: AssistantPageContext['studio'];
  readLaunchHistory?: () => Promise<StudioLaunchHistory>;
  visibleDraft?: ReturnType<typeof visibleDraftContext>;
  onStudyIntake?: (proposal: StudyIntakeProposal) => void;
  onStudyProposal?: (proposal: StudyStepProposal) => void;
  taskDraft?: { study: StudySpecRevision; slug: string; denylist: string[]; original?: StudioTaskDraft };
  onTaskRejected?: (
    draft?: StudioTaskDraft,
    reason?: 'layout' | 'test_hook' | 'lookup' | 'observation' | 'screening' | 'invalid'
  ) => void;
  onStudyTaskProposal?: (proposal: StudyTaskFilesProposal) => void;
  proposeDraft?: (
    input: Omit<SignDraftProposalInput, 'userId' | 'sessionId'>
  ) => Promise<PendingDraftProposal> | PendingDraftProposal;
  wrap: (source: string, raw: unknown) => string;
}

function ok(wrap: StudyToolDeps['wrap'], source: string, data: unknown): TextToolResult {
  return { content: [{ type: 'text', text: wrap(source, data) }] };
}

function err(wrap: StudyToolDeps['wrap'], source: string, e: unknown): TextToolResult {
  return {
    content: [{ type: 'text', text: wrap(source, { error: errorMessage(e) }) }],
    isError: true,
  };
}

function assertValidCatalog(catalog: string): void {
  if (!PLAIN_CATALOG_RE.test(catalog)) {
    throw new Error(`Invalid catalog name: ${catalog || '(empty)'}`);
  }
}

function assertSafeWorkspacePath(rawPath: string): string {
  const cleaned = rawPath.trim();
  if (!cleaned.startsWith('/') || cleaned.startsWith('//') || cleaned.includes('\0') || cleaned.includes('\\')) {
    throw new Error('Workspace path must be an absolute path starting with /.');
  }
  const parts = cleaned.split('/');
  for (const part of parts) {
    if (part === '..') throw new Error("Workspace path cannot contain '..' traversal.");
  }
  if (BLOCKED_SECRET_FILENAME_RE.test(cleaned)) {
    throw new Error(`Refused secret-bearing filename: ${cleaned}`);
  }
  return cleaned;
}

function assertSafeVolumePath(rawPath: string, catalog: string): string {
  const cleaned = rawPath.trim();
  const prefix = `/Volumes/${catalog}/`;
  if (!cleaned.startsWith(prefix) || cleaned.includes('\0') || cleaned.includes('\\')) {
    throw new Error(`Volume path must live under ${prefix}`);
  }
  const parts = cleaned.split('/');
  for (const part of parts) {
    if (part === '..') throw new Error("Volume path cannot contain '..' traversal.");
  }
  if (BLOCKED_SECRET_FILENAME_RE.test(cleaned)) {
    throw new Error(`Refused secret-bearing filename: ${cleaned}`);
  }
  return cleaned;
}

async function readVolumeBytesBoundedObo(
  deps: StudyToolDeps,
  volumePath: string,
  maxBytes: number
): Promise<Uint8Array> {
  if (deps.readVolumeFileBytesObo) {
    const bytes = await deps.readVolumeFileBytesObo(volumePath, maxBytes);
    if (bytes.byteLength > maxBytes) {
      throw new VolumeReadError(
        'oversize',
        413,
        `Volume file ${volumePath} exceeds maximum allowed size of ${maxBytes} bytes.`,
        `Keep ${volumePath} at or under ${maxBytes} bytes.`
      );
    }
    return bytes;
  }
  return readVolumeStreamBounded(volumePath, maxBytes, { requestRaw: deps.requestRawVolume });
}

async function readDenylistForStudyTools(deps: StudyToolDeps): Promise<string[]> {
  if (deps.readDenylistObo) return deps.readDenylistObo();
  const volPath = `/Volumes/${deps.catalog}/${STUDY_CONFIG_VOLUME_SUBPATH}`;
  try {
    const bytes = await readVolumeBytesBoundedObo(deps, volPath, MAX_STUDY_DENYLIST_BYTES);
    return parseDenylistText(Buffer.from(bytes).toString('utf8'));
  } catch (e) {
    const classified = e instanceof VolumeReadError ? e : classifyVolumeReadFailure(e, volPath);
    if (classified.kind === 'missing_file') {
      return [];
    }
    throw new Error(`${classified.message} ${classified.nextAction}`);
  }
}

const INTERVIEW_FIELDS = [
  'subject',
  'purpose_brief',
  'value_card',
  'metrics',
  'claims_matrix',
  'environment',
  'arms_plan',
] as const;

const binaryCheck = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/),
  description: z.string().refine((text) => Array.from(text).length <= MAX_METRIC_DESCRIPTION_CHARS),
  required: z.boolean(),
});
const step4Checks = z.strictObject({ checks: z.array(binaryCheck).min(1).max(MAX_REQUESTED_METRICS) });

function expandStep4Checks(raw: unknown): StudyMetricTemplateSpec[] {
  const result = step4Checks.safeParse(raw);
  if (!result.success) {
    const field = result.error.issues[0].path.join('.') || 'payload';
    throw new Error(
      `Invalid Step 4 ${field}. Send a full metrics array or {"checks":[...]} with 1–5 checks. ` +
        'Each needs exactly name (lower_snake_case), description (1–200 characters) and required (true or false).'
    );
  }

  // Test gates require every linked test to pass. Explicit gating_threshold is collector-only.
  return result.data.checks.map(({ name, description, required }) => ({
    schema_version: 1,
    template_id: name,
    name,
    description,
    kind: required ? 'gating' : 'side',
    direction: 'higher_is_better',
    range: [0, 1],
    unit: null,
    source: 'tests',
  }));
}

export async function readProposalSnapshot(
  deps: Pick<StudyToolDeps, 'runSql' | 'workspaceId' | 'catalog' | 'target'>,
  studyId: string
) {
  await verifyApproverObo(deps.runSql, deps.workspaceId, deps.target);
  const rows = await deps.runSql(
    `SELECT ${STUDY_SPECS_EXPLICIT_COLUMNS.join(', ')}
     FROM IDENTIFIER(:tbl)
     WHERE study_id = :study_id
     ORDER BY revision_num DESC, created_at DESC LIMIT 2`,
    { tbl: `${deps.catalog}.${STUDY_SPECS_TABLE}`, study_id: studyId }
  );
  if (rows.length === 0) throw new Error(`Study '${studyId}' was not found.`);
  if (rows.length > 1 && rows[0][1] === rows[1][1]) {
    throw new Error('Ambiguous latest study revision. Refresh before proposing an edit.');
  }
  const latest = rowToStudyRevision(rows[0]);
  if (
    latest.study_id !== studyId ||
    !Number.isSafeInteger(latest.revision_num) ||
    latest.revision_num < 1 ||
    latest.status !== rows[0][2]
  ) {
    throw new Error('Invalid study snapshot. Refresh before proposing an edit.');
  }
  return { latest, row: rows[0] };
}

// The active screen can be Step 1 on a copied study with a complete task plan.
// Counts describe saved declarations only. They say nothing about proof or adoption.
function savedDesignCounts(row: (string | null)[]) {
  function count(column: 'metrics_json' | 'claims_matrix_json') {
    const raw = row[STUDY_SPECS_EXPLICIT_COLUMNS.indexOf(column)];
    if (raw === undefined) return null;
    if (!raw) return 0;
    try {
      const parsed: unknown = JSON.parse(raw);
      const items =
        column === 'metrics_json'
          ? parsed
          : parsed && typeof parsed === 'object' && 'rows' in parsed
            ? parsed.rows
            : null;
      return Array.isArray(items) ? items.length : null;
    } catch {
      return null;
    }
  }
  return { saved_metric_count: count('metrics_json'), planned_task_count: count('claims_matrix_json') };
}

// This lookup is for the signed-in reviewer's conversation. Trial prompts and
// task files must never receive the reviewer-only lookup rule or alternative.
function savedCaseNames(study: StudySpecRevision) {
  const rows = study.claims_matrix?.rows;
  if (!Array.isArray(rows)) throw new Error('Missing case list.');
  const slugs = rows.map((row) => row?.task_slug);
  if (slugs.some((s) => typeof s !== 'string' || !STUDY_TASK_SLUG_RE.test(s)) || new Set(slugs).size !== rows.length)
    throw new Error('The saved case names are invalid or ambiguous.');
  return { rows, slugs };
}

function savedCaseView(study: StudySpecRevision, slug?: string, offset?: number) {
  const { rows, slugs } = savedCaseNames(study);
  const revision = { study_id: study.study_id, revision_num: study.revision_num };
  if (offset !== undefined) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > slugs.length) throw new Error('Invalid list offset.');
    const end = offset + 20;
    return {
      ...revision,
      scope: 'Case names in the saved design.',
      case_slugs: slugs.slice(offset, end),
      next_offset: end < slugs.length ? end : null,
    };
  }
  const row = rows.find((r) => r.task_slug === slug);
  if (
    !row ||
    !Array.isArray(row.report_only_metrics) ||
    !row.report_only_metrics.every((n) => typeof n === 'string' && n.trim())
  )
    throw new Error('Missing case or invalid metric links.');
  const catalog = validateMetricTemplates(study.metrics, {
    subjectAllowedExecutables: study.environment?.allowed_cli_executables ?? [],
  });
  if (!catalog.ok) throw new Error('Invalid metric definitions.');
  // Sealing derives the rule from the linked metrics. A read must never
  // silently repair a conflicting saved rule or present both as authoritative.
  // Imported questions form one bound set. Validate the whole set locally,
  // but project only the requested question to the assistant.
  const selected = rows.some((r) => r.protected_answer) ? rows : [row];
  const task = validateClaimsMatrix({ rows: selected }, undefined, catalog.value).rows.find(
    (r) => r.task_slug === slug
  );
  if (!task) throw new Error('Missing saved case.');
  if (task.required_metrics && task.gating_reward_rule !== row.gating_reward_rule)
    throw new Error('The saved rule disagrees with the linked metrics.');
  const required = task.required_metrics ?? catalog.value.filter((m) => m.kind === 'gating').map((m) => m.name);
  const metricDefinitions = (names: string[], gating: boolean) => {
    if (new Set(names).size !== names.length) throw new Error('Duplicate metric link.');
    return names.map((name) => {
      const metric = catalog.value.find((m) => m.name === name && (m.kind === 'gating') === gating);
      if (!metric) throw new Error('Missing or misclassified metric.');
      const { description, direction, range, unit, source, gating_threshold } = metric;
      return { name, description, direction, range, unit, source, gating_threshold };
    });
  };
  return {
    ...revision,
    scope: 'One case in the saved design. This describes intended acceptance criteria. Proof and scores are separate.',
    case: {
      task_slug: task.task_slug,
      work_type: task.work_type,
      prompt_goal: task.prompt_goal,
      gating_reward_rule: task.gating_reward_rule,
      lookup: task.lookup,
      ...(task.protected_answer && {
        answer_type: task.protected_answer.answer_type,
        decimals: task.protected_answer.decimals,
      }),
    },
    required_metrics: metricDefinitions(required, true),
    report_only_metrics: metricDefinitions(task.report_only_metrics, false),
  };
}

async function openCaseRevision(deps: StudyToolDeps) {
  assertValidCatalog(deps.catalog);
  if (!deps.studio || deps.studio === 'new') throw new Error('Open a saved study.');
  const { latest } = await readProposalSnapshot(deps, validateStudyId(deps.studio.studyId));
  if (latest.revision_num !== deps.studio.revision) throw new Error('The open revision has changed.');
  return latest;
}

async function wrapCase(deps: StudyToolDeps, studyId: string, data: ReturnType<typeof savedCaseView>) {
  if (scanTextForSensitiveTerms(canonicalJsonStringify(data), await readDenylistForStudyTools(deps)).length)
    throw new Error('Restricted case data.');
  const result = ok(deps.wrap, `study:${studyId}`, data);
  if (result.content[0].text.includes('\n...[truncated]')) throw new Error('Case exceeds the output limit.');
  return result;
}

// For an explicit question about a named case, read it before asking the
// model to explain it. Never match against files, prior chat or an attachment.
export async function namedCaseContext(deps: StudyToolDeps, message: string): Promise<string> {
  if (!deps.studio || deps.studio === 'new' || deps.taskDraft) return '';
  // Only a complete request naming one subject may be prefetched. Questions
  // with examples, exclusions, multiple subjects or follow-ups go to the tools.
  const text = message.trim().toLowerCase();
  const slug = /^(?:please )?(?:explain|describe) (?:case|task) ([a-z0-9][a-z0-9_-]{0,63})[.!?]?$/.exec(text)?.[1];
  const title =
    /^(?:please )?(?:explain|describe) (?:the |our )?([a-z0-9]+(?: [a-z0-9]+){1,7}) (?:case|task)[.!?]?$/.exec(
      text
    )?.[1];
  if (!slug && !title) return '';
  try {
    const latest = await openCaseRevision(deps);
    const { slugs } = savedCaseNames(latest);
    const matches = slugs.filter((s) =>
      slug
        ? s === slug
        : s
            .replace(/^\d+[-_]/, '')
            .split(/[-_]+/)
            .join(' ') === title
    );
    if (matches.length !== 1) return '';
    const result = await wrapCase(deps, latest.study_id, savedCaseView(latest, matches[0]));
    return result.content[0].text;
  } catch {
    return '';
  }
}

export function createStudyAssistantTools(deps: StudyToolDeps) {
  const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const proposalOnly = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };

  // This tool instance belongs to one SDK query. Only the coordinator
  // may issue a second query after checkpointing a mapping repair.
  let filesSubmitted = false;
  const proposeStudyTaskFiles = tool(
    'propose_study_task_files',
    'Draft files for the one saved task in the current request. Never executes, stages, saves or proves files.',
    studyTaskDraftSchema,
    (args) => {
      if (filesSubmitted)
        return Promise.resolve({
          isError: true,
          content: [{ type: 'text', text: 'This request already received test files. Stop here.' }],
        });
      filesSubmitted = true;
      let screened = false;
      try {
        const draft = deps.taskDraft;
        if (!draft || !deps.onStudyTaskProposal) throw new Error('Open the task drafting action in Studio.');
        const serialized = JSON.stringify(args);
        if (redactSecrets(serialized) !== serialized || scanTextForSensitiveTerms(serialized, draft.denylist).length) {
          throw new Error('Remove sensitive information and draft again using synthetic values.');
        }
        screened = true;
        const corrected = draft.original
          ? correctMapping(draft.original, args, draft.study.metrics?.map((m) => m.name) ?? [])
          : args;
        deps.onStudyTaskProposal(compileStudyTaskFiles(draft.study, draft.slug, corrected, draft.denylist));
        return Promise.resolve(ok(deps.wrap, 'propose_study_task_files', { taskSlug: draft.slug, staged: false }));
      } catch (error) {
        if (screened && error instanceof TaskMappingError) deps.onTaskRejected?.(args);
        else if (screened && error instanceof LookupDraftError) deps.onTaskRejected?.(undefined, 'lookup');
        else if (screened && error instanceof ObservationDraftError) deps.onTaskRejected?.(undefined, 'observation');
        else
          deps.onTaskRejected?.(
            undefined,
            !screened || error instanceof TaskScreeningError
              ? 'screening'
              : error instanceof TaskHookError
                ? 'test_hook'
                : error instanceof TaskLayoutError
                  ? 'layout'
                  : 'invalid'
          );
        return Promise.resolve({
          content: [
            {
              type: 'text',
              text:
                screened && (error instanceof LookupDraftError || error instanceof ObservationDraftError)
                  ? error.message
                  : 'Task files did not pass validation. Use the exact saved metric names and allowed file layout, with synthetic details only.',
            },
          ],
          isError: true,
        });
      }
    },
    { annotations: proposalOnly }
  );

  const getStudyTemplate = tool(
    'get_study_template',
    'Read a versioned Studio example. Use its structure, never its sample facts or access assumptions. Available templates: ' +
      STUDY_TEMPLATE_IDS.join(', '),
    {
      templateId: z.enum(STUDY_TEMPLATE_IDS),
    },
    (args) => {
      const asset = getStudyTemplateAsset(args.templateId);
      if (!asset)
        return Promise.resolve(
          err(deps.wrap, 'get_study_template', new Error(`Unknown templateId: ${args.templateId}`))
        );
      return Promise.resolve(ok(deps.wrap, 'get_study_template', asset));
    },
    { annotations: readOnly }
  );

  const readWorkspaceFileObo = tool(
    'read_workspace_file_obo',
    'Read a single UTF-8 text file (<= 64 KiB) or list entries in a Databricks Git Folder / Workspace path using the signed-in user OBO workspace.workspace:read scope. Blocks traversal, .env/secret files, and binary files.',
    {
      path: z.string().min(1).max(512),
      mode: z.enum(['file', 'list']).default('file'),
    },
    async (args) => {
      try {
        const safePath = assertSafeWorkspacePath(args.path);
        if (args.mode === 'list') {
          const res = await deps.apiCall('GET', '/api/2.0/workspace/list', { path: safePath });
          const objects =
            res && typeof res === 'object' && Array.isArray((res as { objects?: unknown }).objects)
              ? ((res as { objects: Array<Record<string, unknown>> }).objects ?? []).slice(0, 100).map((o) => ({
                  path: typeof o.path === 'string' ? o.path : '',
                  object_type: typeof o.object_type === 'string' ? o.object_type : '',
                  language: typeof o.language === 'string' ? o.language : null,
                }))
              : [];
          return ok(deps.wrap, `workspace:${safePath}`, { path: safePath, entries: objects });
        }

        const exported = await deps.apiCall('GET', '/api/2.0/workspace/export', {
          path: safePath,
          format: 'SOURCE',
        });
        const b64 =
          exported && typeof exported === 'object' && typeof (exported as { content?: unknown }).content === 'string'
            ? (exported as { content: string }).content
            : '';
        if (!b64) {
          throw new Error(`Workspace file ${safePath} returned empty or missing content.`);
        }
        const decoded = Buffer.from(b64, 'base64');
        if (decoded.byteLength > MAX_WORKSPACE_FILE_BYTES) {
          throw new Error(`Workspace file ${safePath} exceeds ${MAX_WORKSPACE_FILE_BYTES} byte cap.`);
        }
        if (decoded.includes(0)) {
          throw new Error(`Refused binary workspace file ${safePath}.`);
        }
        return ok(deps.wrap, `workspace:${safePath}`, {
          path: safePath,
          bytes: decoded.byteLength,
          content: decoded.toString('utf8'),
        });
      } catch (e) {
        return err(deps.wrap, 'read_workspace_file_obo', e);
      }
    },
    { annotations: readOnly }
  );

  const inspectVolumeArtifactObo = tool(
    'inspect_volume_artifact_obo',
    'Inspect a UC Volume directory or artifact (.whl via bounded ZIP central-directory reader extracting *.dist-info/{METADATA,RECORD,entry_points.txt} + README* only with SHA-256; or UTF-8 .md/.json/.yaml/.txt <= 64 KiB) strictly OBO with zero code execution.',
    {
      volumePath: z.string().min(1).max(512),
      mode: z.enum(['inspect', 'list']).default('inspect'),
    },
    async (args) => {
      try {
        assertValidCatalog(deps.catalog);
        const safePath = assertSafeVolumePath(args.volumePath, deps.catalog);
        if (args.mode === 'list') {
          const encoded = safePath
            .split('/')
            .map((seg) => encodeURIComponent(seg))
            .join('/');
          const raw = await deps.apiCall('GET', `/api/2.0/fs/directories${encoded}`);
          const contents =
            raw && typeof raw === 'object' && Array.isArray((raw as { contents?: unknown }).contents)
              ? ((raw as { contents: Array<Record<string, unknown>> }).contents ?? []).slice(0, 100).map((entry) => ({
                  path: typeof entry.path === 'string' ? entry.path : '',
                  name: typeof entry.name === 'string' ? entry.name : '',
                  is_directory: Boolean(entry.is_directory),
                  file_size: typeof entry.file_size === 'number' ? entry.file_size : null,
                }))
              : [];
          return ok(deps.wrap, `volume:${safePath}`, { volumePath: safePath, entries: contents });
        }

        const isZipArchive = safePath.toLowerCase().endsWith('.whl') || safePath.toLowerCase().endsWith('.zip');
        const isRequirements = safePath.endsWith('/requirements.lock');
        if (!isZipArchive && !isRequirements && !ALLOWED_TEXT_EXT_RE.test(safePath)) {
          throw new Error(
            `Unsupported artifact extension for ${safePath}; allowed: .whl, .zip, .md, .json, .yaml, .yml, .txt, .toml.`
          );
        }

        const maxBytes = isZipArchive ? MAX_ZIP_ARCHIVE_BYTES : MAX_TEXT_VOLUME_ARTIFACT_BYTES;
        const bytes = await readVolumeBytesBoundedObo(deps, safePath, maxBytes);

        if (isZipArchive) {
          const parsed = inspectWheelZipBounded(bytes);
          if (!parsed.ok) {
            throw new Error(parsed.error);
          }
          const metadata = Object.entries(parsed.metadataFiles).filter(([path]) =>
            path.endsWith('.dist-info/METADATA')
          );
          const headers = metadata.length === 1 ? metadata[0][1].split(/\r?\n\r?\n/, 1)[0] : '';
          const pkg = /^Name:\s*([A-Za-z0-9_.-]+)\s*$/im.exec(headers)?.[1];
          const version = /^Version:\s*([A-Za-z0-9_.!+-]+)\s*$/im.exec(headers)?.[1];
          const pin =
            pkg && version && safePath.endsWith('.whl') ? `${pkg}==${version} --hash=sha256:${parsed.sha256}` : null;
          return ok(deps.wrap, `volume:${safePath}`, {
            volumePath: safePath,
            artifactKind: 'wheel_zip',
            suggestedWheelPin: pin && !validateByoRequirementsLock(pin).length ? pin : null,
            dependencies: headers
              .split(/\r?\n/)
              .filter((line) => /^Requires-Dist:/i.test(line))
              .map((line) => line.slice(14).trim()),
            installationVerified: false,
            sha256: parsed.sha256,
            archiveBytes: parsed.archiveBytes,
            entryCount: parsed.entryCount,
            entriesPreview: parsed.entriesPreview,
            entriesTruncated: parsed.entriesTruncated,
            totalDecompressedBytes: parsed.totalDecompressedBytes,
            metadataFiles: parsed.metadataFiles,
          });
        }

        const buf = Buffer.from(bytes);
        if (buf.byteLength > MAX_TEXT_VOLUME_ARTIFACT_BYTES) {
          throw new Error(`Volume text artifact exceeds ${MAX_TEXT_VOLUME_ARTIFACT_BYTES} byte cap.`);
        }
        if (buf.includes(0)) {
          throw new Error(`Refused binary volume artifact ${safePath}.`);
        }
        if (isRequirements) {
          const content = buf.toString('utf8');
          if (
            validateByoRequirementsLock(content).length ||
            scanTextForSensitiveTerms(content, await readDenylistForStudyTools(deps)).length
          ) {
            throw new Error('Cannot use this requirements.lock. Check exact versions, hashes and sensitive data.');
          }
          return ok(deps.wrap, `volume:${safePath}`, {
            volumePath: safePath,
            artifactKind: 'requirements_lock',
            sha256: createHash('sha256').update(buf).digest('hex'),
            content,
            installationVerified: false,
          });
        }
        return ok(deps.wrap, `volume:${safePath}`, {
          volumePath: safePath,
          artifactKind: 'text',
          bytes: buf.byteLength,
          content: buf.toString('utf8'),
        });
      } catch (e) {
        return err(deps.wrap, 'inspect_volume_artifact_obo', e);
      }
    },
    { annotations: readOnly }
  );

  const readUploadedSessionSummary = tool(
    'read_uploaded_session_summary',
    'Read metadata for selected active benchmark examples from <catalog>.cap_evals.benchmark_examples strictly OBO.',
    {
      exampleIds: z.array(z.string().min(1).max(128)).max(25).optional(),
      limit: z.number().int().min(1).max(25).default(10),
    },
    async (args) => {
      try {
        assertValidCatalog(deps.catalog);
        // Filter attached examples before the limit so a selection remains readable on a busy workspace.
        const wanted =
          args.exampleIds && args.exampleIds.length > 0 ? new Set(args.exampleIds.map((id) => id.trim())) : null;
        const rows = await deps.runSql(
          `SELECT example_id, source_kind, harness, label, suite_goal, work_type, step_count, created_by, created_at, active
           FROM IDENTIFIER(:tbl)
           WHERE active = true AND (:ids = '[]' OR array_contains(from_json(:ids, 'ARRAY<STRING>'), example_id))
           ORDER BY created_at DESC
           LIMIT 25`,
          { tbl: `${deps.catalog}.cap_evals.benchmark_examples`, ids: JSON.stringify(wanted ? [...wanted] : []) }
        );
        const filtered = rows
          .filter((r) => !wanted || wanted.has(String(r[0] ?? '').trim()))
          .slice(0, args.limit)
          .map((r) => ({
            example_id: r[0] ?? '',
            source_kind: r[1] ?? '',
            harness: r[2] ?? '',
            label: r[3] ?? '',
            suite_goal: r[4] || null,
            work_type: r[5] || null,
            step_count: Number(r[6] ?? 0) || 0,
            created_by: r[7] ?? '',
            created_at: r[8] ?? '',
            active: String(r[9] ?? '').toLowerCase() === 'true',
          }));
        return ok(deps.wrap, 'benchmark_examples', { count: filtered.length, sessions: filtered });
      } catch (e) {
        return err(deps.wrap, 'read_uploaded_session_summary', e);
      }
    },
    { annotations: readOnly }
  );

  // Some model bridges populate every declared property. Listing and reading
  // have separate single-argument schemas so they cannot conflict with one
  // another or with an unrelated read of the metrics or measurement.
  const listArgs = z.strictObject({ caseListOffset: z.number().int().nonnegative() });
  const caseArgs = z.strictObject({ caseSlug: z.string().regex(STUDY_TASK_SLUG_RE) });
  const readCaseSelection = async (name: 'list_study_cases' | 'get_study_case', args: unknown) => {
    try {
      const selected = name === 'list_study_cases' ? listArgs.parse(args) : caseArgs.parse(args);
      const latest = await openCaseRevision(deps);
      return await wrapCase(
        deps,
        latest.study_id,
        'caseSlug' in selected
          ? savedCaseView(latest, selected.caseSlug)
          : savedCaseView(latest, undefined, selected.caseListOffset)
      );
    } catch {
      return err(
        deps.wrap,
        name,
        new Error('Unable to read the requested case from this revision. Check the saved case names in Studio.')
      );
    }
  };
  const listStudyCases = tool(
    'list_study_cases',
    'List up to 20 saved case names in the open study. Start at offset 0. Only fetch another page when next_offset is present.',
    listArgs.shape,
    (args) => readCaseSelection('list_study_cases', args),
    { annotations: readOnly }
  );
  const getStudyCase = tool(
    'get_study_case',
    'Explain one named case in the open study. Read its question, governing rule, source, competing interpretation and linked metric definitions. This describes the design only.',
    caseArgs.shape,
    (args) => readCaseSelection('get_study_case', args),
    { annotations: readOnly }
  );
  const getStudyState = tool(
    'get_study_state',
    'Read Study Studio revision, digests and calibration receipts. Use steps 1–7 to read one saved step. A null value means the step is empty. Use step 10 for progress or verified results. Missing scores and intervals are unknown.',
    {
      studyId: z.string().min(1).max(64),
      step: z.union([z.number().int().min(1).max(7), z.literal(10)]).optional(),
    },
    async (args) => {
      try {
        assertValidCatalog(deps.catalog);
        const studyId = validateStudyId(args.studyId);
        if (Object.keys(args).some((key) => key !== 'studyId' && key !== 'step'))
          throw new Error('Use the saved case tool to ask about one case.');
        if (deps.studio && (deps.studio === 'new' || deps.studio.studyId !== studyId))
          throw new Error('Read only the open study and its current revision.');
        if (deps.evidenceOnly && (!deps.studio || !args.step || args.step > 7))
          throw new Error('On an attachment turn read only a design field in the open study.');
        if (args.step === 10) {
          if (!deps.studio) throw new Error('Open the study to discuss its results.');
          const { latest } = await readProposalSnapshot(deps, studyId);
          if (latest.revision_num !== deps.studio.revision)
            throw new Error('Reload this study before discussing results.');
          // Do not let scores from a previous launch answer a question about the live one.
          const history =
            latest.study_lock_digest && latest.status !== 'archived'
              ? await deps.readLaunchHistory?.().catch(() => {
                  throw new Error('Unable to verify measurement status. Check the study before starting another run.');
                })
              : undefined;
          if (
            history &&
            (history.studyId !== studyId ||
              history.revision !== latest.revision_num ||
              history.studyLockDigest !== latest.study_lock_digest ||
              history.valueCardDigest !== latest.value_card_digest)
          )
            throw new Error('Reload this study before discussing results.');
          const measurement = history?.launches.find((r) => r.kind === 'measurement');
          if (history && (!measurement || unsettledLaunch(history.launches.filter((r) => r !== measurement)))) {
            return ok(deps.wrap, 'study_progress', {
              status: 'unverified',
              trialAccess: history.launches.find((r) => r.access)?.access,
              scope:
                'No confirmed measurement for this account and revision. Check the saved activity before another launch.',
            });
          }
          const progress = async () => {
            const data = {
              studyId,
              revision: latest.revision_num,
              status: measurement?.status,
              runId: measurement?.runId,
              progress: measurement?.measurement,
              trialAccess: measurement?.access,
              stopped: measurement?.stopped?.reason,
              scope:
                'No verified scores for this measurement yet. Round reports describe runner activity only. A retry can still leave missing evidence.',
            };
            if (scanTextForSensitiveTerms(canonicalJsonStringify(data), await readDenylistForStudyTools(deps)).length)
              throw new Error('The measurement contains restricted terms. Review it in Studio.');
            const result = ok(deps.wrap, 'study_progress', data);
            if (result.content[0].text.includes('\n...[truncated]')) throw new Error('Progress unavailable.');
            return result;
          };
          if (measurement && measurement.status !== 'succeeded') return await progress();
          const readout = await readVerifiedStudyResults(deps.runSql, deps.catalog, studyId, latest).catch(() => {
            // Parser and query errors can include fragments of private gate data.
            throw new Error('Unable to verify results. Review the study in Studio.');
          });
          if (
            measurement &&
            (readout.state === 'confirmed_empty' ||
              (readout.state === 'partial' &&
                (!latest.arms_plan || !hasMeasurementRows(readout.runs, 'job-' + measurement.runId, latest.arms_plan))))
          )
            return await progress();
          if (readout.state !== 'partial') return ok(deps.wrap, 'study_results', readout);
          // The projection describes the newest group only. An older matching
          // group among the rows cannot establish the current business result.
          const businessOutcome =
            measurement?.runId && readout.runs[0]?.comparison === 'job-' + measurement.runId
              ? studyResultsResponseV1(latest, readout).results?.businessOutcome
              : undefined;
          const first = readout.runs.find((r) => r.originalReference || r.referenceAfterExclusion);
          const recent = measurement
            ? readout.runs.filter((r) => r.comparison === 'job-' + measurement.runId)
            : readout.runs.slice(0, 4);
          if (first && !recent.includes(first)) recent.push(first);
          for (const r of recent) {
            const labels = [r.runId, r.comparison, r.verdict, r.evidence?.arm, r.pair?.reference, r.pair?.candidate];
            if (labels.some((name) => name !== undefined && !isSafeObservedName(name)))
              throw new Error('The readout contains unsafe labels. Review it in Studio.');
          }
          const summary = {
            studyId,
            revision: latest.revision_num,
            baselineOnly: Boolean(latest.arms_plan?.baseline_only),
            totalRuns: readout.runs.length,
            ...(businessOutcome && { businessOutcome }),
            trialAccess: measurement?.access,
            ...(measurement && { selectedMeasurement: 'job-' + measurement.runId }),
            scope:
              'At most four recent runs and the first valid reference. A metric mean cannot prove every task met a requirement. ' +
              'When noPriorBaseline is true, incomplete means only that current lacks a historical comparison. ' +
              'A startupFailure means all recorded attempts including retries stopped before agent execution. No score exists for that setup. ontology_discovery means the runner could not verify the required tools. Check discovery as the trial identity before retesting. ' +
              'In pairedComparison, delta measures candidate minus current in the same launch. Bounds are null when an interval cannot be estimated. ' +
              (recent.some((r) => r.observedSetup?.readerPairRevision === latest.revision_num)
                ? 'A matching readerPairRevision verifies distinct readers with the same runtime and read-only Ontology tools configured. It does not establish which data the agent retrieved. '
                : '') +
              'Setup names over four entries are withheld. Configuration does not prove use. MCP calls do not identify a completed answer. Search and asset counts can overlap. Maximum possible lift is 1 minus the paired baseline rate.',
            guidedLookups: latest.claims_matrix?.rows.filter((row) => row.lookup).length,
            runs: recent.map((r) => ({
              runId: r.runId,
              comparison: r.comparison,
              setup: setupSummary(r.observedSetup),
              originalReference: Boolean(r.originalReference),
              ...(r.referenceAfterExclusion
                ? {
                    referenceWarning:
                      'An earlier run is ineligible. This is the earliest eligible result, not the original reference.',
                  }
                : {}),
              verdict: r.verdict,
              estimatedCostUsd: r.costUsd,
              arm: r.observedSetup?.noPriorBaseline ? 'current' : r.evidence?.arm,
              meanTaskPassRate: r.evidence?.passRate,
              pairedComparison: pairedComparison(r.evidence),
              observedTasks: r.evidence?.tasks.length,
              referenceMetrics: r.referenceMetrics,
              comparisonMetrics: r.comparisonMetrics,
              ...(r.pair
                ? {
                    lockedPair: {
                      reference: r.pair.reference,
                      candidate: r.pair.candidate,
                      verdict: r.pair.verdict,
                      delta: r.pair.delta,
                      tasks: r.pair.tasks,
                      low: r.pair.low,
                      high: r.pair.high,
                    },
                  }
                : {}),
            })),
          };
          if (scanTextForSensitiveTerms(canonicalJsonStringify(summary), await readDenylistForStudyTools(deps)).length)
            throw new Error('The readout contains restricted terms. Review it in Studio.');
          const result = ok(deps.wrap, 'study_results', summary);
          if (result.content[0].text.includes('\n...[truncated]'))
            throw new Error('Review the full results in Studio.');
          return result;
        }
        if (args.step !== undefined) {
          const field = INTERVIEW_FIELDS[args.step - 1];
          if (!field) throw new Error('Choose a study step from 1 to 7.');
          const { latest, row } = await readProposalSnapshot(deps, studyId);
          if (deps.studio && latest.revision_num !== deps.studio.revision)
            throw new Error('The open revision has changed. Reload the study before reading it.');
          const column = STUDY_SPECS_EXPLICIT_COLUMNS.indexOf(`${field}_json`);
          const raw = row[column];
          if (raw === undefined) throw new Error('The saved study step is missing from the study snapshot.');
          let value: unknown = null;
          if (raw) {
            try {
              value = JSON.parse(raw) as unknown;
            } catch {
              throw new Error('The saved study step is unreadable. Check it in Studio before editing.');
            }
            if (!value || typeof value !== 'object' || Array.isArray(value) !== (field === 'metrics')) {
              throw new Error('Unexpected saved study step format. Check it in Studio before editing.');
            }
            const denylist = await readDenylistForStudyTools(deps);
            if (scanTextForSensitiveTerms(canonicalJsonStringify(value), denylist).length) {
              throw new Error('G6 blocked the saved study step. Review sensitive fields in Studio.');
            }
          }
          // Return the setup constraints without copying another step's free text into the model context.
          const card = latest.value_card;
          const setupContext =
            args.step === 7
              ? {
                  measurement: card?.claims?.length ? (isBaselineCard(card) ? 'baseline' : 'comparison') : null,
                  planned_attempts: Number.isSafeInteger(card?.planned_attempts) ? card?.planned_attempts : null,
                  custom_runtime: Boolean(latest.subject?.byo_runtime),
                  ...(latest.purpose_brief?.execution ? { requested: latest.purpose_brief.execution } : {}),
                }
              : null;
          if (
            setupContext?.requested &&
            scanTextForSensitiveTerms(
              canonicalJsonStringify(setupContext.requested),
              await readDenylistForStudyTools(deps)
            ).length
          )
            throw new Error('Review restricted setup fields before continuing.');
          const result = ok(deps.wrap, `study:${studyId}`, {
            ...(setupContext ? { setup_context: setupContext } : {}),
            study_id: studyId,
            revision_num: latest.revision_num,
            status: latest.status,
            step: args.step,
            ...savedDesignCounts(row),
            field,
            value,
          });
          if (result.content[0].text.includes('\n...[truncated]')) {
            throw new Error('This step exceeds the assistant output limit. Review it in Studio before editing.');
          }
          return result;
        }
        if (deps.studio) throw new Error('Choose a field of the open revision or request its results.');
        const cols = STUDY_SPECS_EXPLICIT_COLUMNS.join(', ');
        let rows: string[][];
        try {
          rows = await deps.runSql(
            `SELECT ${cols}
             FROM IDENTIFIER(:tbl)
             WHERE study_id = :study_id
             QUALIFY row_number() OVER (PARTITION BY study_id ORDER BY revision_num DESC, created_at DESC) = 1`,
            { tbl: `${deps.catalog}.${STUDY_SPECS_TABLE}`, study_id: studyId }
          );
        } catch {
          rows = await deps.runSql(
            `SELECT ${cols}
             FROM IDENTIFIER(:tbl)
             WHERE study_id = :study_id
             QUALIFY row_number() OVER (PARTITION BY study_id ORDER BY revision_num DESC, created_at DESC) = 1`,
            { tbl: `${deps.catalog}.${STUDY_SPECS_LOCKED_VIEW}`, study_id: studyId }
          );
        }
        if (rows.length === 0) {
          return ok(deps.wrap, `study:${studyId}`, { found: false, studyId });
        }
        const row = rows[0];
        const calRows = await deps
          .runSql(
            `SELECT calibration_id, value_card_digest, study_lock_digest, suite_digest,
                    known_answer_fp_upper_bound, aa_verdict, known_bad_verdict, overall_trust_status, recorded_at
             FROM IDENTIFIER(:tbl)
             WHERE study_id = :study_id
             ORDER BY recorded_at DESC
             LIMIT 10`,
            { tbl: `${deps.catalog}.${STUDY_CALIBRATION_TABLE}`, study_id: studyId }
          )
          .catch((e: unknown) => {
            if (
              classifyDatabricksError(e) === 'not_found' &&
              /TABLE_OR_VIEW_NOT_FOUND|study_calibration_v1/i.test(errorMessage(e))
            ) {
              return [] as string[][];
            }
            throw e;
          });
        return ok(deps.wrap, `study:${studyId}`, {
          found: true,
          study_id: row[0] ?? studyId,
          revision_num: Number(row[1] ?? 0) || 0,
          status: row[2] ?? 'draft',
          current_step: Number(row[3] ?? 1) || 1,
          ...savedDesignCounts(row),
          value_card_digest: row[9] || null,
          study_lock_digest: row[16] || null,
          calibrations: calRows.map((c) => ({
            calibration_id: c[0] ?? '',
            value_card_digest: c[1] ?? '',
            study_lock_digest: c[2] ?? '',
            suite_digest: c[3] ?? '',
            known_answer_fp_upper_bound: c[4] ? Number(c[4]) : null,
            aa_verdict: c[5] || null,
            known_bad_verdict: c[6] || null,
            overall_trust_status: c[7] || 'fail',
            recorded_at: c[8] ?? '',
          })),
        });
      } catch (e) {
        // SQL, Files and Job errors may quote private records. Even a failure
        // before the progress lookup must only return fixed text to the model.
        return err(
          deps.wrap,
          'get_study_state',
          args.step === 10 ? new Error('Unable to verify this measurement. Review the full results in Studio.') : e
        );
      }
    },
    { annotations: readOnly }
  );

  const proposeStudyStep = tool(
    'propose_study_step',
    'Propose validated JSON for one Studio step. Steps are 1 (new chat only, subject with example_ids, subject_kind and subject_ref), 2 (Purpose Brief), 3 (Value Card), 4 (Metric Catalog), 5 (Claims Matrix), 6 (Environment & BYO Runtime Pin), 7 (Arms). ' +
      ' For a new workflow include design inside the Step 1 payload. ' +
      STUDY_DESIGN_GUIDE +
      ' ' +
      STEP_4_GUIDE +
      ' Runs server-side G1/G2/G3/G4/G6 and BYO validation. Never writes, approves, applies or launches.',
    {
      studyId: z.string().min(1).max(64),
      step: z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5), z.literal(6), z.literal(7)]),
      payloadJson: z.string().min(2).max(65_536),
    },
    async (args) => {
      try {
        assertValidCatalog(deps.catalog);
        deps.visibleDraft?.begin(args.studyId.trim(), args.step);
        const studyId = validateStudyId(args.studyId);
        if (args.step === 1) {
          if (deps.studio !== 'new' || !deps.onStudyIntake) throw new Error('Start a new study in Studio first.');
          await verifyApproverObo(deps.runSql, deps.workspaceId, deps.target);
          let raw: unknown;
          try {
            raw = JSON.parse(args.payloadJson) as unknown;
          } catch {
            throw new Error('Step 1 requires valid JSON.');
          }
          if (
            !raw ||
            typeof raw !== 'object' ||
            Array.isArray(raw) ||
            Object.keys(raw).some(
              (k) => !['example_ids', 'subject_kind', 'subject_ref', 'byo_runtime', 'design'].includes(k)
            )
          ) {
            throw new Error('Invalid Step 1 subject fields.');
          }
          const subject = validateStudySubject(raw);
          if (deps.selectedExampleIds) {
            const selected = deps.selectedExampleIds;
            if (subject.example_ids.some((id) => !selected.includes(id)))
              throw new Error('Use only the attached session examples. Omit any other IDs.');
            // A model may omit entries. Only the signed-in user's verified
            // selection can bind a new proposal to registered examples.
            subject.example_ids = [...selected];
            if (selected.length) subject.example_source = 'summary';
          }
          if (!subject.example_ids.length && !subject.subject_ref)
            throw new Error('Describe the workflow or supply an example.');
          if (subject.byo_runtime && subject.subject_kind !== 'byo_agent_runtime')
            throw new Error('Use the custom runtime type.');
          const proposal: StudyIntakeProposal = { studyId, subject, persisted: false };
          if (subject.subject_kind === 'workflow' && !('design' in raw))
            throw new Error(
              'Include the complete workflow design with business_outcome, checks and tasks in one proposal.'
            );
          if ('design' in raw) {
            if (subject.subject_kind !== 'workflow' || subject.byo_runtime)
              throw new Error('A combined design is only available for workflow studies.');
            const input = deps.studyQuestions
              ? bindQuestions(raw.design, deps.studyQuestions)
              : (deps.visibleDraft?.prepare(raw.design) ?? raw.design);
            proposal.design = compileStudyDesign(input, subject, {
              published: deps.published,
              requireBusinessOutcome: !deps.visibleDraft || deps.visibleDraft.hasBusinessOutcome,
              previousTarget: deps.visibleDraft?.previousTarget,
              customerMessage: deps.customerMessage,
            });
            if (deps.studyQuestions) {
              const source = deps.studyQuestions;
              proposal.design.claims_matrix.rows.forEach((r, i) => {
                r.protected_answer = source.questions[i].protected_answer;
                r.question_digest = questionDigest(r.prompt_goal, r.protected_answer);
              });
              proposal.design.purpose_brief.out_of_scope.push(
                `This first readout measures ${source.questions.length} of ${source.total} original questions. It excludes alternative phrasings and controls. The result cannot establish coverage outside the selected questions or prove the data snapshots are equivalent.`
              );
            }
          }
          const serialized = canonicalJsonStringify(proposal);
          if (
            findProductivityClaimViolations(serialized).length ||
            scanTextForSensitiveTerms(serialized, await readDenylistForStudyTools(deps)).length
          ) {
            throw new Error('Review the proposed outcome and remove sensitive terms before continuing.');
          }
          const existing = await deps.runSql(
            'SELECT study_id FROM IDENTIFIER(:tbl) WHERE study_id = :study_id LIMIT 1',
            { tbl: `${deps.catalog}.${STUDY_SPECS_TABLE}`, study_id: studyId }
          );
          if (existing.length) throw new Error('This study ID already exists. Choose another ID.');
          deps.onStudyIntake(proposal);
          // Only the client needs the full preview. Don't send a potentially truncated design back to the model.
          return ok(
            deps.wrap,
            'propose_study_step',
            proposal.design
              ? {
                  studyId,
                  persisted: false,
                  checkCount: proposal.design.metrics.length,
                  taskCount: proposal.design.claims_matrix.rows.length,
                  review: reviewStudyQuality(proposal.design),
                }
              : proposal
          );
        }
        if (deps.studio === 'new' || (deps.studio && deps.studio.studyId !== studyId)) {
          throw new Error('Propose edits only for the open study.');
        }
        const { latest } = await readProposalSnapshot(deps, studyId);
        if (deps.studio && deps.studio.revision !== latest.revision_num) {
          throw new Error('The open study revision changed. Reload the study before proposing edits.');
        }
        if (args.step === 3 && latest.status !== 'draft') {
          throw new Error('Value Card is locked and cannot be modified (G1).');
        }
        if (args.step >= 4 && latest.status !== 'draft' && latest.status !== 'card_locked') {
          throw new Error('Study lock is sealed and cannot be modified (G1).');
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(args.payloadJson) as unknown;
        } catch {
          throw new Error('payloadJson must be valid JSON.');
        }

        const allowedKeys: Record<Exclude<StudyStepProposal['step'], 4>, readonly string[]> = {
          2: [
            'summary',
            'citations',
            'pillars',
            'out_of_scope',
            'discovered_graders',
            'byo_execution_brief',
            'execution',
          ],
          3: ['claims', 'non_productivity_caveat', 'planned_attempts', 'business_outcome'],
          5: ['suite_name', 'rows'],
          6: [
            'mode',
            'base_image',
            'image_slug',
            'change_id',
            'artifact_registry_uri',
            'allowed_cli_executables',
            'byo_runtime_pin',
          ],
          7: [
            'job_key',
            'ontology_domain',
            'shipped_components',
            'attempts',
            'n_concurrent',
            'current_model',
            'reasoning_effort',
            'arms',
            'estimated_cost_usd',
            'mde_note',
            'report_pair',
            'baseline_only',
          ],
        };
        const compactChecks = args.step === 4 && !Array.isArray(parsed);
        let taskDraft: unknown;
        if (args.step === 4) {
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'tasks' in parsed) {
            if (
              !deps.studio ||
              deps.studio.step !== 4 ||
              latest.metrics?.length ||
              latest.claims_matrix?.rows.length ||
              latest.subject.byo_runtime
            )
              throw new Error('Keep previously saved tasks and metrics. Propose an edit to just one section.');
            const { tasks, ...checks } = parsed;
            taskDraft = tasks;
            parsed = checks;
          }
          if (!Array.isArray(parsed)) parsed = expandStep4Checks(parsed);
        } else {
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error(`Step ${args.step} payload must be a JSON object.`);
          }
          const keys = allowedKeys[args.step];
          const unknownKeys = Object.keys(parsed).filter((key) => !keys.includes(key));
          if (unknownKeys.length > 0) {
            throw new Error(`Unknown Step ${args.step} payload fields: ${unknownKeys.join(', ')}.`);
          }
        }

        const base = {
          proposalKind: 'study_step_proposal' as const,
          studyId,
          expectedRevision: latest.revision_num,
          persisted: false as const,
          guardrailsChecked: ['G1', 'G2', 'G3', 'G4', 'G6'],
        };
        let proposal: StudyStepProposal;
        if (args.step === 2) {
          proposal = {
            ...base,
            step: 2,
            field: 'purpose_brief',
            before: latest.purpose_brief,
            payload: validatePurposeBrief(parsed),
          };
        } else if (args.step === 3) {
          const savedOutcome = latest.value_card?.business_outcome;
          const check = validateStudyCardInput(
            savedOutcome && parsed && typeof parsed === 'object'
              ? { business_outcome: savedOutcome, ...parsed }
              : parsed
          );
          if (!check.ok) throw new Error(`G1/G2 validation failed: ${check.errors.join(' ')}`);
          if (
            savedOutcome &&
            canonicalJsonStringify(savedOutcome.primary_cases) !==
              canonicalJsonStringify(check.value.business_outcome?.primary_cases)
          )
            throw new Error(
              'Keep the same primary cases when revising the wording. Review scope changes in the design.'
            );
          if (check.value.business_outcome)
            check.value.business_outcome = reviewedOutcome(
              check.value.business_outcome,
              savedOutcome?.target_percent,
              deps.customerMessage
            );
          proposal = { ...base, step: 3, field: 'value_card', before: latest.value_card, payload: check.value };
        } else if (args.step === 4) {
          const check = validateMetricTemplates(parsed, {
            subjectAllowedExecutables: latest.environment?.allowed_cli_executables ?? [],
          });
          if (!check.ok) throw new Error(`G3/G4 validation failed: ${check.errors.join(' ')}`);
          proposal = { ...base, step: 4, field: 'metrics', before: latest.metrics, payload: check.value };
          if (taskDraft !== undefined) {
            proposal.proposedTasks = {
              ...compileRemainingDesign(taskDraft, check.value, latest),
              suite_name: `envs/${deps.target}/suites/${studyId}.yaml`,
            };
          }
        } else if (args.step === 5) {
          const matrix = validateClaimsMatrix(
            parsed,
            latest.value_card ? new Set(latest.value_card.claims.map((claim) => claim.claim_id)) : undefined,
            latest.metrics ?? undefined,
            deps.studio && !latest.claims_matrix?.rows.length ? 'new_proposal' : 'draft'
          );
          if (deps.studio && !matrix.suite_name)
            matrix.suite_name = latest.claims_matrix?.suite_name ?? `envs/${deps.target}/suites/${studyId}.yaml`;
          if (deps.studio && latest.subject.example_source === 'summary' && !latest.claims_matrix?.rows.length)
            matrix.rows = matrix.rows.map((row) =>
              row.origin === 'from_session' ? { ...row, origin: 'uploaded' } : row
            );
          proposal = {
            ...base,
            step: 5,
            field: 'claims_matrix',
            before: latest.claims_matrix,
            payload: matrix,
          };
        } else if (args.step === 6) {
          proposal = {
            ...base,
            step: 6,
            field: 'environment',
            before: latest.environment,
            payload: validateEnvironmentSpec(parsed),
          };
        } else {
          const plan = validateArmsPlan(parsed, deps.catalog);
          if (
            plan.job_key === 'cap_harbor_codex' &&
            !latest.arms_plan &&
            !plan.current_model &&
            !plan.arms.some((arm) => arm.kind === 'command' || (arm.agent && arm.agent !== 'codex'))
          ) {
            const defaults = codexDefaults(deps.published);
            if (defaults) Object.assign(plan, defaults);
          }
          proposal = {
            ...base,
            step: 7,
            field: 'arms_plan',
            before: latest.arms_plan,
            payload: validateArmsPlan(plan, deps.catalog),
          };
          const modeError =
            studyModeError(latest.value_card, proposal.payload) ?? studioSetupError(latest, proposal.payload);
          if (modeError) throw new Error(modeError);
        }

        const serialized = canonicalJsonStringify(proposal.payload);
        if (canonicalJsonStringify(proposal.before) === serialized) {
          throw new Error('Proposal does not change the saved study step.');
        }
        const g2Hits = findProductivityClaimViolations(
          proposal.proposedTasks ? canonicalJsonStringify([proposal.payload, proposal.proposedTasks]) : serialized
        );
        if (g2Hits.length > 0) {
          throw new Error(`Blocked by G2 non-productivity guardrail: ${g2Hits[0].reason}`);
        }
        const denylist = await readDenylistForStudyTools(deps);
        // The review card includes the stored before-value. Recheck it against the current denylist too.
        const g6Hits = scanTextForSensitiveTerms(canonicalJsonStringify(proposal), denylist);
        if (g6Hits.length > 0) {
          throw new Error(
            `Blocked by G6 sensitive-term / PII guardrail (${Array.from(new Set(g6Hits.map((h) => h.label))).join(', ')}).`
          );
        }

        if (compactChecks && latest.metrics?.length) {
          throw new Error('A metric catalog already exists. Use the full metrics array and preserve unchanged checks.');
        }
        const result = ok(deps.wrap, 'propose_study_step', proposal);
        deps.onStudyProposal?.(proposal);
        return result;
      } catch (e) {
        return err(deps.wrap, 'propose_study_step', e);
      }
    },
    { annotations: proposalOnly }
  );

  const proposeStageByoStudyConfig = tool(
    'propose_stage_byo_study_config',
    'Propose staging customer BYO agent config, driver, hash-pinned requirements.lock, Claude drop-ins (dropins/5[6-9]-*.json excluding 56-trial-attribution.json), Claude subagents (subagents/*.md), or instructions/CLAUDE.md strictly OBO into P3-3 flat 1-slug cap_evals.study_config paths (<studyId>-<bundleSlug>). Runs full-file secret/denylist scan and lockfile validation BEFORE signing an HMAC click-to-confirm card with per-file SHA-256 previews. Performs ZERO writes until human approver confirms.',
    {
      studyId: z.string().min(1).max(64),
      bundleSlug: z.string().min(1).max(48),
      files: z
        .array(
          z.object({
            relPath: z.string().min(1).max(160),
            content: z.string().min(1).max(65_536),
          })
        )
        .min(1)
        .max(32),
      note: z.string().max(400).optional(),
    },
    async (args) => {
      try {
        assertValidCatalog(deps.catalog);
        if (!deps.proposeDraft) {
          throw new Error('Draft confirmation store is unavailable for propose_stage_byo_study_config.');
        }
        const denylist = await readDenylistForStudyTools(deps);
        const prepared = validateAndPrepareByoStudyConfigStage({
          catalog: deps.catalog,
          studyId: args.studyId,
          bundleSlug: args.bundleSlug,
          files: args.files,
          denylistTerms: denylist,
        });

        const proposal = await deps.proposeDraft({
          action: 'stage_byo_study_config',
          displayAction: 'stage_byo_study_config',
          changeId: `byo-${prepared.studyId}-${prepared.bundleSlug}`.slice(0, 64),
          summary: `Stage ${prepared.overlayFiles.length} governed BYO study_config file(s) to ${prepared.rootVolumePath}`,
          touchesAccess: false,
          params: {
            studyId: prepared.studyId,
            bundleSlug: prepared.bundleSlug,
            rootVolumePath: prepared.rootVolumePath,
            fileCount: prepared.overlayFiles.length,
            ...(args.note?.trim() ? { note: args.note.trim() } : {}),
          },
          overlayFiles: prepared.overlayFiles,
          caveats: [
            `Writes strictly OBO as the signed-in approver into ${prepared.rootVolumePath} (never committed to git; non-approvers receive HTTP 403 with zero SP fallback).`,
            'Requires human click-to-confirm; never approves, applies, launches Harbor runs, or pushes container images.',
          ],
        });

        return ok(deps.wrap, 'propose_stage_byo_study_config', {
          proposal,
          preview: prepared.resultPreview,
        });
      } catch (e) {
        return err(deps.wrap, 'propose_stage_byo_study_config', e);
      }
    },
    { annotations: proposalOnly }
  );

  return [
    getStudyTemplate,
    readWorkspaceFileObo,
    inspectVolumeArtifactObo,
    readUploadedSessionSummary,
    getStudyState,
    proposeStudyStep,
    proposeStageByoStudyConfig,
    proposeStudyTaskFiles,
    listStudyCases,
    getStudyCase,
  ];
}
