import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SelectedSuite, SuiteLibrary } from '@/components/studio/SuiteLibrary';
import { KitContext } from '@/lib/kit';
import type { PrepareActionResponse } from '@app/shared/action-types';
import type { BenchmarkSuiteSummary, BenchmarkSuitesResponse } from '@app/shared/benchmark-types';
import type { ReviewedSuite, StudioSuiteVersion, StudioSuiteVersions } from '@app/shared/studio-suites';
import { installTestDom, mountReact } from '../../lib/test-dom';

vi.mock('@databricks/appkit-ui/js', () => ({ sql: {} }));
vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: 'div',
  AlertDescription: 'div',
  AlertTitle: 'div',
  Badge: 'span',
  Button: 'button',
  Card: 'div',
  CardContent: 'div',
  CardFooter: 'div',
  CardHeader: 'div',
  CardTitle: 'h3',
  Checkbox: ({ checked, onCheckedChange }: { checked: boolean; onCheckedChange: (value: boolean) => void }) => (
    <input type="checkbox" checked={checked} onChange={(e) => onCheckedChange(e.target.checked)} />
  ),
  Empty: 'div',
  EmptyHeader: 'div',
  EmptyTitle: 'div',
  EmptyDescription: 'div',
  Label: 'label',
  Skeleton: 'div',
}));

const kit = {
  workspaceUrl: 'https://example.invalid',
  workspaceId: '123',
  catalog: 'kit',
  target: 'prod',
  user: 'tester',
  kitFolder: '/kit',
  probeAppId: 'probe',
};
const suite: BenchmarkSuiteSummary = {
  suitePath: 'envs/prod/suites/charges.yaml',
  suiteName: 'charges',
  group: 'targeted',
  isActiveDefault: false,
  isEditable: true,
  tasks: ['tasks/reports/total'],
  unprovenTasks: [],
};
const task = {
  path: suite.tasks[0],
  checksum: 'a'.repeat(64),
  metricsDigest: null,
  graderDigest: 'b'.repeat(64),
  proof: 'matched',
  proofId: 'proven',
} as const;
const current: StudioSuiteVersion = {
  current: true,
  inputsDigest: '1'.repeat(64),
  versionDigest: '2'.repeat(64),
  metricsDigest: '3'.repeat(64),
  graderDigest: '4'.repeat(64),
  profileDigest: null,
  suiteDigest: '5'.repeat(64),
  metrics: [],
  taskVersions: [task],
  results: { count: 3, accepted: true, latest: '2026-12-01' },
};
const previous: StudioSuiteVersion = {
  ...current,
  current: false,
  versionDigest: '6'.repeat(64),
  inputsDigest: '7'.repeat(64),
  taskVersions: [{ ...task, checksum: '8'.repeat(64), proof: 'missing', proofId: null }],
  results: null,
};
const details: StudioSuiteVersions = {
  suiteUid: 'f'.repeat(64),
  reviewDigest: 'e'.repeat(64),
  scope: { workspaceId: kit.workspaceId, catalog: kit.catalog, target: kit.target, user: kit.user },
  suiteName: suite.suiteName,
  suitePath: suite.suitePath,
  versions: [current, previous],
  partialHistory: true,
  readiness: 'ready',
};
const listing: BenchmarkSuitesResponse = {
  activeEvalSuite: '',
  suites: [suite, { ...suite, suiteName: 'system', suitePath: 'suites/system.yaml', isEditable: false }],
  installInputsDigest: current.inputsDigest,
  customTasks: [
    {
      taskRepo: 'reports',
      taskSlug: 'total',
      taskName: 'reports/total',
      taskRelPath: task.path,
      taskChecksum: task.checksum,
      proofStatus: 'proven',
      oraclePassed: true,
      nopFailed: true,
      lastOracleAt: null,
      lastNopAt: null,
      suites: [suite.suitePath],
    },
  ],
  proofQueryError: null,
  problem: null,
};
const params = {
  job_key: 'cap_harbor_regression',
  suite: suite.suitePath,
  gateway_config_inputs: current.inputsDigest,
  arms: [],
  attempts: 1,
  n_concurrent: 2,
} as const;
const expires_at = '2099-01-01T00:00:00Z';
const prepared: PrepareActionResponse = {
  confirm_token: 'test',
  confirm_token_id: 'test-id',
  expires_at,
  card: {
    ...params,
    arms: [],
    action_name: 'launch_eval_run',
    installed_inputs_digest: current.inputsDigest,
    studio_suite_key: 'a'.repeat(64),
    previous_suite_run_id: null,
    target_resource: 'eval',
    estimated_cost_usd: null,
    requires_unknown_cost_ack: true,
    unknown_cost_warning: null,
    params_sha256: '9'.repeat(64),
    params_summary: 'Review',
    cost_basis_note: '',
    spend_counting_note: '',
    reason: null,
    target_part: null,
    clicked_by: kit.user,
    audit_notice: '',
    daily_spent_usd: 0,
    daily_cap_usd: 30,
    max_launch_usd: 15,
    has_invisible_unicode: false,
    expires_at,
  },
};
const root = '/api/cc/benchmarks/suites';
const versions = root + '/charges/versions';
const verify = versions + '?uid=' + details.suiteUid + '&review=' + details.reviewDigest;
const history = '/api/cc/parts/history?partKind=coding_agent_config';
const choose = 'Use in chat';
const review = 'Review run options';
const cost = 'Verify settings and review cost';
const start = 'Confirm and start';
const chooseSuite = vi.fn<(selection: ReviewedSuite) => void>();
const request = vi.fn<typeof fetch>();
const paths = () => request.mock.calls.map(([url]) => url);
const reply = (json: unknown) => request.mockResolvedValueOnce(Response.json(json));

