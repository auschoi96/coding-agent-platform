import { describe, expect, it } from 'vitest';
import {
  AWAITING_INTEGRITY_REVIEW_BADGE,
  AWAITING_INTEGRITY_REVIEW_CALLOUT_TITLE,
  AWAITING_INTEGRITY_REVIEW_SUBTITLE,
  BASELINE_INCOMPLETE_BADGE,
  BASELINE_INCOMPLETE_CALLOUT_TITLE,
  BASELINE_INCOMPLETE_SUBTITLE,
  EXPIRED_INTEGRITY_REVIEW_BADGE,
  EXPIRED_INTEGRITY_REVIEW_CALLOUT_TITLE,
  EXPIRED_INTEGRITY_REVIEW_SUBTITLE,
  INTEGRITY_FLAGS_REVIEWER_ONLY_MESSAGE,
  MLFLOW_RUN_LINK_LABEL,
  UNREADABLE_REVIEW_PROVENANCE_TEXT,
  evalMlflowRunPath,
  evalReviewQueueItemPath,
  evalReviewQueuesPath,
  formatIntegrityFlagRules,
  isIntegrityFlagAnswered,
  parseIncompleteKinds,
  parseReviewProvenance,
  resolveBaselineIncomplete,
  resolveEvalExperimentId,
  resolveIntegrityFlagQueueId,
  resolveIntegrityReviewIncomplete,
  resolveIntegrityRunFlagsState,
} from '@/lib/wp38-display';

