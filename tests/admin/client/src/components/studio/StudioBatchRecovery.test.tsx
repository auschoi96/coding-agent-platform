import { act } from 'react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentSetup } from '@/components/studio/AgentSetup';
import { StudioActivity } from '@/components/studio/StudioActivity';
import type { StudioExperienceResponse, StudioOperation, StudioOperationRequest } from '@app/shared/studio-operations';
import type { StudySpecRevision } from '@app/shared/study-types';
import { installTestDom, mountReact } from '../../lib/test-dom';

const kit = { user: 'author@example.invalid', target: 'prod', catalog: 'kit' };
vi.mock('@/lib/kit', async (load) => ({
  ...(await load<typeof import('@/lib/kit')>()),
  useKit: () => kit,
}));
vi.mock('@databricks/appkit-ui/react', () => ({ Button: 'button' }));

const pollMs = 3500;
const start = Date.parse('2026-12-17T01:00:00Z');
const at = (ms: number) => new Date(start + ms).toISOString();
const slugs = Array.from({ length: 14 }, (_, i) => 'case-' + String(i + 1).padStart(2, '0'));
const study: StudySpecRevision = {
  study_id: 'batch-study',
  revision_num: 7,
  status: 'card_locked',
  current_step: 5,
  owner_user: kit.user,
  subject: { example_ids: [] },
  purpose_brief: null,
  assistant_session_id: null,
  value_card: null,
  value_card_digest: 'a'.repeat(64),
  card_locked_at: at(0),
  card_locked_by: kit.user,
  study_lock_digest: null,
  study_locked_at: null,
  study_locked_by: null,
  environment: { mode: 'default_ubuntu' },
  arms_plan: null,
  created_at: at(0),
  metrics: [
    {
      schema_version: 1,
      template_id: 'tests',
      name: 'passes',
      description: 'Correct total',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      unit: null,
      source: 'tests',
    },
  ],
  claims_matrix: {
    suite_name: 'envs/prod/suites/totals.yaml',
    rows: slugs.map((task_slug) => ({
      task_slug,
      claim_id: task_slug,
      origin: 'uploaded',
      work_type: 'Sum entries',
      claims_covered: [],
      prompt_goal: 'Calculate the total for ' + task_slug,
      gating_reward_rule: 'passes == 1',
      report_only_metrics: [],
    })),
  },
};

const api = '/api/cc/studies/' + study.study_id;
const operationsUrl = api + '/operations';
const refs = slugs.map((taskSlug, i) => ({
  taskSlug,
  stagingId: 'stg-' + (i + 1).toString(16).padStart(24, '0'),
  taskChecksum: (i + 1).toString(16).padStart(64, 'b'),
}));
const running = slugs.map((_, i): StudioOperation => {
  const operationId = (i + 1).toString(16).padStart(64, 'c');
  const time = at(i * pollMs);
  return {
    studyId: study.study_id,
    revision: study.revision_num,
    operationId,
    command: 'prepare',
    status: 'running',
    version: 1,
    startedAt: time,
    updatedAt: time,
    leaseExpiresAt: at(i * pollMs + 15 * 60_000),
    latestEvent: { operationId, version: 1, at: time, phase: 'accepted' },
    tasks: [],
    pendingRuns: [],
  };
});
const saved = running.map((op, i): StudioOperation => {
  const rest = slugs.slice(i + 1);
  const status = rest.length ? 'paused' : 'ready';
  const updatedAt = at((i + 1) * pollMs);
  return {
    ...op,
    status,
    version: 5,
    updatedAt,
    leaseExpiresAt: null,
    latestEvent: { operationId: op.operationId, version: 5, at: updatedAt, phase: status },
    tasks: [refs[i]],
    ...(rest.length && { remainingTaskSlugs: rest }),
  };
});
const approval = (count: number) => ({
  criteriaDigest: study.value_card_digest!,
  maxDrafts: count,
  maxRepairs: count,
  expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
  acceptUnknownCost: true as const,
  continueAfterDisconnect: true as const,
});
function batchOperation(names = slugs): StudioOperation {
  return {
    ...running[0],
    batch: { ...approval(names.length), taskSlugs: names, draftIntents: 0, repairIntents: 0 },
    remainingTaskSlugs: names,
  };
}
const reviewUrls = saved.map((op, i) => operationsUrl + '/' + op.operationId + '/tasks/' + slugs[i]);
const batchReviewUrls = slugs.map((slug) => operationsUrl + '/' + running[0].operationId + '/tasks/' + slug);

