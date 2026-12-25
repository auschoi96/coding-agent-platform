import fs from 'node:fs';
import { sha256Utf8Hex } from '@app/shared/metric-lock';
import path from 'node:path';
import type { ReactNode } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { CAP_OPEN_ASSISTANT_EVENT } from '@/components/GettingStartedCard';
import { clearSwrCache } from '@/lib/swr-query';
import { installTestDom, mountReact } from './lib/test-dom';
import type { PendingDraftProposal } from '@app/shared/assistant-types';
import type {
  StudyByoConfigStageResult,
  StudyByoStagedFileInput,
  StudyCalibrationReceipt,
  StudyReadoutResponse,
  StudySpecRevision,
  StudyStepProposal,
  StudyValueCard,
} from '@app/shared/study-types';

// ---------------------------------------------------------------------------
// Router & minimal UI-primitive shims for Vitest's node environment.
// Only `createBrowserRouter` is delegated to `createMemoryRouter` so the real
// <App />, <RouterProvider>, <Outlet>, <EvalsHub>, <StudyStudio>,
// <AssistantDrawer>, and <DraftRunWatch> mount with zero injected child props.
// ---------------------------------------------------------------------------

const routerHarness = vi.hoisted(() => ({
  initialRouteEntry: '/evals?view=studio',
  capturedRoutes: null as Parameters<typeof import('react-router').createMemoryRouter>[0] | null,
}));

vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router');
  const React = await import('react');
  return {
    ...actual,
    createBrowserRouter: (routes: Parameters<typeof actual.createMemoryRouter>[0]) => {
      routerHarness.capturedRoutes = routes;
      return actual.createMemoryRouter(routes, { initialEntries: [routerHarness.initialRouteEntry] });
    },
    RouterProvider: (props: Parameters<typeof actual.RouterProvider>[0]) => {
      const freshRouter = React.useMemo(
        () =>
          routerHarness.capturedRoutes
            ? actual.createMemoryRouter(routerHarness.capturedRoutes, {
                initialEntries: [routerHarness.initialRouteEntry],
              })
            : props.router,
        [props.router]
      );
      return React.createElement(actual.RouterProvider, { ...props, router: freshRouter });
    },
  };
});

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', theme: 'light', setTheme: vi.fn() }),
}));

vi.mock('@databricks/appkit-ui/js', () => ({
  sql: {
    string: (v: string) => v,
    number: (v: number) => v,
    date: (v: string) => v,
  },
}));

vi.mock('@databricks/appkit-ui/react', async () => {
  const React = await import('react');
  const h = React.createElement;
  type Props = Record<string, unknown> & { children?: ReactNode };

  const passthrough = (tag: 'div' | 'span' | 'main' | 'label' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    const Comp = ({ children, ...rest }: Props) => {
      const safe: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rest)) {
        if (
          k === 'className' ||
          k === 'id' ||
          k === 'role' ||
          k === 'title' ||
          k === 'htmlFor' ||
          k.startsWith('data-') ||
          k.startsWith('aria-')
        ) {
          safe[k] = v;
        }
      }
      return h(tag, safe, children);
    };
    return Comp;
  };

  const Button = ({ children, asChild, onClick, disabled, type, ...rest }: Props) => {
    if (asChild) {
      return h('span', { 'data-as-child': 'true' }, children);
    }
    const safe: Record<string, unknown> = {
      type: (type as string | undefined) ?? 'button',
      disabled: Boolean(disabled),
      onClick: onClick as ((e: unknown) => void) | undefined,
      ...(typeof rest.variant === 'string' ? { 'data-variant': rest.variant } : {}),
    };
    for (const [k, v] of Object.entries(rest)) {
      if (k === 'className' || k === 'id' || k === 'title' || k.startsWith('data-') || k.startsWith('aria-')) {
        safe[k] = v;
      }
    }
    return h('button', safe, children);
  };

  const OpenGated = ({ open, children }: Props) => (open ? h('div', null, children) : null);

  const Input = ({ value, onChange, disabled, id, type, placeholder, ...rest }: Props) =>
    h('input', {
      id: id as string | undefined,
      type: (type as string | undefined) ?? 'text',
      value: (value as string | undefined) ?? '',
      disabled: Boolean(disabled),
      placeholder: placeholder as string | undefined,
      onChange: onChange as ((e: unknown) => void) | undefined,
      'data-testid': rest['data-testid'] as string | undefined,
      'aria-label': rest['aria-label'] as string | undefined,
    });

  const Textarea = ({ value, onChange, disabled, id, placeholder, ...rest }: Props) =>
    h('textarea', {
      id: id as string | undefined,
      value: (value as string | undefined) ?? '',
      disabled: Boolean(disabled),
      placeholder: placeholder as string | undefined,
      onChange: onChange as ((e: unknown) => void) | undefined,
      'data-testid': rest['data-testid'] as string | undefined,
      'aria-label': rest['aria-label'] as string | undefined,
    });

  const Checkbox = ({ checked, onCheckedChange, ...rest }: Props) =>
    h('input', {
      type: 'checkbox',
      checked: Boolean(checked),
      onChange: (e: { target?: { checked?: boolean } }) => {
        const fn = onCheckedChange as ((v: boolean) => void) | undefined;
        fn?.(Boolean(e.target?.checked));
      },
      'aria-label': rest['aria-label'] as string | undefined,
      'data-testid': rest['data-testid'] as string | undefined,
    });

  const DropdownMenuItem = ({ children, onSelect, onClick, disabled, ...rest }: Props) =>
    h(
      'button',
      {
        type: 'button',
        disabled: Boolean(disabled),
        onClick: (e: unknown) => {
          (onSelect as ((ev: unknown) => void) | undefined)?.(e);
          (onClick as ((ev: unknown) => void) | undefined)?.(e);
        },
        'data-testid': rest['data-testid'] as string | undefined,
      },
      children
    );

  const Div = passthrough('div');
  const Span = passthrough('span');
  const Label = passthrough('label');
  const FragmentWrap = ({ children }: Props) => h(React.Fragment, null, children);

  return {
    Alert: Div,
    AlertDescription: Div,
    AlertTitle: Div,
    Avatar: Div,
    AvatarFallback: Span,
    Badge: Span,
    Button,
    Card: Div,
    CardContent: Div,
    CardDescription: Div,
    CardFooter: Div,
    CardHeader: Div,
    CardTitle: Div,
    Checkbox,
    Collapsible: Div,
    CollapsibleContent: Div,
    CollapsibleTrigger: Button,
    CommandDialog: OpenGated,
    CommandEmpty: Div,
    CommandGroup: Div,
    CommandInput: Input,
    CommandItem: Button,
    CommandList: Div,
    CommandSeparator: Div,
    Dialog: OpenGated,
    DialogContent: Div,
    DialogDescription: Div,
    DialogFooter: Div,
    DialogHeader: Div,
    DialogTitle: Div,
    DropdownMenu: Div,
    DropdownMenuContent: Div,
    DropdownMenuItem,
    DropdownMenuLabel: Div,
    DropdownMenuSeparator: Div,
    DropdownMenuTrigger: FragmentWrap,
    Empty: Div,
    EmptyDescription: Div,
    EmptyHeader: Div,
    EmptyTitle: Div,
    Input,
    Kbd: Span,
    Label,
    Popover: Div,
    PopoverContent: Div,
    PopoverTrigger: FragmentWrap,
    ResourceStatusIndicator: () => null,
    ResourceStatusProvider: Div,
    Select: Div,
    SelectContent: Div,
    SelectItem: Div,
    SelectTrigger: Div,
    SelectValue: Span,
    Separator: Div,
    Sheet: OpenGated,
    SheetContent: Div,
    SheetDescription: Div,
    SheetHeader: Div,
    SheetTitle: Div,
    Sidebar: Div,
    SidebarContent: Div,
    SidebarFooter: Div,
    SidebarHeader: Div,
    SidebarInset: passthrough('main'),
    SidebarMenu: Div,
    SidebarMenuButton: ({ children }: Props) => h('div', null, children),
    SidebarMenuItem: Div,
    SidebarProvider: Div,
    SidebarRail: () => null,
    SidebarTrigger: () => h('button', { type: 'button', 'aria-label': 'Toggle sidebar', onClick: () => {} }),
    Skeleton: Div,
    Spinner: Span,
    Table: passthrough('table'),
    TableBody: passthrough('tbody'),
    TableCell: passthrough('td'),
    TableHead: passthrough('th'),
    TableHeader: passthrough('thead'),
    TableRow: passthrough('tr'),
    Tabs: Div,
    TabsContent: Div,
    TabsList: Div,
    TabsTrigger: Button,
    Textarea,
    Tooltip: Div,
    TooltipContent: Div,
    TooltipProvider: Div,
    TooltipTrigger: FragmentWrap,
    useAnalyticsQuery: () => ({ data: [], loading: false, error: null, refetch: vi.fn() }),
  };
});

vi.mock('lucide-react', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('lucide-react');
  const Icon = () => null;
  const out: Record<string, unknown> = { __esModule: true };
  for (const key of Object.keys(actual)) {
    out[key] = Icon;
  }
  return out;
});

// ---------------------------------------------------------------------------
// DOM traversal and interaction helpers for `installTestDom`
// ---------------------------------------------------------------------------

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
  value?: unknown;
  checked?: boolean;
  'data-testid'?: string;
  id?: string;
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
    for (const child of node.childNodes ?? []) {
      visit(child);
    }
  };
  visit(root);
  return out;
}

function findByTestId(root: object, testId: string): DomNode | undefined {
  return findNodes(root, (n) => n.getAttribute?.('data-testid') === testId)[0];
}

function findById(root: object, id: string): DomNode | undefined {
  return findNodes(root, (n) => n.getAttribute?.('id') === id)[0];
}

function isButtonDisabled(node: DomNode): boolean {
  const props = reactPropsOf(node);
  if (props?.disabled === true) return true;
  const attr = node.getAttribute?.('disabled');
  return attr !== null && attr !== undefined && attr !== 'false';
}

function serializeTreeValues(root: object): string {
  const rootNode = root as DomNode;
  const parts: string[] = [];
  if (typeof rootNode.textContent === 'string' && rootNode.textContent.length > 0) {
    parts.push(rootNode.textContent);
  }
  const visit = (raw: object) => {
    const node = raw as DomNode;
    const props = reactPropsOf(node);
    if (typeof props?.value === 'string' && props.value.length > 0) {
      parts.push(props.value);
    }
    for (const child of node.childNodes ?? []) {
      visit(child);
    }
  };
  visit(root);
  return parts.join('\n');
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  });
}

