import { useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Button } from '@databricks/appkit-ui/react';
import { count, escapeInvisibleChars } from '@/lib/format';
import { cn } from '@/lib/utils';
import { DIFF_FILE_LINE_LIMIT, HIDDEN_CONFIG_FILE_LABEL, type ReviewDiffFile } from '../../../shared/review-types';

export type DiffViewMode = 'unified' | 'split';

export interface ParsedDiffLine {
  kind: 'hunk' | 'add' | 'del' | 'ctx';
  oldLine: number | null;
  newLine: number | null;
  sign: '+' | '−' | ' ' | '@@';
  text: string;
}

export interface SplitDiffRow {
  left: ParsedDiffLine | null;
  right: ParsedDiffLine | null;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/;

export function parseUnifiedPatch(patch: string): ParsedDiffLine[] {
  if (!patch) return [];
  const rawLines = patch.replace(/\r\n/g, '\n').split('\n');
  const out: ParsedDiffLine[] = [];
  let oldNum = 1;
  let newNum = 1;

  for (const raw of rawLines) {
    const hunkMatch = HUNK_HEADER_RE.exec(raw);
    if (hunkMatch) {
      oldNum = Number.parseInt(hunkMatch[1], 10) || 1;
      newNum = Number.parseInt(hunkMatch[2], 10) || 1;
      out.push({ kind: 'hunk', oldLine: null, newLine: null, sign: '@@', text: raw });
      continue;
    }
    if (raw.startsWith('+++') || raw.startsWith('---') || raw.startsWith('diff --git')) {
      continue;
    }
    if (raw.startsWith('+')) {
      out.push({ kind: 'add', oldLine: null, newLine: newNum, sign: '+', text: raw.slice(1) });
      newNum += 1;
    } else if (raw.startsWith('-')) {
      out.push({ kind: 'del', oldLine: oldNum, newLine: null, sign: '−', text: raw.slice(1) });
      oldNum += 1;
    } else {
      const content = raw.startsWith(' ') ? raw.slice(1) : raw;
      out.push({ kind: 'ctx', oldLine: oldNum, newLine: newNum, sign: ' ', text: content });
      oldNum += 1;
      newNum += 1;
    }
  }
  return out;
}

export function buildSplitRows(lines: readonly ParsedDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.kind === 'hunk' || line.kind === 'ctx') {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }
    const dels: ParsedDiffLine[] = [];
    const adds: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].kind === 'del') {
      dels.push(lines[i]);
      i += 1;
    }
    while (i < lines.length && lines[i].kind === 'add') {
      adds.push(lines[i]);
      i += 1;
    }
    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k += 1) {
      rows.push({ left: dels[k] ?? null, right: adds[k] ?? null });
    }
  }
  return rows;
}

export function formatFileSizeBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileStatusTag(file: ReviewDiffFile): string | null {
  if (file.binary) return `binary file, ${formatFileSizeBytes(file.sizeBytes)}`;
  if (file.status === 'R') return file.oldPath ? `renamed from ${file.oldPath}` : 'renamed';
  if (file.status === 'D') return 'deleted';
  if (file.status === 'A') return 'added';
  return null;
}

