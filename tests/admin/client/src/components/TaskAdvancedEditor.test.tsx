import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../lib/test-dom';
import type { StagedBenchmarkTaskSummary } from '@app/shared/benchmark-types';

const capturedButtons: Array<{ testId?: string; disabled?: boolean; onClick?: () => unknown; text?: string }> = [];

vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: ({ children, ...rest }: { children?: unknown; [k: string]: unknown }) => (
    <div {...rest}>{children as never}</div>
  ),
  AlertTitle: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  AlertDescription: ({ children }: { children?: unknown }) => <div>{children as never}</div>,
  Badge: ({ children }: { children?: unknown }) => <span>{children as never}</span>,
  Button: ({
    children,
    onClick,
    disabled,
    ...rest
  }: {
    children?: unknown;
    onClick?: () => unknown;
    disabled?: boolean;
    [k: string]: unknown;
  }) => {
    const testId = typeof rest['data-testid'] === 'string' ? rest['data-testid'] : undefined;
    capturedButtons.push({ testId, disabled, onClick });
    return (
      <button type="button" disabled={disabled} data-testid={testId} onClick={onClick}>
        {children as never}
      </button>
    );
  },
}));

vi.mock('@/components/ui', () => ({
  Failed: ({ error }: { error: string }) => <div data-testid="editor-error">{error}</div>,
}));

import { TaskAdvancedEditor } from '@/components/TaskAdvancedEditor';
import { compileMetricTemplatesToTaskArtifacts } from '@app/server/metric-template';

type DomNode = {
  tagName?: string;
  open?: boolean;
  childNodes?: unknown[];
  textContent?: string | null;
  getAttribute?: (k: string) => string | null;
};

function findNode(root: DomNode, predicate: (n: DomNode) => boolean): DomNode | null {
  const stack: DomNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.shift()!;
    if (predicate(cur)) return cur;
    for (const c of cur.childNodes ?? []) {
      if (c && typeof c === 'object') stack.push(c as DomNode);
    }
  }
  return null;
}

function getReactProps(el: DomNode | null): Record<string, unknown> | undefined {
  if (!el) return undefined;
  const k = Object.keys(el as object).find((x) => x.startsWith('__reactProps$'));
  return (k ? Object.getOwnPropertyDescriptor(el as object, k)?.value : undefined) as
    | Record<string, unknown>
    | undefined;
}

afterEach(() => {
  vi.unstubAllGlobals();
  capturedButtons.length = 0;
});

