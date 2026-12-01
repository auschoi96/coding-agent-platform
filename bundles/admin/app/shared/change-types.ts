// What the change-set routes (server/changes.ts, M7) send the pages. Only keys, actions, IDs, hashes and user names: never a value.

export interface StageCard {
  counts: Record<string, number>;
  deletes_and_replaces: string[];
  access: string[];
}

export type ChangeStatus =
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
  | 'upgrade'
  | 'unreadable';

export interface ChangeRef {
  id: string;
  base: { release: string; inputs: string };
  tree: { release: string; inputs: string };
}

export interface ChangeSummary extends ChangeRef {
  note: string;
  upgrade: boolean;
  status: ChangeStatus;
  detail: string;
  nextAction?: string | null;
}

export interface ApprovalView {
  envelopeSha: string;
  approver: string | null;
  approvedAt: string | null;
  expiresAt: string | null;
  byYou: boolean;
}

export interface PlanView {
  run: number;
  url: string | null;
  state: string;
  result: string | null;
  endedAt: number | null;
  approveBy: number | null;
  envelopeSha: string | null;
  flags: string[];
  stages: Record<string, StageCard> | null;
  envelopeStages?: Record<string, string[]> | null;
  approvers: string[] | null;
  approversProblem: string | null;
  problem: string | null;
  problemNextAction?: string | null;
}

export interface RecordView {
  release: string;
  status: string;
  inputsDigest: string | null;
  appliedChange: string | null;
  appliedAt: string | null;
  // undefined: the record predates the field; null: the command center's code is owed; a time: it ran
  adminCodeAt?: string | null;
}

export interface RunView {
  run: number;
  mode: string | null;
  change: string | null;
  state: string;
  result: string | null;
  url: string | null;
}

export interface ChangeDetail {
  user: string | null;
  change: ChangeSummary;
  plan: PlanView | null;
  approvals: ApprovalView[];
  record: RecordView | null;
  jobRelease: string | null;
  active: RunView[];
  can: { plan: string | null; approve: string | null; apply: string | null }; // null: allowed; else why not
}

export interface ChangeList {
  user: string | null;
  changes: ChangeSummary[];
  problem: string | null;
  problemNextAction?: string | null;
}

export interface RunResult extends RunView {
  steps: Array<Record<string, unknown>>;
}

export interface WorkspaceApprovalRow {
  changeId: string;
  env: string;
  envelopeSha: string;
  approver: string | null;
  approvedAt: string | null;
  note: string | null;
}

export interface DriftCheckSchedule {
  state: 'paused' | 'unpaused' | 'not_set_up' | 'no_job' | 'not_kit_job' | 'unknown';
  jobId: number | null;
  cron: string | null;
  timezone: string | null;
  error: string | null;
}

export interface WorkspaceStatusResponse {
  mode: 'workspace' | 'ci' | 'unknown';
  record: RecordView | null;
  recordError?: string | null;
  recordNextAction?: string | null;
  approvals: WorkspaceApprovalRow[];
  approvalsError?: string | null;
  approvalsNextAction?: string | null;
  driftCheckSchedule?: DriftCheckSchedule | null;
}
