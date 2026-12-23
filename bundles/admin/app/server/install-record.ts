// Shared OBO reader for cap-deploy's install record (<kit_folder>/.cap-deploy/install.json) and recent
// cap_obs.change_approvals_v1 summary rows, plus the /api/cc/workspace-status endpoint used by Overview,
// Deployments, and Changes in workspace mode (where cap_obs.ci_runs has no GitHub Actions rows).
//
// Identity boundary: every read runs strictly inside asUser(req, ...) as the signed-in admin (OBO),
// never falling back to the app's service principal.
import { getExecutionContext } from '@databricks/appkit';
import type { Application, Request, Response } from 'express';
import { decodeExport, errorMessage, type KitEnv } from './kit';
import type {
  DriftCheckSchedule,
  RecordView,
  WorkspaceApprovalRow,
  WorkspaceStatusResponse,
} from '../shared/change-types';

type Json = Record<string, unknown>;
type Method = 'GET' | 'POST' | 'DELETE';
export type AsUser = <T>(req: Request, fn: () => Promise<T>) => Promise<T>;
export type ApiCall = (
  method: Method,
  path: string,
  query?: Record<string, string>,
  payload?: unknown
) => Promise<unknown>;
export type SqlRunner = (statement: string, params?: Record<string, string>) => Promise<string[][]>;

export type DatabricksErrorKind = 'permission_denied' | 'not_found' | 'other';

export const PLAIN_CATALOG_RE = /^[A-Za-z0-9_]+$/; // kit.yaml's catalog rule (#238)
const APPROVALS_TABLE = 'cap_obs.change_approvals_v1';

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

const PERMISSION_CODES = new Set([
  'PERMISSION_DENIED',
  'INSUFFICIENT_PERMISSIONS',
  'INSUFFICIENT_PRIVILEGES',
  'ACCESS_DENIED',
  'FORBIDDEN',
  'UNAUTHORIZED',
]);
const NOT_FOUND_CODES = new Set([
  'RESOURCE_DOES_NOT_EXIST',
  'PATH_NOT_FOUND',
  'FILE_NOT_FOUND',
  'NOT_FOUND',
  'TABLE_OR_VIEW_NOT_FOUND',
  'SCHEMA_NOT_FOUND',
]);

const PERMISSION_RE =
  /PERMISSION_DENIED|INSUFFICIENT_PRIVILEGES|INSUFFICIENT_PERMISSIONS|ACCESS_DENIED|does not have|not authorized|unauthorized|forbidden/i;
const NOT_FOUND_RE =
  /RESOURCE_DOES_NOT_EXIST|PATH_NOT_FOUND|FILE_NOT_FOUND|TABLE_OR_VIEW_NOT_FOUND|SCHEMA_NOT_FOUND|does not exist|doesn't exist|not found/i;

// Classify Databricks API / SQL errors cleanly. Permission checks ALWAYS run first so a permission refusal whose
// text happens to include "not found" is never swallowed as a missing file or table.
export function classifyDatabricksError(e: unknown): DatabricksErrorKind {
  const objMsg = isObj(e) && typeof e.message === 'string' ? e.message : '';
  const msg = objMsg || errorMessage(e);
  if (isObj(e)) {
    const status = typeof e.statusCode === 'number' ? e.statusCode : typeof e.status === 'number' ? e.status : null;
    const code = typeof e.errorCode === 'string' ? e.errorCode : typeof e.error_code === 'string' ? e.error_code : '';
    const upper = code.toUpperCase();
    if (status === 401 || status === 403 || PERMISSION_CODES.has(upper)) return 'permission_denied';
    if (status === 404 || NOT_FOUND_CODES.has(upper)) {
      if (PERMISSION_RE.test(msg)) return 'permission_denied';
      return 'not_found';
    }
  }
  if (PERMISSION_RE.test(msg)) return 'permission_denied';
  if (NOT_FOUND_RE.test(msg)) return 'not_found';
  return 'other';
}

export const INPUTS_UPGRADE_HINT =
  "If your install predates this release, a workspace admin runs the notebook's upgrade once.";

