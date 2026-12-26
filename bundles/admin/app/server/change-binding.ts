// The command center's binding check of a plan run (M7): the run whose card it shows, and whose Approve it inserts, is this
// environment's cap-deploy Job's plan of this change, on the change's release, ended within the hours an approval allows, with one
// envelope of this change and one card of that envelope. It decides nothing else: the plan run ran the release's own checks of the
// envelope and printed them as the card (`approvable`, `problems`), and cap-deploy's apply checks everything again as cap-ci. The
// notebook's plan_envelope reads the same runs the same way; tests/ops/fixtures/plan-run-cases.json holds both to the same answers.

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
export const FUTURE_MS = 300 * 1000; // approvals.FUTURE_SECONDS: clock skew tolerance for Delta commit timestamps

// Mirror of ops/cap_kit_ops/approvals.py MAINTENANCE & STATS_PROPERTY for parity against fixtures/approvals-history.json.
const HISTORY_MAINTENANCE: Record<string, ReadonlySet<string>> = {
  OPTIMIZE: new Set(['auto', 'batchId', 'clusterBy', 'predicate', 'zOrderBy']),
  'COMPUTE STATS': new Set(['buildFromFooter', 'incremental', 'predicate']),
  'VACUUM START': new Set(['defaultRetentionMillis', 'retentionCheckEnabled']),
  'VACUUM END': new Set(['status']),
};
const STATS_PROPERTY = 'delta.workloadBasedColumns.deltaFileStatistics';
const DIGITS = /^[0-9]+$/;
const HAS_TIMEZONE = /(?:Z|[+-]\d{2}:?\d{2})$/i;

export interface HistoryCommit {
  version?: unknown;
  operation?: unknown;
  operationParameters?: unknown;
  userId?: unknown;
  userName?: unknown;
  timestamp?: unknown;
}

