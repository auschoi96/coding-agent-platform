import { useState } from 'react';
import { escapeInvisibleChars as safe } from '@/lib/format';
import type { StudyClaimsMatrixRow, StudyMetricTemplateSpec, StudySpecRevision } from '../../../../shared/study-types';
import { LookupCounts, LookupGuidance, LookupReference } from './LookupReview';
import { BusinessOutcome } from './BusinessOutcome';

function applies(metric: StudyMetricTemplateSpec, task: StudyClaimsMatrixRow) {
  return metric.kind === 'gating'
    ? (task.required_metrics?.includes(metric.name) ?? true)
    : task.report_only_metrics.includes(metric.name);
}

export function MetricRule({ metric }: { metric: StudyMetricTemplateSpec }) {
  const higher = metric.direction === 'higher_is_better';
  const required = metric.kind === 'gating';
  const threshold = required ? metric.gating_threshold : null;
  const unit = metric.unit ? safe(metric.unit) : '';
  return (
    <span className="block text-xs font-normal text-muted-foreground">
      {required ? 'Required' : 'Report only'} · {higher ? 'Higher is better' : 'Lower is better'}
      {threshold != null
        ? ' · ' + (higher ? 'At least ' : 'At most ') + threshold + (unit ? ' ' + unit : '') + ' per attempt'
        : unit && ' · ' + unit}
    </span>
  );
}

export function BusinessBenchmark({
  study,
  compact,
}: {
  study: Pick<StudySpecRevision, 'value_card' | 'metrics' | 'claims_matrix'>;
  compact: boolean;
}) {
  const [selected, setSelected] = useState('');
  const metrics = study.metrics ?? [];
  const required = metrics.filter((m) => m.kind === 'gating');
  const allCases = study.claims_matrix?.rows ?? [];
  const active = metrics.find((m) => m.name === selected);
  const cases = active ? allCases.filter((task) => applies(active, task)) : allCases;
  const claims = study.value_card?.claims ?? [];
  const count = new Set(allCases.map((t) => t.task_slug)).size;
  const lookupCount = new Set(allCases.filter((task) => task.lookup).map((task) => task.task_slug)).size;
  const mappedCount = new Set(cases.map((t) => t.task_slug)).size;
  return (
    <details
      className="rounded-xl border bg-card text-sm [overflow-wrap:anywhere]"
      open={!compact}
      data-testid="business-benchmark"
    >
      <summary className="cursor-pointer rounded-xl p-4 hover:bg-muted/30">
        <span className="font-semibold">Benchmark and scoring rules</span>
        <span className="ml-2 text-muted-foreground">
          {count} {count === 1 ? 'case' : 'cases'} · {required.length} required · {metrics.length - required.length}{' '}
          report only
          {lookupCount > 0 && (
            <>
              {' · '}
              <LookupCounts lookups={lookupCount} total={count} />
            </>
          )}
        </span>
      </summary>
      <div className="space-y-5 border-t p-4">
        <BusinessOutcome outcome={study.value_card?.business_outcome} />
        {study.claims_matrix?.suite_name && (
          <p className="text-xs text-muted-foreground">Suite · {safe(study.claims_matrix.suite_name)}</p>
        )}
        {lookupCount > 0 && <LookupGuidance />}
        <section>
          <h2 className="font-medium">Business metrics</h2>
          {metrics.length ? (
            <>
              <p className="mt-1 text-xs text-muted-foreground">
                Select a metric to see the cases that use it. Only required checks affect whether a case passes.
              </p>
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                {[...required, ...metrics.filter((m) => m.kind !== 'gating')].map((metric) => (
                  <button
                    type="button"
                    key={metric.name}
                    aria-pressed={active === metric}
                    className="space-y-1 rounded-lg border p-3 text-left hover:bg-muted/30 aria-pressed:border-link aria-pressed:bg-info-subtle"
                    onClick={() => setSelected(active === metric ? '' : metric.name)}
                  >
                    <span className="block font-medium text-link">{safe(metric.name.replaceAll('_', ' '))}</span>
                    <MetricRule metric={metric} />
                    <span className="block">{safe(metric.description)}</span>
                  </button>
                ))}
              </div>
            </>
          ) : (
            <p className="text-muted-foreground">No metrics defined for this revision.</p>
          )}
        </section>
        <section>
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <h2 className="font-medium" aria-live="polite">
              {active ? mappedCount + ' of ' + count + ' cases for ' + safe(active.name) : 'Planned cases'}
            </h2>
            {active && (
              <button type="button" className="text-xs text-link hover:underline" onClick={() => setSelected('')}>
                Show all cases
              </button>
            )}
          </div>
          {cases.length ? (
            cases.map((task, i) => {
              const checks = task.required_metrics ?? required.map((m) => m.name);
              const criteria = claims.filter((c) => task.claims_covered.includes(c.claim_id));
              return (
                <details key={JSON.stringify([task.task_slug, task.claim_id, i])} className="border-t py-2.5">
                  <summary className="cursor-pointer">
                    <span className="font-medium">{safe(task.task_slug)}</span>
                    <span className="ml-2 text-xs text-muted-foreground">
                      {lookupCount > 0 && (task.lookup ? 'Lookup case · ' : 'Control case · ')}
                      {safe(task.work_type)} · {checks.length} required · {task.report_only_metrics.length} report only
                    </span>
                  </summary>
                  <div className="ml-4 mt-2 space-y-2">
                    <p>{safe(task.prompt_goal)}</p>
                    {task.lookup && <LookupReference lookup={task.lookup} />}
                    <p>
                      <strong className="font-medium">Pass rule</strong> · {safe(task.gating_reward_rule)}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      Required · {checks.map(safe).join(', ') || 'None specified'}
                    </p>
                    {task.report_only_metrics.length > 0 && (
                      <p className="text-xs text-muted-foreground">
                        Report only · {task.report_only_metrics.map(safe).join(', ')}
                      </p>
                    )}
                    {criteria.map((c) => (
                      <div key={c.claim_id} className="space-y-1 border-l-2 pl-3">
                        <p className="font-medium">{safe(c.claim_text)}</p>
                        <p>Independent check · {safe(c.ground_truth_ref)}</p>
                        <p>Failure condition · {safe(c.falsifier_rule)}</p>
                      </div>
                    ))}
                  </div>
                </details>
              );
            })
          ) : (
            <p className="text-muted-foreground">
              {active ? 'No planned cases include this metric.' : 'No cases defined yet.'}
            </p>
          )}
        </section>
        {claims.some((c) => !allCases.some((task) => task.claims_covered.includes(c.claim_id))) && (
          <section className="space-y-1">
            <h2 className="font-medium">Criteria without a planned case</h2>
            {claims
              .filter((c) => !allCases.some((task) => task.claims_covered.includes(c.claim_id)))
              .map((c) => (
                <p key={c.claim_id}>
                  {safe(c.claim_text)} · {safe(c.falsifier_rule)}
                </p>
              ))}
          </section>
        )}
      </div>
    </details>
  );
}
