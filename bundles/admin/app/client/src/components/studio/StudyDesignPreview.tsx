import { escapeInvisibleChars } from '@/lib/assistant';
import {
  metastoreBlocked,
  readerHoldMessage,
  type StudioReadiness,
  type StudyScope,
} from '../../../../shared/studio-readiness';
import { isBaselineCard, protectedQuestions } from '../../../../shared/study-types';
import { setupDescription } from '../../../../shared/studio-provision';
import { reviewStudyQuality } from '../../../../shared/study-quality';
import type { StudyClaimSpec, StudyDesign, StudyMetricTemplateSpec } from '../../../../shared/study-types';
import { LookupCounts, LookupGuidance, LookupReference } from './LookupReview';
import { BusinessOutcome } from './BusinessOutcome';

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

export function StudyDesignPreview({ design, readiness }: { design: StudyDesign; readiness?: StudioReadiness }) {
  const { purpose_brief: brief, value_card: card, claims_matrix: matrix, metrics, arms_plan: plan } = design;
  const goal = escapeInvisibleChars(brief.summary);
  const quality = reviewStudyQuality(design);
  const tasks = matrix.rows;
  const lookups = tasks.flatMap(({ task_slug, lookup }) => (lookup ? [{ task_slug, lookup }] : []));
  const required = metrics.filter((metric) => metric.kind === 'gating');
  const workTypes = new Set(tasks.map((task) => label(task.work_type)));
  const scopes = new Set(card.claims.map(scope));
  const mode = readiness?.suggestedPlan
    ? 'Comparison · Setup proposed'
    : !plan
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
      <BusinessOutcome outcome={card.business_outcome} />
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
      {quality.notes.length > 0 && (
        <aside
          className="space-y-1 rounded-lg border border-warning-line bg-warning-subtle p-3"
          aria-label="Design review"
        >
          <h4 className="font-medium">Before you decide</h4>
          <ul className="ml-4 list-disc space-y-1">
            {quality.notes.map((note) => (
              <li key={note}>{escapeInvisibleChars(note)}</li>
            ))}
          </ul>
        </aside>
      )}
      {lookups.length > 0 && (
        <section className="space-y-2 rounded-lg border border-border bg-card px-3 py-2">
          <h4 className="font-semibold">
            <LookupCounts lookups={lookups.length} total={tasks.length} />
          </h4>
          <LookupGuidance />
          {lookups.slice(0, 1).map(({ task_slug, lookup }) => (
            <div key={task_slug} className="space-y-1 border-t border-border pt-2">
              <p className="font-medium">{label(task_slug)}</p>
              <LookupReference lookup={lookup} />
            </div>
          ))}
          {lookups.length > 1 && (
            <details className="border-t border-border pt-2">
              <summary className="cursor-pointer font-medium text-link">
                Review {lookups.length - 1} more {lookups.length === 2 ? 'rule' : 'rules'}
              </summary>
              {lookups.slice(1).map(({ task_slug, lookup }) => (
                <div key={task_slug} className="space-y-1 border-t border-border py-2">
                  <p className="font-medium">{label(task_slug)}</p>
                  <LookupReference lookup={lookup} />
                </div>
              ))}
            </details>
          )}
        </section>
      )}
      {plan && (
        <p>
          {plan.job_key === 'cap_harbor_codex' ? 'Codex' : 'Claude Code'}
          {plan.current_model && ` · ${escapeInvisibleChars(plan.current_model)}`}
          {plan.reasoning_effort === 'high' && ' · High reasoning'}
          {plan.arms.length > 0 && ` compared with ${plan.arms.map((arm) => label(arm.name)).join(', ')}`}
          {' · '}
          {plan.attempts} {plan.attempts === 1 ? 'attempt' : 'attempts'} per task per setup
          {!readiness && ' · ' + tasks.length * (1 + plan.arms.length) * plan.attempts + ' planned evaluation attempts'}
        </p>
      )}
      {!plan && card.planned_attempts != null && <p>{card.planned_attempts} planned attempts per task per setup</p>}
      {readiness ? (
        <StudioReadinessPanel study={design} readiness={readiness} />
      ) : (
        <p className="text-muted-foreground">
          {plan?.estimated_cost_usd == null
            ? 'Evaluation cost is unknown.'
            : 'Estimated evaluation cost · $' + plan.estimated_cost_usd}
        </p>
      )}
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
                  {card.business_outcome && (
                    <p className="text-xs text-muted-foreground">
                      {card.business_outcome.primary_cases.includes(task.task_slug)
                        ? 'Primary case'
                        : 'Outside the measure'}{' '}
                      · {escapeInvisibleChars(task.task_slug)}
                    </p>
                  )}
                  {lookups.length > 0 && (
                    <p className="text-xs text-muted-foreground">
                      {task.lookup ? 'Lookup case' : 'Control case'} · {label(task.task_slug)}
                      {task.lookup && ` · Required metric · ${label(task.lookup.metric)}`}
                    </p>
                  )}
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

const verification = {
  offline: 'Offline tests',
  clean_install: 'Install in a clean environment',
  live_workspace: 'Check against a live workspace',
};
const agentName = (name: string) => (name === 'codex' ? 'Codex' : 'Claude Code');
const count = (n: number | null, name: string) =>
  n == null ? name + ' count unknown' : n + ' ' + name + (n === 1 ? '' : 's');

export function StudioReadinessPanel({ study, readiness }: { study: StudyScope; readiness: StudioReadiness }) {
  const { execution, inventory, coverage, blockers, nextAction, canPrepare, taskCount, setups, attempts, trials } =
    readiness;
  const { suites, published, runtime } = inventory;
  const plan = study.arms_plan ?? readiness.suggestedPlan;
  if ((execution.kind === 'data' || plan?.arms.some((arm) => arm.reader_pair)) && metastoreBlocked(inventory.readers))
    return (
      <section
        role="alert"
        data-testid="studio-readiness"
        className="space-y-1 rounded-lg border border-border p-3 text-sm"
      >
        <p className="font-semibold">Reader isolation is blocked</p>
        <p>{readerHoldMessage(inventory.readers, protectedQuestions(study.claims_matrix))}</p>
      </section>
    );
  const description = setupDescription(plan);
  const model = published.models?.find((m) => 'openai/' + m.service === plan?.current_model);
  const heading = canPrepare
    ? 'status' in study && study.status === 'card_locked'
      ? 'Success criteria locked'
      : 'Eligible for test preparation'
    : blockers[0] || 'Preparation is blocked.';
  const action =
    execution.kind === 'data' &&
    'status' in study &&
    !study.study_lock_digest &&
    !inventory.readers?.issue &&
    !inventory.readers?.controlledQuery &&
    !(inventory.readers?.protectedGrading && inventory.readers.broadMetastoreOwner)
      ? `Revision ${study.revision_num} is saved. Review the assigned readers and the benchmark before locking the comparison.`
      : heading === nextAction
        ? 'Ask the agent how to adapt these cases or edit the design.'
        : nextAction;
  return (
    <section
      className="space-y-1 rounded-lg border border-border p-3 text-sm [overflow-wrap:anywhere]"
      data-testid="studio-readiness"
    >
      <p className="font-semibold">{escapeInvisibleChars(heading)}</p>
      {description && <p>{escapeInvisibleChars(description)}</p>}
      {execution.kind === 'data' && (
        <p>
          Compare the same questions with the same tools on each version of the data. Enabling a tool on just one side
          would change the comparison.
        </p>
      )}
      {model && (
        <p>
          Codex · {escapeInvisibleChars(model.service)}
          {plan?.reasoning_effort === 'high' && ' · High reasoning'}
        </p>
      )}
      <p>{escapeInvisibleChars(action)}</p>
      {readiness.environmentChecks?.length ? (
        <details>
          <summary className="cursor-pointer text-link">What Harbor needs to run</summary>
          <ul className="mt-2 space-y-2">
            {readiness.environmentChecks.map((check) => (
              <li key={check.resource}>
                <strong>
                  {check.resource} · {check.status}
                </strong>
                <p>
                  {check.role} · {check.detail}
                </p>
              </li>
            ))}
          </ul>
          <p className="mt-2">Review the matching run and cleanup before launch. Settings alone cannot prove access.</p>
        </details>
      ) : null}
      <details>
        <summary className="cursor-pointer text-link">Review evidence and planned work</summary>
        <div className="mt-2 space-y-2">
          <p>
            <strong>Matching benchmarks · {suites.state}</strong>
            {suites.state === 'checked' && !suites.matches.length && ' · No matches found.'}
          </p>
          {published.models?.map((m) => (
            <p key={m.service}>
              {escapeInvisibleChars(m.service)} ·{' '}
              {m.destinations.map(escapeInvisibleChars).join(', ') || 'Model routing unverified'}
              {!!m.fallbacks.length && ' · Fallbacks · ' + m.fallbacks.map(escapeInvisibleChars).join(', ')}
            </p>
          ))}
          {suites.matches.map((suite) => (
            <p key={suite.name}>
              {escapeInvisibleChars(suite.name)} · {count(suite.taskCount, 'task')} ·{' '}
              {suite.proofCount == null ? 'Proof unavailable' : suite.proofCount + ' proven'}
              {suite.examples.length > 0 && ' · Examples · ' + suite.examples.map(escapeInvisibleChars).join(', ')}
            </p>
          ))}
          <p>Planned coverage · {escapeInvisibleChars(coverage)}</p>
          {execution.kind === 'sdk' && inventory.registry && (
            <div>
              <strong>Artifact Registry · {inventory.registry.state}</strong>
              {inventory.registry.state === 'checked' &&
                inventory.registry.matches.length === 0 &&
                ' · No matching images.'}
              {inventory.registry.matches.map((image) => (
                <p key={image.name + image.digest + image.tag}>
                  {escapeInvisibleChars(image.name + ':' + image.tag)} ·{' '}
                  {image.accelerated ? 'Image ready to start' : 'Awaiting image acceleration'} ·{' '}
                  {image.digest.slice(0, 19)}
                </p>
              ))}
              <p>Registry metadata alone cannot verify the installed package or customer installation.</p>
            </div>
          )}
          {inventory.ontology && (
            <p>
              Unity Ontology ·{' '}
              {inventory.ontology.state === 'checked'
                ? inventory.ontology.permitsReads
                  ? 'Service configuration includes all three read tools.'
                  : 'A required read tool is excluded.'
                : 'Service configuration unavailable.'}{' '}
              Trial access is checked separately.
            </p>
          )}
          {execution.kind === 'skill' && inventory.installedSkills && (
            <p>
              Installed skills · {inventory.installedSkills.state} ·{' '}
              {inventory.installedSkills.paths.map(escapeInvisibleChars).join(', ') || 'No verified match'}
            </p>
          )}
          <p>
            <strong>Verification planned</strong> · {verification[execution.verification]}
            {execution.target && ' · ' + escapeInvisibleChars(execution.target)}
          </p>
          <p>
            Runtime search · {runtime.state}
            {runtime.matches.length > 0 &&
              ' · Name matches only · ' +
                runtime.matches
                  .map((m) => escapeInvisibleChars(m.name) + ' (' + escapeInvisibleChars(m.kind) + ')')
                  .join(', ')}
          </p>
          <p>
            <strong>Planned agent</strong> · {agentName(execution.harness)}
            {plan?.current_model && ' · ' + escapeInvisibleChars(plan.current_model)}
            {!plan
              ? ' · Control setup pending'
              : plan.shipped_components === 'none'
                ? ' · Control excludes published skills and tools'
                : ' · Control inherits published skills and tools'}
            {plan &&
              plan.arms.length > 0 &&
              ' · Compare with ' + plan.arms.map((a) => escapeInvisibleChars(a.name)).join(', ')}
          </p>
          <p>
            Published configuration · {published.state}
            {published.agents.map(
              (a) => ' · ' + agentName(a.harness) + (a.model ? ' / ' + escapeInvisibleChars(a.model) : '')
            )}
            {published.skills.length > 0 && ' · Skills · ' + published.skills.map(escapeInvisibleChars).join(', ')}
            {published.tools.length > 0 && ' · Tools · ' + published.tools.map(escapeInvisibleChars).join(', ')}
          </p>
          <p>
            <strong>Planned</strong> · {count(taskCount, 'task')} × {count(setups, 'setup')} ×{' '}
            {count(attempts, 'attempt')} · {trials == null ? 'Total unknown' : count(trials, 'trial')}
            {' · '}
            {plan?.estimated_cost_usd == null
              ? 'Evaluation cost is unknown.'
              : 'Estimated evaluation cost · $' + plan.estimated_cost_usd}
          </p>
          {blockers
            .filter((gap) => gap !== heading && gap !== action)
            .map((gap) => (
              <p key={gap}>Gap · {escapeInvisibleChars(gap)}</p>
            ))}
        </div>
      </details>
    </section>
  );
}
