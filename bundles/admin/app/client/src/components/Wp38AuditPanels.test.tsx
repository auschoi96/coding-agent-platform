import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) {
      const testId = typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined;
      const cls = typeof rest.className === 'string' ? rest.className : undefined;
      if (tag === 'span') return <span data-testid={testId} className={cls}>{children}</span>;
      if (tag === 'table') return <table data-testid={testId} className={cls}>{children}</table>;
      if (tag === 'thead') return <thead data-testid={testId} className={cls}>{children}</thead>;
      if (tag === 'tbody') return <tbody data-testid={testId} className={cls}>{children}</tbody>;
      if (tag === 'tr') return <tr data-testid={testId} className={cls}>{children}</tr>;
      if (tag === 'th') return <th data-testid={testId} className={cls}>{children}</th>;
      if (tag === 'td') return <td data-testid={testId} className={cls}>{children}</td>;
      return <div data-testid={testId} className={cls}>{children}</div>;
    }
    return MockUi;
  };
  return {
    Badge: passthrough('span'),
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Table: passthrough('table'),
    TableBody: passthrough('tbody'),
    TableCell: passthrough('td'),
    TableHead: passthrough('th'),
    TableHeader: passthrough('thead'),
    TableRow: passthrough('tr'),
  };
});

import {
  IntegrityReviewIncompleteBadge,
  IntegrityReviewIncompleteCallout,
  ReviewProvenancePill,
  RolloutMissingnessCard,
  SampleManifestAuditPanel,
  SessionReviewAuditTable,
} from './Wp38AuditPanels';

