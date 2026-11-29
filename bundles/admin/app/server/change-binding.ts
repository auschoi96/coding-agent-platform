// The command center's binding check of a plan run (M7): the run whose card it shows, and whose Approve it inserts, is this
// environment's cap-deploy Job's plan of this change, on the change's release, ended within the hours an approval allows, with one
// envelope of this change and one card of that envelope. It decides nothing else: the plan run ran the release's own checks of the
// envelope and printed them as the card (`approvable`, `problems`), and cap-deploy's apply checks everything again as cap-ci. The
// notebook's plan_envelope reads the same runs the same way; ops/tests/fixtures/plan-run-cases.json holds both to the same answers.

export type BindingKey =
  | 'job'
  | 'state'
  | 'params'
  | 'age'
  | 'tasks'
  | 'truncated'
  | 'start'
  | 'envelopes'
  | 'envelope'
  | 'card';

export const APPROVE_HOURS = 24; // approvals.APPROVAL_HOURS: a plan run is approved only this soon after it ended

export interface ChangeRef {
  id: string;
  base: { release: string; inputs: string };
  tree: { release: string; inputs: string };
}

export interface StageCard {
  counts: Record<string, number>;
  deletes_and_replaces: string[];
  access: string[];
}

export interface Card {
  sha256: string;
  change: string;
  upgrade: boolean;
  approvable: boolean;
  problems: string[];
  stages: Record<string, StageCard>;
  approvers: string[] | null;
  approvers_problem: string | null;
  approve_hours: number;
}

export interface Envelope {
  sha256: string;
  release: string;
  base: [string, string];
  tree: [string, string];
  stages: Record<string, string[]>;
}

export interface Step {
  step: string;
  [field: string]: unknown;
}

export type Bound =
  | { ok: true; envelope: Envelope; card: Card; steps: Step[]; endedMs: number; taskRun: number }
  | { ok: false; key: BindingKey; message: string };

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const SHA = /^[0-9a-f]{64}$/;

// cap-deploy's own steps from its task's log: one JSON object per line, each with a string step (the notebook's deploy_steps).
export function stepsOf(logs: string): Step[] {
  const found: Step[] = [];
  for (const line of logs.split(/\r?\n/)) {
    try {
      const o: unknown = JSON.parse(line);
      if (isObj(o) && typeof o.step === 'string') found.push(o as Step);
    } catch {
      // not a step
    }
  }
  return found;
}

export function runState(run: Json): [string, string | null] {
  const status = isObj(run.status) ? run.status : {};
  const details = isObj(status.termination_details) ? status.termination_details : {};
  return [
    typeof status.state === 'string' ? status.state : 'UNKNOWN',
    typeof details.code === 'string' ? details.code : null,
  ];
}

export function runParams(run: Json): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of Array.isArray(run.job_parameters) ? run.job_parameters : []) {
    if (!isObj(p) || typeof p.name !== 'string') continue;
    const value = p.value ?? p.default;
    if (typeof value === 'string') out[p.name] = value;
  }
  return out;
}

// The run (runs/get), before its output is read: whose, how it ended, what it planned, when, and its one task.
export function runProblem(
  run: unknown,
  jobId: number,
  changeId: string,
  runId: number,
  nowMs: number,
  checkAge = true
): { key: BindingKey; message: string } | { taskRun: number; endedMs: number } {
  const r = isObj(run) ? run : {};
  const [state, how] = runState(r);
  const params = runParams(r);
  if (
    r.job_id !== jobId ||
    state !== 'TERMINATED' ||
    how !== 'SUCCESS' ||
    params.mode !== 'plan' ||
    params.change !== changeId
  ) {
    const key: BindingKey =
      r.job_id !== jobId ? 'job' : state !== 'TERMINATED' || how !== 'SUCCESS' ? 'state' : 'params';
    return {
      key,
      message: `run ${runId} isn't a successful plan run of ${changeId} by this environment's cap-deploy Job: plan it again`,
    };
  }
  const ended = typeof r.end_time === 'number' ? r.end_time : null;
  if (ended === null || (checkAge && nowMs - ended > APPROVE_HOURS * 3600 * 1000)) {
    return { key: 'age', message: `plan run ${runId} ended more than ${APPROVE_HOURS} h ago: plan it again` };
  }
  const tasks = Array.isArray(r.tasks) ? r.tasks : [];
  const task = tasks.length === 1 && isObj(tasks[0]) && typeof tasks[0].run_id === 'number' ? tasks[0].run_id : null;
  if (task === null)
    return { key: 'tasks', message: `plan run ${runId} has ${tasks.length} tasks, not cap-deploy's one` };
  return { taskRun: task, endedMs: ended };
}

