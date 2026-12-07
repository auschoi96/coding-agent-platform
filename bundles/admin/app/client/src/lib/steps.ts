import type { StepperStep } from '@/components/ui';
import { STATUS, short } from '@/lib/changes';
import { ago } from '@/lib/format';
import type { ApprovalView, ChangeSummary, PlanView, RecordView, RunView } from '@/lib/types';
import { PAGE_PLAIN_COPY, type ChangeSetNextStepKey } from '../../../shared/tour-content';

export interface ChangeSetStepsInput {
  change: Pick<ChangeSummary, 'id' | 'status'> & { upgrade?: boolean };
  plan: PlanView | null;
  approvals: ApprovalView[];
  active: RunView[];
  record: RecordView | null;
}

export interface ChangeSetNextStep {
  key: ChangeSetNextStepKey;
  text: string;
}

// Single lifecycle classifier shared by both changeSetSteps and changeSetNextStep so stepper state and guidance never diverge.
function resolveLifecycleKey(change: Pick<ChangeSummary, 'id' | 'status'>, active: RunView[]): ChangeSetNextStepKey {
  if (change.status === 'running') {
    const activeRun = active.find((r) => r.change === change.id) ?? active[0];
    return activeRun?.mode === 'apply' ? 'applying' : 'planning';
  }
  return change.status;
}

export function plannedChangeCount(plan: PlanView | null): number | null {
  if (!plan?.stages) return null;
  let total = 0;
  for (const card of Object.values(plan.stages)) {
    for (const n of Object.values(card.counts)) {
      if (Number.isFinite(n)) total += n;
    }
  }
  return total;
}

// Pure derivation of the "What happens next" line directly beneath the lifecycle stepper.
export function changeSetNextStep({ change, plan, active }: ChangeSetStepsInput): ChangeSetNextStep {
  const key = resolveLifecycleKey(change, active);
  const sha = plan?.envelopeSha ? short(plan.envelopeSha) : null;
  const copy = PAGE_PLAIN_COPY.changeSets;
  let text: string;

  if (key === 'planned' && sha) {
    const n = plannedChangeCount(plan);
    const what =
      n === null
        ? 'this list of changes'
        : n === 0
          ? '0 resource changes'
          : n === 1
            ? 'this 1 change'
            : `these ${n} changes`;
    text = `You are signing ${what} (fingerprint ${sha}). Nothing changes in the workspace until you click Apply. Next: read the list of changes below, then click Approve plan.`;
  } else if (key === 'approved_older' && sha) {
    text = `Your earlier approval signed an older list of changes. Next: review the newer list below, then click Approve plan before you Apply.`;
  } else if (key === 'approved' && sha) {
    text = `You signed the list of changes (fingerprint ${sha}). Nothing has changed in the workspace yet. Next: click Apply so \`cap-ci\` runs your approved list.`;
  } else {
    text = copy.nextStep[key];
  }

  // An upgrade change set can arrive in any lifecycle state (e.g. already planned by the notebook);
  // keep the normal state guidance and add the upgrade sentence.
  if (change.upgrade || key === 'upgrade') {
    text = `${copy.upgradeExtraNote} ${text}`;
  }

  return { key, text };
}

// Pure derivation of the 4-stage lifecycle stepper (Draft -> Plan -> Approve -> Apply) from M7 ChangeDetail state.
export function changeSetSteps(
  { change, plan, approvals, active, record }: ChangeSetStepsInput,
  now: number = Date.now()
): StepperStep[] {
  const key = resolveLifecycleKey(change, active);
  const latestApproval = plan?.envelopeSha ? approvals.find((a) => a.envelopeSha === plan.envelopeSha) : undefined;
  const planSub = plan?.run
    ? `Plan run ${plan.run}${plan.endedAt ? ` · ${ago(new Date(plan.endedAt).toISOString(), now)}` : ''}`
    : null;
  const approvalSub = latestApproval
    ? `${latestApproval.approver ?? 'Approved'}${latestApproval.approvedAt ? ` · ${ago(latestApproval.approvedAt, now)}` : ''}`
    : null;

  switch (key) {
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

    case 'failed':
      return [
        { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
        { id: 'plan', label: 'Planned', sub: planSub ?? 'Done', state: 'done' },
        { id: 'approve', label: 'Approved', sub: approvalSub ?? 'Done', state: 'done' },
        { id: 'apply', label: 'Apply', sub: 'Apply failed', state: 'error' },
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

    case 'applying':
      return [
        { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
        { id: 'plan', label: 'Planned', sub: planSub ?? 'Done', state: 'done' },
        { id: 'approve', label: 'Approved', sub: approvalSub ?? 'Done', state: 'done' },
        { id: 'apply', label: 'Apply', sub: 'Run in progress', state: 'active' },
      ];

    case 'planning':
      return [
        { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
        { id: 'plan', label: 'Plan', sub: 'Run in progress', state: 'active' },
        { id: 'approve', label: 'Approve', sub: 'After plan', state: 'pending' },
        { id: 'apply', label: 'Apply', sub: 'After approval', state: 'pending' },
      ];

    case 'planned':
      return [
        { id: 'draft', label: 'Draft', sub: 'Drafted', state: 'done' },
        { id: 'plan', label: 'Planned', sub: planSub ?? 'Done', state: 'done' },
        { id: 'approve', label: 'Approve', sub: 'Approve plan', state: 'active' },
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
        { id: 'approve', label: 'Approve', sub: STATUS[key].label, state: 'warn' },
        { id: 'apply', label: 'Apply', sub: 'After approval', state: 'pending' },
      ];

    case 'stale':
    case 'unreadable':
      return [
        { id: 'draft', label: 'Draft', sub: STATUS[key].label, state: 'error' },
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
