import fs from 'node:fs';
import path from 'node:path';
import type { ReactNode } from 'react';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Badge: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <span data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}>{children}</span>
  ),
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
  Card: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <div {...rest}>{children}</div>,
  CardContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardFooter: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div {...rest}>{children}</div>
  ),
  CardHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children?: ReactNode }) => <h3>{children}</h3>,
  Table: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <table {...rest}>{children}</table>,
  TableBody: ({ children }: { children?: ReactNode }) => <tbody>{children}</tbody>,
  TableCell: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <td {...rest}>{children}</td>,
  TableHead: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <th {...rest}>{children}</th>,
  TableHeader: ({ children }: { children?: ReactNode }) => <thead>{children}</thead>,
  TableRow: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => <tr {...rest}>{children}</tr>,
}));

import {
  MeasurementDetailView,
  type MeasurementDetailRow,
  type RejudgeUiState,
} from '@/components/MeasurementDetailView';
import {
  coerceFreshGateRows,
  completeRejudgeWithFreshFetch,
  formatResultsAsOfHHMM,
  MANUAL_REFRESH_COOLDOWN_MS,
  ManualRefreshGuard,
  mergeFreshGateRows,
} from '@/lib/rejudge-freshness';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EVALS_PAGE_SRC = fs.readFileSync(path.resolve(HERE, '../pages/Evals.tsx'), 'utf8');

function fixtureRow(overrides: Partial<MeasurementDetailRow> = {}): MeasurementDetailRow {
  return {
    run_id: 'job-1001-sonnet-example',
    harness: 'claude-code',
    model: 'claude-sonnet-5-5',
    variant: 'example-v1',
    suite: 'example-evaluation',
    trigger: 'manual',
    verdict: 'incomplete',
    reasons: ['1 trial awaiting integrity review'],
    mde: 0.14,
    pass_at_1: 0.75,
    baseline_pass_at_1: 0.15,
    delta: 0.6,
    ci_low: 0.42,
    ci_high: 0.78,
    tasks: 10,
    valid_trials: 40,
    excluded_trials: 0,
    est_list_cost_per_success: 0.42,
    gated_at: '2026-12-11T08:15:00Z',
    card_verdict: 'incomplete',
    card_better: null,
    card_costs_more: null,
    card_margin: '10',
    card_incomplete_kinds: 'awaiting_integrity_review',
    ...overrides,
  };
}