export function nextActionForPermission(
  e: unknown,
  env: { catalog: string; kitFolder: string; resource?: string }
): string {
  const msg = errorMessage(e);
  const hint = `${env.resource ?? ''} ${msg}`;
  if (/install\.json|\.cap-deploy|workspace\/export/i.test(hint)) {
    return `Ask a workspace admin to grant CAN_READ on ${installRecordPath(env.kitFolder)} and its parent kit folder.`;
  }
  if (/cap_ops\/inputs|cap_ops\.inputs/i.test(hint)) {
    return `Ask a workspace admin to grant READ_VOLUME on ${env.catalog}.cap_ops.inputs and USE_SCHEMA on ${env.catalog}.cap_ops. ${INPUTS_UPGRADE_HINT}`;
  }
  if (/cap_ops\/changes|cap_ops\.changes|READ_VOLUME/i.test(hint)) {
    return `Ask a workspace admin to grant READ_VOLUME on ${env.catalog}.cap_ops.changes and USE_SCHEMA on ${env.catalog}.cap_ops.`;
  }
  if (/change_approvals_v1|cap_obs/i.test(hint)) {
    return `Ask a workspace admin to grant SELECT (and MODIFY to approve) on ${env.catalog}.${APPROVALS_TABLE} and USE_SCHEMA on ${env.catalog}.cap_obs.`;
  }
  return `Ask a workspace admin to grant the required catalog (${env.catalog}), warehouse, or kit-folder permissions for your user account.`;
}

export function installRecordPath(kitFolder: string): string {
  return `${kitFolder.replace(/\/+$/, '')}/.cap-deploy/install.json`;
}

export function parseInstallRecord(response: unknown): RecordView {
  const r = decodeExport(response);
  if (!isObj(r) || typeof r.release !== 'string' || typeof r.status !== 'string') {
    throw new Error("the install record isn't cap-deploy's");
  }
  const field = (k: string) => (typeof r[k] === 'string' ? r[k] : null);
  return {
    release: r.release,
    status: r.status,
    inputsDigest: field('inputs_digest'),
    appliedChange: field('applied_change'),
    appliedAt: field('applied_at'),
    ...('admin_code_at' in r ? { adminCodeAt: field('admin_code_at') } : {}),
  };
}

export async function databricksRequest(
  method: Method,
  path: string,
  query?: Record<string, string>,
  payload?: unknown
): Promise<unknown> {
  return getExecutionContext().client.apiClient.request({
    path,
    method,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    raw: false,
    query,
    payload,
  });
}

// One statement on the app's warehouse as whoever the current execution context is (inside asUser: the signed-in admin).
export async function runSqlStatement(
  warehouse: string,
  statement: string,
  params: Record<string, string> = {},
  apiCall: ApiCall = databricksRequest,
  options: {
    waitTimeout?: string;
    poll?: boolean;
    cancelOnTimeout?: boolean;
    /** Only for a single server-defined read owned exclusively by this request. */
    cancelReadOnPollTimeout?: boolean;
  } = {}
): Promise<string[][]> {
  const parameters = Object.entries(params).map(([name, value]) => ({ name, value, type: 'STRING' }));
  let r = (await apiCall('POST', '/api/2.0/sql/statements', undefined, {
    warehouse_id: warehouse,
    statement,
    parameters,
    wait_timeout: options.waitTimeout ?? '30s',
    ...(options.cancelOnTimeout && { on_wait_timeout: 'CANCEL' }),
  })) as Json;
  // Only the submission can supply the ID. Never follow a different ID from a poll.
  const id = r.statement_id;
  const path =
    typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id) ? `/api/2.0/sql/statements/${id}` : null;
  for (let polls = 0; ; polls++) {
    if (r.statement_id !== undefined && r.statement_id !== id) throw new Error('SQL statement ID changed');
    const status = isObj(r.status) ? r.status : {};
    const state = text(status.state);
    if (state === 'SUCCEEDED') {
      const result = isObj(r.result) ? r.result : {};
      return (Array.isArray(result.data_array) ? result.data_array : []) as string[][];
    }
    if (state !== 'PENDING' && state !== 'RUNNING') {
      const error = isObj(status.error) ? status.error : {};
      const code = text(error.error_code);
      const err = new Error(
        `a statement ${state.toLowerCase() || 'failed'}: ${code} ${text(error.message).split('\n')[0]}`.slice(0, 300)
      );
      if (code) (err as Error & { errorCode?: string }).errorCode = code;
      throw err;
    }
    if (options.poll === false) {
      return [];
    }
    if (!path) throw new Error('Missing or invalid SQL statement ID');
    if (polls === 20) {
      if (options.cancelReadOnPollTimeout === true) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          // Bound the wait even if the POST stalls. The race also handles a late rejection.
          await Promise.race([
            apiCall('POST', `${path}/cancel`),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, 1000);
            }),
          ]);
        } catch {
          // The statement may have finished since the last GET. Preserve the timeout.
        } finally {
          clearTimeout(timer);
        }
      }
      throw new Error('a statement took over a minute: try again');
    }
    await new Promise((ok) => setTimeout(ok, 2000));
    r = (await apiCall('GET', path)) as Json;
  }
}

export type InstallRecordResult =
  | { ok: true; record: RecordView | null }
  | { ok: false; kind: 'permission_denied' | 'other'; status: number; error: string; nextAction: string };

