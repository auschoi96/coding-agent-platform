import {
  clearStudySubmissions,
  syncStudySubmissions,
  useStudyActivity,
  useStudySubmission,
} from '@/lib/study-submission';
import { KitContext } from '@/lib/kit';
import { MeasurementStopped } from '@/components/studio/MeasurementProgress';
import { StudyLaunchPlan, TrustCheckLaunchCard } from '@/components/studio/TrustCheckLaunchCard';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ActionConfirmCardData, PrepareActionResponse } from '@app/shared/action-types';
import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS } from '@app/shared/studio-arm-pins';
import { setupDescription } from '@app/shared/studio-provision';
// @vitest-environment node
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../../lib/test-dom';
import { protectedMatrix } from '../../../../server/protected-reader-fixture';
import { CONTROLLED_QUERY_NOTICE, RESTRICTED_SANDBOX_NOTICE } from '@app/shared/studio-readers';
import type { StudyArmsPlan, StudyCalibrationReceipt, StudySpecRevision } from '@app/shared/study-types';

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
    Activity: Icon,
    ExternalLink: Icon,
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
const DATA_PLAN: StudyArmsPlan = {
  job_key: 'cap_harbor_codex',
  current_model: 'openai/test_cat.cap_gateway.coding_astra',
  reasoning_effort: 'high',
  attempts: 4,
  n_concurrent: 2,
  shipped_components: 'none',
  arms: [
    { name: 'modeled-data', mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS, reader_pair: 'd'.repeat(64) },
  ],
};
const activity = (launches: unknown[] = []) =>
  Response.json({
    studyId: 'step9-ui-study',
    revision: 4,
    studyLockDigest: LOCK_DIGEST,
    valueCardDigest: CARD_DIGEST,
    launches,
  });

function withHistory(broker: (url: string, init: RequestInit) => Promise<Response>, history = () => activity()) {
  return (url: string, init: RequestInit) =>
    url.endsWith('/launch-history') ? Promise.resolve(history()) : broker(url, init);
}

async function settled() {
  await act(async () => {
    await Promise.resolve();
  });
}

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
    claims_matrix: {
      suite_name: 'envs/prod/suites/demo.yaml',
      sealed_suite_digest: SUITE_DIGEST,
      rows: Array.from({ length: 3 }, (_, i) => ({
        task_slug: 'orders-' + i,
        origin: 'uploaded' as const,
        claim_id: 'C1',
        claims_covered: ['C1'],
        prompt_goal: 'Count open orders.',
        work_type: 'report',
        gating_reward_rule: 'correct == 1',
        required_metrics: ['correct'],
        report_only_metrics: [],
      })),
    },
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

