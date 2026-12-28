import { act, type ComponentProps } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ReaderAccess } from '@/components/studio/ReaderAccess';
import { sha256Utf8Hex } from '@app/shared/metric-lock';
import { AUTH_FAILURE_EVENT, KitContext } from '@/lib/kit';
import type { ContextView } from '@/lib/types';
import { plannedMetrics } from '@app/shared/studio-metrics';
import { readerDiagnosis } from '@app/shared/studio-readiness';
import {
  CONTROLLED_QUERY_NOTICE,
  READER_PERMISSIONS,
  RESTRICTED_SANDBOX_NOTICE,
  readerPlan,
  type ReaderReview,
} from '@app/shared/studio-readers';
import type { StudySpecRevision } from '@app/shared/study-types';
import { installTestDom, mountReact } from '../../lib/test-dom';
import { protectedMatrix } from '../../../../server/protected-reader-fixture';

vi.mock('@databricks/appkit-ui/react', () => ({ Button: 'button' }));

const now = Date.parse('2030-04-05T12:00:00Z');
const kit = { user: 'reviewer@example.invalid', target: 'prod', catalog: 'kit' };
const suite = 'envs/prod/suites/delivery.yaml';
const pair = 'b'.repeat(64);
const model = 'openai/kit.cap_gateway.coding_astra';
const draft: StudySpecRevision = {
  study_id: 'delivery-study',
  revision_num: 3,
  status: 'draft',
  current_step: 3,
  owner_user: kit.user,
  assistant_session_id: null,
  subject: { example_ids: [], subject_kind: 'workflow' },
  purpose_brief: {
    execution: { kind: 'data', verification: 'live_workspace', harness: 'codex' },
    summary: 'Compare the same delivery questions.',
    citations: [],
    pillars: [],
    out_of_scope: [],
  },
  value_card: {
    planned_attempts: 2,
    claims: [
      {
        claim_id: 'accuracy',
        claim_text: 'Find the correct delivery time.',
        estimand: 'fixed_suite',
        pre_registered_claim: 'better',
        ground_truth_source: 'independent_test_suite',
        ground_truth_ref: 'Reference calculation',
        falsifier_rule: 'Incorrect time',
        sequence_order: 1,
      },
    ],
  },
  value_card_digest: null,
  card_locked_at: null,
  card_locked_by: null,
  claims_matrix: {
    suite_name: suite,
    rows: [
      {
        task_slug: 'arrival',
        origin: 'uploaded',
        claim_id: 'accuracy',
        claims_covered: [],
        prompt_goal: 'When did the order arrive?',
        work_type: 'timing',
        gating_reward_rule: 'correct == 1',
        report_only_metrics: [],
      },
    ],
  },
  metrics: [
    {
      schema_version: 1,
      template_id: 'test',
      name: 'correct',
      description: 'Correct time',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      unit: null,
      source: 'tests',
    },
  ],
  environment: { mode: 'default_ubuntu' },
  arms_plan: null,
  study_lock_digest: null,
  study_locked_at: null,
  study_locked_by: null,
  created_at: '2030-04-05',
};
const locked: StudySpecRevision = { ...draft, status: 'card_locked', value_card_digest: 'c'.repeat(64) };
const plan = readerPlan(draft, pair, model);
const sealed: StudySpecRevision = {
  ...locked,
  status: 'study_locked',
  arms_plan: plan,
  study_locked_by: kit.user,
  study_lock_digest: 'a'.repeat(64),
};
const profile: ReaderReview = {
  studyId: draft.study_id,
  revision: 3,
  state: 'available',
  pair,
  suite,
  plan,
  readers: [
    { label: 'Shipping records', mode: 'existing', catalog: 'raw_orders', objects: 3 },
    { label: 'Delivery events', mode: 'temporary', catalog: 'orders_view', objects: 1 },
  ],
  warehouse: 'cap-evals',
  minutes: 30,
  expiresAt: now / 1000 + 7200,
};
const row = draft.claims_matrix!.rows[0];
const protectedStudy = { ...sealed, claims_matrix: protectedMatrix(suite, 'accuracy') };
const synthetic = {
  ...profile,
  protectedGrading: true,
  allowSyntheticNames: true,
  readers: profile.readers!.map((side) => ({ ...side, mode: 'existing' })),
};
const restricted = {
  ...profile,
  protectedGrading: true,
  restrictedSandbox: true,
  readers: synthetic.readers,
};
const controlled = { ...restricted, controlledQuery: true };
const task = {
  taskRelPath: 'tasks/logistics/arrival',
  taskSlug: row.task_slug,
  taskChecksum: 'f'.repeat(64),
  proofStatus: 'proven',
  oraclePassed: true,
  nopFailed: true,
  studioMetricsDigest: plannedMetrics(row, draft.metrics),
};
const installed = {
  installInputsDigest: 'd'.repeat(64),
  suites: [{ suitePath: suite, isEditable: true, tasks: [task.taskRelPath], unprovenTasks: [] }],
  customTasks: [task],
};
const url = '/api/cc/studies/delivery-study/reader-access';
const historyUrl = '/api/cc/studies/delivery-study/launch-history';
function launchHistory(status: 'running' | 'cancelled' | 'failed' | 'succeeded', runId = '811') {
  return {
    studyId: sealed.study_id,
    revision: sealed.revision_num,
    valueCardDigest: sealed.value_card_digest,
    studyLockDigest: sealed.study_lock_digest,
    launches: [
      {
        kind: 'measurement',
        runId,
        status: status === 'cancelled' ? 'failed' : status,
        ...(status === 'cancelled' && { stopped: { jobId: '123', reason: 'cancelled' } }),
      },
    ],
  };
}
const listing = '/api/cc/benchmarks/suites?studySuite=delivery';
const onLock = vi.fn();
const onSeal = vi.fn();
const onReviewCases = vi.fn();
const onApproved = vi.fn();
const fetchMock = vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
let dom: ReturnType<typeof installTestDom>;
let app: ReturnType<typeof mountReact>;
type Props = ComponentProps<typeof ReaderAccess>;

function view(study = sealed, overrides: Partial<Props> = {}) {
  return (
    <KitContext.Provider value={kit as ContextView}>
      <ReaderAccess {...{ study, disabled: false, onLock, onSeal, onReviewCases, onApproved }} {...overrides} />
    </KitContext.Provider>
  );
}

