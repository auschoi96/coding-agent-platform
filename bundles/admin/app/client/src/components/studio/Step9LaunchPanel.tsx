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
import { StudioLaunchResult } from './StudioLaunchResult';
import { incompleteLaunch } from '@/lib/study-submission';
import { KitContext } from '@/lib/kit';
import { formatTrustPct, selectLatestMatchingCalibrationReceipt } from '@/lib/trust-check';
import { useStudyLaunch } from '@/lib/use-study-launch';
import { StudyLaunchPlan } from '@/components/studio/TrustCheckLaunchCard';
import type { TrustCheckLoadState } from '@/components/studio/TrustCheckPanel';
import type { StudySpecRevision } from '../../../../shared/study-types';

export interface Step9LaunchPanelProps {
  study: StudySpecRevision;
  trustLoadState: TrustCheckLoadState;
  canEdit: boolean;
  busy?: boolean;
  guided?: boolean;
  onMeasurementStarted?: (runId: string) => void;
  onRefreshCalibrations?: () => void;
  onGoStep8?: () => void;
}

export function Step9LaunchPanel({
  study,
  trustLoadState,
  canEdit,
  busy = false,
  guided = false,
  onMeasurementStarted,
  onRefreshCalibrations,
  onGoStep8,
}: Step9LaunchPanelProps) {
  const kit = useContext(KitContext);
  const catalog = kit?.catalog?.trim() || undefined;
  const calibrations = trustLoadState.kind === 'ready' ? trustLoadState.calibrations : [];
  const launch = useStudyLaunch({
    study,
    guided,
    calibrations,
    canEdit,
    catalog,
    onLaunchSucceeded: (runId) => {
      if (guided) onMeasurementStarted?.(runId);
      else onRefreshCalibrations?.();
    },
  });

  const title = guided ? 'Review your measurement' : 'Step 9 — Study-Bound Measurement Launch';
  if (trustLoadState.kind === 'loading') {
    return (
      <Card data-testid="step9-launch-panel">
        <CardHeader>
          <CardTitle className="text-base">{title}</CardTitle>
          <CardDescription>Checking Step 8 calibration receipts for the sealed study digests…</CardDescription>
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
            <AlertTitle>Unable to verify Step 8 calibration receipts</AlertTitle>
            <AlertDescription className="space-y-1 text-xs">
              <div>{trustLoadState.error}</div>
              {trustLoadState.nextAction && <div className="text-muted-foreground">{trustLoadState.nextAction}</div>}
            </AlertDescription>
          </Alert>
          {onRefreshCalibrations && (
            <Button type="button" variant="outline" size="sm" onClick={onRefreshCalibrations} disabled={busy}>
              <RefreshCw className="mr-1.5 size-3.5" aria-hidden="true" />
              Retry calibration check
            </Button>
          )}
        </CardContent>
      </Card>
    );
  }

  const { contextResult, state } = launch;
  if (state.kind === 'submitted') return <p role="status">Measurement submitted. Waiting for the workspace run ID…</p>;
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
  const receipt =
    guided && contextResult.ok && contextResult.context.withWarning
      ? selectLatestMatchingCalibrationReceipt(study, calibrations)
      : null;
  const summary = contextResult.ok && (
    <div className="space-y-3">
      {contextResult.context.withWarning && (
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
            ) : (
              <>
                Step 8 calibration receipt {contextResult.context.calibrationId} passed with warnings. Review the Step 8
                caveats before confirming the measurement run.
              </>
            )}
          </AlertDescription>
        </Alert>
      )}

      {guided ? (
        <>
          <p className="text-sm">
            {contextResult.context.candidateArms.length
              ? `Current setup vs. ${contextResult.context.candidateArms.map((arm) => arm.name).join(', ')}`
              : 'Current setup only'}{' '}
            · {contextResult.context.attempts} attempts per task
          </p>
          <details className="space-y-2 [overflow-wrap:anywhere]">
            <summary className="cursor-pointer">Locked study and calibration details</summary>
            {studyDetails}
            {onRefreshCalibrations && !isConfirmStep && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy || launch.busy}
                onClick={onRefreshCalibrations}
              >
                Refresh receipt
              </Button>
            )}
          </details>
        </>
      ) : (
        studyDetails
      )}
    </div>
  );
  return (
    <div className="space-y-3" data-testid="step9-launch-panel">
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
                  The study and calibration are verified before you confirm.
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
                <AlertTitle className="text-xs">Step 9 launch unavailable until preconditions pass</AlertTitle>
                <AlertDescription className="space-y-2 text-xs">
                  <div>{contextResult.reason}</div>
                  {contextResult.needsCalibration && onGoStep8 && (
                    <div>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={onGoStep8}
                        data-testid="step9-go-step8-btn"
                      >
                        Open Step 8 Trust Check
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
              Step 9 Measurement Launch — {state.code === 'STUDY_PLAN_DRIFT' ? 'Study plan drift detected' : 'Refused'}
            </span>
            <Button type="button" variant="ghost" size="sm" onClick={launch.dismiss} data-testid="step9-dismiss-btn">
              Dismiss
            </Button>
          </AlertTitle>
          <AlertDescription className="space-y-1 text-xs">
            <div>{state.error}</div>
            {state.nextAction && <div className="text-muted-foreground">{state.nextAction}</div>}
          </AlertDescription>
        </Alert>
      )}

      {state.kind === 'confirmed' && (
        <StudioLaunchResult
          result={state.result}
          prefix="step9"
          title="Step 9 Study Measurement"
          dismiss={launch.dismiss}
        />
      )}

      {state.kind === 'confirmed' &&
        guided &&
        onMeasurementStarted &&
        state.result.run_id &&
        !incompleteLaunch(state.result) && (
          <Button data-testid="resume-measurement" onClick={() => onMeasurementStarted(String(state.result.run_id))}>
            View results for run {state.result.run_id}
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
                    ? 'Confirming starts a job against your locked benchmark.'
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
            <StudyLaunchPlan card={state.prepared.card} guided={guided} measurement />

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
                  {state.prepared.card.unknown_cost_warning ??
                    'Estimated cost is unknown. I acknowledge this launch counts against the per-launch maximum cap.'}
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
                disabled={state.kind === 'submitting_confirm' || !launch.canConfirm || (guided && busy)}
                data-testid="step9-confirm-btn"
              >
                <Play className="mr-1.5 size-3.5" aria-hidden="true" />
                {state.kind === 'submitting_confirm' ? 'Launching…' : 'Confirm & Launch Study Run'}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
