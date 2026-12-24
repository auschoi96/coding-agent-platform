import { useContext, useId, useState, type ReactNode } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { StudioReadinessPanel } from './StudyDesignPreview';
import { ChatSetup } from '@/lib/studio-setup';
import { escapeInvisibleChars } from '@/lib/assistant';
import { useJson } from '@/lib/kit';
import type { StudioReadiness } from '../../../../shared/studio-readiness';
import type { StudySpecRevision } from '../../../../shared/study-types';

interface Snapshot {
  studyId: string;
  revision: number;
  readiness: StudioReadiness;
}

// Read-only review of the proposed cases. A saved plan does not establish that a
// matching suite is installed or that the two readers can run it.
export function SavedDraftActions({ study, disabled }: { study: StudySpecRevision; disabled: boolean }) {
  const chat = useContext(ChatSetup);
  const [open, setOpen] = useState(false);
  const id = useId();
  const data = study.purpose_brief?.execution?.kind === 'data';
  const matrix = study.claims_matrix;
  if (!matrix?.rows.length || (!data && !chat?.editCriteria)) return null;
  return (
    <div className="space-y-3 [overflow-wrap:anywhere]">
      <div className="flex flex-wrap gap-2">
        {data && (
          <Button
            type="button"
            size="sm"
            className="h-auto min-h-9 max-w-full whitespace-normal py-2"
            data-testid="studio-review-data-plan"
            disabled={chat?.working}
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen(!open)}
          >
            {open ? 'Hide cases and requirements' : 'Review cases and requirements'}
          </Button>
        )}
        {chat?.editCriteria && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="studio-edit-saved-criteria"
            disabled={disabled || chat.working}
            onClick={chat.editCriteria}
          >
            Edit success criteria
          </Button>
        )}
      </div>
      {data && (
        <section id={id} hidden={!open} className="space-y-3 rounded-lg border border-border p-3">
          <h4 className="font-semibold">Before you compare the two datasets</h4>
          <p>These are proposed cases. Saving a revision leaves installed benchmarks and previous results unchanged.</p>
          {matrix.suite_name && (
            <p>
              Planned suite · <code>{escapeInvisibleChars(matrix.suite_name)}</code>
            </p>
          )}
          <ol className="list-decimal space-y-1 pl-5">
            <li>
              Confirm the benchmark version, original questions and pass rules. Count alternate phrasings separately.
            </li>
            <li>
              Use the same facts, cutoff, agent, model and tools on both sides. Verify that each reader can retrieve
              only its assigned data.
            </li>
            <li>
              Keep expected answers private to the independent grader. Check that each lookup completed before
              interpreting a missing answer.
            </li>
          </ol>
          <p>
            Studio needs support for separate readers before it can prepare this comparison. Reviewing the plan does not
            grant access or start a run.
          </p>
          <h4 className="font-semibold">Cases in revision {study.revision_num}</h4>
          <ol className="list-decimal space-y-3 pl-5">
            {matrix.rows.map((row) => (
              <li key={row.task_slug}>
                <p>{escapeInvisibleChars(row.prompt_goal)}</p>
                <p className="text-muted-foreground">
                  Required · {escapeInvisibleChars(row.required_metrics?.join(', ') || row.gating_reward_rule)}
                </p>
                {row.report_only_metrics.length > 0 && (
                  <p className="text-muted-foreground">
                    Report only · {row.report_only_metrics.map(escapeInvisibleChars).join(', ')}
                  </p>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
    </div>
  );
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
  const separateReaders = study.purpose_brief?.execution?.kind === 'data';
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
        !(current && separateReaders) &&
        (!current?.canPrepare ||
          current.inventory.registry?.state === 'partial' ||
          (current.execution.kind === 'sdk' && !current.suggestedPlan && !study.arms_plan) ||
          current.inventory.ontology?.state === 'unavailable') && (
          <Button type="button" size="sm" variant="outline" onClick={reload}>
            Recheck readiness
          </Button>
        )}
      {errorStatus !== 403 && children?.(!separateReaders && current?.canPrepare === true, current ?? undefined)}
    </div>
  );
}
