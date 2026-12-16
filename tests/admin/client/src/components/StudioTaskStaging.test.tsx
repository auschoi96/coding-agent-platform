import { act, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { StudioTasks } from '@/components/studio/StudioBenchmarks';
import type { DraftStages } from '@/components/BenchmarkTaskUploadPanel';
import type { StudySpecRevision } from '@app/shared/study-types';
import { installTestDom, mountReact } from '../lib/test-dom';

vi.mock('@/lib/kit', () => ({ useKit: () => ({ target: 'prod' }), AUTH_FAILURE_EVENT: 'auth-failure' }));
vi.mock('@/pages/Benchmarks', () => ({ BenchmarksPage: () => null }));
vi.mock('@/components/SuiteGatewayRun', () => ({
  SuiteGatewayRun: () => {
    throw new Error('Standalone gateway rendered in Studio');
  },
}));
vi.mock('@/components/studio/StudioTaskAdoption', () => ({
  StudioTaskAdoption: ({ changeId, onApplied }: { changeId: string; onApplied: () => void }) => (
    <button data-testid="adoption" onClick={onApplied}>
      {changeId}
    </button>
  ),
}));
vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: 'div',
  AlertTitle: 'div',
  AlertDescription: 'div',
  Badge: 'span',
  Button: 'button',
  Dialog: ({
    open,
    children,
    onOpenChange,
  }: {
    open: boolean;
    children: ReactNode;
    onOpenChange: (open: boolean) => void;
  }) =>
    open ? (
      <div>
        <button data-testid="close-dialog" onClick={() => onOpenChange(false)}>
          Close
        </button>
        {children}
      </div>
    ) : null,
  DialogContent: 'div',
  DialogHeader: 'div',
  DialogTitle: 'div',
  DialogDescription: 'div',
}));

const suitePath = 'envs/prod/suites/weights.yaml';
const study: StudySpecRevision = {
  study_id: 'pricing',
  revision_num: 4,
  status: 'card_locked',
  current_step: 5,
  owner_user: 'owner',
  assistant_session_id: null,
  purpose_brief: null,
  value_card: null,
  value_card_digest: null,
  card_locked_at: null,
  card_locked_by: null,
  metrics: null,
  environment: null,
  arms_plan: null,
  study_lock_digest: null,
  study_locked_at: null,
  study_locked_by: null,
  created_at: '2026-01-01T00:00:00Z',
  subject: { example_ids: [] },
  claims_matrix: {
    suite_name: suitePath,
    rows: ['alpha', 'beta'].map((task_slug) => ({
      origin: 'uploaded',
      task_slug,
      claim_id: task_slug,
      work_type: 'general',
      claims_covered: [],
      prompt_goal: task_slug,
      gating_reward_rule: 'Pass',
      report_only_metrics: [],
    })),
  },
};

function draft(taskSlug: string) {
  return {
    studyId: study.study_id,
    expectedRevision: study.revision_num,
    taskSlug,
    files: [{ path: 'instruction.md', content: taskSlug }],
  };
}

function upload(stagingId: string, suggestedSlug: string) {
  return { stagingId, suggestedSlug, suggestedRepo: 'study', files: [], stagedAt: '2026-01-01T00:00:00Z' };
}

function proof(stagingId: string | null, taskSlug: string, proofPassed = true) {
  return { stagingId, taskSlug, proofPassed, proofId: 'proof-' + stagingId, state: 'TERMINATED', run: 1 };
}

let dom: ReturnType<typeof installTestDom>;
let app: ReturnType<typeof mountReact>;
type Node = typeof dom.container;
function find(match: (node: Node) => boolean, root = dom.container): Node | undefined {
  if (match(root)) return root;
  for (const child of root.childNodes) {
    if (child.nodeType !== 1) continue;
    const result = find(match, child as Node);
    if (result) return result;
  }
  return undefined;
}
function node(id: string) {
  return find((n) => n.getAttribute('data-testid') === id);
}
function props(element: Node | undefined) {
  expect(element).toBeDefined();
  const key = Object.keys(element!).find((k) => k.startsWith('__reactProps$'))!;
  return Object.getOwnPropertyDescriptor(element!, key)!.value as {
    disabled?: boolean;
    onClick: () => void;
    onChange: (event: unknown) => void;
  };
}
async function click(id: string) {
  const button = props(node(id));
  expect(button.disabled).not.toBe(true);
  await act(async () => {
    button.onClick();
    await Promise.resolve();
  });
}

