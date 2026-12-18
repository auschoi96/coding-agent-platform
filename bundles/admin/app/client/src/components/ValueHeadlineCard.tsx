import { Link } from 'react-router';
import { Badge, Button, Skeleton } from '@databricks/appkit-ui/react';
import { Check, ChevronDown } from 'lucide-react';
import { AttemptsExplainerBlock } from '@/components/AttemptsExplainerBlock';
import { SourceInfoPopover, StatusBadge } from '@/components/ui';
import { Chip, EvidenceChip } from '@/components/kit/EvidenceChip';
import { ValueStatementExportControl } from '@/components/ValueStatementExport';
import { ago, count, escapeInvisibleChars, pct, pctInt } from '@/lib/format';
import type { ValueStatementD6Check, ValueStatementDocument } from '@/lib/value-statement';
import {
  formatSignedPtsOneDecimal,
  formatVerdictBasisDetail,
  isLegacyWeightedBasis,
  LEGACY_WEIGHTED_BASIS_LABEL,
  UNSEEDED_VALUE_SUITE_HEADING,
  type UnseededValueSuiteItem,
  type ValueHeadlineModel,
} from '@/lib/value-headline';
import { cn } from '@/lib/utils';
import { PAGE_PLAIN_COPY } from '../../../shared/tour-content';
import { shouldSuppressReplayEffectFigure } from '../../../shared/mcp-replay';

export interface HomeWorkTypeBar {
  suite: string;
  label: string;
  passAt1: number;
  baselinePassAt1: number | null;
  delta: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  mde: number | null;
  tasks: number | null;
  gatedAt: string;
  hasWorkTypeChips?: boolean;
  verdictRung?: string | null;
  passAt1Basis?: string | null;
}

function ValueSetupProgress({
  sessions7dCount,
  sessionsLoading,
  unavailable,
  sessionsFailed,
}: {
  sessions7dCount: number | null;
  sessionsLoading: boolean;
  unavailable: boolean;
  sessionsFailed: boolean;
}) {
  const isUnavailable = unavailable || (!sessionsLoading && sessions7dCount === null);
  const sessionsCollected = !isUnavailable && sessions7dCount !== null && sessions7dCount > 0;
  const doneCount = sessionsCollected ? 1 : 0;
  const step1Detail = isUnavailable
    ? sessionsFailed
      ? 'Sessions query failed'
      : 'Sessions unavailable'
    : sessionsLoading
      ? 'Loading sessions…'
      : sessionsCollected
        ? `${count(sessions7dCount)} in the last 7 days`
        : 'No sessions recorded yet';

  const steps: ReadonlyArray<{
    num: number;
    title: string;
    detail: string;
    status: 'done' | 'current' | 'later';
  }> = [
    {
      num: 1,
      title: 'Sessions collected',
      detail: step1Detail,
      status: isUnavailable || sessionsLoading ? 'later' : sessionsCollected ? 'done' : 'current',
    },
    {
      num: 2,
      title: 'Build a value suite',
      detail: 'Pick tasks from those sessions',
      status: isUnavailable || sessionsLoading ? 'later' : sessionsCollected ? 'current' : 'later',
    },
    {
      num: 3,
      title: 'Measure a change',
      detail: 'Current and candidate on the same tasks',
      status: 'later',
    },
  ];

  const headerText = isUnavailable
    ? 'Setup progress unavailable'
    : sessionsLoading
      ? 'Checking setup progress…'
      : `${doneCount} of 3 steps done`;

  return (
    <div
      data-testid="value-setup-progress"
      data-setup-state={isUnavailable ? 'unavailable' : sessionsLoading ? 'loading' : 'ready'}
      className="rounded-lg border border-rule bg-background/80 p-4 space-y-3"
    >
      <div className="text-xs font-medium text-muted-foreground">{headerText}</div>
      <ol className="space-y-3">
        {steps.map((step) => (
          <li
            key={step.num}
            aria-current={step.status === 'current' ? 'step' : undefined}
            className="flex items-start gap-2.5"
          >
            <span
              className={cn(
                'mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums',
                step.status === 'done'
                  ? 'bg-primary text-primary-foreground'
                  : step.status === 'current'
                    ? 'border-2 border-brand bg-card text-brand'
                    : 'border border-border bg-card text-muted-foreground'
              )}
              aria-hidden="true"
            >
              {step.status === 'done' ? <Check className="size-3.5" strokeWidth={2.5} /> : step.num}
            </span>
            <div className="min-w-0">
              <div
                className={cn(
                  'text-sm leading-snug',
                  step.status === 'later' ? 'font-medium text-muted-foreground' : 'font-semibold text-foreground'
                )}
              >
                {step.title}
              </div>
              <div className="text-xs leading-snug text-muted-foreground">{step.detail}</div>
            </div>
          </li>
        ))}
      </ol>
    </div>
  );
}

