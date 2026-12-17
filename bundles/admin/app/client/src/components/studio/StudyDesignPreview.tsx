import { escapeInvisibleChars } from '@/lib/assistant';
import { isBaselineCard } from '../../../../shared/study-types';
import type { StudyClaimSpec, StudyDesign, StudyMetricTemplateSpec } from '../../../../shared/study-types';

function label(name: string) {
  return escapeInvisibleChars(name.replaceAll('_', ' '));
}

function CheckSummary({ title, checks }: { title: string; checks: StudyMetricTemplateSpec[] }) {
  return (
    <div className="min-w-0 rounded-lg border border-border bg-card px-3 py-2">
      <dt className="text-xs font-semibold">
        {title} <span className="text-muted-foreground">({checks.length})</span>
      </dt>
      <dd className="line-clamp-2 group-has-[details[open]]/design:line-clamp-none">
        {checks.map((check) => label(check.name)).join(', ') || 'None'}
      </dd>
    </div>
  );
}

function scope(claim: StudyClaimSpec) {
  return claim.estimand === 'fixed_suite' ? 'These tasks only' : 'Estimate for similar work';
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

function checkTitle(metric: StudyMetricTemplateSpec) {
  const name = label(metric.name);
  if (metric.kind !== 'gating') return `${name} · Report-only`;
  if (metric.gating_threshold == null) return `${name} · Required`;
  const limit = metric.direction === 'higher_is_better' ? 'at least' : 'at most';
  return `${name} · Required · ${limit} ${metric.gating_threshold} ${escapeInvisibleChars(metric.unit ?? '')}`.trim();
}

function Defaults({ design }: { design: StudyDesign }) {
  const { arms_plan: plan, environment, value_card: card, purpose_brief: brief } = design;
  const attempts = plan?.attempts ?? card.planned_attempts;
  return (
    <div className="space-y-1">
      <h4 className="font-semibold">Defaults and evidence</h4>
      <p>
        {plan && (plan.job_key === 'cap_harbor_codex' ? 'Codex · ' : 'Claude Code · ')}
        {environment.mode === 'default_ubuntu'
          ? 'Default Ubuntu'
          : `Custom image · ${label(environment.image_slug ?? '')}`}
        {attempts != null && ` · ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'} per task`}
        {plan?.n_concurrent != null && ` · Up to ${plan.n_concurrent} at once`}
      </p>
      {plan && plan.arms.length > 0 && <p>Compare with · {plan.arms.map((arm) => label(arm.name)).join(', ')}</p>}
      {plan && (
        <p>
          {plan.shipped_components === 'none'
            ? 'All setups start without published skills or tools. Workspace policies still apply.'
            : 'Each setup includes published skills and tools by default.'}
        </p>
      )}
      {plan?.arms.map((arm) =>
        arm.skills || arm.mcp_servers || arm.model ? (
          <p key={arm.name}>
            {escapeInvisibleChars(arm.name)}
            {arm.model && ` · Model · ${escapeInvisibleChars(arm.model)}`}
            {arm.skills && ` · Skills · ${escapeInvisibleChars(arm.skills)}`}
            {arm.mcp_servers && ` · Tools · ${escapeInvisibleChars(arm.mcp_servers)}`}
          </p>
        ) : null
      )}
      {brief.citations.map(({ source, ref, note }) => (
        <p key={source + ref}>
          {escapeInvisibleChars(source)} · {escapeInvisibleChars(ref)}
          {note && ` — ${escapeInvisibleChars(note)}`}
        </p>
      ))}
      {card.non_productivity_caveat && <p>{escapeInvisibleChars(card.non_productivity_caveat)}</p>}
      <p className="text-muted-foreground">Each task still needs verification before the evaluation can start.</p>
    </div>
  );
}

export function StudyDesignPreview({ design }: { design: StudyDesign }) {
  const { purpose_brief: brief, value_card: card, claims_matrix: matrix, metrics, arms_plan: plan } = design;
  const goal = escapeInvisibleChars(brief.summary);
  const tasks = matrix.rows;
  const required = metrics.filter((metric) => metric.kind === 'gating');
  const workTypes = new Set(tasks.map((task) => label(task.work_type)));
  const scopes = new Set(card.claims.map(scope));
  const mode = !plan
    ? isBaselineCard(card)
      ? 'Current setup only · Setup still needed'
      : 'Comparison · Setup still needed'
    : plan.baseline_only
      ? 'Current setup only'
      : 'Comparison';
  // Pair the intake compiler's matching criteria and metrics only while their definitions agree.
  const paired =
    card.claims.length === metrics.length &&
    card.claims.every((claim, i) => claim.claim_text.trim() === metrics[i].description.trim());
  const checks = card.claims.map((claim, i) => ({
    claim,
    name: paired ? label(metrics[i].name) : `Criterion ${i + 1}`,
    metric: paired ? metrics[i] : undefined,
  }));
  return (
    <div className="group/design space-y-2 text-sm [overflow-wrap:anywhere]" data-testid="study-design-preview">
      <div>
        <p className="text-xs font-medium text-muted-foreground">Draft · {mode}</p>
        <p className="line-clamp-2 font-semibold group-has-[details[open]]/design:line-clamp-none">{goal}</p>
      </div>
      <dl className="grid gap-2 sm:grid-cols-2">
        <CheckSummary title="Required checks" checks={required} />
        <CheckSummary title="Report-only" checks={metrics.filter((metric) => metric.kind !== 'gating')} />
      </dl>
      <p>
        <strong className="font-medium">
          {tasks.length} {tasks.length === 1 ? 'task' : 'tasks'}
        </strong>
        {' · '}
        {workTypes.size} {workTypes.size === 1 ? 'type' : 'types'} of work
        {' · '}
        {scopes.size === 1 ? scope(card.claims[0]) : 'Scope varies by check'}
      </p>
      {plan && (
        <p>
          {plan.job_key === 'cap_harbor_codex' ? 'Codex' : 'Claude Code'}
          {plan.current_model && ` · ${escapeInvisibleChars(plan.current_model)}`}
          {plan.arms.length > 0 && ` compared with ${plan.arms.map((arm) => label(arm.name)).join(', ')}`}
          {' · '}
          {plan.attempts} {plan.attempts === 1 ? 'attempt' : 'attempts'} per task per setup
          {' · '}
          {tasks.length * (1 + plan.arms.length) * plan.attempts} planned evaluation attempts
        </p>
      )}
      {!plan && card.planned_attempts != null && <p>{card.planned_attempts} planned attempts per task per setup</p>}
      <p className="text-muted-foreground">
        {plan?.estimated_cost_usd == null
          ? 'Evaluation cost is unknown.'
          : 'Estimated evaluation cost · $' + plan.estimated_cost_usd}
      </p>
      {brief.out_of_scope.length > 0 && <p>Out of scope · {brief.out_of_scope.map(escapeInvisibleChars).join(', ')}</p>}
      <details>
        <summary className="cursor-pointer font-medium text-link">Review criteria, tasks and setup</summary>
        <div className="mt-3 space-y-4 border-t border-border pt-3">
          <div className="space-y-2">
            <h4 className="font-semibold">Criteria and independent checks</h4>
            {!paired &&
              metrics.map((metric) => (
                <p key={metric.name}>
                  <strong className="font-medium">{checkTitle(metric)}</strong> ·{' '}
                  {escapeInvisibleChars(metric.description)}
                </p>
              ))}
            {checks.map(({ claim, metric, name }) => (
              <div className="border-l-2 border-border pl-3" key={claim.claim_id}>
                <p className="font-medium">
                  {metric ? checkTitle(metric) : name}
                  {scopes.size > 1 && ` · ${scope(claim)}`}
                  {comparisonGoal(claim)}
                </p>
                <p>Pass · {escapeInvisibleChars(claim.claim_text)}</p>
                <p>Fail · {escapeInvisibleChars(claim.falsifier_rule)}</p>
                <p>Proposed independent check · {escapeInvisibleChars(claim.ground_truth_ref)}</p>
              </div>
            ))}
          </div>
          <div className="space-y-2">
            <h4 className="font-semibold">Tasks</h4>
            {tasks.map((task) => {
              // Legacy tasks without an explicit list use every required
              // metric. Claim coverage alone never determines what must pass.
              const mustPass = task.required_metrics ?? (paired ? required.map((metric) => metric.name) : null);
              const covered = checks.filter(({ claim }) => task.claims_covered.includes(claim.claim_id));
              return (
                <div key={task.task_slug} className="border-l-2 border-border pl-3">
                  <p className="font-medium">
                    {label(task.work_type)} · {escapeInvisibleChars(task.prompt_goal)}
                  </p>
                  {!paired && <p>Covers · {covered.map(({ name }) => name).join(', ')}</p>}
                  {mustPass ? <p>Must pass · {mustPass.map(label).join(', ')}</p> : <p>All required checks apply.</p>}
                  {task.report_only_metrics.length > 0 && (
                    <p>Report-only · {task.report_only_metrics.map(label).join(', ')}</p>
                  )}
                </div>
              );
            })}
          </div>
          <Defaults design={design} />
        </div>
      </details>
    </div>
  );
}
