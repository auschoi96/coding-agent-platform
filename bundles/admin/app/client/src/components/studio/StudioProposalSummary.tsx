import { MAX_EVAL_ATTEMPTS } from '../../../../shared/action-types';
import { MAX_METRIC_DESCRIPTION_CHARS } from '../../../../shared/metric-spec-contract';
import { codexDefaults } from '../../../../shared/studio-provision';
import { escapeInvisibleChars } from '@/lib/assistant';
import { BusinessOutcome, BusinessOutcomeEditor } from './BusinessOutcome';

import {
  isBaselineCard,
  type StudyArmsPlan,
  type StudyClaimSpec,
  type StudyClaimsMatrix,
  type StudyIntakeProposal,
  type StudyMetricTemplateSpec,
  type StudyStepProposal,
  type StudyValueCard,
} from '../../../../shared/study-types';

function SummaryLine({ label, text }: { label: string; text: string }) {
  const value = escapeInvisibleChars(text);
  const heading = <strong className="font-medium">{escapeInvisibleChars(label)}</strong>;
  if (value.length <= 150) {
    return (
      <p>
        {heading} · {value}
      </p>
    );
  }
  const preview = Array.from(value).slice(0, 120).join('');
  return (
    <details className="group/line">
      <summary className="cursor-pointer">
        {heading}
        <span className="group-open/line:hidden"> · {preview.replace(/\s+\S*$/, '')}…</span>
        <span className="text-link group-open/line:hidden"> Read more</span>
      </summary>
      <p>{value}</p>
    </details>
  );
}

function comparisonGoal({ pre_registered_claim, margin }: StudyClaimSpec) {
  if (pre_registered_claim === 'baseline') return '';
  if (pre_registered_claim === 'better') {
    return margin == null ? ' · Test for improvement' : ` · Test for improvement · Margin of ${margin}`;
  }
  if (margin == null) return ' · Check for a drop';
  const points = Number((margin * 100).toPrecision(15));
  return ` · Allowed drop of ${points} percentage ${points === 1 ? 'point' : 'points'}`;
}

function MetricGroup({ title, metrics }: { title: string; metrics: StudyMetricTemplateSpec[] }) {
  if (!metrics.length) return null;
  return (
    <div className="space-y-1">
      <p className="font-semibold">{title}</p>
      {metrics.map((metric) => {
        const { name, kind, direction, gating_threshold, unit } = metric;
        const limit = direction === 'higher_is_better' ? 'at least' : 'at most';
        const rule =
          kind === 'gating' && gating_threshold != null
            ? ` · ${limit} ${gating_threshold}${unit ? ' ' + unit : ''}`
            : '';
        return <SummaryLine key={name} label={name.replaceAll('_', ' ') + rule} text={metric.description} />;
      })}
    </div>
  );
}

export function CriteriaSummary({ card }: { card: StudyValueCard }) {
  return (
    <>
      <BusinessOutcome outcome={card.business_outcome} />
      {isBaselineCard(card) && (
        <p>This measures the current setup only. It cannot show a gain and leaves the accepted baseline unchanged.</p>
      )}
      {card.claims.map((claim) => (
        <div key={claim.claim_id}>
          <p className="font-medium">
            {escapeInvisibleChars(claim.claim_id)} ·{' '}
            {claim.estimand === 'fixed_suite' ? 'These tasks only' : 'Estimate for similar work'}
            {comparisonGoal(claim)}
          </p>
          <SummaryLine label="Pass" text={claim.claim_text} />
          <SummaryLine label="Fail" text={claim.falsifier_rule} />
          <SummaryLine label="Check" text={claim.ground_truth_ref} />
        </div>
      ))}
      {card.planned_attempts != null && (
        <p>
          {card.planned_attempts} {card.planned_attempts === 1 ? 'attempt' : 'attempts'} per task
        </p>
      )}
      {card.non_productivity_caveat && <SummaryLine label="Limits" text={card.non_productivity_caveat} />}
    </>
  );
}

