import path from 'node:path';
import { sha256Utf8Hex } from '@app/shared/metric-lock';
import type { ReactNode } from 'react';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App from '@/App';
import { validateCanonicalSuitePathClient, validateGatewayModelFqnClient } from '@/lib/studies';
import { clearSwrCache } from '@/lib/swr-query';
import { installTestDom, mountReact } from './lib/test-dom';
import { validateMetricTemplates } from '@app/server/metric-template';
import type {
  EvalArmSpec,
  LaunchEvalRunInput,
  LaunchKnownAnswerInput,
  PrepareActionRequest,
} from '@app/shared/action-types';
import {
  validateStudyCardInput,
  type StudyArmsPlan,
  type StudyByoConfigStageResult,
  type StudyByoStagedFileInput,
  type StudyCalibrationReceipt,
  type StudyClaimsMatrix,
  type StudyEnvironmentSpec,
  type StudyMetricTemplateSpec,
  type StudyPurposeBrief,
  type StudyReadoutResponse,
  type StudySpecRevision,
  type StudySubjectInput,
  type StudyValueCard,
} from '@app/shared/study-types';

interface RealStudyServerValidators {
  computeValueCardDigest: (card: StudyValueCard) => string;
  computeStudyLockDigest: (input: {
    value_card_digest: string;
    metrics: StudyMetricTemplateSpec[];
    claims_matrix: StudyClaimsMatrix;
    environment: StudyEnvironmentSpec;
    arms_plan: StudyArmsPlan;
  }) => string;
  validateStudyId: (raw: unknown) => string;
  validateStudySubject: (raw: unknown) => StudySubjectInput;
  validatePurposeBrief: (raw: unknown) => StudyPurposeBrief;
  validateClaimsMatrix: (raw: unknown, requiredClaimIds?: ReadonlySet<string>) => StudyClaimsMatrix;
  validateEnvironmentSpec: (raw: unknown) => StudyEnvironmentSpec;
  validateArmsPlan: (raw: unknown) => StudyArmsPlan;
  validateAndPrepareByoStudyConfigStage: (input: {
    catalog: string;
    studyId: string;
    bundleSlug: string;
    files: StudyByoStagedFileInput[];
  }) => { resultPreview: StudyByoConfigStageResult };
}

const SERVER_STUDIES_PATH = path.resolve(process.cwd(), 'server/studies.ts');

async function loadRealStudyServerValidators(): Promise<RealStudyServerValidators> {
  // Load real server/studies.ts dynamically so tsconfig.client.json does not compile server/ under erasableSyntaxOnly.
  return (await import(/* @vite-ignore */ SERVER_STUDIES_PATH)) as RealStudyServerValidators;
}

// ---------------------------------------------------------------------------
// Real <App /> production-mount journey test for Release next12.
// Walks ONE study through all 10 Studio steps (create -> brief & value card ->
// lossless metrics -> lossless claims -> environment -> lossless arms -> seal
// with bare-suite preflight refusal -> Step 8 Trust Check -> Step 9 prepare &
// confirm -> Step 10 readout across all 4 states with "Estimated list cost"),
// unmounting and remounting <App /> after every save to verify persistence.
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
  checked?: boolean;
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

function byId(root: object, id: string): DomNode | undefined {
  return findNodes(root, (n) => n.getAttribute?.('id') === id)[0];
}

function isDisabled(node: DomNode | undefined): boolean {
  if (!node) throw new Error('isDisabled: node not found');
  const rp = reactPropsOf(node);
  if (typeof rp?.disabled === 'boolean') return rp.disabled;
  return node.getAttribute?.('disabled') !== null;
}

async function flush(turns = 8): Promise<void> {
  await act(async () => {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve();
    }
  });
}

async function clickNode(node: DomNode | undefined): Promise<void> {
  if (!node) throw new Error('clickNode: node not found');
  if (isDisabled(node)) throw new Error('clickNode: button is disabled');
  const fn = reactPropsOf(node)?.onClick;
  if (!fn) throw new Error('clickNode: no onClick handler');
  await act(async () => {
    fn({ preventDefault: () => {}, stopPropagation: () => {} });
    await Promise.resolve();
  });
}

async function setVal(node: DomNode | undefined, value: string): Promise<void> {
  if (!node) throw new Error('setVal: node not found');
  const fn = reactPropsOf(node)?.onChange;
  if (!fn) throw new Error('setVal: no onChange handler');
  await act(async () => {
    fn({ target: { value } });
    await Promise.resolve();
  });
}

