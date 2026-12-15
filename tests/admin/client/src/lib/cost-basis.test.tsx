import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Badge: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <span {...rest}>{children}</span>,
  Button: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <button type="button" {...rest}>
      {children}
    </button>
  ),
  Card: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <div {...rest}>{children}</div>,
  CardContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  CardHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
  Popover: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Table: ({ children }: { children?: ReactNode }) => <table>{children}</table>,
  TableBody: ({ children }: { children?: ReactNode }) => <tbody>{children}</tbody>,
  TableCell: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <td {...rest}>{children}</td>,
  TableHead: ({ children }: { children?: ReactNode }) => <th>{children}</th>,
  TableHeader: ({ children }: { children?: ReactNode }) => <thead>{children}</thead>,
  TableRow: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <tr {...rest}>{children}</tr>,
}));

import { MeasurementDetailView, type MeasurementDetailRow } from '@/components/MeasurementDetailView';
import { extractPriceListDate, parseCostBasis } from '@/lib/cost-basis';

function makeDetailRow(overrides: Partial<MeasurementDetailRow> = {}): MeasurementDetailRow {
  return {
    run_id: 'job-cost-1',
    harness: 'claude-code',
    model: 'cat.cap_models.coding_sonnet',
    variant: 'skill',
    suite: 'suites/value.yaml',
    trigger: 'manual',
    verdict: 'improvement',
    reasons: [],
    mde: 0.15,
    pass_at_1: 0.75,
    baseline_pass_at_1: 0.25,
    delta: 0.5,
    ci_low: 0.28,
    ci_high: 0.72,
    tasks: 10,
    valid_trials: 40,
    excluded_trials: 0,
    est_list_cost_per_success: 0.42,
    gated_at: '2026-12-10T08:00:00Z',
    card_verdict: 'safe',
    card_better: 'true',
    card_costs_more: null,
    card_margin: '0.10',
    ...overrides,
  };
}

describe('Head 5: cost-basis provenance display (billing, price_list, legacy)', () => {
  it('parses billing, price_list (as_of and mtime), coverage counts, left-out tooltip, and legacy rows cleanly', () => {
    expect(parseCostBasis({ card_cost_basis: 'billing' })).toEqual({
      kind: 'billing',
      basisLabel: 'billed',
      coverageLabel: null,
      summary: 'billed',
      tooltip: null,
      pricedCount: null,
      leftOutCount: null,
      totalCount: null,
      priceListDate: null,
    });

    expect(extractPriceListDate('a1b2c3d4e5f6 as_of=2026-12-01')).toBe('2026-12-01');
    expect(extractPriceListDate('a1b2c3d4e5f6 mtime=2026-11-28')).toBe('2026-11-28');
    expect(extractPriceListDate('a1b2c3d4e5f6')).toBeNull();
    expect(extractPriceListDate(null)).toBeNull();

    const priceList = parseCostBasis({
      card_cost_basis: 'price_list',
      card_cost_priced: '38',
      card_cost_left_out: '2',
      card_cost_left_out_reason: '2 trials had unpriced destination models',
      card_price_list_version: 'a1b2c3d4e5f6 as_of=2026-12-01',
    });
    expect(priceList.kind).toBe('price_list');
    expect(priceList.basisLabel).toBe('estimated from the price list of 2026-12-01');
    expect(priceList.coverageLabel).toBe('38 of 40 trials priced');
    expect(priceList.summary).toBe('estimated from the price list of 2026-12-01 · 38 of 40 trials priced');
    expect(priceList.tooltip).toContain('2 trials had unpriced destination models');
    expect(priceList.tooltip).toContain('a1b2c3d4e5f6 as_of=2026-12-01');

    const mtimeList = parseCostBasis({
      card_cost_basis: 'price_list',
      card_cost_priced: '40',
      card_cost_left_out: '0',
      card_cost_left_out_reason: '',
      card_price_list_version: 'deadbeef1234 mtime=2026-11-28',
    });
    expect(mtimeList.basisLabel).toBe('estimated from the price list of 2026-11-28');
    expect(mtimeList.coverageLabel).toBe('40 of 40 trials priced');

    const noVersionList = parseCostBasis({
      card_cost_basis: 'price_list',
      card_cost_priced: '10',
      card_cost_left_out: '0',
    });
    expect(noVersionList.basisLabel).toBe('estimated from the price list');

    // Legacy row without card_cost_basis makes NO basis claim.
    const legacy = parseCostBasis({ card_cost_basis: null });
    expect(legacy.kind).toBe('legacy');
    expect(legacy.basisLabel).toBeNull();
    expect(legacy.summary).toBeNull();
    expect(legacy.tooltip).toBeNull();
  });

  it('renders price-list basis, trial coverage, and tooltip in MeasurementDetailView and WhatElseChangedCard, billing as billed, and legacy without basis claim', () => {
    const priceListHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeDetailRow({
            est_list_cost_per_success: 0.42,
            card_cost_basis: 'price_list',
            card_cost_priced: '38',
            card_cost_left_out: '2',
            card_cost_left_out_reason: '2 trials had unpriced destination models',
            card_price_list_version: 'a1b2c3d4e5f6 as_of=2026-12-01',
          })}
          referenceRow={makeDetailRow({
            run_id: 'job-cost-ref',
            variant: 'raw',
            est_list_cost_per_success: null,
          })}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(priceListHtml).toContain('$0.42');
    expect(priceListHtml).toContain('estimated from the price list of 2026-12-01');
    expect(priceListHtml).toContain('38 of 40 trials priced');
    expect(priceListHtml).toContain('2 trials had unpriced destination models');
    expect(priceListHtml).toContain('Unknown');
    expect(priceListHtml).not.toContain('$0.00');

    const billingHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeDetailRow({
            est_list_cost_per_success: 0.55,
            card_cost_basis: 'billing',
          })}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(billingHtml).toContain('$0.55');
    expect(billingHtml).toContain('(billed)');
    expect(billingHtml).not.toContain('estimated from the price list');

    // Legacy row without card_cost_basis: shows value with NO basis claim.
    const legacyHtml = renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={makeDetailRow({
            est_list_cost_per_success: 0.61,
            card_cost_basis: null,
          })}
          promotable
          canMeasureAgain
          onBack={vi.fn()}
          onMeasureAgain={vi.fn()}
          onProposeChange={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(legacyHtml).toContain('$0.61');
    expect(legacyHtml).not.toContain('(billed)');
    expect(legacyHtml).not.toContain('estimated from the price list');
    expect(legacyHtml).not.toContain('trials priced');
  });
});
