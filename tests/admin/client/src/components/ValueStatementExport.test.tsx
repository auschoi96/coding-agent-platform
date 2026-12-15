import { act, forwardRef, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

async function waitFor<T>(check: () => T | null | undefined | false, timeoutMs = 2000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown = null;
  while (true) {
    try {
      const value = check();
      if (value !== null && value !== undefined && value !== false) return value;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() >= deadline) {
      if (lastError instanceof Error) throw lastError;
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  }
}

const dialogHooks: { lastOnCloseAutoFocus?: (event: { preventDefault: () => void }) => void } = {};

vi.mock('@databricks/appkit-ui/react', () => ({
  Badge: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <span data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}>{children}</span>
  ),
  Button: forwardRef<
    HTMLButtonElement,
    {
      children?: ReactNode;
      disabled?: boolean;
      title?: string;
      variant?: string;
      'data-testid'?: string;
      onClick?: () => void;
    }
  >(function MockButton({ children, disabled, title, variant, onClick, ...rest }, ref) {
    return (
      <button
        ref={ref}
        type="button"
        disabled={Boolean(disabled)}
        title={title}
        data-variant={variant ?? 'default'}
        data-testid={rest['data-testid']}
        onClick={onClick}
      >
        {children}
      </button>
    );
  }),
  Dialog: ({
    open,
    onOpenChange,
    children,
  }: {
    open?: boolean;
    onOpenChange?: (next: boolean) => void;
    children?: ReactNode;
  }) =>
    open ? (
      <div role="dialog" data-testid="appkit-dialog-root">
        <button
          type="button"
          data-testid="appkit-dialog-esc-close"
          onClick={() => {
            dialogHooks.lastOnCloseAutoFocus?.({ preventDefault: () => {} });
            onOpenChange?.(false);
          }}
        >
          Close
        </button>
        {children}
      </div>
    ) : null,
  DialogContent: ({
    children,
    onCloseAutoFocus,
    ...rest
  }: {
    children?: ReactNode;
    onCloseAutoFocus?: (event: { preventDefault: () => void }) => void;
    [k: string]: unknown;
  }) => {
    dialogHooks.lastOnCloseAutoFocus = onCloseAutoFocus;
    return (
      <div data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}>{children}</div>
    );
  },
  DialogDescription: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
}));

import {
  PASS_RATE_ONLY_EXCLUSION,
  SAMPLED_TASKS_INTERVAL_EXCLUSION,
  buildValueStatement,
  evaluateValueStatementD6,
  type ValueStatementGateRow,
} from '@/lib/value-statement';
import { ValueStatementExportControl, ValueStatementSheet } from '@/components/ValueStatementExport';
import { installTestDom, mountReact } from '../lib/test-dom';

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
    card_informative_tasks: '12 of 32',
    card_faithfulness:
      'setup=candidate;sampled=40;human=38;unsure=1;unanswered=1;automated=0;fp=1/20;fp_ci=0.001-0.249;fn=2/18;fn_ci=0.014-0.347 | setup=current;sampled=40;human=40;unsure=0;unanswered=0;automated=0;fp=0/20;fp_ci=0.000-0.168;fn=1/20;fn_ci=0.001-0.249',
    measure_owner: 'Data Protection',
    sample_frame: 'Offline-testable customer-record sessions',
    sampled_sessions: 40,
    eligible_sessions: 200,
    ...overrides,
  };
}

