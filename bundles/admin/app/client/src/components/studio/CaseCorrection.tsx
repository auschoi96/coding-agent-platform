import { useEffect, useRef, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { escapeInvisibleChars } from '@/lib/assistant';
import { inspectFixture, suggestedFixture } from '@/lib/studio-fixtures';
import type { StudyTaskFilesProposal } from '../../../../shared/assistant-types';
import { editableCaseFile } from '../../../../shared/studio-operations';

type Files = StudyTaskFilesProposal['files'];

export function CaseCorrection({
  draft,
  disabled,
  onSave,
  onCancel,
}: {
  draft: StudyTaskFilesProposal;
  disabled: boolean;
  onSave: (edits: Files) => void;
  onCancel: () => void;
}) {
  const files = draft.files.filter((file) => editableCaseFile(file.path));
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus?.({ preventScroll: true });
    heading.current?.scrollIntoView?.({ block: 'start' });
  }, []);
  const [selected, setSelected] = useState(
    () => files.find((file) => inspectFixture(file).length)?.path ?? files[0]?.path
  );
  const [changes, setChanges] = useState(new Map<string, string>());
  const current = files.find((file) => file.path === selected);
  if (!current) return <p role="alert">This test has no editable examples.</p>;
  const updated = files.map((file) => ({ path: file.path, content: changes.get(file.path) ?? file.content }));
  const edited = updated.filter((file, index) => file.content !== files[index].content);
  const issues = updated.flatMap((file) => inspectFixture(file).map((issue) => ({ ...issue, path: file.path })));
  const suggestions = issues.filter((issue) => issue.suggestion);
  const content = changes.get(selected) ?? current.content;
  function suggest() {
    const next = new Map(changes);
    for (const file of updated) {
      const proposed = suggestedFixture(file);
      if (proposed !== file.content) next.set(file.path, proposed);
    }
    setChanges(next);
  }
  return (
    <div className="min-w-0 space-y-3 rounded-lg border bg-background p-3" data-testid="correction-panel">
      <h4 className="scroll-mt-24 break-words font-semibold" tabIndex={-1} ref={heading}>
        Fix {draft.taskSlug}
      </h4>
      <p>
        Edit the sample data or example answers here. The original files, instructions, checks and metrics stay
        unchanged.
      </p>
      {issues.length > 0 && (
        <div className="space-y-2 rounded-md bg-muted/50 p-3">
          <p className="font-medium">Check the column counts in the sample data</p>
          <ul className="max-h-40 space-y-1 overflow-auto text-sm">
            {issues.slice(0, 20).map(({ path, line, width, expected, suggestion }) => (
              <li key={path + ':' + line} className="break-words">
                {path.slice('environment/base/'.length)} · Line {line} has {width} of {expected} expected fields.
                {suggestion && (
                  <>
                    {' '}
                    Possible missing field <strong>{suggestion.column}</strong>. Suggested value{' '}
                    <code>{suggestion.value}</code>.
                  </>
                )}
              </li>
            ))}
          </ul>
          {issues.length > 20 && <p>Showing the first 20 of {issues.length} rows to review.</p>}
          {suggestions.length > 0 && issues.length <= 20 && (
            <>
              <p>
                These suggestions use the most common value in complete rows. Check that each value fits the case before
                saving.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled}
                onClick={suggest}
                className="h-auto min-h-9 max-w-full whitespace-normal"
                data-testid="suggest-fields"
              >
                Insert suggested fields ({suggestions.length})
              </Button>
            </>
          )}
        </div>
      )}
      <label className="block space-y-1">
        <span>File to edit</span>
        <select
          className="block min-h-10 w-full rounded-md border bg-background p-2 text-sm"
          disabled={disabled}
          value={selected}
          onChange={(event) => setSelected(event.target.value)}
          data-testid="correction-file"
        >
          {files.map(({ path }) => (
            <option key={path} value={path}>
              {path}
              {edited.some((f) => f.path === path) && ' (changed)'}
            </option>
          ))}
        </select>
      </label>
      <label className="block space-y-1">
        <span className="break-all">{selected}</span>
        <textarea
          data-testid="correction-editor"
          onFocus={(e) => e.currentTarget.scrollIntoView?.({ block: 'center' })}
          className="block min-h-40 w-full resize-y rounded-md border bg-background p-2 font-mono text-xs leading-5"
          value={content}
          disabled={disabled}
          wrap="off"
          spellCheck={false}
          autoCapitalize="none"
          autoCorrect="off"
          onChange={(event) => setChanges(new Map(changes).set(selected, event.target.value))}
        />
      </label>
      {edited.length > 0 && (
        <div>
          <p className="font-medium">
            Review {edited.length} changed {edited.length === 1 ? 'file' : 'files'}
          </p>
          {edited.map((file) => {
            const before = files.find((f) => f.path === file.path)!.content.split('\n');
            const after = file.content.split('\n');
            return (
              <details key={file.path} open className="mt-1 max-w-full">
                <summary className="cursor-pointer break-all">{file.path}</summary>
                <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all bg-muted p-2 text-xs">
                  {Array.from({ length: Math.max(before.length, after.length) }, (_, i) => {
                    if (before[i] === after[i]) return null;
                    return (
                      <span key={i}>
                        {before[i] !== undefined && '- ' + (i + 1) + '  ' + escapeInvisibleChars(before[i]) + '\n'}
                        {after[i] !== undefined && '+ ' + (i + 1) + '  ' + escapeInvisibleChars(after[i]) + '\n'}
                      </span>
                    );
                  })}
                </pre>
              </details>
            );
          })}
        </div>
      )}
      <p>Save a separate copy for this case. Verification starts only when you request it.</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          disabled={disabled || !edited.length}
          onClick={() => onSave(edited)}
          data-testid="save-correction"
        >
          Save corrected copy
        </Button>
        <Button type="button" variant="outline" disabled={disabled} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}
