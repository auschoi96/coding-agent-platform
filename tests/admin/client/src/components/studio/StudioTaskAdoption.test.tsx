import { createHash } from 'node:crypto';
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { planPreparedSuite, recoverInstallation, StudioTaskAdoption } from '@/components/studio/StudioTaskAdoption';
import type { ChangeDetail, ChangeSetFilesResponse, RunResult } from '@/lib/types';
import { installTestDom, mountReact } from '../../lib/test-dom';

vi.mock('@/lib/kit', () => ({ useKit: () => ({ target: 'prod', user }) }));
vi.mock('@databricks/appkit-ui/react', () => ({ Button: 'button', Badge: 'span' }));

const id = 'chg-batch-demo';
const url = '/api/cc/change-sets/' + id;
const release = 'a'.repeat(64);
const digest = 'f'.repeat(64);
const files = [
  'evals/harbor/tasks/demo/gap/task.toml',
  'evals/harbor/envs/prod/proofs/demo/gap.json',
  'evals/harbor/envs/prod/suites/reports.yaml',
  'evals/harbor/envs/prod/suites/reports.profile.yaml',
];
const user = 'reviewer@example.invalid';
const now = Date.now();
const receipt = { approved: id, plan_run: 11, sha256: digest };
const result: RunResult = {
  change: id,
  mode: 'apply',
  run: 12,
  state: 'TERMINATED',
  result: 'SUCCESS',
  url: null,
  steps: [],
};
function detail(status: 'drafted' | 'planned' | 'approved' | 'applied' = 'planned'): ChangeDetail {
  const approved = status === 'approved' || status === 'applied';
  return {
    user,
    change: {
      id,
      files: [...files],
      note: 'Adopt tasks',
      status,
      detail: status,
      upgrade: false,
      base: { release, inputs: 'b'.repeat(64) },
      tree: { release, inputs: 'c'.repeat(64) },
    },
    jobRelease: release,
    record: {
      release,
      status: 'finished',
      appliedChange: status === 'applied' ? id : null,
      appliedAt: null,
      inputsDigest: (status === 'applied' ? 'c' : 'b').repeat(64),
    },
    active: [],
    can: {
      plan: null,
      approve: approved ? 'approved already' : null,
      apply: approved ? null : 'approve the latest plan first',
    },
    plan:
      status === 'drafted'
        ? null
        : {
            run: 11,
            state: 'TERMINATED',
            result: 'SUCCESS',
            url: null,
            endedAt: now - 20000,
            approveBy: now + 300000,
            envelopeSha: digest,
            problem: null,
            approvers: [user],
            approversProblem: null,
            flags: files.map((path) => 'add ' + path + ' [new input]'),
            stages: { evals: { counts: { update: 1 }, access: [], deletes_and_replaces: [] } },
            envelopeStages: { evals: ['update resources.jobs.cap_evals'] },
          },
    approvals: approved
      ? [
          {
            byYou: true,
            approver: user,
            envelopeSha: digest,
            approvedAt: new Date(now - 1000).toISOString(),
            expiresAt: new Date(now + 60000).toISOString(),
          },
        ]
      : [],
    lastApply: status === 'applied' ? result : null,
  };
}

