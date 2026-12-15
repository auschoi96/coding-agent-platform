// @vitest-environment node
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../../lib/test-dom';
import type { StudyCalibrationReceipt, StudySpecRevision } from '@app/shared/study-types';

vi.mock('@databricks/appkit-ui/react', () => {
  const mk = (tag: string) => {
    const Comp = ({ children, ...props }: { children?: React.ReactNode; [k: string]: unknown }) =>
      React.createElement(tag, props, children);
    Comp.displayName = `Mock_${tag}`;
    return Comp;
  };
  const Checkbox = ({
    checked,
    disabled,
    onCheckedChange,
    ...rest
  }: {
    checked?: boolean;
    disabled?: boolean;
    onCheckedChange?: (checked: boolean) => void;
    [k: string]: unknown;
  }) =>
    React.createElement('input', {
      type: 'checkbox',
      checked: Boolean(checked),
      disabled: Boolean(disabled),
      onChange: (e: { target?: { checked?: boolean } }) => onCheckedChange?.(Boolean(e?.target?.checked)),
      ...rest,
    });
  return {
    Alert: mk('div'),
    AlertDescription: mk('div'),
    AlertTitle: mk('div'),
    Badge: mk('span'),
    Button: mk('button'),
    Card: mk('div'),
    CardContent: mk('div'),
    CardDescription: mk('div'),
    CardHeader: mk('div'),
    CardTitle: mk('div'),
    Checkbox,
    Label: mk('label'),
    Skeleton: mk('div'),
  };
});

vi.mock('lucide-react', () => {
  const Icon = () => null;
  return {
    AlertTriangle: Icon,
    CheckCircle2: Icon,
    Play: Icon,
    RefreshCw: Icon,
    ShieldCheck: Icon,
  };
});

import { Step9LaunchPanel } from '@/components/studio/Step9LaunchPanel';

const CARD_DIGEST = 'a'.repeat(64);
const LOCK_DIGEST = 'b'.repeat(64);
const SUITE_DIGEST = 'c'.repeat(64);

type DomNode = {
  tagName?: string;
  textContent?: string | null;
  childNodes?: readonly object[];
  getAttribute?: (name: string) => string | null;
  [k: string]: unknown;
};

type ReactPropsBag = {
  onClick?: (e: unknown) => void;
  onChange?: (e: unknown) => void;
  disabled?: boolean;
};

function reactPropsOf(node: DomNode): ReactPropsBag | undefined {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  return key ? (node[key] as ReactPropsBag | undefined) : undefined;
}