export function StudioProposalSummary({ proposal }: { proposal: StudyStepProposal }) {
  let summary;
  switch (proposal.step) {
    case 2: {
      const { summary: goal, pillars, out_of_scope } = proposal.payload;
      summary = (
        <>
          <SummaryLine label="Goal" text={goal} />
          {pillars.length > 0 && <SummaryLine label="Focus areas" text={pillars.map((p) => p.title).join(', ')} />}
          {out_of_scope.length > 0 && <SummaryLine label="Out of scope" text={out_of_scope.join(', ')} />}
        </>
      );
      break;
    }
    case 3: {
      summary = <CriteriaSummary card={proposal.payload} />;
      break;
    }
    case 4: {
      const metrics = proposal.payload;
      summary = (
        <>
          {!metrics.length && <p>No metrics proposed.</p>}
          <MetricGroup title="Required to pass" metrics={metrics.filter((m) => m.kind === 'gating')} />
          <MetricGroup title="Descriptive only" metrics={metrics.filter((m) => m.kind !== 'gating')} />
        </>
      );
      break;
    }
    case 5: {
      const { rows } = proposal.payload;
      const coverage = new Map<string, number>();
      for (const row of rows) {
        for (const id of new Set(row.claims_covered)) coverage.set(id, (coverage.get(id) ?? 0) + 1);
      }
      const workTypes = new Set(rows.map((row) => row.work_type));
      summary = (
        <>
          <p>
            {rows.length} {rows.length === 1 ? 'task covers' : 'tasks cover'} {coverage.size}{' '}
            {coverage.size === 1 ? 'claim' : 'claims'} across {workTypes.size} {workTypes.size === 1 ? 'type' : 'types'}{' '}
            of work.
          </p>
          <SummaryLine
            label="Tasks per claim"
            text={Array.from(coverage, ([id, count]) => `${id} (${count})`).join(', ')}
          />
        </>
      );
      break;
    }
    case 6:
      summary = (
        <SummaryLine
          label="Environment"
          text={
            proposal.payload.mode === 'default_ubuntu'
              ? 'Default Ubuntu'
              : (proposal.payload.image_slug ?? 'Custom image')
          }
        />
      );
      break;
    case 7: {
      const plan = proposal.payload;
      summary = (
        <>
          <SummaryLine
            label="Current setup"
            text={[plan.job_key === 'cap_harbor_codex' ? 'Codex' : 'Claude Code', plan.current_model]
              .filter(Boolean)
              .join(' · ')}
          />
          {plan.reasoning_effort && <SummaryLine label="Codex reasoning effort" text={plan.reasoning_effort} />}
          {plan.arms.length > 0 && (
            <SummaryLine label="Compare with" text={plan.arms.map((arm) => arm.name).join(', ')} />
          )}
          {plan.report_pair && (
            <SummaryLine
              label="Direct comparison"
              text={plan.report_pair.reference + ' vs ' + plan.report_pair.candidate}
            />
          )}
          {plan.shipped_components === 'none' && <p>All setups start without published skills or tools.</p>}
          <p>
            {plan.attempts} {plan.attempts === 1 ? 'attempt' : 'attempts'} per task
          </p>
          <p>
            {plan.estimated_cost_usd == null
              ? 'Evaluation cost is unknown.'
              : 'Estimated evaluation cost · $' + plan.estimated_cost_usd}
          </p>
        </>
      );
      break;
    }
  }

  return (
    <div className="space-y-2 text-sm [overflow-wrap:anywhere]" data-testid="studio-proposal-summary">
      {summary}
    </div>
  );
}

function field(label: string, value: string, change: (value: string) => void) {
  return (
    <label className="block space-y-1">
      <span className="font-medium">{label}</span>
      <textarea
        className="block w-full resize-y rounded-md border border-border bg-background px-3 py-2"
        rows={2}
        value={value}
        onChange={(e) => change(e.currentTarget.value)}
      />
    </label>
  );
}

function criteria(
  claims: StudyClaimSpec[],
  change: (claims: StudyClaimSpec[]) => void,
  editPass = true,
  linked = false
) {
  return claims.map((claim, i) => {
    const size = Array.from(claim.claim_text.trim()).length;
    const update = (patch: Partial<StudyClaimSpec>) =>
      change(claims.map((item, index) => (index === i ? { ...item, ...patch } : item)));
    return (
      <fieldset key={claim.claim_id} className="space-y-2 border-l-2 border-border pl-3">
        <legend className="text-muted-foreground">Criterion {i + 1}</legend>
        {editPass ? (
          field('Pass condition', claim.claim_text, (claim_text) => update({ claim_text }))
        ) : (
          <SummaryLine label="Pass condition" text={claim.claim_text} />
        )}
        {editPass && linked && (
          <p className={size > MAX_METRIC_DESCRIPTION_CHARS ? 'text-destructive' : 'text-xs text-muted-foreground'}>
            {size} / {MAX_METRIC_DESCRIPTION_CHARS} characters for the linked check
          </p>
        )}
        {field('Failure case', claim.falsifier_rule, (falsifier_rule) => update({ falsifier_rule }))}
        {field('Independent check', claim.ground_truth_ref, (ground_truth_ref) => update({ ground_truth_ref }))}
      </fieldset>
    );
  });
}