let dom: ReturnType<typeof installTestDom>;
let app: ReturnType<typeof mountReact>;
const applied = vi.fn();
let current: ChangeDetail;
const posts: { action: string; body: unknown }[] = [];
const calls: string[] = [];
let approve: () => Response | Promise<Response>;
let apply: () => Response;
let outcome: RunResult;
type Node = typeof dom.container;
function find(name: string, root = dom.container): Node | undefined {
  if (root.getAttribute('data-testid') === 'studio-' + name) return root;
  for (const child of root.childNodes) {
    if (child.nodeType !== 1) continue;
    const hit = find(name, child as Node);
    if (hit) return hit;
  }
  return undefined;
}
function control(name: string) {
  const node = find(name)!;
  expect(node, dom.container.textContent).toBeDefined();
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'))!;
  return Object.getOwnPropertyDescriptor(node, key)!.value as {
    disabled: boolean;
    onClick: () => void;
    onChange: (e: { target: { checked: boolean } }) => void;
  };
}
async function mount() {
  await act(async () => {
    app = mountReact(<StudioTaskAdoption changeId={id} onApplied={applied} />, dom.container);
    await Promise.resolve();
  });
}
async function click(name: string, twice = false) {
  const button = control(name);
  expect(button.disabled).toBeFalsy();
  await act(async () => {
    button.onClick();
    if (twice) button.onClick();
    await Promise.resolve();
  });
}
function check(name = 'review') {
  act(() => control(name).onChange({ target: { checked: true } }));
}
beforeEach(() => {
  dom = installTestDom();
  applied.mockClear();
  posts.length = calls.length = 0;
  current = detail();
  outcome = result;
  approve = () => {
    current = detail('approved');
    return Response.json(receipt);
  };
  apply = () => {
    current = detail('applied');
    return Response.json({ run: 12 });
  };
  vi.stubGlobal('fetch', async (path: string, init?: RequestInit) => {
    const action = path.slice(url.length + 1);
    calls.push(action || 'detail');
    if (init?.method === 'POST') {
      expect(new Headers(init.headers).get('X-CC-Action')).toBe(action);
      if (typeof init.body !== 'string') throw new Error('Expected JSON request');
      posts.push({ action, body: JSON.parse(init.body) as unknown });
      if (action === 'approve') return approve();
      if (action === 'apply') return apply();
      if (action === 'plan') {
        current = detail();
        return Response.json({ run: 11 });
      }
    }
    if (path === url) return Response.json(current);
    if (action === 'runs/11') return Response.json({ ...result, run: 11, mode: 'plan' });
    if (action === 'runs/12') return Response.json(outcome);
    throw new Error('Unexpected request ' + path);
  });
});
afterEach(() => {
  app?.unmount();
  dom.cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const studyNote = 'Add proven tasks for study reports revision 7';
const authoredNote = 'by ' + user + ': ' + studyNote;

const batchId = 'chg-batch-' + 'a'.repeat(48);
const batchUrl = '/api/cc/change-sets/' + batchId;
const reviewUrl = batchUrl + '?studioReview=1';
const manifestUrl = '/api/cc/changes/' + batchId + '/files';
const repo = 'studio-reports';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const fixed = [
  'task.toml',
  'instruction.md',
  'environment/Dockerfile',
  'solution/solve.sh',
  'solution/weak.sh',
  'tests/test.sh',
  'tests/verify.sh',
  'tests/run_tests.py',
  'tests/metrics.json',
  'tests/expected_tests.json',
  'tests/hidden/checks/__init__.py',
  'tests/hidden/checks/test_task.py',
];

/** The kit publishes 12 fixed files, up to 12 starters and one proof per case, plus the suite and profile. */
function studioBatch(count = 502, cases = 25) {
  const slugs = Array.from({ length: cases }, (_, i) => 'case-' + (i + 1));
  const starters = count - 2 - slugs.length * (fixed.length + 1);
  const taskFiles = slugs.flatMap((slug, i) =>
    [
      ...fixed,
      ...Array.from(
        { length: Math.ceil((starters - i) / slugs.length) },
        (_, j) => 'environment/base/data-' + j + '.csv'
      ),
    ].map((name) => slug + '/' + name)
  );
  const paths = [
    ...taskFiles.map((file) => 'evals/harbor/tasks/' + repo + '/' + file),
    ...slugs.map((slug) => 'evals/harbor/envs/prod/proofs/' + repo + '/' + slug + '.json'),
    ...files.slice(2),
  ].sort();
  expect(paths).toHaveLength(count);
  const manifest: ChangeSetFilesResponse = {
    changeId: batchId,
    truncatedFileList: count > 50,
    totalBytes: Math.min(count, 50) * 'private preview'.length,
    // Metadata may be returned in manifest order. The commitment uses sorted paths.
    files: [...paths.slice(0, 50).reverse(), ...paths.slice(50)].map((path, i) => ({
      path,
      op: path.includes('/suites/') ? 'modify' : 'add',
      mode: path.endsWith('.sh') ? '100755' : '100644',
      sha256: hash(i < 50 ? 'private preview' : 'private file ' + i),
      sizeBytes: i < 50 ? 'private preview'.length : null,
      content: i < 50 ? 'private preview' : null,
      verified: i < 50,
      truncated: i >= 50,
      refusedReason: i < 50 ? null : 'private diagnostic',
      binary: false,
      integrityMismatch: false,
    })),
  };
  const commitment = () =>
    hash(JSON.stringify(manifest.files.map(({ path, op, mode, sha256 }) => [path, op, mode, sha256]).sort()));
  function moveTo(status: Parameters<typeof detail>[0]) {
    current = detail(status);
    current.change = {
      ...current.change,
      id: batchId,
      author: user,
      note: authoredNote,
      files: [...paths],
      manifestDigest: commitment(),
    };
    if (current.plan) current.plan.flags = manifest.files.map((f) => f.op + ' ' + f.path + ' [task input]');
    if (current.lastApply) {
      current.lastApply = { ...result, change: batchId };
      current.record!.appliedChange = batchId;
    }
  }
  moveTo('drafted');
  approve = () => {
    moveTo('approved');
    return Response.json({ ...receipt, approved: batchId });
  };
  vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
    calls.push(path);
    if (init?.method === 'POST') {
      const action = path.slice(batchUrl.length + 1);
      expect(path).toBe(batchUrl + '/' + action);
      expect(new Headers(init.headers).get('X-CC-Action')).toBe(action);
      if (typeof init.body !== 'string') throw new Error('Expected JSON request');
      posts.push({ action, body: JSON.parse(init.body) as unknown });
      if (action === 'approve') return approve();
      if (action === 'plan' || action === 'apply') {
        moveTo(action === 'plan' ? 'planned' : 'applied');
        return Response.json({ run: action === 'plan' ? 11 : 12 });
      }
    }
    if (path === reviewUrl || path === manifestUrl) {
      expect(init?.cache).toBe('no-store');
      expect(init?.signal?.aborted).toBe(false);
      return Response.json(path === reviewUrl ? current : manifest);
    }
    if (path === batchUrl + '/runs/11') return Response.json({ ...result, change: batchId, run: 11, mode: 'plan' });
    if (path === batchUrl + '/runs/12') return Response.json({ ...result, change: batchId });
    throw new Error('Unexpected request ' + path);
  });
  const selection = { changeId: batchId, target: 'prod', user, slugs, signal: new AbortController().signal };
  return {
    manifest,
    moveTo,
    replace: () => {
      manifest.files.at(-1)!.sha256 = hash('replacement');
      current.change.manifestDigest = commitment();
    },
    plan: {
      ...selection,
      repo,
      taskFiles,
      suite: 'reports',
      installedDigest: current.change.base.inputs,
      baseRelease: release,
    },
    recover: { ...selection, studyId: 'reports', revision: 7, suitePath: 'envs/prod/suites/reports.yaml' },
  };
}

