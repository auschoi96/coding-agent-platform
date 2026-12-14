import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReactNode } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import { clearSwrCache } from '@/lib/swr-query';
import { installTestDom, mountReact } from '@/lib/test-dom';
import { validateMetricTemplates } from '../../server/metric-template';
import type {
  StudyArmsPlan,
  StudyCalibrationReceipt,
  StudyClaimsMatrix,
  StudyEnvironmentSpec,
  StudyMetricTemplateSpec,
  StudyPurposeBrief,
  StudySpecRevision,
  StudySubjectInput,
} from '../../shared/study-types';
import { validateStudyCardInput } from '../../shared/study-types';

interface RealStudyServerValidators {
  computeStudyLockDigest: (input: {
    value_card_digest: string;
    metrics: StudyMetricTemplateSpec[];
    claims_matrix: StudyClaimsMatrix;
    environment: StudyEnvironmentSpec;
    arms_plan: StudyArmsPlan;
  }) => string;
  validateArmsPlan: (raw: unknown) => StudyArmsPlan;
  validateClaimsMatrix: (raw: unknown, requiredClaimIds?: ReadonlySet<string>) => StudyClaimsMatrix;
  validateEnvironmentSpec: (raw: unknown) => StudyEnvironmentSpec;
  validatePurposeBrief: (raw: unknown) => StudyPurposeBrief;
  validateStudyId: (raw: unknown) => string;
  validateStudySubject: (raw: unknown) => StudySubjectInput;
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_STUDIES_PATH = path.resolve(THIS_DIR, '../../server/studies.ts');

async function loadRealStudyServerValidators(): Promise<RealStudyServerValidators> {
  // Load real server/studies.ts dynamically so tsconfig.client.json does not compile server/ under erasableSyntaxOnly.
  return (await import(/* @vite-ignore */ SERVER_STUDIES_PATH)) as RealStudyServerValidators;
}

// ---------------------------------------------------------------------------
// Production-mount proof for wip/next12-studio-guide-ui (real <App />,
// fetch-only mocks, zero injected child props).
// Proves:
//   1. Guided start/resume prefill opens real <AssistantDrawer /> with
//      study_id + revision + intended outcome + versions + artifacts, with
//      ZERO auto-send and ZERO URL goal/config leakage;
//   2. Benchmark handoff link omits study/revision when no saved claims matrix
//      exists and carries study=<encoded_id>&revision=<rev> when saved;
//   3. Resume opens a saved study at its saved current_step;
//   4. Reuse setup POSTs strictly { study_id, reuse_from: { study_id, revision_num } }
//      with NO subject key, clears locks/proof/calibrations into a fresh unsealed
//      draft, shows the pin/path review notice, and persists across reload.
// ---------------------------------------------------------------------------

const routerHarness = vi.hoisted(() => ({
  initialRouteEntry: '/evals?view=studio',
  capturedRoutes: null as Parameters<typeof import('react-router').createMemoryRouter>[0] | null,
  lastRouter: null as ReturnType<typeof import('react-router').createMemoryRouter> | null,
}));

vi.mock('react-router', async () => {
  const actual = await vi.importActual<typeof import('react-router')>('react-router');
  const React = await import('react');
  return {
    ...actual,
    createBrowserRouter: (routes: Parameters<typeof actual.createMemoryRouter>[0]) => {
      routerHarness.capturedRoutes = routes;
      const r = actual.createMemoryRouter(routes, { initialEntries: [routerHarness.initialRouteEntry] });
      routerHarness.lastRouter = r;
      return r;
    },
    RouterProvider: (props: Parameters<typeof actual.RouterProvider>[0]) => {
      const freshRouter = React.useMemo(() => {
        const r = routerHarness.capturedRoutes
          ? actual.createMemoryRouter(routerHarness.capturedRoutes, {
              initialEntries: [routerHarness.initialRouteEntry],
            })
          : props.router;
        routerHarness.lastRouter = r;
        return r;
      }, [props.router]);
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
    if (asChild) return h('span', { 'data-as-child': 'true' }, children);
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

  const Checkbox = ({ checked, onCheckedChange, disabled, ...rest }: Props) =>
    h('input', {
      type: 'checkbox',
      checked: Boolean(checked),
      disabled: Boolean(disabled),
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
    for (const child of node.childNodes ?? []) visit(child);
  };
  visit(root);
  return out;
}

function byTestId(root: object, id: string): DomNode | undefined {
  return findNodes(root, (n) => n.getAttribute?.('data-testid') === id)[0];
}

async function flush(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

async function setVal(node: DomNode | undefined, value: string): Promise<void> {
  expect(node).toBeTruthy();
  const props = reactPropsOf(node!);
  expect(props?.onChange).toBeTypeOf('function');
  await act(async () => {
    props!.onChange!({ target: { value } });
    await Promise.resolve();
  });
}

async function clickNode(node: DomNode | undefined): Promise<void> {
  expect(node).toBeTruthy();
  const props = reactPropsOf(node!);
  expect(props?.onClick).toBeTypeOf('function');
  await act(async () => {
    props!.onClick!({ preventDefault: () => {}, stopPropagation: () => {} });
    await Promise.resolve();
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const CARD_DIGEST = 'a'.repeat(64);
const LOCK_DIGEST = 'b'.repeat(64);

function makeInitialStudies(): StudySpecRevision[] {
  const draftNoMatrix: StudySpecRevision = {
    study_id: 'draft-intake-v1',
    revision_num: 2,
    status: 'draft',
    current_step: 2,
    owner_user: 'approver@example.com',
    assistant_session_id: null,
    created_at: '2026-12-13T00:00:00Z',
    subject: {
      example_ids: ['ex-001'],
      subject_kind: 'skill',
      subject_ref: 'skills/sql-migration/v1',
      redaction_checked: true,
    },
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

  const sealedWithMatrix: StudySpecRevision = {
    study_id: 'sdk-v2-release',
    revision_num: 7,
    status: 'study_locked',
    current_step: 8,
    owner_user: 'approver@example.com',
    assistant_session_id: 'sess-old-99',
    created_at: '2026-12-13T01:00:00Z',
    subject: {
      example_ids: ['ex-101', 'ex-102'],
      subject_kind: 'skill',
      subject_ref: 'skills/sql-migration/v2',
      redaction_checked: true,
    },
    purpose_brief: {
      summary: 'Evaluate SDK v2 migration tasks.',
      citations: [{ source: 'benchmark_examples', ref: 'ex-101' }],
      pillars: [{ id: 'P1', title: 'Correctness', description: 'Verifier pass rate' }],
      out_of_scope: ['Live production clusters'],
    },
    value_card: {
      claims: [
        {
          claim_id: 'C1',
          claim_text: 'Candidate improves SQL pass rate.',
          estimand: 'fixed_suite',
          pre_registered_claim: 'better',
          ground_truth_source: 'independent_test_suite',
          ground_truth_ref: 'pytest /tests/test_sql.py',
          falsifier_rule: 'Worse verdict vs current',
          sequence_order: 1,
        },
      ],
      non_productivity_caveat: 'Measures deterministic task pass rate and list-cost estimate only.',
      planned_attempts: 5,
    },
    value_card_digest: CARD_DIGEST,
    card_locked_by: 'approver@example.com',
    card_locked_at: '2026-12-13T01:10:00Z',
    metrics: [
      {
        schema_version: 1,
        template_id: 'sql_pass_rate',
        name: 'sql_pass_rate',
        description: 'Deterministic pytest verifier pass ratio.',
        kind: 'gating',
        direction: 'higher_is_better',
        range: [0, 1],
        unit: 'ratio',
        gating_threshold: 0.9,
        source: 'collector',
        provenance: 'parent-process',
        command: { argv: ['python3', '/tests/verify.py'], timeout_sec: 120 },
        parse: { mode: 'exit_code_binary' },
      },
    ],
    claims_matrix: {
      suite_name: 'envs/prod/suites/sdk-v2.yaml',
      rows: [
        {
          claim_id: 'C1',
          task_slug: 'sql-merge-safe',
          origin: 'uploaded',
          work_type: 'sql_migration',
          claims_covered: ['C1'],
          prompt_goal: 'Migrate MERGE query without data loss.',
          gating_reward_rule: 'sql_pass_rate >= 0.9',
          report_only_metrics: [],
          proof_status: {
            good: true,
            weak: true,
            nop: true,
            integrity: true,
            proof_id: 'proof-old-77',
          },
        },
      ],
    },
    environment: {
      mode: 'default_ubuntu',
      allowed_cli_executables: ['pytest'],
    },
    arms_plan: {
      job_key: 'cap_harbor_regression',
      attempts: 5,
      n_concurrent: 2,
      current_model: 'anthropic/prod_cat.cap_gateway.claude-sonnet',
      arms: [{ name: 'candidate', skills: 'skills/sql-migration/v2' }],
    },
    study_lock_digest: LOCK_DIGEST,
    study_locked_by: 'approver@example.com',
    study_locked_at: '2026-12-13T01:20:00Z',
  };

  return [draftNoMatrix, sealedWithMatrix];
}

interface RecordedCall {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
}

function installGuideMockServer(realServer: RealStudyServerValidators) {
  const {
    computeStudyLockDigest,
    validateArmsPlan,
    validateClaimsMatrix,
    validateEnvironmentSpec,
    validatePurposeBrief,
    validateStudyId,
    validateStudySubject,
  } = realServer;
  const calls: RecordedCall[] = [];
  const studies = makeInitialStudies();
  const calibrationsByStudy: Record<string, StudyCalibrationReceipt[]> = {
    'sdk-v2-release': [
      {
        calibration_id: 'cal-sdk-v2-1',
        study_id: 'sdk-v2-release',
        value_card_digest: CARD_DIGEST,
        study_lock_digest: LOCK_DIGEST,
        suite_digest: 'c'.repeat(64),
        known_answer_job_run_id: 9001,
        known_answer_reference_pass: 1,
        known_answer_nop_pass: 0,
        known_answer_fp_upper_bound: 0.05,
        gate_cal_run_id: 'job-9002',
        aa_verdict: 'no_detectable_change',
        known_bad_verdict: 'worse',
        known_good_verdict: null,
        overall_trust_status: 'pass',
        recorded_by: 'approver@example.com',
        recorded_at: '2026-12-13T01:30:00Z',
      },
    ],
  };

  // Validate seed study fixtures through the REAL server validators so mock data cannot drift.
  const seedSealed = studies[1];
  validateStudySubject(seedSealed.subject);
  validatePurposeBrief(seedSealed.purpose_brief);
  expect(validateStudyCardInput(seedSealed.value_card).ok).toBe(true);
  expect(
    validateMetricTemplates(seedSealed.metrics, {
      subjectAllowedExecutables: seedSealed.environment?.allowed_cli_executables ?? [],
    }).ok
  ).toBe(true);
  validateClaimsMatrix(seedSealed.claims_matrix, new Set(['C1']));
  validateEnvironmentSpec(seedSealed.environment);
  validateArmsPlan(seedSealed.arms_plan);

  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const url = rawUrl.replace(/^https?:\/\/[^/]+/, '');
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: Record<string, unknown> | null = null;
    if (typeof init?.body === 'string' && init.body.trim()) {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        body = null;
      }
    }
    calls.push({ method, url, body });

    if (url === '/api/cc/context') {
      return Promise.resolve(
        jsonResponse({
          catalog: 'prod_cat',
          kitFolder: '/Workspace/Users/approver/kit',
          target: 'prod',
          probeAppId: 'probe-1',
          workspaceUrl: 'https://demo.cloud.databricks.com',
          user: 'approver@example.com',
        })
      );
    }
    if (url === '/api/cc/warmup') return Promise.resolve(jsonResponse({ ok: true }));
    if (url === '/api/cc/build') return Promise.resolve(jsonResponse({ buildId: 'guide-test-build' }));
    if (url === '/api/cc/assistant/availability')
      return Promise.resolve(jsonResponse({ available: true, reason: null }));
    if (url === '/api/cc/assistant/sessions') return Promise.resolve(jsonResponse({ sessions: [] }));

    if (url === '/api/cc/studies' && method === 'GET') {
      return Promise.resolve(jsonResponse({ studies: structuredClone(studies), canEdit: true }));
    }

    if (url === '/api/cc/studies' && method === 'POST') {
      const newId = validateStudyId(body?.study_id);
      if (body && 'reuse_from' in body && body.reuse_from !== undefined) {
        // Mirror Codex 9d98a63b strict contract: ONLY study_id and reuse_from allowed, NO subject!
        const keys = Object.keys(body);
        if (keys.some((k) => k !== 'study_id' && k !== 'reuse_from')) {
          return Promise.resolve(
            jsonResponse(
              { error: 'To reuse a saved setup, provide only the new study ID and the saved study reference.' },
              400
            )
          );
        }
        const rf = body.reuse_from as { study_id?: string; revision_num?: number };
        const source = studies.find((s) => s.study_id === rf.study_id);
        if (!source) return Promise.resolve(jsonResponse({ error: 'Saved study not found.' }, 404));
        if (source.revision_num !== rf.revision_num) {
          return Promise.resolve(jsonResponse({ error: 'The source study changed. Refresh before reusing it.' }, 409));
        }
        const copiedMatrix = source.claims_matrix
          ? {
              ...structuredClone(source.claims_matrix),
              rows: source.claims_matrix.rows.map((r) => {
                const clone = structuredClone(r);
                delete clone.proof_status;
                return clone;
              }),
            }
          : null;
        const fresh: StudySpecRevision = {
          study_id: newId,
          revision_num: 1,
          status: 'draft',
          current_step: 1,
          owner_user: 'approver@example.com',
          assistant_session_id: null,
          created_at: '2026-12-13T02:00:00Z',
          subject: validateStudySubject({ ...structuredClone(source.subject), redaction_checked: false }),
          purpose_brief: source.purpose_brief ? validatePurposeBrief(structuredClone(source.purpose_brief)) : null,
          value_card: structuredClone(source.value_card),
          value_card_digest: null,
          card_locked_by: null,
          card_locked_at: null,
          metrics: structuredClone(source.metrics),
          claims_matrix: copiedMatrix ? validateClaimsMatrix(copiedMatrix) : null,
          environment: source.environment ? validateEnvironmentSpec(structuredClone(source.environment)) : null,
          arms_plan: source.arms_plan ? validateArmsPlan(structuredClone(source.arms_plan)) : null,
          study_lock_digest: null,
          study_locked_by: null,
          study_locked_at: null,
        };
        studies.unshift(fresh);
        return Promise.resolve(jsonResponse({ study: structuredClone(fresh) }, 201));
      }

      const subject = validateStudySubject(body?.subject as StudySubjectInput);
      const created: StudySpecRevision = {
        study_id: newId,
        revision_num: 1,
        status: 'draft',
        current_step: 1,
        owner_user: 'approver@example.com',
        assistant_session_id: null,
        created_at: '2026-12-13T02:00:00Z',
        subject,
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
      studies.unshift(created);
      return Promise.resolve(jsonResponse({ study: structuredClone(created) }, 201));
    }

    const revMatch = url.match(/^\/api\/cc\/studies\/([^/?#]+)\/revisions$/);
    if (revMatch && method === 'POST') {
      const id = decodeURIComponent(revMatch[1]);
      const idx = studies.findIndex((s) => s.study_id === id);
      if (idx < 0) return Promise.resolve(jsonResponse({ error: 'Not found' }, 404));
      const cur = studies[idx];
      try {
        const next: StudySpecRevision = {
          ...structuredClone(cur),
          revision_num: cur.revision_num + 1,
          current_step: typeof body?.current_step === 'number' ? body.current_step : cur.current_step,
          ...(body?.subject !== undefined ? { subject: validateStudySubject(body.subject) } : {}),
          ...(body?.purpose_brief !== undefined
            ? { purpose_brief: body.purpose_brief ? validatePurposeBrief(body.purpose_brief) : null }
            : {}),
          ...(body?.environment !== undefined
            ? { environment: body.environment ? validateEnvironmentSpec(body.environment) : null }
            : {}),
          ...(body?.arms_plan !== undefined
            ? { arms_plan: body.arms_plan ? validateArmsPlan(body.arms_plan) : null }
            : {}),
        };
        studies[idx] = next;
        return Promise.resolve(jsonResponse({ study: structuredClone(next) }, 200));
      } catch (e) {
        return Promise.resolve(jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 400));
      }
    }

    const lockStudyMatch = url.match(/^\/api\/cc\/studies\/([^/?#]+)\/lock-study$/);
    if (lockStudyMatch && method === 'POST') {
      const id = decodeURIComponent(lockStudyMatch[1]);
      const idx = studies.findIndex((s) => s.study_id === id);
      if (idx < 0) return Promise.resolve(jsonResponse({ error: 'Not found' }, 404));
      const cur = studies[idx];
      try {
        const environment = validateEnvironmentSpec(body?.environment);
        const metricsCheck = validateMetricTemplates(body?.metrics, {
          subjectAllowedExecutables: environment.allowed_cli_executables ?? [],
        });
        if (!metricsCheck.ok) {
          return Promise.resolve(jsonResponse({ error: metricsCheck.errors.join(' ') }, 400));
        }
        const claimsMatrix = validateClaimsMatrix(body?.claims_matrix);
        const armsPlan = validateArmsPlan(body?.arms_plan);
        const lockDigest = computeStudyLockDigest({
          value_card_digest: cur.value_card_digest ?? CARD_DIGEST,
          metrics: metricsCheck.value,
          claims_matrix: claimsMatrix,
          environment,
          arms_plan: armsPlan,
        });
        const next: StudySpecRevision = {
          ...structuredClone(cur),
          revision_num: cur.revision_num + 1,
          status: 'study_locked',
          current_step: 8,
          metrics: metricsCheck.value,
          claims_matrix: claimsMatrix,
          environment,
          arms_plan: armsPlan,
          study_lock_digest: lockDigest,
          study_locked_by: 'approver@example.com',
          study_locked_at: '2026-12-13T02:10:00Z',
        };
        studies[idx] = next;
        return Promise.resolve(jsonResponse({ study: structuredClone(next) }, 200));
      } catch (e) {
        return Promise.resolve(jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 400));
      }
    }

    const detailMatch = url.match(/^\/api\/cc\/studies\/([^/?#]+)$/);
    if (detailMatch && method === 'GET') {
      const id = decodeURIComponent(detailMatch[1]);
      const found = studies.find((s) => s.study_id === id);
      if (!found) return Promise.resolve(jsonResponse({ error: 'Not found' }, 404));
      return Promise.resolve(
        jsonResponse({ study: structuredClone(found), calibrations: calibrationsByStudy[id] ?? [], canEdit: true })
      );
    }

    return Promise.resolve(jsonResponse({}));
  });

  vi.stubGlobal('fetch', fetchMock);
  return { calls, studies };
}

async function mountRealApp(dom: ReturnType<typeof installTestDom>) {
  clearSwrCache();
  routerHarness.initialRouteEntry = '/evals?view=studio';
  const container = dom.document.createElement('div');
  const mounted = mountReact(<App />, container);
  await flush(10);
  return {
    container,
    unmount: () => mounted.unmount(),
  };
}

describe('Studio Guide UI production mount (real <App />, fetch-only mocks)', () => {
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    dom = installTestDom();
  });

  afterEach(() => {
    dom.cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    clearSwrCache();
  });

  it('prefills guided interview without auto-send or URL leakage, resumes saved studies, links saved matrix with study+revision, and reuses setup without subject', async () => {
    const realServer = await loadRealStudyServerValidators();
    const { validateArmsPlan } = realServer;
    const server = installGuideMockServer(realServer);
    let app = await mountRealApp(dom);

    try {
      // 1. Initial active study (draft-intake-v1) has NO saved matrix -> ordinary benchmark intake link
      expect(byTestId(app.container, 'study-guide')).toBeTruthy();
      const linkWithoutMatrix = byTestId(app.container, 'study-guide-benchmarks-link');
      expect(linkWithoutMatrix?.getAttribute?.('href')).toBe('/evals?view=benchmarks&tab=create');

      // 1b. Saving Step 7 from DEFAULT_ARMS_PLAN (which starts with bare {name:'current'} placeholder)
      // strips ONLY the bare placeholder while keeping current_model, passing REAL server validateArmsPlan!
      await clickNode(byTestId(app.container, 'studio-step-btn-7'));
      await flush(6);
      await setVal(byTestId(app.container, 'step7-current-model'), 'anthropic/prod_cat.cap_gateway.claude-sonnet');
      await clickNode(byTestId(app.container, 'save-arms-plan-btn'));
      await flush(10);
      expect(byTestId(app.container, 'study-server-error')).toBeUndefined();
      const step7RevCall = server.calls
        .filter((c) => c.method === 'POST' && c.url === '/api/cc/studies/draft-intake-v1/revisions')
        .at(-1);
      expect(() => validateArmsPlan(step7RevCall?.body?.arms_plan)).not.toThrow();
      expect(server.studies.find((s) => s.study_id === 'draft-intake-v1')?.arms_plan?.current_model).toBe(
        'anthropic/prod_cat.cap_gateway.claude-sonnet'
      );

      // 1c. Guide inputs typed on draft-intake-v1 MUST NOT leak when switching to sdk-v2-release!
      await setVal(byTestId(app.container, 'guide-intended-outcome'), 'Draft-only outcome');

      // 1d. Unsaved edits on draft-intake-v1 are preserved when resuming draft-intake-v1,
      // and require explicit confirmation before switching to sdk-v2-release!
      await clickNode(byTestId(app.container, 'studio-step-btn-2'));
      await flush(6);
      const summaryInput = findNodes(app.container, (n) => n.getAttribute?.('id') === 'step2-summary')[0];
      await setVal(summaryInput, 'Unsaved draft brief text');
      await clickNode(byTestId(app.container, 'guide-resume-study-draft-intake-v1'));
      await flush(4);
      // Resume jumped to saved current_step (7); returning to Step 2 proves unsaved draft brief was preserved!
      await clickNode(byTestId(app.container, 'studio-step-btn-2'));
      await flush(4);
      const summaryAfterSameResume = findNodes(app.container, (n) => n.getAttribute?.('id') === 'step2-summary')[0];
      expect(summaryAfterSameResume).toBeTruthy();
      expect(reactPropsOf(summaryAfterSameResume)?.value).toBe('Unsaved draft brief text');

      // 2. Resume saved study sdk-v2-release -> prompts to confirm discarding unsaved edits on draft-intake-v1
      await clickNode(byTestId(app.container, 'guide-resume-study-sdk-v2-release'));
      await flush(4);
      expect(byTestId(app.container, 'study-resume-discard-confirm')).toBeTruthy();
      await clickNode(byTestId(app.container, 'study-resume-confirm-discard-btn'));
      await flush(10);
      expect(byTestId(app.container, 'study-guide-active-badge')?.textContent).toContain('sdk-v2-release');
      expect(byTestId(app.container, 'trust-check-controller')).toBeTruthy();
      // Guide state did NOT leak from draft-intake-v1!
      expect(reactPropsOf(byTestId(app.container, 'guide-intended-outcome')!)?.value).toBe('');
      // Sealed study with status='study_locked' + matching pass receipt recommends Step 9 (not Step 8)!
      expect(byTestId(app.container, 'study-guide-next-action')?.textContent).toContain('Step 9');
      expect(byTestId(app.container, 'study-guide-next-action')?.textContent).not.toContain('Run Step 8');

      const linkWithMatrix = byTestId(app.container, 'study-guide-benchmarks-link');
      expect(linkWithMatrix?.getAttribute?.('href')).toBe(
        '/evals?view=benchmarks&tab=create&study=sdk-v2-release&revision=7'
      );

      // 3. Guided interview prefill via useStudyProposalHandoff().openInterviewPrompt (NO auto-send, NO URL goal/config)
      await setVal(byTestId(app.container, 'guide-intended-outcome'), 'Confirm SDK v3 avoids SQL regressions');
      await setVal(byTestId(app.container, 'guide-versions'), 'sdk==2.4.0 vs sdk==3.0.0');
      await setVal(byTestId(app.container, 'guide-artifacts'), 'skills/sql-migration/v3, wheelhouse, ex-101');
      await clickNode(byTestId(app.container, 'guide-start-interview-btn'));
      await flush(8);

      const readTextValue = (node: DomNode): string => {
        const v = reactPropsOf(node)?.value;
        return typeof v === 'string' ? v : '';
      };
      const drawerTextarea = findNodes(
        app.container,
        (n) => n.tagName === 'TEXTAREA' && readTextValue(n).includes('study_id=sdk-v2-release')
      )[0];
      expect(drawerTextarea).toBeTruthy();
      const prefilledPrompt = drawerTextarea ? readTextValue(drawerTextarea) : '';
      expect(prefilledPrompt).toContain('study_id=sdk-v2-release');
      expect(prefilledPrompt).toContain('revision=7');
      expect(prefilledPrompt).toContain('Confirm SDK v3 avoids SQL regressions');
      expect(prefilledPrompt).toContain('sdk==2.4.0 vs sdk==3.0.0');
      expect(prefilledPrompt).toContain('skills/sql-migration/v3, wheelhouse, ex-101');

      // Strictly NO auto-send (zero POSTs to assistant message/chat routes)
      const assistantWrites = server.calls.filter((c) => c.method === 'POST' && c.url.startsWith('/api/cc/assistant/'));
      expect(assistantWrites).toHaveLength(0);

      // Strictly NO goal/versions/config in router URL
      const currentSearch = routerHarness.lastRouter?.state.location.search ?? '';
      expect(currentSearch).toBe('?view=studio');
      expect(currentSearch).not.toMatch(/outcome|goal|version|wheel|config/i);

      // 4. Reuse setup from sealed sdk-v2-release (rev 7) -> POST { study_id, reuse_from } ONLY (no subject!)
      await clickNode(byTestId(app.container, 'guide-reuse-open-sdk-v2-release'));
      await flush(4);
      await setVal(byTestId(app.container, 'guide-reuse-new-id'), 'sdk-v3-release');
      await clickNode(byTestId(app.container, 'guide-reuse-submit-btn'));
      await flush(10);

      const postStudyCalls = server.calls.filter((c) => c.method === 'POST' && c.url === '/api/cc/studies');
      expect(postStudyCalls).toHaveLength(1);
      expect(postStudyCalls[0]?.body).toEqual({
        study_id: 'sdk-v3-release',
        reuse_from: { study_id: 'sdk-v2-release', revision_num: 7 },
      });
      expect(Object.keys(postStudyCalls[0]?.body ?? {}).sort()).toEqual(['reuse_from', 'study_id']);
      expect('subject' in (postStudyCalls[0]?.body ?? {})).toBe(false);

      // Fresh unsealed draft opened at Step 1 with pin/path review notice and cleared locks/proof
      expect(byTestId(app.container, 'study-guide-active-badge')?.textContent).toContain('sdk-v3-release');
      expect(byTestId(app.container, 'study-guide-active-badge')?.textContent).toContain('rev 1 · draft');
      expect(byTestId(app.container, 'study-reuse-review-notice')?.textContent).toMatch(/Review pins and paths/i);
      expect(byTestId(app.container, 'study-step-1')).toBeTruthy();

      // Saved matrix carried over to new rev 1 -> benchmark link points to new study_id & rev 1
      expect(byTestId(app.container, 'study-guide-benchmarks-link')?.getAttribute?.('href')).toBe(
        '/evals?view=benchmarks&tab=create&study=sdk-v3-release&revision=1'
      );

      // Unmount + remount real <App /> verifies fresh draft persisted on server with no inherited proof/locks
      app.unmount();
      app = await mountRealApp(dom);
      expect(byTestId(app.container, 'study-guide-active-badge')?.textContent).toContain('sdk-v3-release');
      expect(byTestId(app.container, 'study-guide-active-badge')?.textContent).toContain('rev 1 · draft');
      expect(server.studies[0]?.value_card_digest).toBeNull();
      expect(server.studies[0]?.study_lock_digest).toBeNull();
      expect(server.studies[0]?.claims_matrix?.rows[0]?.proof_status).toBeUndefined();
    } finally {
      app.unmount();
    }
  });
});
