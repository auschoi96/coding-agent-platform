import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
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
