import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PrepareTaskSuite } from '@/components/studio/PrepareTaskSuite';
import type { StudySpecRevision } from '@app/shared/study-types';
import { installTestDom, mountReact } from '../../lib/test-dom';

const kit = { user: 'one@example.invalid', target: 'prod', catalog: 'kit' };
vi.mock('@/lib/kit', () => ({ useKit: () => ({ ...kit }), AUTH_FAILURE_EVENT: 'auth-failure' }));
vi.mock('@databricks/appkit-ui/react', () => ({
  Button: ({ asChild, ...props }: React.ComponentProps<'button'> & { asChild?: boolean }) =>
    asChild ? props.children : <button {...props} />,
  Alert: 'div',
  AlertTitle: 'div',
  AlertDescription: 'div',
  Badge: 'span',
}));
vi.mock('@/components/studio/StudioTaskAdoption', () => ({
  StudioTaskAdoption: ({ changeId, onApplied }: { changeId: string; onApplied: () => void }) => (
    <button data-testid="adopt" onClick={onApplied}>
      {changeId}
    </button>
  ),
}));

const suitePath = 'envs/prod/suites/forecast.yaml';
const repo = 'study-198a8a6f47103e1bbc4b07f5accc2849';
const slugs = ['north', 'south'];
const study: StudySpecRevision = {
  study_id: 'forecast-study',
  revision_num: 7,
  status: 'card_locked',
  current_step: 5,
  owner_user: kit.user,
  subject: { example_ids: [] },
  purpose_brief: null,
  assistant_session_id: null,
  value_card: null,
  value_card_digest: 'a'.repeat(64),
  card_locked_at: null,
  card_locked_by: null,
  study_lock_digest: null,
  study_locked_at: null,
  study_locked_by: null,
  environment: { mode: 'default_ubuntu' },
  arms_plan: null,
  created_at: '2026-01-01',
  metrics: [
    {
      schema_version: 1,
      template_id: 'tests',
      name: 'gap',
      description: 'Gap',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      unit: null,
      source: 'tests',
    },
  ],
  claims_matrix: {
    suite_name: suitePath,
    rows: slugs.map((task_slug) => ({
      task_slug,
      claim_id: task_slug,
      origin: 'uploaded',
      work_type: 'Check ' + task_slug,
      claims_covered: [],
      prompt_goal: task_slug,
      gating_reward_rule: 'Pass',
      report_only_metrics: [],
    })),
  },
};
const drafts = slugs.map((taskSlug) => ({
  studyId: study.study_id,
  expectedRevision: study.revision_num,
  taskSlug,
  files: [
    { path: 'environment/base/data.csv', content: taskSlug + ' café' },
    { path: 'solution/solve.sh', content: 'reference' },
    { path: 'solution/weak.sh', content: 'weak' },
    { path: 'tests/hidden/checks/test_task.py', content: 'independent' },
  ],
}));
const api = '/api/cc/benchmarks/';
const stage = api + 'stage-task';
const prove = api + 'prove-uploaded';
const preview = '/api/cc/draft/quick-preview';
const confirm = '/api/cc/draft/quick-confirm';
const digest = 'b'.repeat(64);
const proofs = slugs.map((taskSlug, i) => ({
  taskSlug,
  stagingId: 'stg-' + String(i + 1).repeat(24),
  run: i + 1,
  proofId: 'proof-' + taskSlug,
  proofPassed: true,
  state: 'TERMINATED',
  result: 'SUCCESS',
}));
const applied = vi.fn();
const working = vi.fn();
let dom: ReturnType<typeof installTestDom>;
let app: ReturnType<typeof mountReact>;
let changeId: string;
let respond: (path: string, value: Record<string, unknown>) => unknown;
const posts: Array<{ path: string; body: Record<string, unknown>; headers: Headers }> = [];
const calls: string[] = [];
const writes = () => posts.map((p) => p.path);

