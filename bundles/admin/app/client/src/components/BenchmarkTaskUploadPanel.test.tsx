import type { ReactNode } from 'react';
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '@/lib/test-dom';
import type { BenchmarkSuitesResponse } from '../../../shared/benchmark-types';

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

import { BenchmarkTaskUploadPanel } from './BenchmarkTaskUploadPanel';
import { MeasureCandidateModal } from './MeasureCandidateModal';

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

afterEach(() => {
  capturedButtons.length = 0;
  vi.restoreAllMocks();
});

describe('BenchmarkTaskUploadPanel', () => {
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

      // Honest proof status badges & suite groups are immediately visible
      expect(initialTxt).toContain('Verified');
      expect(initialTxt).toContain('Not proven');
      expect(initialTxt).toContain('Active default & general suites');
      expect(initialTxt).toContain('Opt-in targeted suites');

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

      // Last remaining task in active default suite `own-work` must be disabled
      const disableOwnWork = [...capturedButtons].reverse().find((b) => b.text.trim() === 'Disable in own-work');
      expect(disableOwnWork?.disabled).toBe(true);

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
                  proofId: 'proof-session-1',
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

      // 3. After session proof passes -> Preview includes margin
      const previewBtn2 = [...capturedButtons].reverse().find((b) => b.text.includes('Preview governed change set'));
      expect(previewBtn2).toBeDefined();
      await act(async () => {
        await previewBtn2!.onClick!();
      });
      expect(previewBodies).toHaveLength(2);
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
      generateSummary: {
        kind: 'prove',
        proofPassed: false,
        proofChecks: { oraclePassed: false, nopPassed: false, agentRan: true },
        reasons: ['oracle failed'],
      },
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
          genId: 'proof-struct-901',
          taskSlug: 'my-task',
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
});
