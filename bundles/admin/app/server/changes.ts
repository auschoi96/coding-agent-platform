// The command center's change-set routes (M7): an admin plans, approves and applies a change set the kit-admin agent drafted, with
// buttons instead of the notebook's widgets and words. What it reads and writes, and as whom:
// - as the signed-in admin (appkit.asUser, the `sql` and `workspace.workspace:read` scopes): the drafted change sets (LIST and
//   read_files over /Volumes/<catalog>/cap_ops/changes), the approvals table and its history, current_user(), the install record,
//   and the approval itself, an INSERT whose Delta history names the admin (spike a);
// - as the app's service principal, which holds CAN_MANAGE_RUN on cap-deploy-<env> and nothing else there (spike c): the Job, its runs
//   and their logs, and run-now of plan and apply. cap-deploy refuses it every other mode (OWNER_ONLY_MODES).
// It decides nothing a run doesn't check again: the plan run printed the release's own verdict on its envelope (the card), and
// cap-deploy's apply reads the approval, its author and its envelope again as cap-ci. change-binding.ts holds the binding the Approve
// button carries: the plan run and envelope hash shown, re-read before the insert.
import type { Application, Request, Response } from 'express';
import {
  bindingProblem,
  bindPlanRun,
  isApproverRefusal,
  isValidChangeId,
  nextActionForReason,
  requestProblem,
  runParams,
  runState,
  statusOf,
  stepsOf,
  type ApprovalRow,
  type Bound,
} from './change-binding';
import {
  PLAIN_CATALOG_RE,
  classifyDatabricksError,
  databricksRequest,
  nextActionForPermission,
  readInstallRecord,
  runSqlStatement,
  type AsUser,
} from './install-record';
import { errorMessage, type KitEnv } from './kit';
import type {
  ApprovalView,
  ChangeDetail,
  ChangeList,
  ChangeRef,
  ChangeSummary,
  PlanView,
  RecordView,
  RunResult,
  RunView,
} from '../shared/change-types';

type Json = Record<string, unknown>;
type Method = 'GET' | 'POST';

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const SHA = /^[0-9a-f]{64}$/;
const RUN_ID = /^[0-9]{1,30}$/;
const TABLE = 'cap_obs.change_approvals_v1';
// The eval run an approval may link (change_approvals_v1.verdict_id): a harbor_gate_results run_id, checked to exist as the approver.
// ops/bootstrap.py's VERDICT_ID and linked_verdict are the notebook's copy of this rule.
const VERDICT_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const GATE_TABLE = 'cap_evals.harbor_gate_results';
type LinkedVerdict = { run_id: string; verdict: string | null; variant: string | null; gated_at: string | null };
const RECENT = 50; // the Job's runs read for each page: plan runs older than this many runs are planned again
const ACTIVE = ['QUEUED', 'PENDING', 'RUNNING', 'BLOCKED', 'TERMINATING', 'WAITING'];

class Refused extends Error {
  constructor(
    message: string,
    readonly status = 409,
    readonly nextAction?: string
  ) {
    super(message);
  }
}

async function call(method: Method, path: string, query?: Record<string, string>, payload?: unknown): Promise<unknown> {
  return databricksRequest(method, path, query, payload);
}

async function sql(warehouse: string, statement: string, params: Record<string, string> = {}): Promise<string[][]> {
  return runSqlStatement(warehouse, statement, params, call);
}

function changeOf(id: string, rawText: string, env: string): ChangeRef & { note: string } {
  const body: unknown = JSON.parse(rawText);
  const pair = (v: unknown) =>
    isObj(v) &&
    typeof v.release === 'string' &&
    SHA.test(v.release) &&
    typeof v.inputs === 'string' &&
    SHA.test(v.inputs);
  if (!isObj(body) || body.id !== id || body.env !== env || !pair(body.base) || !pair(body.tree)) {
    throw new Error(`change.json isn't a change set of ${id} for ${env} with a base and a tree`);
  }
  const base = body.base as { release: string; inputs: string };
  const tree = body.tree as { release: string; inputs: string };
  return { id, base, tree, note: typeof body.note === 'string' ? body.note.slice(0, 500) : '' };
}

