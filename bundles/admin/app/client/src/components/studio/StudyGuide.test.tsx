import { act, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StudyProposalHandoffProvider } from '@/lib/study-proposal-handoff';
import { installTestDom, mountReact } from '@/lib/test-dom';
import type { StudySpecRevision } from '../../../../shared/study-types';
import { StudyGuide } from './StudyGuide';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'label') => {
    function MockUi({
      children,
      variant,
      disabled,
      onClick,
      className,
      title,
      'data-testid': testId,
      'aria-label': ariaLabel,
    }: {
      children?: ReactNode;
      variant?: string;
      disabled?: boolean;
      onClick?: (e: unknown) => void;
      className?: string;
      title?: string;
      'data-testid'?: string;
      'aria-label'?: string;
      [k: string]: unknown;
    }) {
      const attrs = {
        ...(variant ? { 'data-variant': variant } : {}),
        ...(className ? { className } : {}),
        ...(title ? { title } : {}),
        ...(testId ? { 'data-testid': testId } : {}),
        ...(ariaLabel ? { 'aria-label': ariaLabel } : {}),
      };
      if (tag === 'button') {
        return (
          <button type="button" disabled={Boolean(disabled)} onClick={onClick} {...attrs}>
            {children}
          </button>
        );
      }
      if (tag === 'span') return <span {...attrs}>{children}</span>;
      if (tag === 'label') return <label {...attrs}>{children}</label>;
      return <div {...attrs}>{children}</div>;
    }
    return MockUi;
  };
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    AlertTitle: passthrough('div'),
    Badge: passthrough('span'),
    Button: passthrough('button'),
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardDescription: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Label: passthrough('label'),
  };
});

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

function byTestId(root: object, id: string): DomNode | undefined {
  return findNodes(root, (n) => n.getAttribute?.('data-testid') === id)[0];
}

async function setVal(node: DomNode | undefined, value: string): Promise<void> {
  expect(node).toBeTruthy();
  const props = reactPropsOf(node!);
  expect(props?.onChange).toBeTypeOf('function');
  await act(async () => {
    props!.onChange!({ target: { value } });
    await Promise.resolve();
  });
}

async function clickNode(node: DomNode | undefined): Promise<void> {
  expect(node).toBeTruthy();
  const props = reactPropsOf(node!);
  expect(props?.onClick).toBeTypeOf('function');
  await act(async () => {
    props!.onClick!({ preventDefault: () => {}, stopPropagation: () => {} });
    await Promise.resolve();
  });
}

function makeStudy(overrides: Partial<StudySpecRevision> = {}): StudySpecRevision {
  return {
    study_id: 'sdk-v2-study',
    revision_num: 5,
    status: 'study_locked',
    current_step: 8,
    owner_user: 'admin@example.com',
    assistant_session_id: null,
    created_at: '2026-12-13T00:00:00Z',
    subject: {
      example_ids: ['ex-001'],
      subject_kind: 'skill',
      subject_ref: 'skills/sql-migration/v2',
      redaction_checked: true,
    },
    purpose_brief: {
      summary: 'Evaluate SDK v2 on SQL migrations',
      citations: [{ source: 'benchmark_examples', ref: 'ex-001' }],
      pillars: [{ id: 'P1', title: 'Correctness', description: 'Deterministic verifier pass rate' }],
      out_of_scope: [],
    },
    value_card: null,
    value_card_digest: 'a'.repeat(64),
    card_locked_by: 'admin@example.com',
    card_locked_at: '2026-12-13T00:00:00Z',
    metrics: null,
    claims_matrix: null,
    environment: null,
    arms_plan: null,
    study_lock_digest: 'b'.repeat(64),
    study_locked_by: 'admin@example.com',
    study_locked_at: '2026-12-13T00:00:00Z',
    ...overrides,
  };
}

