import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KitContext } from '@/lib/kit';
import { AssistantAvailabilityProvider } from '@/lib/assistant-availability';
import { assessStudioReadiness } from '@app/shared/studio-readiness';
import { readerPlan, type ReaderReview } from '@app/shared/studio-readers';
import { clearStudySubmissions } from '@/lib/study-submission';
import * as studies from '@/lib/studies';
import { installTestDom, mountReact } from '../../lib/test-dom';
import type {
  StudyArmsPlan,
  StudyClaimsMatrix,
  StudyMetricTemplateSpec,
  StudySpecRevision,
  StudyValueCard,
} from '@app/shared/study-types';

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
    Dialog: ({
      open,
      children,
      onOpenChange,
    }: {
      open: boolean;
      children: ReactNode;
      onOpenChange: (open: boolean) => void;
    }) =>
      open ? (
        <div>
          <button type="button" data-testid="close-dialog" onClick={() => onOpenChange(false)}>
            Close
          </button>
          {children}
        </div>
      ) : null,
    DialogContent: passthrough('div'),
    DialogDescription: passthrough('div'),
    DialogHeader: passthrough('div'),
    DialogTitle: passthrough('div'),
    Empty: passthrough('div'),
    EmptyDescription: passthrough('div'),
    EmptyHeader: passthrough('div'),
    EmptyTitle: passthrough('div'),
    Label: passthrough('label'),
    Popover: passthrough('div'),
    PopoverContent: passthrough('div'),
    PopoverTrigger: passthrough('div'),
    Skeleton: passthrough('div'),
  };
});

import { EVALS_HUB_TABS, resolveEvalsHubView } from '@/lib/navigation';
import { ClaimsMatrixView } from '@/components/studio/ClaimsMatrixView';
import { MetricCatalogBuilder } from '@/components/studio/MetricCatalogBuilder';
import { StudyStepRail } from '@/components/studio/StudyStepRail';
import { StudyStudio } from '@/components/studio/StudyStudio';
import { ValueCardEditor } from '@/components/studio/ValueCardEditor';

function makeValidCard(overrides: Partial<StudyValueCard> = {}): StudyValueCard {
  return {
    claims: [
      {
        claim_id: 'C1',
        claim_text: 'Candidate increases pass rate on SQL migration tasks compared to current.',
        estimand: 'fixed_suite',
        pre_registered_claim: 'better',
        ground_truth_source: 'independent_test_suite',
        ground_truth_ref: 'pytest /tests/test_migrations.py',
        falsifier_rule: 'Reject if lower 95% CI <= 0 or integrity fails.',
        sequence_order: 1,
      },
    ],
    non_productivity_caveat: 'Measures task pass rate and settled token cost only; no assumed hours saved.',
    planned_attempts: 5,
    ...overrides,
  };
}

function makeValidMetrics(): StudyMetricTemplateSpec[] {
  return [
    {
      schema_version: 1,
      template_id: 'pytest_pass_rate',
      name: 'pytest_pass_rate',
      description: 'Independent pytest pass ratio executed from parent process.',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      unit: 'ratio',
      gating_threshold: 0.9,
      source: 'collector',
      provenance: 'parent-process',
      command: {
        argv: ['pytest', '/tests/test_migrations.py', '--json-report'],
        timeout_sec: 120,
      },
      parse: {
        mode: 'json_path_ratio',
        passed_expr: 'summary.passed',
        total_expr: 'summary.total',
        on_parse_error: 'fail_closed',
      },
    },
  ];
}

function makeValidMatrix(): StudyClaimsMatrix {
  return {
    suite_name: 'envs/prod/suites/sql-migration.yaml',
    rows: [
      {
        claim_id: 'C1',
        task_slug: 'fix-merge-schema-drift',
        origin: 'from_session',
        work_type: 'bugfix',
        claims_covered: ['C1'],
        prompt_goal: 'Fix schema drift in nightly MERGE job without breaking backfills.',
        gating_reward_rule: 'pytest_pass_rate >= 0.90',
        report_only_metrics: ['duration_sec'],
        proof_status: { good: true, weak: true, nop: true, integrity: true, proof_id: 'proof-001' },
      },
    ],
  };
}

function makeValidArmsPlan(): StudyArmsPlan {
  return {
    job_key: 'cap_harbor_regression',
    attempts: 5,
    n_concurrent: 2,
    current_model: 'anthropic/demo_cat.cap_gateway.claude-sonnet-4-6',
    arms: [
      {
        name: 'candidate_skill',
        model: 'anthropic/demo_cat.cap_gateway.claude-sonnet-4-6',
        skills: 'skills/sql-migration/v1',
      },
    ],
    estimated_cost_usd: 18.5,
    mde_note: 'MDE ~0.18 at 10 tasks x 5 attempts.',
  };
}

function makeStudy(overrides: Partial<StudySpecRevision> = {}): StudySpecRevision {
  return {
    study_id: 'sql-migration-study',
    revision_num: 1,
    status: 'draft',
    current_step: 3,
    owner_user: 'approver@example.com',
    assistant_session_id: null,
    subject: {
      example_ids: ['ex-001'],
      subject_kind: 'skill',
      subject_ref: 'skills/sql-migration/v1',
      redaction_checked: true,
    },
    purpose_brief: {
      summary: 'Evaluate SQL migration skill against baseline harness on representative schema drift tasks.',
      citations: [{ source: 'benchmark_examples', ref: 'ex-001' }],
      pillars: [{ id: 'P1', title: 'Schema safety', description: 'Zero data loss on column evolution.' }],
      out_of_scope: ['Production warehouse deploys'],
    },
    value_card: makeValidCard(),
    value_card_digest: null,
    card_locked_at: null,
    card_locked_by: null,
    metrics: null,
    claims_matrix: null,
    environment: { mode: 'default_ubuntu' },
    arms_plan: null,
    study_lock_digest: null,
    study_locked_at: null,
    study_locked_by: null,
    created_at: '2026-12-12T10:00:00.000Z',
    ...overrides,
  };
}

describe('Value Study Studio navigation & /evals?view=studio', () => {
  it('leads with Study Studio and keeps Studio, benchmarks, runs and comparisons directly accessible', () => {
    expect(EVALS_HUB_TABS.map((t) => t.view)).toEqual(['studio', 'studies', 'benchmarks', 'evals', 'compare']);
    expect(resolveEvalsHubView(new URLSearchParams('view=studio'))).toBe('studio');
    expect(resolveEvalsHubView(new URLSearchParams(''))).toBe('studio');
  });
});

describe('StudyStudio loading / empty / error states', () => {
  it('shows unavailable, not an empty run history, when production loads a Step 10 study', async () => {
    const dom = installTestDom();
    const list = vi.spyOn(studies, 'listStudies').mockResolvedValue({
      studies: [makeStudy({ current_step: 10 })],
      canEdit: true,
    });
    const readout = vi.spyOn(studies, 'getStudyReadout').mockResolvedValue({
      state: 'unavailable',
      studyId: 'sql-migration-study',
      reason: 'Study Studio is not connected to evaluation results.',
    });
    const mounted = mountReact(<StudyStudio />, dom.container);
    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(readout).toHaveBeenCalledWith('sql-migration-study', expect.any(AbortSignal));
      expect(dom.container.textContent).toContain('Study Studio is not connected to evaluation results.');
      expect(dom.container.textContent).not.toContain('No completed Step 9 evaluation run yet');
    } finally {
      mounted.unmount();
      readout.mockRestore();
      list.mockRestore();
      dom.cleanup();
    }
  });

  it('renders loading skeleton state cleanly', () => {
    const html = renderToStaticMarkup(<StudyStudio initialState={{ kind: 'loading' }} />);
    expect(html).toContain('data-testid="study-studio-loading"');
    expect(html).toContain('Study Studio');
  });

  it('renders empty state with study creation entry when no studies exist', () => {
    const html = renderToStaticMarkup(
      <StudyStudio initialState={{ kind: 'ready', studies: [], canEdit: true, activeStudyId: null }} />
    );
    expect(html).toContain('data-testid="studio-interview"');
    expect(html).toContain('What work should your agent do well?');
    expect(html).not.toContain('Get started with Study Studio');
    expect(html).toContain('studio-chat-mode');
    expect(html).not.toContain('benchmark task intake');
    const reader = renderToStaticMarkup(
      <StudyStudio initialState={{ kind: 'ready', studies: [], canEdit: false, activeStudyId: null }} />
    );
    expect(reader).toContain('read-only');
    expect(reader).not.toContain('start-studio');
  });

  it('renders error state with retry action when Phase 0 tables or SQL fail', () => {
    const html = renderToStaticMarkup(
      <StudyStudio
        initialState={{
          kind: 'error',
          error: 'TABLE_OR_VIEW_NOT_FOUND: study_specs_v1',
          nextAction: 'Verify Phase 0 Study Studio tables are deployed and retry.',
        }}
      />
    );
    expect(html).toContain('data-testid="study-studio-error"');
    expect(html).toContain('TABLE_OR_VIEW_NOT_FOUND');
    expect(html).toContain('Verify Phase 0 Study Studio tables');
  });
});

describe('Step 3 ValueCardEditor — G1 / G2 / G6 inline refusals & step gate', () => {
  it('blocks Step 3 lock with G1 inline refusal when ground_truth_ref or falsifier_rule is missing', () => {
    const badCard = makeValidCard({
      claims: [
        {
          ...makeValidCard().claims[0],
          ground_truth_ref: '',
          falsifier_rule: '',
        },
      ],
    });
    const html = renderToStaticMarkup(
      <ValueCardEditor
        valueCard={badCard}
        status="draft"
        valueCardDigest={null}
        cardLockedBy={null}
        cardLockedAt={null}
        canEdit
        busy={false}
        onChange={() => undefined}
        onSaveDraft={() => undefined}
        onLockCard={() => undefined}
      />
    );
    expect(html).toContain('data-testid="value-card-refusals"');
    expect(html).toContain('ground_truth_ref is required');
    expect(html).toContain('falsifier_rule is required');
    expect(html).toMatch(
      /disabled=""[^>]*data-testid="lock-value-card-btn"|data-testid="lock-value-card-btn"[^>]*disabled=""/
    );
  });

  it('blocks Step 3 lock with G2 inline refusal on productivity-multiplier claims', () => {
    const g2Card = makeValidCard({
      claims: [
        {
          ...makeValidCard().claims[0],
          claim_text: 'Candidate saves 4 hours per developer and is 25% faster than baseline.',
        },
      ],
    });
    const html = renderToStaticMarkup(
      <ValueCardEditor
        valueCard={g2Card}
        status="draft"
        valueCardDigest={null}
        cardLockedBy={null}
        cardLockedAt={null}
        canEdit
        busy={false}
        onChange={() => undefined}
        onSaveDraft={() => undefined}
        onLockCard={() => undefined}
      />
    );
    expect(html).toContain('data-testid="value-card-refusals"');
    expect(html).toContain('G2');
    expect(html).toMatch(
      /disabled=""[^>]*data-testid="lock-value-card-btn"|data-testid="lock-value-card-btn"[^>]*disabled=""/
    );
  });

  it('blocks Step 3 lock with G6 inline refusal on sensitive tokens or corporate emails', () => {
    const g6Card = makeValidCard({
      claims: [
        {
          ...makeValidCard().claims[0],
          claim_text: 'Contact alice@acme.corp with token dapi1234567890abcd for validation.',
        },
      ],
    });
    const html = renderToStaticMarkup(
      <ValueCardEditor
        valueCard={g6Card}
        status="draft"
        valueCardDigest={null}
        cardLockedBy={null}
        cardLockedAt={null}
        canEdit
        busy={false}
        onChange={() => undefined}
        onSaveDraft={() => undefined}
        onLockCard={() => undefined}
      />
    );
    expect(html).toContain('data-testid="value-card-refusals"');
    expect(html).toContain('G6');
    expect(html).toMatch(
      /disabled=""[^>]*data-testid="lock-value-card-btn"|data-testid="lock-value-card-btn"[^>]*disabled=""/
    );
  });

  it('enables Step 3 lock when G1/G2/G6 pass and renders immutable digest banner once card_locked', () => {
    const openHtml = renderToStaticMarkup(
      <ValueCardEditor
        valueCard={makeValidCard()}
        status="draft"
        valueCardDigest={null}
        cardLockedBy={null}
        cardLockedAt={null}
        canEdit
        busy={false}
        onChange={() => undefined}
        onSaveDraft={() => undefined}
        onLockCard={() => undefined}
      />
    );
    expect(openHtml).not.toContain('data-testid="value-card-refusals"');
    expect(openHtml).toContain('data-testid="lock-value-card-btn"');
    expect(openHtml).not.toMatch(
      /disabled=""[^>]*data-testid="lock-value-card-btn"|data-testid="lock-value-card-btn"[^>]*disabled=""/
    );

    const digest = 'a'.repeat(64);
    const lockedHtml = renderToStaticMarkup(
      <ValueCardEditor
        valueCard={makeValidCard()}
        status="card_locked"
        valueCardDigest={digest}
        cardLockedBy="approver@example.com"
        cardLockedAt="2026-12-12T10:05:00.000Z"
        canEdit
        busy={false}
        onChange={() => undefined}
        onSaveDraft={() => undefined}
        onLockCard={() => undefined}
      />
    );
    expect(lockedHtml).toContain('data-testid="value-card-locked-banner"');
    expect(lockedHtml).toContain(digest.slice(0, 12));
  });
});