function findNodes(root: object, predicate: (node: DomNode) => boolean): DomNode[] {
  const out: DomNode[] = [];
  const visit = (raw: object) => {
    const node = raw as DomNode;
    if (predicate(node)) out.push(node);
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(root);
  return out;
}

function findByTestId(root: object, testId: string): DomNode | undefined {
  return findNodes(root, (n) => n.getAttribute?.('data-testid') === testId)[0];
}

function makeStudy(overrides: Partial<StudySpecRevision> = {}): StudySpecRevision {
  return {
    study_id: 'step9-ui-study',
    revision_num: 4,
    status: 'calibrated',
    current_step: 9,
    owner_user: 'admin@example.com',
    assistant_session_id: null,
    created_at: '2026-12-12T00:00:00Z',
    subject: { example_ids: ['ex-1'], subject_kind: 'skill', subject_ref: 'skills/v1', redaction_checked: true },
    purpose_brief: null,
    value_card: null,
    value_card_digest: CARD_DIGEST,
    card_locked_by: 'admin@example.com',
    card_locked_at: '2026-12-12T00:05:00Z',
    metrics: null,
    claims_matrix: { suite_name: 'envs/prod/suites/demo.yaml', rows: [] },
    environment: null,
    arms_plan: {
      job_key: 'cap_harbor_regression',
      attempts: 4,
      n_concurrent: 2,
      arms: [{ name: 'current' }, { name: 'candidate', skills: 'v1' }],
    },
    study_lock_digest: LOCK_DIGEST,
    study_locked_by: 'admin@example.com',
    study_locked_at: '2026-12-12T00:10:00Z',
    ...overrides,
  };
}

function makeReceipt(): StudyCalibrationReceipt {
  return {
    calibration_id: 'cal-100',
    study_id: 'step9-ui-study',
    value_card_digest: CARD_DIGEST,
    study_lock_digest: LOCK_DIGEST,
    suite_digest: SUITE_DIGEST,
    known_answer_job_run_id: 9001,
    known_answer_reference_pass: 1,
    known_answer_nop_pass: 0,
    known_answer_fp_upper_bound: 0.05,
    gate_cal_run_id: 'job-9002',
    aa_verdict: 'no_detectable_change',
    known_bad_verdict: 'worse',
    known_good_verdict: null,
    overall_trust_status: 'pass',
    recorded_by: 'admin@example.com',
    recorded_at: '2026-12-12T01:00:00Z',
  };
}

describe('Step9LaunchPanel', () => {
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    dom = installTestDom();
  });

  afterEach(() => {
    dom.cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('disables launch button and shows Step 8 CTA when calibration receipt is missing', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const onGoStep8 = vi.fn();

    const container = dom.document.createElement('div');
    const mounted = mountReact(
      React.createElement(Step9LaunchPanel, {
        study: makeStudy({ status: 'study_locked' }),
        trustLoadState: { kind: 'ready', calibrations: [] },
        canEdit: true,
        onGoStep8,
      }),
      container
    );

    expect(findByTestId(container, 'step9-launch-blocked')).toBeTruthy();
    expect(reactPropsOf(findByTestId(container, 'prepare-step9-launch-btn')!)?.disabled).toBe(true);
    const goStep8 = findByTestId(container, 'step9-go-step8-btn');
    expect(goStep8).toBeTruthy();
    act(() => {
      reactPropsOf(goStep8!)?.onClick?.({});
    });
    expect(onGoStep8).toHaveBeenCalledTimes(1);
    expect(fetchSpy).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it('completes two-step Prepare -> unknown-cost checkbox gate -> Confirm -> receipt and surfaces STUDY_PLAN_DRIFT 409', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    let confirmMode: 'ok' | 'drift' = 'ok';

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
        calls.push({ url, body });
        if (url === '/api/cc/actions/prepare') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                confirm_token: 'tok-step9-1',
                confirm_token_id: 'tid-9',
                expires_at: '2026-12-12T02:00:00Z',
                card: {
                  action_name: 'launch_eval_run',
                  job_key: 'cap_harbor_regression',
                  target_resource: 'cap_harbor_regression:77',
                  suite: 'envs/prod/suites/demo.yaml',
                  arms: [{ name: 'candidate' }],
                  attempts: 4,
                  n_concurrent: 2,
                  estimated_cost_usd: null,
                  cost_basis_note: 'Unpriced candidate model.',
                  spend_counting_note: 'Counts against cap.',
                  requires_unknown_cost_ack: true,
                  unknown_cost_warning: 'Cost is unknown; acknowledge cap.',
                  reason: 'Step 9 launch',
                  target_part: null,
                  params_sha256: SUITE_DIGEST,
                  params_summary: 'study=step9-ui-study',
                  clicked_by: 'admin@example.com',
                  audit_notice: 'Audited.',
                  daily_spent_usd: 0,
                  daily_cap_usd: 50,
                  max_launch_usd: 25,
                  has_invisible_unicode: false,
                  expires_at: '2026-12-12T02:00:00Z',
                  study_binding: {
                    study_id: 'step9-ui-study',
                    study_revision: 4,
                    value_card_digest: CARD_DIGEST,
                    study_lock_digest: LOCK_DIGEST,
                    study_suite_digest: SUITE_DIGEST,
                    study_run_kind: 'measurement',
                  },
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          );
        }
        if (confirmMode === 'drift') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                error: 'Study plan drifted between prepare and confirm.',
                code: 'STUDY_PLAN_DRIFT',
                nextAction: 'Prepare again against the latest sealed revision.',
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } }
            )
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              action_id: 'act-step9-1',
              action_name: 'launch_eval_run',
              job_key: 'cap_harbor_regression',
              run_id: 77701,
              result_ref: 'https://ws.example.com/jobs/77/runs/77701',
              status: 'submitted',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      })
    );

    const container = dom.document.createElement('div');
    const mounted = mountReact(
      React.createElement(Step9LaunchPanel, {
        study: makeStudy(),
        trustLoadState: { kind: 'ready', calibrations: [makeReceipt()] },
        canEdit: true,
      }),
      container
    );

    // Step 1: Prepare (must not auto-confirm)
    await act(async () => {
      reactPropsOf(findByTestId(container, 'prepare-step9-launch-btn')!)?.onClick?.({});
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/cc/actions/prepare');
    expect(calls[0].body).toMatchObject({
      action_name: 'launch_eval_run',
      params: {
        study_id: 'step9-ui-study',
        study_run_kind: 'measurement',
        study_suite_digest: SUITE_DIGEST,
      },
    });
    expect(findByTestId(container, 'step9-estimated-cost')?.textContent).toBe('unknown');
    expect(reactPropsOf(findByTestId(container, 'step9-confirm-btn')!)?.disabled).toBe(true);

    // Check unknown-cost acknowledgement -> confirm enabled
    await act(async () => {
      reactPropsOf(findByTestId(container, 'step9-ack-unknown-cost')!)?.onChange?.({ target: { checked: true } });
      await Promise.resolve();
    });
    expect(reactPropsOf(findByTestId(container, 'step9-confirm-btn')!)?.disabled).toBe(false);

    // Step 2: Confirm -> receipt
    await act(async () => {
      reactPropsOf(findByTestId(container, 'step9-confirm-btn')!)?.onClick?.({});
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe('/api/cc/actions/confirm');
    expect(findByTestId(container, 'step9-confirmed')?.textContent).toContain('77701');

    // Verify STUDY_PLAN_DRIFT 409 handling
    confirmMode = 'drift';
    await act(async () => {
      reactPropsOf(findByTestId(container, 'prepare-step9-launch-btn')!)?.onClick?.({});
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      reactPropsOf(findByTestId(container, 'step9-ack-unknown-cost')!)?.onChange?.({ target: { checked: true } });
      await Promise.resolve();
    });
    await act(async () => {
      reactPropsOf(findByTestId(container, 'step9-confirm-btn')!)?.onClick?.({});
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(findByTestId(container, 'step9-launch-error')?.textContent).toContain('Study plan drift detected');
    mounted.unmount();
  });

  it('fails closed when prepare response omits study_binding or mismatches kind/identity (never enables Confirm)', async () => {
    const scenarios = [
      { label: 'missing study_binding', binding: undefined },
      {
        label: 'wrong study_run_kind',
        binding: {
          study_id: 'step9-ui-study',
          study_revision: 4,
          value_card_digest: CARD_DIGEST,
          study_lock_digest: LOCK_DIGEST,
          study_suite_digest: SUITE_DIGEST,
          study_run_kind: 'calibration',
        },
      },
      {
        label: 'wrong study_id',
        binding: {
          study_id: 'different-study',
          study_revision: 4,
          value_card_digest: CARD_DIGEST,
          study_lock_digest: LOCK_DIGEST,
          study_suite_digest: SUITE_DIGEST,
          study_run_kind: 'measurement',
        },
      },
    ];

    for (const scenario of scenarios) {
      vi.stubGlobal(
        'fetch',
        vi.fn(() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                confirm_token: 'tok-bad',
                confirm_token_id: 'tid-bad',
                expires_at: '2026-12-12T02:00:00Z',
                card: {
                  action_name: 'launch_eval_run',
                  job_key: 'cap_harbor_regression',
                  target_resource: 'cap_harbor_regression:77',
                  suite: 'envs/prod/suites/demo.yaml',
                  arms: [{ name: 'candidate' }],
                  attempts: 4,
                  n_concurrent: 2,
                  estimated_cost_usd: 10,
                  cost_basis_note: 'Estimated list cost.',
                  spend_counting_note: 'Counts against cap.',
                  requires_unknown_cost_ack: false,
                  unknown_cost_warning: null,
                  reason: 'Step 9 launch',
                  target_part: null,
                  params_sha256: SUITE_DIGEST,
                  params_summary: 'study=step9-ui-study',
                  clicked_by: 'admin@example.com',
                  audit_notice: 'Audited.',
                  daily_spent_usd: 0,
                  daily_cap_usd: 50,
                  max_launch_usd: 25,
                  has_invisible_unicode: false,
                  expires_at: '2026-12-12T02:00:00Z',
                  ...(scenario.binding ? { study_binding: scenario.binding } : {}),
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          )
        )
      );

      const container = dom.document.createElement('div');
      const mounted = mountReact(
        React.createElement(Step9LaunchPanel, {
          study: makeStudy(),
          trustLoadState: { kind: 'ready', calibrations: [makeReceipt()] },
          canEdit: true,
        }),
        container
      );

      await act(async () => {
        reactPropsOf(findByTestId(container, 'prepare-step9-launch-btn')!)?.onClick?.({});
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(findByTestId(container, 'step9-confirm-card'), scenario.label).toBeUndefined();
      expect(findByTestId(container, 'step9-confirm-btn'), scenario.label).toBeUndefined();
      expect(findByTestId(container, 'step9-launch-error')?.textContent, scenario.label).toContain('Confirm refused');
      mounted.unmount();
    }
  });

  it('discards a delayed prepare response across A -> B -> A study switches and never enables Confirm', async () => {
    let resolveDelayedPrepare: ((res: Response) => void) | null = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveDelayedPrepare = resolve;
          })
      )
    );

    const studyA = makeStudy({ study_id: 'study-a', revision_num: 4 });
    const receiptA = { ...makeReceipt(), study_id: 'study-a', calibration_id: 'cal-a' };
    const studyB = makeStudy({ study_id: 'study-b', revision_num: 7 });
    const receiptB = { ...makeReceipt(), study_id: 'study-b', calibration_id: 'cal-b' };

    const container = dom.document.createElement('div');
    const mounted = mountReact(
      React.createElement(Step9LaunchPanel, {
        study: studyA,
        trustLoadState: { kind: 'ready', calibrations: [receiptA] },
        canEdit: true,
      }),
      container
    );

    // 1. Start prepare on Study A (stays pending)
    await act(async () => {
      reactPropsOf(findByTestId(container, 'prepare-step9-launch-btn')!)?.onClick?.({});
      await Promise.resolve();
    });
    expect(resolveDelayedPrepare).not.toBeNull();

    // 2. Switch A -> B
    mounted.rerender(
      React.createElement(Step9LaunchPanel, {
        study: studyB,
        trustLoadState: { kind: 'ready', calibrations: [receiptB] },
        canEdit: true,
      })
    );

    // 3. Switch B -> A
    mounted.rerender(
      React.createElement(Step9LaunchPanel, {
        study: studyA,
        trustLoadState: { kind: 'ready', calibrations: [receiptA] },
        canEdit: true,
      })
    );

    // 4. Delayed prepare from the first visit to A now resolves — MUST be discarded!
    await act(async () => {
      resolveDelayedPrepare!(
        new Response(
          JSON.stringify({
            confirm_token: 'tok-stale-a',
            confirm_token_id: 'tid-stale-a',
            expires_at: '2026-12-12T02:00:00Z',
            card: {
              action_name: 'launch_eval_run',
              job_key: 'cap_harbor_regression',
              target_resource: 'cap_harbor_regression:77',
              suite: 'envs/prod/suites/demo.yaml',
              arms: [{ name: 'candidate' }],
              attempts: 4,
              n_concurrent: 2,
              estimated_cost_usd: 10,
              cost_basis_note: 'Estimated list cost.',
              spend_counting_note: 'Counts against cap.',
              requires_unknown_cost_ack: false,
              unknown_cost_warning: null,
              reason: 'Step 9 launch',
              target_part: null,
              params_sha256: SUITE_DIGEST,
              params_summary: 'study=study-a',
              clicked_by: 'admin@example.com',
              audit_notice: 'Audited.',
              daily_spent_usd: 0,
              daily_cap_usd: 50,
              max_launch_usd: 25,
              has_invisible_unicode: false,
              expires_at: '2026-12-12T02:00:00Z',
              study_binding: {
                study_id: 'study-a',
                study_revision: 4,
                value_card_digest: CARD_DIGEST,
                study_lock_digest: LOCK_DIGEST,
                study_suite_digest: SUITE_DIGEST,
                study_run_kind: 'measurement',
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(findByTestId(container, 'step9-confirm-card')).toBeUndefined();
    expect(findByTestId(container, 'step9-confirm-btn')).toBeUndefined();
    mounted.unmount();
  });
});
