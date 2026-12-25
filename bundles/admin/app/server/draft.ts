// Option A deterministic change-set drafting routes (cap-draft-change):
// - POST /api/cc/draft/adopt            -> one-click Step 5 benchmark adoption
// - POST /api/cc/draft/promote-baseline -> one-click Evals baseline promotion
// - GET  /api/cc/draft/runs/:run        -> OBO-gated run watcher scoped strictly to cap-draft-change
// - GET  /api/cc/draft/changes/:changeId/runs/:run -> read-only Studio installation status
//
// Identity & grant boundaries:
// - Every route gates strictly inside asUser(req, ...) first (SELECT current_user() + readInstallRecord +
//   OBO table verification). Never falls back to the app's SP when OBO fails or identity is null.
// - `by`, `base_release`, and `installed_digest` are populated strictly from OBO reads, NEVER from request bodies.
// - Launching and reading cap-draft-change runs uses cap-admin's SP (CAN_MANAGE_RUN via cap-benchmark-runners-<env>),
//   strictly scoped to the single Job named `cap-draft-change` with zero secret parameters.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Application, Request, Response } from 'express';
import { AGENT_NATIVE_OWNERSHIP_SPEC } from '../shared/agent-native-ownership';
import { MAX_BATCH_IMPORT_TASKS } from '../shared/benchmark-types';
import { canonicalJsonStringify } from '../shared/study-types';
import { loadPricesAsUser } from './benchmarks';
import { isValidChangeId, runParams, runState, stepsOf, type Step } from './change-binding';
import {
  ADMIN_ONLY_MODEL_SERVICES,
  ALLOWED_CODING_AGENTS,
  EVAL_ONLY_MODEL_SERVICES,
  HARNESS_SETTING_KEYS,
  InputEditError,
  KIT_DEFAULT_MODEL_SERVICES,
  MAX_EDITS_BYTES,
  MAX_SKILL_EDITS_BYTES,
  MAX_EDITS_OPS,
  MAX_MCP_SERVER_FQN_LEN,
  MCP_SERVER_FQN_RE,
  SERVICE_SHORT_NAME_RE,
  SKILL_FQN_RE,
  applyDraftSkillVersionAndDiff,
  applyEditCodingAgentConfigAndDiff,
  applyEditInputsAndDiff,
  applyOfferSystemAiModelAndDiff,
  applySetHarnessModelsAndDiff,
  findForbiddenUnicodeChar,
  parseDraftSkillVersionJson,
  parseEditCodingAgentConfigJson,
  parseEditInputsJson,
  parseOfferSystemAiModelJson,
  parseSetHarnessModelsJson,
  readInstalledInputsObo,
  type DraftSkillVersionPayload,
  type EditCodingAgentConfigOp,
  type EditInputsFile,
  type EditInputsOp,
  type HarnessSettingKey,
  type OfferSystemAiModelPayload,
  type SetHarnessModelsPayload,
  type SmartDefaultsTier,
  applyEditEvalSuiteAndDiff,
  applyEditPricesAndDiff,
  buildToggledEvalSuitePayload,
  parseEditEvalSuiteJson,
  SUITE_NAME_RE,
  parseEditPricesJson,
  type EditEvalSuitePayload,
  type PriceEditOp,
  DIRECT_SYSTEM_AI_MODEL_RE,
  ENV_NAME_RE,
  buildAddModelServiceOps,
  collectApprovedRollbackSystemAiRefs,
  parseAddModelServiceJson,
  parseJsonStrict,
  parsePlainKitYaml,
  parseRollbackPartJson,
  sha256Hex,
  STAGING_ID_RE,
  strictEqual,
  validateRollbackPartPayload,
  type AddModelServicePayload,
  type RollbackPartPayload,
} from './input-edits';
import {
  PLAIN_CATALOG_RE,
  classifyDatabricksError,
  databricksRequest,
  installRecordPath,
  nextActionForPermission,
  readInstallRecord,
  runSqlStatement,
  type ApiCall,
  type AsUser,
  type SqlRunner,
} from './install-record';
import { errorMessage, type KitEnv } from './kit';
import {
  prepareDraftEnvironmentImageDraft,
  validateDraftEnvironmentImageInput,
  type ValidatedDraftEnvironmentImageInput,
} from './image-pin';
import { verifySystemAiDestinationModelExists } from './system-ai-models';
import {
  auditExternalNames,
  buildUncheckedExternalNameWarnings,
  extractKitYamlExternalNameDiff,
} from './external-name-audit';
import {
  BENCHMARK_JOB_BYTES,
  DRAFT_EXPIRED_ERROR,
  DraftConfirmStore,
  benchmarkJobParameters,
  isCompactBenchmarkBatch,
} from './assistant/draft-confirm';
import { StagedSkillStore, cleanupStagedSkillFilesObo, type StagedSkillRecord } from './skills-staging';
import { Refused, makeDefaultOboVolumeReader, type TaskVolumeReader } from './benchmarks';
import { StagedTaskStore, TASK_SAFE_ID_RE, parseActiveEvalSuiteFromKitYaml } from './tasks-staging';
import {
  SKILL_ROLLOUT_CAVEATS,
  SKILL_UC_PUBLISH_NOTICE,
  buildSkillPublishCommands,
  HARNESS_SETTING_UNTESTED_WARNING,
  HARNESS_TRACING_METASTORE_WARNING,
  MCP_ADD_WARNINGS,
  MCP_KILL_MDM_CAVEAT,
  OFFER_SYSTEM_AI_WARNINGS,
  SMART_DEFAULTS_ACCOUNT_ADMIN_WARNING,
  type AssistantDraftAction,
  type InputEditDiffLine,
  type PendingDraftProposal,
  type PreviousSkillVersionDiff,
  type SkillOverlayFilePreview,
} from '../shared/assistant-types';
import type { DraftRunStatusResponse, DraftStartResponse } from '../shared/draft-types';
import {
  MODEL_SERVICE_ROLLBACK_ROUTING_NOTE,
  UPGRADE_NOT_FINISHED_NOTE,
  escapeVisibleUnicode,
  formatFallbackCompatibilityAckLabel,
} from '../shared/parts-types';

type Json = Record<string, unknown>;

export const DRAFT_JOB_NAME = 'cap-draft-change';
const ACTIVE_STATES = ['QUEUED', 'PENDING', 'RUNNING', 'BLOCKED', 'TERMINATING', 'WAITING'];

export const SHA256_RE = /^[0-9a-f]{64}$/;
export const NUMERIC_RUN_ID_RE = /^[0-9]{1,30}$/;
export const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const WORK_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$/;
export const EVAL_RUN_ID_RE = /^job-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const MARGIN_RE = /^\d+(?:\.\d+)?$/;
const SAFE_CHANGE_URL_RE = /^\/change-sets\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_AUDIT_TEXT = 500;

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

export interface SuggestedDestinationModel {
  field: 'primary' | 'fallback';
  service: string;
  destinationModel: string;
}

export class DraftRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly nextAction: string,
    readonly suggestedModel?: SuggestedDestinationModel
  ) {
    super(message);
  }
}

export function hasPathMeta(value: string): boolean {
  return value === '.' || value === '..' || value.includes('..') || value.includes('/') || value.includes('\\');
}

export function sanitizeAuditText(
  raw: unknown,
  label: string,
  required = false
): { ok: true; value: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    if (required) return { ok: false, error: `${label} is required` };
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `${label} must be a string` };
  }
  let out = '';
  for (const ch of raw) {
    if (ch === '\t' || ch === '\n' || ch === '\r') {
      out += ' ';
    } else if (findForbiddenUnicodeChar(ch) !== null) {
      // Strip all Cc, Cf, Co, U+2028, U+2029, and Tag (U+E0000-U+E007F) characters from audit text.
    } else {
      out += ch;
    }
  }
  const cleaned = out.trim();
  if (cleaned.length > MAX_AUDIT_TEXT) {
    return { ok: false, error: `${label} must be at most ${MAX_AUDIT_TEXT} characters` };
  }
  if (required && cleaned.length === 0) {
    return { ok: false, error: `${label} is required and cannot be empty` };
  }
  return { ok: true, value: cleaned };
}

function validateChangeIdField(raw: unknown): string | null {
  if (typeof raw !== 'string') return 'changeId must be a string';
  if (hasPathMeta(raw)) {
    return "changeId contains forbidden path characters ('.', '..', '/', '\\')";
  }
  if (!isValidChangeId(raw)) {
    return "changeId must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ with no '..'";
  }
  return null;
}

function validateSafeIdField(raw: unknown, label: string): string | null {
  if (typeof raw !== 'string') return `${label} must be a string`;
  if (hasPathMeta(raw) || raw.includes('.')) {
    return `${label} contains forbidden path characters ('.', '..', '/', '\\')`;
  }
  if (!SAFE_ID_RE.test(raw)) {
    return `${label} must match ^[a-z0-9][a-z0-9_-]{0,63}$`;
  }
  return null;
}

function validateWorkTypeField(raw: unknown): string | null {
  if (typeof raw !== 'string') return 'workType must be a string';
  const trimmed = raw.trim();
  if (!trimmed) return 'workType is required';
  if (hasPathMeta(trimmed) || trimmed.includes('.')) {
    return "workType contains forbidden path characters ('.', '..', '/', '\\')";
  }
  if (!WORK_TYPE_RE.test(trimmed)) {
    return 'workType must match ^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}$';
  }
  return null;
}

function validateMarginField(raw: unknown): { ok: true; value: string } | { ok: false; error: string } {
  const s = raw === undefined || raw === null || raw === '' ? '0.10' : typeof raw === 'string' ? raw.trim() : '';
  if (!MARGIN_RE.test(s)) {
    return { ok: false, error: 'margin must be a finite number string between 0 and 1' };
  }
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    return { ok: false, error: 'margin must be a finite number between 0 and 1' };
  }
  return { ok: true, value: s };
}

function validateEvalRunIdField(raw: unknown): string | null {
  if (typeof raw !== 'string') return 'runId must be a string';
  if (hasPathMeta(raw)) {
    return "runId contains forbidden path characters ('.', '..', '/', '\\')";
  }
  if (!EVAL_RUN_ID_RE.test(raw)) {
    return 'runId must match ^job-[A-Za-z0-9._-]{1,64}$';
  }
  return null;
}

function validateDateField(raw: unknown): string | null {
  if (typeof raw !== 'string' || !DATE_RE.test(raw)) {
    return 'acceptedOn must be a valid YYYY-MM-DD date';
  }
  const [yStr, mStr, dStr] = raw.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() + 1 !== m || dt.getUTCDate() !== d) {
    return `acceptedOn (${raw}) is not a valid calendar date`;
  }
  return null;
}

const COVERS_SKILL_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const COVERS_MCP_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const COVERS_HARNESS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MAX_COVERS_ITEMS = 50;

function validateCoversField(
  raw: unknown,
  label: string,
  pattern: RegExp
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: [] };
  }
  const items: unknown[] =
    typeof raw === 'string'
      ? raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : Array.isArray(raw)
        ? raw
        : ['__not_a_list__'];
  if (!Array.isArray(raw) && typeof raw !== 'string') {
    return { ok: false, error: `${label} must be an array of strings` };
  }
  if (items.length > MAX_COVERS_ITEMS) {
    return { ok: false, error: `${label} has ${items.length} entries; max is ${MAX_COVERS_ITEMS}` };
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (typeof item !== 'string') {
      return { ok: false, error: `${label}[${i}] must be a string` };
    }
    const val = item.trim();
    if (!val) {
      return { ok: false, error: `${label}[${i}] cannot be empty` };
    }
    if (val.includes('${') || hasPathMeta(val)) {
      return { ok: false, error: `${label}[${i}] (${JSON.stringify(val)}) contains forbidden template or path syntax` };
    }
    if (!pattern.test(val)) {
      return { ok: false, error: `${label}[${i}] (${JSON.stringify(val)}) does not match ${pattern.source}` };
    }
    if (!seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  }
  return { ok: true, value: out };
}

export interface ValidatedAdoptInput {
  changeId: string;
  primaryExampleId: string;
  genId: string;
  taskRepo: string;
  taskSlug: string;
  suiteName: string;
  workType: string;
  margin: string;
  note: string;
  coversSkills?: string[];
  coversMcpServers?: string[];
  coversHarnesses?: string[];
  overwriteTask?: boolean;
  valueExportPath?: string;
  valuePlanPath?: string;
}

export interface ValidatedPromoteInput {
  changeId: string;
  runId: string;
  acceptedOn: string;
  reason: string;
  note: string;
}

export interface ValidatedEditInputsInput {
  changeId: string;
  editsJson: string;
  note: string;
  expectedInstalledDigest?: string;
  expectedBaseRelease?: string;
}

export interface ValidatedSetHarnessModelsInput {
  changeId: string;
  editsJson: string;
  note: string;
  expectedInstalledDigest?: string;
  expectedBaseRelease?: string;
}

export interface ValidatedEditCodingAgentConfigInput {
  changeId: string;
  editsJson: string;
  note: string;
  expectedInstalledDigest?: string;
  expectedBaseRelease?: string;
}

export interface ValidatedOfferSystemAiModelInput {
  changeId: string;
  editsJson: string;
  note: string;
  expectedInstalledDigest?: string;
  expectedBaseRelease?: string;
}

export interface PreparedOfferSystemAiModelDraft {
  changeId: string;
  payload: OfferSystemAiModelPayload;
  editsJson: string;
  diffLines: InputEditDiffLine[];
  touchesAccess: boolean;
  kitYamlHasComments: boolean;
  isSafetyControl: true;
  requiresRiskAcknowledgement: true;
  warnings: string[];
  baseRelease: string;
  installedDigest: string;
  note: string;
  summary: string;
  newCodingAgentConfigDoc: Record<string, unknown>;
}

export interface ValidatedDraftSkillVersionInput {
  changeId: string;
  editsJson: string;
  note: string;
  expectedInstalledDigest?: string;
  expectedBaseRelease?: string;
}

export interface PreparedDraftSkillVersion {
  changeId: string;
  payload: DraftSkillVersionPayload;
  editsJson: string;
  diffLines: InputEditDiffLine[];
  overlayFiles: SkillOverlayFilePreview[];
  previousVersionDiff: PreviousSkillVersionDiff | null;
  publishNotice: string;
  publishCommands: string[];
  totalOverlayBytes: number;
  targetPath: string | null;
  skillFqn: string | null;
  skillsConfigChanged: boolean;
  caveats: string[];
  touchesAccess: boolean;
  kitYamlHasComments: boolean;
  baseRelease: string;
  installedDigest: string;
  note: string;
  summary: string;
}

export interface ValidatedAddModelServiceInput {
  changeId: string;
  editsJson: string;
  note: string;
  expectedInstalledDigest?: string;
  expectedBaseRelease?: string;
}

export interface ValidatedRollbackPartInput {
  changeId: string;
  editsJson: string;
  note: string;
  expectedInstalledDigest?: string;
  expectedBaseRelease?: string;
}

export interface PreparedEditInputsDraft {
  changeId: string;
  ops: EditInputsOp[];
  editsJson: string;
  diffLines: InputEditDiffLine[];
  touchesAccess: boolean;
  kitYamlHasComments: boolean;
  filesTouched: EditInputsFile[];
  baseRelease: string;
  installedDigest: string;
  note: string;
  summary: string;
  warnings?: string[];
}

export interface PreparedSetHarnessModelsDraft {
  changeId: string;
  payload: SetHarnessModelsPayload;
  editsJson: string;
  diffLines: InputEditDiffLine[];
  touchesAccess: boolean;
  kitYamlHasComments: boolean;
  baseRelease: string;
  installedDigest: string;
  note: string;
  summary: string;
}

export interface PreparedEditCodingAgentConfigDraft {
  changeId: string;
  ops: EditCodingAgentConfigOp[];
  editsJson: string;
  diffLines: InputEditDiffLine[];
  touchesAccess: boolean;
  kitYamlHasComments: boolean;
  isSafetyControl?: boolean;
  warnings?: string[];
  baseRelease: string;
  installedDigest: string;
  note: string;
  summary: string;
  newCodingAgentConfigDoc: Record<string, unknown>;
}

export type DraftValidationResult<T> = { ok: true; value: T } | { ok: false; error: string; nextAction: string };

export interface PreparedAddModelServiceDraft {
  changeId: string;
  payload: AddModelServicePayload;
  editsJson: string;
  diffLines: InputEditDiffLine[];
  touchesAccess: boolean;
  kitYamlHasComments: boolean;
  warnings: string[];
  baseRelease: string;
  installedDigest: string;
  note: string;
  summary: string;
}

export interface PreparedRollbackPartDraft {
  changeId: string;
  payload: RollbackPartPayload;
  editsJson: string;
  diffLines: InputEditDiffLine[];
  touchesAccess: boolean;
  kitYamlHasComments: boolean;
  warnings: string[];
  hasInvisibleUnicode: boolean;
  baseRelease: string;
  installedDigest: string;
  note: string;
  summary: string;
}

const VALUE_INPUT_PATH_RE = /^\/Volumes\/[A-Za-z0-9_]+\/cap_evals\/benchmark_sessions\/.+$/;
const VALUE_INPUT_EXT_RE = /\.(json|yaml|yml)$/i;

function validateOptionalValueInputPath(
  raw: unknown,
  label: string
): { ok: true; value: string | undefined } | { ok: false; error: string; nextAction: string } {
  if (raw === undefined || raw === null || raw === '') return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return {
      ok: false,
      error: `${label} must be an absolute volume path string`,
      nextAction: `Provide a .json or .yaml file path under /Volumes/<catalog>/cap_evals/benchmark_sessions/.`,
    };
  }
  const text = raw.trim();
  if (!text) return { ok: true, value: undefined };
  if (findForbiddenUnicodeChar(text) !== null || text.includes('\\') || text.split('/').includes('..')) {
    return {
      ok: false,
      error: `${label} contains forbidden characters or path traversal`,
      nextAction: `Use a clean absolute path under /Volumes/<catalog>/cap_evals/benchmark_sessions/ without '..'.`,
    };
  }
  if (!VALUE_INPUT_PATH_RE.test(text)) {
    return {
      ok: false,
      error: `${label} must be an absolute path under /Volumes/<catalog>/cap_evals/benchmark_sessions/`,
      nextAction: `Pass the path under /Volumes/<catalog>/cap_evals/benchmark_sessions/ produced by cap-session-review / cap-plan-suite.`,
    };
  }
  if (!VALUE_INPUT_EXT_RE.test(text)) {
    return {
      ok: false,
      error: `${label} must be a .json or .yaml file`,
      nextAction: `Point ${label} at a .json, .yaml, or .yml file.`,
    };
  }
  return { ok: true, value: text };
}

export function validateAdoptInput(body: Json): DraftValidationResult<ValidatedAdoptInput> {
  const changeIdErr = validateChangeIdField(body.changeId);
  if (changeIdErr) {
    return {
      ok: false,
      error: changeIdErr,
      nextAction: "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..').",
    };
  }
  const primaryErr = validateSafeIdField(body.primaryExampleId, 'primaryExampleId');
  if (primaryErr) {
    return {
      ok: false,
      error: primaryErr,
      nextAction: 'Select a valid registered primary example from Steps 1–3.',
    };
  }
  const genErr = validateSafeIdField(body.genId, 'genId');
  if (genErr) {
    return {
      ok: false,
      error: genErr,
      nextAction: 'Run Step 3 generation first so a valid generation ID is available.',
    };
  }
  const taskRepoRaw = body.taskRepo === undefined || body.taskRepo === '' ? 'custom' : body.taskRepo;
  const repoErr = validateSafeIdField(taskRepoRaw, 'taskRepo');
  if (repoErr) {
    return {
      ok: false,
      error: repoErr,
      nextAction: 'Use lowercase letters, digits, hyphens, or underscores for Task repo (e.g. custom).',
    };
  }
  const slugErr = validateSafeIdField(body.taskSlug, 'taskSlug');
  if (slugErr) {
    return {
      ok: false,
      error: slugErr,
      nextAction: 'Use lowercase letters, digits, hyphens, or underscores for Task slug.',
    };
  }
  const suiteRaw = body.suiteName === undefined || body.suiteName === '' ? 'own-work' : body.suiteName;
  const suiteErr = validateSafeIdField(suiteRaw, 'suiteName');
  if (suiteErr) {
    return {
      ok: false,
      error: suiteErr,
      nextAction: 'Use lowercase letters, digits, hyphens, or underscores for Suite name (e.g. own-work).',
    };
  }
  const workTypeErr = validateWorkTypeField(body.workType);
  if (workTypeErr) {
    return {
      ok: false,
      error: workTypeErr,
      nextAction: 'Enter a work type using letters, digits, spaces, hyphens, or underscores (no dots or slashes).',
    };
  }
  const marginRes = validateMarginField(body.margin);
  if (!marginRes.ok) {
    return {
      ok: false,
      error: marginRes.error,
      nextAction: 'Enter a numeric margin between 0 and 1 (for example, 0.10).',
    };
  }
  const noteRes = sanitizeAuditText(body.note, 'note', false);
  if (!noteRes.ok) {
    return {
      ok: false,
      error: noteRes.error,
      nextAction: `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`,
    };
  }

  const skillsRes = validateCoversField(body.coversSkills ?? body.covers_skills, 'coversSkills', COVERS_SKILL_RE);
  if (!skillsRes.ok) {
    return {
      ok: false,
      error: skillsRes.error,
      nextAction: 'Enter valid lowercase skill identifiers (no template expressions or slashes) for coversSkills.',
    };
  }
  const mcpsRes = validateCoversField(
    body.coversMcpServers ?? body.covers_mcp_servers,
    'coversMcpServers',
    COVERS_MCP_RE
  );
  if (!mcpsRes.ok) {
    return {
      ok: false,
      error: mcpsRes.error,
      nextAction:
        'Enter valid Unity Catalog MCP service FQNs (no template expressions or slashes) for coversMcpServers.',
    };
  }
  const harnessesRes = validateCoversField(
    body.coversHarnesses ?? body.covers_harnesses,
    'coversHarnesses',
    COVERS_HARNESS_RE
  );
  if (!harnessesRes.ok) {
    return {
      ok: false,
      error: harnessesRes.error,
      nextAction: 'Enter valid lowercase harness names (such as claude-code or codex) for coversHarnesses.',
    };
  }

  const rawOverwrite = body.overwriteTask !== undefined ? body.overwriteTask : body.overwrite_task;
  let overwriteTask: boolean | undefined;
  if (rawOverwrite !== undefined && rawOverwrite !== null) {
    if (typeof rawOverwrite !== 'boolean') {
      return {
        ok: false,
        error: 'overwriteTask must be a boolean',
        nextAction: 'Pass true or false for overwriteTask.',
      };
    }
    overwriteTask = rawOverwrite;
  }

  const exportRes = validateOptionalValueInputPath(
    body.valueExportPath !== undefined ? body.valueExportPath : body.value_export_path,
    'valueExportPath'
  );
  if (!exportRes.ok) return exportRes;
  const planRes = validateOptionalValueInputPath(
    body.valuePlanPath !== undefined ? body.valuePlanPath : body.value_plan_path,
    'valuePlanPath'
  );
  if (!planRes.ok) return planRes;
  if (Boolean(exportRes.value) !== Boolean(planRes.value)) {
    return {
      ok: false,
      error: 'valueExportPath and valuePlanPath must be given together: a value suite needs both',
      nextAction: 'Provide both valueExportPath and valuePlanPath, or omit both.',
    };
  }

  return {
    ok: true,
    value: {
      changeId: body.changeId as string,
      primaryExampleId: body.primaryExampleId as string,
      genId: body.genId as string,
      taskRepo: taskRepoRaw as string,
      taskSlug: body.taskSlug as string,
      suiteName: suiteRaw as string,
      workType: (body.workType as string).trim(),
      margin: marginRes.value,
      note: noteRes.value,
      ...(skillsRes.value.length > 0 ? { coversSkills: skillsRes.value } : {}),
      ...(mcpsRes.value.length > 0 ? { coversMcpServers: mcpsRes.value } : {}),
      ...(harnessesRes.value.length > 0 ? { coversHarnesses: harnessesRes.value } : {}),
      ...(overwriteTask !== undefined ? { overwriteTask } : {}),
      ...(exportRes.value ? { valueExportPath: exportRes.value } : {}),
      ...(planRes.value ? { valuePlanPath: planRes.value } : {}),
    },
  };
}

export function validatePromoteBaselineInput(body: Json): DraftValidationResult<ValidatedPromoteInput> {
  const changeIdErr = validateChangeIdField(body.changeId);
  if (changeIdErr) {
    return {
      ok: false,
      error: changeIdErr,
      nextAction: "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..').",
    };
  }
  const runIdErr = validateEvalRunIdField(body.runId);
  if (runIdErr) {
    return {
      ok: false,
      error: runIdErr,
      nextAction: 'Select a valid passing job-* run from the Gate verdicts table.',
    };
  }
  const dateErr = validateDateField(body.acceptedOn);
  if (dateErr) {
    return {
      ok: false,
      error: dateErr,
      nextAction: 'Enter a valid UTC date in YYYY-MM-DD format.',
    };
  }
  const reasonRes = sanitizeAuditText(body.reason, 'reason', true);
  if (!reasonRes.ok) {
    return {
      ok: false,
      error: reasonRes.error,
      nextAction: `Enter a short audit reason (1 to ${MAX_AUDIT_TEXT} characters) explaining why this run is accepted.`,
    };
  }
  const noteRes = sanitizeAuditText(body.note, 'note', false);
  if (!noteRes.ok) {
    return {
      ok: false,
      error: noteRes.error,
      nextAction: `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`,
    };
  }

  return {
    ok: true,
    value: {
      changeId: body.changeId as string,
      runId: body.runId as string,
      acceptedOn: body.acceptedOn as string,
      reason: reasonRes.value,
      note: noteRes.value,
    },
  };
}

export function validateEditInputsDraftInput(body: Json): DraftValidationResult<ValidatedEditInputsInput> {
  const changeIdErr = validateChangeIdField(body.changeId);
  if (changeIdErr) {
    return {
      ok: false,
      error: changeIdErr,
      nextAction: "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..').",
    };
  }
  if (typeof body.editsJson !== 'string' || !body.editsJson.trim()) {
    return {
      ok: false,
      error: 'editsJson is required and must be a JSON array of input edit operations',
      nextAction: 'Provide valid edit_inputs operations for kit.yaml or kill-switch.json.',
    };
  }
  let canonicalEditsJson: string;
  try {
    canonicalEditsJson = parseEditInputsJson(body.editsJson).editsJson;
  } catch (e) {
    return {
      ok: false,
      error: errorMessage(e),
      nextAction:
        e instanceof InputEditError
          ? e.nextAction
          : `Keep edits_json under ${MAX_EDITS_BYTES} UTF-8 bytes and target only kit.yaml or kill-switch.json.`,
    };
  }
  const noteRes = sanitizeAuditText(body.note, 'note', false);
  if (!noteRes.ok) {
    return {
      ok: false,
      error: noteRes.error,
      nextAction: `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`,
    };
  }
  return {
    ok: true,
    value: {
      changeId: body.changeId as string,
      editsJson: canonicalEditsJson,
      note: noteRes.value,
      ...(typeof body.expectedInstalledDigest === 'string'
        ? { expectedInstalledDigest: body.expectedInstalledDigest }
        : {}),
      ...(typeof body.expectedBaseRelease === 'string' ? { expectedBaseRelease: body.expectedBaseRelease } : {}),
    },
  };
}

export function validateSetHarnessModelsDraftInput(body: Json): DraftValidationResult<ValidatedSetHarnessModelsInput> {
  const changeIdErr = validateChangeIdField(body.changeId);
  if (changeIdErr) {
    return {
      ok: false,
      error: changeIdErr,
      nextAction: "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..').",
    };
  }
  if (typeof body.editsJson !== 'string' || !body.editsJson.trim()) {
    return {
      ok: false,
      error: 'editsJson is required and must be a JSON object for set_harness_models',
      nextAction: 'Provide a valid agent and model_services payload for coding-agent-config.json.',
    };
  }
  let canonicalEditsJson: string;
  try {
    canonicalEditsJson = parseSetHarnessModelsJson(body.editsJson).editsJson;
  } catch (e) {
    return {
      ok: false,
      error: errorMessage(e),
      nextAction:
        e instanceof InputEditError
          ? e.nextAction
          : `Keep edits_json under ${MAX_EDITS_BYTES} UTF-8 bytes and specify a valid agent and org model services.`,
    };
  }
  const noteRes = sanitizeAuditText(body.note, 'note', false);
  if (!noteRes.ok) {
    return {
      ok: false,
      error: noteRes.error,
      nextAction: `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`,
    };
  }
  return {
    ok: true,
    value: {
      changeId: body.changeId as string,
      editsJson: canonicalEditsJson,
      note: noteRes.value,
      ...(typeof body.expectedInstalledDigest === 'string'
        ? { expectedInstalledDigest: body.expectedInstalledDigest }
        : {}),
      ...(typeof body.expectedBaseRelease === 'string' ? { expectedBaseRelease: body.expectedBaseRelease } : {}),
    },
  };
}

export function validateEditCodingAgentConfigDraftInput(
  body: Json
): DraftValidationResult<ValidatedEditCodingAgentConfigInput> {
  const changeIdErr = validateChangeIdField(body.changeId);
  if (changeIdErr) {
    return {
      ok: false,
      error: changeIdErr,
      nextAction: "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..').",
    };
  }
  if (typeof body.editsJson !== 'string' || !body.editsJson.trim()) {
    return {
      ok: false,
      error: 'editsJson is required and must be a JSON object with {"ops": [...]}',
      nextAction: 'Provide valid edit_coding_agent_config operations for coding-agent-config.json.',
    };
  }
  let canonicalEditsJson: string;
  try {
    canonicalEditsJson = parseEditCodingAgentConfigJson(body.editsJson).editsJson;
  } catch (e) {
    return {
      ok: false,
      error: errorMessage(e),
      nextAction:
        e instanceof InputEditError
          ? e.nextAction
          : `Keep edits_json under ${MAX_EDITS_BYTES} UTF-8 bytes and target valid coding-agent-config.json ops.`,
    };
  }
  const noteRes = sanitizeAuditText(body.note, 'note', false);
  if (!noteRes.ok) {
    return {
      ok: false,
      error: noteRes.error,
      nextAction: `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`,
    };
  }
  return {
    ok: true,
    value: {
      changeId: body.changeId as string,
      editsJson: canonicalEditsJson,
      note: noteRes.value,
      ...(typeof body.expectedInstalledDigest === 'string'
        ? { expectedInstalledDigest: body.expectedInstalledDigest }
        : {}),
      ...(typeof body.expectedBaseRelease === 'string' ? { expectedBaseRelease: body.expectedBaseRelease } : {}),
    },
  };
}

export function validateOfferSystemAiModelDraftInput(
  body: Json
): DraftValidationResult<ValidatedOfferSystemAiModelInput> {
  const changeIdErr = validateChangeIdField(body.changeId);
  if (changeIdErr) {
    return {
      ok: false,
      error: changeIdErr,
      nextAction: "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..').",
    };
  }
  if (body.acknowledgedRisks !== true) {
    return {
      ok: false,
      error: 'offer_system_ai_model requires acknowledgedRisks === true (strict boolean true; default is no)',
      nextAction: 'Review all 4 risks and explicitly check the risk acknowledgement box before confirming.',
    };
  }
  if (typeof body.editsJson !== 'string' || !body.editsJson.trim()) {
    return {
      ok: false,
      error: 'editsJson is required and must be a JSON object for offer_system_ai_model',
      nextAction: 'Provide a valid agent, system.ai.<model>, and acknowledged_risks: true payload.',
    };
  }
  let canonicalEditsJson: string;
  try {
    const parsed = parseOfferSystemAiModelJson(body.editsJson);
    if (parsed.payload.acknowledged_risks !== true) {
      return {
        ok: false,
        error: 'offer_system_ai_model requires acknowledged_risks === true (strict boolean true; default is no)',
        nextAction: 'Review all 4 risks and explicitly check the risk acknowledgement box before confirming.',
      };
    }
    canonicalEditsJson = parsed.editsJson;
  } catch (e) {
    return {
      ok: false,
      error: errorMessage(e),
      nextAction:
        e instanceof InputEditError
          ? e.nextAction
          : `Keep edits_json under ${MAX_EDITS_BYTES} UTF-8 bytes and specify an enabled agent, system.ai.<model>, and acknowledged_risks: true.`,
    };
  }
  const noteRes = sanitizeAuditText(body.note, 'note', false);
  if (!noteRes.ok) {
    return {
      ok: false,
      error: noteRes.error,
      nextAction: `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`,
    };
  }
  return {
    ok: true,
    value: {
      changeId: body.changeId as string,
      editsJson: canonicalEditsJson,
      note: noteRes.value,
      ...(typeof body.expectedInstalledDigest === 'string'
        ? { expectedInstalledDigest: body.expectedInstalledDigest }
        : {}),
      ...(typeof body.expectedBaseRelease === 'string' ? { expectedBaseRelease: body.expectedBaseRelease } : {}),
    },
  };
}

export async function prepareOfferSystemAiModelDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  agent: unknown;
  model: unknown;
  acknowledgedRisks?: unknown;
  acknowledged_risks?: unknown;
  note?: unknown;
}): Promise<PreparedOfferSystemAiModelDraft> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  const ackRaw = opts.acknowledged_risks !== undefined ? opts.acknowledged_risks : opts.acknowledgedRisks;
  if (ackRaw !== true) {
    throw new DraftRefused(
      'offer_system_ai_model requires acknowledged_risks === true (strict boolean true; default is no)',
      400,
      'Warn the admin about all 4 system.ai risks first and obtain explicit acknowledgement before proposing.'
    );
  }
  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  let snapshot;
  try {
    snapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: opts.apiCall,
      runSql: opts.runSql,
      includeKillSwitch: false,
      includeCodingAgentConfig: true,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  let evaluated;
  try {
    evaluated = applyOfferSystemAiModelAndDiff(snapshot, {
      agent: opts.agent,
      model: opts.model,
      acknowledged_risks: ackRaw,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const changeId = opts.changeId as string;
  const summary = `Offer direct model '${evaluated.payload.model}' on ${evaluated.payload.agent} in change set '${changeId}'`;

  return {
    changeId,
    payload: evaluated.payload,
    editsJson: evaluated.editsJson,
    diffLines: evaluated.diffLines,
    touchesAccess: evaluated.touchesAccess,
    kitYamlHasComments: false,
    isSafetyControl: true,
    requiresRiskAcknowledgement: true,
    warnings: [...OFFER_SYSTEM_AI_WARNINGS],
    baseRelease: snapshot.baseRelease,
    installedDigest: snapshot.installedDigest,
    note: noteRes.value,
    summary,
    newCodingAgentConfigDoc: evaluated.newCodingAgentConfigDoc,
  };
}

export function validateDraftSkillVersionInput(body: Json): DraftValidationResult<ValidatedDraftSkillVersionInput> {
  const changeIdErr = validateChangeIdField(body.changeId);
  if (changeIdErr) {
    return {
      ok: false,
      error: changeIdErr,
      nextAction: "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..').",
    };
  }
  if (typeof body.editsJson !== 'string' || !body.editsJson.trim()) {
    return {
      ok: false,
      error: 'editsJson is required and must be a JSON object for draft_skill_version',
      nextAction: 'Provide valid skill parameters or enabled skill names.',
    };
  }
  let canonicalEditsJson: string;
  try {
    canonicalEditsJson = parseDraftSkillVersionJson(body.editsJson).editsJson;
  } catch (e) {
    return {
      ok: false,
      error: errorMessage(e),
      nextAction:
        e instanceof InputEditError
          ? e.nextAction
          : `Keep edits_json under ${MAX_SKILL_EDITS_BYTES} UTF-8 bytes and provide valid UTF-8 skill markdown.`,
    };
  }
  const noteRes = sanitizeAuditText(body.note, 'note', false);
  if (!noteRes.ok) {
    return {
      ok: false,
      error: noteRes.error,
      nextAction: `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`,
    };
  }
  return {
    ok: true,
    value: {
      changeId: body.changeId as string,
      editsJson: canonicalEditsJson,
      note: noteRes.value,
      ...(typeof body.expectedInstalledDigest === 'string'
        ? { expectedInstalledDigest: body.expectedInstalledDigest }
        : {}),
      ...(typeof body.expectedBaseRelease === 'string' ? { expectedBaseRelease: body.expectedBaseRelease } : {}),
    },
  };
}

/**
 * Shared server-side preparer for `edit_inputs` (reused by both the assistant's `propose_draft_edit_inputs`
 * tool and L1 quick-path UI buttons). Must be called with OBO `apiCall` and `runSql`.
 */
export async function prepareEditInputsDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  spApiCall?: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  ops: unknown;
  note?: unknown;
}): Promise<PreparedEditInputsDraft> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  let snapshot;
  try {
    snapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: opts.apiCall,
      runSql: opts.runSql,
      includeKillSwitch: true,
      includeCodingAgentConfig: true,
      optionalCodingAgentConfig: true,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  let evaluated;
  try {
    evaluated = applyEditInputsAndDiff(snapshot, opts.ops);
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  // H13 (E1.20): bounded workspace-API audit of newly added/changed warehouses, UC tables/schemas,
  // and workspace-readable principals at preview time (zero external-network probes).
  // Runs via caller-verified App SP (`spApiCall`) strictly after OBO `readInstalledInputsObo` succeeded,
  // because Databricks Apps user OBO tokens lack `unity-catalog` and SCIM scopes.
  const extRefs = extractKitYamlExternalNameDiff(snapshot.kitDoc, evaluated.newKitDoc);
  const extWarnings: string[] = [];
  if (opts.spApiCall) {
    const extAudit = await auditExternalNames(opts.spApiCall, extRefs);
    if (extAudit.errors.length > 0) {
      throw new DraftRefused(
        `External-name audit failed: ${extAudit.errors.join('; ')}`,
        400,
        'Fix the missing warehouse, Unity Catalog securable, or workspace principal name and retry.'
      );
    }
    extWarnings.push(...extAudit.warnings);
  } else {
    // Only SQL warehouse checks use the OBO `sql` scope; UC tables/schemas and SCIM principals stay plainly unchecked.
    if (extRefs.warehouses && extRefs.warehouses.length > 0) {
      const whAudit = await auditExternalNames(opts.apiCall, { warehouses: extRefs.warehouses });
      if (whAudit.errors.length > 0) {
        throw new DraftRefused(
          `External-name audit failed: ${whAudit.errors.join('; ')}`,
          400,
          'Fix the missing warehouse, Unity Catalog securable, or workspace principal name and retry.'
        );
      }
      extWarnings.push(...whAudit.warnings);
    }
    extWarnings.push(...buildUncheckedExternalNameWarnings(extRefs));
  }

  const changeId = opts.changeId as string;
  const fileList = evaluated.filesTouched.join(', ');
  const count = evaluated.diffLines.length;
  const summary = `Edit ${fileList} (${count} change${count === 1 ? '' : 's'}) in change set '${changeId}'`;

  return {
    changeId,
    ops: evaluated.ops,
    editsJson: evaluated.editsJson,
    diffLines: evaluated.diffLines,
    touchesAccess: evaluated.touchesAccess,
    kitYamlHasComments: evaluated.kitYamlHasComments,
    filesTouched: evaluated.filesTouched,
    baseRelease: snapshot.baseRelease,
    installedDigest: snapshot.installedDigest,
    note: noteRes.value,
    summary,
    ...(extWarnings.length > 0 ? { warnings: extWarnings } : {}),
  };
}

/**
 * Shared server-side preparer for `set_harness_models` (reused by L1 quick-path UI buttons and assistant tools).
 * Must be called with OBO `apiCall` and `runSql`.
 */
export async function prepareSetHarnessModelsDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  payload: unknown;
  note?: unknown;
}): Promise<PreparedSetHarnessModelsDraft> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  let snapshot;
  try {
    snapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: opts.apiCall,
      runSql: opts.runSql,
      includeKillSwitch: false,
      includeCodingAgentConfig: true,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  let evaluated;
  try {
    evaluated = applySetHarnessModelsAndDiff(snapshot, opts.payload);
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const changeId = opts.changeId as string;
  const summary = `Update ${evaluated.payload.agent} models (${evaluated.payload.model_services.length} service${evaluated.payload.model_services.length === 1 ? '' : 's'}) in change set '${changeId}'`;

  return {
    changeId,
    payload: evaluated.payload,
    editsJson: evaluated.editsJson,
    diffLines: evaluated.diffLines,
    touchesAccess: evaluated.touchesAccess,
    kitYamlHasComments: false,
    baseRelease: snapshot.baseRelease,
    installedDigest: snapshot.installedDigest,
    note: noteRes.value,
    summary,
  };
}

export async function prepareEditCodingAgentConfigDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  ops: unknown;
  note?: unknown;
  summary?: string;
  isSafetyControl?: boolean;
  warnings?: string[];
}): Promise<PreparedEditCodingAgentConfigDraft> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  let snapshot;
  try {
    snapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: opts.apiCall,
      runSql: opts.runSql,
      includeKillSwitch: false,
      includeCodingAgentConfig: true,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  let evaluated;
  try {
    evaluated = applyEditCodingAgentConfigAndDiff(snapshot, { ops: opts.ops });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const changeId = opts.changeId as string;
  const count = evaluated.diffLines.length;
  const summary =
    opts.summary ??
    `Update coding-agent-config.json (${count} change${count === 1 ? '' : 's'}) in change set '${changeId}'`;

  return {
    changeId,
    ops: evaluated.ops,
    editsJson: evaluated.editsJson,
    diffLines: evaluated.diffLines,
    touchesAccess: evaluated.touchesAccess,
    kitYamlHasComments: false,
    ...(opts.isSafetyControl !== undefined ? { isSafetyControl: opts.isSafetyControl } : {}),
    ...(opts.warnings && opts.warnings.length > 0 ? { warnings: opts.warnings } : {}),
    baseRelease: snapshot.baseRelease,
    installedDigest: snapshot.installedDigest,
    note: noteRes.value,
    summary,
    newCodingAgentConfigDoc: evaluated.newCodingAgentConfigDoc,
  };
}

export async function prepareSetHarnessesDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  enableAgents?: unknown;
  disableAgents?: unknown;
  defaultAgent?: unknown;
  enableAgentModels?: unknown;
  note?: unknown;
}): Promise<PreparedEditCodingAgentConfigDraft> {
  const enableList = Array.isArray(opts.enableAgents)
    ? opts.enableAgents.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
    : [];
  const disableList = Array.isArray(opts.disableAgents)
    ? opts.disableAgents.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim())
    : [];
  const defaultAgent =
    typeof opts.defaultAgent === 'string' && opts.defaultAgent.trim() ? opts.defaultAgent.trim() : undefined;

  for (const ag of [...enableList, ...disableList, ...(defaultAgent ? [defaultAgent] : [])]) {
    if (!ALLOWED_CODING_AGENTS.has(ag)) {
      throw new DraftRefused(
        `invalid coding agent ${JSON.stringify(ag)}`,
        400,
        'Choose CODING_AGENT_CLAUDE_CODE or CODING_AGENT_CODEX.'
      );
    }
  }

  const overlap = enableList.filter((a) => disableList.includes(a));
  if (overlap.length > 0) {
    throw new DraftRefused(
      `agent(s) cannot appear in both enable and disable: ${overlap.join(', ')}`,
      400,
      'Choose either enable or disable for each harness.'
    );
  }

  const ops: EditCodingAgentConfigOp[] = [];
  const modelsByAgent = isObj(opts.enableAgentModels) ? opts.enableAgentModels : {};
  for (const ag of enableList) {
    const rawModels = modelsByAgent[ag];
    const models = Array.isArray(rawModels)
      ? rawModels.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
      : [
          ag === 'CODING_AGENT_CODEX'
            ? `${opts.catalog}.cap_gateway.coding_codex`
            : `${opts.catalog}.cap_gateway.coding_default`,
        ];
    ops.push({ op: 'enable_agent', agent: ag, models });
  }
  for (const ag of disableList) {
    ops.push({ op: 'disable_agent', agent: ag });
  }
  if (defaultAgent) {
    ops.push({ op: 'set_default_agent', agent: defaultAgent });
  }
  if (ops.length === 0) {
    throw new DraftRefused(
      'at least one harness change (enableAgents, disableAgents, or defaultAgent) is required',
      400,
      'Select a harness to enable, disable, or set as default_agent.'
    );
  }

  return prepareEditCodingAgentConfigDraft({
    catalog: opts.catalog,
    target: opts.target,
    kitFolder: opts.kitFolder,
    apiCall: opts.apiCall,
    runSql: opts.runSql,
    changeId: opts.changeId,
    ops,
    note: opts.note,
    summary: `Update enabled harnesses / default_agent in change set '${String(opts.changeId)}'`,
  });
}

export async function prepareSetHarnessSettingsDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  agent: unknown;
  key: unknown;
  value?: unknown;
  clear?: unknown;
  note?: unknown;
}): Promise<PreparedEditCodingAgentConfigDraft> {
  const agent = typeof opts.agent === 'string' ? opts.agent.trim() : '';
  if (!ALLOWED_CODING_AGENTS.has(agent)) {
    throw new DraftRefused(
      `invalid coding agent ${JSON.stringify(opts.agent)}`,
      400,
      'Choose CODING_AGENT_CLAUDE_CODE or CODING_AGENT_CODEX.'
    );
  }
  const key = typeof opts.key === 'string' ? opts.key.trim() : '';
  if (key === AGENT_NATIVE_OWNERSHIP_SPEC.legacy_key) {
    throw new DraftRefused(
      AGENT_NATIVE_OWNERSHIP_SPEC.reason_templates.legacy,
      400,
      'Use agent_native_config with claude_code.managed_settings or codex.{config,requirements}.'
    );
  }
  if (!HARNESS_SETTING_KEYS.has(key)) {
    throw new DraftRefused(
      `invalid harness setting key ${JSON.stringify(opts.key)}`,
      400,
      'Choose one of http_headers, smart_routing, tracing, or agent_native_config.'
    );
  }
  const typedKey = key as HarnessSettingKey;
  const shouldClear = opts.clear === true;

  let ops: EditCodingAgentConfigOp[];
  if (shouldClear) {
    ops = [{ op: 'clear_harness_setting', agent, key: typedKey }];
  } else {
    if (!isObj(opts.value)) {
      throw new DraftRefused(
        `value for ${typedKey} must be a JSON object`,
        400,
        'Provide a valid JSON object for the harness setting.'
      );
    }
    ops = [{ op: 'set_harness_setting', agent, key: typedKey, value: opts.value }];
  }

  const warnings = [HARNESS_SETTING_UNTESTED_WARNING];
  if (typedKey === 'tracing') {
    warnings.push(HARNESS_TRACING_METASTORE_WARNING);
  }

  return prepareEditCodingAgentConfigDraft({
    catalog: opts.catalog,
    target: opts.target,
    kitFolder: opts.kitFolder,
    apiCall: opts.apiCall,
    runSql: opts.runSql,
    changeId: opts.changeId,
    ops,
    note: opts.note,
    warnings,
    summary: `${shouldClear ? 'Clear' : 'Set'} ${typedKey} on ${agent} in change set '${String(opts.changeId)}'`,
  });
}

export async function prepareAddMcpServerDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  fqn: unknown;
  note?: unknown;
}): Promise<PreparedEditCodingAgentConfigDraft> {
  const fqn = typeof opts.fqn === 'string' ? opts.fqn.trim() : '';
  if (fqn.length > MAX_MCP_SERVER_FQN_LEN) {
    throw new DraftRefused(
      `MCP server name ${JSON.stringify(opts.fqn)} exceeds ${MAX_MCP_SERVER_FQN_LEN} characters (${fqn.length})`,
      400,
      `Use an MCP server FQN of at most ${MAX_MCP_SERVER_FQN_LEN} characters.`
    );
  }
  if (!MCP_SERVER_FQN_RE.test(fqn)) {
    throw new DraftRefused(
      `MCP server name ${JSON.stringify(opts.fqn)} must be <catalog>.<schema>.<name>`,
      400,
      'Enter a 3-part MCP server name like system.ai.genie_one_mcp.'
    );
  }
  const dashed = fqn.replace(/\./g, '-');
  const prepared = await prepareEditCodingAgentConfigDraft({
    catalog: opts.catalog,
    target: opts.target,
    kitFolder: opts.kitFolder,
    apiCall: opts.apiCall,
    runSql: opts.runSql,
    changeId: opts.changeId,
    ops: [{ op: 'add_mcp_server', name: fqn }],
    note: opts.note,
    summary: `Add MCP server '${fqn}' (Codex requirements.toml: ${dashed}) in change set '${String(opts.changeId)}'`,
  });

  const warnings = [`MCP server: ${fqn} (Codex requirements.toml form: ${dashed}).`, ...MCP_ADD_WARNINGS];

  return {
    ...prepared,
    warnings,
  };
}

export async function prepareRemoveMcpServerDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  fqn: unknown;
  note?: unknown;
}): Promise<PreparedEditCodingAgentConfigDraft> {
  const fqn = typeof opts.fqn === 'string' ? opts.fqn.trim() : '';
  if (fqn.length > MAX_MCP_SERVER_FQN_LEN || !MCP_SERVER_FQN_RE.test(fqn)) {
    throw new DraftRefused(
      `MCP server name ${JSON.stringify(opts.fqn)} must be <catalog>.<schema>.<name>`,
      400,
      'Select an installed MCP server (<catalog>.<schema>.<name>) to remove.'
    );
  }
  return prepareEditCodingAgentConfigDraft({
    catalog: opts.catalog,
    target: opts.target,
    kitFolder: opts.kitFolder,
    apiCall: opts.apiCall,
    runSql: opts.runSql,
    changeId: opts.changeId,
    ops: [{ op: 'remove_mcp_server', name: fqn }],
    note: opts.note,
    isSafetyControl: true,
    summary: `MCP kill: remove ${fqn} from every developer's agent config in change set '${String(opts.changeId)}'`,
    warnings: [
      `MCP kill: remove ${fqn} from every developer's agent config. Without MDM, each developer's next ug launch (or the updater, within 15 minutes) drops it from their agent settings; the machine-wide MCP allowlists are MDM's.`,
      MCP_KILL_MDM_CAVEAT,
    ],
  });
}

export async function prepareSetSkillsConfigDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  names?: unknown;
  add?: unknown;
  remove?: unknown;
  note?: unknown;
}): Promise<PreparedEditCodingAgentConfigDraft> {
  const ops: EditCodingAgentConfigOp[] = [];
  if (opts.names !== undefined) {
    if (!Array.isArray(opts.names)) {
      throw new DraftRefused('names must be an array of skill FQNs', 400, 'Provide a list of skill names.');
    }
    const cleanNames = opts.names.map((n) => (typeof n === 'string' ? n.trim() : ''));
    for (const n of cleanNames) {
      if (!SKILL_FQN_RE.test(n)) {
        throw new DraftRefused(
          `skill ${JSON.stringify(n)} must match <catalog>.<schema>.<name>-v<N>`,
          400,
          'Use <catalog>.<schema>.<name>-v<N> format (e.g. my_cat.cap_skills_stable.my-skill-v1).'
        );
      }
    }
    ops.push({ op: 'set_skills', names: cleanNames });
  } else {
    const addList = Array.isArray(opts.add)
      ? opts.add.filter((x): x is string => typeof x === 'string').map((x) => x.trim())
      : [];
    const removeList = Array.isArray(opts.remove)
      ? opts.remove.filter((x): x is string => typeof x === 'string').map((x) => x.trim())
      : [];
    for (const n of [...addList, ...removeList]) {
      if (!SKILL_FQN_RE.test(n)) {
        throw new DraftRefused(
          `skill ${JSON.stringify(n)} must match <catalog>.<schema>.<name>-v<N>`,
          400,
          'Use <catalog>.<schema>.<name>-v<N> format.'
        );
      }
    }
    for (const n of addList) ops.push({ op: 'add_skill', name: n });
    for (const n of removeList) ops.push({ op: 'remove_skill', name: n });
  }

  if (ops.length === 0) {
    throw new DraftRefused(
      'at least one skill change (names, add, or remove) is required',
      400,
      'Provide skill names to enable or disable.'
    );
  }

  return prepareEditCodingAgentConfigDraft({
    catalog: opts.catalog,
    target: opts.target,
    kitFolder: opts.kitFolder,
    apiCall: opts.apiCall,
    runSql: opts.runSql,
    changeId: opts.changeId,
    ops,
    note: opts.note,
    summary: `Update skills.names in change set '${String(opts.changeId)}'`,
  });
}

export async function prepareSetSmartDefaultsDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  budgetId?: unknown;
  tiers?: unknown;
  clear?: unknown;
  note?: unknown;
}): Promise<PreparedEditCodingAgentConfigDraft> {
  const shouldClear = opts.clear === true;
  let ops: EditCodingAgentConfigOp[];
  if (shouldClear) {
    ops = [{ op: 'clear_smart_defaults' }];
  } else {
    const budgetId = typeof opts.budgetId === 'string' ? opts.budgetId.trim() : '';
    if (!budgetId) {
      throw new DraftRefused('budgetId is required when setting smart_defaults', 400, 'Enter a valid budget_id.');
    }
    if (!Array.isArray(opts.tiers) || opts.tiers.length === 0) {
      throw new DraftRefused(
        'tiers must be a non-empty array of { spending_percentage, recommended_agent, recommended_model }',
        400,
        'Provide at least one smart_defaults tier.'
      );
    }
    ops = [{ op: 'set_smart_defaults', budget_id: budgetId, tiers: opts.tiers as SmartDefaultsTier[] }];
  }

  return prepareEditCodingAgentConfigDraft({
    catalog: opts.catalog,
    target: opts.target,
    kitFolder: opts.kitFolder,
    apiCall: opts.apiCall,
    runSql: opts.runSql,
    changeId: opts.changeId,
    ops,
    note: opts.note,
    warnings: shouldClear ? undefined : [SMART_DEFAULTS_ACCOUNT_ADMIN_WARNING],
    summary: `${shouldClear ? 'Clear' : 'Set'} smart_defaults in change set '${String(opts.changeId)}'`,
  });
}

const MCP_PARENT_RE = /^schemas\/[A-Za-z0-9_]+\.[A-Za-z0-9_]+$/;

export interface McpServiceSummary {
  name: string;
  dashedName: string;
  connectionType: string | null;
}