let dom: ReturnType<typeof installTestDom>;
type Node = typeof dom.container;
let mounted: ReturnType<typeof mountReact> | undefined;
function nodes(tag: string, root = dom.container): Node[] {
  return root.childNodes.flatMap((child) => {
    if (child.nodeType !== 1) return [];
    const node = child as Node;
    return [...(node.tagName === tag ? [node] : []), ...nodes(tag, node)];
  });
}
function handlers(node: Node) {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'))!;
  return Reflect.get(node, key) as {
    type?: string;
    disabled?: boolean;
    onClick: () => void;
    onChange: (event: unknown) => void;
  };
}
function button(name: string) {
  const matches = nodes('BUTTON').filter((n) => n.textContent.trim().startsWith(name));
  expect(matches, name).toHaveLength(1);
  return handlers(matches[0]);
}
async function click(name: string) {
  const btn = button(name);
  expect(btn.disabled, name).not.toBe(true);
  await act(async () => {
    btn.onClick();
    await Promise.resolve();
  });
}
function library(context = kit, onChoose = chooseSuite) {
  return (
    <KitContext.Provider value={context}>
      <SuiteLibrary onChoose={onChoose} onClose={() => mounted?.unmount()} />
    </KitContext.Provider>
  );
}
async function open(data = details, installed = listing) {
  reply(installed);
  mounted = mountReact(library(), dom.container);
  await act(async () => {
    await Promise.resolve();
  });
  reply(data);
  await click('Charges');
  expect(paths()).toEqual([root, versions]);
}
async function options(currentDigest = current.inputsDigest) {
  await open();
  reply({ ...details, versions: [current] });
  reply({ currentDigest, entries: [] });
  await click(review);
  expect(paths()).toEqual([root, versions, verify, history]);
}

