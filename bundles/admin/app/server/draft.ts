// Option A deterministic change-set drafting routes (cap-draft-change):
// - POST /api/cc/draft/adopt            -> one-click Step 5 benchmark adoption
// - POST /api/cc/draft/promote-baseline -> one-click Evals baseline promotion
// - GET  /api/cc/draft/runs/:run        -> OBO-gated run watcher scoped strictly to cap-draft-change
//
// Identity & grant boundaries:
// - Every route gates strictly inside asUser(req, ...) first (SELECT current_user() + readInstallRecord +
//   OBO table verification). Never falls back to the app's SP when OBO fails or identity is null.
// - `by`, `base_release`, and `installed_digest` are populated strictly from OBO reads, NEVER from request bodies.
// - Launching and reading cap-draft-change runs uses cap-admin's SP (CAN_MANAGE_RUN via cap-benchmark-runners-<env>),
//   strictly scoped to the single Job named `cap-draft-change` with zero secret parameters.

import type { Application, Request, Response } from 'express';
import { isValidChangeId, runParams, runState, stepsOf, type Step } from './change-binding';
import {
  ADMIN_ONLY_MODEL_SERVICES,
  InputEditError,
  KIT_DEFAULT_MODEL_SERVICES,
  MAX_EDITS_BYTES,
  MAX_SKILL_EDITS_BYTES,
  SERVICE_SHORT_NAME_RE,
  applyDraftSkillVersionAndDiff,
  applyEditInputsAndDiff,
  applySetHarnessModelsAndDiff,
  parseDraftSkillVersionJson,
  parseEditInputsJson,
  parseSetHarnessModelsJson,
  readInstalledInputsObo,
  type DraftSkillVersionPayload,
  type EditInputsFile,
  type EditInputsOp,
  type SetHarnessModelsPayload,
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
import { DRAFT_EXPIRED_ERROR, DraftConfirmStore } from './assistant/draft-confirm';
import { StagedSkillStore, cleanupStagedSkillFilesObo, type StagedSkillRecord } from './skills-staging';
import {
  SKILL_ROLLOUT_CAVEATS,
  SKILL_UC_PUBLISH_NOTICE,
  buildSkillPublishCommands,
  type AssistantDraftAction,
  type InputEditDiffLine,
  type PendingDraftProposal,
  type PreviousSkillVersionDiff,
  type SkillOverlayFilePreview,
} from '../shared/assistant-types';
import type { DraftRunStatusResponse, DraftStartResponse } from '../shared/draft-types';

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

export class DraftRefused extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly nextAction: string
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
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += ' ';
    } else if (code <= 0x1f || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
      // Strip control and line-separator characters from audit text.
    } else {
      out += raw[i];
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

export type DraftValidationResult<T> = { ok: true; value: T } | { ok: false; error: string; nextAction: string };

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
      includeCodingAgentConfig: false,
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
      opts.target,
      snapshot.installedDigest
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

// ---- L1c Typed Quick-Path Preparers & App-SP SCIM Existence Check ----

const MAX_SCIM_PRINCIPAL_LEN = 256;
export const MAX_SCIM_PRINCIPALS = 50;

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

    if (!userMatch && !groupMatch) {
      throw new DraftRefused(
        `principal ${JSON.stringify(principal)} was not found in workspace SCIM Users or Groups`,
        400,
        'Enter an existing Databricks user email (userName) or workspace group (displayName) and retry.'
      );
    }
  }
}