function WorkTypeBarsPanel({ bars }: { bars: ReadonlyArray<HomeWorkTypeBar> }) {
  const shown = bars.slice(0, 4);
  if (shown.length === 0) return null;
  const totalTasks = shown.reduce((acc, b) => acc + (b.tasks && b.tasks > 0 ? b.tasks : 0), 0);
  const latestGatedAt = shown[0]?.gatedAt ?? null;
  const hasAnyChips = shown.some((b) => Boolean(b.hasWorkTypeChips));
  const title = hasAnyChips ? 'Pass rate by work type' : 'By suite';

  return (
    <div data-testid="home-work-type-bars" className="rounded-lg border border-rule bg-background/80 p-4 space-y-3">
      <div className="text-xs font-semibold text-muted-foreground" data-testid="home-work-type-bars-title">
        {title}
      </div>
      <div className="space-y-2.5">
        {shown
          .filter((bar) => !shouldSuppressReplayEffectFigure(null, null, bar.verdictRung))
          .map((bar) => {
            const legacyWeighted = isLegacyWeightedBasis(bar.passAt1Basis);
            const pctVal = pctInt(bar.passAt1);
            const widthPct = pctVal !== null ? Math.max(4, Math.min(100, pctVal)) : 0;
            return (
              <div key={bar.suite} className="space-y-1">
                {legacyWeighted && bar.delta !== null ? (
                  <div className="flex items-baseline justify-between gap-2 text-xs">
                    <span className="font-medium text-foreground break-words leading-snug">
                      {escapeInvisibleChars(bar.label)}
                    </span>
                    <span className="shrink-0 font-semibold tabular-nums text-foreground">
                      {formatSignedPtsOneDecimal(bar.delta)}
                    </span>
                  </div>
                ) : (
                  <div className="grid grid-cols-[minmax(0,1fr)_minmax(72px,1.1fr)_auto] items-center gap-3 text-xs">
                    <span className="font-medium text-foreground break-words leading-snug">
                      {escapeInvisibleChars(bar.label)}
                    </span>
                    <div className="h-2 rounded-full bg-muted overflow-hidden" aria-hidden="true">
                      <div className="h-full rounded-full bg-link" style={{ width: `${widthPct}%` }} />
                    </div>
                    <span className="font-semibold tabular-nums text-foreground">{pct(bar.passAt1)}</span>
                  </div>
                )}
                {legacyWeighted && (
                  <div className="text-xs text-muted-foreground">
                    {bar.delta !== null
                      ? [
                          'per-task mean',
                          formatVerdictBasisDetail({ ci_low: bar.ciLow, ci_high: bar.ciHigh, mde: bar.mde }),
                          `stored pass@1 ${pct(bar.passAt1)} is ${LEGACY_WEIGHTED_BASIS_LABEL}`,
                        ]
                          .filter(Boolean)
                          .join(', ')
                      : LEGACY_WEIGHTED_BASIS_LABEL}
                  </div>
                )}
              </div>
            );
          })}
      </div>
      {(totalTasks > 0 || latestGatedAt) && (
        <div className="text-xs text-muted-foreground pt-0.5">
          {[
            totalTasks > 0 ? `${count(totalTasks)} ${totalTasks === 1 ? 'task' : 'tasks'}` : null,
            latestGatedAt ? `last measured ${ago(latestGatedAt)}` : null,
          ]
            .filter(Boolean)
            .join(', ')}
        </div>
      )}
    </div>
  );
}

