import type { ReactNode } from 'react';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../lib/test-dom';
import type { BenchmarkSuitesResponse } from '@app/shared/benchmark-types';

vi.mock('@/components/SuiteGatewayRun', () => ({
  SuiteGatewayRun: ({ suite }: { suite: BenchmarkSuitesResponse['suites'][number] }) => (
    <div>Gateway for {suite.suitePath}</div>
  ),
}));

const capturedButtons: Array<{
  onClick?: () => unknown;
  disabled?: boolean;
  text: string;
  className?: string;
  variant?: string;
  title?: string;
  testId?: string;
}> = [];

function extractNodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return extractNodeText((node as { props?: { children?: ReactNode } }).props?.children);
  }
  return '';
}

vi.mock('@databricks/appkit-ui/react', () => {
  const mk = (tag: 'div' | 'span' | 'button' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) {
      const domProps: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(rest)) {
        if (
          k === 'onClick' ||
          k === 'disabled' ||
          k === 'title' ||
          k === 'className' ||
          k.startsWith('data-') ||
          k.startsWith('aria-')
        ) {
          domProps[k] = v;
        }
      }
      if (tag === 'button') {
        capturedButtons.push({
          onClick: typeof rest.onClick === 'function' ? (rest.onClick as () => unknown) : undefined,
          disabled: typeof rest.disabled === 'boolean' ? rest.disabled : undefined,
          text: extractNodeText(children),
          className: typeof rest.className === 'string' ? rest.className : undefined,
          variant: typeof rest.variant === 'string' ? rest.variant : undefined,
          title: typeof rest.title === 'string' ? rest.title : undefined,
          testId: typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined,
        });
        return (
          <button type="button" {...domProps}>
            {children}
          </button>
        );
      }
      if (tag === 'span') return <span {...domProps}>{children}</span>;
      if (tag === 'table') return <table {...domProps}>{children}</table>;
      if (tag === 'thead') return <thead {...domProps}>{children}</thead>;
      if (tag === 'tbody') return <tbody {...domProps}>{children}</tbody>;
      if (tag === 'tr') return <tr {...domProps}>{children}</tr>;
      if (tag === 'th') return <th {...domProps}>{children}</th>;
      if (tag === 'td') return <td {...domProps}>{children}</td>;
      return <div {...domProps}>{children}</div>;
    }
    return MockUi;
  };
  return {
    Alert: mk('div'),
    AlertDescription: mk('div'),
    AlertTitle: mk('div'),
    Badge: mk('span'),
    Button: mk('button'),
    Card: mk('div'),
    CardContent: mk('div'),
    CardDescription: mk('div'),
    CardFooter: mk('div'),
    CardHeader: mk('div'),
    CardTitle: mk('div'),
    Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
    DialogContent: mk('div'),
    DialogDescription: mk('div'),
    DialogFooter: mk('div'),
    DialogHeader: mk('div'),
    DialogTitle: mk('div'),
    Empty: mk('div'),
    EmptyDescription: mk('div'),
    EmptyHeader: mk('div'),
    EmptyTitle: mk('div'),
    Popover: mk('div'),
    PopoverContent: mk('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Skeleton: mk('div'),
    Table: mk('table'),
    TableBody: mk('tbody'),
    TableCell: mk('td'),
    TableHead: mk('th'),
    TableHeader: mk('thead'),
    TableRow: mk('tr'),
  };
});

import { describeProofRunStatus, parseStrictMargin } from '@/lib/staged-tasks';
import { BenchmarkTaskUploadPanel } from '@/components/BenchmarkTaskUploadPanel';
import { MeasureCandidateModal } from '@/components/MeasureCandidateModal';

const SAMPLE_SUITES_RESPONSE: BenchmarkSuitesResponse = {
  activeEvalSuite: 'envs/prod/suites/own-work.yaml',
  installInputsDigest: 'a'.repeat(64),
  proofQueryError: null,
  problem: null,
  suites: [
    {
      suitePath: 'envs/prod/suites/own-work.yaml',
      suiteName: 'own-work',
      group: 'general',
      isActiveDefault: true,
      isEditable: true,
      tasks: ['tasks/custom/general-task'],
      unprovenTasks: [],
    },
    {
      suitePath: 'envs/prod/suites/targeted-tool.yaml',
      suiteName: 'targeted-tool',
      group: 'targeted',
      isActiveDefault: false,
      isEditable: true,
      tasks: ['tasks/custom/tool-check'],
      unprovenTasks: ['custom/tool-check'],
    },
    {
      suitePath: 'suites/calibrated.yaml',
      suiteName: 'calibrated',
      group: 'shipped',
      isActiveDefault: false,
      isEditable: false,
      tasks: [],
      unprovenTasks: [],
    },
  ],
  customTasks: [
    {
      taskRepo: 'custom',
      taskSlug: 'general-task',
      taskRelPath: 'tasks/custom/general-task',
      taskName: 'custom/general-task',
      taskChecksum: '1111111111111111111111111111111111111111111111111111111111111111',
      proofStatus: 'proven',
      oraclePassed: true,
      nopFailed: true,
      lastOracleAt: '2026-12-03T01:00:00Z',
      lastNopAt: '2026-12-03T01:05:00Z',
      suites: ['envs/prod/suites/own-work.yaml'],
    },
    {
      taskRepo: 'custom',
      taskSlug: 'tool-check',
      taskRelPath: 'tasks/custom/tool-check',
      taskName: 'custom/tool-check',
      taskChecksum: '2222222222222222222222222222222222222222222222222222222222222222',
      proofStatus: 'not_proven',
      oraclePassed: false,
      nopFailed: false,
      lastOracleAt: null,
      lastNopAt: null,
      suites: ['envs/prod/suites/targeted-tool.yaml'],
    },
  ],
};

function collectOptgroupLabels(root: object): string[] {
  const out: string[] = [];
  const visit = (n: object) => {
    if ('tagName' in n && n.tagName === 'OPTGROUP' && 'getAttribute' in n && typeof n.getAttribute === 'function') {
      const lbl: unknown = (n as { getAttribute: (name: string) => unknown }).getAttribute('label');
      if (typeof lbl === 'string') out.push(lbl);
    }
    if ('childNodes' in n && Array.isArray(n.childNodes)) {
      const children: unknown[] = n.childNodes;
      for (const c of children) {
        if (c && typeof c === 'object') visit(c);
      }
    }
  };
  visit(root);
  return out;
}

function clickPanelControl(id: string) {
  const button = [...capturedButtons].reverse().find((candidate) => candidate.testId === id);
  expect(button, id).toBeDefined();
  expect(button?.disabled).not.toBe(true);
  act(() => {
    button!.onClick!();
  });
}

afterEach(() => {
  capturedButtons.length = 0;
  vi.restoreAllMocks();
});