export async function listMcpServicesObo(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  spApiCall: ApiCall;
  parent?: string;
}): Promise<{ services: McpServiceSummary[]; truncated?: boolean; warning?: string }> {
  const query: Record<string, string> | undefined =
    opts.parent && opts.parent.trim()
      ? (() => {
          const p = opts.parent.trim();
          if (!MCP_PARENT_RE.test(p)) {
            throw new DraftRefused(
              `invalid MCP parent filter ${JSON.stringify(p)}`,
              400,
              'Use schemas/<catalog>.<schema> (e.g. schemas/system.ai).'
            );
          }
          return { parent: p };
        })()
      : undefined;

  // CRITICAL SECURITY GATE: OBO identity + OBO install record MUST succeed BEFORE SP is ever called!
  let meRows: string[][];
  try {
    meRows = await opts.runSql('SELECT current_user()');
  } catch (e) {
    if (classifyDatabricksError(e) === 'permission_denied') {
      throw new DraftRefused(
        errorMessage(e),
        403,
        nextActionForPermission(e, { catalog: opts.catalog, kitFolder: opts.kitFolder })
      );
    }
    throw e;
  }
  if (!text(meRows[0]?.[0]).trim()) {
    throw new DraftRefused(
      "your user identity couldn't be read: sign in again",
      403,
      'Sign out and sign back into Databricks, then reload the page.'
    );
  }
  const rec = await readInstallRecord(opts.apiCall, opts.kitFolder, opts.catalog);
  if (!rec.ok) {
    throw new DraftRefused(rec.error, rec.status, rec.nextAction);
  }

  // SP read-only UC MCP-service list runs strictly AFTER the OBO gate passes.
  const MAX_MCP_PAGES = 20;
  const services: McpServiceSummary[] = [];
  const seenNames = new Set<string>();
  let pageToken: string | undefined;
  let truncated = false;

  for (let page = 0; page < MAX_MCP_PAGES; page++) {
    const pageQuery: Record<string, string> | undefined =
      query || pageToken
        ? {
            ...(query ?? {}),
            ...(pageToken ? { page_token: pageToken } : {}),
          }
        : undefined;
    const raw = await opts.spApiCall('GET', '/api/2.1/unity-catalog/mcp-services', pageQuery);
    const items: unknown[] = Array.isArray(raw)
      ? raw
      : isObj(raw) && Array.isArray(raw.mcp_services)
        ? raw.mcp_services
        : isObj(raw) && Array.isArray(raw.services)
          ? raw.services
          : [];

    for (const item of items) {
      if (!isObj(item)) continue;
      const rawName = typeof item.name === 'string' ? item.name.trim() : '';
      const name = rawName.replace(/^mcp-services\//, '');
      if (!name || name.length > MAX_MCP_SERVER_FQN_LEN || !MCP_SERVER_FQN_RE.test(name)) continue;
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      const connType =
        typeof item.connection_type === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(item.connection_type.trim())
          ? item.connection_type.trim()
          : null;
      services.push({
        name,
        dashedName: name.replace(/\./g, '-'),
        connectionType: connType,
      });
    }

    const nextToken =
      isObj(raw) && typeof raw.next_page_token === 'string' && raw.next_page_token.trim()
        ? raw.next_page_token.trim()
        : '';
    if (!nextToken) break;
    if (page === MAX_MCP_PAGES - 1) {
      truncated = true;
      break;
    }
    pageToken = nextToken;
  }
  if (truncated) {
    return {
      services,
      truncated: true,
      warning: `MCP service list stopped after ${MAX_MCP_PAGES} pages; additional services may exist.`,
    };
  }
  return { services };
}
// ---- L1c Typed Quick-Path Preparers & App-SP SCIM Existence Check ----

export interface ValidatedEditPricesInput {
  changeId: string;
  editsJson: string;
  note: string;
  expectedInstalledDigest?: string;
  expectedBaseRelease?: string;
}

export interface PreparedEditPricesDraft {
  changeId: string;
  ops: PriceEditOp[];
  editsJson: string;
  diffLines: InputEditDiffLine[];
  touchesAccess: false;
  kitYamlHasComments: false;
  baseRelease: string;
  installedDigest: string;
  note: string;
  summary: string;
}

export interface ValidatedEditEvalSuiteInput {
  changeId: string;
  editsJson: string;
  note: string;
  expectedInstalledDigest?: string;
  expectedBaseRelease?: string;
}

export interface PreparedEditEvalSuiteDraft {
  changeId: string;
  payload: EditEvalSuitePayload;
  editsJson: string;
  diffLines: InputEditDiffLine[];
  touchesAccess: false;
  kitYamlHasComments: false;
  gateWeakeningWarnings: string[];
  baseRelease: string;
  installedDigest: string;
  note: string;
  summary: string;
}

export function validateEditPricesDraftInput(body: Json): DraftValidationResult<ValidatedEditPricesInput> {
  const changeIdErr = validateChangeIdField(body.changeId);
  if (changeIdErr) {
    return {
      ok: false,
      error: changeIdErr,
      nextAction: "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..').",
    };
  }
  if (typeof body.editsJson !== 'string' || !body.editsJson.trim()) {
    return {
      ok: false,
      error: 'editsJson is required and must be a JSON array for edit_prices',
      nextAction: 'Provide at least one set_price or remove_price operation for prices.yaml.',
    };
  }
  let canonicalEditsJson: string;
  try {
    canonicalEditsJson = parseEditPricesJson(body.editsJson).editsJson;
  } catch (e) {
    return {
      ok: false,
      error: errorMessage(e),
      nextAction:
        e instanceof InputEditError
          ? e.nextAction
          : `Keep edits_json under ${MAX_EDITS_BYTES} UTF-8 bytes and provide valid price operations.`,
    };
  }
  const noteRes = sanitizeAuditText(body.note, 'note', false);
  if (!noteRes.ok) {
    return {
      ok: false,
      error: noteRes.error,
      nextAction: `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`,
    };
  }
  return {
    ok: true,
    value: {
      changeId: body.changeId as string,
      editsJson: canonicalEditsJson,
      note: noteRes.value,
      expectedInstalledDigest:
        typeof body.expectedInstalledDigest === 'string' ? body.expectedInstalledDigest : undefined,
      expectedBaseRelease:
        typeof body.expectedBaseRelease === 'string' && body.expectedBaseRelease ? body.expectedBaseRelease : undefined,
    },
  };
}

export function validateEditEvalSuiteDraftInput(body: Json): DraftValidationResult<ValidatedEditEvalSuiteInput> {
  const changeIdErr = validateChangeIdField(body.changeId);
  if (changeIdErr) {
    return {
      ok: false,
      error: changeIdErr,
      nextAction: "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..').",
    };
  }
  if (typeof body.editsJson !== 'string' || !body.editsJson.trim()) {
    return {
      ok: false,
      error: 'editsJson is required and must be a JSON object for edit_eval_suite',
      nextAction: 'Provide a valid suite_name and suite or profile specification.',
    };
  }
  let canonicalEditsJson: string;
  try {
    canonicalEditsJson = parseEditEvalSuiteJson(body.editsJson).editsJson;
  } catch (e) {
    return {
      ok: false,
      error: errorMessage(e),
      nextAction:
        e instanceof InputEditError
          ? e.nextAction
          : `Keep edits_json under ${MAX_EDITS_BYTES} UTF-8 bytes and provide valid suite/profile settings.`,
    };
  }
  const noteRes = sanitizeAuditText(body.note, 'note', false);
  if (!noteRes.ok) {
    return {
      ok: false,
      error: noteRes.error,
      nextAction: `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`,
    };
  }
  return {
    ok: true,
    value: {
      changeId: body.changeId as string,
      editsJson: canonicalEditsJson,
      note: noteRes.value,
      expectedInstalledDigest:
        typeof body.expectedInstalledDigest === 'string' ? body.expectedInstalledDigest : undefined,
      expectedBaseRelease:
        typeof body.expectedBaseRelease === 'string' && body.expectedBaseRelease ? body.expectedBaseRelease : undefined,
    },
  };
}

export async function prepareEditPricesDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  ops: unknown;
  note?: unknown;
}): Promise<PreparedEditPricesDraft> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  let parsed: { ops: PriceEditOp[]; editsJson: string };
  try {
    parsed = parseEditPricesJson(JSON.stringify(opts.ops));
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const priceRes = await loadPricesAsUser({
    catalog: opts.catalog,
    target: opts.target,
    kitFolder: opts.kitFolder,
    runSql: opts.runSql,
    exportWorkspace: (path) => opts.apiCall('GET', '/api/2.0/workspace/export', { path, format: 'SOURCE' }),
  });
  if (priceRes.warning) {
    throw new DraftRefused(priceRes.warning, 403, 'Ensure you have READ_VOLUME on cap_ops.inputs and retry.');
  }
  if (!priceRes.installBaseRelease || !SHA256_RE.test(priceRes.installBaseRelease)) {
    throw new DraftRefused(
      `install record not found at ${installRecordPath(opts.kitFolder)}: install the kit before drafting change sets`,
      409,
      'Run the bootstrap notebook install step first so .cap-deploy/install.json exists, then retry.'
    );
  }

  let evaluated;
  try {
    evaluated = applyEditPricesAndDiff({
      target: opts.target,
      currentPrices: priceRes.prices,
      ops: parsed.ops,
      editsJson: parsed.editsJson,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const changeId = opts.changeId as string;
  const summary = `Update ${evaluated.diffLines.length} model price${evaluated.diffLines.length === 1 ? '' : 's'} in prices.yaml (change set '${changeId}')`;

  return {
    changeId,
    ops: parsed.ops,
    editsJson: evaluated.editsJson,
    diffLines: evaluated.diffLines,
    touchesAccess: false,
    kitYamlHasComments: false,
    baseRelease: priceRes.installBaseRelease,
    installedDigest: priceRes.installInputsDigest ?? '',
    note: noteRes.value,
    summary,
  };
}

async function readOptionalInputFileObo(opts: {
  catalog: string;
  target: string;
  installedDigest: string;
  relPath: string;
  runSql: SqlRunner;
}): Promise<string | null> {
  if (!opts.installedDigest) return null;
  const volPath = `/Volumes/${opts.catalog}/cap_ops/inputs/${opts.target}/${opts.installedDigest}/${opts.relPath}`;
  try {
    const rows = await opts.runSql(
      `SELECT value FROM read_files('${volPath}', format => 'text', wholeText => true) LIMIT 1`
    );
    const val = rows[0]?.[0];
    return typeof val === 'string' ? val : null;
  } catch (e) {
    const kind = classifyDatabricksError(e);
    if (kind === 'not_found') return null;
    if (kind === 'permission_denied') {
      throw new DraftRefused(
        `permission denied reading ${volPath}: your account needs READ_VOLUME on ${opts.catalog}.cap_ops.inputs`,
        403,
        `Ask a workspace admin to grant READ_VOLUME on ${opts.catalog}.cap_ops.inputs.`
      );
    }
    throw e;
  }
}

export async function prepareEditEvalSuiteDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  payload: unknown;
  note?: unknown;
}): Promise<PreparedEditEvalSuiteDraft> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  let parsed: { payload: EditEvalSuitePayload; editsJson: string };
  try {
    parsed = parseEditEvalSuiteJson(JSON.stringify(opts.payload));
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const recRes = await readInstallRecord(opts.apiCall, opts.kitFolder, opts.catalog);
  if (!recRes.ok) {
    throw new DraftRefused(recRes.error, recRes.status, recRes.nextAction);
  }
  if (!recRes.record || !SHA256_RE.test(recRes.record.release)) {
    throw new DraftRefused(
      `install record not found at ${installRecordPath(opts.kitFolder)}: install the kit before drafting change sets`,
      409,
      'Run the bootstrap notebook install step first so .cap-deploy/install.json exists, then retry.'
    );
  }
  const baseRelease = recRes.record.release;
  const rawDigest = recRes.record.inputsDigest;
  const installedDigest = rawDigest && SHA256_RE.test(rawDigest) ? rawDigest : '';

  const suiteName = parsed.payload.suite_name;
  const [oldSuiteYaml, oldProfileYaml] = await Promise.all([
    parsed.payload.suite !== null
      ? readOptionalInputFileObo({
          catalog: opts.catalog,
          target: opts.target,
          installedDigest,
          relPath: `evals/harbor/envs/${opts.target}/suites/${suiteName}.yaml`,
          runSql: opts.runSql,
        })
      : Promise.resolve(null),
    parsed.payload.profile !== null
      ? readOptionalInputFileObo({
          catalog: opts.catalog,
          target: opts.target,
          installedDigest,
          relPath: `evals/harbor/envs/${opts.target}/suites/${suiteName}.profile.yaml`,
          runSql: opts.runSql,
        })
      : Promise.resolve(null),
  ]);

  let evaluated;
  try {
    evaluated = applyEditEvalSuiteAndDiff({
      target: opts.target,
      oldSuiteYaml,
      oldProfileYaml,
      payload: parsed.payload,
      editsJson: parsed.editsJson,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const changeId = opts.changeId as string;
  const parts = [parsed.payload.suite !== null ? 'suite' : null, parsed.payload.profile !== null ? 'profile' : null]
    .filter(Boolean)
    .join(' & ');
  const summary = `Update own-work eval ${parts} '${suiteName}' in change set '${changeId}'`;

  return {
    changeId,
    payload: parsed.payload,
    editsJson: evaluated.editsJson,
    diffLines: evaluated.diffLines,
    touchesAccess: false,
    kitYamlHasComments: false,
    gateWeakeningWarnings: evaluated.gateWeakeningWarnings,
    baseRelease,
    installedDigest,
    note: noteRes.value,
    summary,
  };
}

/**
 * Toggles a single custom task's presence inside an installed own-work eval suite YAML,
 * reading the current suite YAML via OBO and preserving all existing task entries
 * (`{ path }` and `{ name }`) and suite-level keys (`datasets`, `environment`, etc.)
 * while leaving the companion `.profile.yaml` (`work_types`, `canaries`, `anchors`,
 * `margin`) untouched byte-for-byte.
 */
export async function prepareToggleEvalSuiteTaskDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  suiteName: unknown;
  taskRelPath: unknown;
  enable: unknown;
  note?: unknown;
}): Promise<PreparedEditEvalSuiteDraft> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }
  if (typeof opts.suiteName !== 'string' || !SUITE_NAME_RE.test(opts.suiteName)) {
    throw new DraftRefused(
      'suiteName must match ^[a-z0-9][a-z0-9_-]{0,63}$',
      400,
      'Select an installed own-work eval suite and retry.'
    );
  }

  const recRes = await readInstallRecord(opts.apiCall, opts.kitFolder, opts.catalog);
  if (!recRes.ok) {
    throw new DraftRefused(recRes.error, recRes.status, recRes.nextAction);
  }
  if (!recRes.record || !SHA256_RE.test(recRes.record.release)) {
    throw new DraftRefused(
      `install record not found at ${installRecordPath(opts.kitFolder)}: install the kit before drafting change sets`,
      409,
      'Run the bootstrap notebook install step first so .cap-deploy/install.json exists, then retry.'
    );
  }
  const baseRelease = recRes.record.release;
  const rawDigest = recRes.record.inputsDigest;
  const installedDigest = rawDigest && SHA256_RE.test(rawDigest) ? rawDigest : '';

  const suiteName = opts.suiteName;
  const oldSuiteYaml = await readOptionalInputFileObo({
    catalog: opts.catalog,
    target: opts.target,
    installedDigest,
    relPath: `evals/harbor/envs/${opts.target}/suites/${suiteName}.yaml`,
    runSql: opts.runSql,
  });

  let parsed: { payload: EditEvalSuitePayload; editsJson: string };
  try {
    parsed = buildToggledEvalSuitePayload({
      suiteName,
      taskRelPath: opts.taskRelPath,
      enable: opts.enable,
      oldSuiteYaml,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  let evaluated;
  try {
    evaluated = applyEditEvalSuiteAndDiff({
      target: opts.target,
      oldSuiteYaml,
      oldProfileYaml: null,
      payload: parsed.payload,
      editsJson: parsed.editsJson,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const changeId = opts.changeId as string;
  const verb = opts.enable === true ? 'Enable' : 'Disable';
  const summary = `${verb} ${String(opts.taskRelPath)} in own-work eval suite '${suiteName}' in change set '${changeId}'`;

  return {
    changeId,
    payload: parsed.payload,
    editsJson: evaluated.editsJson,
    diffLines: evaluated.diffLines,
    touchesAccess: false,
    kitYamlHasComments: false,
    gateWeakeningWarnings: evaluated.gateWeakeningWarnings,
    baseRelease,
    installedDigest,
    note: noteRes.value,
    summary,
  };
}

/**
 * Shared server-side preparer for `draft_skill_version` (`mode = 'stage_version'` | `'set_enabled_skills'`).
 * Reads installed inputs strictly via caller OBO (`apiCall` + `runSql`) and builds skill overlays strictly from
 * OBO-staged files (`stagedRecord`), never from LLM-authored or inline request markdown.
 */
export async function prepareDraftSkillVersion(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  payload: unknown;
  stagedRecord?: StagedSkillRecord;
  releasePaths?: readonly string[];
  note?: unknown;
}): Promise<PreparedDraftSkillVersion> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  let snapshot;
  try {
    snapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: opts.apiCall,
      runSql: opts.runSql,
      includeKillSwitch: false,
      includeCodingAgentConfig: true,
      includeInputsManifest: true,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  if (opts.releasePaths) {
    snapshot = { ...snapshot, releasePaths: [...opts.releasePaths] };
  }

  let evaluated;
  try {
    evaluated = applyDraftSkillVersionAndDiff(snapshot, opts.payload, opts.stagedRecord?.files);
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const changeId = opts.changeId as string;
  let summary: string;
  let previousVersionDiff: PreviousSkillVersionDiff | null = null;
  let publishCommands: string[] = [];

  if (evaluated.payload.mode === 'stage_version') {
    const fileLabel =
      evaluated.overlayFiles.length === 1
        ? `${evaluated.overlayFiles[0].bytes} bytes`
        : `${evaluated.overlayFiles.length} files, ${evaluated.totalOverlayBytes} bytes`;
    const regNote = evaluated.skillsConfigChanged
      ? ` + register '${evaluated.skillFqn}' in coding-agent-config.json`
      : '';
    summary = `Draft skill '${evaluated.payload.skill_name}' v${evaluated.payload.version} (${fileLabel})${regNote} in change set '${changeId}'`;
    publishCommands = buildSkillPublishCommands(
      opts.catalog,
      evaluated.payload.skills_schema,
      evaluated.payload.skill_name,
      evaluated.payload.version,
      opts.target
    );
    if (opts.stagedRecord?.previousVersionDiff) {
      const baseDiff = opts.stagedRecord.previousVersionDiff;
      const adjustedDiff =
        evaluated.payload.version === opts.stagedRecord.suggestedVersion
          ? baseDiff.unifiedDiff
          : baseDiff.unifiedDiff
              .split(`+++ skills/${evaluated.payload.skill_name}/v${opts.stagedRecord.suggestedVersion}/`)
              .join(`+++ skills/${evaluated.payload.skill_name}/v${evaluated.payload.version}/`);
      previousVersionDiff = {
        baseVersion: baseDiff.baseVersion,
        unifiedDiff: adjustedDiff,
      };
    }
  } else {
    summary = `Update enabled skills (${evaluated.payload.names.length} skill${evaluated.payload.names.length === 1 ? '' : 's'}) in coding-agent-config.json in change set '${changeId}'`;
  }

  return {
    changeId,
    payload: evaluated.payload,
    editsJson: evaluated.editsJson,
    diffLines: evaluated.diffLines,
    overlayFiles: evaluated.overlayFiles,
    previousVersionDiff,
    publishNotice: SKILL_UC_PUBLISH_NOTICE,
    publishCommands,
    totalOverlayBytes: evaluated.totalOverlayBytes,
    targetPath: evaluated.targetPath,
    skillFqn: evaluated.skillFqn,
    skillsConfigChanged: evaluated.skillsConfigChanged,
    caveats: [...SKILL_ROLLOUT_CAVEATS],
    touchesAccess: evaluated.touchesAccess,
    kitYamlHasComments: false,
    baseRelease: snapshot.baseRelease,
    installedDigest: snapshot.installedDigest,
    note: noteRes.value,
    summary,
  };
}

export async function prepareStagedSkillVersionDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  stagedSkillStore: StagedSkillStore;
  callerUserId: string;
  changeId: unknown;
  stagingId: unknown;
  version?: unknown;
  registerInConfig?: unknown;
  skillsSchema?: unknown;
  releasePaths?: readonly string[];
  note?: unknown;
}): Promise<PreparedDraftSkillVersion> {
  if (typeof opts.stagingId !== 'string' || !opts.stagingId.trim()) {
    throw new DraftRefused(
      'stagingId is required — upload a skill folder or .zip archive first',
      400,
      'Drop or upload a skill folder or .zip archive on the Skills card in Command Center before drafting.'
    );
  }
  const lookup = opts.stagedSkillStore.getForUser(opts.stagingId.trim(), opts.callerUserId);
  if (!lookup.ok) {
    throw new DraftRefused(
      lookup.error,
      lookup.status,
      'Upload the skill folder or .zip archive on the Skills card in Command Center under your signed-in account and retry.'
    );
  }
  const staged = lookup.record;
  const resolvedVersion = opts.version === undefined ? staged.suggestedVersion : opts.version;
  return prepareDraftSkillVersion({
    catalog: opts.catalog,
    target: opts.target,
    kitFolder: opts.kitFolder,
    apiCall: opts.apiCall,
    runSql: opts.runSql,
    changeId: opts.changeId,
    stagedRecord: staged,
    releasePaths: opts.releasePaths,
    payload: {
      mode: 'stage_version',
      staging_user_hash: staged.stagingUserHash,
      staging_id: staged.stagingId,
      skill_name: staged.skillName,
      version: resolvedVersion,
      files_manifest: staged.filesManifest,
      ...(opts.registerInConfig !== undefined ? { register_in_config: opts.registerInConfig } : {}),
      ...(opts.skillsSchema !== undefined ? { skills_schema: opts.skillsSchema } : {}),
    },
    note: opts.note,
  });
}

export async function prepareSetEnabledSkillsDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  names: unknown;
  note?: unknown;
}): Promise<PreparedDraftSkillVersion> {
  return prepareDraftSkillVersion({
    catalog: opts.catalog,
    target: opts.target,
    kitFolder: opts.kitFolder,
    apiCall: opts.apiCall,
    runSql: opts.runSql,
    changeId: opts.changeId,
    payload: { mode: 'set_enabled_skills', names: opts.names },
    note: opts.note,
  });
}

// ---- Governed "Bring Your Own Benchmark" (`draft_benchmark_task`: import_task | remove_task) ----

const MAX_TASK_EDITS_BYTES = 64 * 1024;
export { MAX_BATCH_IMPORT_TASKS };
const BATCH_TOO_LARGE = `Benchmark Job parameters exceed ${BENCHMARK_JOB_BYTES} UTF-8 bytes.`;
const BATCH_NEXT_ACTION = 'Reduce the batch size or shorten task and suite names before reviewing the draft.';
export const MAX_MARGIN_RATIONALE_CHARS = 300;
const TASK_STAGING_USER_HASH_RE = /^[0-9a-f]{16,64}$/;
const TASK_SHA256_RE = /^[0-9a-f]{64}$/;
const TASK_BATCH_TOP_KEYS = new Set(['mode', 'tasks', 'staging_user_hash']);

/** Canonical SHA-256 over lexicographically sorted `{rel_path: sha256}` JSON, matching `draft_change.py:_canonical_manifest_digest`. */
export function canonicalManifestDigest(filesManifest: Readonly<Record<string, string>>): string {
  // Build JSON from explicitly lexicographically sorted keys (avoiding ECMA-262 numeric-index
  // property ordering on JS objects, which would sort "2" before "10" unlike Python sort_keys=True).
  const keys = Object.keys(filesManifest).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const canon = `{${keys.map((k) => `${JSON.stringify(k)}:${JSON.stringify(filesManifest[k])}`).join(',')}}`;
  return sha256Hex(canon);
}

function normalizeOptionalMarginRationale(raw: unknown): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new DraftRefused(
      'marginRationale must be a plain text string (<= 300 chars)',
      400,
      'Enter a plain-text margin rationale of at most 300 characters, or leave it blank.'
    );
  }
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (findForbiddenUnicodeChar(raw) !== null) {
    throw new DraftRefused(
      'marginRationale contains forbidden control or invisible Unicode characters',
      400,
      'Remove control or invisible characters from Margin rationale and retry.'
    );
  }
  if (Array.from(trimmed).length > MAX_MARGIN_RATIONALE_CHARS) {
    throw new DraftRefused(
      `marginRationale exceeds ${MAX_MARGIN_RATIONALE_CHARS} characters`,
      400,
      `Keep Margin rationale under ${MAX_MARGIN_RATIONALE_CHARS} characters and retry.`
    );
  }
  return trimmed;
}

function normalizeOptionalProofId(raw: unknown): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') {
    throw new DraftRefused(
      `invalid proofId ${JSON.stringify(raw)}: expected a string matching ^[a-z0-9][a-z0-9_-]{0,63}$`,
      400,
      'Enter a valid Proof ID (lowercase letters, digits, hyphens, or underscores, max 64 chars) or leave it blank.'
    );
  }
  const cleanProofId = raw.trim();
  if (!cleanProofId) return undefined;
  if (!TASK_SAFE_ID_RE.test(cleanProofId)) {
    throw new DraftRefused(
      `invalid proofId ${JSON.stringify(cleanProofId)}: expected lowercase letters, digits, hyphens, or underscores`,
      400,
      'Enter a valid Proof ID (lowercase letters, digits, hyphens, or underscores, max 64 chars) or leave it blank.'
    );
  }
  return cleanProofId;
}
const TASK_WORK_TYPE_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const TASK_COVERS_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export interface ValidatedDraftBenchmarkTaskInput {
  changeId: string;
  editsJson: string;
  note: string;
  expectedInstalledDigest?: string;
  expectedBaseRelease?: string;
}

export interface PreparedDraftBenchmarkTask {
  changeId: string;
  mode: 'import_task' | 'remove_task';
  editsJson: string;
  taskRepo: string;
  taskSlug: string;
  suiteName: string | null;
  proofId?: string | null;
  batchTaskCount?: number;
  diffLines: InputEditDiffLine[];
  caveats: string[];
  touchesAccess: boolean;
  kitYamlHasComments: boolean;
  baseRelease: string;
  installedDigest: string;
  note: string;
  summary: string;
}

export interface BatchBenchmarkTaskItemInput {
  stagingId: unknown;
  taskRepo: unknown;
  taskSlug: unknown;
  overwriteTask?: unknown;
  suiteName?: unknown;
  workType?: unknown;
  margin?: unknown;
  marginRationale?: unknown;
  proofId?: unknown;
  coversSkills?: unknown;
  coversMcpServers?: unknown;
  coversHarnesses?: unknown;
}

export function validateDraftBenchmarkTaskInput(body: Json): DraftValidationResult<ValidatedDraftBenchmarkTaskInput> {
  const changeIdErr = validateChangeIdField(body.changeId);
  if (changeIdErr) {
    return {
      ok: false,
      error: changeIdErr,
      nextAction: "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..').",
    };
  }
  if (typeof body.editsJson !== 'string' || !body.editsJson.trim()) {
    return {
      ok: false,
      error: 'editsJson is required and must be a JSON object for draft_benchmark_task',
      nextAction: 'Stage a benchmark task folder or select an installed custom task to remove and retry.',
    };
  }
  const editBytes = Buffer.byteLength(body.editsJson, 'utf8');
  if (editBytes > MAX_TASK_EDITS_BYTES) {
    return {
      ok: false,
      error: `edits_json exceeds maximum allowed size of ${MAX_TASK_EDITS_BYTES} bytes`,
      nextAction: 'Reduce the number of files in the uploaded benchmark task and retry.',
    };
  }
  if (editBytes > BENCHMARK_JOB_BYTES) return { ok: false, error: BATCH_TOO_LARGE, nextAction: BATCH_NEXT_ACTION };
  let parsed: unknown;
  try {
    parsed = parseJsonStrict(body.editsJson, 'editsJson');
  } catch (e) {
    return {
      ok: false,
      error: errorMessage(e),
      nextAction: 'Provide valid JSON for draft_benchmark_task.',
    };
  }
  if (!isObj(parsed) || (parsed.mode !== 'import_task' && parsed.mode !== 'remove_task')) {
    return {
      ok: false,
      error: "draft_benchmark_task mode must be 'import_task' or 'remove_task'",
      nextAction: 'Retry from the Benchmarks page.',
    };
  }
  if (editBytes > MAX_EDITS_BYTES && !isCompactBenchmarkBatch(parsed)) {
    return {
      ok: false,
      error: 'Only a compact batch of proven Studio tasks may exceed the ordinary edit limit.',
      nextAction: BATCH_NEXT_ACTION,
    };
  }
  if (parsed.mode === 'import_task' && Object.prototype.hasOwnProperty.call(parsed, 'tasks')) {
    const extraTop = Object.keys(parsed).filter((k) => !TASK_BATCH_TOP_KEYS.has(k));
    if (extraTop.length > 0) {
      return {
        ok: false,
        error: `batch import_task has unknown top-level keys: ${extraTop.sort().join(', ')}`,
        nextAction: 'Do not mix single-task fields with a batch tasks array.',
      };
    }
    let defaultUserHash: string | null = null;
    if (parsed.staging_user_hash !== undefined && parsed.staging_user_hash !== null) {
      if (typeof parsed.staging_user_hash !== 'string' || !TASK_STAGING_USER_HASH_RE.test(parsed.staging_user_hash)) {
        return {
          ok: false,
          error: 'invalid top-level staging_user_hash in batch import_task',
          nextAction: 'Retry from the Benchmarks page.',
        };
      }
      defaultUserHash = parsed.staging_user_hash;
    }
    if (!Array.isArray(parsed.tasks) || parsed.tasks.length === 0) {
      return {
        ok: false,
        error: "batch import_task 'tasks' must be a non-empty array",
        nextAction: 'Select at least one staged task and retry.',
      };
    }
    if (parsed.tasks.length > MAX_BATCH_IMPORT_TASKS) {
      return {
        ok: false,
        error: `batch import_task exceeds maximum of ${MAX_BATCH_IMPORT_TASKS} tasks (got ${parsed.tasks.length})`,
        nextAction: `Select at most ${MAX_BATCH_IMPORT_TASKS} tasks per change set.`,
      };
    }
    const seenTargets = new Set<string>();
    const seenStaged = new Set<string>();
    const seenProofs = new Set<string>();
    for (let i = 0; i < parsed.tasks.length; i++) {
      const item: unknown = parsed.tasks[i];
      if (!isObj(item)) {
        return {
          ok: false,
          error: `tasks[${i}] must be a JSON object`,
          nextAction: 'Retry from the Benchmarks page.',
        };
      }
      const itemUh =
        item.staging_user_hash !== undefined && item.staging_user_hash !== null
          ? item.staging_user_hash
          : defaultUserHash;
      if (typeof itemUh !== 'string' || !TASK_STAGING_USER_HASH_RE.test(itemUh)) {
        return {
          ok: false,
          error: `tasks[${i}] is missing a valid staging_user_hash`,
          nextAction: 'Retry from the Benchmarks page.',
        };
      }
      if (typeof item.staging_id !== 'string' || !STAGING_ID_RE.test(item.staging_id)) {
        return {
          ok: false,
          error: `tasks[${i}] has invalid staging_id`,
          nextAction: 'Re-upload the staged task and retry.',
        };
      }
      if (typeof item.task_repo !== 'string' || !TASK_SAFE_ID_RE.test(item.task_repo)) {
        return {
          ok: false,
          error: `tasks[${i}] has invalid task_repo ${JSON.stringify(item.task_repo)}`,
          nextAction: 'Use lowercase letters, digits, hyphens, or underscores for task repo.',
        };
      }
      if (typeof item.task_slug !== 'string' || !TASK_SAFE_ID_RE.test(item.task_slug)) {
        return {
          ok: false,
          error: `tasks[${i}] has invalid task_slug ${JSON.stringify(item.task_slug)}`,
          nextAction: 'Use lowercase letters, digits, hyphens, or underscores for task slug.',
        };
      }
      const hasManifest = isObj(item.files_manifest) && Object.keys(item.files_manifest).length > 0;
      const hasDigest = typeof item.manifest_digest === 'string' && TASK_SHA256_RE.test(item.manifest_digest);
      const hasProofId = typeof item.proof_id === 'string' && TASK_SAFE_ID_RE.test(item.proof_id);
      if (!hasManifest && !hasDigest) {
        return {
          ok: false,
          error: `tasks[${i}] requires files_manifest or manifest_digest`,
          nextAction: 'Re-upload the staged task and retry.',
        };
      }
      if (!hasManifest && !hasProofId) {
        return {
          ok: false,
          error: `tasks[${i}] manifest_digest without inline files_manifest requires proof_id`,
          nextAction: 'Prove the task or supply files_manifest.',
        };
      }
      const targetKey = `${item.task_repo}/${item.task_slug}`;
      if (seenTargets.has(targetKey)) {
        return {
          ok: false,
          error: `duplicate task target in batch import_task: ${targetKey}`,
          nextAction: 'Give each task in the batch a unique task_repo/task_slug.',
        };
      }
      seenTargets.add(targetKey);
      const stagedKey = `${itemUh}:${item.staging_id}`;
      if (seenStaged.has(stagedKey)) {
        return {
          ok: false,
          error: `duplicate staging_id in batch import_task: ${item.staging_id}`,
          nextAction: 'Each staged upload can only appear once in a batch.',
        };
      }
      seenStaged.add(stagedKey);
      if (hasProofId) {
        const pid = item.proof_id as string;
        if (seenProofs.has(pid)) {
          return {
            ok: false,
            error: `duplicate proof_id in batch import_task: ${pid}`,
            nextAction: 'Each proven task in a batch must reference its own Proof ID.',
          };
        }
        seenProofs.add(pid);
      }
    }
  } else {
    if (typeof parsed.task_repo !== 'string' || !TASK_SAFE_ID_RE.test(parsed.task_repo)) {
      return {
        ok: false,
        error: `invalid task_repo ${JSON.stringify(parsed.task_repo)}`,
        nextAction: 'Use lowercase letters, digits, hyphens, or underscores for task repo.',
      };
    }
    if (typeof parsed.task_slug !== 'string' || !TASK_SAFE_ID_RE.test(parsed.task_slug)) {
      return {
        ok: false,
        error: `invalid task_slug ${JSON.stringify(parsed.task_slug)}`,
        nextAction: 'Use lowercase letters, digits, hyphens, or underscores for task slug.',
      };
    }
  }
  const noteRes = sanitizeAuditText(body.note, 'note', false);
  if (!noteRes.ok) {
    return {
      ok: false,
      error: noteRes.error,
      nextAction: `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`,
    };
  }
  return {
    ok: true,
    value: {
      changeId: body.changeId as string,
      editsJson: JSON.stringify(parsed),
      note: noteRes.value,
      ...(typeof body.expectedInstalledDigest === 'string'
        ? { expectedInstalledDigest: body.expectedInstalledDigest }
        : {}),
      ...(typeof body.expectedBaseRelease === 'string' ? { expectedBaseRelease: body.expectedBaseRelease } : {}),
    },
  };
}

function normalizeOptionalCoversList(raw: unknown, label: string): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    throw new DraftRefused(
      `${label} must be an array of strings`,
      400,
      `Provide a valid list of ${label} entries and retry.`
    );
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !TASK_COVERS_TOKEN_RE.test(item.trim())) {
      throw new DraftRefused(
        `invalid ${label} entry ${JSON.stringify(item)}`,
        400,
        `Fix the invalid ${label} entry and retry.`
      );
    }
    const clean = item.trim();
    if (!out.includes(clean)) out.push(clean);
  }
  return out;
}

export async function prepareDraftBenchmarkTask(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  stagedTaskStore: StagedTaskStore;
  volumeReader?: TaskVolumeReader;
  callerUserId: string;
  changeId: unknown;
  stagingId: unknown;
  taskRepo: unknown;
  taskSlug: unknown;
  overwriteTask?: unknown;
  suiteName?: unknown;
  workType?: unknown;
  margin?: unknown;
  marginRationale?: unknown;
  proofId?: unknown;
  coversSkills?: unknown;
  coversMcpServers?: unknown;
  coversHarnesses?: unknown;
  note?: unknown;
}): Promise<PreparedDraftBenchmarkTask> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  if (typeof opts.stagingId !== 'string' || !opts.stagingId.trim()) {
    throw new DraftRefused(
      'stagingId is required — upload a benchmark task folder or .zip archive first',
      400,
      'Upload a UTF-8 text-only Harbor task folder or .zip archive before drafting.'
    );
  }
  const lookup = await opts.stagedTaskStore.getOrRehydrateForUser(
    opts.stagingId.trim(),
    opts.callerUserId,
    opts.volumeReader ? { catalog: opts.catalog, target: opts.target, reader: opts.volumeReader } : undefined
  );
  if (!lookup.ok) {
    throw new DraftRefused(
      lookup.error,
      lookup.status,
      'Re-upload the benchmark task folder or .zip archive under your signed-in account and retry.'
    );
  }
  const staged = lookup.record;

  const taskRepo = typeof opts.taskRepo === 'string' ? opts.taskRepo.trim() : '';
  const taskSlug = typeof opts.taskSlug === 'string' ? opts.taskSlug.trim() : '';
  if (!TASK_SAFE_ID_RE.test(taskRepo)) {
    throw new DraftRefused(
      `invalid taskRepo ${JSON.stringify(opts.taskRepo)}: expected lowercase letters, digits, hyphens, or underscores`,
      400,
      'Use lowercase letters, digits, hyphens, or underscores for taskRepo.'
    );
  }
  if (!TASK_SAFE_ID_RE.test(taskSlug)) {
    throw new DraftRefused(
      `invalid taskSlug ${JSON.stringify(opts.taskSlug)}: expected lowercase letters, digits, hyphens, or underscores`,
      400,
      'Use lowercase letters, digits, hyphens, or underscores for taskSlug.'
    );
  }
  const overwriteTask = Boolean(opts.overwriteTask);

  let suiteName: string | null = null;
  let workType = 'general';
  let margin: number | undefined;
  let marginRationale: string | undefined;
  if (typeof opts.suiteName === 'string' && opts.suiteName.trim()) {
    const cleanSuite = opts.suiteName.trim();
    if (!TASK_SAFE_ID_RE.test(cleanSuite)) {
      throw new DraftRefused(
        `invalid suiteName ${JSON.stringify(cleanSuite)}: expected lowercase letters, digits, hyphens, or underscores`,
        400,
        'Use lowercase letters, digits, hyphens, or underscores for suiteName.'
      );
    }
    suiteName = cleanSuite;
    if (typeof opts.workType === 'string' && opts.workType.trim()) {
      const cleanWt = opts.workType.trim();
      if (!TASK_WORK_TYPE_RE.test(cleanWt)) {
        throw new DraftRefused(
          `invalid workType ${JSON.stringify(cleanWt)}`,
          400,
          'Use plain letters, digits, spaces, dots, underscores, or hyphens for workType.'
        );
      }
      workType = cleanWt;
    }
    if (opts.margin !== undefined && opts.margin !== null && opts.margin !== '') {
      const mNum = Number(opts.margin);
      if (!Number.isFinite(mNum) || mNum <= 0 || mNum >= 1) {
        throw new DraftRefused(
          'margin must be a finite number strictly between 0 and 1',
          400,
          'Enter a margin strictly between 0 and 1 (for example 0.10).'
        );
      }
      margin = Math.round(mNum * 10000) / 10000;
    }
    marginRationale = normalizeOptionalMarginRationale(opts.marginRationale);
  } else if (opts.marginRationale !== undefined && opts.marginRationale !== null && opts.marginRationale !== '') {
    // Still validate even if standalone so malformed input is never silently ignored.
    normalizeOptionalMarginRationale(opts.marginRationale);
  }

  const proofId = normalizeOptionalProofId(opts.proofId);

  const coversSkills = normalizeOptionalCoversList(opts.coversSkills, 'coversSkills');
  const coversMcpServers = normalizeOptionalCoversList(opts.coversMcpServers, 'coversMcpServers');
  const coversHarnesses = normalizeOptionalCoversList(opts.coversHarnesses, 'coversHarnesses');

  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  let snapshot;
  try {
    snapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: opts.apiCall,
      runSql: opts.runSql,
      includeKillSwitch: false,
      includeCodingAgentConfig: false,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const activeEvalSuite = parseActiveEvalSuiteFromKitYaml(snapshot.kitYamlText);
  const payloadObj: Record<string, unknown> = {
    mode: 'import_task',
    staging_user_hash: staged.stagingUserHash,
    staging_id: staged.stagingId,
    task_repo: taskRepo,
    task_slug: taskSlug,
    files_manifest: staged.filesManifest,
    overwrite_task: overwriteTask,
    ...(proofId ? { proof_id: proofId } : {}),
    ...(suiteName
      ? {
          suite_name: suiteName,
          work_type: workType,
          ...(margin !== undefined ? { margin } : {}),
          ...(marginRationale ? { margin_rationale: marginRationale } : {}),
        }
      : {}),
    ...(coversSkills && coversSkills.length > 0 ? { covers_skills: coversSkills } : {}),
    ...(coversMcpServers && coversMcpServers.length > 0 ? { covers_mcp_servers: coversMcpServers } : {}),
    ...(coversHarnesses && coversHarnesses.length > 0 ? { covers_harnesses: coversHarnesses } : {}),
  };

  const editsJson = JSON.stringify(payloadObj);
  if (Buffer.byteLength(editsJson, 'utf8') > MAX_TASK_EDITS_BYTES) {
    throw new DraftRefused(
      `edits_json exceeds ${MAX_TASK_EDITS_BYTES} bytes`,
      400,
      'Reduce the number of files in the benchmark task and retry.'
    );
  }

  const taskRelPath = `evals/harbor/tasks/${taskRepo}/${taskSlug}`;
  const diffLines: InputEditDiffLine[] = [
    {
      file: taskRelPath,
      path: `${staged.files.length} UTF-8 text files (${staged.totalBytes} B)`,
      op: overwriteTask ? 'set' : 'add',
      oldValue: overwriteTask ? '(existing custom task)' : null,
      newValue: staged.taskName ?? `${taskRepo}/${taskSlug}`,
      accessImpact: false,
    },
  ];
  const targetSuiteRel = suiteName ? `envs/${opts.target}/suites/${suiteName}.yaml` : null;
  if (targetSuiteRel) {
    diffLines.push({
      file: `evals/harbor/${targetSuiteRel}`,
      path: 'tasks',
      op: 'add_unique',
      oldValue: null,
      newValue: `tasks/${taskRepo}/${taskSlug}`,
      accessImpact: false,
    });
  }

  const caveats: string[] = [
    proofId
      ? `Drafting passes proof_id=${proofId}; cap-draft-change verifies _uploaded_proofs/${proofId}/report.json against files_manifest before attaching the task with a gating margin (fail-closed).`
      : 'Drafting runs static validation only (solvability_checked: false). This task will show "not proven" until oracle PASS and nop FAIL trials are recorded for its checksum in cap_evals.harbor_trials.',
  ];
  if (targetSuiteRel && targetSuiteRel === activeEvalSuite) {
    caveats.push(
      overwriteTask
        ? `Overwriting a task in the active default suite (${activeEvalSuite}) changes its checksum: prior rolling baselines stop matching this task ("checksum changed") and older named --baseline-run-ids will not match suite_digest.`
        : `Adding a task to the active default suite (${activeEvalSuite}) leaves it without a baseline on the first runs ("added", excluded from delta; below 2 shared tasks reads Incomplete) and older named --baseline-run-ids will not match the updated suite_digest.`
    );
  }

  return {
    changeId: opts.changeId as string,
    mode: 'import_task',
    editsJson,
    taskRepo,
    taskSlug,
    suiteName,
    proofId: proofId ?? null,
    diffLines,
    caveats,
    touchesAccess: false,
    kitYamlHasComments: false,
    baseRelease: snapshot.baseRelease,
    installedDigest: snapshot.installedDigest,
    note: noteRes.value,
    summary: suiteName
      ? `${overwriteTask ? 'Replace' : 'Add'} benchmark task ${taskRepo}/${taskSlug} and attach to suite ${suiteName}`
      : `${overwriteTask ? 'Replace' : 'Add'} standalone benchmark task ${taskRepo}/${taskSlug}`,
  };
}