describe('rejudge-freshness helpers & post-SUCCESS refetch contract', () => {
  it('formats resultsAsOfMs as "results as of HH:MM" (UTC)', () => {
    expect(formatResultsAsOfHHMM(Date.UTC(2026, 11, 11, 8, 5))).toBe('results as of 08:05');
    expect(formatResultsAsOfHHMM(Date.UTC(2026, 11, 11, 19, 42))).toBe('results as of 19:42');
    expect(formatResultsAsOfHHMM(null)).toBeNull();
    expect(formatResultsAsOfHHMM(0)).toBeNull();
  });

  it('merges freshly fetched rows by run_id without dropping other runs and sorts newest-first', () => {
    const prev = [
      fixtureRow({ run_id: 'job-older', gated_at: '2026-12-10T10:00:00Z', verdict: 'safe' }),
      fixtureRow({ run_id: 'job-target', gated_at: '2026-12-11T08:15:00Z', verdict: 'incomplete' }),
    ];
    const merged = mergeFreshGateRows(prev, [
      fixtureRow({ run_id: 'job-target', gated_at: '2026-12-11T08:24:00Z', verdict: 'better', card_verdict: 'better' }),
    ]);
    expect(merged.map((r) => `${r.run_id}:${r.verdict}`)).toEqual(['job-target:better', 'job-older:safe']);
  });

  it('refetches uncached gate_results immediately on TERMINATED/SUCCESS and surfaces the new verdict', async () => {
    const fetchFresh = vi.fn((runId: string) =>
      Promise.resolve({
        rows: [
          {
            run_id: runId,
            verdict: 'better',
            card_verdict: 'better',
            gated_at: '2026-12-11T08:25:10Z',
          },
        ],
        fetched_at: '2026-12-11T08:25:12.000Z',
        run_id: runId,
      })
    );

    const outcome = await completeRejudgeWithFreshFetch({
      runId: 'job-1001-sonnet-example',
      initialGatedAt: '2026-12-11T08:15:00Z',
      fetchFresh,
      coerceRows: coerceFreshGateRows,
      sleep: () => Promise.resolve(),
    });

    expect(fetchFresh).toHaveBeenCalledTimes(1);
    expect(fetchFresh).toHaveBeenCalledWith('job-1001-sonnet-example');
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.matchedRow?.verdict).toBe('better');
      expect(outcome.fetchedAtMs).toBe(Date.parse('2026-12-11T08:25:12.000Z'));
    }
  });

  it('retries briefly when Delta has not yet exposed the newer gated_at and stops once landed', async () => {
    let calls = 0;
    const fetchFresh = vi.fn((runId: string) => {
      calls += 1;
      return Promise.resolve({
        rows: [
          {
            run_id: runId,
            verdict: calls === 1 ? 'incomplete' : 'safe',
            gated_at: calls === 1 ? '2026-12-11T08:15:00Z' : '2026-12-11T08:25:30Z',
          },
        ],
        fetched_at: '2026-12-11T08:25:31.000Z',
        run_id: runId,
      });
    });

    const outcome = await completeRejudgeWithFreshFetch({
      runId: 'job-1001-sonnet-example',
      initialGatedAt: '2026-12-11T08:15:00Z',
      fetchFresh,
      coerceRows: coerceFreshGateRows,
      sleep: () => Promise.resolve(),
    });

    expect(fetchFresh).toHaveBeenCalledTimes(2);
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.matchedRow?.verdict).toBe('safe');
    }
  });

  it('returns ok: false when the uncached fetch fails so UI falls back to the 5-min notice', async () => {
    const fetchFresh = vi.fn(() => Promise.reject(new Error('warehouse timed out')));

    const outcome = await completeRejudgeWithFreshFetch({
      runId: 'job-1001-sonnet-example',
      initialGatedAt: '2026-12-11T08:15:00Z',
      fetchFresh,
      coerceRows: coerceFreshGateRows,
      sleep: () => Promise.resolve(),
    });

    expect(fetchFresh).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ ok: false, error: 'warehouse timed out' });
  });

  it('pins Evals.tsx to refetch via fetchFreshGateResults after Re-judge SUCCESS (not cached gate.revalidate)', () => {
    expect(EVALS_PAGE_SRC).toContain('completeRejudgeWithFreshFetch');
    expect(EVALS_PAGE_SRC).toContain('fetchFresh: fetchFreshGateResults');
    expect(EVALS_PAGE_SRC).toContain('gate.patchData?.');
    expect(EVALS_PAGE_SRC).toContain('freshFetchFailed: false');
    expect(EVALS_PAGE_SRC).toContain('freshFetchFailed: true');
  });

  it('blocks double-clicks synchronously and enforces client cooldown after manual Refresh completion (MF-1)', () => {
    const guard = new ManualRefreshGuard(MANUAL_REFRESH_COOLDOWN_MS);
    const t0 = Date.UTC(2026, 11, 11, 8, 25, 0);

    expect(MANUAL_REFRESH_COOLDOWN_MS).toBeGreaterThanOrEqual(5_000);
    // First click enters in-flight synchronously; immediate double-click before React commits is blocked.
    expect(guard.tryStart('job-1', t0)).toBe(true);
    expect(guard.tryStart('job-1', t0 + 1)).toBe(false);
    // Different run_id is independent.
    expect(guard.tryStart('job-2', t0 + 1)).toBe(true);

    // After completion at t0 + 200, rapid clicks during the 10 s cooldown are blocked.
    const until = guard.finish('job-1', t0 + 200);
    expect(until).toBe(t0 + 200 + MANUAL_REFRESH_COOLDOWN_MS);
    expect(guard.isCoolingDown('job-1', t0 + 200 + MANUAL_REFRESH_COOLDOWN_MS - 1)).toBe(true);
    expect(guard.tryStart('job-1', t0 + 200 + MANUAL_REFRESH_COOLDOWN_MS - 1)).toBe(false);

    // Once cooldown expires, Refresh is allowed again.
    expect(guard.isCoolingDown('job-1', until)).toBe(false);
    expect(guard.tryStart('job-1', until)).toBe(true);

    // Server Retry-After larger than default cooldown extends client cooldown.
    const extendedUntil = guard.finish('job-1', until + 100, 25);
    expect(extendedUntil).toBe(until + 100 + 25_000);
    expect(guard.tryStart('job-1', until + 100 + 24_999)).toBe(false);
    expect(guard.tryStart('job-1', extendedUntil)).toBe(true);
  });

  it('pins Evals.tsx to gate manual Refresh with ManualRefreshGuard and pass refreshCooldownActive to MeasurementDetailView', () => {
    expect(EVALS_PAGE_SRC).toContain('new ManualRefreshGuard(MANUAL_REFRESH_COOLDOWN_MS)');
    expect(EVALS_PAGE_SRC).toContain('manualRefreshGuardRef.current.tryStart(runId');
    expect(EVALS_PAGE_SRC).toContain('manualRefreshGuardRef.current.finish(runId');
    expect(EVALS_PAGE_SRC).toContain('refreshCooldownActive=');
  });
});

