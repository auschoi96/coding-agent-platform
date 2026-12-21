import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { escapeInvisibleChars } from '@/lib/assistant';
import { AUTH_FAILURE_EVENT } from '@/lib/kit';
import { IncompatibleTestError, previewSavedTest, saveReplacement } from '@/lib/studio-operations';
import type { StudioDraftPreview, StudioTaskReference } from '../../../../shared/studio-operations';
import {
  studyTaskDraftMetrics,
  type StudyMetricTemplateSpec,
  type StudySpecRevision,
} from '../../../../shared/study-types';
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

function requiresReview(item: StudioDraftPreview) {
  return !!item.replacement || item.requiresReview === true;
}

function canReview({ replacement, taskChecksum }: StudioDraftPreview) {
  if (replacement === undefined) return true;
  return (
    replacement &&
    typeof replacement.proposedChecksum === 'string' &&
    /^[0-9a-f]{64}$/.test(replacement.proposedChecksum) &&
    replacement.proposedChecksum !== taskChecksum &&
    Array.isArray(replacement.changes) &&
    replacement.changes.length > 0 &&
    replacement.changes.every(
      (change) =>
        Number.isSafeInteger(change.line) &&
        change.line > 0 &&
        typeof change.condition === 'string' &&
        change.condition.trim() !== '' &&
        typeof change.before === 'string' &&
        typeof change.after === 'string' &&
        change.before.trim() !== '' &&
        change.after.trim() !== '' &&
        change.before !== change.after
    )
  );
}

function CheckLines({ text }: { text: string }) {
  return (
    <pre className="whitespace-pre-wrap break-all text-xs">{text.split('\n').map(escapeInvisibleChars).join('\n')}</pre>
  );
}

function SavedFiles({ item, metrics }: { item: StudioDraftPreview; metrics: StudyMetricTemplateSpec[] | null }) {
  const { replacement } = item;
  const other = item.files.filter((file) => file.path !== 'instruction.md');
  const changes = replacement?.changes ?? [];
  const assertions = changes.filter(({ after }) => after.trimStart().startsWith('raise AssertionError(')).length;
  return (
    <>
      {replacement && (
        <details className="space-y-2 rounded bg-muted p-2" data-testid={'review-changes-' + item.stagingId}>
          <summary className="cursor-pointer font-medium text-link">
            Review {changes.length} {changes.length === 1 ? 'change' : 'changes'} ·{' '}
            {assertions === 0
              ? 'Mark missing evidence'
              : assertions === changes.length
                ? 'Fail on inconsistent inputs'
                : 'Mark missing evidence and fail on inconsistent inputs'}
          </summary>
          <p>
            Independent checks · Original <code>{item.taskChecksum.slice(0, 12)}</code> → Proposed copy{' '}
            <code>{replacement.proposedChecksum.slice(0, 12)}</code>
          </p>
          {metrics && (
            <ul className="space-y-1" aria-label="Case metrics">
              {metrics.map((metric) => (
                <li key={metric.name}>
                  {metric.kind === 'gating' ? 'Required' : 'Report only'} ·{' '}
                  <code>{escapeInvisibleChars(metric.name)}</code>
                  {metric.description && ' · ' + escapeInvisibleChars(metric.description)}
                </li>
              ))}
            </ul>
          )}
          {changes.map((change) => (
            <div key={change.line} className="space-y-1 border-t pt-2">
              <p className="font-medium">Condition</p>
              <CheckLines text={change.condition} />
              <p className="font-medium">Line {change.line} · Before</p>
              <CheckLines text={change.before} />
              <p className="font-medium">After</p>
              <CheckLines text={change.after} />
            </div>
          ))}
        </details>
      )}
      <TaskFilePreview path="instruction.md" content={item.instruction} label="Read earlier instructions" />
      {!!other.length && (
        <details>
          <summary className="cursor-pointer text-link">
            {replacement ? 'Review all other files in the proposed copy' : 'Review all other files'} ({other.length})
          </summary>
          {other.map(({ path, content }) => (
            <TaskFilePreview key={path} path={path} content={content} />
          ))}
        </details>
      )}
    </>
  );
}