// The whole binding: the run, then its output (runs/get-output of its task). Apply doesn't hold the plan run to its age (checkAge
// false): cap-deploy's apply counts the approval's 24 h, not the plan's.
export function bindPlanRun(
  run: unknown,
  output: unknown,
  jobId: number,
  change: ChangeRef,
  runId: number,
  nowMs: number,
  checkAge = true
): Bound {
  const first = runProblem(run, jobId, change.id, runId, nowMs, checkAge);
  if ('key' in first) return { ok: false, ...first };
  const out = isObj(output) ? output : {};
  if (out.logs_truncated) {
    return {
      ok: false,
      key: 'truncated',
      message: `plan run ${runId}'s log is cut short, so its envelope can't be read whole`,
    };
  }
  const steps = stepsOf(typeof out.logs === 'string' ? out.logs : '');
  const starts = steps.filter((s) => s.step === 'start');
  if (starts.length !== 1 || starts[0].release !== change.tree.release || starts[0].mode !== 'plan') {
    return {
      ok: false,
      key: 'start',
      message: `plan run ${runId} didn't plan on release ${change.tree.release.slice(0, 12)}: a change is applied by the release it was planned with`,
    };
  }
  const envelopes = steps.filter((s) => s.step === 'envelope');
  if (envelopes.length !== 1) {
    return { ok: false, key: 'envelopes', message: `plan run ${runId} printed ${envelopes.length} envelopes, not one` };
  }
  const e = envelopes[0];
  const pair = (v: unknown): v is [string, string] =>
    Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === 'string' && SHA.test(x));
  if (
    typeof e.sha256 !== 'string' ||
    !SHA.test(e.sha256) ||
    e.release !== change.tree.release ||
    !pair(e.base) ||
    !pair(e.tree) ||
    e.base[0] !== change.base.release ||
    e.base[1] !== change.base.inputs ||
    e.tree[0] !== change.tree.release ||
    e.tree[1] !== change.tree.inputs ||
    !isObj(e.stages)
  ) {
    return {
      ok: false,
      key: 'envelope',
      message: `plan run ${runId}'s envelope isn't of this change's release, base and tree`,
    };
  }
  const cards = steps.filter((s) => s.step === 'card');
  if (cards.length !== 1) {
    return {
      ok: false,
      key: 'card',
      message:
        cards.length === 0
          ? `plan run ${runId} printed no card: its release's cap-deploy predates the command center's approvals. Approve it in the notebook`
          : `plan run ${runId} printed ${cards.length} cards, not one`,
    };
  }
  const c = cards[0];
  if (c.sha256 !== e.sha256 || c.change !== change.id) {
    return { ok: false, key: 'card', message: `plan run ${runId}'s card isn't of its envelope for ${change.id}` };
  }
  if (c.approvable !== true) {
    const problems = Array.isArray(c.problems) ? c.problems.filter((p): p is string => typeof p === 'string') : [];
    return {
      ok: false,
      key: 'card',
      message: `plan run ${runId}'s envelope can't be approved: ${problems.join('; ') || 'no reason given'}`,
    };
  }
  return {
    ok: true,
    envelope: envelopeOf(e, e.sha256),
    card: cardOf(c, e.sha256, change.id),
    steps,
    endedMs: first.endedMs,
    taskRun: first.taskRun,
  };
}

const texts = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

// The checked steps as their types, field by field: what isn't the type's shape is left out, never cast.
function envelopeOf(e: Step, sha: string): Envelope {
  const pair = (v: unknown): [string, string] => (Array.isArray(v) ? [String(v[0]), String(v[1])] : ['', '']);
  const stages: Record<string, string[]> = {};
  if (isObj(e.stages)) for (const [stage, listed] of Object.entries(e.stages)) stages[stage] = texts(listed);
  return {
    sha256: sha,
    release: typeof e.release === 'string' ? e.release : '',
    base: pair(e.base),
    tree: pair(e.tree),
    stages,
  };
}

