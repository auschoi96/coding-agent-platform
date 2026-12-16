import { Button } from '@databricks/appkit-ui/react';
import { StudyReadoutView, type StudyReadoutLoadState } from '@/components/studio/StudyReadoutView';
import { hasStudyRun, useStudyReadout } from '@/lib/use-study-readout';
import type { StudySpecRevision } from '../../../../shared/study-types';

export interface StudyReadoutPanelProps {
  study: StudySpecRevision;
  overrideLoadState?: StudyReadoutLoadState;
  busy?: boolean;
  waitingForRun?: string;
}

export function StudyReadoutPanel({ study, overrideLoadState, busy = false, waitingForRun }: StudyReadoutPanelProps) {
  const runNumber = waitingForRun?.trim().match(/^(?:job-)?([1-9]\d*)$/)?.[1];
  const runId = runNumber && `job-${runNumber}`;
  const readout = useStudyReadout(study.study_id, study.revision_num, !overrideLoadState, runId);
  const state = overrideLoadState ?? readout.loadState;
  const view = (
    <StudyReadoutView
      study={study}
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
