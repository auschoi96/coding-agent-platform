import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readSnapshot, snapshotYaml, SuiteGatewayRun } from '@/components/SuiteGatewayRun';
import { RollbackPartDialog } from '@/components/RollbackPartDialog';
import { KitContext } from '@/lib/kit';
import { SPEND_COUNTING_NOTE, type ActionConfirmCardData, type PrepareActionResponse } from '@app/shared/action-types';
import type { BenchmarkSuiteSummary } from '@app/shared/benchmark-types';
import type { ConfigView } from '@app/shared/cc-types';
import type { PartHistoryEntry } from '@app/shared/parts-types';
import { installTestDom, mountReact } from '../lib/test-dom';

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
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: { children: ReactNode }) => <section role="dialog">{children}</section>,
  DialogDescription: 'div',
  DialogFooter: 'div',
  DialogHeader: 'div',
  DialogTitle: 'h3',
  Empty: 'div',
  EmptyHeader: 'div',
  EmptyTitle: 'div',
  EmptyDescription: 'div',
  Label: 'label',
  Skeleton: 'div',
}));

const kit = {
  workspaceUrl: 'https://workspace.example',
  catalog: 'kit',
  target: 'prod',
  user: 'tester',
  kitFolder: '/kit',
  probeAppId: 'probe',
};
const scope = JSON.stringify([kit.workspaceUrl, kit.catalog, kit.target]);
const suite: BenchmarkSuiteSummary = {
  suitePath: 'envs/prod/suites/weights.yaml',
  suiteName: 'weights',
  group: 'targeted',
  isActiveDefault: false,
  isEditable: true,
  tasks: ['tasks/custom/one', 'tasks/custom/two'],
  unprovenTasks: [],
};
const current = 'a'.repeat(64);
// Only the last character distinguishes the two older configurations.
const first = 'b'.repeat(64);
const older = first.slice(0, -1) + 'c';
const archived = 'd'.repeat(64);
const codex = 'kit.cap_gateway.coding_codex';
const astra = 'kit.cap_gateway.coding_astra';
const configUrl = '/api/cc/config';
const historyUrl = '/api/cc/parts/history?partKind=';
const prepareUrl = '/api/cc/actions/prepare';
const previewUrl = '/api/cc/draft/quick-preview';
const verify = 'Verify settings and review cost';
const launch = 'Confirm & Launch';
const preview = 'Preview rollback diff';
const reference = (digest: string) =>
  `format: harnessops-gateway-v1\nworkspace: ${JSON.stringify(scope)}\ninputs: "${digest}"\n`;

function entry(treeInputs: string, changeId: string): PartHistoryEntry {
  return {
    treeInputs,
    changeId,
    baseInputs: current,
    treeRelease: 'e'.repeat(64),
    approvedBy: 'reviewer',
    approvedAt: null,
    note: null,
    isCurrent: false,
    snapshotReadable: true,
    differsFromCurrent: true,
    partSummary: changeId,
    hasInvisibleUnicode: false,
  };
}
const newerEntry = entry(first, 'newer-snapshot');
const olderEntry = entry(older, 'older-snapshot');
function history(
  currentDigest: string | null = current,
  entries = [newerEntry, olderEntry],
  partKind = 'coding_agent_config'
) {
  return { currentDigest, entries, partKind, partName: null, upgradeNote: null };
}

function config(service: string, models = [codex, astra]): ConfigView {
  return {
    updateTime: null,
    updatedUserId: null,
    specVersion: null,
    defaultAgent: 'CODING_AGENT_CLAUDE_CODE',
    agents: [
      {
        agent: 'CODING_AGENT_CODEX',
        source: 'model_services',
        location: null,
        defaults: { default_model: service },
        models,
      },
    ],
    mcpServers: [],
    skills: [],
    otherFields: [],
  };
}

