import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  APP_ACTIONS_AUDIT_NOTICE,
  SPEND_COUNTING_NOTE,
  formatUnknownCostWarning,
  type PrepareActionResponse,
} from '@app/shared/action-types';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'label') => {
    function MockUi({
      children,
      variant,
      disabled,
      className,
    }: {
      children?: ReactNode;
      variant?: string;
      disabled?: boolean;
      className?: string;
      [k: string]: unknown;
    }) {
      const attrs = {
        ...(variant ? { 'data-variant': variant } : {}),
        ...(className ? { className } : {}),
      };
      if (tag === 'button') {
        return (
          <button type="button" disabled={Boolean(disabled)} {...attrs}>
            {children}
          </button>
        );
      }
      if (tag === 'span') return <span {...attrs}>{children}</span>;
      if (tag === 'label') return <label {...attrs}>{children}</label>;
      return <div {...attrs}>{children}</div>;
    }
    return MockUi;
  };
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    AlertTitle: passthrough('div'),
    Badge: passthrough('span'),
    Button: passthrough('button'),
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardFooter: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Checkbox: ({ id }: { id: string }) => <input id={id} type="checkbox" />,
    Label: 'label',
  };
});

import { ActionConfirmCard, VisibleUnicodeText } from '@/components/ActionConfirmCard';

function makePrepared(overrides: Partial<PrepareActionResponse['card']> = {}): PrepareActionResponse {
  return {
    confirm_token: 'tok.sig',
    confirm_token_id: 'tok-1234',
    expires_at: '2026-12-01T06:00:00.000Z',
    card: {
      action_name: 'launch_eval_run',
      job_key: 'cap_harbor_regression',
      target_resource: 'cap_harbor_regression:12345',
      suite: 'suites/calibrated.yaml',
      arms: [{ name: 'v2', skills: 'skills/release-notes/v2' }],
      attempts: 3,
      n_concurrent: 2,
      estimated_cost_usd: 4.5,
      cost_basis_note:
        'Estimated from prices.yaml × calibrated per-trial tokens (docs/evidence/m15-calibration.md): 10 tasks × 3 attempts × 2 arms',
      spend_counting_note: SPEND_COUNTING_NOTE,
      requires_unknown_cost_ack: false,
      unknown_cost_warning: null,
      reason: 'Verify sonnet baseline',
      target_part: 'coding_default',
      params_sha256: 'a'.repeat(64),
      params_summary: 'job=cap_harbor_regression suite=suites/calibrated.yaml',
      clicked_by: 'approver@example.com',
      audit_notice: APP_ACTIONS_AUDIT_NOTICE,
      daily_spent_usd: 5.0,
      daily_cap_usd: 30.0,
      max_launch_usd: 15.0,
      has_invisible_unicode: false,
      expires_at: '2026-12-01T06:00:00.000Z',
      ...overrides,
    },
  };
}

