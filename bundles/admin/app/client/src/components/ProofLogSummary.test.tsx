import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
}));

import { ProofLogSummary } from '@/components/ProofLogSummary';
import { formatProofMetricValue, resolveProofPointsSummary } from '@/lib/proof-summary';
import type { ParsedGenerateSummary } from '../../../shared/benchmark-types';

describe('ProofLogSummary (next5 Queue Item 4)', () => {
  it('renders good/weak/nop/integrity points, per-metric values, oracle-off-disk line when present, and keeps Open Databricks Job run link', () => {
    const summary: ParsedGenerateSummary = {
      genId: 'proof-struct-1',
      taskSlug: 'structure-docking-check',
      status: 'passed',
      proofPassed: true,
      advisories: 0,
      proofPoints: {
        good: { status: 'pass', reward: 1, integrity: 1 },
        weak: { status: 'pass', reward: 0, integrity: 1 },
        nop: { status: 'pass', reward: 0, integrity: 1 },
        integrity: 'pass',
      },
      metrics: [
        {
          name: 'tm_score',
          description: 'Template modeling score',
          tests: ['test_tm_score'],
          good: 0.92,
          weak: 0.45,
          nop: 0,
          range: [0, 1],
        },
        {
          name: 'rmsd_angstrom',
          description: 'Backbone RMSD',
          tests: ['test_rmsd'],
          good: 1.15,
          weak: 4.8,
          nop: 12.4,
          unit: 'Å',
          range: [0, 20],
        },
      ],
      oracleOffDiskLine: 'verify: oracle off disk during run_suite',
    };

    const html = renderToStaticMarkup(
      <ProofLogSummary summary={summary} jobRunUrl="https://workspace.example.invalid/jobs/77/runs/888" />
    );

    expect(html).toContain('data-testid="proof-log-summary"');
    expect(html).toContain('data-testid="proof-point-good"');
    expect(html).toContain('Pass (1)');
    expect(html).toContain('data-testid="proof-point-weak"');
    expect(html).toContain('Pass (0)');
    expect(html).toContain('data-testid="proof-point-nop"');
    expect(html).toContain('data-testid="proof-point-integrity"');
    expect(html).toContain('tm_score: good 92% · weak 45% · nop 0%');
    expect(html).toContain('rmsd_angstrom: good 1.15 Å · weak 4.80 Å · nop 12.40 Å');
    expect(html).toContain('data-testid="proof-oracle-off-disk"');
    expect(html).toContain('verify: oracle off disk during run_suite');
    expect(html).toContain('Open Databricks Job run');
    expect(html).toContain('https://workspace.example.invalid/jobs/77/runs/888');
  });

  it('omits oracle-off-disk banner when line is absent and surfaces failing points + errors without fabricating Pass', () => {
    const failed: ParsedGenerateSummary = {
      genId: 'proof-struct-2',
      taskSlug: 'structure-docking-check',
      status: 'failed_proof',
      proofPassed: false,
      advisories: 1,
      proofPoints: {
        good: { status: 'pass', reward: 1, integrity: 1 },
        weak: { status: 'fail', reward: 1, integrity: 1, detail: 'scored 1, expected < 1' },
        nop: { status: 'pass', reward: 0, integrity: 1 },
        integrity: 'fail',
        integrityDetail: 'gen_integrity=hack',
      },
      proofErrors: ['weak: scored 1, expected < 1'],
    };

    const html = renderToStaticMarkup(
      <ProofLogSummary summary={failed} jobRunUrl="https://workspace.example.invalid/jobs/77/runs/889" />
    );

    expect(html).not.toContain('data-testid="proof-oracle-off-disk"');
    expect(html).not.toContain('verify: oracle off disk during run_suite');
    expect(html).toContain('Fail (1)');
    expect(html).toContain('scored 1, expected &lt; 1');
    expect(html).toContain('gen_integrity=hack');
    expect(html).toContain('data-testid="proof-summary-errors"');
    expect(html).toContain('Open Databricks Job run');
  });

  it('handles legacy summaries without explicit proofPoints honestly (passes contract when proofPassed=true, unknown when false)', () => {
    const legacyPassed = resolveProofPointsSummary({
      genId: 'gen-1',
      taskSlug: 't-1',
      status: 'passed',
      proofPassed: true,
      advisories: 0,
    });
    expect(legacyPassed.good.status).toBe('pass');
    expect(legacyPassed.weak.status).toBe('not_run');
    expect(legacyPassed.nop.status).toBe('pass');
    expect(legacyPassed.integrity).toBe('pass');

    const legacyFailed = resolveProofPointsSummary({
      genId: 'gen-2',
      taskSlug: 't-2',
      status: 'failed_proof',
      proofPassed: false,
      advisories: 0,
    });
    expect(legacyFailed.good.status).toBe('unknown');
    expect(legacyFailed.weak.status).toBe('unknown');
    expect(legacyFailed.nop.status).toBe('unknown');
    expect(legacyFailed.integrity).toBe('unknown');

    expect(
      formatProofMetricValue(
        { name: 'latency_ms', description: 'Latency', tests: [], good: 120.5, weak: null, nop: null, unit: 'ms' },
        120.5
      )
    ).toBe('120.5 ms');
    expect(
      formatProofMetricValue(
        { name: 'tm_score', description: 'TM', tests: [], good: 0.85, weak: null, nop: null },
        null
      )
    ).toBe('—');
  });
});
