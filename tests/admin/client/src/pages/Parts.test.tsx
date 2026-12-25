import fs from 'node:fs';
import path from 'node:path';
import { act, type ReactNode } from 'react';
import { MemoryRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const jsonFixtures = new Map<string, { loading: boolean; error: string | null; data: unknown }>();
const swrFixtures = new Map<
  string,
  { data: unknown; loading: boolean; warming: boolean; refreshing: boolean; asOf: string | null; error: string | null }
>();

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
    asChild,
    ...rest
  }: {
    children?: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    asChild?: boolean;
    [k: string]: unknown;
  }) =>
    asChild ? (
      <span>{children}</span>
    ) : (
      <button
        type="button"
        disabled={Boolean(disabled)}
        role={typeof rest.role === 'string' ? rest.role : undefined}
        aria-selected={typeof rest['aria-selected'] === 'boolean' ? rest['aria-selected'] : undefined}
        aria-label={typeof rest['aria-label'] === 'string' ? rest['aria-label'] : undefined}
        data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
        data-variant={typeof rest.variant === 'string' ? rest.variant : 'default'}
        onClick={onClick}
      >
        {children}
      </button>
    ),
  Card: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardAction: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Checkbox: ({ checked, onCheckedChange }: { checked?: boolean; onCheckedChange?: (v: boolean) => void }) => (
    <input type="checkbox" checked={Boolean(checked)} onChange={() => onCheckedChange?.(!checked)} />
  ),
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenu: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children?: ReactNode; onSelect?: () => void }) => (
    <button type="button" onClick={onSelect}>
      {children}
    </button>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Empty: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  EmptyDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  EmptyHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  EmptyTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Popover: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div role="dialog">{children}</div> : null,
  SheetContent: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}>{children}</div>
  ),
  SheetDescription: ({ asChild, children }: { asChild?: boolean; children?: ReactNode }) =>
    asChild ? <>{children}</> : <div>{children}</div>,
  SheetHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Input: ({
    value,
    onChange,
    id,
    placeholder,
  }: {
    value?: string;
    onChange?: (e: unknown) => void;
    id?: string;
    placeholder?: string;
  }) => <input id={id} placeholder={placeholder} value={value ?? ''} onChange={onChange as never} />,
  Label: ({ children, htmlFor }: { children?: ReactNode; htmlFor?: string }) => (
    <label htmlFor={htmlFor}>{children}</label>
  ),
  Select: ({ children, value }: { children?: ReactNode; value?: string }) => <div data-value={value}>{children}</div>,
  SelectContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SelectValue: ({ placeholder }: { placeholder?: string }) => <span>{placeholder ?? ''}</span>,
  Skeleton: () => <div>Loading…</div>,
  Table: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <table
      className={typeof rest.className === 'string' ? rest.className : undefined}
      data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
    >
      {children}
    </table>
  ),
  TableBody: ({ children }: { children?: ReactNode }) => <tbody>{children}</tbody>,
  TableCell: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <td
      className={typeof rest.className === 'string' ? rest.className : undefined}
      data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
    >
      {children}
    </td>
  ),
  TableHead: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <th
      className={typeof rest.className === 'string' ? rest.className : undefined}
      data-testid={typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined}
    >
      {children}
    </th>
  ),
  TableHeader: ({ children }: { children?: ReactNode }) => <thead>{children}</thead>,
  TableRow: ({
    children,
    onClick,
    className,
    ...rest
  }: {
    children?: ReactNode;
    onClick?: (e: unknown) => void;
    className?: string;
    [k: string]: unknown;
  }) => (
    <tr
      className={className}
      data-selected={typeof rest['data-selected'] === 'string' ? rest['data-selected'] : undefined}
      onClick={onClick as never}
    >
      {children}
    </tr>
  ),
  Tabs: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TabsContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TabsList: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TabsTrigger: ({ children }: { children?: ReactNode }) => <button type="button">{children}</button>,
  Textarea: ({ value, onChange, id }: { value?: string; onChange?: (e: unknown) => void; id?: string }) => (
    <textarea id={id} value={value ?? ''} onChange={onChange as never} />
  ),
  Tooltip: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TooltipContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TooltipProvider: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  TooltipTrigger: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock('@/lib/kit', () => ({
  useKit: () => ({
    catalog: 'cap_cat',
    kitFolder: '/Workspace/kit',
    target: 'prod',
    probeAppId: 'probe-1',
    workspaceUrl: 'https://workspace.example.invalid',
    user: 'alice@example.com',
  }),
  useCatalogParams: () => ({ catalog: 'cap_cat' }),
  useJson: (urlPath: string) => {
    if (jsonFixtures.has(urlPath)) return jsonFixtures.get(urlPath)!;
    for (const [k, v] of jsonFixtures.entries()) {
      if (urlPath.startsWith(k)) return v;
    }
    return { loading: false, error: null, data: null };
  },
}));

vi.mock('@/lib/swr-query', () => ({
  useSwrAnalyticsQuery: (name: string) =>
    swrFixtures.get(name) ?? {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    },
}));

import { VisibleUnicodeText } from '@/components/QuickEditDraftDialog';
import { installTestDom, mountReact } from '../lib/test-dom';
import {
  CODEX_MCP_SANDBOX_WARNING,
  CONFIG_ACCESS_SOURCE_LABEL,
  DRIFT_BADGE_LABEL,
  RULE_204_FALLBACK_WARNING,
  UPGRADE_NOT_FINISHED_NOTE,
  formatFallbackCompatibilityAckLabel,
  type PartsCoverageResponse,
  type PartsOverviewResponse,
} from '@app/shared/parts-types';
import { BenchmarksPage } from '@/pages/Benchmarks';
import { PartsPage } from '@/pages/Parts';

interface DomLike {
  nodeType: number;
  tagName?: string;
  textContent?: string;
  childNodes?: DomLike[];
  getAttribute?: (name: string) => string | null;
}

function findElements(root: DomLike, pred: (el: DomLike) => boolean): DomLike[] {
  const out: DomLike[] = [];
  const walk = (n: DomLike) => {
    if (n.nodeType === 1 && pred(n)) out.push(n);
    for (const c of n.childNodes ?? []) walk(c);
  };
  walk(root);
  return out;
}

function byTestId(root: DomLike, id: string): DomLike | null {
  return findElements(root, (el) => el.getAttribute?.('data-testid') === id)[0] ?? null;
}

function findButton(root: DomLike, textSubstring: string): DomLike {
  const hit = findElements(
    root,
    (el) => el.tagName === 'BUTTON' && (el.textContent ?? '').trim().includes(textSubstring)
  )[0];
  if (!hit) throw new Error(`Button containing "${textSubstring}" not found in "${root.textContent}"`);
  return hit;
}

function clickEl(el: DomLike): void {
  const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
  const props = entry ? (entry[1] as { onClick?: (e: unknown) => void; disabled?: boolean }) : undefined;
  if (!props || props.disabled || typeof props.onClick !== 'function') {
    throw new Error(`Element <${el.tagName}> ("${el.textContent}") has no enabled onClick`);
  }
  act(() => {
    props.onClick!({ preventDefault: () => {}, stopPropagation: () => {} });
  });
}

function changeInputValue(el: DomLike, value: string): void {
  const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
  const props = entry ? (entry[1] as { onChange?: (e: unknown) => void }) : undefined;
  if (!props || typeof props.onChange !== 'function') {
    throw new Error(`Element <${el.tagName}> has no React onChange handler`);
  }
  act(() => {
    props.onChange!({ target: { value } });
  });
}