it.each([499, 500, 501, 502, 627])(
  'recovers and plans %i files from two complete reads without exposing content',
  async (count) => {
    const batch = studioBatch(count);
    const recovered = await recoverInstallation(batch.recover);
    expect(calls).toEqual([reviewUrl, manifestUrl]);
    expect(posts).toEqual([]);
    expect(recovered).toContain(current.change.manifestDigest);
    expect(recovered).not.toContain('private');
    expect(recovered).not.toContain(batch.manifest.files.at(-1)!.path);
    expect(recovered).not.toContain(batch.manifest.files.at(-1)!.sha256);
    const prepared = await planPreparedSuite(batch.plan);
    expect(prepared).toEqual({ run: 11, user, suite: 'reports', count: 25, draft: recovered });
    expect(calls).toEqual([reviewUrl, manifestUrl, reviewUrl, manifestUrl, batchUrl + '/plan']);
    expect(posts).toEqual([{ action: 'plan', body: {} }]);
  }
);

async function mountBatch(
  props: { preparedPlan?: Awaited<ReturnType<typeof planPreparedSuite>>; recoveredDraft?: string } = {}
) {
  await act(async () => {
    app = mountReact(<StudioTaskAdoption changeId={batchId} onApplied={applied} {...props} />, dom.container);
    await Promise.resolve();
  });
}

// Web Crypto completes outside the React microtask queue. Let React commit after each native task.
async function untilVisible(done: () => boolean) {
  const deadline = Date.now() + 1500;
  while (!done() && Date.now() < deadline) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
    });
  }
  expect(done(), dom.container.textContent).toBe(true);
}

