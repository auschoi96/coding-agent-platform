import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type {
  StudyArmsPlan,
  StudyClaimsMatrix,
  StudyMetricTemplateSpec,
  StudySpecRevision,
  StudyValueCard,
} from '../../../../shared/study-types';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'label') => {
    function MockUi({
      children,
      variant,
      disabled,
      className,
      title,
      'data-testid': testId,
      'aria-label': ariaLabel,
    }: {
      children?: ReactNode;
      variant?: string;
      disabled?: boolean;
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
          <button type="button" disabled={Boolean(disabled)} {...attrs}>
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
import { ClaimsMatrixView } from './ClaimsMatrixView';
import { MetricCatalogBuilder } from './MetricCatalogBuilder';
import { StudyStepRail } from './StudyStepRail';
import { StudyStudio } from './StudyStudio';
import { ValueCardEditor } from './ValueCardEditor';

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
    suite_name: 'sql-migration-v1',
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
    current_model: 'databricks-claude-sonnet-4-6',
    arms: [
      { name: 'current', model: 'databricks-claude-sonnet-4-6' },
      { name: 'candidate_skill', model: 'databricks-claude-sonnet-4-6', skills: 'skills/sql-migration/v1' },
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
  it('registers Study Studio as the 3rd Evals hub tab and resolves view=studio', () => {
    expect(EVALS_HUB_TABS.map((t) => t.view)).toEqual(['evals', 'benchmarks', 'studio']);
    expect(resolveEvalsHubView(new URLSearchParams('view=studio'))).toBe('studio');
    expect(resolveEvalsHubView(new URLSearchParams('section=suites'))).toBe('benchmarks');
    expect(resolveEvalsHubView(new URLSearchParams(''))).toBe('evals');
  });
});

describe('StudyStudio loading / empty / error states', () => {
  it('renders loading skeleton state cleanly', () => {
    const html = renderToStaticMarkup(<StudyStudio initialState={{ kind: 'loading' }} />);
    expect(html).toContain('data-testid="study-studio-loading"');
    expect(html).toContain('Value Study Studio');
  });

  it('renders empty state with study creation entry when no studies exist', () => {
    const html = renderToStaticMarkup(
      <StudyStudio initialState={{ kind: 'ready', studies: [], canEdit: true, activeStudyId: null }} />
    );
    expect(html).toContain('data-testid="study-studio-empty"');
    expect(html).toContain('Create your first study');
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

    // Stage 1 (card_locked) with valid Step 4, 5, 7 artifacts -> Step 7 seal enabled
    const cardLockedReady = makeStudy({
      status: 'card_locked',
      current_step: 7,
      value_card_digest: cardDigest,
      card_locked_by: 'approver@example.com',
      card_locked_at: '2026-12-12T10:05:00.000Z',
      metrics: makeValidMetrics(),
      claims_matrix: makeValidMatrix(),
      arms_plan: makeValidArmsPlan(),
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
    expect(step7ReadyHtml).not.toMatch(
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