function cardOf(c: Step, sha: string, changeId: string): Card {
  const stages: Record<string, StageCard> = {};
  if (isObj(c.stages)) {
    for (const [stage, card] of Object.entries(c.stages)) {
      if (!isObj(card)) continue;
      const counts: Record<string, number> = {};
      if (isObj(card.counts))
        for (const [action, n] of Object.entries(card.counts)) if (typeof n === 'number') counts[action] = n;
      stages[stage] = { counts, deletes_and_replaces: texts(card.deletes_and_replaces), access: texts(card.access) };
    }
  }
  return {
    sha256: sha,
    change: changeId,
    upgrade: c.upgrade === true,
    approvable: true,
    problems: texts(c.problems),
    stages,
    approvers: Array.isArray(c.approvers) ? texts(c.approvers) : null,
    approvers_problem: typeof c.approvers_problem === 'string' ? c.approvers_problem : null,
    approve_hours: typeof c.approve_hours === 'number' ? c.approve_hours : APPROVE_HOURS,
  };
}

// ---- a change set's status, as the list and its page show it (M7, the design's Q4 table) ----

export interface ApprovalRow {
  envelopeSha: string;
  approver: string | null;
  approvedMs: number | null;
}

export interface StatusInput {
  change: ChangeRef;
  user: string | null;
  record: { release: string; inputsDigest: string | null; appliedChange: string | null } | null;
  jobRelease: string | null;
  active: Array<{ run: number; mode: string | null; change: string | null; state: string }>;
  lastPlan: { run: number; state: string; result: string | null } | null; // the latest plan run of this change
  bound: Bound | null; // the latest plan run, bound (bindPlanRun), when it succeeded
  approvals: ApprovalRow[];
  nowMs: number;
}

export interface StatusOut {
  status:
    | 'drafted'
    | 'running'
    | 'planned'
    | 'plan_expired'
    | 'not_approvable'
    | 'approved'
    | 'approval_expired'
    | 'approved_older'
    | 'applied'
    | 'stale'
    | 'upgrade';
  detail: string;
  can: { plan: string | null; approve: string | null; apply: string | null };
}

const short = (sha: string) => sha.slice(0, 12);

