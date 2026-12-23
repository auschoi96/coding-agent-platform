import path from 'node:path';
import { act, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}>{children}</div>
  ),
  AlertDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Badge: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <span data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}>{children}</span>
  ),
  Button: ({
    children,
    onClick,
    disabled,
    ...rest
  }: {
    children?: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    [k: string]: unknown;
  }) => (
    <button
      type="button"
      disabled={Boolean(disabled)}
      aria-label={typeof rest['aria-label'] === 'string' ? rest['aria-label'] : undefined}
      onClick={onClick}
    >
      {children}
    </button>
  ),
  Card: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Checkbox: ({
    id,
    checked,
    onCheckedChange,
  }: {
    id?: string;
    checked?: boolean;
    onCheckedChange?: (v: boolean) => void;
  }) => <input id={id} type="checkbox" checked={Boolean(checked)} onChange={() => onCheckedChange?.(!checked)} />,
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Label: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
  Skeleton: () => <div>Loading…</div>,
}));

import { installTestDom, mountReact } from '../lib/test-dom';
import { MeasureCandidateModal, type MeasureCandidateTarget } from '@/components/MeasureCandidateModal';

interface AppActionsEnvLike {
  allowEvalLaunchRaw?: string;
  maxLaunchUsdRaw?: string;
  dailyUsdCapRaw?: string;
}

type SqlRunnerLike = (statement: string, params?: Record<string, string>) => Promise<Array<Array<unknown>>>;
type ApiCallLike = (
  method: string,
  apiPath: string,
  query?: Record<string, string>,
  body?: unknown
) => Promise<unknown>;
type AsUserLike = <T>(req: unknown, fn: () => Promise<T>) => Promise<T>;

interface RealActionServerModules {
  ActionConfirmStore: new () => unknown;
  registerActionRoutes: (
    app: unknown,
    asUser: AsUserLike,
    env: Record<string, string>,
    deps: {
      confirmStore: unknown;
      spApiCall: ApiCallLike;
      oboApiCall?: ApiCallLike;
      oboRunSql: SqlRunnerLike;
      actionsEnv: () => AppActionsEnvLike;
      repoRoot: string;
    }
  ) => void;
}

const REPO_ROOT = path.resolve(process.cwd(), '../../..');
const SERVER_ACTIONS_DIR = path.resolve(process.cwd(), 'server/actions');

async function loadRealActionServerModules(): Promise<RealActionServerModules> {
  // Load real server route handlers dynamically so tsconfig.client.json does not compile server/ under erasableSyntaxOnly.
  const confirmUrl = path.join(SERVER_ACTIONS_DIR, 'confirm.ts');
  const routesUrl = path.join(SERVER_ACTIONS_DIR, 'routes.ts');
  const confirmMod = (await import(/* @vite-ignore */ confirmUrl)) as {
    ActionConfirmStore: RealActionServerModules['ActionConfirmStore'];
  };
  const routesMod = (await import(/* @vite-ignore */ routesUrl)) as {
    registerActionRoutes: RealActionServerModules['registerActionRoutes'];
  };
  return {
    ActionConfirmStore: confirmMod.ActionConfirmStore,
    registerActionRoutes: routesMod.registerActionRoutes,
  };
}

const EVAL_APP_ID = '11111111-2222-3333-4444-555555555555';

const TEST_ENV = {
  catalog: 'cap_cat',
  kitFolder: '/Workspace/kit',
  target: 'prod',
  probeAppId: 'probe-1',
  evalAppId: EVAL_APP_ID,
  workspaceUrl: 'https://workspace.example.invalid',
  warehouse: 'wh-1',
  workspaceId: '7474655965767547',
};

const PRICED_YAML = [
  'claude-sonnet-5-5:',
  '  input: 4.2965',
  '  cache_read: 0.1190',
  '  output: 10.8822',
  '  kind: list',
  '  source: "Databricks list rate"',
].join('\n');

interface DomLike {
  nodeType: number;
  tagName?: string;
  childNodes?: DomLike[];
  textContent?: string;
  getAttribute?: (name: string) => string | null;
}

function findElements(root: DomLike, pred: (el: DomLike) => boolean): DomLike[] {
  const out: DomLike[] = [];
  const walk = (node: DomLike | undefined) => {
    if (!node) return;
    if (node.nodeType === 1 && pred(node)) out.push(node);
    for (const child of node.childNodes ?? []) walk(child);
  };
  walk(root);
  return out;
}

function findButton(root: DomLike, labelIncludes: string): DomLike {
  const hits = findElements(root, (el) => el.tagName === 'BUTTON' && (el.textContent ?? '').includes(labelIncludes));
  if (hits.length === 0) {
    throw new Error(`Button containing ${JSON.stringify(labelIncludes)} not found`);
  }
  return hits[0];
}

function reactPropsOf(el: DomLike): Record<string, unknown> {
  const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
  const found: unknown = entry ? entry[1] : undefined;
  return found && typeof found === 'object' ? (found as Record<string, unknown>) : {};
}

function isBtnDisabled(btn: DomLike): boolean {
  return Boolean(reactPropsOf(btn).disabled);
}

function clickEl(el: DomLike): void {
  const onClick = reactPropsOf(el).onClick as (() => void) | undefined;
  if (!onClick) throw new Error('Element has no React onClick handler');
  onClick();
}

function changeInputValue(el: DomLike, value: string): void {
  const onChange = reactPropsOf(el).onChange as ((e: unknown) => void) | undefined;
  if (!onChange) throw new Error('Input has no React onChange handler');
  onChange({ target: { value } });
}

interface RealBrokerHarnessOpts {
  actionsEnv?: () => AppActionsEnvLike;
  isApprover?: boolean;
  dailySpentUsd?: number;
  pricesYaml?: string | null;
  activeRuns?: Array<Record<string, unknown>> | Array<Array<Record<string, unknown>>>;
  modelDestinations?: Record<string, string[]>;
  codingAgentConfigJson?: string | null;
  runNowRunId?: string;
  runNowHandler?: (callIndex: number, body: Record<string, unknown>) => Promise<unknown>;
  suitesList?: Array<Record<string, unknown>>;
  profilesByPath?: Record<string, string>;
  costPreviewUsd?: number;
}

const DEFAULT_APPLIED_CONFIG_JSON = JSON.stringify({
  default_agent: 'CODING_AGENT_CLAUDE_CODE',
  enabled_agents: [
    {
      agent: 'CODING_AGENT_CLAUDE_CODE',
      config: {
        models: {
          model_services: [
            'cap_cat.cap_gateway.coding_default',
            'cap_cat.cap_gateway.coding_opus',
            'cap_cat.cap_gateway.coding_fast',
          ],
        },
        default_models: {
          default_model: 'cap_cat.cap_gateway.coding_opus',
        },
      },
    },
    {
      agent: 'CODING_AGENT_CODEX',
      config: {
        models: {
          model_services: ['cap_cat.cap_gateway.coding_codex'],
        },
        default_models: {
          default_model: 'cap_cat.cap_gateway.coding_codex',
        },
      },
    },
  ],
});

type RouteHandler = (req: unknown, res: unknown) => unknown;

