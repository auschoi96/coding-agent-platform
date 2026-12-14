// Self-contained Step 8 Trust Check controller wrapping TrustCheckPanel + two-step broker launch card.
//
// Keeps StudyStudio.tsx edits strictly to mount props while wiring Layer A (`launch_known_answer`),
// Layer B (`calibration_mode: true`), and Step 9 handoff (`onProceedStep9`).

import { TrustCheckLaunchCard } from '@/components/studio/TrustCheckLaunchCard';
import { TrustCheckPanel, type TrustCheckLoadState } from '@/components/studio/TrustCheckPanel';
import { useTrustCheckLaunch } from '@/lib/use-trust-check-launch';
import type { StudySpecRevision } from '../../../../shared/study-types';

export interface TrustCheckControllerProps {
  study: StudySpecRevision;
  loadState: TrustCheckLoadState;
  canEdit: boolean;
  busy?: boolean;
  onRefresh?: () => void;
  onProceedStep9?: () => void;
}

export function TrustCheckController({
  study,
  loadState,
  canEdit,
  busy = false,
  onRefresh,
  onProceedStep9,
}: TrustCheckControllerProps) {
  const launch = useTrustCheckLaunch({
    study,
    canEdit,
    onLaunchSucceeded: onRefresh,
  });

  return (
    <div className="space-y-3" data-testid="trust-check-controller">
      <TrustCheckPanel
        study={study}
        loadState={loadState}
        canEdit={canEdit}
        busy={busy || launch.busy}
        onRefresh={onRefresh}
        onLaunchKnownAnswer={launch.onLaunchKnownAnswer}
        onLaunchCalibration={launch.onLaunchCalibration}
        onProceedStep9={onProceedStep9}
      />
      <TrustCheckLaunchCard launch={launch} />
    </div>
  );
}
