import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { ArrowUp, Paperclip, Sparkles, Square } from 'lucide-react';
import {
  AssistantApiError,
  MAX_CHAT_MESSAGE_BYTES,
  TRACE_TRANSPARENCY_NOTE,
  formatUsageFooter,
  getAssistantSession,
  streamAssistantChat,
} from '@/lib/assistant';
import { useAssistantAvailability } from '@/lib/assistant-availability';
import { AUTH_FAILURE_EVENT } from '@/lib/kit';
import { AssistantMarkdown } from '@/components/AssistantMarkdown';
import { getNextUnansweredInterviewQuestion, type StudyInterviewQuestion } from '@/lib/study-step-proposal';
import { interviewQuestion } from '@/lib/interview-question';
import { StudyDesignPreview } from './StudyDesignPreview';
import { StudioProposalSummary } from './StudioProposalSummary';
import { StudyDocumentPicker } from './StudyDocumentPicker';
import { BenchmarksPage } from '@/pages/Benchmarks';
import { StudyStepProposalCard } from '@/components/StudyStepProposalCard';
import type { AssistantMessage } from '../../../../shared/assistant-types';
import type { StudyIntakeProposal, StudySpecRevision, StudyStepProposal } from '../../../../shared/study-types';

interface Props {
  study: StudySpecRevision | null;
  step: number;
  busy: boolean;
  savedQuestion?: StudyInterviewQuestion | null;
  onCreate: (
    proposal: StudyIntakeProposal,
    sessionId: string,
    lockCriteria?: boolean
  ) => Promise<StudySpecRevision | undefined>;
  canAccept: (proposal: StudyStepProposal) => boolean;
  onAccept: (proposal: StudyStepProposal) => Promise<StudySpecRevision | undefined>;
  onReview: (proposal: StudyStepProposal) => void;
  onOpenEditor: () => void;
}

const draftNext = new Map([
  [2, 'Draft the goal and scope from our conversation and the evidence I provided.'],
  [3, 'Draft success criteria and examples of failures using my saved goal.'],
  [4, 'Draft required pass/fail tests and optional quality measures from my locked criteria.'],
  [5, 'Draft a diverse set of tasks for my saved checks, including failure cases.'],
]);

const actionLabel: Partial<Record<StudyStepProposal['step'], string>> = {
  2: 'Save and draft criteria',
  3: 'Lock criteria and draft checks',
  4: 'Save and draft tasks',
  5: 'Save tasks and review setup',
};

const suggestions = [
  'How well does my coding agent do my work today?',
  'Help me turn an example into a test.',
  'I want to compare two setups.',
];

type Turn = Pick<AssistantMessage, 'id' | 'role' | 'text'> & { scope?: string };
type Proposal = StudyIntakeProposal | StudyStepProposal;

function Message({ turn }: { turn: Turn }) {
  if (turn.role === 'user')
    return (
      <p className="ml-auto w-fit max-w-[90%] whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl bg-muted px-4 py-3">
        {turn.text}
      </p>
    );
  return <AssistantMarkdown text={turn.text} />;
}