async function mount(study = sealed, overrides?: Partial<Props>) {
  app = mountReact(view(study, overrides), dom.container);
  await act(async () => {});
}

type Node = typeof dom.container;
type Control = {
  checked?: boolean;
  disabled?: boolean;
  onClick: () => void;
  onChange: (event: { target: { checked: boolean } }) => void;
};
function control(label: string, el = dom.container): Control | undefined {
  if (
    el.tagName === 'INPUT'
      ? (el.getAttribute('data-testid') ?? 'checkbox') === label
      : el.tagName === 'BUTTON' && el.textContent === label
  ) {
    const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))!;
    return Reflect.get(el, key) as Control;
  }
  for (const child of el.childNodes) {
    if (child.nodeType !== 1) continue;
    const found = control(label, child as Node);
    if (found) return found;
  }
  return undefined;
}
async function click(label: string, twice = false) {
  const button = control(label);
  expect(button, dom.container.textContent).toBeDefined();
  expect(button!.disabled).toBeFalsy();
  act(() => {
    button!.onClick();
    if (twice) button!.onClick();
  });
  await act(async () => {});
}
function check(label = 'checkbox') {
  const checkbox = control(label)!;
  expect(checkbox.checked).toBe(false);
  expect(checkbox.disabled).toBeFalsy();
  act(() => checkbox.onChange({ target: { checked: true } }));
}
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const content = () => dom.container.textContent;
const posts = () => fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
const approve = 'Approve temporary access';
const refresh = 'Refresh access';
const cases = 'Review cases and benchmark';
const seal = 'Seal comparison plan';
const lock = 'Lock success criteria';

const missing: ReaderReview = {
  studyId: draft.study_id,
  revision: draft.revision_num,
  state: 'missing',
  registration: { workspace: '123456', warehouse: '0123456789abcdef', model, suite },
};
function accessRequest(root = dom.container): string | undefined {
  if (root.getAttribute('download') === draft.study_id + '.json') return root.getAttribute('href') ?? undefined;
  for (const child of root.childNodes) {
    if (child.nodeType !== 1) continue;
    const href = accessRequest(child as Node);
    if (href) return href;
  }
  return undefined;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.clearAllMocks();
  dom = installTestDom();
  fetchMock.mockReset().mockImplementation((path, init) => {
    if (path === listing) return Promise.resolve(Response.json(installed));
    if (path !== url) throw new Error('Unexpected request');
    return Promise.resolve(Response.json(init?.method === 'POST' ? { ...profile, state: 'approved' } : profile));
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  app.unmount();
  dom.cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('does not read or write reader access outside data comparisons', async () => {
  await mount({ ...sealed, purpose_brief: null });
  expect(content()).toBe('');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('reviews each side and exact permissions before a separate criteria lock', async () => {
  await mount(draft);
  for (const text of [
    'Current data',
    'Shipping records',
    'Existing reader',
    'raw_orders',
    '3 approved objects',
    'Modeled data',
    'Delivery events',
    'Temporary reader',
    'orders_view',
    '1 approved object',
    'cap-evals',
    'Studio adds only missing permissions',
    ...READER_PERMISSIONS,
    'Astra',
    model,
    '30 minutes',
    new Date(profile.expiresAt! * 1000).toLocaleString(undefined, { timeZoneName: 'short' }),
    'dedicated, short-lived credentials',
    'revokes these credentials',
    'approved data group',
    'deactivates',
    'account admin must then delete',
    'preexisting grants are preserved',
    'Known-answer and consistency checks use standard controls with no live data',
  ])
    expect(content()).toContain(text);
  expect(content()).not.toMatch(/1800 seconds|epoch seconds|Temporary permissions/);
  expect(content()).not.toContain(String(profile.expiresAt));
  for (const text of [draft.study_id, pair, kit.user, sealed.study_lock_digest!]) expect(content()).not.toContain(text);
  expect(control(approve)).toBeUndefined();
  expect(control(seal)).toBeUndefined();
  expect(onLock).not.toHaveBeenCalled();
  await click(lock, true);
  expect(onLock).toHaveBeenCalledOnce();
  await advance(120_000);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(posts()).toEqual([]);
});

it('uses dedicated credentials for existing readers without changing their data groups or deactivating them', async () => {
  const readers = profile.readers!.map((side) => ({ ...side, mode: 'existing' }));
  fetchMock.mockResolvedValueOnce(Response.json({ ...profile, readers }));
  await mount();
  expect(content()).toContain('dedicated, short-lived credentials');
  expect(content()).toContain('revokes these credentials');
  expect(content()).toContain('Existing readers and preexisting grants are preserved');
  expect(content()).not.toMatch(/data group|deactivates|account admin/);
  expect(posts()).toEqual([]);
});

it.each(['missing', 'unavailable', 'expired', 'changed'] as const)(
  'keeps saved cases accessible when the profile is %s',
  async (state) => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(Response.json({ studyId: profile.studyId, revision: 3, state }))
    );
    await mount(draft);
    expect(control(lock)).toBeUndefined();
    expect(content()).toContain('Ask an admin to register');
    if (state === 'missing') {
      expect(content()).toContain('dedicated single-model reader group');
      expect(content()).toContain('existing model audience unchanged');
    }
    app.rerender(view(locked));
    await act(async () => {});
    await click(cases);
    expect(onReviewCases).toHaveBeenCalledOnce();
    expect(control(seal)).toBeUndefined();
    expect(control(approve)).toBeUndefined();
    expect(posts()).toEqual([]);
  }
);

it.each([
  ['enabled', 'empty model group is assigned to this workspace'],
  ['not_enabled', 'disabled or not configured for readers'],
  ['unverified', 'couldn’t verify the reader model opt-in'],
  [undefined, 'couldn’t verify the reader model opt-in'],
])('offers the private operator request while enrollment is missing (%s)', async (modelPolicy, advice) => {
  fetchMock.mockResolvedValueOnce(Response.json({ ...missing, modelPolicy }));
  await mount(locked);
  expect(content()).toContain(model);
  expect(content()).toContain(advice);
  expect(content()).toContain('/readers');
  expect(content()).toContain('harnessops --profile PROFILE eval access delivery-study --prepare-readers');
  expect(content()).toContain('private proposal for operator review');
  expect(content()).toContain('Preparing a request grants no access');
  expect(content()).toContain('cannot read the other side or the protected answers');
  expect(content()).toContain('Download access request for an admin');
  expect(content()).not.toMatch(/123456|0123456789abcdef|Temporary access approved/);
  expect(control(approve)).toBeUndefined();
  expect(control(seal)).toBeUndefined();
  expect(control(lock)).toBeUndefined();
  expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([url]);
  expect(posts()).toEqual([]);
});

it('keeps the downloaded template incomplete and excludes model policy and private details', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ ...missing, modelPolicy: 'enabled' }));
  await mount(draft);
  const href = accessRequest()!;
  expect(href).toMatch(/^data:application\/json;charset=utf-8,/);
  expect(JSON.parse(decodeURIComponent(href.split(',')[1]))).toEqual({
    version: 1,
    workspace_id: missing.registration!.workspace,
    warehouse_id: missing.registration!.warehouse,
    study_id: draft.study_id,
    suite,
    model,
    minutes: 120,
    expires_at: null,
    readers: ['current', 'modeled'].map((label) => ({ label, application_id: null, tables: [], domain: 'tools' })),
    protected: [],
  });
  await click(refresh);
  expect(accessRequest()).toBeUndefined();
  expect(content()).not.toContain('--prepare-readers');
  expect(content()).toContain('Two readers are registered for review');
  expect(posts()).toEqual([]);
  expect(onLock).not.toHaveBeenCalled();
});

