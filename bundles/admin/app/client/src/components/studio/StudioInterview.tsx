import { useEffect, useRef, useState } from 'react';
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
  'I know what good work looks like. Help me turn it into tests.',
  'I changed a tool, skill or model. Help me compare results.',
];

type Turn = Pick<AssistantMessage, 'id' | 'role' | 'text'>;
type Proposal = StudyIntakeProposal | StudyStepProposal;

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
        <div className="space-y-2">
          <h2 className="text-xl font-semibold tracking-tight">
            {study ? 'What would you like to work on?' : 'What work should your agent do well?'}
          </h2>
          <p className="text-muted-foreground leading-relaxed">
            {study
              ? 'I can read the saved study and help you finish it. Save any manual edits you want me to use.'
              : 'Start with a goal or an example. I’ll help you define success, build a benchmark and measure your current agent. You can compare changes later.'}
          </p>
        </div>
        {!study && !turns.length && (
          <div className="flex flex-col items-start gap-2">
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
        )}
        {turns.map(
          (turn) =>
            turn.text && (
              <div
                key={turn.id}
                className={
                  turn.role === 'user'
                    ? 'ml-auto w-fit max-w-[90%] whitespace-pre-wrap break-words rounded-xl bg-muted px-4 py-3'
                    : 'whitespace-pre-wrap break-words leading-relaxed'
                }
              >
                {turn.text}
              </div>
            )
        )}
        {working && (
          <p className="whitespace-pre-wrap break-words" role="status">
            {partial || 'Working on your study…'}
          </p>
        )}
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
        {study && !working && !edit && (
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
        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void send(input);
          }}
        >
          <Button
            type="button"
            variant="outline"
            size="icon"
            aria-label="Add a session example"
            title="Add a session example"
            data-testid="chat-add-example"
            disabled={disabled}
            aria-expanded={examples === 'open'}
            onClick={() => setExamples(examples === 'open' ? 'hidden' : 'open')}
          >
            <Paperclip className="size-4" aria-hidden="true" />
          </Button>
          <textarea
            ref={composer}
            rows={2}
            className="min-w-0 flex-1 resize-y rounded-lg border border-border bg-background px-3 py-2 text-sm"
            aria-label="Message the study agent"
            data-testid="studio-message"
            disabled={working || busy}
            placeholder={turns.length ? 'Reply or ask for a change…' : 'Describe your goal or choose an example…'}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send(input);
              }
            }}
          />
          {working ? (
            <Button type="button" size="icon" aria-label="Stop response" onClick={() => request.current?.abort()}>
              <Square className="size-4" />
            </Button>
          ) : (
            <Button
              type="submit"
              size="icon"
              aria-label="Send to study agent"
              data-testid="studio-send"
              disabled={disabled || !input.trim()}
            >
              <ArrowUp className="size-4" />
            </Button>
          )}
        </form>
        <p className="text-xs text-muted-foreground">
          {TRACE_TRANSPARENCY_NOTE}. Keep secrets out of chat. {cost && 'Last turn · ' + cost}
        </p>
      </div>
    </section>
  );
}
