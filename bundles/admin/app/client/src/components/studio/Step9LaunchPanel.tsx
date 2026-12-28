// Step 9 — Study-Bound Measurement Launch panel.
// Uses two-step broker prepare -> review -> explicit confirm (never auto-confirms) and strictly
// semantic theme tokens (zero raw Tailwind palette classes).

import { useContext } from 'react';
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
  Checkbox,
  Label,
  Skeleton,
} from '@databricks/appkit-ui/react';
import { AlertTriangle, Play, RefreshCw, ShieldCheck } from 'lucide-react';
import {
  ControlledQueryNotice,
  ReaderVerification,
  SyntheticNamesNotice,
  type ReaderVerificationResult,
} from './ReaderAccess';
import { ActivityNotice, StudioLaunchResult, TrialAccess } from './StudioLaunchResult';
import { MeasurementProgress, MeasurementStopped, MeasurementSubmitted } from './MeasurementProgress';
import { incompleteLaunch, useStudyActivity, useStudioOnce } from '@/lib/study-submission';
import { studioText } from '@/lib/studio-language';
import { isStudyStatusLaunchable } from '@/lib/studies';
import { KitContext } from '@/lib/kit';
import { formatTrustPct, selectLatestMatchingCalibrationReceipt } from '@/lib/trust-check';
import { useStudyLaunch } from '@/lib/use-study-launch';
import { ReaderMeasurementPlan, StudyLaunchPlan, UnknownCost } from '@/components/studio/TrustCheckLaunchCard';
import { PILOT_LIMIT } from '../../../../shared/study-calibration';
import { RESTRICTED_SANDBOX_NOTICE } from '../../../../shared/studio-readers';
import type { TrustCheckLoadState } from '@/components/studio/TrustCheckPanel';
import { studioArmPinError } from '../../../../shared/studio-arm-pins';
import { canonicalJsonStringify, type StudySpecRevision } from '../../../../shared/study-types';

export interface Step9LaunchPanelProps {
  study: StudySpecRevision;
  trustLoadState: TrustCheckLoadState;
  canEdit: boolean;
  readerHold?: boolean;
  busy?: boolean;
  guided?: boolean;
  visible?: boolean;
  onMeasurementStarted?: (runId: string) => void;
  onRefreshCalibrations?: () => void;
  onGoStep8?: () => void;
}

export function Step9LaunchPanel(props: Step9LaunchPanelProps) {
  const { study, guided = false, visible = true, canEdit } = props;
  const pilot = study.claims_matrix?.measurement_mode === 'pilot';
  const studioOnce = useStudioOnce(guided || pilot);
  const activity = useStudyActivity(
    study,
    visible && studioOnce && canEdit && isStudyStatusLaunchable(study.status),
    'measurement'
  );
  const run =
    !props.readerHold &&
    pilot &&
    study.arms_plan?.arms[0]?.reader_pair &&
    !activity.measurement &&
    activity.known?.status === 'succeeded'
      ? (activity.known.runId ?? undefined)
      : undefined;
  return (
    <ReaderVerification study={study} run={run}>
      {(reader) => <MeasurementPanel {...props} activity={activity} studioOnce={studioOnce} reader={reader} />}
    </ReaderVerification>
  );
}

