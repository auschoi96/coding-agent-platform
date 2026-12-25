import path from 'node:path';
import type { ReactNode } from 'react';
import { assessStudioReadiness, unavailableStudioInventory } from '@app/shared/studio-readiness';
import { plannedMetrics } from '@app/shared/studio-metrics';
import { sha256Utf8Hex } from '@app/shared/metric-lock';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { StudioTasks } from '@/components/studio/StudioBenchmarks';
import { AUTH_FAILURE_EVENT } from '@/lib/kit';
import { clearSwrCache } from '@/lib/swr-query';
import { installTestDom, mountReact } from './lib/test-dom';
import { validateMetricTemplates } from '@app/server/metric-template';
import type { WorkspaceSessionOption } from '@app/shared/benchmark-types';
import type { StudioOperation } from '@app/shared/studio-operations';
import type { StudioLaunchRecord } from '@app/shared/studio-launch-history';
import type {
  StudyArmsPlan,
  StudyCalibrationReceipt,
  StudyClaimsMatrix,
  StudyEnvironmentSpec,
  StudyMetricTemplateSpec,
  StudyPurposeBrief,
  StudySpecRevision,
  StudySubjectInput,
} from '@app/shared/study-types';
import { validateStudyCardInput } from '@app/shared/study-types';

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

const SERVER_STUDIES_PATH = path.resolve(process.cwd(), 'server/studies.ts');

async function loadRealStudyServerValidators(): Promise<RealStudyServerValidators> {
  // Load real server/studies.ts dynamically so tsconfig.client.json does not compile server/ under erasableSyntaxOnly.
  return (await import(/* @vite-ignore */ SERVER_STUDIES_PATH)) as RealStudyServerValidators;
}

// ---------------------------------------------------------------------------
// Production-mount proof for Study Studio.
//   1. Guidance stays in the editor, with no drawer, auto-send or goal in the URL.
//   2. Selecting or saving a study does not reload the list.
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
  const stableAnalytics = { data: [] as unknown[], loading: false, error: null, refetch: vi.fn() };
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
  const TabChange = React.createContext<((value: string) => void) | undefined>(undefined);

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
    Tabs: ({ onValueChange, ...props }: Props & { onValueChange?: (value: string) => void }) => (
      <TabChange.Provider value={onValueChange}>
        <Div {...props} />
      </TabChange.Provider>
    ),
    TabsContent: Div,
    TabsList: Div,
    TabsTrigger: ({ value, onClick, ...props }: Props & { value: string; onClick?: (e: unknown) => void }) => {
      const change = React.useContext(TabChange);
      return (
        <Button
          {...props}
          onClick={(e: unknown) => {
            onClick?.(e);
            change?.(value);
          }}
        />
      );
    },
    Textarea,
    Tooltip: Div,
    TooltipContent: Div,
    TooltipProvider: Div,
    TooltipTrigger: FragmentWrap,
    useAnalyticsQuery: () => stableAnalytics,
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
  placeholder?: string;
  onToggle?: (e: { currentTarget: { open: boolean } }) => void;
  onClick?: (e: unknown) => void;
  onSubmit?: (e: unknown) => void;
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
    props!.onClick!({ button: 0, preventDefault: () => {}, stopPropagation: () => {} });
    await Promise.resolve();
  });
}

