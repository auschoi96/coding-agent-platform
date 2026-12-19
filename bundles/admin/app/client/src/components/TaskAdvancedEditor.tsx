import { type SyntheticEvent, useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription, AlertTitle, Badge, Button } from '@databricks/appkit-ui/react';
import { AlertTriangle, FileCode2, Save, Wrench } from 'lucide-react';
import { Failed } from '@/components/ui';
import type {
  EditableStagedTaskFile,
  StagedBenchmarkTaskSummary,
  StagedTaskCompileMetricsResponse,
  StagedTaskEditResponse,
  StagedTaskEditableFilesResponse,
} from '../../../shared/benchmark-types';

const COMPILED_TARGET_PATHS = ['tests/metrics.json', 'tests/collectors.json'] as const;
const EMPTY_COLLECTORS_JSON = `${JSON.stringify({ schema_version: 1, collectors: [] }, null, 2)}\n`;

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

function parseTestIdsByMetricJson(
  rawText: string
): { ok: true; value?: Record<string, string[]> } | { ok: false; error: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { ok: true };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      ok: false,
      error: 'Per-task test IDs must be a valid JSON object mapping metric name to a string array.',
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      error: 'Per-task test IDs must be a JSON object mapping metric name to a string array.',
    };
  }
  const out: Record<string, string[]> = {};
  for (const [metricName, ids] of Object.entries(parsed as Record<string, unknown>)) {
    const cleanKey = metricName.trim();
    if (!cleanKey) {
      return { ok: false, error: 'test_ids_by_metric keys must be non-empty metric names.' };
    }
    if (!Array.isArray(ids)) {
      return {
        ok: false,
        error: `test_ids_by_metric[${JSON.stringify(cleanKey)}] must be an array of non-empty test ID strings.`,
      };
    }
    const cleanIds: string[] = [];
    for (const id of ids) {
      if (typeof id !== 'string' || id.trim().length === 0) {
        return {
          ok: false,
          error: `test_ids_by_metric[${JSON.stringify(cleanKey)}] must be an array of non-empty test ID strings.`,
        };
      }
      cleanIds.push(id.trim());
    }
    out[cleanKey] = cleanIds;
  }
  return Object.keys(out).length > 0 ? { ok: true, value: out } : { ok: true };
}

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
  const [access, setAccess] = useState<{ stagingId: string; studioGenerated: boolean }>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [selectedPath, setSelectedPath] = useState<string>('instruction.md');
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [compileMode, setCompileMode] = useState<'study' | 'inline'>('study');
  const [compileStudyId, setCompileStudyId] = useState<string>('');
  const [compileMetricsJson, setCompileMetricsJson] = useState<string>('[]');
  const [compileTestIdsJson, setCompileTestIdsJson] = useState<string>('');
  const [compileCliAllowlist, setCompileCliAllowlist] = useState<string>('');
  const [compiling, setCompiling] = useState(false);
  const [compileNotice, setCompileNotice] = useState<string | null>(null);

  const activeStagingIdRef = useRef<string>(staged.stagingId);
  const requestEpochRef = useRef<number>(0);

  const loadFiles = useCallback(async () => {
    const requestStagingId = staged.stagingId;
    const epoch = requestEpochRef.current;
    setLoading(true);
    setError(null);
    try {
      const r = await fetch(`/api/cc/benchmarks/staged-task/${encodeURIComponent(requestStagingId)}/files`);
      const raw = (await r.json().catch(() => null)) as (StagedTaskEditableFilesResponse & { error?: string }) | null;
      if (activeStagingIdRef.current !== requestStagingId || requestEpochRef.current !== epoch) return;
      if (
        !r.ok ||
        raw?.stagingId !== requestStagingId ||
        typeof raw.studioGenerated !== 'boolean' ||
        !Array.isArray(raw.files)
      ) {
        setError(raw?.error ?? `Could not load editable task files (HTTP ${r.status}).`);
        return;
      }
      setAccess({ stagingId: requestStagingId, studioGenerated: raw.studioGenerated });
      setFiles(raw.files);
      if (raw.studioGenerated) return;
      const nextDrafts: Record<string, string> = {};
      for (const f of raw.files) {
        nextDrafts[f.relPath] = f.content;
      }
      setDrafts(nextDrafts);
      setSelectedPath((prev) =>
        raw.files.some((f) => f.relPath === prev) ? prev : (raw.files[0]?.relPath ?? 'instruction.md')
      );
    } catch (e) {
      if (activeStagingIdRef.current !== requestStagingId || requestEpochRef.current !== epoch) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (activeStagingIdRef.current === requestStagingId && requestEpochRef.current === epoch) {
        setLoading(false);
      }
    }
  }, [staged.stagingId]);

  useEffect(() => {
    // Reset local editor buffers and invalidate any in-flight requests whenever a different staged task is selected.
    activeStagingIdRef.current = staged.stagingId;
    requestEpochRef.current += 1;
    setOpen(false);
    setLoading(false);
    setSaving(false);
    setCompiling(false);
    setFiles([]);
    setAccess(undefined);
    setDrafts({});
    setSelectedPath('instruction.md');
    setError(null);
    setSavedNotice(null);
    setCompileNotice(null);
    setCompileStudyId('');
    setCompileMetricsJson('[]');
    setCompileTestIdsJson('');
    setCompileCliAllowlist('');
  }, [staged.stagingId]);

  const editablePaths = Object.keys(drafts).sort((a, b) => a.localeCompare(b));
  const dirtyPaths = editablePaths.filter((p) => {
    const orig = files.find((f) => f.relPath === p);
    return !orig || orig.content !== drafts[p];
  });
  const dirtyCompiledTargets = COMPILED_TARGET_PATHS.filter((p) => dirtyPaths.includes(p));
  const hasMetricsFile = editablePaths.includes('tests/metrics.json');

  const handleSave = async () => {
    if (dirtyPaths.length === 0 || compiling || saving) return;
    const requestStagingId = staged.stagingId;
    const epoch = requestEpochRef.current + 1;
    requestEpochRef.current = epoch;
    setSaving(true);
    setError(null);
    setSavedNotice(null);
    try {
      const edits = dirtyPaths.map((relPath) => ({ relPath, content: drafts[relPath] ?? '' }));
      const r = await fetch(`/api/cc/benchmarks/staged-task/${encodeURIComponent(requestStagingId)}/edit`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CAP-Request': '1' },
        body: JSON.stringify({ edits }),
      });
      const raw = (await r.json().catch(() => null)) as (StagedTaskEditResponse & { error?: string }) | null;
      if (activeStagingIdRef.current !== requestStagingId || requestEpochRef.current !== epoch) return;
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
          raw.proofInvalidated
            ? `Saved ${dirtyPaths.join(', ')} (new checksum ${raw.newChecksum.slice(0, 12)}). Prior proof invalidated — run Prove again before setting a gating margin.`
            : `Saved ${dirtyPaths.join(', ')} (new checksum ${raw.newChecksum.slice(0, 12)}).`
        );
      } else {
        setSavedNotice('No content changes detected; checksum unchanged.');
      }
      onTaskEdited(raw.staged, raw.proofInvalidated);
    } catch (e) {
      if (activeStagingIdRef.current !== requestStagingId || requestEpochRef.current !== epoch) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (activeStagingIdRef.current === requestStagingId && requestEpochRef.current === epoch) {
        setSaving(false);
      }
    }
  };

  const handleCompileMetrics = async () => {
    setError(null);
    setCompileNotice(null);
    setSavedNotice(null);

    if (dirtyCompiledTargets.length > 0) {
      setError(`Save or revert unsaved edits to ${dirtyCompiledTargets.join(', ')} before compiling metric templates.`);
      return;
    }
    if (saving || compiling || loading) return;

    const testIdsCheck = parseTestIdsByMetricJson(compileTestIdsJson);
    if (!testIdsCheck.ok) {
      setError(testIdsCheck.error);
      return;
    }

    const body: Record<string, unknown> = {};
    if (compileMode === 'study') {
      const trimmedStudyId = compileStudyId.trim();
      if (!trimmedStudyId) {
        setError('Enter a Study ID to compile metric templates from cap_evals.study_specs_v1.');
        return;
      }
      body.study_id = trimmedStudyId;
    } else {
      let parsed: unknown;
      try {
        parsed = JSON.parse(compileMetricsJson);
      } catch {
        setError('Inline metric templates must be a valid JSON array.');
        return;
      }
      if (!Array.isArray(parsed) || parsed.length === 0) {
        setError('Provide a non-empty JSON array of declarative metric templates.');
        return;
      }
      body.metrics = parsed;
      const allowedExecutables = compileCliAllowlist
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (allowedExecutables.length > 0) {
        body.subject_allowed_executables = allowedExecutables;
      }
    }
    if (testIdsCheck.value) {
      body.test_ids_by_metric = testIdsCheck.value;
    }

    const requestStagingId = staged.stagingId;
    const epoch = requestEpochRef.current + 1;
    requestEpochRef.current = epoch;
    setCompiling(true);
    try {
      const r = await fetch(`/api/cc/benchmarks/staged-task/${encodeURIComponent(requestStagingId)}/compile-metrics`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CAP-Request': '1' },
        body: JSON.stringify(body),
      });
      const raw = (await r.json().catch(() => null)) as (StagedTaskCompileMetricsResponse & { error?: string }) | null;
      if (activeStagingIdRef.current !== requestStagingId || requestEpochRef.current !== epoch) return;
      if (!r.ok || !raw?.staged || !raw.metricsDoc) {
        setError(raw?.error ?? `Compiling metric templates failed (HTTP ${r.status}).`);
        return;
      }

      // Reload canonical server files so cleared/overwritten tests/collectors.json and formatted bytes match disk.
      let reloadedFiles: EditableStagedTaskFile[] | null = null;
      try {
        const filesRes = await fetch(`/api/cc/benchmarks/staged-task/${encodeURIComponent(requestStagingId)}/files`);
        const filesRaw = (await filesRes.json().catch(() => null)) as StagedTaskEditableFilesResponse | null;
        if (activeStagingIdRef.current !== requestStagingId || requestEpochRef.current !== epoch) return;
        if (filesRes.ok && filesRaw?.stagingId === requestStagingId && Array.isArray(filesRaw.files)) {
          if (filesRaw.studioGenerated) {
            setAccess({ stagingId: requestStagingId, studioGenerated: true });
            setFiles(filesRaw.files);
            return;
          }
          reloadedFiles = filesRaw.files;
        }
      } catch {
        // Fall back to response artifacts below if canonical reload fails transiently.
      }
      if (activeStagingIdRef.current !== requestStagingId || requestEpochRef.current !== epoch) return;

      const serverHasCollectors = raw.staged.files.some((f) => f.relPath === 'tests/collectors.json');
      const fallbackCompiled: Record<string, string> = {
        'tests/metrics.json': `${JSON.stringify(raw.metricsDoc, null, 2)}\n`,
      };
      if (raw.collectorsDoc !== null) {
        fallbackCompiled['tests/collectors.json'] = `${JSON.stringify(raw.collectorsDoc, null, 2)}\n`;
      } else if (serverHasCollectors) {
        fallbackCompiled['tests/collectors.json'] = EMPTY_COLLECTORS_JSON;
      }

      if (reloadedFiles) {
        const byPath = new Map<string, EditableStagedTaskFile>(reloadedFiles.map((f) => [f.relPath, f]));
        for (const target of COMPILED_TARGET_PATHS) {
          if (!byPath.has(target) && target in fallbackCompiled) {
            const content = fallbackCompiled[target];
            const meta = raw.staged.files.find((f) => f.relPath === target);
            byPath.set(target, {
              relPath: target,
              content,
              bytes: meta?.bytes ?? content.length,
              sha256: meta?.sha256 ?? '',
            });
          }
        }
        const canonicalFiles = Array.from(byPath.values()).sort((a, b) => a.relPath.localeCompare(b.relPath));
        setFiles(canonicalFiles);
        setDrafts((prev) => {
          const next: Record<string, string> = {};
          for (const f of canonicalFiles) {
            const isTarget = (COMPILED_TARGET_PATHS as readonly string[]).includes(f.relPath);
            // Always take canonical server contents for compiled targets; preserve any dirty non-target drafts.
            next[f.relPath] = isTarget ? f.content : (prev[f.relPath] ?? f.content);
          }
          for (const [k, v] of Object.entries(prev)) {
            const isTarget = (COMPILED_TARGET_PATHS as readonly string[]).includes(k);
            if (!isTarget && !(k in next)) next[k] = v;
          }
          return next;
        });
      } else {
        setFiles((prev) => {
          const byPath = new Map<string, EditableStagedTaskFile>(prev.map((f) => [f.relPath, f]));
          for (const [relPath, content] of Object.entries(fallbackCompiled)) {
            const meta = raw.staged.files.find((f) => f.relPath === relPath);
            byPath.set(relPath, {
              relPath,
              content,
              bytes: meta?.bytes ?? content.length,
              sha256: meta?.sha256 ?? '',
            });
          }
          if (!serverHasCollectors && raw.collectorsDoc === null) {
            byPath.delete('tests/collectors.json');
          }
          return Array.from(byPath.values()).sort((a, b) => a.relPath.localeCompare(b.relPath));
        });
        setDrafts((prev) => {
          const next: Record<string, string> = { ...prev, ...fallbackCompiled };
          if (!serverHasCollectors && raw.collectorsDoc === null) {
            delete next['tests/collectors.json'];
          }
          return next;
        });
      }
      setSelectedPath('tests/metrics.json');

      const provenanceSummary = Object.entries(raw.provenanceByMetric ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      const writtenList =
        raw.collectorsDoc !== null
          ? 'tests/metrics.json + tests/collectors.json'
          : serverHasCollectors
            ? 'tests/metrics.json (cleared stale tests/collectors.json)'
            : 'tests/metrics.json';

      if (!raw.changed) {
        setCompileNotice(
          `No content changes detected for ${writtenList}; checksum unchanged (${raw.newChecksum.slice(0, 12)}).`
        );
      } else if (raw.proofInvalidated) {
        setCompileNotice(
          `Compiled ${writtenList} (${provenanceSummary || '0 metrics'}; checksum ${raw.newChecksum.slice(0, 12)}). Prior proof invalidated — run Prove again before setting a gating margin.`
        );
      } else {
        setCompileNotice(
          `Compiled ${writtenList} (${provenanceSummary || '0 metrics'}; checksum ${raw.newChecksum.slice(0, 12)}).`
        );
      }
      onTaskEdited(raw.staged, raw.proofInvalidated);
    } catch (e) {
      if (activeStagingIdRef.current !== requestStagingId || requestEpochRef.current !== epoch) return;
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (activeStagingIdRef.current === requestStagingId && requestEpochRef.current === epoch) {
        setCompiling(false);
      }
    }
  };

  const disclosure = {
    open,
    onToggle: (e: SyntheticEvent<HTMLDetailsElement>) => {
      const nextOpen = e.currentTarget.open;
      setOpen(nextOpen);
      if (nextOpen && files.length === 0 && !loading) void loadFiles();
    },
    'data-testid': 'task-advanced-editor',
    className: 'rounded-md border border-border/80 bg-background px-3 py-2 text-xs',
  };
  // A volume listing may lack full metadata. Never offer writes until the
  // server has checked this selection, including when switching uploads.
  const studioGenerated = access?.stagingId === staged.stagingId ? access.studioGenerated : undefined;
  if (studioGenerated !== false) {
    return (
      <details {...disclosure}>
        <summary className="cursor-pointer font-medium">Advanced — View task files</summary>
        {studioGenerated ? (
          <div className="mt-2 space-y-3">
            <p>
              These Study Studio files are read-only. Return to the study conversation and choose <strong>Fix</strong>{' '}
              to save a corrected copy.
            </p>
            {files.map((file) => (
              <div key={file.relPath}>
                <code className="break-all">{file.relPath}</code>
                <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-all">{file.content}</pre>
              </div>
            ))}
          </div>
        ) : error ? (
          <div className="space-y-2">
            <Failed error={error} />
            <Button type="button" size="sm" variant="outline" onClick={() => void loadFiles()}>
              Retry
            </Button>
          </div>
        ) : (
          open && <p role="status">Loading task files…</p>
        )}
      </details>
    );
  }
  return (
    <details {...disclosure}>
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
        {compileNotice && (
          <div
            data-testid="task-compile-metrics-notice"
            className="rounded border border-primary/40 bg-primary/5 px-2.5 py-1.5 text-[11px] text-foreground"
          >
            {compileNotice}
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
                disabled={compiling}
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
              disabled={loading || compiling}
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
              disabled={compiling}
              value={drafts[selectedPath] ?? ''}
              onChange={(e) => {
                if (compiling) return;
                const val = e.target.value;
                setDrafts((prev) => ({ ...prev, [selectedPath]: val }));
              }}
              className="w-full rounded-md border border-border bg-background p-2 font-mono text-xs leading-relaxed disabled:opacity-60"
            />
            <div className="flex items-center justify-end gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={saving || compiling || dirtyPaths.length === 0}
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
                disabled={saving || compiling || dirtyPaths.length === 0}
                onClick={() => void handleSave()}
              >
                <Save className="size-3.5 mr-1.5" aria-hidden="true" />
                {saving ? 'Saving edits…' : 'Save edits & invalidate proof'}
              </Button>
            </div>
          </div>
        )}

        <div
          data-testid="task-compile-metrics-section"
          className="rounded-md border border-border/80 bg-muted/15 p-2.5 space-y-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-medium text-foreground flex items-center gap-1.5">
              <Wrench className="size-3.5 text-muted-foreground" aria-hidden="true" />
              <span>Compile metric templates (v2 tests/metrics.json + tests/collectors.json)</span>
            </div>
            <div className="flex items-center gap-1">
              <Button
                type="button"
                size="sm"
                variant={compileMode === 'study' ? 'secondary' : 'outline'}
                data-testid="compile-metrics-mode-study"
                disabled={compiling}
                onClick={() => setCompileMode('study')}
                className="h-6 px-2 text-[11px]"
              >
                From Study ID
              </Button>
              <Button
                type="button"
                size="sm"
                variant={compileMode === 'inline' ? 'secondary' : 'outline'}
                data-testid="compile-metrics-mode-inline"
                disabled={compiling}
                onClick={() => setCompileMode('inline')}
                className="h-6 px-2 text-[11px]"
              >
                Inline JSON
              </Button>
            </div>
          </div>

          {dirtyCompiledTargets.length > 0 && (
            <div
              data-testid="compile-metrics-dirty-warning"
              className="rounded border border-warning/50 bg-warning/10 px-2 py-1 text-[11px] text-foreground"
            >
              Save or revert unsaved edits to <code>{dirtyCompiledTargets.join(', ')}</code> before compiling.
            </div>
          )}

          {compileMode === 'study' ? (
            <div className="space-y-1">
              <label htmlFor="compile-metrics-study-id" className="text-[11px] text-muted-foreground block">
                Study ID (loads metric templates and allowed CLI executables strictly from{' '}
                <code>cap_evals.study_specs_v1</code>)
              </label>
              <input
                id="compile-metrics-study-id"
                type="text"
                data-testid="compile-metrics-study-id-input"
                aria-label="Study ID for metric compilation"
                disabled={compiling}
                value={compileStudyId}
                onChange={(e) => setCompileStudyId(e.target.value)}
                placeholder="e.g. study-metrics-1"
                className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs h-7 disabled:opacity-60"
              />
            </div>
          ) : (
            <div className="space-y-2">
              <div className="space-y-1">
                <label htmlFor="compile-metrics-json" className="text-[11px] text-muted-foreground block">
                  Declarative metric templates JSON array (refuses <code>oracle-recomputed</code>)
                </label>
                <textarea
                  id="compile-metrics-json"
                  data-testid="compile-metrics-json-input"
                  aria-label="Inline metric templates JSON"
                  rows={4}
                  disabled={compiling}
                  value={compileMetricsJson}
                  onChange={(e) => setCompileMetricsJson(e.target.value)}
                  className="w-full rounded-md border border-border bg-background p-2 font-mono text-xs leading-relaxed disabled:opacity-60"
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="compile-metrics-cli-allowlist" className="text-[11px] text-muted-foreground block">
                  Subject allowed CLI executables (inline mode only, optional, comma-separated)
                </label>
                <input
                  id="compile-metrics-cli-allowlist"
                  type="text"
                  data-testid="compile-metrics-cli-allowlist-input"
                  aria-label="Subject allowed CLI executables"
                  disabled={compiling}
                  value={compileCliAllowlist}
                  onChange={(e) => setCompileCliAllowlist(e.target.value)}
                  placeholder="e.g. sdk-cli, ruff"
                  className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs h-7 disabled:opacity-60"
                />
              </div>
            </div>
          )}

          <div className="flex flex-wrap items-end justify-between gap-2">
            <div className="flex-1 min-w-[220px] space-y-1">
              <label htmlFor="compile-metrics-test-ids" className="text-[11px] text-muted-foreground block">
                Per-task test IDs by metric (optional JSON object for <code>source: &quot;tests&quot;</code> metrics)
              </label>
              <input
                id="compile-metrics-test-ids"
                type="text"
                data-testid="compile-metrics-test-ids-input"
                aria-label="Per-task test IDs by metric JSON"
                disabled={compiling}
                value={compileTestIdsJson}
                onChange={(e) => setCompileTestIdsJson(e.target.value)}
                placeholder='{"unit_pass_ratio":["tests/hidden/test_core.py::test_ok"]}'
                className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs h-7 disabled:opacity-60"
              />
            </div>
            <Button
              type="button"
              size="sm"
              data-testid="compile-metrics-submit-btn"
              disabled={compiling || saving || loading || dirtyCompiledTargets.length > 0}
              onClick={() => void handleCompileMetrics()}
            >
              <Wrench className="size-3.5 mr-1.5" aria-hidden="true" />
              {compiling ? 'Compiling…' : 'Compile metrics & collectors'}
            </Button>
          </div>
        </div>
      </div>
    </details>
  );
}