function makeFreshInstallOverview(overrides?: Partial<PartsOverviewResponse>): PartsOverviewResponse {
  const baseRow = (shortName: string, primary: string, fallback: string) => ({
    shortName,
    fqn: `cap_cat.cap_gateway.${shortName}`,
    isBaseService: true,
    isAdminOnly: false,
    killed: false,
    listedInHarnesses: shortName === 'coding_codex' ? ['CODING_AGENT_CODEX'] : ['CODING_AGENT_CLAUDE_CODE'],
    live: {
      name: `cap_cat.cap_gateway.${shortName}`,
      owner: 'cap-owners',
      comment: null,
      destinations: [primary],
      fallbacks: [fallback],
      rateLimits: [{ key: 'USER_DEFAULT', principal: null, requests: '60', period: 'MINUTE' }],
      apiTypes: shortName === 'coding_codex' ? ['codex/v1/responses'] : ['anthropic/v1/messages'],
      capabilities: [],
      callers: [{ principal: 'devs-group', privilege: 'EXECUTE', inheritedFrom: null }],
      error: null,
    },
    pricingDestinationModel: primary,
    repo: {
      present: true,
      destinations: [primary],
      fallbacks: [fallback],
      sourceFile: 'bundles/core/resources/model_services.yml',
    },
    hasDrift: false,
    driftSummary: null,
    healthStatus: 'live' as const,
  });

  return {
    catalog: 'cap_cat',
    target: 'prod',
    workspaceUrl: 'https://workspace.example.invalid',
    installedDigest: 'b'.repeat(64),
    baseRelease: 'a'.repeat(64),
    upgradeNote: null,
    models: {
      rows: [
        baseRow('coding_default', 'system.ai.databricks-claude-sonnet-5-5', 'system.ai.databricks-claude-sonnet-5'),
        baseRow('coding_fast', 'system.ai.databricks-claude-haiku-5-5', 'system.ai.databricks-claude-sonnet-5'),
        baseRow('coding_codex', 'system.ai.databricks-gpt-6-2-sol', 'system.ai.databricks-gpt-6-1-sol'),
      ],
      principals: {},
      foundationModels: [],
      foundationModelsFallbackReason:
        'Live system.ai catalog listing is unavailable (403); enter any pay-per-token system.ai.<model> FQN directly.',
      upgradeNote: null,
    },
    mcp: {
      rows: [],
      systemAiFallbackReason: null,
      upgradeNote: null,
      whoCanUse: {
        sourceLabel: CONFIG_ACCESS_SOURCE_LABEL,
        modelServiceUsers: ['devs-group'],
        probeClientId: 'probe-1',
        mcpGrantPolicies: [],
      },
    },
    skills: {
      rows: [],
      skillsGrantMissing: false,
      upgradeNote: null,
      whoCanUse: {
        sourceLabel: CONFIG_ACCESS_SOURCE_LABEL,
        stableReaders: ['devs-group', 'probe-1'],
        betaReaders: ['devs-group', 'probe-1'],
        probeClientId: 'probe-1',
      },
    },
    harnesses: {
      defaultAgent: 'CODING_AGENT_CLAUDE_CODE',
      specVersion: '1',
      updateTime: '2026-12-01T00:00:00Z',
      enabledAgents: [
        {
          agent: 'CODING_AGENT_CLAUDE_CODE',
          isDefault: true,
          modelServices: ['cap_cat.cap_gateway.coding_default', 'cap_cat.cap_gateway.coding_fast'],
          defaultModels: { default_model: 'cap_cat.cap_gateway.coding_default' },
          smartRoutingEnabled: null,
          tracingEnabled: true,
          httpHeaderKeys: [],
          hasNativeSettings: false,
        },
        {
          agent: 'CODING_AGENT_CODEX',
          isDefault: false,
          modelServices: ['cap_cat.cap_gateway.coding_codex'],
          defaultModels: { model: 'cap_cat.cap_gateway.coding_codex' },
          smartRoutingEnabled: null,
          tracingEnabled: null,
          httpHeaderKeys: [],
          hasNativeSettings: false,
        },
      ],
      policyTiers: [],
      clientPins: {
        claudeCode: '2.1.0',
        codex: '0.166.0',
        databricksCli: '0.250.0',
        ugTag: 'v0.9.0',
        ugCommit: null,
      },
      tracing: {
        traceTableConfigured: true,
        rowFilterConfigured: false,
        traceViewDays: 30,
      },
      evalSuite: 'envs/prod/suites/own-work.yaml',
      allowEvalLaunch: false,
      regressionJobId: '4401',
      codexJobId: '4402',
    },
    ...overrides,
  };
}

const EMPTY_COVERAGE: PartsCoverageResponse = {
  windowDays: 30,
  totalTrials30d: 0,
  skills: {},
  mcpServers: {},
  harnesses: {},
  upgradeNote: null,
};