describe('ValueStatementExport (WP5.2 UI, D6 gating, 4c H1/H2/H3/A1/K1)', () => {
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

  it('renders all 8 sentence-case numbered sections matching .md export, with H1/H2/H3 honest labels and zero uppercase headings or doubled Pending', () => {
    const doc = buildValueStatement(
      makeD6Row({
        card_faithfulness: null,
        measure_owner: null,
        sample_frame: null,
        sampled_sessions: null,
        eligible_sessions: null,
        judge_used: null,
        judge_version: null,
      }),
      { otherSeededSuitesCount: 2 }
    );
    const html = renderToStaticMarkup(<ValueStatementSheet statement={doc} />);
    expect(html).toContain('Value statement');
    expect(html).toContain('2 other value suites not shown');
    expect(html).toContain('1. Measure');
    expect(html).toContain('2. Sample');
    expect(html).toContain('3. Verdict');
    expect(html).toContain('4. Grader-reviewer agreement');
    expect(html).toContain('5. Judge');
    expect(html).toContain('6. Rollout result');
    expect(html).toContain('7. What this claim does not cover');
    expect(html).toContain('8. Sign-off');
    expect(html).not.toContain('uppercase');
    expect(html).toContain('Planned detection chance');
    expect(html).not.toContain('Achieved detection chance');
    expect(html).toContain('seed-99 (1 draw)');
    expect(html).toContain('Informative tasks');
    expect(html).toContain('12 of 32');
    expect(html).toContain('Change &amp; 95% interval (sampled tasks)');
    expect(html).toContain(
      'estimates the pass-rate difference on the sampled tasks in this suite, not all unsampled work.'
    );
    expect(html).toContain(SAMPLED_TASKS_INTERVAL_EXCLUSION);
    expect(html).toContain('+5.0 points [+1.2, +8.8]');
    expect(html).toContain('82%');
    expect(html).toContain('not measured yet');
    expect(html).toContain('not recorded');
    expect(html).not.toContain('Not used (deterministic verifiers only)');
    expect(html).toContain('Not run yet');
    expect(html).not.toContain('Pending — Pending');
    expect(html).toContain(PASS_RATE_ONLY_EXCLUSION);
    expect(html).toContain('Owner: not recorded');
    // 4c should #2: suite fallback prints "Tests generated from your sessions (suites/...)" without "Definition source".
    expect(html).toContain('Tests generated from your sessions (suites/customer-record-pii.yaml');
    expect(html).not.toContain('Definition source');
  });

  it('A1: opens and closes via AppKit Dialog when D6 holds and returns focus to the Export button on close', async () => {
    const row = makeD6Row();
    const d6 = evaluateValueStatementD6(row);
    const statement = buildValueStatement(row);
    expect(d6.eligible).toBe(true);

    const dom = installTestDom();
    let mounted: ReturnType<typeof mountReact> | null = null;
    try {
      act(() => {
        mounted = mountReact(<ValueStatementExportControl d6={d6} statement={statement} />, dom.container);
      });

      const findByTestId = (id: string) => {
        const stack: Array<{
          childNodes?: unknown[];
          getAttribute?: (k: string) => string | null;
          textContent?: string;
          focus?: () => void;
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

      const btn = await waitFor(() => findByTestId('value-statement-export-button'));
      expect(btn).not.toBeNull();
      expect(btn.getAttribute?.('disabled')).toBeNull();
      expect(btn.getAttribute?.('data-variant')).toBe('outline');
      expect(findByTestId('appkit-dialog-root')).toBeNull();

      const focusSpy = vi.fn();
      btn.focus = focusSpy;

      const key = Object.keys(btn as object).find((k) => k.startsWith('__reactProps$'));
      const onClick = (key ? Object.getOwnPropertyDescriptor(btn as object, key)?.value : undefined) as
        | { onClick?: () => void }
        | undefined;
      act(() => {
        onClick?.onClick?.();
      });

      const dialog = await waitFor(() => findByTestId('appkit-dialog-root'));
      expect(dialog).not.toBeNull();
      const text = dialog.textContent ?? '';
      expect(text).toContain('Data Protection');
      expect(text).toContain('40 of 200 eligible sessions (20.0%)');
      expect(text).toContain('+5.0 points [+1.2, +8.8]');
      expect(text).toContain(
        'Grader vs reviewer: false passes 1/20 (95% CI 0.001–0.249), false fails 2/18 (95% CI 0.014–0.347), from 38 human answers'
      );
      expect(text).toContain(
        'Grader vs reviewer: false passes 0/20 (95% CI 0.000–0.168), false fails 1/20 (95% CI 0.001–0.249), from 40 human answers'
      );
      expect(text).toContain('Not run yet');
      expect(text).toContain('7. What this claim does not cover');
      expect(text).toContain('Signed:');

      const closeBtn = await waitFor(() => findByTestId('appkit-dialog-esc-close'));
      const closeKey = Object.keys(closeBtn as object).find((k) => k.startsWith('__reactProps$'));
      const onClose = (closeKey ? Object.getOwnPropertyDescriptor(closeBtn as object, closeKey)?.value : undefined) as
        | { onClick?: () => void }
        | undefined;
      act(() => {
        onClose?.onClick?.();
      });

      await waitFor(() => findByTestId('appkit-dialog-root') === null && focusSpy.mock.calls.length > 0);
      expect(findByTestId('appkit-dialog-root')).toBeNull();
      // A1 focus return: closing the Dialog restores focus to the Export trigger button.
      expect(focusSpy).toHaveBeenCalled();

      act(() => {
        mounted?.unmount();
        mounted = null;
      });
    } finally {
      if (mounted) {
        act(() => {
          mounted?.unmount();
        });
      }
      dom.cleanup();
    }
  });

  it('M17 11:38Z: Value card Export control keeps row 2 unmet and displays "Grader agreement unavailable" with plain reason (never "not measured yet")', () => {
    const row = makeD6Row({ card_faithfulness: 'faithfulness=unavailable:hmac_secret_missing' });
    const d6 = evaluateValueStatementD6(row);
    expect(d6.eligible).toBe(false);
    expect(d6.rows.row2Faithful.ok).toBe(false);

    const html = renderToStaticMarkup(<ValueStatementExportControl d6={d6} statement={null} />);
    expect(html).toContain('disabled=""');
    expect(html).toContain('Grader agreement unavailable');
    expect(html).toContain('the review key isn&#x27;t set up');
    expect(html.toLowerCase()).not.toContain('not measured yet');
  });
});