function parseCommitParams(raw: unknown): Record<string, unknown> | null {
  if (isObj(raw)) return raw;
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObj(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function sameKeySet(obj: Record<string, unknown>, wanted: ReadonlySet<string>): boolean {
  const keys = Object.keys(obj);
  return keys.length === wanted.size && keys.every((k) => wanted.has(k));
}

// Exact mirror of ops/cap_kit_ops/approvals.py:allowed(entry) for WRITE commits.
export function isAppendWriteCommit(entry: HistoryCommit): boolean {
  if (entry.operation !== 'WRITE') return false;
  const params = parseCommitParams(entry.operationParameters);
  return params !== null && params.mode === 'Append';
}

// Exact mirror of ops/cap_kit_ops/approvals.py:allowed(entry) for post-creation history commits.
export function isAllowedHistoryCommit(entry: HistoryCommit): boolean {
  const op = typeof entry.operation === 'string' ? entry.operation : '';
  const params = parseCommitParams(entry.operationParameters);
  if (params === null) return false;
  if (op === 'WRITE') return params.mode === 'Append';
  const expectedKeys = HISTORY_MAINTENANCE[op];
  if (expectedKeys) return sameKeySet(params, expectedKeys);
  if (op === 'SET TBLPROPERTIES' && Object.keys(params).length === 1 && typeof params.properties === 'string') {
    try {
      const changed: unknown = JSON.parse(params.properties);
      return isObj(changed) && Object.keys(changed).length === 1 && STATS_PROPERTY in changed;
    } catch {
      return false;
    }
  }
  return false;
}

// Parse a Delta commit timestamp with mandatory timezone (never assuming UTC on a zoneless timestamp; approvals.py:instant).
export function parseCommitInstantMs(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().replace(' ', 'T');
  if (!HAS_TIMEZONE.test(normalized)) return null;
  const ms = Date.parse(normalized);
  return Number.isNaN(ms) ? null : ms;
}

// Pair change_approvals_v1 rows with DESCRIBE HISTORY entries using approvals.py's commit-version and Append-WRITE rules.
export function approvalRowsFromHistory(
  rows: Array<{ envelopeSha: string; rowCommitVersion: unknown }>,
  history: HistoryCommit[]
): ApprovalRow[] {
  const byVersion = new Map<number, HistoryCommit>();
  for (const entry of history) {
    const vText =
      typeof entry.version === 'number'
        ? String(entry.version)
        : typeof entry.version === 'string'
          ? entry.version
          : '';
    if (DIGITS.test(vText)) byVersion.set(Number(vText), entry);
  }
  return rows.map((row) => {
    const vText =
      typeof row.rowCommitVersion === 'number'
        ? String(row.rowCommitVersion)
        : typeof row.rowCommitVersion === 'string'
          ? row.rowCommitVersion
          : '';
    const commitVersion = DIGITS.test(vText) ? Number(vText) : null;
    const entry = commitVersion !== null ? byVersion.get(commitVersion) : undefined;
    if (!entry || !isAppendWriteCommit(entry)) {
      return { envelopeSha: row.envelopeSha, approver: null, approvedMs: null, commitVersion };
    }
    const approver = typeof entry.userName === 'string' && entry.userName ? entry.userName : null;
    const approvedMs = parseCommitInstantMs(entry.timestamp);
    return { envelopeSha: row.envelopeSha, approver, approvedMs, commitVersion };
  });
}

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
  remote_drift?: string[];
}

export interface Envelope {
  sha256: string;
  readerScopeSha?: string;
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
  | { ok: false; key: BindingKey; message: string; nextAction?: string };

export function nextActionForBinding(key: BindingKey): string {
  switch (key) {
    case 'age':
      return `Run Plan again because the previous plan is older than ${APPROVE_HOURS}h.`;
    case 'job':
    case 'state':
    case 'params':
    case 'tasks':
      return 'Run Plan again on this change set to generate a valid plan run.';
    case 'truncated':
      return 'Reduce the size of the change set or approve it in the bootstrap notebook where full logs can be inspected.';
    case 'start':
      return 'Update cap-deploy-<env> to the target release in the bootstrap notebook, then run Plan again.';
    case 'envelopes':
    case 'envelope':
    case 'card':
      return 'Open the plan run logs to resolve the blocking problem, redraft if needed, and run Plan again.';
  }
}

export function isApproverRefusal(reason: string): boolean {
  return /aren't a direct member of the approvers group|user identity couldn't be read/i.test(reason);
}

export function nextActionForReason(reason: string): string {
  if (/user identity couldn't be read/i.test(reason)) {
    return 'Sign out and sign back into Databricks, then reload the page.';
  }
  if (/aren't a direct member of the approvers group/i.test(reason)) {
    return 'Check the cap-approvers group membership: ask a group manager to add your user directly, then run Plan again (or have an existing approver run Plan).';
  }
  if (/couldn't read the approvers/i.test(reason)) {
    return "Open the bootstrap notebook to approve or apply this change, and verify cap-ci's account SCIM read access.";
  }
  if (/approval expired/i.test(reason)) {
    return `Run Plan again and approve the new plan because the previous approval is older than ${APPROVE_HOURS}h.`;
  }
  if (/ended more than|older than 24/i.test(reason)) {
    return `Run Plan again because the previous plan is older than ${APPROVE_HOURS}h.`;
  }
  if (/cap-deploy is busy/i.test(reason)) {
    return 'Wait for the active cap-deploy run to finish, then retry.';
  }
  if (/admin_code_at is null|finish deploying|finish recovery|complete recovery/i.test(reason)) {
    return 'Click Apply with the same plan run to finish deploying the command center code (or run apply from the bootstrap notebook if no recent plan run is available).';
  }
  if (/is applied already/i.test(reason)) {
    return 'No further action is needed; ask the kit-admin agent to draft a new change set if you need another change.';
  }
  if (/install moved|redraft/i.test(reason)) {
    return 'Ask the kit-admin agent to redraft this change set on top of the latest applied inputs.';
  }
  if (/plan it in the notebook/i.test(reason)) {
    return 'Run approve (without a confirm word) in the bootstrap notebook to point cap-deploy-<env> at the new release, then approve and apply here.';
  }
  if (/approve the latest plan first/i.test(reason)) {
    return 'Review the plan card and click Approve plan before applying.';
  }
  if (/plan it first/i.test(reason)) {
    return 'Click Plan to generate a fresh plan for this change set.';
  }
  if (/not a command-center request/i.test(reason)) {
    return 'Retry the action directly from the Command Center UI.';
  }
  if (/isn't a change set's id/i.test(reason)) {
    return "Use a valid change set ID (starts with a letter or digit, up to 64 characters of letters, digits, '.', '_' or '-', and no '..').";
  }
  if (/isn't this change's latest plan|isn't the approved latest plan/i.test(reason)) {
    return 'Reload the page to review the latest plan run and envelope hash, then retry.';
  }
  if (/approve takes|apply takes/i.test(reason)) {
    return 'Reload the page so the button carries the latest plan run and envelope hash, then retry.';
  }
  return 'Reload the page and check the change set status and plan run logs for details.';
}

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
  if ('key' in first) return { ok: false, ...first, nextAction: nextActionForBinding(first.key) };
  const out = isObj(output) ? output : {};
  if (out.logs_truncated) {
    return {
      ok: false,
      key: 'truncated',
      message: `plan run ${runId}'s log is cut short, so its envelope can't be read whole`,
      nextAction: nextActionForBinding('truncated'),
    };
  }
  const steps = stepsOf(typeof out.logs === 'string' ? out.logs : '');
  const starts = steps.filter((s) => s.step === 'start');
  if (starts.length !== 1 || starts[0].release !== change.tree.release || starts[0].mode !== 'plan') {
    return {
      ok: false,
      key: 'start',
      message: `plan run ${runId} didn't plan on release ${change.tree.release.slice(0, 12)}: a change is applied by the release it was planned with`,
      nextAction: nextActionForBinding('start'),
    };
  }
  const envelopes = steps.filter((s) => s.step === 'envelope');
  if (envelopes.length !== 1) {
    return {
      ok: false,
      key: 'envelopes',
      message: `plan run ${runId} printed ${envelopes.length} envelopes, not one`,
      nextAction: nextActionForBinding('envelopes'),
    };
  }
  const e = envelopes[0];
  const pair = (v: unknown): v is [string, string] =>
    Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === 'string' && SHA.test(x));
  if (
    typeof e.sha256 !== 'string' ||
    !SHA.test(e.sha256) ||
    ('reader_scope_sha256' in e && (typeof e.reader_scope_sha256 !== 'string' || !SHA.test(e.reader_scope_sha256))) ||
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
      nextAction: nextActionForBinding('envelope'),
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
      nextAction:
        cards.length === 0
          ? 'Approve this change in the bootstrap notebook, or upgrade cap-deploy to a release that emits approval cards.'
          : nextActionForBinding('card'),
    };
  }
  const c = cards[0];
  if (c.sha256 !== e.sha256 || c.change !== change.id) {
    return {
      ok: false,
      key: 'card',
      message: `plan run ${runId}'s card isn't of its envelope for ${change.id}`,
      nextAction: nextActionForBinding('card'),
    };
  }
  if (c.approvable !== true) {
    const problems = Array.isArray(c.problems) ? c.problems.filter((p): p is string => typeof p === 'string') : [];
    return {
      ok: false,
      key: 'card',
      message: `plan run ${runId}'s envelope can't be approved: ${problems.join('; ') || 'no reason given'}`,
      nextAction: nextActionForBinding('card'),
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
    ...(typeof e.reader_scope_sha256 === 'string' && { readerScopeSha: e.reader_scope_sha256 }),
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
    ...(Array.isArray(c.remote_drift) && texts(c.remote_drift).length > 0
      ? { remote_drift: texts(c.remote_drift) }
      : {}),
  };
}