function prepared(overrides: Partial<ActionConfirmCardData> = {}): PrepareActionResponse {
  const expires_at = '2099-01-01T00:00:00Z';
  return {
    confirm_token: 'test-only',
    confirm_token_id: 'test-id',
    expires_at,
    card: {
      action_name: 'launch_eval_run',
      job_key: 'cap_harbor_regression',
      target_resource: 'eval',
      suite: suite.suitePath,
      gateway_config_inputs: older,
      installed_inputs_digest: current,
      arms: [],
      attempts: 1,
      n_concurrent: 2,
      estimated_cost_usd: null,
      requires_unknown_cost_ack: true,
      unknown_cost_warning: null,
      params_sha256: 'f'.repeat(64),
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
      ...overrides,
    },
  };
}

function codexReview(service: typeof codex | typeof astra) {
  const override = service === astra;
  return prepared({
    job_key: 'cap_harbor_codex',
    gateway_config_inputs: current,
    studio_suite_key: 'a'.repeat(64),
    previous_suite_run_id: null,
    params_summary:
      `job=cap_harbor_codex suite=${suite.suitePath} gateway_config_inputs=${current} arms=current ` +
      'attempts=1 n_concurrent=2 est_cost=unknown ' +
      (override ? `model=openai/${astra} effort=high ` : '') +
      'studio_suite=' +
      'b'.repeat(64),
    spend_counting_note:
      SPEND_COUNTING_NOTE + (override ? ` Codex uses openai/${astra} with high reasoning effort.` : ''),
  });
}

type Node = ReturnType<typeof installTestDom>['container'];
let dom: ReturnType<typeof installTestDom>;
let mounted: ReturnType<typeof mountReact> | undefined;
const fetchMock = vi.fn<typeof fetch>();
function reply(json: unknown, status = 200) {
  fetchMock.mockResolvedValueOnce(Response.json(json, { status }));
}
function deferReply() {
  let finish!: (response: Response) => void;
  fetchMock.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      finish = resolve;
    })
  );
  return async (json: unknown) => {
    await act(async () => {
      finish(Response.json(json));
      await Promise.resolve();
    });
  };
}
function requests() {
  return fetchMock.mock.calls.map(([url, init]) => ({
    url: url instanceof Request ? url.url : String(url),
    method: init?.method ?? (url instanceof Request ? url.method : 'GET'),
    body: typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined,
  }));
}
const posts = () => requests().filter((r) => r.method !== 'GET');
function nodes(tag: string, root = dom.container): Node[] {
  return root.childNodes.flatMap((child) => {
    if (child.nodeType !== 1) return [];
    const node = child as Node;
    return [...(node.tagName === tag ? [node] : []), ...nodes(tag, node)];
  });
}
function props(node: Node) {
  const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'))!;
  return Object.getOwnPropertyDescriptor(node, key)!.value as {
    name?: string;
    value?: string | number;
    disabled?: boolean;
    checked?: boolean;
    onClick: () => void;
    onChange: (e: unknown) => void | Promise<void>;
  };
}
function button(text: string) {
  const matches = nodes('BUTTON').filter((n) => n.textContent.trim() === text);
  expect(matches, text).toHaveLength(1);
  return props(matches[0]);
}
async function click(text: string) {
  const control = button(text);
  expect(control.disabled, text).not.toBe(true);
  await act(async () => {
    control.onClick();
    await Promise.resolve();
  });
}
function select(label: string) {
  const node = nodes('SELECT').find((n) => n.closest('label')?.textContent.startsWith(label));
  expect(node, label).toBeDefined();
  return props(node!);
}
async function choose(value: string, label = 'Gateway configuration') {
  await act(async () => {
    await select(label).onChange({ target: { value } });
  });
}
async function importYaml(text: string) {
  const input = nodes('INPUT').find((n) => n.getAttribute('aria-label') === 'Open YAML reference')!;
  const target = { files: [new Blob([text])], value: 'gateway.yaml' };
  await act(async () => {
    await props(input).onChange({ target });
  });
  expect(target.value).toBe('');
}
function gateway(selected = suite, context = kit) {
  return (
    <KitContext.Provider value={context}>
      <SuiteGatewayRun suite={selected} />
    </KitContext.Provider>
  );
}
async function open(selected = suite) {
  mounted = mountReact(gateway(selected), dom.container);
  expect(requests()).toEqual([]);
  reply(history());
  await click('Test this suite');
  expect(requests()).toEqual([{ method: 'GET', url: historyUrl + 'coding_agent_config' }]);
}