function ReviewDiffFileCard({
  file,
  index,
  defaultOpen,
  viewMode,
  onRequestContext,
}: {
  file: ReviewDiffFile;
  index: number;
  defaultOpen: boolean;
  viewMode: DiffViewMode;
  onRequestContext?: (path: string) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [showAll, setShowAll] = useState(false);
  const [contextNoteShown, setContextNoteShown] = useState(false);

  const isHiddenConfig = file.path === HIDDEN_CONFIG_FILE_LABEL;
  const parsedLines = useMemo(
    () => (file.binary || isHiddenConfig ? [] : parseUnifiedPatch(file.patch)),
    [file.binary, file.patch, isHiddenConfig]
  );
  const capped = !showAll && (file.truncated || parsedLines.length > DIFF_FILE_LINE_LIMIT);
  const visibleLines = capped ? parsedLines.slice(0, DIFF_FILE_LINE_LIMIT) : parsedLines;
  const splitRows = useMemo(() => (viewMode === 'split' ? buildSplitRows(visibleLines) : []), [viewMode, visibleLines]);
  const statusTag = fileStatusTag(file);
  const totalDisplayLines = Math.max(file.totalLines, parsedLines.length);

  if (isHiddenConfig) {
    return (
      <div
        className="flex items-center justify-between gap-3 border-t border-rule first:border-t-0 bg-muted/20 px-4 py-2.5 text-xs text-muted-foreground"
        data-testid={`review-diff-file-${index}`}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span className="italic text-muted-foreground" data-testid={`review-diff-hidden-config-${index}`}>
            {HIDDEN_CONFIG_FILE_LABEL}
          </span>
          {statusTag && <span>({escapeInvisibleChars(statusTag)})</span>}
        </span>
        <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
          +{count(file.added)} −{count(file.removed)}
        </span>
      </div>
    );
  }

  return (
    <div className="border-t border-rule first:border-t-0" data-testid={`review-diff-file-${index}`}>
      <button
        type="button"
        aria-expanded={open}
        data-testid={`review-diff-toggle-${index}`}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center justify-between gap-3 bg-muted/30 px-4 py-2.5 text-left text-xs hover:bg-muted/50 transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-ring"
      >
        <span className="flex min-w-0 items-center gap-2">
          {open ? (
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
          <span className="font-mono font-medium text-foreground break-all">{escapeInvisibleChars(file.path)}</span>
          {statusTag && <span className="text-muted-foreground">({escapeInvisibleChars(statusTag)})</span>}
        </span>
        <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
          +{count(file.added)} −{count(file.removed)}
        </span>
      </button>

      {open && (
        <div className="w-full overflow-x-auto bg-card" data-testid={`review-diff-body-${index}`}>
          {file.binary ? (
            <div className="px-4 py-3 text-xs text-muted-foreground" data-testid={`review-diff-binary-${index}`}>
              binary file, {formatFileSizeBytes(file.sizeBytes)}
            </div>
          ) : visibleLines.length === 0 ? (
            <div className="px-4 py-3 text-xs text-muted-foreground">No text diff lines in this file.</div>
          ) : viewMode === 'unified' ? (
            /* Neutral diff tints only: pale Blue (--info-subtle) for added, pale Oat (--muted) for removed; never green/red (§2.4). */
            <table className="w-full border-collapse font-mono text-[13px] leading-[1.45]">
              <tbody>
                {visibleLines.map((line, lineIdx) => (
                  <tr
                    key={`${lineIdx}-${line.oldLine ?? 'x'}-${line.newLine ?? 'y'}`}
                    className={cn(
                      line.kind === 'add' && 'bg-info-subtle',
                      line.kind === 'del' && 'bg-muted/75',
                      line.kind === 'hunk' && 'bg-muted/35 text-muted-foreground'
                    )}
                  >
                    <td className="w-11 select-none border-r border-rule px-2 py-0.5 text-right text-xs tabular-nums text-muted-foreground">
                      {line.oldLine ?? ''}
                    </td>
                    <td className="w-11 select-none border-r border-rule px-2 py-0.5 text-right text-xs tabular-nums text-muted-foreground">
                      {line.newLine ?? ''}
                    </td>
                    <td className="w-6 select-none px-1.5 py-0.5 text-center text-muted-foreground">
                      {line.kind === 'hunk' ? '' : line.sign}
                    </td>
                    <td className="whitespace-pre px-2 py-0.5 text-foreground">{escapeInvisibleChars(line.text)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <table className="w-full border-collapse font-mono text-[13px] leading-[1.45]">
              <tbody>
                {splitRows.map((row, rowIdx) => (
                  <tr key={rowIdx}>
                    <td
                      className={cn(
                        'w-10 select-none border-r border-rule px-2 py-0.5 text-right text-xs tabular-nums text-muted-foreground',
                        row.left?.kind === 'del' && 'bg-muted/75',
                        row.left?.kind === 'hunk' && 'bg-muted/35'
                      )}
                    >
                      {row.left?.oldLine ?? ''}
                    </td>
                    <td
                      className={cn(
                        'w-1/2 whitespace-pre border-r border-rule px-2 py-0.5 text-foreground',
                        row.left?.kind === 'del' && 'bg-muted/75',
                        row.left?.kind === 'hunk' && 'bg-muted/35 text-muted-foreground'
                      )}
                    >
                      {row.left ? `${row.left.kind === 'del' ? '− ' : '  '}${escapeInvisibleChars(row.left.text)}` : ''}
                    </td>
                    <td
                      className={cn(
                        'w-10 select-none border-r border-rule px-2 py-0.5 text-right text-xs tabular-nums text-muted-foreground',
                        row.right?.kind === 'add' && 'bg-info-subtle',
                        row.right?.kind === 'hunk' && 'bg-muted/35'
                      )}
                    >
                      {row.right?.newLine ?? ''}
                    </td>
                    <td
                      className={cn(
                        'w-1/2 whitespace-pre px-2 py-0.5 text-foreground',
                        row.right?.kind === 'add' && 'bg-info-subtle',
                        row.right?.kind === 'hunk' && 'bg-muted/35 text-muted-foreground'
                      )}
                    >
                      {row.right
                        ? `${row.right.kind === 'add' ? '+ ' : '  '}${escapeInvisibleChars(row.right.text)}`
                        : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {(capped || file.contextAvailable) && (
            <div className="flex flex-wrap items-center gap-2 border-t border-rule bg-muted/20 px-4 py-2 text-xs">
              {capped && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  data-testid={`review-diff-show-all-${index}`}
                  onClick={() => setShowAll(true)}
                >
                  Show all {count(totalDisplayLines)} lines
                </Button>
              )}
              {file.contextAvailable && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid={`review-diff-context-${index}`}
                    onClick={() => {
                      setContextNoteShown(true);
                      onRequestContext?.(file.path);
                    }}
                  >
                    Show 20 more lines
                  </Button>
                  {contextNoteShown && (
                    <span className="text-muted-foreground">Showing all available context from this patch.</span>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Neutral diff viewer for `/review` (spec §2.4):
 * - Unified by default, Split toggle available at 1280px (`xl:`) and wider.
 * - DM Mono 13px, old/new line numbers, `+`/`−` gutter signs.
 * - Neutral pale Blue (`bg-info-subtle`) and pale Oat (`bg-muted`) tints — never green/red.
 * - Open by default up to 5 files, collapsed beyond 5; capped at 400 lines per file with explicit "Show all".
 * - Scrolls sideways inside its card at 390px without overflowing the page.
 */
export function ReviewDiffViewer({
  files,
  totalChanged,
  onRequestContext,
}: {
  files: readonly ReviewDiffFile[];
  totalChanged: number;
  onRequestContext?: (path: string) => void;
}) {
  const [viewMode, setViewMode] = useState<DiffViewMode>('unified');
  const totalAdded = files.reduce((acc, f) => acc + Math.max(0, f.added), 0);
  const totalRemoved = files.reduce((acc, f) => acc + Math.max(0, f.removed), 0);

  return (
    <section className="rounded-xl border border-border bg-card overflow-hidden" data-testid="review-change-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule px-4 py-3">
        <h2 className="text-sm font-semibold text-foreground">
          The change: {count(files.length)} {files.length === 1 ? 'file' : 'files'}, +{count(totalAdded)} −
          {count(totalRemoved)}
          {totalChanged > 0 && <span className="sr-only"> ({count(totalChanged)} changed lines)</span>}
        </h2>
        <div
          className="hidden xl:inline-flex items-center rounded-md border border-border bg-muted/40 p-0.5 text-xs"
          role="group"
          aria-label="Diff view mode"
          data-testid="review-diff-mode-toggle"
        >
          <button
            type="button"
            aria-pressed={viewMode === 'unified'}
            onClick={() => setViewMode('unified')}
            className={cn(
              'rounded px-2.5 py-1 transition-colors cursor-pointer',
              viewMode === 'unified'
                ? 'bg-card font-medium text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            Unified
          </button>
          <button
            type="button"
            aria-pressed={viewMode === 'split'}
            onClick={() => setViewMode('split')}
            className={cn(
              'rounded px-2.5 py-1 transition-colors cursor-pointer',
              viewMode === 'split'
                ? 'bg-card font-medium text-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground'
            )}
          >
            Split
          </button>
        </div>
      </div>

      <div>
        {files.map((file, idx) => (
          <ReviewDiffFileCard
            key={`${file.path}-${idx}`}
            file={file}
            index={idx}
            defaultOpen={idx < 5}
            viewMode={viewMode}
            onRequestContext={onRequestContext}
          />
        ))}
      </div>
    </section>
  );
}