async function forEachDraft<T>(drafts: T[], signal: AbortSignal, visit: (draft: T, index: number) => Promise<void>) {
  let cursor = 0;
  async function worker() {
    while (!signal.aborted && cursor < drafts.length) {
      const index = cursor++;
      await visit(drafts[index], index);
    }
  }
  await Promise.all([worker(), worker(), worker()]);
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
  const [incompatible, setIncompatible] = useState<string[]>([]);
  const [unobservable, setUnobservable] = useState<string[]>([]);
  // A null choice explicitly requests a new draft. An undecided review never does.
  const [choice, setChoice] = useState(new Map<string, string | null>());
  const [retry, setRetry] = useState(0);
  const [progress, setProgress] = useState<number | 'failed'>();
  const confirmation = useRef<AbortController | null>(null);
  const reviewHeading = useRef<HTMLElement>(null);
  const selectionSummary = useRef<HTMLParagraphElement>(null);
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
    void forEachDraft(queue, controller.signal, async (hint) => {
      try {
        const item = await previewSavedTest(source.study, hint, controller.signal);
        if (controller.signal.aborted) return;
        const paths = item.files.map((f) => f.path);
        if (canReview(item) && paths.every((p) => p.trim()) && new Set(paths).size === paths.length)
          setItems((all) => new Map(all).set(hint, item));
      } catch (error) {
        if (!controller.signal.aborted && error instanceof IncompatibleTestError) {
          const record = error.reason === 'unobservable' ? setUnobservable : setIncompatible;
          record((current) => [...current, hint.taskSlug]);
        }
        // An unreadable draft never becomes a reference.
      } finally {
        if (!controller.signal.aborted) setChecked((n) => n + 1);
      }
    });
    return () => controller.abort();
  }, [source, queue, retry]);
  const loading = checked < queue.length;
  // A click consumes this page's confirmation synchronously. A late save must
  // never start paid drafting after the user has left or the selection expired.
  useLayoutEffect(() => {
    if (loading || disabled) return;
    const controller = new AbortController();
    confirmation.current = controller;
    function interrupt() {
      if (!confirmation.current) controller.abort();
    }
    const events = ['offline', 'pagehide', 'popstate', AUTH_FAILURE_EVENT];
    for (const event of events) window.addEventListener(event, interrupt);
    return () => {
      confirmation.current = null;
      controller.abort();
      for (const event of events) window.removeEventListener(event, interrupt);
    };
  }, [loading, disabled, retry]);
  const cases = missing.map((name) => {
    const hints = queue.filter((c) => c.taskSlug === name);
    // Keep discovery order even if checks finish out of order. A failed sibling
    // preview does not make the surviving version an unambiguous match.
    const options = hints.map((hint) => items.get(hint)).filter((item) => item !== undefined);
    const single = !incomplete && hints.length === 1 ? options[0] : undefined;
    const needsReview = options.some(requiresReview);
    const id = choice.get(name);
    const selected = id === undefined && !needsReview ? single : options.find((item) => item.stagingId === id);
    const pending = needsReview && !selected && id !== null;
    return { name, options, selected, needsReview, pending, single };
  });
  const selected = cases.flatMap(({ selected }) => (selected ? [selected] : []));
  const count = selected.length;
  const proposals = [...items.values()].filter((item) => item.replacement).length;
  const hasProposals = proposals > 0;
  const hasReview = cases.some((c) => c.needsReview);
  const pending = cases.filter((c) => c.pending);
  const eligible = cases.filter((c) => c.single?.replacement);
  const bulk = eligible.filter((c) => c.pending);
  const copies = selected.filter((item) => item.replacement).length;
  const copyCount = `${copies} of ${proposals} ${proposals === 1 ? 'copy' : 'copies'} selected`;
  const fresh = cases.filter((c) => !c.selected && !c.pending).map((c) => c.name);
  const unavailable = queue.length - items.size;
  const unreadable = unavailable - incompatible.length - unobservable.length;
  const busy = disabled || typeof progress === 'number';
  const copyLabel = copies === 1 ? 'copy' : 'copies';

  function choose(name: string, value: string | null | undefined) {
    const next = new Map(choice);
    if (value === undefined) next.delete(name);
    else next.set(name, value);
    setChoice(next);
  }

  async function reuse() {
    const controller = confirmation.current;
    if (!controller || busy || progress === 'failed' || pending.length || !count) return;
    confirmation.current = null;
    const { signal } = controller;
    const refs = selected.map(({ taskSlug, stagingId, taskChecksum }) => ({ taskSlug, stagingId, taskChecksum }));
    if (copies) {
      const page = window.location?.href;
      let saved = 0;
      setProgress(0);
      try {
        await forEachDraft(selected, signal, async (item, index) => {
          if (!item.replacement) return;
          refs[index] = await saveReplacement(study, item, signal);
          signal.throwIfAborted();
          setProgress(++saved);
        });
        signal.throwIfAborted();
        if (page !== window.location?.href) throw new Error('The study page changed.');
      } catch {
        controller.abort();
        setProgress('failed');
        return;
      }
    }
    onReuse(refs);
  }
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
          {unobservable.length > 0 && (
            <p role="alert">
              I can’t reuse a saved draft for {Array.from(new Set(unobservable)).join(', ')}. A check can’t measure the
              expected result, so even the reference answer can’t pass. The original files stay saved.
            </p>
          )}
          {incompatible.length > 0 && (
            <p role="alert">
              Harbor rejected skipped checks or test framework overrides in{' '}
              {Array.from(new Set(incompatible)).join(', ')}. I’ll keep those originals. Only compatible drafts are
              available for reuse.
            </p>
          )}
          {unreadable > 0 && (
            <p>
              {unreadable} saved {unreadable === 1 ? 'draft could' : 'drafts could'} not be verified and will be
              skipped.
            </p>
          )}
          {items.size > 0 && (
            <>
              {hasReview && (
                <div className="space-y-2 rounded border p-3">
                  <p className="font-medium">These checks need human review. Your originals stay unchanged.</p>
                  {hasProposals && (
                    <p>
                      Harbor rejects skipped checks. Proposed copies replace them and update the verifier when needed.
                      The new checks need fresh proof.
                    </p>
                  )}
                  <p>
                    Check how each condition interprets the inputs. A report-only metric stays unmeasured when evidence
                    is missing. A required check still fails without evidence. Zero counts as a measurement only if the
                    check records it. A condition like <code>if not total</code> could treat zero as missing.
                  </p>
                  {hasProposals && (
                    <p>
                      Proposals for inconsistent inputs may introduce a failing assertion. Confirm that the case should
                      fail under that condition.
                    </p>
                  )}
                </div>
              )}
              <p>Check the saved files against your current goals. You’ll review all tests before verification.</p>
              {cases.some((c) => c.options.length > 1) && (
                <p>Some cases have multiple drafts. Choose one per case to avoid drafting it again.</p>
              )}
              <details data-testid="review-saved-tests">
                <summary ref={reviewHeading} className="cursor-pointer text-link">
                  {hasProposals
                    ? 'Review proposed changes and choose what to reuse'
                    : 'Review earlier tests and choose what to reuse'}
                </summary>
                {/* Keep the same button, label and space after selection. A second tap
                    must land here, well away from the separate paid confirmation. */}
                {eligible.length > 0 && (
                  <div className="mt-2 space-y-1 rounded border p-2">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
                      <Button
                        type="button"
                        data-testid="select-reviewed-copies"
                        variant="outline"
                        className="h-auto min-h-10 w-72 max-w-full whitespace-normal"
                        disabled={busy || !bulk.length}
                        onClick={() => {
                          setChoice((current) => {
                            const next = new Map(current);
                            for (const { name, single } of bulk) {
                              if (single && !next.has(name)) next.set(name, single.stagingId);
                            }
                            return next;
                          });
                        }}
                      >
                        Select all reviewed copies ({eligible.filter((c) => choice.get(c.name) !== null).length})
                      </Button>
                      <span role="status" className="w-48 max-w-full font-medium">
                        {copyCount}
                      </span>
                    </div>
                    <p>Only undecided cases with one saved version are selected. Nothing is saved until you confirm.</p>
                  </div>
                )}
                {hasReview && (
                  <button
                    type="button"
                    data-testid="jump-to-selection-summary"
                    className="sr-only focus:not-sr-only focus:rounded focus:p-2 focus:text-link"
                    disabled={busy}
                    onClick={() => selectionSummary.current?.focus()}
                  >
                    Jump to selected cases and model charges
                  </button>
                )}
                <div
                  className={
                    hasReview ? 'max-h-[min(45dvh,30rem)] overflow-y-auto pr-1 [scrollbar-gutter:stable]' : undefined
                  }
                  role={hasReview ? 'region' : undefined}
                  aria-label={hasReview ? 'Saved tests by case' : undefined}
                  aria-keyshortcuts={hasReview ? 'Escape' : undefined}
                  tabIndex={hasReview ? 0 : undefined}
                  onKeyDown={(event) => {
                    if (!hasReview || event.defaultPrevented || event.key !== 'Escape') return;
                    event.preventDefault();
                    event.stopPropagation();
                    reviewHeading.current?.focus();
                  }}
                >
                  {hasReview && <p className="sr-only">Press Escape to return to the selection controls.</p>}
                  {cases.map(({ name, options, selected, needsReview, pending }) => {
                    const row = study.claims_matrix?.rows.find((r) => r.task_slug === name);
                    const metrics = needsReview && row ? studyTaskDraftMetrics(row, study.metrics) : null;
                    return (
                      <fieldset key={name} className="mt-3 min-w-0 space-y-1 rounded border p-3">
                        <legend className="max-w-full font-medium">
                          {name}
                          {needsReview && (
                            <span className="ml-2 inline-block w-24 font-normal">
                              {pending ? 'Choose one' : 'Choice made'}
                            </span>
                          )}
                        </legend>
                        {row && <p>{escapeInvisibleChars(row.prompt_goal)}</p>}
                        {row && <p>Pass rule · {escapeInvisibleChars(row.gating_reward_rule)}</p>}
                        {!options.length && <p>Needs a new draft.</p>}
                        {options.map((item, index) => (
                          <div key={item.stagingId} className="space-y-1">
                            <label className="flex items-center gap-2">
                              <input
                                type="checkbox"
                                data-testid={'reuse-draft-' + item.stagingId}
                                disabled={busy}
                                checked={selected === item}
                                onChange={(e) =>
                                  choose(
                                    name,
                                    e.currentTarget.checked ? item.stagingId : needsReview ? undefined : null
                                  )
                                }
                              />
                              {item.replacement ? 'Create and reuse a copy of ' : 'Reuse '}
                              {name}
                              {!item.replacement &&
                                options.some((other) => other.replacement?.proposedChecksum === item.taskChecksum) &&
                                ' · Previously saved copy'}
                              {options.length > 1 &&
                                ' · Option ' + (index + 1) + ' · ' + item.taskChecksum.slice(0, 12)}
                            </label>
                            {requiresReview(item) && !item.replacement && (
                              <p>Review the saved checks before reusing this test.</p>
                            )}
                            <SavedFiles item={item} metrics={metrics} />
                          </div>
                        ))}
                        {needsReview && (
                          <label className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              data-testid={'redraft-' + name}
                              disabled={busy}
                              checked={choice.get(name) === null}
                              onChange={(e) => choose(name, e.currentTarget.checked ? null : undefined)}
                            />
                            Draft {name} instead using model credits
                          </label>
                        )}
                      </fieldset>
                    );
                  })}
                </div>
              </details>
            </>
          )}
          {progress === 'failed' && (
            <p role="alert">
              I couldn’t confirm all the copies. Some may already be saved. No new drafts were requested. Check again
              and review your choices before continuing.
            </p>
          )}
          {(incomplete || unavailable > 0 || !items.size || progress === 'failed') && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => {
                setProgress(undefined);
                setChecked(0);
                setIncompatible([]);
                setUnobservable([]);
                setItems(new Map());
                setChoice(new Map());
                setRetry((n) => n + 1);
                onReload();
              }}
            >
              Check again
            </Button>
          )}
          <p
            ref={selectionSummary}
            tabIndex={hasReview ? -1 : undefined}
            data-testid="selection-summary"
            aria-live="polite"
            className={hasReview ? 'min-h-16 tabular-nums' : undefined}
          >
            {hasReview && (
              <span className="block font-medium">
                {count - copies} unchanged · {hasProposals && copyCount + ' · '}
                {fresh.length} new {fresh.length === 1 ? 'draft' : 'drafts'}
              </span>
            )}
            {fresh.length ? (
              <>
                New drafts use model credits for <strong>{fresh.join(', ')}</strong>.
                {(hasReview || !!count) && ' Keep this tab open while they run.'}
              </>
            ) : pending.length ? null : copies ? (
              'Creating copies and reusing these tests makes no model calls.'
            ) : (
              'Reusing these files makes no model calls.'
            )}
          </p>
          {typeof progress === 'number' && (
            <p role="status">
              Creating copies · {progress} of {copies} saved
            </p>
          )}
          {(!!count || !!pending.length) && progress !== 'failed' && (
            <Button
              type="button"
              data-testid="reuse-saved-tests"
              className={
                hasReview ? 'h-auto min-h-12 max-w-full whitespace-normal' : 'h-auto max-w-full whitespace-normal'
              }
              disabled={busy || pending.length > 0}
              onClick={() => void reuse()}
            >
              {pending.length ? (
                `Review ${pending.length} ${pending.length === 1 ? 'case' : 'cases'} to continue`
              ) : (
                <>
                  {copies ? `Create ${copies} ${copyLabel} and reuse ${count} selected` : `Reuse ${count} saved`}{' '}
                  {count === 1 ? 'test' : 'tests'}
                  {fresh.length ? (copies ? ', then draft ' : ' and draft ') + fresh.length : ''}
                </>
              )}
            </Button>
          )}
        </>
      )}
      {(hasReview || loading) && (
        <p className="border-t pt-3">
          Starting fresh would use model credits for {missing.join(', ')}. Reviewing that option clears your selections.
        </p>
      )}
      <Button
        type="button"
        data-testid="review-starting-fresh"
        variant="ghost"
        size="sm"
        disabled={busy}
        onClick={onFresh}
      >
        Review starting fresh
      </Button>
    </section>
  );
}