describe('Step 4 MetricCatalogBuilder — G3 inline refusals & step gate', () => {
  it('refuses shell executables, python3 -c inline code, and in-container gating collectors', () => {
    const badMetrics: StudyMetricTemplateSpec[] = [
      {
        ...makeValidMetrics()[0],
        template_id: 'bad_shell',
        name: 'bad_shell',
        command: { argv: ['bash', '-c', 'echo 1'] },
      },
      {
        ...makeValidMetrics()[0],
        template_id: 'bad_inline_py',
        name: 'bad_inline_py',
        command: { argv: ['python3', '-c', 'print(1)'] },
      },
      {
        ...makeValidMetrics()[0],
        template_id: 'bad_in_container',
        name: 'bad_in_container',
        provenance: 'in-container',
      },
    ];
    const html = renderToStaticMarkup(
      <MetricCatalogBuilder
        metrics={badMetrics}
        allowedCliExecutables={[]}
        isStudyLocked={false}
        canEdit
        busy={false}
        onChange={() => undefined}
        onSave={() => undefined}
      />
    );
    expect(html).toContain('data-testid="metric-builder-refusals"');
    expect(html).toContain('G3');
    expect(html).toContain('bash');
    expect(html).toContain('-c');
    expect(html).toContain('in-container');
    expect(html).toMatch(
      /disabled=""[^>]*data-testid="save-metrics-btn"|data-testid="save-metrics-btn"[^>]*disabled=""/
    );
  });

  it('enables save when deterministic parent-process collectors pass G3', () => {
    const html = renderToStaticMarkup(
      <MetricCatalogBuilder
        metrics={makeValidMetrics()}
        allowedCliExecutables={[]}
        isStudyLocked={false}
        canEdit
        busy={false}
        onChange={() => undefined}
        onSave={() => undefined}
      />
    );
    expect(html).not.toContain('data-testid="metric-builder-refusals"');
    expect(html).not.toMatch(
      /disabled=""[^>]*data-testid="save-metrics-btn"|data-testid="save-metrics-btn"[^>]*disabled=""/
    );
  });

  it('mirrors tightened server G3 argv rules: blocks --require, -W, interpreter aliases, and allows post-script -p', () => {
    const bypasses: StudyMetricTemplateSpec[] = [
      {
        ...makeValidMetrics()[0],
        template_id: 'node_req',
        name: 'node_req',
        command: { argv: ['node', '--require=/app/evil.js', '/tests/ok.js'] },
      },
      {
        ...makeValidMetrics()[0],
        template_id: 'py_warn',
        name: 'py_warn',
        command: { argv: ['python3', '-W', '/tests/ok.py', '/app/evil.py'] },
      },
      {
        ...makeValidMetrics()[0],
        template_id: 'py_alias',
        name: 'py_alias',
        command: { argv: ['python3.12', '-c', 'print(1)'] },
      },
    ];
    for (const m of bypasses) {
      const html = renderToStaticMarkup(
        <MetricCatalogBuilder
          metrics={[m]}
          allowedCliExecutables={['python3.12', 'uv']}
          isStudyLocked={false}
          canEdit
          busy={false}
          onChange={() => undefined}
          onSave={() => undefined}
        />
      );
      expect(html, `expected client G3 mirror to block ${m.template_id}`).toContain(
        'data-testid="metric-builder-refusals"'
      );
    }

    const postScriptOk: StudyMetricTemplateSpec[] = [
      {
        ...makeValidMetrics()[0],
        template_id: 'py_post_flag',
        name: 'py_post_flag',
        command: { argv: ['python3', '-I', '/tests/ok.py', '-p', 'strict'] },
      },
    ];
    const okHtml = renderToStaticMarkup(
      <MetricCatalogBuilder
        metrics={postScriptOk}
        allowedCliExecutables={[]}
        isStudyLocked={false}
        canEdit
        busy={false}
        onChange={() => undefined}
        onSave={() => undefined}
      />
    );
    expect(okHtml).not.toContain('data-testid="metric-builder-refusals"');
  });
});

describe('Step 5 ClaimsMatrixView — locked claim coverage gate', () => {
  it('blocks save when a locked Value Card claim is not covered by any matrix row', () => {
    const twoClaimCard = makeValidCard({
      claims: [
        makeValidCard().claims[0],
        {
          ...makeValidCard().claims[0],
          claim_id: 'C2',
          claim_text: 'Candidate preserves idempotency across replay runs.',
          sequence_order: 2,
        },
      ],
    });
    const html = renderToStaticMarkup(
      <ClaimsMatrixView
        matrix={makeValidMatrix()}
        valueCard={twoClaimCard}
        isStudyLocked={false}
        canEdit
        busy={false}
        onChange={() => undefined}
        onSave={() => undefined}
      />
    );
    expect(html).toContain('data-testid="claims-matrix-refusals"');
    expect(html).toContain('C2');
    expect(html).toMatch(/disabled=""[^>]*data-testid="save-matrix-btn"|data-testid="save-matrix-btn"[^>]*disabled=""/);
  });
});

describe('StudyStepRail & Step 7 Seal Study Lock — digest badges & two-stage lock', () => {
  it('counts an explicit current once and requires a real directory for factory proposals', () => {
    const study = makeStudy({
      status: 'card_locked',
      current_step: 7,
      value_card_digest: '1'.repeat(64),
      arms_plan: {
        ...makeValidArmsPlan(),
        arms: [{ name: 'current' }, ...makeValidArmsPlan().arms],
      },
    });
    const html = renderToStaticMarkup(
      <StudyStudio
        initialState={{
          kind: 'ready',
          studies: [study],
          canEdit: true,
          activeStudyId: study.study_id,
          activeStep: 7,
        }}
      />
    );
    expect(html).toContain('Planned arms (1 candidate + current baseline U)');
    expect(html).not.toContain('data-testid="step7-arm-current-baseline"');
    expect(html).toMatch(/<button(?=[^>]*propose-canonical-byo-arms-btn)(?=[^>]*disabled)[^>]*>/);
    expect(html).toContain('Set the governed subagents directory in Step 6');
  });

  it('renders Step 9 Study-Bound Measurement Launch panel for a saved Step 9 study (blocked until sealed & calibrated)', () => {
    const study = makeStudy({ current_step: 9, status: 'calibrated' });
    const html = renderToStaticMarkup(
      <StudyStudio
        initialState={{ kind: 'ready', studies: [study], canEdit: true, activeStudyId: study.study_id, activeStep: 9 }}
      />
    );
    expect(html).toContain('studio-step-btn-9');
    expect(html).toContain('data-testid="step9-launch-panel"');
    expect(html).toContain('Step 9 — Study-Bound Measurement Launch');
    expect(html).toContain('data-testid="step9-launch-blocked"');
  });

  it('shows distinct value_card_digest vs study_lock_digest badges and gates Step 7 seal button', () => {
    const cardDigest = '1111222233334444'.repeat(4);
    const studyDigest = 'aaaabbbbccccdddd'.repeat(4);

    // Stage 0 (draft): both digests unlocked/unsealed
    const draftRail = renderToStaticMarkup(
      <StudyStepRail study={makeStudy({ status: 'draft' })} activeStep={3} onSelectStep={() => undefined} />
    );
    expect(draftRail).toContain('data-testid="badge-value-card-digest"');
    expect(draftRail).toContain('Unlocked');
    expect(draftRail).toContain('data-testid="badge-study-lock-digest"');
    expect(draftRail).toContain('Unsealed');

    // Stage 1 (card_locked) with missing Step 4/5/7 artifacts -> Step 7 seal disabled
    const cardLockedIncomplete = makeStudy({
      status: 'card_locked',
      current_step: 7,
      value_card_digest: cardDigest,
      card_locked_by: 'approver@example.com',
      card_locked_at: '2026-12-12T10:05:00.000Z',
    });
    const step7BlockedHtml = renderToStaticMarkup(
      <StudyStudio
        initialState={{
          kind: 'ready',
          studies: [cardLockedIncomplete],
          canEdit: true,
          activeStudyId: cardLockedIncomplete.study_id,
          activeStep: 7,
        }}
      />
    );
    expect(step7BlockedHtml).toContain(cardDigest.slice(0, 12));
    expect(step7BlockedHtml).toContain('Unsealed');
    expect(step7BlockedHtml).toMatch(
      /disabled=""[^>]*data-testid="seal-study-lock-btn"|data-testid="seal-study-lock-btn"[^>]*disabled=""/
    );

    // Even complete drafts must await the installed version before sealing.
    const cardLockedReady = makeStudy({
      status: 'card_locked',
      current_step: 7,
      value_card_digest: cardDigest,
      card_locked_by: 'approver@example.com',
      card_locked_at: '2026-12-12T10:05:00.000Z',
      metrics: makeValidMetrics(),
      claims_matrix: makeValidMatrix(),
      arms_plan: {
        ...makeValidArmsPlan(),
        arms: [{ name: 'current' }, ...makeValidArmsPlan().arms],
      },
    });
    const step7ReadyHtml = renderToStaticMarkup(
      <StudyStudio
        initialState={{
          kind: 'ready',
          studies: [cardLockedReady],
          canEdit: true,
          activeStudyId: cardLockedReady.study_id,
          activeStep: 7,
        }}
      />
    );
    expect(step7ReadyHtml).toContain('data-testid="seal-study-lock-btn"');
    expect(step7ReadyHtml).toMatch(
      /disabled=""[^>]*data-testid="seal-study-lock-btn"|data-testid="seal-study-lock-btn"[^>]*disabled=""/
    );

    // Stage 2 (study_locked): both distinct digests visible, read-only sealed banner shown
    const sealedStudy = makeStudy({
      ...cardLockedReady,
      status: 'study_locked',
      current_step: 7,
      study_lock_digest: studyDigest,
      study_locked_by: 'approver@example.com',
      study_locked_at: '2026-12-12T10:15:00.000Z',
    });
    const sealedHtml = renderToStaticMarkup(
      <StudyStudio
        initialState={{
          kind: 'ready',
          studies: [sealedStudy],
          canEdit: true,
          activeStudyId: sealedStudy.study_id,
          activeStep: 7,
        }}
      />
    );
    expect(sealedHtml).toContain(cardDigest.slice(0, 12));
    expect(sealedHtml).toContain(studyDigest.slice(0, 12));
    expect(sealedHtml).toContain('data-testid="study-lock-sealed-banner"');
  });

  it('renders read-only mode for non-approver eval_readers and surfaces server refusals inline', () => {
    const locked = makeStudy({
      status: 'card_locked',
      current_step: 4,
      value_card_digest: '2222333344445555'.repeat(4),
      metrics: makeValidMetrics(),
    });
    const html = renderToStaticMarkup(
      <StudyStudio
        initialState={{
          kind: 'ready',
          studies: [locked],
          canEdit: false,
          activeStudyId: locked.study_id,
          activeStep: 4,
          serverError: {
            error: 'Refused: sensitive term matched G6 denylist.',
            nextAction: 'Remove customer terms and retry.',
          },
        }}
      />
    );
    expect(html).toContain('Read-only (eval reader)');
    expect(html).toContain('data-testid="study-server-error"');
    expect(html).toContain('G6 denylist');
    expect(html).toContain('Remove customer terms');
  });

  it('P3-4: renders BYO Agent / Runtime journey across Steps 1, 2, 6, 7, blocks unpinned SDKs / shell commands / inline secrets, and seals canonical 4-arm plan without leaking env values', () => {
    const sha = 'e'.repeat(64);
    const cardDigest = '1111222233334444'.repeat(4);

    // 1. Step 1 blocks unpinned SDK, shell command (/bin/sh), and secret env var
    const badByoStep1 = makeStudy({
      status: 'draft',
      current_step: 1,
      subject: {
        example_ids: ['ex-byo-1'],
        subject_kind: 'byo_agent_runtime',
        subject_ref: 'custom-factory',
        byo_runtime: {
          runtime_kind: 'python_sdk',
          sdk_package: 'custom-sdk>=1.0',
          sdk_wheel_sha256: 'not-a-sha',
          agent_dir_ref: '/Volumes/cat/cap_evals/study_config/byo/s1-v1/config',
          driver_argv_json: '["/bin/sh","-c","run"]',
          env_allowlist: ['MY_API_TOKEN=secret123'],
        },
      },
    });
    const step1BadHtml = renderToStaticMarkup(
      <StudyStudio
        initialState={{
          kind: 'ready',
          studies: [badByoStep1],
          canEdit: true,
          activeStudyId: badByoStep1.study_id,
          activeStep: 1,
        }}
      />
    );
    expect(step1BadHtml).toContain('data-testid="step1-byo-intake"');
    expect(step1BadHtml).toContain('data-testid="step1-refusals"');
    expect(step1BadHtml).toContain('MY_API_TOKEN');
    expect(step1BadHtml).toContain('disabled=""');

    // 2. Step 2 renders BYO execution brief
    const step2Html = renderToStaticMarkup(
      <StudyStudio
        initialState={{
          kind: 'ready',
          studies: [badByoStep1],
          canEdit: true,
          activeStudyId: badByoStep1.study_id,
          activeStep: 2,
        }}
      />
    );
    expect(step2Html).toContain('data-testid="step2-byo-brief"');
    expect(step2Html).toContain('SANDBOX_TOKEN_COMMAND');

    // 3. Step 6 blocks unpinned requirements.lock and enables save when hash-pinned
    const badStep6Study = makeStudy({
      status: 'card_locked',
      current_step: 6,
      value_card_digest: cardDigest,
      environment: {
        mode: 'default_ubuntu',
        allowed_cli_executables: [],
        byo_runtime_pin: {
          strategy: 'hash_pinned_requirements',
          setup_requirements_path: '/Volumes/cat/cap_evals/study_config/byo/s1-v1/requirements.lock',
          setup_requirements_lock: 'custom-sdk==1.2.3\n',
        },
      },
    });
    const step6BadHtml = renderToStaticMarkup(
      <StudyStudio
        initialState={{
          kind: 'ready',
          studies: [badStep6Study],
          canEdit: true,
          activeStudyId: badStep6Study.study_id,
          activeStep: 6,
        }}
      />
    );
    expect(step6BadHtml).toContain('data-testid="study-step-6"');
    expect(step6BadHtml).toContain('data-testid="step6-refusals"');
    expect(step6BadHtml).toContain('--hash=sha256:');
    expect(step6BadHtml).toContain('data-testid="step6-byo-stage-panel"');

    // 4. Step 7 renders canonical 4-arm plan (current U + u-knowledge + generic-factory subagents + byo-factory command) with env keys only
    const validByoStudy = makeStudy({
      status: 'card_locked',
      current_step: 7,
      value_card_digest: cardDigest,
      card_locked_by: 'approver@example.com',
      card_locked_at: '2026-12-12T10:05:00.000Z',
      metrics: makeValidMetrics(),
      claims_matrix: makeValidMatrix(),
      environment: {
        mode: 'default_ubuntu',
        allowed_cli_executables: [],
        byo_runtime_pin: {
          strategy: 'hash_pinned_requirements',
          setup_requirements_path: '/Volumes/cat/cap_evals/study_config/byo/s1-v1/requirements.lock',
          setup_requirements_lock: `custom-sdk==1.2.3 --hash=sha256:${sha}\n`,
          config_dir: '/Volumes/cat/cap_evals/study_config/byo/s1-v1/config',
          subagents_dir: '/Volumes/cat/cap_evals/study_config/subagents/s1-v1',
          instructions_file: '/Volumes/cat/cap_evals/study_config/instructions/s1-v1/CLAUDE.md',
        },
      },
      arms_plan: {
        job_key: 'cap_harbor_regression',
        attempts: 5,
        n_concurrent: 2,
        arms: [
          {
            name: 'u-knowledge',
            agent: 'claude-code',
            variant: 'study:u-knowledge',
            instructions_file: '/Volumes/cat/cap_evals/study_config/instructions/s1-v1/CLAUDE.md',
          },
          {
            name: 'generic-factory',
            agent: 'claude-code',
            variant: 'study:generic-factory',
            subagents_dir: '/Volumes/cat/cap_evals/study_config/subagents/s1-v1',
          },
          {
            name: 'byo-factory',
            agent: 'command',
            kind: 'command',
            variant: 'study:byo-factory',
            command_argv_json: '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
            command_config_dir: '/Volumes/cat/cap_evals/study_config/byo/s1-v1/config',
            command_setup_requirements: '/Volumes/cat/cap_evals/study_config/byo/s1-v1/requirements.lock',
            command_env_allowlist: ['CAP_ARM_LABEL=never-show-this-val'],
          },
        ],
      },
    });
    const step7Html = renderToStaticMarkup(
      <StudyStudio
        initialState={{
          kind: 'ready',
          studies: [validByoStudy],
          canEdit: true,
          activeStudyId: validByoStudy.study_id,
          activeStep: 7,
        }}
      />
    );
    expect(step7Html).toContain('data-testid="propose-canonical-byo-arms-btn"');
    expect(step7Html).toContain('data-testid="step7-arm-current-baseline"');
    expect(step7Html).toContain('Planned arms (3 candidates + current baseline U)');
    expect(step7Html).not.toMatch(/<button(?=[^>]*propose-canonical-byo-arms-btn)(?=[^>]*disabled)[^>]*>/);
    expect(step7Html).toContain('u-knowledge');
    expect(step7Html).toContain('generic-factory');
    expect(step7Html).toContain('subagents:s1-v1');
    expect(step7Html).toContain('byo-factory');
    expect(step7Html).toContain('agent:command');
    expect(step7Html).toContain('env_keys:CAP_ARM_LABEL');
    expect(step7Html).not.toContain('never-show-this-val');
    expect(step7Html).not.toContain('data-testid="step7-refusals"');
  });
});