// ---- a change set's status, as the list and its page show it (M7, the design's Q4 table) ----

export interface ApprovalRow {
  envelopeSha: string;
  approver: string | null;
  approvedMs: number | null;
  commitVersion?: number | null;
  verdictId?: string | null;
}

const APPLY_MUTATING_STEP_RE =
  /^(?:(?:core|admin|telemetry|evals)_(?:deploy|destroy|unbind|root)|terraform_(?:apply|destroy_apply|import|forget|state_rm|retry)|admin_code|state_project)$/;

/**
 * Fail-closed check over `cap-deploy` structured JSON step lines for an apply run.
 * Returns `refusedBeforeAnyStage: true` ONLY when the run emitted a structured `refused` step
 * with a reason AND zero mutating stage steps (`*_deploy`, `terraform_apply`, `install_record` written, etc.).
 * Empty logs, crashes/timeouts without a `refused` step, or any mutating step return `false`.
 */
export function isApplyRefusedBeforeAnyStage(steps: ReadonlyArray<Step>): {
  refusedBeforeAnyStage: boolean;
  reason: string | null;
} {
  if (steps.length === 0) return { refusedBeforeAnyStage: false, reason: null };
  let refusalReason: string | null = null;
  for (const s of steps) {
    const stepName = typeof s.step === 'string' ? s.step : '';
    if (APPLY_MUTATING_STEP_RE.test(stepName)) {
      return { refusedBeforeAnyStage: false, reason: null };
    }
    if (stepName === 'install_record' && s.written === true) {
      return { refusedBeforeAnyStage: false, reason: null };
    }
    if (stepName === 'catalog_access' && ((Array.isArray(s.granted) && s.granted.length > 0) || s.ok === false)) {
      return { refusedBeforeAnyStage: false, reason: null };
    }
    if (stepName === 'refused' && typeof s.reason === 'string' && s.reason.trim()) {
      refusalReason = s.reason.trim();
    }
  }
  if (!refusalReason) return { refusedBeforeAnyStage: false, reason: null };
  return { refusedBeforeAnyStage: true, reason: refusalReason };
}

