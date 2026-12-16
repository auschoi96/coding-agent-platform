import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ConfirmActionResponse } from '@app/shared/action-types';
import { TrustCheckLaunchCard } from '@/components/studio/TrustCheckLaunchCard';

vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: 'div',
  AlertDescription: 'div',
  AlertTitle: 'div',
  Button: 'button',
}));

function renderResult(overrides: Partial<ConfirmActionResponse>) {
  const result: ConfirmActionResponse = {
    action_id: 'act-1',
    action_name: 'launch_eval_run',
    job_key: 'cap_harbor_regression',
    job_id: '42',
    run_id: '123',
    result_ref: null,
    estimated_cost_usd: 4,
    ...overrides,
  };
  return renderToStaticMarkup(
    <TrustCheckLaunchCard
      guided
      launch={{
        state: { kind: 'confirmed', guided: true, launchKind: 'calibration', result },
        busy: false,
        prepareKnownAnswer: vi.fn(),
        prepareCalibration: vi.fn(),
        setAckUnknownCost: vi.fn(),
        confirmPending: vi.fn(),
        dismiss: vi.fn(),
      }}
    />
  );
}

describe('TrustCheckLaunchCard launch outcomes', () => {
  it('warns even if only the partial flag is present', () => {
    const html = renderResult({ partial_launch: true });
    expect(html).toContain('trust-check-partial-launch');
    expect(html).toContain('duplicate paid work');
    expect(html).not.toContain('trust-check-dismiss-btn');
    expect(html).not.toContain('Calibration launched');
  });

  it('reports failed children with no partial flag or started children', () => {
    const html = renderResult({
      run_id: '',
      failed_children: [{ role: 'guard', suite: 'guard.yaml', error: 'Quota exceeded' }],
      audit_warning: 'Audit incomplete',
    });
    expect(html).toContain('Failed to start (1)');
    expect(html).toContain('guard.yaml');
    expect(html).toContain('Quota exceeded');
    expect(html).toContain('Audit incomplete');
    expect(html).not.toContain('trust-check-confirmed');
    expect(html).not.toContain('trust-check-dismiss-btn');
  });

  it('keeps individual job links safe and shows cancellation requests without promising completion', () => {
    const html = renderResult({
      partial_launch: true,
      child_runs: [{ role: 'value', suite: 'value.yaml', run_id: '123', result_ref: 'javascript:alert(1)' }],
      cancel_results: [{ role: 'value', suite: 'value.yaml', run_id: '123', cancelled: true }],
    });
    expect(html).toContain('run 123');
    expect(html).toContain('Cancellation requested');
    expect(html).not.toContain('javascript:');
  });

  it('shows successful group runs and keeps normal dismissal', () => {
    const html = renderResult({
      failed_children: [],
      child_runs: [
        { role: 'value', suite: 'value.yaml', run_id: '123', result_ref: 'https://example.com/runs/123' },
        { role: 'guard', suite: 'guard.yaml', run_id: '456', result_ref: null },
      ],
    });
    expect(html).toContain('trust-check-confirmed');
    expect(html).toContain('Started (2)');
    expect(html).toContain('https://example.com/runs/123');
    expect(html).toContain('run 456');
    expect(html).toContain('trust-check-dismiss-btn');
    expect(html).not.toContain('trust-check-partial-launch');
  });
});