it('checks all 627 inputs before approval, after approval and on completion, keeping the preview private', async () => {
  const batch = studioBatch(627);
  const preparedPlan = await planPreparedSuite(batch.plan);
  await mountBatch({ preparedPlan });
  await untilVisible(() => !!find('review'));
  expect(control('adopt').disabled).toBe(true);
  expect(dom.container.textContent).toContain('Input changes (627)');
  expect(dom.container.textContent).toContain(batch.manifest.files[626].path);
  expect(dom.container.textContent).not.toContain('private');
  expect(posts).toEqual([{ action: 'plan', body: {} }]);
  check();
  await click('adopt', true);
  await untilVisible(() => applied.mock.calls.length === 1);
  expect(posts).toEqual([
    { action: 'plan', body: {} },
    { action: 'approve', body: { plan_run: '11', sha256: digest } },
    { action: 'apply', body: { plan_run: '11' } },
  ]);
  expect(calls).toEqual([
    reviewUrl,
    manifestUrl,
    batchUrl + '/plan',
    batchUrl + '/runs/11',
    reviewUrl,
    manifestUrl,
    reviewUrl,
    manifestUrl,
    batchUrl + '/approve',
    reviewUrl,
    manifestUrl,
    batchUrl + '/apply',
    batchUrl + '/runs/12',
    reviewUrl,
    manifestUrl,
  ]);
  expect(dom.container.textContent).not.toContain('private');
});

it.each(['recovery', 'planning'])('invalidates the binding when metadata alone changes during %s', async (step) => {
  const batch = studioBatch();
  const props =
    step === 'recovery'
      ? { recoveredDraft: await recoverInstallation(batch.recover) }
      : { preparedPlan: await planPreparedSuite(batch.plan) };
  batch.replace();
  await mountBatch(props);
  await untilVisible(() => !!find('refresh'));
  expect(dom.container.textContent).toContain('changed');
  expect(find('plan')).toBeUndefined();
  expect(find('adopt')).toBeUndefined();
  expect(posts.map((p) => p.action)).toEqual(step === 'planning' ? ['plan'] : []);
  expect(applied).not.toHaveBeenCalled();
});

it.each(['plan', 'approve', 'after approval', 'apply'])(
  'rechecks a recovered 502-file commitment at %s',
  async (when) => {
    const batch = studioBatch();
    if (when !== 'plan') batch.moveTo(when === 'apply' ? 'approved' : 'planned');
    const recoveredDraft = await recoverInstallation(batch.recover);
    await mountBatch({ recoveredDraft });
    await untilVisible(() => !!find(when === 'plan' ? 'plan' : 'review'));
    expect(posts).toEqual([]);
    if (when !== 'plan') check();
    if (when === 'after approval') {
      const original = approve;
      approve = () => {
        const response = original();
        batch.replace();
        return response;
      };
    } else batch.replace();
    await click(when === 'plan' ? 'plan' : 'adopt', true);
    await untilVisible(() => !find('plan') && !!find('refresh'));
    expect(posts.map((p) => p.action)).toEqual(when === 'after approval' ? ['approve'] : []);
    expect(calls.slice(-2)).toEqual([reviewUrl, manifestUrl]);
    expect(applied).not.toHaveBeenCalled();
  }
);

it.each<[string, (m: ChangeSetFilesResponse) => void]>([
  ['missing commitment', () => delete current.change.manifestDigest],
  ['malformed commitment', () => (current.change.manifestDigest = 'private metadata')],
  ['mismatched commitment', () => (current.change.manifestDigest = digest)],
  ['clipped summary', () => current.change.files!.splice(500)],
  ['duplicate summary path', () => (current.change.files![501] = current.change.files![500])],
  ['unsafe summary path', () => (current.change.files![501] = 'evals/harbor/tasks/studio-reports/case-1/../private')],
  ['wrong author', () => (current.change.author = 'another@example.invalid')],
  ['wrong change', (m) => (m.changeId = id)],
  ['partial metadata', (m) => m.files.pop()],
  ['extra metadata', (m) => m.files.push(m.files[0])],
  ['omitted preview cap', (m) => (m.truncatedFileList = false)],
  ['missing preview verification', (m) => (m.files[49].verified = false)],
  ['refused preview', (m) => (m.files[1].refusedReason = 'private refusal')],
  ['binary preview', (m) => (m.files[0].binary = true)],
  ['unexpected content', (m) => (m.files[50].content = 'private tail')],
  ['verified tail', (m) => (m.files[50].verified = true)],
  ['unclipped tail', (m) => (m.files[501].truncated = false)],
  ['tail mismatch', (m) => (m.files[501].integrityMismatch = true)],
  ['duplicated path', (m) => (m.files[501].path = m.files[500].path)],
  ['different path', (m) => (m.files[501].path += '.txt')],
  ['different hash', (m) => (m.files[501].sha256 = digest)],
  ['different mode', (m) => (m.files[501].mode = m.files[501].mode === '100644' ? '100755' : '100644')],
  ['different operation', (m) => (m.files[501].op = 'modify')],
])('refuses %s for both planning and recovery without exposing file data', async (_, mutate) => {
  const batch = studioBatch();
  mutate(batch.manifest);
  await expect(planPreparedSuite(batch.plan)).rejects.toThrow(/installation|task files/);
  await expect(recoverInstallation(batch.recover)).rejects.toThrow(/installation|task files/);
  expect(posts).toEqual([]);
  expect(calls.every((path) => path === reviewUrl || path === manifestUrl)).toBe(true);
});

