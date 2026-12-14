// Thin Step 10 wrapper connecting GET /api/cc/studies/:id/readout to StudyReadoutView
// so StudyStudio.tsx needs only a minimal mount hunk.

import { StudyReadoutView, type StudyReadoutLoadState } from '@/components/studio/StudyReadoutView';
import { useStudyReadout } from '@/lib/use-study-readout';
import type { StudySpecRevision } from '../../../../shared/study-types';

export interface StudyReadoutPanelProps {
  study: StudySpecRevision;
  overrideLoadState?: StudyReadoutLoadState;
  busy?: boolean;
}

export function StudyReadoutPanel({ study, overrideLoadState, busy = false }: StudyReadoutPanelProps) {
  const readout = useStudyReadout(study.study_id, study.revision_num, !overrideLoadState);
  return (
    <StudyReadoutView
      study={study}
      loadState={overrideLoadState ?? readout.loadState}
      busy={busy}
      onRefresh={overrideLoadState ? undefined : readout.refresh}
    />
  );
}
