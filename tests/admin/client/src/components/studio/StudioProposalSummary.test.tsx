import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { StudioProposalSummary } from '@/components/studio/StudioProposalSummary';
import type {
  StudyClaimSpec,
  StudyClaimsMatrixRow,
  StudyMetricTemplateSpec,
  StudyStepProposal,
} from '@app/shared/study-types';

const draft = {
  proposalKind: 'study_step_proposal' as const,
  studyId: 'query-migration',
  expectedRevision: 3,
  persisted: false as const,
  before: null,
  guardrailsChecked: [],
};

const claim: StudyClaimSpec = {
  claim_id: 'C1',
  claim_text: 'All rows match.',
  falsifier_rule: 'A row is missing or duplicated.',
  estimand: 'fixed_suite',
  pre_registered_claim: 'baseline',
  ground_truth_source: 'independent_test_suite',
  ground_truth_ref: 'Compare sorted rows',
  sequence_order: 1,
};

function render(proposal: StudyStepProposal) {
  return renderToStaticMarkup(<StudioProposalSummary proposal={proposal} />);
}

describe('StudioProposalSummary', () => {
  it('previews the goal, focus areas and exclusions without controls or the raw diff', () => {
    const html = render({
      ...draft,
      step: 2,
      field: 'purpose_brief',
      payload: {
        summary: 'Migrate\u200b queries.',
        pillars: [
          { id: 'a', title: 'Accuracy', description: 'Preserve rows.' },
          { id: 'b', title: 'Compatibility', description: 'Preserve types.' },
        ],
        citations: [],
        out_of_scope: ['Performance tuning'],
      },
    });
    expect(html).toContain('Migrate&lt;U+200B&gt; queries.');
    expect(html).toContain('Accuracy, Compatibility');
    expect(html).toContain('Performance tuning');
    expect(html).not.toContain('Review this draft before you choose Save');
    expect(html).not.toMatch(/<button|<pre|<code|purpose_brief|out_of_scope|\u200b/);
  });

  it('shows baseline scope, pass and failure conditions, the check and the full caveat on demand', () => {
    const caveat = 'Only migrated queries are included. '.repeat(6) + 'No estimate of time\u202e saved.';
    const html = render({
      ...draft,
      step: 3,
      field: 'value_card',
      payload: { claims: [claim], non_productivity_caveat: caveat },
    });
    expect(html).toContain('current setup only');
    expect(html).toContain('accepted baseline unchanged');
    expect(html).toContain('These tasks only');
    expect(html).toMatch(/Pass.*All rows match.*Fail.*A row is missing or duplicated.*Check.*Compare sorted rows/);
    expect(html).toMatch(
      /<details[^>]*><summary[^>]*>.*Limits.*….*<\/summary>.*No estimate of time&lt;U\+202E&gt; saved\..*<\/details>/
    );
    expect(html).not.toContain('\u202e');
  });

  it('keeps each comparison with its own scope, margin and failure rule', () => {
    const html = render({
      ...draft,
      step: 3,
      field: 'value_card',
      payload: {
        claims: [
          { ...claim, pre_registered_claim: 'safe', margin: 0.035 },
          {
            ...claim,
            claim_id: 'C2',
            claim_text: 'More queries compile.',
            falsifier_rule: 'No gain in compile rate.',
            pre_registered_claim: 'better',
            margin: 0,
            estimand: 'population',
            sequence_order: 2,
          },
        ],
      },
    });
    expect(html).toMatch(/C1.*Allowed drop of 3.5 percentage points.*All rows match.*A row is missing/);
    expect(html).toMatch(/C2.*similar work.*Test for improvement.*Margin of 0.*More queries compile.*No gain/);
    expect(html).not.toContain('current setup only');
  });

  it('distinguishes required tests and cutoffs from both kinds of descriptive metric', () => {
    const metric: StudyMetricTemplateSpec = {
      schema_version: 1,
      template_id: 'rows',
      name: 'rows',
      description: 'Matches expected rows.',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      source: 'tests',
      unit: null,
    };
    const html = render({
      ...draft,
      step: 4,
      field: 'metrics',
      payload: [
        { ...metric, template_id: 'time', name: 'time', kind: 'continuous', description: 'Elapsed time.' },
        metric,
        {
          ...metric,
          template_id: 'coverage',
          name: 'coverage',
          source: 'collector',
          gating_threshold: 0.95,
          description: 'Fraction checked.',
        },
        {
          ...metric,
          template_id: 'errors',
          name: 'errors',
          source: 'collector',
          direction: 'lower_is_better',
          gating_threshold: 0,
          unit: 'errors',
          description: 'Counts errors.',
        },
        { ...metric, template_id: 'calls', name: 'calls', kind: 'side', description: 'Tool calls.' },
      ],
    });
    const [required, descriptive] = html.split('Descriptive only');
    expect(required).toMatch(/Required to pass.*rows.*Matches expected rows/);
    expect(required).toMatch(/coverage.*at least 0\.95.*Fraction checked/);
    expect(required).toMatch(/errors.*at most 0 errors.*Counts errors/);
    expect(descriptive).toMatch(/time.*Elapsed time.*calls.*Tool calls/);
    expect(descriptive).not.toMatch(/at least|at most/);
  });

  it('counts distinct covered claims and counts a task just once per claim', () => {
    const row: StudyClaimsMatrixRow = {
      claim_id: 'C1',
      task_slug: 'join',
      work_type: 'migration',
      origin: 'uploaded',
      claims_covered: ['C1', 'C2', 'C2'],
      prompt_goal: 'Migrate the join',
      gating_reward_rule: 'Rows match',
      report_only_metrics: [],
    };
    const html = render({
      ...draft,
      step: 5,
      field: 'claims_matrix',
      payload: { rows: [row, { ...row, task_slug: 'sort', claims_covered: ['C1'] }] },
    });
    expect(html).toContain('2 tasks cover 2 claims across 1 type of work.');
    expect(html).toContain('C1 (2), C2 (1)');
    expect(html).not.toContain(row.prompt_goal);
  });

  it('names the environment and proposed setups without a workflow number or runner ID', () => {
    const environment = render({
      ...draft,
      step: 6,
      field: 'environment',
      payload: { mode: 'default_ubuntu' },
    });
    const setup = render({
      ...draft,
      step: 7,
      field: 'arms_plan',
      payload: {
        job_key: 'cap_harbor_codex',
        reasoning_effort: 'high',
        attempts: 1,
        arms: [{ name: 'alternative' }],
      },
    });
    expect(environment).toContain('Default Ubuntu');
    expect(setup).toMatch(/Codex.*Compare with.*alternative.*1 attempt per task/);
    expect(setup).toMatch(/Codex reasoning effort.*high/);
    expect(environment + setup).not.toMatch(/step\s*\d+|cap_harbor|arms_plan/i);
  });

  it('explains the proposed comparison and exclusions without implying an estimate', () => {
    const html = render({
      ...draft,
      step: 7,
      field: 'arms_plan',
      payload: {
        job_key: 'cap_harbor_regression',
        current_model: 'model-a',
        attempts: 3,
        arms: [{ name: 'first' }, { name: 'second' }],
        report_pair: { reference: 'first', candidate: 'second' },
        shipped_components: 'none',
      },
    });
    expect(html).toContain('Claude Code · model-a');
    expect(html).toContain('first vs second');
    expect(html).toContain('without published skills or tools');
    expect(html).toContain('Evaluation cost is unknown');
    expect(html).not.toMatch(/\$0|cap_harbor|report_pair|shipped_components/);
  });
});
