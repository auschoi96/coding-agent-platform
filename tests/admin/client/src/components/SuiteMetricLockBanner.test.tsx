import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../lib/test-dom';
import {
  DISCARD_DRAFT_BASELINE_LABEL,
  evaluateSuiteMetricLock,
  parseMetricsJsonDeclarations,
} from '@app/shared/metric-lock';

const capturedButtons: Array<{ testId?: string; disabled?: boolean; onClick?: () => unknown }> = [];

vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: ({ children, ...rest }: { children?: unknown; [k: string]: unknown }) => (
    <div {...rest}>{children as never}</div>
  ),
  AlertTitle: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  AlertDescription: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  Badge: ({ children }: { children?: unknown }) => <span>{children as never}</span>,
  Button: ({
    children,
    onClick,
    disabled,
    ...rest
  }: {
    children?: unknown;
    onClick?: () => unknown;
    disabled?: boolean;
    [k: string]: unknown;
  }) => {
    const testId = typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined;
    capturedButtons.push({ testId, disabled, onClick });
    return (
      <button type="button" disabled={disabled} data-testid={testId} onClick={onClick}>
        {children as never}
      </button>
    );
  },
}));

vi.mock('@/components/ui', () => ({
  Failed: ({ error }: { error: string }) => <div data-testid="lock-error">{error}</div>,
}));

import { SuiteMetricLockBanner } from '@/components/SuiteMetricLockBanner';

type DomNode = {
  childNodes?: unknown[];
  textContent?: string | null;
  getAttribute?: (k: string) => string | null;
};

function findNode(root: DomNode, predicate: (n: DomNode) => boolean): DomNode | null {
  const stack: DomNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.shift()!;
    if (predicate(cur)) return cur;
    for (const c of cur.childNodes ?? []) {
      if (c && typeof c === 'object') stack.push(c as DomNode);
    }
  }
  return null;
}

afterEach(() => {
  vi.unstubAllGlobals();
  capturedButtons.length = 0;
});

describe('SuiteMetricLockBanner', () => {
  const metrics = parseMetricsJsonDeclarations(
    JSON.stringify({
      schema_version: 2,
      metrics: { latency_ms: { kind: 'side', direction: 'lower_is_better', range: [0, 5000], unit: 'ms' } },
    })
  );

  it('shows 1-click Discard draft baseline & edit metrics when locked_baseline_unlinked and previews updated accepted.yaml', async () => {
    const lock = evaluateSuiteMetricLock({
      acceptedBaselineRunIds: ['job-4201'],
      linkedChangeIds: [],
      lockedMetrics: metrics,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              suiteName: 'own-work',
              removedRunIds: ['job-4201'],
              remainingCount: 0,
              updatedAcceptedYaml: '[]\n',
              draftBaselineChangeIds: [],
              nextStep: 'Apply updated accepted.yaml via a governed change set.',
            }),
            { status: 200 }
          )
        )
      )
    );

    const dom = installTestDom();
    const mounted = mountReact(<SuiteMetricLockBanner suiteName="own-work" metricLock={lock} />, dom.container);
    try {
      expect(dom.container.textContent).toContain(DISCARD_DRAFT_BASELINE_LABEL);
      const discardBtn = capturedButtons.find((b) => b.testId === 'discard-draft-baseline-btn-own-work');
      expect(discardBtn).toBeDefined();
      await act(async () => {
        await discardBtn!.onClick!();
      });
      const preview = findNode(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'discard-draft-baseline-preview-own-work'
      );
      expect(preview).not.toBeNull();
      expect(preview?.textContent).toContain('job-4201');
      expect(preview?.textContent).toContain('[]');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('hides discard button when locked_change_set and explains that changes create a new metric version', () => {
    const lock = evaluateSuiteMetricLock({
      acceptedBaselineRunIds: ['job-4201'],
      linkedChangeIds: ['chg-model-v2'],
      lockedMetrics: metrics,
    });
    const dom = installTestDom();
    const mounted = mountReact(<SuiteMetricLockBanner suiteName="own-work" metricLock={lock} />, dom.container);
    try {
      expect(capturedButtons.find((b) => b.testId === 'discard-draft-baseline-btn-own-work')).toBeUndefined();
      expect(dom.container.textContent).toContain('new metric version');
      expect(dom.container.textContent).toContain('chg-model-v2');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });
});