export async function prepareDraftBenchmarkTaskBatch(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  stagedTaskStore: StagedTaskStore;
  volumeReader?: TaskVolumeReader;
  callerUserId: string;
  changeId: unknown;
  tasks: unknown;
  note?: unknown;
}): Promise<PreparedDraftBenchmarkTask> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  if (!Array.isArray(opts.tasks) || opts.tasks.length === 0) {
    throw new DraftRefused(
      'tasks must be a non-empty array of staged benchmark tasks',
      400,
      'Select at least one staged benchmark task and retry.'
    );
  }
  if (opts.tasks.length > MAX_BATCH_IMPORT_TASKS) {
    throw new DraftRefused(
      `batch import_task exceeds maximum of ${MAX_BATCH_IMPORT_TASKS} tasks (got ${opts.tasks.length})`,
      400,
      `Select at most ${MAX_BATCH_IMPORT_TASKS} tasks per governed change set.`
    );
  }

  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  const seenTargets = new Set<string>();
  const seenStaged = new Set<string>();
  const seenProofs = new Set<string>();
  const resolvedItems: Array<{
    payloadItem: Record<string, unknown>;
    taskRepo: string;
    taskSlug: string;
    suiteName: string | null;
    overwriteTask: boolean;
    proofId?: string;
    stagedFilesCount: number;
    stagedTotalBytes: number;
    stagedTaskName: string | null;
    stagingUserHash: string;
  }> = [];

  for (let i = 0; i < opts.tasks.length; i++) {
    const item: unknown = opts.tasks[i];
    if (!isObj(item)) {
      throw new DraftRefused(`tasks[${i}] must be an object`, 400, 'Fix the batch task payload and retry.');
    }
    if (typeof item.stagingId !== 'string' || !item.stagingId.trim()) {
      throw new DraftRefused(
        `tasks[${i}].stagingId is required`,
        400,
        'Upload and stage every task in the batch before drafting.'
      );
    }
    const lookup = await opts.stagedTaskStore.getOrRehydrateForUser(
      item.stagingId.trim(),
      opts.callerUserId,
      opts.volumeReader ? { catalog: opts.catalog, target: opts.target, reader: opts.volumeReader } : undefined
    );
    if (!lookup.ok) {
      throw new DraftRefused(
        `tasks[${i}]: ${lookup.error}`,
        lookup.status,
        'Re-upload the staged task under your signed-in account and retry.'
      );
    }
    const staged = lookup.record;
    const taskRepo = typeof item.taskRepo === 'string' ? item.taskRepo.trim() : '';
    const taskSlug = typeof item.taskSlug === 'string' ? item.taskSlug.trim() : '';
    if (!TASK_SAFE_ID_RE.test(taskRepo)) {
      throw new DraftRefused(
        `tasks[${i}] invalid taskRepo ${JSON.stringify(item.taskRepo)}`,
        400,
        'Use lowercase letters, digits, hyphens, or underscores for taskRepo.'
      );
    }
    if (!TASK_SAFE_ID_RE.test(taskSlug)) {
      throw new DraftRefused(
        `tasks[${i}] invalid taskSlug ${JSON.stringify(item.taskSlug)}`,
        400,
        'Use lowercase letters, digits, hyphens, or underscores for taskSlug.'
      );
    }

    const targetKey = `${taskRepo}/${taskSlug}`;
    if (seenTargets.has(targetKey)) {
      throw new DraftRefused(
        `duplicate task target in batch: ${targetKey}`,
        400,
        'Give each task in the batch a distinct taskRepo/taskSlug.'
      );
    }
    seenTargets.add(targetKey);

    const stagedKey = `${staged.stagingUserHash}:${staged.stagingId}`;
    if (seenStaged.has(stagedKey)) {
      throw new DraftRefused(
        `duplicate stagingId in batch: ${staged.stagingId}`,
        400,
        'Each staged task may only be selected once per batch.'
      );
    }
    seenStaged.add(stagedKey);

    const proofId = normalizeOptionalProofId(item.proofId);
    if (proofId) {
      if (seenProofs.has(proofId)) {
        throw new DraftRefused(
          `duplicate proofId in batch: ${proofId}`,
          400,
          'Each proven task in a batch must carry its own distinct Proof ID.'
        );
      }
      seenProofs.add(proofId);
    }

    const overwriteTask = Boolean(item.overwriteTask);
    let suiteName: string | null = null;
    let workType = 'general';
    let margin: number | undefined;
    let marginRationale: string | undefined;
    if (typeof item.suiteName === 'string' && item.suiteName.trim()) {
      const cleanSuite = item.suiteName.trim();
      if (!TASK_SAFE_ID_RE.test(cleanSuite)) {
        throw new DraftRefused(
          `tasks[${i}] invalid suiteName ${JSON.stringify(cleanSuite)}`,
          400,
          'Use lowercase letters, digits, hyphens, or underscores for suiteName.'
        );
      }
      suiteName = cleanSuite;
      if (typeof item.workType === 'string' && item.workType.trim()) {
        const cleanWt = item.workType.trim();
        if (!TASK_WORK_TYPE_RE.test(cleanWt)) {
          throw new DraftRefused(
            `tasks[${i}] invalid workType ${JSON.stringify(cleanWt)}`,
            400,
            'Use plain letters, digits, spaces, dots, underscores, or hyphens for workType.'
          );
        }
        workType = cleanWt;
      }
      if (item.margin !== undefined && item.margin !== null && item.margin !== '') {
        const mNum = Number(item.margin);
        if (!Number.isFinite(mNum) || mNum <= 0 || mNum >= 1) {
          throw new DraftRefused(
            `tasks[${i}].margin must be a finite number strictly between 0 and 1`,
            400,
            'Enter a margin strictly between 0 and 1 (for example 0.10).'
          );
        }
        margin = Math.round(mNum * 10000) / 10000;
      }
      marginRationale = normalizeOptionalMarginRationale(item.marginRationale);
    } else if (item.marginRationale !== undefined && item.marginRationale !== null && item.marginRationale !== '') {
      normalizeOptionalMarginRationale(item.marginRationale);
    }

    const coversSkills = normalizeOptionalCoversList(item.coversSkills, `tasks[${i}].coversSkills`);
    const coversMcpServers = normalizeOptionalCoversList(item.coversMcpServers, `tasks[${i}].coversMcpServers`);
    const coversHarnesses = normalizeOptionalCoversList(item.coversHarnesses, `tasks[${i}].coversHarnesses`);

    // The worker verifies the compact digest against the proof's full file manifest.
    const manifestFields: Record<string, unknown> = proofId
      ? { manifest_digest: canonicalManifestDigest(staged.filesManifest) }
      : { files_manifest: staged.filesManifest };

    const payloadItem: Record<string, unknown> = {
      staging_id: staged.stagingId,
      task_repo: taskRepo,
      task_slug: taskSlug,
      ...manifestFields,
      overwrite_task: overwriteTask,
      ...(proofId ? { proof_id: proofId } : {}),
      ...(suiteName
        ? {
            suite_name: suiteName,
            work_type: workType,
            ...(margin !== undefined ? { margin } : {}),
            ...(marginRationale ? { margin_rationale: marginRationale } : {}),
          }
        : {}),
      ...(coversSkills && coversSkills.length > 0 ? { covers_skills: coversSkills } : {}),
      ...(coversMcpServers && coversMcpServers.length > 0 ? { covers_mcp_servers: coversMcpServers } : {}),
      ...(coversHarnesses && coversHarnesses.length > 0 ? { covers_harnesses: coversHarnesses } : {}),
    };

    resolvedItems.push({
      payloadItem,
      taskRepo,
      taskSlug,
      suiteName,
      overwriteTask,
      proofId,
      stagedFilesCount: staged.files.length,
      stagedTotalBytes: staged.totalBytes,
      stagedTaskName: staged.taskName,
      stagingUserHash: staged.stagingUserHash,
    });
  }

  const topUserHash = resolvedItems[0].stagingUserHash;
  const editsJson = JSON.stringify({
    mode: 'import_task',
    staging_user_hash: topUserHash,
    tasks: resolvedItems.map((entry) =>
      entry.stagingUserHash === topUserHash
        ? entry.payloadItem
        : { staging_user_hash: entry.stagingUserHash, ...entry.payloadItem }
    ),
  });
  const validated = validateDraftBenchmarkTaskInput({ changeId: opts.changeId, editsJson, note: noteRes.value });
  if (!validated.ok) throw new DraftRefused(validated.error, 400, validated.nextAction);

  let snapshot;
  try {
    snapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: opts.apiCall,
      runSql: opts.runSql,
      includeKillSwitch: false,
      includeCodingAgentConfig: false,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const activeEvalSuite = parseActiveEvalSuiteFromKitYaml(snapshot.kitYamlText);
  if (
    !benchmarkJobParameters(
      validated.value.changeId,
      editsJson,
      noteRes.value,
      opts.callerUserId,
      snapshot.baseRelease,
      snapshot.installedDigest
    )
  )
    throw new DraftRefused(BATCH_TOO_LARGE, 400, BATCH_NEXT_ACTION);

  const diffLines: InputEditDiffLine[] = [];
  let touchesActiveDefault = false;
  let allProven = true;
  for (const entry of resolvedItems) {
    if (!entry.proofId) allProven = false;
    diffLines.push({
      file: `evals/harbor/tasks/${entry.taskRepo}/${entry.taskSlug}`,
      path: `${entry.stagedFilesCount} UTF-8 text files (${entry.stagedTotalBytes} B)`,
      op: entry.overwriteTask ? 'set' : 'add',
      oldValue: entry.overwriteTask ? '(existing custom task)' : null,
      newValue: entry.stagedTaskName ?? `${entry.taskRepo}/${entry.taskSlug}`,
      accessImpact: false,
    });
    if (entry.suiteName) {
      const targetSuiteRel = `envs/${opts.target}/suites/${entry.suiteName}.yaml`;
      if (targetSuiteRel === activeEvalSuite) touchesActiveDefault = true;
      diffLines.push({
        file: `evals/harbor/${targetSuiteRel}`,
        path: 'tasks',
        op: 'add_unique',
        oldValue: null,
        newValue: `tasks/${entry.taskRepo}/${entry.taskSlug}`,
        accessImpact: false,
      });
    }
  }

  const caveats: string[] = [
    allProven
      ? `All-or-nothing batch draft (${resolvedItems.length} proven tasks): cap-draft-change verifies every proof report against its canonical manifest_digest before writing one governed change set (fail-closed).`
      : `All-or-nothing batch draft (${resolvedItems.length} tasks, mixed proof status): unproven tasks join as non-gating diagnostics until oracle PASS and nop FAIL trials are recorded.`,
  ];
  if (touchesActiveDefault && activeEvalSuite) {
    caveats.push(
      `One or more tasks target the active default suite (${activeEvalSuite}): older named --baseline-run-ids will not match the updated suite_digest.`
    );
  }

  const first = resolvedItems[0];
  const uniqueSuites = [...new Set(resolvedItems.map((r) => r.suiteName).filter((s): s is string => Boolean(s)))];
  const suiteSummary =
    uniqueSuites.length === 1 ? uniqueSuites[0] : uniqueSuites.length > 1 ? `${uniqueSuites.length} suites` : null;

  return {
    changeId: opts.changeId as string,
    mode: 'import_task',
    editsJson,
    taskRepo: first.taskRepo,
    taskSlug: first.taskSlug,
    suiteName: uniqueSuites.length === 1 ? uniqueSuites[0] : null,
    proofId: null,
    batchTaskCount: resolvedItems.length,
    diffLines,
    caveats,
    touchesAccess: false,
    kitYamlHasComments: false,
    baseRelease: snapshot.baseRelease,
    installedDigest: snapshot.installedDigest,
    note: noteRes.value,
    summary: suiteSummary
      ? `Add ${resolvedItems.length} benchmark tasks in one governed change set (${suiteSummary})`
      : `Add ${resolvedItems.length} standalone benchmark tasks in one governed change set`,
  };
}

export async function prepareRemoveBenchmarkTask(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  taskRepo: unknown;
  taskSlug: unknown;
  detachFromSuites?: unknown;
  note?: unknown;
}): Promise<PreparedDraftBenchmarkTask> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  const taskRepo = typeof opts.taskRepo === 'string' ? opts.taskRepo.trim() : '';
  const taskSlug = typeof opts.taskSlug === 'string' ? opts.taskSlug.trim() : '';
  if (!TASK_SAFE_ID_RE.test(taskRepo) || !TASK_SAFE_ID_RE.test(taskSlug)) {
    throw new DraftRefused(
      'valid taskRepo and taskSlug are required for remove_benchmark_task',
      400,
      'Select an installed custom task to remove and retry.'
    );
  }
  let detachFromSuites: 'all' | string[] = 'all';
  if (Array.isArray(opts.detachFromSuites)) {
    const cleanSuites: string[] = [];
    for (const s of opts.detachFromSuites) {
      if (typeof s !== 'string' || !TASK_SAFE_ID_RE.test(s.trim())) {
        throw new DraftRefused(
          `invalid suite name in detachFromSuites: ${JSON.stringify(s)}`,
          400,
          'Pass valid suite names or omit detachFromSuites to detach from all suites.'
        );
      }
      cleanSuites.push(s.trim());
    }
    detachFromSuites = cleanSuites;
  }
  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  let snapshot;
  try {
    snapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: opts.apiCall,
      runSql: opts.runSql,
      includeKillSwitch: false,
      includeCodingAgentConfig: false,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const payloadObj = {
    mode: 'remove_task',
    task_repo: taskRepo,
    task_slug: taskSlug,
    detach_from_suites: detachFromSuites,
  };

  return {
    changeId: opts.changeId as string,
    mode: 'remove_task',
    editsJson: JSON.stringify(payloadObj),
    taskRepo,
    taskSlug,
    suiteName: null,
    diffLines: [
      {
        file: `evals/harbor/tasks/${taskRepo}/${taskSlug}`,
        path: 'task directory + referencing suite entries',
        op: 'delete',
        oldValue: `tasks/${taskRepo}/${taskSlug}`,
        newValue: null,
        accessImpact: false,
      },
    ],
    caveats: [
      'Non-active targeted suites that become empty are removed automatically; drafting refuses if removing this task would leave the active eval_suite empty.',
    ],
    touchesAccess: false,
    kitYamlHasComments: false,
    baseRelease: snapshot.baseRelease,
    installedDigest: snapshot.installedDigest,
    note: noteRes.value,
    summary: `Remove custom benchmark task ${taskRepo}/${taskSlug} and detach from suites`,
  };
}

// ---- L1c Typed Quick-Path Preparers & App-SP SCIM Existence Check ----

const MAX_SCIM_PRINCIPAL_LEN = 256;
export const MAX_SCIM_PRINCIPALS = 50;

export function validateAddModelServiceDraftInput(
  body: Json,
  env?: string
): DraftValidationResult<ValidatedAddModelServiceInput> {
  const changeIdErr = validateChangeIdField(body.changeId);
  if (changeIdErr) {
    return {
      ok: false,
      error: changeIdErr,
      nextAction: "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..').",
    };
  }
  if (typeof body.editsJson !== 'string' || !body.editsJson.trim()) {
    return {
      ok: false,
      error: 'editsJson is required and must be a JSON object for add_model_service',
      nextAction: 'Specify service_name and primary_model before drafting.',
    };
  }
  let parsed: { payload: AddModelServicePayload; editsJson: string };
  try {
    parsed = parseAddModelServiceJson(body.editsJson, env);
  } catch (e) {
    return {
      ok: false,
      error: errorMessage(e),
      nextAction: 'Provide a valid service_name and system.ai.* model(s) and retry.',
    };
  }
  if (parsed.payload.fallback_model && body.acknowledgedFallbackCompatibility !== true) {
    return {
      ok: false,
      error:
        'Explicit fallback compatibility acknowledgement (acknowledgedFallbackCompatibility: true) is required when fallback_model is set',
      nextAction: formatFallbackCompatibilityAckLabel(parsed.payload.fallback_model, parsed.payload.primary_model),
    };
  }
  const noteRes = sanitizeAuditText(body.note, 'note', false);
  if (!noteRes.ok) {
    return {
      ok: false,
      error: noteRes.error,
      nextAction: `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`,
    };
  }
  const expectedInstalledDigest =
    typeof body.expectedInstalledDigest === 'string' && body.expectedInstalledDigest.trim()
      ? body.expectedInstalledDigest.trim()
      : undefined;
  const expectedBaseRelease =
    typeof body.expectedBaseRelease === 'string' && body.expectedBaseRelease.trim()
      ? body.expectedBaseRelease.trim()
      : undefined;

  return {
    ok: true,
    value: {
      changeId: body.changeId as string,
      editsJson: parsed.editsJson,
      note: noteRes.value,
      ...(expectedInstalledDigest ? { expectedInstalledDigest } : {}),
      ...(expectedBaseRelease ? { expectedBaseRelease } : {}),
    },
  };
}

export function validateRollbackPartDraftInput(body: Json): DraftValidationResult<ValidatedRollbackPartInput> {
  const changeIdErr = validateChangeIdField(body.changeId);
  if (changeIdErr) {
    return {
      ok: false,
      error: changeIdErr,
      nextAction: "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..').",
    };
  }
  if (typeof body.editsJson !== 'string' || !body.editsJson.trim()) {
    return {
      ok: false,
      error: 'editsJson is required and must be a JSON object for rollback_part',
      nextAction: 'Select an approved historical snapshot and part before drafting a rollback.',
    };
  }
  let parsed: { editsJson: string };
  try {
    parsed = parseRollbackPartJson(body.editsJson);
  } catch (e) {
    return {
      ok: false,
      error: errorMessage(e),
      nextAction: 'Provide a valid 64-character SHA-256 target_digest and supported part_kind.',
    };
  }
  const noteRes = sanitizeAuditText(body.note, 'note', false);
  if (!noteRes.ok) {
    return {
      ok: false,
      error: noteRes.error,
      nextAction: `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`,
    };
  }
  const expectedInstalledDigest =
    typeof body.expectedInstalledDigest === 'string' && body.expectedInstalledDigest.trim()
      ? body.expectedInstalledDigest.trim()
      : undefined;
  const expectedBaseRelease =
    typeof body.expectedBaseRelease === 'string' && body.expectedBaseRelease.trim()
      ? body.expectedBaseRelease.trim()
      : undefined;

  return {
    ok: true,
    value: {
      changeId: body.changeId as string,
      editsJson: parsed.editsJson,
      note: noteRes.value,
      ...(expectedInstalledDigest ? { expectedInstalledDigest } : {}),
      ...(expectedBaseRelease ? { expectedBaseRelease } : {}),
    },
  };
}

async function readOptionalSnapshotFileObo(
  runSql: SqlRunner,
  catalog: string,
  target: string,
  digest: string,
  relPath: string
): Promise<string | null> {
  if (!PLAIN_CATALOG_RE.test(catalog) || !ENV_NAME_RE.test(target) || !SHA256_RE.test(digest)) {
    throw new InputEditError('invalid catalog, target, or digest when reading inputs snapshot', 400);
  }
  if (hasPathMeta(relPath) && !relPath.includes('/')) {
    throw new InputEditError(`invalid snapshot path ${JSON.stringify(relPath)}`, 400);
  }
  if (relPath.startsWith('/') || relPath.includes('..') || relPath.includes('\\')) {
    throw new InputEditError(`invalid snapshot path ${JSON.stringify(relPath)}`, 400);
  }
  const volPath = `/Volumes/${catalog}/cap_ops/inputs/${target}/${digest}/${relPath}`;
  try {
    const rows = await runSql(
      `SELECT value FROM read_files('${volPath}', format => 'text', wholeText => true) LIMIT 1`
    );
    const raw = rows[0]?.[0];
    return typeof raw === 'string' ? raw : null;
  } catch (e) {
    const kind = classifyDatabricksError(e);
    if (kind === 'not_found') return null;
    if (kind === 'permission_denied') {
      throw new DraftRefused(
        `Permission denied reading ${volPath}: your account needs READ_VOLUME on ${catalog}.cap_ops.inputs`,
        403,
        `Ask a workspace admin to grant READ_VOLUME on ${catalog}.cap_ops.inputs (via the approvers group).`
      );
    }
    throw e;
  }
}

const THIS_SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_BASE_MODEL_SERVICES_CANDIDATES = [
  path.resolve(THIS_SERVER_DIR, '../../../../bundles/core/resources/model_services.yml'),
  path.resolve(THIS_SERVER_DIR, '../../../bundles/core/resources/model_services.yml'),
];

function extractOverlayModelServicesMap(overlayText: string | null, env: string): Record<string, unknown> {
  if (!overlayText || !overlayText.trim()) return {};
  const doc = parsePlainKitYaml(overlayText);
  const targets = isObj(doc.targets) ? doc.targets : {};
  const kitTarget = isObj(targets.kit) ? targets.kit : isObj(targets[env]) ? targets[env] : {};
  const targetRes = isObj(kitTarget.resources) ? kitTarget.resources : {};
  if (isObj(targetRes.model_services)) {
    return targetRes.model_services;
  }
  const topRes = isObj(doc.resources) ? doc.resources : {};
  return isObj(topRes.model_services) ? topRes.model_services : {};
}

export function loadBaseModelServiceNamesFromDisk(env: string): Set<string> {
  const names = new Set<string>([
    ...KIT_DEFAULT_MODEL_SERVICES,
    ...ADMIN_ONLY_MODEL_SERVICES,
    ...EVAL_ONLY_MODEL_SERVICES,
  ]);
  for (const candidatePath of REPO_BASE_MODEL_SERVICES_CANDIDATES) {
    try {
      if (fs.existsSync(candidatePath)) {
        const raw = fs.readFileSync(candidatePath, 'utf8');
        for (const k of Object.keys(extractOverlayModelServicesMap(raw, env))) {
          names.add(k);
        }
        break;
      }
    } catch {
      // Non-fatal in packaged environments where repo root is absent.
    }
  }
  return names;
}

