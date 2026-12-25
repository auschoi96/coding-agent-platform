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
import type { LaunchEvalRunInput, PrepareActionResponse } from '@app/shared/action-types';
import type { StudyCalibrationReceipt, StudySpecRevision } from '@app/shared/study-types';
import type { TrustCheckLoadState } from '@/components/studio/TrustCheckPanel';
import { TrustCheckController } from '@/components/studio/TrustCheckController';
import { KitContext } from '@/lib/kit';
import { clearStudySubmissions } from '@/lib/study-submission';
import type { StudioLaunchRecord } from '@app/shared/studio-launch-history';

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
  checked?: boolean;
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
    claims_matrix: {
      suite_name: 'envs/prod/suites/demo-suite.yaml',
      sealed_suite_digest: 'c'.repeat(64),
      rows: Array.from({ length: 7 }, (_, i) => ({
        task_slug: 'case-' + i,
        claim_id: 'C1',
        claims_covered: ['C1'],
        origin: 'uploaded' as const,
        work_type: 'repair',
        prompt_goal: 'Fix the report',
        gating_reward_rule: 'correct == 1',
        report_only_metrics: [],
      })),
    },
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
      studio_once: true,
      installed_release: 'a'.repeat(64),
      installed_inputs_digest: 'b'.repeat(64),
      task_count: 7,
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
        study_suite_digest: 'c'.repeat(64),
        study_run_kind: 'calibration',
      },
      ...overrides,
    },
  };
}

function receipt(overrides: Partial<StudyCalibrationReceipt> = {}): StudyCalibrationReceipt {
  return {
    study_id: 'trust-ctrl-study',
    calibration_id: 'cal-job-8881-trust-ctrl-study',
    value_card_digest: DIGEST_CARD,
    study_lock_digest: DIGEST_LOCK,
    suite_digest: 'c'.repeat(64),
    gate_cal_run_id: 'job-8881',
    overall_trust_status: 'pass',
    known_answer_job_run_id: 123,
    known_answer_fp_upper_bound: 0.04,
    known_answer_reference_pass: 1,
    known_answer_nop_pass: 0,
    aa_verdict: 'no_detectable_change',
    known_bad_verdict: 'worse',
    known_good_verdict: null,
    recorded_by: 'admin@example.com',
    recorded_at: '2026-12-12T01:00:00Z',
    ...overrides,
  };
}

const stageUrl = '/api/cc/studies/trust-ctrl-study/byo-config-stage';

function requestBody(init: RequestInit): unknown {
  if (typeof init.body !== 'string') throw new Error('Expected JSON request body');
  return JSON.parse(init.body);
}

function stageResponse(init: RequestInit) {
  const { bundle_slug } = requestBody(init) as { bundle_slug: string };
  const combined_slug = `trust-ctrl-study-${bundle_slug}`;
  return {
    study_id: 'trust-ctrl-study',
    bundle_slug,
    combined_slug,
    instructions_file: `/Volumes/demo_cat/cap_evals/study_config/instructions/${combined_slug}/CLAUDE.md`,
  };
}

function prepareParams(init: RequestInit) {
  return (requestBody(init) as { params: LaunchEvalRunInput }).params;
}

const complete: StudioLaunchRecord = {
  kind: 'known_answer',
  status: 'succeeded',
  runId: '123',
  grader: { state: 'eligible', tested: 14, falsePasses: 0, references: 7, upper: 0.232, suiteDigest: 'c'.repeat(64) },
};
const calibrationRun: StudioLaunchRecord = { kind: 'calibration', status: 'running', runId: '8881' };
function runningCheck(overrides: Partial<NonNullable<StudioLaunchRecord['calibration']>> = {}): StudioLaunchRecord {
  return {
    ...calibrationRun,
    calibration: {
      jobId: '987654321098765432',
      phase: 'running',
      startedAtMs: Date.now() - 65000,
      cases: 7,
      attempts: 3,
      setups: 3,
      concurrency: 2,
      ...overrides,
    },
  };
}

async function guidedCheck(
  launches: StudioLaunchRecord[] = [complete],
  studioConversation = false,
  afterConfirm: StudioLaunchRecord = { ...calibrationRun, status: 'succeeded' }
) {
  vi.useFakeTimers();
  const dom = installTestDom();
  const onRefresh = vi.fn();
  const onProceedStep9 = vi.fn();
  const broker = vi
    .fn<(url: string, init: RequestInit) => Promise<Response>>()
    .mockImplementationOnce((_url: string, init: RequestInit) =>
      Promise.resolve(
        Response.json(
          makePrepareResponse({
            attempts: prepareParams(init).attempts,
            n_concurrent: prepareParams(init).n_concurrent,
            study_binding: { ...makePrepareResponse().card.study_binding!, study_id: prepareParams(init).study_id! },
            action_name: 'launch_eval_run',
            job_key: prepareParams(init).job_key,
            arms: prepareParams(init).arms,
            calibration_mode: true,
            estimated_cost_usd: 4,
            cost_basis_note: 'Estimate for calibration.',
          })
        )
      )
    )
    .mockResolvedValueOnce(
      Response.json({
        action_id: 'act-cal-1',
        action_name: 'launch_eval_run',
        job_key: 'cap_harbor_regression',
        run_id: '8881',
      })
    );
  const stage = vi.fn((init: RequestInit) => Promise.resolve(Response.json({ staged: stageResponse(init) })));
  const refusedReservations: string[] = [];
  const history = vi.fn((url: string) =>
    Promise.resolve(
      Response.json({
        studyId: url.split('/').at(-2),
        revision: 3,
        studyLockDigest: DIGEST_LOCK,
        valueCardDigest: DIGEST_CARD,
        launches,
        refusedReservations,
      })
    )
  );
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/launch-history')) return history(url);
    if (url === stageUrl) return stage(init);
    const response = await broker(url, init);
    if (url === '/api/cc/actions/confirm' && response.ok && launches.length) launches.push(afterConfirm);
    return response;
  });
  const view = (
    loadState: TrustCheckLoadState,
    overrides: Partial<React.ComponentProps<typeof TrustCheckController>> = {},
    workspaceUrl = 'https://example.invalid'
  ) => (
    <React.StrictMode>
      <KitContext.Provider
        value={{
          studioConversation,
          user: 'tester',
          catalog: 'demo_cat',
          target: 'prod',
          workspaceUrl,
          kitFolder: 'kit',
          probeAppId: 'test',
        }}
      >
        <TrustCheckController
          guided
          canEdit
          study={makeStudy()}
          loadState={loadState}
          onRefresh={() => {
            onRefresh();
          }}
          onProceedStep9={() => {
            onProceedStep9();
          }}
          {...overrides}
        />
      </KitContext.Provider>
    </React.StrictMode>
  );
  const mounted = mountReact(view({ kind: 'ready', calibrations: [] }), dom.container);
  await flush();
  const get = (id: string) => findByTestId(dom.container, id);
  const confirm = async () => {
    await click(get('launch-calibration-btn'));
    expect(get('trust-check-estimated-cost')?.textContent).toBe('$4.00');
    expect(get('launch-calibration-btn')).toBeUndefined();
    expect(get('launch-known-answer-btn')).toBeUndefined();
    expect(broker).toHaveBeenCalledTimes(1);
    expect(onRefresh).not.toHaveBeenCalled();
    await click(get('trust-check-confirm-btn'));
    expect(broker).toHaveBeenCalledTimes(2);
    expect(onRefresh).toHaveBeenCalledTimes(1);
  };
  const cleanup = () => {
    mounted.unmount();
    dom.cleanup();
    clearStudySubmissions();
  };
  return {
    ...mounted,
    onRefresh,
    onProceedStep9,
    broker,
    stage,
    view,
    get,
    confirm,
    cleanup,
    history,
    launches,
    refusedReservations,
    container: dom.container,
  };
}

