import { act, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router';
import { installTestDom, mountReact } from '../lib/test-dom';
import { BenchmarkTaskUploadPanel } from '@/components/BenchmarkTaskUploadPanel';

const capturedButtons: Array<{ text: string; disabled?: boolean; testId?: string; onClick?: () => void }> = [];

function extractText(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (node && typeof node === 'object' && 'props' in node) {
    return extractText((node as { props?: { children?: unknown } }).props?.children);
  }
  return '';
}

vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: ({ children, ...rest }: { children?: ReactNode; [k: string]: unknown }) => (
    <div data-testid={rest['data-testid'] as string | undefined}>{children}</div>
  ),
  AlertTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AlertDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Badge: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  Button: ({
    children,
    disabled,
    onClick,
    ...rest
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onClick?: () => void;
    [k: string]: unknown;
  }) => {
    const testId = rest['data-testid'] as string | undefined;
    capturedButtons.push({ text: extractText(children), disabled, testId, onClick });
    return (
      <button type="button" data-testid={testId} disabled={disabled} onClick={onClick}>
        {children}
      </button>
    );
  },
  Card: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  CardTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Dialog: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Empty: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  EmptyDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  EmptyHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  EmptyTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Popover: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverContent: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Skeleton: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Table: ({ children }: { children?: ReactNode }) => <table>{children}</table>,
  TableBody: ({ children }: { children?: ReactNode }) => <tbody>{children}</tbody>,
  TableCell: ({ children }: { children?: ReactNode }) => <td>{children}</td>,
  TableHead: ({ children }: { children?: ReactNode }) => <th>{children}</th>,
  TableHeader: ({ children }: { children?: ReactNode }) => <thead>{children}</thead>,
  TableRow: ({ children }: { children?: ReactNode }) => <tr>{children}</tr>,
}));

const SUITES_FIXTURE = {
  target: 'prod',
  catalog: 'test_cat',
  activeEvalSuite: 'envs/prod/suites/own-work.yaml',
  suites: [
    {
      suitePath: 'envs/prod/suites/own-work.yaml',
      suiteName: 'own-work',
      group: 'general' as const,
      isActiveDefault: true,
      isEditable: true,
      tasks: ['tasks/custom/existing-task'],
      profile: {
        suite_role: null,
        raw_suite_role: null,
        margin: 0.1,
        margin_rationale: null,
        power: null,
        target_gain: null,
        pre_registration_digest: null,
        anchors: [],
        sample_manifest: null,
        guard_catch_15pt: null,
        false_approve_rate: null,
        false_block_rate: null,
        guard_false_alarm_rate: null,
        work_types: ['sql', 'ops', 'feature'],
      },
    },
  ],
  customTasks: [],
  proofQueryError: null,
  problem: null,
};

type DomNode = {
  tagName?: string;
  childNodes?: unknown[];
  textContent?: string | null;
  getAttribute?: (k: string) => string | null;
};

function findElement(root: DomNode, predicate: (n: DomNode) => boolean): DomNode | null {
  const stack: DomNode[] = [root];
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
}

function getProps(el: DomNode | null) {
  if (!el) return undefined;
  const key = Object.keys(el as object).find((k) => k.startsWith('__reactProps$'));
  return (key ? Object.getOwnPropertyDescriptor(el as object, key)?.value : undefined) as
    | { disabled?: boolean; onChange?: (e: unknown) => unknown; value?: string; checked?: boolean }
    | undefined;
}