it('never suggests preparing a different pair for a sealed plan', async () => {
  fetchMock.mockResolvedValueOnce(Response.json(missing));
  await mount(sealed);
  expect(content()).toContain('check the original reader registration');
  expect(content()).not.toMatch(/\/readers|--prepare-readers|Download access request|Ask an admin to register/);
  expect(accessRequest()).toBeUndefined();
  expect(control(approve)).toBeUndefined();
  expect(posts()).toEqual([]);
});

it('sends a mismatched suite to manual review without preparing or sealing anything', async () => {
  await mount({ ...locked, claims_matrix: { rows: [row], suite_name: 'envs/prod/suites/other.yaml' } });
  expect(content()).toContain('Choose the registered benchmark');
  await click(cases);
  expect(onReviewCases).toHaveBeenCalledOnce();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(control(seal)).toBeUndefined();
});

it.each([url, listing])('keeps ordinary edits open after a scoped denial at %s', async (deniedPath) => {
  const signOut = vi.fn();
  dom.windowTarget.addEventListener(AUTH_FAILURE_EVENT, signOut);
  fetchMock.mockImplementation((path) =>
    Promise.resolve(path === deniedPath ? Response.json({ error: pair }, { status: 403 }) : Response.json(profile))
  );
  await mount(locked);
  expect(signOut).not.toHaveBeenCalled();
  expect(content()).not.toContain(pair);
  expect(control(seal)).toBeUndefined();
  await click(cases);
  expect(onReviewCases).toHaveBeenCalledOnce();
  expect(posts()).toEqual([]);
});

it('still signals a sign-in failure for an unauthenticated request', async () => {
  const signOut = vi.fn();
  dom.windowTarget.addEventListener(AUTH_FAILURE_EVENT, signOut);
  fetchMock.mockResolvedValueOnce(Response.json({}, { status: 401 }));
  await mount();
  expect(signOut).toHaveBeenCalledOnce();
  expect(control(approve)).toBeUndefined();
});

it.each([
  { ...installed, suites: [] },
  { ...installed, customTasks: [{ ...task, oraclePassed: false }] },
  { ...installed, customTasks: [{ ...task, nopFailed: false }] },
  { ...installed, customTasks: [{ ...task, studioMetricsDigest: '0'.repeat(64) }] },
])('requires matching installed proof even with manually checked proof flags ($#)', async (response) => {
  fetchMock.mockImplementation((path) => Promise.resolve(Response.json(path === url ? profile : response)));
  const proof_status = { good: true, weak: true, nop: true, integrity: true };
  await mount({ ...locked, claims_matrix: { rows: [{ ...row, proof_status }], suite_name: suite } });
  expect(control(seal)).toBeUndefined();
  await click(cases);
  expect(onReviewCases).toHaveBeenCalledOnce();
  expect(posts()).toEqual([]);
});

it('seals the reviewed plan only on request after checking the matching installed benchmark', async () => {
  await mount(locked);
  expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([url, listing]);
  expect(control(approve)).toBeUndefined();
  expect(onSeal).not.toHaveBeenCalled();
  expect(content()).toContain('4 planned trials');
  await click(seal, true);
  expect(onSeal).toHaveBeenCalledExactlyOnceWith(plan, sha256Utf8Hex('f'.repeat(64)));
  expect(posts()).toEqual([]);
});

it('discards a previously ready seal when a refresh loses proof', async () => {
  await mount(locked);
  const previous = control(seal)!;
  fetchMock.mockResolvedValueOnce(Response.json(profile)).mockRejectedValueOnce(new Error(pair));
  await click(refresh);
  expect(content()).toContain('couldn’t verify the installed benchmark');
  expect(control(seal)).toBeUndefined();
  act(() => previous.onClick());
  expect(onSeal).not.toHaveBeenCalled();
  await click(cases);
  expect(onReviewCases).toHaveBeenCalledOnce();
});

it('ignores a delayed read from an older revision even when the endpoint is unchanged', async () => {
  let finish!: (value: Response) => void;
  fetchMock.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  await mount();
  fetchMock.mockResolvedValueOnce(Response.json({ studyId: profile.studyId, revision: 4, state: 'missing' }));
  app.rerender(view({ ...sealed, revision_num: 4 }));
  await act(async () => {});
  finish(Response.json(profile));
  await act(async () => {});
  expect(control(approve)).toBeUndefined();
  expect(content()).toContain('No reader profile');
  expect(content()).not.toContain('Delivery events');
});

