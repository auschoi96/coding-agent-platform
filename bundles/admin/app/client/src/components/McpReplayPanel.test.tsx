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

import { McpReplayIncompleteBadge, McpReplayPanel } from './McpReplayPanel';

describe('McpReplayPanel & McpReplayIncompleteBadge (design-E8 v3.9 §1b + 4c 10:13Z)', () => {
  it('renders nothing when absent or "none"', () => {
    expect(renderToStaticMarkup(<McpReplayPanel cardMcpReplay={null} rung="safe" />)).toBe('');
    expect(renderToStaticMarkup(<McpReplayPanel cardMcpReplay="none" rung="safe" />)).toBe('');
    expect(renderToStaticMarkup(<McpReplayIncompleteBadge cardMcpReplay={null} rung="incomplete" />)).toBe('');
  });

  it('renders ok replay diagnostics with colon/comma arm names, plain source= with NO trust icon, plain-sentence clean_verdict with NO chip/color, and zero candidate/improved framing', () => {
    const label =
      'status=ok;rule=v1;source=echo;arms=skill:notes@v2:1/20(0.05),baseline_arm:2/20(0.10);gap=5.0;p=0.500;fail_with_miss=skill:notes@v2:0/1,baseline_arm:1/2;fail_no_miss=skill:notes@v2:3/19,baseline_arm:2/18;clean_tasks=17/20;clean_verdict=better;escape_rows=0';
    const html = renderToStaticMarkup(<McpReplayPanel cardMcpReplay={label} rung="better" />);

    // Plain source= with zero SVG/trust icons inside diagnostics block
    expect(html).toContain('data-testid="mcp-replay-source">source=echo<');
    expect(html).not.toContain('<svg');

    // Exact neutral arm keys in order, never candidate/current framing, never "improved"
    expect(html).toContain('skill:notes@v2: 1/20 (5.0%)');
    expect(html).toContain('baseline_arm: 2/20 (10.0%)');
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

  it('renders divergent Incomplete callout in amber caution tone and HIDES clean_verdict', () => {
    const label =
      'status=divergent;rule=v1;source=mixed;arms=a1:1/20(0.05),a2:7/20(0.35);gap=30.0;p=0.008;fail_with_miss=a1:0/1,a2:5/7;fail_no_miss=a1:2/19,a2:1/13;clean_tasks=12/20;clean_verdict=worse;escape_rows=0';
    const html = renderToStaticMarkup(
      <>
        <McpReplayIncompleteBadge cardMcpReplay={label} rung="incomplete" />
        <McpReplayPanel cardMcpReplay={label} rung="incomplete" />
      </>
    );

    expect(html).toContain('data-testid="mcp-replay-divergent-badge"');
    expect(html).toContain('data-mcp-replay-severity="caution"');
    expect(html).toContain('Replay divergence: Incomplete');
    expect(html).toContain('source=mixed');
    // Hidden on divergent per 4c 10:13Z rule #2
    expect(html).not.toContain('data-testid="mcp-replay-clean-verdict"');
    expect(html).not.toContain('the paired check reads');
  });

  it('renders live_escape as a RISK trust failure with its escape_rows count (stronger than divergent) and HIDES clean_verdict', () => {
    const label =
      'status=live_escape;rule=v1;source=gateway_span;arms=a1:0/20(0.0),a2:0/20(0.0);gap=0.0;p=1.0;fail_with_miss=na;fail_no_miss=na;clean_tasks=20/20;clean_verdict=better;escape_rows=4';
    const html = renderToStaticMarkup(
      <>
        <McpReplayIncompleteBadge cardMcpReplay={label} rung="incomplete" />
        <McpReplayPanel cardMcpReplay={label} rung="incomplete" />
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
    // Hidden on live_escape per 4c 10:13Z rule #2
    expect(html).not.toContain('data-testid="mcp-replay-clean-verdict"');
  });

  it('never invents uncomputable rates and fails honestly on malformed labels', () => {
    const uncomputable =
      'status=ok;rule=v1;source=echo;arms=a1:0/0(na),a2:0/0(na);gap=na;p=na;fail_with_miss=na;fail_no_miss=na;clean_tasks=na;clean_verdict=na;escape_rows=0';
    const html = renderToStaticMarkup(<McpReplayPanel cardMcpReplay={uncomputable} rung="inconclusive" />);
    expect(html).toContain('a1: 0/0 (rate not computed)');
    expect(html).not.toContain('NaN');

    const malformed = renderToStaticMarkup(<McpReplayPanel cardMcpReplay="corrupt=1" rung="incomplete" />);
    expect(malformed).toContain('data-mcp-replay-state="unreadable"');
    expect(malformed).toContain('MCP replay diagnostics: unreadable');
  });
});
