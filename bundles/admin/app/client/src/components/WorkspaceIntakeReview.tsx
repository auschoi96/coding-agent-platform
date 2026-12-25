import { sessionKey, snapshotLabel, type WorkspacePick } from '@/lib/workspace-intake';

const statusLabels = {
  ready: 'Ready',
  running: 'Running',
  registered: 'Registered',
  failed: 'Failed',
  unconfirmed: 'Unconfirmed',
};

export function WorkspaceIntakeReview({
  picks,
  issues,
  busy,
  onChange,
}: {
  picks: WorkspacePick[];
  issues: (string | null)[];
  busy: boolean;
  onChange: (picks: WorkspacePick[]) => void;
}) {
  const done = picks.filter((pick) => pick.status === 'registered').length;
  const failed = picks.filter((pick) => pick.status === 'failed').length;
  const update = (index: number, patch: Partial<Pick<WorkspacePick, 'exampleId' | 'label'>>) => {
    onChange(picks.map((pick, i) => (i === index ? { ...pick, ...patch } : pick)));
  };

  return (
    <div className="space-y-2" data-testid="workspace-review-list">
      <p className="text-sm text-muted-foreground">
        Check each example ID and outcome. The work type, goal and notes apply to all sessions. Keep this page open
        while intake runs one session at a time.
      </p>
      <p className="text-sm font-medium" role="status">
        {done} of {picks.length} registered{failed > 0 && ` · ${failed} failed`}
      </p>
      <ol className="divide-y divide-border rounded-md border border-border">
        {picks.map((pick, i) => (
          <li key={sessionKey(pick)} data-testid={`workspace-row-${i}`} className="space-y-2 p-3 text-xs">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="break-all">
                {i + 1}. {pick.sourceKind} · <code>{pick.sessionId}</code> · {snapshotLabel(pick)}
              </span>
              <span className="font-medium">
                {busy && pick.status === 'ready' ? 'Waiting' : statusLabels[pick.status]}
              </span>
            </div>
            <fieldset
              disabled={busy || pick.status === 'registered' || pick.status === 'unconfirmed'}
              className="grid gap-3 sm:grid-cols-2"
            >
              <label className="space-y-1">
                <span>Example ID</span>
                <input
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 font-mono text-sm"
                  data-testid={`workspace-example-${i}`}
                  aria-label={`Example ID for session ${i + 1}`}
                  aria-invalid={Boolean(issues[i])}
                  value={pick.exampleId}
                  onChange={(e) => update(i, { exampleId: e.target.value })}
                />
              </label>
              <label className="space-y-1">
                <span>Session outcome</span>
                <select
                  className="w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm"
                  data-testid={`workspace-label-${i}`}
                  aria-label={`Outcome for session ${i + 1}`}
                  value={pick.label}
                  onChange={(e) => update(i, { label: e.target.value as WorkspacePick['label'] })}
                >
                  <option value="good">Good</option>
                  <option value="bad">Bad</option>
                  <option value="partly">Partly correct</option>
                </select>
              </label>
            </fieldset>
            {(issues[i] || pick.error) && (
              <p role="alert" className="break-words text-destructive">
                {issues[i] || pick.error}
              </p>
            )}
          </li>
        ))}
      </ol>
    </div>
  );
}