async function setChecked(node: DomNode | undefined, checked: boolean): Promise<void> {
  if (!node) throw new Error('setChecked: node not found');
  const fn = reactPropsOf(node)?.onChange;
  if (!fn) throw new Error('setChecked: no onChange handler');
  await act(async () => {
    fn({ target: { checked } });
    await Promise.resolve();
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const CARD_DIGEST = '1'.repeat(64);
const LOCK_DIGEST = '2'.repeat(64);
const SUITE_DIGEST = sha256Utf8Hex('3'.repeat(64));
const CATALOG = 'demo_cat';
const MODEL_CLAUDE = `anthropic/${CATALOG}.cap_gateway.claude-sonnet-4-5`;
const MODEL_OPUS = `anthropic/${CATALOG}.cap_gateway.claude-opus-4-6`;
const WHEELHOUSE_DIR = `/Volumes/${CATALOG}/cap_evals/study_config/byo/journey-s1/wheelhouse`;
const REQS_LOCK = `/Volumes/${CATALOG}/cap_evals/study_config/byo/journey-s1/requirements.lock`;
const CONFIG_DIR = `/Volumes/${CATALOG}/cap_evals/study_config/byo/journey-s1/config`;
const SUBAGENTS_DIR = `/Volumes/${CATALOG}/cap_evals/study_config/subagents/journey-sql`;
const INSTRUCTIONS_FILE = `/Volumes/${CATALOG}/cap_evals/study_config/instructions/CLAUDE.md`;
const DROPINS_DIR = `/Volumes/${CATALOG}/cap_evals/study_config/dropins/journey-sql`;

interface RecordedCall {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
}

interface StatefulJourneyServer {
  calls: RecordedCall[];
  getLatestStudy: () => StudySpecRevision | null;
  setReadoutResponse: (next: StudyReadoutResponse) => void;
}

function installStatefulJourneyServer(realServer: RealStudyServerValidators): StatefulJourneyServer {
  const {
    computeValueCardDigest,
    computeStudyLockDigest,
    validateStudyId,
    validateStudySubject,
    validatePurposeBrief,
    validateClaimsMatrix,
    validateEnvironmentSpec,
    validateArmsPlan,
  } = realServer;
  const calls: RecordedCall[] = [];
  let study: StudySpecRevision | null = null;
  let calibrations: StudyCalibrationReceipt[] = [];
  let cardDigest = CARD_DIGEST;
  let lockDigest = LOCK_DIGEST;
  let readoutResponse: StudyReadoutResponse = {
    state: 'unavailable',
    studyId: 'journey-sql-v1',
    reason: 'Warehouse results endpoint is warming up.',
  };
  const pendingConfirms = new Map<
    string,
    {
      actionName: 'launch_known_answer' | 'launch_eval_run';
      jobKey: string;
      runKind: 'calibration' | 'measurement';
      requiresUnknownCostAck: boolean;
      params: LaunchKnownAnswerInput | LaunchEvalRunInput;
    }
  >();
  let tokenSeq = 0;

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
          catalog: CATALOG,
          kitFolder: '/Workspace/Users/approver/kit',
          target: 'prod',
          probeAppId: 'probe-1',
          workspaceUrl: 'https://demo.cloud.databricks.com',
          user: 'approver@example.com',
        })
      );
    }
    if (url === '/api/cc/warmup') {
      return Promise.resolve(jsonResponse({ ok: true }));
    }
    if (url === '/api/cc/build') {
      return Promise.resolve(jsonResponse({ buildId: 'journey-test-build' }));
    }

    if (url === '/api/cc/assistant/availability') {
      return Promise.resolve(jsonResponse({ available: true, reason: null }));
    }
    if (url === '/api/cc/assistant/sessions') {
      return Promise.resolve(jsonResponse({ sessions: [] }));
    }
    if (url.startsWith('/api/cc/benchmarks/suites?studySuite=journey-sql')) {
      const taskSlug = 'sql-merge-rollback';
      const taskRelPath = 'tasks/demo/' + taskSlug;
      return Promise.resolve(
        jsonResponse({
          installInputsDigest: '9'.repeat(64),
          suites: [
            {
              suitePath: 'envs/prod/suites/journey-sql.yaml',
              isEditable: true,
              tasks: [taskRelPath],
              unprovenTasks: [],
            },
          ],
          customTasks: [
            {
              taskSlug,
              taskRelPath,
              taskChecksum: '3'.repeat(64),
              proofStatus: 'proven',
              oraclePassed: true,
              nopFailed: true,
            },
          ],
        })
      );
    }
    if (url.startsWith('/api/cc/benchmarks')) {
      return Promise.resolve(jsonResponse({ examples: [], suites: [], tasks: [], stagedTasks: [] }));
    }

    // Study Studio routes
    if (url === '/api/cc/studies' && method === 'GET') {
      return Promise.resolve(jsonResponse({ studies: study ? [study] : [], canEdit: true }));
    }

    if (url === '/api/cc/studies' && method === 'POST') {
      try {
        const studyId = validateStudyId(body?.study_id);
        const subject = validateStudySubject(body?.subject);
        // Match real server/studies.ts POST /api/cc/studies shape: current_step=1, environment=null, HTTP 201.
        study = {
          study_id: studyId,
          revision_num: 1,
          status: 'draft',
          current_step: 1,
          owner_user: 'approver@example.com',
          assistant_session_id: null,
          subject,
          purpose_brief: null,
          value_card: null,
          value_card_digest: null,
          card_locked_at: null,
          card_locked_by: null,
          metrics: null,
          claims_matrix: null,
          environment: null,
          arms_plan: null,
          study_lock_digest: null,
          study_locked_at: null,
          study_locked_by: null,
          created_at: '2026-12-13T12:00:00Z',
        };
        return Promise.resolve(jsonResponse({ study }, 201));
      } catch (e) {
        return Promise.resolve(jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 400));
      }
    }

    const readoutMatch = /^\/api\/cc\/studies\/([^/]+)\/readout$/.exec(url);
    if (readoutMatch && method === 'GET') {
      return Promise.resolve(jsonResponse(readoutResponse, 200));
    }

    const revMatch = /^\/api\/cc\/studies\/([^/]+)\/revisions$/.exec(url);
    if (revMatch && method === 'POST') {
      if (!study || decodeURIComponent(revMatch[1]) !== study.study_id) {
        return Promise.resolve(jsonResponse({ error: 'Study not found' }, 404));
      }
      const expected = body?.expected_revision;
      if (typeof expected !== 'number' || !Number.isInteger(expected) || expected < 1) {
        return Promise.resolve(jsonResponse({ error: 'expected_revision is required' }, 400));
      }
      if (expected !== study.revision_num) {
        return Promise.resolve(
          jsonResponse({ error: `Revision conflict: expected ${expected}, latest is ${study.revision_num}` }, 409)
        );
      }
      try {
        const nextEnv =
          body && 'environment' in body
            ? body.environment != null
              ? validateEnvironmentSpec(body.environment)
              : null
            : study.environment;
        let nextMetrics = study.metrics;
        if (body && 'metrics' in body) {
          if (body.metrics == null) {
            nextMetrics = null;
          } else {
            const mCheck = validateMetricTemplates(body.metrics, {
              subjectAllowedExecutables: nextEnv?.allowed_cli_executables ?? [],
            });
            if (!mCheck.ok) {
              return Promise.resolve(jsonResponse({ error: mCheck.errors.join(' ') }, 400));
            }
            nextMetrics = mCheck.value;
          }
        }
        let nextCard = study.value_card;
        if (body && 'value_card' in body) {
          if (body.value_card == null) {
            nextCard = null;
          } else {
            const cCheck = validateStudyCardInput(body.value_card);
            if (!cCheck.ok) {
              return Promise.resolve(jsonResponse({ error: cCheck.errors.join(' ') }, 400));
            }
            nextCard = cCheck.value;
          }
        }
        const requiredClaimIds = nextCard ? new Set(nextCard.claims.map((c) => c.claim_id)) : undefined;
        study = {
          ...study,
          revision_num: study.revision_num + 1,
          current_step: typeof body?.current_step === 'number' ? body.current_step : study.current_step,
          ...(body && 'subject' in body ? { subject: validateStudySubject(body.subject) } : {}),
          ...(body && 'purpose_brief' in body
            ? { purpose_brief: body.purpose_brief != null ? validatePurposeBrief(body.purpose_brief) : null }
            : {}),
          value_card: nextCard,
          metrics: nextMetrics,
          ...(body && 'claims_matrix' in body
            ? {
                claims_matrix:
                  body.claims_matrix != null ? validateClaimsMatrix(body.claims_matrix, requiredClaimIds) : null,
              }
            : {}),
          environment: nextEnv,
          ...(body && 'arms_plan' in body
            ? { arms_plan: body.arms_plan != null ? validateArmsPlan(body.arms_plan) : null }
            : {}),
        };
        return Promise.resolve(jsonResponse({ study }, 200));
      } catch (e) {
        return Promise.resolve(jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 400));
      }
    }

    const lockCardMatch = /^\/api\/cc\/studies\/([^/]+)\/lock-card$/.exec(url);
    if (lockCardMatch && method === 'POST') {
      if (!study || decodeURIComponent(lockCardMatch[1]) !== study.study_id) {
        return Promise.resolve(jsonResponse({ error: 'Study not found' }, 404));
      }
      const cardCheck = validateStudyCardInput(body?.value_card);
      if (!cardCheck.ok) {
        return Promise.resolve(jsonResponse({ error: cardCheck.errors.join(' ') }, 400));
      }
      cardDigest = computeValueCardDigest(cardCheck.value);
      study = {
        ...study,
        revision_num: study.revision_num + 1,
        status: 'card_locked',
        current_step: 4,
        value_card: cardCheck.value,
        value_card_digest: cardDigest,
        card_locked_by: 'approver@example.com',
        card_locked_at: '2026-12-13T12:10:00Z',
      };
      return Promise.resolve(jsonResponse({ study }, 200));
    }

    const lockStudyMatch = /^\/api\/cc\/studies\/([^/]+)\/lock-study$/.exec(url);
    if (lockStudyMatch && method === 'POST') {
      if (!study || decodeURIComponent(lockStudyMatch[1]) !== study.study_id) {
        return Promise.resolve(jsonResponse({ error: 'Study not found' }, 404));
      }
      try {
        const environment = validateEnvironmentSpec(body?.environment);
        const metricsCheck = validateMetricTemplates(body?.metrics, {
          subjectAllowedExecutables: environment.allowed_cli_executables ?? [],
        });
        if (!metricsCheck.ok) {
          return Promise.resolve(jsonResponse({ error: metricsCheck.errors.join(' ') }, 400));
        }
        const requiredClaimIds = study.value_card ? new Set(study.value_card.claims.map((c) => c.claim_id)) : undefined;
        const claimsMatrix = validateClaimsMatrix(body?.claims_matrix, requiredClaimIds);
        if (body?.expected_suite_digest !== SUITE_DIGEST) throw new Error('Unreviewed benchmark');
        claimsMatrix.sealed_suite_digest = SUITE_DIGEST;
        const armsPlan = validateArmsPlan(body?.arms_plan);
        // Mirror Codex d39d4db6 server seal preflight: refuse bare suite names or invalid models with 400
        const suiteErr = validateCanonicalSuitePathClient(claimsMatrix.suite_name);
        if (suiteErr) {
          return Promise.resolve(jsonResponse({ error: `Seal preflight refused: ${suiteErr}` }, 400));
        }
        if (armsPlan.current_model) {
          const modelErr = validateGatewayModelFqnClient(armsPlan.current_model, {
            jobKey: armsPlan.job_key,
            catalog: CATALOG,
            fieldLabel: 'model',
          });
          if (modelErr) {
            return Promise.resolve(jsonResponse({ error: `Seal preflight refused: ${modelErr}` }, 400));
          }
        }
        lockDigest = computeStudyLockDigest({
          value_card_digest: study.value_card_digest ?? cardDigest,
          metrics: metricsCheck.value,
          claims_matrix: claimsMatrix,
          environment,
          arms_plan: armsPlan,
        });
        study = {
          ...study,
          revision_num: study.revision_num + 1,
          status: 'study_locked',
          current_step: 8,
          metrics: metricsCheck.value,
          claims_matrix: claimsMatrix,
          environment,
          arms_plan: armsPlan,
          study_lock_digest: lockDigest,
          study_locked_by: 'approver@example.com',
          study_locked_at: '2026-12-13T12:20:00Z',
        };
        return Promise.resolve(jsonResponse({ study }, 200));
      } catch (e) {
        return Promise.resolve(jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 400));
      }
    }

    const stageMatch = /^\/api\/cc\/studies\/([^/]+)\/byo-config-stage$/.exec(url);
    if (stageMatch && method === 'POST') {
      if (!study || decodeURIComponent(stageMatch[1]) !== study.study_id) {
        return Promise.resolve(jsonResponse({ error: 'Study not found' }, 404));
      }
      try {
        const { resultPreview } = realServer.validateAndPrepareByoStudyConfigStage({
          catalog: CATALOG,
          studyId: study.study_id,
          bundleSlug: body?.bundle_slug as string,
          files: body?.files as StudyByoStagedFileInput[],
        });
        return Promise.resolve(jsonResponse({ staged: resultPreview }));
      } catch (e) {
        return Promise.resolve(jsonResponse({ error: e instanceof Error ? e.message : String(e) }, 400));
      }
    }

    const studyDetailMatch = /^\/api\/cc\/studies\/([^/]+)$/.exec(url);
    if (studyDetailMatch && method === 'GET') {
      if (!study || decodeURIComponent(studyDetailMatch[1]) !== study.study_id) {
        return Promise.resolve(jsonResponse({ error: 'Study not found' }, 404));
      }
      return Promise.resolve(jsonResponse({ study, calibrations, canEdit: true }, 200));
    }

    // Study-bound App Actions Broker
    if (url === '/api/cc/actions/prepare' && method === 'POST') {
      if (!study) return Promise.resolve(jsonResponse({ error: 'No study' }, 404));
      const req = (body ?? {}) as Partial<PrepareActionRequest>;
      tokenSeq += 1;
      const token = `tok-journey-${tokenSeq}`;

      if (req.action_name === 'launch_known_answer' && req.params) {
        const p: LaunchKnownAnswerInput = req.params;
        pendingConfirms.set(token, {
          actionName: 'launch_known_answer',
          jobKey: p.job_key,
          runKind: 'calibration',
          requiresUnknownCostAck: false,
          params: p,
        });
        return Promise.resolve(
          jsonResponse({
            confirm_token: token,
            confirm_token_id: `tid-${tokenSeq}`,
            expires_at: '2026-12-13T13:00:00Z',
            card: {
              action_name: 'launch_known_answer',
              job_key: p.job_key,
              target_resource: `${p.job_key}:71`,
              suite: p.suite,
              arms: [],
              attempts: 1,
              n_concurrent: 1,
              estimated_cost_usd: 0,
              cost_basis_note: 'Zero LLM calls ($0.00 deterministic known-answer check).',
              spend_counting_note: "today's spend counts every launch started",
              requires_unknown_cost_ack: false,
              unknown_cost_warning: null,
              reason: p.reason ?? null,
              target_part: null,
              params_sha256: SUITE_DIGEST,
              params_summary: `study=${p.study_id}`,
              clicked_by: 'approver@example.com',
              audit_notice: 'Recorded in cap_obs.app_actions_v1 under your identity.',
              daily_spent_usd: 0,
              daily_cap_usd: 50,
              max_launch_usd: 25,
              has_invisible_unicode: false,
              expires_at: '2026-12-13T13:00:00Z',
              study_binding: {
                study_id: study.study_id,
                study_revision: study.revision_num,
                value_card_digest: cardDigest,
                study_lock_digest: lockDigest,
                study_run_kind: 'calibration',
              },
            },
          })
        );
      }

      if (req.action_name !== 'launch_eval_run' || !req.params) {
        return Promise.resolve(jsonResponse({ error: 'Invalid prepare action' }, 400));
      }
      const p: LaunchEvalRunInput = req.params;
      const isMeasurement = p.study_run_kind === 'measurement';
      const requiresUnknownCostAck = isMeasurement;
      pendingConfirms.set(token, {
        actionName: 'launch_eval_run',
        jobKey: p.job_key,
        runKind: isMeasurement ? 'measurement' : 'calibration',
        requiresUnknownCostAck,
        params: p,
      });
      return Promise.resolve(
        jsonResponse({
          confirm_token: token,
          confirm_token_id: `tid-${tokenSeq}`,
          expires_at: '2026-12-13T13:00:00Z',
          card: {
            action_name: 'launch_eval_run',
            job_key: p.job_key,
            target_resource: `${p.job_key}:77`,
            suite: p.suite,
            arms: p.arms,
            attempts: p.attempts,
            n_concurrent: p.n_concurrent,
            estimated_cost_usd: isMeasurement ? null : 4.5,
            cost_basis_note: isMeasurement
              ? 'Estimated list cost unknown due to BYO command arm.'
              : 'Estimated list cost from governed prices.yaml.',
            spend_counting_note: "today's spend counts every launch started",
            requires_unknown_cost_ack: requiresUnknownCostAck,
            unknown_cost_warning: requiresUnknownCostAck
              ? 'Cost unknown: counted against per-launch cap; unpriced arms are never $0.'
              : null,
            reason: p.reason ?? null,
            target_part: null,
            params_sha256: SUITE_DIGEST,
            params_summary: `study=${p.study_id} kind=${p.study_run_kind}`,
            clicked_by: 'approver@example.com',
            audit_notice: 'Recorded in cap_obs.app_actions_v1 under your identity.',
            daily_spent_usd: 0,
            daily_cap_usd: 50,
            max_launch_usd: 25,
            has_invisible_unicode: false,
            expires_at: '2026-12-13T13:00:00Z',
            calibration_mode: Boolean(p.calibration_mode),
            study_binding: {
              study_id: study.study_id,
              study_revision: study.revision_num,
              value_card_digest: cardDigest,
              study_lock_digest: lockDigest,
              ...(isMeasurement ? { study_suite_digest: p.study_suite_digest ?? SUITE_DIGEST } : {}),
              study_run_kind: isMeasurement ? 'measurement' : 'calibration',
            },
          },
        })
      );
    }

    if (url === '/api/cc/actions/confirm' && method === 'POST') {
      const tok = typeof body?.confirm_token === 'string' ? body.confirm_token : '';
      const pending = pendingConfirms.get(tok);
      if (!pending || !study) {
        return Promise.resolve(jsonResponse({ error: 'Unknown confirm_token' }, 400));
      }
      if (pending.requiresUnknownCostAck && body?.acknowledge_unknown_cost !== true) {
        return Promise.resolve(jsonResponse({ error: 'acknowledge_unknown_cost required' }, 400));
      }
      pendingConfirms.delete(tok);

      if (pending.actionName === 'launch_known_answer') {
        return Promise.resolve(
          jsonResponse({
            action_id: 'act-ka-9101',
            action_name: 'launch_known_answer',
            job_key: pending.jobKey,
            run_id: 9101,
            result_ref: 'https://demo.cloud.databricks.com/jobs/71/runs/9101',
            status: 'submitted',
          })
        );
      }

      if (pending.runKind === 'calibration') {
        calibrations = [
          {
            calibration_id: 'cal-journey-001',
            study_id: study.study_id,
            value_card_digest: cardDigest,
            study_lock_digest: lockDigest,
            suite_digest: SUITE_DIGEST,
            known_answer_job_run_id: 9101,
            known_answer_reference_pass: 1,
            known_answer_nop_pass: 0,
            known_answer_fp_upper_bound: 0.05,
            gate_cal_run_id: 'job-9102',
            aa_verdict: 'no_detectable_change',
            known_bad_verdict: 'worse',
            known_good_verdict: null,
            overall_trust_status: 'pass',
            recorded_by: 'approver@example.com',
            recorded_at: '2026-12-13T12:30:00Z',
          },
        ];
        study = { ...study, status: 'calibrated' };
        return Promise.resolve(
          jsonResponse({
            action_id: 'act-cal-9102',
            action_name: 'launch_eval_run',
            job_key: pending.jobKey,
            run_id: 9102,
            result_ref: 'https://demo.cloud.databricks.com/jobs/77/runs/9102',
            status: 'submitted',
          })
        );
      }

      return Promise.resolve(
        jsonResponse({
          action_id: 'act-step9-9201',
          action_name: 'launch_eval_run',
          job_key: pending.jobKey,
          run_id: 9201,
          result_ref: 'https://demo.cloud.databricks.com/jobs/77/runs/9201',
          status: 'submitted',
        })
      );
    }

    return Promise.resolve(jsonResponse({}));
  });

  vi.stubGlobal('fetch', fetchMock);

  return {
    calls,
    getLatestStudy: () => study,
    setReadoutResponse: (next) => {
      readoutResponse = next;
    },
  };
}

