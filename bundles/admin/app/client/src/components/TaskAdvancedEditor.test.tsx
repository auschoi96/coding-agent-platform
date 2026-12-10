import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../lib/test-dom';
import type { StagedBenchmarkTaskSummary } from '../../../shared/benchmark-types';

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

import { TaskAdvancedEditor } from './TaskAdvancedEditor';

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
});
