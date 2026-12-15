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

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

interface FakeEl {
  nodeType?: number;
  tagName?: string;
  childNodes?: FakeEl[];
  textContent?: string;
  getAttribute?: (name: string) => string | null;
  disabled?: boolean;
}

function findElements(root: unknown, predicate: (el: FakeEl) => boolean): FakeEl[] {
  const out: FakeEl[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    const el = node as FakeEl;
    if (el.nodeType === 1 && predicate(el)) out.push(el);
    if (Array.isArray(el.childNodes)) {
      for (const child of el.childNodes) walk(child);
    }
  };
  walk(root);
  return out;
}

function findButton(root: unknown, textIncludes: string): FakeEl | undefined {
  return findElements(
    root,
    (el) => (el.tagName ?? '').toUpperCase() === 'BUTTON' && (el.textContent ?? '').includes(textIncludes)
  )[0];
}

function isBtnDisabled(btn: FakeEl | undefined): boolean {
  if (!btn) return false;
  return Boolean(btn.disabled) || btn.getAttribute?.('disabled') !== null;
}

describe('MeasureCandidateModal pre-launch duplicate & 1-task-suite advisories', () => {
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    dom = installTestDom();
    vi.stubGlobal(
      'fetch',
      vi.fn((input: unknown) => {
        const url = String(input);
        if (url.includes('/api/cc/benchmarks/suites')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                suites: [
                  {
                    suitePath: 'suites/calibrated.yaml',
                    name: 'calibrated',
                    group: 'shipped',
                    tasks: Array.from({ length: 10 }, (_, i) => `task-${i + 1}`),
                    unprovenTasks: [],
                    readiness: 'ready',
                  },
                  {
                    suitePath: 'suites/smoke.yaml',
                    name: 'smoke',
                    group: 'shipped',
                    tasks: ['smoke-1'],
                    unprovenTasks: [],
                    readiness: 'ready',
                  },
                ],
              }),
          });
        }
        if (url.includes('/api/cc/actions/status')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                allowEvalLaunch: true,
                maxLaunchUsd: 50,
                dailyUsdCap: 200,
                dailySpentUsd: 0,
                dailyRemainingUsd: 200,
                auditTableReady: true,
                problem: null,
              }),
          });
        }
        if (url.includes('/api/cc/benchmarks/cost-preview')) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                preview: {
                  known: true,
                  estimated_median_usd: 2.5,
                  estimated_p75_usd: 3.1,
                  per_trial_median_usd: 0.25,
                  display: '$2.50',
                },
              }),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({}) });
      })
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    dom.cleanup();
  });

  const modelTarget: MeasureCandidateTarget = {
    kind: 'model',
    name: 'coding_opus',
    candidateValue: 'cap_cat.cap_gateway.coding_opus',
    livePricingModel: 'system.ai.databricks-claude-opus-4-6',
    currentLivePricingModel: 'system.ai.databricks-claude-sonnet-4-6',
    declaredTaskCount: 0,
    declaredTasks: [],
  };

  it('shows non-blocking duplicate-run advisory before Propose when an identical run completed within 7 days', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));

    const propsWithRecent = {
      open: true,
      onOpenChange: () => undefined,
      target: modelTarget,
      defaultSuite: 'suites/calibrated.yaml',
      allowEvalLaunch: true,
      workspaceUrl: 'https://workspace.example.invalid',
      regressionJobId: '101',
      codexJobId: '202',
      modelOptions: [
        {
          fqn: 'cap_cat.cap_gateway.coding_default',
          shortName: 'coding_default',
          pricingDestinationModel: 'system.ai.databricks-claude-sonnet-4-6',
        },
        {
          fqn: 'cap_cat.cap_gateway.coding_opus',
          shortName: 'coding_opus',
          pricingDestinationModel: 'system.ai.databricks-claude-opus-4-6',
        },
      ],
      installedHarnessDefaults: { cap_harbor_regression: 'cap_cat.cap_gateway.coding_default' },
      recentMeasurements: [
        {
          runId: 'job-9001-opus',
          measurementId: 'job-9001',
          suite: 'suites/calibrated.yaml',
          harness: 'claude-code',
          model: 'cap_cat.cap_gateway.coding_opus',
          skills: [],
          mcpServers: [],
          verdict: 'better',
          normalizedVerdict: 'better',
          passAt1: 0.8,
          validTrials: 50,
          gatedAt: '2026-12-12T06:00:00Z',
        },
        {
          runId: 'job-8888-opus',
          measurementId: 'job-8888',
          suite: 'suites/calibrated.yaml',
          harness: 'claude-code',
          model: 'cap_cat.cap_gateway.coding_default',
          skills: [],
          mcpServers: [],
          verdict: 'no_baseline',
          normalizedVerdict: 'no_baseline',
          passAt1: 0.7,
          validTrials: 50,
          gatedAt: '2026-12-11T06:00:00Z',
        },
      ],
    };

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal {...(propsWithRecent as Parameters<typeof MeasureCandidateModal>[0])} />
      </MemoryRouter>,
      dom.container
    );
    await act(async () => {
      await flushMicrotasks();
    });

    const dupBanner = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-duplicate-run-warning'
    )[0];
    expect(dupBanner).toBeDefined();
    expect(dupBanner?.textContent).toContain('An identical measurement ran 6 hours ago');
    expect(dupBanner?.textContent).toContain('job-9001-opus');
    const openLink = findElements(
      dupBanner,
      (el) => (el.tagName ?? '').toUpperCase() === 'A' && el.getAttribute?.('href') === '/evals?run=job-9001-opus'
    )[0];
    expect(openLink).toBeDefined();
    const compareLink = findElements(
      dupBanner,
      (el) =>
        (el.tagName ?? '').toUpperCase() === 'A' &&
        (el.getAttribute?.('href') ?? '').startsWith('/evals?mode=compare&compare=')
    )[0];
    expect(compareLink).toBeDefined();
    // Multi-task suite must NOT show the 1-task-suite warning
    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'measure-one-task-suite-warning')
    ).toHaveLength(0);
    // Warning must never block Propose!
    const proposeBtn = findButton(dom.container, 'Propose 2-arm evaluation');
    expect(proposeBtn).toBeDefined();
    expect(isBtnDisabled(proposeBtn)).toBe(false);

    mounted.unmount();
  });

  it('omits duplicate-run warning when prior run is incomplete, broken, > 7 days old, or differs in model/skill', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));

    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={modelTarget}
          defaultSuite="suites/calibrated.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="101"
          codexJobId="202"
          modelOptions={[
            {
              fqn: 'cap_cat.cap_gateway.coding_default',
              shortName: 'coding_default',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-4-6',
            },
            {
              fqn: 'cap_cat.cap_gateway.coding_opus',
              shortName: 'coding_opus',
              pricingDestinationModel: 'system.ai.databricks-claude-opus-4-6',
            },
          ]}
          installedHarnessDefaults={{ cap_harbor_regression: 'cap_cat.cap_gateway.coding_default' }}
          recentMeasurements={[
            {
              runId: 'job-inc-1',
              measurementId: 'job-inc-1',
              suite: 'suites/calibrated.yaml',
              harness: 'claude-code',
              model: 'cap_cat.cap_gateway.coding_opus',
              skills: [],
              mcpServers: [],
              verdict: 'incomplete',
              normalizedVerdict: 'incomplete',
              gatedAt: '2026-12-12T10:00:00Z',
            },
            {
              runId: 'job-old-1',
              measurementId: 'job-old-1',
              suite: 'suites/calibrated.yaml',
              harness: 'claude-code',
              model: 'cap_cat.cap_gateway.coding_opus',
              skills: [],
              mcpServers: [],
              verdict: 'better',
              normalizedVerdict: 'better',
              gatedAt: '2026-12-01T10:00:00Z',
            },
            {
              runId: 'job-diff-skill',
              measurementId: 'job-diff-skill',
              suite: 'suites/calibrated.yaml',
              harness: 'claude-code',
              model: 'cap_cat.cap_gateway.coding_opus',
              skills: ['skills/extra/v1'],
              mcpServers: [],
              verdict: 'better',
              normalizedVerdict: 'better',
              gatedAt: '2026-12-12T11:00:00Z',
            },
          ]}
        />
      </MemoryRouter>,
      dom.container
    );
    await act(async () => {
      await flushMicrotasks();
    });

    expect(
      findElements(dom.container, (el) => el.getAttribute?.('data-testid') === 'measure-duplicate-run-warning')
    ).toHaveLength(0);
    mounted.unmount();
  });

  it('shows non-blocking 1-task-suite incomplete warning before Propose without disabling Propose', async () => {
    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => undefined}
          target={modelTarget}
          defaultSuite="suites/smoke.yaml"
          allowEvalLaunch
          workspaceUrl="https://workspace.example.invalid"
          regressionJobId="101"
          codexJobId="202"
          modelOptions={[
            {
              fqn: 'cap_cat.cap_gateway.coding_default',
              shortName: 'coding_default',
              pricingDestinationModel: 'system.ai.databricks-claude-sonnet-4-6',
            },
            {
              fqn: 'cap_cat.cap_gateway.coding_opus',
              shortName: 'coding_opus',
              pricingDestinationModel: 'system.ai.databricks-claude-opus-4-6',
            },
          ]}
          installedHarnessDefaults={{ cap_harbor_regression: 'cap_cat.cap_gateway.coding_default' }}
        />
      </MemoryRouter>,
      dom.container
    );
    await act(async () => {
      await flushMicrotasks();
    });

    const oneTaskBanner = findElements(
      dom.container,
      (el) => el.getAttribute?.('data-testid') === 'measure-one-task-suite-warning'
    )[0];
    expect(oneTaskBanner).toBeDefined();
    expect(oneTaskBanner?.textContent).toContain('1-task suites cannot compute a paired interval');
    expect(oneTaskBanner?.textContent).toContain('incomplete');
    const proposeBtn = findButton(dom.container, 'Propose 2-arm evaluation');
    expect(proposeBtn).toBeDefined();
    expect(isBtnDisabled(proposeBtn)).toBe(false);

    mounted.unmount();
  });
});
