import { act, type ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SavedReadiness } from '@/components/studio/SavedReadiness';
import { assessStudioReadiness } from '@app/shared/studio-readiness';
import { StudioInterview } from '@/components/studio/StudioInterview';
import { AUTH_FAILURE_EVENT } from '@/lib/kit';
import type { StudySpecRevision } from '@app/shared/study-types';
import { installTestDom, mountReact } from '../../lib/test-dom';

vi.mock('@/lib/assistant-availability', () => ({
  useAssistantAvailability: () => ({ available: true, status: 'available' }),
}));
vi.mock('@/pages/Benchmarks', () => ({ BenchmarksPage: () => null }));
vi.mock('@databricks/appkit-ui/react', () => ({
  Button: 'button',
  Badge: 'span',
  Card: 'div',
  Input: 'input',
  Empty: 'div',
  EmptyTitle: 'div',
}));

const study: StudySpecRevision = {
  study_id: 'review',
  revision_num: 2,
  current_step: 2,
  status: 'draft',
  owner_user: 'owner@example.com',
  assistant_session_id: 'sess-one',
  subject: {
    example_ids: [],
    subject_kind: 'workflow',
    subject_ref: 'Weekly report',
  },
  purpose_brief: null,
  value_card: null,
  value_card_digest: null,
  card_locked_at: null,
  card_locked_by: null,
  metrics: null,
  claims_matrix: null,
  environment: null,
  arms_plan: null,
  study_lock_digest: null,
  study_locked_at: null,
  study_locked_by: null,
  created_at: '2026-01-12',
};
const goal = {
  proposalKind: 'study_step_proposal',
  studyId: study.study_id,
  expectedRevision: 2,
  persisted: false,
  step: 2,
  field: 'purpose_brief',
  before: null,
  guardrailsChecked: [],
  payload: {
    summary: 'Find anomalies',
    citations: [],
    pillars: [],
    out_of_scope: [],
  },
};
const chat = vi.fn<typeof fetch>();
function requestBody(index: number): unknown {
  const body = chat.mock.calls[index][1]?.body;
  if (typeof body !== 'string') throw new Error('Missing chat request body');
  return JSON.parse(body) as unknown;
}
const props = {
  busy: false,
  step: 1,
  study: null,
  onCreate: vi.fn<ComponentProps<typeof StudioInterview>['onCreate']>(),
  onAccept: vi.fn(),
  canAccept: () => true,
  onDirtyChange: vi.fn(),
} satisfies ComponentProps<typeof StudioInterview>;