describe('BenchmarkTaskUploadPanel', () => {
  it('groups shared tasks by exact paths and offers the gateway only for a selected installed suite', async () => {
    const [general, targeted, shipped] = SAMPLE_SUITES_RESPONSE.suites;
    const extra = {
      ...SAMPLE_SUITES_RESPONSE.customTasks[0],
      taskRepo: 'other',
      taskName: 'other/general-task',
      taskRelPath: 'tasks/other/general-task',
      suites: [],
    };
    const response = {
      ...SAMPLE_SUITES_RESPONSE,
      suites: [{ ...targeted, tasks: [...targeted.tasks, ...general.tasks] }, general, shipped],
      customTasks: [...SAMPLE_SUITES_RESPONSE.customTasks, extra],
    };
    vi.stubGlobal('fetch', (url: string) =>
      Promise.resolve(Response.json(url.endsWith('/suites') ? response : { tasks: [], runs: [] }))
    );
    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );
    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(dom.container.textContent).toContain('Gateway for ' + general.suitePath);
      expect(dom.container.textContent).toContain('tasks/custom/general-task');
      expect(dom.container.textContent).not.toContain(extra.taskRelPath);
      clickPanelControl('select-suite-' + targeted.suitePath);
      expect(dom.container.textContent).toContain('Gateway for ' + targeted.suitePath);
      expect(dom.container.textContent).not.toContain('Gateway for ' + general.suitePath);
      expect(dom.container.textContent).toContain('tasks/custom/general-task');
      expect(dom.container.textContent).toContain('tasks/custom/tool-check');
      clickPanelControl('select-suite-' + shipped.suitePath);
      expect(dom.container.textContent).toContain('Gateway for ' + shipped.suitePath);
      expect(dom.container.textContent).not.toContain('tasks/custom/');
      expect(dom.container.textContent).toContain('No custom tasks listed for this suite.');
      clickPanelControl('select-unassigned');
      expect(dom.container.textContent).toContain(extra.taskRelPath);
      expect(dom.container.textContent).not.toContain('tasks/custom/');
      expect(dom.container.textContent).not.toContain('Gateway for');
      clickPanelControl('manage-membership-' + extra.taskRelPath);
      expect(dom.container.textContent).toContain('Enable in own-work');
      expect(dom.container.textContent).not.toContain('Enable in calibrated');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('does not offer the gateway for fallback shipped suites without installed inputs', async () => {
    const fallback = {
      ...SAMPLE_SUITES_RESPONSE,
      installInputsDigest: null,
      suites: [SAMPLE_SUITES_RESPONSE.suites[2]],
      customTasks: [],
    };
    vi.stubGlobal('fetch', (url: string) =>
      Promise.resolve(Response.json(url.endsWith('/suites') ? fallback : { tasks: [], runs: [] }))
    );
    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );
    try {
      await act(async () => {
        await Promise.resolve();
      });
      expect(dom.container.textContent).toContain('suites/calibrated.yaml');
      expect(dom.container.textContent).not.toContain('Gateway for');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('shows up-front UTF-8 text-only notice, honest proof badges, guards last active task, and wires edit_eval_suite + remove_benchmark_task', async () => {
    const fetchCalls: Array<{ url: string; body?: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        fetchCalls.push({ url, body });
        if (url === '/api/cc/benchmarks/suites') {
          return Promise.resolve(new Response(JSON.stringify(SAMPLE_SUITES_RESPONSE), { status: 200 }));
        }
        if (url === '/api/cc/draft/quick-preview') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                proposalToken: 'tok-1',
                changeId: body?.changeId ?? 'chg-1',
                action: body?.kind === 'edit_eval_suite' ? 'edit_eval_suite' : 'draft_benchmark_task',
                summary: 'Preview ok',
                diffLines: [],
                caveats: [],
              }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const initialTxt = dom.container.textContent ?? '';
      // S1: Upload task form is tucked inside a Dialog until "+ Upload task" is clicked
      expect(initialTxt).not.toContain('UTF-8 text-only tasks (no binary files)');
      expect(initialTxt).toContain('Upload task');

      // Start with the active suite and expand membership only for the requested task.
      expect(initialTxt).toContain('Verified');
      expect(initialTxt).not.toContain('custom/tool-check');
      expect(initialTxt).not.toContain('Disable in');
      expect(initialTxt).not.toContain('Enable in');
      expect(initialTxt).toContain('Active default & general suites');
      expect(initialTxt).toContain('Opt-in targeted suites');
      clickPanelControl('manage-membership-tasks/custom/general-task');
      const disableOwnWork = [...capturedButtons].reverse().find((b) => b.text.trim() === 'Disable in own-work');
      expect(disableOwnWork?.disabled).toBe(true);
      clickPanelControl('select-suite-envs/prod/suites/targeted-tool.yaml');
      expect(dom.container.textContent).toContain('Not proven');
      expect(dom.container.textContent).not.toContain('custom/general-task');
      expect(dom.container.textContent).not.toContain('Disable in');
      clickPanelControl('manage-membership-tasks/custom/tool-check');

      // Disabling in opt-in targeted suite calls quick-preview with kind='edit_eval_suite'
      const disableTargeted = [...capturedButtons].reverse().find((b) => b.text.trim() === 'Disable in targeted-tool');
      expect(disableTargeted?.disabled).toBe(false);
      await act(async () => {
        await disableTargeted?.onClick?.();
        await Promise.resolve();
      });
      const editCall = fetchCalls.find(
        (c) => c.url === '/api/cc/draft/quick-preview' && c.body?.kind === 'edit_eval_suite'
      );
      expect(editCall).toBeDefined();
      expect(editCall?.body?.toggleTask).toEqual({
        suiteName: 'targeted-tool',
        taskRelPath: 'tasks/custom/tool-check',
        enable: false,
      });
      // Must NOT send a client-rebuilt payload.suite that would wipe datasets/environment/hub tasks.
      expect(editCall?.body?.payload).toBeUndefined();

      // Remove task calls quick-preview with kind='remove_benchmark_task'
      const removeButtons = capturedButtons.filter((b) => b.text.includes('Remove task'));
      expect(removeButtons.length).toBeGreaterThanOrEqual(2);
      const lastRemove = removeButtons[removeButtons.length - 1];
      await act(async () => {
        await lastRemove.onClick?.();
        await Promise.resolve();
      });
      const removeCall = fetchCalls.find(
        (c) => c.url === '/api/cc/draft/quick-preview' && c.body?.kind === 'remove_benchmark_task'
      );
      expect(removeCall?.body?.taskSlug).toBe('tool-check');
      expect(removeCall?.body?.detachFromSuites).toBe('all');

      // K1: Upload task button must be outline so Suites keeps at most one navy button (New measurement)
      const uploadTrigger = [...capturedButtons].reverse().find((b) => b.text.includes('Upload task'));
      expect(uploadTrigger).toBeDefined();
      expect(uploadTrigger?.variant).toBe('outline');
      await act(async () => {
        uploadTrigger?.onClick?.();
        await Promise.resolve();
      });
      const txt = dom.container.textContent ?? '';
      expect(txt).toContain('UTF-8 text-only tasks (no binary files)');
      expect(txt).toContain('repo.tar.gz');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('T1: constrains long suite toggle buttons inside their cell so they wrap instead of overlapping Remove task', async () => {
    const longSuiteResp: BenchmarkSuitesResponse = {
      ...SAMPLE_SUITES_RESPONSE,
      suites: [
        {
          suitePath: 'envs/prod/suites/custom-long-targeted-suite-bundle.yaml',
          suiteName: 'custom-long-targeted-suite-bundle',
          group: 'targeted',
          isActiveDefault: false,
          isEditable: true,
          tasks: ['tasks/custom/tool-check'],
          unprovenTasks: [],
        },
      ],
      customTasks: [SAMPLE_SUITES_RESPONSE.customTasks[1]],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) => {
        if (String(input) === '/api/cc/benchmarks/suites') {
          return Promise.resolve(new Response(JSON.stringify(longSuiteResp), { status: 200 }));
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      clickPanelControl('manage-membership-tasks/custom/tool-check');
      const toggleBtn = [...capturedButtons]
        .reverse()
        .find((b) => b.text.includes('Disable in custom-long-targeted-suite-bundle'));
      const removeBtn = [...capturedButtons].reverse().find((b) => b.text.includes('Remove task'));
      expect(toggleBtn).toBeDefined();
      expect(removeBtn).toBeDefined();

      const toggleClass = toggleBtn?.className ?? '';
      // Must explicitly override AppKit Button's default shrink-0 and constrain width so it wraps inside its cell.
      expect(toggleClass).toContain('shrink');
      expect(toggleClass).toContain('min-w-0');
      expect(toggleClass).toContain('max-w-full');
      expect(toggleClass).toContain('whitespace-normal');
      expect(toggleClass).toContain('break-words');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('Step 7: renders Prove action for unproven uploaded tasks calling POST /api/cc/benchmarks/prove-uploaded (mode=prove_uploaded)', async () => {
    const proveCalls: Array<{ url: string; body: unknown; headers: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/cc/benchmarks/suites') {
          return Promise.resolve(new Response(JSON.stringify(SAMPLE_SUITES_RESPONSE), { status: 200 }));
        }
        if (url === '/api/cc/benchmarks/prove-uploaded') {
          proveCalls.push({
            url,
            body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
            headers: init?.headers,
          });
          return Promise.resolve(
            new Response(
              JSON.stringify({
                run: 9901,
                proofId: 'proof-test-1',
                taskSlug: 'tool-check',
                taskDir: '@kit/evals/harbor/tasks/custom/tool-check',
              }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      clickPanelControl('select-suite-envs/prod/suites/targeted-tool.yaml');
      const proveBtn = [...capturedButtons].reverse().find((b) => b.text.trim() === 'Prove');
      expect(proveBtn).toBeDefined();
      expect(proveBtn?.title).toBe("Runs the task's reference and empty solutions in a Sandbox; no model calls");

      // Step 1: clicking Prove opens the confirmation dialog and does NOT launch yet
      await act(async () => {
        proveBtn?.onClick?.();
        await Promise.resolve();
      });

      expect(proveCalls).toHaveLength(0);
      expect(dom.container.textContent).toContain(
        "Runs the task's reference and empty solutions in a Sandbox; no model calls"
      );

      // Step 2: confirming launches POST /api/cc/benchmarks/prove-uploaded
      const confirmBtn = [...capturedButtons].reverse().find((b) => b.text.trim() === 'Start proof');
      expect(confirmBtn).toBeDefined();
      await act(async () => {
        confirmBtn?.onClick?.();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(proveCalls).toHaveLength(1);
      expect(proveCalls[0].body).toEqual({ taskRepo: 'custom', taskSlug: 'tool-check' });
      expect(dom.container.textContent).toContain('proof-test-1');
      expect(dom.container.textContent).toContain('mode=prove_uploaded');
      expect(dom.container.textContent).toContain('9901');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('Step 7: shows refusal title "Prove refused" when prove-uploaded fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url === '/api/cc/benchmarks/suites') {
          return Promise.resolve(new Response(JSON.stringify(SAMPLE_SUITES_RESPONSE), { status: 200 }));
        }
        if (url === '/api/cc/benchmarks/prove-uploaded') {
          return Promise.resolve(
            new Response(JSON.stringify({ error: 'Only kit approvers may start proof runs.' }), { status: 403 })
          );
        }
        return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      clickPanelControl('select-suite-envs/prod/suites/targeted-tool.yaml');
      const proveBtn = [...capturedButtons].reverse().find((b) => b.text.trim() === 'Prove');
      await act(async () => {
        proveBtn?.onClick?.();
        await Promise.resolve();
      });
      const confirmBtn = [...capturedButtons].reverse().find((b) => b.text.trim() === 'Start proof');
      await act(async () => {
        confirmBtn?.onClick?.();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(dom.container.textContent).toContain('Prove refused');
      expect(dom.container.textContent).toContain('Only kit approvers may start proof runs.');
      expect(dom.container.textContent).not.toContain("Couldn't load this");
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });
});

describe('MeasureCandidateModal grouped suite picker & unproven advisory', () => {
  it('groups general vs opt-in targeted suites and shows unproven task advisory when targeted suite has unproven tasks', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) => {
        const url = String(input);
        if (url === '/api/cc/benchmarks/suites') {
          return Promise.resolve(new Response(JSON.stringify(SAMPLE_SUITES_RESPONSE), { status: 200 }));
        }
        return Promise.resolve(new Response(JSON.stringify({ preview: null }), { status: 200 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <MeasureCandidateModal
          open
          onOpenChange={() => {}}
          target={{
            kind: 'skill',
            name: 'my-skill',
            candidateValue: 'cat.cap_skills_beta.my-skill-v1',
            livePricingModel: null,
            currentLivePricingModel: null,
            declaredTaskCount: 1,
            declaredTasks: ['custom/tool-check'],
          }}
          defaultSuite="envs/prod/suites/targeted-tool.yaml"
          allowEvalLaunch
          workspaceUrl="https://example.databricks.com"
          regressionJobId="101"
          codexJobId="102"
        />
      </MemoryRouter>,
      dom.container
    );

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const optgroups = collectOptgroupLabels(dom.container);
      expect(optgroups.includes('Active default & general suites')).toBe(true);
      expect(optgroups.includes('Opt-in targeted suites')).toBe(true);

      const txt = dom.container.textContent ?? '';
      expect(txt).toContain('Unproven custom task');
      expect(txt).toContain('custom/tool-check');
      expect(txt).toContain("hasn't been verified yet");
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('sends X-CAP-Request: 1 and Content-Type: application/json when staging a task upload', async () => {
    const stageRequests: Array<{ url: string; headers: Record<string, string> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/cc/benchmarks/suites') {
          return Promise.resolve(
            new Response(JSON.stringify(SAMPLE_SUITES_RESPONSE), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          );
        }
        if (url === '/api/cc/benchmarks/stage-task') {
          const hdrs: Record<string, string> = {};
          if (init?.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
            for (const [k, v] of Object.entries(init.headers)) {
              hdrs[k.toLowerCase()] = String(v);
            }
          }
          stageRequests.push({ url, headers: hdrs });
          return Promise.resolve(
            new Response(
              JSON.stringify({
                staged: {
                  stagingId: 'tsk-1',
                  taskName: 'custom/sample',
                  suggestedRepo: 'custom',
                  suggestedSlug: 'sample',
                  instructionPreview: 'Fix bug',
                  taskChecksum: '0'.repeat(64),
                  hasMetricsJson: false,
                  files: [],
                  totalBytes: 10,
                  stagedAt: '2026-12-07T00:00:00Z',
                  expiresAt: '2026-12-07T00:30:00Z',
                },
              }),
              { status: 201, headers: { 'Content-Type': 'application/json' } }
            )
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const openUploadBtn = capturedButtons.find((b) => b.text.includes('Upload task'));
      expect(openUploadBtn?.onClick).toBeDefined();
      act(() => {
        openUploadBtn!.onClick!();
      });

      const stack: Array<{ tagName?: string; childNodes?: unknown[]; getAttribute?: (k: string) => string | null }> = [
        dom.container,
      ];
      let zipInput: (typeof stack)[number] | null = null;
      while (stack.length > 0) {
        const node = stack.shift()!;
        if (node.tagName === 'INPUT' && node.getAttribute?.('accept')?.includes('.zip')) {
          zipInput = node;
          break;
        }
        for (const c of node.childNodes ?? []) {
          if (c && typeof c === 'object') stack.push(c as (typeof stack)[number]);
        }
      }
      expect(zipInput).not.toBeNull();
      const propsKey = Object.keys(zipInput as object).find((k) => k.startsWith('__reactProps$'));
      const inputProps = (
        propsKey ? Object.getOwnPropertyDescriptor(zipInput as object, propsKey)?.value : undefined
      ) as { onChange?: (e: unknown) => Promise<void> } | undefined;
      expect(typeof inputProps?.onChange).toBe('function');

      const fakeZip = {
        name: 'sample.zip',
        arrayBuffer: () => Promise.resolve(new Uint8Array([80, 75, 5, 6]).buffer),
      };
      await act(async () => {
        await inputProps!.onChange!({ target: { files: [fakeZip], value: 'sample.zip' } });
      });

      expect(stageRequests).toHaveLength(1);
      expect(stageRequests[0]?.headers['content-type']).toBe('application/json');
      expect(stageRequests[0]?.headers['x-cap-request']).toBe('1');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('omits margin in quick-preview for unproven staged task and includes margin only after a session proof passes', async () => {
    vi.useFakeTimers();
    const previewBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        if (url === '/api/cc/benchmarks/suites') {
          return Promise.resolve(new Response(JSON.stringify(SAMPLE_SUITES_RESPONSE), { status: 200 }));
        }
        if (url === '/api/cc/benchmarks/stage-task') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                staged: {
                  stagingId: 'stg-0123456789abcdef01234567',
                  taskName: 'custom/sample',
                  suggestedRepo: 'custom',
                  suggestedSlug: 'sample',
                  instructionPreview: 'Fix bug',
                  taskChecksum: '0'.repeat(64),
                  hasMetricsJson: false,
                  files: [],
                  totalBytes: 10,
                  stagedAt: '2026-12-08T00:00:00Z',
                  expiresAt: '2026-12-08T00:30:00Z',
                },
              }),
              { status: 201 }
            )
          );
        }
        if (url === '/api/cc/benchmarks/prove-uploaded') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                run: 9955,
                proofId: 'proof-session-1',
                taskSlug: 'sample',
              }),
              { status: 200 }
            )
          );
        }
        if (url === '/api/cc/benchmarks/runs/9955') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                state: 'TERMINATED',
                result: 'SUCCESS',
                url: 'https://x/#job/1/run/9955',
                generateSummary: {
                  genId: 'proof-session-1',
                  taskSlug: 'sample',
                  status: 'passed',
                  proofPassed: true,
                  advisories: 0,
                },
              }),
              { status: 200 }
            )
          );
        }
        if (url === '/api/cc/draft/quick-preview') {
          if (body) previewBodies.push(body);
          return Promise.resolve(
            new Response(
              JSON.stringify({
                proposalToken: 'tok-preview-1',
                changeId: body?.changeId ?? 'chg-1',
                action: 'draft_benchmark_task',
                summary: 'Preview ok',
                diffLines: [],
                caveats: [],
              }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );

    const findElement = (
      predicate: (node: { tagName?: string; getAttribute?: (k: string) => string | null }) => boolean
    ) => {
      const stack: Array<{ tagName?: string; childNodes?: unknown[]; getAttribute?: (k: string) => string | null }> = [
        dom.container,
      ];
      while (stack.length > 0) {
        const node = stack.shift()!;
        if (predicate(node)) return node;
        for (const c of node.childNodes ?? []) {
          if (c && typeof c === 'object') stack.push(c as (typeof stack)[number]);
        }
      }
      return null;
    };

    const getReactProps = (node: object | null) => {
      if (!node) return undefined;
      const propsKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
      return (propsKey ? Object.getOwnPropertyDescriptor(node, propsKey)?.value : undefined) as
        | { onChange?: (e: unknown) => unknown }
        | undefined;
    };

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // Open upload dialog and stage a zip
      const openUploadBtn = [...capturedButtons].reverse().find((b) => b.text.includes('Upload task'));
      act(() => {
        openUploadBtn!.onClick!();
      });

      const zipInput = findElement(
        (n) => n.tagName === 'INPUT' && Boolean(n.getAttribute?.('accept')?.includes('.zip'))
      );
      const fakeZip = {
        name: 'sample.zip',
        arrayBuffer: () => Promise.resolve(new Uint8Array([80, 75, 5, 6]).buffer),
      };
      await act(async () => {
        await getReactProps(zipInput)?.onChange?.({ target: { files: [fakeZip], value: 'sample.zip' } });
      });

      // 1. Unproven staged task -> Preview omits margin
      const previewBtn1 = [...capturedButtons].reverse().find((b) => b.text.includes('Preview governed change set'));
      expect(previewBtn1).toBeDefined();
      await act(async () => {
        await previewBtn1!.onClick!();
      });
      expect(previewBodies).toHaveLength(1);
      expect(previewBodies[0]?.kind).toBe('draft_benchmark_task');
      expect(previewBodies[0]?.suiteName).toBe('own-work');
      expect('margin' in (previewBodies[0] ?? {})).toBe(false);

      // 2. Run Prove on the staged task in this session and let polling complete with proofPassed: true
      const proveBtn = [...capturedButtons].reverse().find((b) => b.testId === 'prove-staged-task-btn');
      expect(proveBtn).toBeDefined();
      act(() => {
        proveBtn!.onClick!();
      });
      const startProofBtn = [...capturedButtons].reverse().find((b) => b.text.trim() === 'Start proof');
      expect(startProofBtn).toBeDefined();
      await act(async () => {
        startProofBtn!.onClick!();
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
        await Promise.resolve();
        await Promise.resolve();
      });

      // 3. After session proof passes -> Preview includes BOTH proofId and margin
      const previewBtn2 = [...capturedButtons].reverse().find((b) => b.text.includes('Preview governed change set'));
      expect(previewBtn2).toBeDefined();
      await act(async () => {
        await previewBtn2!.onClick!();
      });
      expect(previewBodies).toHaveLength(2);
      expect(previewBodies[0]?.proofId).toBeUndefined();
      expect(previewBodies[1]?.proofId).toBe('proof-session-1');
      expect(previewBodies[1]?.margin).toBe(0.1);
    } finally {
      vi.useRealTimers();
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('disables Margin (0-1) with explanation until this staged task has a passing session proof', async () => {
    vi.useFakeTimers();
    let stageSeq = 0;
    let proofStatusResponse: Record<string, unknown> = {
      runId: 901,
      state: 'TERMINATED',
      result: 'FAILED',
      url: null,
      generateSummary: null,
      proofIssue: 'passed_summary_only',
      error: null,
    };

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/cc/benchmarks/suites') {
          return Promise.resolve(
            new Response(JSON.stringify(SAMPLE_SUITES_RESPONSE), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          );
        }
        if (url === '/api/cc/benchmarks/stage-task') {
          stageSeq += 1;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                staged: {
                  stagingId: `tsk-margin-${stageSeq}`,
                  taskName: `custom/margin-task-${stageSeq}`,
                  suggestedRepo: 'custom',
                  suggestedSlug: `margin-task-${stageSeq}`,
                  instructionPreview: 'Fix query',
                  taskChecksum: String(stageSeq).repeat(64).slice(0, 64),
                  hasMetricsJson: false,
                  files: [],
                  totalBytes: 42,
                  stagedAt: '2026-12-08T00:00:00Z',
                  expiresAt: '2026-12-08T00:30:00Z',
                },
              }),
              { status: 201, headers: { 'Content-Type': 'application/json' } }
            )
          );
        }
        if (url === '/api/cc/benchmarks/prove-uploaded') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                run: 901,
                proofId: 'prf-901',
                taskSlug: 'margin-task-1',
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          );
        }
        if (url === '/api/cc/benchmarks/runs/901') {
          return Promise.resolve(
            new Response(JSON.stringify(proofStatusResponse), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );

    type DomNode = {
      tagName?: string;
      childNodes?: unknown[];
      textContent?: string | null;
      getAttribute?: (k: string) => string | null;
    };

    const findElement = (predicate: (n: DomNode) => boolean): DomNode | null => {
      const stack: DomNode[] = [dom.container];
      while (stack.length > 0) {
        const node = stack.shift()!;
        if (predicate(node)) return node;
        for (const c of node.childNodes ?? []) {
          if (c && typeof c === 'object') stack.push(c as DomNode);
        }
      }
      return null;
    };

    const isInputDisabled = (el: DomNode | null): boolean => {
      if (!el) return false;
      if (el.getAttribute?.('disabled') !== null) return true;
      const propsKey = Object.keys(el as object).find((k) => k.startsWith('__reactProps$'));
      const reactProps = (propsKey ? Object.getOwnPropertyDescriptor(el as object, propsKey)?.value : undefined) as
        | { disabled?: boolean }
        | undefined;
      return reactProps?.disabled === true;
    };

    const triggerZipStage = async () => {
      const zipInput = findElement(
        (n) => n.tagName === 'INPUT' && Boolean(n.getAttribute?.('accept')?.includes('.zip'))
      );
      expect(zipInput).not.toBeNull();
      const propsKey = Object.keys(zipInput as object).find((k) => k.startsWith('__reactProps$'));
      const inputProps = (
        propsKey ? Object.getOwnPropertyDescriptor(zipInput as object, propsKey)?.value : undefined
      ) as { onChange?: (e: unknown) => Promise<void> } | undefined;
      expect(typeof inputProps?.onChange).toBe('function');
      const fakeZip = {
        name: 'sample.zip',
        arrayBuffer: () => Promise.resolve(new Uint8Array([80, 75, 5, 6]).buffer),
      };
      await act(async () => {
        await inputProps!.onChange!({ target: { files: [fakeZip], value: 'sample.zip' } });
      });
    };

    const UNPROVEN_HINT =
      'Unproven tasks join a suite as non-gating diagnostics; prove the task to set a gating margin.';

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const openUploadBtn = capturedButtons.find((b) => b.text.includes('Upload task'));
      expect(openUploadBtn?.onClick).toBeDefined();
      act(() => {
        openUploadBtn!.onClick!();
      });

      // 1. Newly staged unproven task: Margin (0-1) is disabled and explains why.
      await triggerZipStage();

      const marginBefore = findElement((n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-margin');
      expect(marginBefore).not.toBeNull();
      expect(isInputDisabled(marginBefore)).toBe(true);
      expect(marginBefore?.getAttribute?.('aria-describedby')).toBe('byob-margin-unproven-hint');
      const hintBefore = findElement((n) => n.getAttribute?.('id') === 'byob-margin-unproven-hint');
      expect(hintBefore).not.toBeNull();
      expect(hintBefore?.textContent).toContain(UNPROVEN_HINT);

      // 2. A failed proof does NOT enable the Margin field.
      const proveBtn = [...capturedButtons].reverse().find((b) => b.testId === 'prove-staged-task-btn');
      expect(proveBtn?.onClick).toBeDefined();
      act(() => {
        proveBtn!.onClick!();
      });
      const startProofBtn = [...capturedButtons].reverse().find((b) => b.testId === 'prove-confirm-submit');
      expect(startProofBtn?.onClick).toBeDefined();
      await act(async () => {
        await startProofBtn!.onClick!();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
        await Promise.resolve();
      });

      const marginAfterFail = findElement((n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-margin');
      expect(dom.container.textContent).toContain('Job failed after a passing proof summary');
      expect(dom.container.textContent).not.toContain('Proof passed');
      expect(isInputDisabled(marginAfterFail)).toBe(true);
      expect(findElement((n) => n.getAttribute?.('id') === 'byob-margin-unproven-hint')).not.toBeNull();

      // 3. A passing session proof for THIS staged task enables Margin (0-1) and hides the hint,
      //    and renders ProofLogSummary (good/weak/nop/integrity, per-metric values, oracle-off-disk line, and Open Databricks Job run link).
      proofStatusResponse = {
        runId: 901,
        state: 'TERMINATED',
        result: 'SUCCESS',
        url: 'https://workspace.example.invalid/jobs/77/runs/901',
        generateSummary: {
          genId: 'prf-901',
          taskSlug: 'margin-task-1',
          status: 'passed',
          proofPassed: true,
          advisories: 0,
          proofPoints: {
            good: { status: 'pass', reward: 1, integrity: 1 },
            weak: { status: 'pass', reward: 0, integrity: 1 },
            nop: { status: 'pass', reward: 0, integrity: 1 },
            integrity: 'pass',
          },
          metrics: [
            {
              name: 'tm_score',
              description: 'Template modeling score',
              tests: ['test_tm_score'],
              good: 0.91,
              weak: 0.44,
              nop: 0,
              range: [0, 1],
            },
          ],
          oracleOffDiskLine: 'verify: oracle off disk during run_suite',
        },
        error: null,
      };
      const proveBtn2 = [...capturedButtons].reverse().find((b) => b.testId === 'prove-staged-task-btn');
      act(() => {
        proveBtn2!.onClick!();
      });
      const startProofBtn2 = [...capturedButtons].reverse().find((b) => b.testId === 'prove-confirm-submit');
      await act(async () => {
        await startProofBtn2!.onClick!();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
        await Promise.resolve();
      });

      const dialogProofBox = findElement((n) => n.getAttribute?.('data-testid') === 'prove-uploaded-dialog-status');
      const panelProofBox = findElement((n) => n.getAttribute?.('data-testid') === 'prove-uploaded-status');
      expect(dialogProofBox?.textContent).toContain('Proof summary');
      expect(panelProofBox?.textContent).toContain('Proof summary');
      expect(panelProofBox?.textContent).toContain('tm_score: good 91% · weak 44% · nop 0%');
      const proofSummaryEl = findElement((n) => n.getAttribute?.('data-testid') === 'proof-log-summary');
      expect(proofSummaryEl).not.toBeNull();
      expect(proofSummaryEl?.textContent).toContain('Pass (1)');
      expect(proofSummaryEl?.textContent).toContain('Pass (0)');
      expect(proofSummaryEl?.textContent).toContain('integrity');
      expect(proofSummaryEl?.textContent).toContain('tm_score: good 91% · weak 44% · nop 0%');
      expect(proofSummaryEl?.textContent).toContain('verify: oracle off disk during run_suite');
      expect(dom.container.textContent).toContain('Open Databricks Job run');

      const marginAfterPass = findElement((n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-margin');
      expect(marginAfterPass).not.toBeNull();
      expect(isInputDisabled(marginAfterPass)).toBe(false);
      expect(marginAfterPass?.getAttribute?.('aria-describedby')).toBeNull();
      expect(findElement((n) => n.getAttribute?.('id') === 'byob-margin-unproven-hint')).toBeNull();

      // 4. Staging a different task invalidates the old stagingId proof and disables Margin again.
      await triggerZipStage();
      const marginAfterRestage = findElement((n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-margin');
      expect(isInputDisabled(marginAfterRestage)).toBe(true);
      expect(findElement((n) => n.getAttribute?.('id') === 'byob-margin-unproven-hint')?.textContent).toContain(
        UNPROVEN_HINT
      );
    } finally {
      vi.useRealTimers();
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('hf3: Advanced Proof ID validates SAFE_ID, enables Margin, syncs server proof runs, keeps Preview enabled across tasks, and preserves earlier staged tasks', async () => {
    vi.useFakeTimers();
    let stageSeq = 0;
    const previewBodies: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/cc/benchmarks/suites') {
          return Promise.resolve(new Response(JSON.stringify(SAMPLE_SUITES_RESPONSE), { status: 200 }));
        }
        if (url === '/api/cc/benchmarks/proof-runs') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                runs: [
                  {
                    run: 5501,
                    proofId: 'proof-srv-passed-01',
                    taskSlug: 'struct-fold-a',
                    stagingId: 'stg-old-fold',
                    state: 'TERMINATED',
                    result: 'SUCCESS',
                    proofPassed: true,
                    url: 'https://ws.example/#job/902/run/5501',
                    startedAt: 1700000500000,
                  },
                  {
                    run: 5502,
                    proofId: 'proof-srv-failed-02',
                    taskSlug: 'struct-fold-b',
                    stagingId: 'stg-old-fail',
                    state: 'TERMINATED',
                    result: 'FAILED',
                    proofPassed: null,
                    proofIssue: 'passed_summary_only',
                    url: 'https://ws.example/#job/902/run/5502',
                    startedAt: 1700000400000,
                  },
                  {
                    run: 5503,
                    proofId: 'proof-srv-mismatch',
                    taskSlug: 'struct-fold-c',
                    stagingId: 'stg-old-mismatch',
                    state: 'TERMINATED',
                    result: 'SUCCESS',
                    proofPassed: null,
                    proofIssue: 'summary_mismatch',
                    url: null,
                    startedAt: 1700000300000,
                  },
                ],
              }),
              { status: 200 }
            )
          );
        }
        if (url === '/api/cc/benchmarks/stage-task') {
          stageSeq += 1;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                staged: {
                  stagingId: `stg-task-${stageSeq}`,
                  taskName: `custom/struct-task-${stageSeq}`,
                  suggestedRepo: 'custom',
                  suggestedSlug: `struct-task-${stageSeq}`,
                  instructionPreview: 'Solve structural task',
                  taskChecksum: String(stageSeq).repeat(64).slice(0, 64),
                  hasMetricsJson: false,
                  files: [{ relPath: 'task.toml', bytes: 20, sha256: 'a'.repeat(64) }],
                  totalBytes: 20,
                  stagedAt: '2026-12-09T09:00:00Z',
                  expiresAt: '2026-12-09T09:30:00Z',
                },
              }),
              { status: 201 }
            )
          );
        }
        if (url === '/api/cc/benchmarks/prove-uploaded') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                run: 6601,
                proofId: 'proof-running-a',
                taskSlug: 'struct-task-1',
              }),
              { status: 200 }
            )
          );
        }
        if (url === '/api/cc/benchmarks/runs/6601') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                run: 6601,
                job: 'generate',
                state: 'RUNNING',
                result: null,
                url: 'https://ws.example/#job/902/run/6601',
                intakeSummary: null,
                generateSummary: null,
                error: null,
              }),
              { status: 200 }
            )
          );
        }
        if (url === '/api/cc/draft/quick-preview') {
          if (typeof init?.body === 'string') {
            previewBodies.push(JSON.parse(init.body) as Record<string, unknown>);
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                proposalToken: 'tok-hf3',
                changeId: 'chg-hf3',
                action: 'draft_benchmark_task',
                summary: 'Preview ok',
                diffLines: [],
                caveats: [],
              }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );

    type DomNode = {
      tagName?: string;
      childNodes?: unknown[];
      textContent?: string | null;
      getAttribute?: (k: string) => string | null;
    };

    const findElement = (predicate: (n: DomNode) => boolean): DomNode | null => {
      const stack: DomNode[] = [dom.container];
      while (stack.length > 0) {
        const node = stack.shift()!;
        if (predicate(node)) return node;
        for (const c of node.childNodes ?? []) {
          if (c && typeof c === 'object') stack.push(c as DomNode);
        }
      }
      return null;
    };

    const getProps = (el: DomNode | null) => {
      if (!el) return undefined;
      const propsKey = Object.keys(el as object).find((k) => k.startsWith('__reactProps$'));
      return (propsKey ? Object.getOwnPropertyDescriptor(el as object, propsKey)?.value : undefined) as
        | { disabled?: boolean; onChange?: (e: unknown) => unknown; value?: string; open?: boolean }
        | undefined;
    };

    const triggerZipStage = async () => {
      const zipInput = findElement(
        (n) => n.tagName === 'INPUT' && Boolean(n.getAttribute?.('accept')?.includes('.zip'))
      );
      const fakeZip = {
        name: 'task.zip',
        arrayBuffer: () => Promise.resolve(new Uint8Array([80, 75, 5, 6]).buffer),
      };
      await act(async () => {
        await getProps(zipInput)?.onChange?.({ target: { files: [fakeZip], value: 'task.zip' } });
      });
    };

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // 1. On initial load (before opening Upload dialog), server proof runs are synced and shown
      const initialTxt = dom.container.textContent ?? '';
      expect(initialTxt).toContain('proof-srv-passed-01');
      expect(initialTxt).toContain('proof-srv-failed-02');
      expect(initialTxt).toContain('Job failed after a passing proof summary');
      expect(initialTxt).toContain('Job succeeded · Proof summary mismatch');
      expect(findElement((n) => n.getAttribute?.('data-testid') === 'proof-run-history')).toBeNull();

      // Open upload dialog and stage Task 1
      const openUploadBtn = [...capturedButtons].reverse().find((b) => b.testId === 'open-upload-task-dialog');
      await act(async () => {
        openUploadBtn!.onClick!();
        await Promise.resolve();
        await Promise.resolve();
      });
      await triggerZipStage();

      const history = findElement((n) => n.getAttribute?.('data-testid') === 'proof-run-history');
      expect(history?.tagName).toBe('DETAILS');
      expect(history?.getAttribute?.('open')).toBeNull();
      expect(history?.textContent).toContain('Recent proof runs (3)');
      const runList = findElement((n) => n.getAttribute?.('data-testid') === 'proof-run-list');
      expect(runList?.getAttribute?.('class')).toMatch(/max-h-\S+ .*overflow-y-auto/);

      // Failed server proof run does NOT offer "Use proof ID"; passed server proof run DOES
      expect(capturedButtons.some((b) => b.testId === 'use-proof-id-proof-srv-mismatch')).toBe(false);
      expect(capturedButtons.find((b) => b.testId === 'use-proof-id-proof-srv-failed-02')).toBeUndefined();
      const usePassedBtn = [...capturedButtons].reverse().find((b) => b.testId === 'use-proof-id-proof-srv-passed-01');
      expect(usePassedBtn).toBeDefined();

      // 2. Start Prove on Task 1 (remains RUNNING)
      const proveBtn1 = [...capturedButtons].reverse().find((b) => b.testId === 'prove-staged-task-btn');
      act(() => {
        proveBtn1!.onClick!();
      });
      const confirmProveBtn = [...capturedButtons].reverse().find((b) => b.testId === 'prove-confirm-submit');
      await act(async () => {
        confirmProveBtn!.onClick!();
        await Promise.resolve();
        await Promise.resolve();
      });

      // 3. Stage Task 2 while Task 1's proof is RUNNING:
      //    - Task 1 survives in recent-staged-tasks with its stagingId, proofId, and Proving… status
      //    - Preview governed change set on Task 2 is NOT disabled by Task 1's running proof
      await triggerZipStage();
      const recentList = findElement((n) => n.getAttribute?.('data-testid') === 'recent-staged-tasks');
      expect(recentList?.textContent).toContain('stg-task-1');
      expect(recentList?.textContent).toContain('proof-running-a');
      expect(recentList?.textContent).toContain('Proving…');
      expect(recentList?.textContent).toContain('stg-task-2');

      const previewBtnTask2 = [...capturedButtons].reverse().find((b) => b.testId === 'preview-upload-draft-btn');
      expect(previewBtnTask2?.disabled).toBe(false);

      // 4. Invalid manual Proof ID shows error, keeps Margin disabled, and disables Preview
      const proofInput = findElement((n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-proof-id');
      expect(proofInput).not.toBeNull();
      act(() => {
        getProps(proofInput)?.onChange?.({ target: { value: 'BAD PROOF!' } });
      });
      expect(findElement((n) => n.getAttribute?.('data-testid') === 'byob-proof-id-error')).not.toBeNull();
      const marginWithBadProof = findElement((n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-margin');
      expect(getProps(marginWithBadProof)?.disabled).toBe(true);
      const previewDisabled = [...capturedButtons].reverse().find((b) => b.testId === 'preview-upload-draft-btn');
      expect(previewDisabled?.disabled).toBe(true);

      // 5. Clicking "Use proof ID" on the passed server run fills Proof ID, enables Margin, and sends proofId + margin
      const useBtn2 = [...capturedButtons].reverse().find((b) => b.testId === 'use-proof-id-proof-srv-passed-01');
      act(() => {
        useBtn2!.onClick!();
      });
      const proofInputAfterPick = findElement(
        (n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-proof-id'
      );
      expect(getProps(proofInputAfterPick)?.value).toBe('proof-srv-passed-01');
      const marginAfterPick = findElement((n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-margin');
      expect(getProps(marginAfterPick)?.disabled).toBe(false);

      const previewReady = [...capturedButtons].reverse().find((b) => b.testId === 'preview-upload-draft-btn');
      expect(previewReady?.disabled).toBe(false);
      await act(async () => {
        await previewReady!.onClick!();
      });
      expect(previewBodies).toHaveLength(1);
      expect(previewBodies[0]).toMatchObject({
        kind: 'draft_benchmark_task',
        stagingId: 'stg-task-2',
        proofId: 'proof-srv-passed-01',
        margin: 0.1,
      });
      const text = dom.container.textContent ?? '';
      expect(text).toContain('Confirm & draft change set');
      expect(text.indexOf('Confirm & draft change set')).toBeLessThan(text.indexOf('Recent proof runs (3)'));
      expect(text.indexOf('Started proof run')).toBeLessThan(text.indexOf('Recent proof runs (3)'));

      // 6. Clicking "Select" on Task 1 in recent-staged-tasks switches back to Task 1 without re-uploading
      const selectTask1Btn = [...capturedButtons].reverse().find((b) => b.testId === 'select-staged-stg-task-1');
      expect(selectTask1Btn).toBeDefined();
      act(() => {
        selectTask1Btn!.onClick!();
      });
      expect(dom.container.textContent).toContain('Staged: custom/struct-task-1');
    } finally {
      vi.useRealTimers();
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('H10: auto-picks matchedServerProof.proofId when proveRun is empty, enabling Margin and forwarding proofId + margin', async () => {
    const previewBodies: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/cc/benchmarks/suites') {
          return Promise.resolve(new Response(JSON.stringify(SAMPLE_SUITES_RESPONSE), { status: 200 }));
        }
        if (url === '/api/cc/benchmarks/proof-runs') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                runs: [
                  {
                    run: 9101,
                    proofId: 'proof-server-auto-01',
                    taskSlug: 'auto-matched-task',
                    stagingId: 'stg-auto-match-01',
                    state: 'TERMINATED',
                    result: 'SUCCESS',
                    proofPassed: true,
                    url: 'https://ws.example/#job/902/run/9101',
                    startedAt: 1700000700000,
                  },
                ],
              }),
              { status: 200 }
            )
          );
        }
        if (url === '/api/cc/benchmarks/stage-task') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                staged: {
                  stagingId: 'stg-auto-match-01',
                  taskName: 'custom/auto-matched-task',
                  suggestedRepo: 'custom',
                  suggestedSlug: 'auto-matched-task',
                  instructionPreview: 'Solve structural check',
                  taskChecksum: 'c'.repeat(64),
                  hasMetricsJson: false,
                  files: [{ relPath: 'task.toml', bytes: 20, sha256: 'a'.repeat(64) }],
                  totalBytes: 20,
                  stagedAt: '2026-12-09T10:00:00Z',
                  expiresAt: '2026-12-09T10:30:00Z',
                },
              }),
              { status: 201 }
            )
          );
        }
        if (url === '/api/cc/draft/quick-preview') {
          if (typeof init?.body === 'string') {
            previewBodies.push(JSON.parse(init.body) as Record<string, unknown>);
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                proposalToken: 'tok-auto',
                changeId: 'chg-auto',
                action: 'draft_benchmark_task',
                summary: 'Preview ok',
                diffLines: [],
                caveats: [],
              }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );

    type DomNode = {
      tagName?: string;
      childNodes?: unknown[];
      getAttribute?: (k: string) => string | null;
    };

    const findElement = (predicate: (n: DomNode) => boolean): DomNode | null => {
      const stack: DomNode[] = [dom.container];
      while (stack.length > 0) {
        const node = stack.shift()!;
        if (predicate(node)) return node;
        for (const c of node.childNodes ?? []) {
          if (c && typeof c === 'object') stack.push(c as DomNode);
        }
      }
      return null;
    };

    const getProps = (el: DomNode | null) => {
      if (!el) return undefined;
      const propsKey = Object.keys(el as object).find((k) => k.startsWith('__reactProps$'));
      return (propsKey ? Object.getOwnPropertyDescriptor(el as object, propsKey)?.value : undefined) as
        | { disabled?: boolean; onChange?: (e: unknown) => unknown }
        | undefined;
    };

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const openUploadBtn = [...capturedButtons].reverse().find((b) => b.testId === 'open-upload-task-dialog');
      await act(async () => {
        openUploadBtn!.onClick!();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Stage task matching stg-auto-match-01 — WITHOUT running proveRun in this session or clicking "Use proof ID"
      const zipInput = findElement(
        (n) => n.tagName === 'INPUT' && Boolean(n.getAttribute?.('accept')?.includes('.zip'))
      );
      const fakeZip = {
        name: 'auto.zip',
        arrayBuffer: () => Promise.resolve(new Uint8Array([80, 75, 5, 6]).buffer),
      };
      await act(async () => {
        await getProps(zipInput)?.onChange?.({ target: { files: [fakeZip], value: 'auto.zip' } });
      });

      // Margin input is automatically enabled by matchedServerProof
      const marginEl = findElement((n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-margin');
      expect(getProps(marginEl)?.disabled).toBe(false);

      // Preview automatically sends matchedServerProof.proofId + margin
      const previewBtn = [...capturedButtons].reverse().find((b) => b.testId === 'preview-upload-draft-btn');
      await act(async () => {
        await previewBtn!.onClick!();
      });
      expect(previewBodies).toHaveLength(1);
      expect(previewBodies[0]).toMatchObject({
        kind: 'draft_benchmark_task',
        stagingId: 'stg-auto-match-01',
        proofId: 'proof-server-auto-01',
        margin: 0.1,
      });
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('batch-adopt + P1 margin rationale: multi-selects proven staged tasks into ONE draft_benchmark_task preview, disables unproven checkboxes, and forwards marginRationale', async () => {
    let stageSeq = 0;
    const previewBodies: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/cc/benchmarks/suites') {
          return Promise.resolve(new Response(JSON.stringify(SAMPLE_SUITES_RESPONSE), { status: 200 }));
        }
        if (url === '/api/cc/benchmarks/proof-runs') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                runs: [
                  {
                    run: 8001,
                    proofId: 'proof-batch-1',
                    taskSlug: 'fold-task-1',
                    stagingId: 'stg-batch-1',
                    state: 'TERMINATED',
                    result: 'SUCCESS',
                    proofPassed: true,
                    url: 'https://ws.example/#job/902/run/8001',
                    startedAt: 1700000500000,
                  },
                  {
                    run: 8002,
                    proofId: 'proof-batch-2',
                    taskSlug: 'fold-task-2',
                    stagingId: 'stg-batch-2',
                    state: 'TERMINATED',
                    result: 'SUCCESS',
                    proofPassed: true,
                    url: 'https://ws.example/#job/902/run/8002',
                    startedAt: 1700000400000,
                  },
                ],
              }),
              { status: 200 }
            )
          );
        }
        if (url === '/api/cc/benchmarks/stage-task') {
          stageSeq += 1;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                staged: {
                  stagingId: `stg-batch-${stageSeq}`,
                  taskName: `custom/fold-task-${stageSeq}`,
                  suggestedRepo: 'custom',
                  suggestedSlug: `fold-task-${stageSeq}`,
                  instructionPreview: 'Solve structural task',
                  taskChecksum: String(stageSeq).repeat(64).slice(0, 64),
                  hasMetricsJson: false,
                  files: [{ relPath: 'task.toml', bytes: 20, sha256: 'a'.repeat(64) }],
                  totalBytes: 20,
                  stagedAt: '2026-12-09T10:00:00Z',
                  expiresAt: '2026-12-09T10:30:00Z',
                },
              }),
              { status: 201 }
            )
          );
        }
        if (url === '/api/cc/draft/quick-preview') {
          if (typeof init?.body === 'string') {
            previewBodies.push(JSON.parse(init.body) as Record<string, unknown>);
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                proposalToken: 'tok-batch',
                changeId: 'chg-batch-1',
                action: 'draft_benchmark_task',
                summary: 'Batch preview ok',
                diffLines: [],
                caveats: [],
              }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );

    type DomNode = {
      tagName?: string;
      childNodes?: unknown[];
      textContent?: string | null;
      getAttribute?: (k: string) => string | null;
    };

    const findElement = (predicate: (n: DomNode) => boolean): DomNode | null => {
      const stack: DomNode[] = [dom.container];
      while (stack.length > 0) {
        const node = stack.shift()!;
        if (predicate(node)) return node;
        for (const c of node.childNodes ?? []) {
          if (c && typeof c === 'object') stack.push(c as DomNode);
        }
      }
      return null;
    };

    const getProps = (el: DomNode | null) => {
      if (!el) return undefined;
      const propsKey = Object.keys(el as object).find((k) => k.startsWith('__reactProps$'));
      return (propsKey ? Object.getOwnPropertyDescriptor(el as object, propsKey)?.value : undefined) as
        | { disabled?: boolean; onChange?: (e: unknown) => unknown; value?: string; checked?: boolean }
        | undefined;
    };

    const triggerZipStage = async () => {
      const zipInput = findElement(
        (n) => n.tagName === 'INPUT' && Boolean(n.getAttribute?.('accept')?.includes('.zip'))
      );
      const fakeZip = {
        name: 'task.zip',
        arrayBuffer: () => Promise.resolve(new Uint8Array([80, 75, 5, 6]).buffer),
      };
      await act(async () => {
        await getProps(zipInput)?.onChange?.({ target: { files: [fakeZip], value: 'task.zip' } });
      });
    };

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const openUploadBtn = [...capturedButtons].reverse().find((b) => b.testId === 'open-upload-task-dialog');
      await act(async () => {
        openUploadBtn!.onClick!();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Stage 3 tasks: stg-batch-1 (proven), stg-batch-2 (proven), stg-batch-3 (unproven)
      await triggerZipStage();
      await triggerZipStage();
      await triggerZipStage();

      const cb1 = findElement((n) => n.getAttribute?.('data-testid') === 'batch-select-stg-batch-1');
      const cb2 = findElement((n) => n.getAttribute?.('data-testid') === 'batch-select-stg-batch-2');
      const cb3 = findElement((n) => n.getAttribute?.('data-testid') === 'batch-select-stg-batch-3');
      expect(getProps(cb1)?.disabled).toBe(false);
      expect(getProps(cb2)?.disabled).toBe(false);
      expect(getProps(cb3)?.disabled).toBe(true);

      // Enter Advanced Margin rationale
      const rationaleInput = findElement(
        (n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-margin-rationale'
      );
      expect(rationaleInput).not.toBeNull();
      act(() => {
        getProps(rationaleInput)?.onChange?.({ target: { value: '10pt margin on fixed structural suite' } });
      });

      // Select all proven (2): preview button MUST stay disabled until suite placement is explicitly chosen
      const selectAllBtn = [...capturedButtons].reverse().find((b) => b.testId === 'select-all-proven-btn');
      expect(selectAllBtn).toBeDefined();
      act(() => {
        selectAllBtn!.onClick!();
      });

      const batchPreviewDisabled = [...capturedButtons].reverse().find((b) => b.testId === 'preview-batch-adopt-btn');
      expect(batchPreviewDisabled).toBeDefined();
      expect(batchPreviewDisabled?.disabled).toBe(true);

      // Explicitly choose suite placement in the batch bar
      const batchPlacementSel = findElement((n) => n.getAttribute?.('data-testid') === 'batch-placement-mode');
      expect(batchPlacementSel).not.toBeNull();
      act(() => {
        getProps(batchPlacementSel)?.onChange?.({ target: { value: 'general' } });
      });

      const batchPreviewBtn = [...capturedButtons].reverse().find((b) => b.testId === 'preview-batch-adopt-btn');
      expect(batchPreviewBtn).toBeDefined();
      expect(batchPreviewBtn?.disabled).toBe(false);
      await act(async () => {
        await batchPreviewBtn!.onClick!();
      });

      expect(previewBodies).toHaveLength(1);
      expect(previewBodies[0]?.kind).toBe('draft_benchmark_task');
      const tasks = previewBodies[0]?.tasks as Array<Record<string, unknown>>;
      expect(Array.isArray(tasks)).toBe(true);
      expect(tasks).toHaveLength(2);
      expect(tasks.map((t) => t.stagingId).sort()).toEqual(['stg-batch-1', 'stg-batch-2']);
      expect(tasks.map((t) => t.proofId).sort()).toEqual(['proof-batch-1', 'proof-batch-2']);
      for (const t of tasks) {
        expect(t.margin).toBe(0.1);
        expect(t.marginRationale).toBe('10pt margin on fixed structural suite');
      }

      // Single-task preview also forwards marginRationale (Seam-Audit P1)
      const selectTask1Btn = [...capturedButtons].reverse().find((b) => b.testId === 'select-staged-stg-batch-1');
      act(() => {
        selectTask1Btn!.onClick!();
      });
      const singlePreviewBtn = [...capturedButtons].reverse().find((b) => b.testId === 'preview-upload-draft-btn');
      await act(async () => {
        await singlePreviewBtn!.onClick!();
      });
      expect(previewBodies).toHaveLength(2);
      expect(previewBodies[1]?.marginRationale).toBe('10pt margin on fixed structural suite');
      expect(previewBodies[1]?.proofId).toBe('proof-batch-1');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('loads 13 volume-staged folders across reloads, dedupes duplicates to 9 unique proven targets (newest passing proof), and lets a 3-item batch set 3 distinct work types', async () => {
    const previewBodies: Array<Record<string, unknown>> = [];

    // 13 staged folders on volume: 4 copies of access-auditor (2 unproven, 2 proven at t=100 & t=200),
    // 2 copies of migration-validator (1 unproven, 1 proven at t=150), plus 7 single-copy proven tasks = 9 unique proven targets.
    const volumeTasks = [
      {
        stagingId: 'stg-aa-unproven-1',
        suggestedRepo: 'custom',
        suggestedSlug: 'access-auditor',
        taskName: 'custom/access-auditor',
        stagedAt: '2026-12-09T07:00:00Z',
        taskChecksum: null,
        fileCount: null,
        totalBytes: null,
        hasMetricsJson: null,
        usesFromSessionTemplate: null,
      },
      {
        stagingId: 'stg-aa-unproven-2',
        suggestedRepo: 'custom',
        suggestedSlug: 'access-auditor',
        taskName: 'custom/access-auditor',
        stagedAt: '2026-12-09T07:05:00Z',
        taskChecksum: null,
        fileCount: null,
        totalBytes: null,
        hasMetricsJson: null,
        usesFromSessionTemplate: null,
      },
      {
        stagingId: 'stg-aa-proven-old',
        suggestedRepo: 'custom',
        suggestedSlug: 'access-auditor',
        taskName: 'custom/access-auditor',
        stagedAt: '2026-12-09T07:10:00Z',
        taskChecksum: null,
        fileCount: null,
        totalBytes: null,
        hasMetricsJson: null,
        usesFromSessionTemplate: null,
      },
      {
        stagingId: 'stg-aa-proven-new',
        suggestedRepo: 'custom',
        suggestedSlug: 'access-auditor',
        taskName: 'custom/access-auditor',
        stagedAt: '2026-12-09T07:20:00Z',
        taskChecksum: null,
        fileCount: null,
        totalBytes: null,
        hasMetricsJson: null,
        usesFromSessionTemplate: null,
      },
      {
        stagingId: 'stg-mv-unproven-1',
        suggestedRepo: 'custom',
        suggestedSlug: 'migration-validator',
        taskName: 'custom/migration-validator',
        stagedAt: '2026-12-09T07:12:00Z',
        taskChecksum: null,
        fileCount: null,
        totalBytes: null,
        hasMetricsJson: null,
        usesFromSessionTemplate: null,
      },
      {
        stagingId: 'stg-mv-proven-1',
        suggestedRepo: 'custom',
        suggestedSlug: 'migration-validator',
        taskName: 'custom/migration-validator',
        stagedAt: '2026-12-09T07:15:00Z',
        taskChecksum: null,
        fileCount: null,
        totalBytes: null,
        hasMetricsJson: null,
        usesFromSessionTemplate: null,
      },
      ...[
        'lineage-tracer',
        'schema-drifter',
        'policy-checker',
        'budget-guard',
        'cost-optimizer',
        'query-rewriter',
        'incident-triager',
      ].map((slug, idx) => ({
        stagingId: `stg-uniq-${idx + 1}`,
        suggestedRepo: 'custom',
        suggestedSlug: slug,
        taskName: `custom/${slug}`,
        stagedAt: `2026-12-09T08:0${idx}:00Z`,
        taskChecksum: null,
        fileCount: null,
        totalBytes: null,
        hasMetricsJson: null,
        usesFromSessionTemplate: null,
      })),
    ];

    const proofRuns = [
      {
        run: 9001,
        proofId: 'proof-aa-old',
        taskSlug: 'access-auditor',
        stagingId: 'stg-aa-proven-old',
        state: 'TERMINATED',
        result: 'SUCCESS',
        proofPassed: true,
        url: null,
        startedAt: 1700000100000,
      },
      {
        run: 9002,
        proofId: 'proof-aa-new',
        taskSlug: 'access-auditor',
        stagingId: 'stg-aa-proven-new',
        state: 'TERMINATED',
        result: 'SUCCESS',
        proofPassed: true,
        url: null,
        startedAt: 1700000200000,
      },
      {
        run: 9003,
        proofId: 'proof-mv-1',
        taskSlug: 'migration-validator',
        stagingId: 'stg-mv-proven-1',
        state: 'TERMINATED',
        result: 'SUCCESS',
        proofPassed: true,
        url: null,
        startedAt: 1700000150000,
      },
      ...[
        'lineage-tracer',
        'schema-drifter',
        'policy-checker',
        'budget-guard',
        'cost-optimizer',
        'query-rewriter',
        'incident-triager',
      ].map((slug, idx) => ({
        run: 9010 + idx,
        proofId: `proof-uniq-${idx + 1}`,
        taskSlug: slug,
        stagingId: `stg-uniq-${idx + 1}`,
        state: 'TERMINATED',
        result: 'SUCCESS',
        proofPassed: true,
        url: null,
        startedAt: 1700000300000 + idx * 1000,
      })),
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/cc/benchmarks/suites') {
          const suitesWithWorkTypes = {
            ...SAMPLE_SUITES_RESPONSE,
            suites: SAMPLE_SUITES_RESPONSE.suites.map((s) =>
              s.isActiveDefault
                ? {
                    ...s,
                    profile: {
                      suite_role: 'value' as const,
                      raw_suite_role: 'value',
                      margin: 0.1,
                      margin_rationale: null,
                      power: null,
                      target_gain: null,
                      pre_registration_digest: null,
                      anchors: null,
                      sample_manifest: null,
                      guard_catch_15pt: null,
                      false_approve_rate: null,
                      false_block_rate: null,
                      guard_false_alarm_rate: null,
                      work_types: ['sql', 'ops', 'feature', 'refactor'],
                    },
                  }
                : s
            ),
          };
          return Promise.resolve(new Response(JSON.stringify(suitesWithWorkTypes), { status: 200 }));
        }
        if (url === '/api/cc/benchmarks/staged') {
          return Promise.resolve(new Response(JSON.stringify({ tasks: volumeTasks, problem: null }), { status: 200 }));
        }
        if (url === '/api/cc/benchmarks/proof-runs') {
          return Promise.resolve(new Response(JSON.stringify({ runs: proofRuns }), { status: 200 }));
        }
        if (url === '/api/cc/draft/quick-preview') {
          if (typeof init?.body === 'string') {
            previewBodies.push(JSON.parse(init.body) as Record<string, unknown>);
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                proposalToken: 'tok-vol-batch',
                changeId: 'chg-vol-batch-1',
                action: 'draft_benchmark_task',
                summary: 'Volume batch preview ok',
                diffLines: [],
                caveats: [],
              }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );

    type DomNode = {
      tagName?: string;
      childNodes?: unknown[];
      textContent?: string | null;
      getAttribute?: (k: string) => string | null;
    };
    const findElement = (predicate: (n: DomNode) => boolean): DomNode | null => {
      const stack: DomNode[] = [dom.container];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        if (predicate(cur)) return cur;
        if (Array.isArray(cur.childNodes)) {
          for (const child of cur.childNodes) {
            if (child && typeof child === 'object') stack.push(child as DomNode);
          }
        }
      }
      return null;
    };
    const getProps = (el: DomNode | null) => {
      if (!el) return undefined;
      const propsKey = Object.keys(el as object).find((k) => k.startsWith('__reactProps$'));
      return (propsKey ? Object.getOwnPropertyDescriptor(el as object, propsKey)?.value : undefined) as
        | { disabled?: boolean; onChange?: (e: unknown) => unknown; value?: string; checked?: boolean }
        | undefined;
    };

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const openUploadBtn = [...capturedButtons].reverse().find((b) => b.testId === 'open-upload-task-dialog');
      await act(async () => {
        openUploadBtn!.onClick!();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Heading no longer says "in this session"
      const stagedPanel = findElement((n) => n.getAttribute?.('data-testid') === 'recent-staged-tasks');
      expect(stagedPanel).not.toBeNull();
      expect(stagedPanel?.textContent ?? '').toContain('Staged tasks (9)');
      expect((stagedPanel?.textContent ?? '').toLowerCase()).not.toContain('in this session');

      // Duplicate unproven/older copies of access-auditor and migration-validator are hidden; newest passing proof wins
      expect(findElement((n) => n.getAttribute?.('data-testid') === 'recent-staged-row-stg-aa-unproven-1')).toBeNull();
      expect(findElement((n) => n.getAttribute?.('data-testid') === 'recent-staged-row-stg-aa-proven-old')).toBeNull();
      expect(findElement((n) => n.getAttribute?.('data-testid') === 'recent-staged-row-stg-mv-unproven-1')).toBeNull();
      expect(findElement((n) => n.getAttribute?.('data-testid') === 'batch-select-stg-aa-proven-new')).not.toBeNull();

      // 1) Click "Select all proven (9)", explicitly choose general suite placement in batch bar, and preview
      const selectAllBtn = [...capturedButtons].reverse().find((b) => b.testId === 'select-all-proven-btn');
      expect(selectAllBtn).toBeDefined();
      act(() => {
        selectAllBtn!.onClick!();
      });
      const batchPreviewBeforePlacement = [...capturedButtons]
        .reverse()
        .find((b) => b.testId === 'preview-batch-adopt-btn');
      expect(batchPreviewBeforePlacement?.disabled).toBe(true);

      const batchPlacementSel = findElement((n) => n.getAttribute?.('data-testid') === 'batch-placement-mode');
      expect(batchPlacementSel).not.toBeNull();
      act(() => {
        getProps(batchPlacementSel)?.onChange?.({ target: { value: 'general' } });
      });

      const batchPreviewBtn = [...capturedButtons].reverse().find((b) => b.testId === 'preview-batch-adopt-btn');
      expect(batchPreviewBtn?.disabled).toBe(false);
      await act(async () => {
        await batchPreviewBtn!.onClick!();
      });
      expect(previewBodies).toHaveLength(1);
      const nineTasks = previewBodies[0]?.tasks as Array<{
        stagingId: string;
        taskRepo: string;
        taskSlug: string;
        proofId?: string;
        workType?: string;
      }>;
      expect(nineTasks).toHaveLength(9);
      expect(new Set(nineTasks.map((t) => `${t.taskRepo}/${t.taskSlug}`)).size).toBe(9);
      const aaItem = nineTasks.find((t) => t.taskSlug === 'access-auditor');
      expect(aaItem).toMatchObject({ stagingId: 'stg-aa-proven-new', proofId: 'proof-aa-new' });

      // 2) Clear, check 3 tasks, and set 3 DISTINCT work types via per-row selects
      const clearBtn = [...capturedButtons].reverse().find((b) => b.testId === 'clear-batch-select-btn');
      act(() => {
        clearBtn!.onClick!();
      });
      const threeSids = ['stg-aa-proven-new', 'stg-mv-proven-1', 'stg-uniq-1'];
      for (const sid of threeSids) {
        const cb = findElement((n) => n.getAttribute?.('data-testid') === `batch-select-${sid}`);
        act(() => {
          getProps(cb)?.onChange?.({ target: { checked: true } });
        });
      }
      // Each checked row has a work-type select defaulting to 'general'
      const sel1 = findElement((n) => n.getAttribute?.('data-testid') === 'batch-work-type-stg-aa-proven-new');
      const sel2 = findElement((n) => n.getAttribute?.('data-testid') === 'batch-work-type-stg-mv-proven-1');
      const sel3 = findElement((n) => n.getAttribute?.('data-testid') === 'batch-work-type-stg-uniq-1');
      expect(sel1).not.toBeNull();
      expect(sel2).not.toBeNull();
      expect(sel3).not.toBeNull();
      expect(getProps(sel1)?.value).toBe('general');

      // Dropdown options come strictly from target suite profile work_types + general + Custom... (no invented presets)
      const optionValues = ((sel1?.childNodes ?? []) as DomNode[]).map((opt) => getProps(opt)?.value ?? '');
      expect(optionValues).toEqual(['general', 'sql', 'ops', 'feature', 'refactor', '__custom__']);
      expect(optionValues.includes('security-and-access')).toBe(false);
      expect(optionValues.includes('migrations-and-ops')).toBe(false);
      expect(optionValues.includes('data-and-science')).toBe(false);

      act(() => {
        getProps(sel1)?.onChange?.({ target: { value: 'sql' } });
        getProps(sel2)?.onChange?.({ target: { value: 'ops' } });
        getProps(sel3)?.onChange?.({ target: { value: 'feature' } });
      });

      const preview3Btn = [...capturedButtons].reverse().find((b) => b.testId === 'preview-batch-adopt-btn');
      await act(async () => {
        await preview3Btn!.onClick!();
      });
      expect(previewBodies).toHaveLength(2);
      const threeTasks = previewBodies[1]?.tasks as Array<{ stagingId: string; workType?: string }>;
      expect(threeTasks).toHaveLength(3);
      const wtBySid: Record<string, string | undefined> = Object.fromEntries(
        threeTasks.map((t) => [t.stagingId, t.workType])
      );
      expect(wtBySid).toEqual({
        'stg-aa-proven-new': 'sql',
        'stg-mv-proven-1': 'ops',
        'stg-uniq-1': 'feature',
      });
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('MUST 2 + SHOULD 2: prunes deleted in-tab staged tasks on GET /staged refresh and surfaces 403 scope errors', async () => {
    let stagedApiMode: 'initial' | 'deleted' | 'forbidden' = 'initial';

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/cc/benchmarks/suites') {
          return Promise.resolve(new Response(JSON.stringify(SAMPLE_SUITES_RESPONSE), { status: 200 }));
        }
        if (url === '/api/cc/benchmarks/proof-runs') {
          return Promise.resolve(new Response(JSON.stringify({ runs: [] }), { status: 200 }));
        }
        if (url === '/api/cc/benchmarks/stage-task') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                staged: {
                  stagingId: 'stg-in-tab-ephemeral',
                  taskName: 'custom/ephemeral-task',
                  suggestedRepo: 'custom',
                  suggestedSlug: 'ephemeral-task',
                  taskChecksum: 'e'.repeat(64),
                  hasMetricsJson: false,
                  usesFromSessionTemplate: false,
                  files: [{ relPath: 'task.toml', bytes: 20, sha256: 'a'.repeat(64) }],
                  totalBytes: 20,
                  stagedAt: '2026-12-09T10:00:00Z',
                  expiresAt: '2026-12-09T10:30:00Z',
                },
              }),
              { status: 201 }
            )
          );
        }
        if (url === '/api/cc/benchmarks/staged') {
          if (stagedApiMode === 'forbidden') {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  error: 'your cap-admin session is missing the required permission scope: visit /.auth/sign_out',
                  nextAction: 'Sign out via /.auth/sign_out and sign back in.',
                }),
                { status: 403 }
              )
            );
          }
          if (stagedApiMode === 'deleted') {
            return Promise.resolve(new Response(JSON.stringify({ tasks: [], problem: null }), { status: 200 }));
          }
          return Promise.resolve(new Response(JSON.stringify({ tasks: [], problem: null }), { status: 200 }));
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );

    type DomNode = {
      tagName?: string;
      childNodes?: unknown[];
      textContent?: string | null;
      getAttribute?: (k: string) => string | null;
    };
    const findElement = (predicate: (n: DomNode) => boolean): DomNode | null => {
      const stack: DomNode[] = [dom.container];
      while (stack.length > 0) {
        const cur = stack.shift()!;
        if (predicate(cur)) return cur;
        for (const c of cur.childNodes ?? []) {
          if (c && typeof c === 'object') stack.push(c as DomNode);
        }
      }
      return null;
    };
    const getProps = (el: DomNode | null) => {
      if (!el) return undefined;
      const k = Object.keys(el as object).find((x) => x.startsWith('__reactProps$'));
      return (k ? Object.getOwnPropertyDescriptor(el as object, k)?.value : undefined) as
        | { onChange?: (e: unknown) => Promise<void> }
        | undefined;
    };

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const openBtn = [...capturedButtons].reverse().find((b) => b.testId === 'open-upload-task-dialog');
      await act(async () => {
        openBtn!.onClick!();
        await Promise.resolve();
      });

      // Stage an in-tab task -> appears in Staged tasks
      const zipInput = findElement(
        (n) => n.tagName === 'INPUT' && Boolean(n.getAttribute?.('accept')?.includes('.zip'))
      );
      const fakeZip = { arrayBuffer: () => Promise.resolve(new Uint8Array([0x50, 0x4b, 0x05, 0x06]).buffer) };
      await act(async () => {
        await getProps(zipInput)?.onChange?.({ target: { files: [fakeZip], value: 'task.zip' } });
      });
      expect(
        findElement((n) => n.getAttribute?.('data-testid') === 'recent-staged-row-stg-in-tab-ephemeral')
      ).not.toBeNull();

      // Now Python deletes the folder -> Refresh triggers GET /staged returning [] -> UI prunes stg-in-tab-ephemeral!
      stagedApiMode = 'deleted';
      const refreshBtn = [...capturedButtons].reverse().find((b) => b.text.includes('Refresh'));
      expect(refreshBtn).toBeDefined();
      await act(async () => {
        refreshBtn!.onClick!();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(
        findElement((n) => n.getAttribute?.('data-testid') === 'recent-staged-row-stg-in-tab-ephemeral')
      ).toBeNull();

      // SHOULD 2: 403 from GET /staged surfaces staged-list-error with /.auth/sign_out hint (not swallowed)
      stagedApiMode = 'forbidden';
      const refreshBtn2 = [...capturedButtons].reverse().find((b) => b.text.includes('Refresh'));
      await act(async () => {
        refreshBtn2!.onClick!();
        await Promise.resolve();
        await Promise.resolve();
      });
      const errNode = findElement((n) => n.getAttribute?.('data-testid') === 'staged-list-error');
      expect(errNode).not.toBeNull();
      expect(errNode?.textContent ?? '').toContain('/.auth/sign_out');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('editing a proven volume-rehydrated staged task under Advanced invalidates its stale server proof, disables Margin and batch checkbox, and omits margin + proofId in quick-preview', async () => {
    const previewBodies: Array<Record<string, unknown>> = [];
    const stagedId = 'stg-rehydrated-edit-01';

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/cc/benchmarks/suites') {
          return Promise.resolve(new Response(JSON.stringify(SAMPLE_SUITES_RESPONSE), { status: 200 }));
        }
        if (url === '/api/cc/benchmarks/staged') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                tasks: [
                  {
                    stagingId: stagedId,
                    suggestedRepo: 'custom',
                    suggestedSlug: 'rehydrated-edit-task',
                    taskName: 'custom/rehydrated-edit-task',
                    stagedAt: '2026-12-09T09:00:00Z',
                    taskChecksum: null,
                    fileCount: null,
                    totalBytes: null,
                    hasMetricsJson: null,
                    usesFromSessionTemplate: null,
                  },
                ],
                problem: null,
              }),
              { status: 200 }
            )
          );
        }
        if (url === '/api/cc/benchmarks/proof-runs') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                runs: [
                  {
                    run: 7701,
                    proofId: 'proof-rehydrated-stale',
                    taskSlug: 'rehydrated-edit-task',
                    stagingId: stagedId,
                    state: 'TERMINATED',
                    result: 'SUCCESS',
                    proofPassed: true,
                    url: 'https://ws.example/#job/902/run/7701',
                    startedAt: 1700000200000,
                  },
                ],
              }),
              { status: 200 }
            )
          );
        }
        if (url === `/api/cc/benchmarks/staged-task/${stagedId}/files`) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                stagingId: stagedId,
                studioGenerated: false,
                taskChecksum: '1'.repeat(64),
                files: [{ relPath: 'instruction.md', content: '# Old\n', bytes: 6, sha256: '2'.repeat(64) }],
              }),
              { status: 200 }
            )
          );
        }
        if (url === `/api/cc/benchmarks/staged-task/${stagedId}/edit`) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                staged: {
                  stagingId: stagedId,
                  taskName: 'custom/rehydrated-edit-task',
                  suggestedRepo: 'custom',
                  suggestedSlug: 'rehydrated-edit-task',
                  taskChecksum: '9'.repeat(64),
                  hasMetricsJson: false,
                  usesFromSessionTemplate: false,
                  files: [{ relPath: 'instruction.md', bytes: 14, sha256: '8'.repeat(64) }],
                  totalBytes: 14,
                  stagedAt: '2026-12-09T09:00:00Z',
                  expiresAt: '2026-12-09T10:30:00Z',
                },
                changed: true,
                proofInvalidated: true,
                previousChecksum: '1'.repeat(64),
                newChecksum: '9'.repeat(64),
              }),
              { status: 200 }
            )
          );
        }
        if (url === '/api/cc/draft/quick-preview') {
          if (typeof init?.body === 'string') {
            previewBodies.push(JSON.parse(init.body) as Record<string, unknown>);
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                proposalToken: 'tok-edit',
                changeId: 'chg-edit-1',
                action: 'draft_benchmark_task',
                summary: 'Preview ok',
                diffLines: [],
                caveats: [],
              }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );

    type DomNode = {
      tagName?: string;
      childNodes?: unknown[];
      textContent?: string | null;
      getAttribute?: (k: string) => string | null;
    };
    const findElement = (predicate: (n: DomNode) => boolean): DomNode | null => {
      const stack: DomNode[] = [dom.container];
      while (stack.length > 0) {
        const cur = stack.shift()!;
        if (predicate(cur)) return cur;
        for (const c of cur.childNodes ?? []) {
          if (c && typeof c === 'object') stack.push(c as DomNode);
        }
      }
      return null;
    };
    const getProps = (el: DomNode | null) => {
      if (!el) return undefined;
      const k = Object.keys(el as object).find((x) => x.startsWith('__reactProps$'));
      return (k ? Object.getOwnPropertyDescriptor(el as object, k)?.value : undefined) as
        | Record<string, unknown>
        | undefined;
    };

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      const openBtn = [...capturedButtons].reverse().find((b) => b.testId === 'open-upload-task-dialog');
      await act(async () => {
        openBtn!.onClick!();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Select the volume-rehydrated proven task -> Margin AND batch checkbox are initially enabled!
      const selectBtn = [...capturedButtons].reverse().find((b) => b.testId === `select-staged-${stagedId}`);
      expect(selectBtn).toBeDefined();
      act(() => {
        selectBtn!.onClick!();
      });
      const marginBefore = findElement((n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-margin');
      expect(getProps(marginBefore)?.disabled).toBe(false);
      const batchCbBefore = findElement((n) => n.getAttribute?.('data-testid') === `batch-select-${stagedId}`);
      expect(getProps(batchCbBefore)?.disabled).toBe(false);

      // Open Advanced task editor, edit instruction.md, and save
      const editorDetails = findElement((n) => n.getAttribute?.('data-testid') === 'task-advanced-editor');
      expect(editorDetails).not.toBeNull();
      await act(async () => {
        const onToggle = getProps(editorDetails)?.onToggle as
          | ((e: { currentTarget: { open: boolean } }) => void)
          | undefined;
        onToggle?.({ currentTarget: { open: true } });
        await Promise.resolve();
        await Promise.resolve();
      });
      const textarea = findElement((n) => n.getAttribute?.('data-testid') === 'task-edit-textarea');
      act(() => {
        const onChange = getProps(textarea)?.onChange as ((e: { target: { value: string } }) => void) | undefined;
        onChange?.({ target: { value: '# Edited rehydrated task\n' } });
      });
      const saveEditBtn = [...capturedButtons].reverse().find((b) => b.testId === 'save-task-edits-btn');
      await act(async () => {
        await saveEditBtn!.onClick!();
      });

      // Stale server proof MUST be invalidated: banner shown, Margin & batch checkbox disabled, quick-preview omits margin + proofId!
      expect(findElement((n) => n.getAttribute?.('data-testid') === 'proof-invalidated-banner')).not.toBeNull();
      const marginAfter = findElement((n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-margin');
      expect(getProps(marginAfter)?.disabled).toBe(true);
      const batchCbAfter = findElement((n) => n.getAttribute?.('data-testid') === `batch-select-${stagedId}`);
      expect(getProps(batchCbAfter)?.disabled).toBe(true);

      const previewBtn = [...capturedButtons].reverse().find((b) => b.testId === 'preview-upload-draft-btn');
      await act(async () => {
        await previewBtn!.onClick!();
      });
      expect(previewBodies).toHaveLength(1);
      expect(previewBodies[0]?.margin).toBeUndefined();
      expect(previewBodies[0]?.proofId).toBeUndefined();
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('BUG-5 & BUG-7: retries proof polling across transient errors, shows red "Proof failed" + detail in both dialog & panel on exit-0 proofPassed=false, rejects invalid margins strictly (no silent 0.1 coercion), and blocks/omits marginRationale when unproven', async () => {
    // Pure helper checks
    expect(parseStrictMargin('0.10')).toEqual({ value: 0.1, error: null });
    expect(parseStrictMargin('0.25')).toEqual({ value: 0.25, error: null });
    for (const bad of ['', '   ', '0', '-0.05', '1', '1.2', 'abc', 'NaN']) {
      const parsed = parseStrictMargin(bad);
      expect(parsed.value).toBeNull();
      expect(parsed.error).toContain('strictly between 0 and 1');
    }
    expect(
      describeProofRunStatus({
        state: 'TERMINATED',
        result: 'SUCCESS',
        summary: { proofPassed: false, status: 'oracle=0, nop=0' },
        error: null,
      })
    ).toEqual({
      tone: 'bad',
      label: 'Proof failed',
      busy: false,
      detail: 'oracle=0, nop=0',
    });

    vi.useFakeTimers();
    let pollAttempts = 0;
    const previewBodies: Array<Record<string, unknown>> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/cc/benchmarks/suites') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                catalog: 'cap_cat',
                target: 'dev',
                activeEvalSuite: 'envs/dev/suites/own-work.yaml',
                suites: [
                  {
                    suitePath: 'envs/dev/suites/own-work.yaml',
                    suiteName: 'own-work',
                    group: 'general',
                    isActiveDefault: true,
                    isEditable: true,
                    tasks: [],
                    unprovenTasks: [],
                  },
                ],
                customTasks: [],
                proofQueryError: null,
                problem: null,
              }),
              { status: 200 }
            )
          );
        }
        if (url === '/api/cc/benchmarks/proof-runs') {
          return Promise.resolve(new Response(JSON.stringify({ runs: [] }), { status: 200 }));
        }
        if (url === '/api/cc/benchmarks/staged') {
          return Promise.resolve(new Response(JSON.stringify({ tasks: [] }), { status: 200 }));
        }
        if (url === '/api/cc/benchmarks/stage-task') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                staged: {
                  stagingId: 'stg-bug57',
                  taskName: 'custom/bug57-task',
                  suggestedRepo: 'custom',
                  suggestedSlug: 'bug57-task',
                  instructionPreview: 'Solve bug57',
                  taskChecksum: 'c'.repeat(64),
                  hasMetricsJson: false,
                  files: [{ relPath: 'task.toml', bytes: 20, sha256: 'd'.repeat(64) }],
                  totalBytes: 20,
                  stagedAt: '2026-12-10T08:00:00Z',
                  expiresAt: '2026-12-10T08:30:00Z',
                },
              }),
              { status: 201 }
            )
          );
        }
        if (url === '/api/cc/benchmarks/prove-uploaded') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                run: 7701,
                proofId: 'proof-bug57-01',
                taskSlug: 'bug57-task',
                stagingId: 'stg-bug57',
              }),
              { status: 200 }
            )
          );
        }
        if (url === '/api/cc/benchmarks/runs/7701') {
          pollAttempts += 1;
          // 1st poll: transient HTTP 502 error -> MUST NOT kill polling!
          if (pollAttempts === 1) {
            return Promise.resolve(new Response('Bad Gateway', { status: 502 }));
          }
          // 2nd poll: transient network error -> MUST still retry!
          if (pollAttempts === 2) {
            return Promise.reject(new Error('network blip'));
          }
          // 3rd poll: exit-0 TERMINATED/SUCCESS with proofPassed=false -> MUST show red "Proof failed" + detail in BOTH dialog and panel!
          return Promise.resolve(
            new Response(
              JSON.stringify({
                runId: 7701,
                state: 'TERMINATED',
                result: 'SUCCESS',
                url: 'https://example.databricks.com/jobs/1/runs/7701',
                generateSummary: {
                  status: 'oracle=0, nop=0',
                  proofPassed: false,
                  proofId: 'proof-bug57-01',
                },
                error: null,
              }),
              { status: 200 }
            )
          );
        }
        if (url === '/api/cc/draft/quick-preview') {
          if (typeof init?.body === 'string') {
            previewBodies.push(JSON.parse(init.body) as Record<string, unknown>);
          }
          return Promise.resolve(
            new Response(
              JSON.stringify({
                proposalToken: 'tok-bug57',
                changeId: 'chg-bug57',
                action: 'draft_benchmark_task',
                summary: 'Preview ok',
                diffLines: [],
                caveats: [],
              }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel />
      </MemoryRouter>,
      dom.container
    );

    type DomNode = {
      tagName?: string;
      childNodes?: unknown[];
      textContent?: string | null;
      getAttribute?: (k: string) => string | null;
    };
    const findElement = (predicate: (n: DomNode) => boolean): DomNode | null => {
      const stack: DomNode[] = [dom.container];
      while (stack.length > 0) {
        const node = stack.shift()!;
        if (predicate(node)) return node;
        for (const c of node.childNodes ?? []) {
          if (c && typeof c === 'object') stack.push(c as DomNode);
        }
      }
      return null;
    };
    const getProps = (el: DomNode | null) => {
      if (!el) return undefined;
      const propsKey = Object.keys(el as object).find((k) => k.startsWith('__reactProps$'));
      return (propsKey ? Object.getOwnPropertyDescriptor(el as object, propsKey)?.value : undefined) as
        | { disabled?: boolean; onChange?: (e: unknown) => unknown; value?: string }
        | undefined;
    };

    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // Open upload dialog and stage a task
      const openBtn = [...capturedButtons].reverse().find((b) => b.testId === 'open-upload-task-dialog');
      act(() => {
        openBtn!.onClick!();
      });
      const zipInput = findElement(
        (n) => n.tagName === 'INPUT' && Boolean(n.getAttribute?.('accept')?.includes('.zip'))
      );
      const fakeZip = {
        name: 'bug57.zip',
        arrayBuffer: () => Promise.resolve(new Uint8Array([80, 75, 3, 4]).buffer),
      };
      await act(async () => {
        await getProps(zipInput)?.onChange?.({ target: { files: [fakeZip], value: 'bug57.zip' } });
      });

      // BUG-7(b): Unproven task disables #byob-margin-rationale and omits marginRationale from quick-preview.
      const rationaleWhileUnproven = findElement(
        (n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-margin-rationale'
      );
      expect(getProps(rationaleWhileUnproven)?.disabled).toBe(true);
      // Even if a rationale value was somehow present in state, unproven preview MUST omit marginRationale.
      act(() => {
        getProps(rationaleWhileUnproven)?.onChange?.({ target: { value: 'stale rationale while unproven' } });
      });
      const previewUnprovenBtn = [...capturedButtons].reverse().find((b) => b.testId === 'preview-upload-draft-btn');
      await act(async () => {
        await previewUnprovenBtn!.onClick!();
      });
      expect(previewBodies).toHaveLength(1);
      expect(previewBodies[0]?.margin).toBeUndefined();
      expect(previewBodies[0]?.marginRationale).toBeUndefined();

      // BUG-5(a)-(c): Start proof inside the open Upload dialog
      const proveBtn = [...capturedButtons].reverse().find((b) => b.testId === 'prove-staged-task-btn');
      act(() => {
        proveBtn!.onClick!();
      });
      const confirmProveBtn = [...capturedButtons].reverse().find((b) => b.testId === 'prove-confirm-submit');
      await act(async () => {
        await confirmProveBtn!.onClick!();
      });

      // Dialog immediately shows live RUNNING state + running note
      const dialogStatusRunning = findElement(
        (n) => n.getAttribute?.('data-testid') === 'prove-uploaded-dialog-status'
      );
      expect(dialogStatusRunning?.textContent).toContain('RUNNING');
      expect(findElement((n) => n.getAttribute?.('data-testid') === 'proof-dialog-running-note')).not.toBeNull();

      // 1st poll (HTTP 502): shows temporary retry warning and schedules retry
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
        await Promise.resolve();
      });
      expect(pollAttempts).toBe(1);
      expect(
        findElement((n) => n.getAttribute?.('data-testid') === 'proof-dialog-poll-warning')?.textContent
      ).toContain('retrying');

      // 2nd poll (network error): STILL retries!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
        await Promise.resolve();
      });
      expect(pollAttempts).toBe(2);

      // 3rd poll (TERMINATED / SUCCESS with proofPassed=false): clears retry warning, renders red "Proof failed" + detail in BOTH dialog and outer panel!
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
        await Promise.resolve();
      });
      expect(pollAttempts).toBe(3);
      expect(findElement((n) => n.getAttribute?.('data-testid') === 'proof-dialog-poll-warning')).toBeNull();
      const dialogStatusFailed = findElement((n) => n.getAttribute?.('data-testid') === 'prove-uploaded-dialog-status');
      expect(dialogStatusFailed?.textContent).toContain('Proof failed');
      expect(dialogStatusFailed?.textContent).toContain('oracle=0, nop=0');
      expect(dialogStatusFailed?.textContent).not.toContain('TERMINATED (SUCCESS)');
      const outerStatusFailed = findElement((n) => n.getAttribute?.('data-testid') === 'prove-uploaded-status');
      expect(outerStatusFailed?.textContent).toContain('Proof failed');
      expect(outerStatusFailed?.textContent).toContain('oracle=0, nop=0');
      expect(outerStatusFailed?.textContent).not.toContain('TERMINATED (SUCCESS)');

      // BUG-7(a): Supply a valid manual proofId so Margin + Margin rationale unlock, then enter invalid margins ("0", "abc", "1")
      const proofInput = findElement((n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-proof-id');
      act(() => {
        getProps(proofInput)?.onChange?.({ target: { value: 'proof-manual-valid-01' } });
      });
      const rationaleProven = findElement(
        (n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-margin-rationale'
      );
      expect(getProps(rationaleProven)?.disabled).toBe(false);

      const marginInput = findElement((n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-margin');
      expect(getProps(marginInput)?.disabled).toBe(false);
      for (const badMargin of ['0', 'abc', '1']) {
        act(() => {
          getProps(marginInput)?.onChange?.({ target: { value: badMargin } });
        });
        expect(findElement((n) => n.getAttribute?.('data-testid') === 'byob-margin-error')?.textContent).toContain(
          'strictly between 0 and 1'
        );
        const disabledPreview = [...capturedButtons].reverse().find((b) => b.testId === 'preview-upload-draft-btn');
        expect(disabledPreview?.disabled).toBe(true);
      }

      // Fixing margin to "0.15" clears error, re-enables preview, and sends exact margin: 0.15 + marginRationale
      act(() => {
        getProps(marginInput)?.onChange?.({ target: { value: '0.15' } });
      });
      expect(findElement((n) => n.getAttribute?.('data-testid') === 'byob-margin-error')).toBeNull();
      const enabledPreview = [...capturedButtons].reverse().find((b) => b.testId === 'preview-upload-draft-btn');
      expect(enabledPreview?.disabled).toBe(false);
      await act(async () => {
        await enabledPreview!.onClick!();
      });
      expect(previewBodies).toHaveLength(2);
      expect(previewBodies[1]?.margin).toBe(0.15);
      expect(previewBodies[1]?.marginRationale).toBe('stale rationale while unproven');
    } finally {
      vi.useRealTimers();
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('Spec 1 Quarantine Head 3: renders quarantined tasks banner and Quarantined badge on matching custom task rows', async () => {
    const dom = installTestDom();
    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn((url: unknown) => {
      const s = String(url);
      if (s.includes('/api/cc/benchmarks/suites')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(SAMPLE_SUITES_RESPONSE),
        } as Response);
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ tasks: [], runs: [] }),
      } as Response);
    }) as typeof fetch;

    const firstTask = SAMPLE_SUITES_RESPONSE.customTasks[0];
    const mounted = mountReact(
      <MemoryRouter>
        <BenchmarkTaskUploadPanel
          quarantinedTasks={[
            {
              task_name: firstTask.taskName ?? firstTask.taskSlug,
              task_checksum: firstTask.taskChecksum,
              recorded_at: '2026-12-10T10:00:00Z',
              source_run_id: 'job-quar-77',
              answered_by: 'reviewer',
              proof_status: 'needs_reproof',
            },
          ]}
        />
      </MemoryRouter>,
      dom.container
    );
    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const findByTestId = (id: string) => {
        const stack: Array<typeof dom.container> = [dom.container];
        while (stack.length > 0) {
          const cur = stack.pop()!;
          if (cur.getAttribute?.('data-testid') === id) return cur;
          for (const child of cur.childNodes ?? []) {
            stack.push(child as typeof dom.container);
          }
        }
        return null;
      };
      const banner = findByTestId('benchmarks-quarantined-tasks-banner');
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain('1 quarantined task (excluded from evals)');
      expect(banner?.textContent).toContain('job-quar-77');
      expect(banner?.textContent).toContain('needs re-proof');
      const badge = findByTestId(`task-quarantined-badge-${firstTask.taskSlug}`);
      expect(badge).not.toBeNull();
      expect(badge?.textContent).toContain('Quarantined');
    } finally {
      mounted.unmount();
      dom.cleanup();
      globalThis.fetch = origFetch;
    }
  });
});
