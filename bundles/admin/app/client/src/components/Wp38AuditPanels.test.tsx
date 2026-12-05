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
  IntegrityReviewIncompleteBadge,
  IntegrityReviewIncompleteCallout,
  ReviewProvenancePill,
} from './Wp38AuditPanels';

describe('Wp38AuditPanels (WP3.8-lite §1 live badges & provenance pill)', () => {
  it('§1.1: renders amber expired/awaiting badges and exact expired subtitle (never red Broken, never green Safe/Better)', () => {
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
  });

  it('§1.2 + kit §7: renders ReviewProvenancePill with separate spans (no "·" joins), hides "none", and highlights expired > 0 in amber', () => {
    expect(renderToStaticMarkup(<ReviewProvenancePill provenance="none" />)).toBe('');

    const pillHtml = renderToStaticMarkup(<ReviewProvenancePill provenance="human=4,rule=2,expired=1,pending=3" />);
    expect(pillHtml).toContain('Review answers:');
    expect(pillHtml).toContain('<span>4 human</span>');
    expect(pillHtml).toContain('<span>2 rule</span>');
    expect(pillHtml).toContain('1 expired');
    expect(pillHtml).toContain('<span>3 pending</span>');
    expect(pillHtml).toContain('text-warning-foreground');
    expect(pillHtml).not.toContain('·');
  });
});
