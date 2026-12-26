// Step 10 — Study Readout view aligned 1:1 with StudyReadoutResponse in shared/study-types.ts.
//
// Renders strictly the 4 server contract states (`unavailable`, `confirmed_empty`, `partial`,
// `query_failed`) plus `loading`. Show observed coverage separately from the
// suite verdict. A task appearing in the trial records does not prove a claim.

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import { AlertTriangle, Download, RefreshCw } from 'lucide-react';
import { StatusBadge } from '@/components/ui';
import { MetricRule } from './BusinessBenchmark';
import { StudyPairReport } from './StudyPairReport';
import { McpNotice, RunSetups, StudyRunLink } from './RunSetups';
import { studioText } from '@/lib/studio-language';
import { escapeInvisibleChars } from '@/lib/format';
import { formatMetricDelta, formatMetricInterval, formatMetricValue } from '@/lib/metric-cis';
import { shortDigest, verdictToTone } from '@/lib/study-readout';
import {
  COST_UNAVAILABLE_LABEL,
  UNVERIFIED_READERS,
  formatReadoutRunCost,
  isZeroWidthTie,
  measurementSummary,
  ontologyUsage,
  startupFailureNote,
  readoutPercent,
  readoutMatchesReaders,
  SDK_EVIDENCE_NOTE,
  setupComparisons,
  studyResultsV1,
  summarizePartialReadoutCosts,
} from '@/lib/use-study-readout';
import type { StudyReadoutRun, StudySpecRevision } from '../../../../shared/study-types';
import type { StudyResultsV1 } from '../../../../shared/study-results';

export type StudyReadoutLoadState =
  | { kind: 'loading' }
  | { kind: 'unavailable'; reason?: string }
  | { kind: 'confirmed_empty' }
  | { kind: 'partial'; runs: StudyReadoutRun[] }
  | { kind: 'query_failed'; error: string; nextAction?: string };

export interface StudyReadoutViewProps {
  study: StudySpecRevision;
  loadState: StudyReadoutLoadState;
  busy?: boolean;
  onRefresh?: () => void;
  guided?: boolean;
  focusRun?: string;
}

const TIE_INTERVAL_NOTE = 'These results cannot support a reliable interval';

function eligibleEvidence(study: StudySpecRevision, run: StudyReadoutRun) {
  return run.evidence?.revision === study.revision_num &&
    !['broken', 'incomplete', 'not_tested', 'sandbox_void'].includes(run.verdict.toLowerCase())
    ? run.evidence
    : undefined;
}

