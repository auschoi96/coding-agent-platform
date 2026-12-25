import { MAX_BATCH_IMPORT_TASKS } from '../../../shared/benchmark-types';
import type { Tone } from './format';
import type { ChangeDetail, ChangeSetFilesResponse, ChangeSetFileView, ChangeStatus, RunResult } from './types';

// Mirror the Studio-only limits in server/changes.ts. Ordinary summaries
// may already be clipped at 500. The content preview remains capped at 50.
export const MAX_STUDIO_MANIFEST_FILES = MAX_BATCH_IMPORT_TASKS * (12 + 12 + 1) + 2;
const PREVIEW_FILES = 50;
const sha = /^[0-9a-f]{64}$/;
export const isStudioBatch = (id: string) => /^chg-batch-[0-9a-f]{48}$/.test(id);

function validPreview(entry: ChangeSetFileView, index: number) {
  if (entry.integrityMismatch !== false || entry.binary !== false) return false;
  if (index >= PREVIEW_FILES) return entry.verified === false && entry.truncated === true && entry.content === null;
  // A file within the first 50 can be verified but omitted under the byte caps.
  return (
    entry.verified === true &&
    (entry.truncated === true
      ? entry.content === null
      : entry.truncated === false && !entry.refusedReason && typeof entry.content === 'string')
  );
}

/** Compare the caller's independent /files read with the Studio commitment.
 * Keep the preview and diagnostic text out of state and errors. */
export async function verifyStudioManifest(detail: ChangeDetail, signal: AbortSignal): Promise<void> {
  const { id, files, manifestDigest } = detail.change;
  const invalid = 'Could not verify the complete installation manifest. Refresh and review the change again.';
  if (
    !isStudioBatch(id) ||
    !Array.isArray(files) ||
    !files.length ||
    files.length > MAX_STUDIO_MANIFEST_FILES ||
    typeof manifestDigest !== 'string' ||
    !sha.test(manifestDigest)
  )
    throw new Error(invalid);
  try {
    signal.throwIfAborted();
    const response = await fetch('/api/cc/changes/' + encodeURIComponent(id) + '/files', { cache: 'no-store', signal });
    if (!response.ok) throw new Error(invalid);
    const doc = (await response.json()) as ChangeSetFilesResponse;
    signal.throwIfAborted();
    const previewCapped = files.length > PREVIEW_FILES;
    if (
      doc.changeId !== id ||
      !Array.isArray(doc.files) ||
      doc.files.length !== files.length ||
      doc.truncatedFileList !== previewCapped
    )
      throw new Error(invalid);
    const remaining = new Set(files);
    const entries = doc.files.map((entry, index) => {
      const { path, op, mode, sha256 } = entry;
      if (
        !remaining.delete(path) ||
        (op !== 'add' && !(op === 'modify' && /^evals\/harbor\/envs\/[^/]+\/suites\//.test(path))) ||
        (mode !== '100644' && mode !== '100755') ||
        typeof sha256 !== 'string' ||
        !sha.test(sha256) ||
        !validPreview(entry, index)
      )
        throw new Error(invalid);
      return [path, op, mode, sha256];
    });
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(entries)));
    signal.throwIfAborted();
    if (Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('') !== manifestDigest)
      throw new Error(invalid);
    if (detail.plan?.result === 'SUCCESS') {
      const flags = new Set(entries.map(([path, op]) => op + ' ' + path));
      if (detail.plan.flags.some((line) => !flags.delete(line.split(' [', 1)[0])) || flags.size)
        throw new Error(invalid);
    }
  } catch {
    signal.throwIfAborted();
    throw new Error(invalid);
  }
}

// How a change set's status reads, on the list and its own page (M7, Kit §7 plain words).
export const STATUS: Record<ChangeStatus, { label: string; tone: Tone }> = {
  drafted: { label: 'Draft', tone: 'neutral' },
  running: { label: 'Running', tone: 'neutral' },
  planned: { label: 'Ready for approval', tone: 'warn' },
  plan_expired: { label: 'Plan expired', tone: 'warn' },
  not_approvable: { label: "Can't be approved", tone: 'bad' },
  approved: { label: 'Approved', tone: 'warn' },
  approval_expired: { label: 'Approval expired', tone: 'warn' },
  approved_older: { label: 'Older plan approved', tone: 'warn' },
  applied: { label: 'Applied', tone: 'good' },
  failed: { label: 'Failed', tone: 'bad' },
  stale: { label: 'Out of date, redraft', tone: 'bad' },
  upgrade: { label: 'Upgrade', tone: 'warn' },
  unreadable: { label: 'Unreadable', tone: 'bad' },
};

const LEGACY_STATUS_LABELS: Partial<Record<ChangeStatus, readonly string[]>> = {
  drafted: ['drafted'],
  planned: ['planned: approve it', 'planned'],
  approved: ['approved: apply it', 'approved', 'approved, ready to apply'],
  approved_older: ['an older plan approved'],
  applied: ['applied: the install record names it', 'applied'],
  stale: ['stale: redraft', 'stale'],
  upgrade: ['upgrade: plan in the notebook', 'upgrade', 'upgrade, plan in notebook'],
};

/** Optional secondary hint shown on the detail line when the chip label itself is shortened (e.g. Approved -> Ready to apply). */
export function statusDetailFallback(status: ChangeStatus): string | null {
  if (status === 'approved') return 'Ready to apply';
  if (status === 'upgrade') return 'Plan in notebook';
  return null;
}

/** True when a change's `detail` merely repeats its status chip label (Kit §9.5 S1). */
export function isDuplicateStatusDetail(status: ChangeStatus, detail: string | null | undefined): boolean {
  const normalized = detail?.trim().toLowerCase() ?? '';
  if (!normalized) return true;
  if (normalized === STATUS[status].label.toLowerCase()) return true;
  if (normalized === status.toLowerCase() || normalized === status.replace(/_/g, ' ').toLowerCase()) return true;
  const legacy = LEGACY_STATUS_LABELS[status];
  return Boolean(legacy?.includes(normalized));
}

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