it.each(['missing', 'duplicate', 'operation'])(
  'refuses a successful plan with a %s mismatch past path 500',
  async (kind) => {
    const batch = studioBatch();
    batch.moveTo('planned');
    const flags = current.plan!.flags;
    if (kind === 'missing') flags.pop();
    if (kind === 'duplicate') flags[501] = flags[500];
    if (kind === 'operation') flags[501] = flags[501].replace('add ', 'modify ');
    await mountBatch();
    await untilVisible(() => !!find('refresh'));
    expect(dom.container.textContent).toContain('complete installation manifest');
    expect(dom.container.textContent).not.toContain('private');
    expect(find('adopt')).toBeUndefined();
    expect(posts).toEqual([]);
  }
);

it.each([50, 51])('distinguishes verified byte omissions from missing metadata at %i files', async (count) => {
  const batch = studioBatch(count, 3);
  Object.assign(batch.manifest.files[49], {
    truncated: true,
    content: null,
    refusedReason: 'Omitted under the byte limit',
  });
  await expect(recoverInstallation(batch.recover)).resolves.toContain(current.change.manifestDigest);
  batch.manifest.truncatedFileList = !batch.manifest.truncatedFileList;
  await expect(planPreparedSuite(batch.plan)).rejects.toThrow('complete installation manifest');
  expect(posts).toEqual([]);
});

it.each(['delete', 'modify', 'mode', 'hash'])('refuses an invalid %s even with a matching commitment', async (kind) => {
  const batch = studioBatch();
  const tail = batch.manifest.files[501];
  if (kind === 'delete' || kind === 'modify') tail.op = kind;
  if (kind === 'mode') tail.mode = '120000';
  if (kind === 'hash') tail.sha256 = 'malformed';
  batch.moveTo('drafted');
  await expect(planPreparedSuite(batch.plan)).rejects.toThrow('complete installation manifest');
  expect(posts).toEqual([]);
});

it.each(['review', 'files'])(
  'withholds malformed private %s responses without falling back to ordinary detail',
  async (stage) => {
    studioBatch();
    const read = fetch;
    const endpoint = stage === 'review' ? reviewUrl : manifestUrl;
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
      if (path !== endpoint) return read(path, init);
      calls.push(path);
      return new Response('private response body');
    });
    await mountBatch();
    await untilVisible(() => !!find('refresh'));
    expect(dom.container.textContent).not.toContain('private');
    expect(calls).toEqual(stage === 'review' ? [reviewUrl] : [reviewUrl, manifestUrl]);
    expect(find('plan')).toBeUndefined();
    expect(find('adopt')).toBeUndefined();
    expect(posts).toEqual([]);
  }
);

it('stops on a changed account before requesting the file preview', async () => {
  const batch = studioBatch();
  const recoveredDraft = await recoverInstallation(batch.recover);
  current.user = 'other@example.invalid';
  current.change.author = null;
  await mountBatch({ recoveredDraft });
  await untilVisible(() => !!find('refresh'));
  expect(calls).toEqual([reviewUrl, manifestUrl, reviewUrl]);
  expect(dom.container.textContent).toContain('signed-in account');
  expect(find('plan')).toBeUndefined();
  expect(posts).toEqual([]);
});

it('does not dispatch a plan if the independent read completes after the review deadline', async () => {
  vi.useFakeTimers();
  const batch = studioBatch();
  const read = fetch;
  let late!: () => void;
  vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
    if (path !== manifestUrl) return read(path, init);
    return new Promise<Response>((resolve) => {
      late = () => resolve(Response.json(batch.manifest));
    });
  });
  const stopped = expect(planPreparedSuite(batch.plan)).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(120_000);
  await stopped;
  late();
  await vi.advanceTimersByTimeAsync(1);
  expect(posts).toEqual([]);
});

