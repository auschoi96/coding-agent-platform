// Kit §9.4 Checks (`metric.*`) per arm matrix (`Checks.png`, Austin R3 08:59Z).
// - "Report-only" chip said once on the section (zero red/green verdict colors on checks).
// - [Differ (K) | All (N)] toggle (default Differ, sorted by |diff|; zero-diff folded into footer).
// - Navy (bg-primary) 0-1 bar for reference arm, Blue 600 (bg-link) 0-1 bar for candidate arm(s).
// - Stem-and-dot (or 95% CI interval bar when eval_gate_metric_cis is present) on -1..0..+1 axis.
// - Hollow dot + "few trials" when trials < 10.
// - Difference column is ABSENT (not empty) on Incomplete comparisons.
// - 3+ arms: renders a candidate selector for the Difference column.

import { useState } from 'react';
import {
  Badge,
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import { SwrBadge } from '@/components/ui';
import {
  buildChecksMatrixModel,
  formatCheckDiff,
  formatCheckMean,
  type ChecksMatrixArmInput,
} from '@/lib/checks-matrix';
import { escapeInvisibleChars } from '@/lib/format';
import type { GateMetricCiRow } from '@/lib/metric-cis';
import { cn } from '@/lib/utils';

function CheckDifferenceAxis({
  diff,
  ciLow,
  ciHigh,
  fewTrials,
}: {
  diff: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  fewTrials: boolean;
}) {
  if (diff === null) return <span className="text-xs text-muted-foreground">—</span>;
  const toPct = (v: number) => ((Math.max(-1, Math.min(1, v)) + 1) / 2) * 100;
  const dotPct = toPct(diff);
  const hasCi = ciLow !== null && ciHigh !== null;
  const stemLeft = hasCi ? toPct(Math.min(ciLow, ciHigh)) : Math.min(50, dotPct);
  const stemRight = hasCi ? toPct(Math.max(ciLow, ciHigh)) : Math.max(50, dotPct);
  const stemWidth = Math.max(1, stemRight - stemLeft);

  return (
    <div className="flex items-center gap-2.5 min-w-0">
      <span className="w-12 text-right font-mono text-xs tabular-nums text-foreground shrink-0">
        {formatCheckDiff(diff)}
      </span>
      <div
        className="relative h-4 w-28 shrink-0 rounded-sm bg-muted/60 border border-rule"
        aria-label={`Difference ${formatCheckDiff(diff)}${fewTrials ? ' (few trials)' : ''}`}
      >
        {/* Center zero tick */}
        <div aria-hidden="true" className="absolute inset-y-0 left-1/2 w-px bg-foreground/60" />
        {/* Stem from zero (or 95% CI bar when available) */}
        <div
          data-testid={hasCi ? 'check-diff-ci-bar' : 'check-diff-stem'}
          className={cn(
            'absolute top-1/2 -translate-y-1/2 rounded-full',
            hasCi ? 'h-1.5 bg-link/75' : 'h-0.5 bg-foreground/65'
          )}
          style={{ left: `${stemLeft}%`, width: `${stemWidth}%` }}
        />
        {/* Solid dot (>= 10 trials) or hollow dot (< 10 trials) */}
        <div
          data-testid="check-diff-dot"
          data-hollow={fewTrials ? 'true' : 'false'}
          className={cn(
            'absolute top-1/2 -translate-x-1/2 -translate-y-1/2 size-2 rounded-full',
            fewTrials ? 'bg-card border-2 border-foreground' : 'bg-foreground'
          )}
          style={{ left: `${dotPct}%` }}
        />
      </div>
    </div>
  );
}

export function ChecksByArmMatrix({
  arms,
  comparisonWithheld,
  metricCis = [],
  asOf,
  refreshing = false,
  id = 'checks',
}: {
  arms: readonly ChecksMatrixArmInput[];
  comparisonWithheld: boolean;
  metricCis?: readonly GateMetricCiRow[];
  asOf?: string | null;
  refreshing?: boolean;
  id?: string;
}) {
  const [view, setView] = useState<'differ' | 'all'>('differ');
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);

  const model = buildChecksMatrixModel({
    arms,
    selectedCandidateRunId: selectedCandidateId,
    comparisonWithheld,
    metricCis,
  });

  if (model.allRows.length === 0) return null;

  const activeRows =
    model.hideDifferenceColumn || view === 'all' || model.differingRows.length === 0
      ? model.allRows
      : model.differingRows;

  const refLabel = model.referenceArm?.label ?? 'reference';

  return (
    <Card id={id} data-testid="checks-by-arm-matrix" className="gap-0 py-0 overflow-hidden shadow-xs">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 border-b border-rule px-5 py-3.5">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-sm font-semibold">Checks</CardTitle>
          <Badge variant="outline" className="text-xs">
            Report-only
          </Badge>
          {model.hideDifferenceColumn && (comparisonWithheld || model.arms.some((a) => a.comparisonWithheld)) && (
            <Badge variant="secondary" className="text-xs">
              descriptive, not a verdict
            </Badge>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {!model.hideDifferenceColumn && model.candidateArms.length >= 2 && (
            <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span>Compare:</span>
              <select
                data-testid="checks-candidate-select"
                value={model.selectedCandidateRunId ?? ''}
                onChange={(e) => setSelectedCandidateId(e.target.value)}
                className="rounded-md border border-border bg-background px-2 py-1 text-xs font-medium text-foreground"
              >
                {model.candidateArms.map((cand) => (
                  <option key={cand.runId} value={cand.runId}>
                    {cand.label}
                  </option>
                ))}
              </select>
            </label>
          )}

          {!model.hideDifferenceColumn && (
            <div
              role="tablist"
              aria-label="Filter checks"
              className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5 text-xs"
            >
              <button
                type="button"
                role="tab"
                aria-selected={view === 'differ'}
                data-testid="checks-toggle-differ"
                onClick={() => setView('differ')}
                className={cn(
                  'rounded px-2.5 py-1 font-medium transition-colors cursor-pointer',
                  view === 'differ'
                    ? 'bg-card text-foreground shadow-2xs'
                    : 'text-muted-foreground hover:text-foreground'
                )}
              >
                Differ ({model.differingRows.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={view === 'all'}
                data-testid="checks-toggle-all"
                onClick={() => setView('all')}
                className={cn(
                  'rounded px-2.5 py-1 font-medium transition-colors cursor-pointer',
                  view === 'all' ? 'bg-card text-foreground shadow-2xs' : 'text-muted-foreground hover:text-foreground'
                )}
              >
                All ({model.allRows.length})
              </button>
            </div>
          )}
        </div>
      </CardHeader>

      <CardContent className="p-0">
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/25 hover:bg-muted/25">
                <TableHead className="px-4">Check</TableHead>
                <TableHead className="px-3">Trials</TableHead>
                {model.arms.map((arm) => (
                  <TableHead key={arm.runId} className="px-3">
                    <span>{escapeInvisibleChars(arm.label)}</span>
                    {arm.isReference && (
                      <span className="ml-1 text-[11px] font-normal text-muted-foreground">reference</span>
                    )}
                  </TableHead>
                ))}
                {!model.hideDifferenceColumn && (
                  <TableHead data-testid="checks-diff-column-header" className="px-4">
                    Difference from {escapeInvisibleChars(refLabel)}
                  </TableHead>
                )}
              </TableRow>
            </TableHeader>
            <TableBody>
              {activeRows.map((row) => (
                <TableRow key={row.metricName} data-testid={`checks-row-${row.metricName}`}>
                  <TableCell className="px-4 py-2.5 text-xs text-foreground">
                    <div className="font-mono">{row.metricName}</div>
                    {row.hackExclusionNote && (
                      <div
                        data-testid={`checks-hack-exclusion-${row.metricName}`}
                        className="text-[11px] text-destructive"
                      >
                        {escapeInvisibleChars(row.hackExclusionNote)}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className="px-3 py-2.5 text-xs tabular-nums">
                    <div className="text-foreground">{row.trials}</div>
                    {row.fewTrials && (
                      <div
                        data-testid={`checks-few-trials-${row.metricName}`}
                        className="text-[11px] text-muted-foreground"
                      >
                        few trials
                      </div>
                    )}
                  </TableCell>
                  {row.armScores.map((cell, idx) => {
                    const arm = model.arms[idx];
                    const barPct = cell.score !== null ? Math.max(0, Math.min(100, cell.score * 100)) : 0;
                    return (
                      <TableCell key={cell.runId} className="px-3 py-2.5">
                        <div className="flex items-center gap-2 min-w-28">
                          <span className="w-9 font-mono text-xs tabular-nums text-foreground shrink-0">
                            {formatCheckMean(cell.score)}
                          </span>
                          <div aria-hidden="true" className="h-1.5 flex-1 rounded-full bg-muted overflow-hidden">
                            <div
                              data-arm-bar={arm?.isReference ? 'reference' : 'candidate'}
                              className={cn('h-full rounded-full', arm?.isReference ? 'bg-primary' : 'bg-link')}
                              style={{ width: `${barPct}%` }}
                            />
                          </div>
                        </div>
                      </TableCell>
                    );
                  })}
                  {!model.hideDifferenceColumn && (
                    <TableCell className="px-4 py-2.5">
                      <CheckDifferenceAxis
                        diff={row.diff}
                        ciLow={row.ciLow}
                        ciHigh={row.ciHigh}
                        fewTrials={row.fewTrials}
                      />
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>

        {!model.hideDifferenceColumn && view === 'differ' && model.zeroDiffCount > 0 && (
          <div
            data-testid="checks-zero-diff-footer"
            className="flex flex-wrap items-center justify-between gap-2 border-t border-rule bg-muted/20 px-5 py-2.5 text-xs text-muted-foreground"
          >
            <span>
              {model.zeroDiffCount} {model.zeroDiffCount === 1 ? 'check shows' : 'checks show'} no difference between
              the arms.
            </span>
            <button
              type="button"
              data-testid="checks-show-zero-diff"
              onClick={() => setView('all')}
              className="font-medium text-link underline-offset-4 hover:underline cursor-pointer"
            >
              Show them
            </button>
          </div>
        )}
      </CardContent>
      <CardFooter
        data-testid="checks-matrix-source-footer"
        className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/35 px-4 py-1.5 text-xs text-muted-foreground"
      >
        <span className="truncate">Source: cap_evals.harbor_trials (metric.* means; report-only)</span>
        <SwrBadge asOf={asOf} refreshing={refreshing} />
      </CardFooter>
    </Card>
  );
}
