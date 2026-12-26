import {
  memo,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Button } from '@databricks/appkit-ui/react';
import { ArrowRight, ArrowUp, Paperclip, Square } from 'lucide-react';
import {
  AssistantApiError,
  MAX_CHAT_MESSAGE_BYTES,
  TRACE_TRANSPARENCY_NOTE,
  escapeInvisibleChars,
  formatUsageFooter,
  getAssistantSession,
  streamAssistantChat,
} from '@/lib/assistant';
import { useAssistantAvailability } from '@/lib/assistant-availability';
import { AUTH_FAILURE_EVENT } from '@/lib/kit';
import { ChatSetup } from '@/lib/studio-setup';
import { AssistantMarkdown } from '@/components/AssistantMarkdown';
import { HarborExamples } from '@/components/HarborExamples';
import { getNextUnansweredInterviewQuestion, type StudyInterviewQuestion } from '@/lib/study-step-proposal';
import { interviewQuestion } from '@/lib/interview-question';
import { canonicalJsonStringify, studyAttemptTextError } from '../../../../shared/study-types';
import { criteriaRevision } from '@/lib/studio-criteria';
import { assessStudioReadiness, unavailableStudioInventory } from '../../../../shared/studio-readiness';
import { studioExampleIds } from '../../../../shared/benchmark-types';
import { StudyDesignPreview } from './StudyDesignPreview';
import { ProposalEditor, StudioProposalSummary } from './StudioProposalSummary';
import { studioText } from '@/lib/studio-language';
import { StudyDocumentPicker } from './StudyDocumentPicker';
import { BenchmarksPage } from '@/pages/Benchmarks';
import { StudyStepProposalCard } from '@/components/StudyStepProposalCard';
import type { AssistantMessage } from '../../../../shared/assistant-types';
import type { StudioSuiteReference } from '../../../../shared/studio-suites';
import type {
  StudyArmsPlan,
  StudyIntakeProposal,
  StudySpecRevision,
  StudyStepProposal,
} from '../../../../shared/study-types';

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
  activity?: ReactNode;
  measuring?: boolean;
  initialMessage?: string;
  savedSuiteRequest?: boolean;
  savedSuite?: StudioSuiteReference;
  firstPlan?: StudyArmsPlan;
  onDirtyChange?: (dirty: boolean) => void;
  onReview?: (proposal: StudyStepProposal) => void;
  onOpenEditor?: () => void;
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
  6: 'Save environment',
  7: 'Save setup',
};

const suggestions = [
  {
    label: 'Measure current performance',
    message:
      'How well does my coding agent do my work today? Help me define a repeatable benchmark based on the work I care about.',
  },
  {
    label: 'Use my own metrics',
    message:
      'I have a business outcome I want to measure. Help me turn my criteria into cases with independent checks and metrics.',
  },
  {
    label: 'Compare two setups',
    message:
      'I want to compare two setups on the same work. Show me the quality, cost and time trade-offs so I can decide.',
  },
];

type Turn = Pick<AssistantMessage, 'id' | 'role' | 'text'> & { scope?: string; proposed?: boolean };
type Proposal = StudyIntakeProposal | StudyStepProposal;
// Only handle a standalone confirmation locally. Questions and requests to
// change the wording still go to the agent, even if they start with "I accept".
const CONFIRMATION =
  /^(?:i )?(?:accept(?:ed)?|approve(?:d)?|save)(?: (?:it|this|the (?:design|changes|proposal|criteria)))?[.!]?$/i;