describe('ActionConfirmCard', () => {
  it('associates each unknown-cost label with its own review when two suites are open', () => {
    const prepared = makePrepared({ arms: [], estimated_cost_usd: null, requires_unknown_cost_ack: true });
    const html = renderToStaticMarkup(
      <>
        <ActionConfirmCard guidedSuite prepared={prepared} />
        <ActionConfirmCard guidedSuite prepared={prepared} />
      </>
    );
    const ids = Array.from(html.matchAll(/<input id="([^"]+)"/g), (match) => match[1]);
    expect(new Set(ids).size).toBe(2);
    expect(Array.from(html.matchAll(/<label for="([^"]+)"/g), (match) => match[1])).toEqual(ids);
  });

  it('renders audit notice, spend summary, and enables confirm when cost is known', () => {
    const html = renderToStaticMarkup(<ActionConfirmCard prepared={makePrepared()} />);
    expect(html).toContain(APP_ACTIONS_AUDIT_NOTICE);
    expect(html).toContain('suites/calibrated.yaml');
    expect(html).toContain('$4.50');
    expect(html).toContain('$5.00 / $30.00');
    expect(html).toContain('today&#x27;s spend counts every launch started');
    expect(html).toContain('docs/evidence/m15-calibration.md');
    expect(html).not.toContain('Invisible Unicode detected');
    expect(html).not.toContain('disabled=""');
  });

  it('renders crisp, non-duplicated unknown-cost warning and disables confirm until acknowledged when cost is null', () => {
    const warning = formatUnknownCostWarning(15, 30);
    const html = renderToStaticMarkup(
      <ActionConfirmCard
        prepared={makePrepared({
          estimated_cost_usd: null,
          requires_unknown_cost_ack: true,
          unknown_cost_warning: warning,
        })}
      />
    );
    expect(html).toContain(
      'Cost unknown: counted as $15. With the daily cap that allows 2 launches per 24 hours; a launch that fails to start still counts (refusals before the &#x27;started&#x27; row are free); the real cost can be higher.'
    );
    expect(html).not.toContain('against today&#x27;s limit');
    expect(html).toContain('disabled=""');
  });

  it('W1: pins exact unknown-cost card text at $25 / $30 including free refusals note rendered strictly once', () => {
    const warning = formatUnknownCostWarning(25, 30);
    expect(warning).toBe(
      "Cost unknown: counted as $25. With the daily cap that allows 1 launch per 24 hours; a launch that fails to start still counts (refusals before the 'started' row are free); the real cost can be higher."
    );
    const html = renderToStaticMarkup(
      <ActionConfirmCard
        prepared={makePrepared({
          estimated_cost_usd: null,
          requires_unknown_cost_ack: true,
          max_launch_usd: 25,
          daily_cap_usd: 30,
          unknown_cost_warning: warning,
        })}
      />
    );
    const expectedHtml =
      'Cost unknown: counted as $25. With the daily cap that allows 1 launch per 24 hours; a launch that fails to start still counts (refusals before the &#x27;started&#x27; row are free); the real cost can be higher.';
    expect(html).toContain(expectedHtml);
    expect(html.split('refusals before the &#x27;started&#x27; row are free').length - 1).toBe(1);
  });

  it('pins exact unshipped-suite unknown-cost card text at $25 / $30 with free refusals note rendered strictly once', () => {
    const warning = formatUnknownCostWarning(25, 30, { unshippedSuite: true });
    expect(warning).toBe(
      "Cost unknown (this suite isn't one the release ships): counted as $25. With the daily cap that allows 1 launch per 24 hours; a launch that fails to start still counts (refusals before the 'started' row are free); the real cost can be higher."
    );
    const html = renderToStaticMarkup(
      <ActionConfirmCard
        prepared={makePrepared({
          suite: 'envs/prod/suites/custom.yaml',
          estimated_cost_usd: null,
          requires_unknown_cost_ack: true,
          max_launch_usd: 25,
          daily_cap_usd: 30,
          unknown_cost_warning: warning,
        })}
      />
    );
    expect(html).toContain(
      'Cost unknown (this suite isn&#x27;t one the release ships): counted as $25. With the daily cap that allows 1 launch per 24 hours; a launch that fails to start still counts (refusals before the &#x27;started&#x27; row are free); the real cost can be higher.'
    );
    expect(html.split('refusals before the &#x27;started&#x27; row are free').length - 1).toBe(1);
    expect(html).toContain('disabled=""');
  });

  it('escapes Cf/Co/Tag invisible Unicode characters (including U+FFF9) visibly as red <U+XXXX> with warning badge', () => {
    const sneaky = `ok\u200Bmid\uE000\u{E0061}\uFFF9end`;
    const html = renderToStaticMarkup(
      <ActionConfirmCard
        prepared={makePrepared({
          reason: sneaky,
          has_invisible_unicode: true,
        })}
      />
    );
    expect(html).toContain('Invisible Unicode detected');
    expect(html).toContain('data-invisible-unicode="true"');
    expect(html).toContain('text-red-600');
    expect(html).toContain('&lt;U+200B&gt;');
    expect(html).toContain('&lt;U+E000&gt;');
    expect(html).toContain('&lt;U+E0061&gt;');
    expect(html).toContain('&lt;U+FFF9&gt;');

    const segHtml = renderToStaticMarkup(<VisibleUnicodeText text={sneaky} />);
    expect(segHtml).toContain('&lt;U+200B&gt;');
    expect(segHtml).toContain('&lt;U+FFF9&gt;');
  });

  it('escapes all Default_Ignorable_Code_Point chars (CGJ U+034F, VS16 U+FE0F, U+E0100, Hangul fillers U+3164/U+FFA0) visibly in red', () => {
    const ignorable = `a\u034fb\ufe0fc\u{e0100}d\u3164e\uffa0f`;
    const html = renderToStaticMarkup(<VisibleUnicodeText text={ignorable} />);
    expect(html).toContain('data-invisible-unicode="true"');
    expect(html).toContain('text-red-600');
    expect(html).toContain('&lt;U+034F&gt;');
    expect(html).toContain('&lt;U+FE0F&gt;');
    expect(html).toContain('&lt;U+E0100&gt;');
    expect(html).toContain('&lt;U+3164&gt;');
    expect(html).toContain('&lt;U+FFA0&gt;');
  });

  it('renders trial-only candidate model notice verbatim when card.trial_only_model_notes is present', () => {
    const note =
      "test_cat.cap_gateway.coding_fast isn't on Claude Code's model list. This run lists it for the eval trials only; developers won't see it until a change set adds it.";
    const html = renderToStaticMarkup(
      <ActionConfirmCard prepared={makePrepared({ trial_only_model_notes: [note] })} />
    );
    expect(html).toContain('Trial-only candidate model');
    expect(html).toContain('test_cat.cap_gateway.coding_fast isn&#x27;t on Claude Code&#x27;s model list.');
    expect(html).toContain(
      'This run lists it for the eval trials only; developers won&#x27;t see it until a change set adds it.'
    );
  });

  it('renders governed subagents_dir on the confirm card for candidate arms and top-level runs', () => {
    const subDir = '/Volumes/test_cat/cap_evals/study_config/subagents/factory-v1';
    const html = renderToStaticMarkup(
      <ActionConfirmCard
        prepared={makePrepared({
          arms: [{ name: 'f0-cc', subagents_dir: subDir }],
        })}
      />
    );
    expect(html).toContain('data-testid="confirm-card-subagents"');
    expect(html).toContain(`f0-cc=${subDir}`);
  });

  it('renders BYO command arm details, instructions_file, and claude_dropins_dir on the confirm card without leaking env values', () => {
    const instr = '/Volumes/test_cat/cap_evals/study_config/instructions/factory-cc/CLAUDE.md';
    const dropins = '/Volumes/test_cat/cap_evals/study_config/dropins/byo-ok';
    const cfg = '/Volumes/test_cat/cap_evals/study_config/byo/factory-a/config';
    const html = renderToStaticMarkup(
      <ActionConfirmCard
        prepared={makePrepared({
          arms: [
            { name: 'factory-cc', instructions_file: instr },
            {
              name: 'factory-byo',
              agent: 'command',
              claude_dropins_dir: dropins,
              command_argv_json: '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
              command_config_dir: cfg,
              command_env_allowlist: ['CAP_ARM_LABEL=secret-free-val'],
            },
          ],
        })}
      />
    );
    expect(html).toContain('data-testid="confirm-card-instructions"');
    expect(html).toContain(instr);
    expect(html).toContain('data-testid="confirm-card-dropins"');
    expect(html).toContain(dropins);
    expect(html).toContain('data-testid="confirm-card-byo-arms"');
    expect(html).toContain('factory-byo');
    expect(html).toContain(cfg);
    expect(html).toContain('env_keys=CAP_ARM_LABEL');
    expect(html).not.toContain('secret-free-val');
  });
});
