import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { installTestDom, mountReact } from '../lib/test-dom';
import { StudyTaskImport } from '@/components/StudyTaskImport';
import { generationPayload, type TaskSeed } from '@/lib/study-task-import';
import { serializeMetricRowForWire } from '@app/shared/metric-spec-contract';
// Load the real route validator in Vitest's Node environment. The browser compiler
// accepts only erasable TypeScript and cannot bundle the server's dependencies.
const { validateGenerateInput } = await vi.importActual<{
  validateGenerateInput: (action: string, body: Record<string, unknown>) => { ok: boolean };
}>('@app/server/benchmark-logic');
const plan = (revision_num: number) => ({
  canEdit: true,
  study: {
    study_id: 'sdk',
    revision_num,
    subject: { example_ids: ['example'] },
    metrics: [
      {
        schema_version: 1,
        template_id: 'check_1',
        name: 'schema_pass',
        description: 'Checks passed',
        kind: 'gating',
        direction: 'higher_is_better',
        range: [0, 1],
        unit: null,
        source: 'tests',
      },
    ],
    claims_matrix: {
      suite_name: 'envs/prod/suites/sdk.yaml',
      rows: [
        {
          task_slug: 'task',
          claim_id: 'C1',
          work_type: 'fix',
          prompt_goal: 'Make the change',
          gating_reward_rule: 'Works',
          origin: 'from_session',
          report_only_metrics: [],
        },
      ],
    },
  },
});
describe('Study task import', () => {
  async function guidedImport(detail = plan(2), ids = ['example'], hasDraft = false, latest = detail) {
    const dom = installTestDom();
    const onUse = vi.fn();
    const onAddExample = vi.fn();
    const request = vi.fn().mockResolvedValueOnce(Response.json(detail)).mockResolvedValueOnce(Response.json(latest));
    vi.stubGlobal('fetch', request);
    const mounted = mountReact(
      <StudyTaskImport
        embedded
        guided
        studyId="sdk"
        revision="2"
        target="prod"
        exampleIds={ids}
        busy={false}
        hasDraft={hasDraft}
        onUse={onUse}
        onAddExample={onAddExample}
      />,
      dom.container
    );
    onTestFinished(() => {
      mounted.unmount();
      dom.cleanup();
      vi.unstubAllGlobals();
    });
    await act(async () => {
      await Promise.resolve();
    });
    function control(
      name: string,
      node = dom.container
    ):
      | {
          value?: string | number;
          disabled?: boolean;
          onClick?: () => void;
          onChange?: (event: { target: { value: string } }) => void;
        }
      | undefined {
      if (
        node.getAttribute('aria-label') === name ||
        node.getAttribute('data-testid') === name ||
        node.tagName === name
      )
        return Object.entries(node).find(([key]) => key.startsWith('__reactProps$'))?.[1] as ReturnType<typeof control>;
      for (const child of node.childNodes) {
        if (!('tagName' in child)) continue;
        const found = control(name, child as typeof dom.container);
        if (found) return found;
      }
      return undefined;
    }
    return { onUse, onAddExample, request, control, container: dom.container };
  }

  it('suggests the first eligible task and first saved active example without pairing by position', async () => {
    const detail = plan(2);
    detail.study.subject.example_ids = ['inactive', 'second', 'first'];
    const row = detail.study.claims_matrix.rows[0];
    detail.study.claims_matrix.rows = [
      { ...row, origin: 'uploaded', task_slug: 'upload' },
      { ...row, task_slug: 'too-long', prompt_goal: 'x'.repeat(501) },
      row,
      { ...row, task_slug: 'other', prompt_goal: 'Check output' },
    ];
    const ui = await guidedImport(detail, ['first', 'second']);
    expect(ui.control('Planned task')?.value).toBe(2);
    expect(ui.control('Registered example')?.value).toBe('second');
    act(() => ui.control('Planned task')!.onChange!({ target: { value: '3' } }));
    expect(ui.container.textContent).toContain('Check output');
    expect(ui.control('Registered example')?.value).toBe('second');
    expect(ui.request).toHaveBeenCalledTimes(1);
    expect(ui.onUse).not.toHaveBeenCalled();
    await act(async () => {
      ui.control('use-study-task')!.onClick!();
      await Promise.resolve();
    });
    expect(ui.onUse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ taskSlug: 'other' }), 'second');
  });

  it.each(['draft', 'collector', 'stale', 'inactive', 'multiple examples', 'multiple tasks', 'wrong target'])(
    'does not auto-import with %s',
    async (reason) => {
      const detail = plan(2);
      if (reason === 'collector') detail.study.metrics[0].source = 'collector';
      if (reason === 'wrong target') detail.study.claims_matrix.suite_name = 'envs/dev/suites/sdk.yaml';
      if (reason === 'multiple examples') detail.study.subject.example_ids.push('other');
      if (reason === 'multiple tasks') {
        const rows = detail.study.claims_matrix.rows;
        rows.push({ ...rows[0], task_slug: 'other-task' });
      }
      const ids = reason === 'inactive' ? ['other'] : ['example', 'other'];
      const ui = await guidedImport(detail, ids, reason === 'draft', reason === 'stale' ? plan(3) : detail);
      expect(ui.onUse).not.toHaveBeenCalled();
      expect(ui.request).toHaveBeenCalledTimes(reason === 'stale' ? 2 : 1);
      if (reason === 'draft') expect(ui.control('use-study-task')?.disabled).toBe(true);
      if (reason === 'stale') expect(ui.container.textContent).toContain('Reopen Studio');
      if (reason === 'inactive') {
        expect(ui.container.textContent).toContain('No active example');
        act(() => ui.control('BUTTON')!.onClick!());
        expect(ui.onAddExample).toHaveBeenCalledOnce();
      }
    }
  );

  it.each([false, true])('rechecks the saved revision before prefilling, stale=%s', async (stale) => {
    const dom = installTestDom();
    const use = vi.fn<(seed: TaskSeed, exampleId: string) => void>();
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(Response.json(plan(2)))
      .mockResolvedValueOnce(Response.json(plan(stale ? 3 : 2)));
    vi.stubGlobal('fetch', fetcher);
    const mounted = mountReact(
      <MemoryRouter>
        <StudyTaskImport
          studyId="sdk"
          revision="2"
          target="prod"
          exampleIds={['example', 'another']}
          busy={false}
          hasDraft={false}
          onUse={use}
        />
      </MemoryRouter>,
      dom.container
    );
    try {
      await act(async () => {
        await Promise.resolve();
      });
      const root = dom.container.childNodes[0] as typeof dom.container;
      const btn = root.childNodes.find((n) => 'tagName' in n && n.tagName === 'BUTTON') as typeof root;
      expect(btn).toBeTruthy();
      const props = Reflect.get(btn, Object.keys(btn).find((k) => k.startsWith('__reactProps$'))!) as {
        onClick: () => void;
        disabled: boolean;
      };
      expect(props.disabled).toBe(false);
      expect(use).not.toHaveBeenCalled();
      await act(async () => {
        props.onClick();
        await Promise.resolve();
      });
      expect(fetcher).toHaveBeenCalledTimes(2);
      if (stale) {
        expect(use).not.toHaveBeenCalled();
        expect(dom.container.textContent).toContain('Reopen Studio');
      } else {
        expect(use).toHaveBeenCalledWith(expect.objectContaining({ taskSlug: 'task', suiteName: 'sdk' }), 'example');
        const [seed, primaryExampleId] = use.mock.calls[0];
        const request = generationPayload({
          ...seed,
          primaryExampleId,
          pairedIds: [],
          model: 'anthropic/test_cat.cap_gateway.coding_default',
          previewDigest: 'a'.repeat(64),
          metrics: seed.metrics.map(serializeMetricRowForWire),
        });
        expect(validateGenerateInput('generate', request)).toMatchObject({
          ok: true,
          value: { primaryExampleId: 'example', taskSlug: 'task', metrics: [{ name: 'schema_pass' }] },
        });
        expect(validateGenerateInput('generate', { ...request, confirmed: false }).ok).toBe(false);
      }
    } finally {
      mounted.unmount();
      dom.cleanup();
      vi.unstubAllGlobals();
    }
  });
});