function expectHistory(node: DomNode | undefined, text: string) {
  expect(node).toBeTruthy();
  expect(node?.textContent).not.toContain(text);
  const props = reactPropsOf(node!);
  act(() => props!.onToggle!({ currentTarget: { open: true } }));
  expect(node?.textContent).toContain(text);
  act(() => props!.onToggle!({ currentTarget: { open: false } }));
  expect(node?.textContent).not.toContain(text);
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

function installGuideMockServer(
  realServer: RealStudyServerValidators,
  sessions: WorkspaceSessionOption[] = [],
  studioConversation?: boolean,
  draftDiscovery: 'complete' | 'partial' | 'unavailable' = 'complete'
) {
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
  const intakes = new Map<number, string>();
  const uploads: RequestInit[] = [];
  const examples = [{ exampleId: 'ex-101', label: 'good' }];
  const sessionNotes: string[] = [];
  const replies: unknown[][] = [];
  const studies = makeInitialStudies();
  const launches: StudioLaunchRecord[] = [];
  const operations: StudioOperation[] = [];
  const inventory = unavailableStudioInventory();
  const suiteData = {
    installInputsDigest: 'd'.repeat(64),
    activeEvalSuite: 'envs/prod/suites/own-work.yaml',
    suites: [] as unknown[],
    customTasks: [] as unknown[],
    problem: null,
    proofQueryError: null,
  };
  const detailOverrides = new Map<string, StudySpecRevision>();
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

    if (url === '/api/cc/assistant/sessions/sess-old-99') {
      return Promise.resolve(
        jsonResponse({
          sessionId: 'sess-old-99',
          messages: [
            { id: 'u1', role: 'user', text: 'Old task.' },
            { id: 'm1', role: 'assistant', text: 'Review this old draft?', studyStepProposal: { step: 2 } },
          ],
        })
      );
    }
    if (url.startsWith('/api/cc/assistant/sessions/') && method === 'GET') {
      return Promise.resolve(jsonResponse({ sessionId: url.split('/').at(-1), messages: [] }));
    }
    if (url === '/api/cc/assistant/chat') {
      const events = replies.shift() ?? [];
      return Promise.resolve(
        new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
          headers: { 'Content-Type': 'text/event-stream' },
        })
      );
    }
    if (url === '/api/cc/context') {
      return Promise.resolve(
        jsonResponse({
          catalog: 'prod_cat',
          workspaceId: '12345',
          studioConversation,
          kitFolder: '/Workspace/Users/approver/kit',
          target: 'prod',
          probeAppId: 'probe-1',
          workspaceUrl: 'https://demo.cloud.databricks.com',
          user: 'approver@example.com',
        })
      );
    }
    if (url.startsWith('/api/cc/benchmarks/examples?')) {
      return Promise.resolve(jsonResponse({ examples, runs: [] }));
    }
    if (url.startsWith('/api/cc/benchmarks/sessions?')) {
      return Promise.resolve(jsonResponse({ sessions, notes: sessionNotes }));
    }
    if (method === 'POST' && url === '/api/cc/benchmarks/ingest' && typeof body?.exampleId === 'string') {
      const run = 501 + intakes.size;
      intakes.set(run, body.exampleId);
      return Promise.resolve(jsonResponse({ run }));
    }
    if (method === 'POST' && url.startsWith('/api/cc/benchmarks/upload?')) {
      const run = 501 + intakes.size;
      const exampleId = new URL(url, 'http://localhost').searchParams.get('example_id')!;
      intakes.set(run, exampleId);
      uploads.push(init!);
      return Promise.resolve(jsonResponse({ run, exampleId }));
    }
    const intakeMatch = url.match(/^\/api\/cc\/benchmarks\/runs\/(\d+)$/);
    if (method === 'GET' && intakeMatch) {
      const run = Number(intakeMatch[1]);
      const exampleId = intakes.get(run);
      if (!exampleId) return Promise.resolve(jsonResponse({ error: 'Unknown intake run' }, 404));
      return Promise.resolve(
        jsonResponse({ job: 'intake', run, state: 'TERMINATED', result: 'SUCCESS', intakeSummary: { exampleId } })
      );
    }
    if (url.startsWith('/api/cc/change-sets/chg-review?')) {
      return Promise.resolve(jsonResponse({ error: 'Review fixture unavailable' }, 404));
    }
    if (url === '/api/cc/warmup') return Promise.resolve(jsonResponse({ ok: true }));
    if (url === '/api/cc/build') return Promise.resolve(jsonResponse({ buildId: 'guide-test-build' }));
    if (url === '/api/cc/assistant/availability')
      return Promise.resolve(jsonResponse({ available: true, reason: null }));
    if (url === '/api/cc/assistant/sessions') return Promise.resolve(jsonResponse({ sessions: [] }));

    const inventoryRead = url.match(/^\/api\/cc\/benchmarks\/suites\?studioInventory=([a-z0-9][a-z0-9_-]{0,63})$/);
    if (method === 'GET' && inventoryRead)
      return Promise.resolve(jsonResponse({ ...suiteData, studioInventory: inventoryRead[1] }));
    if (/^\/api\/cc\/benchmarks\/suites(?:\?studySuite=[a-z0-9_-]+)?$/.test(url))
      return Promise.resolve(jsonResponse(suiteData));
    const stateRead = url.match(/^\/api\/cc\/studies\/([^/]+)\/(launch-history|experience|readiness|readout)$/);
    if (stateRead && method === 'GET') {
      const study = studies.find((s) => s.study_id === decodeURIComponent(stateRead[1]));
      if (!study) return Promise.resolve(jsonResponse({ error: 'Study not found' }, 404));
      if (stateRead[2] === 'readout')
        return Promise.resolve(jsonResponse({ studyId: study.study_id, state: 'confirmed_empty' }));
      if (stateRead[2] === 'readiness')
        return Promise.resolve(
          jsonResponse({
            studyId: study.study_id,
            revision: study.revision_num,
            readiness: assessStudioReadiness(study, inventory),
          })
        );
      if (stateRead[2] === 'experience') {
        const history = operations.filter((op) => op.studyId === study.study_id && op.revision === study.revision_num);
        const discover = !history.length && study.status === 'card_locked' && !study.subject.byo_runtime;
        return Promise.resolve(
          jsonResponse({
            study,
            operations: history,
            pendingRuns: [],
            ...(discover && { draftDiscovery }),
            ...(discover && draftDiscovery === 'unavailable' && { savedDraftsUnavailable: true }),
          })
        );
      }
      return Promise.resolve(
        jsonResponse({
          studyId: study.study_id,
          revision: study.revision_num,
          studyLockDigest: study.study_lock_digest,
          valueCardDigest: study.value_card_digest,
          launches,
        })
      );
    }
    if (method === 'POST' && url === '/api/cc/studies/inventory/operations') {
      const study = studies.find((s) => s.study_id === 'inventory');
      if (!study || study.status !== 'card_locked' || study.revision_num !== body?.revision)
        return Promise.resolve(jsonResponse({ error: 'Study changed' }, 409));
      const operationId = 'd'.repeat(64);
      const at = '2026-12-13T02:00:00Z';
      const op: StudioOperation = {
        operationId,
        studyId: study.study_id,
        revision: study.revision_num,
        command: 'prepare',
        status: 'running',
        version: 1,
        leaseExpiresAt: '2026-12-13T02:10:00Z',
        startedAt: at,
        updatedAt: at,
        tasks: [],
        pendingRuns: [],
        latestEvent: { operationId, at, version: 1, phase: 'accepted' },
      };
      operations.push(op);
      return Promise.resolve(jsonResponse({ operation: op, replayed: false }));
    }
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
        assistant_session_id: typeof body?.assistant_session_id === 'string' ? body.assistant_session_id : null,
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
      if (body?.design) {
        const design = body.design as Pick<
          StudySpecRevision,
          'purpose_brief' | 'value_card' | 'metrics' | 'claims_matrix' | 'environment' | 'arms_plan'
        >;
        Object.assign(created, design, {
          current_step: 3,
          claims_matrix: { ...design.claims_matrix, suite_name: `envs/prod/suites/${newId}.yaml` },
        });
      }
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
        const checkedMetrics = body?.metrics ? validateMetricTemplates(body.metrics) : null;
        if (checkedMetrics && !checkedMetrics.ok)
          return Promise.resolve(jsonResponse({ error: 'Invalid metrics' }, 400));
        const next: StudySpecRevision = {
          ...structuredClone(cur),
          ...(checkedMetrics?.ok ? { metrics: checkedMetrics.value } : {}),
          ...(body?.claims_matrix ? { claims_matrix: validateClaimsMatrix(body.claims_matrix) } : {}),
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

    const lockCard = url.match(/^\/api\/cc\/studies\/([^/?#]+)\/lock-card$/);
    if (lockCard && method === 'POST') {
      const cur = studies.find((s) => s.study_id === lockCard[1]);
      const card = validateStudyCardInput(body?.value_card);
      if (!cur || !card.ok || cur.revision_num !== body?.expected_revision)
        return Promise.resolve(jsonResponse({ error: 'Invalid lock' }, 409));
      Object.assign(cur, {
        revision_num: cur.revision_num + 1,
        current_step: 4,
        status: 'card_locked',
        value_card: card.value,
        value_card_digest: CARD_DIGEST,
      });
      return Promise.resolve(jsonResponse({ study: structuredClone(cur) }));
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
        if (body?.expected_suite_digest !== sha256Utf8Hex('a'.repeat(64))) throw new Error('Wrong reviewed tasks.');
        claimsMatrix.sealed_suite_digest = body.expected_suite_digest;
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
      const found = detailOverrides.get(id) ?? studies.find((s) => s.study_id === id);
      if (!found) return Promise.resolve(jsonResponse({ error: 'Not found' }, 404));
      return Promise.resolve(
        jsonResponse({ study: structuredClone(found), calibrations: calibrationsByStudy[id] ?? [], canEdit: true })
      );
    }

    return Promise.resolve(jsonResponse({}));
  });

  vi.stubGlobal('fetch', fetchMock);
  return {
    calls,
    studies,
    replies,
    detailOverrides,
    suiteData,
    operations,
    inventory,
    launches,
    examples,
    sessionNotes,
    uploads,
  };
}

async function mountRealApp(dom: ReturnType<typeof installTestDom>, route = '/evals?view=studio') {
  clearSwrCache();
  routerHarness.initialRouteEntry = route;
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

  function hubTab(root: object, view: string) {
    return findNodes(root, (n) => n.getAttribute?.('data-hub-tab') === view)[0];
  }

  async function freshConversation(sessions: WorkspaceSessionOption[] = []) {
    const server = installGuideMockServer(await loadRealStudyServerValidators(), sessions, true);
    const app = await mountRealApp(dom, '/evals');
    const node = (id: string) => byTestId(app.container, id);
    const field = (id: string) => reactPropsOf(node(id)!)!;
    const writes = () => server.calls.filter((call) => call.method !== 'GET');
    const change = async (id: string, value: { files: File[] } | { checked: boolean }) => {
      expect(field(id).disabled).not.toBe(true);
      await act(async () => {
        field(id).onChange!({ target: value, currentTarget: value });
        await Promise.resolve();
      });
    };
    const submit = async () => {
      act(() => field('studio-composer').onSubmit!({ preventDefault: () => {} }));
      await flush();
    };
    const send = async () => {
      expect(field('studio-send').disabled).toBe(false);
      server.replies.push([
        {
          type: 'done',
          sessionId: 'intake-conversation',
          message: { role: 'assistant', text: 'Which result matters?' },
          usage: {
            priceStatus: 'unknown',
            estimatedUsd: null,
            inputTokens: 1,
            outputTokens: 1,
            cacheCreationTokens: 0,
            cacheReadTokens: 0,
          },
        },
      ]);
      await submit();
      expect(node('studio-current-question')?.textContent).toBe('Which result matters?');
    };
    return { app, node, field, server, change, submit, send, writes };
  }

  async function openStudyReport(root: object, studyId: string) {
    await clickNode(hubTab(root, 'studies'));
    await flush();
    expect(routerHarness.lastRouter!.state.location.search).toBe('?view=studies');
    const list = byTestId(root, 'business-studies');
    expect(list).toBeTruthy();
    const report = '?report=' + studyId;
    await clickNode(findNodes(list!, (n) => n.tagName === 'A' && n.getAttribute?.('href') === '/evals' + report)[0]);
    await flush();
    expect(new URLSearchParams(routerHarness.lastRouter!.state.location.search).get('report')).toBe(studyId);
    expect(byTestId(root, 'business-benchmark')).toBeTruthy();
  }

  async function followReportLink(root: object, label: string) {
    await clickNode(findNodes(root, (n) => n.tagName === 'A' && n.textContent === label)[0]);
    await flush();
    expect(hubTab(root, 'studio')?.getAttribute?.('aria-current')).toBe('page');
  }

  it('opens a new chat on Evals and resumes each selected revision through Studies in the same mount', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators(), [], true);
    const app = await mountRealApp(dom, '/evals');
    const node = (id: string) => byTestId(app.container, id);
    try {
      expect(hubTab(app.container, 'studio')?.getAttribute?.('aria-current')).toBe('page');
      expect(node('studio-interview')?.textContent).toContain('What work should your agent do well?');
      expect(reactPropsOf(node('studio-message')!)?.value).toBe('');
      expect(node('business-studies')).toBeUndefined();
      const beforeList = server.calls.length;
      await openStudyReport(app.container, 'sdk-v2-release');
      expect(server.calls.slice(beforeList)).toContainEqual({ method: 'GET', url: '/api/cc/studies', body: null });
      expect(app.container.textContent).toContain('Evaluate SDK v2 migration tasks.');
      expect(app.container.textContent).toContain('Revision 7');
      expect(node('business-benchmark')?.textContent).toContain('sql pass rate');
      await followReportLink(app.container, 'Continue in Studio');
      expect(routerHarness.lastRouter!.state.location.search).toBe('?view=studio&studioStudy=sdk-v2-release');
      expect(node('studio-revision-status')?.textContent).toContain('revision 7');
      expectHistory(node('studio-history'), 'Review this old draft?');
      expect(node('trust-check-controller')).toBeTruthy();

      await openStudyReport(app.container, 'draft-intake-v1');
      expect.soft(routerHarness.lastRouter!.state.location.search).toBe('?report=draft-intake-v1');
      expect(node('studio-history')).toBeTruthy();
      expect(app.container.textContent).toContain('Revision 2');
      await followReportLink(app.container, 'Continue in Studio');
      expect(routerHarness.lastRouter!.state.location.search).toBe('?view=studio&studioStudy=draft-intake-v1');
      expect(app.container.textContent).toContain('Saved revision 2');
      expect(node('studio-history')).toBeUndefined();
      expect(node('trust-check-controller')).toBeUndefined();
      expect(node('studio-message')).toBeTruthy();
      expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    } finally {
      app.unmount();
    }
  });

  it.each(['/evals?report=sdk-v2-release', '/evals?view=studio&studioStudy=sdk-v2-release'])(
    'opens the results step in chat from %s without requesting an interpretation or a run',
    async (route) => {
      const server = installGuideMockServer(await loadRealStudyServerValidators(), [], true);
      const app = await mountRealApp(dom, route);
      const node = (id: string) => byTestId(app.container, id);
      try {
        if (route.includes('studioStudy')) {
          expect(node('trust-check-controller')).toBeTruthy();
          await openStudyReport(app.container, 'sdk-v2-release');
        } else {
          expect(node('studio-message')).toBeUndefined();
        }
        expect(app.container.textContent).toContain('No results match this version yet.');
        await followReportLink(app.container, 'Discuss results');
        expect(routerHarness.lastRouter!.state.location.search).toBe('?view=studio&studioStudy=sdk-v2-release');
        expect(node('studio-revision-status')?.textContent).toContain('revision 7');
        expect(node('studio-activity')?.textContent).toContain('No results match this version yet.');
        expect(node('trust-check-controller')).toBeUndefined();
        expect(reactPropsOf(node('studio-message')!)?.placeholder).toBe('Ask about your results…');
        expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
      } finally {
        app.unmount();
      }
    }
  );

  it('resumes a measurement in the conversation, explains retries and never dispatches on refresh or mode change', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators(), [], true);
    server.launches.push({
      kind: 'measurement',
      status: 'running',
      runId: '123',
      measurement: {
        jobId: '42',
        phase: 'running',
        startedAtMs: Date.now() - 60_000,
        cases: 1,
        attempts: 5,
        concurrency: 2,
        setups: [
          { name: 'current', rounds: [{ state: 'reported' }] },
          { name: 'candidate', rounds: [{ state: 'retrying', excluded: 1, reason: 'sandbox' }] },
        ],
      },
    });
    const app = await mountRealApp(dom, '/evals?view=studio&studioStudy=sdk-v2-release');
    const node = (id: string) => byTestId(app.container, id);
    try {
      expect(node('measurement-progress')?.textContent).toContain('10 planned trials');
      expect(node('measurement-progress')?.textContent).toMatch(/sandbox/i);
      expect(node('studio-continue')?.textContent).toContain('Explain this run');
      expect(reactPropsOf(node('studio-message')!)?.placeholder).toBe('Ask about this measurement…');
      expect(node('step9-prepare-btn')).toBeUndefined();
      await clickNode(hubTab(app.container, 'studies'));
      expect(node('measurement-progress')).toBeUndefined();
      const reads = server.calls.filter((c) => c.url.endsWith('/launch-history')).length;
      await clickNode(hubTab(app.container, 'studio'));
      expect(server.calls.filter((c) => c.url.endsWith('/launch-history'))).toHaveLength(reads + 1);
      expect(node('measurement-progress')).toBeTruthy();
      await clickNode(node('studio-manual-mode'));
      await clickNode(node('studio-chat-mode'));
      expect(node('measurement-progress')?.textContent).toContain('1 of 5 rounds reported');
      expect(server.calls.filter((c) => c.url.endsWith('/readout'))).toEqual([]);
      server.launches[0] = { kind: 'measurement', status: 'succeeded', runId: '123' };
      await clickNode(node('measurement-refresh'));
      expect(node('measurement-progress')).toBeUndefined();
      expect(node('studio-activity')?.textContent).toContain('checking for scores');
      expect(app.container.textContent).not.toContain('Talk through my results');
      expect(server.calls.filter((c) => c.url.endsWith('/readout'))).toHaveLength(1);
      expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    } finally {
      app.unmount();
    }
  });

  it('restores a bookmarked study through browser Back and Forward without replaying work', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators(), [], true);
    const app = await mountRealApp(dom, '/evals?view=studio&studioStudy=draft-intake-v1');
    const router = routerHarness.lastRouter!;
    try {
      expect(app.container.textContent).toContain('Saved revision 2');
      await openStudyReport(app.container, 'sdk-v2-release');
      await followReportLink(app.container, 'Continue in Studio');
      expect(byTestId(app.container, 'studio-revision-status')?.textContent).toContain('revision 7');
      await act(async () => {
        await router.navigate(-3);
      });
      await flush();
      expect(router.state.location.search).toBe('?view=studio&studioStudy=draft-intake-v1');
      expect(app.container.textContent).toContain('Saved revision 2');
      expect(byTestId(app.container, 'studio-history')).toBeUndefined();
      await act(async () => {
        await router.navigate(3);
      });
      await flush();
      expect(router.state.location.search).toBe('?view=studio&studioStudy=sdk-v2-release');
      expect(byTestId(app.container, 'studio-revision-status')?.textContent).toContain('revision 7');
      expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    } finally {
      app.unmount();
    }
  });

  it.each(['/changes', '/changes/chg-review'])(
    'protects unsent Studio work before leaving for %s',
    async (destination) => {
      const server = installGuideMockServer(await loadRealStudyServerValidators(), [], true);
      const app = await mountRealApp(dom, '/evals');
      const router = routerHarness.lastRouter!;
      const confirm = vi.fn(() => false);
      Object.assign(dom.windowTarget, { confirm });
      try {
        await setVal(byTestId(app.container, 'studio-message'), 'Keep the reconciliation requirement.');
        await act(async () => {
          await router.navigate(destination);
        });
        await flush();
        expect(confirm).toHaveBeenCalledOnce();
        expect(router.state.location.pathname).toBe('/evals');
        expect(reactPropsOf(byTestId(app.container, 'studio-message')!)?.value).toBe(
          'Keep the reconciliation requirement.'
        );
        expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
        confirm.mockReturnValue(true);
        await act(async () => {
          await router.navigate(destination);
        });
        await flush();
        expect(confirm).toHaveBeenCalledTimes(2);
        expect(router.state.location.pathname).toBe(destination);
        if (destination.endsWith('chg-review'))
          expect(app.container.textContent).toContain('Review fixture unavailable');
        expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
      } finally {
        app.unmount();
      }
    }
  );

  it.each([
    ['/evals', null],
    ['/evals?view=studio&studioStudy=draft-intake-v1', 'draft-intake-v1'],
  ] as const)(
    'keeps an unsent message from %s in its original chat when opening another study',
    async (route, original) => {
      const server = installGuideMockServer(await loadRealStudyServerValidators(), [], true);
      const app = await mountRealApp(dom, route);
      const message = 'Check that the migration preserves every row.';
      try {
        await setVal(byTestId(app.container, 'studio-message'), message);
        await openStudyReport(app.container, 'sdk-v2-release');
        await followReportLink(app.container, 'Continue in Studio');
        expect(app.container.textContent).toContain('I kept your open work');
        expect(reactPropsOf(byTestId(app.container, 'studio-message')!)?.value).toBe(message);
        expect(server.calls.some((c) => c.url.endsWith('/sessions/sess-old-99'))).toBe(false);
        expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
        expect(new URLSearchParams(routerHarness.lastRouter!.state.location.search).get('studioStudy')).toBe(original);
      } finally {
        app.unmount();
      }
    }
  );

  it('does not substitute a cached revision when Studies shows a newer one', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators(), [], true);
    const app = await mountRealApp(dom, '/evals?view=studio&studioStudy=draft-intake-v1');
    try {
      server.studies[1].revision_num += 1;
      await openStudyReport(app.container, 'sdk-v2-release');
      expect(app.container.textContent).toContain('Revision 8');
      await followReportLink(app.container, 'Continue in Studio');
      expect(app.container.textContent).toContain('This study changed or is unavailable');
      expect(app.container.textContent).toContain('Saved revision 2');
      expect(server.calls.some((c) => c.url.endsWith('/sessions/sess-old-99'))).toBe(false);
      expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    } finally {
      app.unmount();
    }
  });

  it('adapts a public Harbor example into an editable unsent Studio message without importing or running it', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators(), [], true);
    const app = await mountRealApp(dom, '/evals?view=benchmarks&tab=harbor');
    const node = (id: string) => byTestId(app.container, id);
    const adapt = (title: string) =>
      clickNode(
        findNodes(app.container, (n) => n.getAttribute?.('aria-label') === 'Adapt in Studio using ' + title)[0]
      );
    try {
      expect(app.container.textContent).toContain('Public references only');
      expect(node('studio-message')).toBeUndefined();
      expect(server.calls.some((c) => /^\/api\/cc\/benchmarks\/(examples|sessions)\?/.test(c.url))).toBe(false);
      await adapt('Atlas Finance');
      await flush();
      expect(routerHarness.lastRouter!.state.location.search).toBe('?view=studio');
      expect(node('studio-interview')?.textContent).toContain('Review this example');
      const draft = reactPropsOf(node('studio-message')!)?.value;
      expect(draft).toContain('Can our agent reconcile our month-end balances?');
      expect(draft).toContain('Atlas Finance only as inspiration');
      expect(draft).toContain('Absolute balance error');
      expect(draft).toContain('Treat missing evidence as unknown');
      const edit = 'Use our approved ledger as the reference.';
      await setVal(node('studio-message'), edit);
      await act(async () => {
        await routerHarness.lastRouter!.navigate(-1);
      });
      await flush();
      await adapt('SkillsBench');
      await flush();
      expect(node('benchmarks-main-tabs')).toBeUndefined();
      expect(app.container.textContent).toContain('I kept your open work');
      expect(reactPropsOf(node('studio-message')!)?.value).toBe(edit);
      expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    } finally {
      app.unmount();
    }
  });

  it('keeps one conversation while opening details and manual setup, and protects an unsent message on study changes', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators(), [], true);
    const app = await mountRealApp(dom);
    const node = (id: string) => byTestId(app.container, id);
    const button = (label: string) =>
      findNodes(app.container, (n) => n.tagName === 'BUTTON' && n.textContent?.startsWith(label) === true)[0];
    const expectChat = () => {
      expect(node('studio-message')).toBeTruthy();
      expect(node('study-step-rail')).toBeUndefined();
      expect(node('create-study-btn')).toBeUndefined();
      expect(node('guide-resume-study-sdk-v2-release')).toBeUndefined();
      expect(node('study-step-2')).toBeUndefined();
      expect(node('studio-interview')?.textContent).not.toMatch(/\bsteps?\s*\d+|Open Step|Manual setup|Job picker/i);
    };
    try {
      expectChat();
      await setVal(node('studio-message'), 'Preserve this question.');
      await clickNode(node('studio-suites'));
      await flush();
      expect(app.container.textContent).toContain('No saved custom suites yet');
      await clickNode(button('Close'));
      await clickNode(button('Activity'));
      await flush();
      expect(app.container.textContent).toContain('No preparation or verification requests');
      await clickNode(node('studio-manual-mode'));
      expect(node('study-step-rail')).toBeTruthy();
      expect(node('study-step-2')).toBeTruthy();
      await clickNode(node('studio-chat-mode'));
      expectChat();
      expect(reactPropsOf(node('studio-message')!)?.value).toBe('Preserve this question.');
      const confirm = vi.fn(() => false);
      Object.assign(dom.windowTarget, { confirm });
      await clickNode(node('studio-saved'));
      await clickNode(button('sdk-v2-release'));
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(reactPropsOf(node('studio-message')!)?.value).toBe('Preserve this question.');
      expect(server.calls.some((c) => c.url.endsWith('/sessions/sess-old-99'))).toBe(false);
      confirm.mockReturnValue(true);
      await clickNode(button('sdk-v2-release'));
      await flush();
      expectChat();
      expect(reactPropsOf(node('studio-message')!)?.value).toBe('');
      expectHistory(node('studio-history'), 'Review this old draft?');
      expect(node('study-step-proposal-card')).toBeUndefined();
      expect(node('studio-current-question')).toBeUndefined();
      expect(node('studio-activity')).toBeTruthy();
      expect(server.calls.filter((c) => c.url.endsWith('/sessions/sess-old-99'))).toHaveLength(1);
      await clickNode(button('New study'));
      expectChat();
      expect(node('studio-history')).toBeUndefined();
      expect(node('studio-suites')?.textContent).toBe('Use a saved suite');
      expect(node('studio-interview')?.textContent).toContain('What work should your agent do well?');
      expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    } finally {
      app.unmount();
    }
  });

  it.each(['sdk', 'tool', 'skill', 'chat'] as const)(
    'prepares the %s comparison on resume and sends only the reviewed settings',
    async (variant) => {
      const kind = variant === 'chat' ? 'skill' : variant;
      const server = installGuideMockServer(await loadRealStudyServerValidators(), [], true);
      const s = server.studies[1];
      const target = { sdk: 'Mason SDK', tool: 'Unity Ontology', skill: 'sql-migration-v2' }[kind];
      const digest = 'sha256:' + '7'.repeat(64);
      const name = 'prod_cat.cap_images.local-mason-sdk-base';
      server.inventory.registry = {
        state: 'checked',
        matches: [{ name, digest, tag: '0.12.0-sandbox', accelerated: true }],
      };
      server.inventory.installedSkills = { state: 'checked', paths: ['skills/sql-migration/v2'] };
      server.inventory.ontology = { state: 'checked', permitsReads: true };
      server.inventory.published = {
        state: 'checked',
        agents: [{ harness: 'claude-code', model: 'prod_cat.cap_gateway.standard' }],
        skills: [],
        tools: ['system.ai.genie_one_mcp'],
      };
      s.subject = {
        example_ids: [],
        subject_kind: 'workflow',
        subject_ref: 'Compare quality with and without ' + target,
        redaction_checked: true,
      };
      s.purpose_brief!.execution = { kind, target, verification: 'offline', harness: 'claude-code' };
      s.status = 'card_locked';
      s.current_step = variant === 'chat' ? 5 : 7;
      if (variant === 'chat') s.value_card!.planned_attempts = 2;
      s.study_lock_digest = null;
      s.arms_plan = null;
      s.metrics = [
        {
          schema_version: 1,
          template_id: 'sql_pass_rate',
          name: 'sql_pass_rate',
          description: 'Matches expected rows.',
          kind: 'gating',
          source: 'tests',
          range: [0, 1],
          direction: 'higher_is_better',
          unit: null,
        },
      ];
      s.claims_matrix!.rows[0].gating_reward_rule = 'sql_pass_rate == 1';
      server.studies.splice(0, 1);
      const path = 'tasks/sdk/sql-merge-safe';
      server.suiteData.suites.push({
        suitePath: s.claims_matrix!.suite_name,
        isEditable: true,
        tasks: [path],
        unprovenTasks: [],
      });
      server.suiteData.customTasks.push({
        taskSlug: 'sql-merge-safe',
        studioMetricsDigest: plannedMetrics(s.claims_matrix!.rows[0], s.metrics),
        taskRelPath: path,
        taskChecksum: 'a'.repeat(64),
        oraclePassed: true,
        nopFailed: true,
        proofStatus: 'proven',
      });
      const app = await mountRealApp(dom);
      try {
        await flush(8);
        const seal = byTestId(app.container, 'guided-seal');
        expect(seal, app.container.textContent).toBeTruthy();
        expect(app.container.textContent).toContain(
          { sdk: 'mason-sdk 0.12.0', tool: 'Unity Ontology search', skill: 'skills/sql-migration/v2' }[kind]
        );
        expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
        if (variant === 'chat') {
          const payload = {
            job_key: 'cap_harbor_regression',
            shipped_components: 'none',
            current_model: 'anthropic/prod_cat.cap_gateway.standard',
            attempts: 2,
            arms: [{ name: 'chat-skill', skills: 'skills/sql-migration/v2' }],
          };
          server.replies.push([
            {
              type: 'study_step_proposal',
              proposal: {
                proposalKind: 'study_step_proposal',
                step: 7,
                field: 'arms_plan',
                studyId: s.study_id,
                expectedRevision: s.revision_num,
                persisted: false,
                before: null,
                guardrailsChecked: [],
                payload,
              },
            },
            {
              type: 'done',
              sessionId: 'sess-old-99',
              message: { text: 'Review the two-attempt setup.' },
              usage: { inputTokens: 5, outputTokens: 10, priceStatus: 'unknown' },
            },
          ]);
          await setVal(
            byTestId(app.container, 'studio-message'),
            'Use the installed skill in the two-attempt comparison.'
          );
          const form = findNodes(byTestId(app.container, 'studio-interview')!, (n) => n.tagName === 'FORM')[0];
          act(() => reactPropsOf(form)!.onSubmit!({ preventDefault: () => {} }));
          await flush(8);
          expect(server.calls.filter((c) => c.method === 'POST').map((c) => c.url)).toEqual(['/api/cc/assistant/chat']);
          expect(server.calls.find((c) => c.url === '/api/cc/assistant/chat')?.body?.pageContext).toMatchObject({
            studio: { step: 7 },
          });
          expect(app.container.textContent).toContain('Proposed in this conversation');
          expect(app.container.textContent).toContain('chat-skill');
          expect(app.container.textContent).toContain('2 attempts');
          await clickNode(byTestId(app.container, 'studio-manual-mode'));
          await clickNode(byTestId(app.container, 'studio-chat-mode'));
          expect(app.container.textContent).toContain('chat-skill');
        }
        await clickNode(byTestId(app.container, 'guided-seal'));
        await flush(8);
        const writes = server.calls.filter((c) => c.method !== 'GET' && c.url !== '/api/cc/assistant/chat');
        expect(writes.map((c) => c.url)).toEqual(['/api/cc/studies/sdk-v2-release/lock-study']);
        if (variant === 'chat') {
          expect(writes[0].body?.arms_plan).toMatchObject({
            attempts: 2,
            arms: [{ name: 'chat-skill', skills: 'skills/sql-migration/v2' }],
          });
          return;
        }
        const expected = {
          sdk: { name: 'with-sdk', sdk_package: 'mason-sdk==0.12.0', runtime_image: name + '@' + digest },
          tool: {
            name: 'with-ontology',
            mcp_servers: 'system.ai.genie_one_mcp',
            mcp_tools: 'ontology_get_asset_info,ontology_list_domains,ontology_search',
          },
          skill: { name: 'with-skill', skills: 'skills/sql-migration/v2' },
        }[kind];
        expect(writes[0].body?.arms_plan).toMatchObject({ shipped_components: 'none', arms: [expected] });
        expect(server.studies[0].arms_plan?.arms).toEqual([expected]);
      } finally {
        app.unmount();
      }
    }
  );

  it('preserves a collaborator’s unsent input when owner-only activity is refused before readiness', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators(), [], true);
    const s = server.studies[1];
    s.owner_user = 'another@example.invalid';
    s.status = 'card_locked';
    s.current_step = 5;
    s.study_lock_digest = null;
    s.arms_plan = null;
    s.assistant_session_id = null;
    s.subject = { subject_kind: 'workflow', example_ids: [], subject_ref: 'Migration', redaction_checked: true };
    s.metrics = [
      {
        schema_version: 1,
        template_id: 'sql_pass_rate',
        name: 'sql_pass_rate',
        description: 'Matches expected rows.',
        kind: 'gating',
        source: 'tests',
        direction: 'higher_is_better',
        range: [0, 1],
        unit: null,
      },
    ];
    const task = s.claims_matrix!.rows[0];
    delete task.proof_status;
    task.required_metrics = ['sql_pass_rate'];
    task.gating_reward_rule = 'sql_pass_rate == 1';
    server.studies.splice(0, 1);
    let activity: ((response: Response) => void) | undefined;
    let readiness!: (response: Response) => void;
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input === 'string' && input.endsWith('/experience'))
        return new Promise<Response>((finish) => {
          activity = finish;
        });
      if (typeof input === 'string' && input.endsWith('/readiness'))
        return new Promise<Response>((finish) => {
          readiness = finish;
        });
      return realFetch(input, init);
    });
    const app = await mountRealApp(dom);
    const node = (id: string) => byTestId(app.container, id);
    try {
      await setVal(node('studio-message'), 'Keep my unsent goal');
      expect(activity).toBeDefined();
      await act(async () => {
        activity!(jsonResponse({ code: 'STUDY_OWNER_REQUIRED' }, 403));
        await Promise.resolve();
      });
      await flush();
      expect(reactPropsOf(node('studio-message')!)!.value).toBe('Keep my unsent goal');
      await act(async () => {
        readiness(jsonResponse({ code: 'STUDY_READINESS_DENIED' }, 403));
        await Promise.resolve();
      });
      await flush();
      expect(reactPropsOf(node('studio-message')!)!.value).toBe('Keep my unsent goal');
      expect(app.container.textContent).toContain('cannot check readiness');
      expect(app.container.textContent).not.toContain('Sign in again');
      expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    } finally {
      app.unmount();
    }
  });
  it('retains an unfinished setup clarification in Manual setup and protects the message on New Study', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators(), [], true);
    const s = server.studies[1];
    s.status = 'card_locked';
    s.current_step = 7;
    s.study_lock_digest = null;
    s.arms_plan!.arms = [{ name: 'copy' }];
    s.metrics = [
      {
        schema_version: 1,
        template_id: 'sql_pass_rate',
        name: 'sql_pass_rate',
        description: 'Matches expected rows.',
        kind: 'gating',
        source: 'tests',
        range: [0, 1],
        direction: 'higher_is_better',
        unit: null,
      },
    ];
    s.claims_matrix!.rows[0].gating_reward_rule = 'sql_pass_rate == 1';
    server.studies.splice(0, 1);
    const path = 'tasks/sdk/sql-merge-safe';
    server.suiteData.suites.push({
      suitePath: s.claims_matrix!.suite_name,
      isEditable: true,
      tasks: [path],
      unprovenTasks: [],
    });
    server.suiteData.customTasks.push({
      taskSlug: 'sql-merge-safe',
      studioMetricsDigest: plannedMetrics(s.claims_matrix!.rows[0], s.metrics),
      taskRelPath: path,
      taskChecksum: 'a'.repeat(64),
      oraclePassed: true,
      nopFailed: true,
      proofStatus: 'proven',
    });
    const app = await mountRealApp(dom);
    const node = (id: string) => byTestId(app.container, id);
    const answer = () =>
      findNodes(app.container, (n) => n.getAttribute?.('aria-label') === 'Clarify the comparison')[0];
    try {
      await flush();
      expect(node('guided-seal')).toBeUndefined();
      expect(answer(), app.container.textContent).toBeTruthy();
      await setVal(answer(), 'Only add the data lookup tool.');
      await setVal(node('studio-message'), 'Preserve this text.');
      await clickNode(node('studio-manual-mode'));
      const confirm = vi.fn(() => false);
      Object.assign(dom.windowTarget, { confirm });
      await clickNode(node('new-study-btn'));
      expect(confirm).toHaveBeenCalledOnce();
      await clickNode(node('studio-chat-mode'));
      expect(reactPropsOf(answer())?.value).toBe('Only add the data lookup tool.');
      expect(reactPropsOf(node('studio-message')!)?.value).toBe('Preserve this text.');
      expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    } finally {
      app.unmount();
    }
  });

  it.each([true, false])(
    'rechecks a saved suite before prefilling an unsent message (still installed: %s)',
    async (unchanged) => {
      const server = installGuideMockServer(await loadRealStudyServerValidators(), [], true);
      server.studies.length = 0;
      const suiteName = 'return-review';
      const suitePath = 'envs/prod/suites/return-review.yaml';
      const path = 'tasks/custom/reconcile';
      const checksum = 'b'.repeat(64);
      const suiteUid = 'c'.repeat(64);
      const versionDigest = 'e'.repeat(64);
      const url = '/api/cc/benchmarks/suites/' + suiteName + '/versions';
      server.suiteData.suites.push({ suiteName, suitePath, isEditable: true, tasks: [path], unprovenTasks: [] });
      server.suiteData.customTasks.push({
        taskRelPath: path,
        taskName: 'custom/reconcile',
        suites: [suitePath],
        taskRepo: 'custom',
        taskSlug: 'reconcile',
        taskChecksum: checksum,
        proofStatus: 'proven',
        oraclePassed: true,
        nopFailed: true,
      });
      const fetchBase = globalThis.fetch;
      const reads: string[] = [];
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        if (typeof input !== 'string' || !input.startsWith(url)) return fetchBase(input, init);
        reads.push(input);
        expect(init?.method ?? 'GET').toBe('GET');
        return Promise.resolve(
          jsonResponse({
            suiteName,
            suitePath,
            suiteUid,
            scope: { user: 'approver@example.com', catalog: 'prod_cat', workspaceId: '12345', target: 'prod' },
            reviewDigest: '9'.repeat(64),
            readiness: 'ready',
            partialHistory: false,
            versions: [
              {
                versionDigest: !unchanged && reads.length > 1 ? 'f'.repeat(64) : versionDigest,
                inputsDigest: server.suiteData.installInputsDigest,
                current: true,
                taskVersions: [
                  {
                    path,
                    checksum,
                    metricsDigest: null,
                    graderDigest: '1'.repeat(64),
                    proofId: 'proof-test',
                    proof: 'matched',
                  },
                ],
                profileDigest: null,
                suiteDigest: '4'.repeat(64),
                metrics: [],
                metricsDigest: 'a'.repeat(64),
                graderDigest: '1'.repeat(64),
                results: null,
              },
            ],
          })
        );
      });
      const app = await mountRealApp(dom);
      const node = (id: string) => byTestId(app.container, id);
      const button = (label: string) =>
        findNodes(app.container, (n) => n.tagName === 'BUTTON' && n.textContent?.startsWith(label) === true)[0];
      try {
        await clickNode(node('studio-suites'));
        await flush();
        await clickNode(button('Return review'));
        await flush();
        await clickNode(button('Use in chat'));
        await flush();
        expect(reads).toEqual([url, url + '?uid=' + suiteUid + '&review=' + '9'.repeat(64)]);
        const input = reactPropsOf(node('studio-message')!)?.value;
        if (unchanged) {
          expect(input).toContain(suiteName);
          expect(input).not.toContain(versionDigest);
          expect(node('selected-suite')?.textContent).toContain(versionDigest);
          expect(node('selected-suite')?.textContent).toContain('Review run options');
          expect(node('studio-suites')?.getAttribute?.('aria-expanded')).toBe('false');
        } else {
          expect(input).toBe('');
          expect(app.container.textContent).toContain('installation changed');
        }
        expect(server.calls.filter((c) => c.method !== 'GET')).toEqual([]);
        expect(server.studies).toHaveLength(0);
        if (unchanged) {
          server.replies.push([
            {
              type: 'done',
              sessionId: 'existing-work',
              message: { role: 'assistant', text: 'Which setup?\n\n- Use Codex (Recommended)\n- Use Claude Code' },
              usage: {
                priceStatus: 'unknown',
                estimatedUsd: null,
                inputTokens: 1,
                outputTokens: 1,
                cacheCreationTokens: 0,
                cacheReadTokens: 0,
              },
            },
          ]);
          await act(async () => {
            reactPropsOf(node('studio-composer')!)!.onSubmit!({ preventDefault: () => {} });
            await Promise.resolve();
          });
          await flush();
          const posts = server.calls.filter((c) => c.method === 'POST');
          expect(posts).toHaveLength(1);
          expect(posts[0]).toMatchObject({
            url: '/api/cc/assistant/chat',
            body: { studySuite: { suiteName, suiteUid, versionDigest, reviewDigest: '9'.repeat(64) } },
          });
          expect(node('selected-suite')?.textContent).toContain(versionDigest);
          expect(node('studio-current-question')?.textContent).toContain('Which setup?');
        }
      } finally {
        app.unmount();
      }
    }
  );

  it.each([
    'stay',
    'late lock',
    'checking drafts',
    'late approval',
    'before handoff',
    'after handoff',
    'manual after handoff',
    'pagehide',
    'new study',
    'unmount',
  ])('limits preparation to the approving visit (%s)', async (scenario) => {
    const server = installGuideMockServer(await loadRealStudyServerValidators(), [], true);
    const draft = server.studies[1];
    draft.study_id = 'inventory';
    draft.status = 'draft';
    draft.current_step = 3;
    draft.value_card_digest = draft.study_lock_digest = null;
    draft.assistant_session_id = null;
    draft.metrics = [
      {
        schema_version: 1,
        template_id: 'sql_pass_rate',
        name: 'sql_pass_rate',
        description: 'Matches expected rows.',
        kind: 'gating',
        source: 'tests',
        range: [0, 1],
        direction: 'higher_is_better',
        unit: null,
      },
    ];
    const row = draft.claims_matrix!.rows[0];
    draft.claims_matrix!.rows = ['case-a', 'case-b'].map((task_slug) => ({
      ...row,
      task_slug,
      gating_reward_rule: 'sql_pass_rate == 1',
      proof_status: undefined,
    }));
    const api = '/api/cc/studies/inventory';
    const writes = () => server.calls.filter((c) => c.method !== 'GET').map((c) => c.url);
    const fetchMock = globalThis.fetch;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signal: AbortSignal | null | undefined;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      // Deliberately let a response through even if the caller aborted.
      if (input === api + '/lock-card' && scenario === 'late lock') {
        const response = await fetchMock(input, init);
        await pending;
        return response;
      }
      if (
        typeof input === 'string' &&
        input.startsWith('/api/cc/benchmarks/suites?studySuite=') &&
        init?.cache !== 'no-store' &&
        scenario === 'before handoff'
      )
        await pending;
      // Both observers and preflight reads can have an AbortSignal. Only
      // the action's explicit preflight uses a no-store request.
      if (input === api + '/experience' && init?.cache !== 'no-store' && scenario.endsWith('after handoff'))
        await pending;
      if (input === api + '/experience' && init?.cache === 'no-store' && scenario === 'checking drafts') {
        signal = init.signal;
        await pending;
      }
      const response = await fetchMock(input, init);
      if (input === api + '/operations' && server.operations.length === 1) {
        signal = init?.signal;
        const op = server.operations[0];
        server.operations[0] = {
          ...op,
          status: 'paused',
          version: 2,
          leaseExpiresAt: null,
          latestEvent: { ...op.latestEvent, version: 2, phase: 'paused' },
          tasks: [{ taskSlug: 'case-a', stagingId: 'stg-' + 'a'.repeat(24), taskChecksum: 'b'.repeat(64) }],
          remainingTaskSlugs: ['case-b'],
        };
        if (['late approval', 'new study', 'unmount', 'pagehide'].includes(scenario)) await pending;
      }
      return response;
    });
    const app = await mountRealApp(dom, '/evals?view=studio&studioStudy=inventory');
    const node = (id: string) => byTestId(app.container, id);
    const button = (label: string) =>
      findNodes(app.container, (n) => n.tagName === 'BUTTON' && n.textContent?.startsWith(label) === true)[0];
    const switchTo = async (id: string) => {
      await clickNode(node('studio-saved'));
      await clickNode(button(id));
      await flush();
    };
    try {
      expect(writes()).toEqual([]);
      await clickNode(button('Approve design and prepare tests'));
      await flush();
      const expected = [api + '/lock-card'];
      if (scenario !== 'late lock' && scenario !== 'checking drafts') expected.push(api + '/operations');
      if (scenario === 'stay') expected.push(api + '/operations');
      expect(writes()).toEqual(expected);
      if (scenario === 'stay') {
        expect(server.calls.filter((c) => c.url.includes('?studioInventory='))).toEqual([
          { method: 'GET', url: '/api/cc/benchmarks/suites?studioInventory=sdk-v2', body: null },
        ]);
        expect(server.calls.filter((c) => c.url === api + '/operations').map((c) => c.body)).toEqual([
          { revision: draft.revision_num, checkpoint: 1, command: { kind: 'prepare' } },
          {
            revision: draft.revision_num,
            checkpoint: 1,
            command: { kind: 'prepare', taskSlugs: ['case-b'] },
            resumeFrom: server.operations[0].operationId,
          },
        ]);
        return;
      }
      if (scenario === 'late lock' || scenario === 'after handoff') {
        await clickNode(hubTab(app.container, 'studies'));
        await clickNode(hubTab(app.container, 'studio'));
      } else if (scenario === 'before handoff') {
        await switchTo('draft-intake-v1');
        await switchTo('inventory');
      } else if (scenario === 'new study') {
        await clickNode(button('New study'));
        await switchTo('inventory');
      } else if (scenario === 'pagehide') {
        act(() => {
          window.dispatchEvent(new Event('pagehide'));
        });
      } else if (scenario === 'unmount') app.unmount();
      else {
        await clickNode(node('studio-manual-mode'));
        await clickNode(node('studio-chat-mode'));
      }
      release();
      await flush();
      expect(writes()).toEqual(expected);
      if (scenario !== 'late lock') expect(signal?.aborted).toBe(true);
      if (scenario === 'checking drafts' || scenario === 'late lock')
        expect(node('guided-draft-all')?.textContent).toBe('Prepare tests');
      else if (scenario !== 'unmount') expect(node('guided-draft-all')?.textContent).toBe('Resume preparation');
    } finally {
      release();
      if (scenario !== 'unmount') app.unmount();
    }
  });

  const designScenarios = [
    'save',
    'lock',
    'missing',
    'unproven',
    'refused',
    'partial',
    'conversation',
    'draft-only',
    'partial lookup',
    'unavailable lookup',
    'leave during creation',
  ];
  it.each(designScenarios)(
    'combines the design into one review and stops at the next real decision (%s)',
    async (mode) => {
      const discovery =
        mode === 'partial lookup' ? 'partial' : mode === 'unavailable lookup' ? 'unavailable' : 'complete';
      const conversational =
        ['conversation', 'draft-only', 'leave during creation'].includes(mode) || discovery !== 'complete';
      const server = installGuideMockServer(await loadRealStudyServerValidators(), [], conversational, discovery);
      server.studies.length = 0;
      const studyId = 'inventory';
      const sample = makeInitialStudies()[1];
      const task = {
        ...sample.claims_matrix!.rows[0],
        gating_reward_rule: 'sql_pass_rate == 1',
        proof_status: undefined,
      };
      const design = {
        purpose_brief: sample.purpose_brief,
        value_card: {
          ...sample.value_card,
          claims: sample.value_card!.claims.map((c) => ({ ...c, pre_registered_claim: 'baseline' })),
        },
        metrics: [
          {
            schema_version: 1,
            template_id: 'sql_pass_rate',
            name: 'sql_pass_rate',
            description: 'Matches expected rows.',
            kind: 'gating',
            source: 'tests',
            range: [0, 1],
            direction: 'higher_is_better',
            unit: null,
          },
        ] satisfies StudyMetricTemplateSpec[],
        claims_matrix: {
          rows: mode === 'partial' ? [task, { ...task, task_slug: 'other-task' }] : [task],
          suite_name: null,
        },
        environment: { mode: 'default_ubuntu', allowed_cli_executables: [] },
        arms_plan: { job_key: 'cap_harbor_regression', baseline_only: true, attempts: 5, n_concurrent: 2, arms: [] },
      };
      const path = 'tasks/custom/' + task.task_slug;
      if (mode !== 'missing' && !conversational) {
        server.suiteData.suites.push({
          suitePath: 'envs/prod/suites/inventory.yaml',
          isEditable: true,
          tasks: [path],
          unprovenTasks: mode === 'unproven' ? [path] : [],
        });
        server.suiteData.customTasks.push({
          taskSlug: task.task_slug,
          studioMetricsDigest: plannedMetrics(task, design.metrics),
          taskRelPath: path,
          taskChecksum: 'a'.repeat(64),
          oraclePassed: true,
          nopFailed: true,
          proofStatus: 'proven',
        });
      }
      let app = await mountRealApp(dom);
      const node = (id: string) => byTestId(app.container, id);
      const writes = () => server.calls.filter((c) => c.method === 'POST').map((c) => c.url);
      try {
        expect(node('studio-message')).toBeTruthy();
        expect(writes()).toEqual([]);
        server.replies.push([
          {
            type: 'study_intake_proposal',
            proposal: {
              studyId,
              subject: { subject_kind: 'workflow', subject_ref: 'Measure data quality.', example_ids: [] },
              design,
              persisted: false,
            },
          },
          {
            type: 'done',
            sessionId: 'sess-review',
            message: { role: 'assistant', text: 'I drafted a pilot.' },
            usage: { inputTokens: 10, outputTokens: 5, priceStatus: 'unknown' },
          },
        ]);
        await setVal(node('studio-message'), 'Test a migration.');
        const form = findNodes(node('studio-interview')!, (n) => n.tagName === 'FORM')[0];
        act(() => reactPropsOf(form)!.onSubmit!({ preventDefault: () => {} }));
        await flush(8);
        expect(node('study-design-preview')?.textContent).toContain('Required checks');
        expect(writes()).toEqual(['/api/cc/assistant/chat']);
        expect(reactPropsOf(node('studio-create-proposal')!)?.disabled).toBe(true);
        act(() => reactPropsOf(node('studio-intake-check')!)!.onChange!({ target: { checked: true } }));
        if (mode === 'refused') {
          const realFetch = globalThis.fetch;
          vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
            typeof input === 'string' && input.endsWith('/lock-card')
              ? Promise.resolve(jsonResponse({ error: 'Revision changed' }, 409))
              : realFetch(input, init)
          );
        }
        if (mode === 'leave during creation') {
          const realFetch = globalThis.fetch;
          let finish!: () => void;
          const pending = new Promise<void>((resolve) => {
            finish = resolve;
          });
          vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
            const response = await realFetch(input, init);
            if (input === '/api/cc/studies' && init?.method === 'POST') await pending;
            return response;
          });
          await clickNode(node('studio-create-proposal'));
          await clickNode(hubTab(app.container, 'studies'));
          await clickNode(hubTab(app.container, 'studio'));
          finish();
          await flush();
          expect(writes()).toEqual(['/api/cc/assistant/chat', '/api/cc/studies']);
          expect(server.studies[0].status).toBe('draft');
          return;
        }
        await clickNode(node(mode === 'save' || mode === 'draft-only' ? 'studio-save-only' : 'studio-create-proposal'));
        await flush(14);
        expect(server.studies).toHaveLength(1);
        expect(server.studies[0].metrics).toHaveLength(1);
        if (conversational) {
          expect(node('studio-message')).toBeTruthy();
          expect(node('study-step-rail')).toBeUndefined();
          expect(node('studio-interview')?.textContent).not.toMatch(/\bsteps?\s*\d+|open step|manual setup/i);
        }
        if (mode === 'save' || mode === 'refused' || mode === 'draft-only') {
          expect(server.studies[0].status).toBe('draft');
          expect(writes()).toEqual(['/api/cc/assistant/chat', '/api/cc/studies']);
          if (mode === 'refused') expect(app.container.textContent).toContain('Draft saved');
          return;
        }
        if (discovery !== 'complete') {
          expect(writes()).toEqual([
            '/api/cc/assistant/chat',
            '/api/cc/studies',
            '/api/cc/studies/inventory/lock-card',
          ]);
          expect(node('studio-recover-drafts')).toBeTruthy();
          return;
        }
        if (mode === 'conversation') {
          const expected = [
            '/api/cc/assistant/chat',
            '/api/cc/studies',
            '/api/cc/studies/inventory/lock-card',
            '/api/cc/studies/inventory/operations',
          ];
          expect(writes()).toEqual(expected);
          expect(server.calls.find((c) => c.url.endsWith('/operations'))?.body).toEqual({
            revision: 2,
            checkpoint: 1,
            command: { kind: 'prepare' },
          });
          expect(server.operations).toHaveLength(1);
          expect(node('studio-activity')).toBeTruthy();
          expect(node('studio-continue')).toBeUndefined();
          app.unmount();
          app = await mountRealApp(dom, '/evals?view=studio&studioStudy=inventory');
          expect(node('guided-draft-summary')?.textContent).toContain('0 of 1');
          expect(node('guided-draft-all')).toBeUndefined();
          expect(node('study-step-rail')).toBeUndefined();
          expect(node('studio-message')).toBeTruthy();
          expect(writes()).toEqual(expected);
          return;
        }
        const autoDraft = mode === 'missing' || mode === 'partial';
        expect(writes()).toEqual([
          '/api/cc/assistant/chat',
          '/api/cc/studies',
          '/api/cc/studies/inventory/lock-card',
          ...(autoDraft ? ['/api/cc/assistant/chat'] : []),
        ]);
        if (autoDraft)
          expect(server.calls.filter((c) => c.method === 'POST').at(-1)?.body?.studyTaskSlug).toBe(
            mode === 'partial' ? 'other-task' : task.task_slug
          );
        expect(server.studies[0].status).toBe('card_locked');
        expect(node('studio-guided-setup')).toBeTruthy();
        expect(Boolean(node('guided-draft-task'))).toBe(mode === 'missing' || mode === 'partial');
        if (mode === 'partial') expect(node('guided-plan-task')?.textContent).toBe('other-task');
        if (mode !== 'lock') {
          expect(node('guided-seal')).toBeUndefined();
          expect(node('studio-guided-setup')?.textContent).toContain(
            mode === 'missing' ? 'working tests' : mode === 'partial' ? 'remaining tasks' : 'need proof'
          );
          if (mode === 'partial') expect(node('studio-tasks')).toBeTruthy();
          if (mode === 'missing') {
            await clickNode(node('guided-attach'));
            await flush(8);
            await clickNode(
              findNodes(
                node('studio-guided-setup')!,
                (n) => n.tagName === 'BUTTON' && n.textContent?.includes('ex-101') === true
              )[0]
            );
            expect(writes()).toHaveLength(4);
            await clickNode(node('guided-save-examples'));
            await flush(8);
            expect(server.studies[0].subject.example_ids).toEqual(['ex-101']);
            expect(server.studies[0].claims_matrix?.rows[0].origin).toBe('from_session');
            expect(writes().at(-1)).toBe('/api/cc/studies/inventory/revisions');
          }
          return;
        }
        expect(node('guided-seal')).toBeTruthy();
        await clickNode(node('guided-seal'));
        await flush(8);
        expect(writes().at(-1)).toBe('/api/cc/studies/inventory/lock-study');
        expect(writes()).toHaveLength(4);
        expect(node('trust-check-controller')).toBeTruthy();
        expect(server.studies[0].status).toBe('study_locked');
      } finally {
        app.unmount();
      }
    }
  );

  async function mountTaskPlan(draftSelected = true, fundCases?: string[]) {
    const server = installGuideMockServer(await loadRealStudyServerValidators());
    const study = server.studies[1];
    study.status = 'card_locked';
    study.current_step = 5;
    study.study_lock_digest = null;
    study.subject.example_ids = [];
    study.metrics = [
      {
        schema_version: 1,
        template_id: 'sql_pass_rate',
        name: 'sql_pass_rate',
        description: 'Matches expected rows.',
        kind: 'gating',
        source: 'tests',
        range: [0, 1],
        direction: 'higher_is_better',
        unit: null,
      },
    ];
    const row = { ...study.claims_matrix!.rows[0], gating_reward_rule: 'sql_pass_rate == 1', proof_status: null };
    study.metrics.push(
      {
        ...study.metrics[0],
        name: 'coverage',
        template_id: 'coverage',
        kind: 'side',
      },
      {
        ...study.metrics[0],
        name: 'row_count',
        template_id: 'row_count',
        kind: 'side',
        range: [0, 100],
      }
    );
    study.claims_matrix!.rows = [
      row,
      { ...row, task_slug: 'other-task', report_only_metrics: ['coverage'] },
      {
        ...row,
        task_slug: 'unsupported-range',
        report_only_metrics: ['row_count'],
      },
    ];
    if (fundCases) {
      study.arms_plan = null;
      study.subject.subject_ref = 'Compare Claude Code with and without Genie on fund performance reports.';
      study.claims_matrix!.rows = fundCases.map((task_slug) => ({
        ...row,
        task_slug,
        prompt_goal: 'Explain performance for ' + task_slug,
      }));
    }
    const files = [
      { path: 'instruction.md', content: 'Count café sales · 東京 🧪\n' },
      { path: 'tests/metrics.json', content: '{"name":"sql_pass_rate"}' },
    ];
    const proposal = {
      studyId: study.study_id,
      expectedRevision: study.revision_num,
      taskSlug: 'other-task',
      files,
    };
    const event = { type: 'study_task_proposal', proposal };
    const done = {
      type: 'done',
      sessionId: 'draft-only',
      message: { text: 'Ready for review.' },
      usage: { inputTokens: 5, outputTokens: 10, priceStatus: 'unknown' },
    };
    const app = await mountRealApp(dom, '/evals?view=studio&studioStudy=' + study.study_id);
    const node = (id: string) => byTestId(app.container, id);
    const writes = () => server.calls.filter((c) => c.method === 'POST');
    if (!fundCases) await setVal(node('guided-plan-task'), proposal.taskSlug);
    expect(writes()).toEqual([]);
    if (draftSelected) {
      server.replies.push([event, done]);
      await clickNode(node('guided-draft-task'));
      await flush();
    }
    return { app, server, study, node, writes, event, done };
  }

  it('prepares the five fund scenarios and real tool difference together before any staging or launch', async () => {
    const cases = ['weights-only', 'picks-only', 'flat-but-offsetting', 'held-out-mixed-gain', 'totals-only'];
    const { app, server, node, study, writes, event, done } = await mountTaskPlan(false, cases);
    try {
      const queue = cases.map((taskSlug) => [{ ...event, proposal: { ...event.proposal, taskSlug } }, done]);
      const setup = {
        type: 'study_step_proposal',
        proposal: {
          proposalKind: 'study_step_proposal',
          step: 7,
          field: 'arms_plan',
          studyId: study.study_id,
          expectedRevision: study.revision_num,
          persisted: false,
          before: null,
          guardrailsChecked: [],
          payload: {
            job_key: 'cap_harbor_regression',
            attempts: 5,
            n_concurrent: 2,
            shipped_components: 'none',
            arms: [{ name: 'with-genie', mcp_servers: 'system.ai.genie_one_mcp' }],
          },
        },
      };
      server.replies.push(...queue, [setup, done]);
      const serve = globalThis.fetch;
      let active = 0;
      let peak = 0;
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input !== '/api/cc/assistant/chat') return serve(input, init);
        peak = Math.max(peak, ++active);
        try {
          await Promise.resolve();
          if (active > 1) return jsonResponse({ error: 'Concurrent turn' }, 429);
          return await serve(input, init);
        } finally {
          active--;
        }
      });
      await clickNode(node('guided-draft-all'));
      await flush(40);
      expect(peak).toBe(1);
      expect(writes().at(-1)?.body?.pageContext).toMatchObject({ studio: { step: 7 } });
      expect(node('guided-draft-summary')?.textContent).toContain('5 of 5');
      expect(node('proposed-setup')?.textContent).toContain('system.ai.genie_one_mcp');
      expect(node('suite-prepare')?.textContent).toContain('all 5 tasks');
      expect(writes()).toHaveLength(6);
      expect(writes().every((r) => r.url === '/api/cc/assistant/chat')).toBe(true);
      expect(
        writes()
          .map((r) => r.body?.studyTaskSlug)
          .filter(Boolean)
      ).toEqual(cases);
      expect(node('stage-study-task')).toBeFalsy();
    } finally {
      app.unmount();
    }
  });

  it('drafts every eligible scenario on request, preserving completed work and retrying only missing drafts', async () => {
    const { app, server, study, node, writes, event, done } = await mountTaskPlan(false);
    try {
      const first = study.claims_matrix!.rows[0].task_slug;
      const second = event.proposal.taskSlug;
      const firstEvent = {
        ...event,
        proposal: { ...event.proposal, taskSlug: first },
      };
      expect(node('guided-draft-all')?.textContent).toContain('(2)');
      server.replies.push([firstEvent, done], [{ type: 'error', status: 422, error: 'Check failed' }]);
      await clickNode(node('guided-draft-all'));
      await flush(12);
      expect(writes().map((r) => (r.body as { studyTaskSlug: string }).studyTaskSlug)).toEqual([first, second]);
      expect(node('guided-draft-summary')?.textContent).toContain('1 of 2');
      expect(node('guided-draft-summary')?.textContent).toContain('Check failed');
      expect(node('guided-draft-all')?.textContent).toContain('(1)');
      server.replies.push([event, done]);
      await clickNode(node('guided-draft-all'));
      await flush(8);
      expect(node('guided-draft-summary')?.textContent).toContain('2 of 2');
      expect(node('guided-draft-summary')?.textContent).not.toContain('Check failed');
      expect(node('guided-draft-all')).toBeFalsy();
      expect(writes().map((r) => (r.body as { studyTaskSlug: string }).studyTaskSlug)).toEqual([first, second, second]);
      expect(writes().every((r) => r.url === '/api/cc/assistant/chat')).toBe(true);
    } finally {
      app.unmount();
    }
  });

  it('pauses all drafting on a rate limit without queuing any paid launch or stage', async () => {
    const { app, server, node, writes } = await mountTaskPlan(false);
    try {
      server.replies.push([{ type: 'error', status: 429, error: 'Try later' }]);
      await clickNode(node('guided-draft-all'));
      await flush(8);
      expect(writes()).toHaveLength(1);
      expect(node('guided-draft-summary')?.textContent).toContain('Try later');
      expect(node('guided-draft-all')?.textContent).toContain('(2)');
    } finally {
      app.unmount();
    }
  });

  it('drafts one selected task, reviews UTF-8 files and stages only on click through the existing proof panel', async () => {
    const { app, node, study, writes, event } = await mountTaskPlan();
    try {
      const { taskSlug, files } = event.proposal;
      expect(node('guided-plan-task')?.textContent).not.toContain('unsupported-range');
      const checks = findNodes(node('studio-guided-setup')!, (n) => n.tagName === 'P').map((n) => n.textContent);
      expect(checks.includes('Required checks · sql_pass_rate')).toBe(true);
      expect(checks.includes('Report-only checks · coverage')).toBe(true);
      expect(writes()).toHaveLength(1);
      expect(writes()[0]).toEqual({
        method: 'POST',
        url: '/api/cc/assistant/chat',
        body: {
          message: `Draft synthetic Harbor test files for the planned task ${taskSlug} using the locked criteria.`,
          studyTaskSlug: taskSlug,
          pageContext: {
            pathname: '/evals',
            studio: { studyId: study.study_id, revision: study.revision_num, step: 5 },
          },
        },
      });
      for (const file of files) {
        expect(node('study-task-review')?.textContent).toContain(file.path);
        expect(node('study-task-review')?.textContent).toContain(file.content);
      }
      const stage = vi.fn<(init: RequestInit) => void>();
      const realFetch = globalThis.fetch;
      const staged = {
        stagingId: 'stage-1',
        suggestedRepo: 'study',
        suggestedSlug: taskSlug,
        files: [],
        taskName: 'study/' + taskSlug,
      };
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        if (input !== '/api/cc/benchmarks/stage-task') return realFetch(input, init);
        stage(init!);
        return Promise.resolve(
          stage.mock.calls.length === 1 ? jsonResponse({ error: 'Staging unavailable' }, 503) : jsonResponse({ staged })
        );
      });
      await clickNode(node('stage-study-task'));
      expect(node('study-task-review')?.textContent).toContain('Staging unavailable');
      expect(node('study-task-review')?.textContent).toContain(files[0].content);
      expect(node('prove-staged-task-btn')).toBeUndefined();
      await clickNode(node('stage-study-task'));
      expect(stage).toHaveBeenCalledTimes(2);
      for (const [init] of stage.mock.calls) {
        expect(init.method).toBe('POST');
        expect(new Headers(init.headers).get('X-CAP-Request')).toBe('1');
        if (typeof init.body !== 'string') throw new Error('Expected a JSON request body.');
        expect(JSON.parse(init.body)).toEqual({
          files: files.map(({ path, content }) => ({ path, contentBase64: Buffer.from(content).toString('base64') })),
        });
      }
      expect(node('prove-staged-task-btn')).toBeTruthy();
      expect(writes()).toHaveLength(1);
    } finally {
      app.unmount();
    }
  });

  it('keeps the last complete draft on mismatch, interrupted turns and cancellation, and refuses stale staging', async () => {
    const { app, node, server, study, writes, event, done } = await mountTaskPlan();
    try {
      const review = () => node('study-task-review')?.textContent;
      const previous = review();
      expect(previous).toContain('東京');
      await setVal(node('guided-plan-task'), study.claims_matrix!.rows[0].task_slug);
      expect(review()).toBeUndefined();
      await setVal(node('guided-plan-task'), event.proposal.taskSlug);
      expect(review()).toBe(previous);
      expect(writes()).toHaveLength(1);
      const replacement = { ...event.proposal, files: [{ path: 'instruction.md', content: 'replacement' }] };
      for (const mismatch of [{ studyId: 'other' }, { expectedRevision: 99 }, { taskSlug: 'wrong' }]) {
        server.replies.push([{ ...event, proposal: { ...replacement, ...mismatch } }, done]);
        await clickNode(node('guided-draft-task'));
        expect(review()).toBe(previous);
        expect(node('studio-guided-setup')?.textContent).toContain('did not match');
      }
      server.replies.push([{ ...event, proposal: replacement }]);
      await clickNode(node('guided-draft-task'));
      expect(node('studio-guided-setup')?.textContent).toContain('ended early');
      expect(review()).toBe(previous);
      const realFetch = globalThis.fetch;
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        if (input !== '/api/cc/assistant/chat') return realFetch(input, init);
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        );
      });
      await clickNode(node('guided-draft-task'));
      expect(reactPropsOf(node('stage-study-task')!)?.disabled).toBe(true);
      await clickNode(node('guided-stop-draft'));
      expect(node('guided-draft-task')).toBeTruthy();
      expect(review()).toBe(previous);
      server.detailOverrides.set(study.study_id, { ...study, revision_num: study.revision_num + 1 });
      await clickNode(node('stage-study-task'));
      expect(review()).toContain('saved study changed');
      expect(review()).toContain('東京');
      expect(writes().every((call) => call.url === '/api/cc/assistant/chat')).toBe(true);
    } finally {
      app.unmount();
    }
  });

  it('clears drafts and errors on auth failure and ignores delayed responses after abort', async () => {
    const { app, node, server, event, done } = await mountTaskPlan();
    try {
      const reset = () =>
        act(() => {
          dom.windowTarget.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
        });
      server.replies.push([{ type: 'error', error: 'Previous user error' }]);
      await clickNode(node('guided-draft-task'));
      expect(node('studio-guided-setup')?.textContent).toContain('Previous user error');
      expect(node('study-task-review')?.textContent).toContain('東京');
      reset();
      await flush();
      expect(node('studio-guided-setup')?.textContent).not.toContain('Previous user error');
      expect(node('study-task-review')).toBeUndefined();
      server.replies.push([event, done]);
      await clickNode(node('guided-draft-task'));
      expect(node('study-task-review')?.textContent).toContain('東京');
      const realFetch = globalThis.fetch;
      let signal: AbortSignal | null | undefined;
      let finish!: (value: Response) => void;
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        if (input !== '/api/cc/assistant/chat') return realFetch(input, init);
        signal = init?.signal;
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      });
      await clickNode(node('guided-draft-task'));
      reset();
      expect(signal?.aborted).toBe(true);
      expect(node('study-task-review')).toBeUndefined();
      finish(new Response([event, done].map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('')));
      await flush();
      expect(node('study-task-review')).toBeUndefined();
      expect(node('guided-draft-task')).toBeTruthy();
    } finally {
      app.unmount();
    }
  });

  it.each(['chat', 'stage', 'user'])('drops task files when access changes through %s', async (mode) => {
    const { app, node, server } = await mountTaskPlan();
    try {
      expect(node('study-task-review')?.textContent).toContain('東京');
      const realFetch = globalThis.fetch;
      const context = vi.fn(() => jsonResponse({ catalog: 'prod_cat', target: 'prod', user: 'another@example.com' }));
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        if (mode === 'user' && input === '/api/cc/context') return Promise.resolve(context());
        if (
          (mode === 'chat' && input === '/api/cc/assistant/chat') ||
          (mode === 'stage' && input === '/api/cc/benchmarks/stage-task')
        )
          return Promise.resolve(jsonResponse({ error: 'Private access error' }, mode === 'chat' ? 401 : 403));
        return realFetch(input, init);
      });
      if (mode === 'user') {
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20000);
        Object.defineProperty(dom.document, 'visibilityState', { value: 'visible' });
        act(() => {
          dom.document.dispatchEvent(new Event('visibilitychange'));
        });
        await flush();
        expect(context).toHaveBeenCalledOnce();
        expect(app.container.textContent).not.toContain('東京');
        // KitProvider releases the previous viewer's AppKit subscriptions before remounting Studio.
        await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      } else {
        await clickNode(node(mode === 'stage' ? 'stage-study-task' : 'guided-draft-task'));
      }
      await flush();
      expect(node('guided-draft-task')).toBeTruthy();
      await setVal(node('guided-plan-task'), 'other-task');
      expect(node('study-task-review')).toBeUndefined();
      expect(app.container.textContent).not.toContain('Private access error');
      expect(app.container.textContent).not.toContain('東京');
      expect(server.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    } finally {
      app.unmount();
    }
  });

  it('rejects a stale draft before rendering the editor', () => {
    const study = makeInitialStudies()[1];
    study.status = 'card_locked';
    const row = study.claims_matrix!.rows[0];
    row.proof_status = null;
    const draftTask = {
      studyId: study.study_id,
      expectedRevision: study.revision_num - 1,
      taskSlug: row.task_slug,
      files: [{ path: 'instruction.md', content: 'Old revision' }],
    };
    const mounted = mountReact(
      <StudioTasks study={study} draftTask={draftTask} onSelectStep={vi.fn()} guided />,
      dom.container
    );
    try {
      expect(byTestId(dom.container, 'studio-upload-task')).toBeTruthy();
      expect(byTestId(dom.container, 'study-task-review')).toBeUndefined();
      expect(dom.container.textContent).not.toContain('Old revision');
    } finally {
      mounted.unmount();
    }
  });

  it('starts with chat, creates only after review, then edits and saves a grounded brief in the same conversation', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators());
    server.studies.length = 0;
    const app = await mountRealApp(dom);
    const node = (id: string) => byTestId(app.container, id);
    const chatCalls = () => server.calls.filter((c) => c.url === '/api/cc/assistant/chat');
    const writes = () => server.calls.filter((c) => c.method === 'POST' && c.url.startsWith('/api/cc/studies'));
    const sessionId = 'sess-123';
    const done = (text: string) => ({
      type: 'done',
      sessionId,
      message: { role: 'assistant', text },
      usage: {
        inputTokens: 10,
        outputTokens: 4,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        estimatedUsd: null,
        priceStatus: 'unknown',
      },
    });
    const subject = {
      subject_kind: 'workflow',
      subject_ref: 'New model plus validation skill',
      example_ids: ['ex-101'],
    };
    const brief = makeInitialStudies()[1].purpose_brief;
    try {
      expect(node('studio-chat-mode')?.getAttribute?.('aria-pressed')).toBe('true');
      expect(chatCalls()).toHaveLength(0);
      await setVal(node('studio-message'), 'Compare two changes together.');
      expect(dom.windowTarget.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
      await clickNode(node('studio-manual-mode'));
      expect(node('studio-manual-mode')?.getAttribute?.('aria-pressed')).toBe('true');
      await clickNode(node('studio-chat-mode'));
      expect(reactPropsOf(node('studio-message')!)?.value).toBe('Compare two changes together.');
      const submit = async () => {
        const form = findNodes(node('studio-interview')!, (n) => n.tagName === 'FORM')[0];
        act(() => {
          reactPropsOf(form)!.onSubmit!({ preventDefault: () => {} });
        });
        await flush(6);
      };
      const reply = [
        '### Suggested checks',
        '',
        '| Metric | Meaning |',
        '| --- | --- |',
        '| **Success** | Task passes |',
        '',
        '**What is one real task you would try, and what would a good result look like?**',
      ].join('\n');
      server.replies.push([done(reply)]);
      await submit();
      expect(node('studio-current-question')?.textContent).toBe('What is one real task you would try?');
      expect(node('studio-message')?.getAttribute?.('aria-describedby')).toBe('studio-current-question');
      const details = node('studio-details')!;
      expect(details.tagName).toBe('DETAILS');
      expect(details.getAttribute?.('open')).toBeNull();
      expect(findNodes(details, (n) => n.tagName === 'TABLE')).toHaveLength(1);
      expect(findNodes(details, (n) => n.tagName === 'STRONG')[0].textContent).toBe('Success');
      expect(details.textContent).toContain('what would a good result look like?');
      expect(details.textContent).not.toContain('**');
      expect(chatCalls()[0].body).toMatchObject({ pageContext: { pathname: '/evals', studio: 'new' } });
      await clickNode(node('chat-add-example'));
      await flush(8);
      await clickNode(
        findNodes(
          node('studio-interview')!,
          (n) => n.tagName === 'BUTTON' && n.textContent?.includes('ex-101') === true
        )[0]
      );
      expect(reactPropsOf(node('studio-message')!)?.value).toContain('ex-101');
      expect(chatCalls()).toHaveLength(1);
      server.replies.push([
        { type: 'study_intake_proposal', proposal: { studyId: 'workflow-1', subject, persisted: false } },
        done('Review the proposed workflow.'),
      ]);
      await submit();
      expect(writes()).toHaveLength(0);
      expect(reactPropsOf(node('studio-create-proposal')!)?.disabled).toBe(true);
      act(() => {
        reactPropsOf(node('studio-intake-check')!)!.onChange!({ target: { checked: true } });
      });
      server.replies.push([
        {
          type: 'study_step_proposal',
          proposal: {
            proposalKind: 'study_step_proposal',
            studyId: 'workflow-1',
            expectedRevision: 1,
            persisted: false,
            step: 2,
            field: 'purpose_brief',
            before: null,
            payload: brief,
            guardrailsChecked: [],
          },
        },
        done('Review your purpose brief.'),
      ]);
      await clickNode(node('studio-create-proposal'));
      await flush(6);
      expect(writes()).toHaveLength(1);
      expect(writes()[0].body).toEqual({
        study_id: 'workflow-1',
        subject: { ...subject, redaction_checked: true },
        assistant_session_id: sessionId,
      });
      expect(chatCalls()).toHaveLength(3);
      expect(node('study-step-proposal-card')?.textContent).toContain('Not saved');
      expect(node('studio-accept-proposal')?.textContent).toContain('Save and draft criteria');
      expectHistory(node('studio-history'), 'Review the proposed workflow.');
      expect(node('studio-intake-proposal')).toBeUndefined();
      expect(chatCalls()[2].body).toMatchObject({
        sessionId,
        pageContext: { studio: { studyId: 'workflow-1', revision: 1, step: 2 } },
      });
      await clickNode(node('study-proposal-review-btn'));
      expect(node('studio-inline-editor')).toBeTruthy();
      expect(node('studio-proposal-staged')).toBeUndefined();
      await clickNode(node('studio-review-edits'));
      expect(writes()).toHaveLength(1);
      // A lagging detail read must not put the old proposal or question back.
      server.detailOverrides.set('workflow-1', structuredClone(server.studies[0]));
      await clickNode(node('studio-save-proposal'));
      await flush(8);
      expect(writes()[1].body).toMatchObject({ expected_revision: 1, purpose_brief: brief });
      expect(node('studio-chat-mode')?.getAttribute?.('aria-pressed')).toBe('true');
      expect(chatCalls()).toHaveLength(3);
      expect(routerHarness.lastRouter?.state.location.search).toBe('?view=studio&studioStudy=workflow-1');
      expect(node('studio-revision-status')?.textContent).toContain('Saved revision 2.');
      const question = node('studio-current-question')?.textContent;
      expect(question).toBe('What would make a result look right but still be wrong?');
      expectHistory(node('studio-history'), 'Review your purpose brief.');
      expect(node('studio-history')?.getAttribute?.('open')).toBeNull();
      expect(node('study-step-proposal-card')).toBeUndefined();
      await clickNode(node('studio-manual-mode'));
      expect(node('studio-next-question')?.textContent).toContain(question);
      expect(node('value-card-editor')).toBeTruthy();
      expect(dom.windowTarget.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
      expect(chatCalls()).toHaveLength(3);
    } finally {
      app.unmount();
    }
  });

  it('offers a write-in or a single-click reply and drafts each next step once after an explicit decision', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators());
    const fixture = makeInitialStudies()[1];
    const studyId = 'test-work';
    const initial = {
      ...makeInitialStudies()[0],
      study_id: studyId,
      assistant_session_id: 'sess-123',
      current_step: 2,
      revision_num: 1,
      subject: { ...fixture.subject, redaction_checked: true },
    };
    server.studies.splice(0, server.studies.length, initial);
    const app = await mountRealApp(dom, '/evals?view=studio&studioStudy=' + studyId);
    const node = (id: string) => byTestId(app.container, id);
    const chats = () => server.calls.filter((c) => c.url === '/api/cc/assistant/chat');
    const writes = () => server.calls.filter((c) => c.method === 'POST' && c.url.startsWith('/api/cc/studies'));
    const done = (text: string) => ({
      type: 'done',
      sessionId: 'sess-123',
      message: { role: 'assistant', text },
      usage: {
        inputTokens: 15,
        outputTokens: 8,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        estimatedUsd: null,
        priceStatus: 'unknown',
      },
    });
    const propose = (step: number, field: string, payload: unknown) =>
      server.replies.push([
        {
          type: 'study_step_proposal',
          proposal: {
            proposalKind: 'study_step_proposal',
            studyId,
            expectedRevision: step - 1,
            step,
            field,
            persisted: false,
            before: null,
            payload,
            guardrailsChecked: [],
          },
        },
        done('Ready to review.'),
      ]);
    try {
      expect(chats()).toHaveLength(0);
      server.replies.push([
        done(
          'Should a report with missing rows pass?\n\n- Fail if any rows are missing. (Recommended)\n- Only require matching totals.'
        ),
      ]);
      await clickNode(node('studio-continue'));
      await flush(6);
      expect(node('studio-choice-0')?.textContent).toContain('Recommended');
      expect(node('studio-choice-1')?.textContent).toBe('Only require matching totals.');
      expect(reactPropsOf(node('studio-message')!)?.placeholder).toContain('own answer');
      await setVal(node('studio-message'), 'Use my rule');
      expect(reactPropsOf(node('studio-choice-0')!)?.disabled).toBe(true);
      await setVal(node('studio-message'), '');
      propose(2, 'purpose_brief', fixture.purpose_brief);
      await clickNode(node('studio-choice-0'));
      await flush(8);
      expect(chats()[1].body?.message).toBe('Fail if any rows are missing.');
      expect(writes()).toHaveLength(0);
      propose(3, 'value_card', fixture.value_card);
      await clickNode(node('studio-accept-proposal'));
      await flush(10);
      expect(writes()).toHaveLength(1);
      expect(writes()[0].body?.expected_revision).toBe(1);
      expect(chats()[2].body).toMatchObject({ pageContext: { studio: { step: 3, revision: 2 } } });
      expect(node('studio-accept-proposal')?.textContent).toContain('Lock criteria');
      const metrics = [
        {
          schema_version: 1,
          template_id: 'valid_rows',
          name: 'valid_rows',
          description: 'All rows match.',
          kind: 'gating',
          direction: 'higher_is_better',
          range: [0, 1],
          unit: null,
          source: 'tests',
        },
      ];
      propose(4, 'metrics', metrics);
      await clickNode(node('studio-accept-proposal'));
      await flush(10);
      expect(writes()[1].url).toBe('/api/cc/studies/test-work/lock-card');
      expect(writes()[1].body?.expected_revision).toBe(2);
      expect(chats()[3].body).toMatchObject({ pageContext: { studio: { step: 4, revision: 3 } } });
      expect(node('studio-interview')?.textContent).toContain('Required to pass');
      expect(writes()).toHaveLength(2);
      server.replies.push([done('Which suite should I use?')]);
      await clickNode(node('studio-accept-proposal'));
      await flush(10);
      expect(writes()[2].body).toMatchObject({ expected_revision: 3, metrics });
      expect(chats()[4].body).toMatchObject({ pageContext: { studio: { step: 5, revision: 4 } } });
      expect(chats()).toHaveLength(5);
      expect(writes()).toHaveLength(3);
      expect(node('studio-chat-mode')?.getAttribute?.('aria-pressed')).toBe('true');
    } finally {
      app.unmount();
    }
  });

  it('reopens empty checks at revision 3 without guessing and does not draft tasks when saving fails', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators());
    const study = server.studies[1];
    Object.assign(study, {
      revision_num: 3,
      status: 'card_locked',
      current_step: 4,
      metrics: null,
      claims_matrix: null,
      environment: null,
      arms_plan: null,
      study_lock_digest: null,
    });
    const app = await mountRealApp(dom, '/evals?view=studio&studioStudy=' + study.study_id);
    const node = (id: string) => byTestId(app.container, id);
    const chats = () => server.calls.filter((c) => c.url === '/api/cc/assistant/chat');
    try {
      expect(chats()).toHaveLength(0);
      expect(node('studio-choice-0')?.textContent).toContain('Draft checks for me');
      expect(node('studio-interview')?.textContent).toContain(study.value_card!.claims[0].falsifier_rule);
      const metric = {
        schema_version: 1,
        template_id: 'correct_result',
        name: 'correct_result',
        description: 'Matches expected totals.',
        kind: 'gating',
        direction: 'higher_is_better',
        range: [0, 1],
        unit: null,
        source: 'tests',
      };
      server.replies.push([
        {
          type: 'study_step_proposal',
          proposal: {
            proposalKind: 'study_step_proposal',
            studyId: study.study_id,
            expectedRevision: 3,
            step: 4,
            field: 'metrics',
            before: null,
            payload: [metric],
            guardrailsChecked: [],
            persisted: false,
          },
        },
        {
          type: 'done',
          sessionId: 'sess-456',
          message: { role: 'assistant', text: 'Check the totals.' },
          usage: { inputTokens: 1, outputTokens: 2, estimatedUsd: null, priceStatus: 'unknown' },
        },
      ]);
      await clickNode(node('studio-choice-0'));
      await flush(8);
      expect(node('studio-accept-proposal')).toBeTruthy();
      vi.mocked(fetch).mockResolvedValueOnce(jsonResponse({ error: 'Unable to save these checks.' }, 503));
      await clickNode(node('studio-accept-proposal'));
      await flush(8);
      expect(chats()).toHaveLength(1);
      expect(study.revision_num).toBe(3);
      expect(study.metrics).toBeNull();
      expect(node('studio-accept-proposal')).toBeTruthy();
      expect(app.container.textContent).toContain('Unable to save these checks.');
    } finally {
      app.unmount();
    }
  });

  it('restores the selected study on refresh and loads the linked transcript once per mount without replaying it', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators());
    let app = await mountRealApp(dom);
    try {
      await clickNode(byTestId(app.container, 'guide-resume-study-sdk-v2-release'));
      await flush(6);
      const search = routerHarness.lastRouter!.state.location.search;
      expect(search).toBe('?view=studio&studioStudy=sdk-v2-release');
      const reads = () => server.calls.filter((c) => c.url.endsWith('/sessions/sess-old-99'));
      expect(reads()).toHaveLength(1);
      app.unmount();
      app = await mountRealApp(dom, '/evals' + search);
      const node = (id: string) => byTestId(app.container, id);
      expect(node('study-guide-active-badge')?.textContent).toContain('sdk-v2-release');
      expect(node('studio-chat-mode')?.getAttribute?.('aria-pressed')).toBe('true');
      expect(reads()).toHaveLength(2);
      expect(node('studio-resume-chat')).toBeUndefined();
      expectHistory(node('studio-history'), 'Review this old draft?');
      expect(node('studio-revision-status')?.textContent).toContain('Conversation resumed');
      expect(node('studio-current-question')?.textContent).toBe(
        'Are you ready to check that the tests catch mistakes?'
      );
      expect(node('study-step-proposal-card')).toBeUndefined();
      expect(node('studio-proposal-staged')).toBeUndefined();
      expect(server.calls.filter((c) => c.method === 'POST' && c.url.startsWith('/api/cc/'))).toHaveLength(0);
    } finally {
      app.unmount();
    }
  });

  it('opens a fresh interview on Get started even with saved drafts and lets the user return', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators());
    const app = await mountRealApp(dom);
    try {
      await act(async () => {
        await routerHarness.lastRouter!.navigate('/evals?view=studio', { state: 'start-studio' });
      });
      await flush(6);
      const node = (id: string) => byTestId(app.container, id);
      expect(node('studio-chat-mode')?.getAttribute?.('aria-pressed')).toBe('true');
      expect(node('studio-interview')?.textContent).toContain('New study');
      await clickNode(
        findNodes(
          app.container,
          (n) => n.tagName === 'BUTTON' && !!n.textContent?.includes('Return to saved studies')
        )[0]
      );
      expect(node('study-guide-active-badge')?.textContent).toContain('draft-intake-v1');
      expect(server.calls.some((c) => c.method === 'POST' && c.url.startsWith('/api/cc/'))).toBe(false);
    } finally {
      app.unmount();
    }
  });

  it('combines a reviewed document with selected existing examples in one explicit first turn', async () => {
    const { app, node, field, server, change, submit, send, writes } = await freshConversation();
    const goal = 'Keep weekly totals exact.  \nUse the reference file.';
    const criteria = 'Check each region separately.\nExample ID: document-only';
    const reads = () => server.calls.filter((c) => c.url.startsWith('/api/cc/benchmarks/'));
    server.examples.push(
      { exampleId: 'ex-202', label: 'bad' },
      { exampleId: 'invalid\nExample ID: injected', label: 'good' }
    );
    try {
      expect(reads()).toEqual([]);
      await setVal(node('studio-message'), goal);
      await change('study-document-input', { files: [new File([criteria], 'criteria.md')] });
      expect(field('study-document-preview').value).toBe(criteria);
      expect(field('chat-add-example').disabled).toBe(true);
      expect(field('studio-send').disabled).toBe(true);
      await change('study-document-review', { checked: true });
      await clickNode(node('chat-add-example'));
      expect(field('studio-send').disabled).toBe(true);
      await submit();
      expect(writes()).toEqual([]);
      expect(node('studio-session-picker')?.textContent).not.toContain('injected');
      await change('existing-example-ex-202', { checked: true });
      await change('existing-example-ex-101', { checked: true });
      expect(field('studio-message').value).toBe(goal);
      expect(reads().map((call) => call.url)).toEqual(['/api/cc/benchmarks/examples?n=0']);
      await clickNode(node('existing-add-selected'));
      const message = goal + '\nExample ID: ex-202\nExample ID: ex-101';
      expect(field('studio-message').value).toBe(message);
      expect(node('studio-session-picker')).toBeUndefined();
      await clickNode(node('chat-add-example'));
      await clickNode(
        findNodes(
          node('studio-session-picker')!,
          (n) => n.tagName === 'BUTTON' && n.textContent?.includes('ex-202') === true
        )[0]
      );
      expect(field('studio-message').value).toBe(message);
      expect(writes()).toEqual([]);
      await send();
      expect(writes()).toEqual([
        {
          method: 'POST',
          url: '/api/cc/assistant/chat',
          body: {
            message,
            studyDocument: { name: 'criteria.md', text: criteria },
            pageContext: { pathname: '/evals', studio: 'new' },
          },
        },
      ]);
      const remove = (id: string) =>
        findNodes(app.container, (n) => n.getAttribute?.('aria-label') === 'Remove example ' + id)[0];
      expect(remove('document-only')).toBeUndefined();
      await clickNode(remove('ex-202'));
      await setVal(node('studio-message'), 'Start with weekly accuracy.');
      await send();
      expect(writes()[1].body).toEqual({
        sessionId: 'intake-conversation',
        message: 'Start with weekly accuracy.',
        studyExampleIds: ['ex-101'],
        studyDocument: { name: 'criteria.md', text: criteria },
        pageContext: { pathname: '/evals', studio: 'new' },
      });
      expect(routerHarness.lastRouter!.state.location.search).toBe('');
    } finally {
      app.unmount();
    }
  });

  it('keeps the draft editable when the selection is too large or a summary cannot be verified', async () => {
    const { app, node, field, submit, send, writes } = await freshConversation();
    const originalFetch = globalThis.fetch;
    const message = 'Check totals.\nExample ID: selected';
    const rejected = vi.fn(() =>
      Promise.resolve(
        jsonResponse(
          {
            error: 'I couldn’t verify every selected example. Private server detail.',
          },
          400
        )
      )
    );
    try {
      const tooMany = Array.from({ length: 101 }, (_, i) => 'Example ID: selected-' + i).join('\n');
      await setVal(node('studio-message'), tooMany);
      await submit();
      expect(writes()).toEqual([]);
      expect(field('studio-message').value).toBe(tooMany);
      expect(node('studio-interview')?.textContent).toContain('up to 100 session examples');
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
        input === '/api/cc/assistant/chat' ? rejected() : originalFetch(input, init)
      );
      await setVal(node('studio-message'), message);
      await submit();
      expect(rejected).toHaveBeenCalledOnce();
      expect(field('studio-message').value).toBe(message);
      expect(node('studio-interview')?.textContent).toContain('Remove any unavailable examples');
      expect(app.container.textContent).not.toContain('Private server detail');
      vi.stubGlobal('fetch', originalFetch);
      await setVal(node('studio-message'), 'Check totals.');
      await send();
      expect(writes()[0].body).toEqual({
        message: 'Check totals.',
        pageContext: { pathname: '/evals', studio: 'new' },
      });
    } finally {
      app.unmount();
    }
  });

  it.each(['agent_turns', 'session_review'] as const)(
    'registers a single %s selection in the new conversation and sends only its reviewed example ID',
    async (sourceKind) => {
      const sessionId = 'Private/Source.5';
      const { app, node, field, server, send, writes } = await freshConversation([
        {
          sourceKind,
          sessionId,
          sourceRevision: 'd'.repeat(64),
          codingAgent: 'codex',
          model: 'trace-model',
          turns: 9,
          lastTime: null,
        },
      ]);
      if (sourceKind === 'session_review')
        server.sessionNotes.push(
          'Access denied reading prod_cat.cap_traces.agent_turns. Check transcript_readers membership.'
        );
      const goal = 'Test the report against our existing checks.';
      try {
        await setVal(node('studio-message'), goal);
        await clickNode(node('chat-add-example'));
        await clickNode(node('workspace-tab'));
        if (sourceKind === 'session_review') {
          expect(node('session-access')?.textContent).toContain('can’t read workspace traces');
          expect(node('session-access')?.textContent).toContain('still select sessions from the review queue');
          expect(field('workspace-manual-kind').value).toBe('session_review');
        } else expect(node('session-access')).toBeUndefined();
        expect(field('workspace-single-0').disabled).toBe(false);
        await clickNode(node('workspace-single-0'));
        await setVal(node('intake-example-id'), 'weekly-check');
        expect(writes()).toEqual([]);
        expect(field('studio-message').value).toBe(goal);
        const register = field('workspace-intake');
        expect(register.disabled).toBe(false);
        act(() => {
          register.onClick!({});
          register.onClick!({});
        });
        await flush();
        expect(writes()).toMatchObject([
          {
            method: 'POST',
            url: '/api/cc/benchmarks/ingest',
            body: { sourceKind, sourceSessionId: sessionId, sourceRevision: 'd'.repeat(64), exampleId: 'weekly-check' },
          },
        ]);
        expect(writes()[0].body?.intakeRequestId).toEqual(expect.any(String));
        expect(server.calls.filter((call) => call.url.includes('/benchmarks/runs/'))).toHaveLength(1);
        expect(server.calls.filter((call) => call.url.includes('/benchmarks/sessions?'))).toHaveLength(1);
        const message = goal + '\nExample ID: weekly-check';
        expect(field('studio-message').value).toBe(message);
        await send();
        expect(writes()).toHaveLength(2);
        expect(writes()[1]).toEqual({
          method: 'POST',
          url: '/api/cc/assistant/chat',
          body: { message, pageContext: { pathname: '/evals', studio: 'new' } },
        });
      } finally {
        app.unmount();
      }
    }
  );

  it.each(['pasted', 'uploaded'])(
    'reviews a %s session and keeps the export out of chat, links and draft metadata',
    async (source) => {
      const { app, node, field, server, change, submit, send, writes } = await freshConversation();
      const raw = '{"type":"response_item","payload":{"role":"user","content":"Private transcript é"}}\n';
      const goal = 'Preserve the regional totals.';
      try {
        await setVal(node('studio-message'), goal);
        await clickNode(node('chat-add-example'));
        await clickNode(node('upload-tab'));
        await setVal(node('session-export-format'), 'codex');
        if (source === 'pasted') {
          await setVal(node('session-export-paste'), '  \n');
          expect(field('session-export-review').disabled).toBe(true);
          await setVal(node('session-export-paste'), raw);
        } else {
          await change('session-export-file', { files: [new File([raw], 'private-name.jsonl')] });
        }
        await submit();
        await clickNode(node('session-export-review'));
        expect(field('intake-example-id').value).not.toContain('private-name');
        await setVal(node('intake-example-id'), 'ex-101');
        await change('session-export-consent', { checked: true });
        expect(field('session-export-upload').disabled).toBe(true);
        await change('session-export-consent', { checked: false });
        await setVal(node('intake-example-id'), 'change-report');
        expect(field('session-export-upload').disabled).toBe(true);
        await clickNode(node('session-export-upload'));
        expect(writes()).toEqual([]);
        await change('session-export-consent', { checked: true });
        expect(field('session-export-upload').disabled).toBe(false);
        expect(field('studio-message').value).toBe(goal);
        expect(writes()).toEqual([]);
        const register = field('session-export-upload').onClick!;
        act(() => {
          register({});
          register({});
        });
        await flush();
        expect(writes()).toEqual([
          {
            method: 'POST',
            url: '/api/cc/benchmarks/upload?example_id=change-report&source_kind=codex&label=good',
            body: null,
          },
        ]);
        expect(server.uploads).toHaveLength(1);
        expect(server.uploads[0].headers).toMatchObject({
          'X-CC-Action': 'upload',
          'Content-Type': 'application/octet-stream',
        });
        expect(new TextDecoder().decode(server.uploads[0].body as ArrayBuffer)).toBe(raw);
        expect(node('studio-session-picker')).toBeUndefined();
        const message = goal + '\nExample ID: change-report';
        expect(field('studio-message').value).toBe(message);
        await send();
        expect(writes()).toHaveLength(2);
        expect(writes()[1].body).toEqual({ message, pageContext: { pathname: '/evals', studio: 'new' } });
        expect(server.calls.some((c) => c.url.startsWith('/api/cc/benchmarks/sessions?'))).toBe(false);
        expect(app.container.textContent).not.toContain('Private transcript');
        expect(routerHarness.lastRouter!.state.location.search).toBe('');
      } finally {
        app.unmount();
      }
    }
  );

  it('keeps the goal and requires fresh consent to retry a failed upload without showing raw job output', async () => {
    const { app, node, field, server, change, writes } = await freshConversation();
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (input === '/api/cc/benchmarks/runs/501') {
        return Promise.resolve(
          jsonResponse({
            run: 501,
            job: 'intake',
            state: 'TERMINATED',
            result: 'FAILED',
            error: 'Unredacted job detail',
          })
        );
      }
      return originalFetch(input, init);
    });
    try {
      await setVal(node('studio-message'), 'Check my report.');
      await clickNode(node('chat-add-example'));
      await clickNode(node('upload-tab'));
      await setVal(node('session-export-paste'), '{"type":"message"}');
      await clickNode(node('session-export-review'));
      await setVal(node('intake-example-id'), 'my-report');
      await change('session-export-consent', { checked: true });
      await clickNode(node('session-export-upload'));
      expect(server.uploads).toHaveLength(1);
      expect(field('studio-message').value).toBe('Check my report.');
      expect(field('session-export-upload').disabled).toBe(true);
      expect(app.container.textContent).toContain('Check the export format');
      expect(app.container.textContent).not.toContain('Unredacted job detail');
      await setVal(node('studio-message'), 'Check my latest report.');
      await change('session-export-consent', { checked: true });
      await clickNode(node('session-export-upload'));
      expect(field('studio-message').value).toBe('Check my latest report.\nExample ID: my-report');
      expect(server.uploads).toHaveLength(2);
      expect(writes()).toHaveLength(2);
    } finally {
      app.unmount();
    }
  });

  it('discards the previous draft when the saved example list belongs to a different account', async () => {
    const { app, node, field, writes } = await freshConversation();
    const originalFetch = globalThis.fetch;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      typeof input === 'string' && input.startsWith('/api/cc/benchmarks/examples?')
        ? Promise.resolve(
            jsonResponse({ user: 'another@example.com', examples: [{ exampleId: 'different-user' }], runs: [] })
          )
        : originalFetch(input, init)
    );
    try {
      await setVal(node('studio-message'), 'Old account draft');
      await clickNode(node('chat-add-example'));
      await flush();
      expect(node('studio-session-picker')).toBeUndefined();
      expect(field('studio-message').value).toBe('');
      expect(app.container.textContent).not.toContain('different-user');
      expect(writes()).toEqual([]);
    } finally {
      app.unmount();
    }
  });

  it.each(['close', 'tab', 'pagehide', 'auth'] as const)(
    'cancels both picker reads on %s and ignores late private rows',
    async (end) => {
      const { app, node, field, writes } = await freshConversation();
      const originalFetch = globalThis.fetch;
      const pending: { signal: AbortSignal; resolve: (value: Response) => void }[] = [];
      vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        if (typeof input === 'string' && /^\/api\/cc\/benchmarks\/(examples|sessions)\?/.test(input))
          return new Promise<Response>((resolve) => pending.push({ signal: init!.signal!, resolve }));
        return originalFetch(input, init);
      });
      try {
        await setVal(node('studio-message'), 'Unsent goal');
        await clickNode(node('chat-add-example'));
        await clickNode(node('workspace-tab'));
        await setVal(node('studio-message'), 'Edited goal');
        expect(pending).toHaveLength(2);
        expect(pending.every(({ signal }) => !signal.aborted)).toBe(true);
        if (end === 'close') await clickNode(node('chat-add-example'));
        else if (end === 'tab') await clickNode(hubTab(app.container, 'studies'));
        else
          act(() => {
            dom.windowTarget.dispatchEvent(new Event(end === 'auth' ? AUTH_FAILURE_EVENT : 'pagehide'));
          });
        await flush();
        expect(pending.every(({ signal }) => signal.aborted)).toBe(true);
        expect(node('studio-session-picker')).toBeUndefined();
        if (end === 'tab') await clickNode(hubTab(app.container, 'studio'));
        vi.stubGlobal('fetch', originalFetch);
        if (end !== 'auth') {
          await clickNode(node('chat-add-example'));
          await clickNode(node('workspace-tab'));
        }
        pending[0].resolve(jsonResponse({ examples: [{ exampleId: 'private-old', label: 'bad' }], runs: [] }));
        pending[1].resolve(
          jsonResponse({
            sessions: [{ sourceKind: 'agent_turns', sessionId: 'private-row', sourceRevision: 'c'.repeat(64) }],
            notes: [],
          })
        );
        await flush();
        expect(app.container.textContent).not.toMatch(/private-old|private-row/);
        expect(field('studio-message').value).toBe(end === 'auth' ? '' : 'Edited goal');
        expect(writes()).toEqual([]);
      } finally {
        app.unmount();
      }
    }
  );

  it('does not post a file that finishes loading after its picker is closed', async () => {
    const { app, node, field, change, writes } = await freshConversation();
    const file = new File(['private session'], 'export.jsonl');
    let resolve!: (value: ArrayBuffer) => void;
    const read = vi.spyOn(file, 'arrayBuffer').mockReturnValue(
      new Promise<ArrayBuffer>((done) => {
        resolve = done;
      })
    );
    try {
      await setVal(node('studio-message'), 'Keep this goal.');
      await clickNode(node('chat-add-example'));
      await clickNode(node('upload-tab'));
      await change('session-export-file', { files: [file] });
      await clickNode(node('session-export-review'));
      await change('session-export-consent', { checked: true });
      await clickNode(node('session-export-upload'));
      expect(read).toHaveBeenCalledOnce();
      await clickNode(node('chat-add-example'));
      resolve(new TextEncoder().encode('private session').buffer);
      await flush();
      expect(writes()).toEqual([]);
      expect(field('studio-message').value).toBe('Keep this goal.');
      await clickNode(node('chat-add-example'));
      await clickNode(node('upload-tab'));
      expect(field('session-export-review').disabled).toBe(true);
      expect(node('session-export-consent')).toBeUndefined();
    } finally {
      app.unmount();
    }
  });

  it.each(['close', 'account'] as const)('stops a pending workspace queue on %s before a late success', async (end) => {
    const metadata = { codingAgent: null, model: null, turns: 3, lastTime: null };
    const { app, node, field, change, writes } = await freshConversation([
      { ...metadata, sourceKind: 'agent_turns', sessionId: 'private-one', sourceRevision: 'a'.repeat(64) },
      { ...metadata, sourceKind: 'session_review', sessionId: 'private-two', sourceRevision: 'b'.repeat(64) },
    ]);
    const originalFetch = globalThis.fetch;
    let resolve!: (result: Response) => void;
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      if (input === '/api/cc/benchmarks/runs/501') {
        signal = init!.signal!;
        return new Promise<Response>((done) => {
          resolve = done;
        });
      }
      if (input === '/api/cc/context')
        return Promise.resolve(
          jsonResponse({ catalog: 'prod_cat', target: 'prod', user: 'another@example.com', studioConversation: true })
        );
      return originalFetch(input, init);
    });
    try {
      await setVal(node('studio-message'), 'Original goal');
      await clickNode(node('chat-add-example'));
      await clickNode(node('workspace-tab'));
      await change('workspace-session-0', { checked: true });
      await change('workspace-session-1', { checked: true });
      await clickNode(node('workspace-review'));
      await clickNode(node('workspace-intake'));
      expect(writes()).toHaveLength(1);
      expect(signal?.aborted).toBe(false);
      if (end === 'close') {
        await clickNode(node('chat-add-example'));
        await setVal(node('studio-message'), 'New goal');
      } else {
        vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20000);
        Object.defineProperty(dom.document, 'visibilityState', { value: 'visible' });
        act(() => {
          dom.document.dispatchEvent(new Event('visibilitychange'));
        });
        await flush();
        await act(() => new Promise<void>((done) => setTimeout(done, 0)));
      }
      expect(signal?.aborted).toBe(true);
      resolve(
        jsonResponse({
          run: 501,
          job: 'intake',
          state: 'TERMINATED',
          result: 'SUCCESS',
          intakeSummary: { exampleId: writes()[0].body?.exampleId },
        })
      );
      await flush();
      expect(writes()).toHaveLength(1);
      expect(node('studio-session-picker')).toBeUndefined();
      expect(field('studio-message').value).toBe(end === 'close' ? 'New goal' : '');
      expect(app.container.textContent).not.toMatch(/private-one|private-two/);
    } finally {
      app.unmount();
    }
  });

  it('keeps the in-progress form across Evals tabs and selects an example without starting a job', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators());
    server.studies.length = 0;
    const app = await mountRealApp(dom);
    try {
      const field = (id: string) => findNodes(app.container, (n) => n.getAttribute?.('id') === id)[0];
      const tab = (view: string) => findNodes(app.container, (n) => n.getAttribute?.('data-hub-tab') === view)[0];
      await clickNode(byTestId(app.container, 'studio-manual-mode'));
      await setVal(field('new-study-id'), 'first-study');
      await clickNode(tab('evals'));
      await flush(6);
      await clickNode(tab('studio'));
      await flush(6);
      expect(reactPropsOf(field('new-study-id'))?.value).toBe('first-study');
      await clickNode(byTestId(app.container, 'studio-add-example'));
      await flush(6);
      expect(byTestId(app.container, 'benchmarks-main-tabs')).toBeUndefined();
      await clickNode(
        findNodes(app.container, (n) => n.tagName === 'BUTTON' && n.textContent?.includes('ex-101') === true)[0]
      );
      expect(reactPropsOf(field('new-example-ids'))?.value).toBe('ex-101');
      expect(server.calls.filter((c) => c.method === 'GET' && c.url === '/api/cc/studies')).toHaveLength(1);
      expect(server.calls.filter((c) => c.method === 'POST' && c.url.startsWith('/api/cc/'))).toHaveLength(0);
      expect(routerHarness.lastRouter?.state.location.search).toBe('?view=studio');
    } finally {
      app.unmount();
    }
  });

  it.each(['chat', 'manual'])(
    'adds both workspace examples once in Studio %s without sending chat or saving a study',
    async (mode) => {
      const metadata = { codingAgent: null, model: null, turns: 3, lastTime: null };
      const server = installGuideMockServer(await loadRealStudyServerValidators(), [
        { ...metadata, sourceKind: 'agent_turns', sessionId: 'Session/A', sourceRevision: 'a'.repeat(64) },
        { ...metadata, sourceKind: 'session_review', sessionId: 'Session/B', sourceRevision: 'b'.repeat(64) },
      ]);
      server.studies.length = 0;
      const app = await mountRealApp(dom);
      const node = (id: string) => byTestId(app.container, id);
      const writes = () => server.calls.filter((c) => c.method !== 'GET' && c.url.startsWith('/api/cc/'));
      try {
        if (mode === 'manual') await clickNode(node('studio-manual-mode'));
        const draft = () =>
          mode === 'chat'
            ? node('studio-message')!
            : findNodes(app.container, (n) => n.getAttribute?.('id') === 'new-example-ids')[0];
        await setVal(draft(), mode === 'chat' ? 'Check these sessions.' : 'ex-101');
        await clickNode(node(mode === 'chat' ? 'chat-add-example' : 'studio-add-example'));
        await flush();
        await clickNode(node('workspace-tab'));
        for (const id of ['workspace-session-0', 'workspace-session-1']) {
          const checkbox = reactPropsOf(node(id)!);
          expect(checkbox?.disabled).toBe(false);
          act(() => checkbox!.onChange!({ target: { checked: true } }));
        }
        await clickNode(node('workspace-review'));
        expect(writes()).toHaveLength(0);
        const ids = [0, 1].map((index) => String(reactPropsOf(node('workspace-example-' + index)!)?.value));
        expect(new Set(ids).size).toEqual(2);
        for (const id of ids) expect(id).toMatch(/^ex-[a-f0-9]{16}$/);
        expect(reactPropsOf(node('workspace-intake')!)?.disabled).toBe(false);
        await clickNode(node('workspace-intake'));
        await flush(10);

        expect(writes()).toMatchObject([
          {
            method: 'POST',
            url: '/api/cc/benchmarks/ingest',
            body: {
              sourceKind: 'agent_turns',
              sourceSessionId: 'Session/A',
              sourceRevision: 'a'.repeat(64),
              exampleId: ids[0],
            },
          },
          {
            method: 'POST',
            url: '/api/cc/benchmarks/ingest',
            body: {
              sourceKind: 'session_review',
              sourceSessionId: 'Session/B',
              sourceRevision: 'b'.repeat(64),
              exampleId: ids[1],
            },
          },
        ]);
        expect(server.calls).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ method: 'GET', url: '/api/cc/benchmarks/runs/501' }),
            expect.objectContaining({ method: 'GET', url: '/api/cc/benchmarks/runs/502' }),
          ])
        );
        expect(reactPropsOf(draft())?.value).toBe(
          mode === 'chat'
            ? `Check these sessions.\nExample ID: ${ids[0]}\nExample ID: ${ids[1]}`
            : `ex-101, ${ids[0]}, ${ids[1]}`
        );
      } finally {
        app.unmount();
      }
    }
  );

  it('uses the saved study revision for inline task generation and keeps collector proof checks in force', async () => {
    const server = installGuideMockServer(await loadRealStudyServerValidators());
    const study = server.studies[1];
    study.current_step = 6;
    study.status = 'card_locked';
    study.study_lock_digest = null;
    study.claims_matrix!.rows[0].origin = 'from_session';
    server.studies.shift();
    const app = await mountRealApp(dom);
    try {
      await clickNode(byTestId(app.container, 'studio-build-task'));
      await flush(10);
      expect(byTestId(app.container, 'study-task-import')?.textContent).toContain('Revision 7');
      expect(byTestId(app.container, 'study-task-import')?.textContent).toContain('Requires separate compilation');
      expect(reactPropsOf(byTestId(app.container, 'use-study-task')!)?.disabled).toBe(true);
      expect(routerHarness.lastRouter?.state.location.search).toBe('?view=studio&studioStudy=sdk-v2-release');
      expect(server.calls.some((c) => c.method === 'POST')).toBe(false);
    } finally {
      app.unmount();
    }
  });

  it('guides in place, loads once, resumes and reuses studies without leaking draft inputs', async () => {
    const realServer = await loadRealStudyServerValidators();
    const { validateArmsPlan } = realServer;
    const server = installGuideMockServer(realServer);
    let app = await mountRealApp(dom);

    try {
      const listReads = () => server.calls.filter((c) => c.method === 'GET' && c.url === '/api/cc/studies');
      expect(listReads()).toHaveLength(1);
      expect(byTestId(app.container, 'study-guide-benchmarks-link')).toBeUndefined();
      expect(byTestId(app.container, 'guide-start-interview-btn')).toBeUndefined();
      const originalKey = routerHarness.lastRouter?.state.location.key;
      await clickNode(findNodes(app.container, (n) => n.getAttribute?.('data-hub-tab') === 'studio')[0]);
      expect(routerHarness.lastRouter?.state.location.key).toBe(originalKey);

      // Start without an identical candidate. A deliberate change passes the real server validator.
      await clickNode(byTestId(app.container, 'studio-step-btn-7'));
      await flush(6);
      await setVal(byTestId(app.container, 'step7-current-model'), 'anthropic/prod_cat.cap_gateway.claude-sonnet');
      expect(byTestId(app.container, 'step7-arm-name-0')).toBeUndefined();
      await clickNode(byTestId(app.container, 'step7-add-arm-btn'));
      await setVal(byTestId(app.container, 'step7-arm-skills-0'), 'skills/sql-migration/v2');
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

      // 1d. Unsaved edits on draft-intake-v1 are preserved when resuming draft-intake-v1,
      // and require explicit confirmation before switching to sdk-v2-release!
      await clickNode(byTestId(app.container, 'studio-step-btn-2'));
      await flush(6);
      const summaryInput = findNodes(app.container, (n) => n.getAttribute?.('id') === 'step2-summary')[0];
      await setVal(summaryInput, 'Unsaved draft brief text');
      expect(byTestId(app.container, 'studio-unsaved-warning')).toBeTruthy();
      expect(dom.windowTarget.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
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
      // Sealed study with status='study_locked' + matching pass receipt recommends Step 9 (not Step 8)!
      expect(byTestId(app.container, 'study-guide-next-action')?.textContent).toContain('Step 9');
      expect(byTestId(app.container, 'study-guide-next-action')?.textContent).not.toContain('Run Step 8');

      expect(listReads()).toHaveLength(1);
      expect(byTestId(app.container, 'study-guide-benchmarks-link')).toBeUndefined();

      // Strictly NO auto-send (zero POSTs to assistant message/chat routes)
      const assistantWrites = server.calls.filter((c) => c.method === 'POST' && c.url.startsWith('/api/cc/assistant/'));
      expect(assistantWrites).toHaveLength(0);

      // Strictly NO goal/versions/config in router URL
      const currentSearch = routerHarness.lastRouter?.state.location.search ?? '';
      expect(currentSearch).toBe('?view=studio&studioStudy=sdk-v2-release');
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

      // The saved matrix is available in context only at step 6.
      expect(byTestId(app.container, 'studio-tasks')).toBeUndefined();
      await clickNode(byTestId(app.container, 'studio-step-btn-6'));
      expect(byTestId(app.container, 'studio-tasks')).toBeTruthy();
      expect(byTestId(app.container, 'studio-upload-task')).toBeTruthy();
      expect(listReads()).toHaveLength(1);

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