function cases(matrix: StudyClaimsMatrix, change: (matrix: StudyClaimsMatrix) => void) {
  return matrix.rows.map((row, i) => (
    <div key={row.task_slug}>
      {row.protected_answer ? (
        <p>
          Original question {i + 1} · {row.prompt_goal}
        </p>
      ) : (
        field(`Task ${i + 1} · ${row.work_type.replaceAll('_', ' ')}`, row.prompt_goal, (prompt_goal) =>
          change({
            ...matrix,
            rows: matrix.rows.map((scenario, index) => (index === i ? { ...scenario, prompt_goal } : scenario)),
          })
        )
      )}
    </div>
  ));
}

function attemptSelector(attempts: number | null | undefined, change: (value: number) => void) {
  return (
    <label className="flex flex-wrap items-center gap-2">
      Attempts per task
      <select
        className="rounded-md border border-border bg-background px-2 py-1"
        value={attempts ?? ''}
        onChange={(e) => change(Number(e.currentTarget.value))}
      >
        {attempts == null && (
          <option value="" disabled>
            Choose attempts
          </option>
        )}
        {Array.from({ length: MAX_EVAL_ATTEMPTS }, (_, i) => (
          <option value={i + 1} key={i}>
            {i + 1}
          </option>
        ))}
      </select>
    </label>
  );
}

function setup(
  plan: StudyArmsPlan,
  change: (plan: StudyArmsPlan) => void,
  defaults?: ReturnType<typeof codexDefaults>
) {
  // Permit switching back from the proposed default without dropping a custom model or effort.
  const defaultCodex =
    defaults &&
    plan.job_key === 'cap_harbor_codex' &&
    plan.current_model === defaults.current_model &&
    plan.reasoning_effort === defaults.reasoning_effort;
  const chooseAgent =
    plan.baseline_only && !plan.arms.length && (defaultCodex || (!plan.current_model && !plan.reasoning_effort));
  function update(patch: Partial<StudyArmsPlan>) {
    const next = { ...plan, ...patch };
    if (patch.job_key === 'cap_harbor_codex') Object.assign(next, defaults);
    if (patch.job_key === 'cap_harbor_regression') {
      delete next.current_model;
      delete next.reasoning_effort;
    }
    delete next.estimated_cost_usd;
    change(next);
  }
  return (
    <>
      {chooseAgent && (
        <label className="flex flex-wrap items-center gap-2">
          Current agent
          <select
            className="rounded-md border border-border bg-background px-2 py-1"
            value={plan.job_key === 'cap_harbor_codex' ? 'codex' : 'claude-code'}
            onChange={(e) =>
              update({ job_key: e.currentTarget.value === 'codex' ? 'cap_harbor_codex' : 'cap_harbor_regression' })
            }
          >
            <option value="claude-code">Claude Code</option>
            <option value="codex">Codex</option>
          </select>
        </label>
      )}
      {attemptSelector(plan.attempts, (attempts) => update({ attempts }))}
    </>
  );
}

