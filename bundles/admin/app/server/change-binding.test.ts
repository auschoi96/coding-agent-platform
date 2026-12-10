import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  APPROVE_HOURS,
  FUTURE_MS,
  approvalRowsFromHistory,
  bindingProblem,
  bindPlanRun,
  isAllowedHistoryCommit,
  isAppendWriteCommit,
  isApplyRefusedBeforeAnyStage,
  isValidChangeId,
  requestProblem,
  statusOf,
  stepsOf,
  type ChangeRef,
  type HistoryCommit,
  type StatusInput,
} from './change-binding';

// The cases the notebook's plan_envelope is held to as well (ops/tests/test_plan_run_cases.py).
interface Case {
  name: string;
  run: unknown;
  output: unknown;
  expect: { notebook: string; app: string };
}
const fixture = JSON.parse(
  readFileSync(new URL('../../../../ops/tests/fixtures/plan-run-cases.json', import.meta.url), 'utf8')
) as { job_id: number; run_id: number; now_ms: number; hours: number; change: ChangeRef; cases: Case[] };

describe('bindPlanRun, by the shared plan-run cases', () => {
  it('waits the same hours as the notebook', () => {
    expect(APPROVE_HOURS).toBe(24);
    expect(FUTURE_MS).toBe(300_000);
    expect(fixture.hours).toBe(APPROVE_HOURS);
  });
  for (const c of fixture.cases) {
    it(c.name, () => {
      const bound = bindPlanRun(c.run, c.output, fixture.job_id, fixture.change, fixture.run_id, fixture.now_ms);
      expect(bound.ok ? 'ok' : bound.key).toBe(c.expect.app);
      if (bound.ok) {
        expect(bound.card.sha256).toBe(bound.envelope.sha256);
        expect(bound.taskRun).toBe(9001);
      }
    });
  }
});

describe('stepsOf', () => {
  it("keeps cap-deploy's JSON steps only", () => {
    expect(stepsOf('{"step": "start"}\nnot json\n{"no": "step"}\n[1]\n{"step": 3}\n{"step": "done"}')).toEqual([
      { step: 'start' },
      { step: 'done' },
    ]);
  });
});