export function statusOf(s: StatusInput): StatusOut {
  const { change, record } = s;
  const no = (why: string) => ({ plan: why, approve: why, apply: why });
  if (record && record.appliedChange === change.id) {
    return {
      status: 'applied',
      detail: 'applied: the install record names it',
      can: no(`${change.id} is applied already`),
    };
  }
  if (
    record &&
    (record.release !== change.base.release ||
      (record.inputsDigest !== null && record.inputsDigest !== change.base.inputs))
  ) {
    const why =
      `the install moved since this change was drafted (it's release ${short(record.release)}` +
      (record.inputsDigest ? `, inputs ${short(record.inputsDigest)}` : '') +
      `): ask the kit-admin agent to redraft it on the applied inputs`;
    return { status: 'stale', detail: why, can: no(why) };
  }
  if (s.jobRelease !== change.tree.release) {
    const why =
      `an upgrade to release ${short(change.tree.release)}, and cap-deploy-<env> runs release ${short(s.jobRelease ?? 'none')}: ` +
      'plan it in the notebook (approve, with no word), which resets the Job to that release. Then approve and apply it here';
    return { status: 'upgrade', detail: why, can: no(why) };
  }
  const busy = s.active[0];
  const busyWhy = busy
    ? `cap-deploy is busy (run ${busy.run}, ${busy.mode ?? 'a run'}, ${busy.state}): wait for it to end`
    : null;
  const mine = s.active.find((r) => r.change === change.id);
  if (mine) {
    return { status: 'running', detail: `run ${mine.run} (${mine.mode}) is ${mine.state}`, can: no(busyWhy as string) };
  }
  const plan = s.lastPlan;
  if (!plan)
    return {
      status: 'drafted',
      detail: 'not planned yet',
      can: { plan: busyWhy, approve: 'plan it first', apply: 'plan it first' },
    };
  if (plan.result !== 'SUCCESS' || !s.bound) {
    return {
      status: 'drafted',
      detail: `the last plan run, ${plan.run}, ended ${plan.result ?? plan.state}: open it for why, then plan again`,
      can: { plan: busyWhy, approve: 'plan it first', apply: 'plan it first' },
    };
  }
  const bound = s.bound;
  if (!bound.ok) {
    return {
      status: bound.key === 'age' ? 'plan_expired' : 'not_approvable',
      detail: bound.message,
      can: { plan: busyWhy, approve: bound.message, apply: bound.message },
    };
  }
  const hours = APPROVE_HOURS * 3600 * 1000;
  const mineRows = s.approvals.filter((a) => a.envelopeSha === bound.envelope.sha256 && a.approvedMs !== null);
  const newest = mineRows.sort((a, b) => (b.approvedMs ?? 0) - (a.approvedMs ?? 0))[0];
  if (newest && newest.approvedMs !== null) {
    if (s.nowMs - newest.approvedMs > hours) {
      const why = `the approval expired ${APPROVE_HOURS} h after it was given: plan again and approve that plan`;
      return { status: 'approval_expired', detail: why, can: { plan: busyWhy, approve: why, apply: why } };
    }
    return {
      status: 'approved',
      detail: `approved by ${newest.approver ?? 'an approver'}; apply by ${new Date(newest.approvedMs + hours).toISOString()}`,
      can: { plan: busyWhy, approve: 'approved already', apply: busyWhy },
    };
  }
  if (s.nowMs - bound.endedMs > hours) {
    const why = `plan run ${plan.run} ended more than ${APPROVE_HOURS} h ago: plan it again`;
    return { status: 'plan_expired', detail: why, can: { plan: busyWhy, approve: why, apply: why } };
  }
  const approvers = bound.card.approvers;
  const approveWhy =
    approvers === null
      ? `the plan run couldn't read the approvers (${bound.card.approvers_problem ?? 'no reason given'}): approve it in the notebook`
      : s.user === null || !approvers.includes(s.user)
        ? "you aren't a direct member of the approvers group as the plan run read it: whoever manages the group adds you as a user, then plan again"
        : busyWhy;
  const older = s.approvals.some((a) => a.envelopeSha !== bound.envelope.sha256);
  return {
    status: older ? 'approved_older' : 'planned',
    detail:
      (older ? 'an approval of an older plan exists; this one, the latest, is not approved. ' : '') +
      `planned by run ${plan.run}; approve by ${new Date(bound.endedMs + hours).toISOString()}`,
    can: { plan: busyWhy, approve: approveWhy, apply: 'approve the latest plan first' },
  };
}

// ---- the routes' own checks, before any read (M7): a POST is the command center's, and its button's binding still holds ----

const ID = /^[A-Za-z0-9._-]{1,64}$/; // changes.CHANGE_ID
const RUN = /^[0-9]{1,30}$/;

// A POST carries its action in a header a cross-site form can't set (it would need a CORS preflight, which nothing here answers), and
// JSON, and names a change set by its id. Returns why not, or null.
export function requestProblem(header: string | undefined, wanted: string, json: boolean, id: string): string | null {
  if (header !== wanted || !json) return 'not a command-center request';
  if (!ID.test(id)) return `${id} isn't a change set's id`;
  return null;
}

// What Approve and Apply carry: the plan run (and for Approve, the envelope hash) the page showed, which must still be the change's
// latest plan as the server reads it now. Returns why not, or null.
export function bindingProblem(
  plan: { run: number; envelopeSha: string | null } | null,
  planRun: string,
  sha: string | null
): string | null {
  if (!RUN.test(planRun) || (sha !== null && !SHA.test(sha))) {
    return sha === null
      ? 'apply takes the approved plan run'
      : 'approve takes the plan run and the envelope hash it shows';
  }
  if (!plan || plan.run !== Number(planRun) || (sha !== null && plan.envelopeSha !== sha)) {
    return sha === null
      ? `plan run ${planRun} isn't the approved latest plan: reload`
      : `plan run ${planRun} with envelope ${sha.slice(0, 12)} isn't this change's latest plan any more: reload and read it again`;
  }
  return null;
}