async function mountRealBrokerFetch(opts: RealBrokerHarnessOpts = {}) {
  const { ActionConfirmStore, registerActionRoutes } = await loadRealActionServerModules();
  const routes = new Map<string, RouteHandler>();
  const appStub = {
    get: (p: string, h: RouteHandler) => {
      routes.set(`GET ${p}`, h);
    },
    post: (p: string, h: RouteHandler) => {
      routes.set(`POST ${p}`, h);
    },
  };

  const auditInserts: Array<{ sql: string; params: Record<string, string> }> = [];
  const runNowCalls: Array<Record<string, unknown>> = [];
  const fetchedRequests: Array<{ method: string; url: string; body: unknown }> = [];

  let activeRunsCallIdx = 0;
  const resolveActiveRuns = (): Array<Record<string, unknown>> => {
    if (!opts.activeRuns) return [];
    if (Array.isArray(opts.activeRuns[0])) {
      const seq = opts.activeRuns as Array<Array<Record<string, unknown>>>;
      const hit = seq[Math.min(activeRunsCallIdx, seq.length - 1)] ?? [];
      activeRunsCallIdx += 1;
      return hit;
    }
    return opts.activeRuns as Array<Record<string, unknown>>;
  };

  const oboApiCall: ApiCallLike = vi.fn<ApiCallLike>((method, apiPath) => {
    if (method === 'GET' && apiPath === '/api/2.0/workspace/export') {
      return Promise.resolve({
        content: Buffer.from(
          JSON.stringify({
            environment: 'prod',
            release: 'a'.repeat(64),
            status: 'finished',
            inputs_digest: 'b'.repeat(64),
          }),
          'utf8'
        ).toString('base64'),
      });
    }
    return Promise.reject(Object.assign(new Error(`Unexpected OBO API call: ${method} ${apiPath}`), { status: 404 }));
  });

  const spApiCall: ApiCallLike = vi.fn<ApiCallLike>((method, apiPath, query, body) => {
    if (method === 'GET' && apiPath === '/api/2.0/workspace/export') {
      return Promise.reject(Object.assign(new Error('PERMISSION_DENIED'), { status: 403 }));
    }
    if (method === 'GET' && apiPath.startsWith('/api/2.1/unity-catalog/model-services/')) {
      const fqn = decodeURIComponent(apiPath.slice('/api/2.1/unity-catalog/model-services/'.length));
      const destMap: Record<string, string> = {
        'cap_cat.cap_gateway.coding_default': 'models/claude-sonnet-5-5',
        'cap_cat.cap_gateway.coding_fast': 'models/unpriced-fast-model',
        ...(opts.modelDestinations
          ? Object.fromEntries(Object.entries(opts.modelDestinations).map(([k, v]) => [k, v[0] ?? '']))
          : {}),
      };
      const dest = destMap[fqn];
      if (!dest) {
        return Promise.reject(
          Object.assign(new Error('RESOURCE_DOES_NOT_EXIST'), { errorCode: 'RESOURCE_DOES_NOT_EXIST' })
        );
      }
      return Promise.resolve({ config: { routing: { destinations: [{ name: dest }] } } });
    }
    if (method === 'GET' && apiPath === '/api/2.2/jobs/list') {
      return Promise.resolve({ jobs: [{ job_id: 799899133131954, settings: { name: 'cap-harbor-regression' } }] });
    }
    if (method === 'GET' && apiPath === '/api/2.2/jobs/get') {
      return Promise.resolve({
        job_id: Number(query?.job_id ?? 799899133131954),
        settings: {
          name: 'cap-harbor-regression',
          run_as: { service_principal_name: EVAL_APP_ID },
        },
      });
    }
    if (method === 'GET' && apiPath === '/api/2.2/jobs/runs/list') {
      return Promise.resolve({ runs: resolveActiveRuns() });
    }
    if (method === 'POST' && apiPath === '/api/2.2/jobs/run-now') {
      const rec = (body ?? {}) as Record<string, unknown>;
      runNowCalls.push(rec);
      if (opts.runNowHandler) {
        return opts.runNowHandler(runNowCalls.length - 1, rec);
      }
      return Promise.resolve({ run_id: opts.runNowRunId ?? '987654321' });
    }
    if (method === 'POST' && apiPath === '/api/2.2/jobs/runs/cancel') {
      return Promise.resolve({});
    }
    return Promise.resolve({});
  });

  const oboRunSql: SqlRunnerLike = vi.fn<SqlRunnerLike>((statement, params = {}) => {
    if (statement.includes('SELECT current_user()')) return Promise.resolve([['approver@example.com']]);
    if (statement.includes('is_account_group_member')) {
      return Promise.resolve([[opts.isApprover === false ? 'false' : 'true']]);
    }
    if (statement.includes('read_files(') && statement.includes('prices.yaml')) {
      if (opts.pricesYaml === null) return Promise.reject(new Error('PATH_NOT_FOUND'));
      return Promise.resolve([[opts.pricesYaml ?? PRICED_YAML]]);
    }
    if (statement.includes('read_files(') && statement.includes('coding-agent-config.json')) {
      if (opts.codingAgentConfigJson === null) return Promise.reject(new Error('PATH_NOT_FOUND'));
      return Promise.resolve([[opts.codingAgentConfigJson ?? DEFAULT_APPLIED_CONFIG_JSON]]);
    }
    if (statement.includes('read_files(') && statement.includes('kill-switch.json')) {
      return Promise.resolve([[JSON.stringify({ killed_model_services: [] })]]);
    }
    if (statement.includes('read_files(') && statement.includes('.profile.yaml') && opts.profilesByPath) {
      for (const [k, v] of Object.entries(opts.profilesByPath)) {
        if (statement.includes(k)) return Promise.resolve([[v]]);
      }
      return Promise.resolve([]);
    }
    if (statement.includes('COALESCE(SUM(')) {
      return Promise.resolve([[String(opts.dailySpentUsd ?? 0)]]);
    }
    if (statement.includes('INSERT INTO')) {
      auditInserts.push({ sql: statement, params });
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  });

  const asUser: AsUserLike = (_req, fn) => fn();
  registerActionRoutes(appStub, asUser, TEST_ENV, {
    confirmStore: new ActionConfirmStore(),
    spApiCall,
    oboApiCall,
    oboRunSql,
    actionsEnv:
      opts.actionsEnv ??
      (() => ({
        allowEvalLaunchRaw: 'true',
        maxLaunchUsdRaw: '15',
        dailyUsdCapRaw: '30',
      })),
    repoRoot: REPO_ROOT,
  });

  const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const parsedBody: unknown = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
    fetchedRequests.push({ method, url, body: parsedBody });

    if (url.startsWith('/api/cc/benchmarks/cost-preview')) {
      if (typeof opts.costPreviewUsd === 'number') {
        const usd = opts.costPreviewUsd;
        return new Response(
          JSON.stringify({
            preview: {
              known: true,
              estimated_median_usd: usd,
              estimated_p75_usd: Math.round(usd * 1.25 * 100) / 100,
              per_trial_median_usd: Math.round((usd / 10) * 1000) / 1000,
              display: `$${usd.toFixed(2)}`,
              reason: '',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          preview: {
            known: false,
            estimated_median_usd: null,
            estimated_p75_usd: null,
            display: 'unknown',
            reason: 'unpriced',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url.startsWith('/api/cc/benchmarks/suites')) {
      return new Response(JSON.stringify({ suites: opts.suitesList ?? [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const handler = routes.get(`${method} ${url}`);
    if (!handler) {
      return new Response(JSON.stringify({ error: `No route for ${method} ${url}` }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const rawHeaders = new Map<string, string>();
    const initHeaders = init?.headers;
    if (initHeaders && typeof initHeaders === 'object' && !Array.isArray(initHeaders)) {
      for (const [k, v] of Object.entries(initHeaders as Record<string, string>)) {
        rawHeaders.set(k.toLowerCase(), v);
      }
    }
    const req = {
      method,
      path: url,
      body: parsedBody,
      header: (name: string) => rawHeaders.get(name.toLowerCase()),
      is: (mime: string) => (rawHeaders.get('content-type') ?? '').toLowerCase().includes(mime.toLowerCase()),
    };

    let resStatus = 200;
    let resBody: unknown = null;
    const res = {
      status(code: number) {
        resStatus = code;
        return this;
      },
      json(payload: unknown) {
        resBody = payload;
        return this;
      },
    };

    await handler(req, res);
    return new Response(JSON.stringify(resBody), {
      status: resStatus,
      headers: { 'Content-Type': 'application/json' },
    });
  });

  globalThis.fetch = fetchMock;
  return { fetchMock, fetchedRequests, runNowCalls, auditInserts };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('E5 end-to-end: MeasureCandidateModal <-> real registerActionRoutes (/api/cc/actions/prepare & /confirm)', () => {
  let dom: ReturnType<typeof installTestDom>;
  let origFetch: typeof globalThis.fetch;

  beforeEach(() => {
    dom = installTestDom();
    origFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = origFetch;
    dom.cleanup();
  });

  const pricedTarget: MeasureCandidateTarget = {
    kind: 'skill',
    name: 'team-bundle-guide',
    candidateValue: 'cap_cat.cap_skills_stable.team-bundle-guide-v1',
    livePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
    currentLivePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
    declaredTaskCount: 1,
    declaredTasks: ['task-a'],
  };

  const unpricedFastTarget: MeasureCandidateTarget = {
    kind: 'model',
    name: 'coding_fast',
    candidateValue: 'cap_cat.cap_gateway.coding_fast',
    livePricingModel: 'system.ai.unpriced-fast-model',
    currentLivePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
    declaredTaskCount: 0,
    declaredTasks: [],
  };

  it('pins confirm_token across modal -> real broker prepare -> ActionConfirmCard -> real broker confirm (known cost)', async () => {
    const h = await mountRealBrokerFetch({ runNowRunId: '555001' });

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={pricedTarget}
          defaultSuite="suites/smoke.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="123"
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    await act(async () => {
      clickEl(findButton(dom.container, 'Propose 2-arm evaluation'));
      await flushMicrotasks();
    });

    // Must call /api/cc/actions/prepare directly (never dead /api/cc/actions/propose)
    expect(h.fetchedRequests.some((r) => r.url === '/api/cc/actions/propose')).toBe(false);
    expect(h.fetchedRequests.some((r) => r.method === 'POST' && r.url === '/api/cc/actions/prepare')).toBe(true);

    // Real broker prepare returned confirm_token + card -> ActionConfirmCard rendered
    expect(dom.container.textContent).not.toContain('Action broker returned no confirmation token');
    expect(dom.container.textContent).toContain('Confirm Eval Launch (cap_harbor_regression)');
    expect(dom.container.textContent).toContain('suites/smoke.yaml');
    expect(dom.container.textContent).toContain('approver@example.com');

    const confirmBtn = findButton(dom.container, 'Confirm & Launch');
    expect(isBtnDisabled(confirmBtn)).toBe(false);

    await act(async () => {
      clickEl(confirmBtn);
      await flushMicrotasks();
    });

    const confirmReq = h.fetchedRequests.find((r) => r.method === 'POST' && r.url === '/api/cc/actions/confirm');
    expect(confirmReq).toBeDefined();
    const confirmPayload = confirmReq!.body as Record<string, unknown>;
    expect(typeof confirmPayload.confirm_token).toBe('string');
    expect((confirmPayload.confirm_token as string).length).toBeGreaterThan(10);
    expect('proposalToken' in confirmPayload).toBe(false);
    expect('token' in confirmPayload).toBe(false);

    expect(h.runNowCalls).toHaveLength(1);
    expect(h.auditInserts).toHaveLength(2);
    expect(dom.container.textContent).toContain('Evaluation run started');
    expect(dom.container.textContent).toContain('555001');
    expect(dom.container.textContent).toContain('Open Databricks Job run 555001');

    mounted.unmount();
  });

  it('click-through 2.2 shape (coding_fast, suites/smoke.yaml, unknown cost): renders unknown_cost_warning, blocks confirm until ack checked, sends acknowledge_unknown_cost: true', async () => {
    const h = await mountRealBrokerFetch({ runNowRunId: '555002' });

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={unpricedFastTarget}
          defaultSuite="suites/smoke.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="123"
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    await act(async () => {
      clickEl(findButton(dom.container, 'Propose 2-arm evaluation'));
      await flushMicrotasks();
    });

    expect(dom.container.textContent).not.toContain('Action broker returned no confirmation token');
    expect(dom.container.textContent).toContain('Confirm Eval Launch (cap_harbor_regression)');
    expect(dom.container.textContent).toContain('Cost unknown: counted as $15');
    expect(isBtnDisabled(findButton(dom.container, 'Confirm & Launch'))).toBe(true);

    const ackCheckbox = findElements(
      dom.container,
      (el) => el.tagName === 'INPUT' && el.getAttribute?.('id')?.startsWith('ack-unknown-cost-') === true
    )[0];
    expect(ackCheckbox).toBeDefined();

    await act(async () => {
      const onChange = reactPropsOf(ackCheckbox).onChange as (() => void) | undefined;
      onChange!();
      await flushMicrotasks();
    });

    expect(isBtnDisabled(findButton(dom.container, 'Confirm & Launch'))).toBe(false);

    await act(async () => {
      clickEl(findButton(dom.container, 'Confirm & Launch'));
      await flushMicrotasks();
    });

    const confirmReq = h.fetchedRequests.find((r) => r.method === 'POST' && r.url === '/api/cc/actions/confirm');
    expect(confirmReq).toBeDefined();
    const confirmPayload = confirmReq!.body as Record<string, unknown>;
    expect(typeof confirmPayload.confirm_token).toBe('string');
    expect(confirmPayload.acknowledge_unknown_cost).toBe(true);
    expect(h.runNowCalls).toHaveLength(1);
    expect(dom.container.textContent).toContain('Evaluation run started');
    expect(dom.container.textContent).toContain('555002');

    mounted.unmount();
  });

  const prepareRefusalCases: Array<{
    name: string;
    harness: RealBrokerHarnessOpts;
    expectedError: string;
    expectedHint: string;
  }> = [
    {
      name: 'allow_eval_launch disabled on server (403)',
      harness: {
        actionsEnv: () => ({ allowEvalLaunchRaw: 'false', maxLaunchUsdRaw: '15', dailyUsdCapRaw: '30' }),
      },
      expectedError:
        'Eval launch is disabled (bundles.admin.allow_eval_launch is "false" — enable it via a change set in config/prod/kit.yaml before launching from the app).',
      expectedHint: 'Set bundles.admin.allow_eval_launch: "true" in config/prod/kit.yaml via a change set.',
    },
    {
      name: 'caller not in approvers group (403)',
      harness: { isApprover: false },
      expectedError: 'You are not a member of the approvers group for this environment.',
      expectedHint: 'Ask a workspace admin to add your account to cap-approvers-7474655965767547-prod.',
    },
    {
      name: 'active run already in progress (409)',
      harness: { activeRuns: [{ run_id: 777 }] },
      expectedError: 'Refused: cap_harbor_regression already has an active run (777, state ACTIVE)',
      expectedHint: 'Wait for active run 777 to finish before launching another.',
    },
    {
      name: '24h daily spend cap exceeded (403)',
      harness: {
        dailySpentUsd: 29.9,
        actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '15', dailyUsdCapRaw: '30' }),
      },
      expectedError: '24h eval spend limit exceeded:',
      expectedHint: 'Wait for the 24h window to roll over or raise bundles.admin.eval_daily_usd_cap via a change set.',
    },
    {
      name: 'single-launch spend cap exceeded (403)',
      harness: {
        actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '0.01', dailyUsdCapRaw: '30' }),
      },
      expectedError: 'exceeds per-launch cap ($0.01)',
      expectedHint: 'Reduce attempts or suite scope, or raise bundles.admin.max_launch_usd via a change set.',
    },
  ];

  for (const tc of prepareRefusalCases) {
    it(`surfaces broker prepare refusal message and nextAction hint verbatim: ${tc.name}`, async () => {
      await mountRealBrokerFetch(tc.harness);

      const mounted = mountReact(
        <MemoryRouter>
          <MeasureCandidateModal
            open
            onOpenChange={() => undefined}
            target={pricedTarget}
            defaultSuite="suites/smoke.yaml"
            allowEvalLaunch
            workspaceUrl="https://workspace.example.invalid"
            regressionJobId="799899133131954"
            codexJobId="123"
          />
        </MemoryRouter>,
        dom.container
      );

      await act(async () => {
        await flushMicrotasks();
      });

      await act(async () => {
        clickEl(findButton(dom.container, 'Propose 2-arm evaluation'));
        await flushMicrotasks();
      });

      expect(dom.container.textContent).toContain(tc.expectedError);
      expect(dom.container.textContent).toContain(tc.expectedHint);
      expect(dom.container.textContent).toContain('1-click CLI fallback');
      expect(dom.container.textContent).not.toContain('Action broker returned no confirmation token');

      mounted.unmount();
    });
  }

  it('surfaces real broker confirm refusal (409 active-run race) with verbatim error + nextAction AND CLI fallback', async () => {
    const h = await mountRealBrokerFetch({
      activeRuns: [[], [{ run_id: 888 }]],
    });

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={pricedTarget}
          defaultSuite="suites/smoke.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="123"
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    await act(async () => {
      clickEl(findButton(dom.container, 'Propose 2-arm evaluation'));
      await flushMicrotasks();
    });

    await act(async () => {
      clickEl(findButton(dom.container, 'Confirm & Launch'));
      await flushMicrotasks();
    });

    expect(h.runNowCalls).toHaveLength(0);
    expect(dom.container.textContent).toContain(
      'Refused: cap_harbor_regression already has an active run (888, state ACTIVE)'
    );
    expect(dom.container.textContent).toContain('Wait for active run 888 to finish before launching another.');
    expect(dom.container.textContent).toContain('1-click CLI fallback');

    mounted.unmount();
  });

  it('clears the prepared confirm card when modal inputs change after prepare', async () => {
    await mountRealBrokerFetch();

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={pricedTarget}
          defaultSuite="suites/smoke.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="123"
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    await act(async () => {
      clickEl(findButton(dom.container, 'Propose 2-arm evaluation'));
      await flushMicrotasks();
    });

    expect(dom.container.textContent).toContain('Confirm Eval Launch (cap_harbor_regression)');

    const suiteInput = findElements(
      dom.container,
      (el) => el.tagName === 'INPUT' && el.getAttribute?.('aria-label') === 'Evaluation suite path'
    )[0];
    await act(async () => {
      changeInputValue(suiteInput, 'suites/calibrated.yaml');
      await flushMicrotasks();
    });

    expect(dom.container.textContent).not.toContain('Confirm Eval Launch (cap_harbor_regression)');
    expect(findButton(dom.container, 'Propose 2-arm evaluation')).toBeDefined();

    mounted.unmount();
  });

  it('T2: refuses a 200 prepare response missing confirm_token with the "no confirmation token" banner and CLI fallback', async () => {
    globalThis.fetch = vi.fn<typeof fetch>((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/cc/actions/prepare') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              confirm_token_id: 'tok-missing',
              expires_at: '2026-12-03T18:00:00Z',
              card: {
                action: 'launch_eval',
                title: 'Confirm Eval Launch (cap_harbor_regression)',
                summary: 'Launch',
                details: [],
                warnings: [],
              },
              requires_unknown_cost_ack: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ suites: [] }), { status: 200 }));
    });

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={pricedTarget}
          defaultSuite="suites/smoke.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="123"
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    await act(async () => {
      clickEl(findButton(dom.container, 'Propose 2-arm evaluation'));
      await flushMicrotasks();
    });

    expect(dom.container.textContent).toContain(
      'Action broker returned no confirmation token; use the CLI fallback below.'
    );
    expect(dom.container.textContent).toContain('1-click CLI fallback');
    expect(dom.container.textContent).not.toContain('Confirm Eval Launch (cap_harbor_regression)');

    mounted.unmount();
  });

  it('T3: refuses a 200 prepare response missing card with the "no confirmation token" banner and CLI fallback', async () => {
    globalThis.fetch = vi.fn<typeof fetch>((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/cc/actions/prepare') {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              confirm_token: 'signed-tok-without-card',
              confirm_token_id: 'tok-no-card',
              expires_at: '2026-12-03T18:00:00Z',
              requires_unknown_cost_ack: false,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ suites: [] }), { status: 200 }));
    });

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={pricedTarget}
          defaultSuite="suites/smoke.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="123"
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    await act(async () => {
      clickEl(findButton(dom.container, 'Propose 2-arm evaluation'));
      await flushMicrotasks();
    });

    expect(dom.container.textContent).toContain(
      'Action broker returned no confirmation token; use the CLI fallback below.'
    );
    expect(dom.container.textContent).toContain('1-click CLI fallback');
    expect(dom.container.textContent).not.toContain('Confirm & Launch');

    mounted.unmount();
  });

  it('T4: renders the upgrade-not-finished message and CLI fallback when prepare returns 404', async () => {
    globalThis.fetch = vi.fn<typeof fetch>((input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === '/api/cc/actions/prepare') {
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'Not Found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ suites: [] }), { status: 200 }));
    });

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={pricedTarget}
          defaultSuite="suites/smoke.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="123"
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    await act(async () => {
      clickEl(findButton(dom.container, 'Propose 2-arm evaluation'));
      await flushMicrotasks();
    });

    expect(dom.container.textContent).toContain('in-app action broker route is not active yet');
    expect(dom.container.textContent).toContain('Use the 1-click CLI command or Workspace Job UI link below.');
    expect(dom.container.textContent).toContain('1-click CLI fallback');

    mounted.unmount();
  });

  it('Q-3: defaults current arm to installed harness default, labels both arms real models, sends params.model to /prepare, and switches/clears on jobKey or model change', async () => {
    const h = await mountRealBrokerFetch({
      runNowRunId: '555099',
      modelDestinations: {
        'cap_cat.cap_gateway.coding_opus': ['models/claude-sonnet-5-5'],
      },
    });

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={{
            kind: 'skill',
            name: 'release-notes',
            candidateValue: 'cap_cat.cap_skills_beta.release-notes-v2',
            livePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            currentLivePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            declaredTaskCount: 2,
            declaredTasks: ['custom/t1'],
          }}
          defaultSuite="suites/smoke.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="200"
          modelOptions={[
            {
              fqn: 'cap_cat.cap_gateway.coding_default',
              shortName: 'coding_default',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
            {
              fqn: 'cap_cat.cap_gateway.coding_opus',
              shortName: 'coding_opus',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
            {
              fqn: 'cap_cat.cap_gateway.coding_codex',
              shortName: 'coding_codex',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
          ]}
          installedHarnessDefaults={{
            cap_harbor_regression: 'cap_cat.cap_gateway.coding_opus',
            cap_harbor_codex: 'cap_cat.cap_gateway.coding_codex',
          }}
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    // Default current model is Claude Code's installed default (coding_opus, NOT coding_default)
    const modelSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Current baseline model'
    )[0];
    expect(modelSelect).toBeDefined();
    expect(reactPropsOf(modelSelect)?.value).toBe('cap_cat.cap_gateway.coding_opus');

    // Both arms' real models appear explicitly
    const armModelsBox = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-arm-models'
    )[0];
    expect(armModelsBox?.textContent).toContain('cap_cat.cap_gateway.coding_opus');
    expect(armModelsBox?.textContent).toContain('cap_cat.cap_gateway.coding_opus + skill release-notes');

    // Clicking Propose sends params.model = anthropic/cap_cat.cap_gateway.coding_opus to real /api/cc/actions/prepare
    await act(async () => {
      clickEl(findButton(dom.container, 'Propose 2-arm evaluation'));
      await flushMicrotasks();
    });

    const prepareCall = h.fetchedRequests.find((r) => r.method === 'POST' && r.url === '/api/cc/actions/prepare');
    expect(prepareCall).toBeDefined();
    const sentBody = prepareCall?.body as { params?: { model?: string } };
    expect(sentBody.params?.model).toBe('anthropic/cap_cat.cap_gateway.coding_opus');
    expect(dom.container.textContent).toContain('Confirm Eval Launch (cap_harbor_regression)');

    // Changing current model clears the prepared confirm card
    await act(async () => {
      changeInputValue(modelSelect, 'cap_cat.cap_gateway.coding_default');
      await flushMicrotasks();
    });
    expect(dom.container.textContent).not.toContain('Confirm Eval Launch (cap_harbor_regression)');
    expect(reactPropsOf(modelSelect)?.value).toBe('cap_cat.cap_gateway.coding_default');

    // Switching Evaluation Job harness to Codex switches default current model to coding_codex
    const jobSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Evaluation Job harness'
    )[0];
    expect(jobSelect).toBeDefined();
    await act(async () => {
      changeInputValue(jobSelect, 'cap_harbor_codex');
      await flushMicrotasks();
    });

    const updatedModelSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Current baseline model'
    )[0];
    expect(reactPropsOf(updatedModelSelect)?.value).toBe('cap_cat.cap_gateway.coding_codex');

    mounted.unmount();
  });

  it('does not reuse Claude or a prior Codex price when the selected Codex route is unpriced', async () => {
    const h = await mountRealBrokerFetch({ costPreviewUsd: 3 });
    const astra = 'cap_cat.cap_gateway.coding_astra';
    const codex = 'cap_cat.cap_gateway.coding_codex';
    const sol = 'system.ai.databricks-gpt-6-2-sol';
    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={vi.fn()}
          target={pricedTarget}
          defaultSuite="suites/smoke.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="100"
          codexJobId="200"
          modelOptions={[
            { fqn: codex, shortName: 'coding_codex', pricingDestinationModel: sol },
            { fqn: astra, shortName: 'coding_astra', pricingDestinationModel: null },
          ]}
          enabledAgents={[
            { agent: 'CODING_AGENT_CLAUDE_CODE', defaults: {}, models: [] },
            { agent: 'CODING_AGENT_CODEX', defaults: { default_model: astra }, models: [codex, astra] },
          ]}
          installedHarnessDefaults={{ cap_harbor_codex: astra }}
        />
      </MemoryRouter>,
      dom.container
    );
    const control = (label: string) =>
      findElements(dom.container, (el) => el.getAttribute?.('aria-label') === label)[0];
    const choose = (label: string, value: string) =>
      act(async () => {
        changeInputValue(control(label), value);
        await flushMicrotasks();
      });
    await act(flushMicrotasks);
    expect(dom.container.textContent).toContain(pricedTarget.currentLivePricingModel);
    const start = h.fetchedRequests.length;
    await choose('Evaluation Job harness', 'cap_harbor_codex');
    expect(reactPropsOf(control('Current baseline model')).value).toBe(astra);
    expect(dom.container.textContent).toContain('unknown (list price unavailable');
    expect(dom.container.textContent).not.toContain(pricedTarget.currentLivePricingModel);
    await choose('Current baseline model', codex);
    expect(dom.container.textContent).toContain('$6.00 across 2 arms');
    await choose('Current baseline model', astra);
    expect(dom.container.textContent).not.toContain('$6.00 across 2 arms');
    expect(dom.container.textContent).toContain('live destination unavailable');
    const models = h.fetchedRequests
      .slice(start)
      .filter((r) => r.url.startsWith('/api/cc/benchmarks/cost-preview'))
      .map((r) => new URL(r.url, 'https://workspace.example.invalid').searchParams.get('model'));
    expect(models).toEqual([sol, sol]);
    mounted.unmount();
  });

  it.each(['empty', 'Claude only'])(
    'keeps the Codex job default and cost unknown when options are %s',
    async (list) => {
      await mountRealBrokerFetch({ costPreviewUsd: 3 });
      const mounted = mountReact(
        <MemoryRouter>
          <MeasureCandidateModal
            open
            onOpenChange={vi.fn()}
            target={pricedTarget}
            defaultSuite="suites/smoke.yaml"
            allowEvalLaunch
            workspaceUrl="https://workspace.example.invalid"
            regressionJobId="100"
            codexJobId="200"
            modelOptions={
              list === 'empty'
                ? []
                : [
                    {
                      fqn: 'cap_cat.cap_gateway.coding_default',
                      shortName: 'coding_default',
                      pricingDestinationModel: pricedTarget.currentLivePricingModel,
                    },
                  ]
            }
          />
        </MemoryRouter>,
        dom.container
      );
      await act(flushMicrotasks);
      await act(async () => {
        const job = findElements(
          dom.container,
          (el) => el.getAttribute?.('aria-label') === 'Evaluation Job harness'
        )[0];
        changeInputValue(job, 'cap_harbor_codex');
        await flushMicrotasks();
      });
      expect(dom.container.textContent).toContain('Job default (coding_codex)');
      expect(dom.container.textContent).toContain('job default (coding_codex) + skill team-bundle-guide');
      expect(dom.container.textContent).not.toContain('job default (coding_default)');
      expect(dom.container.textContent).not.toContain('openai/cap_cat.cap_gateway.coding_default');
      expect(dom.container.textContent).not.toContain(pricedTarget.currentLivePricingModel);
      expect(dom.container.textContent).toContain('unknown (list price unavailable');
      mounted.unmount();
    }
  );

  it('Q-3 (M5 + applied-config filter): excludes admin-only models and models not offered by the harness applied config from the current-arm dropdown', async () => {
    await mountRealBrokerFetch();

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={pricedTarget}
          defaultSuite="suites/smoke.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="200"
          modelOptions={[
            {
              fqn: 'cap_cat.cap_gateway.coding_default',
              shortName: 'coding_default',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
            {
              fqn: 'cap_cat.cap_gateway.coding_opus',
              shortName: 'coding_opus',
              pricingDestinationModel: 'system.ai.databricks-claude-opus-5-5',
            },
            {
              fqn: 'cap_cat.cap_gateway.coding_unlisted',
              shortName: 'coding_unlisted',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
            {
              fqn: 'cap_cat.cap_gateway.cap_assistant',
              shortName: 'cap_assistant',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
              isAdminOnly: true,
            },
            {
              fqn: 'cap_cat.cap_gateway.coding_codex',
              shortName: 'coding_codex',
              pricingDestinationModel: 'system.ai.databricks-gpt-6-1-sol',
            },
          ]}
          enabledAgents={[
            {
              agent: 'CODING_AGENT_CLAUDE_CODE',
              defaults: { default_model: 'cap_cat.cap_gateway.coding_opus' },
              models: ['cap_cat.cap_gateway.coding_default', 'cap_cat.cap_gateway.coding_opus'],
            },
            {
              agent: 'CODING_AGENT_CODEX',
              defaults: { default_model: 'cap_cat.cap_gateway.coding_codex' },
              models: ['cap_cat.cap_gateway.coding_codex'],
            },
          ]}
          installedHarnessDefaults={{
            cap_harbor_regression: 'cap_cat.cap_gateway.coding_opus',
            cap_harbor_codex: 'cap_cat.cap_gateway.coding_codex',
          }}
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    const modelSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Current baseline model'
    )[0];
    expect(modelSelect).toBeDefined();
    const claudeOptionValues = findElements(modelSelect, (el) => el.tagName === 'OPTION').map((o) => {
      const val = reactPropsOf(o)?.value;
      return typeof val === 'string' ? val : '';
    });
    expect(claudeOptionValues).toEqual(['cap_cat.cap_gateway.coding_default', 'cap_cat.cap_gateway.coding_opus']);
    expect(claudeOptionValues.includes('cap_cat.cap_gateway.coding_unlisted')).toBe(false);
    expect(claudeOptionValues.includes('cap_cat.cap_gateway.cap_assistant')).toBe(false);
    expect(claudeOptionValues.includes('cap_cat.cap_gateway.coding_codex')).toBe(false);

    // Switching to Codex updates dropdown strictly to Codex's offered models
    const jobSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Evaluation Job harness'
    )[0];
    await act(async () => {
      changeInputValue(jobSelect, 'cap_harbor_codex');
      await flushMicrotasks();
    });

    const codexSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Current baseline model'
    )[0];
    const codexOptionValues = findElements(codexSelect, (el) => el.tagName === 'OPTION').map((o) => {
      const val = reactPropsOf(o)?.value;
      return typeof val === 'string' ? val : '';
    });
    expect(codexOptionValues).toEqual(['cap_cat.cap_gateway.coding_codex']);

    // Codex candidate arms enabled: harness option is enabled, no unsupported banner, candidate arm card & Propose enabled
    const codexHarnessOption = findElements(
      jobSelect,
      (el) => el.tagName === 'OPTION' && reactPropsOf(el)?.value === 'cap_harbor_codex'
    )[0];
    expect(Boolean(reactPropsOf(codexHarnessOption)?.disabled)).toBe(false);
    expect(dom.container.textContent).not.toContain('Codex does not support 2-arm candidate comparisons yet');
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'measure-primary-arm-card').length
    ).toBe(1);
    expect(isBtnDisabled(findButton(dom.container, 'Propose 2-arm evaluation'))).toBe(false);

    mounted.unmount();
  });

  it('E8-launch end-to-end: filters role pickers by profile suite_role, submits suites + pre_registered_claim through real routes, and shows partial-launch warning cleanly', async () => {
    const broker = await mountRealBrokerFetch({
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '50', dailyUsdCapRaw: '200' }),
      suitesList: [
        {
          suitePath: 'suites/calibrated.yaml',
          suiteName: 'calibrated',
          group: 'general',
          isActiveDefault: true,
          isEditable: false,
          tasks: [],
          unprovenTasks: [],
          profile: {
            suite_role: 'value',
            raw_suite_role: 'value',
            margin: 0.1,
            margin_rationale: '10pt',
            power: 0.85,
            target_gain: 0.12,
            pre_registration_digest: 'a'.repeat(64),
            anchors: [],
            sample_manifest: { seed: 's-1', draw_count: 1, selection_rule: 'rank' },
            guard_catch_15pt: null,
            false_approve_rate: 0.02,
            false_block_rate: 0.05,
            guard_false_alarm_rate: null,
          },
        },
        {
          suitePath: 'suites/smoke.yaml',
          suiteName: 'smoke',
          group: 'shipped',
          isActiveDefault: false,
          isEditable: false,
          tasks: [],
          unprovenTasks: [],
          profile: {
            suite_role: 'guard',
            raw_suite_role: 'guard',
            margin: 0.1,
            margin_rationale: null,
            power: null,
            target_gain: null,
            pre_registration_digest: null,
            anchors: ['a1'],
            sample_manifest: null,
            guard_catch_15pt: 0.9,
            false_approve_rate: null,
            false_block_rate: null,
            guard_false_alarm_rate: 0.02,
          },
        },
      ],
      profilesByPath: {
        'calibrated.profile.yaml': 'suite_role: value\nmargin: 0.10\nmargin_rationale: "10pt"\n',
        'smoke.profile.yaml': 'suite_role: guard\nmargin: 0.10\nguard_catch_15pt: 0.90\n',
      },
      runNowHandler: (idx) => {
        if (idx === 0) return Promise.resolve({ run_id: '5501' });
        return Promise.reject(new Error('503 guard child failed'));
      },
    });

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={pricedTarget}
          defaultSuite="suites/smoke.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="200"
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    const valueSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Measurement group value suite'
    )[0];
    const guardSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Measurement group guard suite'
    )[0];
    expect(valueSelect).toBeDefined();
    expect(guardSelect).toBeDefined();

    // Guard suite cannot appear in Value dropdown; Value suite cannot appear in Guard dropdown.
    const valueOpts = findElements(valueSelect, (el) => el.tagName === 'OPTION').map((o) => {
      const val = reactPropsOf(o)?.value;
      return typeof val === 'string' ? val : '';
    });
    const guardOpts = findElements(guardSelect, (el) => el.tagName === 'OPTION').map((o) => {
      const val = reactPropsOf(o)?.value;
      return typeof val === 'string' ? val : '';
    });
    expect(valueOpts).toEqual(['', 'suites/calibrated.yaml']);
    expect(guardOpts).toEqual(['', 'suites/smoke.yaml']);

    await act(async () => {
      changeInputValue(valueSelect, 'suites/calibrated.yaml');
      changeInputValue(guardSelect, 'suites/smoke.yaml');
      await flushMicrotasks();
    });

    const claimSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Pre-registered claim'
    )[0];
    expect(claimSelect).toBeDefined();
    // P2: modal renders spend-cap arithmetic BEFORE clicking Propose!
    expect(dom.container.textContent).toContain('Spend-cap arithmetic before prepare');
    expect(dom.container.textContent).toContain('value (suites/calibrated.yaml, 10 tasks)');
    expect(dom.container.textContent).toContain('guard (suites/smoke.yaml, 1 tasks)');
    await act(async () => {
      changeInputValue(claimSelect, 'safe');
      await flushMicrotasks();
    });

    const proposeBtn = findButton(dom.container, 'Propose measurement group (2 suites)');
    await act(async () => {
      clickEl(proposeBtn);
      await flushMicrotasks();
    });

    // Confirm card displays group suites & pre-registered claim.
    expect(dom.container.textContent).toContain('value:suites/calibrated.yaml');
    expect(dom.container.textContent).toContain('guard:suites/smoke.yaml');
    expect(dom.container.textContent).toContain('value,guard');

    const confirmBtn = findButton(dom.container, 'Confirm & Launch');
    await act(async () => {
      clickEl(confirmBtn);
      await flushMicrotasks();
    });

    // P1: partial launch stops immediately (2 run-now calls, zero silent retries), cancels child 1 (5501),
    // and marks group Incomplete (cannot approve).
    expect(broker.runNowCalls).toHaveLength(2);
    expect(dom.container.textContent).toContain('Partial measurement-group launch (1 started, 1 failed)');
    expect(dom.container.textContent).toContain('5501');
    expect(dom.container.textContent).toContain('503 guard child failed');
    expect(dom.container.textContent).toContain('value run 5501 cancelled');
    expect(dom.container.textContent).toContain('Group incomplete: cannot approve');

    mounted.unmount();
  });

  it('E6 banner: renders pre-registered claim, margin + rationale, target_gain + power ("about"), 12-hex digest, Spec §4 warnings, and disables claim on missing margin', async () => {
    await mountRealBrokerFetch({
      suitesList: [
        {
          suitePath: 'suites/calibrated.yaml',
          suiteName: 'calibrated',
          group: 'shipped',
          isActiveDefault: false,
          isEditable: false,
          tasks: [],
          unprovenTasks: [],
          profile: {
            suite_role: 'value',
            raw_suite_role: 'value',
            margin: 0.1,
            margin_rationale: '10pt business tolerance',
            power: 0.62,
            target_gain: 0.12,
            pre_registration_digest: 'abcdef0123456789'.repeat(4),
            anchors: [],
            sample_manifest: { seed: null, draw_count: 2, selection_rule: null },
            guard_catch_15pt: null,
            false_approve_rate: 0.02,
            false_block_rate: 0.05,
            guard_false_alarm_rate: null,
          },
        },
        {
          suitePath: 'suites/no-rationale.yaml',
          suiteName: 'no-rationale',
          group: 'general',
          isActiveDefault: false,
          isEditable: false,
          tasks: ['t1', 't2', 't3'],
          unprovenTasks: [],
          profile: {
            suite_role: 'value',
            raw_suite_role: 'value',
            margin: 0.1,
            margin_rationale: null,
            power: 0.85,
            target_gain: 0.1,
            pre_registration_digest: null,
            anchors: [],
            sample_manifest: { seed: 'seed-1', draw_count: 1, selection_rule: 'rank' },
            guard_catch_15pt: null,
            false_approve_rate: null,
            false_block_rate: null,
            guard_false_alarm_rate: null,
          },
        },
        {
          suitePath: 'suites/no-margin.yaml',
          suiteName: 'no-margin',
          group: 'general',
          isActiveDefault: false,
          isEditable: false,
          tasks: ['t1', 't2', 't3'],
          unprovenTasks: [],
          profile: {
            suite_role: 'value',
            raw_suite_role: 'value',
            margin: null,
            margin_rationale: null,
            power: null,
            target_gain: null,
            pre_registration_digest: null,
            anchors: [],
            sample_manifest: null,
            guard_catch_15pt: null,
            false_approve_rate: null,
            false_block_rate: null,
            guard_false_alarm_rate: null,
          },
        },
      ],
    });

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={pricedTarget}
          defaultSuite="suites/calibrated.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="200"
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    // 1. Healthy margin suite with low power, small total attempts (10 * 1 = 10 < 36), missing manifest, redraw, k != 5
    expect(dom.container.textContent).toContain('Pre-launch power & pre-registration (suites/calibrated.yaml)');
    expect(dom.container.textContent).toContain('Pre-registered claim: Better');
    expect(dom.container.textContent).toContain('10 pts (10pt business tolerance)');
    expect(dom.container.textContent).toContain('+12 pts');
    expect(dom.container.textContent).toContain('about 0.62 (62%)');
    expect(dom.container.textContent).toContain('abcdef012345');
    expect(dom.container.textContent).toContain(
      'Too few attempts (10) to read Safe — even an unchanged run needs at least 36 total attempts.'
    );
    expect(dom.container.textContent).toContain(
      'Low power: if the change really helps by the size you registered, a run this size reads Better only about 62% of the time.'
    );
    expect(dom.container.textContent).toContain(
      "Preview only: this suite has no seeded random sample of your sessions, so it can't support a value claim."
    );
    expect(dom.container.textContent).toContain('Re-draw warning: sampled 2 times; report all draws.');
    expect(dom.container.textContent).toContain('At a fixed budget, more tasks beat more attempts (recommended k=5).');

    // 2. B1: Selecting a suite with margin but empty margin_rationale disables the Safe option (while Better remains selectable)
    const valueSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Measurement group value suite'
    )[0];
    await act(async () => {
      changeInputValue(valueSelect, 'suites/no-rationale.yaml');
      await flushMicrotasks();
    });
    const claimSelectNoRat = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Pre-registered claim'
    )[0];
    expect(reactPropsOf(claimSelectNoRat)?.disabled).toBe(false);
    const safeOptNoRat = findElements(
      claimSelectNoRat,
      (el) => el.tagName === 'OPTION' && reactPropsOf(el)?.value === 'safe'
    )[0];
    expect(reactPropsOf(safeOptNoRat)?.disabled).toBe(true);
    const proposeGroupNoRat = findButton(dom.container, 'Propose measurement group (1 suite)');
    expect(proposeGroupNoRat).toBeDefined();
    expect(reactPropsOf(proposeGroupNoRat)?.disabled).toBe(false);

    // 3. Selecting a suite missing margin in the group picker disables Better/Safe claim selector,
    //    disables "Propose measurement group" (agreeing with the server), and keeps the E6 banner reason visible.
    await act(async () => {
      changeInputValue(valueSelect, 'suites/no-margin.yaml');
      await flushMicrotasks();
    });

    expect(dom.container.textContent).toContain('Claims disabled (missing margin)');
    expect(dom.container.textContent).toContain(
      'Missing margin in suite profile — Better/Safe claims are disabled (gate reads No breakage at best).'
    );
    const claimSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Pre-registered claim'
    )[0];
    expect(reactPropsOf(claimSelect)?.disabled).toBe(true);
    const proposeGroupNoMargin = findButton(dom.container, 'Propose measurement group (1 suite)');
    expect(proposeGroupNoMargin).toBeDefined();
    expect(reactPropsOf(proposeGroupNoMargin)?.disabled).toBe(true);

    // Q5: Advanced options accordion is collapsed by default, while E6 banner + spend-cap arithmetic stay OUTSIDE it
    const advancedDetails = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-advanced-options'
    )[0];
    expect(advancedDetails).toBeDefined();
    expect(advancedDetails.getAttribute?.('open')).toBeNull();
    // E6 banner & spend-cap arithmetic are NOT descendants of measure-advanced-options
    expect(
      findElements(advancedDetails, (el) => el.getAttribute?.('data-testid') === 'e6-prelaunch-banner')
    ).toHaveLength(0);
    expect(
      findElements(advancedDetails, (el) => el.getAttribute?.('data-testid') === 'group-cap-arithmetic')
    ).toHaveLength(0);
    expect(findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'e6-prelaunch-banner').length).toBe(
      1
    );
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'group-cap-arithmetic').length
    ).toBe(1);
    // Advanced controls live inside measure-advanced-options
    expect(findElements(advancedDetails, (el) => el.getAttribute?.('aria-label') === 'Attempts per task')).toHaveLength(
      1
    );
    expect(
      findElements(advancedDetails, (el) => el.getAttribute?.('aria-label') === 'Current baseline model')
    ).toHaveLength(1);
    expect(
      findElements(advancedDetails, (el) => el.getAttribute?.('data-testid') === 'measurement-group-picker')
    ).toHaveLength(1);

    // 4. Clearing the group selection returns to single-suite 2-arm launch, which remains enabled.
    await act(async () => {
      changeInputValue(valueSelect, '');
      await flushMicrotasks();
    });
    const proposeSingle = findButton(dom.container, 'Propose 2-arm evaluation');
    expect(proposeSingle).toBeDefined();
    expect(reactPropsOf(proposeSingle)?.disabled).toBe(false);

    mounted.unmount();
  });

  it('next5 multi-arm: defaults to 1 candidate (2 arms), adds up to 3 candidates under Advanced, scales cost & planned power, shows tradeoff note, and launches 3-arm run via real broker', async () => {
    const broker = await mountRealBrokerFetch({
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '50', dailyUsdCapRaw: '200' }),
      runNowRunId: '888444',
      costPreviewUsd: 1.2,
      modelDestinations: {
        'cap_cat.cap_gateway.coding_default': ['models/claude-sonnet-5-5'],
        'cap_cat.cap_gateway.coding_alt': ['models/claude-sonnet-5-5'],
        'cap_cat.cap_gateway.coding_fast': ['models/claude-sonnet-5-5'],
      },
      suitesList: [
        {
          suitePath: '../kit-tests/suites/cap-kit.yaml',
          suiteName: 'cap-kit',
          group: 'general',
          isActiveDefault: true,
          isEditable: false,
          tasks: Array.from({ length: 10 }, (_, i) => `tasks/custom/t-${i + 1}`),
          unprovenTasks: [],
          profile: {
            suite_role: 'value',
            raw_suite_role: 'value',
            margin: 0.1,
            margin_rationale: '10pt tolerance',
            power: 0.84,
            target_gain: 0.12,
            pre_registration_digest: 'b'.repeat(64),
            anchors: [],
            sample_manifest: { seed: 'seed-struct', draw_count: 1, selection_rule: 'rank' },
            guard_catch_15pt: null,
            false_approve_rate: 0.02,
            false_block_rate: 0.05,
            guard_false_alarm_rate: null,
          },
        },
      ],
    });

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={{
            kind: 'skill',
            name: 'struct-lint',
            candidateValue: 'cap_cat.cap_skills.struct-lint-v2',
            livePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            currentLivePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            declaredTaskCount: 10,
            declaredTasks: ['custom/struct-1'],
          }}
          defaultSuite="../kit-tests/suites/cap-kit.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="200"
          modelOptions={[
            {
              fqn: 'cap_cat.cap_gateway.coding_default',
              shortName: 'coding_default',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
            {
              fqn: 'cap_cat.cap_gateway.coding_alt',
              shortName: 'coding_alt',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
            {
              fqn: 'cap_cat.cap_gateway.coding_fast',
              shortName: 'coding_fast',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
          ]}
          installedHarnessDefaults={{
            cap_harbor_regression: 'cap_cat.cap_gateway.coding_default',
          }}
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    // 1. Default is strictly 1 candidate (2 arms), never 3; Add candidate lives inside collapsed Advanced options
    expect(dom.container.textContent).toContain('Estimated 2-arm token cost');
    expect(dom.container.textContent).toContain('$2.40 across 2 arms (current + candidate)');
    expect(findButton(dom.container, 'Propose 2-arm evaluation')).toBeDefined();
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid')?.startsWith('extra-candidate-row-') ?? false)
    ).toHaveLength(0);

    const advancedDetails = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-advanced-options'
    )[0];
    expect(advancedDetails).toBeDefined();
    expect(advancedDetails.getAttribute?.('open')).toBeNull();
    const addBtn = findButton(advancedDetails, 'Add candidate');
    expect(addBtn).toBeDefined();
    expect(isBtnDisabled(addBtn)).toBe(false);

    // Baseline planned power at 1 candidate is exact 0.84 (84%) with no multiplicity suffix
    const powerBefore = findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'e6-planned-power')[0];
    expect(powerBefore?.textContent).toContain('about 0.84 (84%)');
    expect(powerBefore?.textContent).not.toContain('adjusted for');

    // 2. Click "Add candidate" once -> 2 candidates (3 arms total)
    await act(async () => {
      clickEl(addBtn);
      await flushMicrotasks();
    });

    expect(dom.container.textContent).toContain('Estimated 3-arm token cost');
    expect(dom.container.textContent).toContain('$3.60 across 3 arms (current + 2 candidates)');
    expect(dom.container.textContent).toContain('More arms mean more trials and a stricter regression test.');
    expect(findButton(dom.container, 'Propose 3-arm evaluation')).toBeDefined();
    const power2 = findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'e6-planned-power')[0];
    expect(power2?.textContent).toContain('(adjusted for 2 candidates)');
    expect(power2?.textContent).not.toContain('about 0.84 (84%)');

    // 3. Click "Add candidate" a second time -> 3 candidates (4 arms total), and Add button becomes DISABLED at MAX_CANDIDATES=3
    const addBtn2 = findButton(advancedDetails, 'Add candidate');
    await act(async () => {
      clickEl(addBtn2);
      await flushMicrotasks();
    });

    expect(dom.container.textContent).toContain('Estimated 4-arm token cost');
    expect(dom.container.textContent).toContain('$4.80 across 4 arms (current + 3 candidates)');
    expect(findButton(dom.container, 'Propose 4-arm evaluation')).toBeDefined();
    const addBtnAtCap = findButton(advancedDetails, 'Add candidate');
    expect(isBtnDisabled(addBtnAtCap)).toBe(true);
    const power3 = findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'e6-planned-power')[0];
    expect(power3?.textContent).toContain('(adjusted for 3 candidates)');

    // 4. Duplicate arm name disables Propose and shows validation error
    const nameInput2 = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Extra candidate 2 arm name'
    )[0];
    const nameInput3 = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Extra candidate 3 arm name'
    )[0];
    expect(nameInput2).toBeDefined();
    expect(nameInput3).toBeDefined();
    const rawName2 = reactPropsOf(nameInput2)?.value;
    const dupTargetName = typeof rawName2 === 'string' ? rawName2 : 'candidate';
    await act(async () => {
      changeInputValue(nameInput3, dupTargetName);
      await flushMicrotasks();
    });
    expect(dom.container.textContent).toContain('Duplicate candidate arm name');
    expect(isBtnDisabled(findButton(dom.container, 'Propose 4-arm evaluation'))).toBe(true);

    // 5. Remove the 3rd candidate -> back to 2 candidates (3 arms), Add button re-enabled, Propose enabled
    const extraRow2 = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'extra-candidate-row-1'
    )[0];
    expect(extraRow2).toBeDefined();
    const removeThird = findButton(extraRow2, 'Remove');
    await act(async () => {
      clickEl(removeThird);
      await flushMicrotasks();
    });
    expect(isBtnDisabled(findButton(advancedDetails, 'Add candidate'))).toBe(false);
    expect(dom.container.textContent).not.toContain('Duplicate candidate arm name');

    // 6. Real broker end-to-end 3-arm launch (prepare -> confirm) sends BOTH candidate arms to jobs/run-now
    await act(async () => {
      clickEl(findButton(dom.container, 'Propose 3-arm evaluation'));
      await flushMicrotasks();
    });
    expect(dom.container.textContent).toContain('Confirm Eval Launch (cap_harbor_regression)');
    const prepCall = broker.fetchedRequests.find((r) => r.method === 'POST' && r.url === '/api/cc/actions/prepare');
    const sentArms = (prepCall?.body as { params?: { arms?: Array<{ name: string }> } })?.params?.arms ?? [];
    expect(sentArms).toHaveLength(2);

    await act(async () => {
      clickEl(findButton(dom.container, 'Confirm & Launch'));
      await flushMicrotasks();
    });
    expect(dom.container.textContent).toContain('Started 3-arm comparison run');
    expect(dom.container.textContent).toContain('888444');
    expect(broker.runNowCalls).toHaveLength(1);
    const launchedArms = JSON.parse(
      String((broker.runNowCalls[0] as { job_parameters?: { arms?: string } }).job_parameters?.arms ?? '[]')
    ) as Array<{ name: string }>;
    expect(launchedArms).toHaveLength(2);

    mounted.unmount();
  });

  it('Pilot (discarded) toggle: OFF by default for curated binary suites, pre-ticked only for continuous metrics or value suites, sends shakedown-<slug>-<date> or skip reason through real broker', async () => {
    const broker = await mountRealBrokerFetch({
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '50', dailyUsdCapRaw: '200' }),
      suitesList: [
        {
          suitePath: 'suites/binary-curated.yaml',
          suiteName: 'binary-curated',
          group: 'general',
          isActiveDefault: true,
          isEditable: true,
          tasks: ['tasks/custom/fold-check'],
          unprovenTasks: [],
          hasContinuousMetrics: false,
          profile: null,
        },
        {
          suitePath: 'suites/structure-pred-cont.yaml',
          suiteName: 'structure-pred-cont',
          group: 'targeted',
          isActiveDefault: false,
          isEditable: true,
          tasks: ['tasks/custom/rmsd-eval'],
          unprovenTasks: [],
          hasContinuousMetrics: true,
          profile: null,
        },
        {
          suitePath: 'suites/value-population.yaml',
          suiteName: 'value-population',
          group: 'targeted',
          isActiveDefault: false,
          isEditable: true,
          tasks: ['tasks/custom/pop-task'],
          unprovenTasks: [],
          hasContinuousMetrics: false,
          profile: {
            suite_role: 'value',
            raw_suite_role: 'value',
            margin: 0.1,
            margin_rationale: '10pt business tolerance',
            power: 0.85,
            target_gain: 0.12,
            pre_registration_digest: null,
            anchors: null,
            sample_manifest: null,
            guard_catch_15pt: null,
            false_approve_rate: null,
            false_block_rate: null,
            guard_false_alarm_rate: null,
          },
        },
      ],
    });

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={pricedTarget}
          defaultSuite="suites/binary-curated.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="200"
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    const getPilotCheckbox = () =>
      findElements(dom.container, (el) => el.getAttribute?.('id') === 'measure-pilot-toggle')[0];
    const suiteSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Choose benchmark suite'
    )[0];

    // 1. Curated binary suite: Pilot toggle is OFF by default and shows "Off by default" badge.
    expect(getPilotCheckbox()).toBeDefined();
    expect(Boolean(reactPropsOf(getPilotCheckbox())?.checked)).toBe(false);
    expect(dom.container.textContent).toContain('Off by default');
    expect(dom.container.textContent).not.toContain('shakedown-binary-curated-');

    // 2. Ticking Pilot ON on curated binary suite sends shakedown-<slug>-<YYYY-MM-DD> through the real broker.
    await act(async () => {
      const cb = getPilotCheckbox();
      (reactPropsOf(cb)?.onChange as ((ev: { target: { checked: boolean } }) => void) | undefined)?.({
        target: { checked: true },
      });
      await flushMicrotasks();
    });
    expect(Boolean(reactPropsOf(getPilotCheckbox())?.checked)).toBe(true);
    expect(dom.container.textContent).toMatch(/shakedown-binary-curated-\d{4}-\d{2}-\d{2}/);

    const proposePilotBtn = findButton(dom.container, 'Propose 2-arm evaluation');
    await act(async () => {
      clickEl(proposePilotBtn);
      await flushMicrotasks();
    });
    const ackBox1 = findElements(
      dom.container,
      (el) => el.tagName === 'INPUT' && el.getAttribute?.('id')?.startsWith('ack-unknown-cost-') === true
    )[0];
    if (ackBox1) {
      await act(async () => {
        (reactPropsOf(ackBox1)?.onChange as (() => void) | undefined)?.();
        await flushMicrotasks();
      });
    }
    const confirmPilotBtn = findButton(dom.container, 'Confirm & Launch');
    await act(async () => {
      clickEl(confirmPilotBtn);
      await flushMicrotasks();
    });
    expect(broker.runNowCalls).toHaveLength(1);
    const pilotParams = broker.runNowCalls[0].job_parameters as Record<string, string>;
    expect(pilotParams.variant).toMatch(/^shakedown-binary-curated-\d{4}-\d{2}-\d{2}$/);

    mounted.unmount();

    // 3. Continuous-metric suite: Pilot toggle is pre-ticked ("Recommended") by default.
    const mountedCont = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={pricedTarget}
          defaultSuite="suites/structure-pred-cont.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="200"
        />
      </MemoryRouter>,
      dom.container
    );
    await act(async () => {
      await flushMicrotasks();
    });
    expect(Boolean(reactPropsOf(getPilotCheckbox())?.checked)).toBe(true);
    expect(dom.container.textContent).toContain('Recommended');
    expect(dom.container.textContent).toMatch(/shakedown-structure-pred-\d{4}-\d{2}-\d{2}/);

    // 4. Switch to population value suite -> stays pre-ticked ("Recommended"); unticking requires a skip reason!
    const suiteSelect2 = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Choose benchmark suite'
    )[0];
    await act(async () => {
      changeInputValue(suiteSelect2, 'suites/value-population.yaml');
      await flushMicrotasks();
    });
    expect(Boolean(reactPropsOf(getPilotCheckbox())?.checked)).toBe(true);
    expect(dom.container.textContent).toContain('Recommended');

    // Untick recommended pilot -> Propose button disabled until skip reason is filled.
    await act(async () => {
      const cb = getPilotCheckbox();
      (reactPropsOf(cb)?.onChange as ((ev: { target: { checked: boolean } }) => void) | undefined)?.({
        target: { checked: false },
      });
      await flushMicrotasks();
    });
    expect(Boolean(reactPropsOf(getPilotCheckbox())?.checked)).toBe(false);
    const skipInput = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-pilot-skip-reason'
    )[0];
    expect(skipInput).toBeDefined();
    expect(reactPropsOf(findButton(dom.container, 'Propose 2-arm evaluation'))?.disabled).toBe(true);

    // Fill skip reason -> Propose enables and launches WITHOUT shakedown variant, forwarding skip-pilot reason!
    await act(async () => {
      changeInputValue(skipInput, 'already shakedown-checked yesterday');
      await flushMicrotasks();
    });
    const proposeSkipBtn = findButton(dom.container, 'Propose 2-arm evaluation');
    expect(reactPropsOf(proposeSkipBtn)?.disabled).toBe(false);

    // SHOULD 2: editing custom suite path, groupGuardSuite, or groupDiagnosticSuite resets stale pilotOverride & skipPilotReason!
    const customSuiteInput = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Evaluation suite path'
    )[0];
    expect(customSuiteInput).toBeDefined();
    await act(async () => {
      changeInputValue(customSuiteInput, 'suites/structure-pred-cont.yaml');
      await flushMicrotasks();
    });
    // Back to recommended default (checked = true) and skip reason cleared
    expect(Boolean(reactPropsOf(getPilotCheckbox())?.checked)).toBe(true);

    // Re-untick + fill skip reason, then change Guard suite -> resets pilotOverride & skipPilotReason
    await act(async () => {
      const cb = getPilotCheckbox();
      (reactPropsOf(cb)?.onChange as ((ev: { target: { checked: boolean } }) => void) | undefined)?.({
        target: { checked: false },
      });
      await flushMicrotasks();
    });
    const skipInputGuard = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-pilot-skip-reason'
    )[0];
    await act(async () => {
      changeInputValue(skipInputGuard, 'stale guard skip');
      await flushMicrotasks();
    });
    const guardSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Measurement group guard suite'
    )[0];
    await act(async () => {
      changeInputValue(guardSelect, 'suites/binary-curated.yaml');
      await flushMicrotasks();
    });
    expect(Boolean(reactPropsOf(getPilotCheckbox())?.checked)).toBe(false);
    // Reset guard to none (back to continuous single-suite recommendation -> checked = true!)
    await act(async () => {
      changeInputValue(guardSelect, '');
      await flushMicrotasks();
    });
    expect(Boolean(reactPropsOf(getPilotCheckbox())?.checked)).toBe(true);

    // Re-untick + fill skip reason, then change Diagnostic suite -> resets pilotOverride & skipPilotReason
    await act(async () => {
      const cb = getPilotCheckbox();
      (reactPropsOf(cb)?.onChange as ((ev: { target: { checked: boolean } }) => void) | undefined)?.({
        target: { checked: false },
      });
      await flushMicrotasks();
    });
    const skipInputDiag = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-pilot-skip-reason'
    )[0];
    await act(async () => {
      changeInputValue(skipInputDiag, 'stale diag skip');
      await flushMicrotasks();
    });
    const diagSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Measurement group diagnostic suite'
    )[0];
    await act(async () => {
      changeInputValue(diagSelect, 'suites/binary-curated.yaml');
      await flushMicrotasks();
    });
    await act(async () => {
      changeInputValue(diagSelect, '');
      await flushMicrotasks();
    });
    expect(Boolean(reactPropsOf(getPilotCheckbox())?.checked)).toBe(true);

    // Re-switch to value-population, untick, fill skip reason for the final launch check below
    await act(async () => {
      changeInputValue(suiteSelect2, 'suites/value-population.yaml');
      await flushMicrotasks();
    });
    await act(async () => {
      const cb = getPilotCheckbox();
      (reactPropsOf(cb)?.onChange as ((ev: { target: { checked: boolean } }) => void) | undefined)?.({
        target: { checked: false },
      });
      await flushMicrotasks();
    });
    const skipInputFinal = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-pilot-skip-reason'
    )[0];
    await act(async () => {
      changeInputValue(skipInputFinal, 'already shakedown-checked yesterday');
      await flushMicrotasks();
    });
    const proposeSkipBtnFinal = findButton(dom.container, 'Propose 2-arm evaluation');
    expect(reactPropsOf(proposeSkipBtnFinal)?.disabled).toBe(false);
    await act(async () => {
      clickEl(proposeSkipBtnFinal);
      await flushMicrotasks();
    });
    expect(dom.container.textContent).toContain('skip-pilot: already shakedown-checked yesterday');
    const ackBox2 = findElements(
      dom.container,
      (el) => el.tagName === 'INPUT' && el.getAttribute?.('id')?.startsWith('ack-unknown-cost-') === true
    )[0];
    if (ackBox2) {
      await act(async () => {
        (reactPropsOf(ackBox2)?.onChange as (() => void) | undefined)?.();
        await flushMicrotasks();
      });
    }
    const confirmSkipBtn = findButton(dom.container, 'Confirm & Launch');
    await act(async () => {
      clickEl(confirmSkipBtn);
      await flushMicrotasks();
    });
    expect(broker.runNowCalls).toHaveLength(2);
    const skipParams = broker.runNowCalls[1].job_parameters as Record<string, string>;
    expect(skipParams.variant).toBeUndefined();
    expect(suiteSelect).toBeDefined();

    mountedCont.unmount();
  });

  it('renders Why this many attempts in the cost preview, updates across the Safe-check floor, and never fabricates 3 tasks when task count is unknown', async () => {
    const broker = await mountRealBrokerFetch({
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '50', dailyUsdCapRaw: '200' }),
      costPreviewUsd: 1.2,
      suitesList: [
        {
          suitePath: 'suites/calibrated.yaml',
          suiteName: 'calibrated',
          group: 'general',
          isActiveDefault: true,
          isEditable: false,
          tasks: [],
          unprovenTasks: [],
          profile: {
            suite_role: 'value',
            raw_suite_role: 'value',
            margin: 0.1,
            margin_rationale: '10pt tolerance',
            power: 0.8,
            target_gain: 0.12,
            pre_registration_digest: 'c'.repeat(64),
            anchors: [],
            sample_manifest: { seed: 'seed-explainer', draw_count: 1, selection_rule: 'rank' },
            guard_catch_15pt: null,
            false_approve_rate: 0.02,
            false_block_rate: 0.05,
            guard_false_alarm_rate: null,
          },
        },
      ],
    });
    expect(broker).toBeDefined();

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={{
            kind: 'skill',
            name: 'format-check',
            candidateValue: 'cap_cat.cap_skills.format-check-v2',
            livePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            currentLivePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            declaredTaskCount: 10,
            declaredTasks: ['custom/fmt-1'],
          }}
          defaultSuite="suites/calibrated.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="101"
          codexJobId={null}
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    const explainerBefore = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-attempts-explainer'
    )[0];
    expect(explainerBefore).toBeDefined();
    expect(explainerBefore.getAttribute?.('data-safe-floor-met')).toBe('false');
    expect(explainerBefore.textContent).toContain('Why this many attempts');
    expect(explainerBefore.textContent).toContain('10 tasks × 1 attempt = 10 per arm');
    expect(explainerBefore.textContent).toContain('Too few attempts for a boundary-tie Safe check (10 < 36 per arm');
    expect(explainerBefore.textContent?.toLowerCase()).not.toContain('hygiene');
    expect(explainerBefore.textContent).toContain('planning estimate');
    expect(explainerBefore.textContent).toContain('Adding tasks narrows the range faster than adding attempts');

    // Raising attempts from 1 to 4 brings 10 × 4 = 40 >= 36 -> Safe-check floor met.
    const attemptsInput = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Attempts per task'
    )[0];
    expect(attemptsInput).toBeDefined();
    await act(async () => {
      changeInputValue(attemptsInput, '4');
      await flushMicrotasks();
    });

    const explainerAfter = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-attempts-explainer'
    )[0];
    expect(explainerAfter.getAttribute?.('data-safe-floor-met')).toBe('true');
    expect(explainerAfter.textContent).toContain('10 tasks × 4 attempts = 40 per arm');
    expect(explainerAfter.textContent).toContain('Enough attempts for a boundary-tie Safe check (40 ≥ 36 per arm)');

    mounted.unmount();

    // When suite and target both report unknown/0 tasks, the modal passes null and never fabricates "3 tasks".
    const mountedUnknown = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={{
            kind: 'skill',
            name: 'format-check',
            candidateValue: 'cap_cat.cap_skills.format-check-v2',
            livePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            currentLivePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            declaredTaskCount: 0,
            declaredTasks: [],
          }}
          defaultSuite="suites/custom-unknown.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="101"
          codexJobId={null}
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    const explainerUnknown = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-attempts-explainer'
    )[0];
    expect(explainerUnknown).toBeUndefined();
    expect(dom.container.textContent).not.toContain('3 tasks ×');

    mountedUnknown.unmount();
  });

  it('BUG-1: passes raw live pricing model (no fake databricks/ prefix) and selected suite real task count to cost-preview, and never fabricates tasks=3 for unknown suites', async () => {
    const broker = await mountRealBrokerFetch({
      costPreviewUsd: 2.5,
      suitesList: [
        {
          suiteName: 'calibrated',
          suitePath: 'suites/calibrated.yaml',
          group: 'general',
          isActiveDefault: true,
          isEditable: false,
          tasks: [],
          unprovenTasks: [],
          profile: null,
        },
        {
          suiteName: 'own-work',
          suitePath: 'envs/prod/suites/own-work.yaml',
          group: 'general',
          isActiveDefault: false,
          isEditable: true,
          tasks: [
            'tasks/custom/t1',
            'tasks/custom/t2',
            'tasks/custom/t3',
            'tasks/custom/t4',
            'tasks/custom/t5',
            'tasks/custom/t6',
            'tasks/custom/t7',
          ],
          unprovenTasks: [],
          profile: null,
        },
        {
          suiteName: 'smoke',
          suitePath: 'suites/smoke.yaml',
          group: 'shipped',
          isActiveDefault: false,
          isEditable: false,
          tasks: [],
          unprovenTasks: [],
          profile: null,
        },
      ],
    });

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={{
            kind: 'model',
            name: 'coding_opus',
            candidateValue: 'cap_cat.cap_gateway.coding_opus',
            livePricingModel: 'system.ai.databricks-claude-opus-5-5',
            currentLivePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            declaredTaskCount: 0,
            declaredTasks: [],
          }}
          defaultSuite="suites/calibrated.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="101"
          codexJobId={null}
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    const initialCostUrls = broker.fetchedRequests
      .filter((r) => r.url.startsWith('/api/cc/benchmarks/cost-preview'))
      .map((r) => new URL(r.url, 'https://app.local'));
    expect(initialCostUrls.length).toBeGreaterThanOrEqual(2);
    // Must pass exact live UC destination model without prepending databricks/
    const initialModels = initialCostUrls.map((u) => u.searchParams.get('model'));
    expect(initialModels.includes('system.ai.databricks-claude-sonnet-5-5')).toBe(true);
    expect(initialModels.includes('system.ai.databricks-claude-opus-5-5')).toBe(true);
    expect(initialModels.every((m) => !(m ?? '').startsWith('databricks/'))).toBe(true);
    // suites/calibrated.yaml has 10 tasks (never fabricated tasks=3)
    expect(initialCostUrls.every((u) => u.searchParams.get('tasks') === '10')).toBe(true);

    // Switch to 7-task custom suite -> cost-preview MUST re-fetch with tasks=7
    const prevCount = broker.fetchedRequests.length;
    const suiteSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Choose benchmark suite'
    )[0];
    expect(suiteSelect).toBeDefined();
    await act(async () => {
      changeInputValue(suiteSelect, 'envs/prod/suites/own-work.yaml');
      await flushMicrotasks();
    });
    const ownWorkUrls = broker.fetchedRequests
      .slice(prevCount)
      .filter((r) => r.url.startsWith('/api/cc/benchmarks/cost-preview'))
      .map((r) => new URL(r.url, 'https://app.local'));
    expect(ownWorkUrls.length).toBeGreaterThanOrEqual(2);
    expect(ownWorkUrls.every((u) => u.searchParams.get('tasks') === '7')).toBe(true);
    expect(ownWorkUrls.every((u) => u.searchParams.get('suite') === 'envs/prod/suites/own-work.yaml')).toBe(true);

    // Switch to suites/smoke.yaml -> cost-preview MUST re-fetch with tasks=1
    const prevCount2 = broker.fetchedRequests.length;
    await act(async () => {
      changeInputValue(suiteSelect, 'suites/smoke.yaml');
      await flushMicrotasks();
    });
    const smokeUrls = broker.fetchedRequests
      .slice(prevCount2)
      .filter((r) => r.url.startsWith('/api/cc/benchmarks/cost-preview'))
      .map((r) => new URL(r.url, 'https://app.local'));
    expect(smokeUrls.length).toBeGreaterThanOrEqual(2);
    expect(smokeUrls.every((u) => u.searchParams.get('tasks') === '1')).toBe(true);

    mounted.unmount();

    // Unknown suite with no entry in /api/cc/benchmarks/suites -> MUST NOT fabricate tasks=3; shows unknown
    const prevCount3 = broker.fetchedRequests.length;
    const mountedUnknownSuite = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={{
            kind: 'model',
            name: 'coding_opus',
            candidateValue: 'cap_cat.cap_gateway.coding_opus',
            livePricingModel: 'system.ai.databricks-claude-opus-5-5',
            currentLivePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            declaredTaskCount: 0,
            declaredTasks: [],
          }}
          defaultSuite="envs/prod/suites/unlisted-unknown.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="101"
          codexJobId={null}
        />
      </MemoryRouter>,
      dom.container
    );
    await act(async () => {
      await flushMicrotasks();
    });
    const unknownCostCalls = broker.fetchedRequests
      .slice(prevCount3)
      .filter((r) => r.url.startsWith('/api/cc/benchmarks/cost-preview'))
      .map((r) => new URL(r.url, 'https://app.local'));
    expect(unknownCostCalls.length).toBeGreaterThanOrEqual(2);
    // Queries 1-trial basis only (never fabricated tasks=3) and keeps total cost "unknown"
    expect(unknownCostCalls.every((u) => u.searchParams.get('tasks') === '1')).toBe(true);
    expect(unknownCostCalls.every((u) => u.searchParams.get('attempts') === '1')).toBe(true);
    expect(dom.container.textContent).toContain('unknown (suite task count unavailable');
    expect(dom.container.textContent).toContain('unknown total ($0.25/trial; suite task count unavailable)');

    mountedUnknownSuite.unmount();
  });

  it('BUG-6: always exposes Copy CLI command disclosure when allowEvalLaunch is true and keeps CLI in parity with measurement groups & pre-registered claim', async () => {
    await mountRealBrokerFetch({
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '50', dailyUsdCapRaw: '200' }),
      costPreviewUsd: 1.5,
      suitesList: [
        {
          suitePath: 'envs/prod/suites/value-own.yaml',
          suiteName: 'value-own',
          group: 'general',
          isActiveDefault: true,
          isEditable: true,
          tasks: ['tasks/custom/v1', 'tasks/custom/v2'],
          unprovenTasks: [],
          profile: {
            suite_role: 'value',
            raw_suite_role: 'value',
            margin: 0.1,
            margin_rationale: '10pt margin',
            power: 0.8,
            target_gain: 0.12,
            pre_registration_digest: 'a'.repeat(64),
            anchors: [],
            sample_manifest: null,
            guard_catch_15pt: null,
            false_approve_rate: 0.02,
            false_block_rate: 0.05,
            guard_false_alarm_rate: null,
          },
        },
        {
          suitePath: 'suites/calibrated.yaml',
          suiteName: 'calibrated',
          group: 'general',
          isActiveDefault: false,
          isEditable: false,
          tasks: [],
          unprovenTasks: [],
          profile: {
            suite_role: 'guard',
            raw_suite_role: 'guard',
            margin: 0.1,
            margin_rationale: '10pt guard',
            power: 0.8,
            target_gain: null,
            pre_registration_digest: 'b'.repeat(64),
            anchors: [],
            sample_manifest: null,
            guard_catch_15pt: 0.8,
            false_approve_rate: null,
            false_block_rate: null,
            guard_false_alarm_rate: 0.05,
          },
        },
      ],
    });

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={{
            kind: 'skill',
            name: 'format-check',
            candidateValue: 'cap_cat.cap_skills.format-check-v2',
            livePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            currentLivePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            declaredTaskCount: 2,
            declaredTasks: ['custom/v1'],
          }}
          defaultSuite="suites/calibrated.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="555"
          codexJobId={null}
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    // Even with allowEvalLaunch=true and zero refusal, the Copy CLI disclosure is present!
    const disclosure = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-cli-copy-disclosure'
    )[0];
    expect(disclosure).toBeDefined();
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'measure-guardrail-fallback')
    ).toHaveLength(0);
    const cliPreBefore = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-cli-command-preview'
    )[0];
    expect(cliPreBefore?.textContent).toContain('databricks jobs run-now --json');
    expect(cliPreBefore?.textContent).toContain('"job_id":555');
    expect(cliPreBefore?.textContent).toContain('suites/calibrated.yaml');

    // Select a 2-suite measurement group (value + guard) -> CLI preview MUST include both child commands + measurement_group_roles + pre_registered_claim!
    const valueSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Measurement group value suite'
    )[0];
    const guardSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Measurement group guard suite'
    )[0];
    expect(valueSelect).toBeDefined();
    expect(guardSelect).toBeDefined();

    await act(async () => {
      changeInputValue(valueSelect, 'envs/prod/suites/value-own.yaml');
      changeInputValue(guardSelect, 'suites/calibrated.yaml');
      await flushMicrotasks();
    });

    const cliPreGroup = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-cli-command-preview'
    )[0];
    const groupText = cliPreGroup?.textContent ?? '';
    expect(groupText.split('\n')).toHaveLength(2);
    expect(groupText).toContain('"measurement_group":"<measurement_group_id>"');
    expect(groupText).toContain('"measurement_group_roles":"value,guard"');
    expect(groupText).toContain('"suite_role":"value"');
    expect(groupText).toContain('"suite_role":"guard"');
    expect(groupText).toContain('"pre_registered_claim":"better"');

    mounted.unmount();
  });

  it('Multi-part Measure: mixes model + skills (keeping current skills) + MCP servers, updates coverage union, applies "What changed what" preset with 3-part notice, sums costs, rejects identical arm, and launches through real broker', async () => {
    const broker = await mountRealBrokerFetch({
      actionsEnv: () => ({ allowEvalLaunchRaw: 'true', maxLaunchUsdRaw: '50', dailyUsdCapRaw: '200' }),
      costPreviewUsd: 1.25,
      modelDestinations: {
        'cap_cat.cap_gateway.coding_default': ['models/claude-sonnet-5-5'],
        'cap_cat.cap_gateway.coding_opus': ['models/claude-sonnet-5-5'],
      },
      suitesList: [
        {
          suitePath: '../kit-tests/suites/cap-kit.yaml',
          suiteName: 'cap-kit',
          group: 'shipped',
          isActiveDefault: true,
          isEditable: false,
          tasks: Array.from({ length: 10 }, (_, i) => `tasks/shipped/t-${i + 1}`),
          unprovenTasks: [],
          hasContinuousMetrics: false,
          profile: null,
        },
      ],
    });

    const toggleCheckbox = (el: DomLike, nextChecked: boolean): void => {
      const onChange = reactPropsOf(el).onChange as ((e: unknown) => void) | undefined;
      if (!onChange) throw new Error('Checkbox has no React onChange handler');
      onChange({ target: { checked: nextChecked } });
    };

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={{
            kind: 'model',
            name: 'coding_opus',
            candidateValue: 'cap_cat.cap_gateway.coding_opus',
            livePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            currentLivePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            declaredTaskCount: 0,
            declaredTasks: [],
          }}
          defaultSuite="../kit-tests/suites/cap-kit.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="200"
          modelOptions={[
            {
              fqn: 'cap_cat.cap_gateway.coding_default',
              shortName: 'coding_default',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
            {
              fqn: 'cap_cat.cap_gateway.coding_opus',
              shortName: 'coding_opus',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
          ]}
          installedHarnessDefaults={{
            cap_harbor_regression: 'cap_cat.cap_gateway.coding_default',
          }}
          skillOptions={[
            {
              fqn: 'cap_cat.cap_skills_stable.baseline-lint-v1',
              skillName: 'baseline-lint',
              version: 'v1',
              folder: 'skills/baseline-lint/v1',
              inConfig: true,
              inRepoOverlay: true,
            },
            {
              fqn: 'cap_cat.cap_skills_beta.example-v2',
              skillName: 'example',
              version: 'v2',
              folder: 'skills/example/v2',
              inConfig: false,
              inRepoOverlay: true,
            },
          ]}
          mcpOptions={[
            {
              fqn: 'cap_cat.mcp_tools.uc_readonly',
              shortName: 'uc_readonly',
              inConfig: true,
            },
            {
              fqn: 'cap_cat.mcp_tools.docs',
              shortName: 'docs',
              inConfig: false,
            },
          ]}
          partCoverage={{
            windowDays: 30,
            totalTrials30d: 40,
            skills: {
              example: { declaredTasks: ['task-shared', 'task-example-1'], invokedTrials: 5, totalTrials: 10 },
            },
            mcpServers: {
              'cap_cat.mcp_tools.docs': {
                declaredTasks: ['task-shared', 'task-docs-1'],
                invokedTrials: 3,
                totalTrials: 10,
              },
            },
            harnesses: {},
            upgradeNote: null,
          }}
        />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      await flushMicrotasks();
    });

    // 1. Initially 1 changed part (model only) -> "What changed what" preset is HIDDEN
    expect(
      findElements(
        dom.container,
        (el) => el.tagName === 'BUTTON' && (el.textContent ?? '').includes('What changed what')
      )
    ).toHaveLength(0);
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'arm-setup-summary-0')[0]?.textContent
    ).toBe('current setup + model coding_opus');

    // 2. Check example skill + docs MCP -> auto-names opus-example-docs, updates coverage union to 3 tasks, shows preset!
    const exampleCb = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Candidate 1 skill example'
    )[0];
    const docsCb = findElements(dom.container, (el) => el.getAttribute?.('aria-label') === 'Candidate 1 MCP docs')[0];
    expect(exampleCb).toBeDefined();
    expect(docsCb).toBeDefined();
    await act(async () => {
      toggleCheckbox(exampleCb, true);
      await flushMicrotasks();
    });
    await act(async () => {
      toggleCheckbox(docsCb, true);
      await flushMicrotasks();
    });

    const nameInput0 = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'candidate-arm-name-0'
    )[0];
    expect(reactPropsOf(nameInput0).value).toBe('opus-example-docs');
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'arm-setup-summary-0')[0]?.textContent
    ).toBe('current setup + model coding_opus + skill example + MCP docs');

    const covBanner = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-coverage-banner'
    )[0];
    expect(covBanner?.textContent).toContain('Covered by 3 custom tasks');
    expect(covBanner?.textContent).toContain('task-docs-1, task-example-1, task-shared');

    // 3. Click "What changed what" preset on 3 parts -> builds 3 candidates (combined + 2 singles) + shows truncation notice + sums 4-arm cost!
    const presetBtn = findButton(dom.container, 'What changed what');
    expect(presetBtn).toBeDefined();
    await act(async () => {
      clickEl(presetBtn);
      await flushMicrotasks();
    });

    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'measure-preset-truncated-notice')[0]
        ?.textContent
    ).toContain('3-candidate limit');
    expect(dom.container.textContent).toContain('Estimated 4-arm token cost');
    expect(dom.container.textContent).toContain('$5.00 across 4 arms (current + 3 candidates)');
    // Deferred picker-label SHOULD (02:16Z / 09:45Z): plain-English labels on primary AND extra candidate cards, never "(full list sent)"
    const modalText = dom.container.textContent ?? '';
    expect(modalText).not.toContain('full list sent');
    expect(modalText.match(/Skills: your current skills stay on unless you uncheck them/g)?.length).toBe(3);
    expect(modalText.match(/MCP servers: your current servers stay on unless you uncheck them/g)?.length).toBe(3);

    // 4. Launch through real broker prepare -> confirm -> jobs/run-now: FULL skill & MCP lists preserved on every arm!
    await act(async () => {
      clickEl(findButton(dom.container, 'Propose 4-arm evaluation'));
      await flushMicrotasks();
    });
    expect(dom.container.textContent).toContain('Confirm Eval Launch (cap_harbor_regression)');
    await act(async () => {
      clickEl(findButton(dom.container, 'Confirm & Launch'));
      await flushMicrotasks();
    });
    expect(broker.runNowCalls).toHaveLength(1);
    const launchedArms = JSON.parse(
      String((broker.runNowCalls[0] as { job_parameters?: { arms?: string } }).job_parameters?.arms ?? '[]')
    ) as Array<{ name: string; model?: string; skills?: string; mcp_servers?: string }>;
    expect(launchedArms).toEqual([
      {
        name: 'opus-example-docs',
        model: 'anthropic/cap_cat.cap_gateway.coding_opus',
        skills: 'skills/baseline-lint/v1,skills/example/v2',
        mcp_servers: 'cap_cat.mcp_tools.uc_readonly,cap_cat.mcp_tools.docs',
      },
      {
        name: 'opus',
        model: 'anthropic/cap_cat.cap_gateway.coding_opus',
      },
      {
        name: 'example',
        skills: 'skills/baseline-lint/v1,skills/example/v2',
      },
    ]);

    mounted.unmount();

    // 5. Reverting arm 1 back to current setup shows "this arm changes nothing" and disables Propose
    const mountedNoop = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={{
            kind: 'model',
            name: 'coding_opus',
            candidateValue: 'cap_cat.cap_gateway.coding_opus',
            livePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            currentLivePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            declaredTaskCount: 0,
            declaredTasks: [],
          }}
          defaultSuite="suites/calibrated.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="799899133131954"
          codexJobId="200"
          modelOptions={[
            {
              fqn: 'cap_cat.cap_gateway.coding_default',
              shortName: 'coding_default',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
            {
              fqn: 'cap_cat.cap_gateway.coding_opus',
              shortName: 'coding_opus',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
          ]}
          installedHarnessDefaults={{
            cap_harbor_regression: 'cap_cat.cap_gateway.coding_default',
          }}
        />
      </MemoryRouter>,
      dom.container
    );
    await act(async () => {
      await flushMicrotasks();
    });
    const modelSelect0 = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'candidate-arm-model-0'
    )[0];
    await act(async () => {
      changeInputValue(modelSelect0, '');
      await flushMicrotasks();
    });
    expect(dom.container.textContent).toContain('this arm changes nothing');
    expect(isBtnDisabled(findButton(dom.container, 'Propose 2-arm evaluation'))).toBe(true);
    mountedNoop.unmount();
  });

  it('P3-3: renders governed subagents_dir picker on Claude Code, surfaces in arm diff & confirm card, and hides/omits on Codex', async () => {
    const governedDir = '/Volumes/cap_cat/cap_evals/study_config/subagents/factory-v1';
    const secondDir = `/Volumes/cap_cat/cap_ops/inputs/dev/${'b'.repeat(64)}/evals/harbor/envs/dev/subagents/factory-v2`;
    let capturedPrepareBody: Record<string, unknown> | null = null;

    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('/api/cc/benchmarks/suites')) {
        return Promise.resolve(new Response(JSON.stringify({ suites: [] }), { status: 200 }));
      }
      if (url.startsWith('/api/cc/actions/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              allowEvalLaunch: true,
              maxLaunchUsd: 20,
              dailyUsdCap: 50,
              dailySpentUsd: 0,
              dailyRemainingUsd: 50,
              auditTableReady: true,
              problem: null,
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/api/cc/benchmarks/cost-preview')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              preview: { known: true, estimated_median_usd: 1.5, estimated_p75_usd: 2.0, display: '$1.50' },
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/api/cc/actions/prepare') {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        capturedPrepareBody = JSON.parse(rawBody) as Record<string, unknown>;
        const reqParams = capturedPrepareBody.params as {
          job_key: string;
          suite: string;
          arms: Array<{ name: string; subagents_dir?: string }>;
        };
        return Promise.resolve(
          new Response(
            JSON.stringify({
              confirm_token: 'tok-subagents',
              confirm_token_id: 'tok-id-subagents',
              expires_at: '2026-12-12T23:00:00.000Z',
              card: {
                action_name: 'launch_eval_run',
                job_key: reqParams.job_key,
                target_resource: 'cap_harbor_regression:123',
                suite: reqParams.suite,
                arms: reqParams.arms,
                attempts: 1,
                n_concurrent: 2,
                estimated_cost_usd: 3.0,
                cost_basis_note: 'test',
                spend_counting_note: "today's spend counts every launch started",
                requires_unknown_cost_ack: false,
                unknown_cost_warning: null,
                reason: null,
                target_part: 'coding_opus',
                params_sha256: 'a'.repeat(64),
                params_summary: `job=cap_harbor_regression arm_subagents_dir=${governedDir}`,
                clicked_by: 'admin@example.com',
                audit_notice: 'audit',
                daily_spent_usd: 0,
                daily_cap_usd: 50,
                max_launch_usd: 20,
                has_invisible_unicode: false,
                expires_at: '2026-12-12T23:00:00.000Z',
              },
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    }) as typeof fetch;

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={{
            kind: 'model',
            name: 'coding_opus',
            candidateValue: 'cap_cat.cap_gateway.coding_opus',
            livePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            currentLivePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            declaredTaskCount: 0,
            declaredTasks: [],
          }}
          defaultSuite="suites/calibrated.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="123"
          codexJobId="456"
          modelOptions={[
            {
              fqn: 'cap_cat.cap_gateway.coding_default',
              shortName: 'coding_default',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
            {
              fqn: 'cap_cat.cap_gateway.coding_opus',
              shortName: 'coding_opus',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
          ]}
          installedHarnessDefaults={{ cap_harbor_regression: 'cap_cat.cap_gateway.coding_default' }}
          subagentsDirOptions={[
            { path: governedDir, slug: 'factory-v1', source: 'study_config', files: ['implementer.md', 'reviewer.md'] },
            { path: secondDir, slug: 'factory-v2', source: 'applied_inputs', files: ['planner.md'] },
          ]}
        />
      </MemoryRouter>,
      dom.container
    );
    await act(async () => {
      await flushMicrotasks();
    });

    // 1. Governed picker is a <select> restricted strictly to allowlisted overlay dirs (no free-text input).
    const subagentsSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'candidate-arm-subagents-0'
    )[0];
    expect(subagentsSelect).toBeDefined();
    expect(subagentsSelect.tagName).toBe('SELECT');
    const optionValues = findElements(subagentsSelect, (el) => el.tagName === 'OPTION').map(
      (o) => o.getAttribute?.('value') ?? ''
    );
    expect(optionValues).toEqual(['', governedDir, secondDir]);

    // 2. Selecting a governed subagents dir updates the arm diff summary AND measure-arm-models.
    await act(async () => {
      changeInputValue(subagentsSelect, governedDir);
      await flushMicrotasks();
    });
    const summaryEl = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'arm-setup-summary-0'
    )[0];
    expect(summaryEl?.textContent).toContain('subagents factory-v1');
    const armModelsEl = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-arm-models'
    )[0];
    expect(armModelsEl?.textContent).toContain('subagents factory-v1');

    // 3. Switching harness to Codex hides the picker, shows the Codex-unsupported notice, and strips subagents_dir.
    const harnessSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('aria-label') === 'Evaluation Job harness'
    )[0];
    await act(async () => {
      changeInputValue(harnessSelect, 'cap_harbor_codex');
      await flushMicrotasks();
    });
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'candidate-arm-subagents-0')
    ).toHaveLength(0);
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'codex-subagents-unsupported-note')
    ).toHaveLength(1);

    // 4. Switching back to Claude Code and proposing sends subagents_dir and renders it in the confirm card.
    await act(async () => {
      changeInputValue(harnessSelect, 'cap_harbor_regression');
      await flushMicrotasks();
    });
    const proposeBtn = findButton(dom.container, 'Propose 2-arm evaluation');
    await act(async () => {
      clickEl(proposeBtn);
      await flushMicrotasks();
    });
    const sentParams = (capturedPrepareBody as { params: { arms: Array<{ subagents_dir?: string }> } } | null)?.params;
    expect(sentParams?.arms?.[0]?.subagents_dir).toBe(governedDir);
    const confirmSubagents = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'confirm-card-subagents'
    )[0];
    expect(confirmSubagents?.textContent).toContain(governedDir);

    mounted.unmount();
  });

  it('P3-3 commit 2: supports BYO command arm runtime with governed pickers, blocks shell argv inline, and renders BYO details in arm diff & confirm card', async () => {
    const dropinsDir = '/Volumes/cap_cat/cap_evals/study_config/dropins/byo-ok';
    const cfgDir = '/Volumes/cap_cat/cap_evals/study_config/byo/factory-a/config';
    const reqFile = '/Volumes/cap_cat/cap_evals/study_config/byo/factory-a/runtime.lock';
    const validArgv = '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]';
    let capturedBody: Record<string, unknown> | null = null;

    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('/api/cc/benchmarks/suites')) {
        return Promise.resolve(new Response(JSON.stringify({ suites: [] }), { status: 200 }));
      }
      if (url.startsWith('/api/cc/actions/status')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              allowEvalLaunch: true,
              maxLaunchUsd: 20,
              dailyUsdCap: 50,
              dailySpentUsd: 0,
              dailyRemainingUsd: 50,
              auditTableReady: true,
              problem: null,
            }),
            { status: 200 }
          )
        );
      }
      if (url.startsWith('/api/cc/benchmarks/cost-preview')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              preview: { known: true, estimated_median_usd: 1.5, estimated_p75_usd: 2.0, display: '$1.50' },
            }),
            { status: 200 }
          )
        );
      }
      if (url === '/api/cc/actions/prepare') {
        const rawBody = typeof init?.body === 'string' ? init.body : '{}';
        capturedBody = JSON.parse(rawBody) as Record<string, unknown>;
        const reqParams = capturedBody.params as {
          job_key: string;
          suite: string;
          arms: Array<Record<string, unknown>>;
        };
        return Promise.resolve(
          new Response(
            JSON.stringify({
              confirm_token: 'tok-byo',
              confirm_token_id: 'tok-id-byo',
              expires_at: '2026-12-12T23:00:00.000Z',
              card: {
                action_name: 'launch_eval_run',
                job_key: reqParams.job_key,
                target_resource: 'cap_harbor_regression:123',
                suite: reqParams.suite,
                arms: reqParams.arms,
                attempts: 1,
                n_concurrent: 2,
                estimated_cost_usd: 3.0,
                cost_basis_note: 'test',
                spend_counting_note: "today's spend counts every launch started",
                requires_unknown_cost_ack: false,
                unknown_cost_warning: null,
                reason: null,
                target_part: 'coding_opus',
                params_sha256: 'a'.repeat(64),
                params_summary: 'job=cap_harbor_regression arm_agent=command',
                clicked_by: 'admin@example.com',
                audit_notice: 'audit',
                daily_spent_usd: 0,
                daily_cap_usd: 50,
                max_launch_usd: 20,
                has_invisible_unicode: false,
                expires_at: '2026-12-12T23:00:00.000Z',
              },
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    }) as typeof fetch;

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={{
            kind: 'model',
            name: 'coding_opus',
            candidateValue: 'cap_cat.cap_gateway.coding_opus',
            livePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            currentLivePricingModel: 'system.ai.databricks-claude-sonnet-5-5',
            declaredTaskCount: 0,
            declaredTasks: [],
          }}
          defaultSuite="suites/smoke.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="123"
          codexJobId="456"
          modelOptions={[
            {
              fqn: 'cap_cat.cap_gateway.coding_default',
              shortName: 'coding_default',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
            {
              fqn: 'cap_cat.cap_gateway.coding_opus',
              shortName: 'coding_opus',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-5-5',
            },
          ]}
          installedHarnessDefaults={{ cap_harbor_regression: 'cap_cat.cap_gateway.coding_default' }}
          byoOverlays={{
            subagentsDirs: [
              {
                path: '/Volumes/cap_cat/cap_evals/study_config/subagents/factory-cc',
                slug: 'factory-cc',
                source: 'study_config',
                files: ['reviewer.md'],
              },
            ],
            instructionsFiles: [
              {
                path: '/Volumes/cap_cat/cap_evals/study_config/instructions/factory-cc/CLAUDE.md',
                label: 'factory-cc/CLAUDE.md',
                source: 'study_config',
              },
            ],
            claudeDropinsDirs: [{ path: dropinsDir, label: 'byo-ok', source: 'study_config' }],
            commandConfigDirs: [{ path: cfgDir, label: 'factory-a/config', source: 'study_config' }],
            commandRequirementsFiles: [{ path: reqFile, label: 'factory-a/runtime.lock', source: 'study_config' }],
            commandWheelhouseDirs: [],
          }}
        />
      </MemoryRouter>,
      dom.container
    );
    await act(async () => {
      await flushMicrotasks();
    });

    // 1. Switch candidate 1 to BYO command runtime -> hides subagents/instructions, shows BYO fields, blocks launch until valid argv.
    const agentSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'candidate-arm-agent-0'
    )[0];
    await act(async () => {
      changeInputValue(agentSelect, 'command');
      await flushMicrotasks();
    });
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'candidate-arm-subagents-0')
    ).toHaveLength(0);
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'candidate-arm-instructions-0')
    ).toHaveLength(0);
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'candidate-arm-byo-fields-0')
    ).toHaveLength(1);
    expect(isBtnDisabled(findButton(dom.container, 'Propose 2-arm evaluation'))).toBe(true);

    // 2. Shell argv is rejected inline.
    const argvInput = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'candidate-arm-command-argv-0'
    )[0];
    await act(async () => {
      changeInputValue(argvInput, '["/bin/sh","-c","id"]');
      await flushMicrotasks();
    });
    expect(dom.container.textContent).toContain('argv[0] must reside under /opt/ or /usr/local/bin/');
    expect(isBtnDisabled(findButton(dom.container, 'Propose 2-arm evaluation'))).toBe(true);

    // 3. Valid /opt argv + governed config_dir + requirements + dropins enables Propose and renders on Confirm card.
    const cfgSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'candidate-arm-command-config-0'
    )[0];
    const reqSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'candidate-arm-command-reqs-0'
    )[0];
    const dropSelect = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'candidate-arm-dropins-0'
    )[0];
    await act(async () => {
      changeInputValue(argvInput, validArgv);
      changeInputValue(cfgSelect, cfgDir);
      changeInputValue(reqSelect, reqFile);
      changeInputValue(dropSelect, dropinsDir);
      await flushMicrotasks();
    });
    expect(isBtnDisabled(findButton(dom.container, 'Propose 2-arm evaluation'))).toBe(false);
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'arm-setup-summary-0')[0]?.textContent
    ).toContain('BYO');

    await act(async () => {
      clickEl(findButton(dom.container, 'Propose 2-arm evaluation'));
      await flushMicrotasks();
    });
    const sentArms = (capturedBody as { params: { arms: Array<Record<string, unknown>> } } | null)?.params.arms ?? [];
    expect(sentArms[0]).toMatchObject({
      agent: 'command',
      command_argv_json: validArgv,
      command_config_dir: cfgDir,
      command_setup_requirements: reqFile,
      claude_dropins_dir: dropinsDir,
    });
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'confirm-card-byo-arms')[0]?.textContent
    ).toContain(cfgDir);
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'confirm-card-dropins')[0]?.textContent
    ).toContain(dropinsDir);

    mounted.unmount();
  });
});
