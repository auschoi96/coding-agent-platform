import type { StepperStep } from '@/components/ui';
import { STATUS, short } from '@/lib/changes';
import { ago } from '@/lib/format';
import type { ApprovalView, ChangeSummary, PlanView, RecordView, RunView } from '@/lib/types';

export interface ChangeSetStepsInput {
  change: Pick<ChangeSummary, 'id' | 'status'>;
  plan: PlanView | null;
  approvals: ApprovalView[];
  active: RunView[];
  record: RecordView | null;
}

// Pure derivation of the 4-stage lifecycle stepper (Draft -> Plan -> Approve -> Apply) from M7 ChangeDetail state.
export function changeSetSteps(
  { change, plan, approvals, active, record }: ChangeSetStepsInput,
  now: number = Date.now()
): StepperStep[] {
  const st = change.status;
  const latestApproval = plan?.envelopeSha ? approvals.find((a) => a.envelopeSha === plan.envelopeSha) : undefined;
  const planSub = plan?.run
    ? `Plan run ${plan.run}${plan.endedAt ? ` · ${ago(new Date(plan.endedAt).toISOString(), now)}` : ''}`
    : null;
  const approvalSub = latestApproval
    ? `${latestApproval.approver ?? 'Approved'}${latestApproval.approvedAt ? ` · ${ago(latestApproval.approvedAt, now)}` : ''}`
    : null;

  switch (st) {
    case 'applied':
      return [
        { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
        { id: 'plan', label: 'Planned', sub: planSub ?? 'Done', state: 'done' },
        { id: 'approve', label: 'Approved', sub: approvalSub ?? 'Done', state: 'done' },
        {
          id: 'apply',
          label: 'Applied',
          sub:
            record?.appliedChange === change.id && record.appliedAt
              ? `Applied ${ago(record.appliedAt, now)}`
              : 'Applied',
          state: 'done',
        },
      ];

    case 'approved':
      return [
        { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
        { id: 'plan', label: 'Planned', sub: planSub ?? 'Done', state: 'done' },
        { id: 'approve', label: 'Approved', sub: approvalSub ?? 'Done', state: 'done' },
        {
          id: 'apply',
          label: 'Apply',
          sub: plan?.envelopeSha ? `Ready · envelope ${short(plan.envelopeSha)}` : 'Ready',
          state: 'active',
        },
      ];

    case 'running': {
      const activeRun = active.find((r) => r.change === change.id) ?? active[0];
      if (activeRun?.mode === 'apply') {
        return [
          { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
          { id: 'plan', label: 'Planned', sub: planSub ?? 'Done', state: 'done' },
          { id: 'approve', label: 'Approved', sub: approvalSub ?? 'Done', state: 'done' },
          { id: 'apply', label: 'Apply', sub: 'Run in progress', state: 'active' },
        ];
      }
      return [
        { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
        { id: 'plan', label: 'Plan', sub: 'Run in progress', state: 'active' },
        { id: 'approve', label: 'Approve', sub: 'After plan', state: 'pending' },
        { id: 'apply', label: 'Apply', sub: 'After approval', state: 'pending' },
      ];
    }

    case 'planned':
      return [
        { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
        { id: 'plan', label: 'Planned', sub: planSub ?? 'Done', state: 'done' },
        { id: 'approve', label: 'Approve', sub: 'Approve envelope', state: 'active' },
        { id: 'apply', label: 'Apply', sub: 'After approval', state: 'pending' },
      ];

    case 'plan_expired':
      return [
        { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
        { id: 'plan', label: 'Plan', sub: STATUS.plan_expired.label, state: 'warn' },
        { id: 'approve', label: 'Approve', sub: 'Blocked until re-planned', state: 'pending' },
        { id: 'apply', label: 'Apply', sub: 'After approval', state: 'pending' },
      ];

    case 'not_approvable':
      return [
        { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
        { id: 'plan', label: 'Plan', sub: STATUS.not_approvable.label, state: 'error' },
        { id: 'approve', label: 'Approve', sub: 'Blocked: see the reason above', state: 'pending' },
        { id: 'apply', label: 'Apply', sub: 'After approval', state: 'pending' },
      ];

    case 'approval_expired':
    case 'approved_older':
      return [
        { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
        { id: 'plan', label: 'Planned', sub: planSub ?? 'Done', state: 'done' },
        { id: 'approve', label: 'Approve', sub: STATUS[st].label, state: 'warn' },
        { id: 'apply', label: 'Apply', sub: 'After approval', state: 'pending' },
      ];

    case 'stale':
    case 'unreadable':
      return [
        { id: 'draft', label: 'Draft', sub: STATUS[st].label, state: 'error' },
        { id: 'plan', label: 'Plan', sub: 'Unavailable', state: 'pending' },
        { id: 'approve', label: 'Approve', sub: 'Unavailable', state: 'pending' },
        { id: 'apply', label: 'Apply', sub: 'Unavailable', state: 'pending' },
      ];

    case 'upgrade':
      return [
        { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
        { id: 'plan', label: 'Plan', sub: 'Plan in the notebook', state: 'warn' },
        { id: 'approve', label: 'Approve', sub: 'After plan', state: 'pending' },
        { id: 'apply', label: 'Apply', sub: 'After approval', state: 'pending' },
      ];

    case 'drafted':
      return [
        { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
        { id: 'plan', label: 'Plan', sub: 'Not planned yet', state: 'active' },
        { id: 'approve', label: 'Approve', sub: 'After plan', state: 'pending' },
        { id: 'apply', label: 'Apply', sub: 'After approval', state: 'pending' },
      ];
  }
}