describe('StudyGuide', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('prefills guided interview via useStudyProposalHandoff().openInterviewPrompt with study_id & revision and never auto-sends', async () => {
    const dom = installTestDom();
    const container = dom.document.createElement('div');
    const openAssistant = vi.fn();
    const active = makeStudy({ study_id: 'sdk-v2-study', revision_num: 5 });

    const mounted = mountReact(
      <StudyProposalHandoffProvider onOpenAssistantWithPrompt={openAssistant}>
        <StudyGuide
          studies={[active]}
          activeStudy={active}
          canEdit={true}
          busy={false}
          onResumeStudy={vi.fn()}
          onReuseStudy={vi.fn().mockResolvedValue(true)}
        />
      </StudyProposalHandoffProvider>,
      container
    );

    try {
      await setVal(byTestId(container, 'guide-intended-outcome'), 'Validate SDK v3 SQL migrations');
      await setVal(byTestId(container, 'guide-versions'), 'sdk==2.4.0 vs sdk==3.0.0');
      await setVal(byTestId(container, 'guide-artifacts'), 'skills/sql-migration/v3, ex-001');
      await clickNode(byTestId(container, 'guide-start-interview-btn'));

      expect(openAssistant).toHaveBeenCalledTimes(1);
      const prompt = String(openAssistant.mock.calls[0]?.[0] ?? '');
      expect(prompt).toContain('study_id=sdk-v2-study');
      expect(prompt).toContain('revision=5');
      expect(prompt).toContain('Validate SDK v3 SQL migrations');
      expect(prompt).toContain('sdk==2.4.0 vs sdk==3.0.0');
      expect(prompt).toContain('skills/sql-migration/v3, ex-001');
      expect(prompt).toMatch(/Explicit Save, Prove, and Launch remain human actions/i);
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('links to /evals?view=benchmarks&tab=create&study=<id>&revision=<rev> only when a saved matrix exists', () => {
    const dom = installTestDom();
    const c1 = dom.document.createElement('div');
    const noMatrix = makeStudy({ study_id: 'no-matrix', revision_num: 2, claims_matrix: null });
    const m1 = mountReact(
      <StudyGuide
        studies={[noMatrix]}
        activeStudy={noMatrix}
        canEdit={true}
        busy={false}
        onResumeStudy={vi.fn()}
        onReuseStudy={vi.fn().mockResolvedValue(true)}
      />,
      c1
    );
    const link1 = byTestId(c1, 'study-guide-benchmarks-link');
    expect(link1?.getAttribute?.('href')).toBe('/evals?view=benchmarks&tab=create');
    expect(link1?.textContent).toContain('Open benchmark task intake');
    m1.unmount();

    const c2 = dom.document.createElement('div');
    const withMatrix = makeStudy({
      study_id: 'with-matrix',
      revision_num: 7,
      claims_matrix: {
        suite_name: 'envs/prod/suites/with-matrix.yaml',
        rows: [
          {
            claim_id: 'C1',
            task_slug: 'sql-merge',
            origin: 'uploaded',
            work_type: 'sql',
            claims_covered: ['C1'],
            prompt_goal: 'Check merge',
            gating_reward_rule: 'm1 >= 0.9',
            report_only_metrics: [],
          },
        ],
      },
    });
    const m2 = mountReact(
      <StudyGuide
        studies={[withMatrix]}
        activeStudy={withMatrix}
        canEdit={true}
        busy={false}
        onResumeStudy={vi.fn()}
        onReuseStudy={vi.fn().mockResolvedValue(true)}
      />,
      c2
    );
    const link2 = byTestId(c2, 'study-guide-benchmarks-link');
    expect(link2?.getAttribute?.('href')).toBe('/evals?view=benchmarks&tab=create&study=with-matrix&revision=7');
    expect(link2?.textContent).toContain('Build tasks from saved matrix');
    m2.unmount();
    dom.cleanup();
  });

  it('validates Reuse setup new study ID, calls onReuseStudy with reuse_from, and renders post-reuse pin/path notice', async () => {
    const dom = installTestDom();
    const container = dom.document.createElement('div');
    const onResume = vi.fn();
    const onReuse = vi.fn().mockResolvedValue(true);
    const onStep = vi.fn();
    const source = makeStudy({ study_id: 'sdk-v2-study', revision_num: 6 });

    const mounted = mountReact(
      <StudyGuide
        studies={[source]}
        activeStudy={source}
        canEdit={true}
        busy={false}
        reusedNotice={{ studyId: 'sdk-v3-study', sourceStudyId: 'sdk-v2-study', sourceRevision: 6 }}
        onSelectStep={onStep}
        onResumeStudy={onResume}
        onReuseStudy={onReuse}
      />,
      container
    );

    try {
      expect(byTestId(container, 'study-reuse-review-notice')?.textContent).toMatch(/Review pins and paths/i);

      await clickNode(byTestId(container, 'guide-resume-study-sdk-v2-study'));
      expect(onResume).toHaveBeenCalledWith(source);

      await clickNode(byTestId(container, 'guide-reuse-open-sdk-v2-study'));
      expect(byTestId(container, 'guide-reuse-form')).toBeTruthy();

      // Same ID must be refused
      await setVal(byTestId(container, 'guide-reuse-new-id'), 'sdk-v2-study');
      expect(byTestId(container, 'guide-reuse-errors')).toBeTruthy();
      expect(Boolean(reactPropsOf(byTestId(container, 'guide-reuse-submit-btn')!)?.disabled)).toBe(true);

      // Fresh valid ID submits { study_id, revision_num }
      await setVal(byTestId(container, 'guide-reuse-new-id'), 'sdk-v3-study');
      expect(Boolean(reactPropsOf(byTestId(container, 'guide-reuse-submit-btn')!)?.disabled)).toBe(false);
      await clickNode(byTestId(container, 'guide-reuse-submit-btn'));
      expect(onReuse).toHaveBeenCalledWith('sdk-v3-study', { study_id: 'sdk-v2-study', revision_num: 6 });

      // Quick jump buttons navigate to pin/path review steps
      await clickNode(byTestId(container, 'reuse-jump-step1-btn'));
      expect(onStep).toHaveBeenCalledWith(1);
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('hides Reuse setup when canEdit is false (read-only eval reader)', () => {
    const dom = installTestDom();
    const container = dom.document.createElement('div');
    const source = makeStudy({ study_id: 'sdk-v2-study', revision_num: 3 });
    const mounted = mountReact(
      <StudyGuide
        studies={[source]}
        activeStudy={source}
        canEdit={false}
        busy={false}
        onResumeStudy={vi.fn()}
        onReuseStudy={vi.fn().mockResolvedValue(true)}
      />,
      container
    );
    try {
      expect(byTestId(container, 'guide-resume-study-sdk-v2-study')).toBeTruthy();
      expect(byTestId(container, 'guide-reuse-open-sdk-v2-study')).toBeUndefined();
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('scopes guided interview inputs to study_id and confirms before discarding unsaved edits when switching studies', async () => {
    const dom = installTestDom();
    const container = dom.document.createElement('div');
    const studyA = makeStudy({ study_id: 'study-alpha', revision_num: 3, current_step: 2 });
    const studyB = makeStudy({ study_id: 'study-beta', revision_num: 4, current_step: 5 });
    const onResume = vi.fn();

    const mounted = mountReact(
      <StudyGuide
        studies={[studyA, studyB]}
        activeStudy={studyA}
        hasUnsavedEdits={true}
        canEdit={true}
        busy={false}
        onResumeStudy={onResume}
        onReuseStudy={vi.fn().mockResolvedValue(true)}
      />,
      container
    );

    try {
      await setVal(byTestId(container, 'guide-intended-outcome'), 'Alpha-only goal');
      await setVal(byTestId(container, 'guide-versions'), 'alpha-v1 vs alpha-v2');
      await setVal(byTestId(container, 'guide-artifacts'), 'skills/alpha/v2');

      // Clicking Resume on CURRENT study does NOT prompt to discard
      await clickNode(byTestId(container, 'guide-resume-study-study-alpha'));
      expect(byTestId(container, 'study-resume-discard-confirm')).toBeUndefined();
      expect(onResume).toHaveBeenCalledWith(studyA);

      // Clicking Resume on DIFFERENT study with unsaved edits prompts before calling onResume
      onResume.mockClear();
      await clickNode(byTestId(container, 'guide-resume-study-study-beta'));
      expect(byTestId(container, 'study-resume-discard-confirm')).toBeTruthy();
      expect(onResume).not.toHaveBeenCalled();

      // Cancel keeps editing
      await clickNode(byTestId(container, 'study-resume-cancel-discard-btn'));
      expect(byTestId(container, 'study-resume-discard-confirm')).toBeUndefined();
      expect(onResume).not.toHaveBeenCalled();

      // Confirm proceeds to switch
      await clickNode(byTestId(container, 'guide-resume-study-study-beta'));
      await clickNode(byTestId(container, 'study-resume-confirm-discard-btn'));
      expect(onResume).toHaveBeenCalledWith(studyB);

      // Rerendering with activeStudy=studyB does NOT leak study-alpha's inputs
      mounted.rerender(
        <StudyGuide
          studies={[studyA, studyB]}
          activeStudy={studyB}
          hasUnsavedEdits={false}
          canEdit={true}
          busy={false}
          onResumeStudy={onResume}
          onReuseStudy={vi.fn().mockResolvedValue(true)}
        />
      );
      expect(reactPropsOf(byTestId(container, 'guide-intended-outcome')!)?.value).toBe('');
      expect(reactPropsOf(byTestId(container, 'guide-versions')!)?.value).toBe('');
      expect(reactPropsOf(byTestId(container, 'guide-artifacts')!)?.value).toBe('');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });
});
