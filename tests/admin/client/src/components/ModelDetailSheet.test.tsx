import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Button: ({
    children,
    variant,
    onClick,
    ...rest
  }: {
    children?: ReactNode;
    variant?: string;
    onClick?: () => void;
    [k: string]: unknown;
  }) => (
    <button
      type="button"
      data-variant={variant ?? 'default'}
      data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
      onClick={onClick}
    >
      {children}
    </button>
  ),
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  SheetContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}>{children}</div>
  ),
  SheetDescription: ({ asChild, children }: { asChild?: boolean; children?: ReactNode }) =>
    asChild ? <>{children}</> : <div>{children}</div>,
  SheetHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children?: ReactNode }) => <h2>{children}</h2>,
  Skeleton: () => <div>Loading…</div>,
}));

import { DRIFT_BADGE_LABEL, type PartModelServiceRow } from '@app/shared/parts-types';
import { ModelDetailSheet } from '@/components/ModelDetailSheet';

function makeRow(overrides: Partial<PartModelServiceRow> = {}): PartModelServiceRow {
  return {
    shortName: 'coding_default',
    fqn: 'cap_cat.cap_gateway.coding_default',
    isBaseService: true,
    isAdminOnly: false,
    killed: false,
    listedInHarnesses: ['CODING_AGENT_CLAUDE_CODE'],
    live: {
      name: 'cap_cat.cap_gateway.coding_default',
      owner: 'cap-owners',
      comment: null,
      destinations: ['system.ai.databricks-claude-sonnet-5-5'],
      fallbacks: ['system.ai.databricks-claude-sonnet-5'],
      rateLimits: [],
      apiTypes: ['anthropic/v1/messages'],
      capabilities: [],
      callers: [],
      error: null,
    },
    pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
    repo: {
      present: true,
      destinations: ['system.ai.databricks-claude-sonnet-5-5'],
      fallbacks: ['system.ai.databricks-claude-sonnet-5'],
      sourceFile: 'bundles/core/resources/model_services.yml',
    },
    hasDrift: false,
    driftSummary: null,
    healthStatus: 'live',
    ...overrides,
  };
}

describe('ModelDetailSheet (Kit §9.3 board-model-detail-panel)', () => {
  it('renders routing boxes, live-matches-repo status, 2x2 Last 7 days grid with Unknown for unpriced traffic (never $0), and Kill switch footer', () => {
    const html = renderToStaticMarkup(
      <ModelDetailSheet
        row={makeRow()}
        usage={{
          requests: 420,
          succeeded: 416,
          throttled: 0,
          server_errors: 0,
          worst_daily_p95_ms: 47000,
          list_cost: null,
          currency_code: null,
        }}
        usageLoading={false}
        usageError={null}
        onClose={vi.fn()}
        onMeasure={vi.fn()}
        onRollback={vi.fn()}
        onKillOrRestore={vi.fn()}
      />
    );

    expect(html).toContain('coding_default');
    expect(html).toContain('Listed for Claude Code');
    expect(html).toContain('Primary');
    expect(html).toContain('system.ai.databricks-claude-sonnet-5-5');
    expect(html).toContain('falls back to');
    expect(html).toContain('Fallback');
    expect(html).toContain('system.ai.databricks-claude-sonnet-5');
    expect(html).toContain('Live routing matches the repo');
    expect(html).toContain('420');
    expect(html).toContain('47.0 s');
    expect(html).toContain('Unknown');
    expect(html).not.toContain('$0');
    expect(html).toContain('Measure a change to this model');
    expect(html).toContain('Roll back to an earlier version');
    expect(html).toContain('data-testid="side-panel-destructive"');
    expect(html).toContain('aria-label="Kill switch"');
    expect(html).toMatch(/<h3[^>]*>Kill switch<\/h3>/);
    expect(html).toContain('Blocks every call to this service until you restore it.');
    expect(html).toContain('Turn off');
  });

  it('renders skeletons (never 0 or $0) in Last 7 days grid while usageLoading is true', () => {
    const html = renderToStaticMarkup(
      <ModelDetailSheet
        row={makeRow()}
        usage={null}
        usageLoading={true}
        usageError={null}
        onClose={vi.fn()}
        onMeasure={vi.fn()}
        onRollback={vi.fn()}
        onKillOrRestore={vi.fn()}
      />
    );

    expect(html).toContain('Loading…');
    expect(html).not.toContain('>0<');
    expect(html).not.toContain('$0');
    expect(html).toMatch(/<h3[^>]*>Kill switch<\/h3>/);
  });

  it('shows explicit drift diff when live routing differs from repo and Turn on when killed', () => {
    const html = renderToStaticMarkup(
      <ModelDetailSheet
        row={makeRow({
          killed: true,
          hasDrift: true,
          driftSummary: 'live primary [opus] != repo [sonnet]',
        })}
        usage={null}
        usageLoading={false}
        usageError={null}
        onClose={vi.fn()}
        onMeasure={vi.fn()}
        onRollback={vi.fn()}
        onKillOrRestore={vi.fn()}
      />
    );

    expect(html).toContain(DRIFT_BADGE_LABEL);
    expect(html).toContain('live primary [opus] != repo [sonnet]');
    expect(html).not.toContain('Live routing matches the repo');
    expect(html).toContain('Turn on');
  });

  it("4c-C1: unknown live status says Couldn't read live routing (never Not in live Unity Catalog) and shows real 0 requests on empty successful usage", () => {
    const html = renderToStaticMarkup(
      <ModelDetailSheet
        row={makeRow({
          live: null,
          hasDrift: false,
          healthStatus: 'unknown',
        })}
        usage={null}
        usageLoading={false}
        usageError={null}
        onClose={vi.fn()}
        onMeasure={vi.fn()}
        onRollback={vi.fn()}
        onKillOrRestore={vi.fn()}
      />
    ).replace(/&#x27;|&#39;/g, "'");

    expect(html).toContain("Couldn't read live routing");
    expect(html).not.toContain('Not in live Unity Catalog');
    expect(html).not.toContain('Live routing differs from repo');
    expect(html).toContain('>0<');
  });
});