export function StudioInterview({
  study,
  step,
  busy,
  savedQuestion,
  onCreate,
  canAccept,
  onAccept,
  onReview,
  onOpenEditor,
}: Props) {
  const availability = useAssistantAvailability();
  const [input, setInput] = useState('');
  const [documentKey, setDocumentKey] = useState(0);
  const [attachment, setAttachment] = useState<{ name: string; text: string } | null>(null);
  const [documentSent, setDocumentSent] = useState(false);
  const [documentPending, setDocumentPending] = useState(false);
  const onDocumentChange = useCallback((value: { name: string; text: string } | null, pending: boolean) => {
    setAttachment(value);
    setDocumentSent(false);
    setDocumentPending(pending);
    setError('');
  }, []);
  const design = !study || step <= 7;
  const reviewed = design ? attachment : null;
  const pendingReview = design && documentPending;
  const canDraft = Boolean(reviewed && !documentSent);
  const [examples, setExamples] = useState<'closed' | 'open' | 'hidden'>('closed');
  const scope = study ? `${study.study_id}@${study.revision_num}` : 'new';
  const nextId = useRef(0);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [session, setSession] = useState<string | null>(null);
  const [partial, setPartial] = useState('');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [cost, setCost] = useState('');
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [checked, setChecked] = useState(false);
  const saving = useRef(false);
  const [continuation, setContinuation] = useState<{ scope: string; step: number } | null>(null);
  const request = useRef<AbortController | null>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);

  // Native sizing follows typing, pasted text, wrapping, and clearing on send.
  // For older browsers, measure the content after each edit or width change.
  useLayoutEffect(() => {
    const field = composer.current;
    if (!field || typeof window === 'undefined' || window.CSS?.supports?.('field-sizing', 'content')) return;
    if (!field.style || !window.getComputedStyle) return;
    const fit = () => {
      if (!field.clientWidth) return;
      field.style.height = 'auto';
      const style = window.getComputedStyle(field);
      const borders = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
      field.style.height = `${field.scrollHeight + borders}px`;
    };
    fit();
    if (typeof ResizeObserver === 'undefined') return;
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => {
      if (field.clientWidth !== width) {
        width = field.clientWidth;
        fit();
      }
    });
    observer.observe(field);
    return () => observer.disconnect();
  }, [input]);

  useEffect(() => () => request.current?.abort(), [scope]);

  useEffect(() => {
    const reset = () => {
      request.current?.abort();
      setTurns([]);
      setContinuation(null);
      setExamples('closed');
      setDocumentKey((k) => k + 1);
      setAttachment(null);
      setDocumentPending(false);
      setSession(null);
      setInput('');
      setPartial('');
      setProposal(null);
      setCost('');
      setError('');
    };
    window.addEventListener(AUTH_FAILURE_EVENT, reset);
    return () => {
      request.current?.abort();
      window.removeEventListener(AUTH_FAILURE_EVENT, reset);
    };
  }, []);

  useEffect(() => {
    const list = transcript.current;
    if (list) list.scrollTop = list.scrollHeight;
  }, [turns, partial, proposal]);

  async function resume(id: string) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setWorking(true);
    setError('');
    try {
      const detail = await getAssistantSession(id);
      if (controller.signal.aborted) return;
      // A saved transcript is context only. Never replay proposal cards from history.
      setTurns(detail.messages.map(({ id, role, text }) => ({ id, role, text })));
      setSession(id);
      setProposal(null);
      setChecked(false);
    } catch {
      if (!controller.signal.aborted)
        setError('This conversation is unavailable. Start a new one from the saved study.');
    } finally {
      request.current = null;
      setWorking(false);
    }
  }

  function attachExamples(ids: string[]) {
    setInput((prev) => {
      const lines = prev.trim().split('\n');
      const seen = new Set(lines.map((line) => line.trim()));
      const added = [...new Set(ids)].map((id) => 'Example ID: ' + id).filter((line) => !seen.has(line));
      return [prev.trim(), ...added].filter(Boolean).join('\n');
    });
    setExamples('closed');
    composer.current?.focus();
  }

  async function send(raw: string, automatic = false) {
    if (pendingReview) return;
    const message = raw.trim() || (canDraft ? 'Draft a benchmark from this document.' : '');
    if (!message || request.current || busy || !availability.available) return;
    if (new TextEncoder().encode(message).byteLength > MAX_CHAT_MESSAGE_BYTES) {
      setError('Please shorten your message and send it in parts.');
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setWorking(true);
    setError('');
    setInput('');
    setProposal(null);
    setChecked(false);
    const id = ++nextId.current;
    setTurns((prev) => [...prev, { id: 'question-' + id, role: 'user', text: message, scope }]);
    let pending: Proposal | null = null;
    let done = false;
    let response = '';
    try {
      await streamAssistantChat({
        sessionId: session,
        message,
        ...(reviewed ? { studyDocument: reviewed } : {}),
        pageContext: {
          pathname: '/evals',
          studio: study ? { studyId: study.study_id, revision: study.revision_num, step } : 'new',
        },
        signal: controller.signal,
        onEvent(event) {
          if (controller.signal.aborted || done) return;
          if (event.type === 'error') throw new Error([event.error, event.nextAction].filter(Boolean).join(' '));
          if (event.type === 'delta') {
            response += event.text;
            setPartial(response);
          } else if (event.type === 'study_intake_proposal' && !study) {
            pending = event.proposal;
          } else if (
            event.type === 'study_step_proposal' &&
            study &&
            event.proposal.studyId === study.study_id &&
            event.proposal.expectedRevision === study.revision_num
          ) {
            pending = event.proposal;
          } else if (event.type === 'done') {
            done = true;
            setSession(event.sessionId);
            if (reviewed) setDocumentSent(true);
            setTurns((prev) => [
              ...prev,
              { id: 'response-' + id, role: 'assistant', text: event.message.text || response, scope },
            ]);
            setCost(formatUsageFooter(event.usage).costLabel);
            setProposal(pending);
          }
        },
      });
      if (!done) throw new Error('The response ended early. Send your message again.');
    } catch (e) {
      if (!controller.signal.aborted) {
        setError(
          e instanceof AssistantApiError
            ? [e.message, e.nextAction].filter(Boolean).join(' ')
            : e instanceof Error
              ? e.message
              : 'Could not reach the study agent.'
        );
        if (!automatic) setInput(message);
      }
    } finally {
      request.current = null;
      setWorking(false);
      setPartial('');
    }
  }

  // Queue one draft only after the user explicitly chose to save and continue.
  // A mount, a resumed chat or an unrelated revision must never trigger a request.
  async function saveAndContinue(save: () => Promise<StudySpecRevision | undefined>, next: number) {
    if (saving.current || request.current || busy || input.trim() || pendingReview) return;
    saving.current = true;
    try {
      const saved = await save();
      if (saved && draftNext.has(next))
        setContinuation({ scope: `${saved.study_id}@${saved.revision_num}`, step: next });
    } finally {
      saving.current = false;
    }
  }

  const continueOnce = useEffectEvent((target: NonNullable<typeof continuation>) => {
    const message = draftNext.get(target.step);
    if (
      message &&
      target.scope === scope &&
      target.step === step &&
      session &&
      !input.trim() &&
      !pendingReview &&
      !composer.current?.closest?.('[hidden]')
    )
      void send(message, true);
  });
  useEffect(() => {
    if (!continuation || busy) return;
    setContinuation(null);
    continueOnce(continuation);
  }, [continuation, busy]);

  const hasDraft = Boolean(study);
  const newProposal = proposal && !('step' in proposal) && !hasDraft ? proposal : null;
  const edit =
    proposal &&
    'step' in proposal &&
    study?.study_id === proposal.studyId &&
    study.revision_num === proposal.expectedRevision
      ? proposal
      : null;
  const unsaved = Boolean(canDraft || pendingReview || input.trim() || newProposal || edit || working);
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [unsaved]);

  // Resumed messages and turns from earlier revisions are history, never
  // instructions to act on a draft that has already been saved.
  const last = turns.at(-1);
  const currentTurn = last?.scope === scope;
  const question = useMemo(() => {
    if (!currentTurn || last?.role !== 'assistant' || working || proposal || step >= 8 || error) return null;
    return interviewQuestion(last.text, !study);
  }, [currentTurn, last, working, proposal, step, error, study]);
  const latestUserIndex = turns.map((turn) => turn.role).lastIndexOf('user');
  const split = currentTurn ? Math.max(0, latestUserIndex) : turns.length;
  const history = turns.slice(0, split);
  const visible = turns.slice(split, question ? -1 : undefined);
  const start = !currentTurn && !working;
  const guidance = savedQuestion ?? getNextUnansweredInterviewQuestion(study);
  const prompt = question?.question ?? (start && study && guidance.step === step ? guidance.question : null);
  const placeholder =
    canDraft && !input && !question
      ? 'What should the benchmark focus on? (optional)'
      : (question?.placeholder ?? (start && !study ? 'Describe a goal or a task…' : 'Write your reply…'));
  const foldDetails =
    question && (question.details.length > 200 || question.details === last?.text || question.details.includes('?'));
  const disabled = working || busy || !availability.available;
  const readyToContinue = !disabled && !pendingReview && !input.trim();
  const suggestChecks = Boolean(start && study && step === 4 && study.value_card_digest && !study.metrics?.length);
  const choices =
    question?.choices ??
    (suggestChecks
      ? ['Draft checks for me', 'Show an example first']
      : question && study && (step === 3 || step === 4)
        ? ['Use your recommendation', 'Show an example first']
        : undefined);
  const direct = edit && actionLabel[edit.step] && canAccept(edit);
  const guided = step <= 5 && design;

  return (
    <section
      className="overflow-hidden rounded-xl border border-border bg-card shadow-sm"
      data-testid="studio-interview"
      aria-label="Study interview"
    >
      <div className="border-b border-border px-5 py-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-sm font-semibold">
          <Sparkles className="size-4 text-brand" aria-hidden="true" />
          {study ? (
            <span className="break-all">
              {study.study_id} · Revision {study.revision_num}
            </span>
          ) : (
            'New study'
          )}
        </div>
        {study && !edit && (
          <Button type="button" size="sm" variant="outline" onClick={onOpenEditor}>
            Open Step {step}
          </Button>
        )}
      </div>
      <div
        ref={transcript}
        className="space-y-4 overflow-y-auto max-h-[50vh] px-5 py-6 text-sm"
        role="log"
        aria-label="Conversation"
      >
        {start && !study && (
          <div className="space-y-2">
            <h2 className="text-xl font-semibold tracking-tight">{guidance.question}</h2>
            <p className="text-muted-foreground">
              Share a goal, document or session. I’ll draft the checks, test cases and setup for your review.
            </p>
            <details>
              <summary className="cursor-pointer text-sm text-link">See examples</summary>
              <div className="mt-2 flex flex-col items-start gap-2">
                {suggestions.map((text) => (
                  <button
                    key={text}
                    type="button"
                    className="rounded-lg border border-border px-3 py-2 text-left hover:bg-muted"
                    onClick={() => {
                      setInput((prev) => (prev.trim() ? prev + '\n' + text : text));
                      composer.current?.focus();
                    }}
                  >
                    {text}
                  </button>
                ))}
              </div>
            </details>
          </div>
        )}
        {history.length > 0 && (
          <details key={history.at(-1)?.id} data-testid="studio-history">
            <summary className="cursor-pointer text-sm text-link">Earlier messages ({history.length})</summary>
            <div className="mt-3 space-y-4">
              {history.map((turn) => (
                <Message key={turn.id} turn={turn} />
              ))}
            </div>
          </details>
        )}
        {start && study && (
          <p role="status" className="font-medium" data-testid="studio-revision-status">
            {savedQuestion ? `Saved revision ${study.revision_num}.` : `Using saved revision ${study.revision_num}.`}
            {session && turns.length > 0 && !last?.scope && ' Conversation resumed. Earlier drafts are in the history.'}
          </p>
        )}
        {visible.map((turn) =>
          guided && turn.role === 'assistant' && turn.text.length > 320 && (proposal || !turn.text.includes('?')) ? (
            <details key={turn.id}>
              <summary className="cursor-pointer text-sm text-link">Show explanation</summary>
              <Message turn={turn} />
            </details>
          ) : (
            <Message key={turn.id} turn={turn} />
          )
        )}
        {working && (
          <div role="status">
            {partial ? (
              <div className={design ? 'line-clamp-3' : undefined}>
                <AssistantMarkdown text={partial} />
              </div>
            ) : (
              'Working on your study…'
            )}
          </div>
        )}
        {question?.details &&
          (foldDetails ? (
            <details key={last?.id} className="group/details" data-testid="studio-details">
              <summary className="cursor-pointer text-sm text-link">
                <span className="group-open/details:hidden">Show details</span>
                <span className="hidden group-open/details:inline">Hide details</span>
              </summary>
              <div className="mt-3">
                <AssistantMarkdown text={question.details} />
              </div>
            </details>
          ) : (
            <AssistantMarkdown text={question.details} />
          ))}
        {newProposal && session && (
          <div
            className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
            data-testid="studio-intake-proposal"
          >
            {newProposal.design ? (
              <StudyDesignPreview design={newProposal.design} />
            ) : (
              <>
                <h3 className="font-semibold break-all">Proposed draft · {newProposal.studyId}</h3>
                <p className="break-words whitespace-pre-wrap">{newProposal.subject.subject_ref}</p>
                <p>Study type · {newProposal.subject.subject_kind?.replaceAll('_', ' ') || 'Workflow'}</p>
              </>
            )}
            {!!newProposal.subject.example_ids.length && (
              <p className="break-all">Examples · {newProposal.subject.example_ids.join(', ')}</p>
            )}
            {newProposal.subject.byo_runtime && (
              <pre className="whitespace-pre-wrap break-all text-xs">
                {JSON.stringify(newProposal.subject.byo_runtime, null, 2)}
              </pre>
            )}
            <label className="flex gap-2 items-start">
              <input
                type="checkbox"
                className="mt-1"
                checked={checked}
                onChange={(e) => setChecked(e.target.checked)}
                data-testid="studio-intake-check"
              />
              I’ve reviewed this draft for sensitive information.
            </label>
            {newProposal.design && (
              <p className="text-sm">
                Locking fixes the success criteria. The agent will draft eligible tests and prepare the setup using
                model calls that may cost money. You review before proof or evaluation.
              </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                disabled={!checked || !readyToContinue}
                data-testid="studio-create-proposal"
                onClick={() =>
                  void saveAndContinue(
                    () => onCreate(newProposal, session, Boolean(newProposal.design)),
                    newProposal.design ? 0 : 2
                  )
                }
              >
                {newProposal.design ? 'Lock criteria and prepare tests' : 'Create study and draft goals'}
              </Button>
              {newProposal.design && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={!checked || !readyToContinue}
                  data-testid="studio-save-only"
                  onClick={() => void saveAndContinue(() => onCreate(newProposal, session), 0)}
                >
                  Save as editable draft
                </Button>
              )}
            </div>
          </div>
        )}
        {edit && (
          <StudyStepProposalCard
            proposal={edit}
            status="pending"
            busy={busy}
            summary={
              edit.step <= 5 ? (
                <>
                  <StudioProposalSummary proposal={edit} />
                  {edit.proposedTasks && (
                    <details className="text-sm">
                      <summary className="cursor-pointer text-link">
                        {edit.proposedTasks.rows.length} proposed tasks · See coverage
                      </summary>
                      <ul className="list-disc pl-5">
                        {edit.proposedTasks.rows.map((row) => (
                          <li key={row.task_slug}>
                            {row.prompt_goal} · {row.claims_covered.join(', ')}
                          </li>
                        ))}
                      </ul>
                      <p>Target suite · {edit.proposedTasks.suite_name}. Tasks still need proof.</p>
                    </details>
                  )}
                  {direct && (edit.step === 5 || edit.proposedTasks) && !study?.subject.byo_runtime && (
                    <p className="text-sm text-muted-foreground">
                      {!study?.environment && 'This saves the default Ubuntu environment. '}
                      {!study?.arms_plan &&
                        study?.value_card?.claims.every((c) => c.pre_registered_claim === 'baseline') &&
                        `Current setup only · ${study.value_card.planned_attempts ?? 5} attempts per task. `}
                      No job starts when you save.
                    </p>
                  )}
                  {direct && edit.step === 3 && (
                    <p className="text-sm">
                      Locking fixes these criteria for this study. You can still edit them before locking.
                    </p>
                  )}
                </>
              ) : undefined
            }
            primaryAction={
              direct ? (
                <Button
                  type="button"
                  size="sm"
                  data-testid="studio-accept-proposal"
                  disabled={!readyToContinue}
                  onClick={() => void saveAndContinue(() => onAccept(edit), edit.proposedTasks ? 0 : edit.step + 1)}
                >
                  {edit.proposedTasks ? 'Save checks and tasks' : actionLabel[edit.step]}
                </Button>
              ) : undefined
            }
            onReject={() => setProposal(null)}
            onReviewInStudio={(p) => {
              setProposal(null);
              onReview(p);
            }}
          />
        )}
      </div>
      <div className="border-t border-border space-y-3 px-5 py-4">
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {availability.status === 'unavailable' && (
          <p role="status" className="text-sm">
            The study agent is unavailable. You can continue in Manual setup.
          </p>
        )}
        {study && !working && !edit && !question && (
          <div className="flex flex-wrap gap-2">
            {!session && study.assistant_session_id && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={disabled}
                data-testid="studio-resume-chat"
                onClick={() => void resume(study.assistant_session_id!)}
              >
                Resume conversation
              </Button>
            )}
            {!suggestChecks && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="studio-continue"
                disabled={disabled || pendingReview || Boolean(input.trim())}
                onClick={() =>
                  void send(
                    step === 10
                      ? 'Read my verified Step 10 results. Explain how my agent performed against my criteria, what the data cannot tell me, and what I should retest.'
                      : (draftNext.get(step) ??
                          'Read the latest saved study and guide me through the next step. Draft it if you have enough information.')
                  )
                }
              >
                {step === 10
                  ? 'Talk through my results'
                  : step === 3 && !study.value_card
                    ? 'Draft success criteria'
                    : 'Help me with the next step'}
              </Button>
            )}
          </div>
        )}
        {examples !== 'closed' && (
          <div hidden={examples !== 'open'} className="space-y-2">
            <p className="text-xs text-muted-foreground">
              Choose one or more sessions. Review the example IDs in your message before sending.
            </p>
            <BenchmarksPage
              studio={{
                kind: 'example',
                onSelect: (id) => attachExamples([id]),
                onSelectMany: attachExamples,
              }}
            />
          </div>
        )}
        {prompt && (
          <div
            id="studio-current-question"
            data-testid="studio-current-question"
            aria-live="polite"
            className="space-y-1 font-semibold text-base text-foreground"
          >
            <AssistantMarkdown text={prompt} />
          </div>
        )}
        {suggestChecks && (
          <p className="text-sm text-muted-foreground">
            Required checks decide whether a task passes. Optional measures show where it could improve.
            {study?.value_card?.claims[0]?.falsifier_rule && (
              <span className="mt-1 block break-words">
                Example failure · {study.value_card.claims[0].falsifier_rule}
              </span>
            )}
          </p>
        )}
        {choices && (
          <div role="group" aria-label="Suggested replies" className="flex flex-wrap gap-2">
            {choices.map((answer, i) => (
              <Button
                key={answer}
                type="button"
                size="sm"
                variant={i === 0 ? 'default' : 'outline'}
                className="h-auto max-w-full whitespace-normal py-2 text-left [overflow-wrap:anywhere]"
                disabled={!readyToContinue}
                data-testid={`studio-choice-${i}`}
                onClick={() => void send(suggestChecks && i === 0 ? (draftNext.get(4) ?? answer) : answer)}
              >
                {answer}
                {i === 0 ? ' (Recommended)' : ''}
              </Button>
            ))}
          </div>
        )}
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            void send(input);
          }}
        >
          <textarea
            ref={composer}
            rows={2}
            className="studio-composer block w-full min-w-0 resize-none overflow-y-auto rounded-lg border border-border bg-background px-3 py-2 text-sm"
            aria-label="Message the study agent"
            data-testid="studio-message"
            disabled={working || busy}
            aria-describedby={prompt ? 'studio-current-question' : undefined}
            placeholder={choices ? 'Or write your own answer…' : edit || newProposal ? 'Ask for changes…' : placeholder}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send(input);
              }
            }}
          />
          <div className="flex flex-wrap items-center gap-2">
            <div hidden={!design} className={pendingReview ? 'w-full min-w-0' : 'min-w-0 max-w-full'}>
              <StudyDocumentPicker key={documentKey} disabled={disabled || !design} onChange={onDocumentChange} />
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="chat-add-example"
              disabled={disabled}
              aria-expanded={examples === 'open'}
              onClick={() => setExamples(examples === 'open' ? 'hidden' : 'open')}
            >
              <Paperclip className="size-4" aria-hidden="true" />
              {examples === 'open' ? 'Hide session picker' : 'Attach a session'}
            </Button>
            <div className="ml-auto">
              {working ? (
                <Button type="button" size="icon" aria-label="Stop response" onClick={() => request.current?.abort()}>
                  <Square className="size-4" />
                </Button>
              ) : (
                <Button
                  type="submit"
                  size="sm"
                  aria-label={canDraft && !input.trim() ? 'Draft benchmark' : 'Send to study agent'}
                  data-testid="studio-send"
                  disabled={disabled || pendingReview || (!input.trim() && !canDraft)}
                >
                  {canDraft && !input.trim() ? 'Draft benchmark' : 'Send'}{' '}
                  <ArrowUp className="size-4" aria-hidden="true" />
                </Button>
              )}
            </div>
          </div>
        </form>
        <p className="text-xs text-muted-foreground">
          {unsaved && 'Reloading loses unsent messages and unsaved proposals. '}
          {TRACE_TRANSPARENCY_NOTE}. Keep secrets out of chat. {cost && 'Last turn · ' + cost}
        </p>
      </div>
    </section>
  );
}
