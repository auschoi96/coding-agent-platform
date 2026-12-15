import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => {
  const Badge = ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <span
      data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
      className={typeof rest.className === 'string' ? rest.className : undefined}
    >
      {children}
    </span>
  );
  return { Badge };
});

import { McpReplayIncompleteBadge, McpReplayPanel } from '@/components/McpReplayPanel';

describe('McpReplayPanel & McpReplayIncompleteBadge (design-E8 v3.9 §1b + 4c 10:13Z/10:37Z)', () => {
  it('renders nothing when absent or "none"', () => {
    expect(renderToStaticMarkup(<McpReplayPanel cardMcpReplay={null} rung="safe" />)).toBe('');
    expect(renderToStaticMarkup(<McpReplayPanel cardMcpReplay="none" rung="safe" />)).toBe('');
    expect(renderToStaticMarkup(<McpReplayIncompleteBadge cardMcpReplay={null} rung="incomplete" />)).toBe('');
  });

  it('renders ok replay diagnostics with derived rates (S4), fractional gap as points (Decision #2), plain source= with plain words & NO trust icon, no rule=v1, plain-sentence clean_verdict, and zero candidate/improved framing', () => {
    const label =
      'status=ok;rule=v1;source=echo;arms=skill:notes@v2:1/20(0.05),baseline_arm:2/20(0.90);gap=0.12;p=0.500;fail_with_miss=skill:notes@v2:0/1,baseline_arm:1/2;fail_no_miss=skill:notes@v2:3/19,baseline_arm:2/18;clean_tasks=17/20;clean_verdict=better;escape_rows=0';
    const html = renderToStaticMarkup(<McpReplayPanel cardMcpReplay={label} rung="better" verdictLabel="Better" />);

    // Plain source= with plain words and zero SVG/trust icons; raw rule=v1 omitted
    expect(html).toContain('source=echo');
    expect(html).toContain('echoed from the agent&#x27;s own transcript');
    expect(html).not.toContain('rule=v1');
    expect(html).not.toContain('<svg');

    // S4: 2/20 renders as 10.0% (never 90.0%); Decision #2: gap=0.12 renders as "12 points"
    expect(html).toContain('skill:notes@v2: 1/20 (5.0%)');
    expect(html).toContain('baseline_arm: 2/20 (10.0%)');
    expect(html).not.toContain('90.0%');
    expect(html).toContain('12 points');
    expect(html).toContain('Diagnostic counts only — unmatched rates are not pass or fail.');
    expect(html).not.toMatch(/\bcandidate\b/i);
    expect(html).not.toMatch(/\bimproved\b/i);

    // clean_verdict is a plain sentence with NO badge/chip and NO green/red color class
    expect(html).toContain(
      '<p class="text-muted-foreground leading-relaxed" data-testid="mcp-replay-clean-verdict">On clean tasks (17 of 20 with zero unmatched calls in both setups), the paired check reads Better.</p>'
    );
    expect(html).not.toContain('bg-success');
    expect(html).not.toContain('bg-destructive');
  });

  it('S1: renders amber Cassette expired callout + badge with 30-day next step on short-form cassette_expired, and hides clean_verdict', () => {
    const shortExpired = 'status=cassette_expired;rule=v1;source=echo';
    const html = renderToStaticMarkup(
      <>
        <McpReplayIncompleteBadge cardMcpReplay={shortExpired} rung="incomplete" />
        <McpReplayPanel cardMcpReplay={shortExpired} rung="incomplete" verdictLabel="Incomplete" />
      </>
    );

    expect(html).toContain('data-testid="mcp-replay-cassette_expired-badge"');
    expect(html).toContain('Cassette expired');
    expect(html).toContain('Cassette expired: Incomplete');
    expect(html).toContain(
      'The recorded sessions are older than 30 days and were deleted. Record again from fresh sessions, then re-run.'
    );
    expect(html).not.toContain('data-testid="mcp-replay-clean-verdict"');
  });

  it('S2: renders explicit mismatch caution callout when Better verdict disagrees with divergent or cassette_expired', () => {
    const divLabel =
      'status=divergent;rule=v1;source=mixed;arms=a1:1/20(0.05),a2:7/20(0.35);gap=0.30;p=0.008;fail_with_miss=a1:0/1,a2:5/7;fail_no_miss=a1:2/19,a2:1/13;clean_tasks=12/20;clean_verdict=worse;escape_rows=0';
    const html = renderToStaticMarkup(<McpReplayPanel cardMcpReplay={divLabel} rung="better" verdictLabel="Better" />);
    expect(html).toContain('data-testid="mcp-replay-mismatch-callout"');
    expect(html).toContain('data-mcp-replay-severity="caution"');
    expect(html).toContain(
      'This label reports replay divergence, but the verdict reads Better. Don&#x27;t act on the verdict.'
    );
    expect(html).not.toContain('data-testid="mcp-replay-clean-verdict"');

    const expHtml = renderToStaticMarkup(
      <McpReplayPanel cardMcpReplay="status=cassette_expired;rule=v1;source=echo" rung="better" verdictLabel="Better" />
    );
    expect(expHtml).toContain('data-testid="mcp-replay-mismatch-callout"');
    expect(expHtml).toContain(
      'This label reports an expired replay cassette, but the verdict reads Better. Don&#x27;t act on the verdict.'
    );
  });

  it('renders short-form live_escape as a RISK trust failure with escape_rows (stronger than divergent) and hides clean_verdict', () => {
    const label = 'status=live_escape;rule=v1;source=gateway_span;escape_rows=4';
    const html = renderToStaticMarkup(
      <>
        <McpReplayIncompleteBadge cardMcpReplay={label} rung="incomplete" />
        <McpReplayPanel cardMcpReplay={label} rung="incomplete" verdictLabel="Incomplete" />
      </>
    );

    expect(html).toContain('data-testid="mcp-replay-live_escape-badge"');
    expect(html).toContain('Live MCP escape (4 rows)');
    expect(html).toContain('role="alert"');
    expect(html).toContain('data-mcp-replay-severity="risk"');
    expect(html).toContain('border-destructive/45');
    expect(html).toContain('Live MCP escape: trust failure (Incomplete)');
    expect(html).toContain('4 live MCP_SERVICE gateway rows');
    expect(html).toContain('source=gateway_span');
    expect(html).not.toContain('data-testid="mcp-replay-clean-verdict"');
  });

  it('never invents uncomputable rates and renders unreadable labels in neutral grey (not amber)', () => {
    const uncomputable =
      'status=ok;rule=v1;source=echo;arms=a1:0/0(na),a2:0/0(na);gap=na;p=na;fail_with_miss=na;fail_no_miss=na;clean_tasks=na;clean_verdict=na;escape_rows=0';
    const html = renderToStaticMarkup(<McpReplayPanel cardMcpReplay={uncomputable} rung="inconclusive" />);
    expect(html).toContain('a1: 0/0 (rate not computed)');
    expect(html).not.toContain('NaN');

    const malformed = renderToStaticMarkup(<McpReplayPanel cardMcpReplay="corrupt=1" rung="incomplete" />);
    expect(malformed).toContain('data-mcp-replay-state="unreadable"');
    expect(malformed).toContain('MCP replay diagnostics: unreadable');
    expect(malformed).toContain('border-border bg-muted/40');
    expect(malformed).not.toContain('border-warning');
  });

  it('4c 11:04Z #2: renders specific Incomplete callouts and badges from card.incomplete_kinds when card.mcp_replay label is absent', () => {
    const divHtml = renderToStaticMarkup(
      <>
        <McpReplayIncompleteBadge cardMcpReplay={null} cardIncompleteKinds="mcp_replay_divergent" rung="incomplete" />
        <McpReplayPanel cardMcpReplay={null} cardIncompleteKinds="mcp_replay_divergent" rung="incomplete" />
      </>
    );
    expect(divHtml).toContain('data-testid="mcp-replay-divergent-badge"');
    expect(divHtml).toContain('Replay divergence: Incomplete');
    expect(divHtml).toContain('Unmatched replayed MCP calls diverged past the frozen threshold.');
    expect(divHtml).not.toContain('data-testid="mcp-replay-diagnostics"');

    const escHtml = renderToStaticMarkup(
      <>
        <McpReplayIncompleteBadge cardMcpReplay={null} cardIncompleteKinds="mcp_live_escape" rung="incomplete" />
        <McpReplayPanel cardMcpReplay={null} cardIncompleteKinds="mcp_live_escape" rung="incomplete" />
      </>
    );
    expect(escHtml).toContain('data-testid="mcp-replay-live_escape-badge"');
    expect(escHtml).toContain('data-mcp-replay-severity="risk"');
    expect(escHtml).toContain('Live MCP escape: trust failure (Incomplete)');
    expect(escHtml).toContain('Live MCP_SERVICE gateway traffic ran inside a trial window during replay.');
    expect(escHtml).not.toContain('data-testid="mcp-replay-diagnostics"');

    const expHtml = renderToStaticMarkup(
      <>
        <McpReplayIncompleteBadge cardMcpReplay={null} cardIncompleteKinds="mcp_cassette_expired" rung="incomplete" />
        <McpReplayPanel cardMcpReplay={null} cardIncompleteKinds="mcp_cassette_expired" rung="incomplete" />
      </>
    );
    expect(expHtml).toContain('data-testid="mcp-replay-cassette_expired-badge"');
    expect(expHtml).toContain('Cassette expired: Incomplete');
    expect(expHtml).toContain('The recorded sessions are older than 30 days and were deleted.');
    expect(expHtml).not.toContain('data-testid="mcp-replay-diagnostics"');

    // 4c 11:12Z + 11:19Z: mcp_escape_unchecked kind-only (no label) AND with status=ok;...;escape_rows=na
    const unchkKindOnly = renderToStaticMarkup(
      <>
        <McpReplayIncompleteBadge cardMcpReplay={null} cardIncompleteKinds="mcp_escape_unchecked" rung="incomplete" />
        <McpReplayPanel cardMcpReplay={null} cardIncompleteKinds="mcp_escape_unchecked" rung="incomplete" />
      </>
    );
    expect(unchkKindOnly).toContain('data-testid="mcp-replay-escape_unchecked-badge"');
    expect(unchkKindOnly).toContain('Live-escape check not done yet: Incomplete');
    expect(unchkKindOnly).toContain('Live-escape check not possible yet; re-gate later');
    expect(unchkKindOnly).not.toContain('data-testid="mcp-replay-diagnostics"');

    const okWithEscapeNa =
      'status=ok;rule=v1;source=gateway_span;arms=a1:1/20(0.05),a2:1/20(0.05);gap=0.0;p=1.0;fail_with_miss=na;fail_no_miss=na;clean_tasks=18/20;clean_verdict=better;escape_rows=na';
    const unchkWithLabel = renderToStaticMarkup(
      <McpReplayPanel cardMcpReplay={okWithEscapeNa} cardIncompleteKinds="mcp_escape_unchecked" rung="incomplete" />
    );
    expect(unchkWithLabel).toContain('Live-escape check not done yet: Incomplete');
    expect(unchkWithLabel).toContain('data-testid="mcp-replay-escape-unchecked"');
    expect(unchkWithLabel).toContain('live-escape check: not done yet');
    expect(unchkWithLabel).not.toContain('Live escape rows: 0');
    expect(unchkWithLabel).not.toContain('data-testid="mcp-replay-clean-verdict"');

    // 4c 11:51Z N-2: when `card_incomplete_kinds` includes `mcp_escape_unchecked`, never print a numeric escape count
    // even if a synthetic label carries `escape_rows=0`
    const okWithZero =
      'status=ok;rule=v1;source=gateway_span;arms=a1:1/20(0.05),a2:1/20(0.05);gap=0.0;p=1.0;fail_with_miss=na;fail_no_miss=na;clean_tasks=18/20;clean_verdict=better;escape_rows=0';
    const unchkWithZeroLabel = renderToStaticMarkup(
      <McpReplayPanel cardMcpReplay={okWithZero} cardIncompleteKinds="mcp_escape_unchecked" rung="incomplete" />
    );
    expect(unchkWithZeroLabel).toContain('Live-escape check not done yet: Incomplete');
    expect(unchkWithZeroLabel).toContain('live-escape check: not done yet');
    expect(unchkWithZeroLabel).not.toContain('data-testid="mcp-replay-escape-rows"');
    expect(unchkWithZeroLabel).not.toContain('Live escape rows:');
    expect(unchkWithZeroLabel).not.toContain('data-testid="mcp-replay-clean-verdict"');

    // Non-MCP Incomplete kind with no label renders nothing
    expect(
      renderToStaticMarkup(<McpReplayPanel cardMcpReplay={null} cardIncompleteKinds="trial_gap" rung="incomplete" />)
    ).toBe('');
  });
});
