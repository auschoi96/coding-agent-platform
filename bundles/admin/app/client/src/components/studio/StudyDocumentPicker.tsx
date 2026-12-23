import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { escapeInvisibleChars } from '@/lib/format';
import { Paperclip } from 'lucide-react';
import {
  DOCUMENT_ACCEPT,
  MAX_DOCUMENT_PAGES,
  MAX_DOCUMENT_TEXT_BYTES,
  MAX_FILE_BYTES,
  documentTextError,
  extractStudyDocument,
} from '@/lib/study-document';

interface Props {
  disabled: boolean;
  onChange: (value: { name: string; text: string } | null, pending: boolean) => void;
}

type Selection =
  | { status: 'reading' }
  | { status: 'error'; message: string }
  | { name: string; status: 'ready'; text: string; reviewed: boolean };

export function StudyDocumentPicker({ disabled, onChange }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const privacyId = useId();
  const issueId = useId();
  const [selection, setSelection] = useState<Selection | null>(null);
  const confirmed = selection?.status === 'ready' && selection.reviewed;
  const preview = selection?.status === 'ready' && !selection.reviewed ? selection : null;
  const problem = useMemo(() => (preview ? documentTextError(preview.text, preview.name) : null), [preview]);

  useEffect(() => () => request.current?.abort(), []);

  async function select(file: File) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setSelection({ status: 'reading' });
    onChange(null, true);
    try {
      const text = await extractStudyDocument(file, controller.signal);
      if (!controller.signal.aborted) setSelection({ name: file.name, status: 'ready', text, reviewed: false });
    } catch (error) {
      if (!controller.signal.aborted) {
        setSelection({
          status: 'error',
          message: error instanceof Error ? error.message : 'Unable to read this document.',
        });
      }
    }
  }

  return (
    <div className="min-w-0 max-w-full space-y-2 text-sm [overflow-wrap:anywhere]" data-testid="study-document-picker">
      <input
        ref={input}
        hidden
        type="file"
        accept={DOCUMENT_ACCEPT}
        disabled={disabled}
        aria-label="Choose a study document"
        data-testid="study-document-input"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (file && !disabled) void select(file);
        }}
      />
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
        {confirmed && (
          <>
            <div className="flex min-w-0 max-w-full basis-full items-center gap-2 sm:basis-auto">
              <Paperclip aria-hidden="true" className="size-4 shrink-0" />
              <div className="min-w-0">
                <p className="max-w-56 truncate font-medium" dir="auto" title={escapeInvisibleChars(selection.name)}>
                  {escapeInvisibleChars(selection.name)}
                </p>
                <p className="text-xs text-muted-foreground">Sent with each design message</p>
              </div>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-10 sm:min-h-8"
              aria-label="Edit document text"
              data-testid="study-document-edit"
              disabled={disabled}
              onClick={() => {
                setSelection({ ...selection, reviewed: false });
                onChange(null, true);
              }}
            >
              Edit
            </Button>
          </>
        )}
        <Button
          type="button"
          variant={confirmed ? 'ghost' : 'outline'}
          size="sm"
          aria-label={confirmed ? 'Replace document' : undefined}
          className="min-h-10 max-w-full whitespace-normal sm:min-h-8"
          data-testid={confirmed ? 'study-document-replace' : 'study-document-attach'}
          disabled={disabled}
          onClick={() => input.current?.click()}
        >
          {!confirmed && <Paperclip aria-hidden="true" className="size-4" />}
          {confirmed ? 'Replace' : selection ? 'Replace document' : 'Attach document'}
        </Button>
        {!selection && (
          <details className="min-w-0 max-w-full text-xs text-muted-foreground" data-testid="study-document-formats">
            <summary className="cursor-pointer px-1 py-2">Formats</summary>
            <p className="max-w-sm">
              Choose UTF-8 Markdown, TXT, CSV or JSON, or a PDF with selectable text (up to {MAX_DOCUMENT_PAGES} pages).
              The limits are {MAX_FILE_BYTES / 1024 / 1024} MiB per file and {MAX_DOCUMENT_TEXT_BYTES / 1024} KiB of
              extracted text. Dense markup may need a shorter excerpt. In Google Docs, choose File → Download → Markdown
              or PDF.
            </p>
          </details>
        )}
        {selection && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-10 sm:min-h-8"
            aria-label="Remove document"
            data-testid="study-document-remove"
            disabled={disabled}
            onClick={() => {
              request.current?.abort();
              setSelection(null);
              onChange(null, false);
            }}
          >
            Remove
          </Button>
        )}
      </div>
      {selection?.status === 'reading' && <p role="status">Reading in your browser…</p>}
      {selection?.status === 'error' && (
        <p role="alert" className="text-destructive" data-testid="study-document-error">
          {selection.message} Replace or remove the document to continue.
        </p>
      )}
      {preview && (
        <>
          <p className="font-medium whitespace-pre-wrap" dir="auto">
            {escapeInvisibleChars(preview.name)}
          </p>
          <label className="block min-w-0 max-w-full space-y-1">
            <span className="flex flex-wrap justify-between gap-x-2">
              Review and edit the extracted text
              {!problem && (
                <span className="text-xs text-muted-foreground">
                  {new TextEncoder().encode(preview.text).length.toLocaleString()} /{' '}
                  {MAX_DOCUMENT_TEXT_BYTES.toLocaleString()} UTF-8 bytes
                </span>
              )}
            </span>
            <textarea
              rows={6}
              className="block w-full min-w-0 max-w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-base sm:text-sm"
              data-testid="study-document-preview"
              disabled={disabled}
              aria-invalid={Boolean(problem)}
              aria-describedby={problem ? issueId : undefined}
              spellCheck={false}
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="off"
              wrap="soft"
              value={preview.text}
              onChange={(event) => {
                setSelection({ ...preview, text: event.currentTarget.value, reviewed: false });
              }}
            />
          </label>
          {problem && (
            <p id={issueId} role="alert" className="text-destructive">
              {problem}
            </p>
          )}
          <p id={privacyId} className="text-xs text-muted-foreground">
            The original file stays in your browser. Remove sensitive details first. We send the filename and reviewed
            text with each design message until you remove the document or reload. Both may appear in workspace traces.
            Quotes in saved replies remain in chat history and are reused when you resume.
          </p>
          <label className="flex min-h-10 items-start gap-2 py-1">
            <input
              type="checkbox"
              className="mt-0.5 size-4 shrink-0"
              aria-describedby={privacyId}
              data-testid="study-document-review"
              disabled={disabled || Boolean(problem)}
              checked={preview.reviewed}
              onChange={(event) => {
                if (disabled || problem) return;
                const reviewed = event.currentTarget.checked;
                setSelection({ ...preview, reviewed });
                onChange(reviewed ? { name: preview.name, text: preview.text } : null, !reviewed);
              }}
            />
            I’ve reviewed the filename and text and can share both with the study agent.
          </label>
        </>
      )}
    </div>
  );
}
