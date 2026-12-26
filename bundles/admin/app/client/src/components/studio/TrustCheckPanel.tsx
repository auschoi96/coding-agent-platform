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
  Skeleton,
} from '@databricks/appkit-ui/react';
import { AlertTriangle, CheckCircle2, Play, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { studioText } from '@/lib/studio-language';
import { isStudyStatusSealed } from '@/lib/studies';
import { KNOWN_ANSWER_HONESTY_CAVEAT, evaluateStep9Gate, formatTrustPct } from '@/lib/trust-check';
import {
  CALIBRATION_WORKERS,
  calibrationControl,
  PLAN_ONLY_INSTRUCTIONS,
  REPEATABILITY_NOTICE,
  resolveStudyTrustLaunchContext,
} from '@/lib/trust-check-actions';
import { PILOT_LIMIT, resolveStudyCalibration } from '../../../../shared/study-calibration';
import type { StudyCalibrationReceipt, StudySpecRevision } from '../../../../shared/study-types';
import { CalibrationScale } from './StudioLaunchResult';

export type TrustCheckLoadState =
  | { kind: 'loading' }
  | { kind: 'error'; error: string; nextAction?: string }
  | { kind: 'ready'; calibrations: StudyCalibrationReceipt[] };

export interface TrustCheckPanelProps {
  study: StudySpecRevision;
  loadState: TrustCheckLoadState;
  canEdit: boolean;
  guided?: boolean;
  knownAnswerCompleted?: boolean;
  busy?: boolean;
  onRefresh?: () => void;
  onLaunchKnownAnswer?: () => void;
  workers?: number;
  onWorkersChange?: (workers: number) => void;
  onLaunchCalibration?: (workers?: number) => void;
  onProceedStep9?: () => void;
}

function PlannedCalibration({
  study,
  workers,
  onChange,
  busy,
}: {
  study: StudySpecRevision;
  workers?: number;
  onChange?: (workers: number) => void;
  busy: boolean;
}) {
  const launch = resolveStudyTrustLaunchContext(study);
  if (!launch.ok || !launch.context.lockedJobKey) return null;
  const { defaultAttempts: attempts, defaultConcurrency } = launch.context;
  const concurrency = workers ?? defaultConcurrency;
  const lowerConcurrency = defaultConcurrency === 1 ? 1 : 2;
  const cases = new Set(study.claims_matrix?.rows.map((row) => row.task_slug)).size;
  // The default calibration runs current, its identical repeat, and the control.
  const setups = 3;
  return (
    <div className="rounded-md border bg-muted/40 px-3 py-2 tabular-nums" data-testid="calibration-scope">
      <p className="font-medium">{cases ? `${cases * attempts * setups} planned trials` : 'Planned check'}</p>
      <CalibrationScale cases={cases} attempts={attempts} setups={setups} concurrency={concurrency} />
      {onChange && (
        <label className="mt-2 flex items-start gap-2">
          <input
            type="checkbox"
            className="mt-1"
            data-testid="calibration-fast"
            checked={concurrency === CALIBRATION_WORKERS}
            disabled={busy}
            onChange={(event) => onChange(event.target.checked ? CALIBRATION_WORKERS : lowerConcurrency)}
          />
          <span>
            <span className="font-medium">Use up to {CALIBRATION_WORKERS} workers per setup for this check</span>
            <span className="block text-xs text-muted-foreground">
              {concurrency === CALIBRATION_WORKERS
                ? `Up to ${setups * concurrency} Sandboxes can run at once. Clear this option to use ${lowerConcurrency} ${lowerConcurrency === 1 ? 'worker' : 'workers'} per setup if you hit model rate limits.`
                : `Up to ${setups * concurrency} Sandboxes can run at once. More workers may hit model rate limits.`}{' '}
              Your trial count and measurement settings stay the same.
            </span>
          </span>
        </label>
      )}
    </div>
  );
}

export function TrustCheckPanel({
  study,
  loadState,
  canEdit,
  guided = false,
  knownAnswerCompleted = false,
  busy = false,
  onRefresh,
  onLaunchKnownAnswer,
  workers,
  onWorkersChange,
  onLaunchCalibration,
  onProceedStep9,
}: TrustCheckPanelProps) {
  const isStudyLocked =
    isStudyStatusSealed(study.status) && Boolean(study.study_lock_digest) && Boolean(study.value_card_digest);
  const reviewCalibration = onLaunchCalibration ? () => onLaunchCalibration(workers) : undefined;
  const planned = (
    <PlannedCalibration
      study={study}
      workers={workers}
      onChange={reviewCalibration && canEdit && isStudyLocked ? onWorkersChange : undefined}
      busy={busy}
    />
  );

  if (study.claims_matrix?.measurement_mode === 'pilot') {
    if (!canEdit || !isStudyLocked) return <p>Review the sealed first readout with a study approver.</p>;
    if (loadState.kind === 'loading') return <p role="status">Checking grader evidence…</p>;
    if (loadState.kind === 'error')
      return (
        <div role="alert">
          {studioText(loadState.error)}{' '}
          {onRefresh && (
            <Button disabled={busy} onClick={onRefresh}>
              Check again
            </Button>
          )}
        </div>
      );
    const { latest, state } = resolveStudyCalibration(study, loadState.calibrations);
    const gate = evaluateStep9Gate(study, latest);
    const ready = knownAnswerCompleted && gate.allowed;
    const action = ready
      ? onProceedStep9
      : !knownAnswerCompleted && state === 'empty'
        ? onLaunchKnownAnswer
        : undefined;
    return (
      <section className="space-y-2 text-sm" data-testid="first-readout-grader">
        <h3 className="font-semibold">{ready ? 'Graders verified' : 'Check the graders'}</h3>
        <p>
          {ready
            ? PILOT_LIMIT
            : action
              ? 'Check reference answers and realistic mistakes in Sandboxes before measuring. No model calls. Compute charges may apply.'
              : 'A successful grader check and matching receipt are required. Refresh the saved check before continuing.'}
        </p>
        {action ? (
          <Button
            type="button"
            disabled={busy}
            data-testid={ready ? 'proceed-step9-btn' : 'launch-known-answer-btn'}
            onClick={() => action()}
          >
            {ready ? 'Review measurement' : 'Review grader check'}
          </Button>
        ) : (
          onRefresh && (
            <Button type="button" disabled={busy} onClick={onRefresh}>
              Refresh grader evidence
            </Button>
          )
        )}
      </section>
    );
  }

  if (guided) {
    if (loadState.kind === 'loading') return <p role="status">Checking saved results…</p>;
    if (loadState.kind === 'error')
      return (
        <div role="alert">
          <p>{studioText(loadState.error)}</p>
          {onRefresh && (
            <Button type="button" disabled={busy} onClick={onRefresh}>
              Check again
            </Button>
          )}
        </div>
      );
    const { latest, state } = resolveStudyCalibration(study, loadState.calibrations);
    const gate = evaluateStep9Gate(study, latest);
    const reuse = gate.allowed && Boolean(latest?.calibration_id?.trim());
    const control = calibrationControl(study);
    const action = reuse ? onProceedStep9 : knownAnswerCompleted ? reviewCalibration : onLaunchKnownAnswer;
    if (!canEdit) return <p>Only workspace approvers can start these checks.</p>;
    if (!isStudyLocked || gate.reason === 'study_not_locked')
      return <p>Confirm the benchmark and setups before running checks.</p>;
    return (
      <section className="space-y-2 text-sm" data-testid="guided-trust-check">
        {reuse ? (
          <p>
            The saved checks still match this benchmark and setup.{' '}
            {gate.withWarning ? 'Review the warnings before measuring.' : 'You can reuse them.'}
          </p>
        ) : (
          <>
            {state === 'ambiguous' && (
              <p role="alert">I couldn’t identify a single latest result. The checks need to be repeated.</p>
            )}
            {state === 'stale' && <p>The previous checks covered a different version.</p>}
            {latest && <p role="alert">The previous checks did not clear this version for measurement.</p>}
            {knownAnswerCompleted ? (
              <div data-testid="calibration-notice" className="space-y-2">
                <p>
                  The known answers check finished. I’ll compare repeated attempts by the current setup before
                  measuring. This can incur model costs.
                </p>
                {planned}
                {control === 'plan-only' ? (
                  <details>
                    <summary className="cursor-pointer">How I’ll test whether scoring detects weaker work</summary>
                    <p>
                      Reviewing the cost saves a separate copy of these instructions. It remains if you cancel. Only the
                      weaker setup gets them.
                    </p>
                    <blockquote className="border-l-2 pl-2">{PLAN_ONLY_INSTRUCTIONS}</blockquote>
                  </details>
                ) : (
                  <p>
                    {control === 'long-study-id' && 'This study ID is too long to stage a distinct control. '}
                    Repeatability only. Whether the checks detect weaker work remains unverified.
                  </p>
                )}
              </div>
            ) : (
              <p>First, check that correct answers pass and empty submissions fail. This uses no paid model calls.</p>
            )}
          </>
        )}
        {action ? (
          <Button
            type="button"
            size="sm"
            disabled={busy}
            onClick={action}
            data-testid={
              reuse ? 'proceed-step9-btn' : knownAnswerCompleted ? 'launch-calibration-btn' : 'launch-known-answer-btn'
            }
          >
            {reuse
              ? 'Review measurement'
              : knownAnswerCompleted
                ? control === 'plan-only'
                  ? 'Review check and cost'
                  : 'Review repeatability only and cost'
                : 'Review known answers check'}
          </Button>
        ) : (
          <p role="status">Review the saved setup and check results before continuing.</p>
        )}
      </section>
    );
  }

  if (loadState.kind === 'loading') {
    return (
      <Card data-testid="trust-check-loading">
        <CardHeader>
          <CardTitle className="text-base">Step 8 — Can You Trust This Eval?</CardTitle>
          <CardDescription>
            {guided
              ? 'Checking for calibration results…'
              : 'Loading calibration receipts from cap_evals.study_calibration_v1…'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Skeleton className="h-12 w-full" />
          <div className="grid gap-3 md:grid-cols-2">
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-32 w-full" />
          </div>
        </CardContent>
      </Card>
    );
  }

  if (loadState.kind === 'error') {
    return (
      <Card data-testid="trust-check-error">
        <CardHeader>
          <CardTitle className="text-base">Step 8 — Can You Trust This Eval?</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <Alert variant="destructive">
            <AlertTitle>Unable to load Step 8 calibration receipts</AlertTitle>
            <AlertDescription className="space-y-1 text-xs">
              <div>{loadState.error}</div>
              {loadState.nextAction && <div className="text-muted-foreground">{loadState.nextAction}</div>}
            </AlertDescription>
          </Alert>
          {onRefresh && (
            <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={busy}>
              <RefreshCw className="mr-1.5 size-3.5" aria-hidden="true" />
              Retry
            </Button>
          )}
        </CardContent>
      </Card>
    );
  }

  const { latest, state } = resolveStudyCalibration(study, loadState.calibrations);
  const gate = evaluateStep9Gate(study, latest);
  const control = calibrationControl(study);
  const reviewLabel = control === 'plan-only' ? 'Stage control and review cost' : 'Review repeatability only and cost';
  const calibrationNotice = (
    <div className="space-y-1 text-sm" data-testid="calibration-notice">
      {control === 'plan-only' ? (
        <>
          <p>
            Staging saves a new <code>instructions/CLAUDE.md</code> in this study’s configuration for the planning-only
            control (known-bad). The file remains if you cancel. You’ll see the estimate before launch.
          </p>
          <blockquote className="border-l-2 pl-2 text-xs">{PLAN_ONLY_INSTRUCTIONS}</blockquote>
          {latest && (
            <p>A verdict alone cannot verify sensitivity. Check whether the control skipped implementation.</p>
          )}
        </>
      ) : (
        <>
          {control === 'long-study-id' && (
            <p>
              This study ID leaves too little room for a unique planning-only control within the 64-character folder
              name limit.
            </p>
          )}
          <p>{REPEATABILITY_NOTICE}</p>
        </>
      )}
    </div>
  );

  const checks = (
    <Card data-testid="study-step-8">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <CardTitle className="text-base">Step 8 — Can You Trust This Eval? (Non-Circular Trust Check)</CardTitle>
            <CardDescription>
              Check the grader against known answers and compare repeated runs of the current setup before Step 9.
            </CardDescription>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="text-xs">
              Zero study candidate arms included
            </Badge>
            {onRefresh && (
              <Button type="button" variant="outline" size="sm" onClick={onRefresh} disabled={busy}>
                <RefreshCw className="mr-1 size-3.5" aria-hidden="true" />
                Refresh
              </Button>
            )}
          </div>
        </div>
      </CardHeader>

      <CardContent className="space-y-4">
        {latest ? (
          <Alert
            variant={
              gate.trustBannerStatus === 'fail' || gate.trustBannerStatus === 'stale' ? 'destructive' : 'default'
            }
            data-testid="trust-status-banner"
            data-trust-status={gate.trustBannerStatus}
          >
            <AlertTitle className="flex items-center gap-1.5 text-sm">
              {gate.trustBannerStatus === 'pass' ? (
                <CheckCircle2 className="size-4 text-foreground" aria-hidden="true" />
              ) : gate.trustBannerStatus === 'warn' ? (
                <AlertTriangle className="size-4 text-muted-foreground" aria-hidden="true" />
              ) : (
                <ShieldAlert className="size-4" aria-hidden="true" />
              )}
              <span>
                {gate.trustBannerStatus === 'pass'
                  ? 'Trust Check Passed'
                  : gate.trustBannerStatus === 'warn'
                    ? 'Trust Check Passed with Warnings'
                    : gate.trustBannerStatus === 'stale'
                      ? 'Calibration Stale — Re-run Step 8'
                      : 'Trust Check Failed — Step 9 Blocked'}
              </span>
            </AlertTitle>
            <AlertDescription className="space-y-1 text-xs">
              <div>
                {gate.allowed && !onProceedStep9
                  ? 'Calibration digests verified. Study launch is unavailable in this release.'
                  : gate.message}
              </div>
              <div className="font-mono text-muted-foreground">
                receipt: {latest.calibration_id} &middot; study_lock: {latest.study_lock_digest.slice(0, 12)} &middot;
                recorded: {latest.recorded_at}
              </div>
            </AlertDescription>
          </Alert>
        ) : state === 'stale' || state === 'ambiguous' ? (
          <Alert variant="destructive" data-testid="trust-status-banner" data-trust-status={state}>
            <AlertTitle>{state === 'stale' ? 'Calibration is stale' : 'Latest calibration is unclear'}</AlertTitle>
            <AlertDescription>
              {state === 'stale'
                ? 'No receipt matches the current Value Card and Study Lock.'
                : 'The matching receipts have tied or invalid timestamps.'}{' '}
              Run Step 8 again before proceeding to Step 9.
            </AlertDescription>
          </Alert>
        ) : (
          <Empty data-testid="trust-check-empty">
            <EmptyHeader>
              <EmptyTitle>No Step 8 calibration receipts recorded yet</EmptyTitle>
              <EmptyDescription>
                Run Layer A (<span className="font-mono">cap-known-answer</span>, $0.00 model spend) and Layer B
                (single-window <span className="font-mono">current / aa-null / known-bad</span>; Zero study candidate
                arms included) to verify calibration.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}

        <div className="grid gap-3 md:grid-cols-2">
          <div className="space-y-2 rounded-lg border border-border p-3" data-testid="trust-layer-a">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-medium">Layer A — Grader Mutant Fidelity</div>
              <Badge variant="outline" className="font-mono text-xs">
                cap-known-answer
              </Badge>
            </div>
            <dl className="grid grid-cols-2 gap-2 text-xs">
              <div>
                <dt className="text-muted-foreground">Job Run ID</dt>
                <dd className="font-mono">{latest?.known_answer_job_run_id ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Reference Pass (target 100%)</dt>
                <dd className="font-mono">{formatTrustPct(latest?.known_answer_reference_pass)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Nop Pass (target 0%)</dt>
                <dd className="font-mono">{formatTrustPct(latest?.known_answer_nop_pass)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Mutant FP Upper Bound</dt>
                <dd className="font-mono">
                  {latest?.known_answer_fp_upper_bound != null
                    ? `≤ ${formatTrustPct(latest.known_answer_fp_upper_bound)}`
                    : '—'}
                </dd>
              </div>
            </dl>
            <p className="text-xs text-muted-foreground">{KNOWN_ANSWER_HONESTY_CAVEAT}</p>
            <div className="pt-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="launch-known-answer-btn"
                disabled={!onLaunchKnownAnswer || !canEdit || !isStudyLocked || busy}
                onClick={onLaunchKnownAnswer}
              >
                <Play className="mr-1.5 size-3.5" aria-hidden="true" />
                {guided ? 'Review grader check ($0.00 model spend)' : 'Run Known-Answer Check ($0.00)'}
              </Button>
              {!onLaunchKnownAnswer && <p className="text-xs text-muted-foreground">Not connected in this release</p>}
            </div>
          </div>

          <div className="space-y-2 rounded-lg border border-border p-3" data-testid="trust-layer-b">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-medium">Layer B — Single-Window Gate Calibration</div>
              <Badge variant="outline" className="font-mono text-xs">
                aa-null / known-bad
              </Badge>
            </div>
            <dl className="grid grid-cols-2 gap-2 text-xs">
              <div>
                <dt className="text-muted-foreground">Calibration Run ID</dt>
                <dd className="font-mono">{latest?.gate_cal_run_id ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">A/A Null Verdict</dt>
                <dd className="font-mono">{latest?.aa_verdict ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Known-Bad Verdict</dt>
                <dd className="font-mono">{latest?.known_bad_verdict ?? '—'}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Known-Good Hint (optional)</dt>
                <dd className="font-mono">{latest?.known_good_verdict ?? 'not run'}</dd>
              </div>
            </dl>
            <p className="text-xs text-muted-foreground">
              Runs <span className="font-mono">current</span>, <span className="font-mono">aa-null</span>, and{' '}
              <span className="font-mono">known-bad</span> in one window with zero study arms.
            </p>
            {!guided && calibrationNotice}
            {reviewCalibration && canEdit && isStudyLocked && planned}
            {(!guided || gate.allowed) && (
              <div className="pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid="launch-calibration-btn"
                  disabled={!onLaunchCalibration || !canEdit || !isStudyLocked || busy}
                  onClick={reviewCalibration}
                >
                  <Play className="mr-1.5 size-3.5" aria-hidden="true" />
                  {reviewLabel}
                </Button>
                {!onLaunchCalibration && <p className="text-xs text-muted-foreground">Not connected in this release</p>}
              </div>
            )}
          </div>
        </div>

        {!guided && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
            <div className="text-xs text-muted-foreground">
              {!onProceedStep9
                ? 'Not connected in this release'
                : gate.allowed
                  ? gate.withWarning
                    ? 'Step 9 unlocked with warnings — confirm caveats before launching study arms.'
                    : 'Step 9 unlocked — sealed study digests match this verified trust receipt.'
                  : 'Step 9 blocked until Step 8 trust check passes on the current sealed study digests.'}
            </div>
            <Button
              type="button"
              size="sm"
              data-testid="proceed-step9-btn"
              disabled={!onProceedStep9 || !canEdit || busy || !gate.allowed}
              onClick={onProceedStep9}
            >
              <ShieldCheck className="mr-1.5 size-3.5" aria-hidden="true" />
              Proceed to Step 9 Launch
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );

  return checks;
}