it('posts only the reviewed revision and pair after a separate check and click, once even on a double click', async () => {
  await mount();
  expect(control(lock)).toBeUndefined();
  expect(control(seal)).toBeUndefined();
  expect(control(approve)?.disabled).toBe(true);
  check();
  expect(posts()).toEqual([]);
  expect(onApproved).not.toHaveBeenCalled();
  await click(approve, true);
  expect(posts()).toHaveLength(1);
  const [path, init] = posts()[0];
  expect(path).toBe(url);
  expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
  expect(new Headers(init?.headers).get('X-CAP-Request')).toBe('1');
  expect(JSON.parse(init?.body as string)).toEqual({ revision: 3, pair, approve: true });
  expect(content()).toContain('approved for one measurement');
  expect(control('checkbox')).toBeUndefined();
  expect(onApproved).toHaveBeenCalledOnce();
  await advance(600_000);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('asks separately for live verification on protected studies and grants no launch', async () => {
  fetchMock.mockImplementation((_, init) =>
    Promise.resolve(
      Response.json({
        ...profile,
        protectedGrading: true,
        state: init?.method === 'POST' ? 'approved' : 'available',
      })
    )
  );
  await mount(protectedStudy);
  expect(content()).toContain('temporarily activates both readers and the protected grader');
  expect(content()).toContain('removes added access before testing synthetic controls');
  expect(content()).toContain('Compute charges may apply');
  expect(content()).not.toContain('controls with no live data');
  expect(control(approve)?.disabled).toBe(true);
  check();
  expect(posts()).toEqual([]);
  await click(approve, true);
  expect(posts()).toHaveLength(1);
  expect(JSON.parse(posts()[0][1]?.body as string)).toEqual({
    revision: 3,
    pair,
    approve: true,
    protectedGrading: true,
    verifyBeforeLaunch: true,
  });
  expect(content()).toContain('Confirm each launch separately');
});

it.each([true, false])(
  'requires a separate synthetic attestation and the same approval policy (matches=%s)',
  async (matches) => {
    fetchMock.mockImplementation((_, init) =>
      Promise.resolve(
        Response.json(
          init?.method === 'POST'
            ? { ...synthetic, state: 'approved', allowSyntheticNames: matches || undefined }
            : synthetic
        )
      )
    );
    await mount(protectedStudy);
    expect(content()).toContain('I confirm this study uses only synthetic data');
    expect(content()).toContain('equivalent visibility');
    expect(content()).toContain('data or definitions');
    expect(content()).toContain('answer key');
    check();
    expect(control(approve)?.disabled).toBe(true);
    act(() => control(approve)!.onClick());
    expect(posts()).toEqual([]);
    check('synthetic-attestation');
    await click(refresh);
    check('synthetic-attestation');
    expect(control(approve)?.disabled).toBe(true);
    check();
    await click(approve, true);
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(posts()[0][1]?.body as string)).toEqual({
      revision: 3,
      pair,
      approve: true,
      protectedGrading: true,
      verifyBeforeLaunch: true,
      allowSyntheticNames: true,
    });
    expect(onApproved).toHaveBeenCalledTimes(matches ? 1 : 0);
  }
);

it.each([{ readers: profile.readers }, { allowSyntheticNames: false }, { protectedGrading: undefined }])(
  'keeps invalid opt-ins out of approval ($#)',
  async (change) => {
    fetchMock.mockResolvedValueOnce(Response.json({ ...synthetic, ...change }));
    await mount(protectedStudy);
    expect(control(approve)).toBeUndefined();
    expect(control('synthetic-attestation')).toBeUndefined();
  }
);

it.each([
  ['hidden', 'hidden from both readers'],
  ['names_only', 'confirm known names only'],
  [undefined, 'incomplete'],
])('reports only verified visibility after the check and measurement (%s)', async (visibility, message) => {
  const history = {
    ...launchHistory('succeeded'),
    launches: [{ kind: 'known_answer', runId: '811', status: 'succeeded' }],
  };
  fetchMock.mockImplementation((path) =>
    Promise.resolve(
      Response.json(
        path === historyUrl
          ? history
          : {
              ...synthetic,
              state: 'approved',
              preflight: { run: '811', state: 'released', seconds: 7, visibility },
            }
      )
    )
  );
  await mount(protectedStudy);
  expect(content()).toContain(message);
  fetchMock.mockResolvedValueOnce(
    Response.json({
      studyId: sealed.study_id,
      revision: 3,
      state: 'released',
      allowSyntheticNames: true,
      visibility,
    })
  );
  await click(refresh);
  expect(content()).toContain(message);
  expect(content()).not.toContain('811');
});

it('does not offer ordinary consent when the sealed questions require protected access', async () => {
  await mount(protectedStudy);
  expect(control(approve)).toBeUndefined();
  expect(content()).toContain('no longer match');
});

it.each([true, undefined])(
  'explains the default before protected registration (broad owner=%s)',
  async (broadMetastoreOwner) => {
    fetchMock.mockResolvedValueOnce(Response.json({ ...missing, protectedGrading: true, broadMetastoreOwner }));
    await mount({ ...draft, claims_matrix: { ...protectedStudy.claims_matrix, measurement_mode: undefined } });
    expect(content().split(RESTRICTED_SANDBOX_NOTICE)).toHaveLength(broadMetastoreOwner ? 1 : 2);
    expect(content().split(CONTROLLED_QUERY_NOTICE)).toHaveLength(broadMetastoreOwner ? 2 : 1);
    expect(content().includes('--controlled-query')).toBe(!!broadMetastoreOwner);
    expect(content()).toContain('eval access delivery-study --prepare-readers');
    expect(content()).not.toMatch(/eval reuse|allow-synthetic-names|Verified ·/);
    expect(accessRequest()).toBeUndefined();
    expect(posts()).toEqual([]);
  }
);

it.each([
  [restricted, restricted, true],
  [restricted, { ...restricted, restrictedSandbox: undefined }, false],
  [restricted, controlled, false],
  [controlled, restricted, false],
  [controlled, controlled, true],
] as const)(
  'binds approval to the registered Sandbox and query tool without new grants ($#)',
  async (review, response, matches) => {
    const usesTool = 'controlledQuery' in review;
    fetchMock
      .mockResolvedValueOnce(Response.json({ ...review, broadMetastoreOwner: true }))
      .mockResolvedValueOnce(Response.json({ ...response, state: 'approved' }));
    await mount(protectedStudy);
    expect(content().split(RESTRICTED_SANDBOX_NOTICE)).toHaveLength(usesTool ? 1 : 2);
    expect(content().split(CONTROLLED_QUERY_NOTICE)).toHaveLength(usesTool ? 2 : 1);
    expect(content().includes('I reviewed the switch to controlled query v1')).toBe(usesTool);
    if (usesTool) {
      expect(content()).toContain('AI Gateway access only');
      expect(content()).toContain('trusted runner executes SQL');
    }
    for (const permission of READER_PERMISSIONS) expect(content()).toContain(permission);
    expect(content()).not.toContain('Verified ·');
    expect(control('synthetic-attestation')).toBeUndefined();
    expect(control(approve)?.disabled).toBe(true);
    check();
    expect(posts()).toEqual([]);
    await click(approve, true);
    expect(posts()).toHaveLength(1);
    expect(JSON.parse(posts()[0][1]?.body as string)).toEqual({
      revision: 3,
      pair,
      approve: true,
      protectedGrading: true,
      verifyBeforeLaunch: true,
      restrictedSandbox: true,
      ...(usesTool && { controlledQuery: true }),
    });
    expect(onApproved).toHaveBeenCalledTimes(matches ? 1 : 0);
    expect(content()).toContain(matches ? 'Confirm each launch separately' : 'changed');
  }
);

it.each([
  { controlledQuery: false },
  { controlledQuery: 'true' },
  { controlled_query: true },
  { controlledQuery: true, restrictedSandbox: undefined },
  { controlledQuery: true, allowSyntheticNames: true },
  { controlledQuery: true, readers: profile.readers },
  { controlledQuery: true, protectedGrading: undefined },
  { restrictedSandbox: false },
  { restrictedSandbox: 'true' },
  { restrictedSandbox: undefined, restricted_sandbox: true },
  { allowSyntheticNames: true },
  { readers: profile.readers },
  { protectedGrading: undefined },
])('rejects malformed restricted scope before approval ($#)', async (change) => {
  fetchMock.mockResolvedValueOnce(Response.json({ ...restricted, ...change }));
  await mount(protectedStudy);
  expect(control(approve)).toBeUndefined();
  expect(posts()).toEqual([]);
});

it.each([
  [undefined, 'hidden'],
  [undefined, 'names_only'],
  [undefined, undefined],
  [true, 'hidden'],
  [true, 'names_only'],
  [true, undefined],
] as const)(
  'reports restricted measurement release only with hidden names (controlled=%s, visibility=%s)',
  async (controlledQuery, visibility) => {
    const hold = vi.fn();
    fetchMock.mockResolvedValueOnce(
      Response.json({
        studyId: sealed.study_id,
        revision: 3,
        state: 'released',
        restrictedSandbox: true,
        controlledQuery,
        visibility,
      })
    );
    await mount(protectedStudy, { onLaunchHold: hold });
    expect(hold).toHaveBeenLastCalledWith(visibility !== 'hidden');
    expect(content()).toContain('Temporary access released');
    const verified = controlledQuery
      ? 'tool and Sandbox checks kept restricted names hidden'
      : 'Verified inside the trial Sandboxes';
    expect(content()).toContain(visibility === 'hidden' ? verified : 'incomplete');
    expect(content().includes(verified)).toBe(visibility === 'hidden');
    expect(content().includes(CONTROLLED_QUERY_NOTICE)).toBe(!!controlledQuery);
    expect(content()).not.toMatch(/Synthetic study only|confirm known names only/);
  }
);

it.each(['sql_definition', 'sql_columns', 'mcp_definition', 'definition'] as const)(
  'explains a fresh controlled comparison after a matched restricted %s failure',
  async (issue) => {
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          ...restricted,
          state: 'approved',
          preflight: { state: 'blocked', seconds: 7, issue, side: 'current', run: '811' },
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          ...launchHistory('failed'),
          launches: [{ kind: 'known_answer', runId: '811', status: 'failed' }],
        })
      );
    await mount(protectedStudy);
    expect(content()).toContain(readerDiagnosis[issue]);
    expect(content()).toContain('After confirming cleanup');
    expect(content()).toContain('eval reuse STUDY_ID --as NEW_ID');
    expect(content()).toContain('eval access NEW_ID --prepare-readers --controlled-query');
    expect(content()).toContain(CONTROLLED_QUERY_NOTICE);
    expect(content()).not.toContain('eval known-answer');
    expect(control(approve)).toBeUndefined();
    expect(posts()).toEqual([]);
  }
);

