import { describe, expect, it } from 'vitest';
import { STATUS } from './changes';
import { changeSetSteps } from './steps';
import type { ApprovalView, ChangeStatus, PlanView, RecordView, RunView } from './types';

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

  it('planned: Approve active', () => {
    const steps = changeSetSteps(
      { change: { id: 'cs-1', status: 'planned' }, plan: PLAN, approvals: [], active: [], record: null },
      NOW
    );
    expect(steps.map((s) => s.state)).toEqual(['done', 'done', 'active', 'pending']);
    expect(steps[1].sub).toBe('Plan run 48102 · 2 h ago');
    expect(steps[2].sub).toBe('Approve envelope');
  });

  it('plan_expired: Plan warn and Approve blocked until re-planned', () => {
    const steps = changeSetSteps(
      { change: { id: 'cs-1', status: 'plan_expired' }, plan: PLAN, approvals: [], active: [], record: null },
      NOW
    );
    expect(steps.map((s) => s.state)).toEqual(['done', 'warn', 'pending', 'pending']);
    expect(steps[1].sub).toBe('plan expired');
    expect(steps[2].sub).toBe('Blocked until re-planned');
  });

  it('not_approvable: Plan error and Approve directs to reason above (never re-planned)', () => {
    const steps = changeSetSteps(
      { change: { id: 'cs-1', status: 'not_approvable' }, plan: PLAN, approvals: [], active: [], record: null },
      NOW
    );
    expect(steps.map((s) => s.state)).toEqual(['done', 'error', 'pending', 'pending']);
    expect(steps[1].sub).toBe("can't be approved");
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
