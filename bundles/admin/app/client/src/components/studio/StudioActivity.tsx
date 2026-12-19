import { useEffect, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { useJson } from '@/lib/kit';
import { studioApi, taskReceipts } from '@/lib/studio-operations';
import type {
  StudioExperienceResponse,
  StudioOperation,
  StudioOperationEventsResponse,
} from '../../../../shared/studio-operations';
import type { StudySpecRevision } from '../../../../shared/study-types';

export function StudioActivity({ study }: { study: StudySpecRevision }) {
  const { data, loading, error, reload } = useJson<StudioExperienceResponse>(studioApi(study) + '/experience');
  let operations: StudioOperation[] | undefined;
  try {
    if (data) {
      taskReceipts(study, data);
      operations = data.operations;
    }
  } catch {
    /* Never render another revision. */
  }
  const running = operations?.some((o) => o.status === 'running');
  useEffect(() => {
    if (!running || loading) return;
    const timer = setTimeout(reload, 5000);
    return () => clearTimeout(timer);
  }, [running, loading, reload]);
  return (
    <section className="space-y-3 text-sm" aria-label="Activity">
      <h2 className="font-semibold">Activity · Revision {study.revision_num}</h2>
      {loading && <p role="status">Checking saved activity…</p>}
      {!loading && (error || !operations) && <p role="alert">Couldn’t verify this study’s activity.</p>}
      {operations?.length === 0 && <p>No preparation or verification requests recorded for this version.</p>}
      {operations?.map((op) => (
        <Events key={op.operationId} op={op} study={study} />
      ))}
      <Button size="sm" variant="outline" disabled={loading} onClick={reload}>
        Refresh activity
      </Button>
    </section>
  );
}

function Events({ op, study }: { op: StudioOperation; study: StudySpecRevision }) {
  const [open, setOpen] = useState(false);
  const [after, setAfter] = useState(0);
  const { data, error, loading } = useJson<StudioOperationEventsResponse>(
    open
      ? `/api/cc/studies/${encodeURIComponent(study.study_id)}/operations/${op.operationId}/events?after=${after}&v=${op.version}`
      : null
  );
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer">
        {op.corrects
          ? 'Corrected copy of ' + op.corrects.taskSlug
          : op.command === 'prepare'
            ? 'Preparation'
            : 'Verification'}{' '}
        · {op.status === 'reconcile' ? 'Outcome uncertain' : op.status} · {op.tasks.length} saved
      </summary>
      {loading ? (
        <p role="status">Loading…</p>
      ) : error ? (
        <p role="alert">Activity unavailable.</p>
      ) : (
        data?.operation.operationId === op.operationId && (
          <>
            {op.corrects && (
              <p>Original verification run {op.corrects.run}. The corrected copy has its own verification history.</p>
            )}
            <ol>
              {data.events.map((e) => (
                <li className="break-words py-1 text-xs" key={e.version}>
                  {new Date(e.at).toLocaleString()} · {e.phase} {e.taskSlug} {e.run && ' · Run ' + e.run}
                </li>
              ))}
            </ol>
            {!!after && (
              <Button variant="ghost" onClick={() => setAfter(0)}>
                First events
              </Button>
            )}
            {data.hasMore && (
              <Button variant="ghost" onClick={() => setAfter(data.nextCursor)}>
                More events
              </Button>
            )}
          </>
        )
      )}
    </details>
  );
}