export interface StatusInput {
  change: ChangeRef;
  user: string | null;
  record: {
    release: string;
    status?: string;
    inputsDigest: string | null;
    appliedChange: string | null;
    adminCodeAt?: string | null;
  } | null;
  jobRelease: string | null;
  active: Array<{ run: number; mode: string | null; change: string | null; state: string }>;
  lastPlan: { run: number; state: string; result: string | null } | null; // the latest plan run of this change
  lastApply?: {
    run: number;
    state: string;
    result: string | null;
    planRun?: number | null;
    startedMs?: number | null;
    endedMs?: number | null;
    refusedBeforeAnyStage?: boolean;
    refusalReason?: string | null;
  } | null; // the latest completed apply run of this change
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
    | 'failed'
    | 'stale'
    | 'upgrade';
  detail: string;
  can: { plan: string | null; approve: string | null; apply: string | null };
}

const short = (sha: string) => sha.slice(0, 12);

const byNewestApproval = (a: ApprovalRow, b: ApprovalRow): number => {
  const aVer = typeof a.commitVersion === 'number' ? a.commitVersion : -1;
  const bVer = typeof b.commitVersion === 'number' ? b.commitVersion : -1;
  if (aVer !== bVer) return bVer - aVer;
  return (b.approvedMs ?? 0) - (a.approvedMs ?? 0);
};

