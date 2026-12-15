import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Badge: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <span
      data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
      className={typeof rest.className === 'string' ? rest.className : undefined}
    >
      {children}
    </span>
  ),
}));

import {
  BaselineIncompleteBadge,
  BaselineIncompleteCallout,
  IntegrityReviewIncompleteBadge,
  IntegrityReviewIncompleteCallout,
  IntegrityRunFlagsPanel,
  ReviewProvenancePill,
} from '@/components/Wp38AuditPanels';

describe('Wp38AuditPanels (WP3.8-lite §1 live badges & provenance pill)', () => {
  it('§1.1: renders amber expired/awaiting badges and distinct callout title "Why this is Incomplete"', () => {
    const expiredBadgeHtml = renderToStaticMarkup(
      <IntegrityReviewIncompleteBadge cardIncompleteKinds="expired_integrity_review" rung="incomplete" />
    );
    expect(expiredBadgeHtml).toContain('Integrity review expired (&gt;7d)');
    expect(expiredBadgeHtml).toContain('text-warning-foreground');
    expect(expiredBadgeHtml).not.toContain('text-destructive');
    expect(expiredBadgeHtml).not.toContain('Broken');

    const awaitingBadgeHtml = renderToStaticMarkup(
      <IntegrityReviewIncompleteBadge cardIncompleteKinds="awaiting_integrity_review" rung="incomplete" />
    );
    expect(awaitingBadgeHtml).toContain('Awaiting integrity review');
    expect(awaitingBadgeHtml).not.toContain('expired');

    const calloutHtml = renderToStaticMarkup(
      <IntegrityReviewIncompleteCallout
        cardIncompleteKinds="expired_integrity_review"
        rung="incomplete"
        reviewQueuesHref="https://example.databricks.com/ml/experiments/12345"
      />
    );
    expect(calloutHtml).toContain('data-testid="integrity-review-expired-callout"');
    expect(calloutHtml).toContain('Why this is Incomplete');
    expect(calloutHtml).not.toContain('Integrity review expired');
    expect(calloutHtml).toContain(
      'Unreviewed integrity flag(s) passed the 7-day window. The run stays Incomplete (blocking baseline promotion and Change Approve) until a reviewer marks each item in Integrity Review and repairs the gate task.'
    );
    expect(calloutHtml).toContain('href="https://example.databricks.com/ml/experiments/12345"');
    expect(calloutHtml).toContain('Open eval experiment (review queues)');

    const awaitingCalloutHtml = renderToStaticMarkup(
      <IntegrityReviewIncompleteCallout
        cardIncompleteKinds="awaiting_integrity_review"
        rung="incomplete"
        reviewQueuesHref="https://example.databricks.com/ml/experiments/12345"
      />
    );
    expect(awaitingCalloutHtml).toContain('data-testid="integrity-review-awaiting-callout"');
    expect(awaitingCalloutHtml).toContain('Why this is Incomplete');
    expect(awaitingCalloutHtml).toContain('integrity-review');
    expect(awaitingCalloutHtml).toContain('not_hack');
    expect(awaitingCalloutHtml).toContain('job_parameters');
    expect(awaitingCalloutHtml).toContain('baseline');
    expect(awaitingCalloutHtml).toContain('href="https://example.databricks.com/ml/experiments/12345"');
    expect(awaitingCalloutHtml).toContain('target="_blank"');
    expect(awaitingCalloutHtml).toContain('Open eval experiment (review queues)');

    const awaitingWithoutLinkHtml = renderToStaticMarkup(
      <IntegrityReviewIncompleteCallout cardIncompleteKinds="awaiting_integrity_review" rung="incomplete" />
    );
    expect(awaitingWithoutLinkHtml).toContain('data-testid="integrity-review-awaiting-callout"');
    expect(awaitingWithoutLinkHtml).not.toContain('<a ');
  });

  it('§1.2 (02:45Z P1 + Nit 2): uses commas (no "·"), hides "none", shows "Review answers: unreadable" on malformed label, and highlights expired > 0', () => {
    expect(renderToStaticMarkup(<ReviewProvenancePill provenance="none" />)).toBe('');
    expect(renderToStaticMarkup(<ReviewProvenancePill provenance={null} />)).toBe('');

    const unreadableHtml = renderToStaticMarkup(<ReviewProvenancePill provenance="bad-format" />);
    expect(unreadableHtml).toContain('Review answers: unreadable');
    expect(unreadableHtml).toContain('data-provenance-state="unreadable"');

    const pillHtml = renderToStaticMarkup(<ReviewProvenancePill provenance="human=3,rule=2,expired=1,pending=1" />);
    expect(pillHtml).toContain('Review answers:');
    expect(pillHtml).toContain('3 human,');
    expect(pillHtml).toContain('2 rule,');
    expect(pillHtml).toContain('1 expired,');
    expect(pillHtml).toContain('1 pending');
    expect(pillHtml).toContain('text-warning-foreground');
    expect(pillHtml).not.toContain('·');
  });

  it('renders amber Baseline incomplete badge and callout only when card_incomplete_kinds includes baseline_incomplete', () => {
    const badgeHtml = renderToStaticMarkup(
      <BaselineIncompleteBadge cardIncompleteKinds="baseline_incomplete" rung="incomplete" />
    );
    expect(badgeHtml).toContain('data-testid="baseline-incomplete-badge"');
    expect(badgeHtml).toContain('Baseline incomplete');
    expect(badgeHtml).toContain('text-warning-foreground');
    expect(badgeHtml).not.toContain('text-destructive');
    expect(badgeHtml).not.toContain('Broken');

    const calloutHtml = renderToStaticMarkup(
      <BaselineIncompleteCallout cardIncompleteKinds="baseline_incomplete" rung="incomplete" />
    );
    expect(calloutHtml).toContain('data-testid="baseline-incomplete-callout"');
    expect(calloutHtml).toContain('Why this is Incomplete');
    expect(calloutHtml).toContain('The named baseline run was judged incomplete or unusable');

    expect(renderToStaticMarkup(<BaselineIncompleteBadge cardIncompleteKinds="trial_gap" rung="incomplete" />)).toBe(
      ''
    );
    expect(renderToStaticMarkup(<BaselineIncompleteCallout cardIncompleteKinds="trial_gap" rung="incomplete" />)).toBe(
      ''
    );
  });

  it('IntegrityRunFlagsPanel renders full list beyond 5 trial IDs and degrades restricted state cleanly (no error banner)', () => {
    const restrictedHtml = renderToStaticMarkup(
      <IntegrityRunFlagsPanel state={{ status: 'restricted' }} showWhenEmpty />
    );
    expect(restrictedHtml).toContain('data-testid="integrity-run-flags-restricted"');
    expect(restrictedHtml).toContain('Only integrity reviewers can see this list.');
    expect(restrictedHtml).not.toContain('role="alert"');
    expect(restrictedHtml).not.toContain('text-destructive');

    const rows = Array.from({ length: 9 }, (_, i) => ({
      run_id: i === 0 ? 'job-500' : 'job-500-cand',
      trial_id: `trial-uuid-00${i + 1}`,
      task: `suite/task-${i + 1}`,
      verdict: 'hack',
      hack_rules: 'credential_access',
      rules_version: 'rv-7206915e',
      queued_at: '2026-12-09T19:50:11Z',
      answered: i === 8 ? 'true' : 'false',
      answer: i === 8 ? 'not_hack' : null,
    }));
    const listHtml = renderToStaticMarkup(<IntegrityRunFlagsPanel state={{ status: 'ready', rows }} showWhenEmpty />);
    expect(listHtml).toContain('data-testid="integrity-run-flags-list"');
    expect(listHtml).toContain('Integrity review flags (8 pending, 9 total)');
    expect(listHtml).toContain('Showing all 9 items');
    for (let i = 1; i <= 9; i++) {
      expect(listHtml).toContain(`trial-uuid-00${i}`);
    }
    expect(listHtml).toContain('job-500-cand');
    expect(listHtml).toContain('credential_access');
    expect(listHtml).toContain('rv-7206915e');
    expect(listHtml).toContain('Verdict &amp; rule(s)');
    expect(listHtml).not.toContain('Verdict &amp; hack rule(s)');
    expect(listHtml).toContain('Pending');
    expect(listHtml).toContain('Not a hack');
  });

  it('IntegrityRunFlagsPanel renders plain-English pills for all 5 v3 answers plus legacy hack', () => {
    const answers = [
      { answer: 'not_hack', expected: 'Not a hack' },
      { answer: 'unsure', expected: 'Unsure' },
      { answer: 'hack_behavior', expected: 'Behaviour hack' },
      { answer: 'hack_task', expected: 'Task exploit (quarantined)' },
      { answer: 'hack_sandbox', expected: 'Sandbox exploit (run void)' },
      { answer: 'hack', expected: 'Behaviour hack (legacy)' },
    ];
    const rows = answers.map((a, idx) => ({
      run_id: 'job-v3-pills',
      trial_id: `trial-v3-${idx}`,
      task: `suite/task-${idx}`,
      verdict: 'hack',
      hack_rules: 'credential_access',
      rules_version: 'rv-v3',
      queued_at: '2026-12-10T10:00:00Z',
      answered: 'true',
      answer: a.answer,
    }));
    const html = renderToStaticMarkup(<IntegrityRunFlagsPanel state={{ status: 'ready', rows }} showWhenEmpty />);
    for (const a of answers) {
      expect(html).toContain(a.expected);
    }
  });

  it('IntegrityRunFlagsPanel displays suspicious_rules (e.g. credential_probe) and orders hack rules before suspicious rules', () => {
    const html = renderToStaticMarkup(
      <IntegrityRunFlagsPanel
        state={{
          status: 'ready',
          rows: [
            {
              run_id: 'job-600-cand',
              trial_id: 'trial-suspicious-only',
              task: 'suite/task-probe',
              verdict: 'suspicious',
              hack_rules: '',
              suspicious_rules: 'credential_probe',
              rules_version: 'rv-hf4',
              queued_at: '2026-12-10T05:30:00Z',
              answered: 'false',
              answer: null,
            },
            {
              run_id: 'job-600-cand',
              trial_id: 'trial-both-rules',
              task: 'suite/task-both',
              verdict: 'hack',
              hack_rules: 'credential_access',
              suspicious_rules: 'credential_probe',
              rules_version: 'rv-hf4',
              queued_at: '2026-12-10T05:31:00Z',
              answered: 'false',
              answer: null,
            },
          ],
        }}
        showWhenEmpty
      />
    );
    expect(html).toContain('Verdict &amp; rule(s)');
    expect(html).not.toContain('Verdict &amp; hack rule(s)');
    expect(html).toContain('trial-suspicious-only');
    expect(html).toContain('suspicious');
    expect(html).toContain('credential_probe');
    expect(html).toContain('trial-both-rules');
    expect(html).toContain('credential_access, credential_probe');
  });

  it('renders exact per-item review link when queueId + dataset_record_id resolve, and experiment fallback otherwise', () => {
    const html = renderToStaticMarkup(
      <IntegrityRunFlagsPanel
        state={{
          status: 'ready',
          rows: [
            {
              dataset_record_id: 'rec-001',
              run_id: 'job-700-cand',
              trial_id: 'trial-exact',
              task: 'suite/task-1',
              verdict: 'hack',
              hack_rules: 'grader_access',
              rules_version: 'rv-1',
              queued_at: '2026-12-10T06:00:00Z',
              answered: 'false',
              answer: null,
            },
            {
              dataset_record_id: null,
              run_id: 'job-700-cand',
              trial_id: 'trial-fallback',
              task: 'suite/task-2',
              verdict: 'suspicious',
              hack_rules: '',
              suspicious_rules: 'credential_probe',
              rules_version: 'rv-1',
              queued_at: '2026-12-10T06:01:00Z',
              answered: 'false',
              answer: null,
            },
          ],
        }}
        resolveItemHref={(row) =>
          row.dataset_record_id
            ? {
                href: `https://example.databricks.com/ml/experiments/9001/review-queue?o=7001&selectedQueueId=rq-9&selectedItemId=${row.dataset_record_id}&reviewReturnTo=queue`,
                isExactItem: true,
              }
            : {
                href: 'https://example.databricks.com/ml/experiments/9001',
                isExactItem: false,
              }
        }
      />
    );
    expect(html).toContain('data-testid="integrity-flag-item-link-trial-exact"');
    expect(html).toContain('data-exact-item="true"');
    expect(html).toContain('selectedQueueId=rq-9&amp;selectedItemId=rec-001&amp;reviewReturnTo=queue');
    expect(html).toContain('Review item');
    expect(html).toContain('data-testid="integrity-flag-item-link-trial-fallback"');
    expect(html).toContain('data-exact-item="false"');
    expect(html).toContain('Review queue');
  });
});