beforeEach(() => {
  dom = installTestDom();
  chooseSuite.mockReset();
  request.mockReset().mockRejectedValue(new Error('Unexpected request'));
  vi.stubGlobal('fetch', request);
});
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  dom.cleanup();
  vi.unstubAllGlobals();
  for (const [url, init] of request.mock.calls) {
    if (init?.method && init.method !== 'GET') {
      expect(url).toBe('/api/cc/actions/prepare');
      expect(init.method).toBe('POST');
      expect(typeof init.body === 'string' && JSON.parse(init.body)).toEqual({
        action_name: 'launch_eval_run',
        studio_suite: true,
        params,
      });
    }
  }
});

it('distinguishes an installed suite that cannot be reused from an empty library', async () => {
  reply({ ...listing, suites: [{ ...suite, isEditable: false }] });
  await act(async () => {
    mounted = mountReact(library(), dom.container);
    await Promise.resolve();
  });
  expect(dom.container.textContent).not.toContain('No saved custom suites');
  expect(button('Charges').disabled).toBe(true);
  expect(dom.container.textContent).toContain('Unavailable for reuse');
  expect(paths()).toEqual([root]);
});

it.each(['changed', 'unavailable', 'quarantined', 'unknown'] as const)(
  'does not call a selection verified after its recheck is %s',
  async (outcome) => {
    await open();
    reply({ ...details, versions: [current] });
    await click(choose);
    const clear = vi.fn();
    mounted!.rerender(
      <KitContext.Provider value={kit}>
        <SelectedSuite selected={chooseSuite.mock.calls[0][0]} onClear={clear} />
      </KitContext.Provider>
    );
    expect(dom.container.textContent).toContain('1 selected case');
    reply({
      ...listing,
      ...(outcome === 'changed' && { installInputsDigest: previous.inputsDigest }),
      ...(outcome === 'unavailable' && { suites: [{ ...suite, isEditable: false }] }),
    });
    if (outcome === 'quarantined' || outcome === 'unknown')
      reply({ ...details, versions: [current], readiness: outcome });
    await click(review);
    expect(dom.container.textContent).not.toMatch(/verified case|Verify settings and review cost/);
    expect(dom.container.textContent).toMatch(
      outcome === 'quarantined'
        ? /under review/
        : outcome === 'unknown'
          ? /quality check is unavailable/i
          : /couldn’t verify/i
    );
    await click('Remove from chat');
    expect(clear).toHaveBeenCalledOnce();
    expect(paths().includes(history)).toBe(false);
  }
);

it('allows clearing a selection from a different account without displaying or querying its cases', async () => {
  await open();
  reply({ ...details, versions: [current] });
  await click(choose);
  const clear = vi.fn();
  mounted!.rerender(
    <KitContext.Provider value={{ ...kit, user: 'other' }}>
      <SelectedSuite selected={chooseSuite.mock.calls[0][0]} onClear={clear} />
    </KitContext.Provider>
  );
  expect(dom.container.textContent).not.toMatch(/Charges|Cases and scoring|Review run options/);
  await click('Remove from chat');
  expect(clear).toHaveBeenCalledOnce();
  expect(paths()).toEqual([root, versions, verify]);
});

it('filters installed custom suites by task and shows matching evidence only for the selected version', async () => {
  await open();
  const search = (value: string) => act(() => handlers(nodes('INPUT')[0]).onChange({ target: { value } }));
  expect(dom.container.textContent).not.toContain('System');
  search('REPORTS/total');
  expect(dom.container.textContent).toContain('3 recorded results');
  expect(dom.container.textContent).toContain('Only part of the history');
  act(() => handlers(nodes('SELECT')[0]).onChange({ target: { value: previous.versionDigest } }));
  expect(dom.container.textContent).toContain('1 changed');
  expect(dom.container.textContent).toContain('Proof missing');
  expect(dom.container.textContent).not.toContain('3 recorded results');
  expect(dom.container.textContent).not.toContain(choose);
  expect(dom.container.textContent).not.toContain(review);
  search('unknown');
  expect(dom.container.textContent).toContain('No matching suites.');
  expect(paths()).toEqual([root, versions]);
});

