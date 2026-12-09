import { useCallback, useEffect, useState } from 'react';
import { Alert, AlertDescription, AlertTitle, Badge, Button } from '@databricks/appkit-ui/react';
import { AlertTriangle, FileCode2, Save } from 'lucide-react';
import { Failed } from '@/components/ui';
import type {
  EditableStagedTaskFile,
  StagedBenchmarkTaskSummary,
  StagedTaskEditResponse,
  StagedTaskEditableFilesResponse,
} from '../../../shared/benchmark-types';

const DEFAULT_NEW_METRICS_JSON = JSON.stringify(
  {
    schema_version: 2,
    metrics: {
      example_metric: {
        kind: 'side',
        direction: 'higher_is_better',
        range: [0, 1],
        source: 'collector',
        description: 'Replace with your task metric before saving',
      },
    },
  },
  null,
  2
);

export function TaskAdvancedEditor({
  staged,
  onTaskEdited,
}: {
  staged: StagedBenchmarkTaskSummary;
  onTaskEdited: (updated: StagedBenchmarkTaskSummary, proofInvalidated: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [files, setFiles] = useState<EditableStagedTaskFile[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [selectedPath, setSelectedPath] = useState<string>('instruction.md');
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const loadFiles = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await fetch(`/api/cc/benchmarks/staged-task/${encodeURIComponent(staged.stagingId)}/files`);
      const raw = (await r.json().catch(() => null)) as (StagedTaskEditableFilesResponse & { error?: string }) | null;
      if (!r.ok || !raw || !Array.isArray(raw.files)) {
        setError(raw?.error ?? `Could not load editable task files (HTTP ${r.status}).`);
        return;
      }
      setFiles(raw.files);
      const nextDrafts: Record<string, string> = {};
      for (const f of raw.files) {
        nextDrafts[f.relPath] = f.content;
      }
      setDrafts(nextDrafts);
      setSelectedPath((prev) =>
        raw.files.some((f) => f.relPath === prev) ? prev : (raw.files[0]?.relPath ?? 'instruction.md')
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [staged.stagingId]);

  useEffect(() => {
    // Reset local editor buffers whenever a different staged task is selected.
    setOpen(false);
    setFiles([]);
    setDrafts({});
    setSelectedPath('instruction.md');
    setError(null);
    setSavedNotice(null);
  }, [staged.stagingId]);

  const editablePaths = Object.keys(drafts).sort((a, b) => a.localeCompare(b));
  const dirtyPaths = editablePaths.filter((p) => {
    const orig = files.find((f) => f.relPath === p);
    return !orig || orig.content !== drafts[p];
  });
  const hasMetricsFile = editablePaths.includes('tests/metrics.json');

  const handleSave = async () => {
    if (dirtyPaths.length === 0) return;
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      const edits = dirtyPaths.map((relPath) => ({ relPath, content: drafts[relPath] ?? '' }));
      const r = await fetch(`/api/cc/benchmarks/staged-task/${encodeURIComponent(staged.stagingId)}/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CAP-Request': '1' },
        body: JSON.stringify({ edits }),
      });
      const raw = (await r.json().catch(() => null)) as (StagedTaskEditResponse & { error?: string }) | null;
      if (!r.ok || !raw?.staged) {
        setError(raw?.error ?? `Saving task edits failed (HTTP ${r.status}).`);
        return;
      }
      const nextFiles: EditableStagedTaskFile[] = editablePaths.map((relPath) => {
        const content = drafts[relPath] ?? '';
        const meta = raw.staged.files.find((f) => f.relPath === relPath);
        return {
          relPath,
          content,
          bytes: meta?.bytes ?? content.length,
          sha256: meta?.sha256 ?? '',
        };
      });
      setFiles(nextFiles);
      if (raw.changed) {
        setSavedNotice(
          `Saved ${dirtyPaths.join(', ')} (new checksum ${raw.newChecksum.slice(0, 12)}). Prior proof invalidated — run Prove again before setting a gating margin.`
        );
      } else {
        setSavedNotice('No content changes detected; checksum unchanged.');
      }
      onTaskEdited(raw.staged, raw.proofInvalidated);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <details
      open={open}
      onToggle={(e) => {
        const nextOpen = (e.currentTarget as HTMLDetailsElement).open;
        setOpen(nextOpen);
        if (nextOpen && files.length === 0 && !loading) {
          void loadFiles();
        }
      }}
      data-testid="task-advanced-editor"
      className="rounded-md border border-border/80 bg-background px-3 py-2 text-xs"
    >
      <summary className="cursor-pointer font-medium text-foreground select-none flex items-center gap-1.5">
        <FileCode2 className="size-3.5 text-muted-foreground" aria-hidden="true" />
        <span>Advanced — Edit task files (instruction, metrics, hidden tests)</span>
        {dirtyPaths.length > 0 && (
          <Badge variant="secondary" className="text-[10px] ml-1">
            {dirtyPaths.length} unsaved
          </Badge>
        )}
      </summary>

      <div className="mt-2.5 space-y-3">
        <Alert className="border-warning/50 bg-warning/10 py-2" data-testid="task-edit-invalidation-notice">
          <AlertTriangle className="size-4 text-warning-foreground" />
          <AlertTitle className="text-xs font-semibold">Editing forces re-Prove</AlertTitle>
          <AlertDescription className="text-[11px] leading-relaxed">
            Any edit to <code>instruction.md</code>, <code>tests/metrics.json</code>, or hidden test scripts changes the
            task checksum, invalidates any prior proof, and requires running <strong>Prove</strong> again before setting
            a gating margin.
          </AlertDescription>
        </Alert>

        {error && <Failed error={error} />}
        {savedNotice && (
          <div
            data-testid="task-edit-saved-notice"
            className="rounded border border-primary/40 bg-primary/5 px-2.5 py-1.5 text-[11px] text-foreground"
          >
            {savedNotice}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {editablePaths.map((relPath) => {
              const isDirty = dirtyPaths.includes(relPath);
              const isActive = selectedPath === relPath;
              return (
                <Button
                  key={relPath}
                  type="button"
                  size="sm"
                  variant={isActive ? 'secondary' : 'outline'}
                  data-testid={`task-edit-file-${relPath}`}
                  onClick={() => setSelectedPath(relPath)}
                  className="font-mono text-[11px] h-7 px-2"
                >
                  {relPath}
                  {isDirty ? ' *' : ''}
                </Button>
              );
            })}
            {!hasMetricsFile && editablePaths.length > 0 && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-testid="task-edit-add-metrics-btn"
                onClick={() => {
                  setDrafts((prev) => ({ ...prev, 'tests/metrics.json': DEFAULT_NEW_METRICS_JSON }));
                  setSelectedPath('tests/metrics.json');
                }}
                className="font-mono text-[11px] h-7 px-2"
              >
                + tests/metrics.json
              </Button>
            )}
          </div>
          {editablePaths.length === 0 && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="load-task-files-btn"
              disabled={loading}
              onClick={() => void loadFiles()}
            >
              {loading ? 'Loading files…' : 'Load task files'}
            </Button>
          )}
        </div>

        {editablePaths.length > 0 && selectedPath in drafts && (
          <div className="space-y-1.5">
            <label
              htmlFor="task-advanced-editor-textarea"
              className="text-[11px] font-mono text-muted-foreground block"
            >
              Editing <code>{selectedPath}</code>
            </label>
            <textarea
              id="task-advanced-editor-textarea"
              data-testid="task-edit-textarea"
              aria-label={`Edit ${selectedPath}`}
              rows={8}
              value={drafts[selectedPath] ?? ''}
              onChange={(e) => {
                const val = e.target.value;
                setDrafts((prev) => ({ ...prev, [selectedPath]: val }));
              }}
              className="w-full rounded-md border border-border bg-background p-2 font-mono text-xs leading-relaxed"
            />
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={saving || dirtyPaths.length === 0}
                onClick={() => {
                  const reset: Record<string, string> = {};
                  for (const f of files) reset[f.relPath] = f.content;
                  setDrafts(reset);
                  setSavedNotice(null);
                  setError(null);
                }}
              >
                Revert edits
              </Button>
              <Button
                type="button"
                size="sm"
                data-testid="save-task-edits-btn"
                disabled={saving || dirtyPaths.length === 0}
                onClick={() => void handleSave()}
              >
                <Save className="size-3.5 mr-1.5" aria-hidden="true" />
                {saving ? 'Saving edits…' : 'Save edits & invalidate proof'}
              </Button>
            </div>
          </div>
        )}
      </div>
    </details>
  );
}