function view(items = drafts, saved = study, disabled = false) {
  return (
    <MemoryRouter>
      <PrepareTaskSuite
        study={saved}
        drafts={items}
        onApplied={applied}
        onWorkingChange={working}
        disabled={disabled}
      />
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
function button(id: string) {
  const el = find(id)!;
  expect(el, dom.container.textContent).toBeDefined();
  const k = Object.keys(el).find((k) => k.startsWith('__reactProps$'))!;
  return Object.getOwnPropertyDescriptor(el, k)!.value as { disabled?: boolean; onClick: () => void };
}
async function click(id = 'suite-prepare', twice = false) {
  const control = button(id);
  expect(control.disabled).toBeFalsy();
  await act(async () => {
    control.onClick();
    if (twice) control.onClick();
    await vi.waitFor(() => expect(working.mock.calls.at(-1)?.[0]).not.toBe(true), { interval: 5 });
  });
}

beforeEach(async () => {
  kit.user = 'one@example.invalid';
  dom = installTestDom();
  posts.length = calls.length = 0;
  working.mockClear();
  applied.mockClear();
  respond = (_path, value) => value;
  const uploads = await Promise.all(
    drafts.map(async (d, i) => ({
      stagingId: proofs[i].stagingId,
      suggestedRepo: repo,
      taskName: repo + '/' + d.taskSlug,
      suggestedSlug: d.taskSlug,
      taskChecksum: digest,
      files: await Promise.all(
        d.files.map(async (f) => ({
          relPath: f.path,
          sha256: Array.from(
            new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(f.content))),
            (v) => v.toString(16).padStart(2, '0')
          ).join(''),
        }))
      ),
    }))
  );
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    calls.push(path);
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
      files: Array<{ contentBase64: string }>;
      tasks: Array<{ taskSlug: string }>;
      changeId: string;
      stagingId: string;
    };
    if (init?.method === 'POST') posts.push({ path, body, headers: new Headers(init.headers) });
    function reply(value: Record<string, unknown>): Response | Promise<Response> {
      const result = respond(path, value);
      return result instanceof Response || result instanceof Promise
        ? (result as Response | Promise<Response>)
        : Response.json(result);
    }
    if (path === '/api/cc/context') return reply({ ...kit });
    if (path === '/api/cc/studies/' + study.study_id) return reply({ study, canEdit: true });
    if (path === api + 'suites')
      return reply({
        suites: [],
        activeEvalSuite: 'suites/calibrated.yaml',
        customTasks: [],
        installInputsDigest: digest,
      });
    if (path === stage) {
      const index = drafts.findIndex(
        (d) =>
          btoa(String.fromCharCode(...new TextEncoder().encode(d.files[0].content))) === body.files[0].contentBase64
      );
      return reply({ staged: uploads[index] });
    }
    if (path === prove) return reply({ ...proofs.find((p) => p.stagingId === body.stagingId) });
    if (path.startsWith(api + 'runs/')) {
      const p = proofs[Number(path.split('/').pop()) - 1];
      return reply({
        run: p.run,
        job: 'generate',
        state: p.state,
        result: p.result,
        generateSummary: { genId: p.proofId, taskSlug: p.taskSlug, status: 'passed', proofPassed: true },
      });
    }
    if (path === api + 'proof-runs')
      return reply({ runs: [...proofs, { ...proofs[0], stagingId: 'other', proofId: 'earlier', run: 100 }] });
    if (path.startsWith(api + 'staged-task/'))
      return reply({ ...uploads.find((u) => path.endsWith('/' + u.stagingId + '/files')) });
    if (path === preview) {
      changeId = body.changeId;
      return reply({
        action: 'draft_benchmark_task',
        changeId,
        proposalToken: 'reviewed',
        touchesAccess: false,
        installedDigest: digest,
        summary: 'Add the tasks',
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        params: { mode: 'import_task', suiteName: 'forecast', batchTaskCount: body.tasks.length },
        diffLines: body.tasks.flatMap(({ taskSlug }: { taskSlug: string }) => [
          {
            op: 'add',
            file: 'evals/harbor/tasks/' + repo + '/' + taskSlug,
            oldValue: null,
            newValue: repo + '/' + taskSlug,
            accessImpact: false,
          },
          {
            op: 'add_unique',
            file: 'evals/harbor/' + suitePath,
            path: 'tasks',
            oldValue: null,
            newValue: 'tasks/' + repo + '/' + taskSlug,
            accessImpact: false,
          },
        ]),
      });
    }
    if (path === confirm) return reply({ changeId, runId: 72, url: null });
    if (path === '/api/cc/draft/runs/72')
      return reply({
        run: 72,
        state: 'TERMINATED',
        result: 'SUCCESS',
        changeId,
        changeUrl: '/change-sets/' + changeId,
        steps: [],
        refusedReason: null,
      });
    throw new Error('Unexpected request ' + path);
  });
  app = mountReact(view(), dom.container);
});
afterEach(() => {
  app.unmount();
  dom.cleanup();
  vi.unstubAllGlobals();
});

