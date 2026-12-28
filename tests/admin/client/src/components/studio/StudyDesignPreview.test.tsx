import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StudioReadinessPanel, StudyDesignPreview } from '@/components/studio/StudyDesignPreview';
import { CONTROLLED_QUERY_NOTICE } from '@app/shared/studio-readers';
import { assessStudioReadiness, unavailableStudioInventory } from '@app/shared/studio-readiness';
import type { StudyDesign, StudyMetricTemplateSpec } from '@app/shared/study-types';
import { protectedMatrix } from '../../../../server/protected-reader-fixture';

const required: StudyMetricTemplateSpec = {
  schema_version: 1,
  template_id: 'unique_orders',
  name: 'unique_orders',
  description: 'Each order appears once.',
  kind: 'gating',
  direction: 'higher_is_better',
  range: [0, 1],
  source: 'tests',
  unit: null,
};
const optional: StudyMetricTemplateSpec = {
  ...required,
  name: 'sorted_dates',
  template_id: 'sorted_dates',
  description: 'Dates are in order.',
  kind: 'side',
};

const draft: StudyDesign = {
  purpose_brief: {
    summary: 'Fix weekly exports.',
    pillars: [],
    citations: [{ source: 'Study intake', ref: 'The June export repeated orders.' }],
    out_of_scope: ['Monthly reports'],
  },
  value_card: {
    planned_attempts: 5,
    non_productivity_caveat: 'Results cover the tested work only.',
    claims: [
      {
        claim_id: 'C1',
        sequence_order: 1,
        claim_text: required.description,
        falsifier_rule: 'An order is missing or repeated.',
        ground_truth_ref: 'Compare IDs with a separate fixture.',
        ground_truth_source: 'independent_test_suite',
        estimand: 'fixed_suite',
        pre_registered_claim: 'baseline',
      },
      {
        claim_id: 'C2',
        sequence_order: 2,
        claim_text: optional.description,
        falsifier_rule: 'A later date appears first.',
        ground_truth_ref: 'Check adjacent timestamps.',
        ground_truth_source: 'independent_test_suite',
        estimand: 'fixed_suite',
        pre_registered_claim: 'baseline',
      },
    ],
  },
  metrics: [required, optional],
  claims_matrix: {
    rows: [
      {
        task_slug: 'split_shipments',
        claim_id: 'C1',
        claims_covered: ['C2', 'C1'],
        work_type: 'bug_fix',
        prompt_goal: 'Handle orders with multiple shipments.',
        origin: 'from_session',
        gating_reward_rule: 'unique_orders == 1',
        report_only_metrics: ['sorted_dates'],
      },
    ],
  },
  environment: { mode: 'default_ubuntu' },
  arms_plan: { baseline_only: true, job_key: 'cap_harbor_codex', arms: [], attempts: 5, n_concurrent: 2 },
};

function render(changes: Partial<StudyDesign> = {}) {
  return renderToStaticMarkup(<StudyDesignPreview design={{ ...draft, ...changes }} />);
}

