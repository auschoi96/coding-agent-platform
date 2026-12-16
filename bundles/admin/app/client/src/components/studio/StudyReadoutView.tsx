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
import { StudyPairReport } from './StudyPairReport';
import { RunSetups } from './RunSetups';
import { escapeInvisibleChars } from '@/lib/format';
import { formatMetricDelta, formatMetricInterval, formatMetricValue } from '@/lib/metric-cis';
import { shortDigest, verdictToTone } from '@/lib/study-readout';
import {
  COST_UNAVAILABLE_LABEL,
  formatReadoutRunCost,
  studyResultsV1,
  summarizePartialReadoutCosts,
} from '@/lib/use-study-readout';
import type { StudyReadoutRun, StudySpecRevision } from '../../../../shared/study-types';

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
}

function CustomerMetrics({ study, run }: { study: StudySpecRevision; run: StudyReadoutRun }) {
  if (!study.metrics?.length || study.arms_plan?.baseline_only || study.arms_plan?.report_pair) return null;
  const scores = new Map(run.comparisonMetrics?.map((score) => [score.name, score]));
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm tabular-nums" data-testid="study-comparison-metrics">
        <caption className="pb-2 text-left font-medium">Your metrics compared with current</caption>
        <thead className="text-xs text-muted-foreground">
          <tr>
            {['Metric', 'Current', 'Candidate', 'Change', '95% interval for change', 'Shared tasks'].map((label) => (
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
                  {escapeInvisibleChars(metric.name)}
                  <div className="text-xs font-normal text-muted-foreground">
                    {metric.kind === 'gating' ? 'Required' : 'Report only'} ·{' '}
                    {metric.direction === 'lower_is_better' ? 'Lower is better' : 'Higher is better'}
                  </div>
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
                      {formatMetricInterval(score.low, score.high, min, max, unit) ?? 'Unavailable'}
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
  const ev = run.evidence;
  if (
    !ev ||
    ev.revision !== study.revision_num ||
    ['broken', 'incomplete', 'not_tested', 'sandbox_void'].includes(run.verdict.toLowerCase())
  )
    return null;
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
              · 95% interval {points(ev.low)} to {points(ev.high)} points
            </>
          )}
        </p>
      )}
      {ev.arm !== 'current' && <CustomerMetrics study={study} run={run} />}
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
      <a className="text-link underline" href={`/evals?run=${encodeURIComponent(run.runId)}`}>
        Review outcome, harness metrics, custom checks and integrity
      </a>
    </section>
  );
}

export function StudyReadoutView({ study, loadState, busy = false, onRefresh }: StudyReadoutViewProps) {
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
  const results = studyResultsV1(study, loadState);
  const downloadResults = () => {
    if (!results) return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(results, null, 2)], { type: 'application/json' }));
    try {
      const link = document.createElement('a');
      link.href = url;
      link.download = `study-results-r${results.revision}-v1.json`;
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
                <CardTitle className="text-base">
                  Step 10 — Study Readout ({escapeInvisibleChars(study.study_id)} &middot; rev {study.revision_num})
                </CardTitle>
                <Badge variant="outline" className="text-xs font-mono" data-testid="readout-decision-status">
                  {baselineOnly ? 'Current performance' : 'Decision unresolved (partial run summary)'}
                </Badge>
              </div>
              <CardDescription className="text-xs">
                Results for this study’s verified benchmark and scoring plan, with estimated list costs where available.
              </CardDescription>
            </div>
            <div className="flex flex-wrap gap-2">
              {results && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="download-study-results"
                  onClick={downloadResults}
                  disabled={busy}
                >
                  <Download className="mr-1.5 h-3.5 w-3.5" aria-hidden="true" />
                  Download results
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
          <RunSetups study={study} runs={loadState.runs} />
          <div className="flex flex-wrap items-center gap-2 text-xs font-mono text-muted-foreground">
            <span>Runs matched: {loadState.runs.length}</span>
            <span>&middot;</span>
            <span>Value card: {shortDigest(study.value_card_digest)}</span>
            <span>&middot;</span>
            <span>Study lock: {shortDigest(study.study_lock_digest)}</span>
            <span>&middot;</span>
            <span data-testid="partial-readout-total-cost">Estimated list cost: {costSummary.displayLabel}</span>
          </div>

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
                    ·{' '}
                    <a className="underline text-link" href={`/evals?run=${encodeURIComponent(original.runId)}`}>
                      {escapeInvisibleChars(original.runId)}
                    </a>
                    . This is a starting score for the tested work. The accepted baseline stays unchanged.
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
                          <div key={metric.name} className="flex flex-wrap justify-between gap-2">
                            <span>{escapeInvisibleChars(metric.name)}</span>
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
                        <a className="text-link underline" href={`/evals?run=${encodeURIComponent(run.runId)}`}>
                          {run.originalReference ? 'Original reference' : 'Review results'}
                        </a>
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

          {study.purpose_brief?.summary && (
            <h2 className="text-base font-medium">Study goal · {escapeInvisibleChars(study.purpose_brief.summary)}</h2>
          )}
          {loadState.runs.map((run) => (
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