const stages = vi.fn<(value: DraftStages) => void>();
const applied = vi.fn<() => void>();
const draftRun = {
  run: 42,
  changeId: 'change',
  changeUrl: '/change-sets/change',
  steps: [],
  state: 'TERMINATED',
  result: 'SUCCESS',
  refusedReason: null,
};
const readDraft = vi.fn<() => object>();
const latest = () => stages.mock.calls.at(-1)![0];
function editor(proposal?: ReturnType<typeof draft>, current = study) {
  return (
    <MemoryRouter>
      <StudioTasks
        study={current}
        draftTask={proposal}
        guided
        onSelectStep={vi.fn()}
        onDraftStagesChange={stages}
        onSuiteApplied={applied}
      />
    </MemoryRouter>
  );
}
const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
beforeEach(() => {
  dom = installTestDom();
  stages.mockClear();
  applied.mockClear();
  readDraft.mockReset().mockReturnValue(draftRun);
  posts.length = 0;
  const tasks = [upload('prior', 'alpha'), upload('unrelated', 'extra')];
  const runs = [
    proof('prior', 'alpha'),
    proof('unrelated', 'extra', false),
    proof(null, 'alpha'),
    proof('orphan', 'alpha'),
  ];
  const installed = (repo: string, taskSlug: string) => ({
    taskRepo: repo,
    taskSlug,
    taskRelPath: 'tasks/' + repo + '/' + taskSlug,
    proofStatus: 'not_proven',
  });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      const body = (await new Response(init.body).json()) as Record<string, unknown>;
      posts.push({ url, body });
    }
    if (url.endsWith('/pricing')) return Response.json({ study, canEdit: true });
    if (url.endsWith('/suites'))
      return Response.json({
        activeEvalSuite: 'envs/prod/suites/other.yaml',
        suites: [
          { suitePath, suiteName: 'weights', isEditable: true, tasks: ['tasks/mine/alpha', 'tasks/mine/extra'] },
          { suitePath: 'envs/prod/suites/other.yaml', suiteName: 'other', tasks: ['tasks/elsewhere/alpha'] },
        ],
        customTasks: [installed('mine', 'alpha'), installed('mine', 'extra'), installed('elsewhere', 'alpha')],
      });
    if (url.endsWith('/staged')) return Response.json({ tasks });
    if (url.endsWith('/proof-runs')) return Response.json({ runs });
    if (url.endsWith('/stage-task')) {
      const slug = tasks.length === 2 ? 'alpha' : 'beta';
      const staged = upload('new-' + slug, slug);
      tasks.push(staged);
      if (slug === 'beta') runs.push(proof(staged.stagingId, slug));
      return Response.json({ staged });
    }
    if (url.endsWith('/prove-uploaded')) return Response.json({ run: 23, proofId: 'new-proof' });
    if (url.endsWith('/quick-preview')) return Response.json({ proposalToken: 'preview', changeId: 'change' });
    if (url.endsWith('/quick-confirm'))
      return Response.json({ runId: 42, changeId: 'change', changeUrl: '/change-sets/change' });
    if (url.endsWith('/draft/runs/42')) return Response.json(readDraft());
    return Response.json({}, { status: 404 });
  });
});

afterEach(() => {
  app.unmount();
  vi.useRealTimers();
  dom.cleanup();
  vi.unstubAllGlobals();
});

it('scopes installed proof to exact suite membership and only recovers a named upload by explicit selection', async () => {
  app = mountReact(editor(), dom.container);
  await click('studio-upload-task');
  expect(dom.container.textContent).toContain('tasks/mine/alpha');
  for (const text of [
    'elsewhere',
    'extra',
    'Suites & custom tasks',
    'Remove task',
    'Disable in',
    'other.yaml',
    'proof-prior',
  ]) {
    expect(dom.container.textContent).not.toContain(text);
  }
  await click('prove-task-alpha');
  expect(posts).toHaveLength(0);
  await click('prove-confirm-submit');
  expect(posts[0].body).toEqual({ taskRepo: 'mine', taskSlug: 'alpha' });
  await click('open-upload-task-dialog');
  expect(dom.container.textContent).toContain('Upload .zip archive');
  expect(node('recent-staged-tasks')).toBeUndefined();
  await click('studio-recover-uploads');
  expect(node('recover-staged-unrelated')).toBeUndefined();
  expect(node('recent-proof-runs')).toBeUndefined();
  await click('recover-staged-prior');
  expect(node('recent-proof-run-proof-prior')).toBeDefined();
  expect(dom.container.textContent).not.toMatch(/proof-(orphan|null|unrelated)/);
  expect(latest().size).toBe(0);
  await click('preview-upload-draft-btn');
  expect(posts[1].body).toMatchObject({ stagingId: 'prior', proofId: 'proof-prior', suiteName: 'weights' });
  expect(node('task-draft-preview')?.textContent).toContain('Confirm & draft change set');
  expect(node('proof-run-history')?.tagName).toBe('DETAILS');
  expect(node('proof-run-history')?.getAttribute('open')).toBeNull();
  const text = dom.container.textContent ?? '';
  expect(text.indexOf('Confirm & draft change set')).toBeLessThan(text.indexOf('Recent proof runs (1)'));
  expect(posts).toHaveLength(2);
});