// Read <kitFolder>/.cap-deploy/install.json using the caller's execution context (must be invoked inside asUser).
export async function readInstallRecord(
  apiCall: ApiCall,
  kitFolder: string,
  catalog = ''
): Promise<InstallRecordResult> {
  const path = installRecordPath(kitFolder);
  try {
    const raw = await apiCall('GET', '/api/2.0/workspace/export', { path, format: 'SOURCE' });
    return { ok: true, record: parseInstallRecord(raw) };
  } catch (e) {
    const kind = classifyDatabricksError(e);
    if (kind === 'not_found') return { ok: true, record: null };
    if (kind === 'permission_denied') {
      return {
        ok: false,
        kind: 'permission_denied',
        status: 403,
        error: `permission denied reading ${path}: ${errorMessage(e)}`,
        nextAction: nextActionForPermission(e, { catalog, kitFolder, resource: 'install.json' }),
      };
    }
    return {
      ok: false,
      kind: 'other',
      status: 502,
      error: `couldn't read ${path}: ${errorMessage(e)}`,
      nextAction: `Verify the workspace is reachable and ${path} contains valid cap-deploy JSON, then reload.`,
    };
  }
}

export type RecentApprovalsResult =
  | { ok: true; approvals: WorkspaceApprovalRow[]; tableMissing: boolean }
  | { ok: false; kind: 'permission_denied' | 'other'; status: number; error: string; nextAction: string };

// Read the latest approval rows for this environment from cap_obs.change_approvals_v1 + DESCRIBE HISTORY (OBO SQL).
export async function readRecentApprovals(
  runSql: SqlRunner,
  catalog: string,
  target: string,
  limit = 15
): Promise<RecentApprovalsResult> {
  if (!PLAIN_CATALOG_RE.test(catalog)) {
    return {
      ok: false,
      kind: 'other',
      status: 500,
      error: `catalog ${catalog || '(empty)'} isn't a plain catalog name`,
      nextAction: 'Redeploy the command center with a valid CAP_CATALOG value from kit.yaml.',
    };
  }
  const table = `${catalog}.${APPROVALS_TABLE}`;
  try {
    const [rows, histRows] = await Promise.all([
      runSql(
        'SELECT change_id, env, envelope_sha256, note, _metadata.row_commit_version ' +
          'FROM IDENTIFIER(:tbl) WHERE env = :env',
        { tbl: table, env: target }
      ),
      runSql(
        `SELECT version, userName, unix_millis(timestamp) FROM (DESCRIBE HISTORY ${table}) WHERE operation = 'WRITE'`
      ),
    ]);
    const history = new Map(histRows.map((h) => [String(h[0]), { approver: h[1] ?? null, at: Number(h[2]) }]));
    const items = rows
      .map(([changeId, rowEnv, sha, note, version]) => {
        const verNum = Number(version);
        const h = history.get(String(version));
        const atMs = h && !Number.isNaN(h.at) ? h.at : null;
        return {
          commitVersion: Number.isFinite(verNum) ? verNum : -1,
          atMs: atMs ?? -1,
          row: {
            changeId: String(changeId ?? ''),
            env: String(rowEnv ?? target),
            envelopeSha: String(sha ?? ''),
            approver: h?.approver ?? null,
            approvedAt: atMs !== null ? new Date(atMs).toISOString() : null,
            note: note ? String(note).slice(0, 500) : null,
          } satisfies WorkspaceApprovalRow,
        };
      })
      .sort((a, b) => b.commitVersion - a.commitVersion || b.atMs - a.atMs)
      .slice(0, limit)
      .map((x) => x.row);
    return { ok: true, approvals: items, tableMissing: false };
  } catch (e) {
    const kind = classifyDatabricksError(e);
    if (kind === 'not_found') return { ok: true, approvals: [], tableMissing: true };
    if (kind === 'permission_denied') {
      return {
        ok: false,
        kind: 'permission_denied',
        status: 403,
        error: `permission denied reading ${table}: ${errorMessage(e)}`,
        nextAction: nextActionForPermission(e, { catalog, kitFolder: '', resource: 'change_approvals_v1' }),
      };
    }
    return {
      ok: false,
      kind: 'other',
      status: 502,
      error: `couldn't read ${table}: ${errorMessage(e)}`,
      nextAction: 'Check that the SQL warehouse is running and retry in a few seconds.',
    };
  }
}