describe('statusOf: what a change set shows and which buttons it allows', () => {
  const good = fixture.cases[0];
  const bound = bindPlanRun(
    good.run,
    good.output,
    fixture.job_id,
    fixture.change,
    fixture.run_id,
    fixture.now_ms,
    false
  );
  if (!bound.ok) throw new Error("the fixture's first case must bind");
  const sha = bound.envelope.sha256;
  const H = 3600 * 1000;
  const base: StatusInput = {
    change: fixture.change,
    user: 'admin@example.invalid',
    record: { release: fixture.change.base.release, inputsDigest: fixture.change.base.inputs, appliedChange: null },
    jobRelease: fixture.change.tree.release,
    active: [],
    lastPlan: { run: fixture.run_id, state: 'TERMINATED', result: 'SUCCESS' },
    bound,
    approvals: [],
    nowMs: fixture.now_ms,
  };
  const at = (over: Partial<StatusInput>) => statusOf({ ...base, ...over });

  it('a fresh plan is approvable by an approver, and only by one', () => {
    expect(at({})).toMatchObject({ status: 'planned', can: { plan: null, approve: null } });
    expect(at({}).can.apply).toMatch(/approve the latest plan first/);
    expect(at({ user: 'someone@example.invalid' }).can.approve).toMatch(/aren't a direct member/);
    expect(at({ user: null }).can.approve).toMatch(/aren't a direct member/);
  });
  it('a card that read no approvers sends approve to the notebook', () => {
    const blind = {
      ...bound,
      card: { ...bound.card, approvers: null, approvers_problem: "the approvers group 9 can't be read" },
    };
    expect(at({ bound: blind }).can.approve).toMatch(/can't be read\): approve it in the notebook/);
  });
  it('an approval of this envelope allows apply, for 24 h from its commit', () => {
    const approvals = [{ envelopeSha: sha, approver: 'admin@example.invalid', approvedMs: fixture.now_ms - H }];
    expect(at({ approvals })).toMatchObject({ status: 'approved', can: { apply: null } });
    expect(at({ approvals, nowMs: fixture.now_ms + 24 * H })).toMatchObject({ status: 'approval_expired' });
    expect(at({ approvals, nowMs: fixture.now_ms + 24 * H }).can.apply).toMatch(/expired/);
  });
  it('a plan approved within its 24 h can be applied after the plan itself turns 24 h old', () => {
    const approvals = [{ envelopeSha: sha, approver: 'admin@example.invalid', approvedMs: bound.endedMs + 23 * H }];
    expect(at({ approvals, nowMs: bound.endedMs + 25 * H })).toMatchObject({
      status: 'approved',
      can: { apply: null },
    });
  });
  it("an older plan's approval doesn't count for the latest", () => {
    const approvals = [
      { envelopeSha: 'e'.repeat(64), approver: 'admin@example.invalid', approvedMs: fixture.now_ms - H },
    ];
    expect(at({ approvals })).toMatchObject({ status: 'approved_older', can: { approve: null } });
    expect(at({ approvals }).can.apply).toMatch(/approve the latest plan first/);
  });
  it('an unapproved plan expires 24 h after it ended', () => {
    expect(at({ nowMs: bound.endedMs + 24 * H + 1 })).toMatchObject({ status: 'plan_expired', can: { plan: null } });
  });
  it('a change applied, moved past or for another release allows nothing', () => {
    expect(at({ record: { ...base.record!, appliedChange: 'chg' } }).status).toBe('applied');
    expect(at({ record: { ...base.record!, inputsDigest: 'e'.repeat(64) } })).toMatchObject({ status: 'stale' });
    expect(at({ record: { ...base.record!, release: 'e'.repeat(64) } }).status).toBe('stale');
    expect(at({ record: { ...base.record!, inputsDigest: null } }).status).toBe('planned'); // version 0: nothing to compare
    const upgrade = at({ jobRelease: 'e'.repeat(64) });
    expect(upgrade.status).toBe('upgrade');
    expect(upgrade.can.plan).toMatch(/plan it in the notebook/);
    for (const s of [at({ record: { ...base.record!, appliedChange: 'chg' } }), upgrade]) {
      expect(Object.values(s.can).every((why) => why !== null)).toBe(true);
    }
  });
  it('a run going stops every button, and its own shows as running', () => {
    const other = at({ active: [{ run: 5, mode: 'plan', change: 'other', state: 'RUNNING' }] });
    expect(other.status).toBe('planned');
    expect(other.can.approve).toMatch(/cap-deploy is busy \(run 5/);
    expect(at({ active: [{ run: 6, mode: 'apply', change: 'chg', state: 'QUEUED' }] })).toMatchObject({
      status: 'running',
    });
  });
  it('a plan not run, failed or not approvable says so', () => {
    expect(at({ lastPlan: null, bound: null })).toMatchObject({ status: 'drafted', can: { plan: null } });
    expect(at({ lastPlan: { run: 7, state: 'TERMINATED', result: 'FAILED' }, bound: null }).detail).toMatch(
      /ended FAILED/
    );
    const refused = fixture.cases.find((c) => c.name === 'an envelope that would alter the approvals table') as Case;
    const no = bindPlanRun(
      refused.run,
      refused.output,
      fixture.job_id,
      fixture.change,
      fixture.run_id,
      fixture.now_ms,
      false
    );
    expect(at({ bound: no })).toMatchObject({ status: 'not_approvable', can: { plan: null } });
  });
});

describe("the routes' own checks", () => {
  it('a POST is the command center only with its action header and JSON, naming a change set', () => {
    expect(requestProblem('approve', 'approve', true, 'chg')).toBeNull();
    expect(requestProblem(undefined, 'approve', true, 'chg')).toBe('not a command-center request');
    expect(requestProblem('apply', 'approve', true, 'chg')).toBe('not a command-center request');
    expect(requestProblem('approve', 'approve', false, 'chg')).toBe('not a command-center request');
    expect(requestProblem('approve', 'approve', true, '../x')).toMatch(/isn't a change set's id/);
    expect(requestProblem('approve', 'approve', true, 'a'.repeat(65))).toMatch(/isn't a change set's id/);
  });
  it("Approve's plan run and hash must still be the latest plan's", () => {
    const sha = 'a'.repeat(64);
    const plan = { run: 4242, envelopeSha: sha };
    expect(bindingProblem(plan, '4242', sha)).toBeNull();
    expect(bindingProblem(plan, '4243', sha)).toMatch(/isn't this change's latest plan any more/);
    expect(bindingProblem(plan, '4242', 'b'.repeat(64))).toMatch(/isn't this change's latest plan any more/);
    expect(bindingProblem(null, '4242', sha)).toMatch(/isn't this change's latest plan any more/);
    expect(bindingProblem(plan, '42x', sha)).toMatch(/approve takes the plan run/);
    expect(bindingProblem(plan, '4242', 'A'.repeat(64))).toMatch(/approve takes the plan run/);
  });
  it("Apply's plan run must still be the latest plan's", () => {
    const plan = { run: 4242, envelopeSha: 'a'.repeat(64) };
    expect(bindingProblem(plan, '4242', null)).toBeNull();
    expect(bindingProblem(plan, '4241', null)).toMatch(/isn't the approved latest plan/);
    expect(bindingProblem(null, '4242', null)).toMatch(/isn't the approved latest plan/);
    expect(bindingProblem(plan, '', null)).toBe('apply takes the approved plan run');
  });
});

describe('PR-I2b hardening: deadlock recovery, admin_code recovery, approver authz, and CHANGE_ID guard', () => {
  const good = fixture.cases[0];
  const bound = bindPlanRun(
    good.run,
    good.output,
    fixture.job_id,
    fixture.change,
    fixture.run_id,
    fixture.now_ms,
    false
  );
  if (!bound.ok) throw new Error("the fixture's first case must bind");
  const sha = bound.envelope.sha256;
  const H = 3600 * 1000;
  const base: StatusInput = {
    change: fixture.change,
    user: 'admin@example.invalid',
    record: {
      release: fixture.change.base.release,
      status: 'finished',
      inputsDigest: fixture.change.base.inputs,
      appliedChange: null,
    },
    jobRelease: fixture.change.tree.release,
    active: [],
    lastPlan: { run: fixture.run_id, state: 'TERMINATED', result: 'SUCCESS' },
    bound,
    approvals: [],
    nowMs: fixture.now_ms,
  };
  const at = (over: Partial<StatusInput>) => statusOf({ ...base, ...over });

  it('re-planning after a 24h expired approval unblocks Approve even with the same deterministic envelope hash', () => {
    // Old approval expired 25h ago; admin ran a brand-new plan 10 min ago producing the same envelopeSha.
    const oldApproval = [{ envelopeSha: sha, approver: 'admin@example.invalid', approvedMs: fixture.now_ms - 25 * H }];
    const freshPlan = { ...bound, endedMs: fixture.now_ms - 600_000 };
    const out = at({ approvals: oldApproval, bound: freshPlan });
    expect(out.status).toBe('planned');
    expect(out.can.approve).toBeNull();
    expect(out.can.apply).toMatch(/approve the latest plan first/);
    expect(out.detail).toMatch(/earlier approval expired/);
  });

  it('revoked approver does not deadlock a fresh plan — a current approver can re-approve', () => {
    const revokedApproval = [
      { envelopeSha: sha, approver: 'former-admin@example.invalid', approvedMs: fixture.now_ms - H },
    ];
    const out = at({ approvals: revokedApproval });
    expect(out.status).toBe('planned');
    expect(out.can.approve).toBeNull();
    expect(out.can.apply).toMatch(/approve the latest plan first/);
    expect(out.detail).toMatch(/no longer counts/);
  });

  it('revoked approver on a stale (>24h) plan asks to plan again rather than treating as approved', () => {
    // Approved 23h after plan ended (still <24h old at T+25h), so only revocation + stale plan disqualify it.
    const revokedApproval = [
      { envelopeSha: sha, approver: 'former-admin@example.invalid', approvedMs: bound.endedMs + 23 * H },
    ];
    const out = at({ approvals: revokedApproval, nowMs: bound.endedMs + 25 * H });
    expect(out.status).toBe('plan_expired');
    expect(out.can.approve).toMatch(/plan it again/);
    expect(out.can.plan).toBeNull();
  });

  it('accepts the newest valid approval row even if a newer commit row was by a revoked user (matches approvals.py)', () => {
    const approvals = [
      { envelopeSha: sha, approver: 'admin@example.invalid', approvedMs: fixture.now_ms - 2 * H, commitVersion: 4 },
      { envelopeSha: sha, approver: 'revoked@example.invalid', approvedMs: fixture.now_ms - H, commitVersion: 5 },
    ];
    const out = at({ approvals });
    expect(out.status).toBe('approved');
    expect(out.can.apply).toBeNull();
    expect(out.detail).toMatch(/approved by admin@example\.invalid/);
  });

  it('admin_code_at === null keeps recovery apply possible instead of marking applied or stale', () => {
    const rec = {
      release: fixture.change.tree.release,
      status: 'finished',
      inputsDigest: fixture.change.tree.inputs,
      appliedChange: 'chg',
      adminCodeAt: null,
    };
    const out = at({ record: rec });
    expect(out.status).toBe('approved');
    expect(out.can.apply).toBeNull();
    expect(out.detail).toMatch(/admin_code_at is null/);
  });

  it('record.status !== finished keeps recovery apply possible instead of marking applied or stale', () => {
    const rec = {
      release: fixture.change.tree.release,
      status: 'started',
      inputsDigest: fixture.change.tree.inputs,
      appliedChange: 'chg',
    };
    const out = at({ record: rec });
    expect(out.status).toBe('approved');
    expect(out.can.apply).toBeNull();
    expect(out.detail).toMatch(/not "finished"/);
  });

  it('record with finished status and non-null adminCodeAt is marked applied', () => {
    const rec = {
      release: fixture.change.tree.release,
      status: 'finished',
      inputsDigest: fixture.change.tree.inputs,
      appliedChange: 'chg',
      adminCodeAt: '2026-11-29T00:00:00Z',
    };
    expect(at({ record: rec }).status).toBe('applied');
  });

  it('non-approver can still plan, but is refused approve and apply; null user is refused plan', () => {
    const approvals = [{ envelopeSha: sha, approver: 'admin@example.invalid', approvedMs: fixture.now_ms - H }];
    const nonApprover = at({ user: 'viewer@example.invalid', approvals });
    expect(nonApprover.status).toBe('approved');
    expect(nonApprover.can.plan).toBeNull();
    expect(nonApprover.can.apply).toMatch(/aren't a direct member/);
    expect(at({ user: 'viewer@example.invalid' }).can.approve).toMatch(/aren't a direct member/);
    expect(at({ user: null }).can.plan).toMatch(/identity couldn't be read/);

    const blind = {
      ...bound,
      card: { ...bound.card, approvers: null, approvers_problem: 'SCIM unreadable' },
    };
    expect(at({ bound: blind, approvals }).can.apply).toMatch(/apply it in the notebook/);
  });

  it('CHANGE_ID guard matches Python ops/cap_kit_ops/changes.py and rejects dot/traversal segments', () => {
    for (const bad of ['', '.', '..', '.hidden', 'a..b', 'a..', '-dash', '_under', '../x', 'a/b', 'a'.repeat(65)]) {
      expect(isValidChangeId(bad), `expected ${JSON.stringify(bad)} to be rejected`).toBe(false);
      expect(requestProblem('plan', 'plan', true, bad)).toMatch(/isn't a change set's id/);
    }
    for (const ok of ['a', '0', 'chg-1.2_ok', 'A'.repeat(64)]) {
      expect(isValidChangeId(ok), `expected ${JSON.stringify(ok)} to be valid`).toBe(true);
      expect(requestProblem('plan', 'plan', true, ok)).toBeNull();
    }
  });

  it('binding failures carry an actionable nextAction', () => {
    const aged = bindPlanRun(
      good.run,
      good.output,
      fixture.job_id,
      fixture.change,
      fixture.run_id,
      fixture.now_ms + 30 * H,
      true
    );
    expect(aged.ok).toBe(false);
    if (!aged.ok) {
      expect(aged.key).toBe('age');
      expect(aged.nextAction).toMatch(/Run Plan again/i);
    }
  });
});

// Direct parity suite pinned to ops/tests/fixtures/approvals-history.json (the same fixture ops/tests/test_approvals.py uses).
interface ApprovalsHistoryFixture {
  creation: HistoryCommit;
  allowed: HistoryCommit[];
  refused: HistoryCommit[];
}

const historyShapes = JSON.parse(
  readFileSync(new URL('../../../../ops/tests/fixtures/approvals-history.json', import.meta.url), 'utf8')
) as ApprovalsHistoryFixture;

describe('approvals-history.json parity with ops/cap_kit_ops/approvals.py', () => {
  const good = fixture.cases[0];
  const bound = bindPlanRun(
    good.run,
    good.output,
    fixture.job_id,
    fixture.change,
    fixture.run_id,
    fixture.now_ms,
    false
  );
  if (!bound.ok) throw new Error("the fixture's first case must bind");
  const sha = bound.envelope.sha256;
  const H = 3600 * 1000;
  const NOW = fixture.now_ms;

  const isoAgo = (msAgo: number) => new Date(NOW - msAgo).toISOString();
  const commit = (
    version: number,
    shape: HistoryCommit,
    opts: { userName?: string; msAgo?: number; timestamp?: string } = {}
  ): HistoryCommit => ({
    ...shape,
    version: String(version),
    userName: opts.userName ?? 'admin@example.invalid',
    timestamp: opts.timestamp ?? isoAgo(opts.msAgo ?? H),
  });
  const writeShape = historyShapes.allowed[0]; // Delta WRITE mode=Append
  const warehouseInsertShape = historyShapes.allowed[4]; // Warehouse INSERT WRITE mode=Append
  const optimizeShape = historyShapes.allowed[1]; // OPTIMIZE

  const evalStatus = (rows: Array<{ envelopeSha: string; rowCommitVersion: unknown }>, entries: HistoryCommit[]) =>
    statusOf({
      change: fixture.change,
      user: 'admin@example.invalid',
      record: {
        release: fixture.change.base.release,
        status: 'finished',
        inputsDigest: fixture.change.base.inputs,
        appliedChange: null,
      },
      jobRelease: fixture.change.tree.release,
      active: [],
      lastPlan: { run: fixture.run_id, state: 'TERMINATED', result: 'SUCCESS' },
      bound,
      approvals: approvalRowsFromHistory(rows, entries),
      nowMs: NOW,
    });

  it('classifies every commit shape in ops/tests/fixtures/approvals-history.json identically to approvals.py', () => {
    expect(historyShapes.allowed.length).toBeGreaterThanOrEqual(7);
    expect(historyShapes.refused.length).toBeGreaterThanOrEqual(3);

    for (const entry of historyShapes.allowed) {
      expect(isAllowedHistoryCommit(entry), `expected allowed: ${String(entry.operation)}`).toBe(true);
    }
    // Only the two Append WRITE shapes (allowed[0] and allowed[4]) may vouch for an approval row's author.
    expect(historyShapes.allowed.filter((e) => isAppendWriteCommit(e))).toHaveLength(2);
    expect(isAppendWriteCommit(writeShape)).toBe(true);
    expect(isAppendWriteCommit(warehouseInsertShape)).toBe(true);
    expect(isAppendWriteCommit(optimizeShape)).toBe(false);

    for (const entry of historyShapes.refused) {
      expect(isAllowedHistoryCommit(entry), `expected refused: ${String(entry.operation)}`).toBe(false);
      expect(isAppendWriteCommit(entry)).toBe(false);
    }

    // Non-Append WRITE and malformed operationParameters are refused just like test_approvals.py:118-136,358-361.
    expect(isAppendWriteCommit({ operation: 'WRITE', operationParameters: '{"mode":"Overwrite"}' })).toBe(false);
    expect(isAppendWriteCommit({ operation: 'WRITE', operationParameters: '{"partitionBy":"[]"}' })).toBe(false);
    expect(isAppendWriteCommit({ operation: 'WRITE', operationParameters: '{not json' })).toBe(false);
    expect(isAllowedHistoryCommit({ operation: 'WRITE', operationParameters: '{"mode":"Overwrite"}' })).toBe(false);
  });

  it('accepts both real Append WRITE shapes (standard + warehouse INSERT) and exact 24h / +300s clock-skew edges', () => {
    for (const shape of [writeShape, warehouseInsertShape]) {
      for (const msAgo of [24 * 3600_000, 0, -300_000]) {
        const entries = [commit(0, historyShapes.creation, { msAgo: 48 * H }), commit(1, shape, { msAgo })];
        const out = evalStatus([{ envelopeSha: sha, rowCommitVersion: '1' }], entries);
        expect(out.status).toBe('approved');
        expect(out.can.apply).toBeNull();
      }
    }
  });

  it('rejects expired (24h + 1s) and future-skewed (+301s > 300s) approval commits', () => {
    const expired = [commit(0, historyShapes.creation), commit(1, writeShape, { msAgo: 24 * 3600_000 + 1000 })];
    // Plan is fresh (1h old), so expired prior approval does not deadlock re-approval and never counts as approved.
    expect(evalStatus([{ envelopeSha: sha, rowCommitVersion: '1' }], expired)).toMatchObject({
      status: 'planned',
      can: { approve: null },
    });

    const future = [commit(0, historyShapes.creation), commit(1, writeShape, { msAgo: -301_000 })];
    const futureOut = evalStatus([{ envelopeSha: sha, rowCommitVersion: '1' }], future);
    expect(futureOut.status).toBe('planned');
    expect(futureOut.can.apply).toMatch(/approve the latest plan first/);
    expect(futureOut.detail).toMatch(/future commit timestamp/);
  });

  it('rejects rows pointing to OPTIMIZE, Overwrite WRITE, missing/non-numeric versions, or zoneless timestamps', () => {
    const entries: HistoryCommit[] = [
      commit(0, historyShapes.creation),
      commit(1, writeShape),
      commit(2, optimizeShape),
      commit(3, { operation: 'WRITE', operationParameters: '{"mode":"Overwrite"}' }),
      commit(4, writeShape, { timestamp: '2026-12-01T11:00:00' }), // no timezone, never assumed UTC
    ];
    for (const badVersion of [null, 'x', '7', '2', '3', '4']) {
      const out = evalStatus([{ envelopeSha: sha, rowCommitVersion: badVersion }], entries);
      expect(out.status, `version ${String(badVersion)} must not count as approved`).toBe('planned');
      expect(out.can.apply).toMatch(/approve the latest plan first/);
    }
  });

  it('selects newest valid commitVersion first and lets an older valid approval survive a newer revoked commit', () => {
    const entries = [
      commit(0, historyShapes.creation, { msAgo: 48 * H }),
      commit(1, writeShape, { userName: 'admin@example.invalid', msAgo: 3 * H }),
      commit(2, writeShape, { userName: 'admin@example.invalid', msAgo: 2 * H }),
      commit(3, writeShape, { userName: 'revoked@example.invalid', msAgo: H }),
    ];
    // Commit 3 is revoked, so commit 2 (newest valid) wins — matching test_approvals.py:222-228 & 344-347.
    const mixed = evalStatus(
      [
        { envelopeSha: sha, rowCommitVersion: '1' },
        { envelopeSha: sha, rowCommitVersion: '2' },
        { envelopeSha: sha, rowCommitVersion: '3' },
      ],
      entries
    );
    expect(mixed.status).toBe('approved');
    expect(mixed.can.apply).toBeNull();
    expect(mixed.detail).toContain(new Date(NOW - 2 * H + 24 * H).toISOString());

    // When only commit 3 (revoked) exists, it is rejected AND fresh plan stays approvable (no deadlock).
    const onlyRevoked = evalStatus([{ envelopeSha: sha, rowCommitVersion: '3' }], entries);
    expect(onlyRevoked.status).toBe('planned');
    expect(onlyRevoked.can.approve).toBeNull();
    expect(onlyRevoked.can.apply).toMatch(/approve the latest plan first/);
  });
});

describe('failed apply state: disables Apply until inputs change, without breaking recovery apply', () => {
  const good = fixture.cases[0];
  const bound = bindPlanRun(
    good.run,
    good.output,
    fixture.job_id,
    fixture.change,
    fixture.run_id,
    fixture.now_ms,
    false
  );
  if (!bound.ok) throw new Error("the fixture's first case must bind");
  const sha = bound.envelope.sha256;
  const H = 3600 * 1000;
  const base: StatusInput = {
    change: fixture.change,
    user: 'admin@example.invalid',
    record: {
      release: fixture.change.base.release,
      status: 'finished',
      inputsDigest: fixture.change.base.inputs,
      appliedChange: null,
    },
    jobRelease: fixture.change.tree.release,
    active: [],
    lastPlan: { run: fixture.run_id, state: 'TERMINATED', result: 'SUCCESS' },
    bound,
    approvals: [{ envelopeSha: sha, approver: 'admin@example.invalid', approvedMs: fixture.now_ms - 2 * H }],
    nowMs: fixture.now_ms,
  };

  it('marks an approved change set failed and disables Apply after a failed apply on the current plan', () => {
    const out = statusOf({
      ...base,
      lastApply: {
        run: 243874396927125,
        state: 'TERMINATED',
        result: 'FAILED',
        planRun: fixture.run_id,
        startedMs: fixture.now_ms - H,
        endedMs: fixture.now_ms - H + 60_000,
      },
    });
    expect(out.status).toBe('failed');
    expect(out.can.apply).toContain('apply run 243874396927125 failed (FAILED)');
    expect(out.can.apply).toMatch(/redraft with updated inputs/i);
    expect(out.detail).toContain('apply run 243874396927125 ended FAILED');
  });

  it('stays failed even if Plan is re-run on the same unchanged inputs (same deterministic envelopeSha)', () => {
    const out = statusOf({
      ...base,
      lastPlan: { run: fixture.run_id + 10, state: 'TERMINATED', result: 'SUCCESS' },
      lastApply: {
        run: 243874396927125,
        state: 'TERMINATED',
        result: 'FAILED',
        planRun: fixture.run_id,
        startedMs: fixture.now_ms - H,
        endedMs: fixture.now_ms - H + 60_000,
      },
    });
    expect(out.status).toBe('failed');
    expect(out.can.apply).not.toBeNull();
  });

  it('keeps recovery apply enabled when install record moved to this change with admin_code_at === null', () => {
    const out = statusOf({
      ...base,
      record: {
        release: fixture.change.tree.release,
        status: 'finished',
        inputsDigest: fixture.change.tree.inputs,
        appliedChange: fixture.change.id,
        adminCodeAt: null,
      },
      lastApply: {
        run: 243874396927125,
        state: 'TERMINATED',
        result: 'FAILED',
        planRun: fixture.run_id,
        startedMs: fixture.now_ms - H,
        endedMs: fixture.now_ms - H + 60_000,
      },
    });
    expect(out.status).toBe('approved');
    expect(out.can.apply).toBeNull();
    expect(out.detail).toMatch(/admin_code_at is null/);
  });

  it('returns to approved if a brand-new plan and newer approval supersede an older failed apply', () => {
    const out = statusOf({
      ...base,
      lastPlan: { run: fixture.run_id + 99, state: 'TERMINATED', result: 'SUCCESS' },
      approvals: [{ envelopeSha: sha, approver: 'admin@example.invalid', approvedMs: fixture.now_ms - 10_000 }],
      lastApply: {
        run: 243874396927125,
        state: 'TERMINATED',
        result: 'FAILED',
        planRun: fixture.run_id,
        startedMs: fixture.now_ms - H,
        endedMs: fixture.now_ms - H + 60_000,
      },
    });
    expect(out.status).toBe('approved');
    expect(out.can.apply).toBeNull();
  });

  it('isApplyRefusedBeforeAnyStage returns true only for structured refused step with zero mutating stage steps', () => {
    const preStage = isApplyRefusedBeforeAnyStage([
      { step: 'config' },
      { step: 'change', id: 'chg-1' },
      { step: 'core_plan', ok: true },
      { step: 'refused', reason: 'approval envelope mismatch' },
    ]);
    expect(preStage).toEqual({ refusedBeforeAnyStage: true, reason: 'approval envelope mismatch' });

    // Any mutating stage step stays fail-closed
    expect(
      isApplyRefusedBeforeAnyStage([
        { step: 'core_deploy', ok: true },
        { step: 'refused', reason: 'failed later' },
      ]).refusedBeforeAnyStage
    ).toBe(false);
    expect(
      isApplyRefusedBeforeAnyStage([
        { step: 'terraform_apply', ok: false },
        { step: 'refused', reason: 'tf failed' },
      ]).refusedBeforeAnyStage
    ).toBe(false);
    expect(
      isApplyRefusedBeforeAnyStage([
        { step: 'install_record', written: true },
        { step: 'refused', reason: 'after record write' },
      ]).refusedBeforeAnyStage
    ).toBe(false);
    expect(
      isApplyRefusedBeforeAnyStage([
        { step: 'catalog_access', granted: ['sp-1'] },
        { step: 'refused', reason: 'after grant' },
      ]).refusedBeforeAnyStage
    ).toBe(false);

    // Empty logs or crash without structured refused step stays fail-closed
    expect(isApplyRefusedBeforeAnyStage([]).refusedBeforeAnyStage).toBe(false);
    expect(isApplyRefusedBeforeAnyStage([{ step: 'core_plan', ok: false }]).refusedBeforeAnyStage).toBe(false);
  });

  it('allows re-plan and apply without redrafting when failed apply was refused before any stage ran (§3d)', () => {
    // Before re-plan (same planRun): status=failed, can.plan enabled, can.apply explains pre-stage refusal
    const beforeReplan = statusOf({
      ...base,
      lastApply: {
        run: 243874396927126,
        state: 'TERMINATED',
        result: 'FAILED',
        planRun: fixture.run_id,
        startedMs: fixture.now_ms - H,
        endedMs: fixture.now_ms - H + 60_000,
        refusedBeforeAnyStage: true,
        refusalReason: 'envelope drift before deploy',
      },
    });
    expect(beforeReplan.status).toBe('failed');
    expect(beforeReplan.can.plan).toBeNull();
    expect(beforeReplan.can.apply).toContain('refused before any stage ran');
    expect(beforeReplan.detail).toContain('re-plan and apply again without redrafting');

    // After fresh re-plan (new planRun, bound.endedMs > applyTimeMs): unlocked back to approved + apply enabled!
    const freshBound = bound.ok ? { ...bound, endedMs: fixture.now_ms - 30_000 } : bound;
    const afterReplan = statusOf({
      ...base,
      lastPlan: { run: fixture.run_id + 20, state: 'TERMINATED', result: 'SUCCESS' },
      bound: freshBound,
      lastApply: {
        run: 243874396927126,
        state: 'TERMINATED',
        result: 'FAILED',
        planRun: fixture.run_id,
        startedMs: fixture.now_ms - H,
        endedMs: fixture.now_ms - H + 60_000,
        refusedBeforeAnyStage: true,
        refusalReason: 'envelope drift before deploy',
      },
    });
    expect(afterReplan.status).toBe('approved');
    expect(afterReplan.can.apply).toBeNull();
  });
});