describe('BenchmarkTaskUploadPanel — next5 batch adopt UX fixes (4 live defects)', () => {
  beforeEach(() => {
    capturedButtons.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('covers all 4 UX fixes: page staged summary, batch-bar placement/margin/covers with explicit choice & large confirm heading, labeled shared vs per-task fields, and unselected-proven notice + manual proof visibility', async () => {
    const previewBodies: Array<Record<string, unknown>> = [];

    const volumeTasks = [
      {
        stagingId: 'stg-ux-1',
        suggestedRepo: 'custom',
        suggestedSlug: 'alpha-sql',
        taskName: 'custom/alpha-sql',
        stagedAt: '2026-12-09T10:00:00Z',
        taskChecksum: null,
        fileCount: null,
        totalBytes: null,
        hasMetricsJson: null,
        usesFromSessionTemplate: null,
      },
      {
        stagingId: 'stg-ux-2',
        suggestedRepo: 'custom',
        suggestedSlug: 'beta-ops',
        taskName: 'custom/beta-ops',
        stagedAt: '2026-12-09T10:05:00Z',
        taskChecksum: null,
        fileCount: null,
        totalBytes: null,
        hasMetricsJson: null,
        usesFromSessionTemplate: null,
      },
      {
        stagingId: 'stg-ux-3',
        suggestedRepo: 'custom',
        suggestedSlug: 'gamma-cost',
        taskName: 'custom/gamma-cost',
        stagedAt: '2026-12-09T10:10:00Z',
        taskChecksum: null,
        fileCount: null,
        totalBytes: null,
        hasMetricsJson: null,
        usesFromSessionTemplate: null,
      },
    ];

    const proofRuns = [
      {
        run: 101,
        proofId: 'proof-alpha-1',
        taskSlug: 'alpha-sql',
        stagingId: 'stg-ux-1',
        state: 'TERMINATED',
        result: 'SUCCESS',
        proofPassed: true,
        url: null,
        startedAt: 1700000100000,
      },
      {
        run: 102,
        proofId: 'proof-beta-2',
        taskSlug: 'beta-ops',
        stagingId: 'stg-ux-2',
        state: 'TERMINATED',
        result: 'SUCCESS',
        proofPassed: true,
        url: null,
        startedAt: 1700000200000,
      },
    ];

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/cc/benchmarks/suites') {
          return Promise.resolve(new Response(JSON.stringify(SUITES_FIXTURE), { status: 200 }));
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
                proposalToken: `tok-ux-${previewBodies.length}`,
                changeId: `chg-ux-${previewBodies.length}`,
                action: 'draft_benchmark_task',
                summary: 'Batch preview ready',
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

      // Fix 4: Compact staged-uploads line renders ON THE PAGE before opening the dialog
      const pageSummary = findElement(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'page-staged-uploads-summary'
      );
      expect(pageSummary).not.toBeNull();
      expect(pageSummary?.textContent ?? '').toContain('3 staged uploads (2 proven)');

      const openFromPageBtn = [...capturedButtons].reverse().find((b) => b.testId === 'open-staged-uploads-btn');
      expect(openFromPageBtn).toBeDefined();
      expect(openFromPageBtn?.text).toContain('Open');

      await act(async () => {
        openFromPageBtn!.onClick!();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Fix 1: Batch shared controls (placement, margin, covers) appear in batch bar WITHOUT selecting a row
      const batchControls = findElement(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'batch-shared-controls'
      );
      expect(batchControls).not.toBeNull();
      expect(findElement(dom.container, (n) => n.getAttribute?.('data-testid') === 'staged-task-form')).toBeNull();

      // Click Select all proven (2) -> batch preview button MUST stay disabled until placement is chosen
      const selectAllBtn = [...capturedButtons].reverse().find((b) => b.testId === 'select-all-proven-btn');
      act(() => {
        selectAllBtn!.onClick!();
      });
      const previewBeforeChoice = [...capturedButtons].reverse().find((b) => b.testId === 'preview-batch-adopt-btn');
      expect(previewBeforeChoice?.disabled).toBe(true);
      expect(
        findElement(dom.container, (n) => n.getAttribute?.('data-testid') === 'batch-placement-required-hint')
      ).not.toBeNull();

      // Choose targeted suite "team-evals" + margin + coversSkills right in the batch bar
      const placementSel = findElement(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'batch-placement-mode'
      );
      act(() => {
        getProps(placementSel)?.onChange?.({ target: { value: 'targeted' } });
      });
      // Still disabled while targeted suite name is empty
      expect([...capturedButtons].reverse().find((b) => b.testId === 'preview-batch-adopt-btn')?.disabled).toBe(true);

      const targetedInput = findElement(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'batch-targeted-suite-input'
      );
      const batchMarginInput = findElement(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'batch-shared-margin'
      );
      const batchSkillsInput = findElement(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'batch-shared-covers-skills'
      );
      act(() => {
        getProps(targetedInput)?.onChange?.({ target: { value: 'team-evals' } });
        getProps(batchMarginInput)?.onChange?.({ target: { value: '0.12' } });
        getProps(batchSkillsInput)?.onChange?.({ target: { value: 'data-helper' } });
      });

      // Fix 3: Select unproven row stg-ux-3, paste a manual Proof ID ->
      // (a) row displays "proof: manual proof-gamma-manual",
      // (b) banner shows "1 proven not selected" with one-click "Add",
      // (c) Fix 2: details panel labels "This task only" apart from "Shared settings (applies to every task in the batch)"
      const selectRow3Btn = [...capturedButtons].reverse().find((b) => b.testId === 'select-staged-stg-ux-3');
      act(() => {
        selectRow3Btn!.onClick!();
      });

      const perTaskSection = findElement(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'staged-per-task-fields'
      );
      const sharedSection = findElement(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'staged-shared-fields'
      );
      expect(perTaskSection?.textContent ?? '').toContain('This task only');
      expect(sharedSection?.textContent ?? '').toContain('applies to every task in the batch');

      const proofInput = findElement(
        dom.container,
        (n) => n.tagName === 'INPUT' && n.getAttribute?.('id') === 'byob-proof-id'
      );
      expect(proofInput).not.toBeNull();
      act(() => {
        getProps(proofInput)?.onChange?.({ target: { value: 'proof-gamma-manual' } });
      });

      const row3ProofBadge = findElement(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'staged-row-proof-stg-ux-3'
      );
      expect(row3ProofBadge?.textContent).toBe('proof: manual proof-gamma-manual');

      const unselectedNotice = findElement(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'unselected-proven-notice'
      );
      expect(unselectedNotice).not.toBeNull();
      expect(unselectedNotice?.textContent ?? '').toContain('1 proven not selected');

      const addUnselectedBtn = [...capturedButtons].reverse().find((b) => b.testId === 'add-unselected-proven-btn');
      expect(addUnselectedBtn).toBeDefined();
      act(() => {
        addUnselectedBtn!.onClick!();
      });

      // Banner disappears once all 3 proven rows are selected
      expect(
        findElement(dom.container, (n) => n.getAttribute?.('data-testid') === 'unselected-proven-notice')
      ).toBeNull();

      // Preview batch -> sends all 3 tasks into "team-evals" (never silently own-work) with shared margin & coversSkills
      const previewBtn = [...capturedButtons].reverse().find((b) => b.testId === 'preview-batch-adopt-btn');
      expect(previewBtn?.disabled).toBe(false);
      await act(async () => {
        previewBtn!.onClick!();
        await Promise.resolve();
      });

      expect(previewBodies).toHaveLength(1);
      const tasks = previewBodies[0]?.tasks as Array<Record<string, unknown>>;
      expect(tasks).toHaveLength(3);
      for (const t of tasks) {
        expect(t.suiteName).toBe('team-evals');
        expect(t.margin).toBe(0.12);
        expect(t.coversSkills).toEqual(['data-helper']);
      }
      expect(tasks.find((t) => t.stagingId === 'stg-ux-3')?.proofId).toBe('proof-gamma-manual');

      // Confirm step states "into suite team-evals" in large type
      const targetHeading = findElement(
        dom.container,
        (n) => n.getAttribute?.('data-testid') === 'proposal-target-suite'
      );
      expect(targetHeading).not.toBeNull();
      expect(targetHeading?.textContent).toContain('Adopting 3 tasks into suite team-evals');

      // Cancel and re-preview -> placement does NOT reset back to own-work
      const cancelBtn = [...capturedButtons].reverse().find((b) => b.text.includes('Cancel'));
      act(() => {
        cancelBtn!.onClick!();
      });
      const previewBtn2 = [...capturedButtons].reverse().find((b) => b.testId === 'preview-batch-adopt-btn');
      await act(async () => {
        previewBtn2!.onClick!();
        await Promise.resolve();
      });
      expect(previewBodies).toHaveLength(2);
      const tasks2 = previewBodies[1]?.tasks as Array<Record<string, unknown>>;
      for (const t of tasks2) {
        expect(t.suiteName).toBe('team-evals');
      }
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });
});
