import { useContext, useEffect, useEffectEvent, useRef, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { TrustCheckLaunchCard } from '@/components/studio/TrustCheckLaunchCard';
import { TrustCheckPanel, type TrustCheckLoadState } from '@/components/studio/TrustCheckPanel';
import { incompleteLaunch, useStudyActivity, useStudyIdentity, useStudioOnce } from '@/lib/study-submission';
import { studioText } from '@/lib/studio-language';
import { ActivityNotice, CalibrationStatus, TrialAccess } from './StudioLaunchResult';
import { MeasurementSubmitted } from './MeasurementProgress';
import { KitContext } from '@/lib/kit';
import { createVisibilityAwareScheduler } from '@/lib/poll-visibility';
import { isStudyStatusLaunchable } from '@/lib/studies';
import { resolveStep9LaunchContext } from '@/lib/study-launch-actions';
import { selectLatestMatchingCalibrationReceipt } from '@/lib/trust-check';
import { useTrustCheckLaunch } from '@/lib/use-trust-check-launch';
import type { StudySpecRevision } from '../../../../shared/study-types';

export interface TrustCheckControllerProps {
  study: StudySpecRevision;
  loadState: TrustCheckLoadState;
  canEdit: boolean;
  readerHold?: boolean;
  guided?: boolean;
  visible?: boolean;
  busy?: boolean;
  onRefresh?: () => void;
  onProceedStep9?: () => void;
  onMeasurementStarted?: (runId: string) => void;
}

export function TrustCheckController(props: TrustCheckControllerProps) {
  const { study, canEdit } = props;
  const catalog = useContext(KitContext)?.catalog?.trim() || undefined;
  // Scope the card, receipt watch and handoff together, including a return to a previous study.
  const key = JSON.stringify([
    useStudyIdentity(),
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
  readerHold,
  guided = false,
  visible = true,
  busy = false,
  onRefresh,
  onProceedStep9,
  onMeasurementStarted,
  catalog,
}: TrustCheckControllerProps & { catalog?: string }) {
  const pilot = study.claims_matrix?.measurement_mode === 'pilot';
  const studioOnce = useStudioOnce(guided || pilot);
  const workspaceUrl = useContext(KitContext)?.workspaceUrl;
  const activity = useStudyActivity(
    study,
    visible && studioOnce && canEdit && isStudyStatusLaunchable(study.status),
    'trust'
  );
  const knownAnswerCompleted = activity.known?.status === 'succeeded';
  const launch = useTrustCheckLaunch({
    study,
    catalog,
    guided,
    studioOnce,
    canEdit: canEdit && !readerHold && (!studioOnce || isStudyStatusLaunchable(study.status)),
    onLaunchSucceeded: onRefresh,
    beforeConfirm: visible ? activity.verify : () => Promise.resolve(false),
    knownAnswerCompleted,
  });
  const { state } = launch;
  // Guided review unmounts the panel. Retain an explicit choice through cancel
  // and retry, scoped to this caller, revision, and lock.
  const [workers, setWorkers] = useState<number>();
  const [stopped, setStopped] = useState(false);
  const followGuidedRun =
    state.kind === 'confirmed' && state.guided && state.launchKind === 'calibration' && !incompleteLaunch(state.result);
  const recovered = pilot
    ? knownAnswerCompleted
      ? activity.known?.runId
      : undefined
    : activity.calibration?.status === 'succeeded'
      ? activity.calibration.runId
      : undefined;
  const manualCalibration = state.kind === 'confirmed' && !state.guided && state.launchKind === 'calibration';
  const runId = manualCalibration
    ? undefined
    : (recovered ?? (followGuidedRun ? String(state.result.run_id ?? '').trim() : undefined));
  const measured = activity.measurement;
  const measurementId =
    measured && (measured.status === 'running' || measured.status === 'succeeded' || measured.stopped)
      ? measured.runId
      : null;
  const routed = useRef<string | null>(null);
  useEffect(() => {
    if (!guided || !measurementId || !onMeasurementStarted || busy || routed.current === measurementId) return;
    routed.current = measurementId;
    onMeasurementStarted(measurementId);
  }, [guided, measurementId, onMeasurementStarted, busy]);
  if (!visible) return null;
  if (measurementId && !guided)
    return (
      <Button disabled={busy || !onMeasurementStarted} onClick={() => onMeasurementStarted?.(measurementId)}>
        View measurement
      </Button>
    );
  if (measurementId) return <p role="status">Opening your measurement…</p>;
  if (activity.pendingMeasurement) return <MeasurementSubmitted refresh={activity.refresh} />;
  if (readerHold && activity.known?.status !== 'running' && activity.calibration?.status !== 'running') return null;
  // A response from the confirmation call is a dispatch receipt only. Never
  // advance to a paid check while activity is unknown or a run is pending.
  const incomplete = state.kind === 'confirmed' && incompleteLaunch(state.result);
  // Enrich only the current calibration's waiting notice. Other unfinished history takes
  // priority, and only the existing receipt watch below can advance to measurement review.
  const calibration = activity.calibration;
  const access = (calibration ?? activity.known)?.access;
  const check = access && <TrialAccess check={access} domain={study.arms_plan?.ontology_domain} />;
  if (
    access &&
    !['started', 'verified'].includes(access.state) &&
    (calibration ?? activity.known)?.status === 'running'
  )
    return (
      <div className="space-y-2">
        {check}
        <p role="status">Access check failed. Waiting for the workspace to finish closing this run.</p>
      </div>
    );
  const runningId =
    calibration?.status === 'running' &&
    (!activity.known || activity.known.status === 'succeeded') &&
    !measured &&
    !incomplete &&
    (state.kind !== 'confirmed' ||
      (state.launchKind === 'calibration' && String(state.result.run_id).replace(/^job-/, '') === calibration.runId))
      ? calibration.runId
      : null;
  const stopWatching = guided && !manualCalibration && (runId || runningId) && !stopped && (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid="trust-check-dismiss-btn"
        onClick={() => setStopped(true)}
      >
        Stay on this screen
      </Button>
      <span>This stops the next review from opening automatically. It does not cancel the job.</span>
    </div>
  );
  const notice =
    activity.problem &&
    (runningId && calibration?.calibration ? (
      <CalibrationStatus
        runId={runningId}
        details={calibration.calibration}
        workspaceUrl={workspaceUrl}
        refresh={activity.refresh}
        stopped={stopped}
      />
    ) : (
      <ActivityNotice message={activity.problem} refresh={activity.refresh} progress={activity.progress} />
    ));
  if (
    activity.problem &&
    !incomplete &&
    (!followGuidedRun || stopped) &&
    state.kind !== 'preparing' &&
    state.kind !== 'confirming'
  ) {
    return (runningId && stopWatching) || check ? (
      <div className="space-y-2">
        {check}
        {notice}
        {stopWatching}
      </div>
    ) : (
      notice
    );
  }
  const expectedRun = guided || pilot ? (stopped ? runId : undefined) : recovered;
  if (expectedRun && loadState.kind === 'ready') {
    const latest = selectLatestMatchingCalibrationReceipt(study, loadState.calibrations);
    const match = pilot ? String(latest?.known_answer_job_run_id) : latest?.gate_cal_run_id?.replace(/^job-/, '');
    if (match !== expectedRun.replace(/^job-/, '')) {
      return (
        <ActivityNotice
          message="The matching check result hasn’t arrived yet. An earlier result cannot clear this run."
          refresh={() => {
            activity.refresh();
            onRefresh?.();
          }}
        />
      );
    }
  }
  const panel = (
    <TrustCheckPanel
      guided={guided}
      knownAnswerCompleted={knownAnswerCompleted}
      study={study}
      loadState={loadState}
      canEdit={canEdit}
      busy={busy || launch.busy || state.kind === 'reviewing'}
      onRefresh={onRefresh}
      onLaunchKnownAnswer={launch.onLaunchKnownAnswer}
      workers={workers}
      onWorkersChange={setWorkers}
      onLaunchCalibration={pilot || recovered ? undefined : launch.onLaunchCalibration}
      onProceedStep9={onProceedStep9}
    />
  );

  return (
    <div className="space-y-3" data-testid="trust-check-controller">
      {check}
      {runId && !stopped && (pilot || guided || followGuidedRun) ? (
        <CalibrationFollowUp
          runId={runId}
          study={study}
          loadState={loadState}
          canEdit={canEdit}
          busy={busy || !!activity.problem}
          waiting={notice}
          catalog={catalog}
          onRefresh={onRefresh}
          onProceedStep9={
            onProceedStep9
              ? () => {
                  // A matching receipt has been consumed. A later visit to review
                  // calibration must not push the user straight back to launch.
                  setStopped(true);
                  onProceedStep9();
                }
              : undefined
          }
        >
          {panel}
        </CalibrationFollowUp>
      ) : !guided || state.kind === 'idle' || (state.kind === 'confirmed' && !incomplete) ? (
        panel
      ) : null}
      {!(guided && state.kind === 'confirmed' && !incomplete && !manualCalibration) && (
        <TrustCheckLaunchCard
          launch={launch}
          study={study}
          guided={guided || followGuidedRun}
          busy={studioOnce && busy}
        />
      )}
      {stopWatching}
    </div>
  );
}

// Only mounted for a confirmed or recovered calibration. The parent owns receipt reads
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
  waiting,
}: TrustCheckControllerProps & {
  runId: string;
  catalog?: string;
  children: React.ReactNode;
  waiting?: React.ReactNode;
}) {
  const receipts = loadState.kind === 'ready' ? loadState.calibrations : [];
  const latest = selectLatestMatchingCalibrationReceipt(study, receipts);
  // Jobs returns the raw run id. The gate writes job-{{job.run_id}} in bundles/evals/resources/jobs.yml.
  const jobId = runId.replace(/^job-/, '');
  const pilot = study.claims_matrix?.measurement_mode === 'pilot';
  const matched = Boolean(
    jobId && (pilot ? String(latest?.known_answer_job_run_id) : latest?.gate_cal_run_id?.replace(/^job-/, '')) === jobId
  );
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
  const failures = useRef(0);
  const refresh = useEffectEvent(() => {
    if (matched || busy || loadState.kind === 'loading') return;
    failures.current = loadState.kind === 'error' ? failures.current + 1 : 0;
    if (failures.current > 3) setFinished(true);
    else onRefresh?.();
  });
  const watching = Boolean(onRefresh && jobId && !finished && !matched);
  const started = useRef(false);
  // A later manual refresh may temporarily hide the receipt. Never restart the timer budget.
  if (matched && !finished) setFinished(true);
  useEffect(() => {
    if (!watching || waiting) return;
    const scheduler = createVisibilityAwareScheduler(() => {
      started.current = true;
      refresh();
      scheduler.schedule(15_000);
    });
    if (started.current) scheduler.schedule(15_000);
    else scheduler.runNow();
    const end = setTimeout(() => {
      scheduler.stop();
      setFinished(true);
    }, 15 * 60_000);
    return () => {
      scheduler.stop();
      clearTimeout(end);
    };
  }, [watching, jobId, waiting]);

  if (waiting) return waiting;
  if (matched || (finished && loadState.kind === 'loading')) return children;
  return (
    <div className="space-y-2 text-sm" data-testid="trust-check-waiting">
      <p role="status">
        {watching
          ? pilot
            ? 'Checking the saved grader result before opening measurement review.'
            : 'Waiting for the consistency result. I’ll check for up to 15 minutes and open measurement review if it passes.'
          : 'The matching result hasn’t arrived yet. Check again when the run finishes.'}
      </p>
      {loadState.kind === 'error' && (
        <p className="text-destructive">
          {studioText(loadState.error)} {loadState.nextAction && studioText(loadState.nextAction)}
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
          Check for results
        </Button>
      )}
    </div>
  );
}
