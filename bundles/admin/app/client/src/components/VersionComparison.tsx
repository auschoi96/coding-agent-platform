import { useState } from 'react';
import { VersionMetricCoverage } from './VersionMetricCoverage';
import { Link } from 'react-router';
import { useStudyProposalHandoff } from '@/lib/study-proposal-handoff';
import { escapeInvisibleChars, gateVerdict } from '@/lib/format';
import {
  formatPassingPendingIntegrityNote,
  isArmDescriptiveFactsSuppressed,
  isComparisonWithheld,
} from '@/lib/evals-study';
import { computeTaskComparison, type RunTaskRateRow } from '@/lib/measurement-r1';
import {
  diffConfigSnapshots,
  formatConfigDiffLabel,
  type ConfigVersionRow,
} from '../../../shared/evals-config-version';
import type { MeasurementDetailArmEntry } from './MeasurementDetailView';

type Arm = MeasurementDetailArmEntry;
type Configs = ReadonlyMap<string, ConfigVersionRow>;

function name(arm: Arm) {
  return escapeInvisibleChars(arm.row?.card_arm?.trim() || arm.label || arm.runId);
}

function usable(arm: Arm, config?: ConfigVersionRow) {
  const row = arm.row;
  if (
    !row ||
    row.run_id !== arm.runId ||
    !row.card_comparison?.trim() ||
    !config?.suite_digest?.trim() ||
    config.run_id !== arm.runId ||
    config.measurement_id !== row.card_comparison ||
    config.is_reference !== arm.isReference ||
    arm.descriptiveSuppressed ||
    arm.comparisonWithheld ||
    isArmDescriptiveFactsSuppressed(row)
  )
    return false;
  const rung = gateVerdict(row).rung;
  return !isComparisonWithheld(row, rung) || (arm.isReference && rung === 'no_baseline');
}

function validRates(rates: readonly RunTaskRateRow[], id: string) {
  return (
    new Set(rates.map((r) => r.task_name)).size === rates.length &&
    rates.every(
      (r) =>
        r.run_id === id &&
        r.task_name.trim() &&
        Number.isSafeInteger(r.trial_count) &&
        r.trial_count > 0 &&
        Number.isSafeInteger(r.pass_count) &&
        r.pass_count >= 0 &&
        r.pass_count <= r.trial_count
    )
  );
}

function display(n?: number | null, unit = '') {
  return typeof n === 'number' && Number.isFinite(n)
    ? n.toLocaleString('en-US', { maximumFractionDigits: 3 }) + unit
    : 'Unknown';
}