it('reviews all files before one explicit click, verifies each run and previews one targeted batch before a separate confirmation', async () => {
  expect(calls).toEqual([]);
  for (const label of [
    'Fixture',
    'north café',
    'south café',
    'Reference solution',
    'Independent checks',
    'no model calls',
    'Stage and prove all 2 tasks',
  ])
    expect(dom.container.textContent).toContain(label);
  await click('suite-prepare', true);
  expect(writes(), dom.container.textContent).toEqual([stage, prove, stage, prove, preview]);
  expect(working.mock.calls).toEqual([[true], [false]]);
  expect(posts[0].headers.get('X-CAP-Request')).toBe('1');
  expect(posts[1].headers.get('X-CC-Action')).toBe('prove-uploaded');
  expect(posts[1].body).toEqual({ stagingId: proofs[0].stagingId, taskSlug: 'north' });
  expect(posts[4].headers.get('X-CC-Action')).toBe('draft-quick-preview');
  expect(posts[4].body.tasks).toEqual(
    proofs.map(({ proofId, taskSlug, stagingId }) => ({
      proofId,
      taskSlug,
      stagingId,
      taskRepo: repo,
      overwriteTask: false,
      suiteName: 'forecast',
      workType: 'Check ' + taskSlug,
    }))
  );
  expect(find('adopt')).toBeUndefined();
  app.rerender(view([...drafts]));
  await click('suite-confirm', true);
  expect(writes()).toEqual([stage, prove, stage, prove, preview, confirm]);
  expect(posts.at(-1)?.body).toEqual({ proposalToken: 'reviewed' });
  expect(posts.at(-1)?.headers.get('X-CC-Action')).toBe('draft-quick-confirm');
  expect(calls.includes('/api/cc/draft/runs/72')).toBe(true);
  expect(find('adopt')?.textContent).toBe(changeId);
  expect(applied).not.toHaveBeenCalled();
  await click('adopt');
  expect(applied).toHaveBeenCalledOnce();
});

it('ignores another suite’s legacy path with the same slug and uses the scoped destination', async () => {
  respond = (path, v) =>
    path === api + 'suites'
      ? {
          ...v,
          customTasks: [
            {
              taskRepo: 'study',
              taskSlug: 'north',
              taskRelPath: 'tasks/study/north',
              taskName: 'study/north',
              suites: ['envs/prod/suites/elsewhere.yaml'],
            },
          ],
        }
      : v;
  await click();
  expect(posts.at(-1)?.body.tasks).toMatchObject(
    slugs.map((taskSlug) => ({ taskRepo: repo, taskSlug, overwriteTask: false }))
  );
  expect(find('suite-confirm')).toBeDefined();
});