it('keeps exact draft stages across switches, never credits a namesake and previews a batch only after placement', async () => {
  const alpha = draft('alpha');
  const beta = draft('beta');
  app = mountReact(editor(alpha), dom.container);
  await click('stage-study-task');
  expect(latest().get(alpha)).toBe('staged');
  expect(node('recent-proof-runs')).toBeUndefined();
  expect(node('recent-staged-row-prior')).toBeUndefined();
  await click('prove-staged-task-btn');
  await click('prove-confirm-submit');
  expect(posts[1].body).toEqual({ stagingId: 'new-alpha', taskSlug: 'alpha' });
  await click('close-dialog');
  app.rerender(editor(beta));
  await click('stage-study-task');
  expect(latest().get(beta)).toBe('proven');
  expect(latest().get(alpha)).toBe('staged');
  expect(node('prove-uploaded-dialog-status')).toBeUndefined();
  await click('close-dialog');
  app.rerender(editor(draft('alpha')));
  expect(node('stage-study-task')).toBeDefined();
  app.rerender(editor(alpha));
  await click('review-staged-draft');
  expect(node('staged-task-form')?.textContent).toContain('study/alpha');
  expect(node('recent-proof-runs')).toBeUndefined();
  await click('studio-recover-uploads');
  await click('recover-staged-prior');
  await click('select-all-proven-btn');
  expect(props(node('preview-batch-adopt-btn')).disabled).toBe(true);
  expect(node('batch-placement-mode')?.textContent).not.toContain('own-work');
  act(() => props(node('batch-placement-mode')).onChange({ target: { value: 'targeted' } }));
  await click('preview-batch-adopt-btn');
  expect(posts.at(-1)?.body.tasks).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ stagingId: 'prior', proofId: 'proof-prior', suiteName: 'weights' }),
      expect.objectContaining({ stagingId: 'new-beta', proofId: 'proof-new-beta', suiteName: 'weights' }),
    ])
  );
  expect(posts.at(-1)?.body.tasks).toHaveLength(2);
  expect(latest().get(alpha)).toBe('staged');
  expect(node('proposal-target-suite')?.textContent).toContain('Adopting 2 tasks into suite weights');
});

async function confirmStudioDraft() {
  app = mountReact(editor(draft('alpha')), dom.container);
  await click('stage-study-task');
  await click('preview-upload-draft-btn');
  expect(node('adoption')).toBeUndefined();
  await click('confirm-task-draft');
}

it('waits for the matching draft and keeps one adoption mounted across reviews until apply refreshes the suite', async () => {
  vi.useFakeTimers();
  readDraft.mockReturnValueOnce({ ...draftRun, state: 'RUNNING', result: null, changeUrl: null });
  await confirmStudioDraft();
  expect(node('draft-run-running-note')).toBeDefined();
  expect(node('adoption')).toBeUndefined();
  await click('open-upload-task-dialog');
  await click('close-dialog');
  expect(readDraft).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3600);
  });
  expect(readDraft).toHaveBeenCalledTimes(2);
  const adoption = node('adoption');
  expect(adoption?.textContent).toBe('change');
  expect(dom.container.textContent).not.toContain('Open Change Set');
  expect(dom.container.textContent).not.toContain('Plan, Approve & Apply');
  app.rerender(editor(draft('beta')));
  await click('stage-study-task');
  await click('preview-upload-draft-btn');
  await click('close-dialog');
  expect(node('adoption')).toBe(adoption);
  expect(applied).not.toHaveBeenCalled();
  await click('adoption');
  expect(applied).toHaveBeenCalledTimes(1);
  expect(posts.filter((post) => post.url.endsWith('/quick-confirm'))).toHaveLength(1);
});

it.each([
  { result: 'FAILED', refusedReason: 'failed' },
  { refusedReason: 'refused' },
  { run: 43 },
  { changeId: 'other' },
  { changeUrl: null },
])('does not offer adoption for a refused or unverified draft %j', async (overrides) => {
  readDraft.mockReturnValue({ ...draftRun, ...overrides });
  await confirmStudioDraft();
  expect(readDraft).toHaveBeenCalledOnce();
  expect(node('adoption')).toBeUndefined();
  expect(applied).not.toHaveBeenCalled();
});

it('allows staging and proof without redirecting a shipped suite to the default', async () => {
  app = mountReact(
    editor(undefined, {
      ...study,
      claims_matrix: { ...study.claims_matrix!, suite_name: 'suites/calibrated.yaml' },
    }),
    dom.container
  );
  await click('studio-upload-task');
  await click('open-upload-task-dialog');
  const zip = find((n) => n.getAttribute('accept') === '.zip');
  await act(async () => {
    props(zip).onChange({ target: { files: [new Blob(['test'])] } });
    await Promise.resolve();
  });
  expect(posts[0].body).toEqual({ zipBase64: 'dGVzdA==' });
  expect(props(node('preview-upload-draft-btn')).disabled).toBe(true);
  await click('prove-staged-task-btn');
  expect(node('prove-confirm-submit')).toBeDefined();
});