it.each(['draft', 'sealed', 'preflight', 'protected'])(
  'blocks metastore authority on open without registration or retry advice (%s)',
  async (phase) => {
    const hold = vi.fn();
    const block = { state: 'blocked', issue: 'metastore', error: 'private cause' };
    fetchMock.mockResolvedValueOnce(
      Response.json(
        phase === 'preflight'
          ? { ...synthetic, state: 'approved', preflight: { ...block, run: '811', seconds: 2 } }
          : { studyId: sealed.study_id, revision: 3, ...block, protectedGrading: phase === 'protected' || undefined }
      )
    );
    const legacy = phase === 'preflight' || phase === 'protected';
    await mount(legacy ? protectedStudy : phase === 'draft' ? draft : sealed, { onLaunchHold: hold });
    if (legacy) {
      expect(content()).toContain('eval reuse STUDY_ID --as NEW_ID');
      expect(content()).toContain('eval access NEW_ID --prepare-readers');
    } else {
      expect(content()).toContain(readerDiagnosis.metastore);
      expect(content()).not.toMatch(/eval reuse|--prepare-readers/);
    }
    expect(content()).not.toMatch(/private cause|811|eval known-answer|temporary access|retry|synthetic study only/i);
    expect(control(approve)).toBeUndefined();
    expect(control('synthetic-attestation')).toBeUndefined();
    expect(accessRequest()).toBeUndefined();
    expect(hold).toHaveBeenLastCalledWith(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    if (phase === 'sealed') {
      await click(refresh);
      expect(hold).toHaveBeenLastCalledWith(false);
      expect(control(approve)?.disabled).toBe(true);
    }
    expect(posts()).toEqual([]);
  }
);

it('reports failed Sandbox scope without claiming isolation or showing private details', async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({
      studyId: sealed.study_id,
      revision: 3,
      state: 'blocked',
      restrictedSandbox: true,
      visibility: 'hidden',
      issue: 'sandbox_scope',
      error: 'private cause',
    })
  );
  await mount(protectedStudy);
  expect(content()).toContain('could not verify the Sandbox restrictions');
  expect(content()).not.toMatch(/Verified inside|private cause|Synthetic study only/);
  expect(posts()).toEqual([]);
});

it.each(['definition', 'metadata'])('never treats a blocked %s probe as proof of isolation', async (issue) => {
  fetchMock.mockResolvedValueOnce(
    Response.json({
      studyId: sealed.study_id,
      revision: 3,
      state: 'blocked',
      allowSyntheticNames: true,
      visibility: 'names_only',
      issue,
      error: 'private object details',
    })
  );
  await mount(protectedStudy);
  expect(content()).toContain('Reader access is blocked');
  expect(content()).not.toMatch(/Verified ·|private object details|confirm known names only/);
  expect(control(approve)).toBeUndefined();
});