it('hands off only the exact current version after a read-only recheck', async () => {
  await open();
  expect(chooseSuite).not.toHaveBeenCalled();
  reply({ ...details, versions: [current] });
  await click(choose);
  expect(paths()).toEqual([root, versions, verify]);
  expect(request.mock.calls[2][1]?.cache).toBe('no-store');
  expect(chooseSuite).toHaveBeenCalledExactlyOnceWith({
    suiteName: suite.suiteName,
    suitePath: suite.suitePath,
    tasks: suite.tasks,
    scope: details.scope,
    suiteUid: details.suiteUid,
    reviewDigest: details.reviewDigest,
    versionDigest: current.versionDigest,
    inputsDigest: current.inputsDigest,
    suiteDigest: current.suiteDigest,
    profileDigest: current.profileDigest,
    metricsDigest: current.metricsDigest,
    graderDigest: current.graderDigest,
    metrics: current.metrics,
    taskVersions: current.taskVersions,
  });
});

it.each(['unproven', 'unknown', 'quarantined'] as const)('blocks reuse when readiness is %s', async (readiness) => {
  await open({ ...details, readiness });
  expect(dom.container.textContent).not.toContain(choose);
  expect(dom.container.textContent).not.toContain(review);
});

it('requires the same proven task in the installed listing and the receipt', async () => {
  await open(details, {
    ...listing,
    customTasks: [{ ...listing.customTasks[0], taskChecksum: previous.taskVersions[0].checksum }],
  });
  expect(dom.container.textContent).not.toContain(choose);
  expect(dom.container.textContent).not.toContain(review);
});

it.each([
  { readiness: 'quarantined' },
  { suiteUid: '0'.repeat(64) },
  { reviewDigest: '0'.repeat(64) },
  { scope: { ...details.scope, user: 'another' } },
  { versions: [current, previous] },
  { versions: [{ ...current, taskVersions: [{ ...task, graderDigest: 'c'.repeat(64) }] }] },
  { versions: [{ ...current, inputsDigest: previous.inputsDigest }] },
  { versions: [{ ...current, taskVersions: [{ ...task, proofId: 'other' }] }] },
])('stops on drift during the last read %j', async (change) => {
  await open();
  reply({ ...details, versions: [current], ...change });
  await click(choose);
  expect(dom.container.textContent).toContain('Refresh library');
  expect(chooseSuite).not.toHaveBeenCalled();
  expect(paths()).toEqual([root, versions, verify]);
});

it.each([{ user: 'other' }, { workspaceId: '234' }, { target: 'test' }, { catalog: 'other' }])(
  'rejects mismatched scope %j before showing receipts',
  async (mismatch) => {
    await open({ ...details, scope: { ...details.scope, ...mismatch } });
    expect(dom.container.textContent).toContain('Refresh library');
    expect(dom.container.textContent).not.toContain('Proof receipt matches');
    expect(dom.container.textContent).not.toContain(choose);
    expect(dom.container.textContent).not.toContain(review);
  }
);

it('never displays success for a missing proof identifier', async () => {
  await open({ ...details, versions: [{ ...current, taskVersions: [{ ...task, proofId: null }] }] });
  expect(dom.container.textContent).toContain('Refresh library');
  expect(dom.container.textContent).not.toContain('Proof receipt matches');
});

it('shows a refresh action for malformed version details before rendering proof', async () => {
  await open({ ...details, versions: [{ ...current, taskVersions: [{ ...task, checksum: '' }] }] });
  expect(dom.container.textContent).toContain('Refresh library');
  expect(dom.container.textContent).not.toContain(choose);
  expect(dom.container.textContent).not.toContain(review);
});

it('blocks reuse when the scored task set is unresolved', async () => {
  await open({ ...details, versions: [{ ...current, suiteDigest: null, results: null }] });
  expect(dom.container.textContent).toContain('Reuse is paused');
  expect(dom.container.textContent).not.toContain(choose);
  expect(dom.container.textContent).not.toContain(review);
});