// Read cap-deploy-<env>'s schedule as the app SP (called only after OBO auth gate succeeds). Fails closed gracefully.
export async function readDeployJobSchedule(spApiCall: ApiCall, target: string): Promise<DriftCheckSchedule> {
  const name = `cap-deploy-${target}`;
  try {
    const listed = (await spApiCall('GET', '/api/2.2/jobs/list', { name })) as Json;
    const namedJobs = (Array.isArray(listed.jobs) ? listed.jobs : []).filter(
      (j) => isObj(j) && isObj(j.settings) && j.settings.name === name
    ) as Json[];
    if (namedJobs.length === 0) {
      return { state: 'no_job', jobId: null, cron: null, timezone: null, error: null };
    }
    const jobs = namedJobs.filter(
      (j) => isObj(j.settings) && isObj(j.settings.tags) && j.settings.tags.cap_kit === 'bootstrap'
    );
    if (jobs.length === 0) {
      return { state: 'not_kit_job', jobId: null, cron: null, timezone: null, error: null };
    }
    if (jobs.length > 1) {
      return {
        state: 'unknown',
        jobId: null,
        cron: null,
        timezone: null,
        error: `expected 1 Job named ${name}, found ${jobs.length}`,
      };
    }
    const jobId = Number(jobs[0].job_id);
    if (!Number.isFinite(jobId)) {
      return { state: 'unknown', jobId: null, cron: null, timezone: null, error: `${name} returned invalid job_id` };
    }
    const got = (await spApiCall('GET', '/api/2.2/jobs/get', { job_id: String(jobId) })) as Json;
    const settings = isObj(got.settings) ? got.settings : null;
    if (!settings) {
      return { state: 'unknown', jobId, cron: null, timezone: null, error: `${name} settings unreadable` };
    }
    const sched = isObj(settings.schedule) ? settings.schedule : null;
    if (!sched) {
      return { state: 'not_set_up', jobId, cron: null, timezone: null, error: null };
    }
    const pauseStatus = text(sched.pause_status).trim().toUpperCase();
    const cron = text(sched.quartz_cron_expression).trim() || null;
    const timezone = text(sched.timezone_id).trim() || null;
    if (pauseStatus === 'PAUSED') {
      return { state: 'paused', jobId, cron, timezone, error: null };
    }
    if (pauseStatus === 'UNPAUSED') {
      return { state: 'unpaused', jobId, cron, timezone, error: null };
    }
    return {
      state: 'unknown',
      jobId,
      cron,
      timezone,
      error: `unexpected schedule.pause_status: ${pauseStatus || 'missing'}`,
    };
  } catch (e) {
    return { state: 'unknown', jobId: null, cron: null, timezone: null, error: errorMessage(e) };
  }
}

export function registerWorkspaceStatus(
  app: Application,
  asUser: AsUser,
  env: KitEnv & { warehouse: string },
  opts: { spApiCall?: ApiCall } = {}
): void {
  const ready = PLAIN_CATALOG_RE.test(env.catalog) && env.kitFolder.startsWith('/') && env.warehouse !== '';
  const spApiCall = opts.spApiCall ?? databricksRequest;

  app.get('/api/cc/workspace-status', async (req: Request, res: Response) => {
    if (!ready) {
      res.status(500).json({
        error: 'the app has no catalog, kit folder or warehouse in its config: redeploy it from the kit',
        nextAction:
          'Redeploy cap-admin from the kit so CAP_CATALOG, CAP_KIT_FOLDER, and DATABRICKS_WAREHOUSE_ID are set.',
      });
      return;
    }
    try {
      const [rec, appr] = await asUser(req, () =>
        Promise.all([
          readInstallRecord(databricksRequest, env.kitFolder, env.catalog),
          readRecentApprovals((stmt, params) => runSqlStatement(env.warehouse, stmt, params), env.catalog, env.target),
        ])
      );
      if (!rec.ok && !appr.ok) {
        const status = rec.kind === 'permission_denied' || appr.kind === 'permission_denied' ? 403 : 502;
        res.status(status).json({
          error: rec.error,
          nextAction: rec.nextAction,
        });
        return;
      }
      const driftCheckSchedule = await readDeployJobSchedule(spApiCall, env.target);
      const mode: WorkspaceStatusResponse['mode'] = !rec.ok ? 'unknown' : rec.record !== null ? 'workspace' : 'ci';
      const body: WorkspaceStatusResponse = {
        mode,
        record: rec.ok ? rec.record : null,
        recordError: rec.ok ? null : rec.error,
        recordNextAction: rec.ok ? null : rec.nextAction,
        approvals: appr.ok ? appr.approvals : [],
        approvalsError: appr.ok ? null : appr.error,
        approvalsNextAction: appr.ok ? null : appr.nextAction,
        driftCheckSchedule,
      };
      res.json(body);
    } catch (e) {
      const kind = classifyDatabricksError(e);
      if (kind === 'permission_denied') {
        res.status(403).json({
          error: errorMessage(e),
          nextAction: nextActionForPermission(e, env),
        });
        return;
      }
      res.status(502).json({
        error: errorMessage(e),
        nextAction: 'Retry in a few seconds; if this persists, verify your workspace login and SQL warehouse.',
      });
    }
  });
}