function MeasurementPanel({
  activity,
  studioOnce,
  reader,
  readerHold,
  study,
  trustLoadState,
  canEdit,
  busy = false,
  guided = false,
  visible = true,
  onMeasurementStarted,
  onRefreshCalibrations,
  onGoStep8,
}: Step9LaunchPanelProps & {
  activity: ReturnType<typeof useStudyActivity>;
  studioOnce: boolean;
  reader: ReaderVerificationResult;
}) {
  const kit = useContext(KitContext);
  const catalog = kit?.catalog?.trim() || undefined;
  const dataPlan = study.arms_plan?.arms[0]?.reader_pair !== undefined ? study.arms_plan : null;
  const pilot = study.claims_matrix?.measurement_mode === 'pilot';
  const calibrations = trustLoadState.kind === 'ready' ? trustLoadState.calibrations : [];
  const latest = selectLatestMatchingCalibrationReceipt(study, calibrations);
  const protectedStudy = pilot && !!dataPlan;
  // A newly finished consistency job can precede its saved verdict. An older
  // passing receipt for the same lock cannot stand in for that verdict.
  const staleCalibration = pilot
    ? !activity.measurement &&
      (activity.known?.status !== 'succeeded' ||
        Boolean(activity.calibration) ||
        String(latest?.known_answer_job_run_id) !== activity.known?.runId)
    : studioOnce &&
      trustLoadState.kind === 'ready' &&
      activity.calibration?.status === 'succeeded' &&
      latest?.gate_cal_run_id?.replace(/^job-/, '') !== activity.calibration.runId;
  const launch = useStudyLaunch({
    study,
    guided,
    studioOnce,
    calibrations,
    canEdit: canEdit && !readerHold && !staleCalibration && !reader.reason,
    catalog,
    beforeConfirm: async () => visible && (await activity.verify()) && (!protectedStudy || (await reader.verify())),
    onLaunchSucceeded: (runId) => {
      if (guided || dataPlan) onMeasurementStarted?.(runId);
      if (!guided) onRefreshCalibrations?.();
    },
  });

  if (!visible) return null;
  const title = guided ? 'Review your measurement' : 'Step 9 — Study-Bound Measurement Launch';
  const { contextResult, state } = launch;
  const guidance = (text: string) => (guided ? studioText(text) : text);
  const protectedError =
    protectedStudy && 'Check recent activity, reader access and the matching grader receipt before measuring.';
  if (studioOnce && state.kind !== 'confirmed' && state.kind !== 'submitting_confirm' && state.kind !== 'preparing') {
    const measured = activity.measurement;
    if (measured?.stopped && measured.runId)
      return (
        <div className="space-y-2">
          <TrialAccess check={measured.access} domain={study.arms_plan?.ontology_domain} />
          <MeasurementStopped
            runId={measured.runId}
            stopped={measured.stopped}
            paired={!!dataPlan}
            refresh={activity.refresh}
          />
        </div>
      );
    if (measured?.runId && (measured.status === 'succeeded' || measured.status === 'running')) {
      const id = measured.runId;
      return (
        <div className="space-y-2 text-sm">
          {activity.liveMeasurement ? (
            <MeasurementProgress study={study} {...activity.liveMeasurement} refresh={activity.refresh} />
          ) : (
            <p role="status">
              {measured.status === 'running' ? 'Your measurement is in progress.' : 'Your measurement finished.'}
            </p>
          )}
          {onMeasurementStarted && (
            <Button
              type="button"
              size="sm"
              disabled={busy}
              data-testid="resume-measurement"
              onClick={() => onMeasurementStarted(id)}
            >
              View measurement
            </Button>
          )}
        </div>
      );
    }
    if (state.kind === 'submitted' || activity.pendingMeasurement)
      return <MeasurementSubmitted refresh={activity.refresh} />;
    if (readerHold) return null;
    if (reader.reason) return <ActivityNotice message={reader.reason} refresh={activity.refresh} />;
    if (activity.problem) return <ActivityNotice message={activity.problem} refresh={activity.refresh} />;
    if (staleCalibration)
      return (
        <ActivityNotice
          message={
            pilot
              ? 'I couldn’t match the latest known-answer check to its saved result. Measurement is on hold.'
              : 'I couldn’t match the latest consistency check to its saved result. Measurement is on hold.'
          }
          refresh={() => {
            activity.refresh();
            onRefreshCalibrations?.();
          }}
        />
      );
  }
  if (readerHold) return null;
  if (trustLoadState.kind === 'loading') {
    return (
      <Card data-testid="step9-launch-panel">
        <CardHeader>
          <CardTitle className="text-base">{title}</CardTitle>
          <CardDescription>
            {guided
              ? 'Checking whether the saved results still apply…'
              : 'Checking Step 8 calibration receipts for the sealed study digests…'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-20 w-full" />
        </CardContent>
      </Card>
    );
  }

  if (trustLoadState.kind === 'error') {
    return (
      <Card data-testid="step9-launch-panel">
        <CardHeader>
          <CardTitle className="text-base">{title}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <Alert variant="destructive" data-testid="step9-calibrations-error">
            <AlertTriangle className="size-4" aria-hidden="true" />
            <AlertTitle>
              {guided ? 'I couldn’t verify the saved checks' : 'Unable to verify Step 8 calibration receipts'}
            </AlertTitle>
            <AlertDescription className="space-y-1 text-xs">
              <div>{protectedError || guidance(trustLoadState.error)}</div>
              {!protectedError && trustLoadState.nextAction && (
                <div className="text-muted-foreground">{guidance(trustLoadState.nextAction)}</div>
              )}
            </AlertDescription>
          </Alert>
          {onRefreshCalibrations && (
            <Button type="button" variant="outline" size="sm" onClick={onRefreshCalibrations} disabled={busy}>
              <RefreshCw className="mr-1.5 size-3.5" aria-hidden="true" />
              {pilot ? 'Refresh grader check' : 'Retry calibration check'}
            </Button>
          )}
        </CardContent>
      </Card>
    );
  }

  if (state.kind === 'submitted') return <MeasurementSubmitted />;
  // Manual launches can use the broker without Studio's single-submission checks.
  // Never describe the sealed readers in place of a different prepared setup.
  const review = state.kind === 'confirming_card' ? state.prepared.card : null;
  if (
    review &&
    (!reader.matchesSummary(review) ||
      ((dataPlan || review.arms?.[0]?.reader_pair !== undefined) &&
        (!dataPlan ||
          studioArmPinError(dataPlan, catalog) ||
          review.action_name !== 'launch_eval_run' ||
          review.calibration_mode ||
          review.study_binding?.ontology_access !== undefined ||
          review.job_key !== dataPlan.job_key ||
          review.attempts !== dataPlan.attempts ||
          (dataPlan.n_concurrent !== undefined && review.n_concurrent !== dataPlan.n_concurrent) ||
          canonicalJsonStringify(review.arms) !== canonicalJsonStringify(dataPlan.arms))))
  ) {
    return (
      <Alert variant="destructive" data-testid="step9-launch-error">
        <AlertTitle>Measurement is on hold</AlertTitle>
        <AlertDescription className="space-y-2">
          <p>The prepared setup differs from the locked data comparison. Review the settings before trying again.</p>
          <Button type="button" variant="outline" size="sm" onClick={launch.dismiss} data-testid="step9-dismiss-btn">
            Return to review
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  const isConfirmStep = state.kind === 'confirming_card' || state.kind === 'submitting_confirm';
  const showResultOnly =
    state.kind === 'confirmed' &&
    (guided || state.guided || state.result.partial_launch || Boolean(state.result.failed_children?.length));

  const studyDetails = contextResult.ok && (
    <dl className="grid grid-cols-1 gap-2 rounded-md border border-border bg-muted/20 p-3 sm:grid-cols-2">
      <div>
        <dt className="text-muted-foreground">Locked Study</dt>
        <dd className="font-mono">
          {contextResult.context.studyId} &middot; rev {contextResult.context.studyRevision}
        </dd>
      </div>
      <div>
        <dt className="text-muted-foreground">Job &amp; Suite</dt>
        <dd className="font-mono">
          {contextResult.context.jobKey} &middot; {contextResult.context.suite}
        </dd>
      </div>
      <div>
        <dt className="text-muted-foreground">Sealed Digests</dt>
        <dd className="font-mono">
          card:{contextResult.context.valueCardDigest.slice(0, 12)} &middot; lock:
          {contextResult.context.studyLockDigest.slice(0, 12)}
        </dd>
      </div>
      <div>
        <dt className="text-muted-foreground">Calibrated Suite Digest</dt>
        <dd className="font-mono">
          {contextResult.context.studySuiteDigest.slice(0, 12)} (receipt {contextResult.context.calibrationId})
        </dd>
      </div>
      <div className="sm:col-span-2">
        <dt className="text-muted-foreground">
          {contextResult.context.candidateArms.length
            ? `Current setup and ${contextResult.context.candidateArms.length} candidate(s)`
            : 'Current setup only'}{' '}
          ( attempts {contextResult.context.attempts} · concurrency {contextResult.context.nConcurrent})
        </dt>
        <dd className="mt-1 flex flex-wrap gap-1.5">
          <Badge variant="outline" className="font-mono text-[11px]">
            current (U)
          </Badge>
          {contextResult.context.candidateArms.map((arm) => (
            <Badge key={arm.name} variant="secondary" className="font-mono text-[11px]">
              {arm.name}
            </Badge>
          ))}
        </dd>
      </div>
    </dl>
  );
  const receipt = guided && contextResult.ok && contextResult.context.withWarning ? latest : null;
  const summary = contextResult.ok && (
    <div className="space-y-3">
      {contextResult.context.withWarning && !pilot && (
        <Alert data-testid="step9-calibration-warning">
          <AlertTriangle className="size-4" aria-hidden="true" />
          <AlertTitle className="text-xs">Calibrated with warnings</AlertTitle>
          <AlertDescription className="text-xs">
            {receipt ? (
              <div className="space-y-1">
                <p>Review these checks before launching. A missing result leaves that check unverified.</p>
                <p>
                  Reference pass {formatTrustPct(receipt.known_answer_reference_pass)} · No-op pass{' '}
                  {formatTrustPct(receipt.known_answer_nop_pass)} · False-pass upper bound{' '}
                  {formatTrustPct(receipt.known_answer_fp_upper_bound)}
                </p>
                <p>
                  Identical setups — {receipt.aa_verdict ?? 'missing'} · Known regression —{' '}
                  {receipt.known_bad_verdict ?? 'missing'}
                  {receipt.known_good_verdict && ` · Known improvement — ${receipt.known_good_verdict}`}
                </p>
              </div>
            ) : guided ? (
              'The saved checks include warnings. Review the results before continuing.'
            ) : (
              <>
                Step 8 calibration receipt {contextResult.context.calibrationId} passed with warnings. Review the Step 8
                caveats before confirming the measurement run.
              </>
            )}
          </AlertDescription>
        </Alert>
      )}

      {!guided && studyDetails}
      {guided && !isConfirmStep && (
        <p className="text-sm">
          {dataPlan
            ? 'Both setups'
            : contextResult.context.candidateArms.length
              ? `Current setup vs. ${contextResult.context.candidateArms.map((arm) => arm.name).join(', ')}`
              : 'Current setup only'}{' '}
          · {contextResult.context.attempts} {dataPlan && contextResult.context.attempts === 1 ? 'attempt' : 'attempts'}{' '}
          per task
        </p>
      )}
      {dataPlan && !isConfirmStep && <ReaderMeasurementPlan plan={dataPlan} protectedStudy={protectedStudy} />}
      {reader.restrictedSandbox && !isConfirmStep && (
        <>
          <p>
            The known-answer check verified hidden names inside the Sandboxes and released access. Answer quality still
            needs measurement. {!reader.controlledQuery && RESTRICTED_SANDBOX_NOTICE}
          </p>
          {reader.controlledQuery && <ControlledQueryNotice />}
        </>
      )}
      {reader.visibility && !isConfirmStep && <SyntheticNamesNotice visibility={reader.visibility} />}
    </div>
  );
  return (
    <div className="space-y-3" data-testid="step9-launch-panel">
      {pilot && (
        <p data-testid="first-readout-limit" className="rounded-md border border-border p-3 text-sm">
          {PILOT_LIMIT}
        </p>
      )}
      {!showResultOnly && !(guided && isConfirmStep) && (
        <Card>
          <CardHeader className="pb-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-1">
                <CardTitle className="flex items-center gap-2 text-base">
                  <ShieldCheck className="size-4" aria-hidden="true" />
                  <span>{title}</span>
                </CardTitle>
                <CardDescription className="text-xs">
                  {study.arms_plan?.baseline_only
                    ? 'Run the current setup alone to measure performance on your benchmark.'
                    : 'Compare the selected configurations against the current setup.'}{' '}
                  {pilot
                    ? 'The grader evidence and setup are rechecked before launch.'
                    : 'The study and calibration are verified before you confirm.'}
                </CardDescription>
              </div>
              {onRefreshCalibrations && (!guided || !contextResult.ok) && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onRefreshCalibrations}
                  disabled={busy || launch.busy}
                >
                  <RefreshCw className="mr-1.5 size-3.5" aria-hidden="true" />
                  Refresh
                </Button>
              )}
            </div>
          </CardHeader>

          <CardContent className="space-y-4 text-xs">
            {!contextResult.ok ? (
              <Alert data-testid="step9-launch-blocked">
                <AlertTriangle className="size-4" aria-hidden="true" />
                <AlertTitle className="text-xs">
                  {guided ? 'Measurement is on hold' : 'Step 9 launch unavailable until preconditions pass'}
                </AlertTitle>
                <AlertDescription className="space-y-2 text-xs">
                  <div>{guidance(contextResult.reason)}</div>
                  {contextResult.needsCalibration && onGoStep8 && (
                    <div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={onGoStep8}
                        data-testid="step9-go-step8-btn"
                      >
                        {guided ? 'Review checks' : 'Open Step 8 Trust Check'}
                      </Button>
                    </div>
                  )}
                </AlertDescription>
              </Alert>
            ) : (
              summary
            )}

            {(!guided || contextResult.ok) && (
              <div className="flex flex-wrap items-center justify-end gap-2">
                <Button
                  type="button"
                  size="sm"
                  data-testid="prepare-step9-launch-btn"
                  disabled={!launch.canPrepare || busy || isConfirmStep}
                  onClick={() => void launch.prepareLaunch()}
                >
                  <Play className="mr-1.5 size-3.5" aria-hidden="true" />
                  {state.kind === 'preparing'
                    ? 'Preparing launch…'
                    : guided
                      ? 'Review cost and launch details'
                      : 'Prepare Study Launch (Step 9)'}
                </Button>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {state.kind === 'error' && (
        <Alert variant="destructive" data-testid="step9-launch-error">
          <AlertTriangle className="size-4" aria-hidden="true" />
          <AlertTitle className="flex items-center justify-between gap-2 text-xs">
            <span>
              {guided ? (
                'I couldn’t start this measurement'
              ) : (
                <>
                  Step 9 Measurement Launch —{' '}
                  {state.code === 'STUDY_PLAN_DRIFT' ? 'Study plan drift detected' : 'Refused'}
                </>
              )}
            </span>
            <Button type="button" variant="ghost" size="sm" onClick={launch.dismiss} data-testid="step9-dismiss-btn">
              Dismiss
            </Button>
          </AlertTitle>
          <AlertDescription className="space-y-1 text-xs">
            <div>{protectedError || guidance(state.error)}</div>
            {!protectedError && state.nextAction && (
              <div className="text-muted-foreground">{guidance(state.nextAction)}</div>
            )}
          </AlertDescription>
        </Alert>
      )}

      {state.kind === 'confirmed' && (
        <StudioLaunchResult
          result={state.result}
          prefix="step9"
          guided={guided}
          title={guided ? 'Measurement' : 'Step 9 Study Measurement'}
          dismiss={launch.dismiss}
        />
      )}

      {state.kind === 'confirmed' &&
        guided &&
        onMeasurementStarted &&
        state.result.run_id &&
        !incompleteLaunch(state.result) && (
          <Button data-testid="resume-measurement" onClick={() => onMeasurementStarted(String(state.result.run_id))}>
            View measurement
          </Button>
        )}
      {isConfirmStep && (
        <Card data-testid="step9-confirm-card">
          <CardHeader className="pb-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <CardTitle className="flex items-center gap-2 text-sm">
                  <ShieldCheck className="size-4" aria-hidden="true" />
                  <span>{guided ? 'Launch this measurement?' : 'Confirm Step 9 Study Measurement Launch'}</span>
                </CardTitle>
                <CardDescription className="text-xs">
                  {guided
                    ? 'Confirming runs the reviewed setups against your benchmark. Model charges may apply.'
                    : 'Review the signed broker plan below. No Databricks Job starts until you click Confirm & Launch.'}
                </CardDescription>
              </div>
              {!guided && (
                <Badge variant="outline" className="font-mono text-xs">
                  {state.prepared.card.action_name}
                </Badge>
              )}
            </div>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            {guided && summary}
            <StudyLaunchPlan study={study} card={state.prepared.card} guided={guided} measurement />
            {reader.visibility && <SyntheticNamesNotice visibility={reader.visibility} />}

            {state.prepared.card.requires_unknown_cost_ack && (
              <div className="flex items-start gap-2 rounded-md border border-border bg-muted/40 p-2.5">
                <Checkbox
                  id="step9-ack-unknown-cost"
                  data-testid="step9-ack-unknown-cost"
                  checked={state.ackUnknownCost}
                  disabled={state.kind === 'submitting_confirm'}
                  onCheckedChange={(checked) => launch.setAckUnknownCost(checked === true)}
                />
                <Label htmlFor="step9-ack-unknown-cost" className="cursor-pointer text-xs leading-snug">
                  {guided ? (
                    <UnknownCost card={state.prepared.card} />
                  ) : (
                    (state.prepared.card.unknown_cost_warning ??
                    'Estimated cost is unknown. I acknowledge this launch counts against the per-launch maximum cap.')
                  )}
                </Label>
              </div>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={launch.dismiss}
                disabled={state.kind === 'submitting_confirm'}
                data-testid="step9-cancel-btn"
              >
                Cancel
              </Button>
              <Button
                type="button"
                size="sm"
                onClick={() => void launch.confirmPending()}
                disabled={state.kind === 'submitting_confirm' || !launch.canConfirm || (studioOnce && busy)}
                data-testid="step9-confirm-btn"
              >
                <Play className="mr-1.5 size-3.5" aria-hidden="true" />
                {state.kind === 'submitting_confirm'
                  ? 'Launching…'
                  : guided
                    ? 'Confirm and measure'
                    : 'Confirm & Launch Study Run'}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