it('rejects ambiguous task matches in the listing', async () => {
  await open(details, { ...listing, customTasks: [...listing.customTasks, ...listing.customTasks] });
  expect(dom.container.textContent).not.toContain(choose);
  expect(dom.container.textContent).not.toContain(review);
});

it('checks the latest unsaved work before switching chats after a slow suite recheck', async () => {
  await open();
  let finish!: (response: Response) => void;
  request.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      finish = resolve;
    })
  );
  await click(choose);
  const guardEdits = vi.fn<(selection: ReviewedSuite) => void>();
  mounted!.rerender(library(kit, guardEdits));
  await act(async () => {
    finish(Response.json({ ...details, versions: [current] }));
    await Promise.resolve();
  });
  expect(chooseSuite).not.toHaveBeenCalled();
  expect(guardEdits).toHaveBeenCalledOnce();
  expect(paths()).toEqual([root, versions, verify]);
});

it('drops an in-flight selection when changing workspace', async () => {
  await open();
  let finish!: (r: Response) => void;
  request.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      finish = resolve;
    })
  );
  await click(choose);
  expect(button(choose).disabled).toBe(true);
  reply(listing);
  await act(async () => {
    mounted!.rerender(library({ ...kit, workspaceUrl: 'https://other.invalid' }));
    await Promise.resolve();
  });
  expect(request.mock.calls[2][1]?.signal?.aborted).toBe(true);
  await act(async () => {
    finish(Response.json(details));
    await Promise.resolve();
  });
  expect(chooseSuite).not.toHaveBeenCalled();
  expect(dom.container.textContent).not.toContain(review);
});

it('blocks cost review if the settings moved after suite review', async () => {
  await options(previous.inputsDigest);
  expect(dom.container.textContent).toContain('installed settings changed');
  expect(dom.container.textContent).not.toContain(cost);
});

it('uses the reviewed installation without a settings picker, then requires explicit review and acknowledgement', async () => {
  await options();
  expect(dom.container.textContent).toContain('Evaluate with the current settings');
  expect(dom.container.textContent).not.toMatch(/Test this suite|Gateway configuration|YAML|rollback/i);
  expect(dom.container.textContent).not.toContain(start);
  reply(prepared);
  await click(cost);
  expect(paths()).toEqual([root, versions, verify, history, '/api/cc/actions/prepare']);
  expect(dom.container.textContent).toContain('Review the cost before starting');
  expect(dom.container.textContent).toContain('Unknown cost');
  expect(button(start).disabled).toBe(true);
  const checkbox = nodes('INPUT').find((n) => handlers(n).type === 'checkbox')!;
  act(() => handlers(checkbox).onChange({ target: { checked: true } }));
  expect(button(start).disabled).toBe(false);
  await click('Cancel');
  expect(dom.container.textContent).not.toContain(start);
  expect(paths()).toHaveLength(5);
});

it.each([
  { studio_suite_key: undefined },
  { previous_suite_run_id: undefined },
  { n_concurrent: 3 },
  { requires_unknown_cost_ack: false },
  { estimated_cost_usd: -1, requires_unknown_cost_ack: false },
])('refuses a changed broker review before confirmation %j', async (patch) => {
  await options();
  reply({ ...prepared, card: { ...prepared.card, ...patch } });
  await click(cost);
  expect(dom.container.textContent).toContain('Refresh before trying again');
  expect(dom.container.textContent).not.toContain(start);
});

it('requires a deliberate new review after a prior launch, with fresh cost consent', async () => {
  await options();
  reply({ ...prepared, card: { ...prepared.card, previous_suite_run_id: '12345' } });
  await click(cost);
  expect(dom.container.textContent).toContain('already started run 12345');
  expect(dom.container.textContent).not.toContain(start);
  await click('Review a new run');
  expect(button(start).disabled).toBe(true);
  expect(paths()).toHaveLength(5);
});
