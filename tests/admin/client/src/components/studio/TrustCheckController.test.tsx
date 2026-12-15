import React, { act, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => {
  const h = React.createElement;
  type Props = { children?: ReactNode; [k: string]: unknown };
  const passthrough = (tag: 'div' | 'span' | 'label') => {
    const Comp = ({ children, ...rest }: Props) => {
      const safe: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rest)) {
        if (k === 'className' || k === 'id' || k === 'htmlFor' || k.startsWith('data-') || k.startsWith('aria-')) {
          safe[k] = v;
        }
      }
      return h(tag, safe, children);
    };
    return Comp;
  };
  const Button = ({ children, onClick, disabled, type, ...rest }: Props) => {
    const safe: Record<string, unknown> = {
      type: (type as string | undefined) ?? 'button',
      disabled: Boolean(disabled),
      onClick: onClick as ((e: unknown) => void) | undefined,
    };
    for (const [k, v] of Object.entries(rest)) {
      if (k === 'className' || k === 'id' || k.startsWith('data-') || k.startsWith('aria-')) {
        safe[k] = v;
      }
    }
    return h('button', safe, children);
  };
  const Checkbox = ({ checked, onCheckedChange, disabled, ...rest }: Props) =>
    h('input', {
      type: 'checkbox',
      id: rest.id as string | undefined,
      'data-testid': rest['data-testid'] as string | undefined,
      checked: Boolean(checked),
      disabled: Boolean(disabled),
      onChange: (e: { target?: { checked?: boolean } }) =>
        (onCheckedChange as ((v: boolean) => void) | undefined)?.(Boolean(e?.target?.checked)),
    });
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    AlertTitle: passthrough('div'),
    Badge: passthrough('span'),
    Button,
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardDescription: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Checkbox,
    Empty: passthrough('div'),
    EmptyDescription: passthrough('div'),
    EmptyHeader: passthrough('div'),
    EmptyTitle: passthrough('div'),
    Label: passthrough('label'),
    Skeleton: passthrough('div'),
  };
});

import { installTestDom, mountReact } from '../../lib/test-dom';
import type { PrepareActionResponse } from '@app/shared/action-types';
import type { StudySpecRevision } from '@app/shared/study-types';
import { TrustCheckController } from '@/components/studio/TrustCheckController';

const DIGEST_CARD = 'a'.repeat(64);
const DIGEST_LOCK = 'b'.repeat(64);

type DomNode = {
  tagName?: string;
  textContent?: string | null;
  childNodes?: readonly object[];
  getAttribute?: (name: string) => string | null;
  [k: string]: unknown;
};

type ReactProps = {
  onClick?: (e: unknown) => void;
  onChange?: (e: unknown) => void;
  disabled?: boolean;
};

function propsOf(node: DomNode): ReactProps | undefined {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  return key ? (node[key] as ReactProps | undefined) : undefined;
}

function findByTestId(root: object, testId: string): DomNode | undefined {
  const stack: object[] = [root];
  while (stack.length > 0) {
    const cur = stack.shift() as DomNode;
    if (cur.getAttribute?.('data-testid') === testId) return cur;
    for (const c of cur.childNodes ?? []) stack.push(c);
  }
  return undefined;
}

function isDisabled(node: DomNode | undefined): boolean {
  if (!node) return false;
  if (propsOf(node)?.disabled === true) return true;
  const attr = node.getAttribute?.('disabled');
  return attr !== null && attr !== undefined && attr !== 'false';
}

async function flush(rounds = 6): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  });
}

async function click(node: DomNode | undefined): Promise<void> {
  if (!node) throw new Error('click target missing');
  const onClick = propsOf(node)?.onClick;
  if (typeof onClick !== 'function') throw new Error('onClick missing');
  await act(async () => {
    onClick({ preventDefault: () => {}, stopPropagation: () => {} });
    await Promise.resolve();
    await Promise.resolve();
  });
}

function makeStudy(overrides: Partial<StudySpecRevision> = {}): StudySpecRevision {
  return {
    study_id: 'trust-ctrl-study',
    revision_num: 3,
    status: 'study_locked',
    current_step: 8,
    owner_user: 'admin@example.com',
    assistant_session_id: null,
    created_at: '2026-12-12T00:00:00Z',
    subject: {
      example_ids: ['ex-1'],
      subject_kind: 'skill',
      subject_ref: 'demo/harness',
      redaction_checked: true,
    },
    purpose_brief: null,
    value_card: null,
    value_card_digest: DIGEST_CARD,
    card_locked_at: '2026-12-12T00:05:00Z',
    card_locked_by: 'admin@example.com',
    metrics: null,
    claims_matrix: { suite_name: 'envs/prod/suites/demo-suite.yaml', rows: [] },
    environment: null,
    arms_plan: {
      job_key: 'cap_harbor_regression',
      attempts: 3,
      n_concurrent: 2,
      arms: [{ name: 'current' }, { name: 'candidate' }],
    },
    study_lock_digest: DIGEST_LOCK,
    study_locked_at: '2026-12-12T00:10:00Z',
    study_locked_by: 'admin@example.com',
    ...overrides,
  };
}