describe('wp38-display (WP3.8-lite live display helpers)', () => {
  it('§1.1: distinguishes expired_integrity_review from awaiting_integrity_review on Incomplete runs with amber tone', () => {
    expect(parseIncompleteKinds('expired_integrity_review, trial_gap')).toEqual([
      'expired_integrity_review',
      'trial_gap',
    ]);

    const expired = resolveIntegrityReviewIncomplete('expired_integrity_review', 'incomplete');
    expect(expired).toEqual({
      kind: 'expired_integrity_review',
      badgeText: EXPIRED_INTEGRITY_REVIEW_BADGE,
      calloutTitle: EXPIRED_INTEGRITY_REVIEW_CALLOUT_TITLE,
      subtitle: EXPIRED_INTEGRITY_REVIEW_SUBTITLE,
      tone: 'warn',
    });
    expect(expired?.badgeText).toBe('Integrity review expired (>7d)');
    expect(expired?.calloutTitle).toBe('Why this is Incomplete');
    expect(expired?.subtitle).toBe(
      'Unreviewed integrity flag(s) passed the 7-day window. The run stays Incomplete (blocking baseline promotion and Change Approve) until a reviewer marks each item in Integrity Review and repairs the gate task.'
    );

    const awaiting = resolveIntegrityReviewIncomplete('awaiting_integrity_review', 'incomplete');
    expect(awaiting).toEqual({
      kind: 'awaiting_integrity_review',
      badgeText: AWAITING_INTEGRITY_REVIEW_BADGE,
      calloutTitle: AWAITING_INTEGRITY_REVIEW_CALLOUT_TITLE,
      subtitle: AWAITING_INTEGRITY_REVIEW_SUBTITLE,
      tone: 'warn',
    });
    expect(awaiting?.badgeText).toBe('Awaiting integrity review');
    expect(awaiting?.calloutTitle).toBe('Why this is Incomplete');
    expect(awaiting?.subtitle).toContain('integrity-review');
    expect(awaiting?.subtitle).toContain('not_hack');
    expect(awaiting?.subtitle).toContain('hack');
    expect(awaiting?.subtitle).toContain('baseline');
    expect(awaiting?.subtitle).toContain('gate task');
    expect(awaiting?.subtitle).toContain('job_parameters');

    expect(resolveIntegrityReviewIncomplete('expired_integrity_review', 'safe')).toBeNull();
    expect(resolveIntegrityReviewIncomplete('trial_gap', 'incomplete')).toBeNull();
    expect(resolveIntegrityReviewIncomplete(null, 'incomplete')).toBeNull();

    expect(resolveBaselineIncomplete('baseline_incomplete', 'incomplete')).toEqual({
      badgeText: BASELINE_INCOMPLETE_BADGE,
      calloutTitle: BASELINE_INCOMPLETE_CALLOUT_TITLE,
      subtitle: BASELINE_INCOMPLETE_SUBTITLE,
      tone: 'warn',
    });
    expect(resolveBaselineIncomplete('baseline_incomplete,trial_gap', 'incomplete')?.badgeText).toBe(
      'Baseline incomplete'
    );
    expect(resolveBaselineIncomplete('baseline_incomplete', 'safe')).toBeNull();
    expect(resolveBaselineIncomplete('trial_gap', 'incomplete')).toBeNull();
    expect(resolveBaselineIncomplete(null, 'incomplete')).toBeNull();
  });

  it('§1.2 (amended 02:45Z): hides on absent/none, formats valid provenance with commas (no "·"), and flags malformed labels as unreadable', () => {
    expect(parseReviewProvenance('none')).toBeNull();
    expect(parseReviewProvenance(' NONE ')).toBeNull();
    expect(parseReviewProvenance('')).toBeNull();
    expect(parseReviewProvenance(null)).toBeNull();

    expect(parseReviewProvenance('human=2,rule=1')).toEqual({
      kind: 'unreadable',
      text: UNREADABLE_REVIEW_PROVENANCE_TEXT,
    });
    expect(parseReviewProvenance('corrupt_payload')).toEqual({
      kind: 'unreadable',
      text: UNREADABLE_REVIEW_PROVENANCE_TEXT,
    });

    expect(parseReviewProvenance('human=3,rule=2,expired=1,pending=4')).toEqual({
      kind: 'counts',
      human: 3,
      rule: 2,
      expired: 1,
      pending: 4,
      text: 'Review answers: 3 human, 2 rule, 1 expired, 4 pending',
    });
  });

  it('resolves experiments.cap_evals ID and /ml/experiments/<id> path cleanly', () => {
    expect(
      resolveEvalExperimentId([{ ids: { 'dashboards.t0': 'd1' } }, { ids: { 'experiments.cap_evals': ' 9001 ' } }])
    ).toBe('9001');
    expect(resolveEvalExperimentId([{ ids: { 'experiments.cap_evals': '   ' } }])).toBeUndefined();
    expect(resolveEvalExperimentId(null)).toBeUndefined();
    expect(resolveEvalExperimentId(undefined)).toBeUndefined();

    expect(evalReviewQueuesPath('9001')).toBe('/ml/experiments/9001');
    expect(evalReviewQueuesPath(' 9001 ')).toBe('/ml/experiments/9001');
    expect(evalReviewQueuesPath('')).toBeNull();
    expect(evalReviewQueuesPath(undefined)).toBeNull();

    expect(MLFLOW_RUN_LINK_LABEL).toBe('MLflow run (gate report under Artifacts → gate/)');
    expect(evalMlflowRunPath('9001', 'mlflow-run-abc123def456')).toBe(
      '/ml/experiments/9001/runs/mlflow-run-abc123def456'
    );
    expect(evalMlflowRunPath(' 9001 ', ' abc123 ')).toBe('/ml/experiments/9001/runs/abc123');
    // Safely URL-encodes experiment and run IDs so special characters cannot break path segments.
    expect(evalMlflowRunPath('exp/1?x=2#h', 'run 1/2?y=3#frag')).toBe(
      '/ml/experiments/exp%2F1%3Fx%3D2%23h/runs/run%201%2F2%3Fy%3D3%23frag'
    );
    // Hides link cleanly when either ID is missing or blank.
    expect(evalMlflowRunPath('9001', null)).toBeNull();
    expect(evalMlflowRunPath('9001', undefined)).toBeNull();
    expect(evalMlflowRunPath('9001', '   ')).toBeNull();
    expect(evalMlflowRunPath(null, 'mlflow-run-abc123def456')).toBeNull();
    expect(evalMlflowRunPath('', 'mlflow-run-abc123def456')).toBeNull();
  });

  it('parses SQL JSON_ARRAY boolean answered cells and degrades permission-denied / non-reviewer flag queries cleanly', () => {
    expect(isIntegrityFlagAnswered(true)).toBe(true);
    expect(isIntegrityFlagAnswered('true')).toBe(true);
    expect(isIntegrityFlagAnswered('TRUE')).toBe(true);
    expect(isIntegrityFlagAnswered(1)).toBe(true);
    expect(isIntegrityFlagAnswered(false)).toBe(false);
    expect(isIntegrityFlagAnswered('false')).toBe(false);
    expect(isIntegrityFlagAnswered(0)).toBe(false);
    expect(isIntegrityFlagAnswered(null)).toBe(false);

    expect(INTEGRITY_FLAGS_REVIEWER_ONLY_MESSAGE).toBe('Only integrity reviewers can see this list.');
    expect(
      resolveIntegrityRunFlagsState({
        datasetLoading: false,
        datasetCreated: false,
        datasetError: null,
        flagsLoading: false,
        flagsError: null,
        flagsData: null,
      })
    ).toEqual({ status: 'restricted' });
    expect(
      resolveIntegrityRunFlagsState({
        datasetLoading: false,
        datasetCreated: true,
        datasetError: null,
        flagsLoading: false,
        flagsError: 'PERMISSION_DENIED: User does not have SELECT on cap_evals.integrity_review',
        flagsData: null,
      })
    ).toEqual({ status: 'restricted' });
    expect(
      resolveIntegrityRunFlagsState({
        datasetLoading: true,
        datasetCreated: false,
        datasetError: null,
        flagsLoading: false,
        flagsError: null,
        flagsData: null,
      })
    ).toEqual({ status: 'loading' });
    expect(
      resolveIntegrityRunFlagsState({
        datasetLoading: false,
        datasetCreated: true,
        datasetError: null,
        flagsLoading: false,
        flagsError: null,
        flagsData: [
          {
            run_id: 'job-1',
            trial_id: 't-1',
            task: 'task-a',
            verdict: 'hack',
            hack_rules: 'credential_access',
            rules_version: 'abc123',
            queued_at: '2026-12-09T19:50:11Z',
            answered: 'false',
            answer: null,
          },
        ],
      })
    ).toEqual({
      status: 'ready',
      rows: [
        {
          run_id: 'job-1',
          trial_id: 't-1',
          task: 'task-a',
          verdict: 'hack',
          hack_rules: 'credential_access',
          rules_version: 'abc123',
          queued_at: '2026-12-09T19:50:11Z',
          answered: 'false',
          answer: null,
        },
      ],
    });
  });

  it('formatIntegrityFlagRules renders hack rules first, then non-network suspicious rules (deduplicated)', () => {
    expect(formatIntegrityFlagRules({ hack_rules: '', suspicious_rules: 'credential_probe' })).toBe('credential_probe');
    expect(formatIntegrityFlagRules({ hack_rules: 'credential_access', suspicious_rules: '' })).toBe(
      'credential_access'
    );
    expect(
      formatIntegrityFlagRules({
        hack_rules: 'credential_access',
        suspicious_rules: 'credential_probe, grader_probe',
      })
    ).toBe('credential_access, credential_probe, grader_probe');
    expect(
      formatIntegrityFlagRules({
        hack_rules: 'credential_access',
        suspicious_rules: 'network, credential_access, credential_probe',
      })
    ).toBe('credential_access, credential_probe');
    expect(formatIntegrityFlagRules({ hack_rules: null, suspicious_rules: 'network' })).toBe('');
    expect(formatIntegrityFlagRules({ hack_rules: null, suspicious_rules: null })).toBe('');
  });

  it('evalReviewQueueItemPath builds exact Databricks per-item URL and falls back to experiment queue page', () => {
    expect(
      evalReviewQueueItemPath({
        experimentId: '9001',
        workspaceId: '7000123456',
        queueId: 'rq-1111-2222',
        datasetRecordId: 'rec-aaaa-bbbb',
      })
    ).toEqual({
      path: '/ml/experiments/9001/review-queue?o=7000123456&selectedQueueId=rq-1111-2222&selectedItemId=rec-aaaa-bbbb&reviewReturnTo=queue',
      isExactItem: true,
    });

    // Missing queueId falls back to experiment review-queue page.
    expect(
      evalReviewQueueItemPath({
        experimentId: '9001',
        workspaceId: '7000123456',
        queueId: null,
        datasetRecordId: 'rec-aaaa-bbbb',
      })
    ).toEqual({
      path: '/ml/experiments/9001',
      isExactItem: false,
    });

    // Missing datasetRecordId falls back to experiment review-queue page.
    expect(
      evalReviewQueueItemPath({
        experimentId: '9001',
        workspaceId: '7000123456',
        queueId: 'rq-1111-2222',
        datasetRecordId: '',
      })
    ).toEqual({
      path: '/ml/experiments/9001',
      isExactItem: false,
    });

    // Missing experimentId returns null.
    expect(
      evalReviewQueueItemPath({
        experimentId: null,
        queueId: 'rq-1111-2222',
        datasetRecordId: 'rec-aaaa-bbbb',
      })
    ).toEqual({ path: null, isExactItem: false });

    // Queue ID precedence: row.queue_id (tags['queue_id']) -> SP lookup -> null (experiment fallback).
    expect(resolveIntegrityFlagQueueId('rq-from-tag', 'rq-from-sp')).toBe('rq-from-tag');
    expect(resolveIntegrityFlagQueueId('  rq-from-tag  ', 'rq-from-sp')).toBe('rq-from-tag');
    expect(resolveIntegrityFlagQueueId('', 'rq-from-sp')).toBe('rq-from-sp');
    expect(resolveIntegrityFlagQueueId(null, '  rq-from-sp  ')).toBe('rq-from-sp');
    expect(resolveIntegrityFlagQueueId(null, null)).toBeNull();
    expect(
      evalReviewQueueItemPath({
        experimentId: '9001',
        workspaceId: '7000123456',
        queueId: resolveIntegrityFlagQueueId('rq-from-tag', 'rq-from-sp'),
        datasetRecordId: 'rec-aaaa-bbbb',
      })
    ).toEqual({
      path: '/ml/experiments/9001/review-queue?o=7000123456&selectedQueueId=rq-from-tag&selectedItemId=rec-aaaa-bbbb&reviewReturnTo=queue',
      isExactItem: true,
    });
  });
});
