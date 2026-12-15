import { useEffect, useRef, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { escapeInvisibleChars } from '@/lib/format';
import { Paperclip } from 'lucide-react';
import { DOCUMENT_ACCEPT, MAX_DOCUMENT_PAGES, documentTextError, extractStudyDocument } from '@/lib/study-document';

interface Props {
  disabled: boolean;
  onChange: (value: { name: string; text: string } | null, pending: boolean) => void;
}

type Selection =
  | { name: string; status: 'reading' }
  | { name: string; status: 'error'; message: string }
  | { name: string; status: 'ready'; text: string; reviewed: boolean };

export function StudyDocumentPicker({ disabled, onChange }: Props) {
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  const confirmed = selection?.status === 'ready' && selection.reviewed;
  const preview = selection?.status === 'ready' && !selection.reviewed ? selection : null;
  const problem = preview ? documentTextError(preview.text) : null;

  useEffect(() => () => request.current?.abort(), []);

  async function select(file: File) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setSelection({ name: file.name, status: 'reading' });
    onChange(null, true);
    try {
      const text = await extractStudyDocument(file, controller.signal);
      if (!controller.signal.aborted) setSelection({ name: file.name, status: 'ready', text, reviewed: false });
    } catch (error) {
      if (!controller.signal.aborted) {
        setSelection({
          name: file.name,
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
          if (file) void select(file);
        }}
      />
      <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1">
        {confirmed ? (
          <>
            <Paperclip aria-hidden="true" className="size-4 shrink-0" />
            <div className="min-w-0 max-w-full flex-1">
              <p className="max-w-56 truncate font-medium" dir="auto" title={escapeInvisibleChars(selection.name)}>
                {escapeInvisibleChars(selection.name)}
              </p>
              <p className="text-xs text-muted-foreground">Sent with each design message</p>
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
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
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="study-document-attach"
            disabled={disabled}
            onClick={() => input.current?.click()}
          >
            <Paperclip aria-hidden="true" className="size-4" />
            {selection ? 'Replace document' : 'Attach document'}
          </Button>
        )}
        {!selection && (
          <details className="min-w-0 max-w-full text-xs text-muted-foreground" data-testid="study-document-formats">
            <summary className="cursor-pointer px-1 py-2">Formats</summary>
            <p className="max-w-sm">
              UTF-8 Markdown, TXT, CSV, JSON or PDF with selectable text (up to {MAX_DOCUMENT_PAGES} pages). File limit
              8 MiB, extracted text limit 48 KiB. In Google Docs, choose File → Download → Markdown or PDF.
            </p>
          </details>
        )}
        {selection && (
          <>
            {!confirmed && (
              <span className="min-w-0 max-w-full" dir="auto">
                {escapeInvisibleChars(selection.name)}
              </span>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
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
          </>
        )}
      </div>
      {selection?.status === 'reading' && <p role="status">Reading in your browser…</p>}
      {selection?.status === 'error' && (
        <p role="alert" className="text-destructive" data-testid="study-document-error">
          {selection.message} Replace or remove the document to continue.
        </p>
      )}
      {preview && (
        <label className="block min-w-0 max-w-full space-y-1">
          <span className="font-medium">Review and edit the extracted text</span>
          <textarea
            rows={6}
            className="block w-full min-w-0 max-w-full resize-y rounded-lg border border-border bg-background px-3 py-2"
            data-testid="study-document-preview"
            disabled={disabled}
            spellCheck={false}
            value={preview.text}
            onChange={(event) => {
              setSelection({ ...preview, text: event.currentTarget.value, reviewed: false });
            }}
          />
        </label>
      )}
      {problem && (
        <p role="alert" className="text-destructive">
          {problem}
        </p>
      )}
      {preview && (
        <p className="text-xs text-muted-foreground">
          Remove sensitive details first. We send the filename and reviewed text with each design message until you
          remove the file or reload. They may appear in workspace traces. Saved replies can include quotes that remain
          in chat history and are reused when you resume.
        </p>
      )}
      {preview && (
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            className="mt-1"
            data-testid="study-document-review"
            disabled={disabled || Boolean(problem)}
            checked={preview.reviewed}
            onChange={(event) => {
              const reviewed = event.currentTarget.checked;
              setSelection({ ...preview, reviewed });
              onChange(reviewed ? { name: preview.name, text: preview.text } : null, !reviewed);
            }}
          />
          I’ve reviewed this text and can share it with the study agent.
        </label>
      )}
    </div>
  );
}
