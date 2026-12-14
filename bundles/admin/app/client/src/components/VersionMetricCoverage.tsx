import { z } from 'zod';
import { escapeInvisibleChars } from '@/lib/format';
import type { GateMetricCiRow } from '@/lib/metric-cis';
import type { MeasurementDetailArmEntry as Arm } from './MeasurementDetailView';

// Same absolute tolerance as gate.compute_metric_ci_rows for declared metric bounds.
const RANGE_TOLERANCE = 1e-12;
const digest = /^[a-f0-9]{64}$/;
const detail = z.strictObject({
  conflict: z.literal(true).optional(),
  eligible: z.int().nonnegative().nullable(),
  mean: z.number().nullable(),
  task_ids: z.array(z.string().regex(digest)).nullable(),
});
const format = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 5 });
type Sample = { text: string; issue?: string; ids?: string[]; spec?: GateMetricCiRow };

function sample(arm: Arm, metric: string, suite: string): Sample {
  const matches = arm.metricEvidence?.filter((m) => m.metric_name === metric) ?? [];
  const m = matches[0];
  if (!m) {
    const raw = arm.metrics.find((r) => r.metric_name === metric);
    if (!raw) return { text: 'Unknown', issue: 'No observations reported' };
    if (arm.metricState === 'limited') return { text: 'Unknown', issue: 'Metric query limit reached' };
    const text =
      Number.isFinite(raw.avg_score) && raw.trial_count > 0
        ? `${format.format(raw.avg_score)} (${raw.trial_count} trials)`
        : 'Unknown';
    return { text, issue: 'Raw average. Eligibility and definition unverified' };
  }
  if (
    matches.length !== 1 ||
    m.run_id !== arm.runId ||
    m.suite_digest !== suite ||
    m.comparison !== arm.row?.card_comparison ||
    m.arm !== arm.row?.card_arm ||
    m.post_gate_hack ||
    m.baseline_post_gate_hack ||
    m.ci_status === 'suppressed'
  ) {
    return { text: 'Withheld', issue: 'Integrity or run identity needs review' };
  }
  if (m.ci_status === 'mixed_declaration') return { text: 'Withheld', issue: 'Conflicting definitions' };
  if (m.ci_status === 'out_of_range') return { text: 'Withheld', issue: 'Outside declared range' };
  const n = m.cand_trials;
  if (n === null || !Number.isSafeInteger(n) || n < 0 || !m.coverage_json) {
    return { text: 'Unknown', issue: 'Coverage unavailable for this run' };
  }
  let value: unknown;
  try {
    value = JSON.parse(m.coverage_json);
  } catch {
    return { text: 'Withheld', issue: 'Invalid coverage record' };
  }
  const parsed = detail.safeParse(value);
  if (!parsed.success) return { text: 'Withheld', issue: 'Invalid coverage record' };
  if (parsed.data.conflict) return { text: 'Withheld', issue: 'Conflicting definitions on tasks without observations' };
  const { mean, eligible, task_ids: ids } = parsed.data;
  if (
    (eligible !== null && n > eligible) ||
    (n === 0) !== (mean === null) ||
    (ids && (ids.length !== m.cand_tasks || ids.length > n || new Set(ids).size !== ids.length)) ||
    (mean !== null &&
      ((m.range_min !== null && mean < m.range_min - RANGE_TOLERANCE) ||
        (m.range_max !== null && mean > m.range_max + RANGE_TOLERANCE)))
  ) {
    return { text: 'Withheld', issue: 'Inconsistent metric evidence' };
  }
  const unit = m.unit ? ' ' + escapeInvisibleChars(m.unit) : '';
  const direction =
    m.direction === 'lower_is_better'
      ? 'lower is better'
      : m.direction === 'higher_is_better'
        ? 'higher is better'
        : null;
  const text = `${mean === null ? 'No score' : format.format(mean) + unit} · ${n}/${eligible ?? '?'} trials`;
  if (eligible === null || !direction || !m.kind || !digest.test(m.metric_spec_sha256 ?? ''))
    return { text, issue: 'Eligibility or definition unverified' };
  return { text: text + ' · ' + direction, ids: ids ?? undefined, spec: m };
}

function alignment(a: Sample, b: Sample) {
  if (!a.spec || !b.spec) return 'Comparison unavailable';
  const fields = ['metric_spec_sha256', 'kind', 'direction', 'range_min', 'range_max', 'unit'] as const;
  if (fields.some((field) => a.spec![field] !== b.spec![field])) return 'Different definitions · do not compare';
  if (!a.ids || !b.ids) return 'Task overlap unknown';
  const reference = new Set(a.ids);
  const shared = b.ids.filter((id) => reference.has(id)).length;
  if (!shared) return 'No shared tasks';
  return `${shared} shared ${shared === 1 ? 'task' : 'tasks'}${shared !== a.ids.length || shared !== b.ids.length ? ' · partial overlap' : ''}`;
}

type Props = { left: Arm; right: Arm; leftName: string; rightName: string; suite: string; withheld: boolean };
export function VersionMetricCoverage({ left, right, leftName, rightName, suite, withheld }: Props) {
  const arms = [left, right];
  if (withheld) return <p role="status">Customer metrics withheld. Review trial integrity.</p>;
  if (arms.some((a) => a.metricState === 'error'))
    return <p role="status">Customer metrics could not be loaded. Refresh to retry.</p>;
  if (arms.some((a) => a.metricState === 'loading')) return <p role="status">Loading customer metrics…</p>;
  const names = Array.from(
    new Set(arms.flatMap((a) => [...a.metrics, ...(a.metricEvidence ?? [])].map((m) => m.metric_name)))
  ).sort();
  const limited = arms.some((a) => a.metricState === 'limited');
  if (!names.length)
    return (
      <p role="status">
        {limited ? 'Metric query limit reached. Coverage is unknown.' : 'No customer metrics reported for these runs.'}
      </p>
    );
  return (
    <div className="space-y-2 overflow-x-auto">
      <h4 className="font-semibold">Customer metrics</h4>
      <p className="text-muted-foreground">
        Each average uses that run’s observed trials. Counts show observed / eligible trials. Uneven coverage can change
        the average.
      </p>
      {limited && <p>Metric query limit reached. Some results may be missing.</p>}
      <table className="w-full text-left tabular-nums">
        <thead>
          <tr>
            <th scope="col">Metric</th>
            <th scope="col">{leftName}</th>
            <th scope="col">{rightName}</th>
            <th scope="col">Task coverage</th>
          </tr>
        </thead>
        <tbody>
          {names.map((key) => {
            const a = sample(left, key, suite),
              b = sample(right, key, suite);
            return (
              <tr key={key} className="border-t border-border">
                <th scope="row" className="py-2 pr-3 font-medium">
                  {escapeInvisibleChars(key)}
                </th>
                <td className="pr-3">
                  {a.text}
                  {a.issue && <div className="text-muted-foreground">{a.issue}</div>}
                </td>
                <td className="pr-3">
                  {b.text}
                  {b.issue && <div className="text-muted-foreground">{b.issue}</div>}
                </td>
                <td>{alignment(a, b)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
