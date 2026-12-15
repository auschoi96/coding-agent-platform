import { describe, expect, it } from 'vitest';
import { STATUS } from '@/lib/changes';
import { changeSetNextStep, changeSetSteps, plannedChangeCount } from '@/lib/steps';
import type { ApprovalView, ChangeStatus, PlanView, RecordView, RunView } from '@/lib/types';

const NOW = Date.parse('2026-11-29T21:00:00Z');
const SHA = '7c3a91e2b4d80f9a1c6e3b5d2a7f8e01c4b6d9a2e5f1083b6d4c7a9e2b1f01a0';

const PLAN: PlanView = {
  run: 48102,
  url: 'https://example.cloud.databricks.com/jobs/1/runs/48102',
  state: 'TERMINATED',
  result: 'SUCCESS',
  endedAt: NOW - 2 * 3600_000,
  approveBy: NOW + 24 * 3600_000,
  envelopeSha: SHA,
  flags: [],
  stages: {},
  approvers: ['alice@example.com'],
  approversProblem: null,
  problem: null,
};

const APPROVAL: ApprovalView = {
  envelopeSha: SHA,
  approver: 'alice@example.com',
  approvedAt: new Date(NOW - 40 * 60_000).toISOString(),
  expiresAt: new Date(NOW + 24 * 3600_000).toISOString(),
  byYou: true,
};

const RECORD: RecordView = {
  release: '9f4e2a10000000000',
  status: 'applied',
  inputsDigest: '9e2c11b9988776655',
  appliedChange: 'cs-1',
  appliedAt: new Date(NOW - 10 * 60_000).toISOString(),
};

