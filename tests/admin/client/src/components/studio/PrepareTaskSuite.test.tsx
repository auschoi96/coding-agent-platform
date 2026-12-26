import { createHash } from 'node:crypto';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PrepareTaskSuite } from '@/components/studio/PrepareTaskSuite';
import { AgentSetup } from '@/components/studio/AgentSetup';
import { taskReadiness } from '@/components/studio/GuidedSetup';
import { sha256Utf8Hex } from '@app/shared/metric-lock';
import { ChatSetup } from '@/lib/studio-setup';
import { prepareMissingTests, proveBatch, StudioDestinationConflictError } from '@/lib/studio-operations';
import { sanitizeArmsPlanForServer } from '@/lib/studies';
import { buildCalibrationPrepareRequest } from '@/lib/trust-check-actions';
import { buildStep9MeasurementRequest, resolveStep9LaunchContext } from '@/lib/study-launch-actions';
import type { LaunchEvalRunInput } from '@app/shared/action-types';
import { STUDIO_MCP_SERVER, STUDIO_MCP_TOOLS } from '@app/shared/studio-arm-pins';
import { plannedMetrics } from '@app/shared/studio-metrics';
import type { BenchmarkSuitesResponse } from '@app/shared/benchmark-types';
import { studioSetupError, unavailableStudioInventory } from '@app/shared/studio-readiness';
import type { StudioOperation } from '@app/shared/studio-operations';
import type { StudyArmsPlan, StudySpecRevision, StudyValueCard } from '@app/shared/study-types';
import { installTestDom, mountReact } from '../../lib/test-dom';

const kit = { user: 'one@example.invalid', target: 'prod', catalog: 'kit' };
vi.mock('@/lib/kit', async (load) => ({
  ...(await load<typeof import('@/lib/kit')>()),
  useKit: () => ({ ...kit }),
  AUTH_FAILURE_EVENT: 'auth-failure',
}));
vi.mock('@databricks/appkit-ui/react', () => ({
  Button: ({ asChild, ...props }: React.ComponentProps<'button'> & { asChild?: boolean }) =>
    asChild ? props.children : <button {...props} />,
  Alert: 'div',
  AlertTitle: 'div',
  AlertDescription: 'div',
  Badge: 'span',
}));
vi.mock('@/components/studio/StudioTaskAdoption', async (load) => ({
  ...(await load<typeof import('@/components/studio/StudioTaskAdoption')>()),
  StudioTaskAdoption: ({
    changeId,
    onApplied,
    preparedPlan,
  }: {
    changeId: string;
    onApplied: () => void;
    preparedPlan?: { run: number };
  }) => (
    <button data-testid="adopt" data-plan-run={preparedPlan?.run} onClick={onApplied}>
      {changeId}
    </button>
  ),
}));

const suitePath = 'envs/prod/suites/forecast.yaml';
const repo = 'studio-forecast-study';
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
      gating_reward_rule: 'gap == 1',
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
    { path: 'task.toml', content: repo + '/' + taskSlug },
  ],
}));
const api = '/api/cc/benchmarks/';
const setupUrl = api + 'suites?studySuite=forecast';
const inventoryUrl = api + 'suites?studioInventory=forecast';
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
const studyApi = '/api/cc/studies/' + study.study_id;
const operations = studyApi + '/operations';
const corrections = studyApi + '/corrections';
const experience = studyApi + '/experience';
const prepared = proofs.map(({ taskSlug, stagingId }) => ({ taskSlug, stagingId, taskChecksum: digest }));
const recovered = prepared.map((task, i) => ({
  ...task,
  run: i + 1,
  proofId: 'proof-' + 'a'.repeat(20) + '-' + String(i + 1).repeat(32),
}));
const saved = {
  studyId: study.study_id,
  revision: study.revision_num,
  operationId: digest,
  command: 'prepare',
  status: 'ready',
  tasks: prepared,
};
const submitted = {
  ...saved,
  operationId: 'c'.repeat(64),
  command: 'prove',
  version: 4,
  status: 'submitted',
  tasks: recovered,
};
const release = 'f'.repeat(64);
const applied = vi.fn();
const working = vi.fn();
let dom: ReturnType<typeof installTestDom>;
let app: ReturnType<typeof mountReact>;
let changeId: string;
const reviewPath = () => '/api/cc/change-sets/' + changeId + '?studioReview=1';
const manifestPath = () => '/api/cc/changes/' + changeId + '/files';
const previewText = 'private preview';
const previewHash = createHash('sha256').update(previewText).digest('hex');
const manifestPaths = [
  'evals/harbor/' + suitePath,
  ...drafts.flatMap((d) => [
    'evals/harbor/envs/prod/proofs/' + repo + '/' + d.taskSlug + '.json',
    ...d.files.map((f) => 'evals/harbor/tasks/' + repo + '/' + d.taskSlug + '/' + f.path),
  ]),
].sort();
const manifestDigest = createHash('sha256')
  .update(JSON.stringify(manifestPaths.map((path) => [path, 'add', '100644', previewHash])))
  .digest('hex');
let respond: (path: string, value: Record<string, unknown>) => unknown;
const posts: Array<{
  path: string;
  body: Record<string, unknown>;
  headers: Headers;
}> = [];
const calls: string[] = [];
const writes = () => posts.map((p) => p.path);

