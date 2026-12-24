import { useEffect, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { StudyReadoutView, type StudyReadoutLoadState } from '@/components/studio/StudyReadoutView';
import { hasReaderPlan, hasStudyRun, useStudyReadout } from '@/lib/use-study-readout';
import { useStudyActivity, useStudyIdentity, useStudioOnce } from '@/lib/study-submission';
import { MeasurementProgress, MeasurementStopped, MeasurementSubmitted } from './MeasurementProgress';
import { ActivityNotice, TrialAccess } from './StudioLaunchResult';
import type { StudySpecRevision } from '../../../../shared/study-types';

export interface StudyReadoutPanelProps {
  study: StudySpecRevision;
  overrideLoadState?: StudyReadoutLoadState;
  busy?: boolean;
  waitingForRun?: string;
  watchLatest?: boolean;
  visible?: boolean;
  onWaitingChange?: (waiting: boolean) => void;
  guided?: boolean;
}

export function StudyReadoutPanel({
  study,
  overrideLoadState,
  busy = false,
  waitingForRun,
  watchLatest = false,
  visible = true,
  onWaitingChange,
  guided = false,
}: StudyReadoutPanelProps) {
  const requested = waitingForRun?.trim().match(/^(?:job-)?([1-9]\d*)$/)?.[1];
  const watch = useStudioOnce(guided) && visible && (!!requested || watchLatest) && !overrideLoadState;
  const activity = useStudyActivity(study, watch, 'measurement');
  const tracking = activity.measurement;
  const scope = JSON.stringify([
    useStudyIdentity(),
    study.study_id,
    study.revision_num,
    study.study_lock_digest,
    study.value_card_digest,
  ]);
  // A direct results link may discover its run through history. Remember only its
  // ID so a missing or replaced row can never switch the panel to older scores.
  const [observed, setObserved] = useState<{ scope: string; id: string }>();
  const pinned = watch && watchLatest && observed?.scope === scope ? observed.id : undefined;
  if (watch && watchLatest && !requested && !pinned && tracking?.runId) setObserved({ scope, id: tracking.runId });
  const runNumber = requested ?? pinned ?? (watchLatest ? tracking?.runId : undefined);
  const runId = runNumber ? `job-${runNumber}` : undefined;
  const blocked =
    watch &&
    (tracking?.runId && runNumber && tracking.runId !== runNumber
      ? 'Another measurement was recorded. Reopen the saved study to verify the latest result.'
      : activity.problem ||
        (runNumber &&
          !tracking &&
          'I couldn’t verify the submitted measurement. Check its status before starting again.'));
  // Reader results always require both sides and the sealed plan, including
  // when a saved study opens without a launch watcher.
  const plan = watch || hasReaderPlan(study.arms_plan) ? study.arms_plan : undefined;
  const readout = useStudyReadout(
    study.study_id,
    study.revision_num,
    visible && !overrideLoadState && !blocked,
    runId,
    scope,
    plan
  );
  const state = overrideLoadState ?? readout.loadState;
  const found = !!runId && hasStudyRun(state, runId, plan);
  const waiting = !!blocked || (!!runId && !found);
  useEffect(() => {
    if (visible) onWaitingChange?.(waiting);
  }, [onWaitingChange, visible, waiting]);
  if (!visible) return null;
  const check = tracking?.runId && tracking.runId === runNumber && (
    <TrialAccess check={tracking.access} domain={study.arms_plan?.ontology_domain} />
  );
  if (blocked) {
    if (activity.pendingMeasurement && !tracking?.runId) return <MeasurementSubmitted refresh={activity.refresh} />;
    if (activity.liveMeasurement && activity.liveMeasurement.runId === runNumber)
      return <MeasurementProgress study={study} {...activity.liveMeasurement} refresh={activity.refresh} />;
    if (tracking?.stopped && tracking.runId && tracking.runId === runNumber)
      return (
        <div className="space-y-2">
          {check}
          <MeasurementStopped
            runId={tracking.runId}
            stopped={tracking.stopped}
            refresh={activity.refresh}
            paired={hasReaderPlan(study.arms_plan)}
          />
        </div>
      );
    return <ActivityNotice message={blocked} refresh={activity.refresh} />;
  }
  const view = (
    <StudyReadoutView
      study={study}
      guided={guided}
      focusRun={runId}
      loadState={state}
      busy={busy}
      onRefresh={overrideLoadState ? undefined : readout.refresh}
    />
  );
  if (!runId) return view;

  const failed = state.kind === 'query_failed' || state.kind === 'unavailable';
  const partial = !found && state.kind === 'partial' && state.runs.some((r) => r.comparison === runId);
  const waitingForFirstResult =
    !overrideLoadState &&
    !readout.timedOut &&
    (state.kind === 'loading' || state.kind === 'confirmed_empty' || (watch && state.kind === 'partial' && !found));
  let status = `Waiting for results from ${runId}. Checking automatically.`;
  if (found) status = `Results for ${runId} are in the readout.`;
  else if (readout.timedOut) status = `Automatic checks for ${runId} ended after two hours. Check again later.`;
  else if (failed) status = `Couldn’t check results for ${runId}. Automatic checks stopped.`;
  else if (overrideLoadState) status = `No results for ${runId} in this readout.`;
  const incomplete =
    found &&
    state.kind === 'partial' &&
    state.runs.some((r) => r.comparison === runId && r.verdict === 'incomplete' && !r.observedSetup?.noPriorBaseline);
  if (guided)
    status = found
      ? incomplete
        ? 'The measurement finished with incomplete evidence. Check coverage before interpreting scores.'
        : 'Measurement results are ready.'
      : readout.timedOut
        ? 'Results haven’t arrived after two hours. Automatic checks have stopped.'
        : failed
          ? 'I couldn’t load the results. Automatic checks have stopped.'
          : overrideLoadState
            ? 'No matching result is available.'
            : partial
              ? 'Some setup results are still missing. I’m checking for the rest…'
              : 'The measurement finished. I’m checking for scores…';

  return (
    <>
      {check}
      {guided && waitingForFirstResult && (
        <progress className="block h-1.5 w-full accent-primary" aria-label="Waiting for verified results" />
      )}
      <p role="status" className="text-sm">
        {status}
        {!found &&
          !partial &&
          !waitingForFirstResult &&
          state.kind === 'partial' &&
          state.runs.length > 0 &&
          ' Results below are from other runs.'}
      </p>
      {waitingForFirstResult ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={readout.refresh}
          disabled={busy || state.kind === 'loading'}
        >
          Refresh
        </Button>
      ) : (
        view
      )}
    </>
  );
}
