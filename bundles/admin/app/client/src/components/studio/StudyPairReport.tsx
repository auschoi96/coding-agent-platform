import { escapeInvisibleChars } from '@/lib/format';
import type { StudyArmsPlan, StudyReadoutRun } from '../../../../shared/study-types';

const points = (v: number) => (v > 0 ? '+' : '') + (100 * v).toFixed(1);
const score = (v: number | null) => (v === null ? '—' : v.toLocaleString('en-US', { maximumFractionDigits: 3 }));
const verdicts = {
  safe: 'Safe',
  better: 'Better',
  worse: 'Worse',
  no_breakage: 'No breakage',
  inconclusive: 'Inconclusive',
};

export function StudyPairReport({
  plan,
  runs,
}: {
  plan: NonNullable<StudyArmsPlan['report_pair']>;
  runs: StudyReadoutRun[];
}) {
  const comparisons = [...new Set(runs.map((r) => r.comparison))];
  return (
    <section className="space-y-3 rounded-lg border border-border p-4 text-sm" data-testid="study-pair-report">
      <h3 className="font-medium">
        Locked comparison · {escapeInvisibleChars(plan.reference)} → {escapeInvisibleChars(plan.candidate)}
      </h3>
      {comparisons.map((id) => {
        const group = runs.filter((r) => r.comparison === id);
        const p = group.find((r) => r.pair)?.pair;
        if (
          !p ||
          p.reference !== plan.reference ||
          p.candidate !== plan.candidate ||
          !group.some((r) => r.runId === p.referenceRun) ||
          !group.some((r) => r.runId === p.candidateRun)
        ) {
          return (
            <p key={id} className="text-muted-foreground">
              {escapeInvisibleChars(id)} · Direct result unavailable. Check both runs, their artifact records and
              integrity findings. Verdicts against current cannot establish this comparison.
            </p>
          );
        }
        const sameLock = p.left.requirements && p.left.requirements === p.right.requirements;
        return (
          <article key={id} className="space-y-2 border-t border-border pt-3">
            <div className="text-xs text-muted-foreground">Measurement · {escapeInvisibleChars(id)}</div>
            <p className="font-medium">
              {verdicts[p.verdict]} · {points(p.delta)} percentage points in mean task pass rate across {p.tasks}{' '}
              matched tasks
            </p>
            <p>
              {p.low !== null && p.high !== null && p.low !== p.high
                ? `95% interval ${points(p.low)} to ${points(p.high)} points`
                : '95% interval unavailable or too narrow to interpret'}
              {' · '}
              {p.margin === null ? 'No margin set' : `Allowed drop ${(100 * p.margin).toFixed(1)} points`}
            </p>
            {sameLock && (
              <p className="text-warning-foreground">
                Both requirements files match. Check which SDK was installed before attributing this result to a
                release.
              </p>
            )}
            <details>
              <summary className="cursor-pointer">Compare runtime and package identities</summary>
              {[p.left, p.right].map((artifact, i) => (
                <div key={artifact.runtime} className="mt-2 space-y-1 break-all text-xs">
                  <strong>{escapeInvisibleChars(i ? p.candidateRun : p.referenceRun)}</strong>
                  <p>Runtime · {artifact.runtime}</p>
                  <p>Requirements · {artifact.requirements || 'No lock recorded'}</p>
                  <p>Wheelhouse · {artifact.wheelhouse || 'None recorded'}</p>
                  <p>Configuration · {artifact.config || 'None recorded'}</p>
                </div>
              ))}
              <p className="mt-2 text-xs">
                These hashes describe the runtime inputs. A changed path or another dependency can also change the
                configuration.
              </p>
            </details>
            {p.metrics.length ? (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <caption className="mb-2 text-left">Customer metrics · equal weight per shared task</caption>
                  <thead>
                    <tr>
                      {[
                        'Metric',
                        'Reference · ' + p.reference,
                        'Candidate · ' + p.candidate,
                        'Change',
                        '95% interval',
                        'Tasks',
                        'Trials (left / right)',
                      ].map((title) => (
                        <th key={title} scope="col" className="p-1">
                          {escapeInvisibleChars(title)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {p.metrics.map((m) => {
                      const usable = m.n_tasks > 0 && m.delta !== null;
                      return (
                        <tr key={m.metric_name} className="border-t border-border">
                          <th scope="row" className="p-1 font-normal">
                            {escapeInvisibleChars(m.metric_name)}
                            {m.unit && ' · ' + escapeInvisibleChars(m.unit)}
                            {m.direction && (
                              <div>{m.direction === 'lower_is_better' ? 'Lower is better' : 'Higher is better'}</div>
                            )}
                          </th>
                          <td>{usable ? score(m.baseline_mean) : '—'}</td>
                          <td>{usable ? score(m.arm_mean) : '—'}</td>
                          <td>{usable ? score(m.delta) : 'Unavailable'}</td>
                          <td>
                            {m.ci_status === 'ok'
                              ? `${score(m.ci_low)} to ${score(m.ci_high)}`
                              : m.ci_status === 'no_baseline'
                                ? 'No shared tasks'
                                : m.ci_status.replaceAll('_', ' ')}
                          </td>
                          <td>{m.n_tasks}</td>
                          <td>
                            {m.baseline_trials} / {m.cand_trials}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
                <p className="text-xs text-muted-foreground">
                  Trial counts include all observations of each metric. Changes use shared tasks only.
                </p>
              </div>
            ) : (
              <p>{p.metricsUnavailable ? 'Metric calculation unavailable.' : 'No custom metric results recorded.'}</p>
            )}
          </article>
        );
      })}
      <p className="text-xs text-muted-foreground">
        This result informs your decision. Review task regressions and costs before drafting a change. Nothing is
        applied automatically.
      </p>
    </section>
  );
}
