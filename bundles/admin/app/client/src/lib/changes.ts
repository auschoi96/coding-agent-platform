import type { Tone } from './format';
import type { ChangeStatus, RunResult } from './types';

// How a change set's status reads, on the list and its own page (M7).
export const STATUS: Record<ChangeStatus, { label: string; tone: Tone }> = {
  drafted: { label: 'drafted', tone: 'neutral' },
  running: { label: 'running', tone: 'neutral' },
  planned: { label: 'planned: approve it', tone: 'warn' },
  plan_expired: { label: 'plan expired', tone: 'warn' },
  not_approvable: { label: "can't be approved", tone: 'bad' },
  approved: { label: 'approved: apply it', tone: 'warn' },
  approval_expired: { label: 'approval expired', tone: 'warn' },
  approved_older: { label: 'an older plan approved', tone: 'warn' },
  applied: { label: 'applied', tone: 'good' },
  stale: { label: 'stale: redraft', tone: 'bad' },
  upgrade: { label: 'upgrade: plan in the notebook', tone: 'warn' },
  unreadable: { label: 'unreadable', tone: 'bad' },
};

export const short = (sha: string) => sha.slice(0, 12);

export const text = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');

export interface RunIssue {
  step: string;
  kind: 'refused' | 'failed';
  reason: string;
  nextAction: string;
}

// 502/503/504 happen transiently while `bundle run cap_admin` restarts this app during an upgrade apply.
export function isTransientHttpStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

export function nextActionForRunIssue(step: string, reason: string): string {
  if (step === 'admin_code' || /admin_code/i.test(reason)) {
    return 'Click Apply again with the same plan run to resume deploying the command center code.';
  }
  if (/beyond the approved envelope|outside the envelope|goes beyond/i.test(reason)) {
    return 'The workspace changed since this plan ran (for example, a preview or resource shifted). Run Plan again, approve the new envelope, and retry Apply.';
  }
  if (/expired|24 h/i.test(reason)) {
    return 'Run Plan again and approve the new plan because the previous approval expired.';
  }
  if (/approvers group|not a direct member|not a person/i.test(reason)) {
    return 'Check cap-approvers group membership, have an active direct member approve the latest plan, and retry Apply.';
  }
  if (/rebase|install moved|changed since/i.test(reason)) {
    return 'Ask the kit-admin agent to redraft this change set on top of the latest applied inputs.';
  }
  if (step === 'refused') {
    return 'Review the refusal reason above, resolve the precondition or redraft the change set, and run Plan again.';
  }
  return 'Open the Databricks Job run link for full logs, resolve the failure, and retry.';
}

export function runIssues(steps: Array<Record<string, unknown>>): RunIssue[] {
  const out: RunIssue[] = [];
  for (const s of steps) {
    const stepName = text(s.step);
    const isRefused = stepName === 'refused';
    const isFailed = s.ok === false;
    if (!isRefused && !isFailed) continue;
    const reason = text(s.reason) || text(s.failed) || (isRefused ? 'refused by cap-deploy' : 'failed');
    const explicitNext = text(s.nextAction) || text(s.next_action);
    out.push({
      step: stepName || 'step',
      kind: isRefused ? 'refused' : 'failed',
      reason,
      nextAction: explicitNext || nextActionForRunIssue(stepName, reason),
    });
  }
  return out;
}

export function shouldKeepRunVisible(run: RunResult): boolean {
  if (run.result !== 'SUCCESS') return true;
  return runIssues(run.steps).length > 0;
}

export function extractEvalRunIdFromNote(note: string | null | undefined): string | null {
  if (!note) return null;
  const match = /\b(job-[0-9]{1,32}(?:-[a-z][a-z0-9-]{0,39})?)(?![A-Za-z0-9_.:-])/.exec(note);
  return match ? match[1] : null;
}
