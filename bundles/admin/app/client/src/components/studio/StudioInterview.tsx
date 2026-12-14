import { useEffect, useMemo, useRef, useState } from 'react';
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
import { interviewQuestion } from '@/lib/interview-question';
import { BenchmarksPage } from '@/pages/Benchmarks';
import { StudyStepProposalCard } from '@/components/StudyStepProposalCard';
import type { AssistantMessage } from '../../../../shared/assistant-types';
import type { StudyIntakeProposal, StudySpecRevision, StudyStepProposal } from '../../../../shared/study-types';

interface Props {
  study: StudySpecRevision | null;
  step: number;
  busy: boolean;
  onCreate: (proposal: StudyIntakeProposal, sessionId: string) => void;
  onReview: (proposal: StudyStepProposal) => void;
  onOpenEditor: () => void;
}

const suggestions = [
  'How well does my coding agent do my work today?',
  'Help me turn an example into a test.',
  'I want to compare two setups.',
];

type Turn = Pick<AssistantMessage, 'id' | 'role' | 'text'>;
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

export function StudioInterview({ study, step, busy, onCreate, onReview, onOpenEditor }: Props) {
  const availability = useAssistantAvailability();
  const [input, setInput] = useState('');
  const [examples, setExamples] = useState<'closed' | 'open' | 'hidden'>('closed');
  const nextId = useRef(0);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [session, setSession] = useState<string | null>(null);
  const [partial, setPartial] = useState('');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [cost, setCost] = useState('');
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [checked, setChecked] = useState(false);
  const request = useRef<AbortController | null>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const reset = () => {
      request.current?.abort();
      setTurns([]);
      setExamples('closed');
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
    } catch {
      if (!controller.signal.aborted)
        setError('This conversation is unavailable. Start a new one from the saved study.');
    } finally {
      request.current = null;
      setWorking(false);
    }
  }

  async function send(raw: string) {
    const message = raw.trim();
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
    setTurns((prev) => [...prev, { id: 'question-' + id, role: 'user', text: message }]);
    let pending: Proposal | null = null;
    let done = false;
    let response = '';
    try {
      await streamAssistantChat({
        sessionId: session,
        message,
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
            setTurns((prev) => [
              ...prev,
              { id: 'response-' + id, role: 'assistant', text: event.message.text || response },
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
        setInput(message);
      }
    } finally {
      request.current = null;
      setWorking(false);
      setPartial('');
    }
  }

  const hasDraft = Boolean(study);
  const newProposal = proposal && !('step' in proposal) && !hasDraft ? proposal : null;
  const edit =
    proposal &&
    'step' in proposal &&
    study?.study_id === proposal.studyId &&
    study.revision_num === proposal.expectedRevision
      ? proposal
      : null;
  const last = turns.at(-1);
  const question = useMemo(() => {
    if (last?.role !== 'assistant' || working || proposal || step >= 8 || error) return null;
    return interviewQuestion(last.text, !study);
  }, [last, working, proposal, step, error, study]);
  const latestUserIndex = turns.map((turn) => turn.role).lastIndexOf('user');
  const split = Math.max(0, latestUserIndex);
  const history = turns.slice(0, split);
  const visible = turns.slice(split, question ? -1 : undefined);
  const start = !turns.length && !working;
  const placeholder = question?.placeholder ?? (start && !study ? 'Describe a goal or a task…' : 'Write your reply…');
  const foldDetails = !study && question && (question.details.length > 200 || question.details === last?.text);
  const disabled = working || busy || !availability.available;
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
        {study && (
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
        {start && (
          <div className="space-y-2">
            <h2 className="text-xl font-semibold tracking-tight">
              {study ? 'What would you like to work on?' : 'What work should your agent do well?'}
            </h2>
            <p className="text-muted-foreground">
              {study
                ? 'Save any manual edits you want me to use.'
                : 'A sentence is enough. We’ll choose the metrics together.'}
            </p>
            {!study && (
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
            )}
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
        {visible.map((turn) => (
          <Message key={turn.id} turn={turn} />
        ))}
        {working && (
          <div role="status">
            {partial ? (
              <div className={study ? undefined : 'line-clamp-3'}>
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
            <h3 className="font-semibold break-all">Proposed draft · {newProposal.studyId}</h3>
            <p className="break-words whitespace-pre-wrap">{newProposal.subject.subject_ref}</p>
            <p>Study type · {newProposal.subject.subject_kind?.replaceAll('_', ' ') || 'Workflow'}</p>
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
            <Button
              type="button"
              disabled={!checked || busy || working}
              data-testid="studio-create-proposal"
              onClick={() => onCreate(newProposal, session)}
            >
              Create study draft
            </Button>
          </div>
        )}
        {edit && (
          <StudyStepProposalCard
            proposal={edit}
            status="pending"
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
                onClick={() => void resume(study.assistant_session_id!)}
              >
                Resume conversation
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="studio-continue"
              disabled={disabled || Boolean(input.trim())}
              onClick={() =>
                void send(
                  step === 10
                    ? 'Read my verified Step 10 results. Explain how my agent performed against my criteria, what the data cannot tell me, and what I should retest.'
                    : 'Read the latest saved study and guide me through the next step. Draft it if you have enough information.'
                )
              }
            >
              {step === 10 ? 'Talk through my results' : 'Help me with the next step'}
            </Button>
          </div>
        )}
        {examples !== 'closed' && (
          <div hidden={examples !== 'open'} className="space-y-2">
            <p className="text-xs text-muted-foreground">
              Select a session to add its example ID to your message. You can review it before sending.
            </p>
            <BenchmarksPage
              studio={{
                kind: 'example',
                onSelect: (id) => {
                  setInput((prev) => [prev.trim(), 'Example ID: ' + id].filter(Boolean).join('\n'));
                  setExamples('closed');
                  composer.current?.focus();
                },
              }}
            />
          </div>
        )}
        {question && (
          <div
            id="studio-current-question"
            data-testid="studio-current-question"
            aria-live="polite"
            className="space-y-1 font-semibold text-base text-foreground"
          >
            <AssistantMarkdown text={question.question} />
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
            className="block w-full min-w-0 resize-y rounded-lg border border-border bg-background px-3 py-2 text-sm"
            aria-label="Message the study agent"
            data-testid="studio-message"
            disabled={working || busy}
            aria-describedby={question ? 'studio-current-question' : undefined}
            placeholder={placeholder}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send(input);
              }
            }}
          />
          <div className="flex flex-wrap items-center justify-between gap-2">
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
            {working ? (
              <Button type="button" size="icon" aria-label="Stop response" onClick={() => request.current?.abort()}>
                <Square className="size-4" />
              </Button>
            ) : (
              <Button
                type="submit"
                size="sm"
                aria-label="Send to study agent"
                data-testid="studio-send"
                disabled={disabled || !input.trim()}
              >
                Send <ArrowUp className="size-4" aria-hidden="true" />
              </Button>
            )}
          </div>
        </form>
        <p className="text-xs text-muted-foreground">
          {TRACE_TRANSPARENCY_NOTE}. Keep secrets out of chat. {cost && 'Last turn · ' + cost}
        </p>
      </div>
    </section>
  );
}
