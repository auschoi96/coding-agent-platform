import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ConfigPopover } from '@/components/ConfigPopover';
import { CONFIG_FINGERPRINT_FIELDS, type ConfigVersionRow } from '@app/shared/evals-config-version';

function makeConfig(overrides: Partial<ConfigVersionRow> = {}): ConfigVersionRow {
  return {
    run_id: 'job-cand-1',
    measurement_id: 'cmp-1',
    is_reference: false,
    config_fingerprint: 'a'.repeat(32),
    first_seen_at: '2026-12-10T20:10:00Z',
    first_seen_date: 'Dec 10',
    measurement_count: 2,
    suite_digest: 'b'.repeat(16),
    run_started_at: '2026-12-10T20:10:00Z',
    baseline_config_fingerprint: 'c'.repeat(32),
    diff_fields: ['skills'],
    config_version_name: 'Claude Code · claude-sonnet-5-5 + example-skill · Dec 10',
    harness: 'claude-code',
    harness_version: '2.4.1',
    model: 'test_cat.cap_gateway.coding_default',
    configured_primary_model: 'anthropic/claude-sonnet-5-5',
    reasoning_effort: 'medium',
    skills: ['example-skill'],
    mcp_servers: [],
    policy_digest: 'd'.repeat(16),
    variant: 'default',
    kit_commit: 'e'.repeat(12),
    ...overrides,
  };
}

describe('ConfigPopover (Head C)', () => {
  it('renders all 10 fingerprint fields, Changed badge on differing fields, and provenance footer (C_M5 guard)', () => {
    const baseline = makeConfig({
      run_id: 'job-ref-1',
      is_reference: true,
      config_fingerprint: 'c'.repeat(32),
      config_version_name: 'Claude Code · claude-sonnet-5-5 · Dec 10',
      skills: [],
      diff_fields: [],
    });
    const candidate = makeConfig();

    const html = renderToStaticMarkup(
      <ConfigPopover config={candidate} baselineConfig={baseline} defaultOpen onFilterByConfig={() => {}} />
    );

    expect(html).toContain('data-testid="config-popover"');
    expect(html).toContain('Configuration version');
    expect(html).toContain('Claude Code · claude-sonnet-5-5 + example-skill · Dec 10');

    // Every one of the 10 fingerprint fields must appear in the popover.
    for (const field of CONFIG_FINGERPRINT_FIELDS) {
      expect(html).toContain(`data-testid="config-popover-row-${field}"`);
    }

    // Only skills changed vs baseline -> Changed badge appears on skills, not on harness.
    expect(html).toContain('data-testid="config-popover-changed-skills"');
    expect(html).toContain('Changed');
    expect(html).not.toContain('data-testid="config-popover-changed-harness"');

    // Provenance footer & filter link.
    expect(html).toContain('Differs from Claude Code · claude-sonnet-5-5 · Dec 10 in one thing: skill.');
    expect(html).toContain('First seen Dec 10, used in 2 measurements.');
    expect(html).toContain('See measurements with this configuration');
  });

  it('starts closed by default and exposes an accessible trigger button', () => {
    const html = renderToStaticMarkup(<ConfigPopover config={makeConfig()} />);
    expect(html).toContain('data-testid="config-popover-trigger-job-cand-1"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).not.toContain('data-testid="config-popover"');
  });
});
