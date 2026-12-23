// @vitest-environment node
import React, { act, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../../lib/test-dom';
import type { StudyClaimsMatrix, StudyValueCard } from '@app/shared/study-types';

vi.mock('@databricks/appkit-ui/react', () => {
  const mk = (tag: string) => {
    const Comp = ({ children, ...props }: { children?: React.ReactNode; [k: string]: unknown }) =>
      React.createElement(tag, props, children);
    Comp.displayName = `Mock_${tag}`;
    return Comp;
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
    CardHeader: mk('div'),
    CardTitle: mk('div'),
    Label: mk('label'),
  };
});

vi.mock('lucide-react', () => ({
  Plus: () => null,
  Trash2: () => null,
}));

import { ClaimsMatrixView } from '@/components/studio/ClaimsMatrixView';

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

function byTestId(root: object, testId: string): DomNode | undefined {
  return findNodes(root, (n) => n.getAttribute?.('data-testid') === testId)[0];
}

function byId(root: object, id: string): DomNode | undefined {
  return findNodes(root, (n) => n.getAttribute?.('id') === id)[0];
}

async function setVal(node: DomNode | undefined, value: string): Promise<void> {
  if (!node) throw new Error('setVal: missing node');
  await act(async () => {
    reactPropsOf(node)?.onChange?.({ target: { value } });
    await Promise.resolve();
  });
}

async function setChecked(node: DomNode | undefined, checked: boolean): Promise<void> {
  if (!node) throw new Error('setChecked: missing node');
  await act(async () => {
    reactPropsOf(node)?.onChange?.({ target: { checked } });
    await Promise.resolve();
  });
}

const VALUE_CARD: StudyValueCard = {
  claims: [
    {
      claim_id: 'C1',
      claim_text: 'Improves SQL migration pass rate.',
      estimand: 'fixed_suite',
      pre_registered_claim: 'better',
      ground_truth_source: 'independent_test_suite',
      ground_truth_ref: 'pytest tests/sql',
      falsifier_rule: 'Worse verdict on locked suite',
      sequence_order: 1,
    },
    {
      claim_id: 'C2',
      claim_text: 'Preserves schema rollback safety.',
      estimand: 'fixed_suite',
      pre_registered_claim: 'safe',
      ground_truth_source: 'independent_test_suite',
      ground_truth_ref: 'pytest tests/rollback',
      falsifier_rule: 'Worse verdict on locked suite',
      sequence_order: 2,
    },
  ],
  non_productivity_caveat: 'Measures deterministic task pass rate only.',
  planned_attempts: 5,
};

describe('ClaimsMatrixView (lossless Step 5 editor)', () => {
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    dom = installTestDom();
  });

  afterEach(() => {
    dom.cleanup();
  });

  it('keeps the original legacy rule until the reviewer links the displayed checks and saves', () => {
    const initial: StudyClaimsMatrix = {
      suite_name: 'envs/prod/suites/reports.yaml',
      rows: [
        {
          task_slug: 'balances',
          claim_id: 'C1',
          claims_covered: ['C1', 'C2'],
          work_type: 'reports',
          origin: 'uploaded',
          prompt_goal: 'Calculate balances',
          gating_reward_rule: 'all required checks pass',
          report_only_metrics: [],
        },
      ],
    };
    const save = vi.fn<(matrix: StudyClaimsMatrix) => void>();
    function Harness() {
      const [matrix, setMatrix] = useState(initial);
      return (
        <ClaimsMatrixView
          matrix={matrix}
          metrics={[
            {
              schema_version: 1,
              template_id: 'rows',
              name: 'rows',
              kind: 'gating',
              source: 'tests',
              description: 'All rows match.',
              direction: 'higher_is_better',
              range: [0, 1],
              unit: null,
            },
          ]}
          valueCard={VALUE_CARD}
          canEdit
          isStudyLocked={false}
          busy={false}
          onChange={setMatrix}
          onSave={() => save(matrix)}
        />
      );
    }
    const mounted = mountReact(<Harness />, dom.container);
    expect(reactPropsOf(byId(dom.container, 'row-rule-balances')!)?.value).toBe('all required checks pass');
    expect(dom.container.textContent).toContain('rows == 1');
    act(() => reactPropsOf(byTestId(dom.container, 'link-required-0')!)?.onClick?.({}));
    expect(save).not.toHaveBeenCalled();
    expect(byId(dom.container, 'row-rule-balances')).toBeUndefined();
    reactPropsOf(byTestId(dom.container, 'save-matrix-btn')!)?.onClick?.({});
    expect(save).toHaveBeenCalledExactlyOnceWith({
      ...initial,
      rows: [{ ...initial.rows[0], required_metrics: ['rows'], gating_reward_rule: 'rows == 1' }],
    });
    mounted.unmount();
  });

  it('edits linked names without retaining a stale rule and refuses blank entries before save', async () => {
    const initial: StudyClaimsMatrix = {
      suite_name: 'envs/prod/suites/sql-migration.yaml',
      rows: [
        {
          claim_id: 'C1',
          claims_covered: ['C1', 'C2'],
          task_slug: 'migrate',
          origin: 'from_session',
          work_type: 'migration',
          prompt_goal: 'Migrate the query.',
          required_metrics: ['old_check'],
          gating_reward_rule: 'old_check == 1',
          report_only_metrics: [],
        },
      ],
    };
    const onSave = vi.fn<(row: StudyClaimsMatrix['rows'][number]) => void>();
    function Harness() {
      const [matrix, setMatrix] = useState(initial);
      return (
        <ClaimsMatrixView
          matrix={matrix}
          valueCard={VALUE_CARD}
          isStudyLocked={false}
          canEdit
          busy={false}
          onChange={setMatrix}
          onSave={() => onSave(matrix.rows[0])}
        />
      );
    }
    const container = dom.document.createElement('div');
    const mounted = mountReact(<Harness />, container);
    const required = byId(container, 'row-required-metrics-migrate');
    const save = byTestId(container, 'save-matrix-btn')!;
    expect(byId(container, 'row-rule-migrate')).toBeUndefined();
    for (const invalid of ['', 'new_check,', 'new_check, ,other', 'new_check,new_check']) {
      await setVal(required, invalid);
      expect(reactPropsOf(save)?.disabled).toBe(true);
    }
    await setVal(required, 'new_check, other');
    expect(reactPropsOf(save)?.disabled).toBe(false);
    reactPropsOf(save)?.onClick?.({});
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        required_metrics: ['new_check', 'other'],
        gating_reward_rule: '',
      })
    );
    mounted.unmount();
  });

  it('losslessly edits and round-trips every StudyClaimsMatrix field (suite_name, task_slug, claims_covered[], report_only_metrics[], proof_status) across save and reload', async () => {
    const initial: StudyClaimsMatrix = {
      suite_name: 'envs/prod/suites/sql-migration.yaml',
      rows: [
        {
          claim_id: 'C1',
          task_slug: 'sql-merge-1',
          origin: 'from_session',
          work_type: 'sql_migration',
          claims_covered: ['C1'],
          prompt_goal: 'Migrate legacy MERGE statement.',
          gating_reward_rule: 'pytest_pass_rate >= 0.9',
          report_only_metrics: [],
          proof_status: null,
        },
      ],
    };

    let savedSnapshot: StudyClaimsMatrix | null = null;

    function Harness({ seed }: { seed: StudyClaimsMatrix }) {
      const [matrix, setMatrix] = useState<StudyClaimsMatrix>(seed);
      return (
        <ClaimsMatrixView
          matrix={matrix}
          valueCard={VALUE_CARD}
          isStudyLocked={false}
          canEdit={true}
          busy={false}
          onChange={setMatrix}
          onSave={() => {
            savedSnapshot = JSON.parse(JSON.stringify(matrix)) as StudyClaimsMatrix;
          }}
        />
      );
    }

    const container = dom.document.createElement('div');
    const mounted = mountReact(<Harness seed={initial} />, container);

    // Initially C2 is uncovered -> Save disabled
    expect(reactPropsOf(byTestId(container, 'save-matrix-btn')!)?.disabled).toBe(true);
    expect(reactPropsOf(byId(container, 'row-rule-sql-merge-1')!)?.disabled).toBe(false);

    // Edit suite_name, task_slug, multi-claim claims_covered[], report_only_metrics[], and full proof_status
    await setVal(byId(container, 'matrix-suite-name'), 'envs/prod/suites/sql-migration-v2.yaml');
    await setVal(byTestId(container, 'row-slug-0'), 'sql-merge-rollback-v2');
    await setVal(byTestId(container, 'row-claims-covered-0'), 'C1, C2');
    // Updating primary claim_id must NOT clobber multi-claim claims_covered!
    await setVal(byTestId(container, 'row-claim-0'), 'C2');
    await setVal(byTestId(container, 'row-report-metrics-0'), 'duration_sec, diff_line_count');
    await setChecked(byTestId(container, 'row-proof-enabled-0'), true);
    await setChecked(byTestId(container, 'row-proof-good-0'), true);
    await setChecked(byTestId(container, 'row-proof-weak-0'), true);
    await setChecked(byTestId(container, 'row-proof-nop-0'), true);
    await setChecked(byTestId(container, 'row-proof-integrity-0'), true);
    await setVal(byTestId(container, 'row-proof-id-0'), 'proof-4pt-009');

    // Both C1 and C2 are now covered -> Save enabled
    const saveBtn = byTestId(container, 'save-matrix-btn');
    expect(saveBtn).toBeTruthy();
    expect(reactPropsOf(saveBtn!)?.disabled).toBe(false);
    await act(async () => {
      reactPropsOf(saveBtn!)?.onClick?.({});
      await Promise.resolve();
    });

    expect(savedSnapshot).toEqual({
      suite_name: 'envs/prod/suites/sql-migration-v2.yaml',
      rows: [
        {
          claim_id: 'C2',
          task_slug: 'sql-merge-rollback-v2',
          origin: 'from_session',
          work_type: 'sql_migration',
          claims_covered: ['C1', 'C2'],
          prompt_goal: 'Migrate legacy MERGE statement.',
          gating_reward_rule: 'pytest_pass_rate >= 0.9',
          report_only_metrics: ['duration_sec', 'diff_line_count'],
          proof_status: {
            good: true,
            weak: true,
            nop: true,
            integrity: true,
            proof_id: 'proof-4pt-009',
          },
        },
      ],
    });
    mounted.unmount();

    // Reload from saved snapshot and verify every input hydrates identically
    const reloadContainer = dom.document.createElement('div');
    const reloaded = mountReact(<Harness seed={savedSnapshot!} />, reloadContainer);
    expect(reactPropsOf(byId(reloadContainer, 'matrix-suite-name')!)?.value).toBe(
      'envs/prod/suites/sql-migration-v2.yaml'
    );
    expect(reactPropsOf(byTestId(reloadContainer, 'row-slug-0')!)?.value).toBe('sql-merge-rollback-v2');
    expect(reactPropsOf(byTestId(reloadContainer, 'row-claim-0')!)?.value).toBe('C2');
    expect(reactPropsOf(byTestId(reloadContainer, 'row-claims-covered-0')!)?.value).toBe('C1, C2');
    expect(reactPropsOf(byTestId(reloadContainer, 'row-report-metrics-0')!)?.value).toBe(
      'duration_sec, diff_line_count'
    );
    expect(reactPropsOf(byTestId(reloadContainer, 'row-proof-enabled-0')!)?.checked).toBe(true);
    expect(reactPropsOf(byTestId(reloadContainer, 'row-proof-good-0')!)?.checked).toBe(true);
    expect(reactPropsOf(byTestId(reloadContainer, 'row-proof-weak-0')!)?.checked).toBe(true);
    expect(reactPropsOf(byTestId(reloadContainer, 'row-proof-nop-0')!)?.checked).toBe(true);
    expect(reactPropsOf(byTestId(reloadContainer, 'row-proof-integrity-0')!)?.checked).toBe(true);
    expect(reactPropsOf(byTestId(reloadContainer, 'row-proof-id-0')!)?.value).toBe('proof-4pt-009');
    reloaded.unmount();
  });
});