it('refuses an over-limit batch before loading any preview data', async () => {
  const batch = studioBatch(628);
  await expect(planPreparedSuite(batch.plan)).rejects.toThrow();
  await expect(recoverInstallation(batch.recover)).rejects.toThrow();
  expect(calls).toEqual([reviewUrl, reviewUrl]);
  expect(posts).toEqual([]);
});

it('refuses more than 25 selected cases', async () => {
  const batch = studioBatch();
  const slugs = [...batch.plan.slugs, 'case-26'];
  await expect(planPreparedSuite({ ...batch.plan, slugs })).rejects.toThrow();
  await expect(recoverInstallation({ ...batch.recover, slugs })).rejects.toThrow();
  expect(calls).toEqual([]);
  expect(posts).toEqual([]);
});

it('keeps the ordinary 500-path summary ambiguous even if it includes a digest', async () => {
  current.change.files!.push(...Array.from({ length: 496 }, (_, i) => 'evals/harbor/tasks/demo/gap/test-' + i));
  current.change.manifestDigest = digest;
  current.plan!.flags = current.change.files!.map((path) => 'add ' + path);
  await mount();
  expect(calls).toEqual(['detail']);
  expect(find('adopt')).toBeUndefined();
  expect(find('plan')).toBeUndefined();
  expect(posts).toEqual([]);
});

function recoverDraft(note: string, signedIn = user) {
  current = detail('drafted');
  current.user = signedIn;
  current.change.note = note;
  current.change.files = files.map((path) => path.replace('/demo/', '/studio-reports/'));
  return recoverInstallation({
    changeId: id,
    target: 'prod',
    user,
    studyId: 'reports',
    revision: 7,
    suitePath: 'envs/prod/suites/reports.yaml',
    slugs: ['gap'],
    signal: new AbortController().signal,
  });
}

it.each([studyNote, authoredNote])('recovers the exact note read-only and binds it unchanged: %s', async (note) => {
  const binding = await recoverDraft(note);
  expect(binding).toContain(JSON.stringify(note));
  expect(calls).toEqual(['detail']);
  expect(posts).toEqual([]);
});

it.each([
  'by other@example.invalid: ' + studyNote,
  'by other@example.invalid: ' + authoredNote,
  authoredNote + '\n',
  authoredNote.replace('reports', 'other'),
  authoredNote + '0',
  studyNote + ' (verified)',
])('rejects a mismatched or spoofed installation note: %s', async (note) => {
  await expect(recoverDraft(note)).rejects.toThrow('Cannot verify this installation.');
  expect(posts).toEqual([]);
});

it('rejects a matching author when the signed-in account changed', async () => {
  await expect(recoverDraft(authoredNote, 'other@example.invalid')).rejects.toThrow('Cannot verify this installation.');
  expect(posts).toEqual([]);
});

async function preparePlan() {
  current = detail('drafted');
  return planPreparedSuite({
    changeId: id,
    target: 'prod',
    user,
    suite: 'reports',
    repo: 'demo',
    slugs: ['gap'],
    taskFiles: ['gap/task.toml'],
    installedDigest: current.change.base.inputs,
    baseRelease: release,
    signal: new AbortController().signal,
  });
}

it('watches the prepared plan on mount and requires review and a separate human click for adoption', async () => {
  const plan = await preparePlan();
  const view = (disabled: boolean) => (
    <StudioTaskAdoption changeId={id} preparedPlan={plan} disabled={disabled} onApplied={applied} />
  );
  await act(async () => {
    app = mountReact(view(true), dom.container);
    await Promise.resolve();
  });
  expect(posts.map((p) => p.action)).toEqual(['plan']);
  expect(calls).toEqual(['detail', 'plan', 'runs/11', 'detail']);
  expect(control('review').disabled).toBe(true);
  app.rerender(view(false));
  expect(control('adopt').disabled).toBe(true);
  check();
  await click('adopt', true);
  expect(posts.map((p) => p.action)).toEqual(['plan', 'approve', 'apply']);
  expect(applied).toHaveBeenCalledOnce();
});