let dom: ReturnType<typeof installTestDom>;
let app: ReturnType<typeof mountReact>;
let activity: StudioExperienceResponse;
const posts: { headers: Headers; body: StudioOperationRequest }[] = [];
const reviewed: string[] = [];
const unexpected: string[] = [];
const read = vi.fn(() => Promise.resolve(Response.json(activity)));
const accept = vi.fn((operation: StudioOperation) =>
  Promise.resolve(Response.json({ operation, replayed: false }, { status: 202 }))
);

function publish(...operations: StudioOperation[]) {
  activity = {
    study,
    operations,
    pendingRuns: operations.flatMap((op) => op.pendingRuns),
    unstartedDrafts: operations[0]?.remainingTaskSlugs,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(start);
  dom = installTestDom();
  Object.assign(dom.document, { visibilityState: 'visible', hasFocus: () => true });
  posts.length = reviewed.length = unexpected.length = 0;
  read.mockReset();
  accept.mockReset();
  publish();
  vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      if (path === '/api/cc/benchmarks/suites?studySuite=totals')
        return Promise.resolve(Response.json({ suites: [], customTasks: [], installInputsDigest: 'd'.repeat(64) }));
      if (path === api + '/experience') return read();
      const i = (activity.operations[0]?.batch ? batchReviewUrls : reviewUrls).indexOf(path);
      if (i >= 0) {
        reviewed.push(path);
        return Promise.resolve(
          Response.json({
            studyId: study.study_id,
            expectedRevision: study.revision_num,
            taskSlug: slugs[i],
            files: [{ path: 'instruction.md', content: 'Sum the signed entries for ' + slugs[i] }],
          })
        );
      }
    }
    if (method === 'POST' && path === operationsUrl && typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as StudioOperationRequest;
      const op = running[posts.length];
      posts.push({ headers: new Headers(init?.headers), body });
      if (op && body.command.kind === 'prepare') {
        publish(op, ...activity.operations);
        return accept(op);
      }
    }
    unexpected.push(method + ' ' + path);
    return Promise.reject(new Error('Unexpected Studio request'));
  });
});

afterEach(() => {
  app.unmount();
  dom.cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  // A production error handler may catch an unexpected proof or other write.
  expect(unexpected).toEqual([]);
});

function view(disabled = false, canPrepare = true) {
  return (
    <MemoryRouter>
      <AgentSetup study={study} disabled={disabled} canPrepare={canPrepare} onSeal={vi.fn()} />
    </MemoryRouter>
  );
}

type Node = typeof dom.container;
function find(id: string, root = dom.container): Node | undefined {
  if (root.getAttribute('data-testid') === id) return root;
  for (const child of root.childNodes) {
    if (child.nodeType !== 1) continue;
    const hit = find(id, child as Node);
    if (hit) return hit;
  }
  return undefined;
}

async function open() {
  await act(async () => {
    app = mountReact(view(), dom.container);
    await Promise.resolve();
  });
}

async function click(label: string, twice = false) {
  const el = find('guided-draft-all')!;
  expect(el?.textContent, dom.container.textContent).toBe(label);
  const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))!;
  const button = Object.getOwnPropertyDescriptor(el, key)!.value as { disabled?: boolean; onClick: () => void };
  expect(button.disabled).toBeFalsy();
  await act(async () => {
    button.onClick();
    if (twice) button.onClick();
    await Promise.resolve();
  });
}

const optIn = 'guided-draft-background';
const retry = 'guided-draft-retry';
function checkbox(id = optIn) {
  const input = find(id)!;
  expect(input?.tagName, dom.container.textContent).toBe('INPUT');
  expect(input.closest('label')?.textContent).toBeTruthy();
  const key = Object.keys(input).find((k) => k.startsWith('__reactProps$'))!;
  const props = Object.getOwnPropertyDescriptor(input, key)!.value as {
    type: string;
    checked: boolean;
    disabled: boolean;
    onChange: (event: { target: { checked: boolean } }) => void;
  };
  expect(props.type).toBe('checkbox');
  return props;
}
function toggle(id = optIn) {
  const input = checkbox(id);
  expect(input.disabled).toBe(false);
  act(() => input.onChange({ target: { checked: !input.checked } }));
}

async function advance(ms = pollMs) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function expectPost(i: number) {
  expect(posts).toHaveLength(i + 1);
  const { headers, body } = posts[i];
  expect(headers.get('X-CAP-Request')).toBe('1');
  expect(headers.get('X-CAP-Checkpoint')).toBe('1');
  expect(headers.get('Prefer')).toBe('respond-async');
  expect(body).toEqual({
    checkpoint: 1,
    revision: study.revision_num,
    command: { kind: 'prepare', taskSlugs: slugs.slice(i) },
    ...(i > 0 && { resumeFrom: saved[i - 1].operationId }),
  });
}

function expectProgress(count: number, label = 'Preparing tests') {
  const summary = find('guided-draft-summary')?.textContent;
  expect(summary, dom.container.textContent).toContain(label);
  expect(summary).toContain(' · ' + count + ' of 14 cases saved');
  expect(find('suite-prepare')).toBeUndefined();
}