export async function prepareAddModelServiceDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  spApiCall?: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  payload: unknown;
  note?: unknown;
}): Promise<PreparedAddModelServiceDraft> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  let snapshot;
  try {
    snapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: opts.apiCall,
      runSql: opts.runSql,
      includeKillSwitch: false,
      includeCodingAgentConfig: true,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  // Check collisions against BOTH base bundles/core/resources/model_services.yml AND overlay model_services_<env>.yml!
  const existingOverlayServices = loadBaseModelServiceNamesFromDisk(opts.target);
  try {
    const [baseSnapshotText, overlayText] = await Promise.all([
      readOptionalSnapshotFileObo(
        opts.runSql,
        opts.catalog,
        opts.target,
        snapshot.installedDigest,
        'bundles/core/resources/model_services.yml'
      ),
      readOptionalSnapshotFileObo(
        opts.runSql,
        opts.catalog,
        opts.target,
        snapshot.installedDigest,
        `bundles/core/resources/model_services_${opts.target}.yml`
      ),
    ]);
    for (const svc of Object.keys(extractOverlayModelServicesMap(baseSnapshotText, opts.target))) {
      existingOverlayServices.add(svc);
    }
    for (const svc of Object.keys(extractOverlayModelServicesMap(overlayText, opts.target))) {
      existingOverlayServices.add(svc);
    }
  } catch (e) {
    if (e instanceof DraftRefused) throw e;
  }

  let evaluated;
  try {
    evaluated = buildAddModelServiceOps(snapshot, opts.payload, opts.target, existingOverlayServices);
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  // Rule #204: Whenever a fallback model is specified, require strict boolean acknowledgedFallbackCompatibility === true!
  if (evaluated.payload.fallback_model) {
    const rawAck = isObj(opts.payload)
      ? opts.payload.acknowledgedFallbackCompatibility !== undefined
        ? opts.payload.acknowledgedFallbackCompatibility
        : opts.payload.acknowledged_fallback_compatibility
      : undefined;
    if (rawAck !== true) {
      throw new DraftRefused(
        'Explicit fallback compatibility acknowledgement (acknowledgedFallbackCompatibility: true) is required when fallback_model is set',
        400,
        formatFallbackCompatibilityAckLabel(evaluated.payload.fallback_model, evaluated.payload.primary_model)
      );
    }
  }

  // Verify at preview (before the confirm card) that both backing destination models EXIST in `system.ai`
  // via the caller-verified App SP client (`spApiCall`, NEVER OBO user token — Databricks Apps user tokens
  // cannot request `unity-catalog` scope). Runs strictly AFTER OBO `readInstalledInputsObo` succeeded.
  if (!opts.spApiCall) {
    throw new DraftRefused(
      'App service principal client (spApiCall) is required to verify system.ai destination models (user OBO tokens lack unity-catalog scope).',
      503,
      'Retry through the deployed Command Center server route or assistant.'
    );
  }
  const spApi = opts.spApiCall;

  const primaryCheck = await verifySystemAiDestinationModelExists(spApi, evaluated.payload.primary_model, 'primary');
  if (!primaryCheck.ok) {
    throw new DraftRefused(
      primaryCheck.error,
      primaryCheck.status,
      primaryCheck.nextAction,
      primaryCheck.suggestedDestinationModel
        ? {
            field: 'primary',
            service: evaluated.payload.primary_model,
            destinationModel: primaryCheck.suggestedDestinationModel,
          }
        : undefined
    );
  }

  if (evaluated.payload.fallback_model) {
    const fallbackCheck = await verifySystemAiDestinationModelExists(
      spApi,
      evaluated.payload.fallback_model,
      'fallback'
    );
    if (!fallbackCheck.ok) {
      throw new DraftRefused(
        fallbackCheck.error,
        fallbackCheck.status,
        fallbackCheck.nextAction,
        fallbackCheck.suggestedDestinationModel
          ? {
              field: 'fallback',
              service: evaluated.payload.fallback_model,
              destinationModel: fallbackCheck.suggestedDestinationModel,
            }
          : undefined
      );
    }
  }

  if (evaluated.payload.pilot_principals && evaluated.payload.pilot_principals.length > 0) {
    const pilotAudit = await auditExternalNames(spApi, {
      principals: evaluated.payload.pilot_principals,
    });
    if (pilotAudit.errors.length > 0) {
      throw new DraftRefused(
        `External-name audit failed: ${pilotAudit.errors.join('; ')}`,
        400,
        'Verify each pilot principal exists in this workspace (user email, group name, or service principal ID) and retry.'
      );
    }
    if (pilotAudit.warnings.length > 0) {
      evaluated.warnings.push(...pilotAudit.warnings);
    }
  }

  const changeId = opts.changeId as string;
  const fallbackNote = evaluated.payload.fallback_model ? ` (fallback ${evaluated.payload.fallback_model})` : '';
  const evalOnlyNote =
    !evaluated.payload.add_to_claude_models && !evaluated.payload.add_to_codex_models
      ? " — eval-only: not in developers' model picker"
      : '';
  const summary = `Add org model service '${evaluated.payload.service_name}' (${evaluated.payload.primary_model}${fallbackNote}${evalOnlyNote}) in change set '${changeId}'`;

  return {
    changeId,
    payload: evaluated.payload,
    editsJson: evaluated.editsJson,
    diffLines: evaluated.diffLines,
    touchesAccess: evaluated.touchesAccess,
    kitYamlHasComments:
      snapshot.kitYamlHasComments &&
      (evaluated.payload.add_to_extra_model_services ||
        Boolean(evaluated.payload.model_label) ||
        Boolean(evaluated.payload.pilot_principals?.length)),
    warnings: evaluated.warnings,
    baseRelease: snapshot.baseRelease,
    installedDigest: snapshot.installedDigest,
    note: noteRes.value,
    summary,
  };
}

/**
 * Prepares a per-part rollback (`rollback_part`) strictly from `cap_obs.change_approvals_v1` (OBO SQL)
 * + immutable `/Volumes/<catalog>/cap_ops/inputs/<target>/<targetDigest>/` (NEVER `cap_ops/changes/`).
 * Enforces all 5 refusals and scans diff values for invisible/private-use Unicode (`<U+XXXX>`).
 */
export function validateRollbackAgentList(opts: {
  agentsRaw: unknown;
  whereLabel: string;
  currentCatalog: string;
  currentGrantedServices: ReadonlySet<string>;
  currentKilledServicesSet: ReadonlySet<string>;
  allowedSystemAiRefs?: ReadonlySet<string>;
}): void {
  const {
    agentsRaw,
    whereLabel,
    currentCatalog,
    currentGrantedServices,
    currentKilledServicesSet,
    allowedSystemAiRefs = new Set(),
  } = opts;
  if (!Array.isArray(agentsRaw) || agentsRaw.length === 0) {
    throw new DraftRefused(
      `invalid rollback config: ${whereLabel} enabled_agents must be a non-empty list`,
      400,
      'Choose a snapshot whose coding-agent-config.json defines valid enabled_agents.'
    );
  }
  const prefix = `${currentCatalog}.cap_gateway.`;
  for (const entry of agentsRaw) {
    if (!isObj(entry) || typeof entry.agent !== 'string') continue;
    const cfg = isObj(entry.config) ? entry.config : {};
    const modelsSec = isObj(cfg.models) ? cfg.models : {};
    const svcs = Array.isArray(modelsSec.model_services)
      ? modelsSec.model_services.filter((x): x is string => typeof x === 'string')
      : [];
    const dm = isObj(cfg.default_models) ? cfg.default_models : {};
    const svcSet = new Set(svcs);
    for (const [k, v] of Object.entries(dm)) {
      if (typeof v === 'string' && !svcSet.has(v)) {
        throw new DraftRefused(
          `invalid rollback config: ${entry.agent} default_models.${k} (${v}) is not in model_services`,
          400,
          'Restore or update the harness model list before rolling back default_models.'
        );
      }
    }
    for (const fqn of [...svcs, ...Object.values(dm).filter((x): x is string => typeof x === 'string')]) {
      const clean = fqn.endsWith('[1m]') ? fqn.slice(0, -4) : fqn;
      if (
        clean === 'cap_assistant' ||
        clean.endsWith('.cap_gateway.cap_assistant') ||
        clean === 'system.ai.cap_assistant'
      ) {
        throw new DraftRefused(
          `invalid rollback config: ${entry.agent} references admin-only cap_assistant`,
          400,
          'cap_assistant cannot appear in developer harness model lists.'
        );
      }
      if (clean.startsWith('system.ai.')) {
        if (!DIRECT_SYSTEM_AI_MODEL_RE.test(clean)) {
          throw new DraftRefused(
            `invalid rollback config: ${entry.agent} references malformed system.ai model ${JSON.stringify(fqn)}`,
            400,
            'Ensure every direct system.ai.<model> FQN matches ^system.ai.[A-Za-z0-9][A-Za-z0-9._-]{0,127}$.'
          );
        }
        if (!allowedSystemAiRefs.has(`agent:${entry.agent}|${clean}`)) {
          throw new DraftRefused(
            `invalid rollback config: ${entry.agent} introduces unapproved direct system.ai model ${JSON.stringify(fqn)}`,
            400,
            'Rolling back can only preserve or restore direct system.ai.* refs already present in the approved snapshot.'
          );
        }
        continue;
      }
      if (!clean.startsWith(prefix)) {
        throw new DraftRefused(
          `invalid rollback config: ${entry.agent} references ${fqn}, outside current catalog ${currentCatalog}`,
          400,
          'Select a snapshot matching the current Unity Catalog.'
        );
      }
      const shortSvc = clean.slice(prefix.length);
      if (!currentGrantedServices.has(shortSvc)) {
        throw new DraftRefused(
          `invalid rollback config: ${entry.agent} references '${shortSvc}', which is removed from current terraform.extra_model_services`,
          400,
          `Re-add '${shortSvc}' to terraform.extra_model_services before rolling back this harness config.`
        );
      }
      if (currentKilledServicesSet.has(shortSvc)) {
        throw new DraftRefused(
          `invalid rollback config: ${entry.agent} references model service '${shortSvc}' which is currently killed in kill-switch.json`,
          400,
          `Restore '${shortSvc}' in kill-switch.json before rolling back a config that routes traffic to it.`
        );
      }
    }
  }
}

export async function prepareRollbackPartDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  payload: unknown;
  note?: unknown;
}): Promise<PreparedRollbackPartDraft> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  // Refusal #5: Unknown/unsupported part_kind or path traversal in digest/part name.
  let parsedPayload: { payload: RollbackPartPayload; editsJson: string };
  try {
    parsedPayload = validateRollbackPartPayload(opts.payload);
  } catch (e) {
    throw new DraftRefused(
      errorMessage(e),
      400,
      'Provide a valid 64-character SHA-256 target_digest and supported part_kind (model_service, mcp_servers, skills, coding_agent_config, client_pins, or kill_switch).'
    );
  }
  const { payload, editsJson } = parsedPayload;

  let currentSnapshot;
  try {
    currentSnapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: opts.apiCall,
      runSql: opts.runSql,
      includeKillSwitch: true,
      includeCodingAgentConfig: true,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  // Refusal #2: Target digest equals currently applied inputs_digest (no-op rollback refused).
  if (payload.target_digest === currentSnapshot.installedDigest) {
    throw new DraftRefused(
      `no-op rollback refused: target_digest ${payload.target_digest.slice(0, 12)} equals currently applied inputs_digest`,
      400,
      'Select an earlier approved snapshot whose inputs_digest differs from the currently applied configuration.'
    );
  }

  // Refusal #1: Target digest not found in cap_obs.change_approvals_v1 for this env (accepting tree_inputs OR base_inputs, matching draft_change.py).
  const approvalsTable = `${opts.catalog}.cap_obs.change_approvals_v1`;
  let approvalRows: string[][];
  try {
    approvalRows = await opts.runSql(
      'SELECT 1 FROM IDENTIFIER(:tbl) WHERE env = :env AND (tree_inputs = :digest OR base_inputs = :digest) LIMIT 1',
      {
        tbl: approvalsTable,
        env: opts.target,
        digest: payload.target_digest,
      }
    );
  } catch (e) {
    const kind = classifyDatabricksError(e);
    if (kind === 'not_found') {
      throw new DraftRefused(
        UPGRADE_NOT_FINISHED_NOTE,
        409,
        `Complete the kit upgrade and apply so ${approvalsTable} is available before rolling back parts.`
      );
    }
    if (kind === 'permission_denied') {
      throw new DraftRefused(
        `Permission denied reading ${approvalsTable}: your account needs SELECT on ${approvalsTable}`,
        403,
        `Ask a workspace admin to grant SELECT on ${approvalsTable} (via obs_readers or approvers).`
      );
    }
    throw e;
  }
  if (approvalRows.length === 0) {
    throw new DraftRefused(
      `target_digest ${JSON.stringify(payload.target_digest)} was not found as an approved tree_inputs (or base_inputs) in ${approvalsTable} for env=${JSON.stringify(opts.target)}`,
      400,
      'Choose a historical inputs digest that has an approval row in cap_obs.change_approvals_v1 for this environment.'
    );
  }

  // Refusal #3: Target digest's immutable /Volumes/<catalog>/cap_ops/inputs/<target>/<digest>/ snapshot missing/unreadable.
  const targetKitText = await readOptionalSnapshotFileObo(
    opts.runSql,
    opts.catalog,
    opts.target,
    payload.target_digest,
    `config/${opts.target}/kit.yaml`
  );
  if (targetKitText === null) {
    throw new DraftRefused(
      `historical inputs snapshot '/Volumes/${opts.catalog}/cap_ops/inputs/${opts.target}/${payload.target_digest}' is missing or unreadable`,
      404,
      'Select another approved snapshot whose immutable files are still present in cap_ops/inputs.'
    );
  }
  let targetKitDoc: Record<string, unknown>;
  try {
    targetKitDoc = parsePlainKitYaml(targetKitText);
  } catch (e) {
    throw new DraftRefused(
      `historical kit.yaml in ${payload.target_digest.slice(0, 12)} is unreadable: ${errorMessage(e)}`,
      409,
      'Select another approved snapshot with plain YAML configuration.'
    );
  }

  const currentCatalog =
    typeof currentSnapshot.kitDoc.catalog === 'string' && currentSnapshot.kitDoc.catalog.trim()
      ? currentSnapshot.kitDoc.catalog.trim()
      : opts.catalog;
  const currentTf = isObj(currentSnapshot.kitDoc.terraform) ? currentSnapshot.kitDoc.terraform : {};
  const currentExtraServices = Array.isArray(currentTf.extra_model_services)
    ? currentTf.extra_model_services.filter((x): x is string => typeof x === 'string')
    : [];
  const currentGrantedServices = new Set<string>([...KIT_DEFAULT_MODEL_SERVICES, ...currentExtraServices]);
  const currentDefinedServices = new Set<string>([
    ...KIT_DEFAULT_MODEL_SERVICES,
    ...ADMIN_ONLY_MODEL_SERVICES,
    ...EVAL_ONLY_MODEL_SERVICES,
    ...currentExtraServices,
  ]);
  const currentKilledServicesSet = new Set<string>(currentKilledServices(currentSnapshot.killSwitchDoc));

  const diffLines: InputEditDiffLine[] = [];
  let touchesAccess = false;
  let kitYamlTouched = false;

  const validateAgentListAgainstCurrent = (
    agentsRaw: unknown,
    whereLabel: string,
    allowedSystemAiRefs: ReadonlySet<string> = new Set()
  ): void => {
    validateRollbackAgentList({
      agentsRaw,
      whereLabel,
      currentCatalog,
      currentGrantedServices,
      currentKilledServicesSet,
      allowedSystemAiRefs,
    });
  };

  // Refusal #4: Per-part extraction, diffing, and live-schema re-validation.
  if (payload.part_kind === 'model_service') {
    const svc = payload.part_name ?? '';
    const [tgtKsText, tgtCfgText] = await Promise.all([
      readOptionalSnapshotFileObo(
        opts.runSql,
        opts.catalog,
        opts.target,
        payload.target_digest,
        `config/${opts.target}/kill-switch.json`
      ),
      readOptionalSnapshotFileObo(
        opts.runSql,
        opts.catalog,
        opts.target,
        payload.target_digest,
        `config/${opts.target}/coding-agent-config.json`
      ),
    ]);

    // 1. Restore kill-switch membership for `svc` from target kill-switch.json
    const curKilled = currentKilledServices(currentSnapshot.killSwitchDoc);
    let nextKilled = [...curKilled];
    if (tgtKsText !== null) {
      const tgtKs = parseJsonStrict(tgtKsText, 'historical kill-switch.json');
      if (isObj(tgtKs) && Array.isArray(tgtKs.killed_model_services)) {
        const histKilled = tgtKs.killed_model_services.filter((x): x is string => typeof x === 'string');
        if (histKilled.includes(svc) && !curKilled.includes(svc)) {
          nextKilled.push(svc);
        } else if (!histKilled.includes(svc) && curKilled.includes(svc)) {
          nextKilled = nextKilled.filter((s) => s !== svc);
        }
      }
    }
    if (!strictEqual(curKilled, nextKilled)) {
      touchesAccess = true;
      diffLines.push({
        file: 'kill-switch.json',
        path: 'killed_model_services',
        op: 'set',
        oldValue: curKilled,
        newValue: nextKilled,
        accessImpact: true,
      });
    }
    const nextKilledServicesSet = new Set<string>(nextKilled);

    // 2. Restore terraform.extra_model_services and model_labels.<svc> in kit.yaml
    const curTf = isObj(currentSnapshot.kitDoc.terraform) ? currentSnapshot.kitDoc.terraform : {};
    const tgtTf = isObj(targetKitDoc.terraform) ? targetKitDoc.terraform : {};
    const curExtra = Array.isArray(curTf.extra_model_services)
      ? curTf.extra_model_services.filter((x): x is string => typeof x === 'string')
      : [];
    const tgtExtra = Array.isArray(tgtTf.extra_model_services)
      ? tgtTf.extra_model_services.filter((x): x is string => typeof x === 'string')
      : [];
    const hadExtra = tgtExtra.includes(svc);
    const hasExtra = curExtra.includes(svc);
    let nextExtra = [...curExtra];
    if (hadExtra && !hasExtra) nextExtra.push(svc);
    else if (!hadExtra && hasExtra) nextExtra = nextExtra.filter((s) => s !== svc);
    if (!strictEqual(curExtra, nextExtra)) {
      kitYamlTouched = true;
      touchesAccess = true;
      diffLines.push({
        file: 'kit.yaml',
        path: 'terraform.extra_model_services',
        op: 'set',
        oldValue: curExtra,
        newValue: nextExtra,
        accessImpact: true,
      });
    }
    const nextGrantedServices = new Set<string>([...KIT_DEFAULT_MODEL_SERVICES, ...nextExtra]);

    const curLabels = isObj(currentSnapshot.kitDoc.model_labels) ? currentSnapshot.kitDoc.model_labels : {};
    const tgtLabels = isObj(targetKitDoc.model_labels) ? targetKitDoc.model_labels : {};
    const oldLabel = curLabels[svc] ?? null;
    const newLabel = tgtLabels[svc] ?? null;
    if (!strictEqual(oldLabel, newLabel)) {
      kitYamlTouched = true;
      diffLines.push({
        file: 'kit.yaml',
        path: `model_labels.${svc}`,
        op: newLabel === null ? 'delete' : 'set',
        oldValue: oldLabel,
        newValue: newLabel,
        accessImpact: false,
      });
    }

    // 3. Restore `<catalog>.cap_gateway.<svc>` presence in enabled_agents model_services and validate against resulting state
    const curAgents = Array.isArray(currentSnapshot.codingAgentConfigDoc?.enabled_agents)
      ? currentSnapshot.codingAgentConfigDoc.enabled_agents
      : [];
    const mergedAgents = structuredClone(curAgents) as Array<Record<string, unknown>>;
    let tgtCfgDoc: Record<string, unknown> | null = null;
    if (tgtCfgText !== null && currentSnapshot.codingAgentConfigDoc) {
      const parsedTgtCfg = parseJsonStrict(tgtCfgText, 'historical coding-agent-config.json');
      if (isObj(parsedTgtCfg)) {
        tgtCfgDoc = parsedTgtCfg;
        if (Array.isArray(parsedTgtCfg.enabled_agents)) {
          const fq = `${currentCatalog}.cap_gateway.${svc}`;
          for (const curAgent of mergedAgents) {
            if (!isObj(curAgent) || typeof curAgent.agent !== 'string') continue;
            const tgtAgent = parsedTgtCfg.enabled_agents.find(
              (a: unknown) => isObj(a) && a.agent === curAgent.agent
            ) as Record<string, unknown> | undefined;
            if (!tgtAgent) continue;
            const curCfg = isObj(curAgent.config) ? curAgent.config : {};
            const tgtAgentCfg = isObj(tgtAgent.config) ? tgtAgent.config : {};
            const curModels =
              isObj(curCfg.models) && Array.isArray(curCfg.models.model_services)
                ? (curCfg.models.model_services as string[])
                : [];
            const tgtModels =
              isObj(tgtAgentCfg.models) && Array.isArray(tgtAgentCfg.models.model_services)
                ? (tgtAgentCfg.models.model_services as string[])
                : [];
            const hadInTgt = tgtModels.includes(fq);
            const hasInCur = curModels.includes(fq);
            let nextModels = [...curModels];
            if (hadInTgt && !hasInCur) nextModels.push(fq);
            else if (!hadInTgt && hasInCur) nextModels = nextModels.filter((m) => m !== fq);
            if (!strictEqual(curModels, nextModels)) {
              if (isObj(curCfg.models)) curCfg.models.model_services = nextModels;
              diffLines.push({
                file: 'coding-agent-config.json',
                path: `enabled_agents[${curAgent.agent}].config.models.model_services`,
                op: 'set',
                oldValue: curModels,
                newValue: nextModels,
                accessImpact: false,
              });
            }
          }
        }
      }
    }
    if (currentSnapshot.codingAgentConfigDoc && mergedAgents.length > 0) {
      const allowedSystemAiRefs = collectApprovedRollbackSystemAiRefs({
        currentCfg: currentSnapshot.codingAgentConfigDoc,
        targetCfg: tgtCfgDoc,
        partKind: 'model_service',
        partName: svc,
      });
      validateRollbackAgentList({
        agentsRaw: mergedAgents,
        whereLabel: 'merged coding-agent-config.json',
        currentCatalog,
        currentGrantedServices: nextGrantedServices,
        currentKilledServicesSet: nextKilledServicesSet,
        allowedSystemAiRefs,
      });
    }
  } else if (payload.part_kind === 'mcp_servers') {
    const tgtCfgText = await readOptionalSnapshotFileObo(
      opts.runSql,
      opts.catalog,
      opts.target,
      payload.target_digest,
      `config/${opts.target}/coding-agent-config.json`
    );
    if (!tgtCfgText || !currentSnapshot.codingAgentConfigDoc) {
      throw new DraftRefused(
        `coding-agent-config.json is missing in snapshot ${payload.target_digest.slice(0, 12)}`,
        404,
        'Choose an approved snapshot that includes coding-agent-config.json.'
      );
    }
    const tgtCfg = parseJsonStrict(tgtCfgText, 'historical coding-agent-config.json');
    if (!isObj(tgtCfg)) {
      throw new DraftRefused(
        'historical coding-agent-config.json must be a JSON object',
        409,
        'Choose another snapshot.'
      );
    }
    const oldVal = currentSnapshot.codingAgentConfigDoc.mcp_servers ?? null;
    const newVal = tgtCfg.mcp_servers ?? null;
    if (!strictEqual(oldVal, newVal)) {
      diffLines.push({
        file: 'coding-agent-config.json',
        path: 'mcp_servers',
        op: newVal === null ? 'delete' : 'set',
        oldValue: oldVal,
        newValue: newVal,
        accessImpact: false,
      });
    }
  } else if (payload.part_kind === 'skills') {
    const tgtCfgText = await readOptionalSnapshotFileObo(
      opts.runSql,
      opts.catalog,
      opts.target,
      payload.target_digest,
      `config/${opts.target}/coding-agent-config.json`
    );
    if (!tgtCfgText || !currentSnapshot.codingAgentConfigDoc) {
      throw new DraftRefused(
        `coding-agent-config.json is missing in snapshot ${payload.target_digest.slice(0, 12)}`,
        404,
        'Choose an approved snapshot that includes coding-agent-config.json.'
      );
    }
    const tgtCfg = parseJsonStrict(tgtCfgText, 'historical coding-agent-config.json');
    if (!isObj(tgtCfg)) {
      throw new DraftRefused(
        'historical coding-agent-config.json must be a JSON object',
        409,
        'Choose another snapshot.'
      );
    }
    const extractSkillsList = (doc: Record<string, unknown>): string[] => {
      const s = doc.skills;
      if (Array.isArray(s)) return s.filter((x): x is string => typeof x === 'string');
      if (isObj(s) && Array.isArray(s.names)) return s.names.filter((x): x is string => typeof x === 'string');
      return [];
    };
    const tgtSkillsList = extractSkillsList(tgtCfg);
    for (const fqn of tgtSkillsList) {
      const parts = fqn.split('.');
      if (
        parts.length === 3 &&
        (parts[1] === 'cap_skills_beta' || parts[1] === 'cap_skills_stable') &&
        parts[0] !== currentCatalog
      ) {
        throw new DraftRefused(
          `invalid rollback config: skill ${JSON.stringify(fqn)} references catalog ${JSON.stringify(parts[0])}, expected ${JSON.stringify(currentCatalog)}`,
          400,
          'Select a snapshot created in this workspace catalog.'
        );
      }
    }
    const skillFilter = payload.part_name ?? '';
    if (skillFilter) {
      const matchesSkill = (fqn: string) => {
        const last = fqn.split('.').pop() ?? '';
        return last === skillFilter || last.startsWith(`${skillFilter}-v`);
      };
      const curSkillsList = extractSkillsList(currentSnapshot.codingAgentConfigDoc);
      const nextSkillsList = [
        ...curSkillsList.filter((s) => !matchesSkill(s)),
        ...tgtSkillsList.filter((s) => matchesSkill(s)),
      ];
      if (!strictEqual(curSkillsList, nextSkillsList)) {
        diffLines.push({
          file: 'coding-agent-config.json',
          path: `skills[${skillFilter}]`,
          op: 'set',
          oldValue: curSkillsList,
          newValue: nextSkillsList,
          accessImpact: false,
        });
      }
    } else {
      const oldVal = currentSnapshot.codingAgentConfigDoc.skills ?? null;
      const newVal = tgtCfg.skills ?? null;
      if (!strictEqual(oldVal, newVal)) {
        diffLines.push({
          file: 'coding-agent-config.json',
          path: 'skills',
          op: newVal === null ? 'delete' : 'set',
          oldValue: oldVal,
          newValue: newVal,
          accessImpact: false,
        });
      }
    }
  } else if (payload.part_kind === 'coding_agent_config') {
    const tgtCfgText = await readOptionalSnapshotFileObo(
      opts.runSql,
      opts.catalog,
      opts.target,
      payload.target_digest,
      `config/${opts.target}/coding-agent-config.json`
    );
    if (!tgtCfgText || !currentSnapshot.codingAgentConfigDoc) {
      throw new DraftRefused(
        `coding-agent-config.json is missing in snapshot ${payload.target_digest.slice(0, 12)}`,
        404,
        'Choose an approved snapshot that includes coding-agent-config.json.'
      );
    }
    const tgtCfg = parseJsonStrict(tgtCfgText, 'historical coding-agent-config.json');
    if (!isObj(tgtCfg)) {
      throw new DraftRefused(
        'historical coding-agent-config.json must be a JSON object',
        409,
        'Choose another snapshot.'
      );
    }
    const allowedSystemAiRefs = collectApprovedRollbackSystemAiRefs({
      currentCfg: currentSnapshot.codingAgentConfigDoc,
      targetCfg: tgtCfg,
      partKind: 'coding_agent_config',
      partName: payload.part_name,
    });
    const curAgents = Array.isArray(currentSnapshot.codingAgentConfigDoc.enabled_agents)
      ? currentSnapshot.codingAgentConfigDoc.enabled_agents
      : [];
    const tgtAgents = Array.isArray(tgtCfg.enabled_agents) ? tgtCfg.enabled_agents : [];
    const targetAgentFilter = payload.part_name ?? '';
    let nextCfgDoc: Record<string, unknown>;
    if (targetAgentFilter) {
      const mergedAgents = structuredClone(curAgents) as Array<Record<string, unknown>>;
      const tgtMatch = tgtAgents.find((a) => isObj(a) && a.agent === targetAgentFilter) as
        | Record<string, unknown>
        | undefined;
      const curIdx = mergedAgents.findIndex((a) => isObj(a) && a.agent === targetAgentFilter);
      if (tgtMatch) {
        if (curIdx >= 0) mergedAgents[curIdx] = structuredClone(tgtMatch);
        else mergedAgents.push(structuredClone(tgtMatch));
      } else if (curIdx >= 0) {
        mergedAgents.splice(curIdx, 1);
      }
      nextCfgDoc = {
        ...currentSnapshot.codingAgentConfigDoc,
        enabled_agents: mergedAgents,
        ...(tgtCfg.default_agent === targetAgentFilter ? { default_agent: targetAgentFilter } : {}),
      };
    } else {
      nextCfgDoc = tgtCfg;
    }

    validateAgentListAgainstCurrent(
      nextCfgDoc.enabled_agents,
      'historical coding-agent-config.json',
      allowedSystemAiRefs
    );
    if (isObj(nextCfgDoc.smart_defaults)) {
      const tiers: unknown[] = Array.isArray(nextCfgDoc.smart_defaults.tiers) ? nextCfgDoc.smart_defaults.tiers : [];
      for (let i = 0; i < tiers.length; i++) {
        const tier = tiers[i];
        if (!isObj(tier) || typeof tier.recommended_model !== 'string') continue;
        const rm = tier.recommended_model;
        if (rm === 'cap_assistant' || rm.endsWith('.cap_gateway.cap_assistant') || rm === 'system.ai.cap_assistant') {
          throw new DraftRefused(
            `invalid rollback config: smart_defaults.tiers[${i}].recommended_model references admin-only cap_assistant`,
            400,
            'cap_assistant cannot appear in developer smart_defaults.'
          );
        }
        if (rm.startsWith('system.ai.')) {
          if (!DIRECT_SYSTEM_AI_MODEL_RE.test(rm)) {
            throw new DraftRefused(
              `invalid rollback config: smart_defaults.tiers[${i}].recommended_model (${JSON.stringify(rm)}) is not a valid system.ai.<model> FQN`,
              400,
              'Ensure every direct system.ai.<model> FQN matches ^system.ai.[A-Za-z0-9][A-Za-z0-9._-]{0,127}$.'
            );
          }
          if (!allowedSystemAiRefs.has(`smart_defaults|${rm}`)) {
            throw new DraftRefused(
              `invalid rollback config: smart_defaults.tiers[${i}].recommended_model introduces unapproved direct system.ai model ${JSON.stringify(rm)}`,
              400,
              'Rolling back can only preserve or restore direct system.ai.* refs already present in the approved snapshot.'
            );
          }
        }
      }
    }

    for (const key of ['default_agent', 'enabled_agents', 'smart_defaults'] as const) {
      const oldVal = currentSnapshot.codingAgentConfigDoc[key] ?? null;
      const newVal = nextCfgDoc[key] ?? null;
      if (!strictEqual(oldVal, newVal)) {
        diffLines.push({
          file: 'coding-agent-config.json',
          path: key,
          op: newVal === null ? 'delete' : 'set',
          oldValue: oldVal,
          newValue: newVal,
          accessImpact: false,
        });
      }
    }
  } else if (payload.part_kind === 'client_pins') {
    const [curClientText, tgtClientText] = await Promise.all([
      readOptionalSnapshotFileObo(
        opts.runSql,
        opts.catalog,
        opts.target,
        currentSnapshot.installedDigest,
        `config/${opts.target}/client.json`
      ),
      readOptionalSnapshotFileObo(
        opts.runSql,
        opts.catalog,
        opts.target,
        payload.target_digest,
        `config/${opts.target}/client.json`
      ),
    ]);
    if (tgtClientText === null) {
      throw new DraftRefused(
        `client.json is missing in snapshot ${payload.target_digest.slice(0, 12)}`,
        404,
        'Choose an approved snapshot that includes config/<env>/client.json.'
      );
    }
    const curClient = curClientText ? parseJsonStrict(curClientText, 'current client.json') : null;
    const tgtClient = parseJsonStrict(tgtClientText, 'historical client.json');
    if (!isObj(tgtClient) || Object.keys(tgtClient).length === 0) {
      throw new DraftRefused('historical client.json must be a non-empty JSON object', 400, 'Choose another snapshot.');
    }
    if (!strictEqual(curClient, tgtClient)) {
      diffLines.push({
        file: 'client.json',
        path: 'client_pins',
        op: 'set',
        oldValue: curClient,
        newValue: tgtClient,
        accessImpact: false,
      });
    }
  } else {
    // kill_switch
    const tgtKsText = await readOptionalSnapshotFileObo(
      opts.runSql,
      opts.catalog,
      opts.target,
      payload.target_digest,
      `config/${opts.target}/kill-switch.json`
    );
    if (tgtKsText === null) {
      throw new DraftRefused(
        `kill-switch.json is missing in snapshot ${payload.target_digest.slice(0, 12)}`,
        404,
        'Choose an approved snapshot that includes config/<env>/kill-switch.json.'
      );
    }
    const tgtKs = parseJsonStrict(tgtKsText, 'historical kill-switch.json');
    if (!isObj(tgtKs) || !Array.isArray(tgtKs.killed_model_services)) {
      throw new DraftRefused(
        'historical kill-switch.json is missing killed_model_services array',
        400,
        'Choose another snapshot.'
      );
    }
    for (const svc of tgtKs.killed_model_services) {
      if (typeof svc !== 'string' || !currentDefinedServices.has(svc)) {
        throw new DraftRefused(
          `invalid rollback config: historical kill-switch.json lists ${JSON.stringify(svc)}, which is not in current defined model services`,
          400,
          'Choose a snapshot whose killed_model_services only names currently defined org model services.'
        );
      }
    }
    const oldKs = currentSnapshot.killSwitchDoc?.killed_model_services ?? [];
    const newKs = tgtKs.killed_model_services;
    if (!strictEqual(oldKs, newKs)) {
      touchesAccess = false;
      diffLines.push({
        file: 'kill-switch.json',
        path: 'killed_model_services',
        op: 'set',
        oldValue: oldKs,
        newValue: newKs,
        accessImpact: false,
      });
    }
  }

  if (diffLines.length === 0) {
    const partDesc = payload.part_name ? `${payload.part_kind}:${payload.part_name}` : payload.part_kind;
    throw new DraftRefused(
      `nothing to draft: part ${JSON.stringify(partDesc)} in snapshot ${payload.target_digest.slice(0, 12)} already matches currently applied inputs`,
      400,
      'Select an earlier approved snapshot where this part differs from the currently applied version.'
    );
  }

  const unicodeScan = escapeVisibleUnicode(`${JSON.stringify(diffLines)}\n${noteRes.value}`);
  const warnings: string[] = [];
  if (payload.part_kind === 'model_service') {
    warnings.push(MODEL_SERVICE_ROLLBACK_ROUTING_NOTE);
  }
  if (unicodeScan.hasInvisible) {
    warnings.push(
      `Invisible or private-use Unicode characters (${unicodeScan.count}) were detected in the historical snapshot and escaped as <U+XXXX> below.`
    );
  }

  const changeId = opts.changeId as string;
  const partLabel = payload.part_name ? `${payload.part_kind} '${payload.part_name}'` : payload.part_kind;
  const summary = `Roll back ${partLabel} to approved snapshot ${payload.target_digest.slice(0, 12)} in change set '${changeId}'`;

  return {
    changeId,
    payload,
    editsJson,
    diffLines,
    touchesAccess,
    kitYamlHasComments: kitYamlTouched && currentSnapshot.kitYamlHasComments,
    warnings,
    hasInvisibleUnicode: unicodeScan.hasInvisible,
    baseRelease: currentSnapshot.baseRelease,
    installedDigest: currentSnapshot.installedDigest,
    note: noteRes.value,
    summary,
  };
}

function hasForbiddenScimChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      code === 0x7f ||
      code === 0x85 ||
      code === 0x2028 ||
      code === 0x2029 ||
      value[i] === '"' ||
      value[i] === "'" ||
      value[i] === '\\'
    ) {
      return true;
    }
  }
  return false;
}

export function escapeScimFilterValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function validateScimPrincipal(raw: unknown, label = 'principal'): string {
  if (typeof raw !== 'string') {
    throw new DraftRefused(`${label} must be a string`, 400, 'Enter a valid Databricks user email or group name.');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new DraftRefused(`${label} cannot be empty`, 400, 'Enter a valid Databricks user email or group name.');
  }
  if (trimmed.length > MAX_SCIM_PRINCIPAL_LEN) {
    throw new DraftRefused(
      `${label} exceeds maximum length of ${MAX_SCIM_PRINCIPAL_LEN} characters`,
      400,
      'Enter a shorter Databricks user email or group name.'
    );
  }
  if (hasForbiddenScimChars(trimmed)) {
    throw new DraftRefused(
      `${label} contains forbidden control characters, quotes, or backslashes`,
      400,
      'Remove quotes, backslashes, or control characters from the principal name and retry.'
    );
  }
  return trimmed;
}

