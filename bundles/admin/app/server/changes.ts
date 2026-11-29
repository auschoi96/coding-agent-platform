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
import { getExecutionContext } from '@databricks/appkit';
import type { Application, Request, Response } from 'express';
import {
  bindingProblem,
  bindPlanRun,
  requestProblem,
  runParams,
  runState,
  statusOf,
  stepsOf,
  type ApprovalRow,
  type Bound,
} from './change-binding';
import { decodeExport, errorMessage, type KitEnv } from './kit';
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
type AsUser = <T>(req: Request, fn: () => Promise<T>) => Promise<T>;
type Method = 'GET' | 'POST';

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const CHANGE_ID = /^[A-Za-z0-9._-]{1,64}$/; // changes.CHANGE_ID
const PLAIN = /^[A-Za-z0-9_]+$/; // kit.yaml's catalog rule (#238)
const SHA = /^[0-9a-f]{64}$/;
const RUN_ID = /^[0-9]{1,30}$/;
const TABLE = 'cap_obs.change_approvals_v1';
const RECENT = 50; // the Job's runs read for each page: plan runs older than this many runs are planned again
const ACTIVE = ['QUEUED', 'PENDING', 'RUNNING', 'BLOCKED', 'TERMINATING', 'WAITING'];

class Refused extends Error {
  constructor(
    message: string,
    readonly status = 409
  ) {
    super(message);
  }
}

async function call(method: Method, path: string, query?: Record<string, string>, payload?: unknown): Promise<unknown> {
  return getExecutionContext().client.apiClient.request({
    path,
    method,
    headers: new Headers({ 'Content-Type': 'application/json' }),
    raw: false,
    query,
    payload,
  });
}

// One statement on the app's warehouse, as whoever the execution context is (inside asUser: the signed-in admin); its rows.
async function sql(warehouse: string, statement: string, params: Record<string, string> = {}): Promise<string[][]> {
  const parameters = Object.entries(params).map(([name, value]) => ({ name, value, type: 'STRING' }));
  let r = (await call('POST', '/api/2.0/sql/statements', undefined, {
    warehouse_id: warehouse,
    statement,
    parameters,
    wait_timeout: '30s',
  })) as Json;
  for (let i = 0; i < 20; i++) {
    const status = isObj(r.status) ? r.status : {};
    const state = text(status.state);
    if (state === 'SUCCEEDED') {
      const result = isObj(r.result) ? r.result : {};
      return (Array.isArray(result.data_array) ? result.data_array : []) as string[][];
    }
    if (state !== 'PENDING' && state !== 'RUNNING') {
      const error = isObj(status.error) ? status.error : {};
      throw new Error(
        `a statement ${state.toLowerCase() || 'failed'}: ${text(error.error_code)} ${text(error.message).split('\n')[0]}`.slice(
          0,
          300
        )
      );
    }
    await new Promise((ok) => setTimeout(ok, 2000));
    r = (await call('GET', `/api/2.0/sql/statements/${text(r.statement_id)}`)) as Json;
  }
  throw new Error('a statement took over a minute: try again');
}