function view(items = drafts, saved = study, disabled = false, receipts?: typeof recovered) {
  return (
    <MemoryRouter>
      <PrepareTaskSuite
        study={saved}
        drafts={items}
        onApplied={applied}
        onWorkingChange={working}
        disabled={disabled}
        prepared={receipts ? prepared : undefined}
        recovered={receipts}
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
function controlProps<T>(id: string) {
  const el = find(id)!;
  expect(el, dom.container.textContent).toBeDefined();
  const k = Object.keys(el).find((k) => k.startsWith('__reactProps$'))!;
  return Object.getOwnPropertyDescriptor(el, k)!.value as T;
}
function button(id: string) {
  return controlProps<{ disabled?: boolean; onClick: () => void }>(id);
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
    if (path === '/api/cc/config') return reply({ mcpServers: [STUDIO_MCP_SERVER] });
    if (path === experience) return reply({ study, operations: [saved] });
    if (path.startsWith(studyApi + '/saved-tests/')) {
      const row = prepared.find((r) => path === studyApi + '/saved-tests/' + r.taskSlug + '/' + r.stagingId);
      return reply({
        ...row,
        studyId: study.study_id,
        revision: study.revision_num,
        instruction: 'Write the account total.',
        files: [{ path: 'instruction.md', content: 'Write the account total.' }],
      });
    }
    if (path === operations) return reply({ operation: submitted });
    if (path === corrections) return reply({});
    if (path.startsWith(operations + '/') && path.includes('/tasks/'))
      return reply({ ...drafts.find((d) => path.endsWith('/' + d.taskSlug)) });
    if (path === '/api/cc/studies/' + study.study_id) return reply({ study, canEdit: true });
    if (path === inventoryUrl || path === setupUrl)
      return reply({
        ...(path === inventoryUrl && { studioInventory: 'forecast' }),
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
      const [url, query] = path.split('?');
      const index = Number(url.split('/').pop()) - 1;
      if (index === 2)
        return reply({
          run: 3,
          job: 'generate',
          state: 'RUNNING',
          result: null,
        });
      const p = proofs[index];
      const proofId = query ? recovered[index].proofId : p.proofId;
      return reply({
        run: p.run,
        job: 'generate',
        state: p.state,
        result: p.result,
        studioVerified: !!query,
        generateSummary: { genId: proofId, taskSlug: p.taskSlug, status: 'passed', proofPassed: true },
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
        baseRelease: release,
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
    if (path === '/api/cc/change-sets/' + changeId + '/plan') return reply({ run: 73 });
    if (path === manifestPath())
      return reply({
        changeId,
        truncatedFileList: false,
        totalBytes: manifestPaths.length * previewText.length,
        files: manifestPaths.map((path) => ({
          path,
          op: 'add',
          mode: '100644',
          sha256: previewHash,
          binary: false,
          integrityMismatch: false,
          verified: true,
          truncated: false,
          refusedReason: null,
          sizeBytes: previewText.length,
          content: previewText,
        })),
      });
    if (path === reviewPath())
      return reply({
        user: kit.user,
        jobRelease: release,
        record: { release, status: 'finished', inputsDigest: digest },
        change: {
          id: changeId,
          status: 'drafted',
          upgrade: false,
          base: { release, inputs: digest },
          tree: { release, inputs: 'e'.repeat(64) },
          files: manifestPaths,
          manifestDigest,
        },
        active: [],
        approvals: [],
        can: { plan: null },
      });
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const ontologyStudy: StudySpecRevision = {
  ...study,
  current_step: 7,
  purpose_brief: {
    summary: 'Compare Unity Ontology',
    execution: { kind: 'tool', target: 'Unity Ontology', harness: 'codex', verification: 'offline' },
    citations: [],
    out_of_scope: [],
    pillars: [],
  },
};
const ontologyPlan: StudyArmsPlan = {
  job_key: 'cap_harbor_codex',
  shipped_components: 'none',
  attempts: 2,
  arms: [{ name: 'with-ontology', mcp_servers: STUDIO_MCP_SERVER, mcp_tools: STUDIO_MCP_TOOLS }],
};
const domainId = 'guided-ontology-domain';
function enterDomain(value: string) {
  const field = controlProps<{ onChange: (e: { target: { value: string } }) => void }>(domainId);
  act(() => field.onChange({ target: { value } }));
}
function setupReview() {
  const onSeal = vi.fn<(plan: StudyArmsPlan, suiteDigest: string) => void>();
  respond = (path, value) =>
    path === setupUrl
      ? {
          ...value,
          suites: [{ suitePath, isEditable: true, tasks: slugs, unprovenTasks: [] }],
          customTasks: slugs.map((taskSlug, i) => ({
            taskSlug,
            taskRelPath: taskSlug,
            taskChecksum: digest,
            studioMetricsDigest: plannedMetrics(study.claims_matrix!.rows[i], study.metrics),
            oraclePassed: true,
            nopFailed: true,
            proofStatus: 'proven',
          })),
        }
      : value;
  async function open(saved = ontologyStudy, suggestedPlan = ontologyPlan, plan?: StudyArmsPlan) {
    const chat = {
      scope: saved.study_id + '@' + saved.revision_num,
      register: vi.fn(),
      working: false,
      otherEdit: false,
      dismiss: vi.fn(),
      plan,
    };
    await act(async () => {
      app.rerender(
        <ChatSetup.Provider value={chat}>
          <AgentSetup study={saved} disabled={false} suggestedPlan={suggestedPlan} onSeal={onSeal} />
        </ChatSetup.Provider>
      );
      await Promise.resolve();
    });
  }
  return { onSeal, open };
}

it('offers reviewed copies of checksum-rejected questions once, without starting another proof', async () => {
  const rows = Array.from({ length: 7 }, (_, i) => ({
    ...study.claims_matrix!.rows[0],
    task_slug: 'q-' + i,
    required_metrics: ['answer_correct'],
    gating_reward_rule: 'answer_correct == 1',
    protected_answer: { question_id: 'item-' + i, answer_type: 'integer' as const, decimals: 0, source_digest: digest },
    question_digest: 'a'.repeat(64),
  }));
  const selected: StudySpecRevision = {
    ...study,
    metrics: [{ ...study.metrics![0], name: 'answer_correct' }],
    claims_matrix: { suite_name: suitePath, rows },
  };
  const tasks = rows.map((row, i) => ({
    ...prepared[0],
    taskSlug: row.task_slug,
    stagingId: 'stg-' + String(i + 1).repeat(24),
  }));
  const sent = tasks.map((task, i) => ({
    ...recovered[0],
    ...task,
    run: 100 + i,
    proofId: 'proof-' + 'a'.repeat(20) + '-' + String(i + 1).repeat(32),
  }));
  const proof = sent[0],
    proposedChecksum = 'e'.repeat(64);
  const response = {
    ...saved,
    version: 2,
    operationId: '9'.repeat(64),
    corrects: proof,
    tasks: [{ ...tasks[0], stagingId: 'stg-' + 'e'.repeat(24), taskChecksum: proposedChecksum }],
  };
  respond = (path, value) =>
    path === experience
      ? {
          study: selected,
          operations: [
            { ...submitted, tasks: sent },
            { ...saved, version: 1, tasks },
          ],
          questionUpdates: [{ proof, proposedChecksum }],
        }
      : path === corrections
        ? { operation: response, replayed: false }
        : value;
  await act(async () => {
    app.rerender(<AgentSetup study={selected} disabled={false} onSeal={vi.fn()} />);
    await Promise.resolve();
  });
  expect(find('studio-update-questions')?.textContent).toBe('Update question files');
  await click('studio-update-questions', true);
  expect(posts.map((p) => [p.path, p.body])).toEqual([
    [corrections, { revision: study.revision_num, proof, proposedChecksum }],
  ]);
});

it('keeps the task editor reachable until a protected benchmark is installed, then returns to its reader review', async () => {
  const { onSeal } = setupReview();
  const installed = respond;
  const screen = (key: string) => (
    <AgentSetup
      key={key}
      study={study}
      disabled={false}
      readerReview={<p>Review assigned readers</p>}
      onSeal={onSeal}
    />
  );
  respond = (path, value) => (path === setupUrl ? { ...value, suites: [], customTasks: [] } : value);
  await act(async () => {
    app.rerender(screen('before'));
    await Promise.resolve();
  });
  expect(dom.container.textContent).not.toContain('Review assigned readers');
  expect(dom.container.textContent).toMatch(/prepare|cases|test/i);
  respond = installed;
  await act(async () => {
    app.rerender(screen('after'));
    await Promise.resolve();
  });
  expect(dom.container.textContent).toContain('Review assigned readers');
  expect(onSeal).not.toHaveBeenCalled();
});

it('asks once and locks only the normalized top-level domain from the reviewed proposal', async () => {
  const { open, onSeal } = setupReview();
  await open();
  expect(dom.container.textContent.match(/\?/g)).toHaveLength(1);
  expect(dom.container.textContent).toContain('checks only the three tools');
  expect(dom.container.textContent).toContain('domain access remains unknown');
  expect(button('guided-seal').disabled).toBeFalsy();
  for (const invalid of ['Retail@', 'a'.repeat(129)]) {
    enterDomain(invalid);
    expect(find(domainId)?.getAttribute('aria-invalid')).toBe('true');
    expect(button('guided-seal').disabled).toBe(true);
    button('guided-seal').onClick();
    expect(onSeal).not.toHaveBeenCalled();
    expect(dom.container.textContent).not.toContain(invalid);
  }
  enterDomain('Ｒetail ');
  expect(find(domainId)?.value).toBe('Ｒetail ');
  enterDomain('  Ｒetail Sales  ');
  expect(dom.container.textContent).toContain('before any model calls');
  expect(dom.container.textContent).toContain('trial identity to check all three tools and domain visibility');
  expect(dom.container.textContent).toContain('does not verify pages or source data. It grants no access');
  expect(dom.container.textContent).toContain('"ontology_domain": "Retail Sales"');
  expect(dom.container.textContent).not.toContain('domain access remains unknown');
  expect(onSeal).not.toHaveBeenCalled();
  await click('guided-seal');
  expect(onSeal).toHaveBeenCalledExactlyOnceWith(
    { ...ontologyPlan, ontology_domain: 'Retail Sales' },
    sha256Utf8Hex(digest)
  );
  expect(ontologyPlan).not.toHaveProperty('ontology_domain');
  expect(writes()).toEqual([]);
});

it('clears a domain proposed in chat and omits it from inspection and the lock', async () => {
  const { open, onSeal } = setupReview();
  const chatPlan = { ...ontologyPlan, ontology_domain: 'Retail' };
  await open(ontologyStudy, ontologyPlan, chatPlan);
  expect(find(domainId)?.value).toBe('Retail');
  enterDomain('   ');
  expect(dom.container.textContent).not.toContain('ontology_domain');
  expect(dom.container.textContent).toContain('domain access remains unknown');
  await click('guided-seal');
  expect(onSeal.mock.calls[0][0]).toStrictEqual(ontologyPlan);
  expect(chatPlan.ontology_domain).toBe('Retail');
});

it('keeps edits scoped to the study, revision and proposal', async () => {
  const { open } = setupReview();
  await open();
  enterDomain('Retail');
  await open(ontologyStudy, { ...ontologyPlan });
  expect(find(domainId)?.value).toBe('Retail');
  await open(ontologyStudy, ontologyPlan, { ...ontologyPlan });
  expect(find(domainId)?.value).toBe('');
  enterDomain('Retail');
  await open();
  expect(find(domainId)?.value).toBe('');
  enterDomain('Retail');
  await open(ontologyStudy, { ...ontologyPlan, attempts: 3 });
  expect(find(domainId)?.value).toBe('');
  enterDomain('Retail');
  await open({ ...ontologyStudy, revision_num: 8 }, { ...ontologyPlan, attempts: 3 });
  expect(find(domainId)?.value).toBe('');
  enterDomain('Retail');
  await open({ ...ontologyStudy, revision_num: 8, study_id: 'another-study' }, { ...ontologyPlan, attempts: 3 });
  expect(find(domainId)?.value).toBe('');
});

it('keeps the reviewed Astra MCP comparison through sealing, calibration and measurement', async () => {
  const { onSeal } = setupReview();
  const target = 'kit.tools.search';
  const service = 'kit.cap_gateway.coding_astra';
  const suiteReply = respond;
  respond = (path, value) => (path === '/api/cc/config' ? { mcpServers: [target] } : suiteReply(path, value));
  // Run the real server validators in Vitest without bundling them into the client project.
  const { validateArmsPlan, computeValueCardDigest, computeStudyLockDigest } = await vi.importActual<{
    validateArmsPlan: (raw: unknown, catalog: string) => StudyArmsPlan;
    computeValueCardDigest: (card: StudyValueCard) => string;
    computeStudyLockDigest: (input: typeof lock) => string;
  }>('@app/server/studies');
  const value_card: StudyValueCard = {
    planned_attempts: 2,
    claims: slugs.map((claim_id, i) => ({
      claim_id,
      claim_text: 'Search improves forecast accuracy for ' + claim_id,
      estimand: 'fixed_suite',
      pre_registered_claim: 'better',
      ground_truth_source: 'independent_test_suite',
      ground_truth_ref: 'Held-out totals',
      falsifier_rule: 'Forecast error increases',
      sequence_order: i + 1,
    })),
  };
  const saved: StudySpecRevision = {
    ...study,
    subject: { subject_kind: 'workflow', subject_ref: 'Compare search access', example_ids: [] },
    purpose_brief: {
      ...ontologyStudy.purpose_brief!,
      summary: 'Compare search access',
      execution: { kind: 'tool', harness: 'codex', target, verification: 'offline' },
    },
    value_card,
    value_card_digest: computeValueCardDigest(value_card),
  };
  const inventory = unavailableStudioInventory();
  inventory.published = {
    state: 'checked',
    agents: [{ harness: 'codex', model: service }],
    models: [{ harness: 'codex', service, destinations: [], fallbacks: [] }],
    tools: [target],
    skills: [],
  };
  await act(async () => {
    app.rerender(<AgentSetup study={saved} disabled={false} onSeal={onSeal} />);
    await Promise.resolve();
  });
  expect(dom.container.textContent).toContain('published Codex settings');
  expect(find('guided-seal')).toBeUndefined();
  await act(async () => {
    app.rerender(<AgentSetup study={saved} inventory={inventory} disabled={false} onSeal={onSeal} />);
    await Promise.resolve();
  });
  expect(dom.container.textContent).toContain('Current model · openai/' + service + ' · High reasoning');
  expect(onSeal).not.toHaveBeenCalled();
  await click('guided-seal');
  expect(onSeal).toHaveBeenCalledExactlyOnceWith(
    {
      job_key: 'cap_harbor_codex',
      current_model: 'openai/' + service,
      reasoning_effort: 'high',
      shipped_components: 'none',
      attempts: 2,
      n_concurrent: 2,
      arms: [{ name: 'with-tool', mcp_servers: target }],
    },
    sha256Utf8Hex(digest)
  );
  const arms_plan: StudyArmsPlan = validateArmsPlan(sanitizeArmsPlanForServer(onSeal.mock.calls[0][0]), kit.catalog);
  expect(studioSetupError(saved, arms_plan)).toBeNull();
  expect(arms_plan).toStrictEqual(onSeal.mock.calls[0][0]);
  const lock = {
    value_card_digest: saved.value_card_digest!,
    metrics: saved.metrics!,
    claims_matrix: saved.claims_matrix!,
    environment: saved.environment!,
    arms_plan,
  };
  const sealed = {
    ...saved,
    ...lock,
    status: 'study_locked' as const,
    revision_num: saved.revision_num + 1,
    study_lock_digest: computeStudyLockDigest(lock),
  };
  const calibration = buildCalibrationPrepareRequest(sealed);
  expect(resolveStep9LaunchContext(sealed, [], true).ok).toBe(false);
  const receipt = {
    study_id: sealed.study_id,
    value_card_digest: sealed.value_card_digest,
    study_lock_digest: sealed.study_lock_digest,
    suite_digest: 'a'.repeat(64),
    calibration_id: 'cal-search',
    recorded_at: '2026-01-02T00:00:00Z',
    recorded_by: sealed.owner_user,
    known_answer_job_run_id: 1,
    known_answer_reference_pass: 1,
    known_answer_nop_pass: 0,
    known_answer_fp_upper_bound: 0.05,
    gate_cal_run_id: 'job-2',
    aa_verdict: 'no_detectable_change',
    known_bad_verdict: 'no_detectable_change',
    known_good_verdict: null,
    overall_trust_status: 'warn' as const,
  };
  const result = resolveStep9LaunchContext(sealed, [receipt], true, kit.catalog);
  if (!result.ok) throw new Error(result.reason);
  const measurement = buildStep9MeasurementRequest(result.context);
  const { buildJobParameters, validatePrepareRequest } = await vi.importActual<{
    buildJobParameters: (params: LaunchEvalRunInput) => Record<string, string>;
    validatePrepareRequest: (body: unknown, catalog: string, target: string) => { params: LaunchEvalRunInput };
  }>('@app/server/actions/broker');
  const job = (params: LaunchEvalRunInput) =>
    buildJobParameters(
      validatePrepareRequest({ action_name: 'launch_eval_run', params }, kit.catalog, kit.target).params
    );
  const common = {
    model: 'openai/' + service,
    reasoning_effort: 'high',
    study_lock_digest: sealed.study_lock_digest,
    shipped_components: 'none',
  };
  expect(job(calibration.params)).toMatchObject({ ...common, study_run_kind: 'calibration' });
  expect(calibration.params.arms.map((arm) => arm.name)).toEqual(['aa-null', 'known-bad']);
  expect(job(measurement)).toMatchObject({
    ...common,
    study_run_kind: 'measurement',
    arms: JSON.stringify([{ name: 'with-tool', mcp_servers: target }]),
  });
  expect(writes()).toEqual([]);
});

it.each(['tool', 'skill', 'sdk'] as const)('leaves the ordinary %s setup unchanged', async (kind) => {
  const { open, onSeal } = setupReview();
  await open();
  enterDomain('Retail');
  const target = { tool: STUDIO_MCP_SERVER, skill: 'checks', sdk: 'example-sdk' }[kind];
  const arm = {
    tool: { name: 'with-tool', mcp_servers: target },
    skill: { name: 'with-skill', skills: 'skills/checks/v1' },
    sdk: {
      name: 'with-sdk',
      runtime_image: 'kit.cap_images.example-sdk@sha256:' + digest,
      sdk_package: 'example-sdk==1.0.0',
    },
  }[kind];
  const other = { ...ontologyPlan, arms: [arm] };
  const brief = ontologyStudy.purpose_brief!;
  await open(
    {
      ...ontologyStudy,
      purpose_brief: { ...brief, summary: 'Compare ' + target, execution: { ...brief.execution!, kind, target } },
    },
    other
  );
  expect(find(domainId)).toBeUndefined();
  expect(dom.container.textContent).not.toMatch(/Retail|domain access/i);
  await click('guided-seal');
  expect(onSeal.mock.calls[0][0]).toStrictEqual(other);
});

function pausedCases(count = 12) {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-17T01:01:00Z'));
  const names = Array.from({ length: count }, (_, i) => `case-${i + 1}`);
  const pausedStudy: StudySpecRevision = {
    ...study,
    claims_matrix: {
      suite_name: suitePath,
      rows: names.map((task_slug) => ({ ...study.claims_matrix!.rows[0], task_slug, prompt_goal: task_slug })),
    },
  };
  const previous: StudioOperation = {
    studyId: pausedStudy.study_id,
    revision: pausedStudy.revision_num,
    operationId: digest,
    command: 'prepare',
    status: 'reconcile',
    version: 14,
    leaseExpiresAt: null,
    startedAt: '2026-12-17T01:00:00Z',
    updatedAt: '2026-12-17T01:00:40Z',
    tasks: names.slice(0, 5).map((taskSlug, i) => ({
      taskSlug,
      stagingId: `stg-${String(i + 1).repeat(24)}`,
      taskChecksum: digest,
    })),
    failures: [{ taskSlug: names[5], category: 'draft_interrupted' }],
    pendingRuns: [],
    latestEvent: {
      operationId: digest,
      version: 14,
      at: '2026-12-17T01:00:40Z',
      phase: 'reconcile',
    },
  };
  const accepted: StudioOperation = {
    ...previous,
    operationId: 'd'.repeat(64),
    status: 'running',
    version: 1,
    tasks: [],
    failures: [],
    startedAt: '2026-12-17T01:01:00Z',
    updatedAt: '2026-12-17T01:01:00Z',
    leaseExpiresAt: '2026-12-17T01:03:00Z',
    latestEvent: {
      operationId: 'd'.repeat(64),
      version: 1,
      at: '2026-12-17T01:01:00Z',
      phase: 'accepted',
    },
  };
  const interrupted: StudioOperation = {
    ...accepted,
    status: 'reconcile',
    version: 4,
    updatedAt: '2026-12-17T01:01:31.500Z',
    leaseExpiresAt: null,
    failures: [{ taskSlug: names[5], category: 'draft_interrupted' }],
    latestEvent: { ...accepted.latestEvent, version: 4, at: '2026-12-17T01:01:31.500Z', phase: 'reconcile' },
  };
  const snapshot = (...operations: StudioOperation[]) => ({ study: pausedStudy, operations, pendingRuns: [] });
  const open = async (onReviewCases?: () => void) => {
    await act(async () => {
      app.rerender(
        <MemoryRouter>
          <AgentSetup study={pausedStudy} disabled={false} onSeal={vi.fn()} onReviewCases={onReviewCases} />
        </MemoryRouter>
      );
      await Promise.resolve();
    });
    expect(find('guided-draft-summary')?.textContent).toContain('Preparation paused');
    expect(find('guided-draft-summary')?.textContent).toContain(`5 of ${count} cases saved`);
    expect(writes()).toEqual([]);
  };
  return { names, previous, accepted, interrupted, snapshot, open };
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

it.each(['partial', 'unavailable', undefined])(
  'avoids automatic drafting if the saved test list is %s',
  async (draftDiscovery) => {
    respond = (path, v) => (path === experience ? { study, operations: [], pendingRuns: [], draftDiscovery } : v);
    await prepareMissingTests(study);
    expect(writes()).toEqual([]);
  }
);

it.each([false, true])(
  'explains a blocked resume without retrying or losing saved cases (background %s)',
  async (background) => {
    const { previous, snapshot, open } = pausedCases();
    respond = (path, value) => {
      if (path === experience) return snapshot(previous);
      if (path === operations)
        return Response.json({ code: 'STUDIO_DESTINATION_CONFLICT', error: 'private server detail' }, { status: 409 });
      return value;
    };
    await open();
    if (background) {
      const enable = (id: string) => {
        const control = controlProps<{ onChange: (event: { target: { checked: boolean } }) => void }>(id);
        act(() => control.onChange({ target: { checked: true } }));
      };
      enable('guided-draft-background');
      expect(button('guided-draft-all').disabled).toBe(true);
      enable('guided-draft-retry');
    }
    await click('guided-draft-all', true);
    expect(posts[0].body).toMatchObject({ resumeFrom: previous.operationId, command: { kind: 'prepare' } });
    if (background) expect(posts[0].body.command).toMatchObject({ batch: { retryTaskSlugs: ['case-6'] } });
    else expect(posts[0].body.command).not.toHaveProperty('batch');
    expect(find('guided-draft-summary')?.textContent).toContain('5 of 12 cases saved');
    expect(dom.container.textContent).toContain('A suite or task name is already in use');
    expect(dom.container.textContent).toContain('This request used no model credits');
    expect(dom.container.textContent).toContain('Start a new study with a different name');
    expect(dom.container.textContent).not.toMatch(/private server detail|STUDIO_DESTINATION_CONFLICT|couldn’t confirm/);
    await advance(60_000);
    expect(writes()).toEqual([operations]);
    expect(find('suite-prepare')).toBeUndefined();
  }
);

it.each<[number, string | null]>([
  [409, 'STUDIO_DESTINATION_CONFLICT_OTHER'],
  [409, null],
  [500, 'STUDIO_DESTINATION_CONFLICT'],
])('keeps the usual uncertainty message for a different refusal (%i, %s)', async (status, code) => {
  const { previous, snapshot, open } = pausedCases();
  respond = (path, value) => {
    if (path === experience) return snapshot(previous);
    if (path === operations) return Response.json({ code, error: 'private server detail' }, { status });
    return value;
  };
  await open();
  await click('guided-draft-all');
  expect(dom.container.textContent).toContain('I couldn’t confirm the request. Check the latest activity');
  expect(dom.container.textContent).not.toMatch(/private server detail|already in use|used no model credits/);
  expect(writes()).toEqual([operations]);
});

it('shows a conflict from design approval without treating it as a new authorization', async () => {
  const received = vi.fn();
  respond = (path, value) => (path === experience ? { study, operations: [], draftDiscovery: 'complete' } : value);
  await act(async () => {
    app.rerender(
      <MemoryRouter>
        <AgentSetup
          study={study}
          disabled={false}
          onSeal={vi.fn()}
          destinationConflict
          onReceivedPreparation={received}
        />
      </MemoryRouter>
    );
    await Promise.resolve();
  });
  expect(received).toHaveBeenCalledOnce();
  expect(dom.container.textContent).toContain('A suite or task name is already in use');
  expect(dom.container.textContent).not.toContain('couldn’t confirm that preparation started');
  expect(find('guided-draft-all')?.textContent).toBe('Prepare tests');
  expect(writes()).toEqual([]);
});

it('checks an unconfirmed upload with its exact reference and does not redraft it', async () => {
  const { previous, snapshot, open } = pausedCases(6);
  const old = { ...previous, failures: [{ taskSlug: 'case-6', category: 'staging' as const }] };
  const ref = { ...prepared[0], taskSlug: 'case-6' };
  respond = (path, value) => {
    if (path === experience) return { ...snapshot(old), pendingUploads: [ref], replaceableDrafts: ['case-6'] };
    if (path === operations) return Response.json({ error: 'files missing' }, { status: 409 });
    return value;
  };
  await open();
  expect(find('guided-draft-all')).toBeUndefined();
  await click('recover-upload-case-6', true);
  expect(posts[0].body).toMatchObject({
    resumeFrom: old.operationId,
    command: { kind: 'prepare', taskSlugs: ['case-6'], reuse: [ref] },
  });
  expect(dom.container.textContent).toContain('I couldn’t verify the whole upload');
  await advance(60000);
  expect(writes()).toEqual([operations]);
});

it('reviews saved tests after a new lock, attaches only the selected files and drafts just the missing case', async () => {
  const first = prepared[0];
  const pause = { ...saved, status: 'paused', version: 1, tasks: [first], remainingTaskSlugs: ['south'] };
  const last = { ...saved, operationId: 'd'.repeat(64), status: 'ready', version: 5, tasks: [prepared[1]] };
  const listing = {
    study,
    operations: [],
    pendingRuns: [],
    draftDiscovery: 'complete',
    savedDrafts: [{ taskSlug: first.taskSlug, stagingId: first.stagingId }],
  };
  const readUrl = operations + '/' + last.operationId + '/tasks/south';
  const original = globalThis.fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    url === readUrl ? Promise.resolve(Response.json(drafts[1])) : original(url, init)
  );
  respond = (path, value) => {
    if (path === experience)
      return posts.length === 0
        ? listing
        : {
            study,
            pendingRuns: [],
            operations: posts.length === 1 ? [pause] : [last, pause],
            ...(posts.length === 1 && { unstartedDrafts: ['south'] }),
          };
    if (path === operations)
      return { operation: posts.length === 1 ? pause : posts.length === 2 ? last : submitted, replayed: false };
    return value;
  };
  await prepareMissingTests(study);
  expect(writes()).toEqual([]);
  await act(async () => {
    app.rerender(
      <MemoryRouter>
        <AgentSetup study={study} disabled={false} onSeal={vi.fn()} />
      </MemoryRouter>
    );
    await Promise.resolve();
  });
  expect(find('reuse-saved-tests')?.textContent, dom.container.textContent).toContain('Reuse 1 saved test and draft 1');
  await click('review-starting-fresh');
  expect(find('guided-draft-all')?.textContent).toBe('Prepare tests');
  expect(dom.container.textContent).toContain('Starting fresh will draft every case again.');
  await click('back-to-saved-tests');
  expect(find('guided-draft-all')).toBeUndefined();
  expect(find('reuse-saved-tests')?.textContent).toContain('Reuse 1 saved test and draft 1');
  expect(writes()).toEqual([]);
  expect(dom.container.textContent).toContain('Write the account total.');
  expect(writes()).toEqual([]);
  await click('reuse-saved-tests', true);
  expect(writes()).toEqual([operations, operations]);
  expect(posts[0].body).toEqual({
    checkpoint: 1,
    revision: study.revision_num,
    command: { kind: 'prepare', taskSlugs: slugs, reuse: [first] },
  });
  expect(posts[1].body).toEqual({
    checkpoint: 1,
    revision: study.revision_num,
    command: { kind: 'prepare', taskSlugs: ['south'] },
    resumeFrom: pause.operationId,
  });
  expect(find('suite-prepare'), dom.container.textContent).toBeDefined();
  expect(dom.container.textContent).toContain('Independent checks');
  await act(async () => {
    button('suite-prepare').onClick();
    await vi.waitFor(() => expect(writes()).toEqual([operations, operations, operations, preview]));
  });
  expect(posts[2].body).toEqual({ revision: study.revision_num, command: { kind: 'prove', tasks: prepared } });
  expect(find('suite-confirm')).toBeDefined();
  expect(writes().includes(confirm)).toBe(false);
});

it.each(['missing', 'wrong-study', 'old-version', 'wrong-checksum', 'unreadable', 'ambiguous'] as const)(
  'never spends or attaches automatically when earlier files are %s',
  async (mode) => {
    const hints = prepared.slice(0, 1).map(({ taskSlug, stagingId }) => ({ taskSlug, stagingId }));
    if (mode === 'ambiguous') hints.push({ ...hints[0], stagingId: 'stg-' + 'f'.repeat(24) });
    respond = (path, value) => {
      if (path === experience)
        return {
          study,
          operations: [],
          pendingRuns: [],
          ...(mode === 'missing' ? { savedDraftsUnavailable: true } : { savedDrafts: hints }),
        };
      if (path.startsWith(studyApi + '/saved-tests/')) {
        if (mode === 'unreadable') return new Response('', { status: 409 });
        if (mode === 'wrong-study') return { ...value, studyId: 'another-study' };
        if (mode === 'old-version') return { ...value, revision: 6 };
        if (mode === 'wrong-checksum') return { ...value, taskChecksum: 'pending' };
        return { ...value, ...prepared[0], stagingId: path.split('/').at(-1) };
      }
      return value;
    };
    await prepareMissingTests(study);
    await act(async () => {
      app.rerender(
        <MemoryRouter>
          <AgentSetup study={study} disabled={false} onSeal={vi.fn()} />
        </MemoryRouter>
      );
      await Promise.resolve();
    });
    expect(find('studio-recover-drafts')).toBeDefined();
    expect(find('reuse-saved-tests')).toBeUndefined();
    expect(find('guided-draft-all')).toBeUndefined();
    expect(writes()).toEqual([]);
  }
);

it('polls an accepted 12-case resume until the sixth case is interrupted, without automatically retrying', async () => {
  const { names, previous, accepted, interrupted, snapshot, open } = pausedCases();
  let current = previous;
  let finishReload!: (response: Response) => void;
  let holdReload = false;
  respond = (path, value) => {
    if (path === experience)
      return holdReload
        ? new Promise<Response>((resolve) => {
            finishReload = resolve;
          })
        : snapshot(...(current === previous ? [previous] : [current, previous]));
    if (path === operations) {
      current = accepted;
      return Response.json({ operation: accepted, replayed: false }, { status: 202 });
    }
    return value;
  };
  await open();
  holdReload = true;
  await click('guided-draft-all', true);
  expect(writes()).toEqual([operations]);
  expect(posts[0].headers.get('Prefer')).toBe('respond-async');
  expect(posts[0].body).toMatchObject({
    revision: study.revision_num,
    command: { kind: 'prepare', taskSlugs: names.slice(5) },
    resumeFrom: previous.operationId,
  });
  expect(find('guided-draft-summary')?.textContent).toContain('Preparing tests');
  expect(find('guided-draft-all')).toBeUndefined();
  const loadingReads = calls.filter((path) => path === experience).length;
  await advance(3500);
  expect(calls.filter((path) => path === experience)).toHaveLength(loadingReads);
  holdReload = false;
  await act(async () => {
    finishReload(Response.json(snapshot(accepted, previous)));
    await Promise.resolve();
  });
  expect(find('guided-draft-summary')?.textContent).toContain('Preparing tests');
  expect(find('guided-draft-all')).toBeUndefined();
  for (let i = 0; i < 7; i++) {
    await advance(3500);
    expect(writes()).toEqual([operations]);
    expect(find('guided-draft-summary')?.textContent).toContain('Preparing tests');
  }
  current = interrupted;
  await advance(3500);
  expect(find('guided-draft-summary')?.textContent).toContain('Preparation paused');
  expect(find('guided-draft-summary')?.textContent).toContain('5 of 12 cases saved');
  expect(dom.container.textContent).toMatch(/case-6.*Drafting stopped more than once/);
  expect(find('guided-draft-all')?.textContent).toBe('Continue with other cases');
  expect(button('guided-draft-all').disabled).toBe(false);
  const reads = calls.filter((path) => path === experience).length;
  await advance(60000);
  expect(calls.filter((path) => path === experience)).toHaveLength(reads);
  expect(writes()).toEqual([operations]);
});

it.each([false, true])(
  'renders an immediately terminal resume result without POST retries (replayed=%s)',
  async (replayed) => {
    const { previous, interrupted, snapshot, open } = pausedCases();
    let current = previous;
    respond = (path, value) => {
      if (path === experience) return snapshot(...(current === previous ? [previous] : [current, previous]));
      if (path === operations) {
        current = interrupted;
        return { operation: interrupted, replayed };
      }
      return value;
    };
    await open();
    await click('guided-draft-all', true);
    expect(writes()).toEqual([operations]);
    expect(find('guided-draft-summary')?.textContent).toContain('Preparation paused');
    expect(find('guided-draft-summary')?.textContent).toContain('5 of 12 cases saved');
    expect(dom.container.textContent).toMatch(/case-6.*Drafting stopped more than once/);
    expect(find('guided-draft-all')?.textContent).toBe('Continue with other cases');
    expect(button('guided-draft-all').disabled).toBe(false);
    expect(find('suite-confirm')).toBeUndefined();
    await advance(60000);
    expect(writes()).toEqual([operations]);
  }
);

it.each([false, true])(
  'waits for the terminal resume receipt to appear in activity without POST retries (replayed=%s)',
  async (replayed) => {
    const { previous, accepted, interrupted, snapshot, open } = pausedCases();
    let visible = previous;
    respond = (path, value) => {
      if (path === experience) return snapshot(...(visible === previous ? [previous] : [visible, previous]));
      if (path === operations) return { operation: interrupted, replayed };
      return value;
    };
    await open();
    const before = calls.filter((path) => path === experience).length;
    await click('guided-draft-all', true);
    expect(writes()).toEqual([operations]);
    expect(calls.filter((path) => path === experience)).toHaveLength(before + 1);
    expect(find('guided-draft-summary')?.textContent).toContain('Checking saved work');
    expect(find('guided-draft-all')).toBeUndefined();

    visible = accepted;
    await advance(3500);
    expect(calls.filter((path) => path === experience)).toHaveLength(before + 2);
    expect(find('guided-draft-summary')?.textContent).toContain('Checking saved work');
    expect(find('guided-draft-all')).toBeUndefined();
    expect(dom.container.textContent).not.toContain('Stop after current work');
    expect(writes()).toEqual([operations]);

    visible = interrupted;
    await advance(3500);
    expect(calls.filter((path) => path === experience)).toHaveLength(before + 3);
    expect(find('guided-draft-summary')?.textContent).toContain('Preparation paused');
    expect(find('guided-draft-summary')?.textContent).toContain('5 of 12 cases saved');
    expect(find('guided-draft-all')?.textContent).toBe('Continue with other cases');
    expect(button('guided-draft-all').disabled).toBe(false);
    await advance(60000);
    expect(calls.filter((path) => path === experience)).toHaveLength(before + 3);
    expect(writes()).toEqual([operations]);
  }
);

it('keeps polling an accepted resume through a stale activity read until the journal sees the outcome', async () => {
  const { previous, accepted, interrupted, snapshot, open } = pausedCases();
  let visible = previous;
  respond = (path, value) => {
    if (path === experience) return snapshot(...(visible === previous ? [previous] : [visible, previous]));
    if (path === operations) return Response.json({ operation: accepted, replayed: false }, { status: 202 });
    return value;
  };
  await open();
  await click('guided-draft-all');
  expect(writes()).toEqual([operations]);
  expect(find('guided-draft-summary')?.textContent).toContain('Preparing tests');
  expect(find('guided-draft-all')).toBeUndefined();
  const reads = calls.filter((path) => path === experience).length;

  visible = accepted;
  await advance(3500);
  expect(calls.filter((path) => path === experience)).toHaveLength(reads + 1);
  expect(find('guided-draft-summary')?.textContent).toContain('Preparing tests');

  visible = interrupted;
  await advance(3500);
  expect(calls.filter((path) => path === experience)).toHaveLength(reads + 2);
  expect(find('guided-draft-summary')?.textContent).toContain('Preparation paused');
  expect(find('guided-draft-summary')?.textContent).toContain('5 of 12 cases saved');
  expect(find('guided-draft-all')?.textContent).toBe('Continue with other cases');
  await advance(60000);
  expect(calls.filter((path) => path === experience)).toHaveLength(reads + 2);
  expect(writes()).toEqual([operations]);
});

it.each([
  { count: 12, category: 'draft_interrupted' },
  { count: 12, category: 'generation' },
  { count: 6, category: 'draft_interrupted' },
  { count: 6, category: 'generation' },
] as const)('sets aside the repeated sixth-case $category across $count cases', async ({ count, category }) => {
  const { names, previous, accepted, interrupted, snapshot, open } = pausedCases(count);
  const earlier: StudioOperation = { ...previous, failures: [{ taskSlug: names[5], category }] };
  const latest: StudioOperation = { ...interrupted, failures: [{ taskSlug: names[5], category }] };
  const continuationId = 'e'.repeat(64);
  const continuation: StudioOperation = {
    ...accepted,
    operationId: continuationId,
    latestEvent: { ...accepted.latestEvent, operationId: continuationId },
  };
  respond = (path, value) => {
    if (path === experience) return snapshot(...(posts.length ? [continuation, latest, earlier] : [latest, earlier]));
    if (path === operations) return Response.json({ operation: continuation, replayed: false }, { status: 202 });
    return value;
  };
  const review = vi.fn();
  await open(review);
  expect(dom.container.textContent).toMatch(/case-6.*Drafting stopped more than once/);
  await click('review-failed-cases');
  expect(review).toHaveBeenCalledOnce();
  await advance(60000);
  expect(writes()).toEqual([]);
  if (count === 6) {
    expect(find('guided-draft-all')).toBeUndefined();
  } else {
    expect(find('guided-draft-all')?.textContent).toBe('Continue with other cases');
    await click('guided-draft-all', true);
    expect(posts[0].body).toMatchObject({
      command: { kind: 'prepare', taskSlugs: names.slice(6) },
      resumeFrom: latest.operationId,
    });
    await advance(7000);
    expect(writes()).toEqual([operations]);
  }
});

it.each(['ready', 'reconcile'] as const)(
  'retries only the reviewed case against the latest %s receipt',
  async (status) => {
    const { previous, interrupted, accepted, snapshot, open } = pausedCases(6);
    const latest: StudioOperation = {
      ...interrupted,
      status,
      operationId: 'a'.repeat(64),
      latestEvent: { ...interrupted.latestEvent, operationId: 'a'.repeat(64) },
      failures: [],
    };
    const attempt = {
      ...accepted,
      operationId: 'e'.repeat(64),
      latestEvent: { ...accepted.latestEvent, operationId: 'e'.repeat(64) },
    };
    respond = (path, value) => {
      if (path === experience)
        return snapshot(...(posts.length ? [attempt, latest, interrupted, previous] : [latest, interrupted, previous]));
      if (path === operations) return Response.json({ operation: attempt, replayed: false }, { status: 202 });
      return value;
    };
    await open();
    expect(dom.container.textContent).toContain('Retrying uses model credits');
    await advance(60000);
    expect(writes()).toEqual([]);
    await click('retry-draft-case-6', true);
    expect(posts[0].body).toMatchObject({
      command: { kind: 'prepare', taskSlugs: ['case-6'] },
      resumeFrom: latest.operationId,
    });
    await advance(10000);
    expect(writes()).toEqual([operations]);
    expect(find('retry-draft-case-6')).toBeUndefined();
  }
);

it('resumes the six untouched cases from the newest successful single-case retry', async () => {
  const { names, previous, interrupted, snapshot, open } = pausedCases();
  const latest: StudioOperation = {
    ...interrupted,
    status: 'ready',
    operationId: 'a'.repeat(64),
    latestEvent: { ...interrupted.latestEvent, operationId: 'a'.repeat(64) },
    tasks: [{ taskSlug: names[5], taskChecksum: digest, stagingId: 'stg-' + '6'.repeat(24) }],
    failures: [],
  };
  let retried = false;
  respond = (path, value) => {
    if (path === experience)
      return retried
        ? { ...snapshot(latest, interrupted, previous), unstartedDrafts: names.slice(6) }
        : snapshot(interrupted, previous);
    if (path === operations) {
      retried = true;
      return Response.json({ operation: latest, replayed: false });
    }
    return value;
  };
  await open();
  await click('retry-draft-case-6');
  expect(find('guided-draft-summary')?.textContent).toContain('6 of 12 cases saved');
  await click('guided-draft-all');
  expect(posts[1].body).toMatchObject({
    command: { kind: 'prepare', taskSlugs: names.slice(6) },
    resumeFrom: latest.operationId,
  });
  expect(writes()).toEqual([operations, operations]);
});

it('offers a separate fresh draft only for the server-confirmed expired checkpoint', async () => {
  const { previous, accepted, snapshot, open } = pausedCases(6);
  const old = { ...previous, failures: [{ taskSlug: 'case-6', category: 'uncertain' as const }] };
  const latest = { ...accepted, operationId: 'd'.repeat(64), status: 'ready' as const, tasks: [] };
  respond = (path, v) => {
    if (path === experience)
      return posts.length
        ? snapshot(accepted, latest, old)
        : { ...snapshot(latest, old), replaceableDrafts: ['case-6'] };
    if (path === operations) return { operation: accepted, replayed: false };
    return v;
  };
  await open();
  expect(find('guided-draft-all')).toBeUndefined();
  expect(dom.container.textContent).toContain('The connection ended');
  await advance(60000);
  expect(writes()).toEqual([]);
  await click('retry-draft-case-6', true);
  expect(posts[0].body).toMatchObject({
    resumeFrom: latest.operationId,
    command: { kind: 'prepare', taskSlugs: ['case-6'], replaceUnconfirmed: true },
  });
  expect(writes()).toEqual([operations]);
});

it('never offers a retry when an older staging outcome is uncertain', async () => {
  const { previous, interrupted, snapshot, open } = pausedCases(6);
  const blocked: StudioOperation = {
    ...previous,
    operationId: 'a'.repeat(64),
    tasks: [],
    failures: [{ taskSlug: 'case-6', category: 'uncertain' }],
  };
  respond = (path, value) => (path === experience ? snapshot(interrupted, previous, blocked) : value);
  await open();
  expect(find('retry-draft-case-6')).toBeUndefined();
  expect(find('guided-draft-all')).toBeUndefined();
  expect(writes()).toEqual([]);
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
    path === inventoryUrl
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

function partialSuite(): BenchmarkSuitesResponse {
  return {
    studioInventory: 'forecast',
    installInputsDigest: digest,
    activeEvalSuite: 'suites/calibrated.yaml',
    problem: null,
    proofQueryError: null,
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
        taskRepo: 'study',
        taskName: 'study/north',
        lastOracleAt: null,
        lastNopAt: null,
        suites: [suitePath],
        studioMetricsDigest: plannedMetrics(study.claims_matrix!.rows[0], study.metrics),
        taskChecksum: digest,
        proofStatus: 'proven',
        oraclePassed: true,
        nopFailed: true,
      },
    ],
  };
}

it.each([undefined, 'forecast-study', 'forecast.yaml'])(
  'refuses preparation and staging for an invalid Studio inventory marker (%s)',
  async (studioInventory) => {
    const listing = { ...partialSuite(), studioInventory };
    respond = (path, value) => (path === inventoryUrl ? listing : value);
    await expect(prepareMissingTests(study)).rejects.toThrow(/verify the installed benchmark/);
    expect(calls).toEqual([inventoryUrl]);
    app.rerender(view(drafts.slice(1)));
    await click();
    expect(calls.filter((p) => p.startsWith(api + 'suites'))).toEqual([inventoryUrl, inventoryUrl]);
    expect(dom.container.textContent).toContain('verify the installed benchmark');
    expect(writes()).toEqual([]);
  }
);

it('blocks a partial suite with historical oracle and nop results but no installed proof receipt', async () => {
  const listing = partialSuite();
  const task = listing.customTasks[0];
  task.lastOracleAt = task.lastNopAt = '2026-01-01T01:00:00Z';
  task.proofStatus = 'not_proven';
  listing.suites[0].unprovenTasks = [task.taskName!];
  respond = (path, value) => (path === inventoryUrl ? listing : value);
  expect(taskReadiness(study, listing)).toBe('unproven');
  await prepareMissingTests(study);
  expect(calls).toEqual([inventoryUrl]);
  app.rerender(view(drafts.slice(1)));
  await click();
  expect(calls.filter((p) => p.startsWith(api + 'suites'))).toEqual([inventoryUrl, inventoryUrl]);
  expect(dom.container.textContent).toContain('missing verification');
  expect(writes()).toEqual([]);
});

it.each(['suites/forecast.yaml', 'envs/prod/suites/forecast.yaml.yaml', 'envs/prod/suites/../forecast.yaml'])(
  'never falls back to a general listing for an invalid suite path (%s)',
  async (suite_name) => {
    const invalid = { ...study, claims_matrix: { ...study.claims_matrix!, suite_name } };
    await expect(prepareMissingTests(invalid)).rejects.toThrow();
    expect(calls).toEqual([]);
  }
);

it.each([null, '', 'invalid', undefined])(
  'does not interpret installation digest %s as an empty library',
  async (value) => {
    const listing = { ...partialSuite(), suites: [], customTasks: [], installInputsDigest: value ?? null };
    respond = (path, v) => (path === inventoryUrl ? { ...listing, installInputsDigest: value } : v);
    expect(taskReadiness(study, listing)).toBe('unavailable');
    await expect(prepareMissingTests(study)).rejects.toThrow();
    expect(calls).toEqual([inventoryUrl]);
    expect(writes()).toEqual([]);
  }
);

it.each([
  'unproven suite',
  'unproven member',
  'no oracle',
  'no negative control',
  'invalid checksum',
  'missing scoring',
  'changed scoring',
])('stops partial reuse with %s before paid preparation or staging', async (mode) => {
  const listing = partialSuite();
  const task = listing.customTasks[0];
  if (mode === 'unproven suite') listing.suites[0].unprovenTasks = [task.taskRelPath];
  if (mode === 'unproven member') task.proofStatus = 'not_proven';
  if (mode === 'no oracle') task.oraclePassed = false;
  if (mode === 'no negative control') task.nopFailed = false;
  if (mode === 'invalid checksum') task.taskChecksum = 'invalid';
  if (mode === 'missing scoring') task.studioMetricsDigest = null;
  if (mode === 'changed scoring') task.studioMetricsDigest = release;
  respond = (path, v) => (path === inventoryUrl ? listing : v);
  const expected = mode === 'missing scoring' ? 'manual' : mode === 'changed scoring' ? 'different' : 'unproven';
  expect(taskReadiness(study, listing)).toBe(expected);
  await prepareMissingTests(study);
  expect(calls).toEqual([inventoryUrl]);
  app.rerender(view(drafts.slice(1)));
  await click();
  expect(writes()).toEqual([]);
});

it.each([true, false])('withholds paid preparation for an unresolved saved rule (linked %s)', async (linked) => {
  const plan = structuredClone(study);
  const row = plan.claims_matrix!.rows[1];
  row.gating_reward_rule = 'all required checks pass';
  if (linked) row.required_metrics = ['gap'];
  const listing = partialSuite();
  respond = (path, v) =>
    path === inventoryUrl || path === setupUrl
      ? listing
      : path === experience
        ? { study: plan, operations: [], draftDiscovery: 'complete' }
        : v;
  expect(taskReadiness(plan, listing)).toBe('manual');
  await prepareMissingTests(plan);
  await act(async () => {
    app.rerender(<AgentSetup study={plan} disabled={false} onSeal={vi.fn()} />);
    await Promise.resolve();
  });
  expect(find('guided-draft-all')).toBeUndefined();
  expect(calls.includes(experience)).toBe(false);
  expect(writes()).toEqual([]);
  expect(row.gating_reward_rule).toBe('all required checks pass');
});

it('stops before drafting when the shipped smoke suite owns the name of a missing custom suite', async () => {
  const smoke = structuredClone(study);
  smoke.study_id = 'smoke';
  smoke.claims_matrix!.suite_name = 'envs/prod/suites/smoke.yaml';
  const listing: BenchmarkSuitesResponse = {
    ...partialSuite(),
    studioInventory: 'smoke',
    suites: [
      {
        suiteName: 'smoke',
        suitePath: 'suites/smoke.yaml',
        group: 'shipped',
        isActiveDefault: false,
        isEditable: false,
        tasks: [],
        unprovenTasks: [],
      },
    ],
    customTasks: [],
  };
  const fetch = vi.fn((path: string) => {
    if (path.endsWith('/experience'))
      return Promise.resolve(Response.json({ study: smoke, operations: [], draftDiscovery: 'complete' }));
    if (path.endsWith('/operations'))
      return Promise.resolve(Response.json({ operation: { ...saved, studyId: smoke.study_id }, replayed: false }));
    return Promise.resolve(Response.json(listing));
  });
  vi.stubGlobal('fetch', fetch);
  expect(taskReadiness(smoke, listing)).toBe('missing');
  await expect(prepareMissingTests(smoke)).rejects.toBeInstanceOf(StudioDestinationConflictError);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([api + 'suites?studioInventory=smoke']);
});

it('requests only the missing case when a different repo uses its slug outside the proven partial suite', async () => {
  const listing = partialSuite();
  listing.customTasks.push({
    ...listing.customTasks[0],
    taskRepo: 'other',
    taskSlug: 'south',
    taskName: 'other/south',
    taskRelPath: 'tasks/other/south',
    suites: ['envs/prod/suites/other.yaml'],
  });
  respond = (path, v) => {
    if (path === inventoryUrl) return listing;
    if (path === experience) return { study, operations: [], draftDiscovery: 'complete' };
    if (path === operations) return { operation: { ...saved, tasks: prepared.slice(1) }, replayed: false };
    return v;
  };
  expect(taskReadiness(study, listing)).toBe('partial');
  await prepareMissingTests(study);
  expect(calls).toEqual([inventoryUrl, experience, operations]);
  expect(writes()).toEqual([operations]);
  expect(posts[0].body.command).toEqual({ kind: 'prepare', taskSlugs: ['south'] });
});

it('adds only the missing task when the existing suite contains a proven planned task', async () => {
  app.rerender(view(drafts.slice(1)));
  respond = (path, v) => (path === inventoryUrl ? partialSuite() : v);
  await click();
  expect(writes()).toEqual([stage, prove, preview]);
  expect(posts[1].body.taskSlug).toBe('south');
});

it.each(['suite name', 'default suite', 'repository and slug', 'task name', 'task path'])(
  'checks the full inventory for a %s collision outside the partial suite',
  async (collision) => {
    const listing = partialSuite();
    if (collision === 'suite name')
      listing.suites.push({ ...listing.suites[0], suitePath: 'suites/forecast.yaml', group: 'shipped', tasks: [] });
    else if (collision === 'default suite') listing.activeEvalSuite = 'suites/forecast.yaml';
    else
      listing.customTasks.push({
        ...listing.customTasks[0],
        taskRepo: collision === 'repository and slug' ? repo : 'other',
        taskSlug: 'south',
        taskName: collision === 'task name' ? repo + '/south' : 'other/south',
        taskRelPath: collision === 'task path' ? 'tasks/' + repo + '/south' : 'tasks/other/south',
        suites: ['envs/prod/suites/other.yaml'],
      });
    expect(taskReadiness(study, listing)).toBe('partial');
    respond = (path, value) => {
      if (path === inventoryUrl) return listing;
      if (path === experience) return { study, operations: [], draftDiscovery: 'complete' };
      if (path === operations) return { operation: { ...saved, tasks: prepared.slice(1) }, replayed: false };
      return value;
    };
    await expect(prepareMissingTests(study)).rejects.toBeInstanceOf(StudioDestinationConflictError);
    expect(calls).toEqual([inventoryUrl]);
    app.rerender(view(drafts.slice(1)));
    await click();
    expect(dom.container.textContent).toContain('conflict with this plan');
    expect(writes()).toEqual([]);
  }
);

it('checks the last destination before paying to draft the first case of a missing suite', async () => {
  respond = (path, value) => {
    if (path === inventoryUrl)
      return {
        ...value,
        customTasks: [
          {
            taskRepo: 'other',
            taskSlug: 'existing',
            taskName: repo + '/south',
            taskRelPath: 'tasks/other/existing',
            suites: ['envs/prod/suites/other.yaml'],
          },
        ],
      };
    if (path === experience) return { study, operations: [], draftDiscovery: 'complete' };
    if (path === operations) return { operation: saved, replayed: false };
    return value;
  };
  await expect(prepareMissingTests(study)).rejects.toBeInstanceOf(StudioDestinationConflictError);
  expect(calls).toEqual([inventoryUrl]);
  expect(writes()).toEqual([]);
});

it('checks the legacy destination when the reviewed files still use the original repository', async () => {
  const legacy = 'study-' + sha256Utf8Hex(study.study_id).slice(0, 32);
  const draft = structuredClone(drafts[1]);
  draft.files.find((f) => f.path === 'task.toml')!.content = 'name = "' + legacy + '/south"';
  const listing = partialSuite();
  listing.customTasks.push({
    ...listing.customTasks[0],
    taskRepo: legacy,
    taskSlug: 'south',
    taskName: legacy + '/south',
    taskRelPath: 'tasks/' + legacy + '/south',
    suites: ['envs/prod/suites/other.yaml'],
  });
  respond = (path, value) => (path === inventoryUrl ? listing : value);
  app.rerender(view([draft]));
  await click();
  expect(dom.container.textContent).toContain('conflict with this plan');
  expect(writes()).toEqual([]);
});

it.each<[string, string[]]>([
  ['lost member', []],
  ['changed scoring', []],
  ['changed scoring', [operations]],
  ['changed scoring', [operations, preview]],
  ['missing marker', [operations]],
  ['unproven member', [operations, preview]],
  ['wrong marker', [operations, preview, confirm]],
  ['new collision', [operations, preview, confirm]],
  ['changed digest', [operations, preview, confirm]],
])(
  'rechecks the partial suite before each write and stops the saved batch on %s after %j',
  async (change, allowedWrites) => {
    const plan = structuredClone(study);
    plan.claims_matrix!.rows[0].origin = 'from_session';
    const listing = partialSuite();
    expect(taskReadiness(plan, listing)).toBe('partial');
    app.rerender(
      <MemoryRouter>
        <PrepareTaskSuite
          study={plan}
          drafts={drafts.slice(1)}
          prepared={prepared.slice(1)}
          disabled={false}
          onWorkingChange={working}
          onApplied={applied}
        />
      </MemoryRouter>
    );
    respond = (path, v) => {
      if (path === studyApi) return { ...v, study: plan };
      if (path === inventoryUrl) {
        if (posts.length < allowedWrites.length) return listing;
        if (change === 'lost member') return v;
        if (change === 'missing marker') delete listing.studioInventory;
        if (change === 'wrong marker') listing.studioInventory = 'elsewhere';
        if (change === 'unproven member') listing.customTasks[0].proofStatus = 'not_proven';
        if (change === 'new collision') listing.activeEvalSuite = 'suites/forecast.yaml';
        if (change === 'changed digest') listing.installInputsDigest = release;
        if (change === 'changed scoring') listing.customTasks[0].studioMetricsDigest = release;
        return listing;
      }
      if (path === experience) return { study: plan, operations: [{ ...saved, tasks: prepared.slice(1) }] };
      if (path === operations) return { operation: { ...submitted, tasks: recovered.slice(1) } };
      return v;
    };
    await click();
    if (allowedWrites.includes(preview)) await click('suite-confirm');
    expect(writes()).toEqual(allowedWrites);
    expect(calls.filter((p) => p === inventoryUrl)).toHaveLength(allowedWrites.length + 1);
    expect(calls.includes(reviewPath())).toBe(false);
    expect(find('suite-confirm')).toBeUndefined();
    expect(find('adopt')).toBeUndefined();
  }
);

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
    if (path === inventoryUrl) {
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
      if (mode === 'conflict')
        return {
          ...v,
          customTasks: [{ taskRepo: repo, taskSlug: 'north', taskName: null, taskRelPath: 'tasks/' + repo + '/north' }],
        };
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

it.each([true, false])(
  'requires one explicit name refresh for an unverified legacy set (complete %s)',
  async (complete) => {
    const previous = {
      ...saved,
      tasks: complete ? prepared : [prepared[0]],
      status: complete ? 'ready' : 'failed',
      failures: complete ? [] : [{ taskSlug: 'south', category: 'draft_invalid' }],
    };
    respond = (path, value) =>
      path === experience
        ? { study, operations: [previous], refreshTaskNames: true }
        : path === operations
          ? { operation: previous }
          : value;
    await act(async () => {
      app.rerender(
        <MemoryRouter>
          <AgentSetup study={study} disabled={false} onSeal={vi.fn()} />
        </MemoryRouter>
      );
      await Promise.resolve();
    });
    expect(writes()).toEqual([]);
    expect(dom.container.textContent).toContain('new checksums');
    expect(find('guided-draft-all')?.textContent).toBe('Update test names');
    expect(dom.container.textContent).toContain('Renaming uses no model credits');
    await click('guided-draft-all');
    expect(posts[0].body).toMatchObject({
      command: { kind: 'prepare', taskSlugs: ['north', 'south'], refreshTaskNames: true },
      resumeFrom: digest,
    });
    expect(writes()).toEqual([operations]);
  }
);

it.each([false, true])('only offers eligible unfinished cases when preparation is allowed (%s)', async (canPrepare) => {
  const review = vi.fn();
  const previous = {
    ...saved,
    tasks: [],
    status: 'failed',
    failures: [
      { taskSlug: 'north', category: 'validation' },
      { taskSlug: 'south', category: 'rate_limit' },
    ],
  };
  respond = (path, value) =>
    path === experience ? { study, operations: [previous] } : path === operations ? { operation: previous } : value;
  await act(async () => {
    app.rerender(
      <MemoryRouter>
        <AgentSetup study={study} onReviewCases={review} canPrepare={canPrepare} disabled={false} onSeal={vi.fn()} />
      </MemoryRouter>
    );
    await Promise.resolve();
  });
  expect(dom.container.textContent).toMatch(/north.*failed validation.*south.*Wait a moment/);
  expect(writes()).toEqual([]);
  await click('review-failed-cases');
  expect(review).toHaveBeenCalledOnce();
  expect(writes()).toEqual([]);
  if (!canPrepare) expect(find('guided-draft-all')).toBeUndefined();
  else {
    await click('guided-draft-all');
    expect(posts[0].body).toMatchObject({ command: { kind: 'prepare', taskSlugs: ['south'] }, resumeFrom: digest });
  }
});

it.each(['authorization', 'draft_invalid', 'repair_exhausted', 'screening'])(
  'checks Resume after reopening a %s failure',
  async (category) => {
    const previous = {
      ...saved,
      tasks: [],
      status: 'failed',
      failures: [
        { taskSlug: 'north', category: 'rate_limit' },
        { taskSlug: 'south', category },
      ],
    };
    const repaired = {
      ...previous,
      operationId: 'd'.repeat(64),
      failures: [{ taskSlug: 'north', category: 'repair_exhausted' }],
    };
    respond = (path, value) =>
      path === experience
        ? { study, operations: [previous, repaired] }
        : path === operations
          ? { operation: previous }
          : value;
    await act(async () => {
      app.rerender(
        <MemoryRouter>
          <AgentSetup study={study} disabled={false} onSeal={vi.fn()} />
        </MemoryRouter>
      );
      await Promise.resolve();
    });
    expect(writes()).toEqual([]);
    expect(dom.container.textContent).toContain('one repair attempt');
    expect(dom.container.textContent).not.toContain('Wait a moment');
    if (category === 'draft_invalid') expect(dom.container.textContent).toContain('Nothing was uploaded for this case');
    if (category === 'repair_exhausted' || category === 'screening') expect(find('guided-draft-all')).toBeUndefined();
    else {
      expect(find('guided-draft-all')?.textContent).toBe('Resume preparation');
      await click('guided-draft-all');
      expect(posts[0].body).toMatchObject({ command: { kind: 'prepare', taskSlugs: ['south'] }, resumeFrom: digest });
    }
  }
);

it('shows an unconfirmed staging attempt instead of offering another refresh of the same saved files', async () => {
  const failed = {
    ...saved,
    operationId: 'c'.repeat(64),
    status: 'failed',
    tasks: [],
    failures: [{ taskSlug: 'north', category: 'staging' }],
  };
  respond = (path, value) =>
    path === experience ? { study, operations: [failed, saved], refreshTaskNames: true } : value;
  await act(async () => {
    app.rerender(
      <MemoryRouter>
        <AgentSetup study={study} disabled={false} onSeal={vi.fn()} />
      </MemoryRouter>
    );
    await Promise.resolve();
  });
  expect(writes()).toEqual([]);
  expect(dom.container.textContent).toContain('couldn’t verify the saved files');
  expect(find('guided-draft-all')).toBeUndefined();
});

it('uses the saved AgentSetup files and scoped runs after reopening, then plans only on explicit confirmation', async () => {
  respond = (path, value) => (path === experience ? { study, operations: [submitted, saved] } : value);
  await act(async () => {
    app.rerender(
      <MemoryRouter>
        <AgentSetup study={study} disabled={false} onSeal={vi.fn()} />
      </MemoryRouter>
    );
    await Promise.resolve();
  });
  expect(writes()).toEqual([]);
  expect(find('suite-prepare')?.textContent, dom.container.textContent).toBe('Review installation');
  expect(calls.filter((p) => p.startsWith(api + 'suites'))).toEqual([setupUrl]);
  expect(dom.container.textContent).toContain('2 of 2 tests verified');
  await act(async () => {
    const control = button('suite-prepare');
    control.onClick();
    control.onClick();
    await vi.waitFor(() => expect(writes()).toEqual([preview]), { interval: 5 });
  });
  for (const { run, ...reference } of recovered) {
    const path = calls.find((p) => p.startsWith(api + 'runs/' + run + '?'));
    expect(Object.fromEntries(new URLSearchParams(path?.split('?')[1]))).toEqual(reference);
  }
  expect(calls.includes(api + 'proof-runs')).toBe(false);
  expect(find('suite-confirm')?.textContent).toBe('Prepare installation plan');
  await act(async () => {
    const control = button('suite-confirm');
    control.onClick();
    control.onClick();
    await vi.waitFor(() => expect(writes()).toEqual([preview, confirm, '/api/cc/change-sets/' + changeId + '/plan']), {
      interval: 5,
    });
  });
  expect(posts.at(-1)?.headers.get('X-CC-Action')).toBe('plan');
  expect(calls.filter((p) => p.startsWith(api + 'suites') || writes().includes(p))).toEqual([
    setupUrl,
    inventoryUrl,
    inventoryUrl,
    preview,
    inventoryUrl,
    confirm,
    inventoryUrl,
    '/api/cc/change-sets/' + changeId + '/plan',
  ]);
  expect(find('adopt')?.textContent).toBe(changeId);
  expect(applied).not.toHaveBeenCalled();
});

async function settle(action: () => void) {
  await act(async () => {
    action();
    await Promise.resolve();
  });
}

function agentView(key: string, current = study) {
  return (
    <MemoryRouter key={key}>
      <AgentSetup study={current} disabled={false} onSeal={vi.fn()} />
    </MemoryRouter>
  );
}

it('redrafts just one reviewed case, waits out stale activity and keeps thirteen originals for explicit proof', async () => {
  const { names, previous, accepted, snapshot } = pausedCases(14);
  const tasks = names.map((taskSlug, i) => ({
    taskSlug,
    stagingId: 'stg-' + (i + 1).toString(16).repeat(24),
    taskChecksum: digest,
  }));
  const original: StudioOperation = { ...previous, status: 'ready', failures: [], tasks: tasks.slice(0, 13) };
  const latest = { ...original, operationId: 'e'.repeat(64), tasks: tasks.slice(13) };
  const ref = tasks[5];
  const running = { ...accepted, replacingUnobservable: ref.taskSlug };
  const replacement = { ...ref, stagingId: 'stg-' + 'f'.repeat(24), taskChecksum: release };
  let visible: StudioOperation[] = [];
  let finishReview!: () => void;
  respond = (path, value) => {
    if (path === experience) return snapshot(...visible, latest, original);
    if (path === operations) return Response.json({ operation: running, replayed: false }, { status: 202 });
    if (path.includes('/tasks/')) {
      const taskSlug = path.split('/').pop()!;
      const changed = path.includes(running.operationId);
      const review = {
        ...drafts[0],
        taskSlug,
        files: [{ path: 'solution/solve.sh', content: (changed ? 'New ' : 'Original ') + taskSlug }],
        ...(taskSlug === ref.taskSlug && !changed && { unobservable: true, canRedraft: true }),
      };
      if (taskSlug === names[13] && !posts.length)
        return new Promise<Response>((resolve) => {
          finishReview = () => resolve(Response.json(review));
        });
      return review;
    }
    return value;
  };
  await settle(() => app.rerender(agentView('redraft', snapshot().study)));
  const action = 'redraft-case-' + ref.taskSlug;
  expect(calls.filter((p) => p.includes('/tasks/'))).toHaveLength(14);
  expect(find(action)).toBeUndefined();
  expect(find('suite-prepare')).toBeUndefined();
  await settle(finishReview);
  expect(dom.container.textContent).toContain(
    'A check in each case below always reports missing evidence. Even the reference answer can’t pass.'
  );
  expect(dom.container.textContent).toContain('uses model credits');
  expect(dom.container.textContent).toContain('Original case-6');
  expect(find('suite-prepare')).toBeUndefined();
  expect(find('redraft-case-case-1')).toBeUndefined();
  expect(writes()).toEqual([]);
  await click(action, true);
  expect(posts[0].body).toEqual({
    command: { kind: 'prepare', taskSlugs: [ref.taskSlug], replaceUnobservable: ref },
    revision: study.revision_num,
    checkpoint: 1,
    resumeFrom: latest.operationId,
  });
  expect(find('guided-draft-summary')?.textContent).toContain('Redrafting case-6');
  expect(find(action)).toBeUndefined();
  visible = [running];
  await advance(3500);
  expect(find(action)).toBeUndefined();
  expect(find('suite-prepare')).toBeUndefined();
  visible = [{ ...running, version: 4, status: 'ready', tasks: [replacement] }];
  await advance(3500);
  expect(find(action)).toBeUndefined();
  expect(dom.container.textContent).toContain('New case-6');
  expect(dom.container.textContent.match(/Original case-/g)).toHaveLength(13);
  expect(find('suite-prepare')?.textContent).toBe('Verify tests');
  expect(button('suite-prepare').disabled).toBe(false);
  await advance(60000);
  expect(writes()).toEqual([operations]);
});

it('allows a full-length case name to wrap inside the redraft button on narrow screens', async () => {
  const taskSlug = 'a'.repeat(64);
  const row = { ...study.claims_matrix!.rows[0], task_slug: taskSlug };
  const current = { ...study, claims_matrix: { suite_name: suitePath, rows: [row] } };
  const operation = { ...saved, tasks: [{ ...prepared[0], taskSlug }] };
  respond = (path, value) => {
    if (path === experience) return { study: current, operations: [operation] };
    if (path.endsWith('/tasks/' + taskSlug)) return { ...drafts[0], taskSlug, unobservable: true, canRedraft: true };
    return value;
  };
  await settle(() => app.rerender(agentView('long-name', current)));
  const action = 'redraft-case-' + taskSlug;
  expect(find(action)?.textContent).toBe('Redraft ' + taskSlug);
  expect(controlProps<{ className: string }>(action).className.split(' ')).toEqual(
    expect.arrayContaining(['h-auto', 'max-w-full', 'whitespace-normal', 'break-all'])
  );
  expect(writes()).toEqual([]);
});

it('uses only the latest retry permission per affected case and the newest preparation for the request', async () => {
  vi.useFakeTimers();
  const first = {
    ...saved,
    tasks: [],
    status: 'failed',
    operationId: '1'.repeat(64),
    replacingUnobservable: 'north',
    canRetryReplacement: true,
  };
  const second = { ...first, operationId: '2'.repeat(64), replacingUnobservable: 'south' };
  const last = { ...first, operationId: '3'.repeat(64), canRetryReplacement: undefined, status: 'reconcile' };
  const refusal = { ...second, operationId: '4'.repeat(64), canRetryReplacement: undefined, version: 3 };
  let visible = false;
  respond = (path, value) => {
    if (path === experience) return { study, operations: [...(visible ? [refusal] : []), last, second, first, saved] };
    if (path.includes('/tasks/')) return { ...value, unobservable: true, canRedraft: true };
    if (path === operations) return { operation: refusal, replayed: true };
    return value;
  };
  await settle(() => app.rerender(agentView('retry')));
  expect(find('redraft-case-north')).toBeUndefined();
  expect(find('redraft-case-south')?.textContent).toContain('Retry');
  expect(dom.container.textContent).toContain('Redrafting stopped');
  expect(writes()).toEqual([]);
  await click('redraft-case-south', true);
  expect(posts[0].body).toMatchObject({
    command: { kind: 'prepare', taskSlugs: ['south'], replaceUnobservable: prepared[1] },
    resumeFrom: last.operationId,
  });
  expect(find('redraft-case-south')).toBeUndefined();
  expect(find('guided-draft-summary')?.textContent).toContain('Checking saved work');
  visible = true;
  await advance(60000);
  expect(find('redraft-case-south')).toBeUndefined();
  expect(find('suite-prepare')).toBeUndefined();
  expect(dom.container.textContent).toContain('south café');
  expect(writes()).toEqual([operations]);
});

it.each(['refusal', 'wrong case', 'old receipt'])(
  'keeps the original review after a redraft response with %s',
  async (issue) => {
    respond = (path, value) => {
      if (path.endsWith('/tasks/north')) return { ...value, unobservable: true, canRedraft: true };
      if (path === operations) {
        if (issue === 'refusal') return Response.json({ error: 'internal detail' }, { status: 409 });
        const operationId = issue === 'old receipt' ? saved.operationId : 'd'.repeat(64);
        return {
          operation: { ...saved, operationId, replacingUnobservable: issue === 'wrong case' ? 'south' : 'north' },
        };
      }
      return value;
    };
    await settle(() => app.rerender(agentView('conflict')));
    await click('redraft-case-north', true);
    expect(dom.container.textContent).toContain('I couldn’t confirm the new draft');
    expect(dom.container.textContent).not.toContain('internal detail');
    expect(dom.container.textContent).toContain('north café');
    expect(find('redraft-case-north')).toBeUndefined();
    expect(find('suite-prepare')).toBeUndefined();
    expect(writes()).toEqual([operations]);
  }
);

it.each([undefined, false])(
  'awaits confirmation that no manual proof exists when permission is %s',
  async (canRedraft) => {
    respond = (path, value) => (path.endsWith('/tasks/north') ? { ...value, unobservable: true, canRedraft } : value);
    await settle(() => app.rerender(agentView('no-confirmation')));
    expect(dom.container.textContent).toContain('earlier verification');
    expect(find('redraft-case-north')).toBeUndefined();
    expect(find('suite-prepare')).toBeUndefined();
    expect(writes()).toEqual([]);
  }
);

it.each([0, 1])('keeps unobservable files read-only after a proof request with %i submissions', async (count) => {
  const proof = { ...submitted, status: 'failed', tasks: recovered.slice(0, count) };
  respond = (path, value) => {
    if (path === experience) return { study, operations: [proof, saved] };
    if (path.endsWith('/tasks/south')) return { ...value, unobservable: true };
    return value;
  };
  await settle(() => app.rerender(agentView('proof')));
  expect(dom.container.textContent).toContain('Activity');
  expect(dom.container.textContent).toContain('south café');
  expect(find('redraft-case-south')).toBeUndefined();
  if (count) {
    expect(dom.container.textContent).toContain('1 of 2 tests verified');
    expect(button('suite-prepare').disabled).toBe(true);
    await settle(button('suite-prepare').onClick);
  } else expect(find('suite-prepare')).toBeUndefined();
  expect(writes()).toEqual([]);
});

const visibility = (hidden: boolean) =>
  settle(() => {
    Object.assign(dom.document, { hidden });
    dom.document.dispatchEvent(new Event('visibilitychange'));
  });

const backgroundMs = 6 * 60_000;
const draftStatusPath = '/api/cc/draft/runs/72';

async function startDraft() {
  await settle(() => app.rerender(view(drafts, study, false, recovered)));
  await click();
  vi.useFakeTimers();
  await act(async () => {
    button('suite-confirm').onClick();
    await vi.waitFor(() => expect(calls.includes(draftStatusPath)).toBe(true), { interval: 5 });
  });
}

async function waitForPlan() {
  await act(async () => {
    await vi.waitFor(() => expect(writes()).toEqual([preview, confirm, '/api/cc/change-sets/' + changeId + '/plan']), {
      interval: 5,
    });
  });
  expect(calls.includes(manifestPath())).toBe(true);
}

it.each(['foreground', 'background'])('continues a confirmed draft once in the %s', async (mode) => {
  let complete = false;
  respond = (path, value) =>
    path === draftStatusPath && !complete ? { ...value, state: 'RUNNING', result: null } : value;
  await startDraft();
  await visibility(true);
  complete = true;
  await advance(60_000);
  expect(calls.filter((p) => p === draftStatusPath)).toHaveLength(1);
  expect(writes()).toEqual([preview, confirm]);
  if (mode === 'foreground') await visibility(false);
  else await advance(backgroundMs - 60_000);
  await waitForPlan();
  await visibility(false);
  await advance(backgroundMs);
  expect(calls.filter((p) => p === draftStatusPath)).toHaveLength(2);
  expect(writes()).toEqual([preview, confirm, '/api/cc/change-sets/' + changeId + '/plan']);
  expect(find('adopt')?.textContent).toBe(changeId);
  expect(applied).not.toHaveBeenCalled();
});

it('retains the single plan receipt after a 90s detail GET followed by a 40s plan POST', async () => {
  respond = (path, value) => {
    const detail = '/api/cc/change-sets/' + changeId;
    const delay = path === reviewPath() ? 90_000 : path === detail + '/plan' ? 40_000 : 0;
    if (!delay) return value;
    return new Promise<Response>((resolve) => setTimeout(() => resolve(Response.json(value)), delay));
  };
  await startDraft();
  const plan = '/api/cc/change-sets/' + changeId + '/plan';
  expect(writes()).toEqual([preview, confirm]);
  await advance(90_000);
  await waitForPlan();
  await advance(40_000);
  expect(find('adopt')?.getAttribute('data-plan-run')).toBe('73');
  expect(find('suite-check-draft')).toBeUndefined();
  expect(writes()).toEqual([preview, confirm, plan]);
  expect(applied).not.toHaveBeenCalled();
});

it.each(['stalled', 'exhausted', 'stalled plan detail'])('rechecks only the existing draft after %s', async (mode) => {
  let late: (() => void) | undefined;
  let complete = false;
  respond = (path, value) => {
    const stalledDetail = mode === 'stalled plan detail' && path === reviewPath();
    if (!late && (stalledDetail || (mode === 'stalled' && path === draftStatusPath)))
      return new Promise<Response>((resolve) => {
        late = () => resolve(Response.json(value));
      });
    if (path !== draftStatusPath || complete || (mode === 'stalled plan detail' && !late)) return value;
    return { ...value, state: 'RUNNING', result: null };
  };
  await startDraft();
  await visibility(true);
  await advance(mode === 'exhausted' ? 2 * 60 * 60_000 : 120_000);
  await visibility(false);
  expect(find('suite-confirm')).toBeUndefined();
  expect(find('suite-prepare')).toBeUndefined();
  const count = calls.length;
  await click('suite-check-draft', true);
  expect(dom.container.textContent).toContain('draft is still running');
  complete = true;
  await click('suite-check-draft');
  expect(dom.container.textContent).toContain('Draft verified');
  await settle(() => late?.());
  await advance(backgroundMs);
  expect(calls.slice(count)).toEqual([draftStatusPath, draftStatusPath]);
  expect(writes()).toEqual([preview, confirm]);
  expect(find('adopt')).toBeUndefined();
  expect(applied).not.toHaveBeenCalled();
});

it.each(['sequential', 'prepared'])('continues authorized %s proofs while hidden up to preview', async (mode) => {
  if (mode === 'prepared') app.rerender(view(drafts, study, false, []));
  vi.useFakeTimers();
  let complete = false;
  const status = api + 'runs/1';
  respond = (path, value) =>
    path.startsWith(status) && !complete ? { ...value, state: 'RUNNING', result: null } : value;
  await act(async () => {
    button('suite-prepare').onClick();
    await vi.waitFor(() => expect(calls.some((p) => p.startsWith(status))).toBe(true), { interval: 5 });
  });
  await visibility(true);
  complete = true;
  const before = calls.length;
  await advance(backgroundMs - 100);
  expect(calls).toHaveLength(before);
  await advance(100);
  if (mode === 'sequential') {
    await act(async () => {
      await vi.waitFor(() => expect(writes()).toEqual([stage, prove, stage, prove]), { interval: 5 });
    });
    await advance(backgroundMs);
  }
  await act(async () => {
    await vi.waitFor(() => expect(writes().at(-1)).toBe(preview), { interval: 5 });
  });
  expect(find('suite-confirm')).toBeDefined();
  await visibility(false);
  await advance(backgroundMs);
  expect(writes()).toEqual(mode === 'prepared' ? [operations, preview] : [stage, prove, stage, prove, preview]);
});

it('pauses parallel proof reads while hidden and resumes the same Jobs without posting', async () => {
  vi.useFakeTimers();
  let complete = false;
  respond = (path, value) => {
    if (path.startsWith(api + 'runs/') && !complete) return { ...value, state: 'RUNNING', result: null };
    return value;
  };
  await settle(() => app.rerender(view(drafts, study, false, recovered)));
  const readers = () => calls.filter((path) => path.startsWith(api + 'runs/'));
  const initial = readers();
  expect(initial).toHaveLength(2);
  await visibility(true);
  await advance(3 * backgroundMs);
  expect(readers()).toEqual(initial);
  complete = true;
  await visibility(false);
  await advance(60_000);
  expect(readers()).toEqual([...initial, ...initial]);
  expect(find('suite-prepare')?.textContent).toBe('Review installation');
  expect(writes()).toEqual([]);
});

it('restores a running proof across navigation, keeps another pass visible, and never requests new work', async () => {
  vi.useFakeTimers();
  let complete = false;
  respond = (path, value) => {
    if (path === experience) return { study, operations: [submitted, saved] };
    if (path.startsWith(api + 'runs/1?') && !complete)
      return { run: 1, job: 'generate', state: 'RUNNING', result: null };
    return value;
  };
  await settle(() => app.rerender(agentView('first')));
  await advance(5);
  expect(dom.container.textContent).toContain('1 of 2 tests verified');
  expect(button('suite-prepare').disabled).toBe(true);
  await settle(() => app.rerender(<div>Different page</div>));
  const reads = calls.length;
  await advance(60000);
  expect(calls).toHaveLength(reads);
  await settle(() => app.rerender(agentView('return')));
  await advance(5);
  expect(dom.container.textContent).toContain('Checking the saved runs');
  complete = true;
  await advance(3500);
  expect(dom.container.textContent).toContain('2 of 2 tests verified');
  expect(find('suite-prepare')?.textContent).toBe('Review installation');
  expect(writes()).toEqual([]);
});

const updatedRef = {
  ...prepared[0],
  stagingId: 'stg-' + '9'.repeat(24),
  taskChecksum: '9'.repeat(64),
};
const updatedOperation = {
  ...saved,
  operationId: 'e'.repeat(64),
  corrects: recovered[0],
  tasks: [updatedRef],
  version: 1,
};
const updatedProof = {
  ...recovered[0],
  ...updatedRef,
  proofId: 'proof-' + 'c'.repeat(20) + '-' + 'd'.repeat(32),
  run: 3,
};
const sample = [
  'source,kind,group,zone,count',
  'a,TOTAL,west,north,4',
  'b,TOTAL,east,north,3',
  'c,UNITS,east,south,5',
  'd,TOTAL,west,south,1',
  'e,east,north,20',
].join('\n');

it('offers a reviewable CSV correction, survives a stale read and verifies only the saved copy', async () => {
  vi.useFakeTimers();
  let savedCopy = false;
  let currentSnapshot = false;
  const edited = sample.replace('e,east', 'e,TOTAL,east');
  respond = (path, value) => {
    if (path === experience)
      return {
        study,
        operations: currentSnapshot ? [updatedOperation, submitted, saved] : [submitted, saved],
      };
    if (path.endsWith('/tasks/north'))
      return {
        ...value,
        files: [
          {
            path: drafts[0].files[0].path,
            content: currentSnapshot ? edited : sample,
          },
          ...drafts[0].files.slice(1),
        ],
      };
    if (path.startsWith(api + 'runs/1?'))
      return {
        ...value,
        result: 'RUN_EXECUTION_ERROR',
        studioVerified: false,
        studioCorrectable: true,
        generateSummary: {
          genId: recovered[0].proofId,
          taskSlug: 'north',
          status: 'failed_proof',
          proofPassed: false,
          proofErrors: ['good: studio_incomplete marker invalidates the proof', 'untrusted private text'],
        },
      };
    if (path === corrections) {
      savedCopy = true;
      return { operation: updatedOperation, replayed: false };
    }
    return value;
  };
  await settle(() => app.rerender(agentView('first')));
  await advance(1);
  expect(dom.container.textContent).toContain('grader couldn’t complete');
  expect(dom.container.textContent).not.toContain('untrusted private text');
  expect(find('fix-case-south')).toBeUndefined();
  await settle(() => button('fix-case-north').onClick());
  expect(button('save-correction').disabled).toBe(true);
  expect(dom.container.textContent).toContain('Line 6');
  await settle(() => button('suggest-fields').onClick());
  expect(dom.container.textContent).toContain('e,TOTAL,east');
  expect(writes()).toEqual([]);
  await settle(() => {
    const save = button('save-correction');
    save.onClick();
    save.onClick();
  });
  await advance(1);
  expect(savedCopy).toBe(true);
  expect(writes()).toEqual([corrections]);
  expect(posts[0].body).toEqual({
    revision: 7,
    proof: recovered[0],
    edits: [{ path: drafts[0].files[0].path, content: edited }],
  });
  expect(dom.container.textContent).toContain('Checking saved work');
  expect(find('suite-prepare')).toBeUndefined();
  currentSnapshot = true;
  await advance(3500);
  expect(dom.container.textContent).toContain('1 of 2 tests verified');
  expect(find('suite-prepare')?.textContent).toBe('Verify north');
  await settle(() => app.rerender(agentView('fresh')));
  await advance(1);
  expect(find('suite-prepare')?.textContent).toBe('Verify north');
  expect(writes()).toEqual([corrections]);
  const issued = {
    ...submitted,
    operationId: 'f'.repeat(64),
    tasks: [updatedProof],
  };
  const prior = respond;
  respond = (path, value) => (path === operations ? { operation: issued, replayed: false } : prior(path, value));
  // Only the explicit click may request the new run.
  await settle(() => {
    const verify = button('suite-prepare');
    verify.onClick();
    verify.onClick();
  });
  // Web Crypto hashes the saved study ID outside the fake timer queue.
  await act(async () => {
    await vi.waitFor(() => expect(writes()).toEqual([corrections, operations]), { interval: 5 });
  });
  expect(posts[1].body).toEqual({
    revision: 7,
    command: { kind: 'prove', tasks: [updatedRef] },
  });
  expect(find('suite-confirm')).toBeUndefined();
  respond = (path, value) => {
    if (path === experience)
      return {
        study,
        operations: [issued, updatedOperation, submitted, saved],
      };
    if (path.startsWith(api + 'runs/3?'))
      return {
        run: 3,
        job: 'generate',
        state: 'TERMINATED',
        result: 'SUCCESS',
        studioVerified: true,
        generateSummary: {
          genId: updatedProof.proofId,
          taskSlug: 'north',
          status: 'passed',
          proofPassed: true,
        },
      };
    if (path === api + 'staged-task/' + updatedRef.stagingId + '/files') return updatedRef;
    return prior(path, value);
  };
  await settle(() => app.rerender(agentView('reconnect')));
  await advance(1);
  expect(find('suite-prepare')?.textContent).toBe('Review installation');
  expect(writes()).toEqual([corrections, operations]);
  vi.useRealTimers();
  await act(async () => {
    button('suite-prepare').onClick();
    await vi.waitFor(() => expect(writes()).toEqual([corrections, operations, preview]), { interval: 5 });
  });
  expect(posts[2].body.tasks).toMatchObject(
    [updatedProof, recovered[1]].map(({ stagingId, proofId }) => ({
      stagingId,
      proofId,
    }))
  );
  expect(find('suite-confirm')).toBeDefined();
});

it('offers explicit verification again when a corrected request failed before any new claim', async () => {
  respond = (path, value) => {
    if (path === experience) return { study, operations: [updatedOperation, submitted, saved] };
    if (path === operations) throw new Error('connection ended before submission');
    return value;
  };
  await settle(() => app.rerender(agentView('corrected')));
  expect(find('suite-prepare')?.textContent).toBe('Verify north');
  await settle(() => button('suite-prepare').onClick());
  await act(async () => {
    await vi.waitFor(() => expect(writes()).toEqual([operations]), { interval: 5 });
  });
  expect(find('suite-prepare')?.textContent).toBe('Check verification');
  await act(async () => {
    button('suite-prepare').onClick();
    await vi.waitFor(() => expect(calls.filter((c) => c === experience).length).toBe(3), { interval: 5 });
  });
  expect(writes()).toEqual([operations]);
  expect(find('suite-prepare')?.textContent).toBe('Verify north');
});

it.each([false, undefined])('does not allow edits without affirmative failed proof evidence (%s)', async (allowed) => {
  respond = (path, value) => {
    if (path === experience) return { study, operations: [submitted, saved] };
    if (path.startsWith(api + 'runs/1?'))
      return {
        ...value,
        result: 'RUN_EXECUTION_ERROR',
        studioVerified: false,
        studioCorrectable: allowed,
        generateSummary: { genId: recovered[0].proofId, taskSlug: 'north', status: 'failed_proof', proofPassed: false },
      };
    return value;
  };
  await settle(() => app.rerender(agentView('ambiguous')));
  expect(find('fix-case-north')).toBeUndefined();
  expect(dom.container.textContent).toContain('Result unconfirmed');
  expect(writes()).toEqual([]);
});

it('watches a long confirmation without resubmitting proof on a stale read', async () => {
  vi.useFakeTimers();
  let reads = 0;
  const progress = vi.fn<(count: number) => void>();
  respond = (path, v) => {
    if (path === operations)
      return Response.json(
        { operation: { ...submitted, status: 'running', version: 1, tasks: [] }, replayed: false },
        { status: 202 }
      );
    if (path === experience) {
      ++reads;
      if (reads === 3)
        return {
          study,
          operations: [{ ...submitted, version: 3, status: 'running', tasks: recovered.slice(0, 1) }, saved],
        };
      if (reads === 4) return { study, operations: [{ ...submitted, version: 6 }, saved] };
    }
    return v;
  };
  const result = proveBatch(study, prepared, new AbortController().signal, progress);
  await advance(1);
  expect(posts[0].headers.get('Prefer')).toBe('respond-async');
  await advance(3 * 3500);
  expect(await result).toEqual(recovered);
  expect(progress.mock.calls.map((c) => c[0])).toEqual([0, 0, 1]);
  expect(writes()).toEqual([operations]);
});

it('submits only the remaining saved case through the coordinator after interruption', async () => {
  const previous = { ...submitted, status: 'failed', tasks: recovered.slice(0, 1) };
  respond = (path, value) => {
    if (path === experience) return { study, operations: [previous, saved], resumableProofs: prepared.slice(1) };
    if (path === operations) return { operation: { ...submitted, tasks: recovered.slice(1) } };
    return value;
  };
  await settle(() => app.rerender(view(drafts, study, false, previous.tasks)));
  expect(writes()).toEqual([]);
  expect(dom.container.textContent).toContain('1 of 2 tests verified');
  expect(find('suite-prepare')?.textContent).toBe('Verify remaining tests');
  await click('suite-prepare', true);
  expect(writes()).toEqual([operations, preview]);
  expect(posts[0].body).toEqual({
    revision: 7,
    command: { kind: 'prove', tasks: prepared.slice(1) },
    resumeFrom: previous.operationId,
  });
  expect(posts[0].headers.get('X-CAP-Request')).toBe('1');
  expect(posts[1].body.tasks).toMatchObject(recovered.map(({ proofId }) => ({ proofId })));
});

it('reviews the fresh case separately after cancellation retained the only requested proof', async () => {
  const previous = { ...submitted, status: 'cancelled', tasks: recovered.slice(0, 1) };
  respond = (path, value) => {
    if (path === experience) return { study, operations: [previous, saved] };
    if (path === operations)
      return { operation: { ...submitted, operationId: 'e'.repeat(64), tasks: recovered.slice(1) } };
    return value;
  };
  await settle(() => app.rerender(view(drafts, study, false, previous.tasks)));
  expect(writes()).toEqual([]);
  expect(dom.container.textContent).toContain('1 of 2 tests verified');
  expect(find('suite-prepare')?.textContent).toBe('Verify remaining tests');
  await click('suite-prepare', true);
  expect(posts.filter((post) => post.path === operations)).toHaveLength(1);
  expect(posts[0].body).toEqual({ revision: 7, command: { kind: 'prove', tasks: prepared.slice(1) } });
});

it('reconciles a lost response without another dispatch even when the journal initially lags', async () => {
  app.rerender(view(drafts, study, false, []));
  respond = (path, value) => {
    if (path === operations) throw new Error('lost');
    return value;
  };
  await click('suite-prepare', true);
  expect(find('suite-prepare')?.textContent).toBe('Check verification');
  await click();
  expect(writes()).toEqual([operations]);
  respond = (path, value) => (path === experience ? { study, operations: [submitted, saved] } : value);
  await click();
  expect(writes()).toEqual([operations, preview]);
});

it.each([0, 1])(
  'keeps a running proof and %i receipts seen after a lost POST across two empty reads',
  async (count) => {
    app.rerender(view(drafts, study, false, []));
    const running = { ...submitted, version: 3, status: 'running', tasks: recovered.slice(0, count) };
    let history: object[] = [saved];
    respond = (path, value) => {
      if (path === operations) throw new Error('Lost verification response');
      if (path === experience) return { study, operations: history };
      return value;
    };
    await click();
    history = [running, saved];
    await click();
    expect(find('suite-prepare')?.textContent).toBe('Check verification');
    history = [];
    await click();
    await click();
    expect(writes()).toEqual([operations]);
    for (const stale of [
      { ...running, version: 2, status: 'failed' },
      { ...running, operationId: 'b'.repeat(64), status: 'cancelled' },
      ...(count ? [{ ...running, status: 'failed', tasks: [] }] : []),
    ]) {
      history = [stale, saved];
      await click();
      expect(find('suite-prepare')?.textContent).toBe('Check verification');
      expect(writes()).toEqual([operations]);
      if (count) expect(dom.container.textContent).toContain(recovered[0].proofId);
    }
    history = [submitted, saved];
    await click();
    expect(writes()).toEqual([operations, preview]);
    expect(find('suite-confirm')).toBeDefined();
  }
);

it.each([0, 1])('pins an accepted claim and %i receipts across failure and stale manual checks', async (count) => {
  app.rerender(view(drafts, study, false, []));
  vi.useFakeTimers();
  const accepted = { ...submitted, version: count ? 1 : 3, status: 'running', tasks: [] };
  const partial = { ...accepted, version: 3, tasks: recovered.slice(0, count) };
  let reads = 0;
  respond = (path, value) => {
    if (path === operations) return Response.json({ operation: accepted, replayed: false }, { status: 202 });
    if (path !== experience) return value;
    if (++reads === 2 && count) return { study, operations: [partial, saved] };
    if (reads > 1) return new Response(null, { status: 503 });
    return value;
  };
  await act(async () => {
    button('suite-prepare').onClick();
    await vi.waitFor(() => expect(writes()).toEqual([operations]), { interval: 5 });
  });
  await advance(7000);
  if (count) expect(dom.container.textContent).toContain(recovered[0].proofId);
  for (const history of [
    [],
    [{ ...submitted, status: 'failed', version: 2 }],
    [{ ...submitted, status: 'failed', operationId: 'b'.repeat(64) }],
    ...(count ? [[{ ...submitted, status: 'cancelled', tasks: [] }]] : []),
    [],
  ]) {
    respond = (path, value) => (path === experience ? { study, operations: [...history, saved] } : value);
    await click();
    expect(find('suite-prepare')?.textContent).toBe('Check verification');
    expect(writes()).toEqual([operations]);
    if (count) expect(dom.container.textContent).toContain(recovered[0].proofId);
  }
  respond = (path, value) => (path === experience ? { study, operations: [submitted, saved] } : value);
  await click();
  expect(writes()).toEqual([operations, preview]);
  expect(find('suite-confirm')).toBeDefined();
});

it('rechecks a hung proof GET without relaunching verification', async () => {
  app.rerender(view(drafts, study, false, []));
  vi.useFakeTimers();
  const status = api + 'runs/1?';
  respond = (path, value) => (path.startsWith(status) ? new Promise<Response>(() => {}) : value);
  await act(async () => {
    button('suite-prepare').onClick();
    await vi.waitFor(() => expect(calls.some((p) => p.startsWith(status))).toBe(true), { interval: 5 });
  });
  await advance(120_000);
  expect(dom.container.textContent).toContain('Result unconfirmed');
  expect(writes()).toEqual([operations]);
  respond = (_path, value) => value;
  await click();
  expect(writes()).toEqual([operations, preview]);
});

it('preserves the submitted receipt while a second dispatch is uncertain', async () => {
  const partial = { ...submitted, status: 'reconcile', tasks: recovered.slice(0, 1) };
  app.rerender(view(drafts, study, false, []));
  respond = (path, value) => {
    if (path === operations) return { operation: partial };
    if (path === experience && writes().includes(operations)) return { study, operations: [partial, saved] };
    return value;
  };
  await click();
  await click();
  expect(dom.container.textContent).toContain('1 of 2 tests verified');
  expect(dom.container.textContent).toContain('No confirmed verification request for south');
  await click();
  expect(writes()).toEqual([operations]);
  expect(calls.filter((p) => p.startsWith(api + 'runs/1?'))).toHaveLength(1);
  expect(find('suite-confirm')).toBeUndefined();
});

it('retains a later pass when the first case failed without directing the user to a separate upload', async () => {
  app.rerender(view(drafts, study, false, []));
  respond = (path, value) =>
    path.startsWith(api + 'runs/1?')
      ? {
          ...value,
          studioVerified: false,
          result: 'FAILED',
          studioCorrectable: true,
          generateSummary: {
            ...(value.generateSummary as object),
            status: 'failed_proof',
            proofPassed: false,
            proofPoints: { weak: { status: 'fail' } },
          },
        }
      : value;
  await click();
  expect(writes()).toEqual([operations]);
  expect(dom.container.textContent).toContain('1 of 2 tests verified');
  expect(dom.container.textContent).toContain('north · The weak answer failed');
  expect(dom.container.textContent).not.toContain('Find previous uploads');
  expect(dom.container.textContent).toContain('Proof passed');
  expect(find('suite-prepare')).toBeUndefined();
  expect(find('suite-confirm')).toBeUndefined();
});

it.each(['passed_summary_only', 'summary_mismatch', 'unverified'])(
  'rechecks only unresolved results for %s',
  async (issue) => {
    respond = (path, value) =>
      path.startsWith(api + 'runs/1?')
        ? {
            ...value,
            studioVerified: false,
            proofIssue: issue === 'unverified' ? undefined : issue,
          }
        : value;
    await settle(() => app.rerender(view(drafts, study, false, recovered)));
    expect(dom.container.textContent).toContain('Result unconfirmed');
    if (issue === 'passed_summary_only') expect(dom.container.textContent).toContain('reporting did not finish');
    expect(dom.container.textContent).not.toContain('Find previous uploads');
    expect(writes()).toEqual([]);
    respond = (_path, value) => value;
    await click();
    expect(writes()).toEqual([preview]);
    expect(calls.filter((p) => p.startsWith(api + 'runs/2?'))).toHaveLength(1);
  }
);

it.each([
  { taskChecksum: release },
  { stagingId: prepared[1].stagingId },
  { proofId: recovered[1].proofId },
  { run: 2 },
])('rejects mismatched or duplicated saved proof %j', async (patch) => {
  await settle(() => app.rerender(view(drafts, study, false, [{ ...recovered[0], ...patch }, recovered[1]])));
  expect(dom.container.textContent).toContain('saved verification records do not match');
  await click();
  expect(writes()).toEqual([]);
  expect(calls.some((p) => p.startsWith(api + 'runs/'))).toBe(false);
  expect(find('suite-confirm')).toBeUndefined();
});

it.each(['draft', 'changed files', 'lost plan'])(
  'stops the prepared handoff on %s without another write',
  async (mode) => {
    await settle(() => app.rerender(view(drafts, study, false, recovered)));
    await click();
    respond = (path, value) => {
      if (mode === 'draft' && path === '/api/cc/draft/runs/72') return { ...value, changeId: 'different' };
      if (mode === 'changed files' && path === reviewPath()) {
        const change = value.change as { files: string[] };
        return { ...value, change: { ...change, files: change.files.filter((p) => !p.endsWith('weak.sh')) } };
      }
      if (mode === 'lost plan' && path.endsWith('/plan')) throw new Error('lost');
      return value;
    };
    await click('suite-confirm', true);
    expect(writes()).toEqual([
      preview,
      confirm,
      ...(mode === 'lost plan' ? ['/api/cc/change-sets/' + changeId + '/plan'] : []),
    ]);
    expect(find('suite-confirm')).toBeUndefined();
    expect(find('suite-prepare')).toBeUndefined();
    expect(find('adopt')).toBeUndefined();
  }
);

it.each([true, false])(
  'reopens only the exact draft after uploads have been consumed (matches %s)',
  async (matches) => {
    const { suiteChangeId } = await import('@/lib/studio-operations');
    changeId = await suiteChangeId(study, [...recovered].reverse());
    respond = (path, value) => {
      // A lost response was recovered only in memory before the draft consumed the uploads.
      if (path === experience) return { study, operations: [{ ...submitted, status: 'reconcile', tasks: [] }, saved] };
      if (path.startsWith(operations + '/')) return Response.json({}, { status: 404 });
      if (path === reviewPath()) {
        const detail = value.change as { files: string[] };
        return {
          ...value,
          change: {
            ...detail,
            note: 'by ' + kit.user + ': Add proven tasks for study forecast-study revision 7',
            files: matches ? detail.files : [...detail.files, 'evals/harbor/envs/prod/suites/other.yaml'],
          },
        };
      }
      return value;
    };
    // The manifest and study hashes finish asynchronously after the last GET.
    const recovery = vi.spyOn(await import('@/components/studio/StudioTaskAdoption'), 'recoverInstallation');
    try {
      await settle(() =>
        app.rerender(
          <MemoryRouter>
            <AgentSetup study={study} disabled={false} onSeal={vi.fn()} />
          </MemoryRouter>
        )
      );
      await act(async () => {
        await vi.waitFor(() => expect(recovery.mock.settledResults[0]?.type).toBe(matches ? 'fulfilled' : 'rejected'), {
          interval: 5,
        });
      });
    } finally {
      recovery.mockRestore();
    }
    if (matches) expect(find('adopt')?.textContent).toBe(changeId);
    else expect(dom.container.textContent).toContain('No new verification was requested');
    expect(calls.includes(reviewPath())).toBe(true);
    expect(calls.includes(manifestPath())).toBe(matches);
    expect(dom.container.textContent).not.toContain(previewText);
    expect(writes()).toEqual([]);
  }
);
