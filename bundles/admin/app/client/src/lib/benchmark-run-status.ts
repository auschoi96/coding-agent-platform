import type { Tone } from '@/lib/format';

export interface RunStatusDisplay {
  label: string;
  tone: Tone;
}

const NOT_RUN_CODES: ReadonlySet<string> = new Set([
  'SKIPPED',
  'DISABLED',
  'MAX_JOB_QUEUE_SIZE_EXCEEDED',
  'WORKSPACE_RUN_LIMIT_EXCEEDED',
  'MAX_CONCURRENT_RUNS_EXCEEDED',
]);

const NON_TERMINAL_LABELS: Readonly<Record<string, string>> = {
  QUEUED: 'Queued',
  PENDING: 'Pending',
  RUNNING: 'Running',
  BLOCKED: 'Blocked',
  WAITING: 'Waiting',
  TERMINATING: 'Finishing',
};

/**
 * Maps a Databricks Jobs 2.2 run state and `termination_details.code` to a
 * single consistent plain-English label and semantic tone. Never returns raw
 * enum strings (callers keep the raw pair in a `title` attribute).
 */
export function formatRunStatus(state: string, result: string | null): RunStatusDisplay {
  if (state === 'TERMINATED') {
    if (!result) return { label: 'Unknown', tone: 'neutral' };
    if (result === 'SUCCESS') return { label: 'Succeeded', tone: 'good' };
    if (result === 'SUCCESS_WITH_FAILURES') return { label: 'Succeeded with failures', tone: 'warn' };
    if (result === 'USER_CANCELED') return { label: 'Canceled', tone: 'neutral' };
    if (result === 'CANCELED') return { label: 'Canceled by Databricks', tone: 'warn' };
    if (NOT_RUN_CODES.has(result)) return { label: 'Not run', tone: 'warn' };
    return { label: 'Failed', tone: 'bad' };
  }
  const nonTerminal = NON_TERMINAL_LABELS[state];
  if (nonTerminal) return { label: nonTerminal, tone: 'neutral' };
  return { label: 'Unknown', tone: 'neutral' };
}