export function statusOf(s: StatusInput): StatusOut {
  const { change, record } = s;
  const no = (why: string) => ({ plan: why, approve: why, apply: why });
  const isFinished = !record || record.status === undefined || record.status === 'finished';
  const adminCodeOwed = !!record && record.adminCodeAt === null;

  if (record && record.appliedChange === change.id && isFinished && !adminCodeOwed) {
    return {
      status: 'applied',
      detail: 'applied: the install record names it',
      can: no(`${change.id} is applied already`),
    };
  }

  // Recovery path: cap-deploy applied this change and moved the install record, but either deploying the command
  // center's code failed (admin_code_at === null) or the record isn't marked finished yet. Never classify as
  // applied or stale here so recovery apply with the same plan run remains possible (matches deploy.py).
  if (record && record.appliedChange === change.id && (adminCodeOwed || !isFinished)) {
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
      return {
        status: 'running',
        detail: `run ${mine.run} (${mine.mode}) is ${mine.state}`,
        can: no(busyWhy as string),
      };
    }
    const cardApprovers = s.bound && s.bound.ok ? s.bound.card.approvers : undefined;
    const cardApproversProblem = s.bound && s.bound.ok ? s.bound.card.approvers_problem : null;
    const recoveryApplyWhy =
      !s.lastPlan || s.lastPlan.result !== 'SUCCESS'
        ? 'no recent successful plan run found: apply in the notebook to finish recovery'
        : s.user === null
          ? "your user identity couldn't be read: sign in again"
          : cardApprovers === null
            ? `the plan run couldn't read the approvers (${cardApproversProblem ?? 'no reason given'}): apply it in the notebook`
            : cardApprovers !== undefined && !cardApprovers.includes(s.user)
              ? "you aren't a direct member of the approvers group as the plan run read it: only an approver may apply this change"
              : busyWhy;
    return {
      status: 'approved',
      detail: adminCodeOwed
        ? 'applied, but deploying the command center code failed (admin_code_at is null): apply again with the same plan run to finish deploying the app'
        : `install record status is "${record.status ?? 'unknown'}", not "finished": apply again to complete recovery`,
      can: {
        plan: 'already applied: apply again with the same plan run to finish recovery',
        approve: 'approved already',
        apply: recoveryApplyWhy,
      },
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
  const userPlanWhy = s.user === null ? "your user identity couldn't be read: sign in again" : busyWhy;
  const plan = s.lastPlan;
  if (!plan)
    return {
      status: 'drafted',
      detail: 'not planned yet',
      can: { plan: userPlanWhy, approve: 'plan it first', apply: 'plan it first' },
    };
  if (plan.result !== 'SUCCESS' || !s.bound) {
    return {
      status: 'drafted',
      detail: `the last plan run, ${plan.run}, ended ${plan.result ?? plan.state}: open it for why, then plan again`,
      can: { plan: userPlanWhy, approve: 'plan it first', apply: 'plan it first' },
    };
  }
  const bound = s.bound;
  if (!bound.ok) {
    return {
      status: bound.key === 'age' ? 'plan_expired' : 'not_approvable',
      detail: bound.message,
      can: { plan: userPlanWhy, approve: bound.message, apply: bound.message },
    };
  }

  const approvers = bound.card.approvers;
  const notApprover = approvers !== null && (s.user === null || !approvers.includes(s.user));
  const planWhy = userPlanWhy;
  const approveWhy =
    approvers === null
      ? `the plan run couldn't read the approvers (${bound.card.approvers_problem ?? 'no reason given'}): approve it in the notebook`
      : notApprover
        ? "you aren't a direct member of the approvers group as the plan run read it: whoever manages the group adds you as a user, then plan again"
        : busyWhy;
  const applyAuthWhy =
    approvers === null
      ? `the plan run couldn't read the approvers (${bound.card.approvers_problem ?? 'no reason given'}): apply it in the notebook`
      : notApprover
        ? "you aren't a direct member of the approvers group as the plan run read it: only an approver may apply this change"
        : busyWhy;

  // Match ops/cap_kit_ops/approvals.py: evaluate matching append-only rows newest-commit-first and accept the
  // newest row that has a valid commit version, is within [-FUTURE_MS, 24 h], AND is authored by a current direct
  // member of the approvers group. If every existing row for this deterministic envelope hash is expired, skewed,
  // or by a revoked approver, a fresh plan (< 24 h) MUST remain approvable so appending a new row resolves the
  // deadlock cleanly.
  const hours = (bound.card.approve_hours || APPROVE_HOURS) * 3600 * 1000;
  const mineRows = s.approvals
    .filter((a) => a.envelopeSha === bound.envelope.sha256 && a.approvedMs !== null && a.commitVersion !== null)
    .sort(byNewestApproval);
  const valid = mineRows.find(
    (a) =>
      a.approvedMs !== null &&
      a.approver !== null &&
      a.approvedMs <= s.nowMs + FUTURE_MS &&
      s.nowMs - a.approvedMs <= hours &&
      (approvers === null || approvers.includes(a.approver))
  );
  if (valid && valid.approvedMs !== null) {
    const lastApply = s.lastApply ?? null;
    const applyTimeMs = lastApply ? (lastApply.endedMs ?? lastApply.startedMs ?? null) : null;
    const replannedAfterPreStageRefusal =
      lastApply !== null &&
      lastApply.refusedBeforeAnyStage === true &&
      lastApply.planRun !== plan.run &&
      applyTimeMs !== null &&
      bound.endedMs > applyTimeMs;
    const applyFailedForCurrent =
      lastApply !== null &&
      lastApply.result !== 'SUCCESS' &&
      !replannedAfterPreStageRefusal &&
      (lastApply.planRun === plan.run ||
        (applyTimeMs !== null && valid.approvedMs <= applyTimeMs) ||
        (lastApply.planRun == null && applyTimeMs === null));
    if (applyFailedForCurrent) {
      const applyResult = lastApply.result ?? lastApply.state;
      if (lastApply.refusedBeforeAnyStage === true) {
        const reasonSuffix = lastApply.refusalReason ? ` (${lastApply.refusalReason})` : '';
        const applyWhy = `apply run ${lastApply.run} was refused before any stage ran${reasonSuffix}: run Plan again before applying`;
        return {
          status: 'failed',
          detail: `apply run ${lastApply.run} was refused before any stage ran${reasonSuffix}: re-plan and apply again without redrafting`,
          can: { plan: planWhy, approve: 'approved already', apply: applyWhy },
        };
      }
      const applyWhy = `apply run ${lastApply.run} failed (${applyResult}): inspect the run logs and redraft with updated inputs before applying again`;
      return {
        status: 'failed',
        detail: `apply run ${lastApply.run} ended ${applyResult}: redraft with updated inputs and re-plan before applying again`,
        can: { plan: planWhy, approve: 'approved already', apply: applyWhy },
      };
    }
    return {
      status: 'approved',
      detail: `approved by ${valid.approver ?? 'an approver'}; apply by ${new Date(valid.approvedMs + hours).toISOString()}`,
      can: { plan: planWhy, approve: 'approved already', apply: applyAuthWhy },
    };
  }

  const newest = mineRows[0];
  const planFresh = s.nowMs - bound.endedMs <= hours;
  if (!planFresh) {
    if (newest && newest.approvedMs !== null && s.nowMs - newest.approvedMs > hours) {
      const why = `the approval expired ${APPROVE_HOURS} h after it was given: plan again and approve that plan`;
      return { status: 'approval_expired', detail: why, can: { plan: planWhy, approve: why, apply: why } };
    }
    if (newest && newest.approvedMs !== null && newest.approvedMs > s.nowMs + FUTURE_MS) {
      const why = `the previous approval's commit timestamp is ahead of now and plan run ${plan.run} ended more than ${APPROVE_HOURS} h ago: plan it again`;
      return { status: 'plan_expired', detail: why, can: { plan: planWhy, approve: why, apply: why } };
    }
    if (newest) {
      const why = `the previous approval by ${newest.approver ?? 'an approver'} no longer counts (not a direct member of the approvers group) and plan run ${plan.run} ended more than ${APPROVE_HOURS} h ago: plan it again`;
      return { status: 'plan_expired', detail: why, can: { plan: planWhy, approve: why, apply: why } };
    }
    const why = `plan run ${plan.run} ended more than ${APPROVE_HOURS} h ago: plan it again`;
    return { status: 'plan_expired', detail: why, can: { plan: planWhy, approve: why, apply: why } };
  }

  const older = s.approvals.some((a) => a.envelopeSha !== bound.envelope.sha256);
  const prefix =
    newest && newest.approvedMs !== null && s.nowMs - newest.approvedMs > hours
      ? 'an earlier approval expired; '
      : newest && newest.approvedMs !== null && newest.approvedMs > s.nowMs + FUTURE_MS
        ? 'the previous approval had a future commit timestamp and does not count; '
        : newest
          ? `the previous approval by ${newest.approver ?? 'an approver'} no longer counts (not a direct member of the approvers group); `
          : older
            ? 'an approval of an older plan exists; this one, the latest, is not approved. '
            : '';
  return {
    status: !newest && older ? 'approved_older' : 'planned',
    detail: `${prefix}planned by run ${plan.run}; approve by ${new Date(bound.endedMs + hours).toISOString()}`,
    can: { plan: planWhy, approve: approveWhy, apply: 'approve the latest plan first' },
  };
}

// ---- the routes' own checks, before any read (M7): a POST is the command center's, and its button's binding still holds ----

// Matches ops/cap_kit_ops/changes.py CHANGE_ID exactly, plus explicit path-traversal rejection.
export const CHANGE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RUN = /^[0-9]{1,30}$/;

export function isValidChangeId(id: string): boolean {
  if (!CHANGE_ID_RE.test(id)) return false;
  if (id === '.' || id === '..' || id.includes('..')) return false;
  return true;
}

// A POST carries its action in a header a cross-site form can't set (it would need a CORS preflight, which nothing here answers), and
// JSON, and optionally names a change set by its id. Returns why not, or null.
export function requestProblem(header: string | undefined, wanted: string, json: boolean, id?: string): string | null {
  if (header !== wanted || !json) return 'not a command-center request';
  if (id !== undefined && !isValidChangeId(id)) return `${id} isn't a change set's id`;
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