async function mountRealApp(dom: ReturnType<typeof installTestDom>) {
  clearSwrCache();
  routerHarness.initialRouteEntry = '/evals?view=studio';
  const container = dom.document.createElement('div');
  const mounted = mountReact(<App />, container);
  await flush(10);
  return {
    container,
    unmount: () => {
      mounted.unmount();
    },
  };
}

describe('Release next12 end-to-end Value Study Studio journey (real <App />, fetch-only mocks)', () => {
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

  it('walks ONE study end-to-end across all 10 Studio steps with reload persistence at every step, bare-suite preflight refusal, Trust Check, Step 9 launch, and all 4 Step 10 readout states', () =>
    walkStudy(false));
  it('measures a current setup without a proposed change, preserves the locks, and shows the original score', () =>
    walkStudy(true));

  async function walkStudy(baselineOnly: boolean) {
    const realServer = await loadRealStudyServerValidators();
    const server = installStatefulJourneyServer(realServer);

    let app = await mountRealApp(dom);
    const reloadAtStep = async (step?: number) => {
      app.unmount();
      app = await mountRealApp(dom);
      if (step !== undefined) {
        await clickNode(byTestId(app.container, `studio-step-btn-${step}`));
        await flush(8);
      }
    };

    try {
      // =====================================================================
      // 1. CREATE STUDY (Step 1) + reload persistence
      // =====================================================================
      expect(byTestId(app.container, 'studio-interview')).toBeTruthy();
      await clickNode(byTestId(app.container, 'studio-manual-mode'));
      await setVal(byId(app.container, 'new-study-id'), 'journey-sql-v1');
      await setVal(byId(app.container, 'new-subject-ref'), 'skills/sql-migration/v1');
      await setVal(byId(app.container, 'new-example-ids'), 'ex-journey-1');
      await clickNode(byTestId(app.container, 'create-study-btn'));
      await flush(10);

      expect(server.getLatestStudy()?.study_id).toBe('journey-sql-v1');
      expect(server.getLatestStudy()?.revision_num).toBe(1);

      await reloadAtStep(2);
      expect(byTestId(app.container, 'study-step-2')).toBeTruthy();
      expect(app.container.textContent).toContain('journey-sql-v1');

      // =====================================================================
      expect(reactPropsOf(byId(app.container, 'step2-citation-ref-0')!)?.value).toBe('ex-journey-1');
      // 2a. PURPOSE BRIEF (Step 2) + reload persistence
      // =====================================================================
      await setVal(byId(app.container, 'step2-summary'), 'Evaluate SQL migration skill on deterministic schema tasks.');
      await setVal(byId(app.container, 'step2-citation-source-0'), 'benchmark_examples');
      await setVal(byId(app.container, 'step2-citation-ref-0'), 'ex-journey-1');
      await setVal(byId(app.container, 'step2-pillar-title-0'), 'Schema correctness');
      await setVal(byId(app.container, 'step2-pillar-description-0'), 'Zero data loss on column evolution.');
      await setVal(byId(app.container, 'step2-out-of-scope'), 'Live production clusters');
      await clickNode(byTestId(app.container, 'save-step2-btn'));
      await flush(10);

      await reloadAtStep(2);
      expect(
        byId(app.container, 'step2-summary')?.getAttribute?.('value') ??
          reactPropsOf(byId(app.container, 'step2-summary')!)?.value
      ).toBe('Evaluate SQL migration skill on deterministic schema tasks.');
      expect(reactPropsOf(byId(app.container, 'step2-citation-ref-0')!)?.value).toBe('ex-journey-1');
      expect(reactPropsOf(byId(app.container, 'step2-pillar-title-0')!)?.value).toBe('Schema correctness');

      // =====================================================================
      // 2b. VALUE CARD (Step 3, 2 claims C1 + C2) + Lock + reload persistence
      // =====================================================================
      await clickNode(byTestId(app.container, 'studio-step-btn-3'));
      await flush(6);
      expect(byTestId(app.container, 'value-card-editor')).toBeTruthy();

      if (baselineOnly) {
        expect(reactPropsOf(byId(app.container, 'claim-dir-C1')!)?.value).toBe('baseline');
      } else await setVal(byId(app.container, 'claim-dir-C1'), 'better');
      await setVal(
        byId(app.container, 'claim-text-C1'),
        baselineOnly
          ? 'Measure the share of correct migrations.'
          : 'Skill improves SQL migration pass rate on fixed suite.'
      );
      await setVal(byId(app.container, 'claim-gt-ref-C1'), 'pytest tests/test_sql_migration.py');
      await setVal(
        byId(app.container, 'claim-falsifier-C1'),
        baselineOnly ? 'Missing rows.' : 'Worse gate verdict vs current on locked suite.'
      );

      const addClaimBtn = findNodes(
        byTestId(app.container, 'value-card-editor')!,
        (n) => n.tagName === 'BUTTON' && /add claim/i.test(n.textContent ?? '')
      )[0];
      await clickNode(addClaimBtn);
      await flush(4);
      await setVal(byId(app.container, 'claim-text-C2'), 'Preserves rollback safety across schema evolution.');
      if (!baselineOnly) {
        await setVal(byId(app.container, 'claim-dir-C2'), 'safe');
        await setVal(byId(app.container, 'claim-margin-C2'), '0.05');
      }
      await setVal(byId(app.container, 'claim-gt-ref-C2'), 'pytest tests/test_rollback.py');
      await setVal(byId(app.container, 'claim-falsifier-C2'), 'Any regression beyond 5pp margin.');

      await setVal(byId(app.container, 'value-card-attempts'), '4');
      await clickNode(byTestId(app.container, 'lock-value-card-btn'));
      await flush(10);

      await reloadAtStep(3);
      expect(byTestId(app.container, 'value-card-locked-banner')).toBeTruthy();
      expect(app.container.textContent).toContain(server.getLatestStudy()!.value_card_digest!);

      // =====================================================================
      // 3. METRICS (Step 4 — lossless, including whitespace argv token) + reload
      // =====================================================================
      await clickNode(byTestId(app.container, 'studio-step-btn-4'));
      await flush(6);
      expect(byTestId(app.container, 'metric-catalog-builder')).toBeTruthy();

      const addMetricBtn = findNodes(
        byTestId(app.container, 'metric-catalog-builder')!,
        (n) => n.tagName === 'BUTTON' && /add metric/i.test(n.textContent ?? '')
      )[0];
      await clickNode(addMetricBtn);
      await flush(4);

      await setVal(byTestId(app.container, 'm-tid-0'), 'sql_ratio_v2');
      await setVal(byId(app.container, 'm-name-sql_ratio_v2'), 'sql_pass_rate');
      await setVal(byTestId(app.container, 'm-unit-0'), 'fraction');
      await setVal(byTestId(app.container, 'm-range-min-0'), '0.05');
      await setVal(byTestId(app.container, 'm-range-max-0'), '1');
      await setVal(byTestId(app.container, 'm-timeout-0'), '180');
      await setVal(byTestId(app.container, 'm-cwd-0'), '/workspace/sql');
      await setVal(byTestId(app.container, 'm-argv-token-0-1'), '/tests/sql migration/test_v2.py');
      await setVal(byTestId(app.container, 'm-restore-paths-0'), 'tests, fixtures');
      await setVal(byId(app.container, 'm-parse-sql_ratio_v2'), 'json_path_ratio');
      await setVal(byTestId(app.container, 'm-parse-passed-0'), 'summary.passed');
      await setVal(byTestId(app.container, 'm-parse-total-0'), 'summary.total');
      await setVal(byTestId(app.container, 'm-parse-err-0'), 'fail_closed');

      await clickNode(byTestId(app.container, 'save-metrics-btn'));
      await flush(10);
      expect(byTestId(app.container, 'study-server-error')).toBeUndefined();

      await reloadAtStep(4);
      expect(reactPropsOf(byTestId(app.container, 'm-tid-0')!)?.value).toBe('sql_ratio_v2');
      expect(reactPropsOf(byTestId(app.container, 'm-unit-0')!)?.value).toBe('fraction');
      expect(reactPropsOf(byTestId(app.container, 'm-range-min-0')!)?.value).toBe(0.05);
      expect(reactPropsOf(byTestId(app.container, 'm-timeout-0')!)?.value).toBe(180);
      expect(reactPropsOf(byTestId(app.container, 'm-cwd-0')!)?.value).toBe('/workspace/sql');
      expect(reactPropsOf(byTestId(app.container, 'm-argv-token-0-1')!)?.value).toBe('/tests/sql migration/test_v2.py');
      expect(reactPropsOf(byTestId(app.container, 'm-restore-paths-0')!)?.value).toBe('tests, fixtures');
      expect(reactPropsOf(byTestId(app.container, 'm-parse-passed-0')!)?.value).toBe('summary.passed');
      expect(reactPropsOf(byTestId(app.container, 'm-parse-total-0')!)?.value).toBe('summary.total');

      // =====================================================================
      // 4. CLAIMS MATRIX (Step 5 — lossless + bare-suite refusal) + reload
      // =====================================================================
      await clickNode(byTestId(app.container, 'studio-step-btn-5'));
      await flush(6);
      expect(byTestId(app.container, 'claims-matrix-view')).toBeTruthy();

      const addRowBtn = findNodes(
        byTestId(app.container, 'claims-matrix-view')!,
        (n) => n.tagName === 'BUTTON' && /add task row/i.test(n.textContent ?? '')
      )[0];
      await clickNode(addRowBtn);
      await flush(4);

      await setVal(byTestId(app.container, 'row-slug-0'), 'sql-merge-rollback');
      await setVal(byTestId(app.container, 'row-claims-covered-0'), 'C1, C2');
      await setVal(byId(app.container, 'row-worktype-sql-merge-rollback'), 'sql_migration');
      await setVal(byId(app.container, 'row-goal-sql-merge-rollback'), 'Migrate MERGE query safely.');
      await setVal(byId(app.container, 'row-rule-sql-merge-rollback'), 'sql_pass_rate >= 0.90');
      await setVal(byTestId(app.container, 'row-report-metrics-0'), 'duration_sec, diff_line_count');
      await setChecked(byTestId(app.container, 'row-proof-enabled-0'), true);
      await setChecked(byTestId(app.container, 'row-proof-good-0'), true);
      await setChecked(byTestId(app.container, 'row-proof-weak-0'), true);
      await setChecked(byTestId(app.container, 'row-proof-nop-0'), true);
      await setChecked(byTestId(app.container, 'row-proof-integrity-0'), true);
      await setVal(byTestId(app.container, 'row-proof-id-0'), 'proof-journey-01');

      // Bare suite name MUST be refused before saving/sealing
      await setVal(byId(app.container, 'matrix-suite-name'), 'sql-migration-v1');
      expect(byTestId(app.container, 'claims-matrix-refusals')).toBeTruthy();
      expect(isDisabled(byTestId(app.container, 'save-matrix-btn'))).toBe(true);

      // Canonical suite path unlocks Step 5 Save
      await setVal(byId(app.container, 'matrix-suite-name'), 'envs/prod/suites/journey-sql.yaml');
      expect(isDisabled(byTestId(app.container, 'save-matrix-btn'))).toBe(false);
      await clickNode(byTestId(app.container, 'save-matrix-btn'));
      await flush(10);

      await reloadAtStep(5);
      expect(reactPropsOf(byId(app.container, 'matrix-suite-name')!)?.value).toBe('envs/prod/suites/journey-sql.yaml');
      expect(reactPropsOf(byTestId(app.container, 'row-slug-0')!)?.value).toBe('sql-merge-rollback');
      expect(reactPropsOf(byTestId(app.container, 'row-claims-covered-0')!)?.value).toBe('C1, C2');
      expect(reactPropsOf(byTestId(app.container, 'row-report-metrics-0')!)?.value).toBe(
        'duration_sec, diff_line_count'
      );
      expect(reactPropsOf(byTestId(app.container, 'row-proof-id-0')!)?.value).toBe('proof-journey-01');

      // =====================================================================
      // 5. ENVIRONMENT (Step 6) + reload persistence
      // =====================================================================
      await clickNode(byTestId(app.container, 'studio-step-btn-6'));
      await flush(6);
      expect(byTestId(app.container, 'study-step-6')).toBeTruthy();

      await setVal(byId(app.container, 'step6-allowed-cli-executables'), 'pytest, ruff');
      await clickNode(byTestId(app.container, 'save-step6-btn'));
      await flush(10);

      await reloadAtStep(6);
      expect(reactPropsOf(byId(app.container, 'step6-allowed-cli-executables')!)?.value).toBe('pytest, ruff');

      // =====================================================================
      // 6. ARMS PLAN (Step 7 — lossless, harness overlays + BYO wheelhouse) + reload
      // =====================================================================
      await clickNode(byTestId(app.container, 'studio-step-btn-7'));
      await flush(6);
      expect(byTestId(app.container, 'step7-arms-editor')).toBeTruthy();
      const components = () => byTestId(app.container, 'step7-exclude-published')!;
      expect(reactPropsOf(components())?.checked).toBe(false);
      await setChecked(components(), true);
      expect(byId(app.container, 'step7-components-help')?.textContent).toContain('Policies still apply');
      expect(byId(app.container, 'step7-components-help')?.textContent).toContain('without published skills');

      await setVal(byId(app.container, 'step7-attempts'), '4');
      await setVal(byTestId(app.container, 'step7-n-concurrent'), '3');
      await setVal(byTestId(app.container, 'step7-current-model'), MODEL_CLAUDE);
      await setVal(byTestId(app.container, 'step7-estimated-cost'), '22.5');
      if (baselineOnly) {
        expect(byTestId(app.container, 'step7-baseline-only')).toBeTruthy();
        await setChecked(components(), false);
        expect(byId(app.container, 'step7-components-help')?.textContent).toContain('by default');
        expect(byTestId(app.container, 'step7-add-arm-btn')).toBeUndefined();
      } else {
        await setVal(byId(app.container, 'step7-mde'), 'MDE 15pp at 4 attempts');

        expect(byTestId(app.container, 'step7-arm-name-0')).toBeUndefined();
        await clickNode(byTestId(app.container, 'step7-add-arm-btn'));
        await flush(4);

        // Candidate harness arm (index 0)
        await setVal(byTestId(app.container, 'step7-arm-name-0'), 'candidate-skill');
        await setVal(byTestId(app.container, 'step7-arm-model-0'), MODEL_OPUS);
        await setVal(byTestId(app.container, 'step7-arm-skills-0'), 'skills/sql-migration/v1');
        await setVal(byTestId(app.container, 'step7-arm-subagents-0'), SUBAGENTS_DIR);
        await setVal(byTestId(app.container, 'step7-arm-instructions-0'), INSTRUCTIONS_FILE);
        await setVal(byTestId(app.container, 'step7-arm-dropins-0'), DROPINS_DIR);

        // Add BYO command arm (index 1) including wheelhouse + env allowlist
        await clickNode(byTestId(app.container, 'step7-add-arm-btn'));
        await flush(4);
        await setVal(byTestId(app.container, 'step7-arm-name-1'), 'byo-factory');
        await setVal(byTestId(app.container, 'step7-arm-kind-1'), 'command');
        await setVal(byTestId(app.container, 'step7-arm-agent-1'), 'command');
        await setVal(byTestId(app.container, 'step7-arm-argv-1'), '["/opt/venv/bin/python","-I","/etc/cfg/driver.py"]');
        await setVal(byTestId(app.container, 'step7-arm-reqs-1'), REQS_LOCK);
        await setVal(byTestId(app.container, 'step7-arm-wheelhouse-1'), WHEELHOUSE_DIR);
        await setVal(byTestId(app.container, 'step7-arm-config-1'), CONFIG_DIR);
        await clickNode(byTestId(app.container, 'step7-arm-env-toggle-1'));
        await flush(4);
        await setVal(byTestId(app.container, 'step7-arm-env-1'), 'CAP_MODE=factory');
      }
      await clickNode(byTestId(app.container, 'save-arms-plan-btn'));
      await flush(10);
      expect(byTestId(app.container, 'study-server-error')).toBeUndefined();

      await reloadAtStep(7);
      expect(reactPropsOf(components())?.checked).toBe(!baselineOnly);
      if (baselineOnly) expect(server.getLatestStudy()?.arms_plan).not.toHaveProperty('shipped_components');
      else expect(server.getLatestStudy()?.arms_plan?.shipped_components).toBe('none');
      expect(reactPropsOf(byTestId(app.container, 'step7-n-concurrent')!)?.value).toBe(3);
      expect(reactPropsOf(byTestId(app.container, 'step7-current-model')!)?.value).toBe(MODEL_CLAUDE);
      expect(reactPropsOf(byTestId(app.container, 'step7-estimated-cost')!)?.value).toBe(22.5);
      if (baselineOnly) {
        expect(server.getLatestStudy()?.arms_plan).toMatchObject({ baseline_only: true, arms: [] });
      } else {
        expect(reactPropsOf(byTestId(app.container, 'step7-arm-subagents-0')!)?.value).toBe(SUBAGENTS_DIR);
        expect(reactPropsOf(byTestId(app.container, 'step7-arm-wheelhouse-1')!)?.value).toBe(WHEELHOUSE_DIR);
        // Env values stay masked by default after reload until explicitly toggled open
        expect(byTestId(app.container, 'step7-arm-env-1')).toBeUndefined();
        await clickNode(byTestId(app.container, 'step7-arm-env-toggle-1'));
        await flush(4);
        expect(reactPropsOf(byTestId(app.container, 'step7-arm-env-1')!)?.value).toBe('CAP_MODE=factory');

        // =====================================================================
      }
      // 7. SEAL STUDY LOCK (with bare-suite preflight refusal in Step 7 UI) + reload
      // =====================================================================
      // Mutate Step 5 draft suite to a bare name (unsaved), then jump to Step 7:
      // Step 7 preflight MUST refuse the bare suite and keep Seal disabled.
      await clickNode(byTestId(app.container, 'studio-step-btn-5'));
      await flush(6);
      await setVal(byId(app.container, 'matrix-suite-name'), 'bare-suite-name');
      await clickNode(byTestId(app.container, 'studio-step-btn-7'));
      await flush(6);
      expect(byTestId(app.container, 'step7-refusals')?.textContent).toMatch(/suite/i);
      expect(isDisabled(byTestId(app.container, 'seal-study-lock-btn'))).toBe(true);
      expect(server.getLatestStudy()?.status).toBe('card_locked');

      // Restore the canonical suite path (reload cleanly resets unsaved draft to saved canonical path)
      await reloadAtStep(7);
      expect(byTestId(app.container, 'step7-refusals')).toBeUndefined();
      expect(isDisabled(byTestId(app.container, 'seal-study-lock-btn'))).toBe(false);

      // Seal cleanly via the real Step 7 UI button
      await clickNode(byTestId(app.container, 'seal-study-lock-btn'));
      await flush(10);

      await reloadAtStep(7);
      expect(byTestId(app.container, 'study-lock-sealed-banner')).toBeTruthy();
      expect(reactPropsOf(components())).toMatchObject({ checked: !baselineOnly, disabled: true });
      expect(app.container.textContent).toContain(server.getLatestStudy()!.study_lock_digest!);

      // =====================================================================
      // 8. TRUST CHECK (Step 8: Known-Answer + Single-Window Calibration) + reload
      // =====================================================================
      await clickNode(byTestId(app.container, 'studio-step-btn-8'));
      await flush(10);
      expect(byTestId(app.container, 'trust-check-controller')).toBeTruthy();
      expect(isDisabled(byTestId(app.container, 'proceed-step9-btn'))).toBe(true);

      // Layer A: Known-Answer Check ($0.00)
      await clickNode(byTestId(app.container, 'launch-known-answer-btn'));
      await flush(8);
      expect(byTestId(app.container, 'trust-check-confirm-card')).toBeTruthy();
      expect(byTestId(app.container, 'trust-check-study-binding')?.textContent).toContain('journey-sql-v1');
      await clickNode(byTestId(app.container, 'trust-check-confirm-btn'));
      await flush(8);
      expect(byTestId(app.container, 'trust-check-confirmed')?.textContent).toContain('9101');

      // Layer B: Single-Window Calibration -> records passing receipt
      const stageUrl = '/api/cc/studies/journey-sql-v1/byo-config-stage';
      expect(server.calls.some((c) => c.url.endsWith('/byo-config-stage'))).toBe(false);
      const startReview = server.calls.length;
      await clickNode(byTestId(app.container, 'launch-calibration-btn'));
      await flush(8);
      const reviewPosts = server.calls.slice(startReview).filter((c) => c.method === 'POST');
      expect(reviewPosts.map((c) => c.url)).toEqual([stageUrl, '/api/cc/actions/prepare']);
      const slug = reviewPosts[0].body?.bundle_slug;
      expect(slug).toMatch(/^[a-z0-9][a-z0-9_-]{11,47}$/);
      expect(reviewPosts[0].body?.files).toStrictEqual([
        {
          relPath: 'instructions/CLAUDE.md',
          content:
            'Planning only. Explain the intended approach. Do not create or change any files. Do not perform the implementation. Do not access external tools or data.',
        },
      ]);
      const controlFile = `/Volumes/${CATALOG}/cap_evals/study_config/instructions/journey-sql-v1-${String(slug)}/CLAUDE.md`;
      const trustRequests = server.calls.filter((c) => c.method === 'POST' && c.url === '/api/cc/actions/prepare');
      expect(trustRequests[0]?.body?.params).not.toHaveProperty('shipped_components');
      const calibration = trustRequests[1]?.body?.params as LaunchEvalRunInput;
      expect(calibration.arms).toStrictEqual([
        { name: 'aa-null', variant: 'cal:aa-null' },
        { name: 'known-bad', variant: 'cal:known-bad', instructions_file: controlFile },
      ]);
      if (baselineOnly) expect(calibration).not.toHaveProperty('shipped_components');
      else expect(calibration).toMatchObject({ shipped_components: 'none', study_run_kind: 'calibration' });
      expect(calibration).not.toHaveProperty('variant');
      expect(byTestId(app.container, 'trust-check-confirm-card')).toBeTruthy();
      expect(byTestId(app.container, 'calibration-review-notice')?.textContent).toContain(controlFile);
      expect(byTestId(app.container, 'trust-check-estimated-cost')?.textContent).toBe('$4.50');
      await clickNode(byTestId(app.container, 'trust-check-confirm-btn'));
      await flush(10);
      expect(server.calls.slice(startReview).filter((c) => c.url === '/api/cc/actions/confirm')).toHaveLength(1);
      expect(byTestId(app.container, 'trust-check-confirmed')?.textContent).toContain('9102');

      // Reload and confirm calibrated receipt persists and unlocks Proceed to Step 9
      await reloadAtStep(8);
      expect(byTestId(app.container, 'trust-status-banner')).toBeTruthy();
      expect(isDisabled(byTestId(app.container, 'proceed-step9-btn'))).toBe(false);
      await clickNode(byTestId(app.container, 'proceed-step9-btn'));
      await flush(10);

      // =====================================================================
      // 9. STEP 9 MEASUREMENT LAUNCH (Prepare -> unknown-cost ack -> Confirm)
      // =====================================================================
      expect(byTestId(app.container, 'step9-launch-panel')).toBeTruthy();
      expect(isDisabled(byTestId(app.container, 'prepare-step9-launch-btn'))).toBe(false);

      await clickNode(byTestId(app.container, 'prepare-step9-launch-btn'));
      await flush(10);
      expect(byTestId(app.container, 'step9-confirm-card')).toBeTruthy();
      expect(byTestId(app.container, 'step9-study-binding')?.textContent).toContain('measurement');
      expect(byTestId(app.container, 'step9-estimated-cost')?.textContent).toBe('unknown');

      // Verify Step 9 prepare payload carried locked n_concurrent + BYO wheelhouse + measurement binding
      const step9PrepareCall = server.calls
        .filter((c) => c.method === 'POST' && c.url === '/api/cc/actions/prepare')
        .at(-1);
      const step9Params = step9PrepareCall?.body?.params as LaunchEvalRunInput | undefined;
      expect(step9Params?.study_run_kind).toBe('measurement');
      expect(step9Params?.arms.some((arm) => arm.instructions_file === controlFile)).toBe(false);
      expect(server.calls.filter((c) => c.url === stageUrl)).toHaveLength(1);
      if (baselineOnly) expect(step9Params).not.toHaveProperty('shipped_components');
      else expect(step9Params?.shipped_components).toBe('none');
      expect(step9Params).not.toHaveProperty('variant');
      expect(step9Params?.study_suite_digest).toBe(SUITE_DIGEST);
      expect(step9Params?.n_concurrent).toBe(3);
      const byoSpec = (step9Params?.arms ?? []).find((a: EvalArmSpec) => a.name === 'byo-factory');
      if (baselineOnly) expect(step9Params?.arms).toEqual([]);
      else expect(byoSpec?.command_pip_find_links).toBe(WHEELHOUSE_DIR);

      // Confirm stays disabled until unknown-cost ack checkbox is checked
      expect(isDisabled(byTestId(app.container, 'step9-confirm-btn'))).toBe(true);
      await setChecked(byTestId(app.container, 'step9-ack-unknown-cost'), true);
      await flush(4);
      expect(isDisabled(byTestId(app.container, 'step9-confirm-btn'))).toBe(false);

      await clickNode(byTestId(app.container, 'step9-confirm-btn'));
      await flush(10);
      expect(byTestId(app.container, 'step9-confirmed')?.textContent).toContain('9201');

      // =====================================================================
      // 10. STEP 10 READOUT (all 4 states + "Estimated list cost") + reload
      // =====================================================================
      // State 1: unavailable
      server.setReadoutResponse({
        state: 'unavailable',
        studyId: 'journey-sql-v1',
        reason: 'Results warehouse not connected.',
      });
      await clickNode(byTestId(app.container, 'studio-step-btn-10'));
      await flush(10);
      expect(byTestId(app.container, 'study-readout-unavailable')).toBeTruthy();

      // State 2: query_failed + Retry
      server.setReadoutResponse({
        state: 'query_failed',
        studyId: 'journey-sql-v1',
        reason: 'Warehouse timeout querying harbor_gate_results',
      });
      await reloadAtStep(10);
      expect(byTestId(app.container, 'study-readout-query-failed')).toBeTruthy();
      expect(byTestId(app.container, 'study-readout-retry-btn')).toBeTruthy();

      // State 3: confirmed_empty (clicking Retry transitions cleanly)
      server.setReadoutResponse({ state: 'confirmed_empty', studyId: 'journey-sql-v1' });
      await clickNode(byTestId(app.container, 'study-readout-retry-btn'));
      await flush(10);
      expect(byTestId(app.container, 'study-readout-confirmed-empty')).toBeTruthy();

      if (baselineOnly) {
        const baselineResponse: StudyReadoutResponse = {
          state: 'partial',
          studyId: 'journey-sql-v1',
          runs: [
            {
              runId: 'job-9201',
              comparison: 'job-9201',
              verdict: 'no_baseline',
              costUsd: null,
              originalReference: true,
              referenceMetrics: [{ name: 'sql_pass_rate', mean: 0.625, observed: 3, eligible: 4 }],
              evidence: {
                arm: 'current',
                revision: server.getLatestStudy()!.revision_num,
                suiteDigest: SUITE_DIGEST,
                runtimeDigest: 'e'.repeat(64),
                passRate: 0.5,
                baselineRate: null,
                delta: null,
                low: null,
                high: null,
                tasks: [{ name: 'sql-merge-rollback', checksum: 'd'.repeat(64), metrics: ['sql_pass_rate'] }],
              },
            },
          ],
        };
        server.setReadoutResponse(baselineResponse);
        await reloadAtStep(10);
        const summary = byTestId(app.container, 'baseline-summary')?.textContent;
        expect(summary).toContain('50.0% mean task pass rate');
        expect(summary).toContain('0.625 fraction');
        expect(summary).toContain('3/4 eligible trials');
        expect(summary).toContain('partial coverage');
        expect(summary).not.toMatch(/percentage points|Better|Safe/);
        const replacement = baselineResponse.runs[0];
        delete replacement.originalReference;
        replacement.referenceAfterExclusion = true;
        replacement.verdict = 'measured';
        baselineResponse.runs.push({ runId: 'job-9100', comparison: 'job-9100', verdict: 'incomplete', costUsd: null });
        server.setReadoutResponse(baselineResponse);
        await reloadAtStep(10);
        expect(byTestId(app.container, 'baseline-summary')?.textContent).toContain('An earlier run is unavailable');
        expect(byTestId(app.container, 'baseline-summary')?.textContent).not.toContain('Original reference');
        return;
      }
      // State 4: partial with priced + null costUsd ("Estimated list cost" + "Cost unavailable or suppressed") + reload
      // Separate per-arm runIds (job-9201-<arm>) with shared comparison ID job-9201 (matching server/study-readout.ts)
      server.setReadoutResponse({
        state: 'partial',
        studyId: 'journey-sql-v1',
        runs: [
          { runId: 'job-9201-candidate-skill', comparison: 'job-9201', verdict: 'better', costUsd: 2.35 },
          { runId: 'job-9201-byo-factory', comparison: 'job-9201', verdict: 'inconclusive', costUsd: null },
        ],
      });
      await reloadAtStep(10);
      const partialNode = byTestId(app.container, 'study-readout-partial');
      expect(partialNode).toBeTruthy();
      const partialText = partialNode?.textContent ?? '';
      expect(partialText).toContain('Estimated list cost');
      expect(partialText).toContain('$2.35');
      expect(partialText).toContain('Cost unavailable or suppressed');
      expect(partialText).not.toContain('$0.00');
      expect(partialText).not.toMatch(/settled cost|\bROI\b/i);
    } finally {
      app.unmount();
    }
  }
});
