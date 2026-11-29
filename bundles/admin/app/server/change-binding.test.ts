import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  APPROVE_HOURS,
  bindingProblem,
  bindPlanRun,
  requestProblem,
  statusOf,
  stepsOf,
  type ChangeRef,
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