function reply(text: string, ...events: object[]) {
  const done = {
    type: 'done',
    sessionId: 'sess-one',
    message: { role: 'assistant', text },
    usage: {
      priceStatus: 'unknown',
      estimatedUsd: null,
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
    },
  };
  return new Response([...events, done].map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
}

let dom: ReturnType<typeof installTestDom>;
let app: ReturnType<typeof mountReact>;
type Node = {
  tagName?: string;
  childNodes?: object[];
  getAttribute?: (name: string) => string | null;
  textContent?: string;
};
type Handlers = {
  onToggle?: (e: { currentTarget: { open: boolean } }) => void;
  value?: string;
  placeholder?: string;
  disabled?: boolean;
  checked?: boolean;
  onClick?: () => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
  onChange?: (event: { target: { value: string; checked: boolean }; currentTarget: { value: string } }) => void;
};
function nodes(current: Node = dom.container): Node[] {
  return [current, ...(current.childNodes ?? []).flatMap((child: Node) => nodes(child))];
}
function find(id: string) {
  return nodes().find(
    (node) => node.getAttribute?.('data-testid') === id || (node.tagName === 'BUTTON' && node.textContent === id)
  );
}
function handlers(node: Node | string) {
  const target = typeof node === 'string' ? find(node) : node;
  if (!target) throw Error(typeof node === 'string' ? 'Missing control ' + node : 'Missing control');
  const key = Object.keys(target).find((key) => key.startsWith('__reactProps$'));
  if (!key) throw Error('Missing props');
  return Reflect.get(target, key) as Handlers;
}
function change(node: Node | string, value: string) {
  act(() =>
    handlers(node).onChange!({
      target: { value, checked: true },
      currentTarget: { value },
    })
  );
}
function toggleHistory(open: boolean) {
  act(() => handlers('studio-history').onToggle!({ currentTarget: { open } }));
}
async function click(id: string) {
  expect(handlers(id).disabled).not.toBe(true);
  await act(async () => {
    handlers(id).onClick!();
    await Promise.resolve();
  });
}
async function send(text: string) {
  change('studio-message', text);
  await act(async () => {
    handlers('studio-composer').onSubmit!({ preventDefault: vi.fn() });
    await Promise.resolve();
  });
}
async function mount(extra: Partial<ComponentProps<typeof StudioInterview>> = {}) {
  app = mountReact(<StudioInterview {...props} {...extra} />, dom.container);
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  dom = installTestDom();
  vi.stubGlobal('fetch', chat);
});
afterEach(() => {
  app?.unmount();
  dom.cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

describe('Studio conversation', () => {
  const adapt = async (title: string) => {
    const node = nodes().find((n) => n.getAttribute?.('aria-label') === 'Adapt in Studio using ' + title);
    expect(node).toBeDefined();
    await act(async () => {
      handlers(node!).onClick!();
      await Promise.resolve();
    });
  };

  it('opens a separate gallery and returns an unsent, replaceable draft without fetching or starting work', async () => {
    await mount();
    expect(find('studio-public-benchmarks')).toBeUndefined();
    await click('studio-browse-public');
    expect(find('studio-public-benchmarks')?.textContent).toContain('DABstep');
    await click('studio-examples-back');
    expect(dom.document.activeElement).toBe(find('studio-browse-public'));
    expect(handlers('studio-message').value).toBe('');
    await click('studio-browse-public');
    await adapt('Atlas Finance');
    expect(dom.document.activeElement).toBe(find('studio-message'));
    expect(handlers('studio-message').value).toContain('month-end balances');
    await click('studio-browse-public');
    await adapt('DABstep');
    expect(handlers('studio-message').value).toContain('payment approval rate');
    expect(handlers('studio-message').value).not.toContain('Atlas Finance');
    expect(chat).not.toHaveBeenCalled();
  });

  it('keeps a typed customer brief, borrowing only the method, and resets the browser on sign-out', async () => {
    await mount();
    const brief = 'Use my certified support ticket resolution metric.';
    change('studio-message', brief);
    await click('studio-browse-public');
    await click('studio-examples-back');
    expect(handlers('studio-message').value).toBe(brief);
    await click('studio-browse-public');
    await adapt('DABstep');
    const text = handlers('studio-message').value!;
    expect(text.startsWith(brief)).toBe(true);
    expect(text).toContain('numerator');
    expect(text).not.toContain('payment');
    await click('studio-browse-public');
    act(() => {
      window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
    });
    expect(find('studio-public-benchmarks')).toBeUndefined();
    expect(handlers('studio-message').value).toBe('');
    expect(chat).not.toHaveBeenCalled();
  });

  it('keeps the gallery out of a resumed study and a saved suite request', async () => {
    await mount({ study: { ...study, assistant_session_id: null } });
    expect(find('studio-browse-public')).toBeUndefined();
    app.unmount();
    await mount({ initialMessage: 'Use the installed suite', savedSuiteRequest: true });
    expect(find('studio-browse-public')).toBeUndefined();
    expect(chat).not.toHaveBeenCalled();
  });

  it.each([
    ['Use the installed suite', ''],
    ['I added a question. Use the installed suite', 'I added a question. '],
    [
      'Use the installed suite\nKeep my extra instructions.\nExample ID: ex-1',
      'Keep my extra instructions.\nExample ID: ex-1',
    ],
    ['I edited the request myself.', 'I edited the request myself.'],
  ])('removes only the original suite prefill from %s', async (input, expected) => {
    await mount({ initialMessage: 'Use the installed suite', savedSuiteRequest: true, activity: <div>Selected</div> });
    change('studio-message', input);
    app.rerender(<StudioInterview {...props} initialMessage="" savedSuiteRequest={false} />);
    expect(handlers('studio-message').value).toBe(expected);
    expect(handlers('studio-send').disabled).toBe(!expected);
    expect(find('studio-browse-public')).toBeDefined();
    expect(props.onDirtyChange).toHaveBeenLastCalledWith(Boolean(expected));
    expect(chat).not.toHaveBeenCalled();
  });

  it('restores only the user text after a pending suite message fails following removal', async () => {
    const initialMessage = 'Use the installed suite';
    await mount({ initialMessage, savedSuiteRequest: true, activity: <div>Selected</div> });
    let finish!: (response: Response) => void;
    chat.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        finish = resolve;
      })
    );
    await send(initialMessage + '\nKeep me.');
    app.rerender(<StudioInterview {...props} initialMessage="" savedSuiteRequest={false} />);
    await act(async () => {
      finish(new Response(''));
      await Promise.resolve();
    });
    expect(handlers('studio-message').value).toBe('Keep me.');
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('keeps the next unsent message and the conversation when a sent suite request is removed', async () => {
    const initialMessage = 'Use the installed suite';
    await mount({ initialMessage, savedSuiteRequest: true, activity: <div>Selected</div> });
    chat.mockResolvedValueOnce(reply('Choose your agent.'));
    await send(initialMessage);
    change('studio-message', initialMessage + ' in another study.');
    app.rerender(<StudioInterview {...props} initialMessage="" savedSuiteRequest={false} />);
    expect(handlers('studio-message').value).toBe(initialMessage + ' in another study.');
    expect(dom.container.textContent).toContain('Choose your agent.');
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('leaves an editable business question unsent until the user sends it', async () => {
    await mount();
    await click('Use my own metrics');
    expect(dom.container.textContent).toContain('reusable benchmark');
    expect(Reflect.get(handlers('studio-message'), 'value')).toContain('independent checks');
    expect(chat).not.toHaveBeenCalled();
  });

  it('discusses verified results from the same conversation and revision only on request', async () => {
    chat.mockResolvedValueOnce(reply('Coverage was incomplete.'));
    await mount({
      study: { ...study, assistant_session_id: null, current_step: 10, status: 'completed' },
      step: 10,
      activity: <p>Verified scores</p>,
    });
    expect(find('studio-activity')?.textContent).toContain('Verified scores');
    expect(chat).not.toHaveBeenCalled();
    await click('studio-continue');
    expect(chat).toHaveBeenCalledTimes(1);
    expect(requestBody(0)).toHaveProperty('message', expect.stringContaining('each metric'));
    expect(requestBody(0)).toMatchObject({
      pageContext: { studio: { studyId: 'review', revision: 2, step: 10 } },
    });
    expect(dom.container.textContent).toContain('Coverage was incomplete.');
  });
  it('loads only the linked transcript, skips old decisions and keeps activity above an available composer', async () => {
    chat.mockResolvedValueOnce(
      Response.json({
        sessionId: 'sess-one',
        messages: [
          { id: 'u', role: 'user', text: 'My step 27 stays verbatim.' },
          {
            id: 'a',
            role: 'assistant',
            text: 'Review Step 2?',
            studyProposals: [goal],
          },
        ],
      })
    );
    await mount({ study, step: 2, activity: <p>Two cases verified</p> });
    expect(chat).toHaveBeenCalledTimes(1);
    expect(chat.mock.calls[0][0]).toBe('/api/cc/assistant/sessions/sess-one');
    expect(chat.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    expect(chat.mock.calls[0][1]?.cache).toBe('no-store');
    expect(find('studio-history')?.textContent).toBe('Earlier messages (2)');
    toggleHistory(true);
    expect(find('studio-history')?.textContent).toContain('My step 27 stays verbatim.');
    expect(dom.container.textContent).not.toMatch(/Step 2\b|Open Step|Manual setup|What would a good result/);
    expect(find('study-step-proposal-card')).toBeUndefined();
    expect(find('studio-continue')).toBeUndefined();
    expect(find('studio-current-question')).toBeUndefined();
    expect(find('studio-activity')?.textContent).toBe('Two cases verified');
    expect(handlers('studio-message').disabled).toBe(false);
    change('studio-message', 'What is missing?');
    app.rerender(
      <StudioInterview
        {...props}
        study={{ ...study, revision_num: 3 }}
        step={5}
        activity={<p>Three cases verified</p>}
      />
    );
    expect(handlers('studio-message').value).toBe('What is missing?');
    expect(chat).toHaveBeenCalledTimes(1);
    chat.mockResolvedValueOnce(reply('Step 5 still needs evidence.'));
    await send('What is missing?');
    expect(dom.container.textContent).not.toContain('Step 5');
    expect(requestBody(1)).toMatchObject({
      sessionId: 'sess-one',
      pageContext: {
        studio: { revision: 3, studyId: study.study_id, step: 5 },
      },
    });
    expect(props.onAccept).not.toHaveBeenCalled();
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it('rejects mismatched history, retries on request, and preserves an unsent message', async () => {
    chat.mockResolvedValueOnce(
      Response.json({
        sessionId: 'wrong',
        messages: [{ id: 'x', role: 'user', text: 'Other study' }],
      })
    );
    await mount({ study, step: 2 });
    expect(dom.container.textContent).not.toContain('Other study');
    change('studio-message', 'Keep my question.');
    chat.mockResolvedValueOnce(
      Response.json({
        sessionId: 'sess-one',
        messages: [{ id: 'a', role: 'assistant', text: 'My history' }],
      })
    );
    await click('studio-resume-chat');
    expect(find('studio-history')?.textContent).toBeTruthy();
    expect(handlers('studio-message').value).toBe('Keep my question.');
    expect(chat).toHaveBeenCalledTimes(2);
    act(() => {
      dom.windowTarget.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
    });
    expect(dom.container.textContent).not.toContain('My history');
    expect(handlers('studio-message').value).toBe('');
    expect(chat).toHaveBeenCalledTimes(2);
  });

  it('prefills once, asks one question, and keeps a failed write-in for retry', async () => {
    await mount({ initialMessage: 'Use saved suite' });
    expect(chat).not.toHaveBeenCalled();
    expect(props.onDirtyChange).toHaveBeenLastCalledWith(true);
    change('studio-message', 'My version');
    app.rerender(<StudioInterview {...props} initialMessage="Do not replace" />);
    expect(handlers('studio-message').value).toBe('My version');
    chat.mockResolvedValueOnce(reply('Which example matters?\n\n- A late filing (Recommended)\n- A duplicate record'));
    await send('My version');
    expect(find('studio-current-question')?.textContent).toBe('Which example matters?');
    expect(find('studio-choice-0')?.textContent).toContain('A late filing');
    expect(find('studio-choice-1')?.textContent).toBe('A duplicate record');
    expect(handlers('studio-message').placeholder).toContain('own answer');
    await click('studio-write-in');
    expect(dom.document.activeElement).toBe(find('studio-message'));
    expect(chat).toHaveBeenCalledTimes(1);
    change('studio-message', 'Another case');
    expect(handlers('studio-choice-0').disabled).toBe(true);
    chat.mockResolvedValueOnce(new Response(''));
    await send('Another case');
    expect(handlers('studio-message').value).toBe('Another case');
    expect(dom.container.textContent).toContain('response ended early');
    expect(find('studio-current-question')?.textContent).toBe('Which example matters?');
    expect(handlers('studio-choice-1').disabled).toBe(true);
    chat.mockResolvedValueOnce(reply('I’ll use that case.'));
    await send('Another case');
    expect(requestBody(2)).toMatchObject({ message: 'Another case' });
    expect(find('studio-current-question')).toBeUndefined();
    expect(find('studio-choice-0')).toBeUndefined();
    // The text was sent, but the conversation is still unlinked until the study is saved.
    expect(props.onDirtyChange).toHaveBeenLastCalledWith(true);
  });

  it('keeps the returning conversation, inline edits and unsent message across manual setup and back', async () => {
    chat.mockResolvedValueOnce(
      Response.json({
        sessionId: 'sess-one',
        messages: [{ id: 'old', role: 'user', text: 'Review the weekly report' }],
      })
    );
    const view = (manual: boolean) => (
      <div hidden={manual}>
        <StudioInterview {...props} study={study} step={manual ? 1 : 2} />
      </div>
    );
    app = mountReact(view(false), dom.container);
    await act(async () => {
      await Promise.resolve();
    });
    chat.mockResolvedValueOnce(reply('Check this goal.', { type: 'study_step_proposal', proposal: goal }));
    await send('Draft the goal.');
    await click('study-proposal-review-btn');
    const editor = () => nodes(find('studio-inline-editor')).find((n) => n.tagName === 'TEXTAREA')!;
    change(editor(), 'Catch missing totals');
    change('studio-message', 'Can we also check regions?');
    app.rerender(view(true));
    app.rerender(view(false));
    toggleHistory(true);
    expect(find('studio-history')?.textContent).toContain('Review the weekly report');
    expect(handlers(editor()).value).toBe('Catch missing totals');
    expect(handlers('studio-message').value).toBe('Can we also check regions?');
    expect(props.onDirtyChange).toHaveBeenLastCalledWith(true);
    expect(chat).toHaveBeenCalledTimes(2);
    expect(props.onAccept).not.toHaveBeenCalled();
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it('gives the saved decision priority over a local proposal or clarification while keeping chat usable', async () => {
    const current = { ...study, assistant_session_id: null };
    await mount({ study: current, step: 2 });
    chat.mockResolvedValueOnce(
      reply('Use this goal?\n\n- Yes (Recommended)\n- No', {
        type: 'study_step_proposal',
        proposal: goal,
      })
    );
    await send('Draft a goal.');
    expect(find('study-step-proposal-card')).toBeTruthy();
    expect(find('studio-choice-0')).toBeUndefined();
    const activity = <button type="button">Review tests</button>;
    app.rerender(<StudioInterview {...props} study={current} step={2} activity={activity} />);
    expect(find('studio-activity')?.getAttribute?.('hidden')).toBeNull();
    expect(find('study-step-proposal-card')).toBeUndefined();
    expect(find('studio-continue')).toBeUndefined();
    expect(handlers('studio-message').placeholder).toBe('Ask about your study…');
    chat.mockResolvedValueOnce(reply('How should the report look?\n\n- By day (Recommended)\n- By month'));
    await send('What else matters?');
    expect(find('studio-current-question')).toBeUndefined();
    expect(find('studio-choice-0')).toBeUndefined();
    expect(find('Review tests')).toBeTruthy();
    app.rerender(<StudioInterview {...props} study={current} step={2} />);
    expect(find('studio-proposal-summary')?.textContent).toContain('Find anomalies');
    expect(find('studio-current-question')).toBeUndefined();
    expect(chat).toHaveBeenCalledTimes(2);
    expect(props.onAccept).not.toHaveBeenCalled();
  });

  it('sends only the chosen alternative, leaving the recommendation and any approval out of the message', async () => {
    await mount();
    expect(handlers('studio-message').placeholder).toBe('Describe a goal or a task…');
    chat.mockResolvedValueOnce(
      reply('Which period matters?\n\n- This week (Recommended)\n- Last week\n- Last quarter')
    );
    await send('Review a report');
    chat.mockResolvedValueOnce(reply('What would success look like?'));
    await click('studio-choice-2');
    expect(requestBody(1)).toMatchObject({ message: 'Last quarter' });
    expect(handlers('studio-message').placeholder).toBe('Describe what a good result looks like…');
    expect(find('studio-choice-0')).toBeUndefined();
    expect(props.onCreate).not.toHaveBeenCalled();
    expect(props.onAccept).not.toHaveBeenCalled();
  });

  it('pauses a clarification while picking an example and restores the write-in when closed', async () => {
    await mount();
    chat.mockResolvedValueOnce(reply('Which task matters?\n\n- Weekly totals (Recommended)\n- Weekly changes'));
    await send('Review a report');
    change('studio-message', 'A third option');
    await click('chat-add-example');
    expect(find('studio-current-question')).toBeUndefined();
    expect(find('studio-choice-0')).toBeUndefined();
    await click('chat-add-example');
    expect(find('studio-current-question')?.textContent).toBe('Which task matters?');
    expect(handlers('studio-message').value).toBe('A third option');
    expect(handlers('studio-choice-0').disabled).toBe(true);
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('keeps a refused save available for review without starting a follow-up', async () => {
    await mount({ study: { ...study, assistant_session_id: null }, step: 2 });
    chat.mockResolvedValueOnce(reply('Check this goal.', { type: 'study_step_proposal', proposal: goal }));
    await send('Plan the review.');
    props.onAccept.mockRejectedValueOnce(new Error('Open Step 3 in Manual setup'));
    await click('studio-accept-proposal');
    expect(find('studio-proposal-summary')?.textContent).toContain('Find anomalies');
    expect(dom.container.textContent).toContain('couldn’t confirm the save');
    expect(dom.container.textContent).not.toMatch(/Step 3|Manual setup/);
    expect(chat).toHaveBeenCalledTimes(1);
    expect(props.onAccept).toHaveBeenCalledTimes(1);
  });

  it('offers a safe default for drafting checks without asking for another decision or saving anything', async () => {
    await mount({
      study: { ...study, assistant_session_id: null, current_step: 4, value_card_digest: 'locked' },
      step: 4,
    });
    expect(find('studio-choice-2')?.textContent).toBe('I don’t know');
    expect(find('studio-continue')).toBeUndefined();
    chat.mockResolvedValueOnce(reply('I can use the failure cases.'));
    await click('studio-choice-2');
    expect(chat).toHaveBeenCalledTimes(1);
    expect(props.onAccept).not.toHaveBeenCalled();
  });

  it('keeps technical directions and error details out of the conversation, including streamed failures', async () => {
    await mount();
    const internal = 'Open Step 7. Switch to Manual setup. Use the Job picker. Review in Studio.';
    chat.mockResolvedValueOnce(reply(internal));
    await send('Look at my setup.');
    chat.mockResolvedValueOnce(
      reply('', { type: 'error', status: 403, error: internal, nextAction: 'cap-approvers-<workspace_id>-<env>' })
    );
    await send('Can I use this setup?');
    expect(dom.container.textContent).toContain('check your access');
    expect(handlers('studio-message').value).toBe('Can I use this setup?');
    chat.mockResolvedValueOnce(Response.json({ error: internal }, { status: 429, headers: { 'retry-after': '12' } }));
    await send('Can I use this setup?');
    expect(dom.container.textContent).toContain('Try again in 12 seconds');
    expect(dom.container.textContent).not.toMatch(
      /Step 7|Manual setup|Job picker|Review in Studio|cap-approvers|workspace_id/i
    );
    expect(chat).toHaveBeenCalledTimes(3);
  });

  it('does not ask the same question after resuming a thread that already answered it', async () => {
    chat.mockResolvedValueOnce(
      Response.json({
        sessionId: 'sess-one',
        messages: [
          { id: 'a', role: 'assistant', text: 'What would a good result look like on one real task?' },
          { id: 'u', role: 'user', text: 'Every row must match.' },
        ],
      })
    );
    await mount({ study, step: 2 });
    expect(find('studio-current-question')).toBeUndefined();
    expect(find('studio-history')?.textContent).not.toContain('Every row must match.');
    toggleHistory(true);
    expect(find('studio-history')?.textContent).toContain('Every row must match.');
    toggleHistory(false);
    expect(find('studio-history')?.textContent).toBe('Earlier messages (2)');
    expect(find('studio-current-question')).toBeUndefined();
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('cancels a superseded history read and ignores its response even if it completes late', async () => {
    let finish!: (value: Response) => void;
    chat.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        finish = resolve;
      })
    );
    await mount({ study, step: 2 });
    const signal = chat.mock.calls[0][1]?.signal;
    expect(signal?.aborted).toBe(false);
    app.rerender(<StudioInterview {...props} />);
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      finish(
        Response.json({ sessionId: 'sess-one', messages: [{ id: 'u', role: 'user', text: 'Previous question' }] })
      );
      await Promise.resolve();
    });
    expect(find('studio-history')).toBeUndefined();
    expect(find('studio-resume-chat')).toBeUndefined();
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('restores an interrupted message and the proposal it was discussing without an automatic retry', async () => {
    await mount({ study: { ...study, assistant_session_id: null }, step: 2 });
    chat.mockResolvedValueOnce(reply('Review the goal.', { type: 'study_step_proposal', proposal: goal }));
    await send('Draft a goal');
    const next = { ...goal, payload: { ...goal.payload, summary: 'Review changes' } };
    chat.mockResolvedValueOnce(reply('Review a different goal.', { type: 'study_step_proposal', proposal: next }));
    await send('Show another option');
    expect(find('studio-proposal-summary')?.textContent).toContain('Review changes');
    await click('Restore previous proposal');
    chat.mockImplementationOnce(
      (_, init) =>
        new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('Stopped')));
        })
    );
    await send('Why this metric?');
    await click('studio-stop');
    expect(handlers('studio-message').value).toBe('Why this metric?');
    expect(find('studio-proposal-summary')?.textContent).toContain('Find anomalies');
    expect(props.onAccept).not.toHaveBeenCalled();
    expect(chat).toHaveBeenCalledTimes(3);
  });

  const reportDesign = {
    purpose_brief: { ...goal.payload, pillars: [{ id: 'P1', title: 'totals', description: 'Totals match' }] },
    value_card: {
      claims: [
        {
          claim_id: 'C1',
          claim_text: 'Totals match',
          pre_registered_claim: 'baseline',
          estimand: 'fixed_suite',
          falsifier_rule: 'A total differs',
          ground_truth_ref: 'Compare totals',
        },
      ],
    },
    metrics: [{ name: 'totals', description: 'Totals match', kind: 'gating', source: 'tests', range: [0, 1] }],
    claims_matrix: {
      rows: [
        {
          task_slug: 'report',
          origin: 'uploaded',
          work_type: 'review',
          claims_covered: ['C1'],
          prompt_goal: 'Review the totals',
          gating_reward_rule: 'totals == 1',
          report_only_metrics: [],
        },
      ],
    },
    environment: { mode: 'default_ubuntu' },
    arms_plan: { baseline_only: true, job_key: 'cap_harbor_codex', attempts: 3, arms: [] },
  };

  it.each([true, false])(
    'uses the published Codex default on an agent edit only when offered (%s)',
    async (offered) => {
      const service = 'demo.cap_gateway.coding_astra';
      const readiness = assessStudioReadiness(study);
      readiness.inventory.published = {
        state: 'checked',
        agents: [{ harness: 'codex', model: service }],
        models: offered ? [{ harness: 'codex', service, destinations: [], fallbacks: [] }] : [],
        skills: [],
        tools: [],
      };
      const design = {
        ...reportDesign,
        purpose_brief: {
          ...reportDesign.purpose_brief,
          execution: { kind: 'offline', verification: 'offline', harness: 'claude-code' },
        },
        arms_plan: { ...reportDesign.arms_plan, job_key: 'cap_harbor_regression', estimated_cost_usd: 2 },
      };
      const proposal = { studyId: 'reports', subject: study.subject, design, readiness, persisted: false };
      await mount();
      chat.mockResolvedValueOnce(reply('Review.', { type: 'study_intake_proposal', proposal }));
      await send('Measure reports.');
      await click('studio-edit-design');
      const controls = () => nodes(find('studio-inline-editor')).filter((n) => n.tagName === 'SELECT');
      change(controls()[0], 'codex');
      expect(controls()).toHaveLength(2);
      change(controls()[0], 'claude-code');
      await click('Review edits');
      expect(find('study-design-preview')?.textContent).toContain('Claude Code · 3 attempts');
      expect(find('study-design-preview')?.textContent).not.toContain('High reasoning');
      await click('studio-edit-design');
      change(controls()[0], 'codex');
      await click('Review edits');
      expect(find('study-design-preview')?.textContent?.includes('High reasoning')).toBe(offered);
      change('studio-intake-check', '');
      await click('studio-save-only');
      const saved = props.onCreate.mock.calls[0][0].design;
      expect(saved?.purpose_brief.execution?.harness).toBe('codex');
      expect(saved?.arms_plan).toEqual({
        ...reportDesign.arms_plan,
        ...(offered && { current_model: 'openai/' + service, reasoning_effort: 'high' }),
      });
      expect(chat).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['goal', 'criterion', 'task'])(
    'drops old search results but keeps the offered Codex default after editing the %s in a Claude draft',
    async (part) => {
      const service = 'demo.cap_gateway.coding_astra';
      const readiness = assessStudioReadiness(study);
      readiness.inventory = {
        published: {
          state: 'checked',
          agents: [{ harness: 'codex', model: service }],
          models: [{ harness: 'codex', service, destinations: [], fallbacks: [] }],
          tools: [],
          skills: [],
        },
        suites: { state: 'checked', matches: [{ name: 'old-suite', taskCount: 3, proofCount: 1, examples: [] }] },
        runtime: { state: 'checked', matches: [{ name: 'old-package', kind: 'wheel' }] },
        installedSkills: { state: 'checked', paths: ['skills/old/v1'] },
      };
      const design = {
        ...reportDesign,
        purpose_brief: {
          ...reportDesign.purpose_brief,
          execution: { kind: 'offline', verification: 'offline', harness: 'claude-code' },
        },
        arms_plan: { ...reportDesign.arms_plan, job_key: 'cap_harbor_regression' },
      };
      const proposal = { studyId: 'reports', subject: study.subject, design, readiness, persisted: false };
      await mount();
      chat.mockResolvedValueOnce(reply('Review.', { type: 'study_intake_proposal', proposal }));
      await send('Measure reports.');
      expect(find('studio-readiness')?.textContent).toContain('old-suite');
      await click('studio-edit-design');
      const fields = nodes(find('studio-inline-editor')).filter((n) => n.tagName === 'TEXTAREA');
      change(fields[part === 'goal' ? 0 : part === 'criterion' ? 1 : 4], 'Match all totals to the cent.');
      change(nodes(find('studio-inline-editor')).find((n) => n.tagName === 'SELECT')!, 'codex');
      await click('Review edits');
      expect(find('study-design-preview')?.textContent).toContain('openai/' + service + ' · High reasoning');
      expect(find('studio-readiness')?.textContent).not.toMatch(/old-suite|old-package/);
      change('studio-intake-check', '');
      await click('studio-save-only');
      const saved = props.onCreate.mock.calls[0][0];
      expect(saved.design?.arms_plan).toEqual({
        ...reportDesign.arms_plan,
        current_model: 'openai/' + service,
        reasoning_effort: 'high',
      });
      expect(saved.readiness?.inventory).toEqual({
        suites: { state: 'unavailable', matches: [] },
        runtime: { state: 'unavailable', matches: [] },
        published: readiness.inventory.published,
      });
      expect(chat).toHaveBeenCalledTimes(1);
    }
  );

  it('shows correction choices without losing the visible draft or saving it', async () => {
    const design = {
      ...reportDesign,
      arms_plan: null,
      purpose_brief: {
        ...reportDesign.purpose_brief,
        execution: { kind: 'sdk', target: 'Example SDK', harness: 'claude-code', verification: 'clean_install' },
      },
    };
    const proposal = { studyId: 'handoff', subject: study.subject, design, persisted: false };
    await mount();
    chat.mockResolvedValueOnce(reply('Review.', { type: 'study_intake_proposal', proposal }));
    await send('Check customer installation.');
    const choice = 'Check results, bundle YAML and entry paths offline with 2 attempts per project.';
    chat.mockResolvedValueOnce(
      reply(
        'Which evidence should count for the handoff?\n\n- ' + choice + ' (Recommended)\n- Keep the original checks.'
      )
    );
    await send('Make this offline.');
    expect(find('studio-narrow-proposal')).toBeDefined();
    expect(find('studio-choice-0')?.textContent).toContain(choice);
    chat.mockResolvedValueOnce(reply('Draft still in review.'));
    await click('studio-choice-0');
    expect(requestBody(2)).toMatchObject({
      message: choice,
      studyDraft: { execution: design.purpose_brief.execution },
    });
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it('makes the narrower scope an explicit choice and preserves the original handoff until the user agrees', async () => {
    const design = {
      ...reportDesign,
      arms_plan: null,
      purpose_brief: {
        ...reportDesign.purpose_brief,
        execution: { kind: 'sdk', target: 'Mason SDK', harness: 'claude-code', verification: 'clean_install' },
      },
    };
    const proposal = { studyId: 'handoff', subject: study.subject, design, persisted: false };
    await mount();
    chat.mockResolvedValueOnce(
      reply('The offline verifier cannot test installation.', { type: 'study_intake_proposal', proposal })
    );
    await send('Will the project install on a clean machine?');
    expect(find('studio-create-proposal')).toBeUndefined();
    expect(find('studio-narrow-proposal')).toBeDefined();
    expect(chat).toHaveBeenCalledTimes(1);
    chat.mockResolvedValueOnce(
      reply('This only checks output.', {
        type: 'study_intake_proposal',
        proposal: { ...proposal, design: reportDesign },
      })
    );
    await click('studio-narrow-proposal');
    expect(requestBody(0)).not.toHaveProperty('studyDraft');
    const draft = {
      goal: 'Find anomalies',
      mode: 'compare',
      execution: design.purpose_brief.execution,
      checks: [
        {
          name: 'totals',
          description: 'Totals match',
          required: true,
          verify: 'Compare totals',
          fail: 'A total differs',
        },
      ],
      tasks: [{ slug: 'report', work: 'review', goal: 'Review the totals', checks: [] }],
    };
    expect(requestBody(1)).toMatchObject({ sessionId: 'sess-one', studyDraft: { ...draft, requestOffline: true } });
    expect(JSON.stringify(requestBody(1))).not.toContain('ground_truth_ref');
    expect(find('studio-create-proposal')).toBeDefined();
    expect(props.onCreate).not.toHaveBeenCalled();
    chat.mockResolvedValueOnce(reply('That comparison would use a different agent.'));
    await send('Which agent is selected?');
    expect(requestBody(2)).toMatchObject({ studyDraft: { execution: { harness: 'codex' }, attempts: 3 } });
    await click('Restore previous proposal');
    expect(find('studio-create-proposal')).toBeUndefined();
    expect(find('studio-narrow-proposal')).toBeDefined();
    chat.mockResolvedValueOnce(reply('The original test needs a fresh machine.'));
    await send('Which project would you test?');
    expect(requestBody(3)).toMatchObject({ studyDraft: draft });
    expect(requestBody(3)).not.toHaveProperty('studyDraft.requestOffline');
    expect(chat).toHaveBeenCalledTimes(4);
  });

  it('keeps an infeasible comparison editable without a setup and never requests a lock', async () => {
    const design = {
      ...reportDesign,
      arms_plan: null,
      value_card: {
        planned_attempts: 4,
        claims: [
          {
            ...reportDesign.value_card.claims[0],
            pre_registered_claim: 'better',
            ground_truth_ref: 'Verify on a clean machine',
          },
        ],
      },
    };
    const readiness = assessStudioReadiness(study);
    readiness.inventory.suites = {
      state: 'partial',
      matches: [{ name: 'exports', taskCount: 8, proofCount: 3, examples: ['Check totals'] }],
    };
    readiness.blockers = ['This check needs an installation.'];
    readiness.nextAction = 'Supply a compatible environment.';
    const proposal = { studyId: 'report', subject: study.subject, design, readiness, persisted: false };
    await mount();
    chat.mockResolvedValueOnce(reply('Review this comparison.', { type: 'study_intake_proposal', proposal }));
    await send('Compare report generators');
    expect(find('studio-readiness')?.textContent).toMatch(
      /needs an installation.*Supply a compatible environment.*exports.*8 tasks.*3 proven.*Check totals/
    );
    expect(find('studio-create-proposal')).toBeUndefined();
    await click('studio-edit-design');
    const choices = nodes(find('studio-inline-editor')).filter((n) => n.tagName === 'SELECT');
    expect(choices).toHaveLength(1);
    change(choices[0], '3');
    await click('Review edits');
    expect(find('studio-readiness')?.textContent).toContain('1 task × setup count unknown × 3 attempts');
    expect(find('studio-readiness')?.textContent).toContain('Evaluation cost is unknown');
    expect(find('studio-create-proposal')).toBeUndefined();
    change('studio-intake-check', '');
    await click('studio-save-only');
    expect(props.onCreate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ design: { ...design, value_card: { ...design.value_card, planned_attempts: 3 } } }),
      'sess-one'
    );
  });

  it('counts each planned trial once and keeps missing proof distinct from zero', async () => {
    const design = {
      ...reportDesign,
      arms_plan: { job_key: 'cap_harbor_codex', attempts: 3, arms: [{ name: 'proposed' }] },
    };
    const proposal = { studyId: 'report', subject: study.subject, design, persisted: false };
    await mount();
    chat.mockResolvedValueOnce(reply('Review the comparison.', { type: 'study_intake_proposal', proposal }));
    await send('Compare agents');
    expect(find('studio-readiness')?.textContent).toContain('1 task × 2 setups × 3 attempts · 6 trials');
    expect(find('studio-readiness')?.textContent).toContain('Matching benchmarks · unavailable');
    expect(find('study-design-preview')?.textContent).not.toMatch(/0 proven|planned evaluation attempts/);
  });

  it.each([true, false])('only resumes guided data preparation for a protected question set (%s)', async (imported) => {
    const saved: StudySpecRevision = {
      ...study,
      status: 'card_locked',
      current_step: 5,
      assistant_session_id: null,
      purpose_brief: { ...goal.payload, execution: { kind: 'data', harness: 'codex', verification: 'live_workspace' } },
      environment: { mode: 'default_ubuntu' },
      metrics: [
        {
          name: 'answer_correct',
          description: 'Matches the reference',
          kind: 'gating',
          source: 'tests',
          range: [0, 1],
          direction: 'higher_is_better',
          unit: null,
          schema_version: 1,
          template_id: 'tests',
        },
      ],
      claims_matrix: {
        rows: Array.from({ length: 7 }, (_, i) => ({
          claim_id: 'C1',
          claims_covered: ['C1'],
          task_slug: 'question-' + i,
          origin: 'uploaded',
          work_type: 'Business question',
          prompt_goal: 'What was the total for week ' + i + '?',
          required_metrics: ['answer_correct'],
          report_only_metrics: [],
          gating_reward_rule: 'answer_correct == 1',
          ...(imported && {
            protected_answer: {
              question_id: 'total-' + i,
              answer_type: 'integer' as const,
              decimals: 0,
              source_digest: 'a'.repeat(64),
            },
            question_digest: 'b'.repeat(64),
          }),
        })),
      },
    };
    const readiness = assessStudioReadiness(saved);
    expect(readiness.canPrepare).toBe(imported);
    // Even an overly permissive snapshot cannot unlock the offline path for ordinary live data.
    chat.mockResolvedValueOnce(
      Response.json({
        studyId: saved.study_id,
        revision: saved.revision_num,
        readiness: { ...readiness, canPrepare: true },
      })
    );
    const activity = (
      <SavedReadiness study={saved}>{(allowed) => allowed && <button>Prepare questions</button>}</SavedReadiness>
    );
    await mount({ study: saved, activity });
    expect(Boolean(find('Prepare questions'))).toBe(imported);
  });

  it('withholds approval for a stale saved revision and preserves input through a recheck', async () => {
    const snapshot = {
      studyId: study.study_id,
      revision: study.revision_num,
      readiness: {
        ...assessStudioReadiness(study),
        canPrepare: true,
        blockers: [],
        nextAction: 'Review this benchmark.',
      },
    };
    chat.mockResolvedValueOnce(Response.json({ ...snapshot, revision: 1 }));
    const activity = <SavedReadiness study={study}>{(allowed) => allowed && <button>Approve</button>}</SavedReadiness>;
    await mount({ study: { ...study, assistant_session_id: null }, activity });
    expect(chat).toHaveBeenCalledExactlyOnceWith('/api/cc/studies/review/readiness');
    expect(find('Approve')).toBeUndefined();
    expect(find('studio-readiness')).toBeUndefined();
    change('studio-message', 'Keep my draft');
    chat.mockResolvedValueOnce(Response.json(snapshot));
    await click('Recheck readiness');
    expect(find('Approve')).toBeDefined();
    expect(handlers('studio-message').value).toBe('Keep my draft');
  });

  it('keeps the proposed outcome editable in chat and saves only the reviewed fields and original cases', async () => {
    const outcome = {
      decision: 'Can finance publish the weekly report?',
      unit: 'weekly report',
      measure: 'Accurate weekly reports',
      guardrail: 'Preserve all account totals.',
      evidence_needed: 'Check corrections in published reports.',
      primary_cases: ['report'],
    };
    const design = { ...reportDesign, value_card: { ...reportDesign.value_card, business_outcome: outcome } };
    const proposal = { studyId: 'reports', subject: study.subject, design, persisted: false };
    await mount();
    chat.mockResolvedValueOnce(reply('Review.', { type: 'study_intake_proposal', proposal }));
    await send('Review weekly reports.');
    expect(find('study-design-preview')?.textContent).toContain(outcome.decision);
    await click('studio-edit-design');
    const fields = nodes(find('studio-inline-editor'));
    const measure = 'Reports ready for publication';
    change(fields.find((n) => n.tagName === 'TEXTAREA' && handlers(n).value === outcome.measure)!, measure);
    change(fields.find((n) => n.tagName === 'INPUT')!, '87.5');
    change(fields.find((n) => n.tagName === 'TEXTAREA' && handlers(n).value === 'Totals match')!, 'Totals reconcile.');
    await click('Review edits');
    expect(find('study-design-preview')?.textContent).toContain(measure);
    expect(find('study-design-preview')?.textContent).toContain('87.5%');
    expect(handlers('studio-create-proposal').disabled).toBe(true);
    change('studio-intake-check', '');
    await click('studio-save-only');
    expect(props.onCreate.mock.calls[0][0].design?.value_card).toMatchObject({
      claims: [{ claim_text: 'Totals reconcile.' }],
      business_outcome: { ...outcome, measure, target_percent: 87.5 },
    });
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('requires fresh consent after a design edit and saves the exact reviewed proposal', async () => {
    const design = reportDesign;
    const intake = { studyId: 'anomalies', subject: study.subject, design, persisted: false };
    await mount();
    chat.mockResolvedValueOnce(reply('Review this proposal.', { type: 'study_intake_proposal', proposal: intake }));
    await send('Evaluate the report.');
    change('studio-intake-check', '');
    expect(handlers('studio-create-proposal').disabled).toBe(false);
    await click('studio-edit-design');
    const fields = nodes(find('studio-inline-editor'));
    const [summary, criterion] = fields.filter((n) => n.tagName === 'TEXTAREA');
    change(summary, 'Review export totals');
    change(criterion, 'Every total matches to the cent.');
    const [agent, attempts] = fields.filter((n) => n.tagName === 'SELECT');
    change(agent, 'claude-code');
    change(attempts, '2');
    await click('Review edits');
    expect(handlers('studio-create-proposal').disabled).toBe(true);
    expect(props.onCreate).not.toHaveBeenCalled();
    expect(dom.container.textContent).toContain('Every total matches to the cent.');
    expect(find('study-design-preview')?.textContent).toContain('Claude Code · 2 attempts per task');
    change('studio-intake-check', '');
    await click('studio-save-only');
    expect(props.onCreate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        subject: { ...study.subject, subject_ref: 'Review export totals' },
        design: {
          ...design,
          purpose_brief: {
            ...design.purpose_brief,
            summary: 'Review export totals',
            pillars: [{ ...design.purpose_brief.pillars[0], description: 'Every total matches to the cent.' }],
          },
          value_card: {
            claims: [{ ...design.value_card.claims[0], claim_text: 'Every total matches to the cent.' }],
            planned_attempts: 2,
          },
          metrics: [{ ...design.metrics[0], description: 'Every total matches to the cent.' }],
          arms_plan: { ...design.arms_plan, job_key: 'cap_harbor_regression', attempts: 2 },
        },
      }),
      'sess-one'
    );
    expect(chat).toHaveBeenCalledTimes(1);
  });

  it('edits a proposed goal inline, keeps failed saves and saves only on explicit approval', async () => {
    await mount({ study: { ...study, assistant_session_id: null }, step: 2 });
    chat.mockResolvedValueOnce(reply('Review Step 2.', { type: 'study_step_proposal', proposal: goal }));
    await send('Draft my goal');
    expect(dom.container.textContent).not.toMatch(/Step 2|Review in Studio/);
    await click('study-proposal-review-btn');
    const editor = nodes(find('studio-inline-editor')).find((node) => node.tagName === 'TEXTAREA')!;
    change(editor, 'Reconcile the return gap');
    await click('Review edits');
    expect(props.onAccept).not.toHaveBeenCalled();
    expect(dom.container.textContent).toContain('Reconcile the return gap');
    await click('studio-save-proposal');
    expect(props.onAccept).toHaveBeenCalledWith({
      ...goal,
      payload: { ...goal.payload, summary: 'Reconcile the return gap' },
    });
    expect(find('study-step-proposal-card')).toBeTruthy();
    expect(chat).toHaveBeenCalledTimes(1);
    props.onAccept.mockResolvedValueOnce({ ...study, revision_num: 3 });
    await click('studio-save-proposal');
    expect(find('study-step-proposal-card')).toBeUndefined();
    expect(props.onDirtyChange).toHaveBeenLastCalledWith(false);
    expect(chat).toHaveBeenCalledTimes(1);
  });
});