function validatePrincipalList(raw: unknown, label: string): string[] {
  if (!Array.isArray(raw)) {
    throw new DraftRefused(
      `${label} must be an array of principal strings`,
      400,
      'Provide a list of user/group names.'
    );
  }
  if (raw.length > MAX_SCIM_PRINCIPALS) {
    throw new DraftRefused(
      `${label} exceeds maximum of ${MAX_SCIM_PRINCIPALS} principals (got ${raw.length})`,
      400,
      `Specify at most ${MAX_SCIM_PRINCIPALS} principals per change set and retry.`
    );
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const p = validateScimPrincipal(raw[i], `${label}[${i}]`);
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

/**
 * Verifies every principal being added exists in the workspace SCIM Users or Groups directory.
 * MUST be called ONLY AFTER the OBO gate (current_user + readInstallRecord + OBO kit.yaml) passes,
 * using cap-admin's SP `apiCall` (read-only GET).
 */
export async function verifyPrincipalsExistScim(spApiCall: ApiCall, principals: readonly string[]): Promise<void> {
  const missing: string[] = [];
  for (const rawPrincipal of principals) {
    const principal = validateScimPrincipal(rawPrincipal, 'principal');
    const escaped = escapeScimFilterValue(principal);
    let usersRaw: unknown;
    let groupsRaw: unknown;
    try {
      [usersRaw, groupsRaw] = await Promise.all([
        spApiCall('GET', '/api/2.0/preview/scim/v2/Users', {
          filter: `userName eq "${escaped}"`,
          attributes: 'userName',
          count: '5',
        }),
        spApiCall('GET', '/api/2.0/preview/scim/v2/Groups', {
          filter: `displayName eq "${escaped}"`,
          attributes: 'displayName',
          count: '5',
        }),
      ]);
    } catch (e) {
      if (e instanceof DraftRefused) throw e;
      const status = classifyDatabricksError(e) === 'permission_denied' ? 403 : 502;
      throw new DraftRefused(
        `workspace SCIM directory check failed (${errorMessage(e)}); nothing was drafted`,
        status,
        status === 403
          ? "Verify the app's service principal can read workspace SCIM Users/Groups, then retry."
          : 'Retry in a few seconds; the workspace SCIM directory lookup failed and nothing was drafted.'
      );
    }

    const userResources = isObj(usersRaw) && Array.isArray(usersRaw.Resources) ? usersRaw.Resources : [];
    const groupResources = isObj(groupsRaw) && Array.isArray(groupsRaw.Resources) ? groupsRaw.Resources : [];

    const userMatch = userResources.some(
      (r) => isObj(r) && typeof r.userName === 'string' && r.userName.toLowerCase() === principal.toLowerCase()
    );
    const groupMatch = groupResources.some(
      (r) => isObj(r) && typeof r.displayName === 'string' && r.displayName === principal
    );

    if (!userMatch && !groupMatch) missing.push(principal);
  }
  if (missing.length) {
    // errorMessage clips at 300 characters. Keep the outcome and only
    // complete names so a truncated name can never be mistaken for an ID.
    let message = `${missing.length} of ${principals.length} not found in workspace SCIM Users or Groups. No proposal was prepared.`;
    let omitted = 0;
    for (const name of missing) {
      const next = `${message} ${JSON.stringify(name)}`;
      if (next.length <= 270) message = next;
      else omitted++;
    }
    throw new DraftRefused(
      omitted ? `${message} (${omitted} omitted)` : message,
      400,
      'Enter an existing Databricks user email (userName) or workspace group (displayName) and retry.'
    );
  }
}

function installedKillableServices(kitDoc: Record<string, unknown>): Set<string> {
  const tf = isObj(kitDoc.terraform) ? kitDoc.terraform : {};
  const extra = Array.isArray(tf.extra_model_services)
    ? tf.extra_model_services.filter((x): x is string => typeof x === 'string')
    : [];
  return new Set([...KIT_DEFAULT_MODEL_SERVICES, ...ADMIN_ONLY_MODEL_SERVICES, ...EVAL_ONLY_MODEL_SERVICES, ...extra]);
}

function currentKilledServices(killSwitchDoc: Record<string, unknown> | null): string[] {
  if (!killSwitchDoc || !Array.isArray(killSwitchDoc.killed_model_services)) return [];
  return killSwitchDoc.killed_model_services.filter((x): x is string => typeof x === 'string');
}

export async function prepareKillModelServiceDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  service: unknown;
  note?: unknown;
}): Promise<PreparedEditInputsDraft> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  if (typeof opts.service !== 'string' || !SERVICE_SHORT_NAME_RE.test(opts.service.trim())) {
    throw new DraftRefused(
      'service must be a valid short model service name (e.g. coding_fast or cap_assistant)',
      400,
      'Select an installed kit model service short name and retry.'
    );
  }
  const service = opts.service.trim();
  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  let snapshot;
  try {
    snapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: opts.apiCall,
      runSql: opts.runSql,
      includeKillSwitch: true,
      includeCodingAgentConfig: true,
      optionalCodingAgentConfig: true,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const killable = installedKillableServices(snapshot.kitDoc);
  if (!killable.has(service)) {
    throw new DraftRefused(
      `model service ${JSON.stringify(service)} is not an installed org model service (${[...killable].sort().join(', ')})`,
      400,
      'Choose an installed kit model service (coding_default, coding_fast, coding_codex, cap_assistant, or extra_model_services).'
    );
  }

  const killed = currentKilledServices(snapshot.killSwitchDoc);
  if (killed.includes(service)) {
    throw new DraftRefused(
      `model service ${JSON.stringify(service)} is already killed in kill-switch.json`,
      400,
      'Choose Turn on from the model row menu or Action picker if you want to restore this service.'
    );
  }

  const ops: EditInputsOp[] = [
    { file: 'kill-switch.json', op: 'add_unique', path: ['killed_model_services'], value: service },
  ];

  let evaluated;
  try {
    evaluated = applyEditInputsAndDiff(snapshot, ops);
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const changeId = opts.changeId as string;
  return {
    changeId,
    ops: evaluated.ops,
    editsJson: evaluated.editsJson,
    diffLines: evaluated.diffLines,
    touchesAccess: evaluated.touchesAccess,
    kitYamlHasComments: evaluated.kitYamlHasComments,
    filesTouched: evaluated.filesTouched,
    baseRelease: snapshot.baseRelease,
    installedDigest: snapshot.installedDigest,
    note: noteRes.value,
    summary: `Kill model service '${service}' in change set '${changeId}'`,
  };
}

export async function prepareRestoreModelServiceDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  changeId: unknown;
  service: unknown;
  note?: unknown;
}): Promise<PreparedEditInputsDraft> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  if (typeof opts.service !== 'string' || !SERVICE_SHORT_NAME_RE.test(opts.service.trim())) {
    throw new DraftRefused(
      'service must be a valid short model service name (e.g. coding_fast or cap_assistant)',
      400,
      'Select a currently killed kit model service and retry.'
    );
  }
  const service = opts.service.trim();
  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  let snapshot;
  try {
    snapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: opts.apiCall,
      runSql: opts.runSql,
      includeKillSwitch: true,
      includeCodingAgentConfig: true,
      optionalCodingAgentConfig: true,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const killed = currentKilledServices(snapshot.killSwitchDoc);
  if (!killed.includes(service)) {
    throw new DraftRefused(
      `model service ${JSON.stringify(service)} is not currently killed in kill-switch.json`,
      400,
      'Only services currently listed in killed_model_services can be restored.'
    );
  }

  const ops: EditInputsOp[] = [
    { file: 'kill-switch.json', op: 'remove', path: ['killed_model_services'], value: service },
  ];

  let evaluated;
  try {
    evaluated = applyEditInputsAndDiff(snapshot, ops);
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const changeId = opts.changeId as string;
  return {
    changeId,
    ops: evaluated.ops,
    editsJson: evaluated.editsJson,
    diffLines: evaluated.diffLines,
    touchesAccess: evaluated.touchesAccess,
    kitYamlHasComments: evaluated.kitYamlHasComments,
    filesTouched: evaluated.filesTouched,
    baseRelease: snapshot.baseRelease,
    installedDigest: snapshot.installedDigest,
    note: noteRes.value,
    summary: `Restore model service '${service}' in change set '${changeId}'`,
  };
}

export async function prepareSetModelServiceUsersDraft(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
  spApiCall: ApiCall;
  changeId: unknown;
  add?: unknown;
  remove?: unknown;
  users?: unknown;
  alsoAddTo?: ('obs_readers' | 'eval_readers')[];
  note?: unknown;
}): Promise<PreparedEditInputsDraft> {
  const changeIdErr = validateChangeIdField(opts.changeId);
  if (changeIdErr) {
    throw new DraftRefused(
      changeIdErr,
      400,
      "Enter a valid Change ID (letters, digits, '.', '_' or '-', starting with a letter/digit, no '..')."
    );
  }
  const noteRes = sanitizeAuditText(opts.note, 'note', false);
  if (!noteRes.ok) {
    throw new DraftRefused(noteRes.error, 400, `Keep the note under ${MAX_AUDIT_TEXT} characters and retry.`);
  }

  const hasUsers = opts.users !== undefined;
  const hasAdd = opts.add !== undefined;
  const hasRemove = opts.remove !== undefined;
  if (hasUsers && (hasAdd || hasRemove)) {
    throw new DraftRefused(
      'specify either users OR add/remove, not both',
      400,
      'Provide either a target users list or explicit add/remove principal lists.'
    );
  }
  if (!hasUsers && !hasAdd && !hasRemove) {
    throw new DraftRefused(
      'at least one of add, remove, or users must be provided',
      400,
      'Provide principals to add or remove from terraform.model_service_users.'
    );
  }

  const requestedUsers = hasUsers ? validatePrincipalList(opts.users, 'users') : null;
  const requestedAdd = hasAdd ? validatePrincipalList(opts.add, 'add') : [];
  const requestedRemove = hasRemove ? validatePrincipalList(opts.remove, 'remove') : [];
  // Related additions must share one installed digest. Only the same SCIM-checked
  // principals may be added to an explicitly named reader list on this card.
  const readers = opts.alsoAddTo;
  if (
    readers !== undefined &&
    (!Array.isArray(readers) ||
      !readers.length ||
      readers.length > 2 ||
      new Set(readers).size !== readers.length ||
      readers.some((key) => key !== 'obs_readers' && key !== 'eval_readers') ||
      !requestedAdd.length ||
      hasUsers ||
      hasRemove ||
      requestedAdd.length * (1 + readers.length) > MAX_EDITS_OPS)
  ) {
    throw new DraftRefused(
      'Combined access requires an add list and distinct dashboard or evaluation reader lists.',
      400,
      'Only add the same people to the explicitly requested lists, up to 50 additions total.'
    );
  }

  if (!hasUsers && requestedAdd.length === 0 && requestedRemove.length === 0) {
    throw new DraftRefused(
      'add and remove cannot both be empty',
      400,
      'Provide at least one principal to add or remove.'
    );
  }
  const overlap = requestedAdd.filter((u) => requestedRemove.includes(u));
  if (overlap.length > 0) {
    throw new DraftRefused(
      `principals cannot appear in both add and remove: ${overlap.join(', ')}`,
      400,
      'Remove overlapping principals from either add or remove and retry.'
    );
  }

  // CRITICAL SECURITY GATE: OBO identity + OBO install record + OBO kit.yaml MUST succeed BEFORE SP SCIM is ever called!
  let meRows: string[][];
  try {
    meRows = await opts.runSql('SELECT current_user()');
  } catch (e) {
    if (classifyDatabricksError(e) === 'permission_denied') {
      throw new DraftRefused(
        errorMessage(e),
        403,
        nextActionForPermission(e, { catalog: opts.catalog, kitFolder: opts.kitFolder })
      );
    }
    throw e;
  }
  if (!text(meRows[0]?.[0]).trim()) {
    throw new DraftRefused(
      "your user identity couldn't be read: sign in again",
      403,
      'Sign out and sign back into Databricks, then reload the page.'
    );
  }

  let snapshot;
  try {
    snapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: opts.apiCall,
      runSql: opts.runSql,
      includeKillSwitch: false,
      includeCodingAgentConfig: false,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const tf = isObj(snapshot.kitDoc.terraform) ? snapshot.kitDoc.terraform : {};
  const currentUsers = Array.isArray(tf.model_service_users)
    ? tf.model_service_users.filter((x): x is string => typeof x === 'string')
    : [];

  const toAdd = requestedUsers ? requestedUsers.filter((u) => !currentUsers.includes(u)) : requestedAdd;
  const toRemove = requestedUsers ? currentUsers.filter((u) => !requestedUsers.includes(u)) : requestedRemove;

  if (toAdd.length === 0 && toRemove.length === 0) {
    throw new DraftRefused(
      'nothing to draft: terraform.model_service_users already matches the requested principals',
      400,
      'Add or remove at least one principal and retry.'
    );
  }

  // SP SCIM existence check runs strictly AFTER the OBO gate passes, only for principals being added.
  if (toAdd.length > 0) {
    await verifyPrincipalsExistScim(opts.spApiCall, toAdd);
  }

  const accessLists = ['model_service_users', ...(readers ?? [])];
  const ops: EditInputsOp[] = [
    ...accessLists.flatMap((key) =>
      toAdd.map(
        (u): EditInputsOp => ({
          file: 'kit.yaml',
          op: 'add_unique',
          path: ['terraform', key],
          value: u,
        })
      )
    ),
    ...toRemove.map(
      (u): EditInputsOp => ({
        file: 'kit.yaml',
        op: 'remove',
        path: ['terraform', 'model_service_users'],
        value: u,
      })
    ),
  ];

  let evaluated;
  try {
    evaluated = applyEditInputsAndDiff(snapshot, ops);
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const changeId = opts.changeId as string;
  return {
    changeId,
    ops: evaluated.ops,
    editsJson: evaluated.editsJson,
    diffLines: evaluated.diffLines,
    touchesAccess: evaluated.touchesAccess,
    kitYamlHasComments: evaluated.kitYamlHasComments,
    filesTouched: evaluated.filesTouched,
    baseRelease: snapshot.baseRelease,
    installedDigest: snapshot.installedDigest,
    note: noteRes.value,
    summary: readers
      ? `Review additions to ${accessLists.join(', ')} in change set '${changeId}'`
      : `Update model_service_users (+${toAdd.length} / -${toRemove.length}) in change set '${changeId}'`,
  };
}

export interface QuickEditHarnessAgentContext {
  agent: string;
  modelServices: string[];
  defaultModels: Record<string, string>;
  settingsKeys: string[];
  tracingEnabled?: boolean | null;
}

export interface QuickEditContextResponse {
  catalog: string;
  killableServices: string[];
  killedModelServices: string[];
  grantedHarnessServices: string[];
  modelServiceUsers: string[];
  harnessAgents: QuickEditHarnessAgentContext[];
  defaultAgent: string | null;
  mcpServers: string[];
  skills: string[];
  enabledSkills: string[];
  kitYamlHasComments: boolean;
  installedDigest: string;
  baseRelease: string;
}

export async function readQuickEditContextObo(opts: {
  catalog: string;
  target: string;
  kitFolder: string;
  apiCall: ApiCall;
  runSql: SqlRunner;
}): Promise<QuickEditContextResponse> {
  let snapshot;
  try {
    snapshot = await readInstalledInputsObo({
      catalog: opts.catalog,
      target: opts.target,
      kitFolder: opts.kitFolder,
      apiCall: opts.apiCall,
      runSql: opts.runSql,
      includeKillSwitch: true,
      includeCodingAgentConfig: true,
      optionalCodingAgentConfig: true,
    });
  } catch (e) {
    if (e instanceof InputEditError) {
      throw new DraftRefused(e.message, e.status, e.nextAction);
    }
    throw e;
  }

  const catalog = typeof snapshot.kitDoc.catalog === 'string' ? snapshot.kitDoc.catalog : opts.catalog;
  const tf = isObj(snapshot.kitDoc.terraform) ? snapshot.kitDoc.terraform : {};
  const extraServices = Array.isArray(tf.extra_model_services)
    ? tf.extra_model_services.filter((x): x is string => typeof x === 'string')
    : [];
  const killableServices = [
    ...new Set([
      ...KIT_DEFAULT_MODEL_SERVICES,
      ...ADMIN_ONLY_MODEL_SERVICES,
      ...EVAL_ONLY_MODEL_SERVICES,
      ...extraServices,
    ]),
  ];
  const grantedHarnessServices = [...new Set([...KIT_DEFAULT_MODEL_SERVICES, ...extraServices])].map(
    (s) => `${catalog}.cap_gateway.${s}`
  );
  const modelServiceUsers = Array.isArray(tf.model_service_users)
    ? tf.model_service_users.filter((x): x is string => typeof x === 'string')
    : [];
  const killedModelServices = currentKilledServices(snapshot.killSwitchDoc);

  const enabledAgents =
    snapshot.codingAgentConfigDoc && Array.isArray(snapshot.codingAgentConfigDoc.enabled_agents)
      ? snapshot.codingAgentConfigDoc.enabled_agents
      : [];
  const harnessAgents: QuickEditHarnessAgentContext[] = [];
  for (const entry of enabledAgents) {
    if (!isObj(entry) || typeof entry.agent !== 'string') continue;
    const cfg = isObj(entry.config) ? entry.config : {};
    const modelsSection = isObj(cfg.models) ? cfg.models : {};
    const modelServices = Array.isArray(modelsSection.model_services)
      ? modelsSection.model_services.filter((x): x is string => typeof x === 'string')
      : [];
    const defaultModels: Record<string, string> = {};
    if (isObj(cfg.default_models)) {
      for (const [k, v] of Object.entries(cfg.default_models)) {
        if (typeof v === 'string') defaultModels[k] = v;
      }
    }
    const settingsKeys = [...HARNESS_SETTING_KEYS].filter((k) => k in cfg && cfg[k] !== undefined);
    const tracingObj = isObj(cfg.tracing) ? cfg.tracing : null;
    const tracingEnabled = tracingObj && typeof tracingObj.enabled === 'boolean' ? tracingObj.enabled : null;
    harnessAgents.push({ agent: entry.agent, modelServices, defaultModels, settingsKeys, tracingEnabled });
  }

  const defaultAgent =
    snapshot.codingAgentConfigDoc && typeof snapshot.codingAgentConfigDoc.default_agent === 'string'
      ? snapshot.codingAgentConfigDoc.default_agent
      : null;
  const mcpObj =
    snapshot.codingAgentConfigDoc && isObj(snapshot.codingAgentConfigDoc.mcp_servers)
      ? snapshot.codingAgentConfigDoc.mcp_servers
      : null;
  const mcpServers =
    mcpObj && Array.isArray(mcpObj.names) ? mcpObj.names.filter((x): x is string => typeof x === 'string') : [];
  const skillsObj =
    snapshot.codingAgentConfigDoc && isObj(snapshot.codingAgentConfigDoc.skills)
      ? snapshot.codingAgentConfigDoc.skills
      : null;
  const skills =
    skillsObj && Array.isArray(skillsObj.names)
      ? skillsObj.names.filter((x): x is string => typeof x === 'string')
      : [];

  return {
    catalog,
    killableServices,
    killedModelServices,
    grantedHarnessServices,
    modelServiceUsers,
    harnessAgents,
    defaultAgent,
    mcpServers,
    skills,
    enabledSkills: skills,
    kitYamlHasComments: snapshot.kitYamlHasComments,
    installedDigest: snapshot.installedDigest,
    baseRelease: snapshot.baseRelease,
  };
}

function nextActionForDraftRefusal(reason: string): string {
  if (/already exists/i.test(reason)) {
    return 'Choose a new Change ID (existing drafts are never overwritten) and retry.';
  }
  if (/nothing to draft|unchanged value/i.test(reason)) {
    return 'The installed inputs already match this edit — adjust the requested change and retry.';
  }
  if (/digest mismatch|inputs have changed|inputs_digest|no inputs_digest/i.test(reason)) {
    return 'Another change was applied since this draft was prepared, or inputs_digest is missing. Refresh installed inputs and re-propose.';
  }
  if (/trace_table|immutable|can't change after install|can't be set or changed/i.test(reason)) {
    return 'That setting cannot be edited in a change set (identity and trace_table keys are immutable).';
  }
  if (/cap_assistant/i.test(reason)) {
    return 'cap_assistant is admin-only and cannot be exposed to developer harnesses.';
  }
  if (/release MANIFEST already ships skills\/|cannot mutate existing applied skill version/i.test(reason)) {
    return 'Skill versions are immutable and cannot shadow release skills — bump the version number (e.g. v+1) and retry.';
  }
  if (/rendered SKILL\.md|binary NUL|non-UTF-8|skill overlay/i.test(reason)) {
    return 'Keep SKILL.md and any companion files strictly plain UTF-8 text (no binary/NUL bytes) within 256 KiB per file and 2 MiB total.';
  }
  if (/not editable via edit_inputs|coding-agent-config\.json|client\.json/i.test(reason)) {
    return 'edit_inputs only modifies kit.yaml and kill-switch.json; use set_harness_models for harness models and release upgrades for client.json.';
  }
  if (
    /cannot delete missing path|path .* does not exist|not present in|no entry matching|missing required (?:attributes|key)|unknown (?:key|terraform key|bundle|grant policy|attributes)|type mismatch|cannot create unknown|enabled_agents|not a defined model service|not in granted org services|not in kit services|model_services|default_models|codex-models template|update_mask|exceeds maximum allowed size|at most \d+ operations/i.test(
      reason
    )
  ) {
    return 'Review the edit operations and target keys against the currently installed kit.yaml, kill-switch.json, or coding-agent-config.json, then re-propose.';
  }
  if (/proof_passed|status=passed|report\.json/i.test(reason)) {
    return 'Confirm the generated task passed the 3-point proof in Step 4 before drafting.';
  }
  if (/printed no draft result/i.test(reason)) {
    return 'Open the Databricks Job run link above to inspect its logs before retrying.';
  }
  if (/never a baseline|passed canary|hack trial|judged incomplete|has no trials/i.test(reason)) {
    return 'This eval run is ineligible as a baseline (hacked, canary-passed, incomplete, or missing trials). Select a clean completed eval run instead.';
  }
  if (/permission|denied|unauthorized/i.test(reason)) {
    return 'In-app drafting is not set up in this release yet: run the latest release install or upgrade so cap-eval receives cap_ops volume grants, then retry.';
  }
  if (/not found|does not exist|missing/i.test(reason)) {
    return 'Verify the generated artifacts or verified release archive exist in Unity Catalog volumes, then retry.';
  }
  return 'Inspect the cap-draft-change Job run logs, resolve the reported issue, and retry.';
}

export function parseDraftSteps(opts: {
  steps: Step[];
  paramChangeId: string | null;
  state: string;
  result: string | null;
  outputError: string | null;
}): {
  changeId: string | null;
  changeUrl: string | null;
  refusedReason: string | null;
  nextAction: string | null;
} {
  let changeId: string | null =
    opts.paramChangeId && !hasPathMeta(opts.paramChangeId) && isValidChangeId(opts.paramChangeId)
      ? opts.paramChangeId
      : null;
  let changeUrl: string | null = null;
  let refusedReason: string | null = null;

  for (const s of opts.steps) {
    if (s.step === 'draft' && s.ok === true) {
      if (typeof s.id === 'string' && !hasPathMeta(s.id) && isValidChangeId(s.id)) {
        changeId = s.id;
      }
      if (typeof s.change_url === 'string' && SAFE_CHANGE_URL_RE.test(s.change_url) && !s.change_url.includes('..')) {
        changeUrl = s.change_url;
      } else if (changeId) {
        changeUrl = `/change-sets/${encodeURIComponent(changeId)}`;
      }
    } else if (s.step === 'refused') {
      const reason = typeof s.reason === 'string' ? s.reason.trim() : '';
      refusedReason = reason || 'cap-draft-change refused to draft this change set';
    }
  }

  const terminal = !ACTIVE_STATES.includes(opts.state);
  if (terminal && !refusedReason && opts.result !== 'SUCCESS') {
    const errLine = opts.outputError ? opts.outputError.split('\n')[0].trim().slice(0, 260) : '';
    refusedReason = errLine || `cap-draft-change ended with ${opts.result ?? opts.state}`;
  } else if (terminal && !refusedReason && opts.result === 'SUCCESS' && !changeUrl) {
    refusedReason = 'cap-draft-change finished but printed no draft result';
  }

  if (refusedReason) {
    return {
      changeId,
      changeUrl: null,
      refusedReason,
      nextAction: nextActionForDraftRefusal(refusedReason),
    };
  }

  return {
    changeId,
    changeUrl,
    refusedReason: null,
    nextAction: null,
  };
}

function buildRunUrl(workspaceUrl: string, jobId: number, runId: number, apiUrl: unknown): string | null {
  if (typeof apiUrl === 'string' && apiUrl.trim()) return apiUrl.trim();
  const base = workspaceUrl.replace(/\/+$/, '');
  if (!base.startsWith('https://') && !base.startsWith('http://')) return null;
  return `${base}/jobs/${jobId}/runs/${runId}`;
}

export interface DraftLauncherDeps {
  apiCall?: ApiCall;
  runSql?: SqlRunner;
}

export interface LaunchedDraftRun {
  runId: number;
  jobId: number;
  url: string | null;
  changeId: string;
  action: AssistantDraftAction;
  changeUrl: string;
}

const STUDIO_BATCH_CHANGE = /^chg-batch-[a-f0-9]{48}$/;

function unmatchedDraft() {
  return new DraftRefused(
    'Could not verify one benchmark draft run for this change and signed-in user.',
    409,
    'Check the existing draft in Change sets before continuing.'
  );
}

// runParams intentionally flattens duplicates for the general watcher. An
// installation must have a single unambiguous value for each binding.
function draftParameter(run: Json, name: string) {
  const entries: unknown[] = Array.isArray(run.job_parameters) ? run.job_parameters : [];
  const matches = entries.filter(isObj).filter((p) => p.name === name);
  if (matches.length !== 1 || run.next_page_token) return;
  const item = matches[0];
  const value = item.value ?? item.default;
  if (typeof value !== 'string' || (item.default && item.default !== value)) return;
  return value;
}

function matchesInstallation(run: Json, jobId: number, user: string, changeId: string) {
  return (
    run.job_id === jobId &&
    draftParameter(run, 'by') === user &&
    draftParameter(run, 'action') === 'draft_benchmark_task' &&
    draftParameter(run, 'change_id') === changeId
  );
}

// A signed preview expires and can be replaced while Jobs still has the first
// request queued. Bind the Jobs key to the actual OBO launch parameters, never
// the preview nonce, a browser session, or a caller-supplied idempotency key.
function benchmarkBatchKey(env: KitEnv, jobId: number, params: Record<string, string>) {
  if (params.action !== 'draft_benchmark_task') return;
  const edits: unknown = JSON.parse(params.edits_json);
  if (!isObj(edits) || edits.mode !== 'import_task' || !Array.isArray(edits.tasks) || !edits.tasks.length) return;
  const tasks: unknown[] = edits.tasks;
  // Other drafts can intentionally change between attempts. Proven batches
  // bind every upload to its exact file manifest and proof.
  if (!tasks.every((item) => isObj(item) && item.proof_id && item.manifest_digest)) return;
  const items = tasks.map(canonicalJsonStringify);
  // Studio and the CLI derive the same change from a set of task references.
  // Preserve ordering for other batch imports where it can affect suite edits.
  if (STUDIO_BATCH_CHANGE.test(params.change_id)) items.sort();
  return sha256Hex(
    canonicalJsonStringify([
      'cap-draft-change:proven-batch:v1',
      env.workspaceId,
      env.target,
      env.catalog,
      jobId,
      { ...params, edits_json: { ...edits, tasks: items } },
    ])
  );
}

export function createDraftLauncher(env: KitEnv & { warehouse: string }, deps: DraftLauncherDeps = {}) {
  const ready = PLAIN_CATALOG_RE.test(env.catalog) && env.kitFolder.startsWith('/') && env.warehouse !== '';
  const examplesTable = `${env.catalog}.cap_evals.benchmark_examples`;
  const gateResultsTable = `${env.catalog}.cap_evals.harbor_gate_results`;
  const apiCall: ApiCall = deps.apiCall ?? databricksRequest;
  const runSql: SqlRunner =
    deps.runSql ?? ((statement, params = {}) => runSqlStatement(env.warehouse, statement, params, apiCall));

  const assertReady = (): void => {
    if (!ready) {
      throw new DraftRefused(
        'the app has no catalog, kit folder or warehouse in its config: redeploy it from the kit',
        500,
        'Redeploy cap-admin from the kit so CAP_CATALOG, CAP_KIT_FOLDER, and DATABRICKS_WAREHOUSE_ID are configured.'
      );
    }
  };

  // ---- OBO helpers (must run strictly inside asUser) ----
  const readCurrentUserObo = async (): Promise<string> => {
    let rows: string[][];
    try {
      rows = await runSql('SELECT current_user()');
    } catch (e) {
      if (classifyDatabricksError(e) === 'permission_denied') {
        throw new DraftRefused(
          errorMessage(e),
          403,
          nextActionForPermission(e, { catalog: env.catalog, kitFolder: env.kitFolder })
        );
      }
      throw e;
    }
    const me = text(rows[0]?.[0]).trim();
    if (!me) {
      throw new DraftRefused(
        "your user identity couldn't be read: sign in again",
        403,
        'Sign out and sign back into Databricks, then reload the page.'
      );
    }
    return me;
  };

  const readRequiredInstallRecordObo = async (): Promise<{ baseRelease: string; installedDigest: string }> => {
    const recRes = await readInstallRecord(apiCall, env.kitFolder, env.catalog);
    if (!recRes.ok) {
      throw new DraftRefused(recRes.error, recRes.status, recRes.nextAction);
    }
    if (recRes.record === null) {
      throw new DraftRefused(
        `install record not found at ${installRecordPath(env.kitFolder)}: install the kit before drafting change sets`,
        409,
        'Run the bootstrap notebook install step first so .cap-deploy/install.json exists, then retry.'
      );
    }
    const baseRelease = recRes.record.release;
    if (!SHA256_RE.test(baseRelease)) {
      throw new DraftRefused(
        'install record release is not a valid 64-character SHA-256 anchor',
        409,
        `Inspect ${installRecordPath(env.kitFolder)} and re-run the bootstrap install if corrupted.`
      );
    }
    const rawDigest = recRes.record.inputsDigest;
    if (rawDigest === null || rawDigest === '') {
      return { baseRelease, installedDigest: '' };
    }
    if (!SHA256_RE.test(rawDigest)) {
      throw new DraftRefused(
        'install record inputs_digest is not a valid 64-character SHA-256 digest',
        409,
        `Inspect ${installRecordPath(env.kitFolder)} before drafting new change sets.`
      );
    }
    return { baseRelease, installedDigest: rawDigest };
  };

  const assertActiveExampleReadableObo = async (primaryExampleId: string): Promise<void> => {
    let rows: string[][];
    try {
      rows = await runSql('SELECT 1 FROM IDENTIFIER(:tbl) WHERE example_id = :id AND active = true LIMIT 1', {
        tbl: examplesTable,
        id: primaryExampleId,
      });
    } catch (e) {
      if (classifyDatabricksError(e) === 'permission_denied') {
        throw new DraftRefused(
          `permission denied reading ${examplesTable}: your account needs SELECT on ${examplesTable}`,
          403,
          `Ask a workspace admin to grant SELECT on ${examplesTable} and USE_SCHEMA on ${env.catalog}.cap_evals.`
        );
      }
      throw e;
    }
    if (rows.length === 0) {
      throw new DraftRefused(
        `active example ${primaryExampleId} was not found in ${examplesTable}`,
        404,
        `Register or select an active example in ${examplesTable}, then retry.`
      );
    }
  };

  const assertGateRunReadableObo = async (runId: string): Promise<void> => {
    let rows: string[][];
    try {
      rows = await runSql('SELECT 1 FROM IDENTIFIER(:tbl) WHERE run_id = :run_id LIMIT 1', {
        tbl: gateResultsTable,
        run_id: runId,
      });
    } catch (e) {
      if (classifyDatabricksError(e) === 'permission_denied') {
        throw new DraftRefused(
          `permission denied reading ${gateResultsTable}: your account needs SELECT on ${gateResultsTable}`,
          403,
          `Ask a workspace admin to grant SELECT on ${gateResultsTable} and USE_SCHEMA on ${env.catalog}.cap_evals.`
        );
      }
      throw e;
    }
    if (rows.length === 0) {
      throw new DraftRefused(
        `gated eval run ${runId} was not found in ${gateResultsTable}`,
        404,
        `Select an existing gated run from ${gateResultsTable} and retry.`
      );
    }
  };

  // ---- App SP helpers (CAN_MANAGE_RUN strictly on cap-draft-change) ----
  const wrapNotSetUpOn403 = <T>(fn: () => Promise<T>): Promise<T> =>
    fn().catch((e: unknown) => {
      if (classifyDatabricksError(e) === 'permission_denied') {
        throw new DraftRefused(
          `in-app drafting is not set up in this release yet (${errorMessage(e)})`,
          403,
          `Upgrade this environment to a release that deploys ${DRAFT_JOB_NAME} and grants cap-eval access to cap_ops, then retry.`
        );
      }
      throw e;
    });

  const findDraftJobId = async (): Promise<number> => {
    const listed = (await wrapNotSetUpOn403(() =>
      apiCall('GET', '/api/2.2/jobs/list', { name: DRAFT_JOB_NAME })
    )) as Json;
    const matches = (Array.isArray(listed.jobs) ? listed.jobs : []).filter(
      (j) => isObj(j) && isObj(j.settings) && j.settings.name === DRAFT_JOB_NAME && typeof j.job_id === 'number'
    ) as Json[];
    if (matches.length !== 1) {
      throw new DraftRefused(
        `expected 1 Job named ${DRAFT_JOB_NAME} accessible to cap-admin, found ${matches.length}`,
        409,
        matches.length === 0
          ? `Deploy bundles/evals with ${DRAFT_JOB_NAME} and ensure cap-benchmark-runners-${env.target} holds CAN_MANAGE_RUN on it.`
          : `Remove duplicate ${DRAFT_JOB_NAME} Jobs so exactly one exists in this workspace, then retry.`
      );
    }
    return Number(matches[0].job_id);
  };

  const launchDraftJob = async (
    jobId: number,
    params: Record<string, string>
  ): Promise<{ run: number; url: string | null }> => {
    const key = benchmarkBatchKey(env, jobId, params);
    const r = (await wrapNotSetUpOn403(() =>
      apiCall('POST', '/api/2.2/jobs/run-now', undefined, {
        job_id: jobId,
        job_parameters: params,
        ...(key && { idempotency_token: key }),
      })
    )) as Json;
    const run = Number(r.run_id);
    return { run, url: buildRunUrl(env.workspaceUrl, jobId, run, r.run_page_url) };
  };

  const launchAdopt = async (req: Request, asUser: AsUser, v: ValidatedAdoptInput): Promise<LaunchedDraftRun> => {
    assertReady();
    const { me, install } = await asUser(req, async () => {
      const who = await readCurrentUserObo();
      const rec = await readRequiredInstallRecordObo();
      await assertActiveExampleReadableObo(v.primaryExampleId);
      return { me: who, install: rec };
    });

    const hasCovers =
      Boolean(v.coversSkills?.length) || Boolean(v.coversMcpServers?.length) || Boolean(v.coversHarnesses?.length);
    const adoptEditsJson = hasCovers
      ? JSON.stringify({
          ...(v.coversSkills?.length ? { covers_skills: v.coversSkills } : {}),
          ...(v.coversMcpServers?.length ? { covers_mcp_servers: v.coversMcpServers } : {}),
          ...(v.coversHarnesses?.length ? { covers_harnesses: v.coversHarnesses } : {}),
        })
      : null;

    const sessionsPrefix = `/Volumes/${env.catalog}/cap_evals/benchmark_sessions/`;
    if (v.valueExportPath && !v.valueExportPath.startsWith(sessionsPrefix)) {
      throw new DraftRefused(
        `valueExportPath must lie under ${sessionsPrefix}`,
        400,
        `Use a value export file under ${sessionsPrefix}.`
      );
    }
    if (v.valuePlanPath && !v.valuePlanPath.startsWith(sessionsPrefix)) {
      throw new DraftRefused(
        `valuePlanPath must lie under ${sessionsPrefix}`,
        400,
        `Use a value plan file under ${sessionsPrefix}.`
      );
    }

    const jobId = await findDraftJobId();
    const started = await launchDraftJob(jobId, {
      action: 'adopt',
      change_id: v.changeId,
      base_release: install.baseRelease,
      installed_digest: install.installedDigest,
      primary_example_id: v.primaryExampleId,
      gen_id: v.genId,
      task_repo: v.taskRepo,
      task_slug: v.taskSlug,
      suite_name: v.suiteName,
      work_type: v.workType,
      margin: v.margin,
      note: v.note,
      by: me,
      ...(adoptEditsJson ? { edits_json: adoptEditsJson } : {}),
      ...(v.overwriteTask ? { overwrite_task: 'true' } : {}),
      ...(v.valueExportPath ? { value_export_path: v.valueExportPath } : {}),
      ...(v.valuePlanPath ? { value_plan_path: v.valuePlanPath } : {}),
    });

    return {
      runId: started.run,
      jobId,
      url: started.url,
      changeId: v.changeId,
      action: 'adopt',
      changeUrl: `/change-sets/${encodeURIComponent(v.changeId)}`,
    };
  };

  const launchPromoteBaseline = async (
    req: Request,
    asUser: AsUser,
    v: ValidatedPromoteInput
  ): Promise<LaunchedDraftRun> => {
    assertReady();
    const { me, install } = await asUser(req, async () => {
      const who = await readCurrentUserObo();
      const rec = await readRequiredInstallRecordObo();
      await assertGateRunReadableObo(v.runId);
      return { me: who, install: rec };
    });

    const jobId = await findDraftJobId();
    const started = await launchDraftJob(jobId, {
      action: 'promote_baseline',
      change_id: v.changeId,
      base_release: install.baseRelease,
      installed_digest: install.installedDigest,
      run_id: v.runId,
      accepted_on: v.acceptedOn,
      reason: v.reason,
      note: v.note,
      by: me,
    });

    return {
      runId: started.run,
      jobId,
      url: started.url,
      changeId: v.changeId,
      action: 'promote_baseline',
      changeUrl: `/change-sets/${encodeURIComponent(v.changeId)}`,
    };
  };

  const assertInputsDigestAndNoDrift = (
    install: { baseRelease: string; installedDigest: string },
    expectedInstalledDigest?: string,
    expectedBaseRelease?: string
  ): void => {
    if (!install.installedDigest) {
      throw new DraftRefused(
        'install record has no inputs_digest (version 0 install): input-edit change sets require a recorded inputs_digest',
        409,
        'Upgrade or re-apply this environment so .cap-deploy/install.json records inputs_digest, then retry.'
      );
    }
    if (expectedBaseRelease !== undefined && install.baseRelease !== expectedBaseRelease) {
      throw new DraftRefused(
        `installed release changed since this draft was proposed (${expectedBaseRelease.slice(0, 12)} -> ${install.baseRelease.slice(0, 12)})`,
        409,
        'Another upgrade or change was applied in the meantime. Ask the assistant to propose a fresh draft.'
      );
    }
    if (expectedInstalledDigest !== undefined && install.installedDigest !== expectedInstalledDigest) {
      throw new DraftRefused(
        'installed inputs changed since this draft was proposed (another change applied in the meantime)',
        409,
        'Re-read the latest installed inputs and ask the assistant to propose a fresh draft.'
      );
    }
  };

  const launchEditInputs = async (
    req: Request,
    asUser: AsUser,
    v: ValidatedEditInputsInput
  ): Promise<LaunchedDraftRun> => {
    assertReady();
    if (Buffer.byteLength(v.editsJson, 'utf8') > MAX_EDITS_BYTES) {
      throw new DraftRefused(
        `edits_json exceeds maximum allowed size of ${MAX_EDITS_BYTES} bytes`,
        400,
        'Split the edits into smaller change sets and retry.'
      );
    }

    const { me, install } = await asUser(req, async () => {
      const who = await readCurrentUserObo();
      const rec = await readRequiredInstallRecordObo();
      assertInputsDigestAndNoDrift(rec, v.expectedInstalledDigest, v.expectedBaseRelease);
      return { me: who, install: rec };
    });

    const jobId = await findDraftJobId();
    const started = await launchDraftJob(jobId, {
      action: 'edit_inputs',
      change_id: v.changeId,
      base_release: install.baseRelease,
      installed_digest: install.installedDigest,
      edits_json: v.editsJson,
      note: v.note,
      by: me,
    });

    return {
      runId: started.run,
      jobId,
      url: started.url,
      changeId: v.changeId,
      action: 'edit_inputs',
      changeUrl: `/change-sets/${encodeURIComponent(v.changeId)}`,
    };
  };

  const launchSetHarnessModels = async (
    req: Request,
    asUser: AsUser,
    v: ValidatedSetHarnessModelsInput
  ): Promise<LaunchedDraftRun> => {
    assertReady();
    if (Buffer.byteLength(v.editsJson, 'utf8') > MAX_EDITS_BYTES) {
      throw new DraftRefused(
        `edits_json exceeds maximum allowed size of ${MAX_EDITS_BYTES} bytes`,
        400,
        'Keep the harness model payload within 8 KB and retry.'
      );
    }

    const { me, install } = await asUser(req, async () => {
      const who = await readCurrentUserObo();
      const rec = await readRequiredInstallRecordObo();
      assertInputsDigestAndNoDrift(rec, v.expectedInstalledDigest, v.expectedBaseRelease);
      return { me: who, install: rec };
    });

    const jobId = await findDraftJobId();
    const started = await launchDraftJob(jobId, {
      action: 'set_harness_models',
      change_id: v.changeId,
      base_release: install.baseRelease,
      installed_digest: install.installedDigest,
      edits_json: v.editsJson,
      note: v.note,
      by: me,
    });

    return {
      runId: started.run,
      jobId,
      url: started.url,
      changeId: v.changeId,
      action: 'set_harness_models',
      changeUrl: `/change-sets/${encodeURIComponent(v.changeId)}`,
    };
  };

  const launchEditCodingAgentConfig = async (
    req: Request,
    asUser: AsUser,
    v: ValidatedEditCodingAgentConfigInput
  ): Promise<LaunchedDraftRun> => {
    assertReady();
    if (Buffer.byteLength(v.editsJson, 'utf8') > MAX_EDITS_BYTES) {
      throw new DraftRefused(
        `edits_json exceeds maximum allowed size of ${MAX_EDITS_BYTES} bytes`,
        400,
        'Keep the coding-agent-config payload within 8 KB and retry.'
      );
    }

    const { me, install } = await asUser(req, async () => {
      const who = await readCurrentUserObo();
      const rec = await readRequiredInstallRecordObo();
      assertInputsDigestAndNoDrift(rec, v.expectedInstalledDigest, v.expectedBaseRelease);
      return { me: who, install: rec };
    });

    const jobId = await findDraftJobId();
    const started = await launchDraftJob(jobId, {
      action: 'edit_coding_agent_config',
      change_id: v.changeId,
      base_release: install.baseRelease,
      installed_digest: install.installedDigest,
      edits_json: v.editsJson,
      note: v.note,
      by: me,
    });

    return {
      runId: started.run,
      jobId,
      url: started.url,
      changeId: v.changeId,
      action: 'edit_coding_agent_config',
      changeUrl: `/change-sets/${encodeURIComponent(v.changeId)}`,
    };
  };

  const launchOfferSystemAiModel = async (
    req: Request,
    asUser: AsUser,
    v: ValidatedOfferSystemAiModelInput
  ): Promise<LaunchedDraftRun> => {
    assertReady();
    if (Buffer.byteLength(v.editsJson, 'utf8') > MAX_EDITS_BYTES) {
      throw new DraftRefused(
        `edits_json exceeds maximum allowed size of ${MAX_EDITS_BYTES} bytes`,
        400,
        'Keep the offer_system_ai_model payload within 8 KB and retry.'
      );
    }
    let parsedOffer;
    try {
      parsedOffer = parseOfferSystemAiModelJson(v.editsJson);
    } catch (e) {
      throw new DraftRefused(
        errorMessage(e),
        400,
        e instanceof InputEditError ? e.nextAction : 'Provide a valid offer_system_ai_model payload.'
      );
    }
    if (parsedOffer.payload.acknowledged_risks !== true) {
      throw new DraftRefused(
        'offer_system_ai_model requires acknowledged_risks === true (strict boolean true; default is no)',
        400,
        'Review all 4 risks and check the risk acknowledgement box before confirming.'
      );
    }

    const { me, install } = await asUser(req, async () => {
      const who = await readCurrentUserObo();
      const rec = await readRequiredInstallRecordObo();
      assertInputsDigestAndNoDrift(rec, v.expectedInstalledDigest, v.expectedBaseRelease);
      return { me: who, install: rec };
    });

    const jobId = await findDraftJobId();
    const started = await launchDraftJob(jobId, {
      action: 'offer_system_ai_model',
      change_id: v.changeId,
      base_release: install.baseRelease,
      installed_digest: install.installedDigest,
      edits_json: parsedOffer.editsJson,
      note: v.note,
      by: me,
    });

    return {
      runId: started.run,
      jobId,
      url: started.url,
      changeId: v.changeId,
      action: 'offer_system_ai_model',
      changeUrl: `/change-sets/${encodeURIComponent(v.changeId)}`,
    };
  };

  const launchEditPrices = async (
    req: Request,
    asUser: AsUser,
    v: ValidatedEditPricesInput
  ): Promise<LaunchedDraftRun> => {
    assertReady();
    if (Buffer.byteLength(v.editsJson, 'utf8') > MAX_EDITS_BYTES) {
      throw new DraftRefused(
        `edits_json exceeds maximum allowed size of ${MAX_EDITS_BYTES} bytes`,
        400,
        'Keep the prices payload within 8 KB and retry.'
      );
    }

    const { me, install } = await asUser(req, async () => {
      const who = await readCurrentUserObo();
      const rec = await readRequiredInstallRecordObo();
      assertInputsDigestAndNoDrift(rec, v.expectedInstalledDigest, v.expectedBaseRelease);
      return { me: who, install: rec };
    });

    const jobId = await findDraftJobId();
    const started = await launchDraftJob(jobId, {
      action: 'edit_prices',
      change_id: v.changeId,
      base_release: install.baseRelease,
      installed_digest: install.installedDigest,
      edits_json: v.editsJson,
      note: v.note,
      by: me,
    });

    return {
      runId: started.run,
      jobId,
      url: started.url,
      changeId: v.changeId,
      action: 'edit_prices',
      changeUrl: `/change-sets/${encodeURIComponent(v.changeId)}`,
    };
  };

  const launchEditEvalSuite = async (
    req: Request,
    asUser: AsUser,
    v: ValidatedEditEvalSuiteInput
  ): Promise<LaunchedDraftRun> => {
    assertReady();
    if (Buffer.byteLength(v.editsJson, 'utf8') > MAX_EDITS_BYTES) {
      throw new DraftRefused(
        `edits_json exceeds maximum allowed size of ${MAX_EDITS_BYTES} bytes`,
        400,
        'Keep the eval suite payload within 8 KB and retry.'
      );
    }

    const { me, install } = await asUser(req, async () => {
      const who = await readCurrentUserObo();
      const rec = await readRequiredInstallRecordObo();
      assertInputsDigestAndNoDrift(rec, v.expectedInstalledDigest, v.expectedBaseRelease);
      return { me: who, install: rec };
    });

    const jobId = await findDraftJobId();
    const started = await launchDraftJob(jobId, {
      action: 'edit_eval_suite',
      change_id: v.changeId,
      base_release: install.baseRelease,
      installed_digest: install.installedDigest,
      edits_json: v.editsJson,
      note: v.note,
      by: me,
    });

    return {
      runId: started.run,
      jobId,
      url: started.url,
      changeId: v.changeId,
      action: 'edit_eval_suite',
      changeUrl: `/change-sets/${encodeURIComponent(v.changeId)}`,
    };
  };

  const launchDraftSkillVersion = async (
    req: Request,
    asUser: AsUser,
    v: ValidatedDraftSkillVersionInput
  ): Promise<LaunchedDraftRun> => {
    assertReady();
    if (Buffer.byteLength(v.editsJson, 'utf8') > MAX_SKILL_EDITS_BYTES) {
      throw new DraftRefused(
        `edits_json exceeds maximum allowed size of ${MAX_SKILL_EDITS_BYTES} bytes`,
        400,
        'Keep the skill draft payload within 8 KB (and skill files within 256 KiB/file, 2 MiB total) and retry.'
      );
    }

    const { me, install } = await asUser(req, async () => {
      const who = await readCurrentUserObo();
      const rec = await readRequiredInstallRecordObo();
      assertInputsDigestAndNoDrift(rec, v.expectedInstalledDigest, v.expectedBaseRelease);
      return { me: who, install: rec };
    });

    const jobId = await findDraftJobId();
    const started = await launchDraftJob(jobId, {
      action: 'draft_skill_version',
      change_id: v.changeId,
      base_release: install.baseRelease,
      installed_digest: install.installedDigest,
      edits_json: v.editsJson,
      note: v.note,
      by: me,
    });

    return {
      runId: started.run,
      jobId,
      url: started.url,
      changeId: v.changeId,
      action: 'draft_skill_version',
      changeUrl: `/change-sets/${encodeURIComponent(v.changeId)}`,
    };
  };

  const launchDraftBenchmarkTask = async (
    req: Request,
    asUser: AsUser,
    v: ValidatedDraftBenchmarkTaskInput
  ): Promise<LaunchedDraftRun> => {
    assertReady();
    const checked = validateDraftBenchmarkTaskInput({ ...v });
    if (!checked.ok) throw new DraftRefused(checked.error, 400, checked.nextAction);

    const { me, install } = await asUser(req, async () => {
      const who = await readCurrentUserObo();
      const rec = await readRequiredInstallRecordObo();
      assertInputsDigestAndNoDrift(rec, v.expectedInstalledDigest, v.expectedBaseRelease);
      return { me: who, install: rec };
    });

    const params = benchmarkJobParameters(
      v.changeId,
      checked.value.editsJson,
      checked.value.note,
      me,
      install.baseRelease,
      install.installedDigest
    );
    if (!params) throw new DraftRefused(BATCH_TOO_LARGE, 400, BATCH_NEXT_ACTION);
    const jobId = await findDraftJobId();
    const started = await launchDraftJob(jobId, params);

    return {
      runId: started.run,
      jobId,
      url: started.url,
      changeId: v.changeId,
      action: 'draft_benchmark_task',
      changeUrl: `/change-sets/${encodeURIComponent(v.changeId)}`,
    };
  };

  const launchDraftEnvironmentImage = async (
    req: Request,
    asUser: AsUser,
    v: ValidatedDraftEnvironmentImageInput
  ): Promise<LaunchedDraftRun> => {
    assertReady();
    if (Buffer.byteLength(v.editsJson, 'utf8') > MAX_EDITS_BYTES) {
      throw new DraftRefused(
        `edits_json exceeds maximum allowed size of ${MAX_EDITS_BYTES} bytes`,
        400,
        'Keep the environment image pin payload within 8 KB and retry.'
      );
    }

    const { me, install } = await asUser(req, async () => {
      const who = await readCurrentUserObo();
      const rec = await readRequiredInstallRecordObo();
      assertInputsDigestAndNoDrift(rec, v.expectedInstalledDigest, v.expectedBaseRelease);
      return { me: who, install: rec };
    });

    const jobId = await findDraftJobId();
    const started = await launchDraftJob(jobId, {
      action: 'draft_environment_image',
      change_id: v.changeId,
      base_release: install.baseRelease,
      installed_digest: install.installedDigest,
      edits_json: v.editsJson,
      note: v.note,
      by: me,
    });

    return {
      runId: started.run,
      jobId,
      url: started.url,
      changeId: v.changeId,
      action: 'draft_environment_image',
      changeUrl: `/change-sets/${encodeURIComponent(v.changeId)}`,
    };
  };

  const launchAddModelService = async (
    req: Request,
    asUser: AsUser,
    v: ValidatedAddModelServiceInput
  ): Promise<LaunchedDraftRun> => {
    assertReady();
    if (Buffer.byteLength(v.editsJson, 'utf8') > MAX_EDITS_BYTES) {
      throw new DraftRefused(
        `edits_json exceeds maximum allowed size of ${MAX_EDITS_BYTES} bytes`,
        400,
        'Keep the model service payload within 8 KB and retry.'
      );
    }

    const { me, install } = await asUser(req, async () => {
      const who = await readCurrentUserObo();
      const rec = await readRequiredInstallRecordObo();
      assertInputsDigestAndNoDrift(rec, v.expectedInstalledDigest, v.expectedBaseRelease);
      return { me: who, install: rec };
    });

    const jobId = await findDraftJobId();
    const started = await launchDraftJob(jobId, {
      action: 'add_model_service',
      change_id: v.changeId,
      base_release: install.baseRelease,
      installed_digest: install.installedDigest,
      edits_json: v.editsJson,
      note: v.note,
      by: me,
    });

    return {
      runId: started.run,
      jobId,
      url: started.url,
      changeId: v.changeId,
      action: 'add_model_service',
      changeUrl: `/change-sets/${encodeURIComponent(v.changeId)}`,
    };
  };

  const launchRollbackPart = async (
    req: Request,
    asUser: AsUser,
    v: ValidatedRollbackPartInput
  ): Promise<LaunchedDraftRun> => {
    assertReady();
    if (Buffer.byteLength(v.editsJson, 'utf8') > MAX_EDITS_BYTES) {
      throw new DraftRefused(
        `edits_json exceeds maximum allowed size of ${MAX_EDITS_BYTES} bytes`,
        400,
        'Keep the rollback payload within 8 KB and retry.'
      );
    }

    const { me, install } = await asUser(req, async () => {
      const who = await readCurrentUserObo();
      const rec = await readRequiredInstallRecordObo();
      assertInputsDigestAndNoDrift(rec, v.expectedInstalledDigest, v.expectedBaseRelease);
      return { me: who, install: rec };
    });

    const jobId = await findDraftJobId();
    const started = await launchDraftJob(jobId, {
      action: 'rollback_part',
      change_id: v.changeId,
      base_release: install.baseRelease,
      installed_digest: install.installedDigest,
      edits_json: v.editsJson,
      note: v.note,
      by: me,
    });

    return {
      runId: started.run,
      jobId,
      url: started.url,
      changeId: v.changeId,
      action: 'rollback_part',
      changeUrl: `/change-sets/${encodeURIComponent(v.changeId)}`,
    };
  };

  return {
    ready,
    assertReady,
    readCurrentUserObo,
    readRequiredInstallRecordObo,
    findDraftJobId,
    launchAdopt,
    launchPromoteBaseline,
    launchEditInputs,
    launchSetHarnessModels,
    launchEditCodingAgentConfig,
    launchOfferSystemAiModel,
    launchEditPrices,
    launchEditEvalSuite,
    launchDraftSkillVersion,
    launchDraftBenchmarkTask,
    launchDraftEnvironmentImage,
    launchAddModelService,
    launchRollbackPart,
  };
}

export const QUICK_UI_SESSION_ID = 'cc-ui-quick-path';

export type QuickDraftKind =
  | 'kill_model_service'
  | 'restore_model_service'
  | 'set_model_service_users'
  | 'set_harness_models'
  | 'offer_system_ai_model'
  | 'set_harnesses'
  | 'set_harness_settings'
  | 'add_mcp_server'
  | 'remove_mcp_server'
  | 'set_skills_config'
  | 'set_smart_defaults'
  | 'draft_skill_version'
  | 'set_enabled_skills'
  | 'edit_eval_suite'
  | 'draft_benchmark_task'
  | 'remove_benchmark_task'
  | 'draft_environment_image'
  | 'add_model_service'
  | 'rollback_part';

export interface DraftRoutesDeps {
  draftConfirmStore?: DraftConfirmStore;
  stagedSkillStore?: StagedSkillStore;
  stagedTaskStore?: StagedTaskStore;
  taskVolumeReader?: TaskVolumeReader;
  releasePaths?: readonly string[];
  apiCall?: ApiCall;
  spApiCall?: ApiCall;
  runSql?: SqlRunner;
  now?: () => number;
}

function extractQuickCallerUserId(req: Request): string {
  const email = req.header('x-forwarded-email')?.trim();
  if (email) return email.toLowerCase();
  const preferred = req.header('x-forwarded-preferred-username')?.trim();
  if (preferred) return preferred.toLowerCase();
  return '';
}

export function registerDraftRoutes(
  app: Application,
  asUser: AsUser,
  env: KitEnv & { warehouse: string },
  deps: DraftRoutesDeps = {}
): void {
  const apiCallImpl: ApiCall = deps.apiCall ?? databricksRequest;
  const spApiCallImpl: ApiCall = deps.spApiCall ?? databricksRequest;
  const runSqlImpl: SqlRunner =
    deps.runSql ?? ((statement, params = {}) => runSqlStatement(env.warehouse, statement, params, apiCallImpl));
  const launcher = createDraftLauncher(env, { apiCall: apiCallImpl, runSql: runSqlImpl });
  const draftConfirmStore = deps.draftConfirmStore ?? new DraftConfirmStore({ now: deps.now });
  const stagedSkillStore = deps.stagedSkillStore ?? new StagedSkillStore({ now: deps.now });
  const stagedTaskStore = deps.stagedTaskStore ?? new StagedTaskStore({ now: deps.now });

  const send = async (res: Response, statusOnOk: number, fn: () => Promise<unknown>) => {
    try {
      launcher.assertReady();
      const body = await fn();
      res.status(statusOnOk).json(body);
    } catch (e) {
      if (e instanceof DraftRefused) {
        res.status(e.status).json({
          error: errorMessage(e),
          nextAction: e.nextAction,
          ...(e.suggestedModel ? { suggestedModel: e.suggestedModel } : {}),
        });
        return;
      }
      if (e instanceof Refused) {
        res.status(e.status).json({
          error: errorMessage(e),
          nextAction:
            e.status === 403
              ? `Sign out via /.auth/sign_out and sign back in, or ask a workspace admin for READ_VOLUME on ${env.catalog}.cap_evals.upload_inbox.`
              : 'Fix the staged benchmark task files and retry.',
        });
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
        nextAction: 'Retry in a few seconds; if this persists, verify the SQL warehouse and cap-draft-change Job.',
      });
    }
  };

  const checkCsrfAndJson = (req: Request, expectedAction: string): void => {
    const header = req.header('x-cc-action');
    const isJson = Boolean(req.is('application/json'));
    if (header !== expectedAction || !isJson) {
      throw new DraftRefused(
        `not a valid command-center request (requires Content-Type: application/json and X-CC-Action: ${expectedAction})`,
        400,
        'Retry this action directly from the Command Center UI.'
      );
    }
  };

  // ---- Route 1: POST /api/cc/draft/adopt ----
  app.post('/api/cc/draft/adopt', (req, res) =>
    send(res, 202, async (): Promise<DraftStartResponse> => {
      checkCsrfAndJson(req, 'draft-adopt');
      const checked = validateAdoptInput(isObj(req.body) ? req.body : {});
      if (!checked.ok) {
        throw new DraftRefused(checked.error, 400, checked.nextAction);
      }
      const started = await launcher.launchAdopt(req, asUser, checked.value);
      return { run: started.runId, url: started.url, changeId: started.changeId };
    })
  );

  // ---- Route 2: POST /api/cc/draft/promote-baseline ----
  app.post('/api/cc/draft/promote-baseline', (req, res) =>
    send(res, 202, async (): Promise<DraftStartResponse> => {
      checkCsrfAndJson(req, 'draft-promote');
      const checked = validatePromoteBaselineInput(isObj(req.body) ? req.body : {});
      if (!checked.ok) {
        throw new DraftRefused(checked.error, 400, checked.nextAction);
      }
      const started = await launcher.launchPromoteBaseline(req, asUser, checked.value);
      return { run: started.runId, url: started.url, changeId: started.changeId };
    })
  );

  // ---- Route 2a: GET /api/cc/mcp-services ----
  app.get('/api/cc/mcp-services', (req, res) =>
    send(res, 200, async () => {
      const parent = typeof req.query?.parent === 'string' ? req.query.parent : undefined;
      const oboApiCall: ApiCall = (method, path, query, payload) =>
        asUser(req, () => apiCallImpl(method, path, query, payload));
      const oboRunSql: SqlRunner = (statement, params) => asUser(req, () => runSqlImpl(statement, params));
      return listMcpServicesObo({
        catalog: env.catalog,
        target: env.target,
        kitFolder: env.kitFolder,
        apiCall: oboApiCall,
        runSql: oboRunSql,
        spApiCall: spApiCallImpl,
        parent,
      });
    })
  );

  // ---- Route 2b: GET /api/cc/draft/quick-context ----
  app.get('/api/cc/draft/quick-context', (req, res) =>
    send(res, 200, async (): Promise<QuickEditContextResponse> => {
      return asUser(req, async () => {
        await launcher.readCurrentUserObo();
        return readQuickEditContextObo({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: apiCallImpl,
          runSql: runSqlImpl,
        });
      });
    })
  );

  // ---- Route 2c: POST /api/cc/draft/quick-preview ----
  app.post('/api/cc/draft/quick-preview', (req, res) =>
    send(res, 200, async (): Promise<PendingDraftProposal> => {
      checkCsrfAndJson(req, 'draft-quick-preview');
      const userId = extractQuickCallerUserId(req);
      if (!userId) {
        throw new DraftRefused(
          'Signed-in user identity is unavailable — sign in again and reload the page',
          401,
          'Reload the page or sign in again before previewing a change.'
        );
      }

      const body = isObj(req.body) ? req.body : {};
      const kind = typeof body.kind === 'string' ? body.kind.trim() : '';
      const validKinds = new Set<string>([
        'kill_model_service',
        'restore_model_service',
        'set_model_service_users',
        'set_harness_models',
        'offer_system_ai_model',
        'set_harnesses',
        'set_harness_settings',
        'add_mcp_server',
        'remove_mcp_server',
        'set_skills_config',
        'set_smart_defaults',
        'draft_skill_version',
        'set_enabled_skills',
        'edit_eval_suite',
        'draft_benchmark_task',
        'remove_benchmark_task',
        'draft_environment_image',
        'add_model_service',
        'rollback_part',
      ]);
      if (!validKinds.has(kind)) {
        throw new DraftRefused(
          `unsupported quick-preview kind ${JSON.stringify(kind || '(empty)')}`,
          400,
          'Select a valid quick-edit action and retry.'
        );
      }

      const oboApiCall: ApiCall = (method, path, query, payload) =>
        asUser(req, () => apiCallImpl(method, path, query, payload));
      const oboRunSql: SqlRunner = (statement, params) => asUser(req, () => runSqlImpl(statement, params));

      const oboUser = await asUser(req, () => launcher.readCurrentUserObo());

      if (kind === 'kill_model_service') {
        const prepared = await prepareKillModelServiceDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          changeId: body.changeId,
          service: body.service,
          note: body.note,
        });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'edit_inputs',
          displayAction: 'kill_model_service',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          params: {
            changeId: prepared.changeId,
            service: typeof body.service === 'string' ? body.service.trim() : '',
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          kitYamlHasComments: prepared.kitYamlHasComments,
        });
      }

      if (kind === 'restore_model_service') {
        const prepared = await prepareRestoreModelServiceDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          changeId: body.changeId,
          service: body.service,
          note: body.note,
        });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'edit_inputs',
          displayAction: 'restore_model_service',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          params: {
            changeId: prepared.changeId,
            service: typeof body.service === 'string' ? body.service.trim() : '',
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          kitYamlHasComments: prepared.kitYamlHasComments,
        });
      }

      if (kind === 'set_model_service_users') {
        const prepared = await prepareSetModelServiceUsersDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          spApiCall: spApiCallImpl,
          changeId: body.changeId,
          add: body.add,
          remove: body.remove,
          users: body.users,
          note: body.note,
        });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'edit_inputs',
          displayAction: 'set_model_service_users',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          params: {
            changeId: prepared.changeId,
            ...(Array.isArray(body.add) && body.add.length > 0 ? { add: body.add } : {}),
            ...(Array.isArray(body.remove) && body.remove.length > 0 ? { remove: body.remove } : {}),
            ...(Array.isArray(body.users) ? { users: body.users } : {}),
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          kitYamlHasComments: prepared.kitYamlHasComments,
        });
      }

      if (kind === 'set_harnesses') {
        const prepared = await prepareSetHarnessesDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          changeId: body.changeId,
          enableAgents: body.enableAgents,
          disableAgents: body.disableAgents,
          defaultAgent: body.defaultAgent,
          enableAgentModels: body.enableAgentModels,
          note: body.note,
        });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'edit_coding_agent_config',
          displayAction: 'set_harnesses',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          params: {
            changeId: prepared.changeId,
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          kitYamlHasComments: prepared.kitYamlHasComments,
        });
      }

      if (kind === 'set_harness_settings') {
        const prepared = await prepareSetHarnessSettingsDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          changeId: body.changeId,
          agent: body.agent,
          key: body.key,
          value: body.value,
          clear: body.clear,
          note: body.note,
        });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'edit_coding_agent_config',
          displayAction: 'set_harness_settings',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          ...(prepared.warnings ? { warnings: prepared.warnings } : {}),
          params: {
            changeId: prepared.changeId,
            agent: body.agent,
            key: body.key,
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          kitYamlHasComments: prepared.kitYamlHasComments,
        });
      }

      if (kind === 'add_mcp_server') {
        const prepared = await prepareAddMcpServerDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          changeId: body.changeId,
          fqn: body.fqn,
          note: body.note,
        });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'edit_coding_agent_config',
          displayAction: 'add_mcp_server',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          ...(prepared.warnings ? { warnings: prepared.warnings } : {}),
          params: {
            changeId: prepared.changeId,
            fqn: typeof body.fqn === 'string' ? body.fqn.trim() : '',
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          kitYamlHasComments: prepared.kitYamlHasComments,
        });
      }

      if (kind === 'remove_mcp_server') {
        const prepared = await prepareRemoveMcpServerDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          changeId: body.changeId,
          fqn: body.fqn,
          note: body.note,
        });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'edit_coding_agent_config',
          displayAction: 'remove_mcp_server',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          isSafetyControl: prepared.isSafetyControl,
          ...(prepared.warnings ? { warnings: prepared.warnings } : {}),
          params: {
            changeId: prepared.changeId,
            fqn: typeof body.fqn === 'string' ? body.fqn.trim() : '',
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          kitYamlHasComments: prepared.kitYamlHasComments,
        });
      }

      if (kind === 'set_skills_config') {
        const prepared = await prepareSetSkillsConfigDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          changeId: body.changeId,
          names: body.names,
          add: body.add,
          remove: body.remove,
          note: body.note,
        });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'edit_coding_agent_config',
          displayAction: 'set_skills_config',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          params: {
            changeId: prepared.changeId,
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          kitYamlHasComments: prepared.kitYamlHasComments,
        });
      }

      if (kind === 'set_smart_defaults') {
        const prepared = await prepareSetSmartDefaultsDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          changeId: body.changeId,
          budgetId: body.budgetId,
          tiers: body.tiers,
          clear: body.clear,
          note: body.note,
        });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'edit_coding_agent_config',
          displayAction: 'set_smart_defaults',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          ...(prepared.warnings ? { warnings: prepared.warnings } : {}),
          params: {
            changeId: prepared.changeId,
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          kitYamlHasComments: prepared.kitYamlHasComments,
        });
      }

      if (kind === 'offer_system_ai_model') {
        const prepared = await prepareOfferSystemAiModelDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          changeId: body.changeId,
          agent: body.agent,
          model: body.model,
          acknowledgedRisks: body.acknowledgedRisks,
          acknowledged_risks: body.acknowledged_risks,
          note: body.note,
        });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'offer_system_ai_model',
          displayAction: 'offer_system_ai_model',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          isSafetyControl: true,
          requiresRiskAcknowledgement: true,
          warnings: prepared.warnings,
          params: {
            changeId: prepared.changeId,
            agent: prepared.payload.agent,
            model: prepared.payload.model,
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          kitYamlHasComments: prepared.kitYamlHasComments,
        });
      }

      if (kind === 'draft_skill_version') {
        const prepared = await prepareStagedSkillVersionDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          stagedSkillStore,
          callerUserId: oboUser,
          changeId: body.changeId,
          stagingId: body.stagingId,
          version: body.version,
          registerInConfig: body.registerInConfig,
          skillsSchema: body.skillsSchema,
          releasePaths: deps.releasePaths,
          note: body.note,
        });
        const p = prepared.payload as Extract<DraftSkillVersionPayload, { mode: 'stage_version' }>;
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'draft_skill_version',
          displayAction: 'draft_skill_version',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          params: {
            changeId: prepared.changeId,
            stagingId: p.staging_id,
            skillName: p.skill_name,
            version: p.version,
            targetPath: prepared.targetPath,
            totalOverlayBytes: prepared.totalOverlayBytes,
            registerInConfig: p.register_in_config,
            skillsSchema: p.skills_schema,
            skillFqn: prepared.skillFqn,
            skillsConfigChanged: prepared.skillsConfigChanged,
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          overlayFiles: prepared.overlayFiles,
          previousVersionDiff: prepared.previousVersionDiff,
          publishNotice: prepared.publishNotice,
          publishCommands: prepared.publishCommands,
          caveats: prepared.caveats,
          kitYamlHasComments: prepared.kitYamlHasComments,
        });
      }

      if (kind === 'set_enabled_skills') {
        const prepared = await prepareSetEnabledSkillsDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          changeId: body.changeId,
          names: body.names,
          note: body.note,
        });
        const p = prepared.payload as Extract<DraftSkillVersionPayload, { mode: 'set_enabled_skills' }>;
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'draft_skill_version',
          displayAction: 'set_enabled_skills',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          params: {
            changeId: prepared.changeId,
            names: p.names,
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          caveats: prepared.caveats,
          kitYamlHasComments: prepared.kitYamlHasComments,
        });
      }

      if (kind === 'edit_eval_suite') {
        if (body.toggleTask !== undefined && !isObj(body.toggleTask)) {
          throw new DraftRefused(
            'toggleTask must be a JSON object',
            400,
            'Retry the suite toggle from the Benchmarks UI.'
          );
        }
        const toggleTask = isObj(body.toggleTask) ? body.toggleTask : null;
        const prepared = toggleTask
          ? await prepareToggleEvalSuiteTaskDraft({
              catalog: env.catalog,
              target: env.target,
              kitFolder: env.kitFolder,
              apiCall: oboApiCall,
              runSql: oboRunSql,
              changeId: body.changeId,
              suiteName: toggleTask.suiteName,
              taskRelPath: toggleTask.taskRelPath,
              enable: toggleTask.enable,
              note: body.note,
            })
          : await prepareEditEvalSuiteDraft({
              catalog: env.catalog,
              target: env.target,
              kitFolder: env.kitFolder,
              apiCall: oboApiCall,
              runSql: oboRunSql,
              changeId: body.changeId,
              payload: body.payload,
              note: body.note,
            });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'edit_eval_suite',
          displayAction: 'edit_eval_suite',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: false,
          params: {
            changeId: prepared.changeId,
            suiteName: prepared.payload.suite_name,
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          caveats: prepared.gateWeakeningWarnings,
          kitYamlHasComments: false,
        });
      }

      if (kind === 'draft_environment_image') {
        const prepared = await prepareDraftEnvironmentImageDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          changeId: body.changeId,
          payload: body.payload,
          note: body.note,
        });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'draft_environment_image',
          displayAction: 'draft_environment_image',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          params: {
            changeId: prepared.changeId,
            mode: prepared.payload.mode,
            slug: prepared.payload.slug,
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          caveats: prepared.caveats,
          kitYamlHasComments: false,
        });
      }

      if (kind === 'draft_benchmark_task') {
        const rawVolumeReader = deps.taskVolumeReader ?? makeDefaultOboVolumeReader(env.workspaceUrl, env.catalog);
        const oboTaskVolumeReader: TaskVolumeReader = {
          listDir: (dirPath) => asUser(req, () => rawVolumeReader.listDir(dirPath)),
          getFile: (filePath, opts) => asUser(req, () => rawVolumeReader.getFile(filePath, opts)),
        };
        const prepared = Array.isArray(body.tasks)
          ? await prepareDraftBenchmarkTaskBatch({
              catalog: env.catalog,
              target: env.target,
              kitFolder: env.kitFolder,
              apiCall: oboApiCall,
              runSql: oboRunSql,
              stagedTaskStore,
              volumeReader: oboTaskVolumeReader,
              callerUserId: oboUser,
              changeId: body.changeId,
              tasks: body.tasks,
              note: body.note,
            })
          : await prepareDraftBenchmarkTask({
              catalog: env.catalog,
              target: env.target,
              kitFolder: env.kitFolder,
              apiCall: oboApiCall,
              runSql: oboRunSql,
              stagedTaskStore,
              volumeReader: oboTaskVolumeReader,
              callerUserId: oboUser,
              changeId: body.changeId,
              stagingId: body.stagingId,
              taskRepo: body.taskRepo,
              taskSlug: body.taskSlug,
              overwriteTask: body.overwriteTask,
              suiteName: body.suiteName,
              workType: body.workType,
              margin: body.margin,
              marginRationale: body.marginRationale,
              proofId: body.proofId,
              coversSkills: body.coversSkills,
              coversMcpServers: body.coversMcpServers,
              coversHarnesses: body.coversHarnesses,
              note: body.note,
            });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'draft_benchmark_task',
          displayAction: 'draft_benchmark_task',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          params: {
            changeId: prepared.changeId,
            mode: 'import_task',
            taskRepo: prepared.taskRepo,
            taskSlug: prepared.taskSlug,
            ...(prepared.batchTaskCount ? { batchTaskCount: prepared.batchTaskCount } : {}),
            ...(prepared.suiteName ? { suiteName: prepared.suiteName } : {}),
            ...(prepared.proofId ? { proofId: prepared.proofId } : {}),
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          caveats: prepared.caveats,
          kitYamlHasComments: prepared.kitYamlHasComments,
        });
      }

      if (kind === 'remove_benchmark_task') {
        const prepared = await prepareRemoveBenchmarkTask({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          changeId: body.changeId,
          taskRepo: body.taskRepo,
          taskSlug: body.taskSlug,
          detachFromSuites: body.detachFromSuites,
          note: body.note,
        });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'draft_benchmark_task',
          displayAction: 'remove_benchmark_task',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          params: {
            changeId: prepared.changeId,
            mode: 'remove_task',
            taskRepo: prepared.taskRepo,
            taskSlug: prepared.taskSlug,
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          caveats: prepared.caveats,
          kitYamlHasComments: prepared.kitYamlHasComments,
        });
      }

      if (kind === 'add_model_service') {
        const prepared = await prepareAddModelServiceDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          spApiCall: spApiCallImpl,
          runSql: oboRunSql,
          changeId: body.changeId,
          payload: {
            service_name: body.serviceName ?? body.service_name,
            primary_model: body.primaryModel ?? body.primary_model,
            ...(body.fallbackModel !== undefined || body.fallback_model !== undefined
              ? { fallback_model: body.fallbackModel ?? body.fallback_model }
              : {}),
            ...(body.acknowledgedFallbackCompatibility !== undefined ||
            body.acknowledged_fallback_compatibility !== undefined
              ? {
                  acknowledged_fallback_compatibility:
                    body.acknowledgedFallbackCompatibility ?? body.acknowledged_fallback_compatibility,
                }
              : {}),
            ...(body.comment !== undefined ? { comment: body.comment } : {}),
            ...(body.addToExtraModelServices !== undefined || body.add_to_extra_model_services !== undefined
              ? { add_to_extra_model_services: body.addToExtraModelServices ?? body.add_to_extra_model_services }
              : {}),
            ...(body.addToClaudeModels !== undefined || body.add_to_claude_models !== undefined
              ? { add_to_claude_models: body.addToClaudeModels ?? body.add_to_claude_models }
              : {}),
            ...(body.addToCodexModels !== undefined || body.add_to_codex_models !== undefined
              ? { add_to_codex_models: body.addToCodexModels ?? body.add_to_codex_models }
              : {}),
            ...(body.modelLabel !== undefined || body.model_label !== undefined
              ? { model_label: body.modelLabel ?? body.model_label }
              : {}),
            ...(body.pilotPrincipals !== undefined || body.pilot_principals !== undefined
              ? { pilot_principals: body.pilotPrincipals ?? body.pilot_principals }
              : {}),
          },
          note: body.note,
        });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'add_model_service',
          displayAction: 'add_model_service',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          params: {
            changeId: prepared.changeId,
            serviceName: prepared.payload.service_name,
            primaryModel: prepared.payload.primary_model,
            ...(prepared.payload.fallback_model ? { fallbackModel: prepared.payload.fallback_model } : {}),
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          kitYamlHasComments: prepared.kitYamlHasComments,
          warnings: prepared.warnings,
          ...(prepared.payload.fallback_model ? { requiresFallbackCompatibilityAck: true } : {}),
        });
      }

      if (kind === 'rollback_part') {
        const prepared = await prepareRollbackPartDraft({
          catalog: env.catalog,
          target: env.target,
          kitFolder: env.kitFolder,
          apiCall: oboApiCall,
          runSql: oboRunSql,
          changeId: body.changeId,
          payload: {
            target_digest: body.targetDigest ?? body.target_digest,
            part_kind: body.partKind ?? body.part_kind,
            ...(body.partName !== undefined || body.part_name !== undefined
              ? { part_name: body.partName ?? body.part_name }
              : {}),
          },
          note: body.note,
        });
        return draftConfirmStore.signDraftProposal({
          userId,
          sessionId: QUICK_UI_SESSION_ID,
          action: 'rollback_part',
          displayAction: 'rollback_part',
          changeId: prepared.changeId,
          summary: prepared.summary,
          touchesAccess: prepared.touchesAccess,
          params: {
            changeId: prepared.changeId,
            targetDigest: prepared.payload.target_digest,
            partKind: prepared.payload.part_kind,
            ...(prepared.payload.part_name ? { partName: prepared.payload.part_name } : {}),
            ...(prepared.note ? { note: prepared.note } : {}),
          },
          editsJson: prepared.editsJson,
          installedDigest: prepared.installedDigest,
          baseRelease: prepared.baseRelease,
          diffLines: prepared.diffLines,
          kitYamlHasComments: prepared.kitYamlHasComments,
          warnings: prepared.warnings,
          hasInvisibleUnicode: prepared.hasInvisibleUnicode,
        });
      }

      const prepared = await prepareSetHarnessModelsDraft({
        catalog: env.catalog,
        target: env.target,
        kitFolder: env.kitFolder,
        apiCall: oboApiCall,
        runSql: oboRunSql,
        changeId: body.changeId,
        payload: {
          agent: body.agent,
          model_services: body.modelServices,
          ...(body.defaultModels !== undefined ? { default_models: body.defaultModels } : {}),
        },
        note: body.note,
      });
      return draftConfirmStore.signDraftProposal({
        userId,
        sessionId: QUICK_UI_SESSION_ID,
        action: 'set_harness_models',
        displayAction: 'set_harness_models',
        changeId: prepared.changeId,
        summary: prepared.summary,
        touchesAccess: prepared.touchesAccess,
        params: {
          changeId: prepared.changeId,
          agent: prepared.payload.agent,
          modelServices: prepared.payload.model_services,
          ...(prepared.payload.default_models ? { defaultModels: prepared.payload.default_models } : {}),
          ...(prepared.note ? { note: prepared.note } : {}),
        },
        editsJson: prepared.editsJson,
        installedDigest: prepared.installedDigest,
        baseRelease: prepared.baseRelease,
        diffLines: prepared.diffLines,
        kitYamlHasComments: prepared.kitYamlHasComments,
      });
    })
  );

  // ---- Route 2d: POST /api/cc/draft/quick-confirm ----
  app.post('/api/cc/draft/quick-confirm', async (req, res) => {
    try {
      launcher.assertReady();
      checkCsrfAndJson(req, 'draft-quick-confirm');
    } catch (e) {
      if (e instanceof DraftRefused) {
        res.status(e.status).json({
          error: errorMessage(e),
          nextAction: e.nextAction,
          ...(e.suggestedModel ? { suggestedModel: e.suggestedModel } : {}),
        });
        return;
      }
      if (e instanceof Refused) {
        res.status(e.status).json({
          error: errorMessage(e),
          nextAction:
            e.status === 403
              ? `Sign out via /.auth/sign_out and sign back in, or ask a workspace admin for READ_VOLUME on ${env.catalog}.cap_evals.upload_inbox.`
              : 'Fix the staged benchmark task files and retry.',
        });
        return;
      }
      res.status(500).json({ error: errorMessage(e) });
      return;
    }

    const userId = extractQuickCallerUserId(req);
    if (!userId) {
      res.status(401).json({
        error: 'Signed-in user identity is unavailable — sign in again and reload the page',
        nextAction: 'Reload the page or sign in again before confirming a draft.',
      });
      return;
    }

    const body = isObj(req.body) ? req.body : {};
    const proposalToken = typeof body.proposalToken === 'string' ? body.proposalToken.trim() : '';
    if (!proposalToken) {
      res.status(400).json({ error: 'proposalToken is required' });
      return;
    }

    const acknowledgedRisks = body.acknowledgedRisks !== undefined ? body.acknowledgedRisks : body.acknowledged_risks;
    const acknowledgedFallbackCompatibility = body.acknowledgedFallbackCompatibility;
    const started = draftConfirmStore.beginDraftConfirm(proposalToken, userId, QUICK_UI_SESSION_ID, {
      acknowledgedRisks,
      acknowledgedFallbackCompatibility,
    });
    if (!started.ok) {
      res.status(started.status).json({
        error: started.status === 410 ? DRAFT_EXPIRED_ERROR : started.error,
      });
      return;
    }

    const proposal = started.proposal;

    try {
      let launched: LaunchedDraftRun;
      if (proposal.requiresRiskAcknowledgement === true || proposal.action === 'offer_system_ai_model') {
        if (acknowledgedRisks !== true) {
          throw new DraftRefused(
            'Explicit risk acknowledgement (acknowledgedRisks: true) is required to confirm this draft',
            400,
            'Review all 4 risks on the confirmation card and check the acknowledgement box before confirming.'
          );
        }
      }
      if (
        proposal.requiresFallbackCompatibilityAck === true ||
        (proposal.action === 'add_model_service' && Boolean(proposal.params.fallbackModel))
      ) {
        if (acknowledgedFallbackCompatibility !== true) {
          throw new DraftRefused(
            'Explicit fallback compatibility acknowledgement (acknowledgedFallbackCompatibility: true) is required when fallback_model is set',
            400,
            'Verify that the fallback model accepts every parameter the primary model takes (adaptive thinking included) and check the acknowledgement box before confirming.'
          );
        }
      }
      if (proposal.action === 'edit_inputs') {
        const checked = validateEditInputsDraftInput({
          changeId: proposal.changeId,
          editsJson: proposal.editsJson,
          note: typeof proposal.params.note === 'string' ? proposal.params.note : '',
          expectedInstalledDigest: proposal.installedDigest,
          expectedBaseRelease: proposal.baseRelease,
        });
        if (!checked.ok) {
          throw new DraftRefused(checked.error, 400, checked.nextAction);
        }
        launched = await launcher.launchEditInputs(req, asUser, checked.value);
      } else if (proposal.action === 'set_harness_models') {
        const checked = validateSetHarnessModelsDraftInput({
          changeId: proposal.changeId,
          editsJson: proposal.editsJson,
          note: typeof proposal.params.note === 'string' ? proposal.params.note : '',
          expectedInstalledDigest: proposal.installedDigest,
          expectedBaseRelease: proposal.baseRelease,
        });
        if (!checked.ok) {
          throw new DraftRefused(checked.error, 400, checked.nextAction);
        }
        launched = await launcher.launchSetHarnessModels(req, asUser, checked.value);
      } else if (proposal.action === 'edit_coding_agent_config') {
        const checked = validateEditCodingAgentConfigDraftInput({
          changeId: proposal.changeId,
          editsJson: proposal.editsJson,
          note: typeof proposal.params.note === 'string' ? proposal.params.note : '',
          expectedInstalledDigest: proposal.installedDigest,
          expectedBaseRelease: proposal.baseRelease,
        });
        if (!checked.ok) {
          throw new DraftRefused(checked.error, 400, checked.nextAction);
        }
        launched = await launcher.launchEditCodingAgentConfig(req, asUser, checked.value);
      } else if (proposal.action === 'offer_system_ai_model') {
        const checked = validateOfferSystemAiModelDraftInput({
          changeId: proposal.changeId,
          editsJson: proposal.editsJson,
          acknowledgedRisks,
          note: typeof proposal.params.note === 'string' ? proposal.params.note : '',
          expectedInstalledDigest: proposal.installedDigest,
          expectedBaseRelease: proposal.baseRelease,
        });
        if (!checked.ok) {
          throw new DraftRefused(checked.error, 400, checked.nextAction);
        }
        launched = await launcher.launchOfferSystemAiModel(req, asUser, checked.value);
      } else if (proposal.action === 'draft_skill_version') {
        const checked = validateDraftSkillVersionInput({
          changeId: proposal.changeId,
          editsJson: proposal.editsJson,
          note: typeof proposal.params.note === 'string' ? proposal.params.note : '',
          expectedInstalledDigest: proposal.installedDigest,
          expectedBaseRelease: proposal.baseRelease,
        });
        if (!checked.ok) {
          throw new DraftRefused(checked.error, 400, checked.nextAction);
        }
        launched = await launcher.launchDraftSkillVersion(req, asUser, checked.value);
        try {
          const parsedEdits = JSON.parse(checked.value.editsJson) as Json;
          if (
            isObj(parsedEdits) &&
            parsedEdits.mode === 'stage_version' &&
            typeof parsedEdits.staging_user_hash === 'string' &&
            typeof parsedEdits.staging_id === 'string' &&
            isObj(parsedEdits.files_manifest)
          ) {
            const relFiles = Object.keys(parsedEdits.files_manifest).map((relPath) => ({
              relPath,
              bytes: 0,
              sha256: '',
              content: '',
            }));
            stagedSkillStore.registerRunCleanup({
              runId: String(launched.runId),
              stagingId: parsedEdits.staging_id,
              userId,
              stagingUserHash: parsedEdits.staging_user_hash,
              catalog: env.catalog,
              files: relFiles,
            });
          }
        } catch {
          // Best-effort cleanup registration only.
        }
      } else if (proposal.action === 'edit_eval_suite') {
        const checked = validateEditEvalSuiteDraftInput({
          changeId: proposal.changeId,
          editsJson: proposal.editsJson,
          note: typeof proposal.params.note === 'string' ? proposal.params.note : '',
          expectedInstalledDigest: proposal.installedDigest,
          expectedBaseRelease: proposal.baseRelease,
        });
        if (!checked.ok) {
          throw new DraftRefused(checked.error, 400, checked.nextAction);
        }
        launched = await launcher.launchEditEvalSuite(req, asUser, checked.value);
      } else if (proposal.action === 'draft_environment_image') {
        const checked = validateDraftEnvironmentImageInput({
          changeId: proposal.changeId,
          editsJson: proposal.editsJson,
          note: typeof proposal.params.note === 'string' ? proposal.params.note : '',
          expectedInstalledDigest: proposal.installedDigest,
          expectedBaseRelease: proposal.baseRelease,
        });
        if (!checked.ok) {
          throw new DraftRefused(checked.error, 400, checked.nextAction);
        }
        launched = await launcher.launchDraftEnvironmentImage(req, asUser, checked.value);
      } else if (proposal.action === 'draft_benchmark_task') {
        const checked = validateDraftBenchmarkTaskInput({
          changeId: proposal.changeId,
          editsJson: proposal.editsJson,
          note: typeof proposal.params.note === 'string' ? proposal.params.note : '',
          expectedInstalledDigest: proposal.installedDigest,
          expectedBaseRelease: proposal.baseRelease,
        });
        if (!checked.ok) {
          throw new DraftRefused(checked.error, 400, checked.nextAction);
        }
        launched = await launcher.launchDraftBenchmarkTask(req, asUser, checked.value);
        try {
          const parsedEdits = JSON.parse(checked.value.editsJson) as Json;
          if (isObj(parsedEdits) && parsedEdits.mode === 'import_task') {
            if (Array.isArray(parsedEdits.tasks)) {
              const topUh = typeof parsedEdits.staging_user_hash === 'string' ? parsedEdits.staging_user_hash : '';
              for (const rawItem of parsedEdits.tasks) {
                if (!isObj(rawItem) || typeof rawItem.staging_id !== 'string') continue;
                const itemUh =
                  typeof rawItem.staging_user_hash === 'string' && rawItem.staging_user_hash
                    ? rawItem.staging_user_hash
                    : topUh;
                if (!itemUh) continue;
                const relPaths = isObj(rawItem.files_manifest) ? Object.keys(rawItem.files_manifest) : [];
                stagedTaskStore.registerRunCleanup({
                  runId: String(launched.runId),
                  stagingId: rawItem.staging_id,
                  userId,
                  stagingUserHash: itemUh,
                  catalog: env.catalog,
                  files: relPaths.map((relPath) => ({ relPath, bytes: 0, sha256: '' })),
                });
              }
            } else if (
              typeof parsedEdits.staging_user_hash === 'string' &&
              typeof parsedEdits.staging_id === 'string' &&
              isObj(parsedEdits.files_manifest)
            ) {
              stagedTaskStore.registerRunCleanup({
                runId: String(launched.runId),
                stagingId: parsedEdits.staging_id,
                userId,
                stagingUserHash: parsedEdits.staging_user_hash,
                catalog: env.catalog,
                files: Object.keys(parsedEdits.files_manifest).map((relPath) => ({
                  relPath,
                  bytes: 0,
                  sha256: '',
                })),
              });
            }
          }
        } catch {
          // Best-effort memory cleanup registration only (cap-draft-change cleans volume in finally).
        }
      } else if (proposal.action === 'add_model_service') {
        const checked = validateAddModelServiceDraftInput(
          {
            changeId: proposal.changeId,
            editsJson: proposal.editsJson,
            acknowledgedFallbackCompatibility,
            note: typeof proposal.params.note === 'string' ? proposal.params.note : '',
            expectedInstalledDigest: proposal.installedDigest,
            expectedBaseRelease: proposal.baseRelease,
          },
          env.target
        );
        if (!checked.ok) {
          throw new DraftRefused(checked.error, 400, checked.nextAction);
        }
        launched = await launcher.launchAddModelService(req, asUser, checked.value);
      } else if (proposal.action === 'rollback_part') {
        const checked = validateRollbackPartDraftInput({
          changeId: proposal.changeId,
          editsJson: proposal.editsJson,
          note: typeof proposal.params.note === 'string' ? proposal.params.note : '',
          expectedInstalledDigest: proposal.installedDigest,
          expectedBaseRelease: proposal.baseRelease,
        });
        if (!checked.ok) {
          throw new DraftRefused(checked.error, 400, checked.nextAction);
        }
        launched = await launcher.launchRollbackPart(req, asUser, checked.value);
      } else {
        throw new DraftRefused(
          `unsupported quick-confirm action ${JSON.stringify(proposal.action)}`,
          400,
          'Preview the edit again from the Command Center UI.'
        );
      }

      started.commit();
      res.status(202).json({
        runId: launched.runId,
        jobId: launched.jobId,
        url: launched.url,
        changeId: launched.changeId,
        changeUrl: launched.changeUrl,
      });
    } catch (e) {
      started.release();
      if (e instanceof DraftRefused) {
        res.status(e.status).json({
          error: errorMessage(e),
          nextAction: e.nextAction,
          ...(e.suggestedModel ? { suggestedModel: e.suggestedModel } : {}),
        });
        return;
      }
      if (e instanceof Refused) {
        res.status(e.status).json({
          error: errorMessage(e),
          nextAction:
            e.status === 403
              ? `Sign out via /.auth/sign_out and sign back in, or ask a workspace admin for READ_VOLUME on ${env.catalog}.cap_evals.upload_inbox.`
              : 'Fix the staged benchmark task files and retry.',
        });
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
        nextAction: 'Retry in a few seconds; if this persists, verify the SQL warehouse and cap-draft-change Job.',
      });
    }
  });

  async function draftReader(req: Request) {
    const oboUserId = await asUser(req, async () => {
      const user = await launcher.readCurrentUserObo();
      await launcher.readRequiredInstallRecordObo();
      return user;
    });
    return { oboUserId, draftJobId: await launcher.findDraftJobId() };
  }

  // The change may not exist yet if a draft confirmation reply was lost.
  // Only an exact, unique active run can stand in for its missing receipt.
  async function activeDraft(jobId: number, user: string, changeId: string) {
    let found: number | null = null;
    let token = '';
    for (let page = 0; page < 4; page++) {
      const result = await apiCallImpl('GET', '/api/2.2/jobs/runs/list', {
        job_id: String(jobId),
        active_only: 'true',
        expand_tasks: 'true',
        limit: '25',
        ...(token && { page_token: token }),
      });
      if (!isObj(result) || (result.runs !== undefined && !Array.isArray(result.runs))) throw unmatchedDraft();
      for (const run of (result.runs ?? []) as unknown[]) {
        if (!isObj(run) || run.job_id !== jobId) throw unmatchedDraft();
        const listed = draftParameter(run, 'change_id');
        if (listed === undefined) throw unmatchedDraft();
        if (listed !== changeId) continue;
        if (
          !matchesInstallation(run, jobId, user, changeId) ||
          typeof run.run_id !== 'number' ||
          !Number.isSafeInteger(run.run_id) ||
          run.run_id <= 0 ||
          found !== null
        )
          throw unmatchedDraft();
        found = run.run_id;
      }
      if (!result.next_page_token && !result.has_more) return found;
      if (typeof result.next_page_token !== 'string' || !result.next_page_token) throw unmatchedDraft();
      token = result.next_page_token;
    }
    throw unmatchedDraft();
  }

  // Separate from the browser watcher below. Status reads must never consume
  // either cleanup queue, including on an older deployment or a mismatched run.
  app.get('/api/cc/draft/changes/:changeId/runs/:run', (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    return send(res, 200, async () => {
      const { changeId, run: requested } = req.params;
      if (
        !STUDIO_BATCH_CHANGE.test(changeId) ||
        (requested !== 'active' && (!/^[1-9]\d{0,15}$/.test(requested) || !Number.isSafeInteger(Number(requested))))
      )
        throw new DraftRefused('Invalid benchmark draft identity.', 400, 'Reopen the study to check its draft.');
      const { oboUserId, draftJobId } = await draftReader(req);
      const id = requested === 'active' ? await activeDraft(draftJobId, oboUserId, changeId) : Number(requested);
      if (id === null) return { changeId, run: null, state: 'absent' };
      const run = await apiCallImpl('GET', '/api/2.2/jobs/runs/get', { run_id: String(id) });
      if (!isObj(run) || run.run_id !== id || !matchesInstallation(run, draftJobId, oboUserId, changeId))
        throw unmatchedDraft();
      const [state, result] = runState(run);
      if (ACTIVE_STATES.includes(state)) return { changeId, run: id, state, result, changeUrl: null };

      const child: unknown = Array.isArray(run.tasks) && run.tasks.length === 1 ? run.tasks[0] : null;
      if (
        state !== 'TERMINATED' ||
        result !== 'SUCCESS' ||
        !isObj(child) ||
        child.task_key !== 'draft_change' ||
        typeof child.run_id !== 'number' ||
        !Number.isSafeInteger(child.run_id) ||
        child.run_id <= 0 ||
        child.run_id === id
      )
        throw unmatchedDraft();
      const output = await apiCallImpl('GET', '/api/2.2/jobs/runs/get-output', { run_id: String(child.run_id) });
      if (!isObj(output) || output.error || output.logs_truncated || typeof output.logs !== 'string')
        throw unmatchedDraft();
      const steps = stepsOf(output.logs);
      const [draft] = steps;
      const changeUrl = '/change-sets/' + changeId;
      if (
        steps.length !== 1 ||
        draft.step !== 'draft' ||
        draft.ok !== true ||
        draft.action !== 'draft_benchmark_task' ||
        draft.source !== 'uploaded_task_batch' ||
        draft.proof_status !== 'proven' ||
        draft.solvability_checked !== true ||
        draft.env !== env.target ||
        draft.id !== changeId ||
        draft.change_url !== changeUrl
      )
        throw unmatchedDraft();
      return { changeId, run: id, state, result, changeUrl };
    });
  });

  // ---- Route 3: GET /api/cc/draft/runs/:run ----
  app.get('/api/cc/draft/runs/:run', (req, res) =>
    send(res, 200, async (): Promise<DraftRunStatusResponse> => {
      const runId = String(req.params.run ?? '');
      if (!NUMERIC_RUN_ID_RE.test(runId)) {
        throw new DraftRefused(
          'invalid run id',
          400,
          'Reload the page to watch a valid numeric Databricks Job run ID.'
        );
      }

      const { oboUserId, draftJobId } = await draftReader(req);
      const run = (await databricksRequest('GET', '/api/2.2/jobs/runs/get', { run_id: runId })) as Json;
      if (!isObj(run) || run.job_id !== draftJobId) {
        throw new DraftRefused(
          `run ${runId} does not belong to ${DRAFT_JOB_NAME}`,
          404,
          `Only runs of ${DRAFT_JOB_NAME} can be viewed here.`
        );
      }

      const [state, result] = runState(run);
      const url = buildRunUrl(env.workspaceUrl, draftJobId, Number(runId), run.run_page_url);
      const params = runParams(run);
      const tasks = Array.isArray(run.tasks) ? run.tasks : [];
      const taskRun = isObj(tasks[0]) && typeof tasks[0].run_id === 'number' ? tasks[0].run_id : null;
      const done = !ACTIVE_STATES.includes(state) && taskRun !== null;

      let steps: Step[] = [];
      let outputError: string | null = null;
      if (done) {
        const output = (await databricksRequest('GET', '/api/2.2/jobs/runs/get-output', {
          run_id: String(taskRun),
        })) as Json;
        const logs = typeof output.logs === 'string' ? output.logs : '';
        steps = stepsOf(logs);
        outputError = typeof output.error === 'string' ? output.error : null;
      }

      if (done && result === 'SUCCESS') {
        const pendingCleanup = stagedSkillStore.takeRunCleanup(runId, oboUserId);
        if (pendingCleanup) {
          try {
            await asUser(req, async () => {
              await cleanupStagedSkillFilesObo({
                catalog: pendingCleanup.catalog,
                stagingUserHash: pendingCleanup.stagingUserHash,
                stagingId: pendingCleanup.stagingId,
                files: pendingCleanup.files,
                apiCall: apiCallImpl,
              });
            });
            stagedSkillStore.deleteForUser(pendingCleanup.stagingId, oboUserId);
          } catch (e) {
            console.warn(`[draft] best-effort staged skill cleanup failed for ${runId}: ${errorMessage(e)}`);
          }
        }
      }

      // cap-draft-change deletes staged task folders in its finally block on ANY terminal run
      // (pass or fail); because stagedTaskStore rehydrates from volume on demand, evicting the
      // cache on any terminal state is always safe and prevents stale re-adopt attempts.
      if (done) {
        const pendingTaskCleanups = stagedTaskStore.takeRunCleanup(runId, oboUserId);
        for (const item of pendingTaskCleanups) {
          stagedTaskStore.deleteForUser(item.stagingId, oboUserId);
        }
      }

      const parsed = parseDraftSteps({
        steps,
        paramChangeId: params.change_id ?? null,
        state,
        result,
        outputError,
      });

      return {
        run: Number(runId),
        state,
        result,
        url,
        steps,
        changeId: parsed.changeId,
        changeUrl: parsed.changeUrl,
        refusedReason: parsed.refusedReason,
        nextAction: parsed.nextAction,
      };
    })
  );
}
