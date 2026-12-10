import { Alert, AlertDescription, AlertTitle, Badge, Button } from '@databricks/appkit-ui/react';
import { Eye, EyeOff, FileText, RefreshCw } from 'lucide-react';
import { Loading } from '@/components/ui';
import type {
  GeneratedTaskPreviewFile,
  GeneratedTaskPreviewResponse,
  GeneratedTaskProofPoint,
} from '../../../shared/benchmark-types';

function formatProofPoint(point: GeneratedTaskProofPoint | null): string {
  if (!point) return '—';
  const reward = point.reward !== null ? point.reward.toFixed(2) : '—';
  const integrity = point.integrity !== null ? point.integrity.toFixed(2) : '—';
  return `reward=${reward}, integrity=${integrity}`;
}

function PreviewFileCard({
  file,
  defaultOpen = false,
  testId,
}: {
  file: GeneratedTaskPreviewFile;
  defaultOpen?: boolean;
  testId: string;
}) {
  return (
    <details
      open={defaultOpen}
      data-testid={testId}
      className="rounded-md border border-border/80 bg-background/80 text-xs"
    >
      <summary className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 cursor-pointer select-none font-medium text-foreground hover:bg-muted/30">
        <span className="inline-flex items-center gap-1.5 font-mono">
          <FileText className="size-3.5 text-muted-foreground shrink-0" aria-hidden="true" />
          <span>{file.path}</span>
        </span>
        <span className="inline-flex items-center gap-1.5 text-[11px] font-normal text-muted-foreground">
          <span>{file.bytes.toLocaleString()} B</span>
          {file.truncated && <Badge variant="outline">truncated</Badge>}
        </span>
      </summary>
      <pre className="border-t border-border/60 bg-muted/25 px-3 py-2.5 overflow-x-auto max-h-80 overflow-y-auto font-mono text-[11px] leading-relaxed text-foreground whitespace-pre-wrap break-words">
        {file.content}
      </pre>
    </details>
  );
}

