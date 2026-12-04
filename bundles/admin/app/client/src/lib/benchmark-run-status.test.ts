import { describe, expect, it } from 'vitest';
import {
  formatRunEndedMessage,
  formatRunStatus,
  TERMINATION_CODE_DISPLAY,
  type RunStatusDisplay,
} from './benchmark-run-status';

// Exhaustive list of all 25 Jobs 2.2 TerminationCodeCode members from @databricks/sdk-experimental 0.17.0
// plus BREAKING_CHANGE and an unmapped future code.
const ALL_SDK_TERMINATION_CODES: ReadonlyArray<readonly [string, RunStatusDisplay]> = [
  ['SUCCESS', { label: 'Succeeded', tone: 'good' }],
  ['SUCCESS_WITH_FAILURES', { label: 'Succeeded with failures', tone: 'warn' }],
  ['USER_CANCELED', { label: 'Canceled', tone: 'neutral' }],
  ['CANCELED', { label: 'Canceled by Databricks', tone: 'warn' }],
  ['SKIPPED', { label: 'Not run', tone: 'warn' }],
  ['DISABLED', { label: 'Not run', tone: 'warn' }],
  ['MAX_JOB_QUEUE_SIZE_EXCEEDED', { label: 'Not run', tone: 'warn' }],
  ['WORKSPACE_RUN_LIMIT_EXCEEDED', { label: 'Not run', tone: 'warn' }],
  ['MAX_CONCURRENT_RUNS_EXCEEDED', { label: 'Not run', tone: 'warn' }],
  ['BUDGET_POLICY_LIMIT_EXCEEDED', { label: 'Failed', tone: 'bad' }],
  ['CLOUD_FAILURE', { label: 'Failed', tone: 'bad' }],
  ['CLUSTER_ERROR', { label: 'Failed', tone: 'bad' }],
  ['CLUSTER_REQUEST_LIMIT_EXCEEDED', { label: 'Failed', tone: 'bad' }],
  ['DRIVER_ERROR', { label: 'Failed', tone: 'bad' }],
  ['FEATURE_DISABLED', { label: 'Failed', tone: 'bad' }],
  ['INTERNAL_ERROR', { label: 'Failed', tone: 'bad' }],
  ['INVALID_CLUSTER_REQUEST', { label: 'Failed', tone: 'bad' }],
  ['INVALID_RUN_CONFIGURATION', { label: 'Failed', tone: 'bad' }],
  ['LIBRARY_INSTALLATION_ERROR', { label: 'Failed', tone: 'bad' }],
  ['MAX_SPARK_CONTEXTS_EXCEEDED', { label: 'Failed', tone: 'bad' }],
  ['REPOSITORY_CHECKOUT_FAILED', { label: 'Failed', tone: 'bad' }],
  ['RESOURCE_NOT_FOUND', { label: 'Failed', tone: 'bad' }],
  ['RUN_EXECUTION_ERROR', { label: 'Failed', tone: 'bad' }],
  ['STORAGE_ACCESS_ERROR', { label: 'Failed', tone: 'bad' }],
  ['UNAUTHORIZED_ERROR', { label: 'Failed', tone: 'bad' }],
];

describe('formatRunStatus (Jobs 2.2 label + tone table)', () => {
  it('maps all 25 SDK TerminationCodeCode values to exact label and tone, and unknown runtime codes to Unknown (neutral)', () => {
    expect(ALL_SDK_TERMINATION_CODES).toHaveLength(25);
    expect(Object.keys(TERMINATION_CODE_DISPLAY).sort()).toEqual(
      ALL_SDK_TERMINATION_CODES.map(([code]) => code).sort()
    );

    const cases: ReadonlyArray<readonly [string, RunStatusDisplay]> = [
      ...ALL_SDK_TERMINATION_CODES,
      ['BREAKING_CHANGE', { label: 'Unknown', tone: 'neutral' }],
      ['SOME_FUTURE_TERMINATION_CODE', { label: 'Unknown', tone: 'neutral' }],
    ];

    for (const [code, expected] of cases) {
      const actual = formatRunStatus('TERMINATED', code);
      expect(actual, `TERMINATED + ${code}`).toEqual(expected);
      expect(actual.label).not.toContain('·');
      expect(actual.label).not.toMatch(/\b[A-Z]{2,}(?:_[A-Z0-9]+)*\b/);
    }
  });

  it('maps TERMINATED with null/empty code to Unknown (neutral), never Failed', () => {
    expect(formatRunStatus('TERMINATED', null)).toEqual({ label: 'Unknown', tone: 'neutral' });
    expect(formatRunStatus('TERMINATED', '')).toEqual({ label: 'Unknown', tone: 'neutral' });
  });

  it('maps all non-terminal states to plain labels with warn tone and unmapped states to Unknown (neutral)', () => {
    const nonTerminal: ReadonlyArray<readonly [string, string]> = [
      ['QUEUED', 'Queued'],
      ['PENDING', 'Pending'],
      ['RUNNING', 'Running'],
      ['BLOCKED', 'Blocked'],
      ['WAITING', 'Waiting'],
      ['TERMINATING', 'Finishing'],
    ];
    for (const [state, label] of nonTerminal) {
      expect(formatRunStatus(state, null), state).toEqual({ label, tone: 'warn' });
    }
    expect(formatRunStatus('FUTURE_STATE', 'SOME_CODE')).toEqual({ label: 'Unknown', tone: 'neutral' });
  });

  it('formats fallback job-ended error messages with plain label and raw code in parentheses', () => {
    expect(formatRunEndedMessage('cap-benchmark-intake', 'TERMINATED', 'RUN_EXECUTION_ERROR')).toBe(
      'cap-benchmark-intake ended: Failed (RUN_EXECUTION_ERROR)'
    );
    expect(formatRunEndedMessage('cap-benchmark-intake', 'TERMINATED', 'SKIPPED')).toBe(
      'cap-benchmark-intake ended: Not run (SKIPPED)'
    );
    expect(formatRunEndedMessage('cap-benchmark-intake', 'TERMINATED', 'CANCELED')).toBe(
      'cap-benchmark-intake ended: Canceled by Databricks (CANCELED)'
    );
    expect(formatRunEndedMessage('cap-benchmark-intake', 'TERMINATED', null)).toBe(
      'cap-benchmark-intake ended: Unknown (TERMINATED)'
    );
  });
});