it.each([
  ['blocked', 'membership', 'SQL engine', '811', true],
  ['blocked', 'execution', 'EXECUTE', '811', true],
  ['blocked', 'metadata', readerDiagnosis.metadata, '811', true],
  ['blocked', 'identity', 'active identity', '811', true],
  ['blocked', 'credential', 'short-lived reader credentials', '811', true],
  ['blocked', 'cleanup', 'Removal of temporary access', '811', false],
  ['attention', 'cleanup', 'administrator attention', '811', false],
  ['cleaning', undefined, 'Wait for confirmed cleanup', '811', false],
  ['released', undefined, 'was released', '811', true],
  ['blocked', 'membership', 'without a matching access record', '812', false],
  ['released', undefined, 'without a matching access record', '812', false],
] as const)(
  'diagnoses %s/%s and offers a retry only for a matched failed run after cleanup (%s, %s)',
  async (state, issue, hint, run, retry) => {
    const history = {
      ...launchHistory('failed'),
      launches: [{ kind: 'known_answer', runId: '811', status: 'failed' }],
    };
    fetchMock.mockImplementation((path) =>
      Promise.resolve(
        Response.json(
          path === historyUrl
            ? history
            : {
                ...profile,
                state: 'approved',
                protectedGrading: true,
                preflight: { run, state, issue, side: issue && 'modeled-data', seconds: 17, error: 'private details' },
              }
        )
      )
    );
    await mount(protectedStudy);
    expect(content()).toContain(hint);
    if (run === '812')
      expect(content()).not.toMatch(/was released|Model group membership|Access preparation took|Modeled data\./);
    else if (issue) expect(content()).toContain('Modeled data.');
    expect(content().includes('eval known-answer delivery-study')).toBe(retry);
    expect(content().includes('eval reuse delivery-study')).toBe(run === '812');
    expect(content()).not.toMatch(/private details|811|812|eval run/);
    expect(control(approve)).toBeUndefined();
    expect(posts()).toEqual([]);
  }
);

it.each(['membership', 'cleanup'])('displays the active retry separately from earlier %s', async (issue) => {
  const history = {
    ...launchHistory('running'),
    launches: [{ kind: 'known_answer', runId: '812', status: 'running', replacesChecks: ['811'] }],
  };
  fetchMock.mockImplementation((path) =>
    Promise.resolve(
      Response.json(
        path === historyUrl
          ? history
          : {
              ...profile,
              state: 'approved',
              protectedGrading: true,
              preflight: { run: '811', state: 'blocked', issue, seconds: 3 },
            }
      )
    )
  );
  await mount(protectedStudy);
  expect(content().includes('Waiting for reader status from the new check.')).toBe(issue === 'membership');
  expect(content().includes('Removal of temporary access')).toBe(issue === 'cleanup');
  expect(content()).not.toContain('Model group membership');
  expect(posts()).toEqual([]);
});

it('does not assume cleanup when a queued check ends before activation', async () => {
  const history = { ...launchHistory('failed'), launches: [{ kind: 'known_answer', runId: '811', status: 'failed' }] };
  fetchMock.mockImplementation((path) =>
    Promise.resolve(
      Response.json(path === historyUrl ? history : { ...profile, state: 'approved', protectedGrading: true })
    )
  );
  await mount(protectedStudy);
  expect(content()).toContain('confirm that no temporary access remains');
  expect(content()).toContain('eval reuse delivery-study --as NEW_ID');
  expect(content()).not.toMatch(/eval known-answer|eval run/);
  expect(posts()).toEqual([]);
});

it('clears consent on refresh and when the open revision changes', async () => {
  await mount();
  check();
  const old = control(approve)!;
  await click(refresh);
  act(() => old.onClick());
  check();
  fetchMock.mockResolvedValueOnce(Response.json({ ...profile, revision: 4 }));
  app.rerender(view({ ...sealed, revision_num: 4 }));
  await act(async () => {});
  expect(control('checkbox')?.checked).toBe(false);
  expect(control(approve)?.disabled).toBe(true);
  act(() => old.onClick());
  expect(posts()).toEqual([]);
});

it('allows review without submitting when controls are disabled', async () => {
  await mount(sealed, { disabled: true });
  expect(control('checkbox')?.disabled).toBe(true);
  expect(control(approve)?.disabled).toBe(true);
  expect(content()).toContain('Studio adds only missing permissions');
  expect(posts()).toEqual([]);
});

it.each([
  { revision: 2 },
  { studyId: 'another-study' },
  { pair: 'e'.repeat(64) },
  { suite: 'envs/prod/suites/unrelated.yaml' },
  { plan: { ...plan, attempts: 4 } },
  { readers: undefined },
  { issue: 'access' },
])('blocks approval of an incomplete or mismatched review ($#)', async (change) => {
  fetchMock.mockResolvedValueOnce(Response.json({ ...profile, ...change }));
  await mount();
  expect(control(approve)).toBeUndefined();
  expect(posts()).toEqual([]);
  expect(onApproved).not.toHaveBeenCalled();
});

it('ignores a stale in-flight approval when the study switches revisions', async () => {
  await mount();
  check();
  let finish!: (value: Response) => void;
  fetchMock.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  await click(approve, true);
  expect(posts()).toHaveLength(1);
  expect(control(refresh)?.disabled).toBe(true);
  fetchMock.mockResolvedValueOnce(Response.json({ ...profile, revision: 4 }));
  app.rerender(view({ ...sealed, revision_num: 4 }));
  finish(Response.json({ ...profile, state: 'approved' }));
  await act(async () => {});
  expect(content()).toContain('Revision 4');
  expect(control(approve)?.disabled).toBe(true);
  expect(onApproved).not.toHaveBeenCalled();
});