async function prepare() {
  await open();
  expectProgress(0, 'Success criteria locked');
  expect(posts).toEqual([]);
  await click('Prepare tests');
  expectPost(0);
}

async function expectIdle(count: number) {
  await act(async () => {
    dom.windowTarget.dispatchEvent(new Event('focus'));
    dom.document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(posts).toHaveLength(count);
  expect(find('suite-confirm')).toBeUndefined();
}

async function hide(hidden: boolean) {
  await act(async () => {
    Object.assign(dom.document, { hidden });
    dom.document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
  });
}

it('opts in only on a reviewed click and observes one server batch after closing and reopening the tab', async () => {
  const op = batchOperation();
  accept.mockImplementationOnce(() => {
    publish(op);
    return Promise.resolve(Response.json({ operation: op, replayed: false }, { status: 202 }));
  });
  await open();
  expect(checkbox().checked).toBe(false);
  expect(dom.container.textContent).toContain('Keep this tab open');
  expect(find(optIn)?.closest('label')?.textContent).toContain('in the background if I close this tab or terminal');
  toggle();
  expect(checkbox().checked).toBe(true);
  expect(dom.container.textContent).toContain('Revision 7 · 14 cases');
  expect(dom.container.textContent).toContain('one draft and one repair per case');
  expect(dom.container.textContent).toContain('Total cost is unknown');
  expect(dom.container.textContent).toContain('30 minutes');
  expect(dom.container.textContent).toContain('sign in and approve the remaining work again');
  expect(posts).toEqual([]);
  await click('Prepare in background', true);
  expect(posts).toHaveLength(1);
  expect(posts[0].body).toEqual({
    revision: study.revision_num,
    checkpoint: 1,
    command: { kind: 'prepare', taskSlugs: slugs, batch: approval(14) },
  });
  expect(posts[0].headers.get('Prefer')).toBe('respond-async');
  expect(posts[0].headers.get('X-CAP-Checkpoint')).toBe('1');
  expect(posts[0].headers.get('X-CAP-Request')).toBe('1');
  expect(dom.container.textContent).toContain('You can close this tab or terminal');
  expect(dom.container.textContent).toContain('Approval expires');
  expect(find(optIn)).toBeUndefined();
  await hide(true);
  const reads = read.mock.calls.length;
  await advance(60_000);
  expect(read).toHaveBeenCalledTimes(reads);
  app.unmount();
  publish({
    ...op,
    version: 16,
    tasks: refs.slice(0, 5),
    remainingTaskSlugs: slugs.slice(5),
    latestEvent: { ...op.latestEvent, version: 16, phase: 'ready', ...refs[4] },
  });
  await hide(false);
  await open();
  expectProgress(5);
  expect(dom.container.textContent).toContain('Saved case-05');
  expect(dom.container.textContent).not.toContain('Keep this tab open');
  expect(dom.container.textContent).toContain('Reopen this study to check progress');
  await expectIdle(1);
  publish({
    ...op,
    status: 'ready',
    leaseExpiresAt: null,
    version: 44,
    tasks: refs,
    remainingTaskSlugs: [],
    batch: { ...op.batch!, draftIntents: 14 },
    latestEvent: { ...op.latestEvent, version: 44, phase: 'ready' },
  });
  await advance();
  expect(reviewed).toEqual(batchReviewUrls);
  expect(find('suite-prepare')?.textContent).toBe('Verify tests');
  expect(find(optIn)).toBeUndefined();
  await expectIdle(1);
});

it.each([false, true])(
  'reviews a fresh, scoped resume with separate possible-charge consent (%s)',
  async (includeRetry) => {
    const prior: StudioOperation = {
      ...batchOperation(slugs.slice(0, 12)),
      version: 17,
      status: 'reconcile',
      leaseExpiresAt: null,
      tasks: refs.slice(0, 5),
      remainingTaskSlugs: slugs.slice(5, 12),
      failures: [{ taskSlug: slugs[5], category: 'draft_interrupted' }],
    };
    publish(prior);
    activity.unstartedDrafts = slugs.slice(6, 12);
    await open();
    await expectIdle(0);
    expect(checkbox().checked).toBe(false);
    expect(find(retry)).toBeUndefined();
    toggle();
    expect(checkbox(retry).checked).toBe(false);
    expect(find(retry)?.closest('label')?.textContent).toContain('case-06');
    if (includeRetry) toggle(retry);
    const taskSlugs = slugs.slice(includeRetry ? 5 : 6, 12);
    expect(dom.container.textContent).toContain(taskSlugs.length + ' cases');
    for (const name of slugs) {
      const selected = name + ' · Calculate the total for ' + name + ' · Selected';
      expect(dom.container.textContent.includes(selected), name).toBe(taskSlugs.includes(name));
    }
    expect(posts).toEqual([]);
    accept.mockResolvedValueOnce(Response.json({}, { status: 409 }));
    await click('Resume in background', true);
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toEqual({
      checkpoint: 1,
      revision: study.revision_num,
      resumeFrom: prior.operationId,
      command: {
        kind: 'prepare',
        taskSlugs,
        batch: {
          ...approval(taskSlugs.length),
          resumeVersion: 17,
          ...(includeRetry && { retryTaskSlugs: [slugs[5]] }),
        },
      },
    });
    expect(dom.container.textContent).toContain('I couldn’t confirm background preparation');
    await expectIdle(1);
    app.unmount();
    publish(prior);
    await open();
    expect(checkbox().checked).toBe(false);
    expect(find(retry)).toBeUndefined();
    expect(find('guided-draft-all')?.textContent).toBe('Resume preparation');
    await expectIdle(1);
  }
);

it('requires a fresh retry decision when only a possibly charged case remains', async () => {
  const last = slugs[13];
  const prior: StudioOperation = {
    ...batchOperation(),
    status: 'reconcile',
    version: 41,
    leaseExpiresAt: null,
    tasks: refs.slice(0, 13),
    remainingTaskSlugs: [last],
    failures: [{ taskSlug: last, category: 'draft_interrupted' }],
  };
  publish(prior);
  activity.unstartedDrafts = [];
  await open();
  toggle();
  expect(find('guided-draft-all')!.getAttribute('disabled')).not.toBeNull();
  expect(dom.container.textContent).toContain('Only interrupted drafts remain');
  await expectIdle(0);
  toggle(retry);
  expect(dom.container.textContent).toContain('Revision 7 · 1 case');
  await click('Resume in background');
  expect(posts).toHaveLength(1);
  expect(posts[0].body.command).toEqual({
    kind: 'prepare',
    taskSlugs: [last],
    batch: { ...approval(1), resumeVersion: prior.version, retryTaskSlugs: [last] },
  });
});

it.each(['uncheck', 'pagehide'])('keeps the browser checkpoint protocol after %s', async (reason) => {
  await open();
  toggle();
  if (reason === 'uncheck') toggle();
  else
    act(() => {
      dom.windowTarget.dispatchEvent(new Event('pagehide'));
    });
  expect(checkbox().checked).toBe(false);
  expect(posts).toEqual([]);
  await click('Prepare tests');
  expectPost(0);
});

it.each(['request', 'receipt', 'poll'])(
  'never turns a background %s into an automatic browser continuation',
  async (source) => {
    const op = batchOperation();
    if (source === 'receipt') accept.mockResolvedValueOnce(Response.json({ operation: op, replayed: false }));
    await open();
    if (source === 'request') toggle();
    await click(source === 'request' ? 'Prepare in background' : 'Prepare tests');
    publish(source === 'poll' ? { ...saved[0], batch: op.batch } : saved[0]);
    await advance();
    expectProgress(1, 'Preparation paused');
    expect(checkbox().checked).toBe(false);
    await expectIdle(1);
  }
);

it('reviews a correction, resumes only the original five and waits for another click on the sixth case', async () => {
  const six = { ...study, claims_matrix: { ...study.claims_matrix!, rows: study.claims_matrix!.rows.slice(0, 6) } };
  const original = refs.slice(0, 6);
  const copy = { ...refs[6], taskSlug: slugs[1] };
  const receipt = (item: typeof copy, run: number) => ({
    ...item,
    run,
    proofId: 'proof-' + 'b'.repeat(20) + '-' + String(run).padStart(32, '0'),
  });
  const prepared: StudioOperation = { ...saved[0], status: 'ready', tasks: original };
  const failed = receipt(original[1], 2);
  const stopped: StudioOperation = {
    ...saved[1],
    command: 'prove',
    status: 'failed',
    tasks: [receipt(original[0], 1), failed],
  };
  const corrected: StudioOperation = { ...saved[2], status: 'ready', tasks: [copy], corrects: failed };
  const pending = original.slice(2, 5);
  const log: StudioExperienceResponse = {
    study: six,
    operations: [corrected, stopped, prepared],
    pendingRuns: [],
    resumableProofs: pending,
  };
  const expected = [[copy], pending, [original[5]]];
  let stale: StudioExperienceResponse | undefined;
  const listing = {
    suites: [],
    customTasks: [],
    activeEvalSuite: 'suites/other.yaml',
    installInputsDigest: 'a'.repeat(64),
  };
  vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
    const reply = (body: unknown) => Promise.resolve(Response.json(body));
    if (init?.method === 'POST') {
      if (path === operationsUrl && typeof init.body === 'string') {
        const body = JSON.parse(init.body) as StudioOperationRequest;
        const i = posts.length;
        posts.push({ headers: new Headers(init.headers), body });
        const operation: StudioOperation = {
          ...saved[3 + i],
          command: 'prove',
          status: i === 2 ? 'running' : 'submitted',
          tasks: i === 2 ? [] : expected[i].map((task, j) => receipt(task, 3 + i + j)),
        };
        if (i === 1) stale = structuredClone(log);
        log.operations.unshift(operation);
        if (i === 1) delete log.resumableProofs;
        return Promise.resolve(
          Response.json(
            {
              operation: { ...operation, status: 'running', version: 1, tasks: [] },
              replayed: false,
            },
            { status: 202 }
          )
        );
      }
    } else {
      if (path === '/api/cc/context') return reply(kit);
      if (path === api) return reply({ study: six, canEdit: true });
      if (path === api + '/experience') {
        const snapshot = stale ?? log;
        stale = undefined;
        return reply(snapshot);
      }
      if (path === '/api/cc/benchmarks/suites?studySuite=totals') return reply(listing);
      if (path === '/api/cc/benchmarks/suites?studioInventory=totals')
        return reply({ ...listing, studioInventory: 'totals' });
      if (path.startsWith(operationsUrl + '/') && path.includes('/tasks/'))
        return reply({
          studyId: six.study_id,
          expectedRevision: six.revision_num,
          taskSlug: path.split('/').pop(),
          files: [{ path: 'instruction.md', content: 'Sum synthetic entries.' }],
        });
      if (path.startsWith('/api/cc/benchmarks/runs/')) {
        const [url, query] = path.split('?');
        const params = new URLSearchParams(query);
        return reply({
          run: Number(url.split('/').pop()),
          job: 'generate',
          state: 'TERMINATED',
          result: 'SUCCESS',
          studioVerified: true,
          generateSummary: {
            genId: params.get('proofId'),
            taskSlug: params.get('taskSlug'),
            status: 'passed',
            proofPassed: true,
          },
        });
      }
    }
    unexpected.push(path);
    return Promise.reject(new Error('Unexpected operation'));
  });
  await act(async () => {
    app = mountReact(
      <MemoryRouter>
        <AgentSetup study={six} disabled={false} onSeal={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await Promise.resolve();
  });
  async function verify(i: number, resumeFrom?: string) {
    const el = find('suite-prepare')!;
    const key = Object.keys(el).find((k) => k.startsWith('__reactProps$'))!;
    const button = Object.getOwnPropertyDescriptor(el, key)!.value as { disabled?: boolean; onClick: () => void };
    expect(button.disabled, dom.container.textContent).toBeFalsy();
    await act(async () => {
      button.onClick();
      button.onClick();
      await vi.waitFor(() => expect(posts).toHaveLength(i + 1), { interval: 5 });
    });
    expect(posts[i].body).toEqual({
      revision: six.revision_num,
      command: { kind: 'prove', tasks: expected[i] },
      ...(resumeFrom && { resumeFrom }),
    });
  }
  expect(find('proof-selection')?.textContent).toContain('only case-02.');
  await expectIdle(0);
  await verify(0, stopped.operationId);
  expect(find('proof-selection')?.textContent).toContain('only case-03, case-04, case-05.');
  expect(find('proof-selection')?.textContent).toContain('case-06 separately');
  await expectIdle(1);
  await verify(1, saved[3].operationId);
  expect(find('suite-prepare')).toBeUndefined();
  expect(find('guided-draft-summary')?.textContent).toContain('Requesting verification');
  await advance();
  await expectIdle(2);
  expect(find('proof-selection')).toBeUndefined();
  expect(dom.container.textContent).toContain('5 of 6 tests verified');
  expect(find('suite-prepare')?.textContent).toBe('Verify remaining tests');
  await verify(2);
});

it('checks a cancelled proof without another POST and accepts a recovered receipt on the same version', async () => {
  const one = { ...study, claims_matrix: { ...study.claims_matrix!, rows: study.claims_matrix!.rows.slice(0, 1) } };
  const stopped: StudioOperation = {
    ...running[1],
    command: 'prove',
    status: 'cancelled',
    version: 3,
    leaseExpiresAt: null,
    latestEvent: { ...running[1].latestEvent, version: 3, phase: 'cancelled', category: 'uncertain', ...refs[0] },
  };
  publish(stopped, { ...saved[0], status: 'ready', remainingTaskSlugs: undefined });
  activity.study = one;
  const proof = { ...refs[0], run: 15, proofId: 'proof-' + 'f'.repeat(20) + '-' + '8'.repeat(32) };
  const originalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
    if (!init?.method && path.startsWith('/api/cc/benchmarks/runs/15?')) {
      return Promise.resolve(
        Response.json({
          job: 'generate',
          run: proof.run,
          state: 'TERMINATED',
          result: 'SUCCESS',
          studioVerified: true,
          generateSummary: { taskSlug: proof.taskSlug, genId: proof.proofId, status: 'passed', proofPassed: true },
        })
      );
    }
    return originalFetch(path, init);
  });
  await act(async () => {
    app = mountReact(
      <MemoryRouter>
        <AgentSetup study={one} disabled={false} onSeal={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await Promise.resolve();
  });
  expect(find('proof-selection')?.textContent).toContain('Waiting for a verification receipt for case-01');
  expect(find('suite-prepare')!.getAttribute('disabled')).not.toBeNull();
  await expectIdle(0);
  const button = find('check-proof-receipts')!;
  const key = Object.keys(button).find((k) => k.startsWith('__reactProps$'))!;
  const check = Object.getOwnPropertyDescriptor(button, key)!.value as { onClick: () => void };
  activity.operations[0] = { ...stopped, tasks: [proof], pendingRuns: [proof.run] };
  await act(async () => {
    check.onClick();
    await Promise.resolve();
  });
  expect(find('check-proof-receipts')).toBeUndefined();
  expect(dom.container.textContent).toContain('1 of 1 tests verified');
  await expectIdle(0);
});

it('keeps only the approved batch moving at a lower cadence while hidden', async () => {
  await prepare();
  const reads = read.mock.calls.length;
  await hide(true);
  publish(saved[0]);
  await advance(14_999);
  expect(read).toHaveBeenCalledTimes(reads);
  expectPost(0);
  await advance(1);
  expectPost(1);
  await hide(false);
  await expectIdle(2);
});

it('suspends observation of a recovered batch without a current authorization while hidden', async () => {
  publish(running[0]);
  await open();
  const reads = read.mock.calls.length;
  await hide(true);
  publish(saved[0]);
  await advance(60_000);
  expect(read).toHaveBeenCalledTimes(reads);
  await hide(false);
  expectProgress(1, 'Preparation paused');
  await expectIdle(0);
});

it('a slower background check never extends an unchanged draft indefinitely', async () => {
  await prepare();
  await hide(true);
  for (let i = 0; i < 64; i++) await advance(15_000);
  const reads = read.mock.calls.length;
  publish(saved[0]);
  await hide(false);
  await advance(60_000);
  expect(dom.container.textContent).toContain('Automatic checks paused');
  expect(read).toHaveBeenCalledTimes(reads);
  expectPost(0);
});

it.each(['503', 'missing receipt'])('bounds repeated %s reads without rearming the batch', async (problem) => {
  await prepare();
  if (problem === '503') read.mockImplementation(() => Promise.resolve(new Response(null, { status: 503 })));
  else publish();
  for (let i = 0; i < 20; i++) await advance();
  expect(dom.container.textContent).toContain('Automatic checks paused');
  const reads = read.mock.calls.length;
  await hide(true);
  await hide(false);
  await advance();
  expect(read).toHaveBeenCalledTimes(reads);
  expect(find('guided-draft-all')).toBeUndefined();
  expectPost(0);
});

it('pauses the retained Activity sidebar outside Studio and resumes with one read', async () => {
  const router = createMemoryRouter([{ path: '/evals', element: <StudioActivity study={study} /> }], {
    initialEntries: ['/evals'],
  });
  publish(running[0]);
  await act(async () => {
    app = mountReact(<RouterProvider router={router} />, dom.container);
    await Promise.resolve();
  });
  expect(read).toHaveBeenCalledTimes(1);
  await act(async () => {
    await router.navigate('/evals?view=benchmarks');
  });
  await advance(60_000);
  await hide(true);
  await act(async () => {
    await router.navigate('/evals?view=studio');
  });
  await advance(60_000);
  expect(read).toHaveBeenCalledTimes(1);
  publish(saved[0]);
  await hide(false);
  await advance(60_000);
  await hide(true);
  await hide(false);
  expect(read).toHaveBeenCalledTimes(2);
  expect(posts).toEqual([]);
});

it('saves 14 cases from one click, renewing only the untouched selection and leaving verification to the user', async () => {
  await prepare();
  for (let i = 0; i < slugs.length; i++) {
    expectPost(i);
    expectProgress(i);
    expect(find('guided-draft-all')).toBeUndefined();
    expect(reviewed).toEqual([]);
    const reads = read.mock.calls.length;
    publish(...saved.slice(0, i + 1).reverse());
    await advance(pollMs - 1);
    expect(read).toHaveBeenCalledTimes(reads);
    expect(posts).toHaveLength(i + 1);
    await advance(1);
    expect(read.mock.calls.length).toBeGreaterThan(reads);
  }
  expect(reviewed).toEqual(reviewUrls);
  const review = find('prepare-task-suite')?.textContent;
  for (const slug of slugs) expect(review).toContain(slug + ' · Sum entries · Ready for review');
  expect(find('suite-prepare')?.textContent).toBe('Verify tests');
  await expectIdle(14);

  app.unmount();
  await open();
  expect(find('suite-prepare')?.textContent).toBe('Verify tests');
  await expectIdle(14);
});

it('observes running and paused work after remount and renews only on explicit Resume', async () => {
  await prepare();
  app.unmount();
  await open();
  expectProgress(0);
  publish(saved[0]);
  await advance();
  expectProgress(1, 'Preparation paused');
  await expectIdle(1);

  app.unmount();
  await open();
  expectProgress(1, 'Preparation paused');
  await expectIdle(1);
  await click('Resume preparation', true);
  expectPost(1);
  publish(saved[1], saved[0]);
  await advance();
  expectPost(2);
  expectProgress(2);
});

it.each(['503', 'stalled', 'truncated', 'malformed'])(
  'requires a click after a %s read before handoff, even with a late acceptance',
  async (kind) => {
    const handedOff = { ...running[0], selection: { names: slugs, reuse: [] } };
    const page = (starting: boolean) => (
      <MemoryRouter>
        <AgentSetup
          study={study}
          disabled={false}
          canPrepare
          onSeal={vi.fn()}
          starting={starting}
          initialPreparation={starting ? undefined : handedOff}
        />
      </MemoryRouter>
    );
    if (kind === '503') read.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    else if (kind === 'truncated') read.mockResolvedValueOnce(new Response('{"operations":['));
    else if (kind === 'malformed') read.mockResolvedValueOnce(Response.json({ study, operations: {} }));
    else read.mockImplementationOnce(() => new Promise<Response>(() => {}));
    await act(async () => {
      app = mountReact(page(true), dom.container);
      await Promise.resolve();
    });
    if (kind === 'stalled') await advance(120_000);
    expect(dom.container.textContent).toContain(
      kind === 'malformed' ? 'This study changed' : 'I couldn’t check saved activity'
    );
    publish(saved[0]);
    app.rerender(page(false));
    await advance();
    expectProgress(1, 'Preparation paused');
    await expectIdle(0);
    expect(find('guided-draft-all')?.textContent).toBe('Resume preparation');
    await click('Resume preparation');
    expect(posts).toHaveLength(1);
    expect(posts[0].body.resumeFrom).toBe(saved[0].operationId);
  }
);

it('does not repeat a continuation when polls return the preceding checkpoint', async () => {
  await prepare();
  publish(saved[0]);
  await advance();
  expectPost(1);
  publish(saved[0]);
  for (let i = 0; i < 2; i++) {
    await advance();
    expectPost(1);
    expectProgress(1);
    expect(find('guided-draft-all')).toBeUndefined();
  }
  publish(saved[1], saved[0]);
  await advance();
  expectPost(2);
});

it('does not continue from a paused receipt replayed by the first click', async () => {
  accept.mockImplementationOnce(() => {
    publish(saved[0]);
    return Promise.resolve(Response.json({ operation: saved[0], replayed: true }));
  });
  await prepare();
  expectProgress(1, 'Preparation paused');
  await expectIdle(1);
});

it.each(['lost response', 'replayed', 'missing replay flag', 'conflict'])(
  'requires another click after an unconfirmed continuation (%s), even if its saved case appears later',
  async (outcome) => {
    await prepare();
    if (outcome === 'lost response') accept.mockRejectedValueOnce(new TypeError('Disconnected'));
    else if (outcome === 'conflict') accept.mockResolvedValueOnce(Response.json({}, { status: 409 }));
    else
      accept.mockResolvedValueOnce(
        Response.json({ operation: running[1], replayed: outcome === 'replayed' ? true : undefined })
      );
    publish(saved[0]);
    await advance();
    expectPost(1);
    publish(saved[1], saved[0]);
    await advance();
    expectProgress(2, 'Preparation paused');
    expect(find('guided-draft-all')?.textContent).toBe('Resume preparation');
    await expectIdle(2);
  }
);

it.each(['disabled', 'read-only'])('stops at the next saved case when the page becomes %s', async (mode) => {
  await prepare();
  app.rerender(view(mode === 'disabled', mode !== 'read-only'));
  publish(saved[0]);
  await advance();
  expectProgress(1, 'Preparation paused');
  await expectIdle(1);
});

it('keeps polling a renewed lease in a focused tab without retrying a model call when it expires', async () => {
  await prepare();
  const op = running[0];
  const renewed: StudioOperation = {
    ...op,
    version: 2,
    updatedAt: at(pollMs),
    leaseExpiresAt: at(pollMs + 15 * 60_000),
    latestEvent: { ...op.latestEvent, version: 2, at: at(pollMs), phase: 'preparing', taskSlug: slugs[0] },
  };
  publish(renewed);
  await advance();
  const reads = read.mock.calls.length;
  vi.setSystemTime(Date.parse(op.leaseExpiresAt!) - pollMs);
  await advance();
  expect(read).toHaveBeenCalledTimes(reads + 1);
  expectProgress(0);
  expectPost(0);

  publish({
    ...renewed,
    status: 'reconcile',
    leaseExpiresAt: null,
    failures: [{ taskSlug: slugs[0], category: 'draft_interrupted' }],
  });
  activity.unstartedDrafts = slugs.slice(1);
  await advance();
  expectProgress(0, 'Preparation paused');
  expect(dom.container.textContent).toContain('Drafting stopped before any files were saved');
  expect(find('guided-draft-all')?.textContent).toBe('Resume preparation');
  await expectIdle(1);
});

it.each<[string, Partial<StudioOperation>]>([
  ['a different operation', { operationId: running[1].operationId }],
  ['a stale revision', { revision: study.revision_num - 1 }],
  ['an omitted task list', { tasks: undefined }],
  ['no saved case', { tasks: [] }],
  ['a missing staging ID', { tasks: [{ ...refs[0], stagingId: '' }] }],
  ['an invalid checksum', { tasks: [{ ...refs[0], taskChecksum: 'invalid' }] }],
  ['duplicate receipts', { tasks: [refs[0], refs[0]] }],
  ['a different case', { tasks: [refs[1]], remainingTaskSlugs: [slugs[0], ...slugs.slice(2)] }],
  ['two saved cases', { tasks: refs.slice(0, 2), remainingTaskSlugs: slugs.slice(2) }],
  ['no remaining selection', { remainingTaskSlugs: undefined }],
  ['an omitted case', { remainingTaskSlugs: slugs.slice(2) }],
  ['an unapproved case', { remainingTaskSlugs: [...slugs.slice(1), 'other'] }],
  ['a repeated case', { remainingTaskSlugs: [slugs[2], ...slugs.slice(2)] }],
  ['the saved case in the remainder', { remainingTaskSlugs: slugs }],
  ['a retryable error', { failures: [{ taskSlug: slugs[1], category: 'generation' }] }],
])('does not continue a checkpoint with %s', async (_, patch) => {
  await prepare();
  publish({ ...saved[0], ...patch });
  // The study-wide list alone cannot replace the operation's exact selection or receipt.
  activity.unstartedDrafts = slugs.slice(1);
  const reads = read.mock.calls.length;
  await advance();
  expect(read.mock.calls.length).toBeGreaterThan(reads);
  await expectIdle(1);
});

it.each(['proof', 'unconfirmed upload', 'already saved'])(
  'does not continue when earlier activity conflicts with the selection (%s)',
  async (kind) => {
    await prepare();
    const status = kind === 'proof' ? 'submitted' : kind === 'unconfirmed upload' ? 'reconcile' : 'ready';
    const prior: StudioOperation = {
      ...saved[1],
      remainingTaskSlugs: undefined,
      status,
      latestEvent: { ...saved[1].latestEvent, phase: status },
    };
    if (kind === 'proof') {
      prior.command = 'prove';
      prior.tasks = [{ ...refs[0], proofId: 'proof-' + 'a'.repeat(20) + '-' + 'd'.repeat(32), run: 17 }];
      prior.pendingRuns = [17];
    } else if (kind === 'unconfirmed upload') {
      prior.tasks = [];
      prior.failures = [{ taskSlug: slugs[1], category: 'uncertain' }];
    }
    publish(saved[0], prior);
    await advance();
    expectProgress(kind === 'already saved' ? 2 : 1, 'Preparation paused');
    await expectIdle(1);
  }
);

it('does not turn a failed activity read into another model request', async () => {
  await prepare();
  read.mockRejectedValue(new TypeError('Offline'));
  await advance();
  expect(dom.container.textContent).toContain('I couldn’t check saved activity');
  expectPost(0);
  await expectIdle(1);
  app.unmount();
  read.mockReset();
  publish(saved[0]);
  await open();
  expectProgress(1, 'Preparation paused');
  await expectIdle(1);
});

it('stops automatic continuation after even one failed poll followed by a successful read', async () => {
  await prepare();
  read.mockRejectedValueOnce(new TypeError('Disconnected'));
  await advance();
  expect(dom.container.textContent).toContain('I couldn’t check saved activity');
  publish(saved[0]);
  await advance();
  expectProgress(1, 'Preparation paused');
  await expectIdle(1);
  await click('Resume preparation');
  expectPost(1);
});