it.each(['files', 'user', 'tree'])('withholds prepared approval when the %s changed during planning', async (field) => {
  const plan = await preparePlan();
  if (field === 'user') current.user = 'other';
  if (field === 'files') current.change.files!.pop();
  if (field === 'tree') current.change.tree.inputs = 'e'.repeat(64);
  await act(async () => {
    app = mountReact(<StudioTaskAdoption changeId={id} preparedPlan={plan} onApplied={applied} />, dom.container);
    await Promise.resolve();
  });
  expect(find('adopt')).toBeUndefined();
  expect(dom.container.textContent).toContain('changed');
  expect(posts.map((p) => p.action)).toEqual(['plan']);
});

it('plans only on request, shows the bound diff, then verifies approval and watches a separate apply exactly once', async () => {
  current = detail('drafted');
  await mount();
  expect(posts).toEqual([]);
  await click('plan');
  expect(posts).toEqual([{ action: 'plan', body: {} }]);
  expect(dom.container.textContent).toContain(digest);
  expect(dom.container.textContent).toContain('update resources.jobs.cap_evals');
  expect(dom.container.textContent).toContain('add ' + files[3]);
  expect(find('adopt')?.textContent).toBe('Approve and apply');
  expect(control('adopt').disabled).toBe(true);
  check();
  await click('adopt', true);
  expect(posts.slice(1)).toEqual([
    { action: 'approve', body: { plan_run: '11', sha256: digest } },
    { action: 'apply', body: { plan_run: '11' } },
  ]);
  expect(calls.slice(-6)).toEqual(['detail', 'approve', 'detail', 'apply', 'runs/12', 'detail']);
  expect(applied).toHaveBeenCalledTimes(1);
  expect(find('adopt')).toBeUndefined();
});

it('requires an explicit apply for an already approved plan, and waits for the matching install record', async () => {
  vi.useFakeTimers();
  current = detail('approved');
  apply = () => Response.json({ run: 12 });
  await mount();
  expect(posts).toEqual([]);
  expect(find('adopt')?.textContent).toBe('Apply approved plan');
  check();
  await click('adopt');
  expect(applied).not.toHaveBeenCalled();
  current = detail('applied');
  await act(async () => vi.advanceTimersByTimeAsync(1500).then(() => undefined));
  expect(posts).toEqual([{ action: 'apply', body: { plan_run: '11' } }]);
  expect(applied).toHaveBeenCalledTimes(1);
});

it.each<[string, (d: ChangeDetail) => void]>([
  ['mixed files', (d: ChangeDetail) => d.change.files!.push('config/prod/kit.yaml')],
  ['upgrade', (d: ChangeDetail) => (d.change.tree.release = 'd'.repeat(64))],
  ['wrong target', (d: ChangeDetail) => (d.change.files![1] = 'evals/harbor/envs/dev/proofs/demo/gap.json')],
  ['no approval permission', (d: ChangeDetail) => (d.can.approve = 'refused')],
  ['active run', (d: ChangeDetail) => d.active.push(result)],
  ['unsafe SHA', (d: ChangeDetail) => (d.plan!.envelopeSha = 'abcd')],
  ['missing diff', (d: ChangeDetail) => d.plan!.flags.pop()],
  ['deletion', (d: ChangeDetail) => (d.plan!.flags[0] = 'delete ' + files[0])],
  ['remote drift', (d: ChangeDetail) => (d.plan!.remoteDrift = ['overwrites workspace changes'])],
  ['grants', (d: ChangeDetail) => d.plan!.stages!.evals.access.push('update databricks_grant.test')],
  ['expired', (d: ChangeDetail) => (d.plan!.approveBy = now - 100)],
])('withholds adoption for %s', async (_, mutate) => {
  mutate(current);
  await mount();
  expect(find('adopt')).toBeUndefined();
  expect(posts).toEqual([]);
});

it('checks plan permission and rechecks reviewed plan identity before approval', async () => {
  current.can.plan = 'Not allowed';
  await mount();
  expect(control('plan').disabled).toBe(true);
  check();
  current.plan!.run++;
  await click('adopt');
  expect(posts).toEqual([]);
  expect(find('adopt')).toBeUndefined();
});

