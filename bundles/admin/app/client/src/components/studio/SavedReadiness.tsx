import type { ReactNode } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { StudioReadinessPanel } from './StudyDesignPreview';
import { useJson } from '@/lib/kit';
import type { StudioReadiness } from '../../../../shared/studio-readiness';
import type { StudySpecRevision } from '../../../../shared/study-types';

interface Snapshot {
  studyId: string;
  revision: number;
  readiness: StudioReadiness;
}

// Remount the request on a revision change even though the endpoint URL stays the same.
export function SavedReadiness({
  study,
  children,
}: {
  study: StudySpecRevision;
  children?: (canPrepare: boolean, readiness?: StudioReadiness) => ReactNode;
}) {
  const { data, loading, error, errorStatus, reload } = useJson<Snapshot>(
    `/api/cc/studies/${encodeURIComponent(study.study_id)}/readiness`
  );
  const current =
    !loading && !error && data?.studyId === study.study_id && data.revision === study.revision_num
      ? data.readiness
      : null;
  return (
    <div className="space-y-3">
      {current ? (
        <StudioReadinessPanel study={study} readiness={current} />
      ) : (
        <p role="status">
          {loading
            ? 'Checking what can run…'
            : errorStatus === 403
              ? 'Your account cannot check readiness for this study. Ask the owner to verify the setup.'
              : data
                ? 'This study changed. Reopen the latest revision.'
                : 'I couldn’t check this design. Your saved work is unchanged.'}
        </p>
      )}
      {!loading &&
        (!current?.canPrepare ||
          current.inventory.registry?.state === 'partial' ||
          (current.execution.kind === 'sdk' && !current.suggestedPlan && !study.arms_plan) ||
          current.inventory.ontology?.state === 'unavailable') && (
          <Button type="button" size="sm" variant="outline" onClick={reload}>
            Recheck readiness
          </Button>
        )}
      {errorStatus !== 403 && children?.(current?.canPrepare === true, current ?? undefined)}
    </div>
  );
}
