import { useContext, useEffect, useEffectEvent, useRef, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { TrustCheckLaunchCard } from '@/components/studio/TrustCheckLaunchCard';
import { TrustCheckPanel, type TrustCheckLoadState } from '@/components/studio/TrustCheckPanel';
import { incompleteLaunch } from '@/lib/study-submission';
import { KitContext } from '@/lib/kit';
import { isStudyStatusLaunchable } from '@/lib/studies';
import { resolveStep9LaunchContext } from '@/lib/study-launch-actions';
import { selectLatestMatchingCalibrationReceipt } from '@/lib/trust-check';
import { useTrustCheckLaunch } from '@/lib/use-trust-check-launch';
import type { StudySpecRevision } from '../../../../shared/study-types';

export interface TrustCheckControllerProps {
  study: StudySpecRevision;
  loadState: TrustCheckLoadState;
  canEdit: boolean;
  guided?: boolean;
  busy?: boolean;
  onRefresh?: () => void;
  onProceedStep9?: () => void;
}

export function TrustCheckController(props: TrustCheckControllerProps) {
  const { study, canEdit } = props;
  const catalog = useContext(KitContext)?.catalog?.trim() || undefined;
  // Scope the card, receipt watch and handoff together, including a return to a previous study.
  const key = JSON.stringify([
    study.study_id,
    study.revision_num,
    study.study_lock_digest,
    study.value_card_digest,
    isStudyStatusLaunchable(study.status),
    catalog,
    canEdit,
  ]);
  return <ScopedTrustCheck key={key} {...props} catalog={catalog} />;
}

function ScopedTrustCheck({
  study,
  loadState,
  canEdit,
  guided = false,
  busy = false,
  onRefresh,
  onProceedStep9,
  catalog,
}: TrustCheckControllerProps & { catalog?: string }) {
  const launch = useTrustCheckLaunch({
    study,
    catalog,
    guided,
    canEdit: canEdit && (!guided || isStudyStatusLaunchable(study.status)),
    onLaunchSucceeded: onRefresh,
  });
  const { state } = launch;
  const followGuidedRun = state.kind === 'confirmed' && state.guided && state.launchKind === 'calibration';
  const panel = (
    <TrustCheckPanel
      guided={guided}
      study={study}
      loadState={loadState}
      canEdit={canEdit}
      busy={busy || launch.busy || state.kind === 'reviewing'}
      onRefresh={onRefresh}
      onLaunchKnownAnswer={launch.onLaunchKnownAnswer}
      onLaunchCalibration={launch.onLaunchCalibration}
      onProceedStep9={onProceedStep9}
    />
  );

  return (
    <div className="space-y-3" data-testid="trust-check-controller">
      {followGuidedRun && !incompleteLaunch(state.result) ? (
        <CalibrationFollowUp
          runId={String(state.result.run_id ?? '').trim()}
          study={study}
          loadState={loadState}
          canEdit={canEdit}
          busy={busy}
          catalog={catalog}
          onRefresh={onRefresh}
          onProceedStep9={
            onProceedStep9
              ? () => {
                  // A matching receipt has been consumed. A later visit to review
                  // calibration must not push the user straight back to launch.
                  launch.dismiss();
                  onProceedStep9();
                }
              : undefined
          }
        >
          {panel}
        </CalibrationFollowUp>
      ) : !guided || state.kind === 'idle' || state.kind === 'confirmed' ? (
        panel
      ) : null}
      <TrustCheckLaunchCard launch={launch} guided={guided || followGuidedRun} busy={guided && busy} />
    </div>
  );
}

// Only mounted for an explicitly confirmed guided calibration. The parent owns receipt reads
// and switches to loading during each request. Never prepare another action from this watch.
function CalibrationFollowUp({
  runId,
  study,
  loadState,
  canEdit,
  busy,
  catalog,
  onRefresh,
  onProceedStep9,
  children,
}: TrustCheckControllerProps & { runId: string; catalog?: string; children: React.ReactNode }) {
  const receipts = loadState.kind === 'ready' ? loadState.calibrations : [];
  const latest = selectLatestMatchingCalibrationReceipt(study, receipts);
  // Jobs returns the raw run id. The gate writes job-{{job.run_id}} in bundles/evals/resources/jobs.yml.
  const jobId = runId.replace(/^job-/, '');
  const matched = Boolean(jobId && latest?.gate_cal_run_id?.replace(/^job-/, '') === jobId);
  const eligible =
    matched &&
    Boolean(latest?.calibration_id?.trim()) &&
    resolveStep9LaunchContext(study, receipts, canEdit, catalog).ok;
  const proceeded = useRef(false);
  useEffect(() => {
    if (!eligible || busy || !onProceedStep9 || proceeded.current) return;
    proceeded.current = true;
    onProceedStep9();
  }, [eligible, busy, onProceedStep9]);

  const [finished, setFinished] = useState(false);
  const refresh = useEffectEvent(() => {
    if (!matched && !busy && loadState.kind !== 'loading') onRefresh?.();
  });
  const watching = Boolean(onRefresh && jobId && !finished && !matched);
  const started = useRef(false);
  // A later manual refresh may temporarily hide the receipt. Never restart the timer budget.
  if (matched && !finished) setFinished(true);
  useEffect(() => {
    if (finished || !jobId) return;
    if (!started.current) {
      started.current = true;
      refresh();
    }
    const timer = setInterval(refresh, 15_000);
    const end = setTimeout(() => {
      clearInterval(timer);
      setFinished(true);
    }, 15 * 60_000);
    return () => {
      clearInterval(timer);
      clearTimeout(end);
    };
  }, [finished, jobId]);

  if (matched || (finished && loadState.kind === 'loading')) return children;
  return (
    <div className="space-y-2 text-sm" data-testid="trust-check-waiting">
      <p role="status">
        {watching
          ? 'Waiting for the calibration result. We’ll check for up to 15 minutes and open measurement review if it passes.'
          : 'No matching calibration result yet. Check the job and refresh the receipt when it finishes.'}
      </p>
      {loadState.kind === 'error' && (
        <p className="text-destructive">
          {loadState.error} {loadState.nextAction}
        </p>
      )}
      {onRefresh && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={busy || loadState.kind === 'loading'}
          onClick={onRefresh}
        >
          Refresh receipt
        </Button>
      )}
    </div>
  );
}