describe('PartsPage (/parts) — fresh install, drift badge, zero-token form, Measure modal, rollback <U+XXXX>, and /models redirect', () => {
  let dom: ReturnType<typeof installTestDom>;
  let fetchCalls: Array<{ url: string; init?: RequestInit }>;

  beforeEach(() => {
    jsonFixtures.clear();
    swrFixtures.clear();
    fetchCalls = [];
    dom = installTestDom();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        fetchCalls.push({ url, init });
        if (url.startsWith('/api/cc/benchmarks/cost-preview')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                preview: {
                  known: false,
                  estimated_median_usd: null,
                  estimated_p75_usd: null,
                  display: 'unknown',
                  reason: 'no list price in prices.yaml',
                },
                previewDigest: 'dig-1',
              }),
          });
        }
        if (url.startsWith('/api/cc/parts/history')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                partKind: 'model_service',
                partName: 'coding_default',
                currentDigest: 'b'.repeat(64),
                entries: [
                  {
                    changeId: 'chg-prev-1',
                    treeInputs: 'c'.repeat(64),
                    baseInputs: 'e'.repeat(64),
                    treeRelease: 'a'.repeat(64),
                    approvedBy: 'alice@example.com',
                    approvedAt: '2026-11-30T10:00:00Z',
                    note: 'Prior release\u200B\uF8FF',
                    isCurrent: false,
                    snapshotReadable: true,
                    differsFromCurrent: true,
                    partSummary: 'coding_default: system.ai.databricks-claude-sonnet-5-5',
                    hasInvisibleUnicode: true,
                  },
                ],
                upgradeNote: null,
              }),
          });
        }
        if (url === '/api/cc/draft/quick-preview') {
          const rawBody = typeof init?.body === 'string' ? init.body : '{}';
          const parsedBody = JSON.parse(rawBody) as Record<string, unknown>;
          const cid = typeof parsedBody.changeId === 'string' ? parsedBody.changeId : 'chg-1';
          const svc = typeof parsedBody.serviceName === 'string' ? parsedBody.serviceName : 'svc';
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                proposalToken: 'tok_signed_1',
                action: parsedBody.kind === 'rollback_part' ? 'rollback_part' : 'add_model_service',
                changeId: cid,
                summary:
                  parsedBody.kind === 'rollback_part'
                    ? 'Roll back model_service\u200B\uF8FF'
                    : `Add org model service '${svc}'`,
                touchesAccess: true,
                params: parsedBody,
                diffLines: [
                  {
                    file: 'bundles/core/resources/model_services_prod.yml',
                    path: 'targets.kit.resources.model_services.coding_default',
                    op: 'set',
                    oldValue: 'opus',
                    newValue: 'sonnet\u200B\uF8FF',
                    accessImpact: false,
                  },
                ],
                warnings: [RULE_204_FALLBACK_WARNING],
                hasInvisibleUnicode: parsedBody.kind === 'rollback_part',
                expiresAt: '2026-12-01T02:00:00Z',
              }),
          });
        }
        if (url === '/api/cc/draft/quick-confirm') {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                runId: 9101,
                changeId: 'chg-1',
                url: 'https://example.invalid/#job/1/run/9101',
                changeUrl: '/change-sets/chg-1',
              }),
          });
        }
        if (url.startsWith('/api/cc/draft/runs/')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                runId: 9101,
                lifeCycleState: 'TERMINATED',
                resultState: 'SUCCESS',
                stateMessage: '',
                steps: [],
              }),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      })
    );
  });

  afterEach(() => {
    dom.cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('fresh install, no data: renders all 4 tabs cleanly (3 base model services, 0 MCPs, 0 skills, 0 approvals, allow_eval_launch=false) and preserves data-tour="models"', () => {
    jsonFixtures.set('/api/cc/parts', {
      loading: false,
      error: null,
      data: makeFreshInstallOverview(),
    });
    jsonFixtures.set('/api/cc/parts/coverage', {
      loading: false,
      error: null,
      data: EMPTY_COVERAGE,
    });

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    // Preserves M2 data-tour="models" target
    const tourTargets = findElements(dom.container, (el) => el.getAttribute?.('data-tour') === 'models');
    expect(tourTargets).toHaveLength(1);

    // Tab 1 — Models: 3 base model services, zero drift badges
    expect(dom.container.textContent).toContain('coding_default');
    expect(dom.container.textContent).toContain('coding_fast');
    expect(dom.container.textContent).toContain('coding_codex');
    expect(dom.container.textContent).toContain('gpt-6-2-sol, then gpt-6-1-sol');
    expect(dom.container.textContent).not.toContain(DRIFT_BADGE_LABEL);

    // Tab 2 — Tools: 0 MCP services empty state + guided setup CTA
    clickEl(findButton(dom.container, 'Tools'));
    expect(dom.container.textContent).toContain('No MCP services configured yet on this install');
    expect(dom.container.textContent).toContain('Open guided UC MCP setup');

    // Tab 3 — Skills: 0 custom skills empty state
    clickEl(findButton(dom.container, 'Skills'));
    expect(dom.container.textContent).toContain('No skills published yet');
    expect(dom.container.textContent).toContain('skills/<name>/v1/<name>/SKILL.md');

    // Tab 4 — Policy: Claude Code, Codex, client pins, standard tier, Disabled (allow_eval_launch=false)
    clickEl(findButton(dom.container, 'Policy'));
    expect(dom.container.textContent).toContain('2.1.0');
    expect(dom.container.textContent).toContain('0.166.0');
    expect(dom.container.textContent).toContain('standard (default)');
    expect(dom.container.textContent).toContain('Disabled (allow_eval_launch=false)');
    expect(dom.container.textContent).toContain('Tracing: On');
    expect(dom.container.textContent).toContain('Tracing: Off (not set)');
    const mlflowStatus = byTestId(dom.container, 'mlflow-plugin-tier-status');
    expect(mlflowStatus?.textContent).toContain('Off');
    expect(mlflowStatus?.textContent).toContain('Separate-storage only; off by default.');
    expect(byTestId(dom.container, 'tracing-double-storage-warning')).toBeNull();
    // N: where it's off, the page says how to turn it on, and the manual way shows even without the assistant.
    const pointer = byTestId(dom.container, 'eval-launch-off-pointer');
    expect(pointer?.textContent).toContain('bundles.admin.allow_eval_launch');
    expect(pointer?.textContent).toContain('cap-draft-change');
    expect(byTestId(dom.container, 'eval-launch-off-ask-assistant')).toBeNull();

    mounted.unmount();
  });

  it.each([true, false])('distinguishes explicit transcript unavailability (%s) from missing config', (unavailable) => {
    const overview = makeFreshInstallOverview();
    overview.harnesses.tracing = {
      ...overview.harnesses.tracing,
      traceTableConfigured: false,
      ...(unavailable && { traceTableUnavailable: true }),
    };
    overview.skills.rows.push({
      skillName: 'release-notes',
      version: 'v1',
      channel: 'stable',
      fqn: 'cap_cat.cap_skills_stable.release-notes-v1',
      inConfig: true,
      inRepoOverlay: true,
      livePresent: true,
      finalizeTime: '2026-12-01T00:00:00Z',
      owner: null,
      description: null,
      driftStatus: 'in_sync',
    });
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: overview });
    const mounted = mountReact(
      <MemoryRouter initialEntries={['/catalog?tab=harnesses']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );
    expect(dom.container.textContent).toContain(unavailable ? 'Trace table:Unavailable' : 'Trace table:Not configured');
    expect(dom.container.textContent).toContain('Tracing: On');
    expect(dom.container.textContent.includes('cannot read Unity Gateway transcripts')).toBe(unavailable);
    if (unavailable) expect(dom.container.textContent).toContain('usage and cost');
    clickEl(findButton(dom.container, 'Skills'));
    const href = unavailable ? '/evals?view=studio' : '/benchmarks?part=skill%3Arelease-notes';
    expect(findElements(dom.container, (el) => el.getAttribute?.('href') === href)).toHaveLength(1);
    mounted.unmount();
  });

  it('TR1: shows double-storage warning when Claude Code Unity Gateway tracing and the MLflow plugin tier are both on, and hides it when only Codex tracing is on', () => {
    const overview = makeFreshInstallOverview();
    jsonFixtures.set('/api/cc/parts', {
      loading: false,
      error: null,
      data: {
        ...overview,
        harnesses: {
          ...overview.harnesses,
          tracing: {
            ...overview.harnesses.tracing,
            mlflowPluginTierEnabled: true,
            traceWritersCount: 1,
          },
        },
      },
    });
    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );
    clickEl(findButton(dom.container, 'Policy'));
    expect(byTestId(dom.container, 'mlflow-plugin-tier-status')?.textContent).toContain('On');
    const warn = byTestId(dom.container, 'tracing-double-storage-warning');
    expect(warn?.textContent).toContain('Claude Code sessions may be stored twice');
    expect(warn?.textContent).toContain('separate table');
    mounted.unmount();

    // Negative case (R1): Codex tracing on + Claude Code tracing unset + MLflow plugin tier on -> no double-storage warning.
    const codexOnly = makeFreshInstallOverview();
    codexOnly.harnesses.enabledAgents = codexOnly.harnesses.enabledAgents.map((a) => ({
      ...a,
      tracingEnabled: a.agent === 'CODING_AGENT_CODEX' ? true : null,
    }));
    codexOnly.harnesses.tracing = {
      ...codexOnly.harnesses.tracing,
      mlflowPluginTierEnabled: true,
      traceWritersCount: 1,
    };
    jsonFixtures.set('/api/cc/parts', {
      loading: false,
      error: null,
      data: codexOnly,
    });
    const mountedCodexOnly = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );
    clickEl(findButton(dom.container, 'Policy'));
    expect(byTestId(dom.container, 'mlflow-plugin-tier-status')?.textContent).toContain('On');
    expect(byTestId(dom.container, 'tracing-double-storage-warning')).toBeNull();
    mountedCodexOnly.unmount();
  });

  it('shows no turn-it-on pointer on Policy when in-app eval launch is on', () => {
    const overview = makeFreshInstallOverview();
    jsonFixtures.set('/api/cc/parts', {
      loading: false,
      error: null,
      data: { ...overview, harnesses: { ...overview.harnesses, allowEvalLaunch: true } },
    });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });
    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );
    clickEl(findButton(dom.container, 'Policy'));
    expect(dom.container.textContent).toContain('In-app eval launch:');
    expect(dom.container.textContent).toContain('Enabled');
    expect(byTestId(dom.container, 'eval-launch-off-pointer')).toBeNull();
    mounted.unmount();
  });

  it('shows "Not available until the upgrade finishes" on Skills tab when cap_skills_* SP grants are missing (M17 Risk #1)', () => {
    const overview = makeFreshInstallOverview({
      skills: {
        rows: [],
        skillsGrantMissing: true,
        upgradeNote: UPGRADE_NOT_FINISHED_NOTE,
      },
    });
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: overview });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts?tab=skills']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    expect(dom.container.textContent).toContain(UPGRADE_NOT_FINISHED_NOTE);
    mounted.unmount();
  });

  it('displays explicit "Drift (live differs from repo)" badge on coding_default Opus-vs-Sonnet drift and queries cost preview with LIVE Opus destination', async () => {
    const overview = makeFreshInstallOverview();
    overview.models.rows[0] = {
      ...overview.models.rows[0],
      live: {
        ...overview.models.rows[0].live!,
        destinations: ['system.ai.databricks-claude-opus-4-6'],
      },
      pricingDestinationModel: 'system.ai.databricks-claude-opus-4-6',
      hasDrift: true,
      driftSummary:
        'live primary [system.ai.databricks-claude-opus-4-6] != repo [system.ai.databricks-claude-sonnet-5-5]',
    };
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: overview });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    expect(dom.container.textContent).toContain(DRIFT_BADGE_LABEL);
    expect(dom.container.textContent).toContain('system.ai.databricks-claude-opus-4-6');
    expect(byTestId(dom.container, 'models-health-summary')?.textContent).toContain('1 of 3 need attention');

    // Click "Measure a change to this model" on coding_default -> cost-preview MUST query LIVE Opus, never repo Sonnet!
    await act(async () => {
      clickEl(findButton(dom.container, 'Measure a change to this model'));
      await Promise.resolve();
    });

    const costUrls = fetchCalls
      .filter((c) => c.url.startsWith('/api/cc/benchmarks/cost-preview'))
      .map((c) => decodeURIComponent(c.url));
    expect(costUrls.length).toBeGreaterThan(0);
    expect(costUrls.every((u) => u.includes('system.ai.databricks-claude-opus-4-6'))).toBe(true);
    expect(costUrls.some((u) => u.includes('claude-sonnet-5-5'))).toBe(false);

    // Since allowEvalLaunch is false on fresh install, guardrail refusal + 1-click CLI fallback is shown AND Propose button is disabled (T7!):
    expect(dom.container.textContent).toContain('allow_eval_launch is "false"');
    expect(dom.container.textContent).toContain('databricks jobs run-now --json');
    const fallback = byTestId(dom.container, 'measure-guardrail-fallback');
    expect(fallback && byTestId(fallback, 'eval-launch-off-pointer')).not.toBeNull();
    const proposeBtn = findButton(dom.container, 'Propose 2-arm evaluation');
    const proposeProps = Object.entries(proposeBtn).find(([k]) => k.startsWith('__reactProps$'))?.[1] as
      | { disabled?: boolean }
      | undefined;
    expect(proposeProps?.disabled).toBe(true);

    mounted.unmount();
  });

  it('renders Zero-Token "Add model service" form with typed FQN fallback, Rule #204 explicit acknowledgement checkbox disabling submit & confirm until checked, and opens signed confirm card', async () => {
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: makeFreshInstallOverview() });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    // Open Add model dialog (replaces inline explainer card per kit §9.3)
    clickEl(findButton(dom.container, 'Add model'));
    expect(dom.container.textContent).toContain(RULE_204_FALLBACK_WARNING);
    expect(dom.container.textContent).toContain('Typed FQN mode active');

    const svcInput = findElements(
      dom.container,
      (el) => el.tagName === 'INPUT' && el.getAttribute?.('aria-label') === 'New model service name'
    )[0];
    const primaryInput = findElements(
      dom.container,
      (el) => el.tagName === 'INPUT' && el.getAttribute?.('aria-label') === 'Primary model FQN'
    )[0];
    const fallbackInput = findElements(
      dom.container,
      (el) => el.tagName === 'INPUT' && el.getAttribute?.('aria-label') === 'Fallback model FQN'
    )[0];

    // Refuses reserved cap_assistant
    changeInputValue(svcInput, 'cap_assistant');
    expect(dom.container.textContent).toContain('cap_assistant is reserved');

    // Enter valid new candidate service + primary + fallback -> submit MUST be disabled until explicit Rule #204 checkbox is checked!
    changeInputValue(svcInput, 'coding_sonnet_next');
    changeInputValue(primaryInput, 'system.ai.databricks-claude-sonnet-5-5');
    changeInputValue(fallbackInput, 'system.ai.databricks-claude-sonnet-5');

    const expectedAckText = formatFallbackCompatibilityAckLabel(
      'system.ai.databricks-claude-sonnet-5',
      'system.ai.databricks-claude-sonnet-5-5'
    );
    expect(dom.container.textContent).toContain(expectedAckText);

    const isBtnDisabled = (btn: DomLike) =>
      Boolean(
        (Object.entries(btn).find(([k]) => k.startsWith('__reactProps$'))?.[1] as { disabled?: boolean } | undefined)
          ?.disabled
      );

    expect(isBtnDisabled(findButton(dom.container, 'Preview & open confirm card'))).toBe(true);

    // Check the Rule #204 fallback compatibility checkbox in the form:
    const formAckCheckbox = findElements(
      dom.container,
      (el) => el.tagName === 'INPUT' && el.getAttribute?.('aria-label') === 'Fallback compatibility acknowledgement'
    )[0];
    expect(formAckCheckbox).toBeDefined();
    act(() => {
      const cbProps = Object.entries(formAckCheckbox).find(([k]) => k.startsWith('__reactProps$'))?.[1] as {
        onChange?: (e: unknown) => void;
      };
      cbProps.onChange!({ target: { checked: true } });
    });
    expect(isBtnDisabled(findButton(dom.container, 'Preview & open confirm card'))).toBe(false);

    await act(async () => {
      clickEl(findButton(dom.container, 'Preview & open confirm card'));
      await Promise.resolve();
    });

    const previewCall = fetchCalls.find((c) => c.url === '/api/cc/draft/quick-preview');
    expect(previewCall).toBeDefined();
    const previewBody = typeof previewCall!.init?.body === 'string' ? previewCall!.init.body : '{}';
    expect(JSON.parse(previewBody)).toMatchObject({
      kind: 'add_model_service',
      serviceName: 'coding_sonnet_next',
      primaryModel: 'system.ai.databricks-claude-sonnet-5-5',
      fallbackModel: 'system.ai.databricks-claude-sonnet-5',
      acknowledgedFallbackCompatibility: true,
      addToExtraModelServices: true,
      addToClaudeModels: false,
      addToCodexModels: false,
    });
    expect(dom.container.textContent).toContain('Confirm & Draft');

    // Confirm & Draft button starts disabled until the confirmation card's fallback compatibility checkbox is checked!
    expect(isBtnDisabled(findButton(dom.container, 'Confirm & Draft'))).toBe(true);
    const confirmAckCheckbox = findElements(
      dom.container,
      (el) =>
        el.tagName === 'INPUT' && el.getAttribute?.('aria-label') === 'Confirm fallback compatibility acknowledgement'
    )[0];
    expect(confirmAckCheckbox).toBeDefined();
    act(() => {
      const cbProps = Object.entries(confirmAckCheckbox).find(([k]) => k.startsWith('__reactProps$'))?.[1] as {
        onChange?: (e: unknown) => void;
      };
      cbProps.onChange!({ target: { checked: true } });
    });
    expect(isBtnDisabled(findButton(dom.container, 'Confirm & Draft'))).toBe(false);

    await act(async () => {
      clickEl(findButton(dom.container, 'Confirm & Draft'));
      await Promise.resolve();
    });
    const confirmCall = fetchCalls.find((c) => c.url === '/api/cc/draft/quick-confirm');
    expect(confirmCall).toBeDefined();
    expect(JSON.parse(typeof confirmCall!.init?.body === 'string' ? confirmCall!.init.body : '{}')).toEqual({
      proposalToken: 'tok_signed_1',
      acknowledgedFallbackCompatibility: true,
    });

    mounted.unmount();
  });

  it('shows Codex MCP Sandbox warning in MeasureCandidateModal and renders red <U+XXXX> tags on rollback confirm card', async () => {
    const overview = makeFreshInstallOverview({
      mcp: {
        rows: [
          {
            fqn: 'system.ai.databricks_docs',
            shortName: 'databricks_docs',
            status: 'live',
            owner: 'system',
            updateTime: null,
            sourceConnection: null,
            includeToolSelectors: [],
            isSystemAi: true,
            isExternalConnector: false,
            mdmNote: null,
          },
        ],
        systemAiFallbackReason: null,
        upgradeNote: null,
      },
    });
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: overview });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts?tab=mcp']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    // 0 custom tasks cover databricks_docs -> Measure modal shows /benchmarks?part=mcp:databricks_docs link + Codex MCP warning
    await act(async () => {
      clickEl(findButton(dom.container, 'Measure it first'));
      await Promise.resolve();
    });
    expect(dom.container.textContent).toContain('0 custom tasks declare coverage');
    expect(dom.container.textContent).toContain('/benchmarks?part=mcp%3Adatabricks_docs');

    const harnessSelect = findElements(
      dom.container,
      (el) => el.tagName === 'SELECT' && el.getAttribute?.('aria-label') === 'Evaluation Job harness'
    )[0];
    changeInputValue(harnessSelect, 'cap_harbor_codex');
    expect(dom.container.textContent).toContain(CODEX_MCP_SANDBOX_WARNING);

    clickEl(findButton(dom.container, 'Close'));

    // Switch to Models tab and open RollbackPartDialog -> preview rollback with invisible Unicode -> renders <U+200B> & <U+F8FF>
    clickEl(findButton(dom.container, 'Models'));
    await act(async () => {
      clickEl(findButton(dom.container, 'Roll back to an earlier version'));
      await Promise.resolve();
    });
    expect(dom.container.textContent).toContain('<U+200B>');
    expect(dom.container.textContent).toContain('<U+F8FF>');

    await act(async () => {
      clickEl(findButton(dom.container, 'Preview rollback diff'));
      await Promise.resolve();
    });
    const unicodeBadges = findElements(dom.container, (el) => Boolean(el.getAttribute?.('data-invisible-unicode')));
    expect(unicodeBadges.length).toBeGreaterThanOrEqual(2);
    expect(dom.container.textContent).toContain('Confirm & Draft Rollback');
    expect(dom.container.textContent).toContain(
      "Routing (primary/fallback) isn't rolled back; to change it, edit the service."
    );

    mounted.unmount();
  });

  it('redirects /models cleanly to /catalog?tab=models (pinned against navigation.ts + App.tsx) and pre-filters Benchmarks Step 1 sessions on ?part=skill:release-notes', () => {
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'client/src/App.tsx'), 'utf8');
    const navSrc = fs.readFileSync(path.resolve(process.cwd(), 'client/src/lib/navigation.ts'), 'utf8');
    expect(appSrc).toContain('OLD_ROUTE_REDIRECTS.map');
    expect(appSrc).toContain('<Navigate to={target} replace />');
    expect(navSrc).toContain("{ from: '/models', toPath: '/catalog', defaultParams: { tab: 'models' } }");

    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: makeFreshInstallOverview() });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });
    jsonFixtures.set('/api/cc/benchmarks/examples', {
      loading: false,
      error: null,
      data: { user: 'alice@example.com', examples: [], runs: [], problem: null },
    });
    jsonFixtures.set('/api/cc/benchmarks/sessions?n=0&part=skill%3Arelease-notes', {
      loading: false,
      error: null,
      data: {
        sessions: [
          {
            sourceKind: 'agent_turns',
            sessionId: 'sess-skill-rn-1',
            sourceRevision: 'b'.repeat(64),
            codingAgent: 'claude_code',
            model: 'system.ai.databricks-claude-sonnet-5-5',
            turns: 6,
            lastTime: '2026-12-01T00:00:00Z',
          },
        ],
        notes: [],
      },
    });

    function LocProbe() {
      const loc = useLocation();
      return <div data-testid="loc-probe">{`${loc.pathname}${loc.search}`}</div>;
    }

    const redirectMount = mountReact(
      <MemoryRouter initialEntries={['/models']}>
        <LocProbe />
        <Routes>
          <Route path="/catalog" element={<PartsPage />} />
          <Route path="/models" element={<Navigate to="/catalog?tab=models" replace />} />
        </Routes>
      </MemoryRouter>,
      dom.container
    );
    const probeEl = findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'loc-probe')[0];
    expect(probeEl?.textContent).toBe('/catalog?tab=models');
    expect(dom.container.textContent).toContain('Catalog');
    redirectMount.unmount();

    const benchMount = mountReact(
      <MemoryRouter initialEntries={['/benchmarks?part=skill:release-notes']}>
        <BenchmarksPage />
      </MemoryRouter>,
      dom.container
    );
    expect(dom.container.textContent).toContain('Pre-filtered workspace sessions using');
    expect(dom.container.textContent).toContain('skill:release-notes');
    expect(dom.container.textContent).toContain('sess-skill-rn-1');
    benchMount.unmount();
  });

  it('renders Unknown badges on failed live UC reads (never In sync or Config-only) and displays config-derived who-can-use ("per the kit\'s config") on MCP and Skills tabs', () => {
    const overview = makeFreshInstallOverview({
      models: {
        ...makeFreshInstallOverview().models,
        rows: [
          {
            ...makeFreshInstallOverview().models.rows[0],
            live: null,
            healthStatus: 'unknown',
          },
        ],
        upgradeNote: 'Could not read live Unity Catalog model services: INTERNAL_ERROR: 500',
      },
      mcp: {
        rows: [
          {
            fqn: 'cap_cat.cap_gateway.probe_mcp',
            shortName: 'probe_mcp',
            status: 'unknown',
            owner: null,
            updateTime: null,
            sourceConnection: null,
            includeToolSelectors: [],
            isSystemAi: false,
            isExternalConnector: false,
            mdmNote: null,
          },
        ],
        systemAiFallbackReason: null,
        upgradeNote: 'Could not list Unity Catalog MCP services: INTERNAL_ERROR: 500',
        whoCanUse: {
          sourceLabel: CONFIG_ACCESS_SOURCE_LABEL,
          modelServiceUsers: ['devs-group'],
          probeClientId: 'probe-1',
          mcpGrantPolicies: [
            {
              name: 'grant_approved_mcp',
              schema: 'cap_cat.cap_gateway',
              principals: ['mcp-users-group'],
              whenCondition: null,
            },
          ],
        },
      },
      skills: {
        rows: [
          {
            skillName: 'release-notes',
            version: 'v1',
            channel: 'stable',
            fqn: 'cap_cat.cap_skills_stable.release-notes-v1',
            inConfig: true,
            inRepoOverlay: false,
            livePresent: false,
            finalizeTime: null,
            owner: null,
            description: null,
            driftStatus: 'unknown',
          },
        ],
        skillsGrantMissing: false,
        upgradeNote: 'Could not read cap_cat.cap_skills_stable: INTERNAL_ERROR: 500',
        whoCanUse: {
          sourceLabel: CONFIG_ACCESS_SOURCE_LABEL,
          stableReaders: ['devs-group', 'probe-1'],
          betaReaders: ['beta-group', 'probe-1'],
          probeClientId: 'probe-1',
        },
      },
    });
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: overview });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    // Tab 1 (Models): renders Unknown badge, NEVER Config-only
    expect(dom.container.textContent).toContain('Unknown');
    expect(dom.container.textContent).not.toContain('Config-only');

    // Tab 2 (Tools): renders Unknown badge (NEVER Config-only) AND who-can-use "per the kit's config"
    clickEl(findButton(dom.container, 'Tools'));
    expect(dom.container.textContent).toContain('Unknown');
    expect(dom.container.textContent).not.toContain('Config-only');
    expect(dom.container.textContent).toContain(CONFIG_ACCESS_SOURCE_LABEL);
    expect(dom.container.textContent).toContain('devs-group');
    expect(dom.container.textContent).toContain('mcp-users-group');

    // Tab 3 (Skills): renders Unknown badge (NEVER In sync) AND who-can-use "per the kit's config"
    clickEl(findButton(dom.container, 'Skills'));
    expect(dom.container.textContent).toContain('Unknown');
    expect(dom.container.textContent).not.toContain('In sync');
    expect(dom.container.textContent).toContain(CONFIG_ACCESS_SOURCE_LABEL);
    expect(dom.container.textContent).toContain('devs-group');
    expect(dom.container.textContent).toContain('beta-group');

    mounted.unmount();
  });

  it('VisibleUnicodeText escapes Default_Ignorable-only (U+FE0F, U+034F, U+3164), Cf, Co, and Tag block code points as <U+XXXX>', () => {
    const tagA = String.fromCodePoint(0xe0041);
    const mounted = mountReact(
      <div>
        <VisibleUnicodeText text={`safe\uFE0F\u034F\u3164\u200B\u202E\uF8FF${tagA}end`} />
      </div>,
      dom.container
    );
    expect(dom.container.textContent).toBe('safe<U+FE0F><U+034F><U+3164><U+200B><U+202E><U+F8FF><U+E0041>end');
    mounted.unmount();
  });

  it('Kit §9.3 + M2-1: merges model services with 7-day usage into one table, puts non-kit endpoints behind "Show them", opens ModelDetailSheet on row click, and puts per-harness Edit settings under Policy with zero "·" joins', () => {
    const overview = makeFreshInstallOverview();
    overview.models.rows[0] = {
      ...overview.models.rows[0],
      live: {
        ...overview.models.rows[0].live!,
        rateLimits: [{ key: 'USER_DEFAULT', principal: null, requests: '60', period: 'MINUTE' }],
        callers: [{ principal: 'devs-group', privilege: 'EXECUTE', inheritedFrom: null }],
      },
    };
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: overview });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });
    swrFixtures.set('service_usage_7d', {
      data: [
        {
          service_name: 'cap_cat.cap_gateway.coding_default',
          requests: 1200,
          succeeded: 1188,
          throttled: 0,
          denied: 0,
          server_errors: 0,
          worst_daily_p95_ms: 47000,
          output_tokens: 100000,
          requesters: 12,
          list_cost: 42.5,
          currency_code: 'USD',
        },
        {
          service_name: 'cap_cat.cap_gateway.coding_codex',
          requests: 150,
          succeeded: 150,
          throttled: 0,
          denied: 0,
          server_errors: 0,
          worst_daily_p95_ms: 18500,
          output_tokens: 10000,
          requesters: 4,
          list_cost: null,
          currency_code: null,
        },
        {
          service_name: 'other_cat.team.custom_endpoint_a',
          requests: 300,
          succeeded: 295,
          throttled: 0,
          denied: 0,
          server_errors: 0,
          worst_daily_p95_ms: 9200,
          output_tokens: 5000,
          requesters: 3,
          list_cost: 12.0,
          currency_code: 'USD',
        },
        {
          service_name: 'other_cat.team.custom_endpoint_b',
          requests: 50,
          succeeded: 50,
          throttled: 0,
          denied: 0,
          server_errors: 0,
          worst_daily_p95_ms: 5100,
          output_tokens: 1000,
          requesters: 1,
          list_cost: 3.0,
          currency_code: 'USD',
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    // Models tab: single merged table (7 columns), healthy header summary, exception-only badges (no green "Live" badge on healthy rows), ≤ 1 navy button
    const modelsTab = byTestId(dom.container, 'parts-tab-models')!;
    expect(modelsTab).toBeDefined();
    expect(modelsTab.textContent).not.toContain('Model service use and cost, last 7 days');
    expect(byTestId(dom.container, 'models-health-summary')?.textContent).toContain(
      'All 3 are live and match the repo'
    );

    const modelsTable = byTestId(dom.container, 'models-services-table')!;
    expect(modelsTable).toBeDefined();
    const headers = findElements(modelsTable, (el) => el.tagName === 'TH').map((el) => (el.textContent ?? '').trim());
    expect(headers).toEqual(['Model service', 'Used by', 'Requests', 'Success', 'p95, worst day', 'Cost', 'Actions']);
    expect(modelsTable.textContent).toContain('claude-sonnet-5-5, then claude-sonnet-5');
    expect(modelsTable.textContent).toContain('47.0 s');
    expect(modelsTable.textContent).toContain('$42.50');
    // Unpriced codex traffic shows Unknown, never $0
    expect(modelsTable.textContent).toContain('Unknown');
    expect(modelsTable.textContent).not.toContain('$0');

    // Non-kit endpoints footer summary + Show them toggle
    const outsideSummary = byTestId(dom.container, 'outside-kit-endpoints-summary');
    expect(outsideSummary?.textContent).toContain('2 other endpoints were called outside the kit');
    expect(outsideSummary?.textContent).toContain('350 requests');
    expect(byTestId(dom.container, 'outside-kit-endpoints-table')).toBeNull();
    clickEl(byTestId(dom.container, 'toggle-outside-endpoints')!);
    const outsideTable = byTestId(dom.container, 'outside-kit-endpoints-table');
    expect(outsideTable?.textContent).toContain('custom_endpoint_a');
    expect(outsideTable?.textContent).toContain('custom_endpoint_b');

    // Clicking a model row opens ModelDetailSheet side panel
    const firstDataRow = findElements(modelsTable, (el) => el.tagName === 'TR')[1];
    clickEl(firstDataRow);
    const detailSheet = byTestId(dom.container, 'model-detail-sheet-coding_default');
    expect(detailSheet).not.toBeNull();
    expect(detailSheet?.textContent).toContain('Live routing matches the repo');
    expect(detailSheet?.textContent).toContain('47.0 s');

    // Navigate to Policy tab
    clickEl(findButton(dom.container, 'Policy'));
    const policyTab = byTestId(dom.container, 'parts-tab-harnesses')!;
    expect(policyTab).toBeDefined();

    // Fold-in #2: zero "·" fact joins on Policy tab
    expect(policyTab.textContent).not.toContain('·');

    // Fold-in #3: panel-wide "Edit harness settings" is gone; per-harness "Edit settings" opens preselected dialog with current settings
    expect(policyTab.textContent).not.toContain('Edit harness settings');
    expect(policyTab.textContent).toContain('Edit harnesses');
    expect(policyTab.textContent).toContain('Offer system.ai model');
    expect(policyTab.textContent).toContain('Edit models');
    expect(policyTab.textContent).toContain('Edit settings');
    expect(policyTab.textContent).toContain('Default agent');
    expect(policyTab.textContent).toContain('Static list');
    expect(policyTab.textContent).toContain('Model service policies & rate limits');
    expect(policyTab.textContent).toContain('Edit model access');
    expect(policyTab.textContent).toContain('60/minute user default');
    expect(policyTab.textContent).toContain('devs-group');

    clickEl(byTestId(policyTab, 'edit-harness-settings-CODING_AGENT_CLAUDE_CODE')!);
    expect(dom.container.textContent).toContain('Current settings for Claude Code');
    expect(dom.container.textContent).not.toContain('CODING_AGENT_CLAUDE_CODE');

    mounted.unmount();
  });

  it('N-4 + 390px overflow fix: wraps Tools and Skills tables in overflow-x-auto with zero sticky fixed-min-width columns and zero "·" joins', () => {
    const overview = makeFreshInstallOverview();
    overview.mcp.rows = [
      {
        fqn: 'prod_cat.mcp_tools.github_enterprise_issues_server',
        shortName: 'github_enterprise_issues_server',
        status: 'live',
        owner: 'platform-admins',
        sourceConnection: 'github_enterprise_oauth_connection',
        includeToolSelectors: ['list_issues', 'create_pull_request', 'get_file_contents'],
        mdmNote: null,
        updateTime: null,
        isSystemAi: false,
        isExternalConnector: false,
      },
    ];
    overview.skills.rows = [
      {
        fqn: 'prod_cat.cap_skills_stable.databricks_sql_optimizer',
        skillName: 'databricks_sql_optimizer',
        version: 'v3',
        channel: 'stable',
        driftStatus: 'in_sync',
        finalizeTime: '2026-12-01T12:00:00Z',
        description: 'Audits Databricks SQL queries and proposes indexless partition improvements.',
        inConfig: true,
        inRepoOverlay: true,
        livePresent: true,
        owner: 'platform-admins',
      },
    ];
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: overview });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });

    // 1. Tools tab layout check (single navy "Add tool" button in tab bar, no sticky min-w column, no "·" joins)
    const mountedMcp = mountReact(
      <MemoryRouter initialEntries={['/parts?tab=mcp']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );
    expect(byTestId(dom.container, 'catalog-add-tool-btn')?.textContent).toContain('Add tool');
    const mcpTab = byTestId(dom.container, 'parts-tab-mcp')!;
    expect(mcpTab).toBeDefined();
    expect(mcpTab.textContent).toContain('Kill MCP server');
    expect(mcpTab.textContent).not.toContain('·');

    const mcpTable = byTestId(mcpTab, 'mcp-services-table')!;
    expect(mcpTable).toBeDefined();
    const mcpActionsCell = byTestId(mcpTable, 'mcp-actions-cell-github_enterprise_issues_server')!;
    expect(mcpActionsCell.getAttribute?.('class') ?? '').not.toContain('sticky');
    expect(mcpActionsCell.getAttribute?.('class') ?? '').not.toContain('min-w-[');
    expect(
      findElements(mcpActionsCell, (el) => el.tagName === 'BUTTON').map((b) => (b.textContent ?? '').trim())
    ).toEqual(['Measure it first', 'Roll back']);
    mountedMcp.unmount();

    // 2. Skills tab layout check
    const mountedSkills = mountReact(
      <MemoryRouter initialEntries={['/parts?tab=skills']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );
    expect(byTestId(dom.container, 'catalog-add-skill-btn')?.textContent).toContain('Add skill');
    const skillsTab = byTestId(dom.container, 'parts-tab-skills')!;
    expect(skillsTab).toBeDefined();
    expect(skillsTab.textContent).not.toContain('·');

    const skillsTable = byTestId(skillsTab, 'skills-table')!;
    expect(skillsTable).toBeDefined();
    const skillsActionsCell = byTestId(skillsTable, 'skills-actions-cell-databricks_sql_optimizer')!;
    expect(skillsActionsCell.getAttribute?.('class') ?? '').not.toContain('sticky');
    expect(skillsActionsCell.getAttribute?.('class') ?? '').not.toContain('min-w-[');
    expect(
      findElements(skillsActionsCell, (el) => el.tagName === 'BUTTON').map((b) => (b.textContent ?? '').trim())
    ).toEqual(['Measure it first', 'Roll back']);
    mountedSkills.unmount();
  });

  it('N-1: syncs active tab when URL ?tab= changes after initial mount (back/forward & deep links)', () => {
    const overview = makeFreshInstallOverview();
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: overview });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });

    function NavHarness() {
      const navigate = useNavigate();
      return (
        <>
          <button type="button" data-testid="nav-mcp" onClick={() => void navigate('/parts?tab=mcp')} />
          <button type="button" data-testid="nav-skills" onClick={() => void navigate('/parts?tab=skills')} />
          <button type="button" data-testid="nav-harnesses" onClick={() => void navigate('/parts?tab=harnesses')} />
          <button type="button" data-testid="nav-back" onClick={() => void navigate(-1)} />
          <PartsPage />
        </>
      );
    }

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <NavHarness />
      </MemoryRouter>,
      dom.container
    );

    const hasTab = (id: string) =>
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === `parts-tab-${id}`).length === 1;
    const triggerNav = (testId: string) => {
      const btn = findElements(dom.container, (el) => el.getAttribute?.('data-testid') === testId)[0];
      expect(btn).toBeDefined();
      clickEl(btn);
    };

    expect(hasTab('models')).toBe(true);
    triggerNav('nav-mcp');
    expect(hasTab('mcp')).toBe(true);
    triggerNav('nav-skills');
    expect(hasTab('skills')).toBe(true);
    triggerNav('nav-harnesses');
    expect(hasTab('harnesses')).toBe(true);
    // Browser back from harnesses -> skills -> mcp -> models
    triggerNav('nav-back');
    expect(hasTab('skills')).toBe(true);
    triggerNav('nav-back');
    expect(hasTab('mcp')).toBe(true);
    triggerNav('nav-back');
    expect(hasTab('models')).toBe(true);

    mounted.unmount();
  });

  it('O-2 Option S1: enables Measure it first only for skills inRepoOverlay and shows the measure-before-adopt note in SkillsUploadCard', () => {
    const overview = makeFreshInstallOverview();
    overview.skills.rows = [
      {
        fqn: 'prod_cat.cap_skills_beta.release-notes-v2',
        skillName: 'release-notes',
        version: 'v2',
        channel: 'beta',
        driftStatus: 'in_sync',
        finalizeTime: '2026-12-01T12:00:00Z',
        description: 'Wheel-packaged beta skill ready to measure.',
        inConfig: false,
        inRepoOverlay: true,
        livePresent: true,
        owner: 'platform-admins',
      },
      {
        fqn: 'prod_cat.cap_skills_beta.uc-only-skill-v1',
        skillName: 'uc-only-skill',
        version: 'v1',
        channel: 'beta',
        driftStatus: 'uc_only',
        finalizeTime: '2026-12-01T12:00:00Z',
        description: 'Exists in UC only, not in repo overlay or eval wheel.',
        inConfig: false,
        inRepoOverlay: false,
        livePresent: true,
        owner: 'platform-admins',
      },
    ];
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: overview });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts?tab=skills']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    const skillsTab = findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'parts-tab-skills')[0];
    expect(skillsTab).toBeDefined();

    // Skill in repo overlay -> Measure it first is enabled
    const inOverlayCell = findElements(
      skillsTab,
      (el) => el.getAttribute?.('data-testid') === 'skills-actions-cell-release-notes'
    )[0];
    const inOverlayBtn = findButton(inOverlayCell, 'Measure it first');
    expect(inOverlayBtn.getAttribute?.('disabled')).toBeNull();

    // Skill in UC only (not in eval wheel) -> Measure it first is disabled
    const ucOnlyCell = findElements(
      skillsTab,
      (el) => el.getAttribute?.('data-testid') === 'skills-actions-cell-uc-only-skill'
    )[0];
    const ucOnlyBtn = findButton(ucOnlyCell, 'Measure it first');
    expect(ucOnlyBtn.getAttribute?.('disabled')).not.toBeNull();

    // SkillsUploadCard renders the one-line Option S1 measure-before-adopt guidance
    const s1Note = findElements(
      skillsTab,
      (el) => el.getAttribute?.('data-testid') === 'skills-measure-before-adopt-note'
    )[0];
    expect(s1Note).toBeDefined();
    expect(s1Note.textContent).toContain('leave coding-agent config unchecked');
    expect(s1Note.textContent).toContain('Measure it first');
    expect(s1Note.textContent).toContain('Edit enabled skills');

    mounted.unmount();
  });

  it('E5: lists a staged repo_only skill in the Skills tab with Measure it first enabled and opens modal with skills/<name>/v<N>', async () => {
    const overview = makeFreshInstallOverview();
    overview.harnesses.allowEvalLaunch = true;
    overview.skills.rows = [
      {
        fqn: 'cap_cat.cap_skills_stable.team-bundle-guide-v1',
        skillName: 'team-bundle-guide',
        version: 'v1',
        channel: 'repo_only',
        driftStatus: 'unpublished_in_uc',
        finalizeTime: null,
        description: 'Staged overlay skill awaiting measurement.',
        inConfig: false,
        inRepoOverlay: true,
        livePresent: false,
        owner: null,
      },
    ];
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: overview });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts?tab=skills']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    const skillsTab = findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'parts-tab-skills')[0];
    expect(skillsTab.textContent).toContain('team-bundle-guide');
    expect(skillsTab.textContent).toContain('repo_only');
    expect(skillsTab.textContent).toContain('Staged overlay skill awaiting measurement.');

    const actionsCell = findElements(
      skillsTab,
      (el) => el.getAttribute?.('data-testid') === 'skills-actions-cell-team-bundle-guide'
    )[0];
    const measureBtn = findButton(actionsCell, 'Measure it first');
    expect(measureBtn.getAttribute?.('disabled')).toBeNull();

    await act(async () => {
      clickEl(measureBtn);
      await Promise.resolve();
    });

    const modal = byTestId(dom.container, 'measure-candidate-modal');
    expect(modal).not.toBeNull();
    expect(modal?.textContent).toContain('skills/team-bundle-guide/v1');

    mounted.unmount();
  });

  it('C1: when /api/cc/parts fails while tracing is on, legacy fallback resyncs tracing to On from quick-context and never preselects tracing-OFF', async () => {
    jsonFixtures.set('/api/cc/parts', { loading: false, error: 'Unity Catalog read failed', data: null });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });
    jsonFixtures.set('/api/cc/config', {
      loading: false,
      error: null,
      data: {
        defaultAgent: 'CODING_AGENT_CLAUDE_CODE',
        agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            source: 'model_services',
            models: ['cap_cat.cap_gateway.coding_default'],
            defaults: { default_model: 'cap_cat.cap_gateway.coding_default' },
            location: null,
          },
        ],
      },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url === '/api/cc/draft/quick-context') {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                catalog: 'cap_cat',
                killableServices: ['coding_default'],
                killedModelServices: [],
                grantedHarnessServices: ['coding_default'],
                modelServiceUsers: [],
                harnessAgents: [
                  {
                    agent: 'CODING_AGENT_CLAUDE_CODE',
                    modelServices: ['cap_cat.cap_gateway.coding_default'],
                    defaultModels: { default_model: 'cap_cat.cap_gateway.coding_default' },
                    settingsKeys: ['tracing'],
                    tracingEnabled: true,
                  },
                ],
                defaultAgent: 'CODING_AGENT_CLAUDE_CODE',
                mcpServers: [],
                skills: [],
                kitYamlHasComments: false,
              }),
          });
        }
        return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({ error: 'unexpected' }) });
      })
    );

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts?tab=harnesses']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    // Card shows Unknown (never Off (not set)) when /api/cc/parts failed
    expect(dom.container.textContent).toContain('Tracing: Unknown');
    expect(dom.container.textContent).not.toContain('Tracing: Off (not set)');

    // Click "Edit settings" on Claude Code -> quick-context resyncs tracingEnabled from null to true
    const editBtn = byTestId(dom.container, 'edit-harness-settings-CODING_AGENT_CLAUDE_CODE')!;
    expect(editBtn.getAttribute?.('aria-label')).toBe('Edit Claude Code settings');
    await act(async () => {
      clickEl(editBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(byTestId(dom.container, 'quick-current-tracing-value')?.textContent).toBe('On');
    const tracingControl = byTestId(dom.container, 'quick-tracing-control');
    const selectEl = findElements(tracingControl!, (el) => el.getAttribute?.('data-value') !== null)[0];
    expect(selectEl?.getAttribute?.('data-value')).toBe('true');

    mounted.unmount();
  });

  it('C1: when both /api/cc/parts and quick-context fail, dialog shows Unknown, preselects nothing, and disables Preview diff until admin chooses', async () => {
    jsonFixtures.set('/api/cc/parts', { loading: false, error: 'Unity Catalog read failed', data: null });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });
    jsonFixtures.set('/api/cc/config', {
      loading: false,
      error: null,
      data: {
        defaultAgent: 'CODING_AGENT_CLAUDE_CODE',
        agents: [
          {
            agent: 'CODING_AGENT_CLAUDE_CODE',
            source: 'model_services',
            models: ['cap_cat.cap_gateway.coding_default'],
            defaults: { default_model: 'cap_cat.cap_gateway.coding_default' },
            location: null,
          },
        ],
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve({ ok: false, status: 503, json: () => Promise.resolve({ error: 'unavailable' }) }))
    );

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts?tab=harnesses']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    await act(async () => {
      clickEl(byTestId(dom.container, 'edit-harness-settings-CODING_AGENT_CLAUDE_CODE')!);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(byTestId(dom.container, 'quick-current-tracing-value')?.textContent).toBe('Unknown');
    expect(dom.container.textContent).not.toContain('Off (not set)');
    const tracingControl = byTestId(dom.container, 'quick-tracing-control');
    const selectEl = findElements(tracingControl!, (el) => el.getAttribute?.('data-value') !== null)[0];
    expect(selectEl?.getAttribute?.('data-value')).toBe('');
    expect(byTestId(dom.container, 'quick-tracing-choose-prompt')?.textContent).toContain('Choose On or Off');
    const previewBtn = findButton(dom.container, 'Preview diff');
    expect(previewBtn.getAttribute?.('disabled')).not.toBeNull();

    mounted.unmount();
  });

  it('C2: reports healthStatus unknown separately from need attention when Unity Catalog cannot be read', () => {
    const overview = makeFreshInstallOverview();
    overview.models.rows = overview.models.rows.map((r) => ({
      ...r,
      live: null,
      hasDrift: false,
      healthStatus: 'unknown' as const,
    }));
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: overview });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    const summary = byTestId(dom.container, 'models-health-summary');
    expect(summary?.textContent).toContain("Status unknown for 3: Unity Catalog couldn't be read");
    expect(summary?.textContent).not.toContain('need attention');
    // 4c-C1: Unknown live rows say "Couldn't read live routing", never "Not in live Unity Catalog"
    expect(dom.container.textContent).toContain("Couldn't read live routing");
    expect(dom.container.textContent).not.toContain('Not in live Unity Catalog');

    mounted.unmount();

    // Mixed: 1 drift + 1 unknown + 1 live -> shows 1 of 3 need attention AND Status unknown for 1 separately
    const mixed = makeFreshInstallOverview();
    mixed.models.rows[0] = { ...mixed.models.rows[0], hasDrift: true, healthStatus: 'live' };
    mixed.models.rows[1] = { ...mixed.models.rows[1], live: null, hasDrift: false, healthStatus: 'unknown' };
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: mixed });

    const mountedMixed = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    const mixedSummary = byTestId(dom.container, 'models-health-summary');
    expect(mixedSummary?.textContent).toContain('1 of 3 need attention');
    expect(mixedSummary?.textContent).toContain("Status unknown for 1: Unity Catalog couldn't be read");
    expect(mixedSummary?.textContent).not.toContain('2 of 3 need attention');

    mountedMixed.unmount();
  });

  it('4c K1/K2 + shoulds: Lava active tab underline, no page description, >=1% rate-limit rule, full FQN lookup, real 0 on empty successful usage, Retry on usage error', () => {
    const overview = makeFreshInstallOverview();
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: overview });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });
    swrFixtures.set('service_usage_7d', {
      data: [
        {
          service_name: 'cap_cat.cap_gateway.coding_default',
          requests: 1000,
          succeeded: 999,
          throttled: 9, // 0.9% < 1% -> NOT Rate limited
          denied: 0,
          server_errors: 0,
          worst_daily_p95_ms: 12000,
          output_tokens: 10000,
          requesters: 5,
          list_cost: 10,
          currency_code: 'USD',
        },
        {
          service_name: 'cap_cat.cap_gateway.coding_codex',
          requests: 1000,
          succeeded: 980,
          throttled: 10, // 1.0% >= 1% -> Rate limited
          denied: 0,
          server_errors: 0,
          worst_daily_p95_ms: 14000,
          output_tokens: 10000,
          requesters: 3,
          list_cost: 5,
          currency_code: 'USD',
        },
        {
          // Different catalog/schema sharing short name coding_fast -> must NOT match cap_cat.cap_gateway.coding_fast!
          service_name: 'other_cat.other_schema.coding_fast',
          requests: 500,
          succeeded: 500,
          throttled: 0,
          denied: 0,
          server_errors: 0,
          worst_daily_p95_ms: 5000,
          output_tokens: 2000,
          requesters: 2,
          list_cost: 2,
          currency_code: 'USD',
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    // K1: active tab uses border-brand (Lava) and tablist has no overflow-x-auto scrollbar
    const modelsTabBtn = findButton(dom.container, 'Models');
    expect(modelsTabBtn.getAttribute?.('class') ?? '').toContain('border-brand');
    const tablist = findElements(dom.container, (el) => el.getAttribute?.('role') === 'tablist')[0];
    expect(tablist?.getAttribute?.('class') ?? '').not.toContain('overflow-x-auto');

    // Rate limited appears once (for coding_codex at 1.0%, NOT coding_default at 0.9%)
    const tableText = byTestId(dom.container, 'models-services-table')?.textContent ?? '';
    expect(tableText.match(/Rate limited/g)?.length).toBe(1);
    // other_cat.other_schema.coding_fast goes to outside-kit summary (not matched to cap_cat.cap_gateway.coding_fast)
    expect(byTestId(dom.container, 'outside-kit-endpoints-summary')?.textContent).toContain('1 other endpoint');
    // coding_fast has 0 requests from a successful query (real 0)
    const rows = findElements(byTestId(dom.container, 'models-services-table')!, (el) => el.tagName === 'TR');
    const fastRow = rows.find((r) => r.textContent?.includes('coding_fast'));
    expect(fastRow?.textContent).toContain('0');

    mounted.unmount();

    // Usage failure footer: no raw error string, shows plain message + Retry
    swrFixtures.set('service_usage_7d', {
      data: null,
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: 'RAW_INTERNAL_SQL_STACK_TRACE_XYZ',
    });
    const mountedErr = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );
    const errFooter = byTestId(dom.container, 'models-usage-error-footer');
    expect(errFooter?.textContent).toContain("Couldn't load 7-day usage metrics");
    expect(errFooter?.textContent).not.toContain('RAW_INTERNAL_SQL_STACK_TRACE_XYZ');
    expect(findButton(errFooter!, 'Retry')).toBeDefined();

    mountedErr.unmount();
  });

  it('shows — (never invented "cap" or "prod") for Policy evaluation suite and MCP guide while /api/cc/parts is still loading', () => {
    jsonFixtures.set('/api/cc/parts', { loading: true, error: null, data: null });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: true, error: null, data: null });

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/parts?tab=harnesses']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );

    const evalSuite = byTestId(dom.container, 'policy-eval-suite');
    expect(evalSuite?.textContent).toBe('—');
    expect(dom.container.textContent).not.toContain('envs/prod/suites/own-work.yaml');
    expect(dom.container.textContent).not.toContain('cap.cap_gateway.');

    mounted.unmount();
  });

  it('C2/C3: Parts Models tab and ModelDetailSheet render usage-as-of, stale (>12h), and awaiting-first-rollup stamps (never $0)', () => {
    jsonFixtures.set('/api/cc/parts', { loading: false, error: null, data: makeFreshInstallOverview() });
    jsonFixtures.set('/api/cc/parts/coverage', { loading: false, error: null, data: EMPTY_COVERAGE });

    const freshTs = new Date(Date.now() - 2 * 3_600_000).toISOString();
    swrFixtures.set('service_usage_7d', {
      data: [
        {
          service_name: 'cap_cat.cap_gateway.coding_default',
          requests: 150,
          succeeded: 149,
          throttled: 0,
          denied: 0,
          server_errors: 1,
          worst_daily_p95_ms: 1800,
          output_tokens: 12_000,
          requesters: 4,
          list_cost: 19.5,
          currency_code: 'USD',
          refreshed_at: freshTs,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const mountedFresh = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );
    const freshStamp = byTestId(dom.container, 'parts-models-rollup-stamp');
    expect(freshStamp?.textContent).toContain('usage as of ');
    expect(freshStamp?.getAttribute?.('data-freshness-status')).toBe('fresh');
    mountedFresh.unmount();

    const staleTs = new Date(Date.now() - 16 * 3_600_000).toISOString();
    swrFixtures.set('service_usage_7d', {
      data: [
        {
          service_name: 'cap_cat.cap_gateway.coding_default',
          requests: 150,
          succeeded: 149,
          throttled: 0,
          denied: 0,
          server_errors: 1,
          worst_daily_p95_ms: 1800,
          output_tokens: 12_000,
          requesters: 4,
          list_cost: 19.5,
          currency_code: 'USD',
          refreshed_at: staleTs,
        },
      ],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    const mountedStale = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );
    const staleStamp = byTestId(dom.container, 'parts-models-rollup-stamp');
    expect(staleStamp?.textContent).toContain('usage stale since ');
    expect(staleStamp?.getAttribute?.('data-freshness-status')).toBe('stale');
    mountedStale.unmount();

    swrFixtures.set('service_usage_7d', {
      data: [],
      loading: false,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    const mountedAwaiting = mountReact(
      <MemoryRouter initialEntries={['/parts']}>
        <PartsPage />
      </MemoryRouter>,
      dom.container
    );
    const awaitingStamp = byTestId(dom.container, 'parts-models-rollup-stamp');
    expect(awaitingStamp?.textContent).toBe('awaiting first rollup');
    expect(awaitingStamp?.getAttribute?.('data-freshness-status')).toBe('awaiting');
    const tableText = byTestId(dom.container, 'models-services-table')?.textContent ?? '';
    expect(tableText).not.toContain('$0');
    mountedAwaiting.unmount();
  });
});