describe('Wp38AuditPanels (WP3.8-lite client display spec §§1, 3, 4)', () => {
  it('§1.1 & §1.2: renders amber expired/awaiting badges, exact subtitle, and review provenance pill (hiding "none")', () => {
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
      <IntegrityReviewIncompleteCallout cardIncompleteKinds="expired_integrity_review" rung="incomplete" />
    );
    expect(calloutHtml).toContain(
      'Unreviewed integrity flag(s) passed the 7-day window. The run stays Incomplete (blocking baseline promotion and Change Approve) until a reviewer marks each item in Integrity Review and repairs the gate task.'
    );

    expect(renderToStaticMarkup(<ReviewProvenancePill provenance="none" />)).toBe('');

    const pillHtml = renderToStaticMarkup(<ReviewProvenancePill provenance="human=4,rule=2,expired=1,pending=3" />);
    expect(pillHtml).toContain('Review answers:');
    expect(pillHtml).toContain('4 human');
    expect(pillHtml).toContain('2 rule');
    expect(pillHtml).toContain('1 expired');
    expect(pillHtml).toContain('3 pending');
    expect(pillHtml).toContain('text-warning-foreground');
  });

  it('§3.1: renders sample manifest provenance summary, sorted rule labels, <=5% warning, and >5% diagnostic-only badge', () => {
    const warnHtml = renderToStaticMarkup(
      <SampleManifestAuditPanel
        manifest={{
          sampled: 20,
          answered_by_counts: { human: 17, rule: 2, unreviewed_expired: 1 },
          rule_no_breakdown: {
            'rule:touched_credentials': 1,
            'rule:mcp_live_service': 1,
          },
          expired_rate: 0.05,
        }}
      />
    );
    expect(warnHtml).toContain('Sample labels: 17 human · 2 objective rule (no) · 1 expired unreviewed (5.0%)');
    expect(warnHtml).toContain('1 of 20 sampled sessions (5.0%) expired unreviewed (excluded, never defaulted to no)');
    expect(warnHtml).toContain('Live MCP service call (excluded)');
    expect(warnHtml).toContain('Touched credentials / sensitive path (excluded)');
    expect(warnHtml.indexOf('rule:mcp_live_service')).toBeLessThan(warnHtml.indexOf('rule:touched_credentials'));
    expect(warnHtml).toContain('data-suppress-value-claim="false"');

    const diagHtml = renderToStaticMarkup(
      <SampleManifestAuditPanel
        manifest={{
          sampled: 20,
          answered_by_counts: { human: 18, rule: 0, unreviewed_expired: 2 },
          expired_rate: 0.1,
          diagnostic_only: true,
        }}
      />
    );
    expect(diagHtml).toContain('Diagnostic only (&gt;5% expired unreviewed)');
    expect(diagHtml).toContain('data-suppress-value-claim="true"');
  });

  it('§3.2: renders SessionReviewAuditTable with exact columns, provisional rule tag caveat, and Unreviewed (expired >7d)', () => {
    const html = renderToStaticMarkup(
      <SessionReviewAuditTable
        audit={{
          expiry_days: 7,
          totals_by_answered_by: { human: 8, rule: 3, expiry_default: 2, pending: 1 },
          by_question: {
            session_outcome: {
              total: 6,
              by_answered_by: { human: 4, rule: 0, expiry_default: 1, pending: 1 },
            },
            session_issue: {
              total: 8,
              by_answered_by: { human: 4, rule: 3, expiry_default: 1, pending: 0 },
              rule_unconfirmed: 2,
            },
          },
        }}
      />
    );
    expect(html).toContain('>Question<');
    expect(html).toContain('>Human<');
    expect(html).toContain('>Objective rule<');
    expect(html).toContain('>Expired (unreviewed)<');
    expect(html).toContain('>Pending<');
    expect(html).toContain('Provisional rule tag (unconfirmed by human)');
    expect(html).toContain('Unreviewed (expired &gt;7d)');
    expect(html).not.toContain('not_done');
  });

  it('§4: renders RolloutMissingnessCard for pending_review, inconclusive_missingness (never Confirmed), and eligible_for_confirmation with Manski bounds', () => {
    const pendingHtml = renderToStaticMarkup(
      <RolloutMissingnessCard
        missingness={{
          status: 'pending_review',
          can_confirm: false,
          reasons: ['pending review items remain'],
          max_arm_missing_rate: 0.1,
          observed_delta: null,
          manski_bounds: null,
          arms: {
            current: { sampled: 10, reviewed: 9, done: 6, pending: 1, unreviewed_expired: 0, missing_rate: 0.1 },
            candidate: { sampled: 10, reviewed: 9, done: 7, pending: 1, unreviewed_expired: 0, missing_rate: 0.1 },
          },
        }}
      />
    );
    expect(pendingHtml).toContain('Pending review');
    expect(pendingHtml).toContain('Wait for pending reviews before reading rollout verdict.');
    expect(pendingHtml).toContain('Current arm: 9/10 reviewed (10.0% missing; 0 expired)');
    expect(pendingHtml).toContain('Candidate arm: 9/10 reviewed (10.0% missing; 0 expired)');

    const incHtml = renderToStaticMarkup(
      <RolloutMissingnessCard
        missingness={{
          status: 'inconclusive_missingness',
          can_confirm: false,
          reasons: ['unbalanced arm missingness (10.0pp > 5pp cap: current 15.0% vs candidate 5.0%)'],
          max_arm_missing_rate: 0.15,
          observed_delta: 0.12,
          manski_bounds: [-0.04, 0.22],
          arms: {
            current: { sampled: 20, reviewed: 17, done: 10, pending: 0, unreviewed_expired: 3, missing_rate: 0.15 },
            candidate: { sampled: 20, reviewed: 19, done: 14, pending: 0, unreviewed_expired: 1, missing_rate: 0.05 },
          },
        }}
      />
    );
    expect(incHtml).toContain('Inconclusive (missingness)');
    expect(incHtml).not.toContain('Confirmed');
    expect(incHtml).toContain('unbalanced arm missingness (10.0pp &gt; 5pp cap: current 15.0% vs candidate 5.0%)');

    const okHtml = renderToStaticMarkup(
      <RolloutMissingnessCard
        missingness={{
          status: 'eligible_for_confirmation',
          can_confirm: true,
          reasons: [],
          max_arm_missing_rate: 0.05,
          observed_delta: 0.1,
          observed_ci: [0.02, 0.18],
          manski_bounds: [-0.01, 0.19],
          arms: {
            current: { sampled: 20, reviewed: 19, done: 11, pending: 0, unreviewed_expired: 1, missing_rate: 0.05 },
            candidate: { sampled: 20, reviewed: 20, done: 14, pending: 0, unreviewed_expired: 0, missing_rate: 0 },
          },
        }}
      />
    );
    expect(okHtml).toContain('Observed Δ = +10.0 points [+2.0, +18.0]');
    expect(okHtml).toContain('Manski worst-case bounds: [-1.0, +19.0] points');
  });
});
