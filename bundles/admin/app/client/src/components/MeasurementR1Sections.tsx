// Fable R1 Measurement Detail sections (`results-view-r1.png`, owner 09:03Z + 10:06Z, Austin R3 08:59Z).
// Renders:
//   1. Study run switch (when study has 2+ runs, e.g. Sonnet / Opus).
//   2. Pass^k ("Tasks where every attempt passes") + "Tasks that moved" (+N / =M / -K) strip.
//   3. "What else changed" (Report-only: Checks -> Efficiency -> Behavior; "No interval yet.", R5 floor, zero colors/bars).
//   4. Single Reliability & integrity sentence + "Open the review record" link.
//   5. "Tasks with a different result" table (regressions first, "Show all N tasks" toggle, "Compare traces").

import { useState } from 'react';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import { AlertCircle, CheckCircle2 } from 'lucide-react';
import { ExternalLink } from '@/components/ui';
import { escapeInvisibleChars, pct } from '@/lib/format';
import type { PassHatKSummary, TaskDiffRow, TaskMovementSummary, WhatElseRow } from '@/lib/measurement-r1';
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
  return (
    <div
      role="tablist"
      aria-label="Switch run in study"
      data-testid="r1-study-run-switch"
      className="inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5 text-xs"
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
            'rounded px-2.5 py-1 font-medium transition-colors cursor-pointer',
            opt.active ? 'bg-card text-foreground shadow-2xs' : 'text-muted-foreground hover:text-foreground'
          )}
        >
          {escapeInvisibleChars(opt.label)}
        </button>
      ))}
    </div>
  );
}

export function PassHatKAndMovementStrip({
  candPassHatK,
  refPassHatK,
  refLabel,
  movement,
  comparisonWithheld,
}: {
  candPassHatK: PassHatKSummary | null;
  refPassHatK: PassHatKSummary | null;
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
          <div className="text-xs font-medium text-muted-foreground">Tasks where every attempt passes</div>
          <div className="text-xl font-semibold tabular-nums text-foreground">
            {candPassHatK.allPassTasks} of {candPassHatK.totalTasks}
          </div>
          {refPassHatK && (
            <div className="text-xs text-muted-foreground">
              Was {refPassHatK.allPassTasks} of {refPassHatK.totalTasks} on {escapeInvisibleChars(refLabel)}
            </div>
          )}
          {comparisonWithheld && <div className="text-[11px] text-muted-foreground">descriptive, not a verdict</div>}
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
          <TableCell colSpan={hasTwoArms ? 4 : 3} className="px-4 py-1.5 text-xs font-semibold text-foreground">
            {title}
          </TableCell>
        </TableRow>
        {rows.map((row) => (
          <TableRow key={row.key} data-testid={`r1-measure-${row.key}`}>
            <TableCell className="px-4 py-2.5 align-top">
              <div className="text-xs font-medium text-foreground">{escapeInvisibleChars(row.label)}</div>
              {row.subtitle && (
                <div className="text-[11px] text-muted-foreground" title={row.subtitleTitle}>
                  {row.subtitle}
                </div>
              )}
            </TableCell>
            {hasTwoArms && (
              <TableCell className="px-3 py-2.5 align-top font-mono text-xs tabular-nums" title={row.refTitle}>
                <div className="text-foreground">{row.refDisplay}</div>
                {row.refSub && <div className="text-[11px] font-sans text-muted-foreground">{row.refSub}</div>}
              </TableCell>
            )}
            <TableCell className="px-3 py-2.5 align-top font-mono text-xs tabular-nums" title={row.candTitle}>
              <div className="text-foreground">{row.candDisplay}</div>
              {row.candSub && <div className="text-[11px] font-sans text-muted-foreground">{row.candSub}</div>}
            </TableCell>
            <TableCell className="px-4 py-2.5 align-top text-xs text-muted-foreground leading-snug">
              {row.note}
            </TableCell>
          </TableRow>
        ))}
      </>
    );
  };

  return (
    <Card data-testid="r1-what-else-changed" className="gap-0 py-0 overflow-hidden shadow-xs">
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
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="bg-muted/25 hover:bg-muted/25">
                  <TableHead className="px-4">Measure</TableHead>
                  {hasTwoArms && <TableHead className="px-3">{escapeInvisibleChars(refLabel)}</TableHead>}
                  <TableHead className="px-3">{escapeInvisibleChars(candLabel)}</TableHead>
                  <TableHead className="px-4">Estimate / notes</TableHead>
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
}: {
  refLabel: string;
  candLabel: string;
  allTasks: readonly TaskDiffRow[];
  differentTasks: readonly TaskDiffRow[];
  comparisonWithheld: boolean;
  mlflowRunHref?: string | null;
}) {
  const [showAll, setShowAll] = useState(false);
  if (allTasks.length === 0) return null;

  // On Incomplete runs, never rank/highlight between arms — show alphabetical descriptive table.
  const rowsToShow = comparisonWithheld
    ? [...allTasks].sort((a, b) => a.taskName.localeCompare(b.taskName))
    : showAll || differentTasks.length === 0
      ? allTasks
      : differentTasks;

  return (
    <Card data-testid="r1-tasks-diff-table" className="gap-0 py-0 overflow-hidden shadow-xs">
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
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="bg-muted/25 hover:bg-muted/25">
                <TableHead className="px-4">Task</TableHead>
                <TableHead className="px-3 text-right">{escapeInvisibleChars(refLabel)}</TableHead>
                <TableHead className="px-3 text-right">{escapeInvisibleChars(candLabel)}</TableHead>
                {!comparisonWithheld && <TableHead className="px-3">Outcome</TableHead>}
                {mlflowRunHref && <TableHead className="px-4 text-right">Traces</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rowsToShow.map((t) => (
                <TableRow key={t.taskName} data-testid={`r1-task-row-${t.taskName}`}>
                  <TableCell className="px-4 py-2 font-mono text-xs text-foreground">{t.taskName}</TableCell>
                  <TableCell className="px-3 py-2 text-right font-mono text-xs tabular-nums">
                    {t.refRate !== null ? `${pct(t.refRate)} (${t.refPasses}/${t.refTrials})` : '—'}
                  </TableCell>
                  <TableCell className="px-3 py-2 text-right font-mono text-xs tabular-nums">
                    {t.candRate !== null ? `${pct(t.candRate)} (${t.candPasses}/${t.candTrials})` : '—'}
                  </TableCell>
                  {!comparisonWithheld && (
                    <TableCell className="px-3 py-2 text-xs">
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
                  {mlflowRunHref && (
                    <TableCell className="px-4 py-2 text-right text-xs whitespace-nowrap">
                      <ExternalLink href={mlflowRunHref}>Compare traces</ExternalLink>
                    </TableCell>
                  )}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  );
}