async function clickNode(node: DomNode | undefined): Promise<void> {
  if (!node) throw new Error('clickNode called with undefined node');
  const props = reactPropsOf(node);
  if (typeof props?.onClick !== 'function') {
    throw new Error(
      `No React onClick handler on ${node.tagName ?? 'node'} (${node.getAttribute?.('data-testid') ?? node.textContent ?? ''})`
    );
  }
  await act(async () => {
    props.onClick?.({ preventDefault: () => {}, stopPropagation: () => {} });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function setInputValue(node: DomNode | undefined, value: string): Promise<void> {
  if (!node) throw new Error('setInputValue called with undefined node');
  const props = reactPropsOf(node);
  if (typeof props?.onChange !== 'function') {
    throw new Error(`No React onChange handler on ${node.tagName ?? 'node'} (${node.getAttribute?.('id') ?? ''})`);
  }
  await act(async () => {
    props.onChange?.({ target: { value, checked: false } });
    await Promise.resolve();
  });
}

// ---------------------------------------------------------------------------
// Fixtures & stateful fetch harness (mocks ONLY `globalThis.fetch`)
// ---------------------------------------------------------------------------

const ZERO_DIGEST_A = 'a'.repeat(64);
const ZERO_DIGEST_B = 'b'.repeat(64);
const ZERO_DIGEST_C = 'c'.repeat(64);
const ZERO_DIGEST_D = 'd'.repeat(64);

function makeValidValueCard(): StudyValueCard {
  return {
    claims: [
      {
        claim_id: 'C1',
        claim_text: 'Task pass rate improves on workspace suite',
        estimand: 'fixed_suite',
        pre_registered_claim: 'better',
        margin: null,
        ground_truth_source: 'independent_test_suite',
        ground_truth_ref: 'pytest tests/sql_migration/',
        falsifier_rule: 'Candidate pass rate lower than current or broken stable task',
        sequence_order: 1,
      },
    ],
    non_productivity_caveat: 'Measures workspace suite pass rate, not developer productivity.',
    planned_attempts: 5,
  };
}

function makeStudy(overrides: Partial<StudySpecRevision> = {}): StudySpecRevision {
  return {
    study_id: 'study-alpha',
    revision_num: 1,
    status: 'draft',
    current_step: 1,
    owner_user: 'admin@example.com',
    assistant_session_id: null,
    created_at: '2026-12-12T00:00:00Z',
    subject: {
      example_ids: ['ex-001'],
      subject_kind: 'skill',
      subject_ref: 'skills/sql-migration/v1',
      redaction_checked: true,
    },
    purpose_brief: {
      summary: 'Evaluate governed skill impact on SQL migration tasks.',
      citations: [{ source: 'benchmark_examples', ref: 'ex-001' }],
      pillars: [{ id: 'P1', title: 'Correctness', description: 'Verifier pass rate on migration tasks.' }],
      out_of_scope: ['Live production schemas'],
    },
    value_card: makeValidValueCard(),
    value_card_digest: null,
    card_locked_by: null,
    card_locked_at: null,
    metrics: [
      {
        schema_version: 1,
        template_id: 'task_pass_rate',
        name: 'Task Pass Rate',
        description: 'Deterministic Harbor pytest verifier reward.',
        kind: 'gating',
        direction: 'higher_is_better',
        range: [0, 1],
        unit: null,
        gating_threshold: 0.5,
        source: 'tests',
      },
    ],
    claims_matrix: {
      suite_name: 'envs/prod/suites/sql-migration.yaml',
      rows: [
        {
          claim_id: 'C1',
          task_slug: 'sql-migration-1',
          origin: 'from_session',
          work_type: 'sql_migration',
          claims_covered: ['C1'],
          prompt_goal: 'Migrate legacy query to Unity Catalog SQL',
          gating_reward_rule: 'All verifier pytest assertions pass',
          report_only_metrics: [],
        },
      ],
    },
    environment: {
      mode: 'default_ubuntu',
      allowed_cli_executables: [],
    },
    arms_plan: {
      job_key: 'cap_harbor_regression',
      attempts: 5,
      n_concurrent: 2,
      arms: [{ name: 'current' }, { name: 'candidate' }],
      mde_note: 'MDE 15pp at 5 attempts',
    },
    study_lock_digest: null,
    study_locked_by: null,
    study_locked_at: null,
    ...overrides,
  };
}

function makeByoStudy(overrides: Partial<StudySpecRevision> = {}): StudySpecRevision {
  return makeStudy({
    study_id: 'byo-study-1',
    subject: {
      example_ids: ['ex-byo-1'],
      subject_kind: 'byo_agent_runtime',
      subject_ref: 'byo/factory-v1',
      redaction_checked: true,
      byo_runtime: {
        runtime_kind: 'python_sdk',
        sdk_package: 'custom-agent-sdk==1.2.3',
        sdk_wheel_sha256: ZERO_DIGEST_A,
        agent_dir_ref: '/Volumes/prod_cat/cap_evals/study_config/byo/byo-study-1-factory-v1/config',
        driver_argv_json: '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
        env_allowlist: ['CAP_ARM_LABEL=factory-v1'],
      },
    },
    ...overrides,
  });
}

function makeCalibratedReceipt(study: StudySpecRevision): StudyCalibrationReceipt {
  return {
    calibration_id: 'cal-001',
    study_id: study.study_id,
    value_card_digest: study.value_card_digest ?? ZERO_DIGEST_B,
    study_lock_digest: study.study_lock_digest ?? ZERO_DIGEST_C,
    suite_digest: ZERO_DIGEST_D,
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

interface RecordedFetchCall {
  method: string;
  url: string;
  body: unknown;
}

interface MockServerOptions {
  studies?: StudySpecRevision[];
  calibrationsByStudy?: Record<string, StudyCalibrationReceipt[]>;
  readoutByStudy?: Record<string, StudyReadoutResponse | { status: number; error: string; nextAction?: string }>;
  canEdit?: boolean;
  assistantSessions?: Array<{
    sessionId: string;
    title: string;
    pendingDrafts?: PendingDraftProposal[];
    studyProposals?: StudyStepProposal[];
  }>;
  confirmDraftResponse?: Record<string, unknown>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Use the server's actual validation and destination mapping without calling the volume writer.
const stagingModulePath = path.resolve(process.cwd(), 'server/studies.ts');
const { validateAndPrepareByoStudyConfigStage } = (await import(/* @vite-ignore */ stagingModulePath)) as {
  validateAndPrepareByoStudyConfigStage: (input: {
    catalog: string;
    studyId: string;
    bundleSlug: string;
    files: StudyByoStagedFileInput[];
  }) => { resultPreview: StudyByoConfigStageResult };
};

function installFetchMock(opts: MockServerOptions = {}) {
  const store = new Map<string, StudySpecRevision>();
  for (const s of opts.studies ?? []) {
    store.set(s.study_id, structuredClone(s));
  }
  const calibrationsByStudy = opts.calibrationsByStudy ?? {};
  const canEdit = opts.canEdit ?? true;
  const calls: RecordedFetchCall[] = [];

  const handleFetch = (input: RequestInfo | URL, init?: RequestInit): Response => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = rawUrl.replace(/^https?:\/\/[^/]+/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown = null;
    if (typeof init?.body === 'string' && init.body.length > 0) {
      try {
        body = JSON.parse(init.body) as unknown;
      } catch {
        body = init.body;
      }
    }
    calls.push({ method, url, body });

    if (url.startsWith('/api/cc/benchmarks/suites?studySuite=sql-migration')) {
      const matrix = store.get('sql-migration-study')?.claims_matrix;
      const tasks = (matrix?.rows ?? []).map(({ task_slug }) => ({
        taskSlug: task_slug,
        taskRelPath: 'tasks/demo/' + task_slug,
        taskChecksum: '4'.repeat(64),
        proofStatus: 'proven',
        oraclePassed: true,
        nopFailed: true,
      }));
      return jsonResponse({
        installInputsDigest: '9'.repeat(64),
        customTasks: tasks,
        suites: [
          {
            suitePath: matrix?.suite_name,
            isEditable: true,
            tasks: tasks.map((t) => t.taskRelPath),
            unprovenTasks: [],
          },
        ],
      });
    }
    if (url === '/api/cc/context') {
      return jsonResponse({
        catalog: 'prod_cat',
        kitFolder: '/Workspace/Users/admin/kit',
        target: 'prod',
        probeAppId: 'probe-1',
        workspaceUrl: 'https://ws.example.com',
        user: 'admin@example.com',
      });
    }
    if (url === '/api/cc/warmup') {
      return jsonResponse({ ok: true });
    }
    if (url === '/api/cc/build') {
      return jsonResponse({ buildId: 'test-build' });
    }
    if (url === '/api/cc/assistant/sessions') {
      const list = (opts.assistantSessions ?? []).map((s) => ({
        sessionId: s.sessionId,
        title: s.title,
        createdAt: '2026-12-12T00:00:00Z',
        updatedAt: '2026-12-12T00:01:00Z',
        expiresAt: '2026-12-19T00:00:00Z',
        usage: {
          inputTokens: 10,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 10,
          estimatedUsd: null,
          priceStatus: 'unknown',
        },
      }));
      return jsonResponse({ sessions: list });
    }
    const sessMatch = url.match(/^\/api\/cc\/assistant\/sessions\/([^/?#]+)$/);
    if (sessMatch && method === 'GET') {
      const id = decodeURIComponent(sessMatch[1]);
      const found = (opts.assistantSessions ?? []).find((s) => s.sessionId === id);
      if (!found) return jsonResponse({ error: 'Session not found' }, 404);
      return jsonResponse({
        sessionId: found.sessionId,
        title: found.title,
        createdAt: '2026-12-12T00:00:00Z',
        updatedAt: '2026-12-12T00:01:00Z',
        expiresAt: '2026-12-19T00:00:00Z',
        usage: {
          inputTokens: 10,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          outputTokens: 10,
          estimatedUsd: null,
          priceStatus: 'unknown',
        },
        messages: [
          { id: 'm1', role: 'user', text: 'Stage BYO config files', createdAt: '2026-12-12T00:00:00Z' },
          {
            id: 'm2',
            role: 'assistant',
            text: 'Ready to stage BYO config files to study_config.',
            createdAt: '2026-12-12T00:00:05Z',
            pendingDrafts: found.pendingDrafts ?? [],
            studyProposals: found.studyProposals ?? [],
          },
        ],
      });
    }
    if (url === '/api/cc/assistant/confirm-draft' && method === 'POST') {
      return jsonResponse(
        opts.confirmDraftResponse ?? {
          runId: 0,
          jobId: 0,
          url: null,
          changeId: 'stage-byo-01',
          action: 'stage_byo_study_config',
          changeUrl: '/evals?view=studio&study=byo-study-1',
        },
        202
      );
    }
    if (url.startsWith('/api/cc/draft/runs/')) {
      return jsonResponse({ error: 'Run 0 does not exist' }, 400);
    }

    if (url === '/api/cc/studies' && method === 'GET') {
      return jsonResponse({ studies: [...store.values()], canEdit });
    }
    if (url === '/api/cc/studies' && method === 'POST') {
      const payload = body as { study_id: string; subject: StudySpecRevision['subject'] };
      const created: StudySpecRevision = {
        study_id: payload.study_id,
        revision_num: 1,
        status: 'draft',
        current_step: 2,
        owner_user: 'admin@example.com',
        assistant_session_id: null,
        created_at: '2026-12-12T00:00:00Z',
        subject: payload.subject,
        purpose_brief: null,
        value_card: null,
        value_card_digest: null,
        card_locked_by: null,
        card_locked_at: null,
        metrics: null,
        claims_matrix: null,
        environment: null,
        arms_plan: null,
        study_lock_digest: null,
        study_locked_by: null,
        study_locked_at: null,
      };
      store.set(created.study_id, created);
      return jsonResponse({ study: created }, 201);
    }

    const studyReadoutMatch = url.match(/^\/api\/cc\/studies\/([^/?#]+)\/readout$/);
    if (studyReadoutMatch && method === 'GET') {
      const id = decodeURIComponent(studyReadoutMatch[1]);
      const study = store.get(id);
      if (!study) return jsonResponse({ error: 'Not found' }, 404);
      const configured = opts.readoutByStudy?.[id];
      if (configured && 'status' in configured) {
        return jsonResponse({ error: configured.error, nextAction: configured.nextAction }, configured.status);
      }
      return jsonResponse(
        configured ?? {
          state: 'unavailable',
          studyId: id,
          reason: 'Study results are not connected yet.',
        }
      );
    }

    const studyGetMatch = url.match(/^\/api\/cc\/studies\/([^/?#]+)$/);
    if (studyGetMatch && method === 'GET') {
      const id = decodeURIComponent(studyGetMatch[1]);
      const study = store.get(id);
      if (!study) return jsonResponse({ error: 'Not found' }, 404);
      return jsonResponse({
        study,
        calibrations: calibrationsByStudy[id] ?? [],
        canEdit,
      });
    }

    const revMatch = url.match(/^\/api\/cc\/studies\/([^/?#]+)\/revisions$/);
    if (revMatch && method === 'POST') {
      if (!canEdit) {
        return jsonResponse(
          { error: 'Only workspace approvers can save study revisions.', nextAction: 'Ask a workspace approver.' },
          403
        );
      }
      const id = decodeURIComponent(revMatch[1]);
      const prev = store.get(id);
      if (!prev) return jsonResponse({ error: 'Not found' }, 404);
      const { expected_revision, ...patch } = body as Partial<StudySpecRevision> & { expected_revision?: unknown };
      if (typeof expected_revision !== 'number' || !Number.isInteger(expected_revision) || expected_revision < 1) {
        return jsonResponse(
          {
            error: 'expected_revision is required as a positive integer.',
            nextAction: 'Reload the latest revision and retry.',
          },
          400
        );
      }
      if (expected_revision !== prev.revision_num) {
        return jsonResponse(
          {
            error: `Revision conflict: study "${id}" is at revision ${prev.revision_num}, not ${expected_revision}.`,
            nextAction: 'Reload the latest revision and request a fresh diff before saving.',
          },
          409
        );
      }
      const updated: StudySpecRevision = {
        ...prev,
        ...patch,
        revision_num: prev.revision_num + 1,
      };
      store.set(id, updated);
      return jsonResponse({ study: updated }, 201);
    }

    const lockCardMatch = url.match(/^\/api\/cc\/studies\/([^/?#]+)\/lock-card$/);
    if (lockCardMatch && method === 'POST') {
      const id = decodeURIComponent(lockCardMatch[1]);
      const prev = store.get(id);
      if (!prev) return jsonResponse({ error: 'Not found' }, 404);
      const payload = body as { value_card: StudyValueCard };
      const updated: StudySpecRevision = {
        ...prev,
        revision_num: prev.revision_num + 1,
        status: 'card_locked',
        current_step: 4,
        value_card: payload.value_card,
        value_card_digest: ZERO_DIGEST_B,
        card_locked_by: 'admin@example.com',
        card_locked_at: '2026-12-12T00:05:00Z',
      };
      store.set(id, updated);
      return jsonResponse({ study: updated }, 201);
    }

    const lockStudyMatch = url.match(/^\/api\/cc\/studies\/([^/?#]+)\/lock-study$/);
    if (lockStudyMatch && method === 'POST') {
      const id = decodeURIComponent(lockStudyMatch[1]);
      const prev = store.get(id);
      if (!prev) return jsonResponse({ error: 'Not found' }, 404);
      const payload = body as Partial<StudySpecRevision>;
      const updated: StudySpecRevision = {
        ...prev,
        ...payload,
        claims_matrix: { ...payload.claims_matrix!, sealed_suite_digest: sha256Utf8Hex('4'.repeat(64)) },
        revision_num: prev.revision_num + 1,
        status: 'study_locked',
        current_step: 8,
        study_lock_digest: ZERO_DIGEST_C,
        study_locked_by: 'admin@example.com',
        study_locked_at: '2026-12-12T00:10:00Z',
      };
      store.set(id, updated);
      return jsonResponse({ study: updated }, 201);
    }

    if (url === '/api/cc/actions/prepare' && method === 'POST') {
      const payload = body as {
        action_name: 'launch_known_answer' | 'launch_eval_run';
        params: {
          job_key?: string;
          suite?: string;
          arms?: unknown[];
          attempts?: number;
          n_concurrent?: number;
          reason?: string;
          calibration_mode?: boolean;
          study_id?: string;
          study_revision?: number;
          value_card_digest?: string;
          study_lock_digest?: string;
          study_suite_digest?: string;
          study_run_kind?: 'calibration' | 'measurement';
        };
      };
      const isKa = payload.action_name === 'launch_known_answer';
      const isMeasurement = payload.params.study_run_kind === 'measurement';
      const suite = payload.params.suite ?? '';
      return jsonResponse({
        confirm_token: isKa ? 'tok-ka-prod-1' : isMeasurement ? 'tok-meas-prod-1' : 'tok-cal-prod-1',
        confirm_token_id: isKa ? 'tid-ka-1' : isMeasurement ? 'tid-meas-1' : 'tid-cal-1',
        expires_at: '2026-12-12T01:00:00Z',
        card: {
          action_name: payload.action_name,
          job_key: isKa ? 'cap_known_answer' : (payload.params.job_key ?? 'cap_harbor_regression'),
          target_resource: isKa ? 'cap_known_answer:42' : 'cap_harbor_regression:77',
          suite,
          arms: Array.isArray(payload.params.arms) ? payload.params.arms : [],
          attempts: Number(payload.params.attempts ?? 1),
          n_concurrent: Number(payload.params.n_concurrent ?? 1),
          estimated_cost_usd: isKa ? 0 : 1.25,
          cost_basis_note: isKa ? 'Deterministic reference/nop check ($0.00).' : 'Estimated from prices.yaml.',
          spend_counting_note: 'Counts against 24h cap.',
          requires_unknown_cost_ack: false,
          unknown_cost_warning: null,
          reason: typeof payload.params.reason === 'string' ? payload.params.reason : null,
          target_part: null,
          params_sha256: ZERO_DIGEST_D,
          params_summary: `suite=${suite}`,
          clicked_by: 'admin@example.com',
          audit_notice: 'Recorded to cap_obs.app_actions_v1.',
          daily_spent_usd: 0,
          daily_cap_usd: 50,
          max_launch_usd: 25,
          has_invisible_unicode: false,
          expires_at: '2026-12-12T01:00:00Z',
          calibration_mode: payload.params.calibration_mode === true,
          study_binding: payload.params.study_id
            ? {
                study_id: payload.params.study_id,
                study_revision: Number(payload.params.study_revision ?? 1),
                value_card_digest: payload.params.value_card_digest ?? ZERO_DIGEST_B,
                study_lock_digest: payload.params.study_lock_digest ?? ZERO_DIGEST_C,
                ...(payload.params.study_suite_digest ? { study_suite_digest: payload.params.study_suite_digest } : {}),
                study_run_kind: payload.params.study_run_kind ?? 'calibration',
              }
            : undefined,
        },
      });
    }

    if (url === '/api/cc/actions/confirm' && method === 'POST') {
      const payload = body as { confirm_token: string };
      const isKa = payload.confirm_token === 'tok-ka-prod-1';
      return jsonResponse({
        action_id: isKa ? 'act-ka-prod-1' : 'act-cal-prod-1',
        action_name: isKa ? 'launch_known_answer' : 'launch_eval_run',
        job_key: isKa ? 'cap_known_answer' : 'cap_harbor_regression',
        job_id: isKa ? 42 : 77,
        run_id: isKa ? 'job-ka-9001' : 'job-cal-9002',
        result_ref: null,
        estimated_cost_usd: isKa ? 0 : 1.25,
      });
    }

    const stageMatch = url.match(/^\/api\/cc\/studies\/([^/?#]+)\/byo-config-stage$/);
    if (stageMatch && method === 'POST') {
      if (!canEdit) return jsonResponse({ error: 'Approver required' }, 403);
      const id = decodeURIComponent(stageMatch[1]);
      const payload = body as { bundle_slug: string; files: StudyByoStagedFileInput[] };
      try {
        const { resultPreview } = validateAndPrepareByoStudyConfigStage({
          catalog: 'prod_cat',
          studyId: id,
          bundleSlug: payload.bundle_slug,
          files: payload.files,
        });
        return jsonResponse({ staged: resultPreview });
      } catch (e) {
        return jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 400);
      }
    }

    return jsonResponse({ ok: true });
  };

  const fetchMock = vi.fn(
    (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => Promise.resolve(handleFetch(input, init))
  );

  vi.stubGlobal('fetch', fetchMock);
  return { calls, store, fetchMock };
}

async function mountRealApp(dom: ReturnType<typeof installTestDom>, route = '/evals?view=studio') {
  clearSwrCache();
  routerHarness.initialRouteEntry = route;
  const container = dom.document.createElement('div');
  const mounted = mountReact(<App />, container);
  await flushMicrotasks(12);
  return {
    container,
    unmount: () => {
      mounted.unmount();
    },
  };
}

// ---------------------------------------------------------------------------
// Production-mount test suite (Verifier-adopted 4-part spec, next11)
// ---------------------------------------------------------------------------

describe('App production-mount harness — Value Study Studio (real <App />, fetch-only mocks)', () => {
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    dom = installTestDom();
    if (typeof HTMLElement !== 'undefined' && !HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = vi.fn();
    }
  });

  afterEach(() => {
    dom.cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  // =========================================================================
  // PART 1: No enabled no-op buttons in each Studio state
  // =========================================================================

  it('Part 1: every enabled button in StudyStudio empty, draft (Steps 1/3/4/5/6/7), and card_locked states has a real wired handler (Audit Rows 1, 4, 6, 7, 8)', async () => {
    // Empty state check
    installFetchMock({ studies: [] });
    const emptyApp = await mountRealApp(dom);
    const emptyStudio = findByTestId(emptyApp.container, 'studio-interview');
    expect(emptyStudio).toBeTruthy();
    const emptyEnabledBtns = findNodes(emptyStudio!, (n) => n.tagName === 'BUTTON' && !isButtonDisabled(n));
    for (const btn of emptyEnabledBtns) {
      expect(typeof reactPropsOf(btn)?.onClick).toBe('function');
    }
    emptyApp.unmount();

    // Draft & card_locked state check across Steps 1, 3, 4, 5, 6, 7
    const draftStudy = makeStudy({ status: 'draft', current_step: 1 });
    installFetchMock({ studies: [draftStudy] });
    const draftApp = await mountRealApp(dom);
    expect(findByTestId(draftApp.container, 'study-studio')).toBeTruthy();

    for (const step of [1, 3, 4, 5, 6, 7]) {
      const stepBtn = findByTestId(draftApp.container, `studio-step-btn-${step}`);
      expect(stepBtn).toBeTruthy();
      await clickNode(stepBtn);
      await flushMicrotasks(4);

      const studioRoot = findByTestId(draftApp.container, 'study-studio');
      expect(studioRoot).toBeTruthy();
      const enabledBtns = findNodes(studioRoot!, (n) => n.tagName === 'BUTTON' && !isButtonDisabled(n));
      expect(enabledBtns.length).toBeGreaterThan(0);
      for (const btn of enabledBtns) {
        const hasHandler = typeof reactPropsOf(btn)?.onClick === 'function';
        expect(
          hasHandler,
          `Enabled button on step ${step} (${btn.getAttribute?.('data-testid') ?? btn.textContent}) has no onClick`
        ).toBe(true);
      }
    }
    draftApp.unmount();
  });

  it('Part 1 [Audit Row 9a]: Step 8 Trust Check enabled action buttons (launch-known-answer-btn, launch-calibration-btn, proceed-step9-btn) must not be silent no-ops in study_locked/calibrated states', async () => {
    const sealedStudy = makeStudy({
      status: 'study_locked',
      current_step: 8,
      value_card_digest: ZERO_DIGEST_B,
      card_locked_by: 'admin@example.com',
      card_locked_at: '2026-12-12T00:05:00Z',
      study_lock_digest: ZERO_DIGEST_C,
      study_locked_by: 'admin@example.com',
      study_locked_at: '2026-12-12T00:10:00Z',
    });
    const receipt = makeCalibratedReceipt(sealedStudy);
    const mock = installFetchMock({
      studies: [sealedStudy],
      calibrationsByStudy: { [sealedStudy.study_id]: [receipt] },
    });

    const app = await mountRealApp(dom);
    expect(findByTestId(app.container, 'study-step-8')).toBeTruthy();

    const actionTestIds = ['launch-known-answer-btn', 'launch-calibration-btn', 'proceed-step9-btn'] as const;
    for (const testId of actionTestIds) {
      const btn = findByTestId(app.container, testId);
      expect(btn).toBeTruthy();
      if (!isButtonDisabled(btn!)) {
        const callsBefore = mock.calls.length;
        const domBefore = serializeTreeValues(app.container);
        const handler = reactPropsOf(btn!)?.onClick;
        expect(typeof handler, `${testId} is enabled in production but has no onClick handler`).toBe('function');
        await clickNode(btn);
        await flushMicrotasks(4);
        const didSomething = mock.calls.length > callsBefore || serializeTreeValues(app.container) !== domBefore;
        expect(didSomething, `${testId} is enabled in production but clicking it was a silent no-op`).toBe(true);
      }
    }
    app.unmount();
  });

  // =========================================================================
  // PART 2: Real UI walkthrough from GET /api/cc/studies -> [] + Step gaps
  // =========================================================================

  it('Part 2: real UI walkthrough from GET /api/cc/studies -> [] creates a standard study and completes connected Steps 3, 4, 5, 6 (OBO stage + save), and 7 (seal) via real DOM interactions (Audit Rows 1, 2, 4, 5, 6, 7, 8)', async () => {
    const mock = installFetchMock({ studies: [] });
    const app = await mountRealApp(dom);

    // Starts from empty state returned by GET /api/cc/studies -> []
    expect(findByTestId(app.container, 'studio-interview')).toBeTruthy();
    await clickNode(findByTestId(app.container, 'studio-manual-mode'));
    expect(mock.calls.some((c) => c.method === 'GET' && c.url === '/api/cc/studies')).toBe(true);

    // Step 1: create standard (non-BYO) study via real inputs
    await setInputValue(findById(app.container, 'new-study-id'), 'sql-migration-study');
    await setInputValue(findById(app.container, 'new-subject-ref'), 'skills/sql-migration/v1');
    await setInputValue(findById(app.container, 'new-example-ids'), 'ex-001, ex-002');
    const createBtn = findByTestId(app.container, 'create-study-btn');
    expect(createBtn).toBeTruthy();
    expect(isButtonDisabled(createBtn!)).toBe(false);
    await clickNode(createBtn);
    await flushMicrotasks(6);

    expect(mock.calls.some((c) => c.method === 'POST' && c.url === '/api/cc/studies')).toBe(true);
    expect(findByTestId(app.container, 'study-studio')).toBeTruthy();

    // Step 3: navigate via step rail, fill Value Card fields, and lock card (POST /lock-card)
    await clickNode(findByTestId(app.container, 'studio-step-btn-3'));
    await flushMicrotasks(4);
    expect(findByTestId(app.container, 'value-card-editor')).toBeTruthy();

    await setInputValue(findById(app.container, 'claim-dir-C1'), 'better');
    await setInputValue(findById(app.container, 'claim-text-C1'), 'Improves SQL migration pass rate');
    await setInputValue(findById(app.container, 'claim-gt-ref-C1'), 'pytest tests/sql_migration/');
    await setInputValue(findById(app.container, 'claim-falsifier-C1'), 'Worse or broken verdict on suite');
    await setInputValue(findById(app.container, 'value-card-caveat'), 'Measures workspace suite, not productivity.');

    const lockCardBtn = findByTestId(app.container, 'lock-value-card-btn');
    expect(lockCardBtn).toBeTruthy();
    expect(isButtonDisabled(lockCardBtn!)).toBe(false);
    await clickNode(lockCardBtn);
    await flushMicrotasks(6);
    expect(
      mock.calls.some((c) => c.method === 'POST' && c.url === '/api/cc/studies/sql-migration-study/lock-card')
    ).toBe(true);

    // Step 4: MetricCatalogBuilder auto-advanced; add a metric, fill name/description, and save
    expect(findByTestId(app.container, 'metric-catalog-builder')).toBeTruthy();
    const addMetricBtn = findNodes(
      findByTestId(app.container, 'metric-catalog-builder')!,
      (n) => n.tagName === 'BUTTON' && /add/i.test(n.textContent ?? '')
    )[0];
    expect(addMetricBtn).toBeTruthy();
    await clickNode(addMetricBtn);
    await flushMicrotasks(4);
    const metricNameInput = findNodes(findByTestId(app.container, 'metric-catalog-builder')!, (n) =>
      (n.getAttribute?.('id') ?? '').startsWith('m-name-')
    )[0];
    const metricDescInput = findNodes(findByTestId(app.container, 'metric-catalog-builder')!, (n) =>
      (n.getAttribute?.('id') ?? '').startsWith('m-desc-')
    )[0];
    expect(metricNameInput).toBeTruthy();
    await setInputValue(metricNameInput, 'Migration Pass Rate');
    expect(isButtonDisabled(findByTestId(app.container, 'save-metrics-btn')!)).toBe(true);
    expect(findByTestId(app.container, 'metric-catalog-builder')?.textContent).toContain('migration_pass_rate');
    await setInputValue(metricNameInput, 'migration_pass_rate');
    if (metricDescInput) await setInputValue(metricDescInput, 'Deterministic verifier pass rate.');

    const saveMetricsBtn = findByTestId(app.container, 'save-metrics-btn');
    expect(saveMetricsBtn).toBeTruthy();
    expect(isButtonDisabled(saveMetricsBtn!)).toBe(false);
    await clickNode(saveMetricsBtn);
    await flushMicrotasks(6);

    // Step 5: ClaimsMatrixView auto-advanced; add row, fill fields, and save claims matrix
    expect(findByTestId(app.container, 'claims-matrix-view')).toBeTruthy();
    const addRowBtn = findNodes(
      findByTestId(app.container, 'claims-matrix-view')!,
      (n) => n.tagName === 'BUTTON' && /add/i.test(n.textContent ?? '')
    )[0];
    if (addRowBtn) {
      await clickNode(addRowBtn);
      await flushMicrotasks(4);
    }
    const suiteNameInput = findById(app.container, 'matrix-suite-name');
    if (suiteNameInput) await setInputValue(suiteNameInput, 'sql-migration-suite');
    const matrixInputs = findNodes(
      findByTestId(app.container, 'claims-matrix-view')!,
      (n) => n.tagName === 'INPUT' || n.tagName === 'TEXTAREA'
    );
    for (const input of matrixInputs) {
      const id = input.getAttribute?.('id') ?? '';
      if (id.startsWith('row-worktype-')) await setInputValue(input, 'sql_migration');
      if (id.startsWith('row-goal-')) await setInputValue(input, 'Migrate legacy query to Unity Catalog SQL');
      if (id.startsWith('row-rule-')) await setInputValue(input, 'All verifier pytest assertions pass');
    }
    // Bare suite name must keep Step 5 Save disabled; canonical suite path unlocks it.
    expect(isButtonDisabled(findByTestId(app.container, 'save-matrix-btn')!)).toBe(true);
    if (suiteNameInput) await setInputValue(suiteNameInput, 'envs/prod/suites/sql-migration.yaml');
    // Bind the prose reminder to the required check before approving its pass rule.
    const useChecks = findByTestId(app.container, 'link-required-0');
    expect(useChecks).toBeTruthy();
    await clickNode(useChecks);
    await flushMicrotasks(4);
    expect(findByTestId(app.container, 'claims-matrix-view')?.textContent).toContain('Pass rule on save');
    const saveMatrixBtnReady = findByTestId(app.container, 'save-matrix-btn');
    expect(saveMatrixBtnReady).toBeTruthy();
    expect(isButtonDisabled(saveMatrixBtnReady!)).toBe(false);
    await clickNode(saveMatrixBtnReady);
    await flushMicrotasks(6);

    // Step 6: OBO stage BYO config + save environment
    expect(findByTestId(app.container, 'study-step-6')).toBeTruthy();
    await setInputValue(findById(app.container, 'step6-byo-strategy'), 'hash_pinned_requirements');
    await setInputValue(findById(app.container, 'step6-stage-driver'), 'print("ok")');
    await setInputValue(
      findById(app.container, 'step6-reqs-lock'),
      `custom-agent-sdk==1.2.3 --hash=sha256:${ZERO_DIGEST_A}`
    );
    const stageBtn = findByTestId(app.container, 'stage-byo-config-btn');
    expect(stageBtn).toBeTruthy();
    expect(isButtonDisabled(stageBtn!)).toBe(false);
    await clickNode(stageBtn);
    await flushMicrotasks(6);
    expect(
      mock.calls.some((c) => c.method === 'POST' && c.url === '/api/cc/studies/sql-migration-study/byo-config-stage')
    ).toBe(true);
    expect(findByTestId(app.container, 'step6-staged-receipt')).toBeTruthy();

    const saveStep6Btn = findByTestId(app.container, 'save-step6-btn');
    expect(saveStep6Btn).toBeTruthy();
    expect(isButtonDisabled(saveStep6Btn!)).toBe(false);
    await clickNode(saveStep6Btn);
    await flushMicrotasks(6);

    // Step 7: Seal Study Lock (POST /lock-study)
    expect(findByTestId(app.container, 'study-step-7')).toBeTruthy();
    expect(isButtonDisabled(findByTestId(app.container, 'seal-study-lock-btn')!)).toBe(true);
    await clickNode(findByTestId(app.container, 'step7-add-arm-btn'));
    await flushMicrotasks(4);
    await setInputValue(findByTestId(app.container, 'step7-arm-skills-0'), 'skills/sql-migration/v2');
    await flushMicrotasks(8);
    const sealBtn = findByTestId(app.container, 'seal-study-lock-btn');
    expect(sealBtn).toBeTruthy();
    expect(isButtonDisabled(sealBtn!)).toBe(false);
    await clickNode(sealBtn);
    await flushMicrotasks(6);
    expect(
      mock.calls.find((c) => c.method === 'POST' && c.url === '/api/cc/studies/sql-migration-study/lock-study')?.body
    ).toMatchObject({ expected_suite_digest: sha256Utf8Hex('4'.repeat(64)) });

    app.unmount();
  });

  it('Part 2 [Audit Row 1a]: header exposes a "New Study" trigger once at least one study exists', async () => {
    installFetchMock({ studies: [makeStudy()] });
    const app = await mountRealApp(dom);
    const studio = findByTestId(app.container, 'study-studio');
    expect(studio).toBeTruthy();

    const newStudyBtn = findNodes(
      studio!,
      (n) =>
        n.tagName === 'BUTTON' &&
        (n.getAttribute?.('data-testid') === 'new-study-btn' || /new study/i.test(n.textContent ?? ''))
    )[0];
    expect(newStudyBtn).toBeTruthy();
    app.unmount();
  });

  it('Part 2 [Audit Row 2]: empty-state Step 1 intake allows creating a byo_agent_runtime study end-to-end from the UI', async () => {
    const mock = installFetchMock({ studies: [] });
    const app = await mountRealApp(dom);
    expect(findByTestId(app.container, 'studio-interview')).toBeTruthy();
    await clickNode(findByTestId(app.container, 'studio-manual-mode'));

    await setInputValue(findById(app.container, 'new-study-id'), 'byo-walkthrough-study');
    await setInputValue(findById(app.container, 'new-subject-kind'), 'byo_agent_runtime');
    await setInputValue(findById(app.container, 'new-subject-ref'), 'byo/factory-v1');
    await setInputValue(findById(app.container, 'new-example-ids'), 'ex-byo-1');

    // If BYO create inputs exist, fill them in
    const sdkPkg = findById(app.container, 'new-byo-sdk-pkg') ?? findById(app.container, 'step1-byo-sdk-pkg');
    const sdkSha = findById(app.container, 'new-byo-sdk-sha') ?? findById(app.container, 'step1-byo-sdk-sha');
    const agentDir = findById(app.container, 'new-byo-agent-dir') ?? findById(app.container, 'step1-byo-agent-dir');
    const driverArgv =
      findById(app.container, 'new-byo-driver-argv') ?? findById(app.container, 'step1-byo-driver-argv');
    if (sdkPkg) await setInputValue(sdkPkg, 'custom-agent-sdk==1.2.3');
    if (sdkSha) await setInputValue(sdkSha, ZERO_DIGEST_A);
    if (agentDir) await setInputValue(agentDir, '/Volumes/prod_cat/cap_evals/study_config/byo/factory/config');
    if (driverArgv) {
      await setInputValue(driverArgv, '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]');
    }

    const createBtn = findByTestId(app.container, 'create-study-btn');
    expect(createBtn).toBeTruthy();
    expect(isButtonDisabled(createBtn!)).toBe(false);
    await clickNode(createBtn);
    await flushMicrotasks(6);

    const postCall = mock.calls.find((c) => c.method === 'POST' && c.url === '/api/cc/studies');
    expect(postCall).toBeTruthy();
    app.unmount();
  });

  it('Part 2 [Audit Row 3a]: Step 2 Purpose Brief exposes inputs for citations and pillars so save-step2-btn can be enabled and submitted on a newly created study', async () => {
    const mock = installFetchMock({ studies: [] });
    const app = await mountRealApp(dom);
    expect(findByTestId(app.container, 'studio-interview')).toBeTruthy();
    await clickNode(findByTestId(app.container, 'studio-manual-mode'));

    await setInputValue(findById(app.container, 'new-study-id'), 'new-step2-study');
    await setInputValue(findById(app.container, 'new-subject-ref'), 'skills/sql-migration/v1');
    await setInputValue(findById(app.container, 'new-example-ids'), 'ex-001');
    await clickNode(findByTestId(app.container, 'create-study-btn'));
    await flushMicrotasks(6);

    // Studio automatically lands on Step 2 with purpose_brief === null
    const step2 = findByTestId(app.container, 'study-step-2');
    expect(step2).toBeTruthy();

    await setInputValue(findById(app.container, 'step2-summary'), 'Evaluate governed SQL migration skill.');

    // Fill any citation / pillar inputs if present
    const step2Inputs = findNodes(step2!, (n) => n.tagName === 'INPUT' || n.tagName === 'TEXTAREA');
    for (const inp of step2Inputs) {
      const id = (inp.getAttribute?.('id') ?? '').toLowerCase();
      if (id.includes('citation') && id.includes('ref')) await setInputValue(inp, 'ex-001');
      if (id.includes('citation') && id.includes('source')) await setInputValue(inp, 'benchmark_examples');
      if (id.includes('pillar') && id.includes('title')) await setInputValue(inp, 'Correctness');
      if (id.includes('pillar') && (id.includes('desc') || id.includes('detail'))) {
        await setInputValue(inp, 'Pass deterministic migration verifiers.');
      }
    }

    const saveBtn = findByTestId(app.container, 'save-step2-btn');
    expect(saveBtn).toBeTruthy();
    expect(isButtonDisabled(saveBtn!)).toBe(false);
    await clickNode(saveBtn);
    await flushMicrotasks(6);

    expect(mock.calls.some((c) => c.method === 'POST' && c.url === '/api/cc/studies/new-step2-study/revisions')).toBe(
      true
    );
    expect(mock.calls.find((c) => c.url === '/api/cc/studies/new-step2-study/revisions')?.body).toMatchObject({
      expected_revision: 1,
    });
    app.unmount();
  });

  it('Part 2 [Audit Row 5]: Step 6 provides an UI input or explicit Assistant guidance for allowed_cli_executables consumed by Step 4 MetricCatalogBuilder', async () => {
    installFetchMock({ studies: [makeStudy({ current_step: 6 })] });
    const app = await mountRealApp(dom);
    const step6 = findByTestId(app.container, 'study-step-6');
    expect(step6).toBeTruthy();

    const hasInput =
      findNodes(
        step6!,
        (n) =>
          (n.tagName === 'INPUT' || n.tagName === 'TEXTAREA') &&
          /allowed[_-]?cli|cli[_-]?exec/i.test(
            `${n.getAttribute?.('id') ?? ''} ${n.getAttribute?.('data-testid') ?? ''} ${n.getAttribute?.('aria-label') ?? ''}`
          )
      ).length > 0;
    const text = serializeTreeValues(step6!);
    const hasExplicitNote = /allowed_cli_executables/i.test(text) && /assistant/i.test(text);
    expect(hasInput || hasExplicitNote).toBe(true);
    app.unmount();
  });

  it('Part 2 [Audit Row 7]: Step 6 either triggers images/<slug>.yaml recipe drafting from the UI or honestly states the image recipe is drafted via the Assistant', async () => {
    installFetchMock({ studies: [makeStudy({ current_step: 6 })] });
    const app = await mountRealApp(dom);
    const step6 = findByTestId(app.container, 'study-step-6');
    expect(step6).toBeTruthy();

    const hasImageDraftButton =
      findNodes(step6!, (n) => n.tagName === 'BUTTON' && /draft.*image|image.*recipe/i.test(n.textContent ?? ''))
        .length > 0;
    const text = serializeTreeValues(step6!);
    const statesAssistantPath = /images\/<slug>\.yaml/i.test(text) && /assistant/i.test(text);
    expect(hasImageDraftButton || statesAssistantPath).toBe(true);
    app.unmount();
  });

  it('Part 2 [Audit Row 8b]: Step 7 candidate arm count excludes current baseline from candidate count', async () => {
    // DEFAULT_ARMS_PLAN has 2 entries: current + candidate (1 candidate arm, not 2)
    installFetchMock({ studies: [makeStudy({ current_step: 7 })] });
    const app = await mountRealApp(dom);
    const step7 = findByTestId(app.container, 'study-step-7');
    expect(step7).toBeTruthy();

    const text = serializeTreeValues(step7!);
    expect(text).not.toContain('2 candidate arm(s) + implicit current baseline U');
    app.unmount();
  });

  it('Part 2 [Audit Row 10]: Studio step rail exposes Step 9 (Launch Study Run) and preserves current_step === 9 instead of remapping to Step 8', async () => {
    installFetchMock({ studies: [makeStudy({ status: 'calibrated', current_step: 9 })] });
    const app = await mountRealApp(dom);
    expect(findByTestId(app.container, 'study-step-rail')).toBeTruthy();

    const step9Btn = findByTestId(app.container, 'studio-step-btn-9');
    const step8Btn = findByTestId(app.container, 'studio-step-btn-8');
    expect(step9Btn).toBeTruthy();
    expect(step8Btn).toBeTruthy();
    expect(step9Btn!.getAttribute?.('data-variant')).toBe('default');
    expect(step8Btn!.getAttribute?.('data-variant')).toBe('outline');
    expect(findByTestId(app.container, 'step9-launch-panel')).toBeTruthy();
    expect(findByTestId(app.container, 'trust-check-panel')).toBeUndefined();
    expect(findByTestId(app.container, 'trust-check-controller')).toBeUndefined();
    app.unmount();
  });

  it('Part 2 [Audit Row 11]: Step 10 Readout does not falsely claim "No completed Step 9 evaluation run yet" on a completed study', async () => {
    const completedStudy = makeStudy({
      status: 'completed',
      current_step: 10,
      value_card_digest: ZERO_DIGEST_B,
      card_locked_by: 'admin@example.com',
      card_locked_at: '2026-12-12T00:05:00Z',
      study_lock_digest: ZERO_DIGEST_C,
      study_locked_by: 'admin@example.com',
      study_locked_at: '2026-12-12T00:10:00Z',
    });
    installFetchMock({ studies: [completedStudy] });
    const app = await mountRealApp(dom);
    expect(findByTestId(app.container, 'study-studio')).toBeTruthy();

    await clickNode(findByTestId(app.container, 'studio-step-btn-10'));
    await flushMicrotasks(4);

    const text = serializeTreeValues(app.container);
    expect(text).not.toContain('No completed Step 9 evaluation run yet');
    app.unmount();
  });

  // =========================================================================
  // PART 3: No literal `/Volumes/catalog/` and no `/api/cc/draft/runs/0`
  // =========================================================================

  it('Part 3 [Audit Row 3b]: Step 2 BYO brief must not render or submit literal /Volumes/catalog/ placeholder path', async () => {
    installFetchMock({ studies: [makeByoStudy({ current_step: 2 })] });
    const app = await mountRealApp(dom);
    expect(findByTestId(app.container, 'study-step-2')).toBeTruthy();

    await setInputValue(
      findById(app.container, 'step2-byo-invocation'),
      'Direct execve driver calling AI Gateway with SANDBOX_TOKEN_COMMAND'
    );
    await flushMicrotasks(4);

    const rendered = serializeTreeValues(app.container);
    expect(rendered).not.toContain('/Volumes/catalog/');
    app.unmount();
  });

  it('Part 3 [Audit Row 8a]: Step 7 Propose 4 canonical arms must not render or submit literal /Volumes/catalog/ placeholder path', async () => {
    const mock = installFetchMock({ studies: [makeByoStudy({ current_step: 7 })] });
    const app = await mountRealApp(dom);
    expect(findByTestId(app.container, 'study-step-7')).toBeTruthy();

    await clickNode(findByTestId(app.container, 'propose-canonical-byo-arms-btn'));
    await clickNode(findByTestId(app.container, 'save-arms-plan-btn'));
    await flushMicrotasks(6);

    const revCall = mock.calls.find((c) => c.method === 'POST' && c.url === '/api/cc/studies/byo-study-1/revisions');
    expect(revCall).toBeTruthy();
    expect(revCall!.body).toMatchObject({ expected_revision: 1 });
    expect(JSON.stringify(revCall!.body)).not.toContain('/Volumes/catalog/');
    expect(serializeTreeValues(app.container)).not.toContain('/Volumes/catalog/');
    app.unmount();
  });

  it('Part 3 [Audit Row 14]: confirming Assistant stage_byo_study_config proposal through real App + AssistantDrawer must never request /api/cc/draft/runs/0', async () => {
    const proposal: PendingDraftProposal = {
      proposalToken: 'tok-stage-byo-01',
      action: 'stage_byo_study_config',
      changeId: 'stage-byo-01',
      summary: 'Stage config/driver.py onto governed UC Volume cap_evals.study_config',
      touchesAccess: false,
      params: { study_id: 'byo-study-1', bundle_slug: 'factory-v1' },
      expiresAt: '2099-01-01T00:00:00Z',
    };
    const mock = installFetchMock({
      studies: [makeByoStudy()],
      assistantSessions: [
        {
          sessionId: 'sess-byo-1',
          title: 'Stage BYO driver',
          pendingDrafts: [proposal],
        },
      ],
      confirmDraftResponse: {
        runId: 0,
        jobId: 0,
        url: null,
        changeId: 'stage-byo-01',
        action: 'stage_byo_study_config',
        changeUrl: '/evals?view=studio&study=byo-study-1',
      },
    });

    const app = await mountRealApp(dom);
    expect(findByTestId(app.container, 'study-studio')).toBeTruthy();

    // Open the real <AssistantDrawer /> via App's production custom event
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CAP_OPEN_ASSISTANT_EVENT));
      await Promise.resolve();
    });
    await flushMicrotasks(10);

    // Select the session if not already auto-selected
    const sessBtn = findNodes(
      app.container,
      (n) => n.tagName === 'BUTTON' && (n.textContent ?? '').includes('Stage BYO driver')
    )[0];
    if (sessBtn) {
      await clickNode(sessBtn);
      await flushMicrotasks(8);
    }

    const confirmBtn = findNodes(
      app.container,
      (n) => n.tagName === 'BUTTON' && /confirm/i.test(n.textContent ?? '') && !isButtonDisabled(n)
    )[0];
    expect(confirmBtn, 'Confirm button on stage_byo_study_config DraftProposalCard must render').toBeTruthy();

    await clickNode(confirmBtn);
    await flushMicrotasks(10);

    expect(mock.calls.some((c) => c.method === 'POST' && c.url === '/api/cc/assistant/confirm-draft')).toBe(true);
    expect(mock.calls.some((c) => c.url.includes('/api/cc/draft/runs/0'))).toBe(false);
    app.unmount();
  });

  // =========================================================================
  // PART 4: Route-to-UI parity against reviewed UNWIRED_ROUTES allowlist +
  //         cross-layer Studio audit contracts (Audit Rows 9b, 9c, 12, 13, 15)
  // =========================================================================

  it('Part 4: every registered /api/cc/* server route has a production client caller or is in the reviewed UNWIRED_ROUTES allowlist (with file:line and owner), with zero stale entries (Audit Rows 1, 12, 15)', () => {
    const appRoot = process.cwd();
    const serverDir = path.join(appRoot, 'server');
    const clientDir = path.join(appRoot, 'client/src');

    const walk = (dir: string, out: string[] = []): string[] => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(full);
      }
      return out;
    };

    // Reviewed allowlist of server routes intentionally or currently unwired in production client code.
    // Every entry MUST cite its exact `file:line`, `owner`, and `reason`.
    // Adding a new unwired server route fails CI until reviewed; wiring an allowlisted route
    // fails CI until its stale entry is removed.
    const UNWIRED_ROUTES: Readonly<
      Record<string, { fileLine: string; owner: string; auditRow?: string; reason: string }>
    > = {
      'GET /api/cc/change-sets/:id/files': {
        fileLine: 'server/changes.ts:2160',
        owner: 'owner (route alias)',
        reason:
          'Backwards-compatible alias for GET /api/cc/changes/:id/files (called by client/src/pages/ChangeSet.tsx:367).',
      },
      'GET /api/cc/skills/staged': {
        fileLine: 'server/skills-staging.ts:1153',
        owner: 'app-lane',
        reason: 'Read-only listing companion to POST /api/cc/skills/stage; no direct client UI caller yet.',
      },
      'GET /api/cc/studies/pr-staging': {
        fileLine: 'server/pr-staging.ts:599',
        owner: 'app-lane (next12)',
        auditRow: 'Row 15',
        reason: 'P2-1 PR staging list route has zero client callers and no pr_import Job in jobs.yml.',
      },
      'GET /api/cc/studies/pr-staging/:stagingId': {
        fileLine: 'server/pr-staging.ts:608',
        owner: 'app-lane (next12)',
        auditRow: 'Row 15',
        reason: 'P2-1 PR staging detail route has zero client callers.',
      },
      'DELETE /api/cc/studies/pr-staging/:stagingId': {
        fileLine: 'server/pr-staging.ts:619',
        owner: 'app-lane (next12)',
        auditRow: 'Row 15',
        reason: 'P2-1 PR staging delete route has zero client callers.',
      },
      'POST /api/cc/studies/pr-staging': {
        fileLine: 'server/pr-staging.ts:647',
        owner: 'app-lane (next12)',
        auditRow: 'Row 15',
        reason: 'P2-1 PR staging create route has zero client callers.',
      },
    };

    const clientCorpus = walk(clientDir)
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('\n');
    // These APIs have production callers in the independently packaged CLI.
    // Check the specific calls so a removed caller still breaks route parity.
    const terminalRoot = path.resolve(appRoot, '../../../clients/harnessops/src/harnessops');
    const terminalRoutes = new Map([
      ['GET /api/cc/cli/version', { file: 'transport.py', call: 'self._json("/api/cc/cli/version"' }],
      [
        'POST /api/cc/studies/:id/reader-registration',
        { file: 'reader_request.py', call: 'client.post(path+"/reader-registration",payload)' },
      ],
      [
        'GET /api/cc/benchmarks/adoption-proof/:run',
        { file: 'install.py', call: 'client.get(f"{_BENCH}/adoption-proof/{run}",params=dict(task))' },
      ],
      [
        'GET /api/cc/studies/:id/results',
        { file: 'read.py', call: 'client.get(f"{_STUDIES}/{_study_id(study_id)}/results"' },
      ],
      [
        'GET /api/cc/draft/changes/:changeId/runs/:run',
        { file: 'install.py', call: 'client.get(f"{_API}/draft/changes/{change_id}/runs/{selected}"' },
      ],
    ]);

    const registeredRoutes: Array<{ key: string; fileLine: string }> = [];
    for (const file of walk(serverDir)) {
      const rel = path.relative(appRoot, file);
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, idx) => {
        const m = line.match(/\b(?:app|router)\.(get|post|put|patch|delete)\s*\(\s*['"](\/api\/cc\/[^'"]+)['"]/);
        if (m) {
          registeredRoutes.push({
            key: `${m[1].toUpperCase()} ${m[2]}`,
            fileLine: `${rel}:${idx + 1}`,
          });
        }
      });
    }

    expect(registeredRoutes.length).toBeGreaterThan(50);

    // Dynamic client URL helper: ChangeSet.tsx:114 calls `/api/cc/change-sets/${...}/${action}`
    // for action in ('plan' | 'approve' | 'apply').
    const hasDynamicChangeSetAction = /\/api\/cc\/change-sets\/\$\{[^}]+\}\/\$\{action\}/.test(clientCorpus);
    const dynamicChangeSetActionRoutes = new Set([
      'POST /api/cc/change-sets/:id/plan',
      'POST /api/cc/change-sets/:id/approve',
      'POST /api/cc/change-sets/:id/apply',
    ]);

    const isRouteCalledInClient = (routeKey: string): boolean => {
      if (hasDynamicChangeSetAction && dynamicChangeSetActionRoutes.has(routeKey)) return true;
      const terminal = terminalRoutes.get(routeKey);
      if (terminal) {
        const source = fs.readFileSync(path.join(terminalRoot, terminal.file), 'utf8');
        return source.replace(/\s/g, '').includes(terminal.call);
      }
      const routePath = routeKey.split(' ')[1];
      const pattern = routePath
        .split('/')
        .map((seg) =>
          seg.startsWith(':') ? '(?:\\$\\{[^}]+\\}|[^/`"\'\\s]+)' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        )
        .join('/');
      return new RegExp(`${pattern}(?![a-zA-Z0-9_-])`).test(clientCorpus);
    };

    const unexpectedUnwired: string[] = [];
    const registeredKeys = new Set<string>();
    for (const r of registeredRoutes) {
      registeredKeys.add(r.key);
      const called = isRouteCalledInClient(r.key);
      const allowEntry = UNWIRED_ROUTES[r.key];
      if (!called && !allowEntry) {
        unexpectedUnwired.push(`${r.key} (${r.fileLine})`);
      }
      if (called && allowEntry) {
        throw new Error(
          `Stale UNWIRED_ROUTES entry: ${r.key} is now wired in client/src/ — remove it from UNWIRED_ROUTES.`
        );
      }
    }

    // Verify every allowlist entry still points to an existing route with valid metadata
    for (const [key, entry] of Object.entries(UNWIRED_ROUTES)) {
      expect(registeredKeys.has(key), `Stale UNWIRED_ROUTES key no longer registered: ${key}`).toBe(true);
      expect(entry.fileLine).toMatch(/^server\/.+:\d+$/);
      expect(entry.owner.trim().length).toBeGreaterThan(0);
    }

    for (const route of terminalRoutes.keys()) expect(registeredKeys.has(route)).toBe(true);
    expect(unexpectedUnwired).toEqual([]);

    // Audit Row 12 sanity check: Assistant read tools (`createStudyAssistantTools`) are wired in server/assistant/tools.ts
    const toolsSrc = fs.readFileSync(path.join(serverDir, 'assistant/tools.ts'), 'utf8');
    expect(toolsSrc).toContain('createStudyAssistantTools');
  });

  it('Part 4 [Audit Row 9b]: client production code invokes broker launch_known_answer and calibration_mode actions', () => {
    const clientDir = path.resolve(process.cwd(), 'client/src');
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(full);
      }
      return out;
    };
    const corpus = walk(clientDir)
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('\n');

    expect(corpus).toContain('launch_known_answer');
    expect(corpus).toContain('calibration_mode');
  });

  it('Part 4 [Audit Row 9b live mount]: Step 8 Trust Check prepares and confirms study-bound launch_known_answer and calibration_mode actions through real <App />', async () => {
    const sealedStudy = makeStudy({
      status: 'study_locked',
      current_step: 8,
      value_card_digest: ZERO_DIGEST_B,
      card_locked_by: 'admin@example.com',
      card_locked_at: '2026-12-12T00:05:00Z',
      study_lock_digest: ZERO_DIGEST_C,
      study_locked_by: 'admin@example.com',
      study_locked_at: '2026-12-12T00:10:00Z',
    });
    const mock = installFetchMock({
      studies: [sealedStudy],
      calibrationsByStudy: { [sealedStudy.study_id]: [] },
    });

    const app = await mountRealApp(dom);
    expect(findByTestId(app.container, 'study-step-8')).toBeTruthy();

    // Layer A: launch_known_answer (two-step prepare -> confirm)
    const kaBtn = findByTestId(app.container, 'launch-known-answer-btn');
    expect(isButtonDisabled(kaBtn!)).toBe(false);
    await clickNode(kaBtn);
    await flushMicrotasks(6);
    expect(findByTestId(app.container, 'trust-check-confirm-card')).toBeTruthy();
    await clickNode(findByTestId(app.container, 'trust-check-confirm-btn'));
    await flushMicrotasks(6);
    expect(findByTestId(app.container, 'trust-check-confirmed')?.textContent).toContain('job-ka-9001');

    // Layer B stages only on explicit review, then waits for a separate spend confirmation.
    const stageUrl = `/api/cc/studies/${sealedStudy.study_id}/byo-config-stage`;
    expect(mock.calls.some((c) => c.url.endsWith('/byo-config-stage'))).toBe(false);
    const notice = findByTestId(app.container, 'calibration-notice')?.textContent;
    expect(notice).toContain('instructions/CLAUDE.md');
    const startReview = mock.calls.length;
    await clickNode(findByTestId(app.container, 'launch-calibration-btn'));
    await flushMicrotasks(6);
    const posts = mock.calls.slice(startReview).filter((c) => c.method === 'POST');
    expect(posts.map((c) => c.url)).toEqual([stageUrl, '/api/cc/actions/prepare']);
    const staged = posts[0].body as { bundle_slug: string; files: StudyByoStagedFileInput[] };
    expect(staged.files).toHaveLength(1);
    expect(staged.files[0].relPath).toBe('instructions/CLAUDE.md');
    expect(staged.files[0].content).toContain('Do not perform the implementation');
    expect(notice).toContain(staged.files[0].content);
    const controlFile = `/Volumes/prod_cat/cap_evals/study_config/instructions/${sealedStudy.study_id}-${staged.bundle_slug}/CLAUDE.md`;
    expect((posts[1].body as { params: { arms: unknown[] } }).params.arms).toStrictEqual([
      { name: 'aa-null', variant: 'cal:aa-null' },
      { name: 'known-bad', variant: 'cal:known-bad', instructions_file: controlFile },
    ]);
    expect(findByTestId(app.container, 'trust-check-confirm-card')).toBeTruthy();
    expect(findByTestId(app.container, 'trust-check-estimated-cost')?.textContent).toBe('$1.25');
    expect(findByTestId(app.container, 'calibration-review-notice')?.textContent).toContain(controlFile);
    await clickNode(findByTestId(app.container, 'trust-check-confirm-btn'));
    await flushMicrotasks(6);
    expect(findByTestId(app.container, 'trust-check-confirmed')?.textContent).toContain('job-cal-9002');

    // Step 9 proceed button stays disabled until Step 9 launch is wired
    expect(isButtonDisabled(findByTestId(app.container, 'proceed-step9-btn')!)).toBe(true);

    const prepareCalls = mock.calls.filter((c) => c.url === '/api/cc/actions/prepare');
    const confirmCalls = mock.calls.filter((c) => c.url === '/api/cc/actions/confirm');
    expect(prepareCalls).toHaveLength(2);
    expect(confirmCalls).toHaveLength(2);
    expect(confirmCalls[1].body).toEqual({ confirm_token: 'tok-cal-prod-1' });
    expect(mock.calls.filter((c) => c.url === stageUrl)).toHaveLength(1);
    expect((prepareCalls[0].body as { action_name: string; params: Record<string, unknown> }).action_name).toBe(
      'launch_known_answer'
    );
    expect((prepareCalls[0].body as { params: Record<string, unknown> }).params.study_id).toBe(sealedStudy.study_id);
    expect((prepareCalls[0].body as { params: Record<string, unknown> }).params.study_lock_digest).toBe(ZERO_DIGEST_C);
    expect((prepareCalls[1].body as { params: Record<string, unknown> }).params.calibration_mode).toBe(true);
    expect((prepareCalls[1].body as { params: Record<string, unknown> }).params.study_run_kind).toBe('calibration');
    app.unmount();
  });

  it('Part 4 [Audit Row 9a/9b guard]: unsealed draft study keeps H4 disabled "Not connected in this release" state on Step 8', async () => {
    const draftStudy = makeStudy({ status: 'draft', current_step: 8 });
    installFetchMock({ studies: [draftStudy] });

    const app = await mountRealApp(dom);
    expect(findByTestId(app.container, 'study-step-8')).toBeTruthy();
    expect(isButtonDisabled(findByTestId(app.container, 'launch-known-answer-btn')!)).toBe(true);
    expect(isButtonDisabled(findByTestId(app.container, 'launch-calibration-btn')!)).toBe(true);
    expect(isButtonDisabled(findByTestId(app.container, 'proceed-step9-btn')!)).toBe(true);
    expect(serializeTreeValues(app.container)).toContain('Not connected in this release');
    app.unmount();
  });

  it('Part 4 [Audit Row 9c]: broker.ts, bundles/evals/resources/jobs.yml, and evals/harbor/harbor_job.py propagate study_id / study_lock_digest so gate.py can write study_calibration_v1', () => {
    const repoRoot = path.resolve(process.cwd(), '../../..');
    const brokerSrc = fs.readFileSync(path.join(repoRoot, 'bundles/admin/app/server/actions/broker.ts'), 'utf8');
    const jobsYml = fs.readFileSync(path.join(repoRoot, 'bundles/evals/resources/jobs.yml'), 'utf8');
    const harborJobPy = fs.readFileSync(path.join(repoRoot, 'evals/harbor/harbor_job.py'), 'utf8');

    expect(brokerSrc).toContain('study_id');
    expect(jobsYml).toContain('study_id');
    expect(harborJobPy).toContain('study_id');
    expect(harborJobPy).toContain('study_lock_digest');
  });

  it('Part 4 [Audit Row 13]: Assistant propose_study_step either renders a UI diff card in AssistantDrawer or stops claiming to emit one', () => {
    const appRoot = process.cwd();
    const studyToolsSrc = fs.readFileSync(path.join(appRoot, 'server/assistant/study-tools.ts'), 'utf8');
    const drawerSrc = fs.readFileSync(path.join(appRoot, 'client/src/components/AssistantDrawer.tsx'), 'utf8');

    const claimsUiDiffCard = /emitting a UI diff card/i.test(studyToolsSrc);
    const rendersStudyStepProposal = drawerSrc.includes('study_step_proposal');
    expect(!claimsUiDiffCard || rendersStudyStepProposal).toBe(true);
  });

  it.fails(
    'Part 4 [Audit Row 15]: PR staging routes (/api/cc/studies/pr-staging*) have a production client caller and pr_import.py has a Job in bundles/evals/resources/jobs.yml',
    () => {
      const repoRoot = path.resolve(process.cwd(), '../../..');
      const clientDir = path.resolve(process.cwd(), 'client/src');
      const walk = (dir: string, out: string[] = []): string[] => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full, out);
          else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(full);
        }
        return out;
      };
      const clientCorpus = walk(clientDir)
        .map((f) => fs.readFileSync(f, 'utf8'))
        .join('\n');
      const jobsYml = fs.readFileSync(path.join(repoRoot, 'bundles/evals/resources/jobs.yml'), 'utf8');

      expect(clientCorpus).toContain('/api/cc/studies/pr-staging');
      expect(jobsYml).toContain('pr_import');
    }
  );

  // =========================================================================
  // PART 5: Step 8 -> Step 9 Study-Bound Measurement Launch (Real <App /> Mount)
  // =========================================================================

  it('Part 5 [Step 9 Launch UI]: calibrated Step 8 Proceed-to-Step-9 unlocks study-bound Step 9 prepare -> confirm launch; uncalibrated study stays disabled with zero broker calls', async () => {
    const calibratedStudy = makeStudy({
      study_id: 'step9-prod-study',
      revision_num: 5,
      status: 'calibrated',
      current_step: 8,
      value_card_digest: ZERO_DIGEST_B,
      card_locked_by: 'admin@example.com',
      card_locked_at: '2026-12-12T00:05:00Z',
      study_lock_digest: ZERO_DIGEST_C,
      study_locked_by: 'admin@example.com',
      study_locked_at: '2026-12-12T00:10:00Z',
      claims_matrix: { suite_name: 'envs/prod/suites/sql-migration.yaml', rows: [] },
    });
    const receipt = makeCalibratedReceipt(calibratedStudy);

    const mock = installFetchMock({
      studies: [calibratedStudy],
      calibrationsByStudy: { 'step9-prod-study': [receipt] },
    });

    const app = await mountRealApp(dom);
    expect(findByTestId(app.container, 'trust-check-controller')).toBeTruthy();

    // Step 8 Proceed to Step 9 is now wired and enabled when calibrated
    const proceedBtn = findByTestId(app.container, 'proceed-step9-btn');
    expect(proceedBtn).toBeTruthy();
    expect(isButtonDisabled(proceedBtn!)).toBe(false);
    await clickNode(proceedBtn);
    await flushMicrotasks(8);

    // Step 9 panel renders with prepare button enabled
    expect(findByTestId(app.container, 'step9-launch-panel')).toBeTruthy();
    expect(findByTestId(app.container, 'trust-check-controller')).toBeUndefined();
    const prepareBtn = findByTestId(app.container, 'prepare-step9-launch-btn');
    expect(prepareBtn).toBeTruthy();
    expect(isButtonDisabled(prepareBtn!)).toBe(false);

    // Step 1: Prepare (never auto-confirms)
    await clickNode(prepareBtn);
    await flushMicrotasks(8);
    expect(findByTestId(app.container, 'step9-confirm-card')).toBeTruthy();
    const prepareCalls = mock.calls.filter((c) => c.method === 'POST' && c.url === '/api/cc/actions/prepare');
    expect(prepareCalls).toHaveLength(1);
    expect(prepareCalls[0].body).toMatchObject({
      action_name: 'launch_eval_run',
      params: {
        job_key: 'cap_harbor_regression',
        suite: 'envs/prod/suites/sql-migration.yaml',
        study_id: 'step9-prod-study',
        study_revision: 5,
        value_card_digest: ZERO_DIGEST_B,
        study_lock_digest: ZERO_DIGEST_C,
        study_suite_digest: ZERO_DIGEST_D,
        study_run_kind: 'measurement',
      },
    });
    expect(mock.calls.filter((c) => c.method === 'POST' && c.url === '/api/cc/actions/confirm')).toHaveLength(0);

    // Step 2: Explicit Confirm
    await clickNode(findByTestId(app.container, 'step9-confirm-btn'));
    await flushMicrotasks(8);
    expect(mock.calls.filter((c) => c.method === 'POST' && c.url === '/api/cc/actions/confirm')).toHaveLength(1);
    expect(findByTestId(app.container, 'step9-confirmed')).toBeTruthy();
    app.unmount();

    // Uncalibrated study at Step 9 keeps prepare-step9-launch-btn disabled with zero broker calls
    const uncalibrated = makeStudy({
      study_id: 'step9-uncal-study',
      status: 'study_locked',
      current_step: 9,
      value_card_digest: ZERO_DIGEST_B,
      study_lock_digest: ZERO_DIGEST_C,
    });
    const mockUncal = installFetchMock({ studies: [uncalibrated], calibrationsByStudy: { 'step9-uncal-study': [] } });
    const appUncal = await mountRealApp(dom);
    expect(findByTestId(appUncal.container, 'step9-launch-panel')).toBeTruthy();
    expect(findByTestId(appUncal.container, 'step9-launch-blocked')).toBeTruthy();
    expect(isButtonDisabled(findByTestId(appUncal.container, 'prepare-step9-launch-btn')!)).toBe(true);
    expect(mockUncal.calls.filter((c) => c.url.startsWith('/api/cc/actions/'))).toHaveLength(0);
    appUncal.unmount();
  });

  // =========================================================================
  // PART 5: B2 Interview-to-Studio Proposal Review, Reject, Review in Studio,
  //         Explicit Save (expected_revision), Persisted Revision, Guardrails,
  //         Lossy Read-Only, and Concurrent Write Conflict (Real <App /> Mount)
  // =========================================================================

  async function openAssistantSession(container: object, sessionTitle: string): Promise<void> {
    await act(async () => {
      window.dispatchEvent(new CustomEvent(CAP_OPEN_ASSISTANT_EVENT));
      await Promise.resolve();
    });
    await flushMicrotasks(10);

    const sessBtn = findNodes(
      container,
      (n) => n.tagName === 'BUTTON' && (n.textContent ?? '').includes(sessionTitle)
    )[0];
    if (sessBtn) {
      await clickNode(sessBtn);
      await flushMicrotasks(8);
    }
  }

  it('Part 5 [B2]: create/open -> propose (with removals) -> reject (0 writes) -> review in Studio (typed handoff, URL unchanged) -> save without a second read -> reopen persisted revision', async () => {
    const rejectedProposal: StudyStepProposal = {
      proposalKind: 'study_step_proposal',
      studyId: 'study-b2',
      expectedRevision: 1,
      persisted: false,
      step: 2,
      field: 'purpose_brief',
      before: null,
      payload: {
        summary: 'Discarded proposal summary',
        citations: [{ source: 'doc', ref: 'discard.md' }],
        pillars: [{ id: 'P1', title: 'Unused', description: 'Should never be saved' }],
        out_of_scope: ['Should be discarded'],
      },
      guardrailsChecked: ['no_productivity_claim'],
    };

    const acceptedProposal: StudyStepProposal = {
      proposalKind: 'study_step_proposal',
      studyId: 'study-b2',
      expectedRevision: 1,
      persisted: false,
      step: 2,
      field: 'purpose_brief',
      before: {
        summary: 'Initial draft summary',
        citations: [{ source: 'benchmark_examples', ref: 'ex-b2' }],
        pillars: [{ id: 'P1', title: 'Correctness', description: 'Pass rate' }],
        out_of_scope: ['Live prod', 'Removed scope item'],
      },
      payload: {
        summary: 'Proposed SQL migration decision brief',
        citations: [{ source: 'benchmark_examples', ref: 'ex-b2' }],
        pillars: [{ id: 'P1', title: 'Correctness', description: 'Deterministic verifier pass rate' }],
        out_of_scope: ['Live prod'],
      },
      guardrailsChecked: ['no_productivity_claim', 'grounded_in_draft'],
    };

    const mock = installFetchMock({
      studies: [],
      assistantSessions: [
        {
          sessionId: 'sess-b2',
          title: 'B2 Study Interview',
          studyProposals: [rejectedProposal, acceptedProposal],
        },
      ],
    });

    const app = await mountRealApp(dom);
    expect(findByTestId(app.container, 'studio-interview')).toBeTruthy();
    await clickNode(findByTestId(app.container, 'studio-manual-mode'));

    // Create a missing draft via existing Studio Step 1 create flow
    await setInputValue(findById(app.container, 'new-study-id'), 'study-b2');
    await setInputValue(findById(app.container, 'new-subject-ref'), 'skills/sql-b2/v1');
    await setInputValue(findById(app.container, 'new-example-ids'), 'ex-b2');
    await clickNode(findByTestId(app.container, 'create-study-btn'));
    await flushMicrotasks(8);
    expect(mock.store.has('study-b2')).toBe(true);
    expect(findByTestId(app.container, 'study-studio')).toBeTruthy();

    const urlBeforeHandoff = window.location?.href ?? '';
    await openAssistantSession(app.container, 'B2 Study Interview');

    const cards = findNodes(app.container, (n) => n.getAttribute?.('data-testid') === 'study-step-proposal-card');
    expect(cards.length).toBe(2);
    // Handoff uses typed React app state, never a URL anchor
    expect(findNodes(cards[1], (n) => n.tagName === 'A')).toHaveLength(0);

    // Removal diff row is rendered explicitly on the second proposal
    const card2Text = serializeTreeValues(cards[1]);
    expect(card2Text).toContain('purpose_brief.out_of_scope[1]');
    expect(card2Text).toContain('Removed scope item');
    expect(findByTestId(cards[1], 'study-diff-row-removed')).toBeTruthy();

    // Reject first proposal -> discarded with ZERO revision writes
    const rejectBtn = findByTestId(cards[0], 'study-proposal-reject-btn');
    await clickNode(rejectBtn);
    await flushMicrotasks(4);
    expect(findByTestId(cards[0], 'study-proposal-rejected-note')).toBeTruthy();
    expect(mock.calls.filter((c) => c.method === 'POST' && c.url.includes('/revisions'))).toHaveLength(0);

    // Review in Studio on second proposal -> typed React handoff, URL unchanged, ZERO writes
    const reviewBtn = findByTestId(cards[1], 'study-proposal-review-btn');
    await clickNode(reviewBtn);
    await flushMicrotasks(8);

    expect(window.location?.href ?? '').toBe(urlBeforeHandoff);
    expect(findByTestId(app.container, 'studio-proposal-staged')).toBeTruthy();
    expect(mock.calls.filter((c) => c.method === 'POST' && c.url.includes('/revisions'))).toHaveLength(0);
    expect(serializeTreeValues(findByTestId(app.container, 'study-step-2')!)).toContain(
      'Proposed SQL migration decision brief'
    );

    // A successful append returns the canonical revision directly.
    const saveBtn = findNodes(
      app.container,
      (n) => n.tagName === 'BUTTON' && /save purpose brief/i.test(n.textContent ?? '')
    )[0];
    expect(saveBtn).toBeTruthy();
    await clickNode(saveBtn);
    await flushMicrotasks(10);

    const revCalls = mock.calls.filter((c) => c.method === 'POST' && c.url === '/api/cc/studies/study-b2/revisions');
    expect(revCalls).toHaveLength(1);
    expect(revCalls[0].body).toMatchObject({ expected_revision: 1, purpose_brief: acceptedProposal.payload });
    expect(mock.store.get('study-b2')).toMatchObject({ revision_num: 2, purpose_brief: acceptedProposal.payload });
    expect(findByTestId(app.container, 'studio-proposal-staged')).toBeUndefined();

    // A second latest-revision read could already belong to a different editor.
    const postIdx = mock.calls.findIndex((c) => c.method === 'POST' && c.url === '/api/cc/studies/study-b2/revisions');
    const reloadAfterPost = mock.calls
      .slice(postIdx + 1)
      .some((c) => c.method === 'GET' && c.url === '/api/cc/studies/study-b2');
    expect(reloadAfterPost).toBe(false);

    // Next unresolved question banner appears; zero lock/stage/approve/launch calls happened
    expect(findByTestId(app.container, 'studio-next-question')).toBeTruthy();
    expect(
      mock.calls.some((c) => /\/(lock-card|lock-study|byo-config-stage|approve|actions\/confirm)/.test(c.url))
    ).toBe(false);

    // Reopen Studio (unmount + remount real <App />) -> persisted rev 2 brief is loaded
    app.unmount();
    const reopening = mock.calls.length;
    const reopened = await mountRealApp(dom);
    expect(mock.calls.slice(reopening).some((c) => c.method === 'GET' && c.url === '/api/cc/studies')).toBe(true);
    expect(mock.store.get('study-b2')?.revision_num).toBe(2);
    await clickNode(findByTestId(reopened.container, 'studio-step-btn-2'));
    await flushMicrotasks(4);
    expect(serializeTreeValues(findByTestId(reopened.container, 'study-step-2')!)).toContain(
      'Proposed SQL migration decision brief'
    );
    reopened.unmount();
  });

  it('Part 5 [B2]: refuses stale revision, dirty draft, unauthorized caller, and wrong study ID without writing', async () => {
    const baseStudy = makeStudy({ study_id: 'study-alpha', revision_num: 2, current_step: 2 });

    // 1. Stale revision (expectedRevision: 1 vs open rev 2)
    const staleProposal: StudyStepProposal = {
      proposalKind: 'study_step_proposal',
      studyId: 'study-alpha',
      expectedRevision: 1,
      persisted: false,
      step: 2,
      field: 'purpose_brief',
      before: baseStudy.purpose_brief,
      payload: { ...baseStudy.purpose_brief!, summary: 'Stale overwrite attempt' },
      guardrailsChecked: [],
    };
    const mockStale = installFetchMock({
      studies: [baseStudy],
      assistantSessions: [{ sessionId: 's-stale', title: 'Stale Session', studyProposals: [staleProposal] }],
    });
    const appStale = await mountRealApp(dom);
    await openAssistantSession(appStale.container, 'Stale Session');
    await clickNode(findByTestId(appStale.container, 'study-proposal-review-btn'));
    await flushMicrotasks(6);
    expect(findByTestId(appStale.container, 'studio-proposal-refused')?.getAttribute?.('data-refusal-kind')).toBe(
      'stale_revision'
    );
    expect(mockStale.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    appStale.unmount();

    // 2. Dirty draft never overwritten
    const freshProposal: StudyStepProposal = {
      ...staleProposal,
      expectedRevision: 2,
      payload: { ...baseStudy.purpose_brief!, summary: 'Proposal must not overwrite dirty edit' },
    };
    const mockDirty = installFetchMock({
      studies: [baseStudy],
      assistantSessions: [{ sessionId: 's-dirty', title: 'Dirty Session', studyProposals: [freshProposal] }],
    });
    const appDirty = await mountRealApp(dom);
    const summaryInput = findById(appDirty.container, 'step2-summary');
    await setInputValue(summaryInput, 'My unsaved local draft edit');
    await flushMicrotasks(4);

    await openAssistantSession(appDirty.container, 'Dirty Session');
    await clickNode(findByTestId(appDirty.container, 'study-proposal-review-btn'));
    await flushMicrotasks(6);
    expect(findByTestId(appDirty.container, 'studio-proposal-refused')?.getAttribute?.('data-refusal-kind')).toBe(
      'dirty_draft'
    );
    expect(serializeTreeValues(findByTestId(appDirty.container, 'study-step-2')!)).toContain(
      'My unsaved local draft edit'
    );
    expect(mockDirty.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    appDirty.unmount();

    // 3. Unauthorized caller (canEdit: false)
    const mockUnauth = installFetchMock({
      studies: [baseStudy],
      canEdit: false,
      assistantSessions: [{ sessionId: 's-unauth', title: 'Unauth Session', studyProposals: [freshProposal] }],
    });
    const appUnauth = await mountRealApp(dom);
    await openAssistantSession(appUnauth.container, 'Unauth Session');
    await clickNode(findByTestId(appUnauth.container, 'study-proposal-review-btn'));
    await flushMicrotasks(6);
    expect(findByTestId(appUnauth.container, 'studio-proposal-refused')?.getAttribute?.('data-refusal-kind')).toBe(
      'unauthorized'
    );
    expect(mockUnauth.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    appUnauth.unmount();

    // 4. Wrong study ID
    const wrongStudyProposal: StudyStepProposal = {
      ...freshProposal,
      studyId: 'study-other',
    };
    const mockWrong = installFetchMock({
      studies: [baseStudy],
      assistantSessions: [{ sessionId: 's-wrong', title: 'Wrong Study Session', studyProposals: [wrongStudyProposal] }],
    });
    const appWrong = await mountRealApp(dom);
    await openAssistantSession(appWrong.container, 'Wrong Study Session');
    await clickNode(findByTestId(appWrong.container, 'study-proposal-review-btn'));
    await flushMicrotasks(6);
    expect(findByTestId(appWrong.container, 'studio-proposal-refused')?.getAttribute?.('data-refusal-kind')).toBe(
      'wrong_study'
    );
    expect(mockWrong.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
    appWrong.unmount();
  });

  it('Part 5 [B2]: stages lossless Step 7 proposals into editable Arms Plan form and explicit Save persists the proposed arms_plan (including BYO wheelhouse)', async () => {
    const baseStudy = makeStudy({ study_id: 'study-alpha', revision_num: 1, current_step: 2 });
    const proposedArmsPlan = {
      job_key: 'cap_harbor_regression' as const,
      attempts: 5,
      n_concurrent: 4,
      current_model: 'anthropic/demo_cat.cap_gateway.claude-sonnet-4-5',
      arms: [
        { name: 'current' },
        { name: 'candidate', skills: 'sql-v2' },
        {
          name: 'byo-arm',
          kind: 'command' as const,
          agent: 'command' as const,
          command_argv_json: '["/opt/venv/bin/python","-I","/etc/cfg/driver.py"]',
          command_pip_find_links: '/Volumes/demo_cat/cap_evals/study_config/byo/s1/wheelhouse',
        },
      ],
    };
    const step7Proposal: StudyStepProposal = {
      proposalKind: 'study_step_proposal',
      studyId: 'study-alpha',
      expectedRevision: 1,
      persisted: false,
      step: 7,
      field: 'arms_plan',
      before: baseStudy.arms_plan,
      payload: proposedArmsPlan,
      guardrailsChecked: ['include_current_baseline'],
    };

    const mock = installFetchMock({
      studies: [baseStudy],
      assistantSessions: [{ sessionId: 's-step7', title: 'Step 7 Session', studyProposals: [step7Proposal] }],
    });
    const app = await mountRealApp(dom);
    await openAssistantSession(app.container, 'Step 7 Session');

    expect(findByTestId(app.container, 'study-proposal-lossy-badge')).toBeUndefined();
    await clickNode(findByTestId(app.container, 'study-proposal-review-btn'));
    await flushMicrotasks(6);

    expect(findByTestId(app.container, 'studio-proposal-staged')).toBeTruthy();
    expect(findByTestId(app.container, 'step7-arms-editor')).toBeTruthy();
    expect(findByTestId(app.container, 'studio-proposal-readonly')).toBeUndefined();
    expect(mock.calls.filter((c) => c.method === 'POST')).toHaveLength(0);

    // Proposed Step 7 fields hydrated directly into editable Step7ArmsEditor
    expect(findByTestId(app.container, 'step7-n-concurrent')?.getAttribute?.('value')).toBe('4');
    expect(findByTestId(app.container, 'step7-arm-skills-1')?.getAttribute?.('value')).toBe('sql-v2');
    expect(findByTestId(app.container, 'step7-arm-wheelhouse-2')?.getAttribute?.('value')).toBe(
      '/Volumes/demo_cat/cap_evals/study_config/byo/s1/wheelhouse'
    );

    // Explicit Save persists the proposed arms_plan (NOT the old arms_plan)
    const saveArmsBtn = findByTestId(app.container, 'save-arms-plan-btn');
    expect(saveArmsBtn).toBeTruthy();
    expect(isButtonDisabled(saveArmsBtn!)).toBe(false);
    await clickNode(saveArmsBtn);
    await flushMicrotasks(10);

    const postCalls = mock.calls.filter(
      (c) => c.method === 'POST' && c.url === '/api/cc/studies/study-alpha/revisions'
    );
    expect(postCalls).toHaveLength(1);
    const expectedSanitizedArmsPlan = {
      ...proposedArmsPlan,
      arms: proposedArmsPlan.arms.filter((a) => a.name !== 'current'),
    };
    expect(postCalls[0].body).toMatchObject({
      expected_revision: 1,
      arms_plan: expectedSanitizedArmsPlan,
    });
    const serverStudiesPath = path.resolve(process.cwd(), 'server/studies.ts');
    const realStudiesMod = (await import(/* @vite-ignore */ serverStudiesPath)) as {
      validateArmsPlan: (raw: unknown) => unknown;
    };
    expect(() =>
      realStudiesMod.validateArmsPlan((postCalls[0].body as { arms_plan?: unknown }).arms_plan)
    ).not.toThrow();
    app.unmount();
  });

  it('Part 5 [B2]: on concurrent write 409 conflict, retains local edits, reloads latest server revision separately, and requires a fresh diff', async () => {
    const baseStudy = makeStudy({ study_id: 'study-alpha', revision_num: 1, current_step: 2 });
    const proposal: StudyStepProposal = {
      proposalKind: 'study_step_proposal',
      studyId: 'study-alpha',
      expectedRevision: 1,
      persisted: false,
      step: 2,
      field: 'purpose_brief',
      before: baseStudy.purpose_brief,
      payload: { ...baseStudy.purpose_brief!, summary: 'My staged proposal text before conflict' },
      guardrailsChecked: ['no_productivity_claim'],
    };

    const mock = installFetchMock({
      studies: [baseStudy],
      assistantSessions: [{ sessionId: 's-conflict', title: 'Conflict Session', studyProposals: [proposal] }],
    });
    const app = await mountRealApp(dom);
    await openAssistantSession(app.container, 'Conflict Session');
    await clickNode(findByTestId(app.container, 'study-proposal-review-btn'));
    await flushMicrotasks(6);

    // User also refines the staged summary locally
    await setInputValue(findById(app.container, 'step2-summary'), 'My local refined summary during conflict');
    await flushMicrotasks(4);

    // Concurrent writer advances server revision to rev 2 before Save clicks
    const serverConcurrent = structuredClone(mock.store.get('study-alpha')!);
    serverConcurrent.revision_num = 2;
    serverConcurrent.owner_user = 'peer-approver@example.com';
    serverConcurrent.purpose_brief = {
      ...serverConcurrent.purpose_brief!,
      summary: 'Concurrent peer update at rev 2',
    };
    mock.store.set('study-alpha', serverConcurrent);

    const saveBtn = findNodes(
      app.container,
      (n) => n.tagName === 'BUTTON' && /save purpose brief/i.test(n.textContent ?? '')
    )[0];
    await clickNode(saveBtn);
    await flushMicrotasks(10);

    // Conflict banner rendered with separately reloaded server rev 2, while local edits are retained
    expect(findByTestId(app.container, 'studio-revision-conflict')).toBeTruthy();
    expect(findByTestId(app.container, 'studio-conflict-server-rev')?.textContent).toContain(
      'latest server revision is rev 2'
    );
    expect(findByTestId(app.container, 'studio-conflict-server-rev')?.textContent).toContain(
      'peer-approver@example.com'
    );
    expect(findByTestId(app.container, 'studio-conflict-fresh-diff-btn')).toBeTruthy();
    expect(serializeTreeValues(findByTestId(app.container, 'study-step-2')!)).toContain(
      'My local refined summary during conflict'
    );

    // Clicking Save again while conflicted must not fire another POST (fresh diff required)
    const revPostsBefore = mock.calls.filter((c) => c.method === 'POST' && c.url.includes('/revisions')).length;
    await clickNode(saveBtn);
    await flushMicrotasks(6);
    const revPostsAfter = mock.calls.filter((c) => c.method === 'POST' && c.url.includes('/revisions')).length;
    expect(revPostsAfter).toBe(revPostsBefore);
    app.unmount();
  });

  it('Part 5 [B2]: saving Step 2 and discarding a staged Step 2 proposal both preserve unsaved edits on Step 3', async () => {
    const baseStudy = makeStudy({ study_id: 'study-alpha', revision_num: 1, current_step: 2 });
    const rev2Proposal: StudyStepProposal = {
      proposalKind: 'study_step_proposal',
      studyId: 'study-alpha',
      expectedRevision: 2,
      persisted: false,
      step: 2,
      field: 'purpose_brief',
      before: {
        ...baseStudy.purpose_brief!,
        summary: 'Saved Step 2 summary for rev 2',
      },
      payload: {
        ...baseStudy.purpose_brief!,
        summary: 'Staged Step 2 proposal to discard',
      },
      guardrailsChecked: ['no_productivity_claim'],
    };

    installFetchMock({
      studies: [baseStudy],
      assistantSessions: [{ sessionId: 's-preserve', title: 'Preserve Session', studyProposals: [rev2Proposal] }],
    });

    const app = await mountRealApp(dom);

    // 1. Edit Step 2 summary AND edit Step 3 Value Card claim text without saving Step 3
    await setInputValue(findById(app.container, 'step2-summary'), 'Saved Step 2 summary for rev 2');
    await clickNode(findByTestId(app.container, 'studio-step-btn-3'));
    await flushMicrotasks(4);
    await setInputValue(findById(app.container, 'claim-text-C1'), 'Unsaved Step 3 edit must survive Step 2 save');
    await flushMicrotasks(4);

    // 2. Return to Step 2 and explicitly save ONLY Step 2
    await clickNode(findByTestId(app.container, 'studio-step-btn-2'));
    await flushMicrotasks(4);
    const saveBtn = findNodes(
      app.container,
      (n) => n.tagName === 'BUTTON' && /save purpose brief/i.test(n.textContent ?? '')
    )[0];
    await clickNode(saveBtn);
    await flushMicrotasks(10);

    // 3. Verify Step 3 unsaved edit survived the Step 2 save
    await clickNode(findByTestId(app.container, 'studio-step-btn-3'));
    await flushMicrotasks(4);
    expect(serializeTreeValues(findByTestId(app.container, 'value-card-editor')!)).toContain(
      'Unsaved Step 3 edit must survive Step 2 save'
    );

    // 4. Stage a Step 2 proposal (against rev 2) and click Discard -> Step 2 reverts, Step 3 edit STILL survives
    await openAssistantSession(app.container, 'Preserve Session');
    await clickNode(findByTestId(app.container, 'study-proposal-review-btn'));
    await flushMicrotasks(6);
    expect(findByTestId(app.container, 'studio-proposal-staged')).toBeTruthy();
    await clickNode(findByTestId(app.container, 'studio-proposal-discard-btn'));
    await flushMicrotasks(6);
    expect(serializeTreeValues(findByTestId(app.container, 'study-step-2')!)).toContain(
      'Saved Step 2 summary for rev 2'
    );

    await clickNode(findByTestId(app.container, 'studio-step-btn-3'));
    await flushMicrotasks(4);
    expect(serializeTreeValues(findByTestId(app.container, 'value-card-editor')!)).toContain(
      'Unsaved Step 3 edit must survive Step 2 save'
    );
    app.unmount();
  });

  it('Part 5 [Lossless Step 4]: staging a Step 4 proposal fills draftMetrics in Studio and explicit Save persists the proposed metrics with all lossless fields intact', async () => {
    const baseStudy = makeStudy({ study_id: 'study-step4', revision_num: 1, current_step: 4 });
    // This proposal edits the study's own tasks. A different suite path
    // denotes an inherited benchmark and requires separate confirmation.
    baseStudy.claims_matrix!.suite_name = 'envs/prod/suites/study-step4.yaml';
    const proposedMetrics = [
      {
        schema_version: 1 as const,
        template_id: 'sql_ratio_v2',
        name: 'sql_migration_pass_rate',
        description: 'Proposed parent-process ratio collector.',
        kind: 'gating' as const,
        direction: 'higher_is_better' as const,
        range: [0.05, 1] as [number, number],
        unit: 'fraction',
        gating_threshold: 0.9,
        source: 'collector' as const,
        provenance: 'parent-process' as const,
        command: {
          argv: ['pytest', '/tests/sql migration/test_v2.py', '--json-report'],
          cwd: '/workspace/sql',
          timeout_sec: 150,
          restore_pristine_paths: ['/tests', '/fixtures'],
        },
        parse: {
          mode: 'json_path_ratio' as const,
          passed_expr: 'summary.passed',
          total_expr: 'summary.total',
          on_parse_error: 'fail_closed' as const,
        },
      },
    ];
    const step4Proposal: StudyStepProposal = {
      proposalKind: 'study_step_proposal',
      studyId: 'study-step4',
      expectedRevision: 1,
      persisted: false,
      step: 4,
      field: 'metrics',
      before: baseStudy.metrics,
      payload: proposedMetrics,
      guardrailsChecked: ['g3_allowlist'],
    };

    const mock = installFetchMock({
      studies: [baseStudy],
      assistantSessions: [{ sessionId: 's-step4', title: 'Step 4 Proposal', studyProposals: [step4Proposal] }],
    });
    const app = await mountRealApp(dom);
    await openAssistantSession(app.container, 'Step 4 Proposal');

    // Review in Studio stages proposedMetrics into draftMetrics with zero POST writes yet
    expect(findByTestId(app.container, 'study-proposal-lossy-badge')).toBeUndefined();
    await clickNode(findByTestId(app.container, 'study-proposal-review-btn'));
    await flushMicrotasks(6);
    expect(findByTestId(app.container, 'studio-proposal-staged')).toBeTruthy();
    expect(mock.calls.filter((c) => c.method === 'POST')).toHaveLength(0);

    // Proposed lossless fields are hydrated directly in MetricCatalogBuilder
    expect(findByTestId(app.container, 'm-tid-0')?.getAttribute?.('value')).toBe('sql_ratio_v2');
    expect(findByTestId(app.container, 'm-timeout-0')?.getAttribute?.('value')).toBe('150');
    expect(findByTestId(app.container, 'm-argv-token-0-1')?.getAttribute?.('value')).toBe(
      '/tests/sql migration/test_v2.py'
    );
    expect(findByTestId(app.container, 'm-parse-passed-0')?.getAttribute?.('value')).toBe('summary.passed');

    // Explicit Save persists the proposed metrics (NOT old metrics) with expected_revision: 1
    const saveBtn = findByTestId(app.container, 'save-metrics-btn');
    expect(saveBtn).toBeTruthy();
    expect(isButtonDisabled(saveBtn!)).toBe(false);
    await clickNode(saveBtn);
    await flushMicrotasks(10);

    const postCalls = mock.calls.filter(
      (c) => c.method === 'POST' && c.url === '/api/cc/studies/study-step4/revisions'
    );
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0].body).toMatchObject({
      expected_revision: 1,
      metrics: proposedMetrics,
    });
    app.unmount();
  });

  it('Part 5 [Lossless Step 5]: staging a Step 5 proposal fills draftMatrix in Studio and explicit Save persists claims_covered[], report_only_metrics[], and proof_status', async () => {
    const baseStudy = makeStudy({ study_id: 'study-step5', revision_num: 1, current_step: 5 });
    baseStudy.claims_matrix!.suite_name = 'envs/prod/suites/study-step5.yaml';
    const proposedMatrix = {
      suite_name: 'envs/prod/suites/sql-migration-v2.yaml',
      rows: [
        {
          claim_id: 'C1',
          task_slug: 'sql-merge-proposed',
          origin: 'from_session' as const,
          work_type: 'sql_migration',
          claims_covered: ['C1'],
          prompt_goal: 'Migrate complex MERGE statement with rollback verification.',
          gating_reward_rule: 'pytest_pass_rate >= 0.95',
          report_only_metrics: ['duration_sec', 'diff_line_count'],
          proof_status: {
            good: true,
            weak: true,
            nop: true,
            integrity: true,
            proof_id: 'proof-step5-001',
          },
        },
      ],
    };
    const step5Proposal: StudyStepProposal = {
      proposalKind: 'study_step_proposal',
      studyId: 'study-step5',
      expectedRevision: 1,
      persisted: false,
      step: 5,
      field: 'claims_matrix',
      before: baseStudy.claims_matrix,
      payload: proposedMatrix,
      guardrailsChecked: ['claims_covered'],
    };

    const mock = installFetchMock({
      studies: [baseStudy],
      assistantSessions: [{ sessionId: 's-step5', title: 'Step 5 Proposal', studyProposals: [step5Proposal] }],
    });
    const app = await mountRealApp(dom);
    await openAssistantSession(app.container, 'Step 5 Proposal');

    expect(findByTestId(app.container, 'study-proposal-lossy-badge')).toBeUndefined();
    await clickNode(findByTestId(app.container, 'study-proposal-review-btn'));
    await flushMicrotasks(6);
    expect(findByTestId(app.container, 'studio-proposal-staged')).toBeTruthy();
    expect(mock.calls.filter((c) => c.method === 'POST')).toHaveLength(0);

    // Proposed lossless fields hydrated in ClaimsMatrixView
    expect(findByTestId(app.container, 'row-slug-0')?.getAttribute?.('value')).toBe('sql-merge-proposed');
    expect(findByTestId(app.container, 'row-report-metrics-0')?.getAttribute?.('value')).toBe(
      'duration_sec, diff_line_count'
    );
    expect(findByTestId(app.container, 'row-proof-id-0')?.getAttribute?.('value')).toBe('proof-step5-001');

    // Explicit Save persists the proposed claims_matrix (NOT the old one)
    const saveBtn = findByTestId(app.container, 'save-matrix-btn');
    expect(saveBtn).toBeTruthy();
    expect(isButtonDisabled(saveBtn!)).toBe(false);
    await clickNode(saveBtn);
    await flushMicrotasks(10);

    const postCalls = mock.calls.filter(
      (c) => c.method === 'POST' && c.url === '/api/cc/studies/study-step5/revisions'
    );
    expect(postCalls).toHaveLength(1);
    expect(postCalls[0].body).toMatchObject({
      expected_revision: 1,
      claims_matrix: proposedMatrix,
    });
    app.unmount();
  });

  // =========================================================================
  // PART 5: Step 10 Study Readout UI wired to GET /api/cc/studies/:id/readout
  //         (all 4 states distinct, unpriced as unknown never $0, no ROI claims)
  // =========================================================================

  it('Part 5 [Readout UI]: Step 10 fetches GET /api/cc/studies/:id/readout and renders unavailable, confirmed_empty, partial (unpriced as unknown never $0), and query_failed distinctly', async () => {
    const completedStudy = makeStudy({
      study_id: 'readout-study-1',
      status: 'completed',
      current_step: 10,
      value_card_digest: ZERO_DIGEST_B,
      card_locked_by: 'admin@example.com',
      card_locked_at: '2026-12-12T00:05:00Z',
      study_lock_digest: ZERO_DIGEST_C,
      study_locked_by: 'admin@example.com',
      study_locked_at: '2026-12-12T00:10:00Z',
    });

    // 1. unavailable (default server response)
    const mockUnavailable = installFetchMock({ studies: [completedStudy] });
    const appUnavailable = await mountRealApp(dom);
    expect(
      mockUnavailable.calls.some((c) => c.method === 'GET' && c.url === '/api/cc/studies/readout-study-1/readout')
    ).toBe(true);
    expect(findByTestId(appUnavailable.container, 'study-readout-unavailable')).toBeTruthy();
    expect(findByTestId(appUnavailable.container, 'study-readout-confirmed-empty')).toBeUndefined();
    expect(serializeTreeValues(appUnavailable.container)).toContain('Study results are not connected yet.');
    appUnavailable.unmount();

    // 2. confirmed_empty
    installFetchMock({
      studies: [completedStudy],
      readoutByStudy: {
        'readout-study-1': { state: 'confirmed_empty', studyId: 'readout-study-1' },
      },
    });
    const appEmpty = await mountRealApp(dom);
    expect(findByTestId(appEmpty.container, 'study-readout-confirmed-empty')).toBeTruthy();
    expect(findByTestId(appEmpty.container, 'study-readout-unavailable')).toBeUndefined();
    expect(findByTestId(appEmpty.container, 'study-readout-query-failed')).toBeUndefined();
    appEmpty.unmount();

    // 3. partial with priced + unpriced run (costUsd: null -> unknown, NEVER $0; zero productivity/ROI claims)
    installFetchMock({
      studies: [completedStudy],
      readoutByStudy: {
        'readout-study-1': {
          state: 'partial',
          studyId: 'readout-study-1',
          runs: [
            { runId: 'run-priced-1', comparison: 'candidate vs current', verdict: 'better', costUsd: 1.75 },
            { runId: 'run-unpriced-2', comparison: 'alt-arm vs current', verdict: 'inconclusive', costUsd: null },
          ],
        },
      },
    });
    const appPartial = await mountRealApp(dom);
    const partialEl = findByTestId(appPartial.container, 'study-readout-partial');
    expect(partialEl).toBeTruthy();
    const partialText = serializeTreeValues(partialEl!);
    expect(partialText).toContain('run-priced-1');
    expect(partialText).toContain('run-unpriced-2');
    expect(partialText).toContain('Estimated list cost');
    expect(partialText).toContain('$1.75');
    expect(partialText).toContain('Cost unavailable or suppressed');
    expect(partialText).not.toContain('$0.00');
    expect(partialText).not.toMatch(/settled cost/i);
    expect(partialText).toContain('Decision unresolved');
    expect(partialText).not.toMatch(/\bROI\b|hours saved|productivity gain/i);
    appPartial.unmount();

    // 4a. query_failed from server contract payload
    installFetchMock({
      studies: [completedStudy],
      readoutByStudy: {
        'readout-study-1': {
          state: 'query_failed',
          studyId: 'readout-study-1',
          reason: 'SQL query failed on harbor_gate_results',
        },
      },
    });
    const appQueryFailed = await mountRealApp(dom);
    expect(findByTestId(appQueryFailed.container, 'study-readout-query-failed')).toBeTruthy();
    expect(findByTestId(appQueryFailed.container, 'study-readout-confirmed-empty')).toBeUndefined();
    expect(serializeTreeValues(appQueryFailed.container)).toContain('SQL query failed on harbor_gate_results');
    appQueryFailed.unmount();

    // 4b. query_failed from HTTP 500 error (NEVER shown as confirmed_empty)
    installFetchMock({
      studies: [completedStudy],
      readoutByStudy: {
        'readout-study-1': { status: 500, error: 'SQL warehouse execution error' },
      },
    });
    const appHttp500 = await mountRealApp(dom);
    expect(findByTestId(appHttp500.container, 'study-readout-query-failed')).toBeTruthy();
    expect(findByTestId(appHttp500.container, 'study-readout-confirmed-empty')).toBeUndefined();
    expect(serializeTreeValues(appHttp500.container)).toContain('SQL warehouse execution error');
    appHttp500.unmount();
  });
});