describe('changeSetSteps', () => {
  it('handles every ChangeStatus without throwing and always returns 4 steps', () => {
    const all = Object.keys(STATUS) as ChangeStatus[];
    for (const status of all) {
      const steps = changeSetSteps(
        { change: { id: 'cs-1', status }, plan: null, approvals: [], active: [], record: null },
        NOW
      );
      expect(steps).toHaveLength(4);
      expect(steps.map((s) => s.id)).toEqual(['draft', 'plan', 'approve', 'apply']);
    }
  });

  it('drafted: Plan active as Not planned yet', () => {
    const steps = changeSetSteps(
      { change: { id: 'cs-1', status: 'drafted' }, plan: null, approvals: [], active: [], record: null },
      NOW
    );
    expect(steps.map((s) => s.state)).toEqual(['done', 'active', 'pending', 'pending']);
    expect(steps[1].sub).toBe('Not planned yet');
  });

  it('running (plan mode): Plan active with Run in progress', () => {
    const active: RunView[] = [{ run: 500, mode: 'plan', change: 'cs-1', state: 'RUNNING', result: null, url: null }];
    const steps = changeSetSteps(
      { change: { id: 'cs-1', status: 'running' }, plan: null, approvals: [], active, record: null },
      NOW
    );
    expect(steps.map((s) => s.state)).toEqual(['done', 'active', 'pending', 'pending']);
    expect(steps[1].sub).toBe('Run in progress');
    expect(steps[2].sub).toBe('After plan');
  });

  it('running (apply mode): Plan and Approve done with approved sub-labels, Apply active Run in progress', () => {
    const active: RunView[] = [{ run: 501, mode: 'apply', change: 'cs-1', state: 'RUNNING', result: null, url: null }];
    const steps = changeSetSteps(
      { change: { id: 'cs-1', status: 'running' }, plan: PLAN, approvals: [APPROVAL], active, record: null },
      NOW
    );
    expect(steps.map((s) => s.state)).toEqual(['done', 'done', 'done', 'active']);
    expect(steps[1].sub).toBe('Plan run 48102 · 2 h ago');
    expect(steps[2].sub).toBe('alice@example.com · 40 min ago');
    expect(steps[3].sub).toBe('Run in progress');
  });

  it('planned: 4-step Drafted -> Planned -> Approve -> Apply with Approve active', () => {
    const steps = changeSetSteps(
      { change: { id: 'cs-1', status: 'planned' }, plan: PLAN, approvals: [], active: [], record: null },
      NOW
    );
    expect(steps.map((s) => s.label)).toEqual(['Drafted', 'Planned', 'Approve', 'Apply']);
    expect(steps.map((s) => s.state)).toEqual(['done', 'done', 'active', 'pending']);
    expect(steps[1].sub).toBe('Plan run 48102 · 2 h ago');
    expect(steps[2].sub).toBe('Approve plan');
  });

  it('plan_expired: Plan warn and Approve blocked until re-planned', () => {
    const steps = changeSetSteps(
      { change: { id: 'cs-1', status: 'plan_expired' }, plan: PLAN, approvals: [], active: [], record: null },
      NOW
    );
    expect(steps.map((s) => s.state)).toEqual(['done', 'warn', 'pending', 'pending']);
    expect(steps[1].sub).toBe('Plan expired');
    expect(steps[2].sub).toBe('Blocked until re-planned');
  });

  it('not_approvable: Plan error and Approve directs to reason above (never re-planned)', () => {
    const steps = changeSetSteps(
      { change: { id: 'cs-1', status: 'not_approvable' }, plan: PLAN, approvals: [], active: [], record: null },
      NOW
    );
    expect(steps.map((s) => s.state)).toEqual(['done', 'error', 'pending', 'pending']);
    expect(steps[1].sub).toBe("Can't be approved");
    expect(steps[2].sub).toBe('Blocked: see the reason above');
    expect(steps[2].sub).not.toContain('re-planned');
  });

  it('approved: Apply active with Ready and envelope sha12', () => {
    const steps = changeSetSteps(
      { change: { id: 'cs-1', status: 'approved' }, plan: PLAN, approvals: [APPROVAL], active: [], record: null },
      NOW
    );
    expect(steps.map((s) => s.state)).toEqual(['done', 'done', 'done', 'active']);
    expect(steps[2].sub).toBe('alice@example.com · 40 min ago');
    expect(steps[3].sub).toBe('Ready · envelope 7c3a91e2b4d8');
  });

  it('approval_expired and approved_older: Plan done, Approve warn', () => {
    for (const status of ['approval_expired', 'approved_older'] as const) {
      const steps = changeSetSteps(
        { change: { id: 'cs-1', status }, plan: PLAN, approvals: [], active: [], record: null },
        NOW
      );
      expect(steps.map((s) => s.state)).toEqual(['done', 'done', 'warn', 'pending']);
      expect(steps[2].sub).toBe(STATUS[status].label);
    }
  });

  it('applied with recent plan and approval shows real details', () => {
    const steps = changeSetSteps(
      { change: { id: 'cs-1', status: 'applied' }, plan: PLAN, approvals: [APPROVAL], active: [], record: RECORD },
      NOW
    );
    expect(steps.map((s) => s.state)).toEqual(['done', 'done', 'done', 'done']);
    expect(steps[1].sub).toBe('Plan run 48102 · 2 h ago');
    expect(steps[2].sub).toBe('alice@example.com · 40 min ago');
    expect(steps[3].sub).toBe('Applied 10 min ago');
  });

  it('applied after plan left recent-runs window shows Done (never Not planned yet or Waiting for approval)', () => {
    const steps = changeSetSteps(
      {
        change: { id: 'cs-older', status: 'applied' },
        plan: null,
        approvals: [],
        active: [],
        record: RECORD,
      },
      NOW
    );
    expect(steps.map((s) => s.state)).toEqual(['done', 'done', 'done', 'done']);
    expect(steps[1].sub).toBe('Done');
    expect(steps[2].sub).toBe('Done');
    expect(steps[3].sub).toBe('Applied');
  });

  it('stale and unreadable: Draft error and remaining steps Unavailable', () => {
    for (const status of ['stale', 'unreadable'] as const) {
      const steps = changeSetSteps(
        { change: { id: 'cs-1', status }, plan: null, approvals: [], active: [], record: null },
        NOW
      );
      expect(steps.map((s) => s.state)).toEqual(['error', 'pending', 'pending', 'pending']);
      expect(steps[0].sub).toBe(STATUS[status].label);
      expect(steps.slice(1).map((s) => s.sub)).toEqual(['Unavailable', 'Unavailable', 'Unavailable']);
    }
  });

  it('upgrade: Plan warn with Plan in the notebook', () => {
    const steps = changeSetSteps(
      { change: { id: 'cs-1', status: 'upgrade' }, plan: null, approvals: [], active: [], record: null },
      NOW
    );
    expect(steps.map((s) => s.state)).toEqual(['done', 'warn', 'pending', 'pending']);
    expect(steps[1].sub).toBe('Plan in the notebook');
  });
});