function makePrepareResponse(overrides: Partial<PrepareActionResponse['card']> = {}): PrepareActionResponse {
  return {
    confirm_token: 'signed-token-1',
    confirm_token_id: 'tid-1',
    expires_at: '2026-12-12T01:00:00Z',
    card: {
      action_name: 'launch_known_answer',
      job_key: 'cap_known_answer',
      target_resource: 'cap_known_answer:42',
      suite: 'envs/prod/suites/demo-suite.yaml',
      arms: [],
      attempts: 1,
      n_concurrent: 1,
      estimated_cost_usd: 0,
      cost_basis_note: 'Known-answer check runs deterministic reference and nop trials ($0.00 model spend).',
      spend_counting_note: 'Counts against 24h cap.',
      requires_unknown_cost_ack: false,
      unknown_cost_warning: null,
      reason: 'Step 8 Layer A',
      target_part: null,
      params_sha256: 'd'.repeat(64),
      params_summary: 'suite=envs/prod/suites/demo-suite.yaml',
      clicked_by: 'admin@example.com',
      audit_notice: 'Recorded to cap_obs.app_actions_v1.',
      daily_spent_usd: 0,
      daily_cap_usd: 50,
      max_launch_usd: 25,
      has_invisible_unicode: false,
      expires_at: '2026-12-12T01:00:00Z',
      study_binding: {
        study_id: 'trust-ctrl-study',
        study_revision: 3,
        value_card_digest: DIGEST_CARD,
        study_lock_digest: DIGEST_LOCK,
        study_run_kind: 'calibration',
      },
      ...overrides,
    },
  };
}