describe('TaskAdvancedEditor', () => {
  it('keeps Studio files readable without edit or compile controls, including across task switches', async () => {
    const manual: StagedBenchmarkTaskSummary = {
      stagingId: 'stg-111111111111111111111111',
      suggestedRepo: 'studio-demo',
      suggestedSlug: 'example',
      taskName: 'studio-demo/example',
      taskChecksum: '',
      files: [],
      totalBytes: 0,
      hasMetricsJson: false,
      usesFromSessionTemplate: false,
      stagedAt: '2026-12-19T10:00:00Z',
      expiresAt: '',
    };
    const generated = { ...manual, stagingId: 'stg-222222222222222222222222' };
    const requests = vi.fn((url: string) => {
      const studioGenerated = url.includes(generated.stagingId);
      return Promise.resolve(
        Response.json({
          stagingId: studioGenerated ? generated.stagingId : manual.stagingId,
          studioGenerated,
          files: [
            { relPath: 'instruction.md', content: studioGenerated ? 'Generated instructions' : 'Manual instructions' },
          ],
        })
      );
    });
    vi.stubGlobal('fetch', requests);
    const dom = installTestDom();
    const editor = (staged: StagedBenchmarkTaskSummary) => (
      <TaskAdvancedEditor staged={staged} onTaskEdited={vi.fn()} />
    );
    const mounted = mountReact(editor(manual), dom.container);
    const node = (id: string) => findNode(dom.container, (n) => n.getAttribute?.('data-testid') === id);
    const open = () =>
      act(async () => {
        const toggle = getReactProps(node('task-advanced-editor'))?.onToggle as (event: unknown) => void;
        toggle({ currentTarget: { open: true } });
        await Promise.resolve();
      });
    try {
      await open();
      expect(node('save-task-edits-btn')).not.toBeNull();
      expect(node('compile-metrics-submit-btn')).not.toBeNull();
      mounted.rerender(editor(generated));
      expect(node('task-compile-metrics-section')).toBeNull();
      await open();
      expect(dom.container.textContent).toContain('Generated instructions');
      expect(dom.container.textContent).toContain('read-only');
      expect(dom.container.textContent).toContain('Fix');
      expect(findNode(dom.container, (n) => ['BUTTON', 'INPUT', 'TEXTAREA'].includes(n.tagName ?? ''))).toBeNull();
      expect(requests.mock.calls.map(([url]) => url)).toEqual(
        [manual, generated].map((s) => `/api/cc/benchmarks/staged-task/${s.stagingId}/files`)
      );
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('starts collapsed, loads files when opened, adds tests/metrics.json, and saves edits with proofInvalidated callback', async () => {
    const staged: StagedBenchmarkTaskSummary = {
      stagingId: 'stg-111111111111111111111111',
      suggestedRepo: 'custom',
      suggestedSlug: 'edit-demo',
      taskName: 'custom/edit-demo',
      taskChecksum: 'a'.repeat(64),
      files: [{ relPath: 'instruction.md', bytes: 12, sha256: 'b'.repeat(64) }],
      totalBytes: 12,
      hasMetricsJson: false,
      usesFromSessionTemplate: false,
      stagedAt: '2026-12-09T10:00:00Z',
      expiresAt: '2026-12-09T10:30:00Z',
    };

    const editPayloads: Array<{ headers?: Record<string, string>; body?: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === `/api/cc/benchmarks/staged-task/${staged.stagingId}/files`) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                stagingId: staged.stagingId,
                studioGenerated: false,
                taskChecksum: staged.taskChecksum,
                files: [
                  {
                    relPath: 'instruction.md',
                    content: '# Initial\n',
                    bytes: 10,
                    sha256: 'b'.repeat(64),
                  },
                ],
              }),
              { status: 200 }
            )
          );
        }
        if (url === `/api/cc/benchmarks/staged-task/${staged.stagingId}/edit`) {
          editPayloads.push({
            headers: init?.headers as Record<string, string> | undefined,
            body: typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
          });
          return Promise.resolve(
            new Response(
              JSON.stringify({
                staged: { ...staged, taskChecksum: 'c'.repeat(64), hasMetricsJson: true },
                changed: true,
                proofInvalidated: true,
                previousChecksum: staged.taskChecksum,
                newChecksum: 'c'.repeat(64),
              }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const onTaskEdited = vi.fn();
    const dom = installTestDom();
    const mounted = mountReact(<TaskAdvancedEditor staged={staged} onTaskEdited={onTaskEdited} />, dom.container);

    try {
      const details = findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'task-advanced-editor');
      expect(details).not.toBeNull();
      expect(getReactProps(details)?.open).toBe(false);

      // Opening the Advanced disclosure triggers GET /files
      await act(async () => {
        const onToggle = getReactProps(details)?.onToggle as
          | ((e: { currentTarget: { open: boolean } }) => void)
          | undefined;
        onToggle?.({ currentTarget: { open: true } });
        await Promise.resolve();
        await Promise.resolve();
      });

      const notice = findNode(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'task-edit-invalidation-notice'
      );
      expect(notice?.textContent ?? '').toContain('Editing forces re-Prove');

      const textarea = findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'task-edit-textarea');
      expect(getReactProps(textarea)?.value).toBe('# Initial\n');

      // Edit instruction.md and add tests/metrics.json
      act(() => {
        const onChange = getReactProps(textarea)?.onChange as ((e: { target: { value: string } }) => void) | undefined;
        onChange?.({ target: { value: '# Revised instruction\n' } });
      });
      const addMetricsBtn = [...capturedButtons].reverse().find((b) => b.testId === 'task-edit-add-metrics-btn');
      expect(addMetricsBtn).toBeDefined();
      act(() => {
        addMetricsBtn!.onClick!();
      });

      // Save edits
      const saveBtn = [...capturedButtons].reverse().find((b) => b.testId === 'save-task-edits-btn');
      expect(saveBtn?.disabled).toBe(false);
      await act(async () => {
        await saveBtn!.onClick!();
      });

      expect(editPayloads).toHaveLength(1);
      expect(editPayloads[0]?.headers?.['X-CAP-Request']).toBe('1');
      const sentEdits = editPayloads[0]?.body?.edits as Array<{ relPath: string; content: string }>;
      expect(sentEdits.map((e) => e.relPath).sort()).toEqual(['instruction.md', 'tests/metrics.json']);
      const seededMetrics = JSON.parse(sentEdits.find((e) => e.relPath === 'tests/metrics.json')?.content ?? '{}') as {
        schema_version?: number;
        metrics?: Record<string, { kind?: string; source?: string }>;
      };
      expect(seededMetrics.schema_version).toBe(2);
      expect(seededMetrics.metrics?.example_metric?.kind).toBe('side');
      expect(seededMetrics.metrics?.example_metric?.source).toBe('collector');
      expect(onTaskEdited).toHaveBeenCalledWith(expect.objectContaining({ taskChecksum: 'c'.repeat(64) }), true);
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('compiles unit_pass_ratio + collector via real compiler, omits CLI override in study mode, allows CLI allowlist in inline mode, and fails closed on 400', async () => {
    const staged: StagedBenchmarkTaskSummary = {
      stagingId: 'stg-222222222222222222222222',
      suggestedRepo: 'custom',
      suggestedSlug: 'metrics-demo',
      taskName: 'custom/metrics-demo',
      taskChecksum: 'a'.repeat(64),
      files: [{ relPath: 'instruction.md', bytes: 12, sha256: 'b'.repeat(64) }],
      totalBytes: 12,
      hasMetricsJson: false,
      usesFromSessionTemplate: false,
      stagedAt: '2026-12-13T10:00:00Z',
      expiresAt: '2026-12-13T10:30:00Z',
    };

    const unitPassTemplate = {
      schema_version: 1,
      template_id: 'unit_pass',
      name: 'unit_pass_ratio',
      description: 'Hidden pytest check fraction',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      unit: null,
      source: 'tests',
    };
    const collectorTemplate = {
      schema_version: 1,
      template_id: 'ruff_gate',
      name: 'ruff_gate_ratio',
      description: 'Fraction of ruff lint checks passing',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      unit: null,
      gating_threshold: 1.0,
      source: 'collector',
      provenance: 'parent-process',
      command: { argv: ['sdk-cli', 'check', '--json'], cwd: '/app', timeout_sec: 90 },
      parse: { mode: 'json_path_ratio', passed_expr: '$.passed', total_expr: '$.total', on_parse_error: 'fail_closed' },
    };

    let diskFiles = [{ relPath: 'instruction.md', content: '# Metrics task\n', bytes: 15, sha256: 'b'.repeat(64) }];
    const compilePayloads: Array<{ headers?: Record<string, string>; body?: Record<string, unknown> }> = [];
    let failNextCompile = false;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === `/api/cc/benchmarks/staged-task/${staged.stagingId}/files`) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                stagingId: staged.stagingId,
                studioGenerated: false,
                taskChecksum: staged.taskChecksum,
                files: diskFiles,
              }),
              { status: 200 }
            )
          );
        }
        if (url === `/api/cc/benchmarks/staged-task/${staged.stagingId}/compile-metrics`) {
          const parsedBody =
            typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
          compilePayloads.push({
            headers: init?.headers as Record<string, string> | undefined,
            body: parsedBody,
          });
          if (failNextCompile) {
            return Promise.resolve(
              new Response(JSON.stringify({ error: 'oracle-recomputed is refused on gating metrics.' }), {
                status: 400,
              })
            );
          }
          // Run the REAL compiler against the editor's ACTUAL request payload.
          const rawTemplates =
            parsedBody && 'metrics' in parsedBody ? parsedBody.metrics : [unitPassTemplate, collectorTemplate];
          const allowedExecs =
            parsedBody && Array.isArray(parsedBody.subject_allowed_executables)
              ? (parsedBody.subject_allowed_executables as string[])
              : ['sdk-cli'];
          const testIds =
            parsedBody && parsedBody.test_ids_by_metric && typeof parsedBody.test_ids_by_metric === 'object'
              ? (parsedBody.test_ids_by_metric as Record<string, string[]>)
              : undefined;
          const compiled = compileMetricTemplatesToTaskArtifacts(rawTemplates, {
            subjectAllowedExecutables: allowedExecs,
            testIdsByMetric: testIds,
          });
          if (!compiled.ok) {
            return Promise.resolve(
              new Response(JSON.stringify({ error: `Metric compilation refused: ${compiled.errors.join(' ')}` }), {
                status: 400,
              })
            );
          }
          const artifacts = compiled.value;
          diskFiles = [
            { relPath: 'instruction.md', content: '# Metrics task\n', bytes: 15, sha256: 'b'.repeat(64) },
            {
              relPath: 'tests/metrics.json',
              content: artifacts.metricsJsonText,
              bytes: artifacts.metricsJsonText.length,
              sha256: '1'.repeat(64),
            },
            ...(artifacts.collectorsJsonText !== null
              ? [
                  {
                    relPath: 'tests/collectors.json',
                    content: artifacts.collectorsJsonText,
                    bytes: artifacts.collectorsJsonText.length,
                    sha256: '2'.repeat(64),
                  },
                ]
              : []),
          ];
          return Promise.resolve(
            new Response(
              JSON.stringify({
                staged: {
                  ...staged,
                  taskChecksum: 'e'.repeat(64),
                  hasMetricsJson: true,
                  files: diskFiles.map(({ relPath, bytes, sha256 }) => ({ relPath, bytes, sha256 })),
                },
                changed: true,
                proofInvalidated: true,
                previousChecksum: staged.taskChecksum,
                newChecksum: 'e'.repeat(64),
                metricsDoc: artifacts.metricsDoc,
                collectorsDoc: artifacts.collectorsDoc,
                provenanceByMetric: artifacts.provenanceByMetric,
              }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const onTaskEdited = vi.fn();
    const dom = installTestDom();
    const mounted = mountReact(<TaskAdvancedEditor staged={staged} onTaskEdited={onTaskEdited} />, dom.container);

    try {
      const details = findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'task-advanced-editor');
      await act(async () => {
        const onToggle = getReactProps(details)?.onToggle as
          | ((e: { currentTarget: { open: boolean } }) => void)
          | undefined;
        onToggle?.({ currentTarget: { open: true } });
        await Promise.resolve();
        await Promise.resolve();
      });

      // Study mode must NOT render the manual CLI allowlist input.
      expect(
        findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'compile-metrics-cli-allowlist-input')
      ).toBeNull();

      const studyInput = findNode(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'compile-metrics-study-id-input'
      );
      const testIdsInput = findNode(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'compile-metrics-test-ids-input'
      );
      expect(testIdsInput).not.toBeNull();
      act(() => {
        (getReactProps(studyInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
          target: { value: 'study-metrics-1' },
        });
        (getReactProps(testIdsInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
          target: { value: JSON.stringify({ unit_pass_ratio: ['tests/hidden/test_core.py::test_ok'] }) },
        });
      });

      const compileBtn = [...capturedButtons].reverse().find((b) => b.testId === 'compile-metrics-submit-btn');
      expect(compileBtn).toBeDefined();
      await act(async () => {
        await compileBtn!.onClick!();
      });

      expect(compilePayloads).toHaveLength(1);
      expect(compilePayloads[0]?.headers?.['X-CAP-Request']).toBe('1');
      expect(compilePayloads[0]?.body).toEqual({
        study_id: 'study-metrics-1',
        test_ids_by_metric: { unit_pass_ratio: ['tests/hidden/test_core.py::test_ok'] },
      });
      expect('subject_allowed_executables' in (compilePayloads[0]?.body ?? {})).toBe(false);
      expect(onTaskEdited).toHaveBeenCalledWith(expect.objectContaining({ taskChecksum: 'e'.repeat(64) }), true);
      const notice = findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'task-compile-metrics-notice');
      expect(notice?.textContent ?? '').toContain('tests/metrics.json + tests/collectors.json');
      expect(notice?.textContent ?? '').toContain('unit_pass_ratio=tests');
      expect(notice?.textContent ?? '').toContain('ruff_gate_ratio=parent-process');
      const textarea = findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'task-edit-textarea');
      const textareaVal = getReactProps(textarea)?.value;
      expect(typeof textareaVal === 'string' ? textareaVal : '').toContain('tests/hidden/test_core.py::test_ok');

      // Inline mode DOES expose subject_allowed_executables and sends it alongside test_ids_by_metric.
      const inlineModeBtn = [...capturedButtons].reverse().find((b) => b.testId === 'compile-metrics-mode-inline');
      act(() => {
        inlineModeBtn!.onClick!();
      });
      const cliInput = findNode(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'compile-metrics-cli-allowlist-input'
      );
      expect(cliInput).not.toBeNull();
      const jsonInput = findNode(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'compile-metrics-json-input'
      );
      act(() => {
        (getReactProps(jsonInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
          target: { value: JSON.stringify([unitPassTemplate, collectorTemplate]) },
        });
        (getReactProps(cliInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
          target: { value: 'sdk-cli, ruff' },
        });
      });
      const compileBtnInline = [...capturedButtons].reverse().find((b) => b.testId === 'compile-metrics-submit-btn');
      await act(async () => {
        await compileBtnInline!.onClick!();
      });
      expect(compilePayloads).toHaveLength(2);
      expect(compilePayloads[1]?.body).toEqual({
        metrics: [unitPassTemplate, collectorTemplate],
        subject_allowed_executables: ['sdk-cli', 'ruff'],
        test_ids_by_metric: { unit_pass_ratio: ['tests/hidden/test_core.py::test_ok'] },
      });

      // Inline mode error path (400 oracle-recomputed refusal) fails closed
      act(() => {
        (getReactProps(jsonInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
          target: { value: JSON.stringify([{ name: 'bad_metric', provenance: 'oracle-recomputed' }]) },
        });
      });
      failNextCompile = true;
      const compileBtn2 = [...capturedButtons].reverse().find((b) => b.testId === 'compile-metrics-submit-btn');
      await act(async () => {
        await compileBtn2!.onClick!();
      });
      expect(compilePayloads).toHaveLength(3);
      expect(onTaskEdited).toHaveBeenCalledTimes(2);
      const errNode = findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'editor-error');
      expect(errNode?.textContent ?? '').toContain('oracle-recomputed');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('reloads canonical server files when stale collectors.json is cleared and honors changed=false/proofInvalidated=false', async () => {
    const staged: StagedBenchmarkTaskSummary = {
      stagingId: 'stg-333333333333333333333333',
      suggestedRepo: 'custom',
      suggestedSlug: 'clear-collectors',
      taskName: 'custom/clear-collectors',
      taskChecksum: 'a'.repeat(64),
      files: [
        { relPath: 'instruction.md', bytes: 12, sha256: 'b'.repeat(64) },
        { relPath: 'tests/collectors.json', bytes: 99, sha256: 'c'.repeat(64) },
      ],
      totalBytes: 111,
      hasMetricsJson: false,
      usesFromSessionTemplate: false,
      stagedAt: '2026-12-13T10:00:00Z',
      expiresAt: '2026-12-13T10:30:00Z',
    };

    const staleCollectorsText = JSON.stringify(
      { schema_version: 1, collectors: [{ name: 'stale_collector', provenance: 'parent-process' }] },
      null,
      2
    );
    const clearedCollectorsText = `${JSON.stringify({ schema_version: 1, collectors: [] }, null, 2)}\n`;
    const compiledMetricsText = `${JSON.stringify(
      {
        schema_version: 2,
        metrics: {
          unit_pass_ratio: {
            kind: 'gating',
            direction: 'higher_is_better',
            range: [0, 1],
            source: 'tests',
            tests: ['tests/hidden/test_a.py::test_ok'],
          },
        },
      },
      null,
      2
    )}\n`;

    let filesGetCount = 0;
    let compileCallCount = 0;
    let currentDiskFiles = [
      { relPath: 'instruction.md', content: '# Task\n', bytes: 7, sha256: 'b'.repeat(64) },
      {
        relPath: 'tests/collectors.json',
        content: staleCollectorsText,
        bytes: staleCollectorsText.length,
        sha256: 'c'.repeat(64),
      },
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === `/api/cc/benchmarks/staged-task/${staged.stagingId}/files`) {
          filesGetCount += 1;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                stagingId: staged.stagingId,
                studioGenerated: false,
                taskChecksum: compileCallCount === 0 ? staged.taskChecksum : 'f'.repeat(64),
                files: currentDiskFiles,
              }),
              { status: 200 }
            )
          );
        }
        if (url === `/api/cc/benchmarks/staged-task/${staged.stagingId}/compile-metrics`) {
          compileCallCount += 1;
          currentDiskFiles = [
            { relPath: 'instruction.md', content: '# Task\n', bytes: 7, sha256: 'b'.repeat(64) },
            {
              relPath: 'tests/metrics.json',
              content: compiledMetricsText,
              bytes: compiledMetricsText.length,
              sha256: '1'.repeat(64),
            },
            {
              relPath: 'tests/collectors.json',
              content: clearedCollectorsText,
              bytes: clearedCollectorsText.length,
              sha256: '2'.repeat(64),
            },
          ];
          const isNoop = compileCallCount >= 2;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                staged: {
                  ...staged,
                  taskChecksum: 'f'.repeat(64),
                  hasMetricsJson: true,
                  files: currentDiskFiles.map(({ relPath, bytes, sha256 }) => ({ relPath, bytes, sha256 })),
                },
                changed: !isNoop,
                proofInvalidated: !isNoop,
                previousChecksum: isNoop ? 'f'.repeat(64) : staged.taskChecksum,
                newChecksum: 'f'.repeat(64),
                metricsDoc: JSON.parse(compiledMetricsText) as Record<string, unknown>,
                collectorsDoc: null,
                provenanceByMetric: { unit_pass_ratio: 'tests' },
              }),
              { status: 200 }
            )
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const onTaskEdited = vi.fn();
    const dom = installTestDom();
    const mounted = mountReact(<TaskAdvancedEditor staged={staged} onTaskEdited={onTaskEdited} />, dom.container);

    try {
      const details = findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'task-advanced-editor');
      await act(async () => {
        (getReactProps(details)?.onToggle as ((e: { currentTarget: { open: boolean } }) => void) | undefined)?.({
          currentTarget: { open: true },
        });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(filesGetCount).toBe(1);

      const studyInput = findNode(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'compile-metrics-study-id-input'
      );
      act(() => {
        (getReactProps(studyInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
          target: { value: 'study-clear-1' },
        });
      });

      // 1st compile: server clears stale tests/collectors.json (collectorsDoc=null)
      const compileBtn1 = [...capturedButtons].reverse().find((b) => b.testId === 'compile-metrics-submit-btn');
      await act(async () => {
        await compileBtn1!.onClick!();
      });
      expect(filesGetCount).toBe(2);
      const collectorsTab = [...capturedButtons]
        .reverse()
        .find((b) => b.testId === 'task-edit-file-tests/collectors.json');
      expect(collectorsTab).toBeDefined();
      act(() => {
        collectorsTab!.onClick!();
      });
      const textarea = findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'task-edit-textarea');
      const rawCollectorsVal = getReactProps(textarea)?.value;
      const collectorsText = typeof rawCollectorsVal === 'string' ? rawCollectorsVal : '';
      expect(collectorsText).not.toContain('stale_collector');
      expect(JSON.parse(collectorsText)).toEqual({ schema_version: 1, collectors: [] });
      const notice1 = findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'task-compile-metrics-notice');
      expect(notice1?.textContent ?? '').toContain('cleared stale tests/collectors.json');
      expect(notice1?.textContent ?? '').toContain('Prior proof invalidated');

      // 2nd compile: identical result -> changed=false, proofInvalidated=false (must NOT claim proof invalidated)
      const compileBtn2 = [...capturedButtons].reverse().find((b) => b.testId === 'compile-metrics-submit-btn');
      await act(async () => {
        await compileBtn2!.onClick!();
      });
      expect(filesGetCount).toBe(3);
      const notice2 = findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'task-compile-metrics-notice');
      expect(notice2?.textContent ?? '').toContain('No content changes detected');
      expect(notice2?.textContent ?? '').not.toContain('Prior proof invalidated');
      expect(onTaskEdited).toHaveBeenLastCalledWith(expect.objectContaining({ taskChecksum: 'f'.repeat(64) }), false);
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('blocks compile when compiled targets are dirty, locks concurrent edits while compiling, and drops delayed responses after switching stagingId', async () => {
    const taskA: StagedBenchmarkTaskSummary = {
      stagingId: 'stg-aaaaaaaaaaaaaaaaaaaaaaaa',
      suggestedRepo: 'custom',
      suggestedSlug: 'task-a',
      taskName: 'custom/task-a',
      taskChecksum: 'a'.repeat(64),
      files: [
        { relPath: 'instruction.md', bytes: 8, sha256: '1'.repeat(64) },
        { relPath: 'tests/metrics.json', bytes: 20, sha256: '2'.repeat(64) },
      ],
      totalBytes: 28,
      hasMetricsJson: true,
      usesFromSessionTemplate: false,
      stagedAt: '2026-12-13T10:00:00Z',
      expiresAt: '2026-12-13T10:30:00Z',
    };
    const taskB: StagedBenchmarkTaskSummary = {
      ...taskA,
      stagingId: 'stg-bbbbbbbbbbbbbbbbbbbbbbbb',
      suggestedSlug: 'task-b',
      taskName: 'custom/task-b',
      taskChecksum: 'b'.repeat(64),
    };

    let compileCalls = 0;
    let resolveDelayedCompile!: (r: Response) => void;
    const delayedCompilePromise = new Promise<Response>((resolve) => {
      resolveDelayedCompile = resolve;
    });

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === `/api/cc/benchmarks/staged-task/${taskA.stagingId}/files`) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                stagingId: taskA.stagingId,
                studioGenerated: false,
                taskChecksum: taskA.taskChecksum,
                files: [
                  { relPath: 'instruction.md', content: '# Task A\n', bytes: 9, sha256: '1'.repeat(64) },
                  {
                    relPath: 'tests/metrics.json',
                    content: '{"schema_version":2,"metrics":{}}\n',
                    bytes: 34,
                    sha256: '2'.repeat(64),
                  },
                ],
              }),
              { status: 200 }
            )
          );
        }
        if (url === `/api/cc/benchmarks/staged-task/${taskB.stagingId}/files`) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                stagingId: taskB.stagingId,
                studioGenerated: false,
                taskChecksum: taskB.taskChecksum,
                files: [{ relPath: 'instruction.md', content: '# Task B\n', bytes: 9, sha256: '3'.repeat(64) }],
              }),
              { status: 200 }
            )
          );
        }
        if (url === `/api/cc/benchmarks/staged-task/${taskA.stagingId}/compile-metrics`) {
          compileCalls += 1;
          return delayedCompilePromise;
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const onTaskEdited = vi.fn();
    const dom = installTestDom();
    const mounted = mountReact(<TaskAdvancedEditor staged={taskA} onTaskEdited={onTaskEdited} />, dom.container);

    try {
      const details = findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'task-advanced-editor');
      await act(async () => {
        (getReactProps(details)?.onToggle as ((e: { currentTarget: { open: boolean } }) => void) | undefined)?.({
          currentTarget: { open: true },
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      // Dirty tests/metrics.json -> compile must be blocked with warning and 0 fetch calls
      const metricsTab = [...capturedButtons].reverse().find((b) => b.testId === 'task-edit-file-tests/metrics.json');
      act(() => {
        metricsTab!.onClick!();
      });
      const textarea = findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'task-edit-textarea');
      act(() => {
        (getReactProps(textarea)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
          target: { value: '{"schema_version":2,"metrics":{"unsaved":{}}}\n' },
        });
      });

      const dirtyWarn = findNode(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'compile-metrics-dirty-warning'
      );
      expect(dirtyWarn).not.toBeNull();
      expect(dirtyWarn?.textContent ?? '').toContain('tests/metrics.json');
      const blockedCompileBtn = [...capturedButtons].reverse().find((b) => b.testId === 'compile-metrics-submit-btn');
      expect(blockedCompileBtn?.disabled).toBe(true);
      await act(async () => {
        await blockedCompileBtn!.onClick!();
      });
      expect(compileCalls).toBe(0);

      // Revert edits -> compile becomes enabled
      act(() => {
        (getReactProps(textarea)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
          target: { value: '{"schema_version":2,"metrics":{}}\n' },
        });
      });
      const studyInput = findNode(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'compile-metrics-study-id-input'
      );
      act(() => {
        (getReactProps(studyInput)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
          target: { value: 'study-delayed-1' },
        });
      });

      // Trigger in-flight compile for Task A without awaiting resolution
      const compileBtnA = [...capturedButtons].reverse().find((b) => b.testId === 'compile-metrics-submit-btn');
      expect(compileBtnA?.disabled).toBe(false);
      act(() => {
        void compileBtnA!.onClick!();
      });
      expect(compileCalls).toBe(1);

      // While compiling, textarea & save button must be locked against concurrent edits
      const lockedTextarea = findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'task-edit-textarea');
      expect(getReactProps(lockedTextarea)?.disabled).toBe(true);
      act(() => {
        (getReactProps(lockedTextarea)?.onChange as ((e: { target: { value: string } }) => void) | undefined)?.({
          target: { value: 'CONCURRENT_EDIT_SHOULD_NOT_APPLY' },
        });
      });
      const stillTextarea = findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'task-edit-textarea');
      const stillVal = getReactProps(stillTextarea)?.value;
      expect(typeof stillVal === 'string' ? stillVal : '').not.toContain('CONCURRENT_EDIT_SHOULD_NOT_APPLY');

      // Switch staged prop to Task B BEFORE Task A's compile resolves
      act(() => {
        mounted.rerender(<TaskAdvancedEditor staged={taskB} onTaskEdited={onTaskEdited} />);
      });

      // Now resolve Task A's delayed response
      await act(async () => {
        resolveDelayedCompile(
          new Response(
            JSON.stringify({
              staged: { ...taskA, taskChecksum: '9'.repeat(64) },
              changed: true,
              proofInvalidated: true,
              previousChecksum: taskA.taskChecksum,
              newChecksum: '9'.repeat(64),
              metricsDoc: { schema_version: 2, metrics: {} },
              collectorsDoc: null,
              provenanceByMetric: {},
            }),
            { status: 200 }
          )
        );
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Delayed response for Task A must be completely ignored!
      expect(onTaskEdited).not.toHaveBeenCalled();
      expect(
        findNode(dom.container, (n) => n.getAttribute?.('data-testid') === 'task-compile-metrics-notice')
      ).toBeNull();
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });
});