it.each([
  () => Response.json({ error: pair }, { status: 409 }),
  () => Response.json({ error: pair }, { status: 403 }),
  () => Response.json({ ...profile, state: 'approved', pair: 'e'.repeat(64) }),
  () => Response.json({ ...profile, state: 'approved', revision: 2 }),
  () => Response.json({ ...profile, state: 'blocked', issue: 'isolation' }),
  () => Response.json(profile),
])('requires fresh review after an unsuccessful or unconfirmed approval ($#)', async (reply) => {
  await mount();
  check();
  fetchMock.mockResolvedValueOnce(reply());
  await click(approve);
  expect(control(approve)).toBeUndefined();
  expect(content()).not.toContain(pair);
  expect(content()).not.toContain('access approved');
  expect(onApproved).not.toHaveBeenCalled();
  await click(refresh);
  expect(control('checkbox')?.checked).toBe(false);
  expect(control(approve)?.disabled).toBe(true);
  expect(posts()).toHaveLength(1);
});

it('handles a failed read without exposing server errors and allows manual refresh', async () => {
  fetchMock.mockRejectedValueOnce(new Error(pair));
  await mount();
  expect(content()).toContain('couldn’t check reader access');
  expect(content()).not.toContain(pair);
  expect(control(approve)).toBeUndefined();
  await click(refresh);
  expect(control(approve)?.disabled).toBe(true);
});

it('withdraws approval when the full window no longer fits, including clicks from the previous render', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ ...profile, expiresAt: now / 1000 + 1801 }));
  await mount();
  check();
  const old = control(approve)!;
  await advance(1000);
  expect(control(approve)).toBeUndefined();
  expect(content()).toContain('too little time');
  act(() => old.onClick());
  expect(posts()).toEqual([]);
});

