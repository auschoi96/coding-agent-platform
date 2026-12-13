import { useMemo, useState } from 'react';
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
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Label,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@databricks/appkit-ui/react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ExternalLink as ExternalLinkIcon,
  FileText,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { StatusBadge } from '@/components/ui';
import { escapeInvisibleChars } from '@/lib/format';
import {
  METRIC_CI_MULTIPLICITY_NOTE,
  formatMetricDelta,
  formatMetricInterval,
  formatMetricValue,
  type GateMetricCiRow,
} from '@/lib/metric-cis';
import {
  buildStudyValueBriefMarkdown,
  effectiveArmPriceStatus,
  evaluatePlanDigestCheck,
  formatDeltaPointsWithCi,
  formatDispatchSummary,
  formatMedianWallClock,
  formatPassRatePct,
  formatRawTokenCounts,
  formatSettledCostUsd,
  partitionMetricRows,
  sanitizeReviewQueueUrl,
  shortDigest,
  summarizeArmModelCosts,
  summarizeStudyTotalCost,
  summarizeWebFetchFlags,
  verdictToTone,
  type StudyReadoutPayload,
} from '@/lib/study-readout';
import { KNOWN_ANSWER_HONESTY_CAVEAT, formatTrustPct, selectLatestCalibrationReceipt } from '@/lib/trust-check';
import type { StudySpecRevision } from '../../../../shared/study-types';

export type StudyReadoutLoadState =
  | { kind: 'loading' }
  | { kind: 'unavailable' }
  | { kind: 'error'; error: string; nextAction?: string }
  | { kind: 'empty'; reason?: string }
  | { kind: 'ready'; payload: StudyReadoutPayload };

export interface StudyReadoutViewProps {
  study: StudySpecRevision;
  loadState: StudyReadoutLoadState;
  busy?: boolean;
  initialBriefNotes?: string;
  onRefresh?: () => void;
  onOpenCompare?: (runId: string) => void;
  onExportMarkdown?: (markdown: string, filename: string) => void;
}

