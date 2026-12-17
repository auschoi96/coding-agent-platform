import { Button } from '@databricks/appkit-ui/react';
import { StudyReadoutView, type StudyReadoutLoadState } from '@/components/studio/StudyReadoutView';
import { hasStudyRun, useStudyReadout } from '@/lib/use-study-readout';
import { useStudyActivity, useStudyIdentity } from '@/lib/study-submission';
import { ActivityNotice } from './StudioLaunchResult';
import type { StudySpecRevision } from '../../../../shared/study-types';

export interface StudyReadoutPanelProps {
  study: StudySpecRevision;
  overrideLoadState?: StudyReadoutLoadState;
  busy?: boolean;
  waitingForRun?: string;
  guided?: boolean;
}

export function StudyReadoutPanel({
  study,
  overrideLoadState,
  busy = false,
  waitingForRun,
  guided = false,
}: StudyReadoutPanelProps) {
  const runNumber = waitingForRun?.trim().match(/^(?:job-)?([1-9]\d*)$/)?.[1];
  const runId = runNumber && `job-${runNumber}`;
  const activity = useStudyActivity(study, guided && !!runId && !overrideLoadState, 'measurement');
  const tracking = activity.measurement;
  const blocked =
    guided &&
    !overrideLoadState &&
    runNumber &&
    (tracking?.runId && tracking.runId !== runNumber
      ? 'Another measurement was recorded. Reopen the saved study to verify the latest result.'
      : activity.problem ||
        (!tracking && 'I couldn’t verify the submitted measurement. Check its status before starting again.'));
  const scope = JSON.stringify([useStudyIdentity(), study.study_lock_digest, study.value_card_digest]);
  const readout = useStudyReadout(study.study_id, study.revision_num, !overrideLoadState && !blocked, runId, scope);
  if (blocked) return <ActivityNotice message={blocked} refresh={activity.refresh} />;
  const state = overrideLoadState ?? readout.loadState;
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

  const found = hasStudyRun(state, runId);
  const failed = state.kind === 'query_failed' || state.kind === 'unavailable';
  const waitingForFirstResult =
    !overrideLoadState && !readout.timedOut && (state.kind === 'loading' || state.kind === 'confirmed_empty');
  let status = `Waiting for results from ${runId}. Checking automatically.`;
  if (found) status = `Results for ${runId} are in the readout.`;
  else if (readout.timedOut) status = `Automatic checks for ${runId} ended after two hours. Check again later.`;
  else if (failed) status = `Couldn’t check results for ${runId}. Automatic checks stopped.`;
  else if (overrideLoadState) status = `No results for ${runId} in this readout.`;
  if (guided)
    status = found
      ? 'Measurement results are ready.'
      : readout.timedOut
        ? 'Results haven’t arrived after two hours. Automatic checks have stopped.'
        : failed
          ? 'I couldn’t load the results. Automatic checks have stopped.'
          : overrideLoadState
            ? 'No matching result is available.'
            : 'The measurement finished. I’m checking for scores…';

  return (
    <>
      <p role="status" className="text-sm">
        {status}
        {!found && state.kind === 'partial' && state.runs.length > 0 && ' Results below are from other runs.'}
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