describe('MeasurementDetailView freshness stamp, Refresh control, and Re-judge confirmation copy', () => {
  const renderView = (
    row: MeasurementDetailRow,
    rejudgeState: RejudgeUiState | null,
    resultsAsOfMs: number,
    refreshCooldownActive = false
  ) =>
    renderToStaticMarkup(
      <MemoryRouter>
        <MeasurementDetailView
          row={row}
          resultsAsOfMs={resultsAsOfMs}
          refreshCooldownActive={refreshCooldownActive}
          onRefreshResults={() => undefined}
          promotable={false}
          canMeasureAgain
          rejudgeState={rejudgeState}
          onBack={() => undefined}
          onMeasureAgain={() => undefined}
          onProposeChange={() => undefined}
          onRejudge={() => undefined}
        />
      </MemoryRouter>
    );

  it('shows "results as of HH:MM" and the Refresh control, disabling Refresh during cooldown', () => {
    const html = renderView(fixtureRow(), null, Date.UTC(2026, 11, 11, 8, 22), false);
    expect(html).toContain('data-testid="measurement-results-as-of"');
    expect(html).toContain('results as of 08:22');
    expect(html).toContain('data-testid="measurement-results-refresh"');
    expect(html).toContain('>Refresh<');

    const coolingHtml = renderView(fixtureRow(), null, Date.UTC(2026, 11, 11, 8, 22), true);
    expect(coolingHtml).toMatch(/data-testid="measurement-results-refresh"[^>]*disabled=""/);
  });

  it('shows updated verdict immediately after fresh fetch succeeds and NEVER says "updates in about 5 min"', () => {
    const afterRow = fixtureRow({
      verdict: 'better',
      card_verdict: 'better',
      card_better: '+60 pts vs baseline',
      card_incomplete_kinds: null,
      reasons: [],
      gated_at: '2026-12-11T08:25:00Z',
    });
    const html = renderView(
      afterRow,
      {
        phase: 'succeeded',
        newVerdictLabel: 'Better',
        freshFetchFailed: false,
        fetchedAt: '2026-12-11T08:25:05Z',
      },
      Date.UTC(2026, 11, 11, 8, 25)
    );
    expect(html).toContain('results as of 08:25');
    expect(html).toContain('Re-judged: new verdict is Better.');
    expect(html).not.toContain('updates in about 5 min');
  });

  it('says "updates in about 5 min" ONLY when the fresh fetch fails', () => {
    const html = renderView(
      fixtureRow(),
      {
        phase: 'succeeded',
        newVerdictLabel: null,
        freshFetchFailed: true,
      },
      Date.UTC(2026, 11, 11, 8, 22)
    );
    expect(html).toContain('Re-judge finished — updates in about 5 min.');
  });
});
