// @vitest-environment node
import React, { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../lib/test-dom';
import type { StudyStepProposal } from '@app/shared/study-types';

vi.mock('@databricks/appkit-ui/react', () => {
  const mk = (tag: string) => {
    const Comp = ({ children, ...props }: { children?: React.ReactNode; [k: string]: unknown }) =>
      React.createElement(tag, props, children);
    Comp.displayName = `Mock_${tag}`;
    return Comp;
  };
  return {
    Badge: mk('span'),
    Button: mk('button'),
  };
});

vi.mock('lucide-react', () => {
  const Icon = () => null;
  return {
    ArrowRight: Icon,
    Eye: Icon,
    FileDiff: Icon,
    XCircle: Icon,
  };
});

import { StudyStepProposalCard } from '@/components/StudyStepProposalCard';

type DomNode = {
  tagName?: string;
  textContent?: string | null;
  childNodes?: readonly object[];
  getAttribute?: (name: string) => string | null;
  [k: string]: unknown;
};

type ReactPropsBag = {
  onClick?: (e: unknown) => void;
  disabled?: boolean;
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

function findByTestId(root: object, testId: string): DomNode | undefined {
  return findNodes(root, (n) => n.getAttribute?.('data-testid') === testId)[0];
}

function makeStep2Proposal(): StudyStepProposal {
  return {
    proposalKind: 'study_step_proposal',
    studyId: 'study-alpha',
    expectedRevision: 1,
    persisted: false,
    step: 2,
    field: 'purpose_brief',
    before: {
      summary: 'Old summary',
      citations: [{ source: 'doc', ref: 'a.md' }],
      pillars: [{ id: 'P1', title: 'Accuracy', description: 'Deterministic verifier' }],
      out_of_scope: ['Live prod', 'Drop me'],
    },
    payload: {
      summary: 'New summary',
      citations: [{ source: 'doc', ref: 'a.md' }],
      pillars: [{ id: 'P1', title: 'Accuracy', description: 'Deterministic verifier' }],
      out_of_scope: ['Live prod'],
    },
    guardrailsChecked: ['no_productivity_claim'],
  };
}

describe('StudyStepProposalCard', () => {
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    dom = installTestDom();
  });

  afterEach(() => {
    dom.cleanup();
    vi.restoreAllMocks();
  });

  it('renders added/changed/removed diff entries and wires Reject + Review in Studio without network writes', () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const onReject = vi.fn();
    const onReview = vi.fn();
    const proposal = makeStep2Proposal();

    const container = dom.document.createElement('div');
    const mounted = mountReact(
      React.createElement(StudyStepProposalCard, {
        proposal,
        status: 'pending',
        onReject,
        onReviewInStudio: onReview,
      }),
      container
    );

    const text = container.textContent ?? '';
    const details = findByTestId(container, 'study-proposal-details');
    expect(details?.tagName).toBe('DETAILS');
    expect(details?.getAttribute?.('open')).toBeNull();
    expect(details?.textContent).toContain('1 removal');
    expect(text).toContain('purpose_brief.summary');
    expect(text).toContain('purpose_brief.out_of_scope[1]');
    expect(text).toContain('Drop me');
    expect(findByTestId(container, 'study-diff-row-removed')).toBeTruthy();
    expect(findByTestId(container, 'study-diff-row-changed')).toBeTruthy();
    expect(findByTestId(container, 'study-proposal-lossy-badge')).toBeUndefined();

    const rejectBtn = findByTestId(container, 'study-proposal-reject-btn');
    const reviewBtn = findByTestId(container, 'study-proposal-review-btn');
    expect(rejectBtn).toBeTruthy();
    expect(reviewBtn).toBeTruthy();

    act(() => {
      reactPropsOf(rejectBtn!)?.onClick?.({});
    });
    expect(onReject).toHaveBeenCalledWith(proposal);

    act(() => {
      reactPropsOf(reviewBtn!)?.onClick?.({});
    });
    expect(onReview).toHaveBeenCalledWith(proposal);
    expect(fetchSpy).not.toHaveBeenCalled();

    mounted.unmount();
  });

  it('marks lossless Step 7 proposals as editable in Studio (no lossy read-only badge)', () => {
    const step7Proposal: StudyStepProposal = {
      proposalKind: 'study_step_proposal',
      studyId: 'study-alpha',
      expectedRevision: 2,
      persisted: false,
      step: 7,
      field: 'arms_plan',
      before: {
        job_key: 'cap_harbor_regression',
        attempts: 5,
        n_concurrent: 2,
        arms: [{ name: 'current' }, { name: 'candidate' }],
      },
      payload: {
        job_key: 'cap_harbor_regression',
        attempts: 10,
        n_concurrent: 2,
        arms: [{ name: 'current' }, { name: 'candidate', skills: 'sql-v2' }],
      },
      guardrailsChecked: ['include_current_baseline'],
    };

    const container = dom.document.createElement('div');
    const mounted = mountReact(
      React.createElement(StudyStepProposalCard, {
        proposal: step7Proposal,
        status: 'pending',
        onReject: vi.fn(),
        onReviewInStudio: vi.fn(),
      }),
      container
    );

    expect(findByTestId(container, 'study-proposal-lossy-badge')).toBeUndefined();
    expect(findByTestId(container, 'study-proposal-review-btn')?.textContent).toContain('Review in Studio');

    mounted.unmount();
  });
});