function PairReport({ left, right, configs }: { left: Arm; right: Arm; configs?: Configs }) {
  const handoff = useStudyProposalHandoff();
  const a = configs?.get(left.runId);
  const b = configs?.get(right.runId);
  if (
    !a ||
    !b ||
    left.runId === right.runId ||
    a.measurement_id !== b.measurement_id ||
    a.suite_digest !== b.suite_digest ||
    !usable(left, a) ||
    !usable(right, b)
  ) {
    return (
      <p role="status">
        Comparison unavailable. Both configurations need reviewable results on the same benchmark in one measurement.
      </p>
    );
  }
  const before = left.versionTasks ?? [];
  const after = right.versionTasks ?? [];
  const clean = [...before, ...after].every(
    (t) => !t.is_withheld && !t.is_sandbox_void && t.suite_digest === a.suite_digest
  );
  const available = (rows: typeof before) =>
    rows.filter((t) => !t.is_quarantined && t.trial_count > 0 && t.task_checksum?.trim());
  const oldTasks = available(before);
  const newTasks = available(after);
  const checksums = new Map(oldTasks.map((t) => [t.task_name, t.task_checksum]));
  const matched = newTasks.filter((t) => checksums.get(t.task_name) === t.task_checksum);
  const paired =
    clean && validRates(oldTasks, left.runId) && validRates(newTasks, right.runId)
      ? computeTaskComparison(oldTasks, matched)
      : null;
  const canPrefill = handoff && [left.runId, right.runId].every((id) => /^job-[A-Za-z0-9_-]{1,128}$/.test(id));
  const prompt = `Review the evaluated configuration in run ${right.runId} alongside ${left.runId}. Read both gate verdicts and the current harness configuration. Summarize the verified differences, risks and unknowns. Ask me which changes I want before drafting a configuration change set. Include the evaluation run ID in the proposal. Do not promote a baseline, approve or apply anything.`;
  const changes = diffConfigSnapshots(b, a).map(formatConfigDiffLabel);
  const rows = [
    ['Mean tokens per trial', display(left.telemetry?.avg_total_tokens), display(right.telemetry?.avg_total_tokens)],
    ['Median elapsed time', display(left.telemetry?.p50_sec, ' s'), display(right.telemetry?.p50_sec, ' s')],
  ];
  const movement = paired?.movement;
  const shared = paired?.allTasks.filter((t) => t.diff !== null) ?? [];
  const delta = shared.length ? (shared.reduce((sum, t) => sum + (t.diff ?? 0), 0) * 100) / shared.length : null;
  const missing = new Set([...before, ...after].map((t) => t.task_name)).size - shared.length;
  return (
    <div className="space-y-3" data-testid="version-pair-report">
      <p className="text-muted-foreground">
        {changes.length
          ? `Changed fields include ${changes.join(', ')}.`
          : 'No differences were recorded in the configuration fields.'}{' '}
        Version labels alone cannot verify installed packages.
      </p>
      {movement && delta !== null ? (
        <>
          <div className="space-y-1" aria-live="polite">
            <p className="text-sm font-medium">
              Mean task pass rate changed by {delta > 0 ? '+' : ''}
              {display(delta)} percentage points across {movement.total} shared tasks.
            </p>
            <p>
              {movement.higher} higher · {movement.unchanged} unchanged · {movement.lower} lower
              {missing > 0 && ` · ${missing} unmatched`}
            </p>
            {[left, right].map((arm) =>
              arm.pendingPassingTrials ? (
                <p key={arm.runId}>
                  {name(arm)} {formatPassingPendingIntegrityNote(arm.pendingPassingTrials)}
                </p>
              ) : null
            )}
          </div>
          {movement.lower > 0 && (
            <details>
              <summary className="cursor-pointer font-medium text-warning-foreground">
                Review tasks with lower pass rates
              </summary>
              <ul className="mt-1 space-y-1">
                {paired?.differentTasks
                  .filter((t) => t.outcome === 'lower')
                  .map((t) => (
                    <li key={t.taskName}>
                      {escapeInvisibleChars(t.taskName)} · {t.refPasses}/{t.refTrials} → {t.candPasses}/{t.candTrials}
                    </li>
                  ))}
              </ul>
            </details>
          )}
        </>
      ) : (
        <p>Matched task results are unavailable. The change in pass rate is unknown.</p>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-left tabular-nums">
          <caption className="pb-2 text-left text-muted-foreground">
            Run averages and timing use available trials. Coverage can differ between configurations.
          </caption>
          <thead>
            <tr>
              <th scope="col">Metric</th>
              <th scope="col">{name(left)}</th>
              <th scope="col">{name(right)}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, x, y]) => (
              <tr key={label} className="border-t border-border">
                <th scope="row" className="py-1.5 font-normal">
                  {label}
                </th>
                <td>{x}</td>
                <td>{y}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <VersionMetricCoverage
        left={left}
        right={right}
        leftName={name(left)}
        rightName={name(right)}
        suite={a.suite_digest!}
        withheld={!clean}
      />
      <p className="text-muted-foreground">
        This view describes observed results. Each standard verdict compares a candidate with current. For a direct
        verdict, review the comparison locked in Studio before the run.
      </p>
      {canPrefill && (
        <button
          type="button"
          className="rounded-md border border-border px-3 py-2 font-medium"
          onClick={() => handoff.openInterviewPrompt(prompt)}
        >
          Review {name(right)} with the assistant
        </button>
      )}
      <p>
        To change the harness through Unity Gateway, use{' '}
        <Link className="text-link underline" to="/changes">
          Change sets
        </Link>
        . Saving an evaluation baseline only changes future comparisons.
      </p>
    </div>
  );
}

export function VersionComparison({ arms, configs }: { arms: readonly Arm[]; configs?: Configs }) {
  const [selected, setSelected] = useState('');
  const pairs = arms.flatMap((left) =>
    arms
      .filter((right) => left.runId !== right.runId && !right.isReference)
      .map((right) => ({ left, right, id: JSON.stringify([left.runId, right.runId]) }))
  );
  const pair =
    pairs.find((p) => p.id === selected) ??
    (arms.some((arm) => arm.isReference) ? (pairs.find((p) => !p.left.isReference) ?? pairs[0]) : undefined);
  if (!pairs.length) return null;
  return (
    <details className="rounded-lg border border-border p-3 text-xs" data-testid="version-comparison">
      <summary className="cursor-pointer font-medium text-sm">Compare configurations</summary>
      <div className="mt-3 space-y-3">
        <label className="flex flex-wrap items-center gap-2">
          Compare from left to right
          <select
            className="max-w-full rounded border border-border bg-background px-2 py-1.5"
            value={pair?.id ?? ''}
            onChange={(event) => setSelected(event.target.value)}
          >
            {!pair && <option value="">Select configurations</option>}
            {pairs.map(({ left, right, id }) => (
              <option key={id} value={id}>
                {name(left)} → {name(right)}
              </option>
            ))}
          </select>
        </label>
        {pair ? (
          <PairReport left={pair.left} right={pair.right} configs={configs} />
        ) : (
          <p role="status">Current is unavailable. Select two configurations to compare their observed results.</p>
        )}
      </div>
    </details>
  );
}
