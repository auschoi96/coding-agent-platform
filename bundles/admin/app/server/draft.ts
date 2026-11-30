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

function nextActionForDraftRefusal(reason: string): string {
  if (/already exists/i.test(reason)) {
    return 'Choose a new Change ID (existing drafts are never overwritten) and retry.';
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
  action: 'adopt' | 'promote_baseline';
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

  return {
    ready,
    assertReady,
    readCurrentUserObo,
    readRequiredInstallRecordObo,
    findDraftJobId,
    launchAdopt,
    launchPromoteBaseline,
  };
}

export function registerDraftRoutes(app: Application, asUser: AsUser, env: KitEnv & { warehouse: string }): void {
  const launcher = createDraftLauncher(env);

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
      await asUser(req, async () => {
        await launcher.readCurrentUserObo();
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
