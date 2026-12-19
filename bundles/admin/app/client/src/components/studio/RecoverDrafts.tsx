import { useEffect, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { escapeInvisibleChars } from '@/lib/assistant';
import { previewSavedTest } from '@/lib/studio-operations';
import type { StudioDraftPreview, StudioTaskReference } from '../../../../shared/studio-operations';
import type { StudySpecRevision } from '../../../../shared/study-types';
import { TaskFilePreview } from './PrepareTaskSuite';

type Candidate = Pick<StudioTaskReference, 'taskSlug' | 'stagingId'>;
interface Props {
  study: StudySpecRevision;
  missing: string[];
  candidates: Candidate[];
  incomplete?: boolean;
  disabled: boolean;
  notice: string;
  onReload: () => void;
  onFresh: () => void;
  onReuse: (refs: StudioTaskReference[]) => void;
}

export function RecoverDrafts(props: Props) {
  const { study, candidates, missing, incomplete } = props;
  // Never carry a selection or preview over a refresh that changed the files or scope.
  const key = JSON.stringify([
    study.owner_user,
    study.study_id,
    study.revision_num,
    study.value_card_digest,
    missing,
    candidates,
    incomplete,
  ]);
  return <DraftSelection key={key} {...props} />;
}

function SavedFiles({ item }: { item: StudioDraftPreview }) {
  const other = item.files.filter((file) => file.path !== 'instruction.md');
  return (
    <>
      <TaskFilePreview path="instruction.md" content={item.instruction} label="Read earlier instructions" />
      {!!other.length && (
        <details>
          <summary className="cursor-pointer text-link">Review all other files ({other.length})</summary>
          {other.map(({ path, content }) => (
            <TaskFilePreview key={path} path={path} content={content} />
          ))}
        </details>
      )}
    </>
  );
}

function DraftSelection({
  study,
  missing,
  candidates,
  incomplete,
  disabled,
  notice,
  onReload,
  onFresh,
  onReuse,
}: Props) {
  const [items, setItems] = useState(new Map<Candidate, StudioDraftPreview>());
  const [checked, setChecked] = useState(0);
  const [choice, setChoice] = useState(new Map<string, string>());
  const [retry, setRetry] = useState(0);
  const [source] = useState(() => ({
    study,
    candidates: [
      ...new Map(
        candidates.filter((c) => missing.includes(c.taskSlug)).map((c) => [c.taskSlug + '/' + c.stagingId, c])
      ).values(),
    ],
  }));
  const queue = source.candidates;
  useEffect(() => {
    const controller = new AbortController();
    let cursor = 0;
    async function worker() {
      while (!controller.signal.aborted && cursor < queue.length) {
        const hint = queue[cursor++];
        try {
          const item = await previewSavedTest(source.study, hint, controller.signal);
          if (controller.signal.aborted) return;
          const paths = item.files.map((f) => f.path);
          if (paths.every((p) => p.trim()) && new Set(paths).size === paths.length)
            setItems((all) => new Map(all).set(hint, item));
        } catch {
          // An unreadable draft never becomes a reference.
        } finally {
          if (!controller.signal.aborted) setChecked((n) => n + 1);
        }
      }
    }
    for (let i = 0; i < 3; i++) void worker();
    return () => controller.abort();
  }, [source, queue, retry]);
  const loading = checked < queue.length;
  const cases = missing.map((name) => {
    const hints = queue.filter((c) => c.taskSlug === name);
    // Keep discovery order even if checks finish out of order. A failed sibling
    // preview does not make the surviving version an unambiguous match.
    const options = hints.map((hint) => items.get(hint)).filter((item) => item !== undefined);
    const id = choice.get(name) ?? (!incomplete && hints.length === 1 ? hints[0].stagingId : undefined);
    return { name, options, selected: options.find((item) => item.stagingId === id) };
  });
  const selected = cases.flatMap(({ selected }) => (selected ? [selected] : []));
  const count = selected.length;
  const fresh = cases.filter((c) => !c.selected).map((c) => c.name);
  const unavailable = queue.length - items.size;
  return (
    <section className="min-w-0 space-y-3 text-sm [overflow-wrap:anywhere]" data-testid="studio-recover-drafts">
      {notice && <p role="alert">{notice}</p>}
      {loading ? (
        <p role="status">
          Checking your saved tests · {checked} of {queue.length} checked
        </p>
      ) : (
        <>
          <p role="status">
            {items.size
              ? 'Found saved drafts for ' +
                cases.filter((c) => c.options.length).length +
                ' of ' +
                missing.length +
                ' cases.'
              : 'I couldn’t verify any saved tests. Check again or review starting fresh.'}
          </p>
          {incomplete && (
            <p>The search was incomplete. Other drafts may exist.{!!items.size && ' Choose which tests to reuse.'}</p>
          )}
          {unavailable > 0 && (
            <p>
              {unavailable} saved {unavailable === 1 ? 'draft could' : 'drafts could'} not be verified and will be
              skipped.
            </p>
          )}
          {items.size > 0 && (
            <>
              <p>Check the saved files against your current goals. You’ll review all tests before verification.</p>
              {cases.some((c) => c.options.length > 1) && (
                <p>Some cases have multiple drafts. Choose one per case to avoid drafting it again.</p>
              )}
              <details>
                <summary className="cursor-pointer text-link">Review earlier tests and choose what to reuse</summary>
                {cases.map(({ name, options, selected }) => {
                  const row = study.claims_matrix?.rows.find((r) => r.task_slug === name);
                  return (
                    <fieldset key={name} className="mt-3 min-w-0 space-y-1 rounded border p-3">
                      <legend className="max-w-full font-medium">{name}</legend>
                      {row && <p>{escapeInvisibleChars(row.prompt_goal)}</p>}
                      {row && <p>Pass rule · {escapeInvisibleChars(row.gating_reward_rule)}</p>}
                      {!options.length && <p>Needs a new draft.</p>}
                      {options.map((item, index) => (
                        <div key={item.stagingId} className="space-y-1">
                          <label className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              disabled={disabled}
                              checked={selected === item}
                              onChange={(e) =>
                                setChoice(new Map(choice).set(name, e.currentTarget.checked ? item.stagingId : ''))
                              }
                            />
                            Reuse {name}
                            {options.length > 1 && ' · Option ' + (index + 1) + ' · ' + item.taskChecksum.slice(0, 12)}
                          </label>
                          <SavedFiles item={item} />
                        </div>
                      ))}
                    </fieldset>
                  );
                })}
              </details>
            </>
          )}
          {(incomplete || unavailable > 0 || !items.size) && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={disabled}
              onClick={() => {
                setChecked(0);
                setItems(new Map());
                setChoice(new Map());
                setRetry((n) => n + 1);
                onReload();
              }}
            >
              Check again
            </Button>
          )}
          <p aria-live="polite">
            {fresh.length ? (
              <>
                New drafts use model credits for <strong>{fresh.join(', ')}</strong>.
                {!!count && ' Keep this tab open while they run.'}
              </>
            ) : (
              'Reusing these files makes no model calls.'
            )}
          </p>
          {!!count && (
            <Button
              type="button"
              data-testid="reuse-saved-tests"
              className="h-auto max-w-full whitespace-normal"
              disabled={disabled}
              onClick={() =>
                onReuse(
                  selected.map(({ taskSlug, stagingId, taskChecksum }) => ({ taskSlug, stagingId, taskChecksum }))
                )
              }
            >
              Reuse {count} saved {count === 1 ? 'test' : 'tests'}
              {fresh.length ? ' and draft ' + fresh.length : ''}
            </Button>
          )}
        </>
      )}
      <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={onFresh}>
        Review starting fresh
      </Button>
    </section>
  );
}