describe('TrustCheckController', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    clearStudySubmissions();
  });

  it('uses verified completion before offering paid checks, never treating submission as a pass', async () => {
    const check = await guidedCheck([]);
    try {
      expect(check.get('launch-known-answer-btn')).toBeTruthy();
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      expect(check.broker).not.toHaveBeenCalled();
      check.broker
        .mockReset()
        .mockResolvedValueOnce(Response.json(makePrepareResponse()))
        .mockResolvedValueOnce(
          Response.json({
            action_name: 'launch_known_answer',
            job_key: 'cap_known_answer',
            run_id: '123',
          })
        );
      await click(check.get('launch-known-answer-btn'));
      expect(requestBody(check.broker.mock.calls[0][1])).toMatchObject({ studio_once: true });
      expect(check.broker).toHaveBeenCalledTimes(1);
      await click(check.get('trust-check-confirm-btn'));
      expect(requestBody(check.broker.mock.calls[1][1])).toMatchObject({ studio_once: true });
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      check.launches.push({ ...complete, grader: undefined, status: 'running' });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20000);
      });
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      check.launches[0] = complete;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000);
      });
      expect(check.get('launch-calibration-btn')).toBeTruthy();
      expect(check.get('launch-known-answer-btn')).toBeUndefined();
      expect(check.container.textContent).not.toMatch(/step\s*\d|check passed/i);
      expect(check.broker).toHaveBeenCalledTimes(2);
      expect(check.stage).not.toHaveBeenCalled();
    } finally {
      check.cleanup();
    }
  });

  it('stops before paid calibration if the successful check scored too few negative controls', async () => {
    const check = await guidedCheck(
      [
        {
          ...complete,
          grader: {
            state: 'insufficient_controls',
            tested: 5,
            falsePasses: 0,
            references: 1,
            upper: 0.522,
            suiteDigest: 'c'.repeat(64),
          },
        },
      ],
      true
    );
    try {
      expect(check.get('study-activity')?.textContent).toContain('at least 13');
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      expect(check.broker).not.toHaveBeenCalled();
      expect(check.stage).not.toHaveBeenCalled();
    } finally {
      check.cleanup();
    }
  });

  it('rejects stale known answers before staging a control or reviewing paid work', async () => {
    const check = await guidedCheck(
      [{ ...complete, grader: { ...complete.grader!, suiteDigest: 'e'.repeat(64) } }],
      true
    );
    try {
      expect(check.get('study-activity')?.textContent).toContain('does not match the installed tests');
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      expect(check.broker).not.toHaveBeenCalled();
      expect(check.stage).not.toHaveBeenCalled();
    } finally {
      check.cleanup();
    }
  });

  it.each([undefined, { ...complete.grader!, references: 6 }])(
    'requires complete reference evidence before paying for consistency',
    async (grader) => {
      const check = await guidedCheck([{ ...complete, grader }], true);
      try {
        expect(check.get('study-activity')?.textContent).toContain('paid consistency');
        expect(check.get('launch-calibration-btn')).toBeUndefined();
        expect(check.broker).not.toHaveBeenCalled();
      } finally {
        check.cleanup();
      }
    }
  );

  it('recovers live progress without unlocking calibration at the last check or redispatching', async () => {
    const running = { ...complete, grader: undefined, status: 'running' as const };
    const check = await guidedCheck([{ ...running, progress: { completed: 17, total: 42 } }], true);
    try {
      const bar = () => check.get('known-answer-progress');
      expect(check.get('study-activity')?.textContent).toContain('17 of 42 checks finished');
      expect(check.get('study-activity')?.textContent).toContain('leave this page');
      expect(bar()?.getAttribute?.('value')).toBe('17');
      expect(bar()?.getAttribute?.('max')).toBe('42');
      expect(check.get('launch-known-answer-btn')).toBeUndefined();
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      check.launches[0] = running;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20000);
      });
      expect(check.get('study-activity')?.textContent).toContain('Checking known answers');
      expect(bar()).toBeUndefined();
      check.launches[0] = { ...running, progress: { completed: 42, total: 42 } };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30000);
      });
      expect(bar()?.getAttribute?.('value')).toBe('42');
      expect(check.get('study-activity')?.textContent).toContain('Finishing the report');
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      expect(check.container.textContent).not.toMatch(/check passed/i);
      check.launches[0] = complete;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60000);
      });
      expect(bar()).toBeUndefined();
      expect(check.get('launch-calibration-btn')).toBeTruthy();
      expect(check.broker).not.toHaveBeenCalled();
      expect(check.stage).not.toHaveBeenCalled();
    } finally {
      check.cleanup();
    }
  });

  it('recovers live calibration with elapsed time, delayed model activity and a workspace-only Job link', async () => {
    const run = runningCheck({
      roundsDone: 1,
      activity: { requests: 92, trialIds: 12, errors: 1, lastRequestMs: Date.now() - 5000 },
    });
    const check = await guidedCheck([complete, run], true);
    try {
      const text = () => check.get('calibration-status')?.textContent;
      expect(text()).toContain('Running trials');
      expect(text()).toContain('63 planned trials');
      expect(text()).toContain('7 cases × 3 attempts × 3 setups · 2 workers per setup');
      expect(text()).toContain('1m 05s elapsed');
      expect(text()).toContain('includes queue time');
      expect(text()).toContain('1 of 3 full rounds reported');
      expect(text()).toContain('92 model requests across 12 distinct trial IDs');
      expect(text()).toContain('Last reported request');
      expect(text()).toContain('1 request error');
      expect(text()).toContain('counts can lag');
      expect(text()).not.toMatch(/%|12 (finished|completed)|passed|remaining/i);
      expect(check.get('calibration-job')?.getAttribute?.('href')).toBe(
        'https://example.invalid/jobs/987654321098765432/runs/8881'
      );
      expect(check.get('calibration-job')?.getAttribute?.('rel')).toBe('noopener noreferrer');
      act(() => {
        vi.advanceTimersByTime(1000);
      });
      expect(text()).toContain('1m 06s elapsed');
      const reads = check.history.mock.calls.length;
      check.launches[1] = runningCheck({ phase: 'scoring', roundsDone: 3 });
      await click(check.get('calibration-refresh'));
      await flush();
      expect(check.history.mock.calls.length).toBeGreaterThan(reads);
      expect(text()).toContain('Scoring and checking results');
      expect(check.get('calibration-model-activity')).toBeUndefined();
      check.rerender(check.view({ kind: 'ready', calibrations: [receipt()] }, { guided: false }));
      await flush();
      expect(text()).toContain('3 of 3 full rounds reported');
      expect(check.get('proceed-step9-btn')).toBeUndefined();
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      expect(check.onProceedStep9).not.toHaveBeenCalled();
      expect(check.broker).not.toHaveBeenCalled();
      expect(check.stage).not.toHaveBeenCalled();
    } finally {
      check.cleanup();
    }
  });

  it.each([true, false])(
    'defaults to four workers for this check only, with a separate review (guided=%s)',
    async (guided) => {
      const check = await guidedCheck([complete], true);
      try {
        const show = (revision: number) =>
          check.rerender(
            check.view({ kind: 'ready', calibrations: [] }, { guided, study: makeStudy({ revision_num: revision }) })
          );
        show(3);
        await flush();
        const scope = () => check.get('calibration-scope')?.textContent;
        const fast = () => propsOf(check.get('calibration-fast')!)?.checked;
        expect(fast()).toBe(true);
        const choose = (checked: boolean) => {
          act(() => propsOf(check.get('calibration-fast')!)!.onChange!({ target: { checked } }));
        };
        expect(scope()).toContain('4 workers per setup');
        expect(scope()).toContain('12 Sandboxes');
        expect(scope()).toContain('rate limits');
        choose(false);
        expect(fast()).toBe(false);
        expect(scope()).toContain('2 workers per setup');
        choose(true);
        expect(fast()).toBe(true);
        expect(check.stage).not.toHaveBeenCalled();
        expect(check.broker).not.toHaveBeenCalled();
        await click(check.get('launch-calibration-btn'));
        expect(check.broker).toHaveBeenCalledTimes(1);
        expect(prepareParams(check.broker.mock.calls[0][1])).toMatchObject({
          attempts: 3,
          n_concurrent: 4,
          study_revision: 3,
          study_run_kind: 'calibration',
          study_lock_digest: DIGEST_LOCK,
          arms: [{ name: 'aa-null' }, { name: 'known-bad' }],
        });
        expect(check.get('calibration-worker-review')?.textContent).toContain('4 workers per setup');
        expect(check.get('calibration-worker-review')?.textContent).toContain('12 Sandboxes');
        expect(check.get('trust-check-confirm-btn')).toBeTruthy();
        expect(check.onProceedStep9).not.toHaveBeenCalled();
        await click(check.get('trust-check-cancel-btn'));
        choose(false);
        show(4);
        await flush();
        expect(check.get('trust-check-confirm-btn')).toBeUndefined();
        expect(check.broker).toHaveBeenCalledTimes(1);
        show(3);
        await flush();
        expect(scope()).toContain('4 workers per setup');
        expect(fast()).toBe(true);
      } finally {
        check.cleanup();
      }
    }
  );

  it.each([
    [true, 2, 4],
    [false, 2, 4],
    [true, 2, 2],
    [false, 2, 2],
    [true, 1, 1],
    [false, 1, 1],
  ] as const)('reviews the exact worker count (guided=%s, locked=%i, chosen=%i)', async (guided, locked, chosen) => {
    const check = await guidedCheck([complete], true);
    try {
      const study = makeStudy();
      study.arms_plan!.n_concurrent = locked;
      check.rerender(check.view({ kind: 'ready', calibrations: [] }, { guided, study }));
      await flush();
      const toggle = () => propsOf(check.get('calibration-fast')!)!;
      expect(toggle().checked).toBe(locked !== 1);
      if (chosen !== 4) {
        if (locked === 1) act(() => toggle().onChange!({ target: { checked: true } }));
        act(() => toggle().onChange!({ target: { checked: false } }));
      }
      expect(toggle().checked).toBe(chosen === 4);
      await click(check.get('launch-calibration-btn'));
      expect(check.broker).toHaveBeenCalledTimes(1);
      expect(prepareParams(check.broker.mock.calls[0][1])).toMatchObject({
        n_concurrent: chosen,
        attempts: 3,
        study_run_kind: 'calibration',
      });
      expect(check.get('calibration-worker-review')?.textContent).toContain(`up to ${chosen * 3} Sandboxes`);
      expect(check.get('trust-check-confirm-btn')).toBeTruthy();
      expect(study.arms_plan!.n_concurrent).toBe(locked);
      await click(check.get('trust-check-cancel-btn'));
      expect(toggle().checked).toBe(chosen === 4);
      expect(check.get('calibration-scope')?.textContent).toContain(`Up to ${chosen * 3} Sandboxes`);
      expect(check.broker).toHaveBeenCalledTimes(1);
    } finally {
      check.cleanup();
    }
  });

  it.each([
    [2, 4],
    [4, 2],
  ])('blocks confirmation when the requested %i workers return as %i', async (requested, returned) => {
    const check = await guidedCheck([complete], true);
    try {
      check.broker.mockReset().mockImplementationOnce((_url, init) =>
        Promise.resolve(
          Response.json(
            makePrepareResponse({
              action_name: 'launch_eval_run',
              job_key: 'cap_harbor_regression',
              attempts: 3,
              arms: prepareParams(init).arms,
              n_concurrent: returned,
              calibration_mode: true,
            })
          )
        )
      );
      if (requested === 2)
        act(() => propsOf(check.get('calibration-fast')!)!.onChange!({ target: { checked: false } }));
      await click(check.get('launch-calibration-btn'));
      expect(prepareParams(check.broker.mock.calls[0][1]).n_concurrent).toBe(requested);
      expect(check.get('trust-check-launch-error')?.textContent).toContain('number of workers changed');
      expect(check.get('trust-check-confirm-btn')).toBeUndefined();
      expect(check.broker).toHaveBeenCalledTimes(1);
    } finally {
      check.cleanup();
    }
  });

  it('speeds up final status reads after long rounds, then requires the matching saved result', async () => {
    const check = await guidedCheck([complete, runningCheck()], true);
    try {
      const tick = async (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      await tick(50_000);
      const during = check.history.mock.calls.length;
      check.launches[1] = runningCheck({ phase: 'scoring' });
      await tick(59_999);
      expect(check.history).toHaveBeenCalledTimes(during);
      await tick(1);
      expect(check.history).toHaveBeenCalledTimes(during + 1);
      expect(check.get('calibration-status')?.textContent).toContain('Scoring');
      check.launches[1] = runningCheck({ phase: 'finishing' });
      await tick(15_000);
      expect(check.history).toHaveBeenCalledTimes(during + 2);
      expect(check.onRefresh).not.toHaveBeenCalled();
      check.launches[1] = { ...calibrationRun, status: 'succeeded' };
      await tick(5_000);
      expect(check.history).toHaveBeenCalledTimes(during + 3);
      expect(check.onRefresh).toHaveBeenCalledTimes(1);
      expect(check.get('trust-check-waiting')).toBeTruthy();
      expect(check.onProceedStep9).not.toHaveBeenCalled();
      check.rerender(check.view({ kind: 'ready', calibrations: [receipt()] }));
      await tick(90_000);
      expect(check.history).toHaveBeenCalledTimes(during + 3);
      expect(check.onProceedStep9).toHaveBeenCalledTimes(1);
      expect(check.broker).not.toHaveBeenCalled();
      expect(check.stage).not.toHaveBeenCalled();
    } finally {
      check.cleanup();
    }
  });

  it('uses a bounded burst of final reads without treating finished controls as Job success', async () => {
    const check = await guidedCheck(
      [{ ...complete, grader: undefined, status: 'running', progress: { completed: 42, total: 42 } }],
      true
    );
    try {
      const start = check.history.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(44_999);
      });
      expect(check.history).toHaveBeenCalledTimes(start + 6);
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      check.launches[0] = complete;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(check.get('launch-calibration-btn')).toBeTruthy();
      expect(check.history).toHaveBeenCalledTimes(start + 7);
      expect(check.broker).not.toHaveBeenCalled();
    } finally {
      check.cleanup();
    }
  });

  it('never infers rounds from gateway activity or advances before the matching receipt arrives', async () => {
    const check = await guidedCheck([
      complete,
      runningCheck({ activity: { requests: 72, trialIds: 63, errors: 0, lastRequestMs: Date.now() } }),
    ]);
    try {
      const text = check.get('calibration-status')?.textContent;
      expect(text).toContain('72 model requests across 63 distinct trial IDs');
      expect(text).not.toMatch(/round|%|passed/i);
      check.launches[1] = { ...calibrationRun, status: 'succeeded' };
      await click(check.get('calibration-refresh'));
      await flush();
      expect(check.get('calibration-status')).toBeUndefined();
      expect(check.get('trust-check-waiting')).toBeTruthy();
      expect(check.onProceedStep9).not.toHaveBeenCalled();
      check.rerender(check.view({ kind: 'ready', calibrations: [receipt()] }));
      expect(check.onProceedStep9).toHaveBeenCalledTimes(1);
      expect(check.broker).not.toHaveBeenCalled();
    } finally {
      check.cleanup();
    }
  });

  it.each([401, 403])('explains unavailable access and never resubmits after a %i response', async (status) => {
    const check = await guidedCheck([complete, runningCheck()], true);
    try {
      check.history.mockResolvedValueOnce(Response.json({ error: 'private denial' }, { status }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20000);
      });
      const text = check.get('study-activity')?.textContent ?? '';
      expect(text).toContain(status === 403 ? 'Studio approver access' : 'Sign in again');
      expect(text).not.toContain('private denial');
      expect(check.get('calibration-status')).toBeUndefined();
      const calls = check.history.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120000);
      });
      expect(check.history).toHaveBeenCalledTimes(calls);
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      expect(check.broker).not.toHaveBeenCalled();
      expect(check.stage).not.toHaveBeenCalled();
    } finally {
      check.cleanup();
    }
  });

  it('stops on a denied confirmation preflight without another read or a launch', async () => {
    const check = await guidedCheck([complete], true);
    try {
      await click(check.get('launch-calibration-btn'));
      const reads = check.history.mock.calls.length;
      check.history.mockResolvedValueOnce(Response.json({ error: 'private denial' }, { status: 403 }));
      await click(check.get('trust-check-confirm-btn'));
      await flush();
      expect(check.get('study-activity')?.textContent).toContain('Studio approver access');
      expect(check.history).toHaveBeenCalledTimes(reads + 1);
      expect(check.broker).toHaveBeenCalledTimes(1);
      expect(check.get('trust-check-confirm-btn')).toBeUndefined();
    } finally {
      check.cleanup();
    }
  });

  it('recovers from a transient calibration status failure with a read only', async () => {
    const check = await guidedCheck([complete, runningCheck()], true);
    try {
      check.history.mockResolvedValueOnce(Response.json({}, { status: 503 }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20000);
      });
      expect(check.get('study-activity')?.textContent).toContain('check again automatically');
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      expect(check.get('calibration-status')).toBeUndefined();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20000);
      });
      expect(check.get('calibration-status')).toBeTruthy();
      expect(check.broker).not.toHaveBeenCalled();
      expect(check.stage).not.toHaveBeenCalled();
    } finally {
      check.cleanup();
    }
  });

  it('shows the confirmed run only after review, then stops automatic review without cancelling or relaunching', async () => {
    const check = await guidedCheck([complete], true, runningCheck({ phase: 'queued' }));
    try {
      await click(check.get('launch-calibration-btn'));
      expect(check.get('trust-check-estimated-cost')?.textContent).toBe('$4.00');
      expect(check.get('calibration-status')).toBeUndefined();
      expect(check.broker).toHaveBeenCalledTimes(1);
      await click(check.get('trust-check-confirm-btn'));
      await flush();
      expect(check.get('calibration-status')?.textContent).toContain('Queued');
      expect(check.get('calibration-status')?.textContent).not.toMatch(/rounds|model requests|%/);
      expect(check.container.textContent).toContain('does not cancel');
      check.launches[1] = runningCheck({ phase: 'finishing', roundsDone: 3 });
      await click(check.get('calibration-refresh'));
      await flush();
      expect(check.get('calibration-status')?.textContent).toContain('Waiting for final Job status');
      expect(check.get('trust-check-confirm-btn')).toBeUndefined();
      await click(check.get('trust-check-dismiss-btn'));
      expect(check.get('calibration-status')?.textContent).toContain('job keeps running');
      check.launches[1] = { ...calibrationRun, status: 'succeeded' };
      await click(check.get('calibration-refresh'));
      await flush();
      expect(check.get('proceed-step9-btn')).toBeUndefined();
      check.rerender(check.view({ kind: 'ready', calibrations: [receipt()] }));
      expect(check.get('proceed-step9-btn')).toBeTruthy();
      expect(check.onProceedStep9).not.toHaveBeenCalled();
      expect(check.stage).toHaveBeenCalledTimes(1);
      expect(check.broker).toHaveBeenCalledTimes(2);
    } finally {
      check.cleanup();
    }
  });

  it('keeps the existing activity notice without metadata and preserves other history problems', async () => {
    const check = await guidedCheck([complete, calibrationRun]);
    try {
      expect(check.get('study-activity')?.textContent).toContain('Checking consistency');
      expect(check.get('calibration-status')).toBeUndefined();
      check.launches[1] = runningCheck();
      for (const status of ['pending', 'partial', 'failed', 'unknown'] as const) {
        check.launches[0] = { ...complete, grader: undefined, status };
        await act(async () => {
          await vi.advanceTimersByTimeAsync(65_000);
        });
        expect(check.get('study-activity')).toBeTruthy();
        expect(check.get('calibration-status')).toBeUndefined();
        expect(check.get('launch-calibration-btn')).toBeUndefined();
      }
      expect(check.broker).not.toHaveBeenCalled();
    } finally {
      check.cleanup();
    }
  });

  it('omits the run link for an unsafe workspace URL', async () => {
    const check = await guidedCheck([complete, runningCheck({ phase: 'preflight', roundsDone: 0 })]);
    try {
      for (const url of [
        'http://example.invalid',
        'https://example.invalid/?from=other',
        'https://example.invalid@other.invalid',
      ]) {
        check.rerender(check.view({ kind: 'ready', calibrations: [] }, {}, url));
        await flush();
        expect(check.get('calibration-status')?.textContent).toContain('Checking the setup');
        expect(check.get('calibration-status')?.textContent).toContain('0 of 3 full rounds reported');
        expect(check.get('calibration-job')).toBeUndefined();
      }
    } finally {
      check.cleanup();
    }
  });

  it.each([true, false])('keeps an ambiguous calibration blocked across modes (guided=%s)', async (guided) => {
    const check = await guidedCheck([complete], true);
    const show = (mode: boolean) => check.rerender(check.view({ kind: 'ready', calibrations: [] }, { guided: mode }));
    try {
      show(guided);
      await flush();
      await click(check.get('launch-calibration-btn'));
      expect(requestBody(check.broker.mock.calls[0][1])).toMatchObject({ studio_once: true });
      check.broker.mockReset().mockRejectedValueOnce(new Error('Lost confirmation response'));
      const reads = check.history.mock.calls.length;
      await click(check.get('trust-check-confirm-btn'));
      expect(check.history.mock.calls.length).toBeGreaterThan(reads);
      expect(requestBody(check.broker.mock.calls[0][1])).toMatchObject({ studio_once: true });
      for (const mode of [!guided, guided]) {
        show(mode);
        await flush();
        expect(check.get('study-activity')?.textContent).toContain('may have started');
        expect(check.get('trust-check-dismiss-btn')).toBeUndefined();
        expect(check.get('launch-calibration-btn')).toBeUndefined();
        expect(check.get('trust-check-confirm-btn')).toBeUndefined();
      }
      expect(check.broker).toHaveBeenCalledTimes(1);
      expect(check.onProceedStep9).not.toHaveBeenCalled();
    } finally {
      check.cleanup();
    }
  });

  it('shows submission progress when a saved measurement has no run ID yet', async () => {
    vi.useFakeTimers();
    const check = await guidedCheck([{ kind: 'measurement', status: 'pending', runId: null }]);
    try {
      expect(check.get('measurement-submitted')).toBeTruthy();
      const reads = check.history.mock.calls.length;
      check.rerender(check.view({ kind: 'ready', calibrations: [] }, { visible: false }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(90_000);
      });
      expect(check.history).toHaveBeenCalledTimes(reads);
      check.rerender(check.view({ kind: 'ready', calibrations: [] }, { visible: true }));
      await flush();
      expect(check.history).toHaveBeenCalledTimes(reads + 1);
      expect(check.get('measurement-submitted')).toBeTruthy();
      expect(check.get('measurement-progress')).toBeUndefined();
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      expect(check.broker).not.toHaveBeenCalled();
      expect(check.onProceedStep9).not.toHaveBeenCalled();
    } finally {
      check.cleanup();
    }
  });

  it('recovers a saved measurement instead of starting another check', async () => {
    const check = await guidedCheck([{ kind: 'measurement', status: 'running', runId: '987' }]);
    try {
      const onMeasurementStarted = vi.fn();
      check.rerender(check.view({ kind: 'ready', calibrations: [] }, { onMeasurementStarted }));
      check.rerender(check.view({ kind: 'ready', calibrations: [] }, { onMeasurementStarted }));
      expect(onMeasurementStarted).toHaveBeenCalledExactlyOnceWith('987');
      expect(check.broker).not.toHaveBeenCalled();
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      expect(check.get('launch-known-answer-btn')).toBeUndefined();
    } finally {
      check.cleanup();
    }
  });

  it.each([true, false])(
    'discloses and stages a fresh planning-only control only on review (guided=%s)',
    async (guided) => {
      const check = await guidedCheck();
      const { get, stage, broker } = check;
      check.rerender(check.view({ kind: 'ready', calibrations: [] }, { guided }));
      expect(stage).not.toHaveBeenCalled();
      expect(broker).not.toHaveBeenCalled();
      const notice = get('calibration-notice')?.textContent;
      expect(notice).toContain(guided ? 'Only the weaker setup' : 'instructions/CLAUDE.md');
      expect(notice).toContain('remains if you cancel');
      await click(get('launch-calibration-btn'));
      expect(stage).toHaveBeenCalledTimes(1);
      const [init] = stage.mock.calls[0];
      const staged = stageResponse(init);
      expect(init.method).toBe('POST');
      expect(staged.combined_slug).toMatch(/^trust-ctrl-study-[a-z0-9_-]{12,47}$/);
      const content =
        'Planning only. Explain the intended approach. Do not create or change any files. Do not perform the implementation. Do not access external tools or data.';
      expect(notice).toContain(content);
      expect(requestBody(init)).toStrictEqual({
        bundle_slug: staged.bundle_slug,
        files: [{ relPath: 'instructions/CLAUDE.md', content }],
      });
      expect(broker).toHaveBeenCalledTimes(1);
      expect(broker.mock.calls[0][0]).toBe('/api/cc/actions/prepare');
      expect(prepareParams(broker.mock.calls[0][1]).arms).toStrictEqual([
        { name: 'aa-null', variant: 'cal:aa-null' },
        { name: 'known-bad', variant: 'cal:known-bad', instructions_file: staged.instructions_file },
      ]);
      expect(get('calibration-review-notice')?.textContent).toContain(
        guided ? 'instructed to plan only' : staged.instructions_file
      );
      expect(get('trust-check-estimated-cost')?.textContent).toBe('$4.00');
      await click(get('trust-check-cancel-btn'));
      expect(broker).toHaveBeenCalledTimes(1);
      broker.mockReset().mockResolvedValueOnce(Response.json(makePrepareResponse({ n_concurrent: 4 })));
      await click(get('launch-calibration-btn'));
      expect(stageResponse(stage.mock.calls[1][0]).bundle_slug).not.toBe(staged.bundle_slug);
      expect(get('trust-check-launch-error')?.textContent).toContain('does not include the staged');
      expect(get('trust-check-confirm-btn')).toBeUndefined();
      check.cleanup();
    }
  );

  it.each([true, false])('limits Codex to repeatability before and after prepare (guided=%s)', async (guided) => {
    const check = await guidedCheck();
    const study = makeStudy();
    study.arms_plan!.job_key = 'cap_harbor_codex';
    check.rerender(check.view({ kind: 'ready', calibrations: [] }, { guided, study }));
    expect(check.get('calibration-notice')?.textContent).toMatch(/Repeatability only.*unverified/);
    await click(check.get('launch-calibration-btn'));
    expect(check.stage).not.toHaveBeenCalled();
    expect(check.broker).toHaveBeenCalledTimes(1);
    expect(prepareParams(check.broker.mock.calls[0][1]).arms).toStrictEqual([
      { name: 'aa-null', variant: 'cal:aa-null' },
      { name: 'known-bad', variant: 'cal:known-bad' },
    ]);
    expect(check.get('calibration-review-notice')?.textContent).toMatch(/Repeatability only.*unverified/);
    await click(check.get('trust-check-cancel-btn'));
    check.rerender(check.view({ kind: 'ready', calibrations: [receipt()] }, { guided, study }));
    if (guided) expect(check.get('proceed-step9-btn')?.textContent).toContain('Review measurement');
    else expect(check.get('calibration-notice')?.textContent).toMatch(/Repeatability only.*unverified/);
    expect(isDisabled(check.get('proceed-step9-btn'))).toBe(false);
    check.cleanup();
  });

  it.each([true, false])('offers explicit repeatability for long Claude study IDs (guided=%s)', async (guided) => {
    for (const length of [52, 64]) {
      const check = await guidedCheck();
      const study = makeStudy({ study_id: 's'.repeat(length) });
      check.rerender(check.view({ kind: 'ready', calibrations: [] }, { guided, study }));
      await flush();
      expect(check.get('calibration-notice')?.textContent).toMatch(/study ID.*Repeatability only.*unverified/);
      expect(check.get('launch-calibration-btn')?.textContent).toContain('Review repeatability only');
      expect(check.broker).not.toHaveBeenCalled();
      await click(check.get('launch-calibration-btn'));
      expect(check.stage).not.toHaveBeenCalled();
      expect(check.broker).toHaveBeenCalledTimes(1);
      expect(check.broker.mock.calls[0][0]).toBe('/api/cc/actions/prepare');
      const params = prepareParams(check.broker.mock.calls[0][1]);
      expect(params.study_id).toBe(study.study_id);
      expect(params.arms).toStrictEqual([
        { name: 'aa-null', variant: 'cal:aa-null' },
        { name: 'known-bad', variant: 'cal:known-bad' },
      ]);
      expect(check.get('calibration-review-notice')?.textContent).toMatch(/Repeatability only.*unverified/);
      expect(check.get('trust-check-estimated-cost')?.textContent).toBe('$4.00');
      await click(check.get('trust-check-confirm-btn'));
      expect(check.broker.mock.calls.map(([url]) => url)).toEqual([
        '/api/cc/actions/prepare',
        '/api/cc/actions/confirm',
      ]);
      check.cleanup();
    }
  });

  it.each(['denied', 'missing', 'mismatched'])('refuses preparation when staging is %s', async (failure) => {
    const check = await guidedCheck();
    check.stage.mockImplementationOnce((init) => {
      if (failure === 'denied') return Promise.resolve(Response.json({ error: 'Staging denied' }, { status: 403 }));
      const staged = stageResponse(init);
      staged.instructions_file =
        failure === 'missing' ? '' : staged.instructions_file.replace(staged.combined_slug, 'other');
      return Promise.resolve(Response.json({ staged }));
    });
    await click(check.get('launch-calibration-btn'));
    expect(check.get('trust-check-launch-error')).toBeTruthy();
    expect(check.get('trust-check-confirm-btn')).toBeUndefined();
    expect(check.broker).not.toHaveBeenCalled();
    check.cleanup();
  });

  it('does not prepare after cancellation during staging', async () => {
    const check = await guidedCheck();
    let finish!: () => void;
    check.stage.mockImplementationOnce(
      (init) =>
        new Promise<Response>((resolve) => {
          finish = () => resolve(Response.json({ staged: stageResponse(init) }));
        })
    );
    await click(check.get('launch-calibration-btn'));
    expect(check.broker).not.toHaveBeenCalled();
    await click(check.get('trust-check-cancel-btn'));
    finish();
    await flush();
    expect(check.broker).not.toHaveBeenCalled();
    check.cleanup();
  });

  it('only checks receipts after confirmation, skips loading and proceeds once for the eligible job', async () => {
    const check = await guidedCheck();
    const { view, rerender, get, onRefresh, onProceedStep9, broker } = check;
    const old = receipt({ gate_cal_run_id: 'job-8880', calibration_id: 'old', recorded_at: '2026-12-11T00:00:00Z' });
    rerender(view({ kind: 'ready', calibrations: [{ ...old, study_lock_digest: 'd'.repeat(64) }] }));
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(onRefresh).not.toHaveBeenCalled();
    expect(onProceedStep9).not.toHaveBeenCalled();
    expect(broker).not.toHaveBeenCalled();
    await check.confirm();
    expect(get('trust-check-waiting')).toBeTruthy();
    rerender(view({ kind: 'loading' }));
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
    const latestRefresh = vi.fn();
    rerender(
      view(
        { kind: 'ready', calibrations: [old, receipt({ study_lock_digest: 'd'.repeat(64) })] },
        { onRefresh: latestRefresh }
      )
    );
    act(() => {
      vi.advanceTimersByTime(15_000);
    });
    expect(latestRefresh).toHaveBeenCalledTimes(1);
    expect(onProceedStep9).not.toHaveBeenCalled();
    const ready: TrustCheckLoadState = {
      kind: 'ready',
      calibrations: [old, receipt({ overall_trust_status: 'warn' })],
    };
    rerender(view(ready, { busy: true }));
    expect(onProceedStep9).not.toHaveBeenCalled();
    rerender(view(ready));
    rerender(view({ kind: 'ready', calibrations: [receipt()] }));
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(onProceedStep9).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(broker).toHaveBeenCalledTimes(2);
    check.cleanup();
  });

  it('fails closed on invalid, ambiguous, failed, superseded and ineligible results', async () => {
    const check = await guidedCheck();
    await check.confirm();
    for (const calibrations of [
      [receipt({ overall_trust_status: 'fail' })],
      [receipt({ suite_digest: '' })],
      [receipt({ calibration_id: '' })],
      [receipt({ recorded_at: 'invalid' })],
      [receipt(), receipt({ calibration_id: 'tie' })],
      [
        receipt(),
        receipt({ calibration_id: 'newer', gate_cal_run_id: 'job-8882', recorded_at: '2026-12-12T01:01:00Z' }),
      ],
    ])
      check.rerender(check.view({ kind: 'ready', calibrations }));
    check.rerender(check.view({ kind: 'ready', calibrations: [receipt()] }, { study: makeStudy({ arms_plan: null }) }));
    expect(check.onProceedStep9).not.toHaveBeenCalled();
    check.cleanup();
  });

  it('pauses receipt reads while hidden and checks once on return without another launch', async () => {
    const check = await guidedCheck();
    try {
      await check.confirm();
      const hide = (hidden: boolean) => {
        act(() => {
          Object.assign(document, { hidden });
          document.dispatchEvent(new Event('visibilitychange'));
        });
      };
      hide(true);
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(check.onRefresh).toHaveBeenCalledTimes(1);
      hide(false);
      expect(check.onRefresh).toHaveBeenCalledTimes(2);
      check.rerender(check.view({ kind: 'ready', calibrations: [receipt()] }));
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(check.onRefresh).toHaveBeenCalledTimes(2);
      expect(check.onProceedStep9).toHaveBeenCalledTimes(1);
      expect(check.broker).toHaveBeenCalledTimes(2);
    } finally {
      check.cleanup();
    }
  });

  it.each([409, 503])('requires a matching audit refusal after a lagging reservation (%i)', async (status) => {
    const check = await guidedCheck([complete], true);
    try {
      await click(check.get('launch-calibration-btn'));
      let resolve!: (r: Response) => void;
      const pending = new Promise<Response>((done) => {
        resolve = done;
      });
      check.broker.mockReset().mockImplementationOnce(() => {
        check.launches.push({ ...calibrationRun, status: 'pending', runId: null, reservation: 'c'.repeat(64) });
        return pending;
      });
      const before = check.history.mock.calls.length;
      await click(check.get('trust-check-confirm-btn'));
      await flush();
      const reads = check.history.mock.calls.length - before;
      await act(async () => {
        resolve(Response.json({ error: 'Capacity unavailable' }, { status }));
        await pending;
      });
      await flush();
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(check.get('study-activity')).toBeTruthy();
      check.launches.pop();
      check.refusedReservations.push(status === 409 ? 'c'.repeat(64) : 'd'.repeat(64));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      await flush();
      if (status === 409) {
        expect(check.get('study-activity')).toBeUndefined();
        expect(check.container.textContent).toContain('Capacity unavailable');
      } else {
        expect(check.get('study-activity')).toBeTruthy();
        expect(check.get('launch-calibration-btn')).toBeUndefined();
      }
      expect(check.broker).toHaveBeenCalledTimes(1);
    } finally {
      check.cleanup();
    }
  });

  it.each(['unknown', 'pending'] as const)('bounds %s receipts and blocks a missing launch', async (status) => {
    const check = await guidedCheck([{ ...complete, grader: undefined, status, runId: null }]);
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      });
      expect(check.get('study-activity')?.textContent).toContain('Automatic checks paused');
      const reads = check.history.mock.calls.length;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10 * 60_000);
      });
      expect(check.history).toHaveBeenCalledTimes(reads);
      check.launches.length = 0;
      const refresh = () => click(check.get('study-activity')?.childNodes?.at(-1) as DomNode);
      await refresh();
      expect(check.get('launch-known-answer-btn')).toBeUndefined();
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      check.launches.push(complete);
      await refresh();
      expect(check.get('launch-calibration-btn')).toBeTruthy();
      expect(check.broker).not.toHaveBeenCalled();
    } finally {
      check.cleanup();
    }
  });

  it('pauses automatic receipt reads after repeated errors without losing the confirmed calibration', async () => {
    const check = await guidedCheck();
    try {
      await check.confirm();
      check.rerender(check.view({ kind: 'error', error: 'HTTP 503' }));
      act(() => {
        vi.advanceTimersByTime(120_000);
      });
      expect(check.onRefresh).toHaveBeenCalledTimes(4);
      expect(check.get('trust-check-waiting')?.textContent).toContain('Check for results');
      expect(check.get('launch-calibration-btn')).toBeUndefined();
      check.rerender(check.view({ kind: 'ready', calibrations: [receipt()] }));
      expect(check.onProceedStep9).toHaveBeenCalledTimes(1);
      expect(check.broker).toHaveBeenCalledTimes(2);
    } finally {
      check.cleanup();
    }
  });

  it('bounds reads without re-preparing, keeps manual refresh and accepts a late match', async () => {
    const check = await guidedCheck();
    await check.confirm();
    act(() => {
      vi.advanceTimersByTime(16 * 60_000);
    });
    const reads = check.onRefresh.mock.calls.length;
    expect(reads).toBeGreaterThan(1);
    expect(reads).toBeLessThanOrEqual(61);
    check.rerender(check.view({ kind: 'ready', calibrations: [] }));
    act(() => {
      vi.advanceTimersByTime(16 * 60_000);
    });
    expect(check.onRefresh).toHaveBeenCalledTimes(reads);
    expect(check.get('trust-check-waiting')?.textContent).toContain('Check for results');
    check.rerender(check.view({ kind: 'ready', calibrations: [receipt()] }));
    expect(check.onProceedStep9).toHaveBeenCalledTimes(1);
    expect(check.broker).toHaveBeenCalledTimes(2);
    check.cleanup();
  });

  it('stops checking when dismissed and never advances from a later receipt', async () => {
    const check = await guidedCheck();
    await check.confirm();
    await click(check.get('trust-check-dismiss-btn'));
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    check.rerender(check.view({ kind: 'ready', calibrations: [receipt({ gate_cal_run_id: 'job-7121' })] }));
    expect(check.get('proceed-step9-btn')).toBeUndefined();
    check.rerender(check.view({ kind: 'ready', calibrations: [receipt()] }));
    expect(check.onRefresh).toHaveBeenCalledTimes(1);
    expect(check.onProceedStep9).not.toHaveBeenCalled();
    expect(check.get('proceed-step9-btn')).toBeTruthy();
    check.cleanup();
  });

  it.each([true, false])(
    'keeps the calibration card and its original follow-up across mode switches (guided=%s)',
    async (guided) => {
      const check = await guidedCheck();
      const { get, rerender, view, broker } = check;
      const show = (mode: boolean, calibrations: StudyCalibrationReceipt[] = []) =>
        rerender(view({ kind: 'ready', calibrations }, { guided: mode }));
      let finishPrepare!: (response: Response) => void;
      let finishConfirm!: (response: Response) => void;
      broker
        .mockReset()
        .mockReturnValueOnce(
          new Promise<Response>((resolve) => {
            finishPrepare = resolve;
          })
        )
        .mockReturnValueOnce(
          new Promise<Response>((resolve) => {
            finishConfirm = resolve;
          })
        );
      show(guided);
      await flush();
      await click(get('launch-calibration-btn'));
      show(!guided);
      expect(get('trust-check-preparing')).toBeTruthy();
      await act(async () => {
        finishPrepare(
          Response.json(
            makePrepareResponse({
              action_name: 'launch_eval_run',
              job_key: 'cap_harbor_regression',
              attempts: 3,
              n_concurrent: 4,
              arms: prepareParams(broker.mock.calls[0][1]).arms,
              calibration_mode: true,
              estimated_cost_usd: null,
              requires_unknown_cost_ack: true,
            })
          )
        );
        await Promise.resolve();
      });
      expect(isDisabled(get('trust-check-confirm-btn'))).toBe(true);
      act(() => {
        propsOf(get('trust-check-ack-unknown-cost')!)?.onChange?.({ target: { checked: true } });
      });
      show(guided);
      await flush();
      expect(isDisabled(get('trust-check-confirm-btn'))).toBe(false);
      expect(broker).toHaveBeenCalledTimes(1);
      const confirm = propsOf(get('trust-check-confirm-btn')!)!.onClick!;
      act(() => {
        confirm({});
        confirm({});
      });
      await flush();
      show(!guided);
      expect(isDisabled(get('trust-check-confirm-btn'))).toBe(true);
      expect(broker).toHaveBeenCalledTimes(2);
      await act(async () => {
        finishConfirm(
          Response.json({ run_id: '8881', action_name: 'launch_eval_run', job_key: 'cap_harbor_regression' })
        );
        await Promise.resolve();
      });
      expect(get('trust-check-confirmed')?.textContent).toContain('8881');
      show(guided);
      show(!guided);
      expect(check.onRefresh).toHaveBeenCalledTimes(1);
      act(() => {
        vi.advanceTimersByTime(15_000);
      });
      expect(check.onRefresh).toHaveBeenCalledTimes(guided ? 2 : 1);
      show(!guided, [receipt()]);
      show(guided, [receipt()]);
      show(!guided, [receipt()]);
      expect(check.onProceedStep9).toHaveBeenCalledTimes(guided ? 1 : 0);
      expect(broker).toHaveBeenCalledTimes(2);
      check.cleanup();
    }
  );

  it('discards the watch after a revision change, even on return to the previous study', async () => {
    const check = await guidedCheck();
    await check.confirm();
    check.rerender(check.view({ kind: 'ready', calibrations: [] }, { study: makeStudy({ revision_num: 4 }) }));
    check.rerender(check.view({ kind: 'ready', calibrations: [receipt()] }));
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(check.onRefresh).toHaveBeenCalledTimes(1);
    expect(check.onProceedStep9).not.toHaveBeenCalled();
    expect(check.get('trust-check-confirmed')).toBeUndefined();
    check.cleanup();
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
        if (url === stageUrl) return Promise.resolve(Response.json({ staged: stageResponse(init!) }));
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
                  arms: prepareParams(init!).arms,
                  attempts: 3,
                  n_concurrent: 4,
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
