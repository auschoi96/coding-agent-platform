import type { jobs } from '@databricks/sdk-experimental';
import type { Tone } from '@/lib/format';
import { ACTIVE_PROOF_STATES, describeProofRunStatus, type ProofRunStatusView } from '@/lib/staged-tasks';
import type { ProofRunIssue } from '../../../shared/benchmark-types';

type TerminationCodeCode = jobs.TerminationCodeCode;

export interface RunStatusDisplay {
  label: string;
  tone: Tone | 'info';
}

const FAILED: RunStatusDisplay = { label: 'Failed', tone: 'bad' };
const NOT_RUN: RunStatusDisplay = { label: 'Not run', tone: 'warn' };

/**
 * Exhaustive mapping for all Jobs 2.2 `TerminationCodeCode` values in
 * `@databricks/sdk-experimental`. An SDK bump that adds a new code fails
 * typecheck instead of silently falling through to "Failed".
 */
export const TERMINATION_CODE_DISPLAY = {
  SUCCESS: { label: 'Succeeded', tone: 'good' },
  SUCCESS_WITH_FAILURES: { label: 'Succeeded with failures', tone: 'warn' },
  USER_CANCELED: { label: 'Canceled', tone: 'neutral' },
  CANCELED: { label: 'Canceled by Databricks', tone: 'warn' },
  SKIPPED: NOT_RUN,
  DISABLED: NOT_RUN,
  MAX_JOB_QUEUE_SIZE_EXCEEDED: NOT_RUN,
  WORKSPACE_RUN_LIMIT_EXCEEDED: NOT_RUN,
  MAX_CONCURRENT_RUNS_EXCEEDED: NOT_RUN,
  BUDGET_POLICY_LIMIT_EXCEEDED: FAILED,
  CLOUD_FAILURE: FAILED,
  CLUSTER_ERROR: FAILED,
  CLUSTER_REQUEST_LIMIT_EXCEEDED: FAILED,
  DRIVER_ERROR: FAILED,
  FEATURE_DISABLED: FAILED,
  INTERNAL_ERROR: FAILED,
  INVALID_CLUSTER_REQUEST: FAILED,
  INVALID_RUN_CONFIGURATION: FAILED,
  LIBRARY_INSTALLATION_ERROR: FAILED,
  MAX_SPARK_CONTEXTS_EXCEEDED: FAILED,
  REPOSITORY_CHECKOUT_FAILED: FAILED,
  RESOURCE_NOT_FOUND: FAILED,
  RUN_EXECUTION_ERROR: FAILED,
  STORAGE_ACCESS_ERROR: FAILED,
  UNAUTHORIZED_ERROR: FAILED,
} as const satisfies Record<TerminationCodeCode, RunStatusDisplay>;

const NON_TERMINAL_LABELS: Readonly<Record<string, string>> = {
  QUEUED: 'Queued',
  PENDING: 'Pending',
  RUNNING: 'Running',
  BLOCKED: 'Blocked',
  WAITING: 'Waiting',
  TERMINATING: 'Finishing',
};

// Python databricks-sdk 0.168 failure code not yet in @databricks/sdk-experimental 0.17.0 TerminationCodeCode.
const EXTRA_TERMINATION_CODE_DISPLAY: Readonly<Record<string, RunStatusDisplay>> = {
  BREAKING_CHANGE: FAILED,
  FAILED,
};

/**
 * Maps a Databricks Jobs 2.2 run state and `termination_details.code` to a
 * single consistent plain-English label and semantic tone. Never returns raw
 * enum strings (callers keep the raw pair in a `title` attribute).
 */
export function formatRunStatus(state: string, result: string | null): RunStatusDisplay {
  if (state === 'TERMINATED') {
    if (!result) return { label: 'Unknown', tone: 'neutral' };
    if (Object.hasOwn(TERMINATION_CODE_DISPLAY, result)) {
      return TERMINATION_CODE_DISPLAY[result as TerminationCodeCode];
    }
    if (Object.hasOwn(EXTRA_TERMINATION_CODE_DISPLAY, result)) {
      return EXTRA_TERMINATION_CODE_DISPLAY[result];
    }
    return { label: 'Unknown', tone: 'neutral' };
  }
  if (Object.hasOwn(NON_TERMINAL_LABELS, state)) {
    return { label: NON_TERMINAL_LABELS[state], tone: 'info' };
  }
  return { label: 'Unknown', tone: 'neutral' };
}

/**
 * Formats a fallback error message when a job ends without an explicit error
 * string, leading with the plain-English label and keeping the raw code in
 * parentheses for troubleshooting.
 */
export function formatRunEndedMessage(jobName: string, state: string, result: string | null): string {
  const { label } = formatRunStatus(state, result);
  const raw = result || state;
  return `${jobName} ended: ${label} (${raw})`;
}

export function describeUploadedProof(
  run: Parameters<typeof describeProofRunStatus>[0] & { proofIssue?: ProofRunIssue }
): ProofRunStatusView {
  if (ACTIVE_PROOF_STATES.has(run.state)) return describeProofRunStatus(run);
  const job = formatRunStatus(run.state, run.result);
  const jobLabel = `Job ${job.label.toLowerCase()}`;
  if (run.proofIssue === 'summary_mismatch') {
    return { label: `${jobLabel} · Proof summary mismatch`, tone: 'bad', busy: false, detail: null };
  }
  if (run.proofIssue === 'passed_summary_only') {
    return {
      label: job.label === 'Failed' ? 'Job failed after a passing proof summary' : `${jobLabel} · Passing summary only`,
      tone: 'bad',
      busy: false,
      detail: 'This run cannot be used as a passing proof.',
    };
  }
  const proof = describeProofRunStatus(run);
  if (run.summary?.proofPassed === false) return { ...proof, label: `${proof.label} · ${jobLabel}` };
  if (run.summary?.proofPassed && run.result === 'SUCCESS' && !run.error) return proof;
  return {
    label: `${jobLabel} · Proof unverified`,
    tone: job.tone === 'bad' ? 'bad' : 'neutral',
    busy: false,
    detail: null,
  };
}