describe('TrustCheckController', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps H4 disabled "Not connected in this release" state when study is unsealed or caller is read-only', () => {
    const dom = installTestDom();
    const draft = makeStudy({ status: 'draft', study_lock_digest: null });
    const container = dom.document.createElement('div');
    const mounted = mountReact(
      <TrustCheckController study={draft} loadState={{ kind: 'ready', calibrations: [] }} canEdit={true} />,
      container
    );

    expect(isDisabled(findByTestId(container, 'launch-known-answer-btn'))).toBe(true);
    expect(isDisabled(findByTestId(container, 'launch-calibration-btn'))).toBe(true);
    expect(isDisabled(findByTestId(container, 'proceed-step9-btn'))).toBe(true);
    expect(container.textContent).toContain('Not connected in this release');
    mounted.unmount();

    const sealed = makeStudy();
    const roContainer = dom.document.createElement('div');
    const roMounted = mountReact(
      <TrustCheckController study={sealed} loadState={{ kind: 'ready', calibrations: [] }} canEdit={false} />,
      roContainer
    );
    expect(isDisabled(findByTestId(roContainer, 'launch-known-answer-btn'))).toBe(true);
    expect(isDisabled(findByTestId(roContainer, 'launch-calibration-btn'))).toBe(true);
    roMounted.unmount();
  });

  it('runs two-step prepare -> confirm for Layer A without auto-confirming, and keeps Step 9 proceed disabled', async () => {
    const dom = installTestDom();
    const onRefresh = vi.fn();
    const requests: Array<{ url: string; body: unknown }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const body: unknown = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null;
        requests.push({ url, body });
        if (url === '/api/cc/actions/prepare') {
          return Promise.resolve(
            new Response(JSON.stringify(makePrepareResponse()), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              action_id: 'act-ka-1',
              action_name: 'launch_known_answer',
              job_key: 'cap_known_answer',
              job_id: 42,
              run_id: 'job-9991',
              result_ref: 'https://example.databricks.com/jobs/42/runs/9991',
              estimated_cost_usd: 0,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      })
    );

    const container = dom.document.createElement('div');
    const mounted = mountReact(
      <TrustCheckController
        study={makeStudy()}
        loadState={{ kind: 'ready', calibrations: [] }}
        canEdit={true}
        onRefresh={onRefresh}
      />,
      container
    );

    const kaBtn = findByTestId(container, 'launch-known-answer-btn');
    const calBtn = findByTestId(container, 'launch-calibration-btn');
    const step9Btn = findByTestId(container, 'proceed-step9-btn');
    expect(isDisabled(kaBtn)).toBe(false);
    expect(isDisabled(calBtn)).toBe(false);
    expect(isDisabled(step9Btn)).toBe(true);

    // Clicking launch calls prepare ONLY (never auto-confirms)
    await click(kaBtn);
    await flush();
    expect(requests.map((r) => r.url)).toEqual(['/api/cc/actions/prepare']);
    expect(findByTestId(container, 'trust-check-confirm-card')).toBeTruthy();
    expect(findByTestId(container, 'trust-check-study-binding')?.textContent).toContain('trust-ctrl-study');

    // Explicit confirm triggers POST /api/cc/actions/confirm
    await click(findByTestId(container, 'trust-check-confirm-btn'));
    await flush();
    expect(requests.map((r) => r.url)).toEqual(['/api/cc/actions/prepare', '/api/cc/actions/confirm']);
    expect(findByTestId(container, 'trust-check-confirmed')?.textContent).toContain('job-9991');
    expect(onRefresh).toHaveBeenCalledTimes(1);

    mounted.unmount();
  });

  it('enforces unknown-cost acknowledgement checkbox on Layer B calibration before enabling Confirm & Launch', async () => {
    const dom = installTestDom();
    const requests: Array<{ url: string; body: unknown }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const body: unknown = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : null;
        requests.push({ url, body });
        if (url === '/api/cc/actions/prepare') {
          return Promise.resolve(
            new Response(
              JSON.stringify(
                makePrepareResponse({
                  action_name: 'launch_eval_run',
                  job_key: 'cap_harbor_regression',
                  target_resource: 'cap_harbor_regression:77',
                  arms: [
                    { name: 'aa-null', variant: 'cal:aa-null' },
                    { name: 'known-bad', variant: 'cal:known-bad' },
                  ],
                  attempts: 3,
                  n_concurrent: 2,
                  estimated_cost_usd: null,
                  requires_unknown_cost_ack: true,
                  unknown_cost_warning: 'Cost unknown for unpriced model.',
                  calibration_mode: true,
                })
              ),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              action_id: 'act-cal-1',
              action_name: 'launch_eval_run',
              job_key: 'cap_harbor_regression',
              job_id: 77,
              run_id: 'job-8881',
              result_ref: null,
              estimated_cost_usd: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      })
    );

    const container = dom.document.createElement('div');
    const mounted = mountReact(
      <TrustCheckController study={makeStudy()} loadState={{ kind: 'ready', calibrations: [] }} canEdit={true} />,
      container
    );

    await click(findByTestId(container, 'launch-calibration-btn'));
    await flush();

    // Unpriced cost must render as 'unknown', NEVER '$0'
    expect(findByTestId(container, 'trust-check-estimated-cost')?.textContent).toBe('unknown');
    expect(isDisabled(findByTestId(container, 'trust-check-confirm-btn'))).toBe(true);

    // Check unknown-cost acknowledgement box
    const ackBox = findByTestId(container, 'trust-check-ack-unknown-cost');
    expect(ackBox).toBeTruthy();
    await act(async () => {
      propsOf(ackBox!)?.onChange?.({ target: { checked: true } });
      await Promise.resolve();
    });
    await flush();

    expect(isDisabled(findByTestId(container, 'trust-check-confirm-btn'))).toBe(false);
    await click(findByTestId(container, 'trust-check-confirm-btn'));
    await flush();

    expect(requests).toHaveLength(2);
    expect(requests[1].body).toEqual({ confirm_token: 'signed-token-1', acknowledge_unknown_cost: true });
    expect(findByTestId(container, 'trust-check-confirmed')?.textContent).toContain('job-8881');

    mounted.unmount();
  });

  it('renders broker refusals (e.g. STUDY_PLAN_DRIFT 409) with error and nextAction', async () => {
    const dom = installTestDom();
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: 'Study revision mismatch: requested rev 3, latest sealed rev is 4',
              nextAction: 'Reload the latest sealed study revision and prepare the launch again.',
              code: 'STUDY_PLAN_DRIFT',
            }),
            { status: 409, headers: { 'Content-Type': 'application/json' } }
          )
        )
      )
    );

    const container = dom.document.createElement('div');
    const mounted = mountReact(
      <TrustCheckController study={makeStudy()} loadState={{ kind: 'ready', calibrations: [] }} canEdit={true} />,
      container
    );

    await click(findByTestId(container, 'launch-known-answer-btn'));
    await flush();

    const errAlert = findByTestId(container, 'trust-check-launch-error');
    expect(errAlert).toBeTruthy();
    expect(errAlert?.textContent).toContain('Study plan drift detected');
    expect(errAlert?.textContent).toContain('Reload the latest sealed study revision');

    mounted.unmount();
  });
});