function MetricTableSection({
  testId,
  title,
  subtitle,
  rows,
}: {
  testId: string;
  title: string;
  subtitle: string;
  rows: ReadonlyArray<GateMetricCiRow>;
}) {
  return (
    <div data-testid={testId} className="space-y-2 rounded-lg border border-border bg-card/60 p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div className="text-xs font-semibold text-foreground">{title}</div>
        <div className="text-[11px] text-muted-foreground">{subtitle}</div>
      </div>
      {rows.length === 0 ? (
        <div className="text-xs text-muted-foreground">No metrics recorded in this section.</div>
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="text-xs">Metric</TableHead>
              <TableHead className="text-xs">Arm</TableHead>
              <TableHead className="text-right text-xs">Baseline</TableHead>
              <TableHead className="text-right text-xs">Arm Mean</TableHead>
              <TableHead className="text-right text-xs">Delta</TableHead>
              <TableHead className="text-right text-xs">95% CI</TableHead>
              <TableHead className="text-xs">Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow key={`${row.run_id}:${row.arm ?? 'cand'}:${row.metric_name}`}>
                <TableCell className="font-mono text-xs">{escapeInvisibleChars(row.metric_name)}</TableCell>
                <TableCell className="text-xs">{escapeInvisibleChars(row.arm ?? 'candidate')}</TableCell>
                <TableCell className="text-right font-mono text-xs">
                  {formatMetricValue(row.baseline_mean, row.range_min, row.range_max, row.unit) ?? '—'}
                </TableCell>
                <TableCell className="text-right font-mono text-xs">
                  {formatMetricValue(row.arm_mean, row.range_min, row.range_max, row.unit) ?? '—'}
                </TableCell>
                <TableCell className="text-right font-mono text-xs">
                  {formatMetricDelta(row.delta, row.range_min, row.range_max, row.unit) ?? '—'}
                </TableCell>
                <TableCell className="text-right font-mono text-xs">
                  {formatMetricInterval(row.ci_low, row.ci_high, row.range_min, row.range_max, row.unit) ?? '—'}
                </TableCell>
                <TableCell className="text-xs">
                  <Badge variant="outline" className="text-[10px]">
                    {escapeInvisibleChars(row.ci_status)}
                  </Badge>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </div>
  );
}

export function StudyReadoutView({
  study,
  loadState,
  busy = false,
  initialBriefNotes = '',
  onRefresh,
  onOpenCompare,
  onExportMarkdown,
}: StudyReadoutViewProps) {
  const [briefNotes, setBriefNotes] = useState(initialBriefNotes);
  const [exportNotice, setExportNotice] = useState<string | null>(null);

  const readyPayload = loadState.kind === 'ready' ? loadState.payload : null;

  const exportOutcome = useMemo(() => {
    if (!readyPayload) return null;
    return buildStudyValueBriefMarkdown(study, readyPayload, briefNotes);
  }, [study, readyPayload, briefNotes]);

  if (loadState.kind === 'loading') {
    return (
      <Card data-testid="study-readout-loading">
        <CardHeader>
          <CardTitle className="text-base">Step 10 — Four-Layer Value Study Readout</CardTitle>
          <CardDescription>
            Loading locked study verdict, deterministic metrics, trust audit, and settled costs…
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Skeleton className="h-14 w-full" />
          <Skeleton className="h-28 w-full" />
          <Skeleton className="h-28 w-full" />
        </CardContent>
      </Card>
    );
  }

  if (loadState.kind === 'error') {
    return (
      <Card data-testid="study-readout-error">
        <CardHeader>
          <CardTitle className="text-base">Step 10 — Four-Layer Value Study Readout</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <Alert variant="destructive">
            <AlertTitle>Unable to load Step 10 study readout</AlertTitle>
            <AlertDescription className="space-y-1 text-xs">
              <div>{loadState.error}</div>
              {loadState.nextAction && <div className="text-muted-foreground">{loadState.nextAction}</div>}
            </AlertDescription>
          </Alert>
          {onRefresh && (
            <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={busy}>
              <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
              Retry
            </Button>
          )}
        </CardContent>
      </Card>
    );
  }

  if (loadState.kind === 'unavailable') {
    return (
      <Card data-testid="study-readout-unavailable">
        <CardHeader>
          <CardTitle className="text-base">Step 10 readout unavailable</CardTitle>
          <CardDescription>Study Studio is not connected to evaluation results.</CardDescription>
        </CardHeader>
      </Card>
    );
  }

  if (loadState.kind === 'empty') {
    return (
      <Card data-testid="study-readout-empty">
        <CardHeader>
          <CardTitle className="text-base">Step 10 — Four-Layer Value Study Readout</CardTitle>
          <CardDescription>
            Pre-registered verdict, deterministic metrics, calibration audit, and settled cost summary.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Empty>
            <EmptyHeader>
              <EmptyTitle>No completed Step 9 evaluation run yet</EmptyTitle>
              <EmptyDescription>
                {loadState.reason ??
                  'Complete Step 8 Trust Check and run Step 9 to populate the Four-Layer Value Study Readout.'}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </CardContent>
      </Card>
    );
  }

  const payload = loadState.payload;
  const planCheck = evaluatePlanDigestCheck(study, payload.run);
  const { gating, reportOnly } = partitionMetricRows(payload.metrics);
  const latestCalibration = selectLatestCalibrationReceipt(payload.calibrations);
  const wfSummary = summarizeWebFetchFlags(payload.arms, payload.integrity.webfetch_flagged_tasks);
  const studyTotal = summarizeStudyTotalCost(payload.arms);
  const safeReviewUrl = sanitizeReviewQueueUrl(payload.integrity.review_queue_url);

  const planBadgeVariant =
    planCheck.status === 'mismatch' ? 'destructive' : planCheck.status === 'match' ? 'secondary' : 'outline';
  const falsifierLabel =
    payload.run.falsifier_status === 'not_falsified'
      ? 'NOT FALSIFIED'
      : payload.run.falsifier_status === 'falsified'
        ? 'FALSIFIED'
        : 'PENDING';

  const handleExportClick = () => {
    if (!exportOutcome || !exportOutcome.ok) return;
    const filename = `${study.study_id}-value-brief.md`;
    if (onExportMarkdown) {
      onExportMarkdown(exportOutcome.markdown, filename);
      setExportNotice(`Exported ${filename}`);
      return;
    }
    if (typeof window !== 'undefined' && typeof Blob !== 'undefined' && typeof URL.createObjectURL === 'function') {
      const blob = new Blob([exportOutcome.markdown], { type: 'text/markdown;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      URL.revokeObjectURL(url);
      setExportNotice(`Downloaded ${filename}`);
    }
  };

  return (
    <div data-testid="study-readout-ready" className="space-y-4">
      {/* Header & Plan Check Banner */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="text-base">
                  Step 10 — Four-Layer Value Study Readout ({escapeInvisibleChars(study.study_id)})
                </CardTitle>
                <Badge
                  data-testid="plan-check-badge"
                  data-plan-status={planCheck.status}
                  variant={planBadgeVariant}
                  className="text-xs font-mono"
                >
                  {planCheck.status === 'match' ? (
                    <CheckCircle2 className="mr-1 h-3 w-3" />
                  ) : planCheck.status === 'mismatch' ? (
                    <ShieldAlert className="mr-1 h-3 w-3" />
                  ) : (
                    <AlertTriangle className="mr-1 h-3 w-3" />
                  )}
                  PLAN CHECK: {planCheck.status.toUpperCase()}
                </Badge>
              </div>
              <CardDescription className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-mono">
                <span>Run: {escapeInvisibleChars(payload.run.run_id)}</span>
                <span>Card: {shortDigest(study.value_card_digest)}</span>
                <span>Study: {shortDigest(study.study_lock_digest)}</span>
                {payload.run.suite_name && <span>Suite: {escapeInvisibleChars(payload.run.suite_name)}</span>}
              </CardDescription>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {onOpenCompare && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => onOpenCompare(payload.run.run_id)}
                  disabled={busy}
                >
                  <FileText className="mr-1.5 h-3.5 w-3.5" />
                  Open CompareView
                </Button>
              )}
              {onRefresh && (
                <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={busy}>
                  <RefreshCw className="mr-1.5 h-3.5 w-3.5" />
                  Refresh
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                data-testid="export-value-brief-btn"
                onClick={handleExportClick}
                disabled={busy || !exportOutcome || !exportOutcome.ok}
              >
                <Download className="mr-1.5 h-3.5 w-3.5" />
                Export Value Brief (MD)
              </Button>
            </div>
          </div>
        </CardHeader>

        {planCheck.status === 'mismatch' && (
          <CardContent className="pt-0">
            <Alert variant="destructive" data-testid="plan-check-mismatch-banner">
              <AlertTitle className="text-xs font-semibold">
                Pre-Registration Digest Mismatch — Do Not Report As Sealed Study
              </AlertTitle>
              <AlertDescription className="space-y-1 text-xs">
                {planCheck.reasons.map((reason) => (
                  <div key={reason}>{reason}</div>
                ))}
              </AlertDescription>
            </Alert>
          </CardContent>
        )}
      </Card>

      {/* LAYER 1: Executive Verdict & Pre-Registration Check */}
      <Card data-testid="readout-layer-1">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Layer 1 · Executive Verdict &amp; Pre-Registration Check</CardTitle>
          <CardDescription className="text-xs">
            Estimand:{' '}
            <span className="font-mono text-foreground">
              {escapeInvisibleChars(payload.run.estimand ?? 'fixed_suite')}
            </span>
            {payload.run.task_count ? ` on ${payload.run.task_count} tasks` : ''} · Falsifier status:{' '}
            <span className="font-semibold text-foreground">{falsifierLabel}</span>
            {payload.run.falsifier_detail ? ` (${escapeInvisibleChars(payload.run.falsifier_detail)})` : ''}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {payload.run.fixed_sequence_summary && (
            <div className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs font-medium text-foreground">
              {escapeInvisibleChars(payload.run.fixed_sequence_summary)}
            </div>
          )}

          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="text-xs">Arm</TableHead>
                <TableHead className="text-xs">Verdict</TableHead>
                <TableHead className="text-right text-xs">pass@1</TableHead>
                <TableHead className="text-right text-xs">pass^k</TableHead>
                <TableHead className="text-xs">Delta vs Current (95% CI)</TableHead>
                <TableHead className="text-right text-xs">Trials / Tasks</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {payload.arms.map((arm) => (
                <TableRow key={arm.arm_name}>
                  <TableCell className="font-mono text-xs font-medium">
                    {escapeInvisibleChars(arm.arm_name)}
                    {arm.is_baseline && (
                      <Badge variant="outline" className="ml-1.5 text-[10px]">
                        baseline
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-xs">
                    <StatusBadge tone={verdictToTone(arm.verdict)}>{escapeInvisibleChars(arm.verdict)}</StatusBadge>
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs">{formatPassRatePct(arm.pass_at_1)}</TableCell>
                  <TableCell className="text-right font-mono text-xs">
                    {arm.pass_k !== null && arm.pass_k !== undefined
                      ? `${formatPassRatePct(arm.pass_k)}${arm.k_attempts ? ` (k=${arm.k_attempts})` : ''}`
                      : '—'}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    {formatDeltaPointsWithCi(arm.delta_vs_current, arm.ci_low, arm.ci_high)}
                  </TableCell>
                  <TableCell className="text-right font-mono text-xs">
                    {arm.valid_trials ?? '—'} / {arm.tasks ?? '—'}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* LAYER 2: Claims x Tasks x Metrics Matrix (Gating vs Report-Only Separated) */}
      <Card data-testid="readout-layer-2">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Layer 2 · Claims × Tasks × Metrics Matrix</CardTitle>
          <CardDescription className="text-xs">
            Deterministic metrics from <span className="font-mono">harbor_gate_metric_results</span> — gating reward
            components strictly separated from report-only metrics ({METRIC_CI_MULTIPLICITY_NOTE}).
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <MetricTableSection
            testId="readout-gating-metrics"
            title="Gating Metrics (Decide Binary Reward)"
            subtitle="Pre-registered deterministic pass/fail gates"
            rows={gating}
          />
          <MetricTableSection
            testId="readout-report-only-metrics"
            title="Report-Only Metrics (Informational — Do Not Gate Reward)"
            subtitle="Side & continuous diagnostics"
            rows={reportOnly}
          />
          {study.claims_matrix && study.claims_matrix.rows.length > 0 && (
            <div className="rounded-md border border-border bg-muted/30 p-2.5 text-xs text-muted-foreground">
              Claims matrix coverage:{' '}
              <span className="font-medium text-foreground">{study.claims_matrix.rows.length}</span> mapped task row(s)
              in suite{' '}
              <span className="font-mono text-foreground">
                {escapeInvisibleChars(study.claims_matrix.suite_name ?? '—')}
              </span>
              .
            </div>
          )}
        </CardContent>
      </Card>

      {/* LAYER 3: Calibration, Integrity, Subagent Dispatch & WebFetch Audit */}
      <Card data-testid="readout-layer-3">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Layer 3 · Calibration, Integrity &amp; Tool-Boundary Audit</CardTitle>
          <CardDescription className="text-xs">
            Step 8 calibration receipts, <span className="font-mono">harbor_integrity</span> flags, per-arm subagent
            dispatch counts, <span className="font-mono">WebFetch</span> asymmetry flags, and non-gating judge
            separation.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-3 md:grid-cols-2">
            {/* Calibration receipt summary */}
            <div className="space-y-1.5 rounded-lg border border-border bg-card/60 p-3 text-xs">
              <div className="flex items-center justify-between gap-2 font-semibold text-foreground">
                <span className="flex items-center gap-1.5">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Step 8 Calibration Receipt
                </span>
                {latestCalibration && (
                  <Badge variant="outline" className="font-mono text-[10px]">
                    {latestCalibration.overall_trust_status.toUpperCase()}
                  </Badge>
                )}
              </div>
              {latestCalibration ? (
                <dl className="space-y-1">
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">Known-answer mutant FP upper bound</dt>
                    <dd className="font-mono font-medium">
                      {formatTrustPct(latestCalibration.known_answer_fp_upper_bound)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">Reference / Nop pass rate</dt>
                    <dd className="font-mono">
                      {formatTrustPct(latestCalibration.known_answer_reference_pass)} /{' '}
                      {formatTrustPct(latestCalibration.known_answer_nop_pass)}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="text-muted-foreground">A/A null · Known-bad</dt>
                    <dd className="font-mono">
                      {escapeInvisibleChars(latestCalibration.aa_verdict ?? '—')} ·{' '}
                      {escapeInvisibleChars(latestCalibration.known_bad_verdict ?? '—')}
                    </dd>
                  </div>
                  {latestCalibration.known_good_verdict && (
                    <div className="flex justify-between gap-2">
                      <dt className="text-muted-foreground">Known-good (calibration-only)</dt>
                      <dd className="font-mono">{escapeInvisibleChars(latestCalibration.known_good_verdict)}</dd>
                    </div>
                  )}
                  <p className="pt-1 text-[11px] text-muted-foreground">{KNOWN_ANSWER_HONESTY_CAVEAT}</p>
                </dl>
              ) : (
                <div className="text-muted-foreground">
                  No calibration receipt recorded in cap_evals.study_calibration_v1.
                </div>
              )}
            </div>

            {/* Integrity, Quarantine, Human Blind Review & Report-Only Judge Separation */}
            <div className="space-y-1.5 rounded-lg border border-border bg-card/60 p-3 text-xs">
              <div className="font-semibold text-foreground">Integrity, Blind Review &amp; Judge Appendix</div>
              <dl className="space-y-1">
                <div className="flex justify-between gap-2">
                  <dt className="text-muted-foreground">Integrity flags</dt>
                  <dd className="font-mono font-medium">{payload.integrity.flag_count}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-muted-foreground">Quarantined tasks</dt>
                  <dd className="font-mono font-medium">{payload.integrity.quarantined_task_count}</dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-muted-foreground">Human blind review</dt>
                  <dd className="text-right font-medium">
                    {escapeInvisibleChars(payload.integrity.human_blind_review_status ?? 'Not started')}
                    {safeReviewUrl && (
                      <a
                        href={safeReviewUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="ml-1.5 inline-flex items-center underline text-foreground"
                      >
                        Review Queue
                        <ExternalLinkIcon className="ml-0.5 h-3 w-3" />
                      </a>
                    )}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-muted-foreground">Judge (report-only appendix)</dt>
                  <dd className="text-right text-muted-foreground">
                    {payload.integrity.judge_report_only_enabled
                      ? escapeInvisibleChars(
                          payload.integrity.judge_summary ?? 'Enabled — separate non-gating appendix'
                        )
                      : 'Not enabled (deterministic verifiers only)'}
                  </dd>
                </div>
              </dl>
            </div>
          </div>

          {/* Per-Arm Subagent Dispatch Counts */}
          <div
            data-testid="readout-dispatch-summary"
            className="space-y-1.5 rounded-lg border border-border bg-card/60 p-3 text-xs"
          >
            <div className="font-semibold text-foreground">Per-Arm Subagent Dispatch Counts</div>
            <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-3">
              {payload.arms.map((arm) => (
                <div key={`dispatch-${arm.arm_name}`} className="rounded border border-border px-2.5 py-1.5">
                  <div className="font-mono font-medium text-foreground">{escapeInvisibleChars(arm.arm_name)}</div>
                  <div className="font-mono text-[11px] text-muted-foreground">
                    {formatDispatchSummary(arm.subagent_dispatch)}
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* WebFetch Asymmetry Flags */}
          <div
            data-testid="readout-webfetch-flags"
            className="space-y-1.5 rounded-lg border border-border bg-card/60 p-3 text-xs"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-foreground">WebFetch Asymmetry Flags</span>
              <Badge variant={wfSummary.hasFlaggedTasks ? 'destructive' : 'outline'} className="font-mono text-[10px]">
                {wfSummary.totalCalls} call(s) · {wfSummary.flaggedTasks.length} flagged task(s)
              </Badge>
            </div>
            {wfSummary.hasFlaggedTasks ? (
              <div className="space-y-1 text-xs">
                {wfSummary.armsWithCalls.length > 0 && (
                  <div className="text-muted-foreground">
                    Arms invoking WebFetch:{' '}
                    <span className="font-mono text-foreground">
                      {wfSummary.armsWithCalls
                        .map(
                          (a) =>
                            `${escapeInvisibleChars(a.arm_name)} (${a.webfetch_calls} calls${a.trials_with_webfetch !== null ? `, ${a.trials_with_webfetch} trials` : ''})`
                        )
                        .join('; ')}
                    </span>
                  </div>
                )}
                {wfSummary.flaggedTasks.length > 0 && (
                  <div className="space-y-0.5">
                    <div className="font-medium text-destructive">Flagged tasks where an arm called WebFetch:</div>
                    <ul className="list-disc pl-5 font-mono text-[11px]">
                      {wfSummary.flaggedTasks.map((flag) => (
                        <li key={flag.task_slug}>
                          {escapeInvisibleChars(flag.task_slug)} — {flag.total_calls} call(s) ({flag.arms.join(', ')})
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            ) : (
              <div className="text-muted-foreground">0 WebFetch calls recorded across all arms (0 flagged tasks).</div>
            )}
          </div>
        </CardContent>
      </Card>

      {/* LAYER 4: Settled Cost, Latency & G2-Gated Value Brief Export */}
      <Card data-testid="readout-layer-4">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm">Layer 4 · Settled Cost, Latency &amp; Value Brief Export</CardTitle>
          <CardDescription className="text-xs">
            Unpriced models and arms are reported strictly as <span className="font-mono font-semibold">unknown</span> —
            never <span className="font-mono">$0</span> and never summed into a combined dollar total.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="text-xs">Arm</TableHead>
                <TableHead className="text-right text-xs">Settled $/trial</TableHead>
                <TableHead className="text-right text-xs">Settled $/pass</TableHead>
                <TableHead className="text-xs">Price Status</TableHead>
                <TableHead className="text-right text-xs">Median Wall Clock</TableHead>
                <TableHead className="text-xs">Unpriced Model Tokens (Never Summed)</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {payload.arms.map((arm) => {
                const modelSummary =
                  arm.model_costs && arm.model_costs.length > 0 ? summarizeArmModelCosts(arm.model_costs) : null;
                const effStatus = effectiveArmPriceStatus(arm, modelSummary);
                const isPartial = effStatus === 'partial';
                const rawTrial = formatSettledCostUsd(arm.settled_cost_per_trial_usd, effStatus);
                const rawPass = formatSettledCostUsd(arm.settled_cost_per_pass_usd, effStatus);
                const costPerTrial = isPartial && rawTrial !== 'unknown' ? `${rawTrial} (priced only)` : rawTrial;
                const costPerPass = isPartial && rawPass !== 'unknown' ? `${rawPass} (priced only)` : rawPass;
                return (
                  <TableRow key={`cost-${arm.arm_name}`}>
                    <TableCell className="font-mono text-xs font-medium">
                      {escapeInvisibleChars(arm.arm_name)}
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs">{costPerTrial}</TableCell>
                    <TableCell className="text-right font-mono text-xs">{costPerPass}</TableCell>
                    <TableCell className="text-xs">
                      <Badge variant="outline" className="font-mono text-[10px]">
                        {effStatus}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right font-mono text-xs">
                      {formatMedianWallClock(arm.median_wall_clock_sec)}
                    </TableCell>
                    <TableCell className="font-mono text-[11px] text-muted-foreground">
                      {modelSummary && modelSummary.hasUnpriced
                        ? modelSummary.unpricedModels
                            .map((m) => `${escapeInvisibleChars(m.model_name)}: unknown (${formatRawTokenCounts(m)})`)
                            .join('; ')
                        : effStatus === 'unpriced'
                          ? 'unknown (unpriced — not in prices.yaml)'
                          : 'none'}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>

          <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
            <span className="font-semibold text-foreground">Combined Study Spend:</span>{' '}
            <span className="font-mono text-foreground">{studyTotal.label}</span>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="value-brief-notes" className="text-xs">
              Optional Value Brief Notes (G2 non-productivity linter enforced before export)
            </Label>
            <textarea
              id="value-brief-notes"
              data-testid="value-brief-notes-input"
              rows={2}
              value={briefNotes}
              onChange={(e) => {
                setBriefNotes(e.target.value);
                setExportNotice(null);
              }}
              placeholder="Add factual scope context (no assumed hours saved, velocity multipliers, or dollar ROI)…"
              className="w-full rounded-md border border-border bg-background px-3 py-2 text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
            />
          </div>

          {exportOutcome && !exportOutcome.ok && (
            <Alert variant="destructive" data-testid="g2-export-blocked-alert">
              <AlertTitle className="text-xs font-semibold">G2 Non-Productivity Gate Blocked Export</AlertTitle>
              <AlertDescription className="space-y-1 text-xs">
                <div>{exportOutcome.error}</div>
              </AlertDescription>
            </Alert>
          )}

          {exportNotice && (
            <div className="text-xs text-muted-foreground" data-testid="export-notice">
              {exportNotice}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