describe('StudyStudio interactive editing and navigation', () => {
  type DomNode = {
    tagName?: string;
    textContent?: string | null;
    childNodes?: readonly object[];
    getAttribute?: (name: string) => string | null;
    [k: string]: unknown;
  };
  type ReactProps = {
    onClick?: (e: unknown) => void;
    onSubmit?: (e: unknown) => void;
    onChange?: (e: unknown) => void;
    disabled?: boolean;
    value?: string;
  };

  function requestUrlOf(input: RequestInfo | URL): string {
    return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  }

  function propsOf(node: DomNode): ReactProps | undefined {
    const k = Object.keys(node).find((key) => key.startsWith('__reactProps$'));
    return k ? (node[k] as ReactProps | undefined) : undefined;
  }

  function findAll(root: object, pred: (n: DomNode) => boolean): DomNode[] {
    const out: DomNode[] = [];
    const walk = (raw: object) => {
      const node = raw as DomNode;
      if (pred(node)) out.push(node);
      for (const c of node.childNodes ?? []) walk(c);
    };
    walk(root);
    return out;
  }

  function byTestId(root: object, id: string): DomNode | undefined {
    return findAll(root, (n) => n.getAttribute?.('data-testid') === id)[0];
  }

  function byId(root: object, id: string): DomNode | undefined {
    return findAll(root, (n) => n.getAttribute?.('id') === id)[0];
  }

  async function changeVal(node: DomNode | undefined, value: string): Promise<void> {
    if (!node) throw new Error('changeVal: node not found');
    const fn = propsOf(node)?.onChange;
    if (!fn) throw new Error('changeVal: no onChange handler');
    await act(async () => {
      fn({ target: { value } });
      await Promise.resolve();
    });
  }

  async function clickBtn(node: DomNode | undefined): Promise<void> {
    if (!node) throw new Error('clickBtn: node not found');
    const fn = propsOf(node)?.onClick;
    if (!fn) throw new Error('clickBtn: no onClick handler');
    await act(async () => {
      fn({ preventDefault: () => {}, stopPropagation: () => {} });
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const kit = {
    catalog: 'demo_kit',
    kitFolder: '/Workspace/Users/admin/kit',
    target: 'prod',
    probeAppId: 'probe-1',
    workspaceUrl: 'https://ws.example.com',
    user: 'approver@example.com',
  };

  const partialWorkflow = () => {
    const study = makeStudy({
      subject: {
        subject_kind: 'workflow',
        subject_ref: 'Check migrated rows.',
        example_ids: [],
        redaction_checked: true,
      },
      environment: null,
      value_card: makeValidCard({ planned_attempts: 2 }),
    });
    study.purpose_brief!.execution = { kind: 'offline', verification: 'offline', harness: 'codex' };
    Object.assign(study.value_card!.claims[0], {
      pre_registered_claim: 'baseline',
      claim_text: 'The migrated rows match.',
      falsifier_rule: 'One row is missing.',
    });
    return study;
  };

  function mountConversation(dom: ReturnType<typeof installTestDom>, study: StudySpecRevision) {
    return mountReact(
      <KitContext.Provider value={{ ...kit, studioConversation: true }}>
        <AssistantAvailabilityProvider initialStatus="available">
          <StudyStudio
            initialState={{
              kind: 'ready',
              studies: [study],
              canEdit: true,
              activeStudyId: study.study_id,
              activeStep: study.current_step,
            }}
          />
        </AssistantAvailabilityProvider>
      </KitContext.Provider>,
      dom.container
    );
  }

  it('lets the user review and explicitly lock saved criteria without a matrix or any automatic preparation', async () => {
    const study = partialWorkflow();
    study.value_card!.business_outcome = {
      decision: 'Can we switch the report to the migrated query?',
      measure: 'Matching query results',
      unit: 'migrated query',
      primary_cases: ['join-orders'],
      guardrail: 'Preserve column types.',
      evidence_needed: 'Confirm performance on production volumes.',
    };
    const locked = {
      ...study,
      revision_num: 2,
      status: 'card_locked' as const,
      value_card_digest: 'a'.repeat(64),
      current_step: 4,
    };
    const writes: unknown[] = [];
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') writes.push([path, typeof init.body === 'string' && JSON.parse(init.body)]);
      if (path.endsWith('/lock-card')) return Promise.resolve(Response.json({ study: locked }));
      return Promise.resolve(Response.json({ error: 'No inventory' }, { status: 503 }));
    });
    const dom = installTestDom();
    const mounted = mountConversation(dom, study);
    const node = (id: string) => byTestId(dom.container, id);
    try {
      await act(async () => {});
      expect(node('studio-activity')?.textContent).toContain('The migrated rows match.');
      expect(node('studio-activity')?.textContent).toContain('Matching query results');
      expect(node('studio-activity')?.textContent).toContain(study.value_card!.claims[0].ground_truth_ref);
      expect(node('studio-continue')).toBeUndefined();
      expect(writes).toEqual([]);
      await changeVal(node('studio-message'), 'Wait for this edit.');
      expect(propsOf(node('studio-lock-saved-criteria')!)?.disabled).toBe(true);
      await changeVal(node('studio-message'), '');
      expect(propsOf(node('studio-lock-saved-criteria')!)?.disabled).toBe(false);
      await clickBtn(node('studio-lock-saved-criteria'));
      expect(writes).toEqual([
        [
          '/api/cc/studies/sql-migration-study/lock-card',
          {
            expected_revision: 1,
            value_card: study.value_card,
          },
        ],
      ]);
      expect(node('studio-choice-0')?.textContent).toContain('Draft checks for me');
      expect(dom.container.textContent).toContain('Confirm performance on production volumes.');
      expect(node('studio-lock-saved-criteria')).toBeUndefined();
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it.each([true, false])(
    'keeps a criteria correction separate from locking and checks the original card (matches %s)',
    async (matches) => {
      const study = partialWorkflow();
      const revised = { ...study.value_card!, planned_attempts: 3 };
      const events = [
        {
          type: 'study_step_proposal',
          proposal: {
            proposalKind: 'study_step_proposal',
            studyId: study.study_id,
            expectedRevision: study.revision_num,
            persisted: false,
            guardrailsChecked: [],
            step: 3,
            field: 'value_card',
            before: matches ? study.value_card : null,
            payload: revised,
          },
        },
        {
          type: 'done',
          sessionId: 'sess-edit',
          message: { role: 'assistant', text: 'Review the attempt count.' },
          usage: { priceStatus: 'unknown', inputTokens: 1, outputTokens: 1 },
        },
      ];
      const writes: string[] = [];
      vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
        if (init?.method === 'POST') writes.push(path);
        if (path.endsWith('/chat'))
          return Promise.resolve(new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('')));
        if (path.endsWith('/revisions') && typeof init?.body === 'string') {
          expect(JSON.parse(init.body)).toEqual({ current_step: 3, value_card: revised, expected_revision: 1 });
          return Promise.resolve(Response.json({ study: { ...study, value_card: revised, revision_num: 2 } }));
        }
        return Promise.resolve(Response.json({}, { status: 503 }));
      });
      const dom = installTestDom();
      const mounted = mountConversation(dom, study);
      const node = (id: string) => byTestId(dom.container, id);
      try {
        await changeVal(node('studio-message'), 'Change to three attempts.');
        await act(async () => {
          propsOf(node('studio-composer')!)!.onSubmit!({ preventDefault: vi.fn() });
          await Promise.resolve();
        });
        expect(node('studio-lock-saved-criteria')).toBeUndefined();
        expect(writes).toEqual(['/api/cc/assistant/chat']);
        if (matches) {
          expect(node('studio-accept-proposal')?.textContent).toContain('Save revised criteria');
          await clickBtn(node('studio-accept-proposal'));
          expect(writes).toEqual(['/api/cc/assistant/chat', '/api/cc/studies/sql-migration-study/revisions']);
          expect(node('studio-activity')?.textContent).toContain('3 attempts per task');
        } else {
          expect(node('studio-accept-proposal')).toBeUndefined();
          await clickBtn(node('study-proposal-reject-btn'));
          expect(writes).toEqual(['/api/cc/assistant/chat']);
        }
        expect(propsOf(node('studio-lock-saved-criteria')!)?.disabled).toBe(false);
      } finally {
        mounted.unmount();
        dom.cleanup();
      }
    }
  );

  function completeWorkflow() {
    const study = partialWorkflow();
    const description = study.value_card!.claims[0].claim_text;
    study.purpose_brief!.citations = [{ source: 'Study intake', ref: 'Check the rows after migration.' }];
    study.purpose_brief!.pillars = [{ id: 'P1', title: 'rows', description }];
    study.environment = { mode: 'default_ubuntu' };
    study.arms_plan = { job_key: 'cap_harbor_codex', baseline_only: true, attempts: 2, arms: [] };
    study.metrics = [
      {
        schema_version: 1,
        template_id: 'rows',
        name: 'rows',
        kind: 'gating',
        source: 'tests',
        description,
        direction: 'higher_is_better',
        range: [0, 1],
        unit: null,
      },
    ];
    study.claims_matrix = makeValidMatrix();
    study.claims_matrix.rows[0] = {
      ...study.claims_matrix.rows[0],
      origin: 'uploaded',
      proof_status: null,
      required_metrics: ['rows'],
      gating_reward_rule: 'rows == 1',
      report_only_metrics: [],
    };
    return study;
  }

  function mockCriteriaReview(study: StudySpecRevision, revised: StudyValueCard, scenario?: string) {
    const proposal = {
      proposalKind: 'study_step_proposal',
      studyId: study.study_id,
      expectedRevision: study.revision_num,
      persisted: false,
      guardrailsChecked: [],
      step: 3,
      field: 'value_card',
      before: study.value_card,
      payload: revised,
    };
    const events = [
      { type: 'study_step_proposal', proposal },
      {
        type: 'done',
        sessionId: 'sess-edit',
        message: { role: 'assistant', text: 'Review the new pass condition.' },
        usage: { priceStatus: 'unknown', inputTokens: 1, outputTokens: 1 },
      },
    ];
    const writes: string[] = [];
    const patches: Partial<StudySpecRevision>[] = [];
    let saved = study;
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
      if (init?.method && init.method !== 'GET') writes.push(path);
      if (path.endsWith('/readiness'))
        return Promise.resolve(
          Response.json({
            studyId: saved.study_id,
            revision: saved.revision_num,
            readiness: assessStudioReadiness(saved),
          })
        );
      if (path.endsWith('/chat'))
        return Promise.resolve(new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('')));
      if (path.endsWith('/revisions') && typeof init?.body === 'string') {
        const patch = JSON.parse(init.body) as Partial<StudySpecRevision>;
        patches.push(patch);
        if (scenario === 'refused save') return Promise.resolve(Response.json({ error: 'Refused' }, { status: 400 }));
        saved = { ...study, ...patch, revision_num: 2 };
        if (scenario === 'stale checks') saved.metrics = study.metrics;
        if (scenario === 'different suite')
          saved.claims_matrix = {
            ...study.claims_matrix!,
            suite_name: 'envs/prod/suites/unrelated.yaml',
          };
        return Promise.resolve(Response.json({ study: saved }));
      }
      return Promise.resolve(Response.json({}, { status: 503 }));
    });
    return { writes, patches };
  }

  it.each([
    'linked',
    'inherited',
    'different check',
    'changed claim',
    'changed attempts',
    'removed limits',
    'proof',
    'refused save',
    'stale checks',
    'different suite',
  ])(
    'reviews corrections before approving a saved design and only saves matching criteria and checks together (%s)',
    async (scenario) => {
      const study = completeWorkflow();
      const inherited = scenario === 'inherited';
      if (scenario === 'linked') {
        study.value_card!.business_outcome = {
          decision: 'Can the migrated query replace the original?',
          measure: 'Correct query results',
          unit: 'migrated query',
          primary_cases: [study.claims_matrix!.rows[0].task_slug],
          guardrail: 'Preserve column types.',
          evidence_needed: 'Check production latency.',
        };
      }
      const freshSuite = 'envs/prod/suites/' + study.study_id + '.yaml';
      if (!inherited) study.claims_matrix!.suite_name = freshSuite;
      const revised = structuredClone(study.value_card!);
      revised.claims[0].claim_text = 'The migrated rows and column types match.';
      if (scenario === 'different check') study.metrics![0].description = 'Count rows only.';
      if (scenario === 'changed claim') revised.claims[0].claim_id = 'C2';
      if (scenario === 'changed attempts') revised.planned_attempts = 4;
      if (scenario === 'removed limits') {
        study.value_card!.non_productivity_caveat = 'Only this dataset was tested.';
        delete revised.non_productivity_caveat;
      }
      if (scenario === 'proof') study.claims_matrix!.rows[0].proof_status = makeValidMatrix().rows[0].proof_status;
      const reply = structuredClone(revised);
      delete reply.business_outcome;
      const { writes, patches } = mockCriteriaReview(study, reply, scenario);
      const dom = installTestDom();
      const consent = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
      Object.assign(dom.windowTarget, { confirm: consent });
      const mounted = mountConversation(dom, study);
      const node = (id: string) => byTestId(dom.container, id);
      const approve = () =>
        findAll(
          dom.container,
          (n) => n.tagName === 'BUTTON' && n.textContent === 'Approve design and prepare tests'
        )[0];
      try {
        await act(async () => {});
        if (scenario !== 'proof') expect(propsOf(approve())?.disabled).toBe(false);
        await changeVal(node('studio-message'), 'Check types too.');
        if (scenario !== 'proof') expect(propsOf(approve())?.disabled).toBe(true);
        await act(async () => {
          propsOf(node('studio-composer')!)!.onSubmit!({
            preventDefault: vi.fn(),
          });
          await Promise.resolve();
        });
        expect(node('studio-proposal-summary')?.textContent).toContain(revised.claims[0].claim_text);
        expect(node('studio-activity')).toBeUndefined();
        expect(approve()).toBeUndefined();
        expect(writes).toEqual(['/api/cc/assistant/chat']);
        if (!['linked', 'inherited', 'refused save', 'stale checks', 'different suite'].includes(scenario)) {
          expect(node('studio-accept-proposal')).toBeUndefined();
          expect(node('study-step-proposal-card')?.textContent).toContain('saved design');
          if (scenario === 'removed limits' || scenario === 'changed attempts') {
            const label = scenario === 'removed limits' ? 'Restore saved limits' : 'Keep saved attempt count';
            await clickBtn(findAll(dom.container, (n) => n.tagName === 'BUTTON' && n.textContent === label)[0]);
            expect(node('studio-accept-proposal')?.textContent).toContain('Save revised criteria');
            expect(node('studio-proposal-summary')?.textContent).toContain(revised.claims[0].claim_text);
            expect(patches).toEqual([]);
          }
          await clickBtn(node('study-proposal-reject-btn'));
          expect(node('studio-activity')?.textContent).toContain(study.value_card!.claims[0].claim_text);
          expect(writes).toEqual(['/api/cc/assistant/chat']);
          return;
        }

        await clickBtn(node('study-proposal-review-btn'));
        const field = findAll(
          node('studio-inline-editor')!,
          (n) => n.tagName === 'TEXTAREA' && propsOf(n)?.value === revised.claims[0].claim_text
        )[0];
        const description = 'Each migrated row matches, including column types.';
        act(() => propsOf(field)!.onChange!({ currentTarget: { value: description } }));
        expect(approve()).toBeUndefined();
        await clickBtn(node('studio-manual-mode'));
        expect(propsOf(node('lock-value-card-btn')!)?.disabled).toBe(true);
        expect(propsOf(node('save-value-card-btn')!)?.disabled).toBe(true);
        await clickBtn(node('studio-chat-mode'));
        expect(propsOf(field)?.value).toBe(description);
        await clickBtn(node('studio-review-edits'));
        expect(node('study-step-proposal-card')?.textContent).toContain('matching checks and focus areas (rows)');
        expect(node('studio-accept-proposal')?.textContent).toContain('Save revised criteria');
        if (inherited) {
          await clickBtn(node('studio-accept-proposal'));
          expect(consent).toHaveBeenCalledWith(expect.stringContaining('separate verification'));
          expect(patches).toEqual([]);
        }
        await clickBtn(node('studio-accept-proposal'));
        expect(consent).toHaveBeenCalledTimes(inherited ? 2 : 0);
        expect(writes).toEqual(['/api/cc/assistant/chat', '/api/cc/studies/sql-migration-study/revisions']);
        expect(patches[0]).toEqual({
          ...(inherited && {
            claims_matrix: {
              suite_name: freshSuite,
              reused_suite: study.claims_matrix!.suite_name,
              rows: study.claims_matrix!.rows.map((row) => {
                const copy = { ...row };
                delete copy.proof_status;
                return copy;
              }),
            },
          }),
          current_step: 3,
          expected_revision: 1,
          value_card: {
            ...revised,
            claims: [{ ...revised.claims[0], claim_text: description }],
          },
          metrics: [{ ...study.metrics![0], description }],
          purpose_brief: {
            ...study.purpose_brief,
            pillars: [{ ...study.purpose_brief!.pillars[0], description }],
          },
        });
        if (scenario !== 'linked' && !inherited) {
          expect(node('studio-proposal-summary')?.textContent).toContain(description);
          expect(approve()).toBeUndefined();
          if (scenario !== 'refused save') expect(dom.container.textContent).toContain('Could not verify');
        } else {
          expect(node('study-step-proposal-card')).toBeUndefined();
          expect(node('studio-activity')?.textContent).toContain(description);
          expect(propsOf(approve())?.disabled).toBe(false);
        }
      } finally {
        mounted.unmount();
        dom.cleanup();
      }
    }
  );

  function savedDataComparison() {
    const study = completeWorkflow();
    const metric = study.metrics![0];
    const claim = study.value_card!.claims[0];
    const names = ['rows', 'totals', 'currency', 'dates', 'duplicates'];
    const summary = 'Compare answers to the same questions on two versions of the sales data.';
    study.study_id = 'sales-data-comparison';
    study.subject.subject_ref = summary;
    study.arms_plan = null;
    study.metrics = names.map((name) => ({
      ...metric,
      name,
      template_id: name,
      description: `The report matches the reference data for ${name}.`,
    }));
    study.purpose_brief = {
      summary,
      execution: {
        kind: 'data',
        verification: 'live_workspace',
        harness: 'codex',
      },
      citations: [{ source: 'Study intake', ref: summary }],
      out_of_scope: [],
      pillars: study.metrics.map(({ name, description }, i) => ({
        id: `P${i + 1}`,
        title: name,
        description,
      })),
    };
    study.value_card = {
      planned_attempts: 3,
      non_productivity_caveat: 'Results cover the tested work and recorded checks only.',
      claims: study.metrics.map(({ name, description }, i) => ({
        ...claim,
        claim_id: `C${i + 1}`,
        sequence_order: i + 1,
        pre_registered_claim: 'better',
        claim_text: description,
        ground_truth_ref: `Compare ${name} with the reference ledger.`,
        falsifier_rule: `Reject a mismatch in ${name}.`,
      })),
    };
    study.claims_matrix = {
      suite_name: `envs/prod/suites/${study.study_id}.yaml`,
      rows: [...names, 'rows', 'totals'].map((name, i) => {
        const claim_id = study.value_card!.claims[names.indexOf(name)].claim_id;
        return {
          origin: 'uploaded',
          report_only_metrics: [],
          task_slug: `sales-${i + 1}`,
          work_type: 'analysis',
          prompt_goal: `Report sales ${name} for month ${i + 1}.`,
          claim_id,
          claims_covered: [claim_id],
          required_metrics: [name],
          gating_reward_rule: `${name} == 1`,
        };
      }),
    };
    return study;
  }

  it.each(['checking', 'cancelled', 'metastore'])('handles a paired manual review through %s', async (outcome) => {
    const study = savedDataComparison();
    const pair = 'd'.repeat(64);
    const plan = readerPlan(study, pair, 'openai/demo_kit.cap_gateway.coding_astra');
    study.status = 'study_locked';
    study.value_card_digest = 'a'.repeat(64);
    study.study_lock_digest = 'b'.repeat(64);
    study.arms_plan = plan;
    const receipt = {
      study_id: study.study_id,
      calibration_id: 'cal-100',
      value_card_digest: study.value_card_digest,
      study_lock_digest: study.study_lock_digest,
      suite_digest: 'c'.repeat(64),
      known_answer_job_run_id: 101,
      known_answer_reference_pass: 1,
      known_answer_nop_pass: 0,
      known_answer_fp_upper_bound: 0.05,
      gate_cal_run_id: 'job-102',
      aa_verdict: 'no_detectable_change',
      known_bad_verdict: 'worse',
      known_good_verdict: null,
      overall_trust_status: 'pass' as const,
      recorded_by: kit.user,
      recorded_at: '2026-12-12T01:00:00Z',
    };
    const review: ReaderReview = {
      studyId: study.study_id,
      revision: study.revision_num,
      state: 'approved',
      pair,
      plan,
      suite: study.claims_matrix!.suite_name!,
      warehouse: 'cap-evals',
      minutes: 30,
      expiresAt: Math.floor(Date.now() / 1000) + 7200,
      readers: [
        { label: 'Source', catalog: 'source', mode: 'existing', objects: 2 },
        { label: 'Model', catalog: 'model', mode: 'temporary', objects: 2 },
      ],
    };
    let confirm!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      confirm = resolve;
    });
    let reads = 0;
    let historyReads = 0;
    let cancelled = false;
    const writes: string[] = [];
    vi.useFakeTimers();
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') writes.push(path);
      if (path.endsWith('/reader-access')) {
        reads++;
        if (outcome === 'metastore')
          return Promise.resolve(
            Response.json({
              studyId: study.study_id,
              revision: study.revision_num,
              state: 'blocked',
              issue: 'metastore',
            })
          );
        return Promise.resolve(Response.json(review));
      }
      if (path.endsWith('/launch-history')) {
        historyReads++;
        return Promise.resolve(
          Response.json({
            studyId: study.study_id,
            revision: study.revision_num,
            valueCardDigest: study.value_card_digest,
            studyLockDigest: study.study_lock_digest,
            launches: cancelled
              ? [
                  {
                    kind: 'measurement',
                    runId: '103',
                    status: 'failed',
                    stopped: { jobId: '1', reason: 'cancelled' },
                  },
                ]
              : [],
          })
        );
      }
      if (path.endsWith('/actions/prepare'))
        return Promise.resolve(
          Response.json({
            confirm_token: 'fixture',
            card: {
              action_name: 'launch_eval_run',
              job_key: plan.job_key,
              suite: review.suite,
              attempts: plan.attempts,
              n_concurrent: 2,
              arms: plan.arms,
              params_summary: 'effort=high isolated_readers=' + pair,
              estimated_cost_usd: 2,
              daily_spent_usd: 1,
              daily_cap_usd: 10,
              max_launch_usd: 5,
              cost_basis_note: '7 tasks × 3 attempts × 2 arms',
              study_binding: {
                study_id: study.study_id,
                study_revision: study.revision_num,
                study_run_kind: 'measurement',
                value_card_digest: study.value_card_digest,
                study_lock_digest: study.study_lock_digest,
                study_suite_digest: receipt.suite_digest,
              },
            },
          })
        );
      if (path.endsWith('/actions/confirm')) return pending;
      return Promise.resolve(Response.json({ study, calibrations: [receipt] }));
    });
    const dom = installTestDom();
    const mounted = mountReact(
      <KitContext.Provider value={kit}>
        <AssistantAvailabilityProvider initialStatus="available">
          <StudyStudio
            initialState={{
              kind: 'ready',
              studies: [study],
              canEdit: true,
              activeStudyId: study.study_id,
              activeStep: 9,
              calibrations: [receipt],
            }}
            readoutLoadState={{ kind: 'confirmed_empty' }}
          />
        </AssistantAvailabilityProvider>
      </KitContext.Provider>,
      dom.container
    );
    const node = (id: string) => byTestId(dom.container, id);
    const status = () => node('reader-access')?.textContent;
    try {
      await act(async () => {});
      if (outcome === 'metastore') {
        expect(status()).toContain('account users');
        expect(node('prepare-step9-launch-btn')).toBeUndefined();
        await clickBtn(node('studio-step-btn-8'));
        expect(node('launch-known-answer-btn')).toBeUndefined();
        expect(node('launch-calibration-btn')).toBeUndefined();
        await clickBtn(node('studio-step-btn-10'));
        expect(node('study-readout-confirmed-empty')).toBeDefined();
        expect(writes).toEqual([]);
        return;
      }
      await clickBtn(node('studio-step-btn-10'));
      expect(status()).toContain('Launch requires separate confirmation');
      const before = reads;
      const priorHistory = historyReads;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(30_000);
      });
      expect(reads).toBe(before);
      expect(historyReads).toBe(priorHistory);
      expect(writes).toEqual([]);
      await clickBtn(node('studio-step-btn-9'));
      await clickBtn(node('prepare-step9-launch-btn'));
      expect(status()).not.toContain('Waiting for reader setup');
      await clickBtn(node('step9-confirm-btn'));
      expect(status()).not.toContain('Waiting for reader setup');
      confirm(Response.json({ action_name: 'launch_eval_run', job_key: plan.job_key, run_id: '103' }));
      await act(async () => {});
      expect(node('step9-launch-panel')).toBeUndefined();
      expect(status()).toContain('Waiting for reader setup');
      const dispatched = reads;
      if (outcome === 'checking') review.state = 'checking';
      else cancelled = true;
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(reads).toBe(dispatched + 1);
      expect(status()).toContain(cancelled ? 'Measurement cancelled' : 'Checking each reader');
      expect(status()).not.toContain('Waiting for reader setup');
      if (cancelled) {
        const terminalHistory = historyReads;
        await act(async () => {
          await vi.advanceTimersByTimeAsync(60_000);
        });
        expect(reads).toBe(dispatched + 1);
        expect(historyReads).toBe(terminalHistory);
      }
      expect(writes).toEqual(['/api/cc/actions/prepare', '/api/cc/actions/confirm']);
    } finally {
      mounted.unmount();
      dom.cleanup();
      vi.useRealTimers();
      clearStudySubmissions();
    }
  });

  it('allows dismissal of a case proposal after returning to reader review, without saving or clearing other edits', async () => {
    const study = savedDataComparison();
    study.status = 'card_locked';
    study.value_card_digest = 'a'.repeat(64);
    study.current_step = 7;
    const proposal = {
      proposalKind: 'study_step_proposal',
      studyId: study.study_id,
      expectedRevision: study.revision_num,
      persisted: false,
      step: 5,
      field: 'claims_matrix',
      guardrailsChecked: [],
      before: study.claims_matrix,
      payload: {
        ...study.claims_matrix,
        rows: study.claims_matrix!.rows.map((row) => ({
          ...row,
          prompt_goal: row.prompt_goal + ' Use month-end data.',
        })),
      },
    };
    const writes: string[] = [];
    vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') writes.push(path);
      if (path.endsWith('/readiness'))
        return Promise.resolve(
          Response.json({ studyId: study.study_id, revision: 1, readiness: assessStudioReadiness(study) })
        );
      if (path.endsWith('/reader-access'))
        return Promise.resolve(Response.json({ studyId: study.study_id, revision: 1, state: 'missing' }));
      if (path.endsWith('/chat')) {
        const events = [
          { type: 'study_step_proposal', proposal },
          {
            type: 'done',
            sessionId: 'sess-cases',
            message: { role: 'assistant', text: 'Review the updated cases.' },
            usage: { priceStatus: 'unknown', inputTokens: 1, outputTokens: 1 },
          },
        ];
        return Promise.resolve(new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('')));
      }
      return Promise.resolve(Response.json({}, { status: 503 }));
    });
    const dom = installTestDom();
    const mounted = mountConversation(dom, study);
    const node = (id: string) => byTestId(dom.container, id);
    const cases = () =>
      findAll(
        node('studio-activity')!,
        (n) => n.tagName === 'BUTTON' && n.textContent === 'Review cases and benchmark'
      )[0];
    try {
      await act(async () => {});
      expect(propsOf(cases())?.disabled).toBe(false);
      await clickBtn(cases());
      expect(node('claims-matrix-view')).toBeDefined();
      await clickBtn(node('studio-chat-mode'));
      await changeVal(node('studio-message'), 'Update the cases to use month-end data.');
      act(() => propsOf(node('studio-composer')!)!.onSubmit!({ preventDefault: vi.fn() }));
      await act(async () => {});
      expect(propsOf(cases())?.disabled).toBe(true);
      expect(node('studio-accept-proposal')).toBeUndefined();
      await changeVal(node('studio-message'), 'Keep this unsent question.');
      await clickBtn(node('studio-dismiss-data-proposal'));
      expect(node('studio-dismiss-data-proposal')).toBeUndefined();
      expect(propsOf(node('studio-message')!)?.value).toBe('Keep this unsent question.');
      expect(propsOf(cases())?.disabled).toBe(true);
      await changeVal(node('studio-message'), '');
      expect(propsOf(cases())?.disabled).toBe(false);
      expect(writes).toEqual(['/api/cc/assistant/chat']);
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it.each(['saved editor', 'proposal', 'overlong proposal'])(
    'reviews and saves linked criteria once while data comparison cannot prepare (%s)',
    async (source) => {
      const study = savedDataComparison();
      if (source === 'saved editor') study.current_step = 2; // Resume after a manual intake save.
      const before = study.value_card!;
      const revised = structuredClone(before);
      const limits = before.non_productivity_caveat + ' Both versions use the same questions, tools and scoring rules.';
      revised.non_productivity_caveat = limits;
      if (source === 'proposal') {
        revised.claims.forEach((claim) => {
          claim.claim_text += ' Use the month-end snapshot.';
          claim.ground_truth_ref += ' Use the signed copy.';
          claim.falsifier_rule += ' Reject missing values too.';
        });
      }
      // The coin occupies two UTF-16 code units. The corrected check is exactly 200 code points.
      const description =
        source === 'overlong proposal'
          ? 'Report currency in the original units. Preserve source precision for each sale and each subtotal. ' +
            'State the currency code for every amount, including any refunds. Mark each conversion with a symbol 🪙.'
          : 'Report currency in the original units.';
      revised.claims[2].claim_text = description;
      const proposed = structuredClone(revised);
      if (source === 'overlong proposal') {
        expect(Array.from(description)).toHaveLength(200);
        proposed.claims[2].claim_text += '!';
      }
      const { writes, patches } = mockCriteriaReview(study, proposed);
      const dom = installTestDom();
      const mounted = mountConversation(dom, study);
      const node = (id: string) => byTestId(dom.container, id);
      const enabled = (id: string) => {
        const button = node(id);
        expect(button, id).toBeDefined();
        expect(propsOf(button!)?.disabled, id).toBe(false);
        return button;
      };
      const edit = (from: string, value: string) => {
        const editor = node('studio-inline-editor');
        expect(editor).toBeDefined();
        const field = findAll(editor!, (n) => n.tagName === 'TEXTAREA' && propsOf(n)?.value === from)[0];
        expect(field, from).toBeDefined();
        act(() => propsOf(field)!.onChange!({ currentTarget: { value } }));
      };
      const chat = source === 'saved editor' ? [] : ['/api/cc/assistant/chat'];
      try {
        await act(async () => {});
        expect(node('studio-readiness')?.textContent).toContain('Design only');
        expect(node('studio-activity')?.textContent).toContain('7 cases · 5 checks');
        expect(node('studio-activity')?.textContent).not.toContain('Approve design and prepare tests');
        expect(node('studio-readiness')?.textContent).not.toContain('Save this draft for review');
        expect(node('studio-activity')?.textContent).not.toContain('Recheck readiness');
        expect(writes).toEqual([]);
        if (source === 'saved editor') {
          await clickBtn(enabled('studio-edit-saved-criteria'));
          expect(propsOf(node('studio-review-edits')!)?.disabled).toBe(true);
          edit(before.claims[2].claim_text, '  ' + before.claims[2].claim_text + ' ');
          expect(propsOf(node('studio-review-edits')!)?.disabled).toBe(true);
          edit('  ' + before.claims[2].claim_text + ' ', description);
          edit(before.non_productivity_caveat!, limits);
          expect(node('studio-accept-proposal')).toBeUndefined();
          await clickBtn(enabled('studio-review-edits'));
          expect(node('studio-proposal-summary')?.textContent).toContain(description);
          await changeVal(node('studio-message'), 'I accepted it');
          act(() => {
            propsOf(node('studio-composer')!)!.onSubmit!({
              preventDefault: vi.fn(),
            });
          });
          expect(node('studio-save-guidance')?.textContent).toContain('Save revised criteria');
          expect(writes).toEqual([]);
        } else {
          if (source === 'proposal') {
            await clickBtn(node('studio-manual-mode'));
            await clickBtn(node('studio-step-btn-2'));
            await changeVal(byId(dom.container, 'step2-summary'), 'A separate manual edit.');
            await clickBtn(node('studio-chat-mode'));
          }
          await changeVal(node('studio-message'), 'Clarify the currency rule and comparison limits.');
          await act(async () => {
            propsOf(node('studio-composer')!)!.onSubmit!({
              preventDefault: vi.fn(),
            });
            await Promise.resolve();
          });
          if (source === 'overlong proposal') {
            expect(node('studio-accept-proposal')).toBeUndefined();
            const messages = findAll(node('study-step-proposal-card')!, (n) =>
              ['alert', 'status'].includes(n.getAttribute?.('role') ?? '')
            );
            expect(messages.map((n) => n.textContent)).toContainEqual(expect.stringMatching(/shorten.*C3.*200/i));
            expect(writes).toEqual(chat);
            await clickBtn(enabled('study-proposal-review-btn'));
            expect(node('studio-inline-editor')?.textContent).toContain('201 / 200');
            edit(description + '!', description);
            expect(node('studio-inline-editor')?.textContent).toContain('200 / 200');
            await clickBtn(enabled('studio-review-edits'));
          }
        }
        expect(node('studio-proposal-summary')?.textContent).toContain(description);
        expect(node('studio-proposal-summary')?.textContent).toContain(limits);
        if (source === 'proposal') {
          expect(node('studio-accept-proposal')).toBeUndefined();
          const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
          Object.assign(dom.windowTarget, { confirm });
          await clickBtn(node('studio-undo-manual'));
          expect(node('studio-accept-proposal')).toBeUndefined();
          await clickBtn(node('studio-undo-manual'));
          expect(confirm).toHaveBeenCalledTimes(2);
          expect(node('studio-accept-proposal')).toBeDefined();
          await clickBtn(node('studio-manual-mode'));
          await clickBtn(node('studio-step-btn-2'));
          expect(propsOf(node('save-step2-btn')!)?.disabled).toBe(true);
          // Even a direct handler call cannot advance a revision behind the open review.
          await clickBtn(node('save-step2-btn'));
          expect(patches).toEqual([]);
          await clickBtn(node('studio-step-btn-9'));
          expect(node('step9-launch-panel')).toBeDefined();
          await clickBtn(node('studio-chat-mode'));
          expect(node('studio-proposal-summary')?.textContent).toContain(description);
        }
        const save = enabled('studio-accept-proposal');
        expect(save?.textContent).toContain('Save revised criteria');
        expect(writes).toEqual(chat);
        await clickBtn(save);
        expect(writes).toEqual([...chat, '/api/cc/studies/sales-data-comparison/revisions']);
        expect(patches).toEqual([
          {
            current_step: 3,
            expected_revision: 1,
            value_card: revised,
            metrics: study.metrics!.map((metric, i) => ({
              ...metric,
              description: revised.claims[i].claim_text,
            })),
            purpose_brief: {
              ...study.purpose_brief,
              pillars: study.purpose_brief!.pillars.map((pillar, i) => ({
                ...pillar,
                description: revised.claims[i].claim_text,
              })),
            },
          },
        ]);
        expect(dom.container.textContent).toContain('Saved revision 2');
        expect(node('study-step-proposal-card')).toBeUndefined();
        expect(node('studio-activity')?.textContent).toContain(description);
        expect(node('studio-activity')?.textContent).toContain(limits);
        await clickBtn(enabled('studio-review-data-plan'));
        const plan = findAll(
          node('studio-activity')!,
          (n) => n.tagName === 'SECTION' && !!n.textContent?.includes('Cases in revision 2')
        )[0];
        expect(plan?.getAttribute?.('hidden')).toBeNull();
        for (const row of study.claims_matrix!.rows) expect(plan.textContent).toContain(row.prompt_goal);
        await clickBtn(enabled('studio-edit-saved-criteria'));
        const fields = findAll(node('studio-inline-editor')!, (n) => n.tagName === 'TEXTAREA');
        expect(fields.map((n) => propsOf(n)?.value)).toContainEqual(description);
        expect(writes).toEqual([...chat, '/api/cc/studies/sales-data-comparison/revisions']);
      } finally {
        mounted.unmount();
        dom.cleanup();
      }
    }
  );

  it('keeps separate-reader comparisons in review after a manual change of subject', async () => {
    const study = savedDataComparison();
    study.subject.subject_kind = 'skill';
    study.current_step = 2;
    const { writes } = mockCriteriaReview(study, study.value_card!);
    const dom = installTestDom();
    const mounted = mountConversation(dom, study);
    try {
      await act(async () => {});
      expect(byTestId(dom.container, 'studio-readiness')?.textContent).toContain('Design only');
      expect(byTestId(dom.container, 'studio-review-data-plan')).toBeDefined();
      expect(byTestId(dom.container, 'studio-edit-saved-criteria')).toBeUndefined();
      expect(dom.container.textContent).not.toContain('Approve design and prepare tests');
      expect(writes).toEqual([]);
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('resumes at tasks when the locked revision already has checks despite its saved cursor', async () => {
    const study = partialWorkflow();
    study.current_step = 4;
    study.status = 'card_locked';
    study.value_card_digest = 'a'.repeat(64);
    study.metrics = makeValidMetrics();
    vi.spyOn(studies, 'listStudies').mockResolvedValue({ studies: [study], canEdit: true });
    const requests = vi.fn((_path: string, _init?: RequestInit) => Promise.resolve(Response.json({}, { status: 503 })));
    vi.stubGlobal('fetch', requests);
    const dom = installTestDom();
    const mounted = mountReact(
      <KitContext.Provider value={{ ...kit, studioConversation: true }}>
        <AssistantAvailabilityProvider initialStatus="available">
          <StudyStudio />
        </AssistantAvailabilityProvider>
      </KitContext.Provider>,
      dom.container
    );
    try {
      await act(async () => {});
      expect(byTestId(dom.container, 'studio-current-question')?.textContent).toContain('draft different tasks');
      expect(requests.mock.calls.every(([, init]) => !init?.method || init.method === 'GET')).toBe(true);
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('keeps manual card saves in sync with the baseline editor and returns to chat without a false unsaved change', async () => {
    const study = partialWorkflow();
    study.value_card = null;
    const requests = vi.fn((path: string, init?: RequestInit) => {
      if (path.endsWith('/revisions') && typeof init?.body === 'string') {
        const patch = JSON.parse(init.body) as Partial<StudySpecRevision>;
        return Promise.resolve(Response.json({ study: { ...study, ...patch, revision_num: 2 } }));
      }
      return Promise.resolve(Response.json({}));
    });
    vi.stubGlobal('fetch', requests);
    const dom = installTestDom();
    const mounted = mountConversation(dom, study);
    const node = (id: string) => byTestId(dom.container, id);
    try {
      await clickBtn(node('studio-manual-mode'));
      await changeVal(byId(dom.container, 'claim-text-C1'), 'Every row matches.');
      await changeVal(byId(dom.container, 'claim-gt-ref-C1'), 'Compare two sorted tables.');
      await changeVal(byId(dom.container, 'claim-falsifier-C1'), 'A row is missing.');
      await changeVal(byId(dom.container, 'value-card-attempts'), '2');
      expect(propsOf(node('save-value-card-btn')!)?.disabled).toBe(false);
      await clickBtn(node('save-value-card-btn'));
      await clickBtn(node('studio-step-btn-7'));
      expect(propsOf(byId(dom.container, 'step7-job-key')!)?.value).toBe('cap_harbor_codex');
      expect(propsOf(byId(dom.container, 'step7-attempts')!)?.value).toBe(2);
      expect(node('study-step-7')?.textContent).toContain('Measure the current harness');
      await clickBtn(node('studio-step-btn-3'));
      await clickBtn(node('studio-chat-mode'));
      expect(propsOf(node('studio-lock-saved-criteria')!)?.disabled).toBe(false);
      expect(requests.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it.each(['combined', 'tasks', 'missing', 'stale', 'existing'] as const)(
    'keeps a partial Codex baseline consistent from review through save (%s)',
    async (mode) => {
      const study = partialWorkflow();
      const step = mode === 'combined' ? 4 : 5;
      study.current_step = step;
      study.status = 'card_locked';
      study.value_card_digest = 'a'.repeat(64);
      if (mode === 'existing') {
        study.arms_plan = {
          job_key: 'cap_harbor_codex',
          current_model: 'openai/demo_kit.cap_gateway.custom',
          baseline_only: true,
          attempts: 2,
          arms: [],
        };
        study.environment = { mode: 'default_ubuntu', allowed_cli_executables: ['pytest'] };
      }
      const metrics: StudyMetricTemplateSpec[] = [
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
      ];
      if (step === 5) study.metrics = metrics;
      const matrix = makeValidMatrix();
      matrix.rows[0] = {
        ...matrix.rows[0],
        origin: 'uploaded',
        proof_status: null,
        required_metrics: ['rows'],
        gating_reward_rule: 'rows == 1',
        report_only_metrics: [],
      };
      const service = 'demo_kit.cap_gateway.coding_astra';
      const readiness = assessStudioReadiness(study);
      readiness.inventory.published = {
        state: 'checked',
        skills: [],
        tools: [],
        agents: [{ harness: 'codex', model: service }],
        models: [{ harness: 'codex', service, destinations: [], fallbacks: [] }],
      };
      const proposal = {
        proposalKind: 'study_step_proposal',
        studyId: study.study_id,
        expectedRevision: 1,
        persisted: false,
        guardrailsChecked: [],
        step,
        before: null,
        ...(step === 4
          ? { field: 'metrics', payload: metrics, proposedTasks: matrix }
          : { field: 'claims_matrix', payload: matrix }),
      };
      const events = [
        { type: 'study_step_proposal', proposal },
        {
          type: 'done',
          sessionId: 'sess-partial',
          message: { role: 'assistant', text: 'Review these cases.' },
          usage: { priceStatus: 'unknown', inputTokens: 1, outputTokens: 1 },
        },
      ];
      const writes: string[] = [];
      let saved: Partial<StudySpecRevision> | undefined;
      vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
        if (init?.method === 'POST') writes.push(path);
        if (path.endsWith('/readiness') && mode !== 'missing')
          return Promise.resolve(
            Response.json({ studyId: study.study_id, revision: mode === 'stale' ? 2 : 1, readiness })
          );
        if (path.endsWith('/chat'))
          return Promise.resolve(new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('')));
        if (path.endsWith('/revisions') && typeof init?.body === 'string') {
          saved = JSON.parse(init.body) as Partial<StudySpecRevision>;
          return Promise.resolve(Response.json({ study: { ...study, ...saved, revision_num: 2 } }));
        }
        return Promise.resolve(Response.json({ error: 'Unavailable' }, { status: 503 }));
      });
      const dom = installTestDom();
      const mounted = mountConversation(dom, study);
      const node = (id: string) => byTestId(dom.container, id);
      try {
        await act(async () => {});
        expect(writes).toEqual([]);
        await clickBtn(node(step === 4 ? 'studio-choice-0' : 'studio-continue'));
        const review = node('study-step-proposal-card')?.textContent;
        expect(review).toContain('Codex');
        expect(review).toContain('Pass rule · rows == 1');
        const offered = mode === 'combined' || mode === 'tasks';
        expect(review?.includes('coding_astra')).toBe(offered);
        expect(review?.includes('High reasoning')).toBe(offered);
        expect(writes).toEqual(['/api/cc/assistant/chat']);
        expect(propsOf(node('studio-accept-proposal')!)?.disabled).toBe(false);
        await clickBtn(node('studio-accept-proposal'));
        expect(writes).toEqual(['/api/cc/assistant/chat', '/api/cc/studies/sql-migration-study/revisions']);
        expect(saved).toEqual({
          current_step: 6,
          expected_revision: 1,
          claims_matrix: matrix,
          ...(step === 4 && { metrics }),
          ...(mode !== 'existing' && {
            environment: { mode: 'default_ubuntu', allowed_cli_executables: [] },
            arms_plan: {
              job_key: 'cap_harbor_codex',
              attempts: 2,
              n_concurrent: 2,
              baseline_only: true,
              arms: [],
              ...(offered && { current_model: 'openai/' + service, reasoning_effort: 'high' }),
            },
          }),
        });
      } finally {
        mounted.unmount();
        dom.cleanup();
      }
    }
  );

  it('opens a staged case directly from Manual Step 7 and returns to chat without writes or starting proof', async () => {
    const matrix = makeValidMatrix();
    const row = { ...matrix.rows[0], origin: 'uploaded' as const };
    const passing = Array.from({ length: 13 }, (_, i) => ({
      ...row,
      task_slug: 'passed-' + i,
    }));
    matrix.rows = [...passing, { ...row, task_slug: 'needs-repair', proof_status: null }];
    const study = makeStudy({
      current_step: 7,
      status: 'card_locked',
      value_card_digest: '1'.repeat(64),
      claims_matrix: matrix,
      metrics: makeValidMetrics(),
      arms_plan: makeValidArmsPlan(),
    });
    const json = (data: unknown) => Promise.resolve(Response.json(data));
    const requests = vi.fn((url: string, _init?: RequestInit) => {
      if (url.endsWith('/suites'))
        return json({
          activeEvalSuite: 'envs/prod/suites/default.yaml',
          suites: [],
          customTasks: [],
        });
      if (url.endsWith('/staged'))
        return json({
          tasks: [...matrix.rows.map((r) => r.task_slug), 'unrelated'].map((suggestedSlug) => ({
            stagingId: 'id-' + suggestedSlug,
            suggestedSlug,
            suggestedRepo: 'study',
            files: [],
            stagedAt: '2026-12-19T00:00:00Z',
          })),
        });
      return json({ runs: [], sessions: [] });
    });
    vi.stubGlobal('fetch', requests);
    const dom = installTestDom();
    const mounted = mountReact(
      <KitContext.Provider value={{ ...kit, studioConversation: true }}>
        <StudyStudio
          initialState={{
            kind: 'ready',
            studies: [study],
            canEdit: true,
            activeStudyId: study.study_id,
            activeStep: 7,
          }}
        />
      </KitContext.Provider>,
      dom.container
    );
    const node = (id: string) => byTestId(dom.container, id);
    try {
      expect(node('step7-task-editor')).toBeUndefined();
      await clickBtn(node('studio-manual-mode'));
      expect(node('study-step-7')).toBeDefined();
      expect(node('step7-task-editor')?.textContent).toContain(matrix.suite_name);
      await clickBtn(node('open-upload-task-dialog'));
      await clickBtn(node('studio-recover-uploads'));
      for (const task of passing) expect(node('recover-staged-id-' + task.task_slug)).toBeUndefined();
      expect(node('recover-staged-id-unrelated')).toBeUndefined();
      await clickBtn(node('recover-staged-id-needs-repair'));
      expect(node('task-advanced-editor')).toBeDefined();
      await clickBtn(node('prove-staged-task-btn'));
      expect(node('prove-confirm-dialog')?.textContent).toContain('Prove needs-repair');
      await clickBtn(findAll(dom.container, (n) => n.getAttribute?.('data-testid') === 'close-dialog').at(-1));
      await clickBtn(node('close-dialog'));
      await clickBtn(
        findAll(dom.container, (n) => n.tagName === 'BUTTON' && n.textContent === 'Review verification in chat')[0]
      );
      expect(node('studio-manual-mode')).toBeDefined();
      expect(node('step7-task-editor')).toBeUndefined();
      expect(requests.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('omits Step 7 recovery for read-only, sealed and fully recorded plans', () => {
    function manual(canEdit: boolean, sealed: boolean, recorded: boolean) {
      const matrix = makeValidMatrix();
      if (!recorded) matrix.rows[0].proof_status = null;
      const study = makeStudy({
        current_step: 7,
        status: sealed ? 'study_locked' : 'card_locked',
        claims_matrix: matrix,
        value_card_digest: '1'.repeat(64),
        study_lock_digest: sealed ? '2'.repeat(64) : null,
      });
      return renderToStaticMarkup(
        <KitContext.Provider value={kit}>
          <StudyStudio
            initialState={{
              kind: 'ready',
              studies: [study],
              canEdit,
              activeStudyId: study.study_id,
              activeStep: 7,
            }}
          />
        </KitContext.Provider>
      );
    }
    expect(manual(true, false, false)).toContain('step7-task-editor');
    expect(manual(false, false, false)).not.toContain('step7-task-editor');
    expect(manual(true, true, false)).not.toContain('step7-task-editor');
    expect(manual(true, false, true)).not.toContain('step7-task-editor');
  });

  it('header renders New Study button when studies exist for editors and toggles the intake card', async () => {
    const dom = installTestDom();
    try {
      const study = makeStudy();
      const container = dom.document.createElement('div');
      const mounted = mountReact(
        <StudyStudio
          initialState={{
            kind: 'ready',
            studies: [study],
            canEdit: true,
            activeStudyId: study.study_id,
            activeStep: 1,
          }}
        />,
        container
      );

      const newBtn = byTestId(container, 'new-study-btn');
      expect(newBtn).toBeTruthy();
      await clickBtn(newBtn);
      expect(byTestId(container, 'study-studio-create')).toBeTruthy();

      const cancelBtn = byTestId(container, 'cancel-new-study-btn');
      expect(cancelBtn).toBeTruthy();
      await clickBtn(cancelBtn);
      expect(byTestId(container, 'study-studio')).toBeTruthy();
      mounted.unmount();
    } finally {
      dom.cleanup();
    }

    // Read-only viewers must not see New Study button
    const roHtml = renderToStaticMarkup(
      <StudyStudio
        initialState={{
          kind: 'ready',
          studies: [makeStudy()],
          canEdit: false,
          activeStudyId: 'sql-migration-study',
          activeStep: 1,
        }}
      />
    );
    expect(roHtml).not.toContain('data-testid="new-study-btn"');
  });

  it.each(['locked', 'refused', 'draft only'])(
    'checks readiness only for the saved revision after conversational creation (%s)',
    async (outcome) => {
      const matrix = makeValidMatrix();
      matrix.rows[0] = {
        ...matrix.rows[0],
        origin: 'uploaded',
        proof_status: null,
        report_only_metrics: [],
        gating_reward_rule: 'sql == 1',
      };
      const draft = makeStudy({
        subject: {
          subject_kind: 'workflow',
          subject_ref: 'Test SQL migrations',
          example_ids: [],
          redaction_checked: true,
        },
        assistant_session_id: 'sess-one',
        claims_matrix: matrix,
        metrics: [
          {
            schema_version: 1,
            template_id: 'sql',
            name: 'sql',
            description: 'Correct results',
            kind: 'gating',
            direction: 'higher_is_better',
            range: [0, 1],
            unit: null,
            source: 'tests',
          },
        ],
      });
      const locked = { ...draft, revision_num: 2, status: 'card_locked' as const, value_card_digest: 'a'.repeat(64) };
      const { purpose_brief, value_card, metrics, claims_matrix, environment, arms_plan } = draft;
      const design = { purpose_brief, value_card, metrics, claims_matrix, environment, arms_plan };
      const proposal = { studyId: draft.study_id, subject: draft.subject, design, persisted: false };
      const events = [
        { type: 'study_intake_proposal', proposal },
        {
          type: 'done',
          sessionId: draft.assistant_session_id,
          message: { role: 'assistant', text: 'Draft ready.' },
          usage: { priceStatus: 'unknown', inputTokens: 1, outputTokens: 1 },
        },
      ];
      const base = '/api/cc/studies';
      const path = base + '/' + draft.study_id;
      let finish!: (response: Response) => void;
      const lock = new Promise<Response>((resolve) => {
        finish = resolve;
      });
      const writes: string[] = [];
      const reads: number[] = [];
      let saved = draft;
      vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
        if (url === '/api/cc/assistant/chat')
          return Promise.resolve(new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join('')));
        if (init?.method === 'POST') writes.push(url);
        if (url === base) return Promise.resolve(Response.json({ study: draft }));
        if (url === path + '/lock-card') return lock;
        if (url === path + '/readiness') {
          reads.push(saved.revision_num);
          return Promise.resolve(
            Response.json({
              studyId: saved.study_id,
              revision: saved.revision_num,
              readiness: assessStudioReadiness(saved),
            })
          );
        }
        if (url === path + '/experience') return Promise.resolve(Response.json({ study: saved, operations: [] }));
        return Promise.resolve(Response.json({ suites: [], customTasks: [], problem: 'Unavailable' }));
      });
      const dom = installTestDom();
      const mounted = mountReact(
        <KitContext.Provider value={{ ...kit, studioConversation: true }}>
          <AssistantAvailabilityProvider initialStatus="available">
            <StudyStudio initialState={{ kind: 'ready', studies: [], canEdit: true, activeStudyId: null }} />
          </AssistantAvailabilityProvider>
        </KitContext.Provider>,
        dom.container
      );
      const node = (id: string) => byTestId(dom.container, id);
      try {
        await changeVal(node('studio-message'), 'Evaluate SQL migrations.');
        await act(async () => {
          propsOf(node('studio-composer')!)!.onSubmit!({ preventDefault: vi.fn() });
          await Promise.resolve();
        });
        act(() => propsOf(node('studio-intake-check')!)!.onChange!({ target: { checked: true } }));
        const submit = node(outcome === 'draft only' ? 'studio-save-only' : 'studio-create-proposal');
        expect(propsOf(submit!)?.disabled).toBe(false);
        await clickBtn(submit);
        if (outcome !== 'draft only') {
          expect(writes).toEqual([base, path + '/lock-card']);
          expect(reads).toEqual([]);
          expect(dom.container.textContent).toContain('Draft saved');
          await act(async () => {
            if (outcome === 'locked') saved = locked;
            finish(
              outcome === 'locked'
                ? Response.json({ study: locked })
                : Response.json({ error: 'Revision changed' }, { status: 409 })
            );
            await lock;
          });
        }
        expect(writes).toEqual(outcome === 'draft only' ? [base] : [base, path + '/lock-card']);
        expect(reads).toEqual([saved.revision_num]);
        expect(node('studio-readiness')).toBeDefined();
        if (outcome === 'refused') expect(dom.container.textContent).toContain('Could not confirm the criteria lock');
        if (outcome !== 'locked') expect(dom.container.textContent).toContain('Review the saved design');
        await clickBtn(node('studio-saved'));
        expect(dom.container.textContent).toContain(
          'Revision ' + saved.revision_num + ' · ' + saved.status.replace('_', ' ')
        );
      } finally {
        mounted.unmount();
        dom.cleanup();
      }
    }
  );

  it('Step 1 empty-state intake supports creating a byo_agent_runtime study end-to-end', async () => {
    const dom = installTestDom();
    const calls: Array<{ url: string; body: unknown }> = [];
    const sha = 'a'.repeat(64);
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = requestUrlOf(input);
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
        if (url === '/api/cc/assistant/sessions' && !init?.method)
          return Promise.resolve(new Response('{"sessions":[]}'));
        calls.push({ url, body });
        const created = makeStudy({
          study_id: typeof body?.study_id === 'string' ? body.study_id : 'byo-study-1',
          subject: (body?.subject as StudySpecRevision['subject']) ?? makeStudy().subject,
          purpose_brief: null,
          current_step: 2,
        });
        return Promise.resolve(
          new Response(JSON.stringify({ study: created }), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      })
    );

    try {
      const container = dom.document.createElement('div');
      const mounted = mountReact(
        <StudyStudio initialState={{ kind: 'ready', studies: [], canEdit: true, activeStudyId: null }} />,
        container
      );

      await clickBtn(byTestId(container, 'studio-manual-mode'));
      await changeVal(byId(container, 'new-study-id'), 'byo-study-1');
      await changeVal(byId(container, 'new-subject-kind'), 'byo_agent_runtime');
      expect(byTestId(container, 'new-study-byo-intake')).toBeTruthy();

      await changeVal(byId(container, 'new-subject-ref'), 'byo/factory-v1');
      await changeVal(byId(container, 'new-example-ids'), 'ex-byo-1');
      await changeVal(byId(container, 'new-byo-sdk-pkg'), 'custom-agent-sdk==1.2.3');
      await changeVal(byId(container, 'new-byo-sdk-sha'), sha);
      await changeVal(byId(container, 'new-byo-agent-dir'), '/Volumes/prod_cat/cap_evals/study_config/byo/f1/config');
      await changeVal(
        byId(container, 'new-byo-driver-argv'),
        '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]'
      );

      const createBtn = byTestId(container, 'create-study-btn');
      expect(propsOf(createBtn!)?.disabled).toBe(false);
      await clickBtn(createBtn);

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe('/api/cc/studies');
      const submitted = calls[0].body as {
        study_id: string;
        subject: StudySpecRevision['subject'];
      };
      expect(submitted.subject.subject_kind).toBe('byo_agent_runtime');
      expect(submitted.subject.byo_runtime?.sdk_package).toBe('custom-agent-sdk==1.2.3');
      mounted.unmount();
    } finally {
      dom.cleanup();
    }
  });

  it.each(['wrong study', 'wrong revision', 'missing study', 'conflict'])(
    'retains the open revision and unsaved edits on %s, reading the latest revision only for 409',
    async (scenario) => {
      const study = makeStudy({ revision_num: 4, current_step: 2 });
      const latest = { ...study, revision_num: 5, current_step: 3 };
      const url = '/api/cc/studies/' + study.study_id;
      const requests = vi.fn((path: string) => {
        if (path === url) return Promise.resolve(Response.json({ study: latest }));
        if (scenario === 'conflict') return Promise.resolve(Response.json({ error: 'Study changed' }, { status: 409 }));
        if (scenario === 'missing study') return Promise.resolve(Response.json({}));
        const mismatch = scenario === 'wrong study' ? { study_id: 'different-study' } : { revision_num: 6 };
        return Promise.resolve(Response.json({ study: { ...latest, ...mismatch } }));
      });
      vi.stubGlobal('fetch', requests);
      const dom = installTestDom();
      const mounted = mountReact(
        <StudyStudio
          initialState={{
            kind: 'ready',
            studies: [study],
            canEdit: true,
            activeStudyId: study.study_id,
            activeStep: 2,
          }}
        />,
        dom.container
      );
      try {
        const local = 'Keep my local brief.';
        await changeVal(byId(dom.container, 'step2-summary'), local);
        const save = byTestId(dom.container, 'save-step2-btn');
        expect(propsOf(save!)?.disabled).toBe(false);
        await clickBtn(save);
        expect(propsOf(byId(dom.container, 'step2-summary')!)?.value).toBe(local);
        expect(byTestId(dom.container, 'study-guide-active-badge')?.textContent).toContain(study.study_id + ' · rev 4');
        const paths = requests.mock.calls.map(([path]) => path);
        if (scenario === 'conflict') {
          expect(paths).toEqual([url + '/revisions', url]);
          expect(byTestId(dom.container, 'studio-conflict-server-rev')?.textContent).toContain(
            'latest server revision is rev 5'
          );
        } else {
          expect(paths).toEqual([url + '/revisions']);
          expect(byTestId(dom.container, 'study-server-error')?.textContent).toContain(
            'Could not verify the saved revision'
          );
        }
      } finally {
        mounted.unmount();
        dom.cleanup();
      }
    }
  );

  it('Step 2 renders citations, pillars, and out_of_scope inputs so a new study can save Purpose Brief', async () => {
    const dom = installTestDom();
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = requestUrlOf(input);
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
        calls.push({ url, body });
        return Promise.resolve(
          new Response(
            JSON.stringify({
              study: makeStudy({
                revision_num: 2,
                current_step: 3,
                purpose_brief: (body?.purpose_brief as StudySpecRevision['purpose_brief']) ?? null,
              }),
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          )
        );
      })
    );

    try {
      const freshStudy = makeStudy({ purpose_brief: null, current_step: 2 });
      const container = dom.document.createElement('div');
      const mounted = mountReact(
        <StudyStudio
          initialState={{
            kind: 'ready',
            studies: [freshStudy],
            canEdit: true,
            activeStudyId: freshStudy.study_id,
            activeStep: 2,
          }}
        />,
        container
      );

      // Initially disabled because summary, citation ref, and pillar title/description are blank
      expect(propsOf(byTestId(container, 'save-step2-btn')!)?.disabled).toBe(true);

      await changeVal(byId(container, 'step2-summary'), 'Evaluate governed SQL migration skill.');
      await changeVal(byId(container, 'step2-citation-source-0'), 'benchmark_examples');
      await changeVal(byId(container, 'step2-citation-ref-0'), 'ex-001');
      await changeVal(byId(container, 'step2-pillar-title-0'), 'Correctness');
      await changeVal(byId(container, 'step2-pillar-description-0'), 'Deterministic pytest verifier pass rate.');
      await changeVal(byId(container, 'step2-out-of-scope'), 'Live production schemas\nDeveloper productivity claims');

      const saveBtn = byTestId(container, 'save-step2-btn');
      expect(propsOf(saveBtn!)?.disabled).toBe(false);
      await clickBtn(saveBtn);

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe(`/api/cc/studies/${freshStudy.study_id}/revisions`);
      expect(byTestId(container, 'study-guide-active-badge')?.textContent).toContain('rev 2');
      expect(byTestId(container, 'value-card-editor')).toBeDefined();
      expect(calls[0].body).toMatchObject({
        expected_revision: freshStudy.revision_num,
      });
      const submitted = calls[0].body as {
        purpose_brief: NonNullable<StudySpecRevision['purpose_brief']>;
      };
      expect(submitted.purpose_brief.citations).toEqual([{ source: 'benchmark_examples', ref: 'ex-001' }]);
      expect(submitted.purpose_brief.pillars).toEqual([
        { id: 'P1', title: 'Correctness', description: 'Deterministic pytest verifier pass rate.' },
      ]);
      expect(submitted.purpose_brief.out_of_scope).toEqual([
        'Live production schemas',
        'Developer productivity claims',
      ]);
      mounted.unmount();
    } finally {
      dom.cleanup();
    }
  });

  it('Step 2 BYO volume root uses real KitContext catalog when known and empty string when unknown (never /Volumes/catalog/)', async () => {
    const dom = installTestDom();
    const byoStudy = makeStudy({
      study_id: 'byo-cat-check',
      purpose_brief: null,
      current_step: 2,
      subject: {
        example_ids: ['ex-1'],
        subject_kind: 'byo_agent_runtime',
        subject_ref: 'byo/v1',
        byo_runtime: {
          runtime_kind: 'python_sdk',
          sdk_package: 'custom-sdk==1.0.0',
          sdk_wheel_sha256: 'b'.repeat(64),
          agent_dir_ref: '/Volumes/demo_kit/cap_evals/study_config/byo/v1/config',
          driver_argv_json: '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
        },
      },
    });

    try {
      // With real catalog in KitContext
      const c1 = dom.document.createElement('div');
      const m1 = mountReact(
        <KitContext.Provider
          value={{
            catalog: 'demo_kit',
            kitFolder: '/Workspace/Users/admin/kit',
            target: 'prod',
            probeAppId: 'probe-1',
            workspaceUrl: 'https://ws.example.com',
            user: 'admin@example.com',
          }}
        >
          <StudyStudio
            initialState={{
              kind: 'ready',
              studies: [byoStudy],
              canEdit: true,
              activeStudyId: byoStudy.study_id,
              activeStep: 2,
            }}
          />
        </KitContext.Provider>,
        c1
      );
      await changeVal(byId(c1, 'step2-byo-invocation'), 'Direct execve driver');
      const volRoot1 = propsOf(byId(c1, 'step2-byo-vol-root')!)?.value ?? '';
      expect(volRoot1).toBe('/Volumes/demo_kit/cap_evals/study_config/byo/byo-cat-check');
      expect(volRoot1).not.toContain('/Volumes/catalog/');
      m1.unmount();

      // Without KitContext (unknown catalog) -> empty string, never /Volumes/catalog/
      const c2 = dom.document.createElement('div');
      const m2 = mountReact(
        <StudyStudio
          initialState={{
            kind: 'ready',
            studies: [byoStudy],
            canEdit: true,
            activeStudyId: byoStudy.study_id,
            activeStep: 2,
          }}
        />,
        c2
      );
      await changeVal(byId(c2, 'step2-byo-invocation'), 'Direct execve driver');
      const volRoot2 = propsOf(byId(c2, 'step2-byo-vol-root')!)?.value ?? '';
      expect(volRoot2).toBe('');
      expect(volRoot2).not.toContain('/Volumes/catalog/');
      m2.unmount();
    } finally {
      dom.cleanup();
    }
  });

  it('Step 6 exposes allowed_cli_executables input and states image recipes come through the Assistant', async () => {
    const dom = installTestDom();
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = requestUrlOf(input);
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : null;
        calls.push({ url, body });
        return Promise.resolve(
          new Response(JSON.stringify({ study: makeStudy({ revision_num: 2, current_step: 7 }) }), {
            status: 201,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      })
    );

    try {
      const study = makeStudy({ current_step: 6 });
      const container = dom.document.createElement('div');
      const mounted = mountReact(
        <StudyStudio
          initialState={{
            kind: 'ready',
            studies: [study],
            canEdit: true,
            activeStudyId: study.study_id,
            activeStep: 6,
          }}
        />,
        container
      );

      const step6Text = container.textContent ?? '';
      expect(step6Text).toContain('images/<slug>.yaml');
      expect(step6Text.toLowerCase()).toContain('assistant');

      await changeVal(byId(container, 'step6-allowed-cli-executables'), 'pytest, ruff');
      await clickBtn(byTestId(container, 'save-step6-btn'));

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe(`/api/cc/studies/${study.study_id}/revisions`);
      expect(byTestId(container, 'study-guide-active-badge')?.textContent).toContain('rev 2');
      expect(byTestId(container, 'study-step-7')).toBeDefined();
      const submitted = calls[0].body as {
        expected_revision?: number;
        environment: NonNullable<StudySpecRevision['environment']>;
      };
      expect(submitted.expected_revision).toBe(study.revision_num);
      expect(submitted.environment.allowed_cli_executables).toEqual(['pytest', 'ruff']);
      mounted.unmount();
    } finally {
      dom.cleanup();
    }
  });

  it('refuses bare suite names and bare model names in Step 5 and Step 7 before sealing', () => {
    const cardLockedStudy = makeStudy({
      status: 'card_locked',
      value_card_digest: 'a'.repeat(64),
    });

    const bareSuite = studies.validateStep5ClaimsMatrixClient(
      { ...makeValidMatrix(), suite_name: 'sql-migration-v1' },
      cardLockedStudy.value_card
    );
    expect(bareSuite.ok).toBe(false);
    expect(bareSuite.errors.join(' ')).toMatch(/suite path/i);

    const nonShortestSuite = studies.validateStep5ClaimsMatrixClient(
      { ...makeValidMatrix(), suite_name: 'suites/../suites/demo.yaml' },
      cardLockedStudy.value_card
    );
    expect(nonShortestSuite.ok).toBe(false);
    expect(nonShortestSuite.errors.join(' ')).toMatch(/shortest/i);

    const bareModelStep7 = studies.validateStep7ArmsPlanClient(
      cardLockedStudy,
      { ...makeValidArmsPlan(), current_model: 'databricks-claude-sonnet-4-6' },
      makeValidMetrics(),
      makeValidMatrix(),
      cardLockedStudy.environment,
      'demo_cat'
    );
    expect(bareModelStep7.ok).toBe(false);
    expect(bareModelStep7.errors.join(' ')).toMatch(/cap_gateway/i);

    const validStep7 = studies.validateStep7ArmsPlanClient(
      cardLockedStudy,
      makeValidArmsPlan(),
      makeValidMetrics(),
      makeValidMatrix(),
      cardLockedStudy.environment,
      'demo_cat'
    );
    expect(validStep7.ok).toBe(true);
  });

  it('prevents an in-flight getStudy(A) calibration response from replacing Study B after an A -> B switch', async () => {
    const dom = installTestDom();
    const cardDigestA = 'a'.repeat(64);
    const lockDigestA = 'b'.repeat(64);
    const cardDigestB = 'c'.repeat(64);
    const lockDigestB = 'd'.repeat(64);
    const suiteDigest = 'e'.repeat(64);

    const studyA = makeStudy({
      study_id: 'study-a',
      revision_num: 3,
      status: 'calibrated',
      current_step: 9,
      value_card_digest: cardDigestA,
      study_lock_digest: lockDigestA,
      claims_matrix: makeValidMatrix(),
      arms_plan: {
        ...makeValidArmsPlan(),
        arms: [{ name: 'current' }, ...makeValidArmsPlan().arms],
      },
    });
    const studyB = makeStudy({
      study_id: 'study-b',
      revision_num: 2,
      status: 'study_locked',
      current_step: 9,
      value_card_digest: cardDigestB,
      study_lock_digest: lockDigestB,
      claims_matrix: makeValidMatrix(),
      arms_plan: {
        ...makeValidArmsPlan(),
        arms: [{ name: 'current' }, ...makeValidArmsPlan().arms],
      },
    });

    let resolveStudyA: ((detail: studies.StudyDetailResponse) => void) | null = null;
    const listSpy = vi.spyOn(studies, 'listStudies').mockResolvedValue({
      studies: [studyA, studyB],
      canEdit: true,
    });
    const getSpy = vi.spyOn(studies, 'getStudy').mockImplementation((id: string) => {
      if (id === 'study-a') {
        return new Promise<studies.StudyDetailResponse>((resolve) => {
          resolveStudyA = resolve;
        });
      }
      return Promise.resolve({
        study: studyB,
        calibrations: [],
        canEdit: true,
      });
    });

    const container = dom.document.createElement('div');
    const mounted = mountReact(<StudyStudio />, container);
    try {
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(resolveStudyA).not.toBeNull();

      // Switch active study A -> B while getStudy('study-a') is still pending
      await clickBtn(byTestId(container, 'guide-resume-study-study-b'));
      expect(listSpy).toHaveBeenCalledTimes(1);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // Study B has zero calibrations -> Step 9 blocked
      expect(byTestId(container, 'step9-launch-blocked')).toBeTruthy();

      // Delayed getStudy('study-a') now resolves with a passing receipt; must NOT replace Study B's receipts
      await act(async () => {
        resolveStudyA!({
          study: studyA,
          calibrations: [
            {
              calibration_id: 'cal-a',
              study_id: 'study-a',
              value_card_digest: cardDigestA,
              study_lock_digest: lockDigestA,
              suite_digest: suiteDigest,
              known_answer_job_run_id: 9001,
              known_answer_reference_pass: 1,
              known_answer_nop_pass: 0,
              known_answer_fp_upper_bound: 0.05,
              gate_cal_run_id: 'job-9002',
              aa_verdict: 'no_detectable_change',
              known_bad_verdict: 'worse',
              known_good_verdict: null,
              overall_trust_status: 'pass',
              recorded_by: 'admin@example.com',
              recorded_at: '2026-12-12T01:00:00Z',
            },
          ],
          canEdit: true,
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(byTestId(container, 'step9-launch-blocked')).toBeTruthy();
      const prepareBtn = byTestId(container, 'prepare-step9-launch-btn');
      expect(prepareBtn).toBeTruthy();
      expect(propsOf(prepareBtn!)?.disabled).toBe(true);
    } finally {
      mounted.unmount();
      listSpy.mockRestore();
      getSpy.mockRestore();
      dom.cleanup();
    }
  });

  it('mounts StudyGuide inside StudyStudio: Resume switches study/step and Reuse setup sends reuse_from without subject', async () => {
    const dom = installTestDom();
    const container = dom.document.createElement('div');
    const studyA = makeStudy({
      study_id: 'sdk-v2-study',
      revision_num: 6,
      status: 'study_locked',
      current_step: 8,
      value_card_digest: 'a'.repeat(64),
      study_lock_digest: 'b'.repeat(64),
    });
    const studyB = makeStudy({
      study_id: 'other-draft',
      revision_num: 2,
      status: 'draft',
      current_step: 3,
      value_card_digest: null,
      study_lock_digest: null,
    });
    const reusedDraft = makeStudy({
      study_id: 'sdk-v3-study',
      revision_num: 1,
      status: 'draft',
      current_step: 1,
      value_card_digest: null,
      study_lock_digest: null,
    });

    const createSpy = vi.spyOn(studies, 'createStudy').mockResolvedValue({ study: reusedDraft });

    const mounted = mountReact(
      <StudyStudio
        initialState={{
          kind: 'ready',
          studies: [studyA, studyB],
          canEdit: true,
          activeStudyId: 'sdk-v2-study',
          activeStep: 2,
        }}
      />,
      container
    );

    const walk = (root: object, pred: (n: Record<string, unknown>) => boolean): Record<string, unknown>[] => {
      const out: Record<string, unknown>[] = [];
      const visit = (raw: object) => {
        const n = raw as Record<string, unknown> & {
          childNodes?: readonly object[];
        };
        if (pred(n)) out.push(n);
        for (const child of n.childNodes ?? []) visit(child);
      };
      visit(root);
      return out;
    };
    const byTestId = (root: object, id: string) =>
      walk(
        root,
        (n) =>
          typeof n.getAttribute === 'function' && (n.getAttribute as (k: string) => string | null)('data-testid') === id
      )[0];
    const propsOf = (node: Record<string, unknown>) => {
      const k = Object.keys(node).find((x) => x.startsWith('__reactProps$'));
      return k
        ? (node[k] as
            | {
                onClick?: (e: unknown) => void;
                onChange?: (e: unknown) => void;
              }
            | undefined)
        : undefined;
    };

    try {
      expect(byTestId(container, 'study-guide')).toBeTruthy();

      // Resume switches to studyB at its saved current_step (3)
      const resumeBtn = byTestId(container, 'guide-resume-study-other-draft');
      expect(resumeBtn).toBeTruthy();
      await act(async () => {
        propsOf(resumeBtn)?.onClick?.({});
        await Promise.resolve();
      });
      expect(byTestId(container, 'study-guide-active-badge')?.textContent).toContain('other-draft');
      expect(byTestId(container, 'value-card-editor')).toBeTruthy();

      // Reuse setup on sdk-v2-study sends { study_id, reuse_from } with NO subject
      const reuseOpenBtn = byTestId(container, 'guide-reuse-open-sdk-v2-study');
      expect(reuseOpenBtn).toBeTruthy();
      await act(async () => {
        propsOf(reuseOpenBtn)?.onClick?.({});
        await Promise.resolve();
      });
      const reuseInput = byTestId(container, 'guide-reuse-new-id');
      expect(reuseInput).toBeTruthy();
      await act(async () => {
        propsOf(reuseInput)?.onChange?.({ target: { value: 'sdk-v3-study' } });
        await Promise.resolve();
      });
      const reuseSubmitBtn = byTestId(container, 'guide-reuse-submit-btn');
      expect(reuseSubmitBtn).toBeTruthy();
      await act(async () => {
        propsOf(reuseSubmitBtn)?.onClick?.({});
        await Promise.resolve();
      });

      expect(createSpy).toHaveBeenCalledTimes(1);
      const sent = createSpy.mock.calls[0]?.[0] as Record<string, unknown>;
      expect(sent).toEqual({
        study_id: 'sdk-v3-study',
        reuse_from: { study_id: 'sdk-v2-study', revision_num: 6 },
      });
      expect('subject' in sent).toBe(false);
      expect(byTestId(container, 'study-reuse-review-notice')).toBeTruthy();
      expect(byTestId(container, 'study-step-1')).toBeTruthy();
    } finally {
      mounted.unmount();
      createSpy.mockRestore();
      dom.cleanup();
    }
  });
});