function changeOf(id: string, text: string, env: string): ChangeRef & { note: string } {
  const body: unknown = JSON.parse(text);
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

function recordOf(response: unknown): RecordView {
  const r = decodeExport(response);
  if (!isObj(r) || typeof r.release !== 'string' || typeof r.status !== 'string')
    throw new Error("the install record isn't cap-deploy's");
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

export function registerChanges(app: Application, asUser: AsUser, env: KitEnv & { warehouse: string }): void {
  const name = `cap-deploy-${env.target}`;
  const changesDir = `/Volumes/${env.catalog}/cap_ops/changes`;
  const table = `${env.catalog}.${TABLE}`;
  const recordPath = `${env.kitFolder.replace(/\/+$/, '')}/.cap-deploy/install.json`;
  const ready = PLAIN.test(env.catalog) && env.kitFolder.startsWith('/') && env.warehouse !== '';

  // ---- as the signed-in admin ----
  const user = async () => (await sql(env.warehouse, 'SELECT current_user()'))[0]?.[0] ?? null;
  const record = async (): Promise<RecordView | null> => {
    try {
      return recordOf(await call('GET', '/api/2.0/workspace/export', { path: recordPath, format: 'SOURCE' }));
    } catch (e) {
      if (/does not exist|RESOURCE_DOES_NOT_EXIST|not found/i.test(errorMessage(e))) return null;
      throw e;
    }
  };
  const drafted = async (): Promise<Array<ChangeRef & { note: string }>> => {
    const listed = await sql(env.warehouse, `LIST '${changesDir}/'`);
    const ids = listed.map((row) => String(row[1] ?? '').replace(/\/$/, '')).filter((id) => CHANGE_ID.test(id));
    if (ids.length === 0) return [];
    const files = await sql(
      env.warehouse,
      `SELECT _metadata.file_path, value FROM read_files('${changesDir}/*/change.json', format => 'text', wholeText => true)`
    );
    const out: Array<ChangeRef & { note: string }> = [];
    for (const [path, text] of files) {
      const id = String(path).split('/').slice(-2)[0];
      if (!ids.includes(id)) continue;
      try {
        out.push(changeOf(id, String(text), env.target));
      } catch {
        // listed as unreadable below
      }
    }
    return out;
  };
  const one = async (id: string) => {
    const [row] = await sql(
      env.warehouse,
      `SELECT value FROM read_files('${changesDir}/${id}/change.json', format => 'text', wholeText => true)`
    );
    if (!row) throw new Refused(`no drafted change set ${id} in ${changesDir}`, 404);
    return changeOf(id, String(row[0]), env.target);
  };
  const approvals = async (id: string | null): Promise<Map<string, ApprovalRow[]>> => {
    const rows = await sql(
      env.warehouse,
      'SELECT change_id, envelope_sha256, _metadata.row_commit_version FROM IDENTIFIER(:tbl) WHERE env = :env' +
        (id ? ' AND change_id = :id' : ''),
      { tbl: table, env: env.target, ...(id ? { id } : {}) }
    );
    const history = new Map(
      (
        await sql(
          env.warehouse,
          `SELECT version, userName, unix_millis(timestamp) FROM (DESCRIBE HISTORY ${table}) WHERE operation = 'WRITE'`
        )
      ).map((h) => [String(h[0]), { approver: h[1] ?? null, at: Number(h[2]) }])
    );
    const by = new Map<string, ApprovalRow[]>();
    for (const [changeId, sha, version] of rows) {
      const h = history.get(String(version));
      const list = by.get(changeId) ?? [];
      list.push({
        envelopeSha: sha,
        approver: h?.approver ?? null,
        approvedMs: h && !Number.isNaN(h.at) ? h.at : null,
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
          "If it's 1 there and 0 here, the command center can't start runs: run install or approvals-table in the notebook to restore it"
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
      approvers: b && b.ok ? b.card.approvers : null,
      approversProblem: b && b.ok ? b.card.approvers_problem : null,
      problem: b && !b.ok ? b.message : null,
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
      if (!ready)
        throw new Refused(
          'the app has no catalog, kit folder or warehouse in its config: redeploy it from the kit',
          500
        );
      res.json(await fn());
    } catch (e) {
      res.status(e instanceof Refused ? e.status : 502).json({ error: errorMessage(e) });
    }
  };
  // A POST carries its action in a header a cross-site form can't set (it would need a CORS preflight, which nothing here answers).
  const action = (req: Request, wanted: string) => {
    const id = String(req.params.id ?? '');
    const why = requestProblem(req.header('x-cc-action'), wanted, req.is('application/json') !== false, id);
    if (why) throw new Refused(why, 400);
    return id;
  };
  const startable = (d: ChangeDetail, what: 'plan' | 'approve' | 'apply') => {
    const why = d.can[what];
    if (why) throw new Refused(why);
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
      try {
        j = await job();
        recent = await runs(j.id);
      } catch (e) {
        problem = errorMessage(e);
      }
      const active = recent.filter((r) => ACTIVE.includes(runState(r)[0])).map(runView);
      const changes: ChangeSummary[] = [];
      for (const change of found) {
        const lastPlan =
          recent.map(runView).find((r) => r.mode === 'plan' && r.change === change.id && !ACTIVE.includes(r.state)) ??
          null;
        const planned =
          j && lastPlan && lastPlan.result === 'SUCCESS' ? await bind(j.id, change, lastPlan.run, false) : null;
        const out = statusOf({
          change,
          user: me,
          record: rec,
          jobRelease: j?.release ?? null,
          active,
          lastPlan,
          bound: planned?.bound ?? null,
          approvals: rows.get(change.id) ?? [],
          nowMs: Date.now(),
        });
        changes.push({
          ...change,
          upgrade: change.base.release !== change.tree.release,
          status: out.status,
          detail: out.detail,
        });
      }
      return { user: me, changes, problem };
    })
  );

  app.get('/api/cc/change-sets/:id', (req, res) =>
    send(res, async () => {
      const id = String(req.params.id ?? '');
      if (!CHANGE_ID.test(id)) throw new Refused(`${id} isn't a change set's id`, 400);
      return detail(req, id);
    })
  );

  app.post('/api/cc/change-sets/:id/plan', (req, res) =>
    send(res, async () => {
      const id = action(req, 'plan');
      const d = await detail(req, id);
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
      const malformed = bindingProblem({ run: Number(planRun), envelopeSha: sha }, planRun, sha);
      if (malformed) throw new Refused(malformed, 400);
      const d = await detail(req, id);
      startable(d, 'approve');
      const moved = bindingProblem(d.plan, planRun, sha);
      if (moved) throw new Refused(moved);
      const change = d.change;
      await asUser(req, async () => {
        const params = {
          tbl: table,
          change_id: id,
          env: env.target,
          base_release: change.base.release,
          base_inputs: change.base.inputs,
          tree_release: change.tree.release,
          tree_inputs: change.tree.inputs,
          sha,
          note: `plan run ${planRun}, approved in the command center`,
        };
        await sql(
          env.warehouse,
          'INSERT INTO IDENTIFIER(:tbl) (change_id, env, base_release, base_inputs, tree_release, tree_inputs, envelope_sha256, note) ' +
            'VALUES (:change_id, :env, :base_release, :base_inputs, :tree_release, :tree_inputs, :sha, :note)',
          params
        );
        const [back] = await sql(
          env.warehouse,
          'SELECT count(*) FROM IDENTIFIER(:tbl) WHERE change_id = :change_id AND env = :env AND envelope_sha256 = :sha',
          { tbl: table, change_id: id, env: env.target, sha }
        );
        if (!back || Number(back[0]) < 1)
          throw new Refused(`the approval of ${id} doesn't read back from ${table}`, 502);
      });
      return { approved: id, plan_run: Number(planRun), sha256: sha };
    })
  );

  app.post('/api/cc/change-sets/:id/apply', (req, res) =>
    send(res, async () => {
      const id = action(req, 'apply');
      const body: Json = isObj(req.body) ? req.body : {};
      const planRun = text(body.plan_run);
      const malformed = bindingProblem({ run: Number(planRun), envelopeSha: null }, planRun, null);
      if (malformed) throw new Refused(malformed, 400);
      const d = await detail(req, id);
      startable(d, 'apply');
      const moved = bindingProblem(d.plan, planRun, null);
      if (moved) throw new Refused(moved);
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

  app.get('/api/cc/change-sets/:id/runs/:run', (req, res) =>
    send(res, async (): Promise<RunResult> => {
      const id = String(req.params.id ?? '');
      const runId = String(req.params.run ?? '');
      if (!CHANGE_ID.test(id) || !RUN_ID.test(runId)) throw new Refused('not a change set and run', 400);
      const j = await job();
      const run = (await call('GET', '/api/2.2/jobs/runs/get', { run_id: runId })) as Json;
      if (run.job_id !== j.id || runParams(run).change !== id)
        throw new Refused(`run ${runId} isn't ${name}'s run of ${id}`, 404);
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