// Edit a copy of the proposed content only. Keep identifiers, check roles,
// executable definitions, and authorization metadata out of the editor.
export function ProposalEditor({
  proposal,
  onChange,
  linkedCriteria = false,
}: {
  proposal: StudyIntakeProposal | StudyStepProposal;
  onChange: (proposal: StudyIntakeProposal | StudyStepProposal) => void;
  linkedCriteria?: boolean;
}) {
  if (!('step' in proposal)) {
    const { design, subject } = proposal;
    const goal = field('Goal', design?.purpose_brief.summary ?? subject.subject_ref ?? '', (summary) =>
      onChange({
        ...proposal,
        subject: { ...subject, subject_ref: summary },
        ...(design && { design: { ...design, purpose_brief: { ...design.purpose_brief, summary } } }),
      })
    );
    if (!design) return goal;
    const { value_card, purpose_brief, metrics, arms_plan } = design;
    // An intake pass condition is shared by the claim, named test and focus area.
    const linked =
      metrics.length === value_card.claims.length &&
      metrics.length === purpose_brief.pillars.length &&
      metrics.every(
        (metric, i) =>
          metric.source === 'tests' &&
          metric.description === value_card.claims[i].claim_text &&
          metric.name === purpose_brief.pillars[i].title &&
          metric.description === purpose_brief.pillars[i].description
      );
    return (
      <>
        {goal}
        {value_card.business_outcome && (
          <BusinessOutcomeEditor
            outcome={value_card.business_outcome}
            onChange={(business_outcome) =>
              onChange({ ...proposal, design: { ...design, value_card: { ...value_card, business_outcome } } })
            }
          />
        )}
        {purpose_brief.citations.map((citation, i) =>
          citation.source === 'Study intake' ? (
            <div key={citation.source}>
              {field('Evidence and assumptions', citation.ref, (ref) =>
                onChange({
                  ...proposal,
                  design: {
                    ...design,
                    purpose_brief: {
                      ...purpose_brief,
                      citations: purpose_brief.citations.map((c, n) => (i === n ? { ...c, ref } : c)),
                    },
                  },
                })
              )}
            </div>
          ) : null
        )}
        {!linked && (
          <p role="status">
            These checks don’t match the pass conditions one to one. Ask for a revised draft to change them together.
          </p>
        )}
        {criteria(
          value_card.claims,
          (claims) =>
            onChange({
              ...proposal,
              design: {
                ...design,
                value_card: { ...value_card, claims },
                ...(linked && {
                  metrics: metrics.map((metric, i) => ({ ...metric, description: claims[i].claim_text })),
                  purpose_brief: {
                    ...purpose_brief,
                    pillars: purpose_brief.pillars.map((pillar, i) => ({
                      ...pillar,
                      description: claims[i].claim_text,
                    })),
                  },
                }),
              },
            }),
          linked,
          linked
        )}
        {cases(design.claims_matrix, (claims_matrix) =>
          onChange({ ...proposal, design: { ...design, claims_matrix } })
        )}
        {arms_plan
          ? setup(
              arms_plan,
              (updated) =>
                onChange({
                  ...proposal,
                  design: {
                    ...design,
                    arms_plan: updated,
                    ...(purpose_brief.execution && {
                      purpose_brief: {
                        ...purpose_brief,
                        execution: {
                          ...purpose_brief.execution,
                          harness: updated.job_key === 'cap_harbor_codex' ? 'codex' : 'claude-code',
                        },
                      },
                    }),
                    value_card: { ...value_card, planned_attempts: updated.attempts },
                  },
                }),
              codexDefaults(proposal.readiness?.inventory.published)
            )
          : attemptSelector(value_card.planned_attempts, (planned_attempts) =>
              onChange({
                ...proposal,
                design: { ...design, value_card: { ...value_card, planned_attempts } },
              })
            )}
      </>
    );
  }
  switch (proposal.step) {
    case 2:
      return field('Goal', proposal.payload.summary, (summary) =>
        onChange({ ...proposal, payload: { ...proposal.payload, summary } })
      );
    case 3:
      return (
        <>
          {proposal.payload.business_outcome && (
            <BusinessOutcomeEditor
              outcome={proposal.payload.business_outcome}
              onChange={(business_outcome) =>
                onChange({ ...proposal, payload: { ...proposal.payload, business_outcome } })
              }
            />
          )}
          {criteria(
            proposal.payload.claims,
            (claims) => onChange({ ...proposal, payload: { ...proposal.payload, claims } }),
            true,
            linkedCriteria
          )}
          {linkedCriteria &&
            field('Limits', proposal.payload.non_productivity_caveat ?? '', (non_productivity_caveat) =>
              onChange({ ...proposal, payload: { ...proposal.payload, non_productivity_caveat } })
            )}
        </>
      );
    case 4:
      return (
        <>
          {proposal.payload.map((metric, i) => (
            <div key={metric.name}>
              {field(metric.name.replaceAll('_', ' '), metric.description, (description) =>
                onChange({
                  ...proposal,
                  payload: proposal.payload.map((item, index) => (index === i ? { ...item, description } : item)),
                })
              )}
            </div>
          ))}
          {proposal.proposedTasks &&
            cases(proposal.proposedTasks, (proposedTasks) => onChange({ ...proposal, proposedTasks }))}
        </>
      );
    case 5:
      return cases(proposal.payload, (payload) => onChange({ ...proposal, payload }));
    case 6:
      return <p>Describe what the environment needs in the conversation.</p>;
    case 7:
      return setup(proposal.payload, (payload) => onChange({ ...proposal, payload }));
  }
}