it('keeps longer registrations available until the entire access window no longer fits', async () => {
  const days = 30 * 86400;
  fetchMock.mockResolvedValueOnce(Response.json({ ...profile, expiresAt: now / 1000 + days + 1800 }));
  await mount();
  await advance(days * 1000 - 1000);
  expect(control(approve)?.disabled).toBe(true);
  await advance(1000);
  expect(control(approve)).toBeUndefined();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it.each(['running', 'wrong run', 'stale lock', 'pending', 'failed', 'succeeded', 'calibration'] as const)(
  'resumes reader monitoring only for a verified live measurement (%s)',
  async (scenario) => {
    const history = {
      studyId: sealed.study_id,
      revision: sealed.revision_num,
      valueCardDigest: sealed.value_card_digest,
      studyLockDigest: scenario === 'stale lock' ? 'd'.repeat(64) : sealed.study_lock_digest,
      launches: [
        {
          kind: scenario === 'calibration' ? 'calibration' : 'measurement',
          runId: scenario === 'pending' ? null : '811',
          status: scenario === 'pending' || scenario === 'failed' || scenario === 'succeeded' ? scenario : 'running',
          ...(scenario === 'failed' && { stopped: { jobId: '123', reason: 'failed' } }),
        },
      ],
    };
    let reads = 0;
    fetchMock.mockImplementation((path) => {
      if (path.endsWith('/launch-history')) return Promise.resolve(Response.json(history));
      if (path !== url) throw new Error('Unexpected request');
      reads++;
      return Promise.resolve(
        Response.json(
          reads === 1 ? { ...profile, state: 'approved' } : { ...profile, state: 'blocked', issue: 'isolation' }
        )
      );
    });
    await mount(sealed, { resume: { runId: scenario === 'wrong run' ? '812' : '811' } });
    expect(content().includes('Waiting for reader setup')).toBe(scenario === 'running');
    await advance(15_000);
    if (scenario === 'running') {
      expect(content()).toContain('Reader access is blocked');
      expect(content()).not.toContain('Waiting for reader setup');
    }
    await advance(60_000);
    expect(reads).toBe(scenario === 'running' ? 2 : 1);
    expect(fetchMock.mock.calls.filter(([path]) => path.endsWith('/launch-history'))).toHaveLength(1);
    expect(posts()).toEqual([]);
    expect(onApproved).not.toHaveBeenCalled();
  }
);

it.each(['cancelled', 'failed', 'succeeded'] as const)(
  'stops waiting for a locally confirmed run when its history becomes %s without a reader status',
  async (outcome) => {
    let history = launchHistory('running');
    fetchMock.mockImplementation((path) =>
      Promise.resolve(Response.json(path === historyUrl ? history : { ...profile, state: 'approved' }))
    );
    await mount(sealed, { submittedRun: '811' });
    expect(content()).toContain('Waiting for reader setup');
    history = launchHistory(outcome);
    await advance(15_000);
    expect(content()).toContain(outcome === 'succeeded' ? 'Measurement finished' : 'Measurement ' + outcome);
    expect(content()).not.toMatch(/Waiting for reader setup|Launch requires|access released/);
    await advance(90_000);
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([url, historyUrl, url, historyUrl]);
    history = launchHistory('running');
    await click(refresh);
    await advance(45_000);
    expect(content()).not.toContain('Waiting for reader setup');
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([url, historyUrl, url, historyUrl, url]);
    expect(posts()).toEqual([]);
  }
);

it.each(['run', 'study', 'revision', 'lock', 'criteria'])(
  'does not let a different %s end monitoring of a confirmed dispatch',
  async (mismatch) => {
    const history = launchHistory('cancelled', mismatch === 'run' ? '812' : '811');
    if (mismatch === 'study') history.studyId = 'other';
    if (mismatch === 'revision') history.revision++;
    if (mismatch === 'lock') history.studyLockDigest = '0'.repeat(64);
    if (mismatch === 'criteria') history.valueCardDigest = '0'.repeat(64);
    fetchMock
      .mockResolvedValueOnce(Response.json({ ...profile, state: 'approved' }))
      .mockResolvedValueOnce(Response.json(history))
      .mockResolvedValueOnce(Response.json({ ...profile, state: 'checking' }));
    await mount(sealed, { submittedRun: '811' });
    expect(content()).not.toContain('Measurement cancelled');
    await advance(15_000);
    expect(content()).toContain('Checking each reader');
    expect(posts()).toEqual([]);
  }
);

it('recovers real cleanup on refresh after cancellation, then stops at release', async () => {
  let state: ReaderReview['state'] = 'approved';
  fetchMock.mockImplementation((path) =>
    Promise.resolve(Response.json(path === historyUrl ? launchHistory('cancelled') : { ...profile, state }))
  );
  await mount(sealed, { submittedRun: '811' });
  expect(content()).toContain('Measurement cancelled');
  expect(content()).not.toContain('Waiting for reader setup');
  state = 'cleaning';
  await click(refresh);
  expect(content()).toContain('Cleanup is still in progress');
  state = 'released';
  await advance(15_000);
  expect(content()).toContain('Temporary access released');
  await advance(60_000);
  expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([url, historyUrl, url, url]);
  expect(posts()).toEqual([]);
});

it('re-reads a saved approval after confirmed dispatch and watches for setup without another write', async () => {
  await mount();
  check();
  await click(approve, true);
  await advance(120_000);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  fetchMock
    .mockResolvedValueOnce(Response.json({ ...profile, state: 'approved' }))
    .mockResolvedValueOnce(Response.json(launchHistory('running')))
    .mockResolvedValueOnce(Response.json({ ...profile, state: 'running', seconds: 14 }))
    .mockResolvedValueOnce(Response.json({ ...profile, state: 'released', seconds: 14 }));
  app.rerender(view(sealed, { submittedRun: '811' }));
  await act(async () => {});
  expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([url, url, url, historyUrl]);
  expect(content()).toContain('Waiting for reader setup');
  expect(content()).not.toContain('Launch requires separate confirmation');
  expect(control(approve)).toBeUndefined();
  await advance(15_000);
  expect(content()).toContain('Access preparation took 14 seconds.');
  await advance(15_000);
  expect(content()).toContain('Temporary access released');
  await advance(120_000);
  expect(fetchMock.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual([
    'GET',
    'POST',
    'GET',
    'GET',
    'GET',
    'GET',
  ]);
  expect(onApproved).toHaveBeenCalledOnce();
});

it('stops watching a persisted approval on exit and discards a late read from the old view', async () => {
  const approved = { ...profile, state: 'approved' };
  fetchMock.mockResolvedValueOnce(Response.json(approved));
  fetchMock.mockResolvedValueOnce(Response.json(launchHistory('running')));
  await mount(sealed, { submittedRun: '811' });
  let finish!: (value: Response) => void;
  fetchMock.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  await advance(15_000);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  fetchMock.mockResolvedValueOnce(Response.json(approved));
  app.rerender(view(sealed));
  finish(Response.json({ ...profile, state: 'running', seconds: 22 }));
  await act(async () => {});
  expect(content()).toContain('Launch requires separate confirmation');
  expect(content()).not.toContain('Access preparation took');
  await advance(120_000);
  expect(fetchMock).toHaveBeenCalledTimes(4);
  expect(posts()).toEqual([]);
  expect(onApproved).not.toHaveBeenCalled();
});

it.each([0, -1, undefined, '12', 0.5])(
  'omits preparation time without a positive whole number of seconds (%s)',
  async (seconds) => {
    fetchMock.mockResolvedValueOnce(Response.json({ ...profile, state: 'running', seconds }));
    await mount();
    expect(content()).toContain('Measurement in progress');
    expect(content()).not.toMatch(/Access preparation took|seconds reported/);
  }
);

it('reports the preserved preparation duration and the deletion handoff after release', async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({
      state: 'released',
      studyId: profile.studyId,
      revision: profile.revision,
      seconds: 48,
      needed: [[], ['warehouse', 'model']],
      handoff: '811',
    })
  );
  await mount(sealed, { submittedRun: '811' });
  expect(content()).toContain('Temporary access released');
  expect(content()).toContain('Access preparation took 48 seconds.');
  expect(content()).toContain('Needed warehouse use, model execution');
  expect(content()).toContain('deletion handoff for run 811');
  expect(posts()).toEqual([]);
});

it('discards a timed-out status even if the late response says access was ready', async () => {
  let finish!: (value: Response) => void;
  fetchMock.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  await mount(sealed, { submittedRun: '811' });
  await advance(30_000);
  expect(content()).toContain('couldn’t check reader access');
  finish(Response.json({ ...profile, state: 'running', seconds: 12 }));
  await advance(30_000);
  expect(content()).not.toContain('Access preparation took');
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('polls through active states, stops at incomplete cleanup and only rechecks on request', async () => {
  for (const [i, state] of ['preparing', 'checking', 'running', 'cleaning', 'attention', 'released'].entries()) {
    fetchMock.mockResolvedValueOnce(
      Response.json({ ...profile, state, seconds: i * 15, issue: state === 'attention' ? 'cleanup' : undefined })
    );
  }
  await mount();
  for (const message of [
    'Preparing temporary',
    'Checking each reader',
    'Measurement in progress',
    'Removing temporary access',
  ]) {
    expect(content()).toContain(message);
    if (message === 'Measurement in progress') expect(content()).toContain('Access preparation took 30 seconds.');
    else expect(content()).not.toContain('Access preparation took');
    expect(control(approve)).toBeUndefined();
    await advance(15_000);
  }
  expect(content()).toContain('Cleanup is incomplete');
  expect(content()).toContain('Last checked');
  expect(content()).not.toMatch(/60 seconds|Access preparation took/);
  expect(content()).not.toContain('Temporary access released');
  await advance(600_000);
  expect(fetchMock).toHaveBeenCalledTimes(5);
  await click(refresh);
  expect(content()).toContain('Temporary access released');
  expect(content()).toContain('account admin');
  await advance(600_000);
  expect(fetchMock).toHaveBeenCalledTimes(6);
  expect(posts()).toEqual([]);
});

it.each(['running', 'approved'])(
  'limits automatic refreshes while watching a measurement in state %s',
  async (state) => {
    fetchMock.mockImplementation((path) =>
      Promise.resolve(Response.json(path === historyUrl ? launchHistory('running') : { ...profile, state }))
    );
    await mount(sealed, { submittedRun: '811' });
    for (let i = 0; i < 65; i++) await advance(15_000);
    expect(content()).toContain('Automatic updates paused');
    expect(fetchMock.mock.calls.filter(([path]) => path === url)).toHaveLength(61);
    expect(fetchMock.mock.calls.filter(([path]) => path === historyUrl)).toHaveLength(state === 'approved' ? 61 : 0);
    await click(refresh);
    expect(fetchMock.mock.calls.filter(([path]) => path === url)).toHaveLength(62);
    expect(posts()).toEqual([]);
  }
);

it('shows a blocked isolation check without polling or suggesting launch', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ ...profile, state: 'blocked', issue: 'isolation', seconds: 23 }));
  await mount();
  expect(content()).toContain('access is blocked');
  expect(content()).toContain('only its assigned data');
  expect(content()).not.toMatch(/23 seconds|Access preparation took/);
  expect(control(approve)).toBeUndefined();
  await advance(600_000);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