it('reviews the complete plan diff beyond the 50-file preview limit and discards review on refresh', async () => {
  for (let i = 0; i < 55; i++) {
    const path = 'evals/harbor/tasks/demo/gap/tests/check_' + i + '.py';
    current.change.files!.push(path);
    current.plan!.flags.push('add ' + path);
  }
  await mount();
  expect(dom.container.textContent).toContain('check_54.py');
  check();
  await click('refresh');
  expect(control('adopt').disabled).toBe(true);
  expect(posts).toEqual([]);
});

it.each<[string, (d: ChangeDetail) => void]>([
  ['different plan', (d: ChangeDetail) => d.plan!.run++],
  ['different hash', (d: ChangeDetail) => (d.plan!.envelopeSha = 'e'.repeat(64))],
  ['another user', (d: ChangeDetail) => (d.approvals[0].byYou = false)],
  ['missing approval', (d: ChangeDetail) => (d.approvals = [])],
  ['expired approval', (d: ChangeDetail) => (d.approvals[0].expiresAt = new Date(now - 1000).toISOString())],
  ['denied apply', (d: ChangeDetail) => (d.can.apply = 'not permitted')],
])('stops after approval on %s', async (_, mutate) => {
  approve = () => {
    current = detail('approved');
    mutate(current);
    return Response.json(receipt);
  };
  await mount();
  check();
  await click('adopt');
  expect(posts.map((p) => p.action)).toEqual(['approve']);
  expect(applied).not.toHaveBeenCalled();
});

it.each(['approved', 'plan_run', 'sha256', 'timeout'])(
  'never applies after an ambiguous approval (%s)',
  async (key) => {
    approve = () => {
      if (key === 'timeout') throw new Error('Timeout');
      return Response.json({ ...receipt, [key]: null });
    };
    await mount();
    check();
    await click('adopt');
    expect(posts).toHaveLength(1);
    expect(find('adopt')).toBeUndefined();
    expect(dom.container.textContent).toContain('No retry');
  }
);

it('does not replay an apply with an unknown outcome', async () => {
  apply = () => Response.json({});
  await mount();
  check();
  await click('adopt');
  expect(posts.map((p) => p.action)).toEqual(['approve', 'apply']);
  expect(find('adopt')).toBeUndefined();
  await click('refresh');
  expect(find('adopt')).toBeUndefined();
  expect(posts).toHaveLength(2);
  expect(applied).not.toHaveBeenCalled();
});

it('allows only a newly reviewed explicit apply after an uncertain approval becomes visible', async () => {
  approve = () => {
    throw new Error('Response lost');
  };
  await mount();
  check();
  await click('adopt');
  await click('refresh');
  expect(find('adopt')).toBeUndefined();
  current = detail('approved');
  await click('refresh');
  expect(find('adopt')?.textContent).toBe('Apply approved plan');
  expect(control('adopt').disabled).toBe(true);
  expect(posts).toHaveLength(1);
  check();
  await click('adopt');
  expect(posts.map((p) => p.action)).toEqual(['approve', 'apply']);
});

it('requires deliberate acknowledgement of a linked evaluation refusal', async () => {
  current.change.note = 'From job-123';
  approve = () => Response.json({ error: 'Review hack', code: 'BEHAVIOR_HACK_ACK_REQUIRED' }, { status: 409 });
  await mount();
  check();
  await click('adopt');
  expect(posts[0].body).toEqual({ plan_run: '11', sha256: digest, verdict_id: 'job-123' });
  expect(control('adopt').disabled).toBe(true);
  check('ack');
  await click('adopt');
  expect(posts[1].body).toMatchObject({ acknowledgeBehaviorHack: true, verdict_id: 'job-123' });
});

it('does not continue a pending approval after changing drafts', async () => {
  let resolve!: (value: Response) => void;
  approve = () =>
    new Promise((done) => {
      resolve = done;
    });
  await mount();
  check();
  await click('adopt');
  app.rerender(<StudioTaskAdoption changeId="another" onApplied={applied} />);
  await act(async () => {
    resolve(Response.json(receipt));
    await Promise.resolve();
  });
  expect(posts).toHaveLength(1);
  expect(applied).not.toHaveBeenCalled();
});

it.each([{ run: 13 }, { mode: 'plan' }, { change: 'other' }, { steps: [{ step: 'refused' }] }])(
  'never reports completion for a mismatched or refused run %j',
  async (override) => {
    outcome = { ...result, ...override };
    await mount();
    check();
    await click('adopt');
    expect(applied).not.toHaveBeenCalled();
    expect(posts).toHaveLength(2);
  }
);