it('adds only the missing task when the existing suite contains a proven planned task', async () => {
  app.rerender(view(drafts.slice(1)));
  respond = (path, v) =>
    path === api + 'suites'
      ? {
          ...v,
          suites: [
            {
              suiteName: 'forecast',
              suitePath,
              group: 'targeted',
              isEditable: true,
              isActiveDefault: false,
              unprovenTasks: [],
              tasks: ['tasks/study/north'],
            },
          ],
          customTasks: [
            {
              taskRelPath: 'tasks/study/north',
              taskSlug: 'north',
              taskChecksum: digest,
              proofStatus: 'proven',
              oraclePassed: true,
              nopFailed: true,
            },
          ],
        }
      : v;
  await click();
  expect(writes()).toEqual([stage, prove, preview]);
  expect(posts[1].body.taskSlug).toBe('south');
});

it.each([
  'access',
  'identity',
  'revision',
  'digest',
  'matrix',
  'default',
  'extra',
  'conflict',
  'partial',
  'unavailable',
])('blocks %s before the first write', async (mode) => {
  if (mode === 'partial') app.rerender(view(drafts.slice(0, 1)));
  respond = (path, v) => {
    if (path === '/api/cc/context' && mode === 'identity') return { ...v, user: 'two' };
    if (v.study) {
      if (mode === 'access') return { ...v, canEdit: false };
      if (mode === 'revision') return { ...v, study: { ...study, revision_num: 9 } };
      if (mode === 'digest') return { ...v, study: { ...study, value_card_digest: 'c'.repeat(64) } };
      if (mode === 'matrix') return { ...v, study: { ...study, claims_matrix: null } };
    }
    if (path === api + 'suites') {
      if (mode === 'default') return { ...v, activeEvalSuite: suitePath };
      if (mode === 'extra')
        return {
          ...v,
          suites: [
            {
              suiteName: 'forecast',
              suitePath,
              group: 'targeted',
              isEditable: true,
              isActiveDefault: false,
              unprovenTasks: [],
              tasks: ['tasks/other/x'],
            },
          ],
        };
      if (mode === 'conflict') return { ...v, customTasks: [{ taskRepo: repo, taskSlug: 'north' }] };
      if (mode === 'unavailable') return { ...v, proofQueryError: 'unknown' };
    }
    return v;
  };
  await click();
  expect(posts).toEqual([]);
});

it('disables staging and refuses duplicate, stale and foreign drafts or an implicit suite', () => {
  app.rerender(view(drafts, study, true));
  expect(button('suite-prepare').disabled).toBe(true);
  for (const items of [
    [drafts[0], drafts[0]],
    [{ ...drafts[0], expectedRevision: 1 }],
    [{ ...drafts[0], studyId: 'other' }],
  ]) {
    app.rerender(view(items));
    expect(find('suite-prepare')).toBeUndefined();
  }
  for (const suite_name of ['suites/calibrated.yaml', 'envs/dev/suites/forecast.yaml', '']) {
    app.rerender(view(drafts, { ...study, claims_matrix: { ...study.claims_matrix!, suite_name } }));
    expect(find('suite-prepare')).toBeUndefined();
  }
  expect(calls).toEqual([]);
});