export function GeneratedTaskPreview({
  loading,
  error,
  preview,
  showGrader,
  onToggleGrader,
  onRefresh,
}: {
  loading: boolean;
  error: string | null;
  preview: GeneratedTaskPreviewResponse | null;
  showGrader: boolean;
  onToggleGrader: () => void;
  onRefresh: () => void;
}) {
  const report = preview?.report ?? null;

  return (
    <div
      data-testid="generated-task-preview"
      className="rounded-md border border-border bg-muted/15 p-3.5 space-y-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-sm font-medium text-foreground">Generated task preview (read-only)</div>
          <div className="text-[11px] text-muted-foreground">
            Read directly as you (OBO) from <code>benchmark_sessions</code> with secrets scrubbed. Hidden grader tests
            stay off until toggled.
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" data-testid="toggle-show-grader" onClick={onToggleGrader}>
            {showGrader ? (
              <>
                <EyeOff className="size-3.5 mr-1.5" aria-hidden="true" />
                Hide grader
              </>
            ) : (
              <>
                <Eye className="size-3.5 mr-1.5" aria-hidden="true" />
                Show grader
              </>
            )}
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={onRefresh} disabled={loading}>
            <RefreshCw className="size-3.5 mr-1" aria-hidden="true" />
            Refresh
          </Button>
        </div>
      </div>

      {loading && !preview ? (
        <Loading rows={3} />
      ) : error ? (
        <Alert data-testid="generated-task-preview-error">
          <AlertTitle>Task preview unavailable</AlertTitle>
          <AlertDescription className="text-xs break-words">{error}</AlertDescription>
        </Alert>
      ) : preview ? (
        <div className="space-y-3">
          {report && (
            <div
              data-testid="generated-task-report-preview"
              className="rounded-md border border-border/80 bg-background/80 p-3 space-y-2.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">Proof scores &amp; advisories (report.json)</span>
                <Badge variant="outline">{report.hasWeak ? '3-point proof' : '2-point proof (no weak.sh)'}</Badge>
              </div>
              <dl className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <div className="rounded border border-border/60 bg-muted/20 px-2.5 py-1.5">
                  <dt className="text-[11px] text-muted-foreground">good (solution/solve.sh)</dt>
                  <dd className="m-0 font-mono text-foreground" data-testid="proof-score-good">
                    {formatProofPoint(report.proof.good)}
                  </dd>
                </div>
                <div className="rounded border border-border/60 bg-muted/20 px-2.5 py-1.5">
                  <dt className="text-[11px] text-muted-foreground">weak (solution/weak.sh)</dt>
                  <dd className="m-0 font-mono text-foreground" data-testid="proof-score-weak">
                    {report.hasWeak ? formatProofPoint(report.proof.weak) : 'Not included (2-point proof)'}
                  </dd>
                </div>
                <div className="rounded border border-border/60 bg-muted/20 px-2.5 py-1.5">
                  <dt className="text-[11px] text-muted-foreground">nop (unmodified workspace)</dt>
                  <dd className="m-0 font-mono text-foreground" data-testid="proof-score-nop">
                    {formatProofPoint(report.proof.nop)}
                  </dd>
                </div>
              </dl>

              {report.proof.errors.length > 0 && (
                <div data-testid="report-proof-errors" className="space-y-1 text-destructive">
                  <div className="font-medium">Proof errors</div>
                  <ul className="list-disc pl-4 space-y-0.5 font-mono text-[11px]">
                    {report.proof.errors.map((err) => (
                      <li key={err} className="break-words">
                        {err}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {report.advisories.length > 0 && (
                <div data-testid="report-advisories" className="space-y-1 text-warning-foreground">
                  <div className="font-medium">Solvability advisories ({report.advisories.length})</div>
                  <ul className="list-disc pl-4 space-y-0.5 font-mono text-[11px]">
                    {report.advisories.map((adv) => (
                      <li key={adv} className="break-words">
                        {adv}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {report.staticIssues.length > 0 && (
                <div data-testid="report-static-issues" className="space-y-1 text-destructive">
                  <div className="font-medium">Static scan issues ({report.staticIssues.length})</div>
                  <ul className="list-disc pl-4 space-y-0.5 font-mono text-[11px]">
                    {report.staticIssues.map((issue) => (
                      <li key={issue} className="break-words">
                        {issue}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {report.lintErrors.length > 0 && (
                <div data-testid="report-lint-errors" className="space-y-1 text-destructive">
                  <div className="font-medium">Harbor lint errors ({report.lintErrors.length})</div>
                  <ul className="list-disc pl-4 space-y-0.5 font-mono text-[11px]">
                    {report.lintErrors.map((err) => (
                      <li key={err} className="break-words">
                        {err}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {report.proof.errors.length === 0 &&
                report.advisories.length === 0 &&
                report.staticIssues.length === 0 &&
                report.lintErrors.length === 0 && (
                  <div className="text-[11px] text-muted-foreground">
                    No advisories, static scan issues, lint errors, or proof errors reported in <code>report.json</code>
                    .
                  </div>
                )}
            </div>
          )}

          <div data-testid="generated-task-files-preview" className="space-y-2">
            {preview.instruction && (
              <PreviewFileCard file={preview.instruction} defaultOpen testId="preview-file-instruction" />
            )}
            {preview.dockerfile && <PreviewFileCard file={preview.dockerfile} testId="preview-file-dockerfile" />}
            {preview.solveSh && <PreviewFileCard file={preview.solveSh} testId="preview-file-solve" />}
            {preview.weakSh && <PreviewFileCard file={preview.weakSh} testId="preview-file-weak" />}
          </div>

          {showGrader ? (
            <div data-testid="generated-task-grader-preview" className="space-y-2 pt-1 border-t border-border/60">
              <div className="font-medium text-foreground">
                Hidden grader files (read-only, scrubbed)
                {loading && <span className="ml-2 font-normal text-muted-foreground">Loading…</span>}
              </div>
              {preview.graderIncluded ? (
                preview.graderFiles.length > 0 ? (
                  <div className="space-y-2">
                    {preview.graderFiles.map((f) => (
                      <PreviewFileCard
                        key={f.path}
                        file={f}
                        testId={`preview-grader-${f.path.replace(/[^a-z0-9]+/gi, '-')}`}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="text-[11px] text-muted-foreground">
                    No grader files were found under <code>tests/</code>.
                  </div>
                )
              ) : null}
            </div>
          ) : (
            <div
              data-testid="generated-task-grader-hidden-note"
              className="text-[11px] text-muted-foreground pt-1 border-t border-border/60"
            >
              Hidden grader tests are hidden by default. Click <strong>Show grader</strong> to inspect{' '}
              <code>tests/test.sh</code>, <code>tests/expected_tests.json</code>, and <code>tests/hidden/*</code>.
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
