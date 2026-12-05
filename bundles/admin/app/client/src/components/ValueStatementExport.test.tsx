import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Badge: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <span data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}>{children}</span>
  ),
  Button: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <button
      type="button"
      disabled={Boolean(rest.disabled)}
      title={typeof rest.title === 'string' ? rest.title : undefined}
      data-variant={typeof rest.variant === 'string' ? rest.variant : 'default'}
      data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
      onClick={typeof rest.onClick === 'function' ? (rest.onClick as () => void) : undefined}
    >
      {children}
    </button>
  ),
}));

import { buildValueStatement, evaluateValueStatementD6, type ValueStatementGateRow } from '@/lib/value-statement';
import { ValueStatementExportControl, ValueStatementSheet } from './ValueStatementExport';
import { installTestDom, mountReact } from '@/lib/test-dom';

function makeD6Row(overrides: Partial<ValueStatementGateRow> = {}): ValueStatementGateRow {
  return {
    suite: 'suites/customer-record-pii.yaml',
    suite_slug: 'customer-record-pii',
    suite_digest: '1234567890abcdef1234567890abcdef',
    run_id: 'job-5002',
    harness: 'claude-code',
    model: 'test_cat.cap_gateway.coding_candidate',
    variant: 'candidate-b',
    verdict: 'improvement',
    pass_at_1: 0.84,
    baseline_pass_at_1: 0.79,
    delta: 0.05,
    ci_low: 0.012,
    ci_high: 0.088,
    mde: 0.04,
    est_list_cost_per_success: 1.1,
    gated_at: '2026-12-05T02:00:00Z',
    valid_trials: 160,
    tasks: 32,
    suite_role: 'value',
    launch_mode: 'measure_first',
    sample_seed: 'seed-99',
    sample_draws: '1',
    planned_power: '0.82',
    pre_registered_claim: 'better',
    card_margin: '0.05',
    card_verdict: 'safe',
    card_better: 'true',
    card_costs_more: 'no rise in input tokens per trial',
    card_faithfulness: '37/40 agreed (92.5%)',
    measure_owner: 'Data Protection',
    sample_frame: 'Offline-testable customer-record sessions',
    sampled_sessions: 40,
    eligible_sessions: 200,
    ...overrides,
  };
}

describe('ValueStatementExport (WP5.2 UI & D6 gating)', () => {
  it('renders disabled outline button with explicit reason when today prod has no measured value suite', () => {
    const d6 = evaluateValueStatementD6(null);
    const html = renderToStaticMarkup(<ValueStatementExportControl d6={d6} statement={null} />);
    expect(html).toContain('data-testid="value-statement-export-button"');
    expect(html).toContain('data-variant="outline"');
    expect(html).toContain('disabled=""');
    expect(html).toContain('Export value statement');
    expect(html).toContain('No measured value suite with a recorded sample yet.');
    expect(html).not.toContain('data-testid="value-statement-dialog"');
  });

  it('renders complete one-page ValueStatementSheet from fixture rows including "not measured yet" for unknown fields', () => {
    const doc = buildValueStatement(
      makeD6Row({
        card_faithfulness: null,
        measure_owner: null,
        sample_frame: null,
        sampled_sessions: null,
        eligible_sessions: null,
      }),
      { otherSeededSuitesCount: 2 }
    );
    const html = renderToStaticMarkup(<ValueStatementSheet statement={doc} />);
    expect(html).toContain('Value Statement');
    expect(html).toContain('2 other value suites not shown');
    expect(html).toContain('1. Measure');
    expect(html).toContain('2. Sample');
    expect(html).toContain('3. Verdict');
    expect(html).toContain('4. Agreement, judge &amp; rollout');
    expect(html).toContain('What this claim does not cover');
    expect(html).toContain('Sign-off');
    expect(html).toContain('seed-99 (1 draw)');
    expect(html).toContain('+5.0 points [+1.2, +8.8]');
    expect(html).toContain('82%');
    expect(html).toContain('not measured yet');
    expect(html).toContain('Not used (deterministic verifiers only)');
    expect(html).toContain('Pending');
  });

  it('enables Export value statement when D6 holds and opens/closes the one-page statement dialog on click', async () => {
    const row = makeD6Row();
    const d6 = evaluateValueStatementD6(row);
    const statement = buildValueStatement(row);
    expect(d6.eligible).toBe(true);

    const dom = installTestDom();
    try {
      const mounted = mountReact(<ValueStatementExportControl d6={d6} statement={statement} />, dom.container);
      await new Promise((r) => setTimeout(r, 15));

      const findByTestId = (id: string) => {
        const stack: Array<{
          childNodes?: unknown[];
          getAttribute?: (k: string) => string | null;
          textContent?: string;
        }> = [dom.container];
        while (stack.length > 0) {
          const n = stack.shift()!;
          if (n.getAttribute?.('data-testid') === id) return n;
          for (const c of n.childNodes ?? []) {
            if (c && typeof c === 'object') stack.push(c as (typeof stack)[number]);
          }
        }
        return null;
      };

      const btn = findByTestId('value-statement-export-button');
      expect(btn).not.toBeNull();
      expect(btn?.getAttribute?.('disabled')).toBeNull();
      expect(btn?.getAttribute?.('data-variant')).toBe('outline');
      expect(findByTestId('value-statement-dialog')).toBeNull();

      const key = Object.keys(btn as object).find((k) => k.startsWith('__reactProps$'));
      const onClick = (key ? Object.getOwnPropertyDescriptor(btn as object, key)?.value : undefined) as
        | { onClick?: () => void }
        | undefined;
      onClick?.onClick?.();
      await new Promise((r) => setTimeout(r, 15));

      const dialog = findByTestId('value-statement-dialog');
      expect(dialog).not.toBeNull();
      const text = dialog?.textContent ?? '';
      expect(text).toContain('Data Protection');
      expect(text).toContain('40 of 200 eligible sessions (20.0%)');
      expect(text).toContain('+5.0 points [+1.2, +8.8]');
      expect(text).toContain('37/40 agreed (92.5%)');
      expect(text).toContain('Pending');
      expect(text).toContain('What this claim does not cover');
      expect(text).toContain('Signed:');

      const closeBtn = findByTestId('value-statement-close-button');
      const closeKey = Object.keys(closeBtn as object).find((k) => k.startsWith('__reactProps$'));
      const onClose = (closeKey ? Object.getOwnPropertyDescriptor(closeBtn as object, closeKey)?.value : undefined) as
        | { onClick?: () => void }
        | undefined;
      onClose?.onClick?.();
      await new Promise((r) => setTimeout(r, 15));
      expect(findByTestId('value-statement-dialog')).toBeNull();

      mounted.unmount();
    } finally {
      dom.cleanup();
    }
  });
});
