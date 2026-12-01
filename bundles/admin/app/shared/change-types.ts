// What the change-set routes (server/changes.ts, M7 + Finding 0) send the pages: plan envelopes, summaries, approvals,
// and OBO-verified verbatim text files for approval-time inspection (binary files and tampered hashes refused).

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
  remoteDrift?: string[];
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

export interface WorkspaceStatusResponse {
  mode: 'workspace' | 'ci' | 'unknown';
  record: RecordView | null;
  recordError?: string | null;
  recordNextAction?: string | null;
  approvals: WorkspaceApprovalRow[];
  approvalsError?: string | null;
  approvalsNextAction?: string | null;
}

export type ChangeFileOp = 'add' | 'modify' | 'delete';

export interface ChangeSetFileView {
  path: string;
  op: ChangeFileOp;
  mode: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  verified: boolean;
  integrityMismatch: boolean;
  binary: boolean;
  truncated: boolean;
  refusedReason: string | null;
  content: string | null;
  invisibleChars?: string[];
}

export interface ChangeSetFilesResponse {
  changeId: string;
  totalBytes: number;
  truncatedFileList: boolean;
  files: ChangeSetFileView[];
}

export const INVISIBLE_DISPLAY_CHAR_RE = /^[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Co}\p{Cc}]$/u;

export function isInvisibleDisplayChar(ch: string): boolean {
  return ch !== '\t' && ch !== '\n' && ch !== '\r' && INVISIBLE_DISPLAY_CHAR_RE.test(ch);
}

export function formatInvisibleCodePoint(ch: string): string {
  return `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
}

export function detectInvisibleUnicode(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ch of raw) {
    if (isInvisibleDisplayChar(ch)) {
      const code = formatInvisibleCodePoint(ch);
      if (!seen.has(code)) {
        seen.add(code);
        out.push(code);
      }
    }
  }
  return out;
}
