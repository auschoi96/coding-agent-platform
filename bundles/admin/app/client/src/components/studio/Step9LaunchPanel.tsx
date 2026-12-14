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
import { AlertTriangle, CheckCircle2, Play, RefreshCw, ShieldCheck } from 'lucide-react';
import { KitContext } from '@/lib/kit';
import { useStudyLaunch } from '@/lib/use-study-launch';
import type { TrustCheckLoadState } from '@/components/studio/TrustCheckPanel';
import type { StudySpecRevision } from '../../../../shared/study-types';

export interface Step9LaunchPanelProps {
  study: StudySpecRevision;
  trustLoadState: TrustCheckLoadState;
  canEdit: boolean;
  busy?: boolean;
  onRefreshCalibrations?: () => void;
  onGoStep8?: () => void;
}

function safeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' ? u.toString() : null;
  } catch {
    return null;
  }
}

function formatBrokerCost(usd: number | null | undefined): string {
  if (typeof usd !== 'number' || !Number.isFinite(usd)) return 'unknown';
  return `$${usd.toFixed(2)}`;
}

export function Step9LaunchPanel({
  study,
  trustLoadState,
  canEdit,
  busy = false,
  onRefreshCalibrations,
  onGoStep8,
}: Step9LaunchPanelProps) {
  const kit = useContext(KitContext);
  const catalog = kit?.catalog?.trim() || undefined;
  const calibrations = trustLoadState.kind === 'ready' ? trustLoadState.calibrations : [];
  const launch = useStudyLaunch({
    study,
    calibrations,
    canEdit,
    catalog,
    onLaunchSucceeded: onRefreshCalibrations,
  });

  if (trustLoadState.kind === 'loading') {
    return (
      <Card data-testid="step9-launch-panel">
        <CardHeader>
          <CardTitle className="text-base">Step 9 — Study-Bound Measurement Launch</CardTitle>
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
          <CardTitle className="text-base">Step 9 — Study-Bound Measurement Launch</CardTitle>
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
  const isConfirmStep = state.kind === 'confirming_card' || state.kind === 'submitting_confirm';

  return (
    <div className="space-y-3" data-testid="step9-launch-panel">
      <Card>
        <CardHeader className="pb-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="space-y-1">
              <CardTitle className="flex items-center gap-2 text-base">
                <ShieldCheck className="size-4" aria-hidden="true" />
                <span>Step 9 — Study-Bound Measurement Launch</span>
              </CardTitle>
              <CardDescription className="text-xs">
                {study.arms_plan?.baseline_only
                  ? 'Run the current setup alone to measure performance on your benchmark.'
                  : 'Compare the selected configurations against the current setup.'}{' '}
                The study and calibration are verified before you confirm.
              </CardDescription>
            </div>
            {onRefreshCalibrations && (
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
            <div className="space-y-3">
              {contextResult.context.withWarning && (
                <Alert data-testid="step9-calibration-warning">
                  <AlertTriangle className="size-4" aria-hidden="true" />
                  <AlertTitle className="text-xs">Calibrated with warnings</AlertTitle>
                  <AlertDescription className="text-xs">
                    Step 8 calibration receipt {contextResult.context.calibrationId} passed with warnings. Review the
                    Step 8 caveats before confirming the measurement run.
                  </AlertDescription>
                </Alert>
              )}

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
                    {contextResult.context.studySuiteDigest.slice(0, 12)} (receipt {contextResult.context.calibrationId}
                    )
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
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              size="sm"
              data-testid="prepare-step9-launch-btn"
              disabled={!launch.canPrepare || busy || isConfirmStep}
              onClick={() => void launch.prepareLaunch()}
            >
              <Play className="mr-1.5 size-3.5" aria-hidden="true" />
              {state.kind === 'preparing' ? 'Preparing launch…' : 'Prepare Study Launch (Step 9)'}
            </Button>
          </div>
        </CardContent>
      </Card>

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
        <Alert data-testid="step9-confirmed">
          <CheckCircle2 className="size-4 text-primary" aria-hidden="true" />
          <AlertTitle className="flex items-center justify-between gap-2 text-xs">
            <span>Step 9 Study Measurement launched</span>
            <Button type="button" variant="ghost" size="sm" onClick={launch.dismiss} data-testid="step9-dismiss-btn">
              Dismiss
            </Button>
          </AlertTitle>
          <AlertDescription className="space-y-1 text-xs">
            <div className="font-mono">
              run_id: {state.result.run_id} &middot; action_id: {state.result.action_id} &middot; job:{' '}
              {state.result.job_key}
            </div>
            {safeHttpsUrl(state.result.result_ref) && (
              <div>
                <a
                  href={safeHttpsUrl(state.result.result_ref)!}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="underline"
                >
                  Open Databricks Job run
                </a>
              </div>
            )}
            {state.result.audit_warning && <div className="text-destructive">{state.result.audit_warning}</div>}
          </AlertDescription>
        </Alert>
      )}

      {isConfirmStep && (
        <Card data-testid="step9-confirm-card">
          <CardHeader className="pb-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                <CardTitle className="flex items-center gap-2 text-sm">
                  <ShieldCheck className="size-4" aria-hidden="true" />
                  <span>Confirm Step 9 Study Measurement Launch</span>
                </CardTitle>
                <CardDescription className="text-xs">
                  Review the signed broker plan below. No Databricks Job starts until you click Confirm &amp; Launch.
                </CardDescription>
              </div>
              <Badge variant="outline" className="font-mono text-xs">
                {state.prepared.card.action_name}
              </Badge>
            </div>
          </CardHeader>
          <CardContent className="space-y-3 text-xs">
            <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div>
                <dt className="text-muted-foreground">Target Resource</dt>
                <dd className="font-mono">{state.prepared.card.target_resource}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Locked Suite</dt>
                <dd className="font-mono">{state.prepared.card.suite}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Estimated Cost</dt>
                <dd className="font-mono" data-testid="step9-estimated-cost">
                  {formatBrokerCost(state.prepared.card.estimated_cost_usd)}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">24h Spend / Cap</dt>
                <dd className="font-mono">
                  ${state.prepared.card.daily_spent_usd.toFixed(2)} / ${state.prepared.card.daily_cap_usd.toFixed(2)}{' '}
                  (max ${state.prepared.card.max_launch_usd.toFixed(2)}/launch)
                </dd>
              </div>
              {state.prepared.card.study_binding && (
                <div className="sm:col-span-2" data-testid="step9-study-binding">
                  <dt className="text-muted-foreground">Study Provenance Binding</dt>
                  <dd className="font-mono">
                    study: {state.prepared.card.study_binding.study_id} rev{' '}
                    {state.prepared.card.study_binding.study_revision} &middot; kind:{' '}
                    {state.prepared.card.study_binding.study_run_kind} &middot; value_card:{' '}
                    {state.prepared.card.study_binding.value_card_digest.slice(0, 12)} &middot; study_lock:{' '}
                    {state.prepared.card.study_binding.study_lock_digest.slice(0, 12)}
                  </dd>
                </div>
              )}
            </dl>

            <p className="text-muted-foreground">{state.prepared.card.cost_basis_note}</p>
            <p className="text-muted-foreground">{state.prepared.card.audit_notice}</p>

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
                disabled={state.kind === 'submitting_confirm' || !launch.canConfirm}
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