describe('changeSetNextStep', () => {
  const SHA12 = SHA.slice(0, 12);

  it('covers every lifecycle key without throwing and agrees with changeSetSteps on running plan vs apply', () => {
    const all = Object.keys(STATUS) as ChangeStatus[];
    for (const status of all) {
      const next = changeSetNextStep({
        change: { id: 'cs-1', status },
        plan: null,
        approvals: [],
        active: [],
        record: null,
      });
      expect(next.text).toContain('Next:');
    }

    const planActive: RunView[] = [
      { run: 500, mode: 'plan', change: 'cs-1', state: 'RUNNING', result: null, url: null },
    ];
    expect(
      changeSetNextStep({
        change: { id: 'cs-1', status: 'running' },
        plan: null,
        approvals: [],
        active: planActive,
        record: null,
      }).key
    ).toBe('planning');

    const applyActive: RunView[] = [
      { run: 501, mode: 'apply', change: 'cs-1', state: 'RUNNING', result: null, url: null },
    ];
    expect(
      changeSetNextStep({
        change: { id: 'cs-1', status: 'running' },
        plan: PLAN,
        approvals: [APPROVAL],
        active: applyActive,
        record: null,
      }).key
    ).toBe('applying');
  });

  it('planned: shows singular/plural change count, fingerprint, and exact Approve plan label', () => {
    const plan0: PlanView = { ...PLAN, stages: { core: { counts: {}, deletes_and_replaces: [], access: [] } } };
    const plan1: PlanView = {
      ...PLAN,
      stages: { evals: { counts: { update: 1 }, deletes_and_replaces: [], access: [] } },
    };
    const plan3: PlanView = {
      ...PLAN,
      stages: {
        core: { counts: { update: 1 }, deletes_and_replaces: [], access: [] },
        terraform: { counts: { create: 2 }, deletes_and_replaces: [], access: [] },
      },
    };
    expect(plannedChangeCount(null)).toBeNull();
    expect(plannedChangeCount(plan0)).toBe(0);
    expect(plannedChangeCount(plan1)).toBe(1);
    expect(plannedChangeCount(plan3)).toBe(3);

    const n0 = changeSetNextStep({
      change: { id: 'cs-1', status: 'planned' },
      plan: plan0,
      approvals: [],
      active: [],
      record: null,
    });
    expect(n0.text).toContain(`You are signing 0 resource changes (fingerprint ${SHA12}).`);
    expect(n0.text).toContain('click Approve plan');

    const n1 = changeSetNextStep({
      change: { id: 'cs-1', status: 'planned' },
      plan: plan1,
      approvals: [],
      active: [],
      record: null,
    });
    expect(n1.text).toContain(`You are signing this 1 change (fingerprint ${SHA12}).`);
    expect(n1.text).toContain('click Approve plan');

    const n3 = changeSetNextStep({
      change: { id: 'cs-1', status: 'planned' },
      plan: plan3,
      approvals: [],
      active: [],
      record: null,
    });
    expect(n3.text).toContain(`You are signing these 3 changes (fingerprint ${SHA12}).`);
    expect(n3.text).toContain('Nothing changes in the workspace until you click Apply.');

    const noPlan = changeSetNextStep({
      change: { id: 'cs-1', status: 'planned' },
      plan: null,
      approvals: [],
      active: [],
      record: null,
    });
    expect(noPlan.text).toContain('You are signing this list of changes.');
  });

  it('approved and approved_older include fingerprint and exact next button label', () => {
    const approved = changeSetNextStep({
      change: { id: 'cs-1', status: 'approved' },
      plan: PLAN,
      approvals: [APPROVAL],
      active: [],
      record: null,
    });
    expect(approved.text).toContain(`fingerprint ${SHA12}`);
    expect(approved.text).toContain('click Apply');

    const older = changeSetNextStep({
      change: { id: 'cs-1', status: 'approved_older' },
      plan: PLAN,
      approvals: [],
      active: [],
      record: null,
    });
    expect(older.text).toContain('click Approve plan');
  });

  it('applying lists all 5 stages and uses "may blink" (never "will blink")', () => {
    const active: RunView[] = [{ run: 501, mode: 'apply', change: 'cs-1', state: 'RUNNING', result: null, url: null }];
    const next = changeSetNextStep({
      change: { id: 'cs-1', status: 'running' },
      plan: PLAN,
      approvals: [APPROVAL],
      active,
      record: null,
    });
    expect(next.key).toBe('applying');
    expect(next.text).toContain('`core`, `admin`, `terraform`, `telemetry`, `evals`');
    expect(next.text).toContain('may blink');
    expect(next.text).not.toMatch(/\bwill blink\b/i);
  });

  it('upgrade flag adds the release-update sentence onto the normal state line (e.g. notebook-planned upgrade)', () => {
    const next = changeSetNextStep({
      change: { id: 'cs-upg', status: 'planned', upgrade: true },
      plan: { ...PLAN, stages: { admin: { counts: { update: 1 }, deletes_and_replaces: [], access: [] } } },
      approvals: [],
      active: [],
      record: null,
    });
    expect(next.key).toBe('planned');
    expect(next.text).toContain('This change set updates the kit release itself.');
    expect(next.text).toContain(`You are signing this 1 change (fingerprint ${SHA12}).`);
    expect(next.text).toContain('click Approve plan');
    expect(next.text).not.toContain('run Plan');
  });

  it('applied directs to the Changes log and never tells the user to click disabled Plan', () => {
    const next = changeSetNextStep({
      change: { id: 'cs-1', status: 'applied' },
      plan: PLAN,
      approvals: [APPROVAL],
      active: [],
      record: RECORD,
    });
    expect(next.key).toBe('applied');
    expect(next.text).toContain('open the Changes log');
    expect(next.text).not.toContain('click Plan');
    expect(next.text).not.toMatch(/drift check/i);
  });
});