function prepareResponse(overrides: Partial<ActionConfirmCardData> = {}) {
  return new Response(
    JSON.stringify({
      confirm_token: 'tok-step9-1',
      confirm_token_id: 'tid-9',
      expires_at: '2026-12-12T02:00:00Z',
      card: {
        studio_once: true,
        installed_release: 'a'.repeat(64),
        installed_inputs_digest: 'b'.repeat(64),
        task_count: 3,
        action_name: 'launch_eval_run',
        job_key: 'cap_harbor_regression',
        target_resource: 'cap_harbor_regression:77',
        suite: 'envs/prod/suites/demo.yaml',
        arms: [{ name: 'candidate', skills: 'v1' }],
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
        ...overrides,
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

function dataReview(arms = DATA_PLAN.arms) {
  return prepareResponse({
    job_key: DATA_PLAN.job_key,
    target_resource: 'cap_harbor_codex:77',
    params_summary: `study=step9-ui-study effort=high isolated_readers=${arms[0].reader_pair}`,
    arms,
    cost_basis_note: '3 tasks × 4 attempts × 2 arms',
  });
}

describe('Step9LaunchPanel', () => {
  it.each([true, false])(
    'discloses guided Ontology instructions and first-round stop only on measurement, guided=%s',
    async (guided) => {
      const { card } = (await prepareResponse().json()) as { card: ActionConfirmCardData };
      card.study_binding!.ontology_access = 'tools';
      const study = makeStudy();
      study.claims_matrix!.rows.push({
        task_slug: 'eligibility',
        origin: 'uploaded',
        claim_id: 'C1',
        claims_covered: ['C1'],
        prompt_goal: 'Calculate the rate.',
        work_type: 'report',
        gating_reward_rule: 'correct == 1',
        required_metrics: ['correct'],
        report_only_metrics: [],
        lookup: { metric: 'correct', source: 'Policy v3', rule: 'Active subscribers', alternative: 'All accounts' },
      });
      const html = (measurement: boolean) =>
        renderToStaticMarkup(<StudyLaunchPlan guided={guided} card={card} study={study} measurement={measurement} />);
      expect(html(true)).toContain('Guided Ontology comparison');
      expect(html(true)).toContain('on a lookup case');
      expect(html(true)).toContain('Calls earn no points');
      expect(html(true)).not.toContain('live data reader');
      expect(html(false)).not.toContain('Guided Ontology comparison');
      study.claims_matrix!.rows = [];
      expect(html(true)).toContain('no declared lookup cases');
    }
  );

  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    dom = installTestDom();
  });

  afterEach(() => {
    dom.cleanup();
    clearStudySubmissions();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const protectedStudy = makeStudy({
    purpose_brief: {
      execution: { kind: 'data', verification: 'live_workspace', harness: 'codex' },
      summary: 'Compare the same questions.',
      citations: [],
      pillars: [],
      out_of_scope: [],
    },
    arms_plan: { ...DATA_PLAN, attempts: 2 },
    claims_matrix: protectedMatrix('envs/prod/suites/demo.yaml', 'C1'),
  });
  const pilotReceipt: StudyCalibrationReceipt = {
    ...makeReceipt(),
    calibration_id: 'pilot-9001',
    overall_trust_status: 'warn',
    gate_cal_run_id: null,
    aa_verdict: null,
    known_bad_verdict: null,
  };
  const reader = {
    studyId: protectedStudy.study_id,
    revision: 4,
    plan: protectedStudy.arms_plan,
    pair: DATA_PLAN.arms[0].reader_pair,
    suite: protectedStudy.claims_matrix!.suite_name,
    state: 'approved',
    protectedGrading: true,
    warehouse: 'cap-evals',
    minutes: 30,
    expiresAt: Math.floor(Date.now() / 1000) + 7200,
    readers: ['original', 'modeled'].map((catalog) => ({ catalog, mode: 'existing', label: catalog, objects: 1 })),
    preflight: { run: '9001', state: 'released', seconds: 11 },
  };
  const knownHistory = () =>
    activity([
      {
        kind: 'known_answer',
        runId: '9001',
        status: 'succeeded',
        grader: {
          state: 'eligible',
          references: 7,
          tested: 14,
          upper: 0.22,
          falsePasses: 0,
          suiteDigest: SUITE_DIGEST,
        },
      },
    ]);
  const pilotPanel = (
    <Step9LaunchPanel
      guided
      canEdit
      study={protectedStudy}
      trustLoadState={{ kind: 'ready', calibrations: [pilotReceipt] }}
    />
  );

  it.each([true, false])('follows only a verified CLI retry of this browser submission (linked=%s)', async (linked) => {
    const read = vi.fn(() =>
      Promise.resolve(
        activity([
          {
            kind: 'known_answer',
            status: 'succeeded',
            runId: '9001',
            replacesChecks: [linked ? '8998' : '8777', '9000'],
          },
        ])
      )
    );
    vi.stubGlobal('fetch', read);
    function Monitor() {
      const { begin } = useStudySubmission(protectedStudy, 'trust');
      const status = useStudyActivity(protectedStudy, true, 'trust');
      React.useEffect(() => {
        const receive = begin('known_answer', true);
        receive?.({
          action_name: 'launch_known_answer',
          job_key: 'cap_known_answer',
          job_id: '43',
          run_id: '8998',
          action_id: 'test',
          result_ref: null,
          estimated_cost_usd: 0,
        });
      }, [begin]);
      return <span>{status.known?.runId ?? status.problem}</span>;
    }
    const mounted = mountReact(
      <KitContext.Provider
        value={{
          user: 'tester',
          workspaceUrl: 'https://example.invalid',
          catalog: 'test_cat',
          target: 'prod',
          kitFolder: 'kit',
          probeAppId: 'test',
          studioConversation: true,
        }}
      >
        <Monitor />
      </KitContext.Provider>,
      dom.container
    );
    await settled();
    if (linked) expect(dom.container.textContent).toContain('9001');
    else expect(dom.container.textContent).toContain('verify recent activity');
    mounted.unmount();
  });

  const syntheticNote = 'This synthetic pilot permits equivalent visibility of known names only.';
  it.each([
    [true, 'standard'],
    [false, 'standard'],
    [true, 'synthetic'],
    [false, 'synthetic'],
    [true, 'restricted'],
    [false, 'restricted'],
    [true, 'controlled'],
    [false, 'controlled'],
  ] as const)('reviews the signed model-free check (guided=%s, policy=%s)', async (guided, policy) => {
    const synthetic = policy === 'synthetic';
    const controlled = policy === 'controlled';
    const restricted = policy === 'restricted' || controlled;
    const notice = controlled ? CONTROLLED_QUERY_NOTICE : RESTRICTED_SANDBOX_NOTICE;
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        Response.json({
          ...reader,
          preflight: undefined,
          allowSyntheticNames: synthetic || undefined,
          restrictedSandbox: restricted || undefined,
          controlledQuery: controlled || undefined,
          broadMetastoreOwner: restricted || undefined,
        })
      )
    );
    const { card } = (await prepareResponse().json()) as PrepareActionResponse;
    const render = (params_summary: string, notes = restricted ? [notice] : synthetic ? [syntheticNote] : []) => (
      <TrustCheckLaunchCard
        guided={guided}
        study={protectedStudy}
        launch={{
          state: {
            kind: 'reviewing',
            launchKind: 'known_answer',
            ackUnknownCost: false,
            prepared: {
              confirm_token: 'private',
              confirm_token_id: 'private',
              expires_at: card.expires_at,
              card: {
                ...card,
                params_summary,
                trial_only_model_notes: notes,
                action_name: 'launch_known_answer',
                job_key: 'cap_known_answer',
                estimated_cost_usd: 0,
                requires_unknown_cost_ack: false,
                arms: [],
              },
            },
          },
          busy: false,
          prepareKnownAnswer: vi.fn(),
          prepareCalibration: vi.fn(),
          setAckUnknownCost: vi.fn(),
          confirmPending: vi.fn(),
          dismiss: vi.fn(),
        }}
      />
    );
    const pin = 'isolated_readers=' + reader.pair;
    const base = pin + ' verify_before_launch=true';
    const summary =
      base +
      (restricted ? ' restricted_sandbox=true' : synthetic ? ' synthetic_names=true' : '') +
      (controlled ? ' controlled_query=true' : '');
    const mounted = mountReact(render(summary), dom.container);
    await settled();
    const confirm = () => findByTestId(dom.container, 'trust-check-confirm-btn');
    expect(confirm()).toBeDefined();
    expect(dom.container.textContent).toContain('temporarily activates both live readers and the protected grader');
    expect(dom.container.textContent).toContain('Compute charges may apply');
    expect(dom.container.textContent).not.toContain(pin);
    expect(dom.container.textContent.includes('Synthetic study only')).toBe(synthetic);
    expect(dom.container.textContent.split(RESTRICTED_SANDBOX_NOTICE)).toHaveLength(policy === 'restricted' ? 2 : 1);
    expect(dom.container.textContent.split(CONTROLLED_QUERY_NOTICE)).toHaveLength(controlled ? 2 : 1);
    for (const invalid of [
      pin,
      'isolated_readers=other verify_before_launch=true',
      summary + ' synthetic_names=true',
      summary + ' restricted_sandbox=true',
      summary + ' controlled_query=true',
      summary + ' controlledQuery=true',
      summary + ' controlled_query=false',
      base + ' controlled_query=true',
      base + ' restricted_sandbox=false',
      synthetic ? base : base + ' synthetic_names=false',
    ]) {
      mounted.rerender(render(invalid));
      expect(confirm()).toBeUndefined();
    }
    if (synthetic || restricted) {
      mounted.rerender(render(summary, []));
      expect(confirm()).toBeUndefined();
    }
    if (restricted) {
      for (const notes of [
        [notice, 'extra'],
        [notice, notice],
        [controlled ? RESTRICTED_SANDBOX_NOTICE : CONTROLLED_QUERY_NOTICE],
        [controlled ? RESTRICTED_SANDBOX_NOTICE : CONTROLLED_QUERY_NOTICE, notice],
      ]) {
        mounted.rerender(render(summary, notes));
        expect(confirm()).toBeUndefined();
      }
      mounted.rerender(render(base));
      expect(confirm()).toBeUndefined();
      if (controlled) {
        mounted.rerender(render(base + ' restricted_sandbox=true'));
        expect(confirm()).toBeUndefined();
      }
    }
    mounted.unmount();
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        Response.json({
          ...reader,
          allowSyntheticNames: synthetic || undefined,
          preflight: { ...reader.preflight, state: 'blocked', issue: 'metastore' },
        })
      )
    );
    const blocked = mountReact(render(summary), dom.container);
    await settled();
    expect(confirm()).toBeUndefined();
    expect(dom.container.textContent).toContain('eval access NEW_ID --prepare-readers');
    expect(dom.container.textContent).not.toContain('prepare the known-answer check again');
    blocked.unmount();
  });

  it.each([
    { preflight: undefined },
    { preflight: { ...reader.preflight, run: '9002' } },
    { preflight: { ...reader.preflight, state: 'cleaning' } },
    { preflight: { ...reader.preflight, state: 'blocked', issue: 'membership' } },
    { preflight: { ...reader.preflight, issue: 'execution' } },
    { revision: 5 },
    { state: 'changed' },
    { pair: 'f'.repeat(64) },
    { protectedGrading: undefined },
    { restrictedSandbox: true },
    { restrictedSandbox: false },
    { restricted_sandbox: true },
    { controlledQuery: true, preflight: { ...reader.preflight, visibility: 'hidden' } },
    { controlledQuery: true, restrictedSandbox: true },
    { controlledQuery: true, restrictedSandbox: true, preflight: { ...reader.preflight, visibility: 'names_only' } },
    { restrictedSandbox: true, preflight: { ...reader.preflight, visibility: 'hidden', controlledQuery: true } },
    { controlled_query: true, restrictedSandbox: true, preflight: { ...reader.preflight, visibility: 'hidden' } },
    { restrictedSandbox: true, preflight: { ...reader.preflight, visibility: 'names_only' } },
    { restrictedSandbox: true, allowSyntheticNames: true, preflight: { ...reader.preflight, visibility: 'hidden' } },
    { allowSyntheticNames: true },
    { allowSyntheticNames: true, preflight: { ...reader.preflight, visibility: 'unknown' } },
    { preflight: { ...reader.preflight, visibility: 'names_only' } },
  ])('holds paid review without the same released reader check ($#)', async (change) => {
    const access = vi.fn(() => Promise.resolve(Response.json({ ...reader, ...change })));
    vi.stubGlobal('fetch', withHistory(access, knownHistory));
    const mounted = mountReact(pilotPanel, dom.container);
    await settled();
    expect(access).toHaveBeenCalledOnce();
    expect(findByTestId(dom.container, 'prepare-step9-launch-btn')).toBeUndefined();
    expect(dom.container.textContent).toMatch(/Measurement is on hold|Refresh before measuring/);
    mounted.unmount();
  });

  it.each([
    'strict',
    'cleaning',
    'names_only',
    'hidden',
    'policy changed',
    'visibility changed',
    'no marker',
    'extra marker',
    'no note',
    'restricted',
    'restricted drift',
    'restricted no marker',
    'restricted no note',
    'controlled',
    'controlled drift',
    'controlled no marker',
    'controlled no note',
  ])('rechecks approved policy and exact release before paid confirmation (%s)', async (scenario) => {
    const controlled = scenario.startsWith('controlled');
    const restricted = scenario.startsWith('restricted') || controlled;
    const notice = controlled ? CONTROLLED_QUERY_NOTICE : RESTRICTED_SANDBOX_NOTICE;
    const synthetic = !restricted && !['strict', 'cleaning', 'extra marker'].includes(scenario);
    const marked = synthetic ? scenario !== 'no marker' : scenario === 'extra marker';
    const access = restricted
      ? {
          ...reader,
          restrictedSandbox: true,
          controlledQuery: controlled || undefined,
          broadMetastoreOwner: true,
          preflight: { ...reader.preflight, visibility: 'hidden' },
        }
      : synthetic
        ? {
            ...reader,
            allowSyntheticNames: true,
            preflight: {
              ...reader.preflight,
              visibility: scenario === 'hidden' ? 'hidden' : 'names_only',
            },
          }
        : reader;
    const { card } = (await dataReview().json()) as PrepareActionResponse;
    const prepared = prepareResponse({
      ...card,
      params_summary:
        card.params_summary +
        (restricted && scenario !== 'restricted no marker'
          ? ' restricted_sandbox=true'
          : marked
            ? ' synthetic_names=true'
            : '') +
        (controlled && scenario !== 'controlled no marker' ? ' controlled_query=true' : ''),
      trial_only_model_notes:
        restricted && !scenario.endsWith('no note')
          ? [notice]
          : marked && scenario !== 'no note'
            ? [syntheticNote]
            : [],
      task_count: 7,
      attempts: 2,
      study_binding: { ...card.study_binding!, measurement_mode: 'pilot' },
      cost_basis_note: '7 tasks × 2 attempts × 2 arms',
    });
    let checks = 0;
    const broker = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(prepared)
      .mockResolvedValueOnce(
        Response.json({ run_id: '77701', job_key: DATA_PLAN.job_key, action_name: 'launch_eval_run' })
      );
    vi.stubGlobal(
      'fetch',
      withHistory((url, init) => {
        if (!url.endsWith('/reader-access')) return broker(url, init);
        checks++;
        if (checks > 1 && scenario === 'cleaning')
          return Promise.resolve(Response.json({ ...reader, preflight: { ...reader.preflight, state: 'cleaning' } }));
        if (checks > 1 && scenario === 'policy changed') return Promise.resolve(Response.json(reader));
        if (checks > 1 && scenario === 'controlled drift')
          return Promise.resolve(Response.json({ ...access, controlledQuery: undefined }));
        if (checks > 1 && scenario === 'restricted drift')
          return Promise.resolve(
            Response.json({
              ...reader,
              allowSyntheticNames: true,
              preflight: access.preflight,
            })
          );
        if (checks > 1 && scenario === 'visibility changed')
          return Promise.resolve(
            Response.json({ ...access, preflight: { ...reader.preflight, visibility: 'hidden' } })
          );
        return Promise.resolve(Response.json(access));
      }, knownHistory)
    );
    const mounted = mountReact(pilotPanel, dom.container);
    await settled();
    const get = (id: string) => findByTestId(dom.container, id);
    expect(get('prepare-step9-launch-btn'), dom.container.textContent).toBeDefined();
    if (controlled) {
      expect(dom.container.textContent).toContain(CONTROLLED_QUERY_NOTICE);
      expect(dom.container.textContent).not.toContain(RESTRICTED_SANDBOX_NOTICE);
    }
    act(() => reactPropsOf(get('prepare-step9-launch-btn')!)?.onClick?.({}));
    await settled();
    if (scenario.endsWith('marker') || scenario.endsWith('no note')) {
      expect(get('step9-confirm-btn')).toBeUndefined();
      expect(get('step9-launch-error')).toBeDefined();
      expect(broker).toHaveBeenCalledOnce();
      mounted.unmount();
      return;
    }
    expect(get('step9-confirm-card')?.textContent).toContain('Only the grader');
    expect(dom.container.textContent.split(RESTRICTED_SANDBOX_NOTICE)).toHaveLength(restricted && !controlled ? 2 : 1);
    expect(dom.container.textContent.split(CONTROLLED_QUERY_NOTICE)).toHaveLength(controlled ? 2 : 1);
    if (restricted) expect(dom.container.textContent).not.toContain('Synthetic study only');
    if (synthetic) {
      expect(get('step9-confirm-card')?.textContent).toContain('equivalent visibility');
      expect(get('step9-confirm-card')?.textContent).toContain(
        scenario === 'hidden' ? 'hidden from both readers' : 'confirm known names only'
      );
    }
    expect(dom.container.textContent).not.toContain('no access to either live data reader');
    act(() => reactPropsOf(get('step9-ack-unknown-cost')!)?.onChange?.({ target: { checked: true } }));
    act(() => reactPropsOf(get('step9-confirm-btn')!)?.onClick?.({}));
    await settled();
    expect(checks).toBeGreaterThanOrEqual(2);
    expect(broker.mock.calls.map(([url]) => url)).toEqual(
      ['cleaning', 'policy changed', 'visibility changed', 'restricted drift', 'controlled drift'].includes(scenario)
        ? ['/api/cc/actions/prepare']
        : ['/api/cc/actions/prepare', '/api/cc/actions/confirm']
    );
    mounted.unmount();
  });

  it.each([true, false])(
    'discloses separate readers before and during measurement review (guided=%s)',
    async (guided) => {
      const broker = vi.fn().mockResolvedValueOnce(dataReview());
      vi.stubGlobal('fetch', withHistory(broker));
      const mounted = mountReact(
        <Step9LaunchPanel
          guided={guided}
          canEdit
          study={makeStudy({ arms_plan: DATA_PLAN })}
          trustLoadState={{ kind: 'ready', calibrations: [makeReceipt()] }}
        />,
        dom.container
      );
      await settled();
      const get = (id: string) => findByTestId(dom.container, id);
      const disclosure = setupDescription(DATA_PLAN);
      expect(get('data-comparison-review')?.textContent).toContain(disclosure);
      expect(get('step9-confirm-card')).toBeUndefined();
      expect(broker).not.toHaveBeenCalled();
      await act(async () => {
        reactPropsOf(get('prepare-step9-launch-btn')!)?.onClick?.({});
        await Promise.resolve();
      });
      expect(broker).toHaveBeenCalledTimes(1);
      expect(broker.mock.calls[0][0]).toBe('/api/cc/actions/prepare');
      const request = broker.mock.calls[0][1] as { body: string };
      expect(JSON.parse(request.body)).toMatchObject({
        params: {
          arms: DATA_PLAN.arms,
          attempts: 4,
          n_concurrent: 2,
          reasoning_effort: 'high',
          study_run_kind: 'measurement',
        },
      });
      const review = get('step9-confirm-card')?.textContent;
      expect(review).toContain(disclosure);
      expect(review).toContain('no access to either live data reader');
      expect(review).toContain('3 cases × 4 attempts × 2 setups = 24 trials · 2 workers per setup');
      expect(review).toContain('Codex · Astra · High reasoning');
      expect(review).toContain(
        'In the first round, Studio must verify that each setup completed a fresh Ontology search or page lookup on at least one scored task'
      );
      expect(review).toContain('discovery alone is insufficient');
      expect(review).toContain('A search with no hits counts only as evidence that the search completed');
      expect(review).toContain('If either setup lacks this evidence, scoring stops. First-round charges may apply.');
      expect(review).not.toMatch(
        /Genie One|trial identity|Guided Ontology comparison|lookup case|test_cat|reader_pair/
      );
      expect(review).not.toContain(DATA_PLAN.arms[0].reader_pair);
      expect(get('step9-estimated-cost')?.textContent).toBe('unknown');
      expect(reactPropsOf(get('step9-confirm-btn')!)?.disabled).toBe(true);
      act(() => reactPropsOf(get('step9-ack-unknown-cost')!)?.onChange?.({ target: { checked: true } }));
      expect(reactPropsOf(get('step9-confirm-btn')!)?.disabled).toBe(false);
      act(() => reactPropsOf(get('step9-cancel-btn')!)?.onClick?.({}));
      expect(get('step9-confirm-card')).toBeUndefined();
      expect(broker).toHaveBeenCalledTimes(1);
      mounted.unmount();
    }
  );

  it.each([true, false])(
    'uses the sealed Claude scope when pricing gives no task count (guided=%s)',
    async (guided) => {
      const plan: StudyArmsPlan = {
        job_key: 'cap_harbor_regression',
        current_model: 'anthropic/test_cat.cap_gateway.coding_default',
        attempts: 1,
        n_concurrent: 1,
        shipped_components: 'none',
        arms: DATA_PLAN.arms,
      };
      const study = makeStudy({ arms_plan: plan });
      study.claims_matrix!.rows = [];
      study.claims_matrix!.rows.push({
        task_slug: 'orders',
        origin: 'uploaded',
        claim_id: 'C1',
        claims_covered: ['C1'],
        prompt_goal: 'Count open orders.',
        work_type: 'report',
        gating_reward_rule: 'correct == 1',
        required_metrics: ['correct'],
        report_only_metrics: [],
      });
      const { card } = (await prepareResponse({
        attempts: 1,
        n_concurrent: 1,
        arms: plan.arms,
      }).json()) as PrepareActionResponse;
      const html = renderToStaticMarkup(<StudyLaunchPlan guided={guided} card={card} study={study} measurement />);
      expect(html).toContain('Planned scope · 1 case × 1 attempt × 2 setups = 2 trials · 1 worker per setup');
      expect(html).toContain('Claude Code · Native model');
      expect(html).not.toMatch(/Codex|High reasoning|Genie One|lookup case/);
    }
  );

  it.each([
    { guided: false, outcome: 'confirmed' },
    { guided: true, outcome: 'confirmed' },
    { guided: false, outcome: 'refused' },
    { guided: false, outcome: 'partial' },
  ])('hands off the paired run only after confirmation ($outcome, guided=$guided)', async ({ guided, outcome }) => {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const broker = vi.fn().mockResolvedValueOnce(dataReview()).mockReturnValueOnce(pending);
    vi.stubGlobal('fetch', withHistory(broker));
    const started = vi.fn();
    const refresh = vi.fn();
    const view = () => (
      <React.StrictMode>
        <Step9LaunchPanel
          guided={guided}
          canEdit
          study={makeStudy({ arms_plan: DATA_PLAN })}
          trustLoadState={{ kind: 'ready', calibrations: [makeReceipt()] }}
          onMeasurementStarted={started}
          onRefreshCalibrations={refresh}
        />
      </React.StrictMode>
    );
    const mounted = mountReact(view(), dom.container);
    const get = (id: string) => findByTestId(dom.container, id);
    await settled();
    act(() => reactPropsOf(get('prepare-step9-launch-btn')!)?.onClick?.({}));
    await settled();
    act(() => reactPropsOf(get('step9-ack-unknown-cost')!)?.onChange?.({ target: { checked: true } }));
    const confirm = reactPropsOf(get('step9-confirm-btn')!)!.onClick!;
    act(() => {
      confirm({});
      confirm({});
    });
    await settled();
    expect(started).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    await act(async () => {
      finish(
        outcome === 'refused'
          ? Response.json({ error: 'Refused' }, { status: 409 })
          : Response.json({
              run_id: '77701',
              job_key: DATA_PLAN.job_key,
              action_name: 'launch_eval_run',
              partial_launch: outcome === 'partial',
            })
      );
      await Promise.resolve();
    });
    mounted.rerender(view());
    if (outcome === 'confirmed') expect(started).toHaveBeenCalledExactlyOnceWith('77701');
    else expect(started).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledTimes(!guided && outcome === 'confirmed' ? 1 : 0);
    expect(broker).toHaveBeenCalledTimes(2);
    mounted.unmount();
  });

  it.each([true, false])(
    'explains unverified first-round evidence for the matching setup (paired=%s)',
    async (paired) => {
      const broker = vi.fn();
      vi.stubGlobal(
        'fetch',
        withHistory(broker, () =>
          activity([
            {
              kind: 'measurement',
              status: 'failed',
              runId: '789',
              stopped: { jobId: '77', reason: 'lookup_unverified' },
            },
          ])
        )
      );
      const study = makeStudy({
        arms_plan: paired
          ? DATA_PLAN
          : {
              ...DATA_PLAN,
              arms: [{ name: 'with-ontology', mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS }],
            },
      });
      const started = vi.fn();
      const mounted = mountReact(
        <Step9LaunchPanel
          guided
          canEdit
          study={study}
          trustLoadState={{ kind: 'ready', calibrations: [makeReceipt()] }}
          onMeasurementStarted={started}
        />,
        dom.container
      );
      await settled();
      const message = findByTestId(dom.container, 'measurement-stopped')?.textContent;
      expect(message).toContain('First-round charges may apply.');
      if (paired) {
        expect(message).toContain('each setup completed a fresh Ontology search or page lookup');
        expect(message).toContain('at least one scored task in the first round');
        expect(message).toContain('Scoring stopped and no comparison was published');
        expect(message).not.toMatch(/lookup case|tagged case|starter files/i);
      } else {
        expect(message).toContain('an Ontology search or asset response on a lookup case');
      }
      expect(broker).not.toHaveBeenCalled();
      expect(started).not.toHaveBeenCalled();
      mounted.unmount();
    }
  );

  it('does not assume a lookup case when a stopped run has no setup context', () => {
    const html = renderToStaticMarkup(
      <MeasurementStopped runId="789" stopped={{ jobId: '77', reason: 'lookup_unverified' }} refresh={vi.fn()} />
    );
    expect(html).toContain('Scoring stopped');
    expect(html).not.toMatch(/lookup case|tagged case|each setup/);
  });

  it.each([true, false])('withholds confirmation if the prepared reader pair changed (guided=%s)', async (guided) => {
    const other = { ...DATA_PLAN.arms[0], reader_pair: 'f'.repeat(64) };
    const broker = vi.fn().mockResolvedValueOnce(dataReview([other]));
    vi.stubGlobal('fetch', withHistory(broker));
    const mounted = mountReact(
      <Step9LaunchPanel
        guided={guided}
        canEdit
        study={makeStudy({ arms_plan: DATA_PLAN })}
        trustLoadState={{ kind: 'ready', calibrations: [makeReceipt()] }}
      />,
      dom.container
    );
    await settled();
    const get = (id: string) => findByTestId(dom.container, id);
    act(() => reactPropsOf(get('prepare-step9-launch-btn')!)?.onClick?.({}));
    await settled();
    expect(get('step9-launch-error')).toBeDefined();
    expect(get('step9-confirm-btn')).toBeUndefined();
    expect(dom.container.textContent).not.toContain(other.reader_pair);
    act(() => reactPropsOf(get('step9-dismiss-btn')!)?.onClick?.({}));
    expect(get('prepare-step9-launch-btn')).toBeDefined();
    expect(broker).toHaveBeenCalledTimes(1);
    mounted.unmount();
  });

  it.each([true, false])(
    'distinguishes calibration controls from the live data comparison (guided=%s)',
    async (guided) => {
      const { card } = (await prepareResponse().json()) as PrepareActionResponse;
      card.job_key = DATA_PLAN.job_key;
      card.calibration_mode = true;
      card.study_binding!.study_run_kind = 'calibration';
      card.arms = [{ name: 'aa-null' }, { name: 'known-bad' }];
      const html = renderToStaticMarkup(
        <StudyLaunchPlan guided={guided} card={card} study={makeStudy({ arms_plan: DATA_PLAN })} />
      );
      expect(html).toContain('isolated consistency controls');
      expect(html).toContain('no access to either live data reader');
      expect(html).not.toMatch(
        /modeled-data|data-comparison-review|trial-access-review|first round|First-round charges/
      );
    }
  );

  it.each(['pending', 'running', 'unknown', 'partial', 'failed', 'succeeded', 'mismatch', 'unavailable'])(
    'blocks another guided launch on return when the existing request is %s',
    async (status) => {
      const broker = vi.fn();
      vi.stubGlobal(
        'fetch',
        withHistory(broker, () =>
          status === 'unavailable'
            ? Response.json({}, { status: 503 })
            : status === 'mismatch'
              ? Response.json({
                  studyId: 'stale',
                  revision: 4,
                  studyLockDigest: LOCK_DIGEST,
                  valueCardDigest: CARD_DIGEST,
                  launches: [],
                })
              : activity([
                  {
                    kind: 'measurement',
                    status,
                    runId: ['pending', 'unknown', 'partial'].includes(status) ? null : '789',
                  },
                ])
        )
      );
      const resume = vi.fn();
      const mounted = mountReact(
        <Step9LaunchPanel
          guided
          canEdit
          study={makeStudy()}
          trustLoadState={{ kind: 'ready', calibrations: [makeReceipt()] }}
          onMeasurementStarted={resume}
        />,
        dom.container
      );
      try {
        await settled();
        expect(findByTestId(dom.container, 'prepare-step9-launch-btn')).toBeUndefined();
        expect(findByTestId(dom.container, 'step9-confirm-btn')).toBeUndefined();
        expect(dom.container.textContent).not.toMatch(/step\s*\d/i);
        expect(resume).not.toHaveBeenCalled();
        if (['running', 'succeeded'].includes(status)) {
          if (status === 'running') expect(findByTestId(dom.container, 'measurement-progress')).toBeTruthy();
          act(() => reactPropsOf(findByTestId(dom.container, 'resume-measurement')!)?.onClick?.({}));
          expect(resume).toHaveBeenCalledExactlyOnceWith('789');
        } else if (status === 'pending') {
          expect(findByTestId(dom.container, 'measurement-submitted')).toBeTruthy();
          expect(findByTestId(dom.container, 'measurement-job')).toBeUndefined();
        } else expect(findByTestId(dom.container, 'study-activity')).toBeTruthy();
        expect(broker).not.toHaveBeenCalled();
      } finally {
        mounted.unmount();
      }
    }
  );

  it('pauses the manual measurement watcher off the Studio tab and revalidates before any launch', async () => {
    vi.useFakeTimers();
    const broker = vi.fn();
    const history = vi.fn(() => activity([{ kind: 'measurement', status: 'running', runId: '789' }]));
    vi.stubGlobal('fetch', withHistory(broker, history));
    const view = (visible: boolean) => (
      <KitContext.Provider
        value={{
          user: 'tester',
          catalog: 'demo',
          target: 'prod',
          kitFolder: 'kit',
          probeAppId: 'test',
          workspaceUrl: 'https://example.invalid',
          studioConversation: true,
        }}
      >
        <Step9LaunchPanel
          visible={visible}
          canEdit
          study={makeStudy()}
          trustLoadState={{ kind: 'ready', calibrations: [makeReceipt()] }}
        />
      </KitContext.Provider>
    );
    const mounted = mountReact(view(true), dom.container);
    try {
      await settled();
      expect(history).toHaveBeenCalledTimes(1);
      mounted.rerender(view(false));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(120_000);
      });
      expect(history).toHaveBeenCalledTimes(1);
      mounted.rerender(view(true));
      await settled();
      expect(history).toHaveBeenCalledTimes(2);
      expect(findByTestId(dom.container, 'measurement-progress')).toBeTruthy();
      expect(findByTestId(dom.container, 'step9-confirm-btn')).toBeUndefined();
      expect(broker).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
      vi.useRealTimers();
    }
  });

  it.each([true, false])('keeps an ambiguous measurement blocked across modes (guided=%s)', async (guided) => {
    const broker = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(prepareResponse())
      .mockRejectedValueOnce(new Error('Lost confirmation response'));
    const history = vi.fn(() => activity());
    vi.stubGlobal('fetch', withHistory(broker, history));
    const view = (mode: boolean) => (
      <KitContext.Provider
        value={{
          studioConversation: true,
          user: 'tester',
          catalog: 'test_cat',
          target: 'prod',
          workspaceUrl: 'https://example.invalid',
          kitFolder: 'kit',
          probeAppId: 'test',
        }}
      >
        <Step9LaunchPanel
          guided={mode}
          canEdit
          study={makeStudy()}
          trustLoadState={{ kind: 'ready', calibrations: [makeReceipt()] }}
        />
      </KitContext.Provider>
    );
    const mounted = mountReact(view(guided), dom.container);
    const get = (id: string) => findByTestId(dom.container, id);
    try {
      await settled();
      if (!guided) expect(get('prepare-step9-launch-btn')?.textContent).toContain('Step 9');
      act(() => reactPropsOf(get('prepare-step9-launch-btn')!)?.onClick?.({}));
      await settled();
      act(() => reactPropsOf(get('step9-ack-unknown-cost')!)?.onChange?.({ target: { checked: true } }));
      const reads = history.mock.calls.length;
      act(() => reactPropsOf(get('step9-confirm-btn')!)?.onClick?.({}));
      expect(history.mock.calls.length).toBeGreaterThan(reads);
      await settled();
      for (const mode of [!guided, guided]) {
        mounted.rerender(view(mode));
        await settled();
        expect(get('study-activity')?.textContent).toContain('may have started');
        expect(get('step9-dismiss-btn')).toBeUndefined();
        expect(get('prepare-step9-launch-btn')).toBeUndefined();
        expect(get('step9-confirm-btn')).toBeUndefined();
      }
      expect(broker).toHaveBeenCalledTimes(2);
      for (const [, init] of broker.mock.calls) {
        expect(typeof init.body).toBe('string');
        expect(typeof init.body === 'string' && JSON.parse(init.body)).toMatchObject({ studio_once: true });
      }
    } finally {
      mounted.unmount();
    }
  });

  it('blocks a stale passing receipt until the latest consistency check has its own verdict', async () => {
    const broker = vi.fn();
    vi.stubGlobal(
      'fetch',
      withHistory(broker, () => activity([{ kind: 'calibration', status: 'succeeded', runId: '9234' }]))
    );
    const view = (run: string) => (
      <Step9LaunchPanel
        guided
        canEdit
        study={makeStudy()}
        trustLoadState={{ kind: 'ready', calibrations: [{ ...makeReceipt(), gate_cal_run_id: run }] }}
      />
    );
    const mounted = mountReact(view('job-9002'), dom.container);
    try {
      await settled();
      expect(findByTestId(dom.container, 'prepare-step9-launch-btn')).toBeUndefined();
      expect(dom.container.textContent).toContain('Measurement is on hold');
      mounted.rerender(view('job-9234'));
      expect(findByTestId(dom.container, 'prepare-step9-launch-btn')).toBeTruthy();
      expect(broker).not.toHaveBeenCalled();
    } finally {
      mounted.unmount();
    }
  });

  it('keeps the reviewed launch when only an optional access report becomes unavailable', async () => {
    const receipt = { kind: 'calibration', runId: '9002', status: 'succeeded' };
    const history = vi
      .fn()
      .mockImplementationOnce(() => activity([{ ...receipt, access: { state: 'verified', scope: 'tools' } }]))
      .mockImplementation(() => activity([receipt]));
    const broker = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(prepareResponse())
      .mockResolvedValueOnce(
        Response.json({
          action_id: 'example',
          job_key: 'cap_harbor_regression',
          action_name: 'launch_eval_run',
          run_id: '789',
        })
      );
    vi.stubGlobal('fetch', withHistory(broker, history));
    const mounted = mountReact(
      <Step9LaunchPanel
        guided
        canEdit
        study={makeStudy()}
        trustLoadState={{ kind: 'ready', calibrations: [makeReceipt()] }}
        onMeasurementStarted={vi.fn()}
      />,
      dom.container
    );
    const get = (id: string) => findByTestId(dom.container, id);
    try {
      await settled();
      act(() => reactPropsOf(get('prepare-step9-launch-btn')!)?.onClick?.({}));
      await settled();
      act(() => reactPropsOf(get('step9-ack-unknown-cost')!)?.onChange?.({ target: { checked: true } }));
      act(() => reactPropsOf(get('step9-confirm-btn')!)?.onClick?.({}));
      await settled();
      expect(broker.mock.calls.map(([url]) => url)).toEqual(['/api/cc/actions/prepare', '/api/cc/actions/confirm']);
    } finally {
      mounted.unmount();
    }
  });

  it('does not confirm a second paid request when activity changes after a cost review', async () => {
    const broker = vi
      .fn<(url: string, init: RequestInit) => Promise<Response>>()
      .mockResolvedValueOnce(prepareResponse());
    const history = vi
      .fn()
      .mockImplementationOnce(() => activity())
      .mockImplementation(() => activity([{ kind: 'measurement', runId: '987', status: 'running' }]));
    vi.stubGlobal('fetch', withHistory(broker, history));
    const mounted = mountReact(
      <Step9LaunchPanel
        guided
        canEdit
        study={makeStudy()}
        trustLoadState={{ kind: 'ready', calibrations: [makeReceipt()] }}
        onMeasurementStarted={vi.fn()}
      />,
      dom.container
    );
    const get = (id: string) => findByTestId(dom.container, id);
    try {
      await settled();
      act(() => reactPropsOf(get('prepare-step9-launch-btn')!)?.onClick?.({}));
      await settled();
      expect(dom.container.textContent).not.toMatch(/step\s*\d/i);
      expect(get('step9-estimated-cost')?.textContent).toBe('unknown');
      act(() => reactPropsOf(get('step9-ack-unknown-cost')!)?.onChange?.({ target: { checked: true } }));
      act(() => reactPropsOf(get('step9-confirm-btn')!)?.onClick?.({}));
      await settled();
      expect(get('resume-measurement')).toBeTruthy();
      expect(get('step9-confirm-btn')).toBeUndefined();
      expect(broker).toHaveBeenCalledTimes(1);
      const body = broker.mock.calls[0][1].body;
      if (typeof body !== 'string') throw new Error('Expected a JSON prepare request.');
      expect(JSON.parse(body)).toMatchObject({ studio_once: true });
    } finally {
      mounted.unmount();
    }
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
          return Promise.resolve(prepareResponse());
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
    mounted.rerender(<Step9LaunchPanel study={makeStudy()} canEdit trustLoadState={{ kind: 'loading' }} />);
    mounted.rerender(
      <Step9LaunchPanel study={makeStudy()} canEdit trustLoadState={{ kind: 'ready', calibrations: [makeReceipt()] }} />
    );
    expect(findByTestId(container, 'step9-confirmed')?.textContent).toContain('77701');
    expect(calls).toHaveLength(2);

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

  it.each(['same', 'switch', 'unmount', 'refused', 'remount'] as const)(
    'routes a confirmed guided measurement only for the current study (%s)',
    async (scenario) => {
      let resolveConfirm!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        resolveConfirm = resolve;
      });
      const broker = vi.fn().mockResolvedValueOnce(prepareResponse()).mockReturnValueOnce(pending);
      vi.stubGlobal('fetch', withHistory(broker));
      const kit = {
        user: 'tester',
        catalog: 'test_cat',
        target: 'prod',
        workspaceUrl: 'https://example.invalid',
        kitFolder: 'kit',
        probeAppId: 'test',
      };
      const initial = vi.fn();
      const current = vi.fn();
      const refresh = vi.fn();
      const view = (onMeasurementStarted: (runId: string) => void, revision_num = 4) => (
        <React.StrictMode>
          <KitContext.Provider value={{ ...kit }}>
            <Step9LaunchPanel
              guided
              canEdit
              study={makeStudy({ revision_num })}
              trustLoadState={{ kind: 'ready', calibrations: [{ ...makeReceipt(), overall_trust_status: 'warn' }] }}
              onMeasurementStarted={onMeasurementStarted}
              onRefreshCalibrations={refresh}
            />
          </KitContext.Provider>
        </React.StrictMode>
      );
      const container = dom.document.createElement('div');
      let mounted = mountReact(view(initial), container);
      await settled();
      const get = (id: string) => findByTestId(container, id);
      expect(broker).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
      await act(async () => {
        reactPropsOf(get('prepare-step9-launch-btn')!)?.onClick?.({});
        await Promise.resolve();
      });
      mounted.rerender(view(initial));
      expect(get('step9-estimated-cost')?.textContent).toBe('unknown');
      expect(get('step9-calibration-warning')).toBeTruthy();
      expect(get('step9-study-binding')).toBeTruthy();
      expect(get('prepare-step9-launch-btn')).toBeUndefined();
      expect(reactPropsOf(get('step9-confirm-btn')!)?.disabled).toBe(true);
      expect(findNodes(container, (node) => node.tagName === 'DETAILS').length).toBeGreaterThan(0);
      act(() => {
        reactPropsOf(get('step9-ack-unknown-cost')!)?.onChange?.({ target: { checked: true } });
      });
      expect(broker).toHaveBeenCalledTimes(1);
      expect(initial).not.toHaveBeenCalled();
      act(() => {
        reactPropsOf(get('step9-confirm-btn')!)?.onClick?.({});
      });
      await settled();
      expect(broker).toHaveBeenCalledTimes(2);
      if (scenario === 'switch') {
        mounted.rerender(view(current, 5));
        expect(get('step9-confirmed')).toBeUndefined();
        expect(container.textContent).not.toContain('Measurement submitted');
      }
      if (scenario === 'remount') {
        syncStudySubmissions({ ...kit });
        mounted.rerender(view(current));
        expect(reactPropsOf(get('step9-confirm-btn')!)?.disabled).toBe(true);
        mounted.unmount();
        mounted = mountReact(view(current), container);
        expect(container.textContent).toContain('Measurement submitted');
        expect(get('prepare-step9-launch-btn')).toBeUndefined();
      } else if (scenario === 'unmount') mounted.unmount();
      else mounted.rerender(view(current));
      await act(async () => {
        resolveConfirm(
          scenario === 'refused'
            ? Response.json({ error: 'Refused' }, { status: 409 })
            : Response.json({
                run_id: 77701,
                action_id: 'act-step9-1',
                action_name: 'launch_eval_run',
                job_key: 'cap_harbor_regression',
              })
        );
        await Promise.resolve();
      });
      expect(initial).not.toHaveBeenCalled();
      if (scenario !== 'unmount') mounted.rerender(view(current));
      if (scenario === 'remount' || scenario === 'switch') {
        expect(current).not.toHaveBeenCalled();
        expect(get('step9-confirmed')?.textContent).toContain('77701');
        expect(get('prepare-step9-launch-btn')).toBeUndefined();
        act(() => {
          reactPropsOf(get('resume-measurement')!)?.onClick?.({});
        });
        expect(current).toHaveBeenCalledExactlyOnceWith('77701');
        if (scenario === 'remount') {
          mounted.unmount();
          syncStudySubmissions({ ...kit });
          mounted = mountReact(view(current), container);
          expect(get('step9-confirmed')?.textContent).toContain('77701');
          expect(get('prepare-step9-launch-btn')).toBeUndefined();
          mounted.unmount();
          syncStudySubmissions({ ...kit, user: 'different' });
          syncStudySubmissions(kit);
          mounted = mountReact(view(current), container);
          await settled();
          expect(get('step9-confirmed')).toBeUndefined();
          expect(get('prepare-step9-launch-btn')).toBeTruthy();
        }
      } else if (scenario === 'same') {
        expect(current).toHaveBeenCalledExactlyOnceWith('77701');
        expect(get('step9-confirmed')).toBeTruthy();
        expect(get('prepare-step9-launch-btn')).toBeUndefined();
      } else {
        expect(current).not.toHaveBeenCalled();
        expect(get('step9-confirmed')).toBeUndefined();
      }
      expect(broker).toHaveBeenCalledTimes(2);
      if (scenario !== 'unmount') mounted.unmount();
    }
  );

  it.each([true, false])(
    'preserves measurement submission and routing across mode switches (guided=%s)',
    async (guided) => {
      let finishPrepare!: (response: Response) => void;
      let finishConfirm!: (response: Response) => void;
      const broker = vi
        .fn()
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
      vi.stubGlobal('fetch', withHistory(broker));
      const started = vi.fn();
      const refresh = vi.fn();
      const view = (mode: boolean) => (
        <Step9LaunchPanel
          guided={mode}
          canEdit
          study={makeStudy()}
          trustLoadState={{ kind: 'ready', calibrations: [makeReceipt()] }}
          onMeasurementStarted={mode || !guided ? started : undefined}
          onRefreshCalibrations={refresh}
        />
      );
      const mounted = mountReact(view(guided), dom.container);
      await settled();
      const get = (id: string) => findByTestId(dom.container, id);
      act(() => {
        reactPropsOf(get('prepare-step9-launch-btn')!)?.onClick?.({});
      });
      mounted.rerender(view(!guided));
      expect(reactPropsOf(get('prepare-step9-launch-btn')!)?.disabled).toBe(true);
      await act(async () => {
        finishPrepare(prepareResponse());
        await Promise.resolve();
      });
      expect(reactPropsOf(get('step9-confirm-btn')!)?.disabled).toBe(true);
      act(() => {
        reactPropsOf(get('step9-ack-unknown-cost')!)?.onChange?.({ target: { checked: true } });
      });
      mounted.rerender(view(guided));
      await settled();
      expect(reactPropsOf(get('step9-confirm-btn')!)?.disabled).toBe(false);
      expect(broker).toHaveBeenCalledTimes(1);
      const confirm = reactPropsOf(get('step9-confirm-btn')!)!.onClick!;
      act(() => {
        confirm({});
        confirm({});
      });
      await settled();
      mounted.rerender(view(!guided));
      expect(reactPropsOf(get('step9-confirm-btn')!)?.disabled).toBe(true);
      expect(broker).toHaveBeenCalledTimes(2);
      await act(async () => {
        finishConfirm(
          Response.json({ run_id: '77701', action_name: 'launch_eval_run', job_key: 'cap_harbor_regression' })
        );
        await Promise.resolve();
      });
      mounted.rerender(view(guided));
      mounted.rerender(view(!guided));
      expect(get('step9-confirmed')?.textContent).toContain('77701');
      expect(started).toHaveBeenCalledTimes(guided ? 1 : 0);
      expect(refresh).toHaveBeenCalledTimes(guided ? 0 : 1);
      if (guided) {
        expect(started).toHaveBeenCalledWith('77701');
        expect(get('prepare-step9-launch-btn')).toBeUndefined();
      }
      expect(broker).toHaveBeenCalledTimes(2);
      mounted.unmount();
    }
  );

  it.each([true, false, undefined])(
    'keeps incomplete groups visible without a repeat launch (partial_launch=%s)',
    async (partial) => {
      const broker = vi
        .fn()
        .mockResolvedValueOnce(prepareResponse())
        .mockResolvedValueOnce(
          Response.json({
            action_id: 'act-partial',
            action_name: 'launch_eval_run',
            job_key: 'cap_harbor_regression',
            run_id: '801',
            measurement_group: 'group-1',
            measurement_group_roles: 'value,guard',
            partial_launch: partial,
            child_runs: [
              { role: 'value', suite: 'value.yaml', run_id: '801', result_ref: 'https://example.com/runs/801' },
            ],
            failed_children: [{ role: 'guard', suite: 'guard.yaml', error: 'Capacity exceeded' }],
            cancel_results: [
              { role: 'value', suite: 'value.yaml', run_id: '801', cancelled: false, error: 'Job still running' },
            ],
            audit_warning: 'Audit write failed',
          })
        );
      vi.stubGlobal('fetch', withHistory(broker));
      const view = (guided: boolean) => (
        <Step9LaunchPanel
          guided={guided}
          canEdit
          study={makeStudy()}
          trustLoadState={{ kind: 'ready', calibrations: [makeReceipt()] }}
        />
      );
      const mounted = mountReact(view(false), dom.container);
      const get = (id: string) => findByTestId(dom.container, id);
      await act(async () => {
        reactPropsOf(get('prepare-step9-launch-btn')!)?.onClick?.({});
        await Promise.resolve();
      });
      act(() => {
        reactPropsOf(get('step9-ack-unknown-cost')!)?.onChange?.({ target: { checked: true } });
      });
      await act(async () => {
        reactPropsOf(get('step9-confirm-btn')!)?.onClick?.({});
        await Promise.resolve();
      });
      for (const mode of [false, true, false]) {
        mounted.rerender(view(mode));
        const warning = get('step9-partial-launch');
        expect(warning?.getAttribute?.('variant')).toBe('destructive');
        for (const message of [
          'Partial launch',
          'cannot be approved',
          'duplicate paid work',
          'group-1',
          'value,guard',
          'Started (1)',
          'value.yaml',
          'run 801',
          'Failed to start (1)',
          'guard.yaml',
          'Capacity exceeded',
          'Cancellation failed',
          'Job still running',
          'Audit write failed',
        ]) {
          expect(warning?.textContent).toContain(message);
        }
        expect(
          findNodes(warning!, (node) => node.getAttribute?.('href') === 'https://example.com/runs/801')
        ).toHaveLength(1);
        expect(get('step9-confirmed')).toBeUndefined();
        expect(get('step9-dismiss-btn')).toBeUndefined();
        expect(get('prepare-step9-launch-btn')).toBeUndefined();
        expect(get('step9-confirm-btn')).toBeUndefined();
      }
      expect(broker).toHaveBeenCalledTimes(2);
      mounted.unmount();
    }
  );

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
