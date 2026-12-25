// What the change-set routes (server/changes.ts, M7 + Finding 0) send the pages: plan envelopes, summaries, approvals,
// and OBO-verified verbatim text files for approval-time inspection (binary files and tampered hashes refused).

import type { MeasurementGroupSummary } from './measurement-group';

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
  | 'failed'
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
  author?: string | null;
  updatedAt?: string | null;
  draftedAt?: string | null;
  verdictId?: string | null;
  files?: string[];
  /** Complete sorted [path, op, mode, sha256] commitment for explicit Studio batch reviews only. */
  manifestDigest?: string;
  planFlags?: string[];
}

export interface ApprovalView {
  envelopeSha: string;
  approver: string | null;
  approvedAt: string | null;
  expiresAt: string | null;
  byYou: boolean;
  verdictId?: string | null;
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
  refusedBeforeAnyStage?: boolean;
  refusalReason?: string | null;
}

export interface ChangeDetail {
  user: string | null;
  change: ChangeSummary;
  plan: PlanView | null;
  approvals: ApprovalView[];
  record: RecordView | null;
  jobRelease: string | null;
  active: RunView[];
  lastApply?: RunView | null;
  can: { plan: string | null; approve: string | null; apply: string | null }; // null: allowed; else why not
  linkedMeasurementGroup?: MeasurementGroupSummary | null;
}

export interface ChangeList {
  user: string | null;
  changes: ChangeSummary[];
  problem: string | null;
  problemNextAction?: string | null;
  installedRelease?: string | null;
}

export interface RunResult extends RunView {
  steps: Array<Record<string, unknown>>;
  watch_token?: string;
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

// Pinned Unicode 15.1.0 (Cf ∪ Default_Ignorable_Code_Point) inclusive ranges (25 disjoint ranges, 4,206 code points;
// exact mirror of ops/cap_kit_ops/changes.py UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES).
export const UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES: readonly (readonly [number, number])[] = [
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x0600, 0x0605],
  [0x061c, 0x061c],
  [0x06dd, 0x06dd],
  [0x070f, 0x070f],
  [0x0890, 0x0891],
  [0x08e2, 0x08e2],
  [0x115f, 0x1160],
  [0x17b4, 0x17b5],
  [0x180b, 0x180f],
  [0x200b, 0x200f],
  [0x202a, 0x202e],
  [0x2060, 0x206f],
  [0x3164, 0x3164],
  [0xfe00, 0xfe0f],
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0],
  [0xfff0, 0xfffb],
  [0x110bd, 0x110bd],
  [0x110cd, 0x110cd],
  [0x13430, 0x1343f],
  [0x1bca0, 0x1bca3],
  [0x1d173, 0x1d17a],
  [0xe0000, 0xe0fff],
];

export function isPinnedUnicode151CfOrDefaultIgnorable(cp: number): boolean {
  let lo = 0;
  let hi = UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end] = UNICODE_15_1_CF_OR_DEFAULT_IGNORABLE_RANGES[mid];
    if (cp < start) {
      hi = mid - 1;
    } else if (cp > end) {
      lo = mid + 1;
    } else {
      return true;
    }
  }
  return false;
}

export const INVISIBLE_DISPLAY_CHAR_RE = /^[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Co}\p{Cc}]$/u;

// Union of pinned Unicode 15.1 (Cf ∪ Default_Ignorable_Code_Point), ICU [\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Co}],
// explicit C0/C1, U+2028/U+2029, and Unicode tag/default-ignorable plane 14 (U+E0000..U+E0FFF).
export function isForbiddenUnicodeCodePoint(cp: number, ch?: string): boolean {
  if (cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return false;
  if (
    cp <= 0x1f ||
    (cp >= 0x7f && cp <= 0x9f) ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    (cp >= 0xe0000 && cp <= 0xe0fff) ||
    isPinnedUnicode151CfOrDefaultIgnorable(cp)
  ) {
    return true;
  }
  const glyph = ch ?? String.fromCodePoint(cp);
  return INVISIBLE_DISPLAY_CHAR_RE.test(glyph);
}

export function isInvisibleDisplayChar(ch: string): boolean {
  if (ch === '\t' || ch === '\n' || ch === '\r') return false;
  const cp = ch.codePointAt(0);
  return cp !== undefined && isForbiddenUnicodeCodePoint(cp, ch);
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