// Older assistant turns can refer to controls that don't exist in chat.
// Apply this only to agent prose, never to user input or proposal data.
function agentText(text: string) {
  const guidance = text.replace(/\b(?:open|go to|return to|switch to)\s+(?=step\s*#?\d)/gi, 'Review ');
  return studioText(guidance)
    .replace(
      /\b(?:open|switch to|go to|return to|use) (?:the )?(?:manual setup|job picker|assistant drawer|(?:study )?studio)\b/gi,
      'Continue here'
    )
    .replace(/\b(?:review|save|edit) in (?:study )?studio\b/gi, (action) => action.split(' ')[0] + ' here')
    .replace(/\b(?:manual setup|job picker|assistant drawer)\b/gi, 'this conversation');
}

function chatError(error: unknown) {
  if (error instanceof AssistantApiError) {
    if (error.status === 401) return 'Sign in again to continue this conversation.';
    if (/verify this saved benchmark/i.test(error.message))
      return 'I couldn’t verify this saved benchmark. Reopen the library to check the current version and proof, or remove it from chat. Your message is still here.';
    if (/could not check the draft/i.test(error.message))
      return 'I couldn’t check this proposal. Review it for sensitive text or shorten it before trying again.';
    if (/verify every selected example|valid session examples/i.test(error.message))
      return 'Check that each example is active and readable and that its labels are safe to share. Remove any unavailable examples before retrying.';
    if (/attach evidence|workspace restrictions/i.test(error.message))
      return 'I couldn’t check the sharing rules. Remove the attachments or ask your administrator to check access to the study configuration.';
    if (error.status === 403) {
      return /document/i.test(error.message)
        ? 'I can’t check this document. Remove it to continue or ask your administrator for access.'
        : 'I couldn’t access the study agent. Ask your administrator to check your access.';
    }
    if (error.status === 429) {
      return error.retryAfterSec
        ? 'The agent is busy. Try again in ' + error.retryAfterSec + ' seconds.'
        : 'The agent is busy. Wait a moment and try again.';
    }
    if (error.status === 409) return 'The saved study changed. Check the latest version before trying again.';
    if (error.status === 413) return 'Shorten your message or attach a smaller document and try again.';
    if (/sensitive information/i.test(error.message))
      return 'Remove sensitive information from the filename and document before sending.';
    if (/document|filename/i.test(error.message))
      return 'I couldn’t use this document. Review the file or remove it to continue.';
  }
  return 'I couldn’t finish the reply. Check your connection and send your message again.';
}

const Message = memo(function Message({ turn }: { turn: Turn }) {
  if (turn.role === 'user')
    return (
      <p className="ml-auto w-fit max-w-[90%] whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl bg-muted px-4 py-3">
        {turn.text}
      </p>
    );
  return <AssistantMarkdown text={agentText(turn.text)} />;
});

// Keep earlier turns available for question matching without parsing and laying
// out every previous Markdown response while the conversation is collapsed.
function EarlierMessages({ history }: { history: Turn[] }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <details data-testid="studio-history" onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary className="cursor-pointer text-sm text-link">Earlier messages ({history.length})</summary>
      {expanded && (
        <div className="mt-3 space-y-4">
          {history.map((turn) => (
            <Message key={turn.id} turn={turn} />
          ))}
        </div>
      )}
    </details>
  );
}

export function StudioInterview({
  study,
  step,
  busy,
  savedQuestion,
  onCreate,
  canAccept,
  onAccept,
  activity,
  measuring = false,
  initialMessage,
  savedSuiteRequest,
  savedSuite,
  firstPlan,
  onDirtyChange,
}: Props) {
  const availability = useAssistantAvailability();
  const [input, setInput] = useState(initialMessage ?? '');
  const [suitePrefill, setSuitePrefill] = useState(savedSuiteRequest ? initialMessage : undefined);
  const [documentKey, setDocumentKey] = useState(0);
  const [attachment, setAttachment] = useState<{ name: string; text: string } | null>(null);
  const [documentSent, setDocumentSent] = useState(false);
  const [selectedExamples, setSelectedExamples] = useState<string[]>([]);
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
  const [pickingSessions, setPickingSessions] = useState(false);
  const [browsing, setBrowsing] = useState(false);
  const [insertedExample, setInsertedExample] = useState('');
  const browseButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<HTMLButtonElement | HTMLTextAreaElement | null>(null);
  const scope = study ? `${study.study_id}@${study.revision_num}` : 'new';
  const nextId = useRef(0);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [session, setSession] = useState<string | null>(null);
  const [resumeFailed, setResumeFailed] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const [partial, setPartial] = useState('');
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');
  const [saveHint, setSaveHint] = useState('');
  const [cost, setCost] = useState('');
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [setupScope, registerSetup] = useState<string | null>(null);
  const discussingSetup = Boolean(study && activity && study.status === 'card_locked' && setupScope === scope);
  const [editing, setEditing] = useState<Proposal | null>(null);
  const [previousDraft, setPreviousDraft] = useState<Proposal | null>(null);
  const [checked, setChecked] = useState(false);
  const saving = useRef(false);
  const [continuation, setContinuation] = useState<{ scope: string; step: number } | null>(null);
  const request = useRef<AbortController | null>(null);
  const transcript = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);

  // On removal, keep edits, attachments and history. Wait for a failed send to restore its draft first.
  if (suitePrefill && !savedSuiteRequest && !working) {
    setSuitePrefill(undefined);
    if (!turns.length) {
      const text = input.replace(suitePrefill, '');
      setInput(input.startsWith(suitePrefill + '\n') ? text.slice(1) : text);
    }
  }

  useLayoutEffect(() => {
    if (!browsing && returnFocus.current) {
      returnFocus.current.focus();
      if (returnFocus.current === composer.current) {
        composer.current.setSelectionRange?.(0, 0);
        composer.current.scrollTop = 0;
      }
      returnFocus.current = null;
    }
  }, [browsing]);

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
  }, [input, browsing]);

  useEffect(() => () => request.current?.abort(), [scope]);

  useEffect(() => {
    const reset = () => {
      request.current?.abort();
      request.current = null;
      setWorking(false);
      setSignedOut(true);
      setResumeFailed(false);
      setTurns([]);
      setSelectedExamples([]);
      setContinuation(null);
      setPickingSessions(false);
      setBrowsing(false);
      setInsertedExample('');
      setDocumentKey((k) => k + 1);
      setAttachment(null);
      setDocumentPending(false);
      setSession(null);
      setInput('');
      setPartial('');
      setProposal(null);
      setEditing(null);
      setPreviousDraft(null);
      setChecked(false);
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
    if (list) list.scrollTop = turns.length || partial || proposal ? list.scrollHeight : 0;
  }, [turns, partial, proposal]);

  // Load messages only. A stored proposal must never become an actionable decision.
  const linkedSession = study?.assistant_session_id;
  const resuming = Boolean(linkedSession && !session && !signedOut && availability.available && !resumeFailed);
  useEffect(() => {
    if (!resuming || !linkedSession) return;
    const controller = new AbortController();
    void getAssistantSession(linkedSession, controller.signal)
      .then((detail) => {
        if (controller.signal.aborted) return;
        if (
          detail.sessionId !== linkedSession ||
          !detail.messages.every(
            ({ role, text }) => (role === 'user' || role === 'assistant') && typeof text === 'string'
          )
        )
          throw new Error('Conversation changed.');
        setTurns(detail.messages.map(({ id, role, text }) => ({ id, role, text })));
        setSession(linkedSession);
      })
      .catch(() => {
        if (!controller.signal.aborted) setResumeFailed(true);
      });
    return () => controller.abort();
  }, [linkedSession, resuming]);

  function attachExamples(ids: string[]) {
    if (!pickingSessions || signedOut || request.current) return;
    setInput((prev) => {
      const seen = new Set(studioExampleIds(prev));
      const added = [...new Set(ids)].filter((id) => !seen.has(id)).map((id) => 'Example ID: ' + id);
      if (!added.length) return prev;
      return prev + (prev && !prev.endsWith('\n') ? '\n' : '') + added.join('\n');
    });
    setPickingSessions(false);
    composer.current?.focus();
  }

  async function send(raw: string, source: 'message' | 'automatic' | 'offline' = 'message') {
    if (pendingReview || pickingSessions || resuming || signedOut) return;
    const message = raw.trim() || (canDraft ? 'Draft a benchmark from this document.' : '');
    if (!message || request.current || saving.current || busy || !availability.available) return;
    // A confirmation in conversation must not regenerate or overwrite a pending
    // review. Leave saves and approvals on their revision-bound controls.
    if (
      source === 'message' &&
      !canDraft &&
      study?.status === 'draft' &&
      study.value_card &&
      (edit?.step === 3 || (!edit && study.purpose_brief?.execution?.kind === 'data')) &&
      CONFIRMATION.test(message)
    ) {
      setInput('');
      setSaveHint(scope);
      return;
    }
    setSaveHint('');
    // Match the server's limit across the visible summaries and the editable draft.
    if (design && new Set([...selectedExamples, ...studioExampleIds(message)]).size > 100) {
      setError('Choose up to 100 session examples. Remove example IDs from this draft or the attached summaries.');
      return;
    }
    if (new TextEncoder().encode(message).byteLength > MAX_CHAT_MESSAGE_BYTES) {
      setError('Please shorten your message and send it in parts.');
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setWorking(true);
    setError('');
    setInput('');
    const id = ++nextId.current;
    setTurns((prev) => [...prev, { id: 'question-' + id, role: 'user', text: message, scope }]);
    let pending: Proposal | null = null;
    let done = false;
    let response = '';
    try {
      await streamAssistantChat({
        sessionId: session,
        message,
        visibleDesign: newProposal?.design,
        ...(!study && savedSuite ? { studySuite: savedSuite } : {}),
        ...(design && selectedExamples.length ? { studyExampleIds: selectedExamples } : {}),
        requestOffline: source === 'offline',
        ...(reviewed ? { studyDocument: reviewed } : {}),
        pageContext: {
          pathname: '/evals',
          studio: study
            ? { studyId: study.study_id, revision: study.revision_num, step: discussingSetup ? 7 : step }
            : 'new',
        },
        signal: controller.signal,
        onEvent(event) {
          if (controller.signal.aborted || done) return;
          if (event.type === 'error') throw new AssistantApiError(event.error, event.status ?? 502);
          if (event.type === 'delta') {
            response += event.text;
            setPartial(response);
          } else if (event.type === 'study_intake_proposal' && !study && !savedSuite) {
            pending = event.proposal;
          } else if (
            event.type === 'study_step_proposal' &&
            study &&
            event.proposal.persisted === false &&
            event.proposal.step === (discussingSetup ? 7 : step) &&
            event.proposal.studyId === study.study_id &&
            event.proposal.expectedRevision === study.revision_num
          ) {
            pending = event.proposal;
            // A wording-only reply can omit the optional outcome. Keep it visible
            // for review and preserve the original revision and before-state checks.
            if (
              pending.step === 3 &&
              study.value_card?.business_outcome &&
              pending.payload.business_outcome === undefined
            ) {
              pending = {
                ...pending,
                payload: { ...pending.payload, business_outcome: study.value_card.business_outcome },
              };
            }
          } else if (event.type === 'done') {
            done = true;
            setSession(event.sessionId);
            if (design) setSelectedExamples((ids) => [...new Set([...ids, ...studioExampleIds(message)])]);
            if (reviewed) setDocumentSent(true);
            const proposed = Boolean(pending);
            setTurns((prev) => [
              ...prev,
              { id: 'response-' + id, role: 'assistant', text: event.message.text || response, scope, proposed },
            ]);
            setCost(formatUsageFooter(event.usage).costLabel);
            // A follow-up question must not throw away a proposal under review.
            if (pending) {
              setPreviousDraft(edit ?? newProposal);
              setProposal(pending);
              setEditing(null);
              setChecked(false);
            }
          }
        },
      });
      if (!done && !controller.signal.aborted) setError('The response ended early. Send your message again.');
    } catch (e) {
      if (!controller.signal.aborted && !done) setError(chatError(e));
    } finally {
      if (request.current === controller) {
        if (!done) {
          setTurns((prev) => prev.filter((turn) => turn.id !== 'question-' + id));
          if (source !== 'automatic') setInput(raw);
        }
        request.current = null;
        setWorking(false);
        setPartial('');
      }
    }
  }

  // Queue one draft only after the user explicitly chose to save and continue.
  // A mount, a resumed chat or an unrelated revision must never trigger a request.
  async function saveAndContinue(save: () => Promise<StudySpecRevision | undefined>, next: number) {
    if (saving.current || request.current || busy || input.trim() || pendingReview) return;
    saving.current = true;
    setError('');
    try {
      const saved = await save();
      if (saved) discardProposal();
      if (saved && draftNext.has(next))
        setContinuation({ scope: `${saved.study_id}@${saved.revision_num}`, step: next });
    } catch {
      setError('I couldn’t confirm the save. Check your saved study before trying again.');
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
      !activity &&
      !input.trim() &&
      !pendingReview &&
      !composer.current?.closest?.('[hidden]')
    )
      void send(message, 'automatic');
  });
  useEffect(() => {
    if (!continuation || busy) return;
    setContinuation(null);
    continueOnce(continuation);
  }, [continuation, busy]);

  const newProposal = proposal && !('step' in proposal) && !study ? proposal : null;
  const readiness = newProposal?.design
    ? (newProposal.readiness ?? assessStudioReadiness(newProposal.design))
    : undefined;
  const blocked = readiness?.canPrepare === false;
  const edit =
    proposal &&
    'step' in proposal &&
    study?.study_id === proposal.studyId &&
    study.revision_num === proposal.expectedRevision
      ? proposal
      : null;
  const unsaved = Boolean(
    canDraft ||
      pendingReview ||
      pickingSessions ||
      input.trim() ||
      newProposal ||
      edit ||
      working ||
      (!study && turns.length)
  );
  useLayoutEffect(() => {
    onDirtyChange?.(unsaved);
  }, [onDirtyChange, unsaved]);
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
  const clarification = useMemo(() => {
    if (!currentTurn || last?.role !== 'assistant' || working) return null;
    return interviewQuestion(agentText(last.text), !study);
  }, [currentTurn, last, working, study]);
  // A pending change to an unlocked draft replaces the saved approval, even
  // when the change needs manual review. Locked operations keep priority.
  const choosingAttachment = pendingReview || pickingSessions;
  const discussing = Boolean(step === 10 && activity);
  const correctingCriteria = Boolean(
    edit?.step === 3 && study?.status === 'draft' && study.value_card && !study.value_card_digest
  );
  const showInterview =
    (!activity || correctingCriteria || (!study && savedSuite)) && !signedOut && !choosingAttachment;
  const reviewing = showInterview && Boolean(newProposal || edit);
  // Reader review replaces the proposal editor. Keep the decision local to
  // the current revision, independent of unsent text and manual edits.
  const hiddenDataEdit = Boolean(
    edit &&
      activity &&
      !showInterview &&
      !signedOut &&
      !choosingAttachment &&
      study?.purpose_brief?.execution?.kind === 'data'
  );
  const showDraftChoices = newProposal?.design && clarification?.choices?.length && !edit;
  const deferQuestion = !showInterview || (reviewing && !showDraftChoices) || last?.proposed;
  const question = deferQuestion || step >= 8 ? null : clarification;
  const latestUserIndex = turns.map((turn) => turn.role).lastIndexOf('user');
  const split = currentTurn ? Math.max(0, latestUserIndex) : turns.length;
  const history = turns.slice(0, split);
  const visible = turns.slice(split, question ? -1 : undefined);
  const start = showInterview && !currentTurn && !working && !resuming && !reviewing;
  const showBrowser = browsing && start && !study && !initialMessage;
  // A new selection can replace the exact text we just inserted. Once a
  // customer edits it, the entire message is theirs and must be preserved.
  const ownDraft = insertedExample && input.endsWith(insertedExample) ? input.slice(0, -insertedExample.length) : input;
  const guidance = savedQuestion ?? getNextUnansweredInterviewQuestion(study);
  // The saved revision knows which fields are missing, but an earlier reply
  // may already contain the answer. Do not ask for that answer again.
  const nextQuestion = start && study && guidance.step === step ? agentText(guidance.question) : null;
  const answered = useMemo(
    () =>
      nextQuestion &&
      turns.some(
        (turn, i) =>
          turn.role === 'assistant' && turns[i + 1]?.role === 'user' && studioText(turn.text).includes(nextQuestion)
      ),
    [turns, nextQuestion]
  );
  const prompt = question?.question ?? (answered ? null : nextQuestion);
  const foldDetails =
    question && (question.details.length > 200 || question.details === last?.text || question.details.includes('?'));
  const disabled = working || resuming || signedOut || busy || !availability.available;
  const readyToSave = !working && !resuming && !signedOut && !busy && !choosingAttachment && !canDraft && !input.trim();
  const readyToContinue = readyToSave && availability.available;
  const suggestChecks = Boolean(
    prompt && !question && study && step === 4 && study.value_card_digest && !study.metrics?.length
  );
  const choices =
    question?.choices ?? (suggestChecks ? ['Draft checks for me', 'Show an example first', 'I don’t know'] : undefined);
  function placeholder() {
    if (signedOut) return 'Sign in to continue…';
    if (pickingSessions) return 'Add a goal here. Use the session picker for exports…';
    if (pendingReview) return 'Review or remove the document before sending…';
    if (canDraft) return 'What should the benchmark focus on? (optional)';
    if (choices) return 'Or write your own answer…';
    if (reviewing) return 'Ask about this proposal or suggest changes…';
    if (measuring) return 'Ask about this measurement…';
    if (activity || step >= 8) return step === 10 ? 'Ask about your results…' : 'Ask about your study…';
    if (prompt) return question?.placeholder ?? interviewQuestion(prompt)?.placeholder ?? 'Write your reply…';
    return start && !study ? 'Describe a goal or a task…' : 'Write your reply…';
  }
  const direct = reviewing && !editing && edit && canAccept(edit);
  const linkedCriteria = Boolean(correctingCriteria && study?.claims_matrix?.rows.length);
  const canEditSaved = useMemo(
    () =>
      Boolean(
        step === 3 &&
          study?.value_card &&
          study.claims_matrix?.rows.length &&
          criteriaRevision(study, study.value_card).patch
      ),
    [step, study]
  );
  const { issue, unchanged } = useMemo(() => {
    if (!correctingCriteria || !study || edit?.step !== 3 || direct) return {};
    if (canonicalJsonStringify(edit.before) !== canonicalJsonStringify(study.value_card))
      return {
        issue:
          'This proposal was based on different saved criteria. Keep the saved design and request an updated proposal.',
      };
    const { patch, problem } = criteriaRevision(study, edit.payload);
    if (patch && canonicalJsonStringify(patch.value_card) === canonicalJsonStringify(study.value_card))
      return { unchanged: true, issue: 'No changes to save yet. Edit the wording or return to the saved design.' };
    return { issue: problem };
  }, [correctingCriteria, study, edit, direct]);
  function editSavedCriteria() {
    if (!canEditSaved || !study?.value_card || busy || working || edit) return;
    const local: StudyStepProposal = {
      proposalKind: 'study_step_proposal',
      step: 3,
      field: 'value_card',
      studyId: study.study_id,
      expectedRevision: study.revision_num,
      persisted: false,
      guardrailsChecked: [],
      before: study.value_card,
      payload: study.value_card,
    };
    setSaveHint('');
    setError('');
    setProposal(local);
    setEditing(local);
    setPreviousDraft(null);
  }
  const proposedTasks = edit?.step === 5 ? edit.payload : edit?.proposedTasks;
  const taskPlan = study?.arms_plan ?? firstPlan;
  function discardProposal() {
    setSaveHint('');
    setProposal(null);
    setEditing(null);
    setPreviousDraft(null);
    setChecked(false);
  }

  function editControls(current: Proposal) {
    const design = 'step' in current ? undefined : current.design;
    const count = design?.value_card.planned_attempts;
    const note = design?.purpose_brief;
    const inconsistent =
      note &&
      count &&
      [note.summary, ...note.citations.filter((c) => c.source === 'Study intake').map((c) => c.ref)].some((text) =>
        studyAttemptTextError(count, text)
      );
    return (
      <fieldset disabled={working || busy} className="space-y-3" data-testid="studio-inline-editor">
        {linkedCriteria && (
          <p>
            Edit the wording below, then review your changes before saving a new revision. The cases and setup stay the
            same.
          </p>
        )}
        <ProposalEditor
          proposal={current}
          linkedCriteria={linkedCriteria}
          onChange={(next) => {
            if (!('step' in next) && next.design) {
              // Search results depend on the draft. Published agent settings do not.
              const inventory = next.readiness?.inventory;
              const sameScope =
                newProposal?.design?.purpose_brief.summary === next.design.purpose_brief.summary &&
                newProposal.design.purpose_brief.citations === next.design.purpose_brief.citations &&
                newProposal.design.claims_matrix === next.design.claims_matrix &&
                newProposal.design.value_card.claims === next.design.value_card.claims;
              setProposal({
                ...next,
                readiness: assessStudioReadiness(
                  next.design,
                  sameScope || !inventory
                    ? inventory
                    : { ...unavailableStudioInventory(), published: inventory.published }
                ),
              });
            } else setProposal(next);
            setChecked(false);
          }}
        />
        {issue && (
          <p role="status" className={unchanged ? 'text-sm text-muted-foreground' : 'text-sm text-destructive'}>
            {escapeInvisibleChars(issue)}
          </p>
        )}
        {inconsistent && (
          <p role="alert">
            The goal or assumptions mention a different attempt count. Update the text or choose the same number of
            attempts.
          </p>
        )}
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={Boolean(inconsistent || unchanged)}
          data-testid="studio-review-edits"
          onClick={() => setEditing(null)}
        >
          Review edits
        </Button>{' '}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => {
            if (editing && 'step' in editing && editing.step === 3 && editing.payload === editing.before) {
              discardProposal();
              return;
            }
            setProposal(editing);
            setEditing(null);
            setChecked(false);
          }}
        >
          Undo edits
        </Button>
      </fieldset>
    );
  }

  const conversation = (
    <div
      hidden={showBrowser}
      className={
        showBrowser
          ? 'hidden'
          : discussing
            ? 'min-w-0 overflow-hidden rounded-xl border bg-card shadow-sm xl:sticky xl:top-20'
            : 'contents'
      }
    >
      {discussing && (
        <h2 className="px-5 pt-4 font-semibold">{measuring ? 'Ask about this measurement' : 'Discuss your results'}</h2>
      )}
      <div
        ref={transcript}
        className="space-y-4 overflow-y-auto max-h-[55vh] px-4 sm:px-6 text-sm empty:hidden py-4"
        role="log"
        aria-label="Conversation"
      >
        {start && !study && initialMessage && (
          <p className="font-medium">
            {savedSuiteRequest
              ? 'Review your saved suite request before sending.'
              : 'Review this example and adapt it to your work before sending.'}
          </p>
        )}
        {start && !study && !initialMessage && (
          <div className="space-y-2 sm:space-y-3 sm:py-3">
            {!insertedExample && (
              <>
                <p className="text-xs font-medium text-link">New study</p>
                <h2 className="text-xl font-semibold tracking-tight sm:text-2xl">{guidance.question}</h2>
                <p className="max-w-2xl text-muted-foreground">
                  Describe a goal, attach a document or share a coding session. I’ll draft a reusable benchmark and
                  metrics for your review, prepare the tests and explain the results.
                </p>
                <div className="flex flex-wrap gap-1 sm:gap-2 sm:pt-1" role="group" aria-label="Start with an example">
                  {suggestions.map(({ label, message }) => (
                    <button
                      key={label}
                      type="button"
                      className="rounded-full border border-border px-2 py-1.5 text-left text-xs hover:bg-muted sm:px-3"
                      onClick={() => {
                        setInput((prev) => (prev.trim() ? prev + '\n' + message : message));
                        composer.current?.focus();
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </>
            )}
            <div className="flex flex-wrap items-center gap-x-2 pt-1 text-sm">
              <span className="text-muted-foreground">
                {insertedExample ? 'Review this example before sending.' : 'Not sure where to start?'}
              </span>
              <button
                type="button"
                ref={browseButton}
                className="inline-flex items-center gap-1 py-1 font-medium text-link hover:underline"
                data-testid="studio-browse-public"
                disabled={busy}
                onClick={() => setBrowsing(true)}
              >
                {insertedExample ? 'Choose another example' : 'Browse public benchmarks'}{' '}
                <ArrowRight aria-hidden="true" className="size-4" />
              </button>
            </div>
          </div>
        )}
        {resuming && <p role="status">Loading your conversation…</p>}
        {resumeFailed && !session && (
          <div role="status" className="flex flex-wrap items-center gap-2">
            <p>I couldn’t load earlier messages. You can still ask about the saved study.</p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled}
              data-testid="studio-resume-chat"
              onClick={() => setResumeFailed(false)}
            >
              Retry history
            </Button>
          </div>
        )}
        {history.length > 0 && <EarlierMessages history={history} />}
        {!currentTurn && !working && !resuming && study && session && (
          <p role="status" className="text-xs text-muted-foreground" data-testid="studio-revision-status">
            {savedQuestion ? `Saved revision ${study.revision_num}.` : `Using saved revision ${study.revision_num}.`}
            {session && turns.length > 0 && !last?.scope && ' Conversation resumed. Earlier drafts are in the history.'}
          </p>
        )}
        {visible.map((turn) =>
          turn.role === 'assistant' && ((clarification && deferQuestion) || (turn.text.length > 320 && reviewing)) ? (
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
                <AssistantMarkdown text={agentText(partial)} />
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
      </div>
      {hiddenDataEdit && (
        <div className="space-y-2 px-4 py-3 text-sm sm:px-6">
          <p role="status">
            This proposal is unsaved. Dismiss it to continue reviewing reader access with the saved study.
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="studio-dismiss-data-proposal"
            disabled={working || busy}
            onClick={() => {
              if (!working && !busy && !request.current && !saving.current) discardProposal();
            }}
          >
            Dismiss proposal
          </Button>
        </div>
      )}
      {!signedOut && activity && !discussing && !correctingCriteria && (
        <div data-testid="studio-activity" hidden={choosingAttachment} className="min-w-0 p-4 sm:px-6 text-sm">
          <ChatSetup.Provider
            value={{
              scope,
              register: registerSetup,
              working,
              editCriteria: canEditSaved ? editSavedCriteria : undefined,
              plan:
                edit?.step === 7 && edit.field === 'arms_plan' && edit.persisted === false ? edit.payload : undefined,
              otherEdit: Boolean(edit && (edit.step !== 7 || edit.field !== 'arms_plan' || edit.persisted !== false)),
              dismiss: discardProposal,
            }}
          >
            {activity}
          </ChatSetup.Provider>
        </div>
      )}
      {reviewing && (
        <div className="space-y-4 text-sm p-4 sm:px-6">
          {previousDraft && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={working || busy}
              onClick={() => {
                setProposal(previousDraft);
                setPreviousDraft(null);
                setEditing(null);
                setChecked(false);
              }}
            >
              Restore previous proposal
            </Button>
          )}
          {newProposal && session && (
            <div
              className="space-y-3 rounded-lg border border-border bg-muted/20 p-4"
              data-testid="studio-intake-proposal"
            >
              {editing ? (
                editControls(newProposal)
              ) : newProposal.design ? (
                <StudyDesignPreview design={newProposal.design} readiness={readiness} />
              ) : (
                <>
                  <h3 className="font-semibold break-all">
                    Proposed draft · {escapeInvisibleChars(newProposal.studyId)}
                  </h3>
                  <p className="break-words whitespace-pre-wrap">
                    {escapeInvisibleChars(newProposal.subject.subject_ref ?? '')}
                  </p>
                  <p>
                    Study type ·{' '}
                    {newProposal.subject.byo_runtime
                      ? 'Custom agent'
                      : newProposal.subject.subject_kind?.replaceAll('_', ' ') || 'Workflow'}
                  </p>
                </>
              )}
              {!!newProposal.subject.example_ids.length && (
                <p className="break-all">
                  Examples · {newProposal.subject.example_ids.map(escapeInvisibleChars).join(', ')}
                  {newProposal.design?.claims_matrix.rows.every((r) => r.origin === 'uploaded') &&
                    ' · The proposed tests use the reviewed briefs. They won’t replay the conversations.'}
                </p>
              )}
              {newProposal.subject.byo_runtime && (
                <details>
                  <summary className="cursor-pointer text-link">Inspect custom agent settings</summary>
                  <pre className="whitespace-pre-wrap break-all text-xs">
                    {JSON.stringify(newProposal.subject.byo_runtime, null, 2)}
                  </pre>
                </details>
              )}
              {!editing && (
                <>
                  {blocked && readiness.execution.verification !== 'offline' && readiness.execution.kind !== 'data' && (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={!readyToContinue}
                        data-testid="studio-narrow-proposal"
                        onClick={() =>
                          void send(
                            'Please draft an offline pilot using only synthetic files. Keep the same projects, inputs, outputs, ' +
                              (newProposal.design?.arms_plan?.baseline_only ? 'agent' : 'comparison') +
                              (readiness.attempts ? ' and ' + readiness.attempts + ' attempts per case' : '') +
                              '. Check the results, and leave installation and live deployment untested.',
                            'offline'
                          )
                        }
                      >
                        Draft an offline pilot
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={!readyToContinue}
                        onClick={() =>
                          void send(
                            'Keep my original goal. What is the one thing I should ask my team for before we can test it? Do not change the draft.'
                          )
                        }
                      >
                        Keep the full test
                      </Button>
                    </div>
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
                  {newProposal.design && !blocked && (
                    <p className="text-sm">
                      Approval locks the success criteria and lets the agent prepare eligible tests. Model calls may
                      cost money. Keep this tab open to continue between cases. You’ll review the tests before
                      verification or evaluation.
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    {!blocked && (
                      <Button
                        type="button"
                        disabled={!checked || !readyToContinue}
                        data-testid="studio-create-proposal"
                        className="h-auto min-h-9 max-w-full whitespace-normal py-2"
                        onClick={() =>
                          void saveAndContinue(
                            () => onCreate(newProposal, session, Boolean(newProposal.design)),
                            newProposal.design ? 0 : 2
                          )
                        }
                      >
                        {newProposal.design ? 'Approve design and prepare tests' : 'Create study and draft goals'}
                      </Button>
                    )}
                    {newProposal.design && (
                      <Button
                        type="button"
                        variant={blocked ? 'default' : 'ghost'}
                        disabled={!checked || !readyToContinue}
                        data-testid="studio-save-only"
                        onClick={() => void saveAndContinue(() => onCreate(newProposal, session), 0)}
                      >
                        Save as editable draft
                      </Button>
                    )}
                    {(newProposal.design || newProposal.subject.subject_kind === 'workflow') && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        disabled={busy || working}
                        onClick={() => setEditing(newProposal)}
                        data-testid="studio-edit-design"
                      >
                        Edit proposal
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={busy || working}
                      onClick={discardProposal}
                    >
                      Dismiss
                    </Button>
                  </div>
                </>
              )}
            </div>
          )}
          {edit && editing && editControls(edit)}
          {edit && !editing && (
            <StudyStepProposalCard
              proposal={edit}
              status="pending"
              busy={busy || working}
              summary={
                <>
                  <StudioProposalSummary proposal={edit} />
                  {proposedTasks && (
                    <details className="text-sm">
                      <summary className="cursor-pointer text-link">Review tasks and coverage</summary>
                      <ul className="list-disc pl-5">
                        {proposedTasks.rows.map((row) => (
                          <li key={row.task_slug}>
                            {escapeInvisibleChars(row.prompt_goal)} ·{' '}
                            {row.claims_covered.map(escapeInvisibleChars).join(', ')}
                            <p>Pass rule · {escapeInvisibleChars(row.gating_reward_rule)}</p>
                          </li>
                        ))}
                      </ul>
                      <p>These tasks still need verification before evaluation.</p>
                    </details>
                  )}
                  {direct && (edit.step === 5 || edit.proposedTasks) && !study?.subject.byo_runtime && (
                    <p className="text-sm text-muted-foreground">
                      {!study?.environment && 'This saves the default Ubuntu environment. '}
                      {taskPlan?.baseline_only && (
                        <>
                          Current setup only · {taskPlan.job_key === 'cap_harbor_codex' ? 'Codex' : 'Claude Code'}
                          {taskPlan.current_model && ' · ' + escapeInvisibleChars(taskPlan.current_model)}
                          {taskPlan.reasoning_effort === 'high' && ' · High reasoning'} · {taskPlan.attempts}{' '}
                          {taskPlan.attempts === 1 ? 'attempt' : 'attempts'} per task.{' '}
                        </>
                      )}
                      Saving won’t start an evaluation.
                    </p>
                  )}
                  {direct && edit.step === 3 && !correctingCriteria && (
                    <p className="text-sm">
                      Locking fixes these criteria for this study. You can still edit them before locking.
                    </p>
                  )}
                  {linkedCriteria && direct && (
                    <p className="text-sm">
                      Saving updates the matching checks and focus areas (
                      {study?.metrics?.map((metric) => escapeInvisibleChars(metric.name)).join(', ')}). The tasks and
                      setup stay the same. This saves a draft without locking it or starting a run.
                    </p>
                  )}
                  {!direct && !busy && (
                    <p role="status" className="text-sm">
                      {linkedCriteria
                        ? 'Your saved design is unchanged. ' +
                          (issue
                            ? escapeInvisibleChars(issue)
                            : 'Check for unsaved edits in Manual setup or return to the saved criteria.')
                        : 'I can’t apply this proposal to the current study. Ask for a revision or dismiss it to return to your saved work.'}
                    </p>
                  )}
                  {linkedCriteria && !direct && edit.step === 3 && study?.value_card && (
                    <div className="flex flex-wrap gap-2">
                      {edit.payload.planned_attempts !== study.value_card.planned_attempts && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy || working}
                          onClick={() =>
                            setProposal({
                              ...edit,
                              payload: { ...edit.payload, planned_attempts: study.value_card?.planned_attempts },
                            })
                          }
                        >
                          Keep saved attempt count
                        </Button>
                      )}
                      {study.value_card.non_productivity_caveat && !edit.payload.non_productivity_caveat?.trim() && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy || working}
                          onClick={() =>
                            setProposal({
                              ...edit,
                              payload: {
                                ...edit.payload,
                                non_productivity_caveat: study.value_card?.non_productivity_caveat,
                              },
                            })
                          }
                        >
                          Restore saved limits
                        </Button>
                      )}
                    </div>
                  )}
                  {direct && !readyToSave && !busy && !working && input.trim() && (
                    <p role="status">Send or clear the message below to enable saving.</p>
                  )}
                  {direct && canDraft && (
                    <p role="status">Send or remove the newly attached document before saving these changes.</p>
                  )}
                </>
              }
              primaryAction={
                direct ? (
                  <>
                    {(edit.step === 2 || (edit.step === 4 && !edit.proposedTasks)) && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        data-testid="studio-save-proposal"
                        disabled={!readyToContinue}
                        onClick={() => void saveAndContinue(() => onAccept(edit), 0)}
                      >
                        Save only
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      data-testid="studio-accept-proposal"
                      disabled={correctingCriteria ? !readyToSave : !readyToContinue}
                      onClick={() =>
                        void saveAndContinue(
                          () => onAccept(edit),
                          correctingCriteria || edit.proposedTasks ? 0 : edit.step + 1
                        )
                      }
                    >
                      {correctingCriteria
                        ? 'Save revised criteria'
                        : edit.proposedTasks
                          ? 'Save checks and tasks'
                          : actionLabel[edit.step]}
                    </Button>
                  </>
                ) : undefined
              }
              onReject={discardProposal}
              onReviewInStudio={(p) => setEditing(p)}
            />
          )}
        </div>
      )}
      <div className="border-t border-border space-y-3 px-5 py-4">
        {saveHint === scope && !signedOut && (
          <p role="status" className="text-sm" data-testid="studio-save-guidance">
            Chat does not save or approve changes.{' '}
            {edit
              ? editing
                ? 'Choose Review edits, then save the revised criteria.'
                : direct
                  ? 'Choose Save revised criteria to update this draft.'
                  : 'Resolve the issue in the proposal before saving.'
              : `This page shows saved revision ${study?.revision_num}. Review the reader access plan in the saved study.`}
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {signedOut ? (
          <p role="alert">Sign in again to reload your conversation.</p>
        ) : (
          availability.status === 'unavailable' && (
            <p role="status" className="text-sm">
              The study agent is unavailable. Your draft stays here while you reconnect.
            </p>
          )
        )}
        {study &&
          (start || (discussing && !currentTurn && !resuming && !signedOut && !choosingAttachment)) &&
          !question &&
          !suggestChecks && (
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="studio-continue"
                disabled={!readyToContinue}
                onClick={() =>
                  void send(
                    measuring
                      ? 'Check the latest measurement for this study. Explain progress, any retries, what is still unknown and whether I need to act. Do not start another run.'
                      : step === 10
                        ? 'Read my verified results. Explain how my agent performed on my business outcome and each metric, including regressions, missing evidence, cost and setup differences. Cite the runs and suggest what to retest. Leave trade-offs to me.'
                        : (draftNext.get(step) ??
                          'Read my saved study and recommend what to do next. Draft a proposal if you have enough information.')
                  )
                }
              >
                {measuring
                  ? 'Explain this run'
                  : step === 10
                    ? 'Talk through my results'
                    : step === 3 && !study.value_card
                      ? 'Draft success criteria'
                      : 'Suggest what to do next'}
              </Button>
            </div>
          )}
        {design && selectedExamples.length > 0 && !signedOut && (
          <div
            className="flex min-w-0 flex-wrap items-center gap-2 text-xs"
            role="group"
            aria-label="Sessions for the next message"
          >
            <span>Example summaries for the next message</span>
            {selectedExamples.map((id) => (
              <Button
                type="button"
                key={id}
                disabled={disabled}
                size="sm"
                variant="outline"
                className="h-auto max-w-full whitespace-normal break-all"
                aria-label={'Remove example ' + id}
                onClick={() => setSelectedExamples((all) => all.filter((item) => item !== id))}
              >
                {escapeInvisibleChars(id)} ×
              </Button>
            ))}
          </div>
        )}
        {pickingSessions && (
          <div className="min-w-0 space-y-2" data-testid="studio-session-picker">
            <p className="text-xs text-muted-foreground">
              Review the example IDs in your draft before sending. The study agent can read summaries including the
              label, goal and work type. Session transcripts stay out of chat.
            </p>
            <BenchmarksPage
              studio={{
                kind: 'example',
                onSelect: (id) => attachExamples([id]),
                onSelectMany: attachExamples,
                onClose: () => setPickingSessions(false),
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
                Example failure · {escapeInvisibleChars(study.value_card.claims[0].falsifier_rule)}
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
            <Button
              type="button"
              size="sm"
              variant="ghost"
              data-testid="studio-write-in"
              onClick={() => composer.current?.focus()}
            >
              Write my own answer
            </Button>
          </div>
        )}
        <form
          data-testid="studio-composer"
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
            disabled={working || busy || signedOut}
            aria-describedby={prompt ? 'studio-current-question' : undefined}
            placeholder={placeholder()}
            value={input}
            onChange={(e) => {
              setSaveHint('');
              if (!e.target.value) setInsertedExample('');
              setInput(e.target.value);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send(input);
              }
            }}
          />
          <div className="flex flex-wrap items-center gap-2">
            <div hidden={!design} className={pendingReview ? 'w-full min-w-0' : 'min-w-0 max-w-full'}>
              <StudyDocumentPicker
                key={documentKey}
                disabled={disabled || !design || pickingSessions}
                onChange={onDocumentChange}
              />
            </div>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="chat-add-example"
              disabled={!pickingSessions && (disabled || pendingReview)}
              aria-expanded={pickingSessions}
              onClick={() => setPickingSessions(!pickingSessions)}
            >
              <Paperclip className="size-4" aria-hidden="true" />
              {pickingSessions ? 'Close session picker' : 'Attach a session'}
            </Button>
            <div className="ml-auto">
              {working ? (
                <Button
                  type="button"
                  size="icon"
                  aria-label="Stop response"
                  data-testid="studio-stop"
                  onClick={() => request.current?.abort()}
                >
                  <Square className="size-4" />
                </Button>
              ) : (
                <Button
                  type="submit"
                  size="sm"
                  aria-label={canDraft && !input.trim() ? 'Draft benchmark' : 'Send to study agent'}
                  data-testid="studio-send"
                  disabled={disabled || choosingAttachment || (!input.trim() && !canDraft)}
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
          AI-generated suggestions need review. {TRACE_TRANSPARENCY_NOTE}. Keep secrets out of chat.{' '}
          {cost && 'Last turn · ' + cost}
        </p>
      </div>
    </div>
  );

  return (
    <section
      className={
        discussing
          ? 'grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(19rem,34%)_minmax(0,1fr)]'
          : 'overflow-hidden rounded-xl border border-border bg-card shadow-sm'
      }
      data-testid="studio-interview"
      aria-label="Study interview"
    >
      {showBrowser && (
        <div className="p-4 sm:p-6" data-testid="studio-public-benchmarks">
          <HarborExamples
            keepGoal={Boolean(ownDraft.trim() || reviewed)}
            onBack={() => {
              returnFocus.current = browseButton.current;
              setBrowsing(false);
            }}
            onAdapt={(message) => {
              const addition = (ownDraft.trim() ? '\n\n' : '') + message;
              setInput(ownDraft + addition);
              setInsertedExample(addition);
              returnFocus.current = composer.current;
              setBrowsing(false);
            }}
          />
        </div>
      )}
      {conversation}
      {!signedOut && discussing && (
        <div
          data-testid="studio-activity"
          className={`min-w-0 text-sm [overflow-wrap:anywhere] ${measuring ? 'max-xl:order-first' : ''}`}
        >
          {activity}
        </div>
      )}
    </section>
  );
}