it.each([
  'manifest',
  'forged repo',
  'foreign Harbor name',
  'failed',
  'wrong run',
  'wrong proof',
  'wrong staging',
  'unverified',
  'edited',
  'unrelated diff',
  'access diff',
])('stops on %s without offering a draft', async (mode) => {
  respond = (path, v) => {
    if (mode === 'manifest' && path === stage) return { staged: { ...(v.staged as object), files: [] } };
    if (mode === 'forged repo' && path === stage)
      return { staged: { ...(v.staged as object), suggestedRepo: 'study' } };
    if (mode === 'foreign Harbor name' && path === stage)
      return { staged: { ...(v.staged as object), taskName: 'study/north' } };
    if (path === api + 'runs/1') {
      if (mode === 'failed') return { ...v, result: 'FAILED' };
      if (mode === 'wrong run') return { ...v, run: 2 };
      if (mode === 'wrong proof')
        return { ...v, generateSummary: { ...(v.generateSummary as object), genId: 'other' } };
    }
    if (path === api + 'proof-runs') {
      if (mode === 'wrong staging') return { runs: [{ ...proofs[0], stagingId: 'prior' }] };
      if (mode === 'unverified') return { runs: [{ ...proofs[0], proofPassed: null }] };
    }
    if (mode === 'edited' && path.endsWith('/files')) return { ...v, taskChecksum: 'c'.repeat(64) };
    if (path === preview && mode === 'unrelated diff')
      return { ...v, diffLines: [...(v.diffLines as object[]), { file: 'config/prod/kit.yaml', op: 'set' }] };
    if (path === preview && mode === 'access diff') return { ...v, touchesAccess: true };
    return v;
  };
  await click();
  expect(find('suite-confirm')).toBeUndefined();
  expect(writes().includes(confirm)).toBe(false);
  if (!mode.endsWith('diff')) expect(writes().includes(preview)).toBe(false);
  if (['manifest', 'forged repo', 'foreign Harbor name'].includes(mode)) expect(writes()).toEqual([stage]);
});

it.each([prove, api + 'runs/1', preview])(
  'resumes after losing %s without submitting a duplicate proof',
  async (lost) => {
    respond = (path, v) => {
      if (path === lost) throw new Error('lost');
      return v;
    };
    await click();
    expect(find('suite-confirm')).toBeUndefined();
    respond = (_path, v) => v;
    await click();
    expect(writes().filter((p) => p !== preview)).toEqual([stage, prove, stage, prove]);
    expect(find('suite-confirm')).toBeDefined();
  }
);

it.each([stage, confirm])('blocks replay after an ambiguous %s response', async (lost) => {
  respond = (path, v) => {
    if (path === lost) throw new Error('lost');
    return v;
  };
  await click();
  if (lost === confirm) await click('suite-confirm');
  expect(find('suite-prepare')).toBeUndefined();
  expect(find('suite-confirm')).toBeUndefined();
  expect(writes().filter((p) => p === lost)).toHaveLength(1);
});

it('rechecks the revision before the next task and again before confirmation', async () => {
  respond = (_path, v) => (v.study && writes().includes(prove) ? { ...v, study: { ...study, revision_num: 8 } } : v);
  await click();
  expect(writes()).toEqual([stage, prove]);
  respond = (_path, v) => v;
  await click();
  respond = (_path, v) => (v.study ? { ...v, canEdit: false } : v);
  await click('suite-confirm');
  expect(writes().includes(confirm)).toBe(false);
});

it('does not mount adoption for a mismatched successful run', async () => {
  respond = (path, v) => (path === '/api/cc/draft/runs/72' ? { ...v, changeId: 'other' } : v);
  await click();
  await click('suite-confirm');
  expect(find('adopt')).toBeUndefined();
  expect(dom.container.textContent).toContain('did not match');
});

it.each(['auth', 'unmount', 'identity', 'new files'])('ignores delayed writes on %s', async (mode) => {
  let finish!: (r: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  respond = (path, v) => (path === stage ? pending : v);
  await act(async () => {
    button('suite-prepare').onClick();
    await vi.waitFor(() => expect(writes()).toEqual([stage]), { interval: 5 });
  });
  expect(writes()).toEqual([stage]);
  if (mode === 'auth')
    act(() => {
      window.dispatchEvent(new Event('auth-failure'));
    });
  if (mode === 'unmount') app.unmount();
  if (mode === 'identity') {
    kit.user = 'second';
    app.rerender(view());
  }
  if (mode === 'new files') app.rerender(view([{ ...drafts[0], files: drafts[1].files }, drafts[1]]));
  await act(async () => {
    finish(Response.json({}));
    await pending;
  });
  expect(working.mock.calls.at(-1)).toEqual([false]);
  expect(writes()).toEqual([stage]);
  expect(find('suite-confirm')).toBeUndefined();
});