describe('StudyDesignPreview', () => {
  it('keeps the new query tool visible in the saved setup before registration', () => {
    const study = {
      ...draft,
      status: 'draft',
      revision_num: 1,
      study_lock_digest: null,
      arms_plan: null,
      claims_matrix: { ...protectedMatrix('envs/prod/suites/test.yaml', 'C1'), measurement_mode: undefined },
      purpose_brief: {
        ...draft.purpose_brief,
        execution: { kind: 'data', verification: 'live_workspace', harness: 'codex' } as const,
      },
    };
    const readiness = assessStudioReadiness(study, {
      ...unavailableStudioInventory(),
      readers: { state: 'missing', protectedGrading: true, broadMetastoreOwner: true },
    });
    const html = renderToStaticMarkup(<StudioReadinessPanel study={study} readiness={readiness} />);
    expect(html).toContain(CONTROLLED_QUERY_NOTICE);
    expect(html).toContain('--prepare-readers --controlled-query');
  });

  it('leads with the decision, acceptance scope and evidence gaps without assuming a target', () => {
    const outcome = {
      decision: 'Can billing use the export?',
      unit: 'weekly export',
      measure: 'Duplicate-free exports',
      primary_cases: ['split_shipments'],
      guardrail: 'Retain every order <img src=x>\u200b',
      evidence_needed: 'Check invoice corrections against billing records.',
    };
    const html = render({ value_card: { ...draft.value_card, business_outcome: outcome } });
    const [first] = html.split('Required checks');
    expect(first).toContain(outcome.decision);
    expect(first).toContain(outcome.measure);
    expect(first).toContain('one weekly export');
    expect(first).toContain('1 primary case');
    expect(first).toContain('split_shipments');
    expect(first).toContain('Retain every order &lt;img src=x&gt;&lt;U+200B&gt;');
    expect(first).toContain(outcome.evidence_needed);
    expect(first).not.toMatch(/<img|\u200b|target|\$|%/i);
  });

  it('summarizes the goal, checks and scope with criteria, tasks and evidence in one closed disclosure', () => {
    const html = render();
    const [summary, review] = html.split('<details>');
    expect(summary).toContain('Draft · Current setup only');
    expect(html.match(/Fix weekly exports\./g)).toHaveLength(1);
    expect(summary).toMatch(/Required checks.*unique orders.*Report-only.*sorted dates/);
    expect(summary).toMatch(/1 task<.*1 type of work · These tasks only/);
    expect(summary).toContain('Codex · 5 attempts per task per setup');
    expect(summary).toContain('Out of scope · Monthly reports');
    expect(summary).not.toMatch(/shipments|fixture|June export/);
    expect(html.match(/<details/g)).toHaveLength(1);
    expect(review).toContain('Review criteria, tasks and setup');
    expect(html).not.toMatch(/lookup case|control case|frozen reference/i);
    expect(html).not.toMatch(/<button|<a |<input|<select|<textarea|<form|<pre|<code|locked|approved|launched/i);
    expect(html).not.toMatch(/\w_\w|==|\bC[12]\b/);

    expect(review).toMatch(
      /unique orders · Required.*Pass · Each order.*Fail · An order.*Proposed independent check · Compare IDs/
    );
    expect(review).toMatch(/sorted dates · Report-only.*Dates are in order.*A later date.*Check adjacent timestamps/);
    expect(review).toContain('bug fix · Handle orders with multiple shipments.');
    expect(review).toMatch(/Must pass · unique orders<.*Report-only · sorted dates/);
    expect(review).toContain('Codex · Default Ubuntu · 5 attempts per task · Up to 2 at once');
    expect(review).toContain('includes published skills and tools by default');
    expect(review).toContain('Study intake · The June export repeated orders.');
    expect(review).toContain('Results cover the tested work only.');
    expect(review).toContain('Each task still needs verification');
  });

  it('shows the proposed reference before approval and links only explicit lookups to their metric', () => {
    const row = { ...draft.claims_matrix.rows[0], report_only_metrics: [] };
    const html = render({
      metrics: [required, { ...optional, kind: 'gating' }],
      claims_matrix: {
        rows: [
          { ...row, task_slug: 'local_export', prompt_goal: 'Sort the local lookup table.' },
          {
            ...row,
            required_metrics: ['sorted_dates', 'unique_orders'],
            lookup: {
              metric: 'unique_orders',
              source: 'Export policy v3',
              rule: 'Count each order ID once.',
              alternative: 'Count each shipment separately.',
            },
          },
        ],
      },
    });
    const [summary, review] = html.split('<details>');
    expect(summary).toContain('1 lookup case · 1 control');
    expect(summary).toMatch(/Confirm .*with the customer.*frozen reference offline.*authorized tool access/);
    expect(summary).toMatch(/split shipments.*Required metric.*unique orders.*Proposed source.*Export policy v3/);
    expect(summary).toMatch(
      /Governing rule.*Count each order ID once.*Plausible wrong alternative.*Count each shipment/
    );
    expect(review).toMatch(/Control case · local export.*Must pass · unique orders, sorted dates/);
    expect(review).toMatch(
      /Lookup case · split shipments · Required metric · unique orders.*Must pass · sorted dates, unique orders/
    );
    expect(html.match(/<details/g)).toHaveLength(1);
    expect(html).not.toMatch(/<button|<input|<form|<a /);
  });

  it('renders lookup text literally and exposes hidden characters even without control cases', () => {
    const row = draft.claims_matrix.rows[0];
    const lookup = {
      metric: 'unique_orders',
      source: '[policy](https://example.test)\u202e',
      rule: '<script>one & two</script>',
      alternative: '<img src=x>\u200b',
    };
    const html = render({
      claims_matrix: { rows: [{ ...row, required_metrics: [lookup.metric], lookup }] },
    });
    expect(html).toContain('1 lookup case · 0 controls');
    expect(html).toContain('[policy](https://example.test)&lt;U+202E&gt;');
    expect(html).toContain('&lt;script&gt;one &amp; two&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x&gt;&lt;U+200B&gt;');
    expect(html).not.toMatch(/<script|<img|<a |\u202e|\u200b|Control case/);
  });

  it('shows the study-wide exclusion and names explicit candidate additions in the setup review', () => {
    const html = render({
      value_card: {
        ...draft.value_card,
        claims: draft.value_card.claims.map((claim) => ({ ...claim, pre_registered_claim: 'better' })),
      },
      arms_plan: {
        job_key: 'cap_harbor_regression',
        attempts: 5,
        shipped_components: 'none',
        arms: [{ name: 'with-genie', mcp_servers: 'demo_cat.cap_mcp.genie', skills: 'sql' }],
      },
    });
    expect(html).toContain('All setups start without published skills or tools. Workspace policies still apply.');
    expect(html).toMatch(/with-genie.*Skills · sql.*Tools · demo_cat.cap_mcp.genie/);
    expect(html).not.toMatch(/step\s*\d+|\b(arms|job|MCP)\b/i);
    expect(html).not.toContain('includes published skills');
  });

  it('shows the exact required checks for each task even when it covers multiple goals', () => {
    const html = render({
      metrics: [required, { ...optional, kind: 'gating' }],
      claims_matrix: {
        rows: [
          {
            ...draft.claims_matrix.rows[0],
            required_metrics: ['sorted_dates'],
            report_only_metrics: [],
          },
        ],
      },
    });
    expect(html).toContain('Must pass · sorted dates');
    expect(html).not.toContain('Must pass · unique orders');
  });

  it('uses all required checks for legacy tasks and explicit checks even when the claims differ', () => {
    const row = { ...draft.claims_matrix.rows[0], claims_covered: ['C1'], report_only_metrics: [] };
    const metrics: StudyMetricTemplateSpec[] = [required, { ...optional, kind: 'gating' }];
    const legacy = render({ metrics, claims_matrix: { rows: [row] } });
    expect(legacy).toContain('Must pass · unique orders, sorted dates');
    const linked = render({
      metrics: [{ ...required, description: 'A different rule.' }, metrics[1]],
      claims_matrix: { rows: [{ ...row, required_metrics: ['sorted_dates'] }] },
    });
    expect(linked).toContain('Covers · Criterion 1');
    expect(linked).toContain('Must pass · sorted dates');
    expect(linked).not.toContain('Must pass · unique orders');
  });

  it('counts planned attempts across setups and never assumes a free evaluation', () => {
    const plan = { job_key: 'cap_harbor_codex' as const, attempts: 3, arms: [{ name: 'alternative' }] };
    const summary = render({ arms_plan: plan }).split('<details>')[0];
    expect(summary).toContain('6 planned evaluation attempts');
    expect(summary).toContain('Evaluation cost is unknown');
    expect(summary).not.toContain('$0');
    expect(render({ arms_plan: { ...plan, estimated_cost_usd: 2.5 } })).toContain('Estimated evaluation cost · $2.5');
  });

  it('leaves comparison setup pending without inferring a current-only plan or harness', () => {
    const html = render({
      arms_plan: null,
      value_card: {
        ...draft.value_card,
        claims: draft.value_card.claims.map((claim) => ({ ...claim, pre_registered_claim: 'better' })),
      },
    });
    expect(html.split('<details>')[0]).toContain('Comparison · Setup still needed');
    expect(html).toContain('Test for improvement');
    expect(html).toContain('5 attempts per task');
    expect(html).not.toMatch(/baseline|current setup only|Codex|Claude Code|at once/i);
  });

  it('keeps criteria separate from unmatched metrics and preserves coverage and cutoffs', () => {
    const html = render({
      metrics: [
        {
          ...required,
          name: 'row_errors',
          description: 'Count errors.',
          source: 'collector',
          direction: 'lower_is_better',
          gating_threshold: 0,
          unit: 'errors',
        },
      ],
      claims_matrix: { rows: [{ ...draft.claims_matrix.rows[0], report_only_metrics: [] }] },
    });
    expect(html).toMatch(/Report-only.*\(0\).*None/);
    expect(html).toContain('row errors · Required · at most 0 errors');
    expect(html).toMatch(/Criterion 1.*Each order appears once.*Criterion 2.*Dates are in order/);
    expect(html).toContain('Covers · Criterion 1, Criterion 2');
    expect(html).not.toContain('Must pass · row errors');
  });

  it('counts tasks independently of checks and keeps untrusted text inert without displaying proof receipts', () => {
    const row = draft.claims_matrix.rows[0];
    const html = render({
      purpose_brief: { ...draft.purpose_brief, summary: 'Long goal '.repeat(60) + 'end\u202e' },
      metrics: [required, { ...optional, kind: 'continuous' }],
      claims_matrix: {
        rows: [
          row,
          {
            ...row,
            task_slug: 'returns',
            claims_covered: ['C1'],
            report_only_metrics: [],
            prompt_goal: 'Check <returns>\u200b',
            proof_status: { good: true, weak: true, nop: true, integrity: true, proof_id: 'private-receipt' },
          },
        ],
      },
    });
    const [summary, review] = html.split('<details>');
    expect(summary).toMatch(/line-clamp-2[^>]*>Long goal .*end&lt;U\+202E&gt;/);
    expect(summary).toMatch(/Report-only.*sorted dates.*2 tasks<.*1 type of work/);
    expect(review).toContain('Check &lt;returns&gt;&lt;U+200B&gt;');
    expect(review.split('Check &lt;returns&gt;')[1]).not.toContain('sorted dates');
    expect(html).not.toMatch(/private-receipt|<returns>|\u200b|\u202e/);
  });
});
