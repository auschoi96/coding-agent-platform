// Fable R1 + next6 Measurement Detail sections (`results-view-r1.png`, owner 09:03Z + 10:06Z, next6 declutter part 1).
// Renders:
//   1. Study run switch (when study has 2+ runs, e.g. Sonnet / Opus).
//   2. Pass^k ("Tasks where every attempt passes") + "Tasks that moved" (+N / =M / -K) strip.
//   3. Unified multi-arm "What else changed" (Checks -> Efficiency -> Behavior across ALL arms):
//      - Cut 1: Checks merged in once, showing all arms (2, 3+ arms).
//      - Cut 2: Identical-across-arms checks folded into "N checks show no difference. Show them".
//      - Cut 3: Plain numeric "Difference (descriptive)" column (NO worse-to-better dots/bars; absent on Incomplete).
//      - Cut 7: Single Trials column, Agent time median with click-to-expand, 14px table text, >=12px captions, mono IDs only.
//      - Bug 2: whitespace-normal wrapping + min-w-0 so no column clips on the right at any width.
//   4. Single Reliability & integrity sentence + "Open the review record" link.
//   5. "Tasks with a different result" table (regressions first, "Show all N tasks" toggle; task row links to traces).

import { useState } from 'react';
import {
  Badge,
  Button,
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
import { AlertCircle, CheckCircle2, ChevronDown, ChevronRight } from 'lucide-react';
import { ExternalLink, SwrBadge } from '@/components/ui';
import { escapeInvisibleChars, pct } from '@/lib/format';
import {
  buildMultiArmWhatElseChanged,
  type MultiArmInput,
  type MultiArmWhatElseRow,
  type PassHatKSummary,
  type TaskDiffRow,
  type TaskMovementSummary,
  type WhatElseRow,
} from '@/lib/measurement-r1';
import type { GateMetricCiRow } from '@/lib/metric-cis';
import { cn } from '@/lib/utils';

export interface StudyRunSwitchOption {
  runId: string;
  label: string;
  active: boolean;
}

export function StudyRunSwitcher({
  options,
  onSelectRun,
}: {
  options: readonly StudyRunSwitchOption[];
  onSelectRun: (runId: string) => void;
}) {
  if (options.length < 2) return null;
  const labels = new Set<string>();
  const repeated = new Set<string>();
  for (const option of options) {
    const label = escapeInvisibleChars(option.label);
    if (labels.has(label)) repeated.add(label);
    labels.add(label);
  }
  return (
    <div
      role="tablist"
      aria-label="Switch run in study"
      data-testid="r1-study-run-switch"
      className="inline-flex max-w-full flex-wrap items-center rounded-md border border-border bg-muted/40 p-0.5 text-xs"
    >
      {options.map((opt) => (
        <button
          key={opt.runId}
          type="button"
          role="tab"
          aria-selected={opt.active}
          data-testid={`r1-study-run-${opt.runId}`}
          onClick={() => onSelectRun(opt.runId)}
          className={cn(
            'min-w-0 max-w-full rounded px-2.5 py-1 font-medium transition-colors cursor-pointer [overflow-wrap:anywhere]',
            opt.active ? 'bg-card text-foreground shadow-2xs' : 'text-muted-foreground hover:text-foreground'
          )}
        >
          {escapeInvisibleChars(opt.label)}
          {repeated.has(escapeInvisibleChars(opt.label)) && (
            <span className="ml-1 font-mono text-[11px]">· {escapeInvisibleChars(opt.runId)}</span>
          )}
        </button>
      ))}
    </div>
  );
}

export function PassHatKAndMovementStrip({
  candPassHatK,
  refPassHatK,
  armLabel = null,
  refLabel,
  movement,
  comparisonWithheld,
}: {
  candPassHatK: PassHatKSummary | null;
  refPassHatK: PassHatKSummary | null;
  armLabel?: string | null;
  refLabel: string;
  movement: TaskMovementSummary | null;
  comparisonWithheld: boolean;
}) {
  const showMovement = !comparisonWithheld && movement !== null && movement.total > 0;
  if (!candPassHatK && !showMovement) return null;

  return (
    <div data-testid="r1-pass-hat-k-strip" className="grid grid-cols-1 md:grid-cols-2 gap-4 border-t border-rule pt-4">
      {candPassHatK && (
        <div data-testid="r1-pass-hat-k" className="space-y-1">
          <div className="text-xs font-medium text-muted-foreground">
            Tasks where every attempt passes
            {armLabel ? <span className="font-normal"> · {escapeInvisibleChars(armLabel)}</span> : null}
          </div>
          <div className="text-xl font-semibold tabular-nums text-foreground">
            {candPassHatK.allPassTasks} of {candPassHatK.totalTasks}
          </div>
          {!comparisonWithheld && refPassHatK && (
            <div className="text-xs text-muted-foreground">
              Was {refPassHatK.allPassTasks} of {refPassHatK.totalTasks} on {escapeInvisibleChars(refLabel)}
            </div>
          )}
          {comparisonWithheld && <div className="text-xs text-muted-foreground">descriptive, not a verdict</div>}
        </div>
      )}

      {showMovement && movement && (
        <div data-testid="r1-tasks-moved" className="space-y-1.5">
          <div className="text-xs font-medium text-muted-foreground">Tasks that moved</div>
          <div className="flex flex-wrap items-center gap-1" aria-hidden="true">
            {Array.from({ length: Math.min(movement.higher, 40) }, (_, i) => (
              <span key={`up-${i}`} className="size-3 rounded-[3px] bg-link" />
            ))}
            {Array.from({ length: Math.min(movement.unchanged, 40) }, (_, i) => (
              <span key={`eq-${i}`} className="size-3 rounded-[3px] border border-border bg-muted" />
            ))}
            {Array.from({ length: Math.min(movement.lower, 40) }, (_, i) => (
              <span key={`dn-${i}`} className="size-3 rounded-[3px] bg-destructive" />
            ))}
          </div>
          <div className="text-xs text-muted-foreground tabular-nums">
            +{movement.higher} higher, ={movement.unchanged} unchanged, −{movement.lower} lower
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Unified multi-arm "What else changed" card (next6 declutter part 1):
 * - Merges Checks into "What else changed", showing ALL arms (2, 3+ arms).
 * - Folds identical-across-arms checks into "N checks show no difference. Show them".
 * - Shows a plain numeric "Difference (descriptive)" column (NO dots/bars; absent on Incomplete).
 * - Single Trials column, Agent time median with click-to-expand, 14px table text, >=12px captions, mono IDs only.
 */
export function MultiArmWhatElseCard({
  arms,
  defaultCandidateRunId,
  metricCis = [],
  reliabilitySentence,
  reliabilityClean,
  reviewQueuesHref,
  comparisonWithheld,
  asOf,
  refreshing = false,
}: {
  arms: readonly MultiArmInput[];
  defaultCandidateRunId?: string | null;
  metricCis?: readonly GateMetricCiRow[];
  reliabilitySentence: string;
  reliabilityClean: boolean;
  reviewQueuesHref?: string | null;
  comparisonWithheld: boolean;
  asOf?: string | null;
  refreshing?: boolean;
}) {
  const [showUnchanged, setShowUnchanged] = useState(false);
  const [agentTimeExpanded, setAgentTimeExpanded] = useState(false);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(defaultCandidateRunId ?? null);

  const model = buildMultiArmWhatElseChanged({
    arms,
    selectedCandidateRunId: selectedCandidateId ?? defaultCandidateRunId,
    comparisonWithheld,
    metricCis,
  });

  if (model.totalMeasures === 0 && !reliabilitySentence) return null;

  const showDiffCol = !model.hideDifferenceColumn;
  const colCount = 2 + model.arms.length + (showDiffCol ? 1 : 0) + 1;
  const activeChecks = showUnchanged ? [...model.changedChecks, ...model.unchangedChecks] : model.changedChecks;
  const totalCheckCount = model.changedChecks.length + model.unchangedChecks.length;
  const refLabel = model.referenceArm?.label ?? 'reference';

  const renderRow = (row: MultiArmWhatElseRow) => {
    const isAgentTime = row.key === 'agent-time';
    const hasExpandableDetails = isAgentTime && row.armCells.some((c) => Boolean(c.expandDetails));

    return (
      <TableRow key={row.key} data-testid={`r1-measure-${row.key}`}>
        <TableCell className="px-4 py-2.5 align-top whitespace-normal min-w-[160px]">
          <div className="flex items-start gap-1.5">
            {hasExpandableDetails ? (
              <button
                type="button"
                data-testid="r1-agent-time-toggle"
                aria-expanded={agentTimeExpanded}
                onClick={() => setAgentTimeExpanded((prev) => !prev)}
                className="inline-flex items-center gap-1 text-left text-sm font-medium text-foreground hover:text-link cursor-pointer"
              >
                {agentTimeExpanded ? (
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                ) : (
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                )}
                <span>{escapeInvisibleChars(row.label)}</span>
              </button>
            ) : (
              <span className="text-sm font-medium text-foreground break-words">{escapeInvisibleChars(row.label)}</span>
            )}
          </div>
          {row.subtitle && (
            <div className="text-xs text-muted-foreground whitespace-normal mt-0.5" title={row.subtitleTitle}>
              {row.subtitle}
            </div>
          )}
        </TableCell>

        <TableCell className="px-3 py-2.5 align-top text-sm tabular-nums text-muted-foreground whitespace-nowrap">
          <div>{row.trials !== null ? row.trials : '—'}</div>
          {row.fewTrials && (
            <div
              data-testid={`checks-few-trials-${row.metricName ?? row.key}`}
              className="text-xs text-muted-foreground"
            >
              few trials
            </div>
          )}
        </TableCell>

        {row.armCells.map((cell) => (
          <TableCell
            key={cell.runId}
            className="px-3 py-2.5 align-top text-sm tabular-nums text-foreground whitespace-normal"
            title={cell.title}
          >
            <div className="font-medium whitespace-nowrap">{cell.display}</div>
            {cell.sub && <div className="text-xs text-muted-foreground mt-0.5">{cell.sub}</div>}
            {isAgentTime && agentTimeExpanded && cell.expandDetails && (
              <div
                data-testid={`r1-agent-time-breakdown-${cell.runId}`}
                className="text-xs text-muted-foreground mt-1 leading-snug"
              >
                {cell.expandDetails}
              </div>
            )}
          </TableCell>
        ))}

        {showDiffCol && (
          <TableCell
            data-testid={`r1-diff-${row.key}`}
            className="px-3 py-2.5 align-top text-sm tabular-nums text-foreground whitespace-normal"
          >
            <div className="font-medium whitespace-nowrap">{row.diffDisplay ?? '—'}</div>
            {row.diffCiText && <div className="text-xs text-muted-foreground mt-0.5">{row.diffCiText}</div>}
          </TableCell>
        )}

        <TableCell className="px-4 py-2.5 align-top text-xs text-muted-foreground leading-snug whitespace-normal min-w-[160px]">
          {row.note}
        </TableCell>
      </TableRow>
    );
  };

  const renderSectionHeader = (title: string) => (
    <TableRow className="bg-muted/35 hover:bg-muted/35">
      <TableCell colSpan={colCount} className="px-4 py-1.5 text-xs font-semibold text-foreground whitespace-normal">
        {title}
      </TableCell>
    </TableRow>
  );

  return (
    <Card
      id="checks"
      data-testid="r1-what-else-changed"
      className="min-w-0 max-w-full gap-0 py-0 overflow-hidden shadow-xs"
    >
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3 border-b border-rule px-5 py-3.5">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-sm font-semibold">What else changed</CardTitle>
            <Badge variant="outline" className="text-xs">
              Report-only
            </Badge>
            {comparisonWithheld && (
              <Badge variant="secondary" className="text-xs">
                descriptive, not a verdict
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {model.totalMeasures} {model.totalMeasures === 1 ? 'measure' : 'measures'} shown as descriptive leads, not
            verdicts.
          </p>
        </div>

        {showDiffCol && model.candidateArms.length >= 2 && (
          <label className="inline-flex items-center gap-1.5 text-xs text-muted-foreground shrink-0">
            <span>Difference for:</span>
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
      </CardHeader>

      <CardContent className="min-w-0 p-0">
        {model.totalMeasures > 0 && (
          <div className="w-full overflow-x-auto">
            <Table className="w-full">
              <TableHeader>
                <TableRow className="bg-muted/25 hover:bg-muted/25">
                  <TableHead className="px-4 text-xs whitespace-normal">Measure</TableHead>
                  <TableHead className="px-3 text-xs whitespace-nowrap">Trials</TableHead>
                  {model.arms.map((arm) => (
                    <TableHead key={arm.runId} className="px-3 text-xs whitespace-normal">
                      <span>{escapeInvisibleChars(arm.label)}</span>
                      {arm.isReference && (
                        <span className="ml-1 text-xs font-normal text-muted-foreground">(reference)</span>
                      )}
                    </TableHead>
                  ))}
                  {showDiffCol && (
                    <TableHead data-testid="checks-diff-column-header" className="px-3 text-xs whitespace-normal">
                      {model.candidateArms.length >= 2
                        ? `Difference vs ${escapeInvisibleChars(refLabel)} (descriptive)`
                        : 'Difference (descriptive)'}
                    </TableHead>
                  )}
                  <TableHead className="px-4 text-xs whitespace-normal">Notes</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {totalCheckCount > 0 && (
                  <>
                    {renderSectionHeader('Checks')}
                    {activeChecks.map(renderRow)}
                    {model.unchangedChecks.length > 0 && (
                      <TableRow data-testid="checks-unchanged-fold-row" className="bg-muted/15 hover:bg-muted/20">
                        <TableCell
                          colSpan={colCount}
                          className="px-4 py-2 text-xs text-muted-foreground whitespace-normal"
                        >
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span>
                              {model.unchangedChecks.length}{' '}
                              {model.unchangedChecks.length === 1 ? 'check shows' : 'checks show'} no difference.
                            </span>
                            <button
                              type="button"
                              data-testid="checks-toggle-unchanged"
                              aria-expanded={showUnchanged}
                              onClick={() => setShowUnchanged((prev) => !prev)}
                              className="font-medium text-link underline-offset-4 hover:underline cursor-pointer"
                            >
                              {showUnchanged ? 'Hide them' : 'Show them'}
                            </button>
                          </div>
                        </TableCell>
                      </TableRow>
                    )}
                  </>
                )}

                {model.efficiency.length > 0 && (
                  <>
                    {renderSectionHeader('Efficiency')}
                    {model.efficiency.map(renderRow)}
                  </>
                )}

                {model.behavior.length > 0 && (
                  <>
                    {renderSectionHeader('Behavior')}
                    {model.behavior.map(renderRow)}
                  </>
                )}
              </TableBody>
            </Table>
          </div>
        )}

        <div
          data-testid="r1-reliability-sentence"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-rule bg-muted/20 px-5 py-3 text-xs text-muted-foreground"
        >
          <div className="flex items-center gap-2 min-w-0">
            {reliabilityClean ? (
              <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden="true" />
            ) : (
              <AlertCircle className="size-4 shrink-0 text-warning" aria-hidden="true" />
            )}
            <span>{reliabilitySentence}</span>
          </div>
          {reviewQueuesHref && <ExternalLink href={reviewQueuesHref}>Open the review record</ExternalLink>}
        </div>
      </CardContent>

      {(asOf || refreshing) && (
        <CardFooter
          data-testid="what-else-source-footer"
          className="flex items-center justify-between gap-2 border-t border-border/60 bg-muted/35 px-4 py-1.5 text-xs text-muted-foreground"
        >
          <span className="truncate">Source: cap_evals.harbor_trials (report-only leads)</span>
          <SwrBadge asOf={asOf} refreshing={refreshing} />
        </CardFooter>
      )}
    </Card>
  );
}

/**
 * Legacy 2-arm wrapper kept for backwards-compatibility with direct unit tests.
 */
export function WhatElseChangedCard({
  refLabel,
  candLabel,
  hasTwoArms,
  checks,
  efficiency,
  behavior,
  reliabilitySentence,
  reliabilityClean,
  reviewQueuesHref,
  comparisonWithheld,
}: {
  refLabel: string;
  candLabel: string;
  hasTwoArms: boolean;
  checks: readonly WhatElseRow[];
  efficiency: readonly WhatElseRow[];
  behavior: readonly WhatElseRow[];
  reliabilitySentence: string;
  reliabilityClean: boolean;
  reviewQueuesHref?: string | null;
  comparisonWithheld: boolean;
}) {
  const totalMeasures = checks.length + efficiency.length + behavior.length;
  if (totalMeasures === 0 && !reliabilitySentence) return null;

  const renderGroup = (title: string, rows: readonly WhatElseRow[]) => {
    if (rows.length === 0) return null;
    return (
      <>
        <TableRow className="bg-muted/35 hover:bg-muted/35">
          <TableCell
            colSpan={hasTwoArms ? 4 : 3}
            className="px-4 py-1.5 text-xs font-semibold text-foreground whitespace-normal"
          >
            {title}
          </TableCell>
        </TableRow>
        {rows.map((row) => (
          <TableRow key={row.key} data-testid={`r1-measure-${row.key}`}>
            <TableCell className="px-4 py-2.5 align-top whitespace-normal">
              <div className="text-sm font-medium text-foreground">{escapeInvisibleChars(row.label)}</div>
              {row.subtitle && (
                <div className="text-xs text-muted-foreground" title={row.subtitleTitle}>
                  {row.subtitle}
                </div>
              )}
            </TableCell>
            {hasTwoArms && (
              <TableCell className="px-3 py-2.5 align-top text-sm tabular-nums whitespace-normal" title={row.refTitle}>
                <div className="text-foreground">{row.refDisplay}</div>
                {row.refSub && <div className="text-xs text-muted-foreground">{row.refSub}</div>}
              </TableCell>
            )}
            <TableCell className="px-3 py-2.5 align-top text-sm tabular-nums whitespace-normal" title={row.candTitle}>
              <div className="text-foreground">{row.candDisplay}</div>
              {row.candSub && <div className="text-xs text-muted-foreground">{row.candSub}</div>}
            </TableCell>
            <TableCell className="px-4 py-2.5 align-top text-xs text-muted-foreground leading-snug whitespace-normal">
              {row.note}
            </TableCell>
          </TableRow>
        ))}
      </>
    );
  };

  return (
    <Card data-testid="r1-what-else-changed" className="min-w-0 max-w-full gap-0 py-0 overflow-hidden shadow-xs">
      <CardHeader className="border-b border-rule px-5 py-3.5 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle className="text-sm font-semibold">What else changed</CardTitle>
          <Badge variant="outline" className="text-xs">
            Report-only
          </Badge>
          {comparisonWithheld && (
            <Badge variant="secondary" className="text-xs">
              descriptive, not a verdict
            </Badge>
          )}
        </div>
        <p className="text-xs text-muted-foreground">
          {totalMeasures} {totalMeasures === 1 ? 'measure' : 'measures'} shown as leads to follow up, not as verdicts.
          No intervals are computed on leads yet.
        </p>
      </CardHeader>

      <CardContent className="p-0">
        {totalMeasures > 0 && (
          <div className="w-full overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/25 hover:bg-muted/25">
                  <TableHead className="px-4 text-xs whitespace-normal">Measure</TableHead>
                  {hasTwoArms && (
                    <TableHead className="px-3 text-xs whitespace-normal">{escapeInvisibleChars(refLabel)}</TableHead>
                  )}
                  <TableHead className="px-3 text-xs whitespace-normal">{escapeInvisibleChars(candLabel)}</TableHead>
                  <TableHead className="px-4 text-xs whitespace-normal">Estimate / notes</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {renderGroup('Checks that make up a pass', checks)}
                {renderGroup('Efficiency', efficiency)}
                {renderGroup('Behavior', behavior)}
              </TableBody>
            </Table>
          </div>
        )}

        <div
          data-testid="r1-reliability-sentence"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-rule bg-muted/20 px-5 py-3 text-xs text-muted-foreground"
        >
          <div className="flex items-center gap-2 min-w-0">
            {reliabilityClean ? (
              <CheckCircle2 className="size-4 shrink-0 text-success" aria-hidden="true" />
            ) : (
              <AlertCircle className="size-4 shrink-0 text-warning" aria-hidden="true" />
            )}
            <span>{reliabilitySentence}</span>
          </div>
          {reviewQueuesHref && <ExternalLink href={reviewQueuesHref}>Open the review record</ExternalLink>}
        </div>
      </CardContent>
    </Card>
  );
}

export function TasksDifferentResultCard({
  refLabel,
  candLabel,
  allTasks,
  differentTasks,
  comparisonWithheld,
  mlflowRunHref,
  quarantinedTasks = [],
}: {
  refLabel: string;
  candLabel: string;
  allTasks: readonly TaskDiffRow[];
  differentTasks: readonly TaskDiffRow[];
  comparisonWithheld: boolean;
  mlflowRunHref?: string | null;
  quarantinedTasks?: readonly string[];
}) {
  const [showAll, setShowAll] = useState(false);
  if (allTasks.length === 0 && quarantinedTasks.length === 0) return null;

  // On Incomplete runs, never rank/highlight between arms — show alphabetical descriptive table.
  const rowsToShow = comparisonWithheld
    ? [...allTasks].sort((a, b) => a.taskName.localeCompare(b.taskName))
    : showAll || differentTasks.length === 0
      ? allTasks
      : differentTasks;

  return (
    <Card data-testid="r1-tasks-diff-table" className="min-w-0 max-w-full gap-0 py-0 overflow-hidden shadow-xs">
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 border-b border-rule px-5 py-3.5">
        <div className="space-y-0.5">
          <CardTitle className="text-sm font-semibold">
            {comparisonWithheld
              ? 'Tasks run (descriptive, not a verdict)'
              : differentTasks.length > 0 && !showAll
                ? 'Tasks with a different result'
                : 'All tasks in this run'}
          </CardTitle>
          {!comparisonWithheld && differentTasks.length > 0 && !showAll && (
            <p className="text-xs text-muted-foreground">Regressions listed first.</p>
          )}
        </div>
        {!comparisonWithheld && differentTasks.length > 0 && allTasks.length > differentTasks.length && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="r1-toggle-all-tasks"
            onClick={() => setShowAll((prev) => !prev)}
          >
            {showAll ? `Show ${differentTasks.length} different` : `Show all ${allTasks.length} tasks`}
          </Button>
        )}
      </CardHeader>

      <CardContent className="p-0">
        <div className="w-full overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/25 hover:bg-muted/25">
                <TableHead className="px-4 text-xs whitespace-normal">Task</TableHead>
                <TableHead className="px-3 text-right text-xs whitespace-normal">
                  {escapeInvisibleChars(refLabel)}
                </TableHead>
                <TableHead className="px-3 text-right text-xs whitespace-normal">
                  {escapeInvisibleChars(candLabel)}
                </TableHead>
                {!comparisonWithheld && <TableHead className="px-3 text-xs whitespace-normal">Outcome</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rowsToShow.map((t) => (
                <TableRow key={t.taskName} data-testid={`r1-task-row-${t.taskName}`}>
                  <TableCell className="px-4 py-2 font-mono text-xs text-foreground whitespace-normal break-words">
                    {mlflowRunHref ? <ExternalLink href={mlflowRunHref}>{t.taskName}</ExternalLink> : t.taskName}
                  </TableCell>
                  <TableCell className="px-3 py-2 text-right text-sm tabular-nums whitespace-nowrap">
                    {t.refRate !== null ? `${pct(t.refRate)} (${t.refPasses}/${t.refTrials})` : '—'}
                  </TableCell>
                  <TableCell className="px-3 py-2 text-right text-sm tabular-nums whitespace-nowrap">
                    {t.candRate !== null ? `${pct(t.candRate)} (${t.candPasses}/${t.candTrials})` : '—'}
                  </TableCell>
                  {!comparisonWithheld && (
                    <TableCell className="px-3 py-2 text-sm whitespace-normal">
                      {t.outcome === 'lower' ? (
                        <span className="font-medium text-destructive">Lower pass rate</span>
                      ) : t.outcome === 'higher' ? (
                        <span className="font-medium text-foreground">Higher pass rate</span>
                      ) : t.outcome === 'unchanged' ? (
                        <span className="text-muted-foreground">Same result</span>
                      ) : (
                        <span className="text-muted-foreground">Single arm</span>
                      )}
                    </TableCell>
                  )}
                </TableRow>
              ))}
              {quarantinedTasks.length > 0 && (
                <>
                  <TableRow
                    data-testid="r1-quarantined-tasks-divider"
                    className="bg-muted/30 hover:bg-muted/30 border-t-2 border-rule"
                  >
                    <TableCell
                      colSpan={3 + (comparisonWithheld ? 0 : 1) + (mlflowRunHref ? 1 : 0)}
                      className="px-4 py-1.5 text-[11px] font-medium text-muted-foreground"
                    >
                      Quarantined (excluded from all arms)
                    </TableCell>
                  </TableRow>
                  {quarantinedTasks.map((entry) => (
                    <TableRow
                      key={`quarantined-${entry}`}
                      data-testid={`r1-quarantined-task-row-${entry}`}
                      className="bg-muted/15 text-muted-foreground"
                    >
                      <TableCell className="px-4 py-2 font-mono text-xs text-muted-foreground">
                        {escapeInvisibleChars(entry)}
                      </TableCell>
                      <TableCell className="px-3 py-2 text-right font-mono text-xs tabular-nums">—</TableCell>
                      <TableCell className="px-3 py-2 text-right font-mono text-xs tabular-nums">—</TableCell>
                      {!comparisonWithheld && (
                        <TableCell className="px-3 py-2 text-xs text-muted-foreground">
                          Quarantined (excluded from all arms)
                        </TableCell>
                      )}
                      {mlflowRunHref && (
                        <TableCell className="px-4 py-2 text-right text-xs text-muted-foreground">—</TableCell>
                      )}
                    </TableRow>
                  ))}
                </>
              )}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  );
}