function CustomerMetrics({ study, run }: { study: StudySpecRevision; run: StudyReadoutRun }) {
  if (!study.metrics?.length || study.arms_plan?.baseline_only || study.arms_plan?.report_pair) return null;
  const scores = new Map(run.comparisonMetrics?.map((score) => [score.name, score]));
  const setups = run.observedSetup?.readerPairRevision ? ['Current data', 'Modeled data'] : ['Current', 'Candidate'];
  const declines = study.metrics.filter((metric) => {
    const score = scores.get(metric.name);
    if (!score) return false;
    return metric.direction === 'higher_is_better' ? score.delta < 0 : score.delta > 0;
  });
  return (
    <div className="min-w-0 overflow-x-auto">
      <table className="w-full min-w-[560px] text-left text-sm tabular-nums" data-testid="study-comparison-metrics">
        <caption className="pb-2 text-left font-medium">
          Your metrics compared with current · {escapeInvisibleChars(run.evidence!.arm)}
          <span className="block text-xs font-normal text-muted-foreground">{escapeInvisibleChars(run.runId)}</span>
          {declines.length > 0 && (
            <span className="mt-2 block rounded-md border border-warning-line bg-warning-subtle px-3 py-2 text-xs font-normal text-warning-foreground">
              Check the trade-off · {declines.map((m) => escapeInvisibleChars(m.name.replaceAll('_', ' '))).join(', ')}.{' '}
              The observed change went against your preferred direction. Review the intervals and counts before
              deciding.
            </span>
          )}
        </caption>
        <thead className="text-xs text-muted-foreground">
          <tr>
            {['Metric', ...setups, 'Change', '95% interval for change', 'Shared tasks'].map((label) => (
              <th key={label} scope="col" className="px-2 py-1 font-medium">
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {study.metrics.map((metric) => {
            const score = scores.get(metric.name);
            const [min, max] = metric.range;
            const unit = metric.unit;
            return (
              <tr key={metric.name} className="border-t border-border">
                <th scope="row" className="px-2 py-2 font-medium">
                  <span title={escapeInvisibleChars(metric.name)}>
                    {escapeInvisibleChars(metric.name.replaceAll('_', ' '))}
                  </span>
                  <MetricRule metric={metric} />
                </th>
                {score ? (
                  <>
                    <td className="px-2 py-2">
                      {formatMetricValue(score.baselineMean, min, max, unit)}
                      <div className="text-xs text-muted-foreground">
                        {score.baselineTrials} {score.baselineTrials === 1 ? 'trial' : 'trials'}
                      </div>
                    </td>
                    <td className="px-2 py-2">
                      {formatMetricValue(score.candidateMean, min, max, unit)}
                      <div className="text-xs text-muted-foreground">
                        {score.candidateTrials} {score.candidateTrials === 1 ? 'trial' : 'trials'}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-2 py-2">{formatMetricDelta(score.delta, min, max, unit)}</td>
                    <td className="whitespace-nowrap px-2 py-2">
                      {isZeroWidthTie(score)
                        ? 'Too narrow to interpret'
                        : (formatMetricInterval(score.low, score.high, min, max, unit) ?? 'Unavailable')}
                    </td>
                    <td className="px-2 py-2">{score.tasks}</td>
                  </>
                ) : (
                  <td colSpan={5} className="px-2 py-2 text-muted-foreground">
                    Comparison unavailable{unit && ` (${escapeInvisibleChars(unit)})`}
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mt-1 text-xs text-muted-foreground">
        Each shared task counts equally. Trial counts include all observations for each metric. Change is candidate
        minus current.
      </p>
    </div>
  );
}

function ClaimCoverage({ study, run }: { study: StudySpecRevision; run: StudyReadoutRun }) {
  const ev = eligibleEvidence(study, run);
  if (!ev) return null;
  const matrix = study.claims_matrix?.rows ?? [];
  const claims = study.value_card?.claims ?? [];
  const points = (v: number) => `${v > 0 ? '+' : ''}${(v * 100).toFixed(1)}`;
  const percent = (v: number) => `${(v * 100).toFixed(1)}%`;
  return (
    <section data-testid="claim-coverage" className="space-y-3 rounded-lg border border-border p-4 text-sm">
      <h3 className="font-medium">
        {escapeInvisibleChars(ev.arm)} · {escapeInvisibleChars(run.runId)}
      </h3>
      {ev.unpinned && (
        <p className="text-warning-foreground">
          Unpinned dependencies. This run cannot establish the effect of a specific SDK release.
        </p>
      )}
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">What ran</summary>
        <p className="break-all">Runtime configuration · {ev.runtimeDigest ?? 'Identity unavailable'}</p>
        {ev.requirementsDigest && <p className="break-all">Pinned requirements · {ev.requirementsDigest}</p>}
        {ev.configDigest && <p className="break-all">Agent configuration · {ev.configDigest}</p>}
        {ev.wheelhouseDigest && <p className="break-all">Wheelhouse · {ev.wheelhouseDigest}</p>}
        <p className="break-all">Benchmark · {ev.suiteDigest}</p>
      </details>
      {ev.passRate !== null && (
        <p>
          Suite pass rate {percent(ev.passRate)}
          {ev.baselineRate !== null && ev.arm !== 'current' && <> against {percent(ev.baselineRate)} for current</>}
          {ev.delta !== null && ev.arm !== 'current' && <> · {points(ev.delta)} percentage points</>}
          {ev.low !== null && ev.high !== null && ev.arm !== 'current' && (
            <>
              {' '}
              · {isZeroWidthTie(ev) ? TIE_INTERVAL_NOTE : `95% interval ${points(ev.low)} to ${points(ev.high)} points`}
            </>
          )}
        </p>
      )}
      {claims.map((claim) => {
        const tasks = matrix.filter((row) => row.claims_covered.includes(claim.claim_id));
        const checks = tasks.map((task) => {
          const observed = ev.tasks.filter((t) => t.name === task.task_slug || t.name.endsWith('/' + task.task_slug));
          const single = observed.length === 1 ? observed[0] : undefined;
          const expected = [
            ...new Set([
              ...task.report_only_metrics,
              ...(task.required_metrics ?? (study.metrics ?? []).filter((m) => m.kind === 'gating').map((m) => m.name)),
            ]),
          ];
          const missing = expected.filter((key) => !single?.metrics.includes(key));
          return { task, observed, single, missing };
        });
        const found = checks.filter((c) => c.single).length;
        return (
          <details key={claim.claim_id} className="border-t border-border pt-2">
            <summary className="cursor-pointer">
              <span className="font-medium">{escapeInvisibleChars(claim.claim_text)}</span>
              <span className="ml-2 text-xs text-muted-foreground">
                {found} of {tasks.length} planned tasks observed
                {checks.some((c) => c.single && c.missing.length > 0) && ' · Missing metric evidence'}
              </span>
            </summary>
            <p className="mt-2 text-xs">Acceptance evidence · {escapeInvisibleChars(claim.ground_truth_ref)}</p>
            <p className="text-xs">Failure condition · {escapeInvisibleChars(claim.falsifier_rule)}</p>
            <ul className="mt-2 space-y-2 text-xs">
              {checks.map(({ task, single, observed, missing }) => (
                <li key={task.task_slug}>
                  <strong>{escapeInvisibleChars(task.task_slug)}</strong> ·{' '}
                  {single
                    ? 'Observed'
                    : observed.length
                      ? 'Multiple task identities, review required'
                      : 'No matching valid trial'}
                  <p>{escapeInvisibleChars(task.gating_reward_rule)}</p>
                  {single && (
                    <>
                      <p>
                        Recorded metrics ·{' '}
                        {single.metrics.length ? single.metrics.map(escapeInvisibleChars).join(', ') : 'None'}
                      </p>
                      {missing.length > 0 && (
                        <p className="text-warning-foreground">
                          Missing · {missing.map(escapeInvisibleChars).join(', ')}
                        </p>
                      )}
                      <p className="font-mono text-muted-foreground">
                        {escapeInvisibleChars(single.name)} · {escapeInvisibleChars(single.checksum.slice(0, 12))}
                      </p>
                    </>
                  )}
                </li>
              ))}
            </ul>
          </details>
        );
      })}
      <p className="text-xs text-muted-foreground">
        Coverage shows which tasks produced valid trial records. The suite verdict alone cannot establish each claim.
      </p>
      <StudyRunLink runId={run.runId}>Review outcome, harness metrics, custom checks and integrity</StudyRunLink>
    </section>
  );
}

type Outcome = NonNullable<StudyResultsV1['businessOutcome']>;

// Only the aggregate projection is suitable for the downloaded report.
function outcomeLines(result: Outcome) {
  const { primaryCases, otherCases, targetPercent, deltaPoints, higher, lower, tied } = result;
  const score = (label: string, value: Outcome['current']) => {
    const { modelCostPerAcceptanceUsd: cost, meetsTarget } = value;
    const target =
      targetPercent == null || meetsTarget == null ? '' : meetsTarget ? ' · Target met' : ' · Below target';
    const price = cost == null ? 'unavailable' : '$' + cost.toLocaleString('en-US', { maximumSignificantDigits: 4 });
    return `${label} · ${readoutPercent(value.rate)} · ${value.accepted} of ${value.attempts} attempts accepted${target} · Recorded model cost per acceptance · ${price}`;
  };
  const lines = [score('Current', result.current)];
  if (result.candidate) {
    lines.push(score('Candidate', result.candidate));
    if (deltaPoints != null)
      lines.push(`Candidate minus current · ${deltaPoints > 0 ? '+' : ''}${deltaPoints.toFixed(1)} percentage points`);
    if (higher != null && lower != null && tied != null)
      lines.push(`Primary cases · ${higher} higher · ${lower} lower · ${tied} tied`);
  }
  if (targetPercent != null)
    lines.push(`Your target · ${targetPercent}%. Meeting it does not change the accepted baseline.`);
  lines.push(
    `Work item · ${escapeInvisibleChars(result.unit)} · ${primaryCases} primary ${primaryCases === 1 ? 'case' : 'cases'} · ${otherCases} other ${otherCases === 1 ? 'case' : 'cases'} excluded`,
    'An attempt counts as accepted when all required checks pass. Each primary case has equal weight across its full set of attempts.'
  );
  return lines;
}

function textReport(
  summary: string,
  results: StudyResultsV1,
  comparisons: ReturnType<typeof setupComparisons>,
  active: ReturnType<typeof setupComparisons>[number] | undefined
) {
  const notice = active?.mcp && active.mcp.status !== 'called' ? active.mcp : undefined;
  const lines = [
    `Study results · Revision ${results.revision}`,
    '',
    ...(results.businessOutcome
      ? [escapeInvisibleChars(results.businessOutcome.measure), ...outcomeLines(results.businessOutcome), '']
      : []),
    summary,
    ...(results.readerComparison ? [results.readerComparison] : []),
    ...(notice ? [notice.guidance] : []),
    '',
    'This report covers recorded measurement runs for this revision. Costs are estimated list prices in USD.',
    'A tool call alone cannot establish a completed response or its provider. No baseline was changed by this report.',
  ];
  const show = (n: number | null) => (n === null ? 'unavailable' : String(n));
  for (const run of results.runs) {
    lines.push(
      '',
      `${run.runId} · ${run.verdict?.replaceAll('_', ' ') ?? 'verdict unavailable'} · Estimated cost ${show(run.costUsd)}`
    );
    const setup = run.observedSetup;
    if (setup) {
      if (run.dataSetup) lines.push(run.dataSetup);
      lines.push(
        `${setup.harness ?? 'Agent unknown'} · ${setup.trials} trials · Observed models · ${setup.destinationModels.join(', ') || 'unverified'}`,
        `The gateway verified model routing in ${setup.gatewayVerifiedTrials} of ${setup.trials} trials.`
      );
      lines.push(
        `Configured tool services · ${setup.mcpServers === null ? 'unknown' : setup.mcpServers.join(', ') || 'none'}`
      );
      if (setup.sdkPackage)
        lines.push(`SDK configured · ${setup.sdkPackage}`, `Runtime image digest · ${setup.runtimeImageDigest}`);
      if (setup.absentSdkPackage) lines.push(`Control · SDK absence check configured for ${setup.absentSdkPackage}`);
      if (setup.sdkPackage || setup.absentSdkPackage) lines.push(SDK_EVIDENCE_NOTE);
      if (setup.startupFailure) lines.push(startupFailureNote(setup));
      else if (setup.ontologyReadOnly) {
        lines.push('Unity Ontology read-only access configured via Genie One MCP.', ontologyUsage(setup));
        if (!run.mcpInterpretation && !run.dataSetup) lines.push('These records do not confirm a Genie answer.');
      }
      if (setup.mcpUsage)
        lines.push(
          `Across all servers, MCP calls recorded in ${setup.mcpUsage.usedTrials} of ${setup.mcpUsage.knownTrials} trials with tool records.`
        );
      if (run.mcpInterpretation && (!notice || run.currentRunId !== active?.id))
        lines.push(run.mcpInterpretation.summary, run.mcpInterpretation.guidance);
    }
    if (run.originalReference) lines.push('Original reference. The accepted baseline is separate.');
    if (run.referenceAfterExclusion)
      lines.push('Earliest eligible result. Earlier evidence is unavailable or ineligible.');
    if (run.evidence) {
      const { observedTasks, passRate, baselineRate, delta, low, high } = run.evidence;
      lines.push(
        `${observedTasks} observed ${observedTasks === 1 ? 'task' : 'tasks'} · Mean task pass rate ${passRate === null ? 'unavailable' : readoutPercent(passRate)}.`
      );
      if (baselineRate !== null && delta !== null && run.currentRunId) {
        const interval =
          low === null || high === null
            ? '95% interval unavailable'
            : isZeroWidthTie(run.evidence)
              ? TIE_INTERVAL_NOTE
              : `95% interval ${(low * 100).toFixed(1)} to ${(high * 100).toFixed(1)} points`;
        lines.push(
          `Against ${run.currentRunId} (${readoutPercent(baselineRate)}) · Change ${(100 * delta).toFixed(1)} percentage points · ${interval}.`
        );
        const tieNote = comparisons.find(
          (c) => c.id === run.currentRunId && c.comparison?.runId === run.runId
        )?.tieNote;
        if (tieNote) lines.push(tieNote);
      }
    } else if (
      setup?.noPriorBaseline &&
      comparisons.some((c) => c.readers === 'paired' && c.current?.runId === run.runId && c.paired)
    ) {
      lines.push(
        'The rates come from the matched comparison. The current run has an incomplete standalone verdict because it has no prior baseline.'
      );
    } else lines.push('No verified score available.');
    if (run.pair)
      lines.push(
        `Direct comparison of ${run.pair.referenceRun} and ${run.pair.candidateRun} · ${run.pair.verdict} across ${run.pair.tasks} matched tasks.`
      );
    for (const m of run.referenceMetrics ?? [])
      lines.push(`${m.name} · ${show(m.mean)} (${show(m.observed)} of ${show(m.eligible)} eligible trials).`);
    for (const m of run.comparisonMetrics ?? run.pair?.metrics ?? []) {
      const interval =
        m.low === null || m.high === null
          ? 'unavailable'
          : isZeroWidthTie(m)
            ? 'too narrow to interpret'
            : `${m.low} to ${m.high}`;
      lines.push(
        `${m.name} · ${show(m.baselineMean)} to ${show(m.candidateMean)} · Difference ${show(m.delta)} · 95% interval ${interval} · Shared tasks ${show(m.tasks)}.`
      );
    }
  }
  return lines.join('\n');
}

export function StudyReadoutView({
  study,
  loadState: received,
  busy = false,
  onRefresh,
  guided = false,
  focusRun,
}: StudyReadoutViewProps) {
  const loadState: StudyReadoutLoadState =
    received.kind === 'partial' && !readoutMatchesReaders(study, received.runs)
      ? { kind: 'unavailable', reason: UNVERIFIED_READERS }
      : received;
  if (guided && loadState.kind !== 'partial') {
    const failed = loadState.kind === 'query_failed';
    const message =
      loadState.kind === 'loading'
        ? 'Checking scores and setup details…'
        : loadState.kind === 'confirmed_empty'
          ? 'No results match this version yet.'
          : failed
            ? 'I couldn’t load the results. ' + studioText(loadState.error)
            : studioText(loadState.reason ?? 'I can’t access results for this study.');
    return (
      <section className="space-y-2 text-sm" data-readout-state={loadState.kind}>
        <p role={failed ? 'alert' : 'status'}>{escapeInvisibleChars(message)}</p>
        {loadState.kind === 'loading' ? (
          <Skeleton className="h-12 w-full" />
        ) : (
          onRefresh && (
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onRefresh}>
              Check again
            </Button>
          )
        )}
      </section>
    );
  }
  if (loadState.kind === 'loading') {
    return (
      <Card data-testid="study-readout-loading" data-readout-state="loading">
        <CardHeader>
          <CardTitle className="text-base">Step 10 — Study Readout</CardTitle>
          <CardDescription>
            Loading matched study run summaries, gate verdicts, and estimated list costs…
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-28 w-full" />
        </CardContent>
      </Card>
    );
  }

  if (loadState.kind === 'query_failed') {
    return (
      <Card data-testid="study-readout-query-failed" data-readout-state="query_failed">
        <CardHeader>
          <CardTitle className="text-base">Step 10 — Study Readout Query Failed</CardTitle>
          <CardDescription>
            The evaluation results query failed. Query errors are never shown as an empty readout.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Alert variant="destructive">
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            <AlertTitle>Unable to query Step 10 study readout</AlertTitle>
            <AlertDescription className="space-y-1 text-xs">
              <div>{escapeInvisibleChars(loadState.error)}</div>
              {loadState.nextAction && (
                <div className="text-muted-foreground">{escapeInvisibleChars(loadState.nextAction)}</div>
              )}
            </AlertDescription>
          </Alert>
          {onRefresh && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="study-readout-retry-btn"
              onClick={onRefresh}
              disabled={busy}
            >
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              Retry query
            </Button>
          )}
        </CardContent>
      </Card>
    );
  }

  if (loadState.kind === 'unavailable') {
    return (
      <Card data-testid="study-readout-unavailable" data-readout-state="unavailable">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-base">Step 10 readout unavailable</CardTitle>
              <CardDescription>
                {escapeInvisibleChars(loadState.reason ?? 'Study Studio is not connected to evaluation results.')}
              </CardDescription>
            </div>
            {onRefresh && (
              <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={busy}>
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                Refresh
              </Button>
            )}
          </div>
        </CardHeader>
      </Card>
    );
  }

  if (loadState.kind === 'confirmed_empty') {
    return (
      <Card data-testid="study-readout-confirmed-empty" data-readout-state="confirmed_empty">
        <CardHeader>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <CardTitle className="text-base">Step 10 — Study Readout (Confirmed Empty)</CardTitle>
              <CardDescription>
                Query succeeded for locked study {escapeInvisibleChars(study.study_id)} (rev {study.revision_num}) with
                zero matched evaluation runs.
              </CardDescription>
            </div>
            {onRefresh && (
              <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={busy}>
                <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                Refresh
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-2 text-xs text-muted-foreground">
          <div className="rounded border border-border bg-muted/20 p-3">
            No evaluation runs matched this study&apos;s locked identity yet
            {study.study_lock_digest ? ` (study lock ${shortDigest(study.study_lock_digest)})` : ''}. Decision remains
            unresolved until matched study runs complete.
          </div>
        </CardContent>
      </Card>
    );
  }

  const costSummary = summarizePartialReadoutCosts(loadState.runs);
  const pilot = study.claims_matrix?.measurement_mode === 'pilot';
  const summary = guided || pilot ? measurementSummary(study, loadState.runs, focusRun) : '';
  const ordered = focusRun
    ? [...loadState.runs].sort((a, b) => Number(b.comparison === focusRun) - Number(a.comparison === focusRun))
    : loadState.runs;
  // The shared projection describes the first measurement. Keep it aligned with the selected run.
  const projected = studyResultsV1(study, { kind: 'partial', runs: ordered });
  const results =
    focusRun && ordered[0]?.comparison !== focusRun && projected?.businessOutcome
      ? { ...projected, businessOutcome: undefined }
      : projected;
  const outcome = results?.businessOutcome;
  const design = study.value_card?.business_outcome;
  const comparisons = setupComparisons(study, ordered);
  const active = focusRun ? comparisons.find((c) => c.id === focusRun) : comparisons[0];
  const downloadResults = (asText = false) => {
    if (!results) return;
    const url = URL.createObjectURL(
      new Blob([asText ? textReport(summary, results, comparisons, active) : JSON.stringify(results, null, 2)], {
        type: asText ? 'text/plain;charset=utf-8' : 'application/json',
      })
    );
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = `study-results-r${results.revision}-v1.${asText ? 'txt' : 'json'}`;
      link.click();
    } finally {
      window.setTimeout(() => URL.revokeObjectURL(url), 0);
    }
  };
  const baselineOnly = study.arms_plan?.baseline_only === true;
  const original = baselineOnly
    ? loadState.runs.find(
        (r) =>
          (r.originalReference || r.referenceAfterExclusion) &&
          r.evidence?.arm === 'current' &&
          r.evidence.revision === study.revision_num &&
          r.evidence.passRate !== null
      )
    : undefined;
  const outOfScope = study.purpose_brief?.out_of_scope ?? [];

  return (
    <div data-testid="study-readout-partial" data-readout-state="partial" className="space-y-4">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="text-base [overflow-wrap:anywhere]">
                  {guided ? (
                    summary
                  ) : (
                    <>
                      Step 10 — Study Readout ({escapeInvisibleChars(study.study_id)} &middot; rev {study.revision_num})
                    </>
                  )}
                </CardTitle>
                <Badge variant="outline" className="text-xs font-mono" data-testid="readout-decision-status">
                  {pilot
                    ? 'Descriptive first readout'
                    : baselineOnly
                      ? 'Current performance'
                      : guided
                        ? 'For your review'
                        : 'Decision unresolved (partial run summary)'}
                </Badge>
              </div>
              <CardDescription className="text-xs">
                {pilot && !guided ? (
                  summary
                ) : guided ? (
                  <>
                    Based on recorded results for version {study.revision_num}. Review the checks and coverage before
                    drawing a conclusion.
                  </>
                ) : (
                  'Results for this study’s verified benchmark and scoring plan, with estimated list costs where available.'
                )}
              </CardDescription>
            </div>
            <div className="flex flex-wrap gap-2">
              {guided && results && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="download-study-report"
                  onClick={() => downloadResults(true)}
                  disabled={busy}
                >
                  Download report
                </Button>
              )}
              {results && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="download-study-results"
                  onClick={() => downloadResults()}
                  disabled={busy}
                >
                  <Download className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  {guided ? 'Download JSON' : 'Download results'}
                </Button>
              )}
              {onRefresh && (
                <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={busy}>
                  <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                  Refresh
                </Button>
              )}
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          {outcome && (
            <section
              aria-label="Business outcome"
              className="space-y-1 rounded-lg border border-border bg-card p-4 text-sm [overflow-wrap:anywhere]"
            >
              {design && <p>Delivery decision · {escapeInvisibleChars(design.decision)}</p>}
              <h2 className="text-base font-semibold">{escapeInvisibleChars(outcome.measure)}</h2>
              {outcomeLines(outcome).map((line) => (
                <p key={line} className="tabular-nums">
                  {line}
                </p>
              ))}
              {design && (
                <>
                  <p>Must not regress · {escapeInvisibleChars(design.guardrail)}</p>
                  <p>Evidence still needed · {escapeInvisibleChars(design.evidence_needed)}</p>
                </>
              )}
            </section>
          )}
          <McpNotice mcp={active?.mcp} inHeadline={guided} />
          {study.purpose_brief?.summary && (
            <h2 className="text-base font-medium">Study goal · {escapeInvisibleChars(study.purpose_brief.summary)}</h2>
          )}
          {ordered.map((run) => {
            const ev = eligibleEvidence(study, run);
            return ev && ev.arm !== 'current' ? <CustomerMetrics key={run.runId} study={study} run={run} /> : null;
          })}
          {!guided && (
            <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-muted-foreground">
              <span>Runs matched: {loadState.runs.length}</span>
              <span>&middot;</span>
              <span>Value card: {shortDigest(study.value_card_digest)}</span>
              <span>&middot;</span>
              <span>Study lock: {shortDigest(study.study_lock_digest)}</span>
              <span>&middot;</span>
              <span data-testid="partial-readout-total-cost">Estimated list cost: {costSummary.displayLabel}</span>
            </div>
          )}

          {baselineOnly && (
            <section data-testid="baseline-summary" className="space-y-2 rounded-lg border border-border p-4">
              {original?.evidence?.passRate != null ? (
                <>
                  <h3 className="font-semibold">
                    {original.referenceAfterExclusion ? 'Earliest eligible measurement' : 'First valid measurement'} ·{' '}
                    {(original.evidence.passRate * 100).toFixed(1)}% mean task pass rate
                  </h3>
                  <p className="text-sm">
                    {original.referenceAfterExclusion
                      ? 'Earliest eligible result'
                      : 'Original reference for this study'}{' '}
                    · <StudyRunLink runId={original.runId}>{escapeInvisibleChars(original.runId)}</StudyRunLink>. This
                    is a starting score for the tested work. The accepted baseline stays unchanged.
                  </p>
                  {original.referenceAfterExclusion && (
                    <p role="status" className="text-sm text-warning-foreground">
                      An earlier run is unavailable or no longer eligible. Review its status before using this result as
                      a reference.
                    </p>
                  )}
                  {Boolean(study.metrics?.length) && (
                    <div className="space-y-1 rounded-md bg-muted/40 p-3 text-sm">
                      <h4 className="font-medium">Your metrics on this run</h4>
                      {study.metrics?.map((metric) => {
                        const score = original.referenceMetrics?.find((m) => m.name === metric.name);
                        return (
                          <div
                            key={metric.name}
                            className="flex flex-wrap justify-between gap-x-3 gap-y-1 border-t border-rule py-2 [overflow-wrap:anywhere]"
                          >
                            <div className="min-w-0">
                              <span title={escapeInvisibleChars(metric.name)} className="font-medium">
                                {escapeInvisibleChars(metric.name.replaceAll('_', ' '))}
                              </span>
                              <MetricRule metric={metric} />
                            </div>
                            <span className="tabular-nums">
                              {score ? (
                                <>
                                  {score.mean.toLocaleString('en-US', { maximumSignificantDigits: 5 })}
                                  {metric.unit && ' ' + escapeInvisibleChars(metric.unit)} · {score.observed}/
                                  {score.eligible} eligible trials
                                  {score.observed < score.eligible && ' · partial coverage'}
                                </>
                              ) : (
                                'Verified score unavailable'
                              )}
                            </span>
                          </div>
                        );
                      })}
                      <p className="text-xs text-muted-foreground">
                        Each score averages the observed trials. Review individual failures before deciding whether a
                        requirement was met.
                      </p>
                    </div>
                  )}
                  <p className="text-sm text-muted-foreground">
                    Review the task results and your custom checks. For a later comparison, reuse the setup and keep the
                    tasks and scoring definitions consistent.
                  </p>
                </>
              ) : (
                <p>
                  No verified starting score is available. Review run status and evidence before using a result as a
                  reference.
                </p>
              )}
            </section>
          )}

          {study.arms_plan?.report_pair && <StudyPairReport plan={study.arms_plan.report_pair} runs={loadState.runs} />}

          <RunSetups comparisons={comparisons} guided={guided} focusRun={focusRun} />
          {costSummary.unknownCount > 0 && (
            <Alert data-testid="partial-readout-unpriced-note">
              <AlertTriangle className="h-4 w-4" aria-hidden="true" />
              <AlertTitle className="text-xs">{COST_UNAVAILABLE_LABEL}</AlertTitle>
              <AlertDescription className="text-xs">
                {costSummary.unknownCount} matched {costSummary.unknownCount === 1 ? 'run has' : 'runs have'} no
                complete estimated list cost (missing pricing or incomplete trial attribution). Missing cost is never
                shown as $0.
              </AlertDescription>
            </Alert>
          )}

          <details open={!guided} className="space-y-3">
            <summary className={guided ? 'cursor-pointer text-sm' : 'hidden'}>
              Run history and estimated costs · {costSummary.displayLabel}
            </summary>
            <Table data-testid="partial-readout-runs-table">
              <TableHeader>
                <TableRow>
                  <TableHead className="text-xs">Run ID</TableHead>
                  <TableHead className="text-xs">{baselineOnly ? 'Mean task pass rate' : 'Comparison'}</TableHead>
                  <TableHead className="text-xs">{baselineOnly ? 'Run status' : 'Verdict'}</TableHead>
                  <TableHead className="text-right text-xs">Estimated List Cost</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {loadState.runs.map((run) => {
                  const cost = formatReadoutRunCost(run.costUsd);
                  return (
                    <TableRow key={`${run.runId}:${run.comparison}`} data-testid="partial-readout-run-row">
                      <TableCell className="font-mono text-xs">{escapeInvisibleChars(run.runId)}</TableCell>
                      <TableCell className="text-xs">
                        {baselineOnly
                          ? run.evidence?.passRate != null
                            ? `${(run.evidence.passRate * 100).toFixed(1)}%`
                            : 'Unavailable'
                          : escapeInvisibleChars(run.comparison)}
                      </TableCell>
                      <TableCell className="text-xs">
                        {baselineOnly && run.evidence?.passRate != null ? (
                          <StudyRunLink runId={run.runId}>
                            {run.originalReference ? 'Original reference' : 'Review results'}
                          </StudyRunLink>
                        ) : (
                          <>
                            <StatusBadge tone={verdictToTone(run.verdict)}>
                              {escapeInvisibleChars(run.verdict)}
                            </StatusBadge>
                            {!baselineOnly &&
                              !study.arms_plan?.report_pair &&
                              Boolean(study.metrics?.length) &&
                              !run.evidence && <div className="text-muted-foreground">Metric evidence unavailable</div>}
                          </>
                        )}
                      </TableCell>
                      <TableCell
                        className="text-right font-mono text-xs"
                        data-testid="partial-readout-run-cost"
                        data-cost-unknown={cost.isUnknown ? 'true' : 'false'}
                      >
                        {cost.isUnknown ? (
                          <Badge variant="outline" className="font-mono text-[10px]">
                            {COST_UNAVAILABLE_LABEL}
                          </Badge>
                        ) : (
                          cost.label
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </details>

          {ordered.map((run) => (
            <ClaimCoverage key={JSON.stringify([run.runId, run.comparison])} study={study} run={run} />
          ))}
          <div className="space-y-1 text-xs text-muted-foreground" data-testid="partial-readout-caveats">
            <div>
              <span className="font-semibold text-foreground">Scope caveat:</span>{' '}
              {escapeInvisibleChars(
                study.value_card?.non_productivity_caveat ??
                  'Measures deterministic workspace task pass rate and estimated list token cost only.'
              )}
            </div>
            {outOfScope.length > 0 && (
              <div>
                <span className="font-semibold text-foreground">Confounders / out of scope:</span>{' '}
                {outOfScope.map((item) => escapeInvisibleChars(item)).join('; ')}
              </div>
            )}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