function runView(r: Json): RunView {
  const [state, result] = runState(r);
  const params = runParams(r);
  return {
    run: Number(r.run_id),
    mode: params.mode ?? null,
    change: params.change ?? null,
    state,
    result,
    url: typeof r.run_page_url === 'string' ? r.run_page_url : null,
  };
}

type DraftedEntry =
  | { ok: true; change: ChangeRef & { note: string } }
  | { ok: false; id: string; error: string; nextAction: string };

export function registerChanges(app: Application, asUser: AsUser, env: KitEnv & { warehouse: string }): void {
  const name = `cap-deploy-${env.target}`;
  const changesDir = `/Volumes/${env.catalog}/cap_ops/changes`;
  const table = `${env.catalog}.${TABLE}`;
  const ready = PLAIN_CATALOG_RE.test(env.catalog) && env.kitFolder.startsWith('/') && env.warehouse !== '';

  // ---- as the signed-in admin (OBO) ----
  const user = async () => (await sql(env.warehouse, 'SELECT current_user()'))[0]?.[0] ?? null;

  const record = async (): Promise<RecordView | null> => {
    const res = await readInstallRecord(call, env.kitFolder, env.catalog);
    if (!res.ok) throw new Refused(res.error, res.status, res.nextAction);
    return res.record;
  };

  const drafted = async (): Promise<DraftedEntry[]> => {
    let listed: string[][];
    try {
      listed = await sql(env.warehouse, `LIST '${changesDir}/'`);
    } catch (e) {
      const kind = classifyDatabricksError(e);
      if (kind === 'not_found') return [];
      if (kind === 'permission_denied') {
        throw new Refused(
          errorMessage(e),
          403,
          nextActionForPermission(e, { catalog: env.catalog, kitFolder: env.kitFolder, resource: 'cap_ops/changes' })
        );
      }
      throw e;
    }
    const ids = Array.from(
      new Set(listed.map((row) => String(row[1] ?? '').replace(/\/$/, '')).filter((id) => isValidChangeId(id)))
    );
    if (ids.length === 0) return [];
    let files: string[][];
    try {
      files = await sql(
        env.warehouse,
        `SELECT _metadata.file_path, value FROM read_files('${changesDir}/*/change.json', format => 'text', wholeText => true)`
      );
    } catch (e) {
      const kind = classifyDatabricksError(e);
      if (kind === 'not_found') return [];
      if (kind === 'permission_denied') {
        throw new Refused(
          errorMessage(e),
          403,
          nextActionForPermission(e, { catalog: env.catalog, kitFolder: env.kitFolder, resource: 'cap_ops/changes' })
        );
      }
      throw e;
    }
    const idSet = new Set(ids);
    const out: DraftedEntry[] = [];
    for (const [path, rawText] of files) {
      const id = String(path).split('/').slice(-2)[0] ?? '';
      if (!isValidChangeId(id) || !idSet.has(id)) continue;
      try {
        out.push({ ok: true, change: changeOf(id, String(rawText), env.target) });
      } catch (e) {
        out.push({
          ok: false,
          id,
          error: errorMessage(e),
          nextAction: `Inspect ${changesDir}/${id}/change.json and ask the kit-admin agent to redraft a valid change set for ${env.target}.`,
        });
      }
    }
    return out;
  };

  const one = async (id: string) => {
    let rows: string[][];
    try {
      rows = await sql(
        env.warehouse,
        `SELECT value FROM read_files('${changesDir}/${id}/change.json', format => 'text', wholeText => true)`
      );
    } catch (e) {
      const kind = classifyDatabricksError(e);
      if (kind === 'not_found') {
        throw new Refused(
          `no drafted change set ${id} in ${changesDir}`,
          404,
          `Ask the kit-admin agent to draft ${id} into ${changesDir}/${id}/change.json, or return to All change sets.`
        );
      }
      if (kind === 'permission_denied') {
        throw new Refused(
          errorMessage(e),
          403,
          nextActionForPermission(e, { catalog: env.catalog, kitFolder: env.kitFolder, resource: 'cap_ops/changes' })
        );
      }
      throw e;
    }
    const [row] = rows;
    if (!row) {
      throw new Refused(
        `no drafted change set ${id} in ${changesDir}`,
        404,
        `Ask the kit-admin agent to draft ${id} into ${changesDir}/${id}/change.json, or return to All change sets.`
      );
    }
    try {
      return changeOf(id, String(row[0]), env.target);
    } catch (e) {
      throw new Refused(
        errorMessage(e),
        400,
        `Inspect ${changesDir}/${id}/change.json and ask the kit-admin agent to redraft a valid change set for ${env.target}.`
      );
    }
  };

  const approvals = async (id: string | null): Promise<Map<string, ApprovalRow[]>> => {
    let rows: string[][];
    let histRows: string[][];
    try {
      rows = await sql(
        env.warehouse,
        'SELECT change_id, envelope_sha256, _metadata.row_commit_version FROM IDENTIFIER(:tbl) WHERE env = :env' +
          (id ? ' AND change_id = :id' : ''),
        { tbl: table, env: env.target, ...(id ? { id } : {}) }
      );
      histRows = await sql(
        env.warehouse,
        `SELECT version, userName, unix_millis(timestamp) FROM (DESCRIBE HISTORY ${table}) WHERE operation = 'WRITE'`
      );
    } catch (e) {
      if (classifyDatabricksError(e) === 'permission_denied') {
        throw new Refused(
          errorMessage(e),
          403,
          nextActionForPermission(e, {
            catalog: env.catalog,
            kitFolder: env.kitFolder,
            resource: 'change_approvals_v1',
          })
        );
      }
      throw e;
    }
    const history = new Map(histRows.map((h) => [String(h[0]), { approver: h[1] ?? null, at: Number(h[2]) }]));
    const by = new Map<string, ApprovalRow[]>();
    for (const [changeId, sha, version] of rows) {
      const h = history.get(String(version));
      const verNum = Number(version);
      const list = by.get(changeId) ?? [];
      list.push({
        envelopeSha: sha,
        approver: h?.approver ?? null,
        approvedMs: h && !Number.isNaN(h.at) ? h.at : null,
        commitVersion: Number.isFinite(verNum) ? verNum : null,
      });
      by.set(changeId, list);
    }
    return by;
  };

  // ---- as the app's service principal ----
  const job = async (): Promise<{ id: number; release: string | null }> => {
    const listed = (await call('GET', '/api/2.2/jobs/list', { name })) as Json;
    const jobs = (Array.isArray(listed.jobs) ? listed.jobs : []).filter(
      (j) => isObj(j) && isObj(j.settings) && isObj(j.settings.tags) && j.settings.tags.cap_kit === 'bootstrap'
    ) as Json[];
    if (jobs.length !== 1) {
      throw new Refused(
        `${jobs.length} Jobs named ${name} that the command center may run: the notebook's install gives it run rights on its one Job. ` +
          "If it's 1 there and 0 here, the command center can't start runs: run install or approvals-table in the notebook to restore it",
        409,
        `Run install or approvals-table in the bootstrap notebook so exactly one ${name} Job exists and grants CAN_MANAGE_RUN to cap-admin.`
      );
    }
    const got = (await call('GET', '/api/2.2/jobs/get', { job_id: String(jobs[0].job_id) })) as Json;
    const tasks = isObj(got.settings) && Array.isArray(got.settings.tasks) ? got.settings.tasks : [];
    const params = isObj(tasks[0]) && isObj(tasks[0].python_wheel_task) ? tasks[0].python_wheel_task.parameters : [];
    const argv = Array.isArray(params) ? params.map(String) : [];
    const i = argv.indexOf('--release');
    return { id: Number(jobs[0].job_id), release: i >= 0 && i + 1 < argv.length ? argv[i + 1] : null };
  };

  const runs = async (jobId: number): Promise<Json[]> => {
    const listed = (await call('GET', '/api/2.2/jobs/runs/list', {
      job_id: String(jobId),
      limit: '25',
      expand_tasks: 'false',
    })) as Json;
    let all = (Array.isArray(listed.runs) ? listed.runs : []).filter(isObj);
    let token = typeof listed.next_page_token === 'string' ? listed.next_page_token : null;
    while (token && all.length < RECENT) {
      const page = (await call('GET', '/api/2.2/jobs/runs/list', {
        job_id: String(jobId),
        limit: '25',
        page_token: token,
      })) as Json;
      all = all.concat((Array.isArray(page.runs) ? page.runs : []).filter(isObj));
      token = typeof page.next_page_token === 'string' ? page.next_page_token : null;
    }
    return all;
  };

  const bind = async (
    jobId: number,
    change: ChangeRef,
    runId: number,
    checkAge = true
  ): Promise<{ bound: Bound; run: Json }> => {
    const run = (await call('GET', '/api/2.2/jobs/runs/get', { run_id: String(runId) })) as Json;
    const tasks = Array.isArray(run.tasks) ? run.tasks : [];
    const task = tasks.length === 1 && isObj(tasks[0]) ? tasks[0].run_id : null;
    const output =
      typeof task === 'number' ? await call('GET', '/api/2.2/jobs/runs/get-output', { run_id: String(task) }) : {};
    return { bound: bindPlanRun(run, output, jobId, change, runId, Date.now(), checkAge), run };
  };

  // ---- one change set, everything its page shows ----
  const detail = async (req: Request, id: string): Promise<ChangeDetail> => {
    const [me, rec, change, rows] = await asUser(req, () => Promise.all([user(), record(), one(id), approvals(id)]));
    const j = await job();
    const recent = await runs(j.id);
    const active = recent.filter((r) => ACTIVE.includes(runState(r)[0])).map(runView);
    const lastPlan =
      recent.map(runView).find((r) => r.mode === 'plan' && r.change === id && !ACTIVE.includes(r.state)) ?? null;
    // the plan's age is statusOf's (approve: 24 h from its end); apply counts the approval's 24 h, as cap-deploy does
    const planned = lastPlan && lastPlan.result === 'SUCCESS' ? await bind(j.id, change, lastPlan.run, false) : null;
    const approvalRows = rows.get(id) ?? [];
    const out = statusOf({
      change,
      user: me,
      record: rec,
      jobRelease: j.release,
      active,
      lastPlan,
      bound: planned?.bound ?? null,
      approvals: approvalRows,
      nowMs: Date.now(),
    });
    const b = planned?.bound;
    const steps = b && b.ok ? b.steps : [];
    const plan: PlanView | null = lastPlan && {
      run: lastPlan.run,
      url: lastPlan.url,
      state: lastPlan.state,
      result: lastPlan.result,
      endedAt: b && b.ok ? b.endedMs : null,
      approveBy: b && b.ok ? b.endedMs + b.card.approve_hours * 3600 * 1000 : null,
      envelopeSha: b && b.ok ? b.envelope.sha256 : null,
      flags: steps.filter((s) => s.step === 'change').flatMap((s) => (Array.isArray(s.diff) ? s.diff.map(String) : [])),
      stages: b && b.ok ? b.card.stages : null,
      envelopeStages: b && b.ok ? b.envelope.stages : null,
      approvers: b && b.ok ? b.card.approvers : null,
      approversProblem: b && b.ok ? b.card.approvers_problem : null,
      problem: b && !b.ok ? b.message : null,
      ...(b && !b.ok && b.nextAction ? { problemNextAction: b.nextAction } : {}),
    };
    const views: ApprovalView[] = approvalRows.map((a) => ({
      envelopeSha: a.envelopeSha,
      approver: a.approver,
      approvedAt: a.approvedMs !== null ? new Date(a.approvedMs).toISOString() : null,
      expiresAt: a.approvedMs !== null ? new Date(a.approvedMs + 24 * 3600 * 1000).toISOString() : null,
      byYou: a.approver !== null && a.approver === me,
    }));
    const summary: ChangeSummary = {
      ...change,
      upgrade: change.base.release !== change.tree.release,
      status: out.status,
      detail: out.detail,
    };
    return {
      user: me,
      change: summary,
      plan,
      approvals: views,
      record: rec,
      jobRelease: j.release,
      active,
      can: out.can,
    };
  };

  const send = async (res: Response, fn: () => Promise<unknown>) => {
    try {
      if (!ready) {
        throw new Refused(
          'the app has no catalog, kit folder or warehouse in its config: redeploy it from the kit',
          500,
          'Redeploy cap-admin from the kit so CAP_CATALOG, CAP_KIT_FOLDER, and DATABRICKS_WAREHOUSE_ID are configured.'
        );
      }
      res.json(await fn());
    } catch (e) {
      if (e instanceof Refused) {
        res.status(e.status).json({
          error: errorMessage(e),
          nextAction: e.nextAction ?? nextActionForReason(errorMessage(e)),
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
        nextAction:
          'Retry in a few seconds; if this persists, check the SQL warehouse and cap-deploy Job status in Databricks.',
      });
    }
  };

  // A POST carries its action in a header a cross-site form can't set (it would need a CORS preflight, which nothing here answers).
  const action = (req: Request, wanted: string) => {
    const id = String(req.params.id ?? '');
    const why = requestProblem(req.header('x-cc-action'), wanted, req.is('application/json') !== false, id);
    if (why) throw new Refused(why, 400, nextActionForReason(why));
    return id;
  };

  const startable = (d: ChangeDetail, what: 'plan' | 'approve' | 'apply') => {
    const why = d.can[what];
    if (why) throw new Refused(why, isApproverRefusal(why) ? 403 : 409, nextActionForReason(why));
  };

  const runNow = async (jobId: number, params: Record<string, string>) => {
    const r = (await call('POST', '/api/2.2/jobs/run-now', undefined, {
      job_id: jobId,
      job_parameters: params,
    })) as Json;
    return Number(r.run_id);
  };

  app.get('/api/cc/change-sets', (req, res) =>
    send(res, async (): Promise<ChangeList> => {
      const [me, rec, found, rows] = await asUser(req, () =>
        Promise.all([user(), record(), drafted(), approvals(null)])
      );
      let j: { id: number; release: string | null } | null = null;
      let recent: Json[] = [];
      let problem: string | null = null;
      let problemNextAction: string | null = null;
      try {
        j = await job();
        recent = await runs(j.id);
      } catch (e) {
        problem = errorMessage(e);
        problemNextAction =
          e instanceof Refused && e.nextAction
            ? e.nextAction
            : 'Check cap-deploy Job permissions and retry in a few seconds.';
      }
      const active = recent.filter((r) => ACTIVE.includes(runState(r)[0])).map(runView);
      const recentViews = recent.map(runView);
      const changes: ChangeSummary[] = [];
      for (const entry of found) {
        if (!entry.ok) {
          changes.push({
            id: entry.id,
            base: { release: '', inputs: '' },
            tree: { release: '', inputs: '' },
            note: '',
            upgrade: false,
            status: 'unreadable',
            detail: entry.error,
            nextAction: entry.nextAction,
          });
          continue;
        }
        const change = entry.change;
        const lastPlan =
          recentViews.find((r) => r.mode === 'plan' && r.change === change.id && !ACTIVE.includes(r.state)) ?? null;
        let bound: Bound | null = null;
        if (j && lastPlan && lastPlan.result === 'SUCCESS') {
          try {
            bound = (await bind(j.id, change, lastPlan.run, false)).bound;
          } catch (e) {
            bound = {
              ok: false,
              key: 'state',
              message: `couldn't read plan run ${lastPlan.run}: ${errorMessage(e)}`,
              nextAction: 'Open this change set to inspect the plan run or run Plan again.',
            };
          }
        }
        const out = statusOf({
          change,
          user: me,
          record: rec,
          jobRelease: j?.release ?? null,
          active,
          lastPlan,
          bound,
          approvals: rows.get(change.id) ?? [],
          nowMs: Date.now(),
        });
        changes.push({
          ...change,
          upgrade: change.base.release !== change.tree.release,
          status: out.status,
          detail: out.detail,
          ...(bound && !bound.ok && bound.nextAction ? { nextAction: bound.nextAction } : {}),
        });
      }
      return {
        user: me,
        changes,
        problem,
        ...(problemNextAction ? { problemNextAction } : {}),
      };
    })
  );

  app.get('/api/cc/change-sets/:id', (req, res) =>
    send(res, async () => {
      const id = String(req.params.id ?? '');
      if (!isValidChangeId(id)) {
        const why = `${id} isn't a change set's id`;
        throw new Refused(why, 400, nextActionForReason(why));
      }
      return detail(req, id);
    })
  );

  app.post('/api/cc/change-sets/:id/plan', (req, res) =>
    send(res, async () => {
      const id = action(req, 'plan');
      const d = await detail(req, id);
      if (!d.user) {
        const why = "your user identity couldn't be read: sign in again";
        throw new Refused(why, 403, nextActionForReason(why));
      }
      startable(d, 'plan');
      const j = await job();
      return {
        run: await runNow(j.id, { mode: 'plan', dry_run: 'false', discard_history: 'false', change: id, plan_run: '' }),
      };
    })
  );

  // The Approve button's binding: the plan run and envelope hash it showed. Everything is read again before the insert.
  app.post('/api/cc/change-sets/:id/approve', (req, res) =>
    send(res, async () => {
      const id = action(req, 'approve');
      const body: Json = isObj(req.body) ? req.body : {};
      const planRun = text(body.plan_run);
      const sha = text(body.sha256);
      const verdictId = text(body.verdict_id).trim();
      const malformed = bindingProblem({ run: Number(planRun), envelopeSha: sha }, planRun, sha);
      if (malformed) throw new Refused(malformed, 400, nextActionForReason(malformed));
      if (verdictId && !VERDICT_ID.test(verdictId)) {
        throw new Refused(
          "the eval run isn't an eval run's id (letters, digits, '_', '.', ':' or '-', at most 128)",
          400,
          'Type the run_id of the gate run you relied on, as the Evals page shows it, or leave the field empty.'
        );
      }
      const d = await detail(req, id);
      startable(d, 'approve');
      const moved = bindingProblem(d.plan, planRun, sha);
      if (moved) throw new Refused(moved, 409, nextActionForReason(moved));
      const change = d.change;
      const prevCount = d.approvals.filter((a) => a.envelopeSha === sha).length;
      let linked: LinkedVerdict | null = null;
      await asUser(req, async () => {
        if (verdictId) {
          // The latest gate row of that run (a repaired gate task appends a newer one), shown and never judged. Refused only when it
          // can't be read or doesn't exist, by the error's kind: its text can quote the statement.
          const gates = `${env.catalog}.${GATE_TABLE}`;
          let found: (string | null)[][];
          try {
            found = await sql(
              env.warehouse,
              'SELECT verdict, variant, CAST(gated_at AS STRING) FROM IDENTIFIER(:gates) WHERE run_id = :run ' +
                'QUALIFY row_number() OVER (PARTITION BY run_id ORDER BY gated_at DESC) = 1',
              { gates, run: verdictId }
            );
          } catch (e) {
            const kind = classifyDatabricksError(e);
            throw new Refused(
              `${gates} can't be read as you (${kind}), so the eval run ${verdictId} can't be checked`,
              kind === 'permission_denied' ? 403 : 502,
              'Leave the eval run empty to approve without it, or ask whoever manages the approvers group why its SELECT there is missing.'
            );
          }
          const row = found[0];
          if (!row) {
            throw new Refused(
              `no gate run in ${gates} has run_id ${verdictId}`,
              400,
              'Type a run_id the Evals page or the after-change card names, or leave the field empty.'
            );
          }
          const cell = (v: string | null | undefined): string | null => (typeof v === 'string' ? v : null);
          linked = { run_id: verdictId, verdict: cell(row[0]), variant: cell(row[1]), gated_at: cell(row[2]) };
        }
        const params = {
          tbl: table,
          change_id: id,
          env: env.target,
          base_release: change.base.release,
          base_inputs: change.base.inputs,
          tree_release: change.tree.release,
          tree_inputs: change.tree.inputs,
          sha,
          verdict_id: verdictId,
          note: `plan run ${planRun}, approved in the command center`,
        };
        try {
          await sql(
            env.warehouse,
            'INSERT INTO IDENTIFIER(:tbl) (change_id, env, base_release, base_inputs, tree_release, tree_inputs, envelope_sha256, ' +
              'verdict_id, note) VALUES (:change_id, :env, :base_release, :base_inputs, :tree_release, :tree_inputs, :sha, ' +
              "NULLIF(:verdict_id, ''), :note)",
            params
          );
        } catch (e) {
          if (classifyDatabricksError(e) === 'permission_denied') {
            throw new Refused(
              errorMessage(e),
              403,
              nextActionForPermission(e, {
                catalog: env.catalog,
                kitFolder: env.kitFolder,
                resource: 'change_approvals_v1',
              })
            );
          }
          throw e;
        }
        const [back] = await sql(
          env.warehouse,
          'SELECT count(*) FROM IDENTIFIER(:tbl) WHERE change_id = :change_id AND env = :env AND envelope_sha256 = :sha',
          { tbl: table, change_id: id, env: env.target, sha }
        );
        if (!back || Number(back[0]) < prevCount + 1) {
          throw new Refused(
            `the approval of ${id} doesn't read back from ${table}`,
            502,
            `Reload the page to verify whether your approval row was committed to ${table}, then retry Approve if needed.`
          );
        }
      });
      return { approved: id, plan_run: Number(planRun), sha256: sha, verdict: linked };
    })
  );

  app.post('/api/cc/change-sets/:id/apply', (req, res) =>
    send(res, async () => {
      const id = action(req, 'apply');
      const body: Json = isObj(req.body) ? req.body : {};
      const planRun = text(body.plan_run);
      const malformed = bindingProblem({ run: Number(planRun), envelopeSha: null }, planRun, null);
      if (malformed) throw new Refused(malformed, 400, nextActionForReason(malformed));
      const d = await detail(req, id);
      if (!d.user) {
        const why = "your user identity couldn't be read: sign in again";
        throw new Refused(why, 403, nextActionForReason(why));
      }
      if (d.plan && d.plan.approvers === null) {
        const why = `the plan run couldn't read the approvers (${d.plan.approversProblem ?? 'no reason given'}): apply it in the notebook`;
        throw new Refused(why, 403, nextActionForReason(why));
      }
      if (d.plan?.approvers && !d.plan.approvers.includes(d.user)) {
        const why =
          "you aren't a direct member of the approvers group as the plan run read it: only an approver may apply this change";
        throw new Refused(why, 403, nextActionForReason(why));
      }
      startable(d, 'apply');
      const moved = bindingProblem(d.plan, planRun, null);
      if (moved) throw new Refused(moved, 409, nextActionForReason(moved));
      const j = await job();
      return {
        run: await runNow(j.id, {
          mode: 'apply',
          dry_run: 'false',
          discard_history: 'false',
          change: id,
          plan_run: planRun,
        }),
      };
    })
  );

  // Strictly OBO-gated: verifies the signed-in user can read this change set via asUser before the app's SP
  // fetches cap-deploy's Jobs run state and logs (user tokens cannot hold the Jobs scope in Databricks Apps).
  app.get('/api/cc/change-sets/:id/runs/:run', (req, res) =>
    send(res, async (): Promise<RunResult> => {
      const id = String(req.params.id ?? '');
      const runId = String(req.params.run ?? '');
      if (!isValidChangeId(id) || !RUN_ID.test(runId)) {
        throw new Refused(
          'not a change set and run',
          400,
          'Check the change set ID and numeric run ID, then reload the page.'
        );
      }
      const me = await asUser(req, async () => {
        const [u] = await Promise.all([user(), one(id)]);
        return u;
      });
      if (!me) {
        const why = "your user identity couldn't be read: sign in again";
        throw new Refused(why, 403, nextActionForReason(why));
      }
      const j = await job();
      const run = (await call('GET', '/api/2.2/jobs/runs/get', { run_id: runId })) as Json;
      if (run.job_id !== j.id || runParams(run).change !== id) {
        throw new Refused(
          `run ${runId} isn't ${name}'s run of ${id}`,
          404,
          'Reload the change set page to view the latest run for this change set.'
        );
      }
      const view = runView(run);
      const tasks = Array.isArray(run.tasks) ? run.tasks : [];
      const task = isObj(tasks[0]) ? tasks[0].run_id : null;
      const done = !ACTIVE.includes(view.state) && typeof task === 'number';
      const output = done
        ? ((await call('GET', '/api/2.2/jobs/runs/get-output', { run_id: String(task) })) as Json)
        : {};
      return { ...view, steps: stepsOf(typeof output.logs === 'string' ? output.logs : '') };
    })
  );
}