function installedKillableServices(kitDoc: Record<string, unknown>): Set<string> {
  const tf = isObj(kitDoc.terraform) ? kitDoc.terraform : {};
  const extra = Array.isArray(tf.extra_model_services)
    ? tf.extra_model_services.filter((x): x is string => typeof x === 'string')
    : [];
  return new Set([...KIT_DEFAULT_MODEL_SERVICES, ...ADMIN_ONLY_MODEL_SERVICES, ...extra]);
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
      includeCodingAgentConfig: false,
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
      'Use restore_model_service if you want to restore this service.'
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
      includeCodingAgentConfig: false,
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

  const ops: EditInputsOp[] = [
    ...toAdd.map(
      (u): EditInputsOp => ({
        file: 'kit.yaml',
        op: 'add_unique',
        path: ['terraform', 'model_service_users'],
        value: u,
      })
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
    summary: `Update model_service_users (+${toAdd.length} / -${toRemove.length}) in change set '${changeId}'`,
  };
}

export interface QuickEditHarnessAgentContext {
  agent: string;
  modelServices: string[];
  defaultModels: Record<string, string>;
}

export interface QuickEditContextResponse {
  catalog: string;
  killableServices: string[];
  killedModelServices: string[];
  grantedHarnessServices: string[];
  modelServiceUsers: string[];
  harnessAgents: QuickEditHarnessAgentContext[];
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
    ...new Set([...KIT_DEFAULT_MODEL_SERVICES, ...ADMIN_ONLY_MODEL_SERVICES, ...extraServices]),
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
    harnessAgents.push({ agent: entry.agent, modelServices, defaultModels });
  }

  const skillsObj =
    snapshot.codingAgentConfigDoc && isObj(snapshot.codingAgentConfigDoc.skills)
      ? snapshot.codingAgentConfigDoc.skills
      : null;
  const enabledSkills =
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
    enabledSkills,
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
    const r = (await wrapNotSetUpOn403(() =>
      apiCall('POST', '/api/2.2/jobs/run-now', undefined, {
        job_id: jobId,
        job_parameters: params,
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
    launchDraftSkillVersion,
  };
}

export const QUICK_UI_SESSION_ID = 'cc-ui-quick-path';

export type QuickDraftKind =
  | 'kill_model_service'
  | 'restore_model_service'
  | 'set_model_service_users'
  | 'set_harness_models'
  | 'draft_skill_version'
  | 'set_enabled_skills';

export interface DraftRoutesDeps {
  draftConfirmStore?: DraftConfirmStore;
  stagedSkillStore?: StagedSkillStore;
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

  const send = async (res: Response, statusOnOk: number, fn: () => Promise<unknown>) => {
    try {
      launcher.assertReady();
      const body = await fn();
      res.status(statusOnOk).json(body);
    } catch (e) {
      if (e instanceof DraftRefused) {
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
      if (
        kind !== 'kill_model_service' &&
        kind !== 'restore_model_service' &&
        kind !== 'set_model_service_users' &&
        kind !== 'set_harness_models' &&
        kind !== 'draft_skill_version' &&
        kind !== 'set_enabled_skills'
      ) {
        throw new DraftRefused(
          `unsupported quick-preview kind ${JSON.stringify(kind || '(empty)')}`,
          400,
          'Select a valid quick-edit action (kill_model_service, restore_model_service, set_model_service_users, set_harness_models, draft_skill_version, or set_enabled_skills).'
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
        res.status(e.status).json({ error: errorMessage(e), nextAction: e.nextAction });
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

    const started = draftConfirmStore.beginDraftConfirm(proposalToken, userId, QUICK_UI_SESSION_ID);
    if (!started.ok) {
      res.status(started.status).json({
        error: started.status === 410 ? DRAFT_EXPIRED_ERROR : started.error,
      });
      return;
    }

    const proposal = started.proposal;

    try {
      let launched: LaunchedDraftRun;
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
        nextAction: 'Retry in a few seconds; if this persists, verify the SQL warehouse and cap-draft-change Job.',
      });
    }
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

      // Strict OBO gate FIRST — never falls back to SP.
      let oboUserId = '';
      await asUser(req, async () => {
        oboUserId = await launcher.readCurrentUserObo();
        await launcher.readRequiredInstallRecordObo();
      });

      const draftJobId = await launcher.findDraftJobId();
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