async function openGuided() {
  reply(history());
  await act(async () => {
    mounted = mountReact(
      <KitContext.Provider value={kit}>
        <SuiteGatewayRun suite={suite} reviewedInputsDigest={current} />
      </KitContext.Provider>,
      dom.container
    );
    await Promise.resolve();
  });
  expect(requests()).toEqual([{ method: 'GET', url: historyUrl + 'coding_agent_config' }]);
}

beforeEach(() => {
  dom = installTestDom();
  fetchMock.mockReset().mockResolvedValue(Response.json({ error: 'Unplanned request' }, { status: 500 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
  dom.cleanup();
  vi.unstubAllGlobals();
  // Every scenario stops before launch, draft confirmation, approval or apply.
  for (const request of posts()) {
    expect(request.method).toBe('POST');
    expect([prepareUrl, previewUrl]).toContain(request.url);
  }
});

describe('Gateway snapshot references', () => {
  it('round trips the exact closed reference and accepts Windows line endings', () => {
    expect(snapshotYaml(scope, older)).toBe(reference(older));
    expect(readSnapshot(reference(older).replaceAll('\n', '\r\n'), scope)).toBe(older);
    expect(() => snapshotYaml(scope, 'short')).toThrow();
  });

  it.each([
    ['different workspace', reference(older).replace('workspace.example', 'other.example')],
    ['different catalog', reference(older).replace('kit', 'other')],
    ['different environment', reference(older).replace('prod', 'dev')],
    ['old schema', reference(older).replace('-v1', '-v0')],
    ['duplicate key', reference(older) + `inputs: "${first}"\n`],
    ['extra setting', reference(older) + 'attempts: 5\n'],
    ['multiple documents', reference(older) + '---\n' + reference(first)],
    ['non-hex digest', reference('z'.repeat(64))],
    ['digest prefix', reference(older.slice(0, 12))],
    ['unquoted value', reference(older).replace(`"${older}"`, older)],
  ])('rejects %s', (_, text) => {
    expect(() => readSnapshot(text, scope)).toThrow();
  });

  it('downloads only the selected reference and keeps the last selection on import errors', async () => {
    await open();
    await choose(older);
    const link = nodes('A')[0];
    expect(decodeURIComponent(link.getAttribute('href')!.split(',')[1])).toBe(reference(older));
    await importYaml(reference(first).replace('prod', 'dev'));
    expect(dom.container.textContent).toContain('this workspace and environment');
    expect(select('Gateway configuration').value).toBe(older);
    await importYaml('x'.repeat(4097));
    expect(dom.container.textContent).toContain('4 KB');
    expect(select('Gateway configuration').value).toBe(older);
    expect(requests()).toHaveLength(1);
  });
});

describe('Gateway cost review', () => {
  it('checks the published default only for guided Codex, refreshes it and keeps Claude independent', async () => {
    await openGuided();
    reply(config(astra));
    await choose('cap_harbor_codex', 'Coding agent');
    expect(requests().at(-1)).toEqual({ method: 'GET', url: configUrl });
    expect(dom.container.textContent).toContain('openai/' + astra);
    expect(dom.container.textContent).toContain('high reasoning effort');
    expect(dom.container.textContent).not.toContain(codex);
    reply(history());
    reply(config(codex));
    await click('Refresh');
    expect(dom.container.textContent).toContain('openai/' + codex);
    expect(dom.container.textContent).not.toContain('high reasoning effort');
    expect(dom.container.textContent).not.toContain(astra);
    await choose('cap_harbor_regression', 'Coding agent');
    expect(dom.container.textContent).toContain('anthropic/kit.cap_gateway.coding_default');
    expect(requests().filter((r) => r.url === configUrl)).toHaveLength(2);
    expect(posts()).toEqual([]);
  });

  it.each([
    ['missing', null, 200],
    ['denied', { error: 'private body' }, 403],
    ['malformed', { agents: {} }, 200],
    ['unlisted', config(astra, [codex]), 200],
    ['different catalog', config('other.cap_gateway.coding_astra', ['other.cap_gateway.coding_astra']), 200],
    ['ambiguous', { agents: [...config(astra).agents, ...config(codex).agents] }, 200],
  ] as const)('does not assume a model when the published Codex default is %s', async (_, body, status) => {
    await openGuided();
    reply(body, status);
    await choose('cap_harbor_codex', 'Coding agent');
    expect(dom.container.textContent).toContain('published Codex default is unavailable');
    expect(dom.container.textContent).not.toMatch(
      /coding_codex|coding_astra|\bSol\b|high reasoning effort|private body/
    );
    expect(button(verify).disabled).toBe(false);
    expect(posts()).toEqual([]);
  });

  it('discards a late Codex preview when the user switches back to Claude', async () => {
    await openGuided();
    const finish = deferReply();
    await choose('cap_harbor_codex', 'Coding agent');
    expect(dom.container.textContent).toContain('Checking the published Codex default');
    expect(dom.container.textContent).not.toContain(codex);
    await choose('cap_harbor_regression', 'Coding agent');
    await finish(config(astra));
    expect(dom.container.textContent).toContain('anthropic/kit.cap_gateway.coding_default');
    expect(dom.container.textContent).not.toContain(astra);
  });

  it.each([codex, astra] as const)(
    'shows the verified %s through guided review without requesting an override',
    async (service) => {
      await openGuided();
      expect(dom.container.textContent).toContain('anthropic/kit.cap_gateway.coding_default');
      reply(config(service));
      await choose('cap_harbor_codex', 'Coding agent');
      expect(dom.container.textContent).not.toContain('coding_default');
      expect(dom.container.textContent).toContain('openai/' + service);
      expect(posts()).toEqual([]);
      reply({ error: 'The selected agent’s default model does not match the required runner model.' }, 409);
      await click(verify);
      expect(dom.container.textContent).toContain('default model does not match');
      expect(dom.container.textContent).not.toContain('Confirm and start');
      expect(dom.container.textContent).not.toContain(service);
      reply(codexReview(service));
      await click(verify);
      expect(posts()).toHaveLength(2);
      expect(posts()[1].body).toEqual({
        action_name: 'launch_eval_run',
        studio_suite: true,
        params: {
          job_key: 'cap_harbor_codex',
          suite: suite.suitePath,
          gateway_config_inputs: current,
          attempts: 1,
          n_concurrent: 2,
          arms: [],
        },
      });
      expect(dom.container.textContent).toContain('Verified Codex model for this review openai/' + service);
      expect(dom.container.textContent.includes('high reasoning effort')).toBe(service === astra);
      expect(button('Confirm and start').disabled).toBe(true);
    }
  );

  it.each([
    [codex, astra],
    [astra, codex],
  ] as const)(
    'replaces a stale %s preview with the reviewed %s and reloads after cancellation',
    async (before, reviewed) => {
      await openGuided();
      reply(config(before));
      await choose('cap_harbor_codex', 'Coding agent');
      expect(dom.container.textContent).toContain('Published Codex default openai/' + before);
      reply(codexReview(reviewed));
      await click(verify);
      expect(dom.container.textContent).toContain('Verified Codex model for this review openai/' + reviewed);
      expect(dom.container.textContent).not.toContain(before);
      expect(dom.container.textContent.includes('high reasoning effort')).toBe(reviewed === astra);
      reply(null);
      await click('Cancel');
      expect(requests().at(-1)?.url).toBe(configUrl);
      expect(dom.container.textContent).toContain('published Codex default is unavailable');
      expect(dom.container.textContent).not.toMatch(/coding_codex|coding_astra|high reasoning effort/);
      expect(posts()).toHaveLength(1);
    }
  );

  it('keeps signed Astra visible during a rerun decision even when the config preview arrives late', async () => {
    await openGuided();
    const finish = deferReply();
    await choose('cap_harbor_codex', 'Coding agent');
    const reviewed = codexReview(astra);
    reviewed.card.previous_suite_run_id = '1234';
    reply(reviewed);
    await click(verify);
    await finish(config(codex));
    expect(dom.container.textContent).toContain('Verified Codex model for this review openai/' + astra);
    expect(dom.container.textContent).toContain('high reasoning effort');
    expect(dom.container.textContent).not.toContain(codex);
    await click('Review a new run');
    expect(dom.container.textContent).toContain(`Codex uses openai/${astra} with high reasoning effort.`);
    expect(button('Confirm and start').disabled).toBe(true);
  });

  it.each([
    { params_summary: '' },
    { params_summary: codexReview(codex).card.params_summary },
    { spend_counting_note: SPEND_COUNTING_NOTE },
    { params_summary: codexReview(astra).card.params_summary.replace('effort=high', 'effort=medium') },
    { params_summary: codexReview(astra).card.params_summary.replace(astra, 'other.cap_gateway.coding_astra') },
    { params_summary: codexReview(astra).card.params_summary.replace('effort=high', 'effort=high effort=high') },
    { spend_counting_note: codexReview(astra).card.spend_counting_note.replace(astra, codex) },
  ])('withholds a conflicting or incomplete guided Codex review %#', async (patch) => {
    await openGuided();
    reply(config(astra));
    await choose('cap_harbor_codex', 'Coding agent');
    const reviewed = codexReview(astra);
    reply({ ...reviewed, card: { ...reviewed.card, ...patch } });
    await click(verify);
    expect(dom.container.textContent).toContain('Refresh before trying again');
    expect(dom.container.textContent).not.toMatch(/coding_codex|coding_astra|high reasoning effort|Confirm and start/);
    expect(posts()).toHaveLength(1);
  });

  it('prepares only the selected suite and full digest, with no launch or cost acknowledgement on selection', async () => {
    await open();
    expect(dom.container.textContent).not.toContain('Required runner model');
    await choose(older);
    await choose('cap_harbor_codex', 'Coding agent');
    await choose('3', 'Attempts per task');
    expect(dom.container.textContent).toContain('6 planned trials');
    expect(requests()).toHaveLength(1);
    reply(prepared({ job_key: 'cap_harbor_codex', attempts: 3 }));
    await click(verify);
    expect(posts()).toEqual([
      {
        url: prepareUrl,
        method: 'POST',
        body: {
          action_name: 'launch_eval_run',
          params: {
            suite: suite.suitePath,
            job_key: 'cap_harbor_codex',
            arms: [],
            attempts: 3,
            n_concurrent: 2,
            gateway_config_inputs: older,
          },
        },
      },
    ]);
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get('X-CAP-Request')).toBe('1');
    expect(dom.container.textContent).toContain('Confirm Eval Launch (cap_harbor_codex)');
    expect(button(launch).disabled).toBe(true);
    expect(props(nodes('FIELDSET')[0]).disabled).toBe(true);
    await click('Cancel');
    expect(select('Gateway configuration').value).toBe(older);
    expect(posts()).toHaveLength(1);
  });

  it.each([
    { gateway_config_inputs: first },
    { installed_inputs_digest: first },
    { suite: 'suites/other.yaml' },
    { job_key: 'cap_harbor_codex' },
    { attempts: 2 },
    { arms: [{ name: 'extra' }] },
  ] as Partial<ActionConfirmCardData>[])('rejects a mismatched review %j', async (changed) => {
    await open();
    await choose(older);
    reply(prepared(changed));
    await click(verify);
    expect(dom.container.textContent).toContain('Refresh before trying again');
    expect(dom.container.textContent).not.toContain(launch);
    expect(posts()).toHaveLength(1);
  });

  it('keeps an imported snapshot after a stale-reference denial and retries only on request', async () => {
    await open();
    await importYaml(reference(archived));
    expect(posts()).toEqual([]);
    reply({ error: 'Snapshot is outside approved history.' }, 409);
    await click(verify);
    expect(dom.container.textContent).toContain('outside approved history');
    expect(dom.container.textContent).not.toContain(launch);
    expect(posts()).toHaveLength(1);
    reply(history(first, [olderEntry]));
    await click('Refresh');
    expect(select('Gateway configuration').value).toBe(archived);
    expect(posts()).toHaveLength(1);
    reply(prepared({ gateway_config_inputs: archived, installed_inputs_digest: first }));
    await click(verify);
    expect(posts()).toHaveLength(2);
    for (const post of posts()) expect(post.body).toMatchObject({ params: { gateway_config_inputs: archived } });
    expect(dom.container.textContent).toContain(launch);
  });

  it('keeps the YAML digest pinned when it was current on import and has since become historical', async () => {
    await open();
    await importYaml(reference(current));
    reply(history(first, [entry(current, 'previously-current')]));
    await click('Refresh');
    expect(posts()).toEqual([]);
    reply(prepared({ gateway_config_inputs: current, installed_inputs_digest: first }));
    await click(verify);
    expect(posts()[0].body).toMatchObject({ params: { gateway_config_inputs: current } });
  });

  it('does not accept a multi-suite review in place of the selected single suite', async () => {
    await open();
    await choose(older);
    reply(
      prepared({
        suites: [
          { role: 'value', suite: suite.suitePath },
          { role: 'guard', suite: 'suites/other.yaml' },
        ],
      })
    );
    await click(verify);
    expect(posts()).toHaveLength(1);
    expect(dom.container.textContent).not.toContain(launch);
  });

  it('disables review when refresh is denied and recovers on a successful read without changing the pinned digest', async () => {
    await open();
    await choose(older);
    reply({ error: 'Denied' }, 403);
    await click('Refresh');
    expect(dom.container.textContent).toContain('Couldn’t load');
    expect(button(verify).disabled).toBe(true);
    expect(button('Review Skills').disabled).toBe(true);
    expect(nodes('A')).toHaveLength(0);
    reply(history(first, []));
    await click('Refresh');
    expect(select('Gateway configuration').value).toBe(older);
    expect(button(verify).disabled).toBe(false);
    expect(posts()).toEqual([]);
  });

  it.each([{ tasks: [] }, { unprovenTasks: ['one'] }])('does not offer a proof bypass for %j', async (change) => {
    await open({ ...suite, ...change });
    expect(button(verify).disabled).toBe(true);
    expect(posts()).toEqual([]);
  });

  it('sends the current installed digest once on a double click and never retries a denial automatically', async () => {
    await open();
    reply({ error: 'Review denied' }, 403);
    const review = button(verify);
    await act(async () => {
      review.onClick();
      review.onClick();
      await Promise.resolve();
    });
    expect(dom.container.textContent).toContain('Review denied');
    expect(dom.container.textContent).not.toContain(launch);
    expect(posts()).toEqual([
      {
        method: 'POST',
        url: prepareUrl,
        body: {
          action_name: 'launch_eval_run',
          params: {
            suite: suite.suitePath,
            job_key: 'cap_harbor_regression',
            arms: [],
            attempts: 1,
            n_concurrent: 2,
            gateway_config_inputs: current,
          },
        },
      },
    ]);
    reply(prepared({ gateway_config_inputs: current }));
    await click(verify);
    expect(posts()).toHaveLength(2);
    expect(posts()[1]).toEqual(posts()[0]);
    expect(dom.container.textContent).toContain(launch);
  });

  it.each([null, 'invalid'])('blocks review and export when the installed digest is %j', async (digest) => {
    await open();
    reply(history(digest));
    await click('Refresh');
    await importYaml(reference(older));
    expect(button(verify).disabled).toBe(true);
    expect(button('Review Skills').disabled).toBe(true);
    expect(nodes('A')).toHaveLength(0);
    expect(posts()).toEqual([]);
  });

  it('drops a late review when the suite changes even if the suite name is the same', async () => {
    await open();
    await choose(older);
    const finish = deferReply();
    await click(verify);
    expect(button('Refresh').disabled).toBe(true);
    reply(history());
    const next = { ...suite, suitePath: 'suites/weights.yaml' };
    await act(async () => {
      mounted!.rerender(gateway(next));
      await Promise.resolve();
    });
    await finish(prepared());
    expect(dom.container.textContent).not.toContain(launch);
    expect(select('Gateway configuration').value).toBe('');
    reply(prepared({ suite: next.suitePath, gateway_config_inputs: current }));
    await click(verify);
    expect(posts()[1].body).toMatchObject({ params: { suite: next.suitePath, gateway_config_inputs: current } });
    expect(dom.container.textContent).toContain(launch);
  });

  it.each([
    { user: 'another' },
    { target: 'dev' },
    { catalog: 'different' },
    { workspaceUrl: 'https://other.example' },
  ])('cannot carry a prepared card into a changed context %j', async (context) => {
    await open();
    await choose(older);
    reply(prepared({ estimated_cost_usd: 1, requires_unknown_cost_ack: false }));
    await click(verify);
    expect(button(launch).disabled).toBe(false);
    reply(history());
    await act(async () => {
      mounted!.rerender(gateway(suite, { ...kit, ...context }));
      await Promise.resolve();
    });
    expect(dom.container.textContent).not.toContain(launch);
    expect(select('Gateway configuration').value).toBe('');
    expect(requests().at(-1)).toEqual({ method: 'GET', url: historyUrl + 'coding_agent_config' });
    expect(posts()).toHaveLength(1);
  });
});

describe('Rollback bound to the selected configuration', () => {
  const target = { partKind: 'skills', label: 'Skills' } as const;
  function rollback(snapshotDigest?: string) {
    return <RollbackPartDialog open onOpenChange={vi.fn()} target={target} snapshotDigest={snapshotDigest} />;
  }
  const radios = () =>
    nodes('INPUT')
      .map(props)
      .filter((input) => input.name === 'rollback-digest');

  it.each([
    ['Coding agents and defaults', 'coding_agent_config'],
    ['MCP tools', 'mcp_servers'],
    ['Skills', 'skills'],
  ])('reads the exact %s snapshot and requests only a dry preview, even on retry', async (label, partKind) => {
    await open();
    await choose(older);
    reply(history(current, [newerEntry, olderEntry], partKind));
    await click('Review ' + label);
    expect(requests().at(-1)).toEqual({ method: 'GET', url: historyUrl + partKind });
    expect(posts()).toEqual([]);
    expect(radios()).toMatchObject([{ value: older, checked: true }]);
    const dialog = nodes('SECTION').find((node) => node.getAttribute('role') === 'dialog')!;
    expect(dialog.textContent).not.toContain(newerEntry.changeId);
    expect(dialog.textContent).toContain(olderEntry.changeId);
    const id = nodes('INPUT').find((n) => n.getAttribute('aria-label') === 'Rollback Change ID')!;
    await act(async () => {
      await props(id).onChange({ target: { value: 'review-older' } });
    });
    const expected = {
      method: 'POST',
      url: previewUrl,
      body: { kind: 'rollback_part', changeId: 'review-older', partKind, targetDigest: older },
    };
    reply({ error: 'Preview denied', nextAction: 'Check access.' }, 403);
    await click(preview);
    expect(posts()).toEqual([expected]);
    expect(dom.container.textContent).toContain('Preview denied');
    expect(dom.container.textContent).not.toContain('Confirm & Draft Rollback');
    expect(new Headers(fetchMock.mock.calls[2][1]?.headers).get('X-CC-Action')).toBe('draft-quick-preview');
    reply({ changeId: 'review-older', summary: 'Review the selected snapshot', proposalToken: 'test-preview' });
    await click(preview);
    expect(dom.container.textContent).toContain('Confirm & Draft Rollback');
    await click('Back');
    expect(radios()).toMatchObject([{ value: older, checked: true }]);
    await click('Close');
    expect(select('Gateway configuration').value).toBe(older);
    expect(posts()).toEqual([expected, expected]);
  });

  it.each([
    ['missing', []],
    ['unreadable', [{ ...olderEntry, snapshotReadable: false }]],
    ['already installed', [{ ...olderEntry, isCurrent: true }]],
    ['unchanged', [{ ...olderEntry, differsFromCurrent: false }]],
  ] as [string, PartHistoryEntry[]][])(
    'never substitutes the first eligible digest when the requested one is %s',
    async (_, entries) => {
      await open();
      await importYaml(reference(older));
      reply(history(current, [newerEntry, ...entries], 'skills'));
      await click('Review Skills');
      expect(dom.container.textContent).toContain('already active or the snapshot is no longer available');
      expect(button(preview).disabled).toBe(true);
      expect(radios()).toHaveLength(0);
      expect(posts()).toEqual([]);
    }
  );

  it('does not fall back when rollback history is denied, and retries the original digest on reopen', async () => {
    await open();
    await choose(older);
    reply({ error: 'Part history denied' }, 403);
    await click('Review Skills');
    expect(dom.container.textContent).toContain('Part history denied');
    expect(button(preview).disabled).toBe(true);
    await click('Close');
    reply(history(current, [newerEntry, olderEntry], 'skills'));
    await click('Review Skills');
    expect(radios()).toMatchObject([{ value: older, checked: true }]);
    expect(posts()).toEqual([]);
  });

  it('ignores a late history response for the previous digest', async () => {
    const finish = deferReply();
    mounted = mountReact(rollback(first), dom.container);
    expect(button(preview).disabled).toBe(true);
    reply(history(current, [newerEntry, olderEntry], 'skills'));
    await act(async () => {
      mounted!.rerender(rollback(older));
      await Promise.resolve();
    });
    await finish(history(current, [newerEntry], 'skills'));
    expect(radios()).toMatchObject([{ value: older, checked: true }]);
    expect(posts()).toEqual([]);
  });

  it('retains ordinary history selection when no snapshot was specified', async () => {
    reply(history(current, [newerEntry, olderEntry], 'skills'));
    mounted = mountReact(rollback(), dom.container);
    await act(async () => {
      await Promise.resolve();
    });
    expect(radios()).toMatchObject([
      { value: first, checked: true },
      { value: older, checked: false },
    ]);
    expect(posts()).toEqual([]);
  });

  it('discards a late rollback preview when the dialog has rebound to another digest', async () => {
    reply(history(current, [newerEntry, olderEntry], 'skills'));
    mounted = mountReact(rollback(older), dom.container);
    await act(async () => {
      await Promise.resolve();
    });
    const finish = deferReply();
    await click(preview);
    expect(posts()[0].body).toMatchObject({ targetDigest: older });
    reply(history(current, [newerEntry, olderEntry], 'skills'));
    await act(async () => {
      mounted!.rerender(rollback(first));
      await Promise.resolve();
    });
    expect(radios()).toMatchObject([{ value: first, checked: true }]);
    await finish({ summary: 'Old review', changeId: 'old-change', proposalToken: 'test-old' });
    expect(dom.container.textContent).not.toContain('Confirm & Draft Rollback');
    expect(radios()).toMatchObject([{ value: first, checked: true }]);
  });
});