function UnseededValueSuitesNotice({ suites }: { suites: ReadonlyArray<UnseededValueSuiteItem> }) {
  if (suites.length === 0) return null;
  return (
    <div
      data-testid="unseeded-value-suites"
      className="rounded-lg border border-warning-line bg-warning-subtle/70 px-3.5 py-2.5 text-xs space-y-1.5"
    >
      <div className="font-semibold text-foreground">{UNSEEDED_VALUE_SUITE_HEADING}</div>
      <ul className="space-y-0.5 text-muted-foreground">
        {suites.map((s) => (
          <li key={s.suite} className="break-words">
            <span className="font-mono text-foreground">{escapeInvisibleChars(s.displayName)}</span> (eval{' '}
            <span className="font-mono">{escapeInvisibleChars(s.runId)}</span>, {ago(s.gatedAt)})
          </li>
        ))}
      </ul>
    </div>
  );
}

export function ValueHeadlineCard({
  model,
  loading,
  sessions7dCount = null,
  sessionsLoading = false,
  sessionsFailed = false,
  valueRunsFailed = false,
  onRetryValueRuns,
  workTypeBars = [],
  valueStatementD6,
  valueStatement,
}: {
  model: ValueHeadlineModel;
  loading: boolean;
  sessions7dCount?: number | null;
  sessionsLoading?: boolean;
  sessionsFailed?: boolean;
  valueRunsFailed?: boolean;
  onRetryValueRuns?: () => void;
  workTypeBars?: ReadonlyArray<HomeWorkTypeBar>;
  valueStatementD6?: ValueStatementD6Check;
  valueStatement?: ValueStatementDocument | null;
}) {
  const copy = PAGE_PLAIN_COPY.value.headline;

  if (loading && model.state === 'empty') {
    return (
      <section
        aria-label="Engineering value"
        data-testid="value-headline-card"
        className="rounded-xl border border-border bg-card p-6 space-y-3"
      >
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-medium text-muted-foreground">{copy.label}</span>
        </div>
        <Skeleton className="h-8 w-80 max-w-full" aria-label="Loading measured outcomes" />
        <Skeleton className="h-4 w-96 max-w-full" />
      </section>
    );
  }

  return (
    <section
      aria-label="Engineering value"
      data-testid="value-headline-card"
      data-headline-state={model.state}
      className="rounded-xl border border-border bg-card p-6"
    >
      {model.state === 'empty' ? (
        <div data-testid="value-headline-empty" className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px] items-start">
          <div className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13px] font-medium text-muted-foreground">{copy.label}</span>
              <Chip variant={valueRunsFailed ? 'caution' : 'neutral'}>
                {valueRunsFailed ? 'Status unavailable' : 'Not measured yet'}
              </Chip>
              <SourceInfoPopover
                source="cap_evals.harbor_gate_results, cap_evals.harbor_trials, cap_evals.benchmark_examples"
                compact
              />
            </div>
            <h2 className="text-[28px] font-semibold tracking-tight leading-tight text-foreground">
              {valueRunsFailed ? "Couldn't check for value runs" : copy.emptyTitle}
            </h2>
            {valueRunsFailed ? (
              <div className="flex flex-wrap items-center gap-3" data-testid="value-runs-check-failed">
                <p className="text-sm leading-relaxed text-muted-foreground max-w-[60ch]">
                  Retry to check whether a value suite has been measured.
                </p>
                {onRetryValueRuns && (
                  <Button type="button" variant="outline" size="sm" onClick={onRetryValueRuns}>
                    Retry
                  </Button>
                )}
              </div>
            ) : (
              <>
                <p
                  className="text-sm leading-relaxed text-muted-foreground max-w-[60ch]"
                  data-testid="value-non-value-empty-copy"
                >
                  {model.nonValueEmptyCopy}
                </p>
                <p className="text-xs text-muted-foreground" data-testid="value-suites-only-note">
                  {model.unseededSuites.length > 0
                    ? 'Only value suites with a recorded sample appear on this page.'
                    : 'Only suites labelled value appear on this page.'}
                </p>
                <UnseededValueSuitesNotice suites={model.unseededSuites} />
                <div className="flex flex-wrap items-center gap-4 pt-1">
                  <Button asChild size="default">
                    <Link
                      to="/evals?view=benchmarks&runbook=value-suite"
                      data-testid="value-headline-build-value-suite"
                    >
                      Build a value suite
                    </Link>
                  </Button>
                  <Link
                    to="/evals?view=evals"
                    className="text-sm font-medium text-link underline underline-offset-4 hover:opacity-80"
                  >
                    How measurement works
                  </Link>
                </div>
                {valueStatementD6 && (
                  <div className="pt-1">
                    <ValueStatementExportControl d6={valueStatementD6} statement={valueStatement ?? null} />
                  </div>
                )}
              </>
            )}
          </div>
          <ValueSetupProgress
            sessions7dCount={sessions7dCount}
            sessionsLoading={sessionsLoading}
            unavailable={sessionsFailed || valueRunsFailed}
            sessionsFailed={sessionsFailed}
          />
        </div>
      ) : model.state === 'starter_only' ? (
        <div data-testid="value-headline-starter" className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px] items-start">
          <div className="min-w-0 space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[13px] font-medium text-muted-foreground">{copy.label}</span>
              <Chip variant="neutral">Starter suite only</Chip>
              <SourceInfoPopover source="cap_evals.harbor_gate_results, cap_evals.harbor_trials" compact />
            </div>
            <h2 className="text-[22px] font-semibold tracking-tight leading-snug text-foreground">{model.sentence}</h2>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span>{model.estListCostLabel}</span>
              {model.medianTimeLabel && <span>{model.medianTimeLabel}</span>}
              <Link
                to="/evals?view=evals"
                className="font-medium text-link underline underline-offset-4 hover:opacity-80"
              >
                {model.evalMetaLabel}
              </Link>
            </div>
            <p className="text-xs text-muted-foreground" data-testid="value-non-value-counts-line">
              {model.nonValueCountsLine}
            </p>
            <UnseededValueSuitesNotice suites={model.unseededSuites} />
            <div className="flex flex-wrap items-center gap-4 pt-1">
              <Button asChild size="default">
                <Link to="/evals?view=benchmarks&runbook=value-suite" data-testid="value-headline-build-value-suite">
                  Build a value suite
                </Link>
              </Button>
              <Link
                to="/evals?view=evals"
                className="text-sm font-medium text-link underline underline-offset-4 hover:opacity-80"
              >
                How measurement works
              </Link>
            </div>
            {valueStatementD6 && (
              <div className="pt-1">
                <ValueStatementExportControl d6={valueStatementD6} statement={valueStatement ?? null} />
              </div>
            )}
          </div>
          <ValueSetupProgress
            sessions7dCount={sessions7dCount}
            sessionsLoading={sessionsLoading}
            unavailable={sessionsFailed || valueRunsFailed}
            sessionsFailed={sessionsFailed}
          />
        </div>
      ) : (
        (() => {
          const primary = model.items[0];
          if (!primary) return null;
          const showIntervalOnLine = Boolean(
            primary.intervalLabel && !primary.sentence.includes(primary.intervalLabel)
          );
          return (
            <div
              className={cn(
                'grid gap-6 items-start',
                workTypeBars.length > 0 ? 'lg:grid-cols-[minmax(0,1fr)_340px]' : undefined
              )}
            >
              <div
                className="min-w-0 space-y-3"
                data-testid={`value-headline-row-${primary.suiteSlug}`}
                data-headline-kind={primary.kind}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-[13px] font-medium text-muted-foreground">{copy.label}</span>
                  <EvidenceChip level="Measured" />
                  <StatusBadge tone={primary.tone}>{primary.verdictLabel}</StatusBadge>
                  {primary.costsMoreReason && (
                    <Badge
                      variant="outline"
                      title={primary.costsMoreReason}
                      className="bg-warning/15 text-warning-foreground border-warning/35 text-xs"
                    >
                      Costs more
                    </Badge>
                  )}
                  <SourceInfoPopover
                    source="cap_evals.harbor_gate_results, cap_evals.harbor_trials, cap_evals.benchmark_examples"
                    compact
                  />
                </div>

                {/* H2: ONE verbatim approved headline for the primary suite; other suites appear only in the bars */}
                <h2 className="text-[22px] font-semibold tracking-tight leading-snug text-foreground">
                  {primary.sentence}
                  {primary.nextActionLabel && primary.nextActionTo && (
                    <>
                      {' '}
                      <Link
                        to={primary.nextActionTo}
                        className="text-sm font-medium text-link underline underline-offset-4 hover:opacity-80"
                      >
                        {primary.nextActionLabel}
                      </Link>
                      .
                    </>
                  )}
                </h2>

                {/* H2: ONE supporting line (interval, tasks/trials, cost per solved task) */}
                <div
                  data-testid="value-headline-summary-line"
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums"
                >
                  {showIntervalOnLine && (
                    <span data-testid={`value-headline-interval-${primary.suiteSlug}`}>{primary.intervalLabel}</span>
                  )}
                  <span data-testid={`value-headline-n-${primary.suiteSlug}`}>{primary.sampleSizeLabel}</span>
                  <span>{primary.estListCostLabel}</span>
                </div>

                {/* HANDOFF §7: E6 / cross-time caveat stays visible by default as one sentence with its ⓘ */}
                {primary.crossTimeCaveat && (
                  <div
                    data-testid={`value-headline-cross-time-${primary.suiteSlug}`}
                    className="flex items-start gap-2 rounded-md border border-warning-line bg-warning-subtle px-3 py-2 text-xs text-foreground"
                  >
                    <span className="mt-1.5 size-2 shrink-0 rounded-full bg-warning" aria-hidden="true" />
                    <span className="min-w-0 flex-1 leading-snug">{primary.crossTimeCaveat}</span>
                    <SourceInfoPopover source={primary.crossTimeCaveat} compact />
                  </div>
                )}

                {/* H2: Seed, median time, run link, linked change, and non-value counts live behind "See the evidence" */}
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  {valueStatementD6 && (
                    <ValueStatementExportControl d6={valueStatementD6} statement={valueStatement ?? null} />
                  )}
                </div>
                <details data-testid="value-headline-evidence" className="pt-1">
                  <summary
                    data-testid="value-headline-see-evidence"
                    className="inline-flex cursor-pointer list-none items-center gap-1.5 rounded-md border border-border bg-card px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted/50 [&::-webkit-details-marker]:hidden"
                  >
                    <span>See the evidence</span>
                    <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden="true" />
                  </summary>
                  <div className="mt-3 space-y-2 rounded-lg border border-rule bg-background/80 p-3.5 text-xs text-muted-foreground">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                      {primary.sampleBasisLabel && (
                        <span data-testid={`value-headline-sample-basis-${primary.suiteSlug}`}>
                          {primary.sampleBasisLabel}
                        </span>
                      )}
                      {primary.medianTimeLabel && <span>{primary.medianTimeLabel}</span>}
                      <Link
                        to="/evals?view=evals"
                        className="font-medium text-link underline underline-offset-4 hover:opacity-80"
                      >
                        {primary.evalMetaLabel}
                      </Link>
                      {primary.linkedChangeId && (
                        <Link
                          to={`/changes/${encodeURIComponent(primary.linkedChangeId)}`}
                          data-testid={`value-headline-change-${primary.linkedChangeId}`}
                          className="inline-flex items-center rounded border border-border bg-card px-1.5 py-0.5 font-mono text-xs text-link hover:underline"
                        >
                          Linked to change {primary.linkedChangeId}
                        </Link>
                      )}
                    </div>
                    <p data-testid="value-non-value-counts-line">{model.nonValueCountsLine}</p>
                    <AttemptsExplainerBlock
                      testId={`value-headline-attempts-explainer-${primary.suiteSlug}`}
                      compact
                      input={{
                        tasks: primary.tasks,
                        validTrials: primary.validTrials,
                        basePassRate: primary.basePassRate,
                        measuredCiLow: primary.measuredCiLow,
                        measuredCiHigh: primary.measuredCiHigh,
                        measuredMde: primary.measuredMde,
                        margin: primary.margin,
                        cardInformativeTasks: primary.cardInformativeTasks,
                        reasons: primary.reasons,
                        suppressMeasuredEffect: primary.suppressMeasuredEffect,
                      }}
                    />
                    <div>
                      <Link
                        to="/evals?view=evals"
                        className="font-medium text-link underline underline-offset-4 hover:opacity-80"
                      >
                        Open Evaluations
                      </Link>
                    </div>
                  </div>
                </details>
                <UnseededValueSuitesNotice suites={model.unseededSuites} />
              </div>

              {workTypeBars.length > 0 && <WorkTypeBarsPanel bars={workTypeBars} />}
            </div>
          );
        })()
      )}
    </section>
  );
}
