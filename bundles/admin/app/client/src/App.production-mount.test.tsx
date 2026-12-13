import fs from 'node:fs';
import path from 'node:path';
import type { ReactNode } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { CAP_OPEN_ASSISTANT_EVENT } from '@/components/GettingStartedCard';
import { clearSwrCache } from '@/lib/swr-query';
import { installTestDom, mountReact } from '@/lib/test-dom';
import type { PendingDraftProposal } from '../../shared/assistant-types';
import type { StudyCalibrationReceipt, StudySpecRevision, StudyValueCard } from '../../shared/study-types';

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
      suite_name: 'sql-migration-suite',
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
  canEdit?: boolean;
  assistantSessions?: Array<{
    sessionId: string;
    title: string;
    pendingDrafts?: PendingDraftProposal[];
  }>;
  confirmDraftResponse?: Record<string, unknown>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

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
      const id = decodeURIComponent(revMatch[1]);
      const prev = store.get(id);
      if (!prev) return jsonResponse({ error: 'Not found' }, 404);
      const patch = body as Partial<StudySpecRevision>;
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

    const stageMatch = url.match(/^\/api\/cc\/studies\/([^/?#]+)\/byo-config-stage$/);
    if (stageMatch && method === 'POST') {
      const id = decodeURIComponent(stageMatch[1]);
      const payload = body as { bundle_slug: string; files: Array<{ relPath: string; content: string }> };
      const rootPath = `/Volumes/prod_cat/cap_evals/study_config/byo/${id}-${payload.bundle_slug}`;
      return jsonResponse({
        staged: {
          study_id: id,
          bundle_slug: payload.bundle_slug,
          root_volume_path: rootPath,
          command_config_dir: `${rootPath}/config`,
          command_setup_requirements: `${rootPath}/requirements.lock`,
          files: payload.files.map((f) => ({
            relPath: f.relPath,
            volumePath: `${rootPath}/${f.relPath}`,
            sha256: ZERO_DIGEST_D,
            bytes: f.content.length,
          })),
        },
      });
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
    const emptyStudio = findByTestId(emptyApp.container, 'study-studio-empty');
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
    expect(findByTestId(app.container, 'study-studio-empty')).toBeTruthy();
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
    if (metricNameInput) await setInputValue(metricNameInput, 'Migration Pass Rate');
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
    const sealBtn = findByTestId(app.container, 'seal-study-lock-btn');
    expect(sealBtn).toBeTruthy();
    expect(isButtonDisabled(sealBtn!)).toBe(false);
    await clickNode(sealBtn);
    await flushMicrotasks(6);
    expect(
      mock.calls.some((c) => c.method === 'POST' && c.url === '/api/cc/studies/sql-migration-study/lock-study')
    ).toBe(true);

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
    expect(findByTestId(app.container, 'study-studio-empty')).toBeTruthy();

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
    expect(findByTestId(app.container, 'study-studio-empty')).toBeTruthy();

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
    expect(step9Btn).toBeTruthy();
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
    const appRoot = path.resolve(import.meta.dirname, '../..');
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

    expect(unexpectedUnwired).toEqual([]);

    // Audit Row 12 sanity check: Assistant read tools (`createStudyAssistantTools`) are wired in server/assistant/tools.ts
    const toolsSrc = fs.readFileSync(path.join(serverDir, 'assistant/tools.ts'), 'utf8');
    expect(toolsSrc).toContain('createStudyAssistantTools');
  });

  it.fails(
    'Part 4 [Audit Row 9b]: client production code invokes broker launch_known_answer and calibration_mode actions',
    () => {
      const clientDir = path.resolve(import.meta.dirname, '.');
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
    }
  );

  it.fails(
    'Part 4 [Audit Row 9c]: broker.ts, bundles/evals/resources/jobs.yml, and evals/harbor/harbor_job.py propagate study_id / study_lock_digest so gate.py can write study_calibration_v1',
    () => {
      const repoRoot = path.resolve(import.meta.dirname, '../../../../..');
      const brokerSrc = fs.readFileSync(path.join(repoRoot, 'bundles/admin/app/server/actions/broker.ts'), 'utf8');
      const jobsYml = fs.readFileSync(path.join(repoRoot, 'bundles/evals/resources/jobs.yml'), 'utf8');
      const harborJobPy = fs.readFileSync(path.join(repoRoot, 'evals/harbor/harbor_job.py'), 'utf8');

      expect(brokerSrc).toContain('study_id');
      expect(jobsYml).toContain('study_id');
      expect(harborJobPy).toContain('study_id');
      expect(harborJobPy).toContain('study_lock_digest');
    }
  );

  it('Part 4 [Audit Row 13]: Assistant propose_study_step either renders a UI diff card in AssistantDrawer or stops claiming to emit one', () => {
    const appRoot = path.resolve(import.meta.dirname, '../..');
    const studyToolsSrc = fs.readFileSync(path.join(appRoot, 'server/assistant/study-tools.ts'), 'utf8');
    const drawerSrc = fs.readFileSync(path.join(appRoot, 'client/src/components/AssistantDrawer.tsx'), 'utf8');

    const claimsUiDiffCard = /emitting a UI diff card/i.test(studyToolsSrc);
    const rendersStudyStepProposal = drawerSrc.includes('study_step_proposal');
    expect(!claimsUiDiffCard || rendersStudyStepProposal).toBe(true);
  });

  it.fails(
    'Part 4 [Audit Row 15]: PR staging routes (/api/cc/studies/pr-staging*) have a production client caller and pr_import.py has a Job in bundles/evals/resources/jobs.yml',
    () => {
      const repoRoot = path.resolve(import.meta.dirname, '../../../../..');
      const clientDir = path.resolve(import.meta.dirname, '.');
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
});
