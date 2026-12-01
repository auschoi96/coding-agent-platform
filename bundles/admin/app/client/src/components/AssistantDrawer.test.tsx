import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AssistantSessionDetail,
  AssistantSessionSummary,
  AssistantSseEvent,
  AssistantUsageTotals,
  PendingDraftProposal,
} from '../../../shared/assistant-types';
import { KIT_YAML_COMMENTS_DROP_NOTICE } from '../../../shared/assistant-types';
import { FIRST_TIMER_STARTER_PROMPTS, OPERATIONAL_STARTER_PROMPTS } from '../../../shared/tour-content';
import * as assistantLib from '@/lib/assistant';
import { installTestDom, mountReact } from '@/lib/test-dom';

vi.mock('lucide-react', () => {
  const icon = (name: string) =>
    function MockIcon() {
      return <span data-icon={name} />;
    };
  return {
    AlertTriangle: icon('AlertTriangle'),
    ArrowRight: icon('ArrowRight'),
    Bot: icon('Bot'),
    CheckCircle2: icon('CheckCircle2'),
    ChevronDown: icon('ChevronDown'),
    ChevronRight: icon('ChevronRight'),
    Clock: icon('Clock'),
    FilePlus2: icon('FilePlus2'),
    History: icon('History'),
    MessageSquarePlus: icon('MessageSquarePlus'),
    Send: icon('Send'),
    ShieldAlert: icon('ShieldAlert'),
    Sparkles: icon('Sparkles'),
    Square: icon('Square'),
    Trash2: icon('Trash2'),
    Wrench: icon('Wrench'),
    XCircle: icon('XCircle'),
  };
});

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'textarea' | 'hr') => {
    function MockUi({
      children,
      variant,
      value,
      onClick,
      onSelect,
      onChange,
      disabled,
      role,
      type,
      'aria-label': ariaLabel,
    }: {
      children?: ReactNode;
      variant?: string;
      value?: string;
      onClick?: () => void;
      onSelect?: () => void;
      onChange?: (e: { target: { value: string } }) => void;
      disabled?: boolean;
      role?: string;
      type?: 'button' | 'submit' | 'reset';
      'aria-label'?: string;
      [k: string]: unknown;
    }) {
      const attrs = {
        ...(variant ? { 'data-variant': variant } : {}),
        ...(role ? { role } : {}),
        ...(ariaLabel ? { 'aria-label': ariaLabel } : {}),
      };
      if (tag === 'hr') return <hr {...attrs} />;
      if (tag === 'textarea') {
        return (
          <textarea
            {...attrs}
            value={typeof value === 'string' ? value : ''}
            onChange={onChange ?? (() => {})}
            disabled={disabled}
          />
        );
      }
      if (tag === 'button') {
        return (
          <button type={type ?? 'button'} onClick={onClick} disabled={disabled} {...attrs}>
            {children}
          </button>
        );
      }
      if (tag === 'span') return <span {...attrs}>{children}</span>;
      return (
        <div {...attrs} onClick={onSelect ?? onClick}>
          {children}
        </div>
      );
    }
    return MockUi;
  };
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    AlertTitle: passthrough('div'),
    Badge: passthrough('span'),
    Button: passthrough('button'),
    Collapsible: passthrough('div'),
    CollapsibleContent: passthrough('div'),
    CollapsibleTrigger: passthrough('div'),
    DropdownMenu: passthrough('div'),
    DropdownMenuContent: passthrough('div'),
    DropdownMenuItem: passthrough('div'),
    DropdownMenuLabel: passthrough('div'),
    DropdownMenuSeparator: passthrough('hr'),
    DropdownMenuTrigger: passthrough('div'),
    Separator: passthrough('hr'),
    Sheet: passthrough('div'),
    SheetContent: passthrough('div'),
    SheetDescription: passthrough('div'),
    SheetHeader: passthrough('div'),
    SheetTitle: passthrough('div'),
    Spinner: passthrough('span'),
    Textarea: passthrough('textarea'),
  };
});

import { KitContext } from '@/lib/kit';
import { MemoryStorage } from '@/lib/test-dom';
import type { ContextView } from '@/lib/types';
import { AssistantDrawer, DraftProposalCard } from './AssistantDrawer';
import { markGettingStartedCompleted } from './GettingStartedCard';

function renderCard(proposal: PendingDraftProposal): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <DraftProposalCard
        proposal={proposal}
        state={{ status: 'idle' }}
        onConfirm={vi.fn()}
        onRequestRepropose={vi.fn()}
        onNavigate={vi.fn()}
      />
    </MemoryRouter>
  );
}

describe('DraftProposalCard (server-rendered diff table, comment-drop notice, and access alert)', () => {
  it('renders the server-computed diff table, exact kit.yaml comment-drop notice, and red access banner', () => {
    const html = renderCard({
      proposalToken: 'tok.sig',
      action: 'edit_inputs',
      displayAction: 'set_model_service_users',
      changeId: 'edit-users-1',
      summary: "Edit kit.yaml (1 change) in change set 'edit-users-1'",
      touchesAccess: true,
      params: { changeId: 'edit-users-1', files: ['kit.yaml'], opCount: 1 },
      diffLines: [
        {
          file: 'kit.yaml',
          path: 'terraform.model_service_users',
          op: 'add_unique',
          oldValue: ['alice@example.com'],
          newValue: ['alice@example.com', 'bob@example.com'],
          accessImpact: true,
        },
      ],
      kitYamlHasComments: true,
      installedDigest: 'b'.repeat(64),
      baseRelease: 'a'.repeat(64),
      expiresAt: '2026-11-30T01:00:00Z',
    });

    const normalized = html.replace(/&#x27;/g, "'").replace(/&#39;/g, "'");
    expect(normalized).toContain('Server-computed diff from installed inputs');
    expect(normalized).toContain('kit.yaml');
    expect(normalized).toContain('terraform.model_service_users');
    expect(normalized).toContain('alice@example.com');
    expect(normalized).toContain('bob@example.com');
    expect(normalized).toContain('set_model_service_users');
    expect(normalized).toContain('Access-impacting change');
    expect(normalized).toContain('<span data-variant="destructive">access</span>');
    expect(normalized).toContain(KIT_YAML_COMMENTS_DROP_NOTICE);
    expect(normalized).toContain("kit.yaml's comments will be dropped by this edit");
  });

  it('renders the per-row "access" badge only on access-impacting diff rows and omits it on non-access rows', () => {
    const html = renderCard({
      proposalToken: 'tok.mixed',
      action: 'edit_inputs',
      changeId: 'edit-mixed-1',
      summary: "Edit kit.yaml (2 changes) in change set 'edit-mixed-1'",
      touchesAccess: true,
      params: { changeId: 'edit-mixed-1', files: ['kit.yaml'], opCount: 2 },
      diffLines: [
        {
          file: 'kit.yaml',
          path: 'terraform.model_service_users',
          op: 'add_unique',
          oldValue: ['alice@example.com'],
          newValue: ['alice@example.com', 'bob@example.com'],
          accessImpact: true,
        },
        {
          file: 'kit.yaml',
          path: 'terraform.trace_view_days',
          op: 'set',
          oldValue: 30,
          newValue: 60,
          accessImpact: false,
        },
      ],
      kitYamlHasComments: false,
      installedDigest: 'b'.repeat(64),
      baseRelease: 'a'.repeat(64),
      expiresAt: '2026-11-30T01:00:00Z',
    });

    const normalized = html.replace(/&#x27;/g, "'").replace(/&#39;/g, "'");
    const badgeMatches = normalized.match(/<span data-variant="destructive">access<\/span>/g) ?? [];
    expect(badgeMatches).toHaveLength(1);
    const rows = normalized.split('<tr');
    const accessRow = rows.find((r) => r.includes('terraform.model_service_users')) ?? '';
    const nonAccessRow = rows.find((r) => r.includes('terraform.trace_view_days')) ?? '';
    expect(accessRow).toContain('<span data-variant="destructive">access</span>');
    expect(nonAccessRow).not.toContain('<span data-variant="destructive">access</span>');
  });

  it('omits comment-drop notice, access alert, and per-row access badge when kitYamlHasComments=false and touchesAccess=false', () => {
    const html = renderCard({
      proposalToken: 'tok.sig2',
      action: 'edit_inputs',
      changeId: 'edit-days-1',
      summary: "Edit kit.yaml (1 change) in change set 'edit-days-1'",
      touchesAccess: false,
      params: { changeId: 'edit-days-1' },
      diffLines: [
        {
          file: 'kit.yaml',
          path: 'terraform.trace_view_days',
          op: 'set',
          oldValue: 30,
          newValue: 60,
          accessImpact: false,
        },
      ],
      kitYamlHasComments: false,
      installedDigest: 'b'.repeat(64),
      baseRelease: 'a'.repeat(64),
      expiresAt: '2026-11-30T01:00:00Z',
    });

    const normalized = html.replace(/&#x27;/g, "'").replace(/&#39;/g, "'");
    expect(normalized).toContain('Server-computed diff from installed inputs');
    expect(normalized).toContain('terraform.trace_view_days');
    expect(normalized).toContain('30');
    expect(normalized).toContain('60');
    expect(normalized).not.toContain("kit.yaml's comments will be dropped by this edit");
    expect(normalized).not.toContain('Access-impacting change');
    expect(normalized).not.toContain('<span data-variant="destructive">access</span>');
  });
});

describe('AssistantDrawer first-timer starter prompts', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const ctx: ContextView = {
    catalog: 'prod_cat',
    kitFolder: '/Workspace/Users/admin/kit',
    target: 'prod',
    probeAppId: 'probe-1',
    workspaceUrl: 'https://ws.example.com',
    user: 'alice@example.com',
  };

  it('renders FIRST_TIMER_STARTER_PROMPTS first ahead of operational prompts when setup is not yet complete', () => {
    const store = new MemoryStorage();
    vi.stubGlobal('localStorage', store);

    const html = renderToStaticMarkup(
      <KitContext.Provider value={ctx}>
        <MemoryRouter initialEntries={['/']}>
          <AssistantDrawer open={true} onOpenChange={vi.fn()} />
        </MemoryRouter>
      </KitContext.Provider>
    );

    expect(FIRST_TIMER_STARTER_PROMPTS).toEqual(['Give me a tour', 'What can I do here?', 'What should I do first?']);

    const expectedOrder = [...FIRST_TIMER_STARTER_PROMPTS, ...OPERATIONAL_STARTER_PROMPTS];
    let prevIdx = -1;
    for (const prompt of expectedOrder) {
      const idx = html.indexOf(prompt);
      expect(idx, `expected starter prompt "${prompt}" in rendered drawer`).toBeGreaterThan(prevIdx);
      prevIdx = idx;
    }
  });

  it('renders only operational starter prompts once setup is completed or dismissed for that catalog and user', () => {
    const store = new MemoryStorage();
    vi.stubGlobal('localStorage', store);
    markGettingStartedCompleted('prod_cat', 'alice@example.com', store);

    const html = renderToStaticMarkup(
      <KitContext.Provider value={ctx}>
        <MemoryRouter initialEntries={['/']}>
          <AssistantDrawer open={true} onOpenChange={vi.fn()} />
        </MemoryRouter>
      </KitContext.Provider>
    );

    for (const firstTimerPrompt of FIRST_TIMER_STARTER_PROMPTS) {
      expect(html).not.toContain(firstTimerPrompt);
    }
    for (const opPrompt of OPERATIONAL_STARTER_PROMPTS) {
      expect(html).toContain(opPrompt);
    }
  });
});

const EMPTY_USAGE: AssistantUsageTotals = {
  inputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  estimatedUsd: null,
  priceStatus: 'unknown',
};

function makeSummary(id: string, title: string): AssistantSessionSummary {
  return {
    sessionId: id,
    title,
    createdAt: '2026-11-30T00:00:00Z',
    updatedAt: '2026-11-30T00:01:00Z',
    expiresAt: '2026-12-07T00:00:00Z',
    usage: EMPTY_USAGE,
  };
}

function makeDetail(id: string, title: string): AssistantSessionDetail {
  return {
    ...makeSummary(id, title),
    messages: [
      { id: 'm1', role: 'user', text: 'Check status', createdAt: '2026-11-30T00:00:00Z' },
      { id: 'm2', role: 'assistant', text: 'All green.', createdAt: '2026-11-30T00:00:05Z' },
    ],
  };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

type DomNode = {
  tagName?: string;
  textContent?: string | null;
  childNodes?: readonly object[];
  getAttribute?: (name: string) => string | null;
  [k: string]: unknown;
};

function findNodes(root: object, predicate: (node: DomNode) => boolean): DomNode[] {
  const out: DomNode[] = [];
  const visit = (raw: object) => {
    const node = raw as DomNode;
    if (predicate(node)) out.push(node);
    for (const child of node.childNodes ?? []) {
      visit(child);
    }
  };
  visit(root);
  return out;
}

function clickNode(node: DomNode | undefined): void {
  if (!node) throw new Error('clickNode called with undefined node');
  const propsKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const props = propsKey ? (node[propsKey] as { onClick?: (e: unknown) => void } | undefined) : undefined;
  if (!props?.onClick) throw new Error(`No React onClick handler on ${node.tagName ?? 'node'}`);
  props.onClick({ preventDefault: () => {}, stopPropagation: () => {} });
}

describe('AssistantDrawer optimistic writes (II-2)', () => {
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    dom = installTestDom();
    if (typeof HTMLElement !== 'undefined' && !HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = vi.fn();
    }
  });

  afterEach(() => {
    dom.cleanup();
    vi.restoreAllMocks();
  });

  it('optimistically removes deleted session before fetch resolves and keeps it removed on 200', async () => {
    const s1 = makeSummary('sess-1', 'First chat');
    const s2 = makeSummary('sess-2', 'Second chat');
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1, s2] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockResolvedValue(makeDetail('sess-1', 'First chat'));

    let resolveDelete!: () => void;
    const deleteSpy = vi.spyOn(assistantLib, 'deleteAssistantSession').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        })
    );

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    // Select sess-1 from dropdown (innermost DIV with onClick)
    const sess1Item = findNodes(
      dom.container,
      (el) =>
        el.tagName === 'DIV' &&
        (el.textContent?.includes('First chat') ?? false) &&
        (el.textContent?.includes('2026-11-30') ?? false)
    ).pop();
    expect(sess1Item).toBeDefined();
    act(() => {
      clickNode(sess1Item);
    });
    await flushMicrotasks();

    expect(dom.container.textContent).toContain('All green.');

    // Click Delete conversation
    const deleteBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
    )[0];
    expect(deleteBtn).toBeDefined();
    act(() => {
      clickNode(deleteBtn);
    });

    // BEFORE delete resolves: sess-1 is immediately removed from list & active view reset
    expect(deleteSpy).toHaveBeenCalledWith('sess-1');
    expect(dom.container.textContent).not.toContain('First chat');
    expect(dom.container.textContent).toContain('Second chat');
    expect(dom.container.textContent).not.toContain('All green.');

    // Resolve 200 OK -> stays removed
    await act(async () => {
      resolveDelete();
      await Promise.resolve();
    });
    expect(dom.container.textContent).not.toContain('First chat');
    expect(dom.container.textContent).toContain('Second chat');
    mounted.unmount();
  });

  it('rolls back deleted session in exact position, restores selection, and shows error banner on 500', async () => {
    const s1 = makeSummary('sess-1', 'Alpha chat');
    const s2 = makeSummary('sess-2', 'Beta chat');
    const s3 = makeSummary('sess-3', 'Gamma chat');
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1, s2, s3] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockResolvedValue(makeDetail('sess-2', 'Beta chat'));

    let rejectDelete!: (err: Error) => void;
    vi.spyOn(assistantLib, 'deleteAssistantSession').mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectDelete = reject;
        })
    );

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    // Load middle session sess-2 (innermost DIV with onClick)
    const sess2Item = findNodes(
      dom.container,
      (el) =>
        el.tagName === 'DIV' &&
        (el.textContent?.includes('Beta chat') ?? false) &&
        (el.textContent?.includes('2026-11-30') ?? false)
    ).pop();
    act(() => {
      clickNode(sess2Item);
    });
    await flushMicrotasks();
    expect(dom.container.textContent).toContain('All green.');

    // Trigger delete
    const deleteBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
    )[0];
    act(() => {
      clickNode(deleteBtn);
    });
    expect(dom.container.textContent).not.toContain('Beta chat');

    // Reject with 500 error -> rolls back exact item, order, active selection, and shows alert banner
    await act(async () => {
      rejectDelete(new assistantLib.AssistantApiError('Warehouse unavailable (500)', 500, 'Retry later'));
      await Promise.resolve();
    });

    const text = dom.container.textContent ?? '';
    const listText = text.slice(text.indexOf('Recent sessions'));
    expect(listText).toContain('Alpha chat');
    expect(listText).toContain('Beta chat');
    expect(listText).toContain('Gamma chat');
    expect(listText.indexOf('Alpha chat')).toBeLessThan(listText.indexOf('Beta chat'));
    expect(listText.indexOf('Beta chat')).toBeLessThan(listText.indexOf('Gamma chat'));
    expect(text).toContain('All green.');

    const alert = findNodes(dom.container, (el) => el.getAttribute?.('role') === 'alert')[0];
    expect(alert?.textContent).toContain('Could not update conversation');
    expect(alert?.textContent).toContain('Warehouse unavailable (500)');
    mounted.unmount();
  });

  it('optimistically upserts session on stream and rolls back if stream fails before done', async () => {
    const s1 = makeSummary('sess-1', 'Existing chat');
    const listSpy = vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1] });

    let failNextStream = false;
    vi.spyOn(assistantLib, 'streamAssistantChat').mockImplementation((params) => {
      const emit = (evt: AssistantSseEvent) => params.onEvent(evt);
      emit({
        type: 'session',
        sessionId: 'sess-new',
        title: 'New optimistic chat',
        createdAt: '2026-11-30T01:00:00Z',
        expiresAt: '2026-12-07T01:00:00Z',
      });
      if (failNextStream) {
        return Promise.reject(new assistantLib.AssistantApiError('Stream failed', 500));
      }
      emit({
        type: 'done',
        sessionId: 'sess-new',
        message: { id: 'a1', role: 'assistant', text: 'Done reply', createdAt: '2026-11-30T01:00:02Z' },
        usage: EMPTY_USAGE,
      });
      return Promise.resolve();
    });

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    // 1. Failing stream rolls back optimistic upsert
    failNextStream = true;
    const starterBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && (el.textContent?.includes('Check kit install status') ?? false)
    )[0];
    await act(async () => {
      clickNode(starterBtn);
      await Promise.resolve();
    });
    expect(dom.container.textContent).not.toContain('New optimistic chat');
    expect(dom.container.textContent).toContain('Stream failed');

    // 2. Successful stream upserts immediately even before refreshSessions resolves
    const newChatItem = findNodes(dom.container, (el) => el.tagName === 'DIV' && el.textContent === 'New chat').pop();
    act(() => {
      clickNode(newChatItem);
    });
    failNextStream = false;
    let resolveRefresh!: (v: assistantLib.SessionsListResponse) => void;
    listSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        })
    );

    const starterBtn2 = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && (el.textContent?.includes('Check kit install status') ?? false)
    )[0];
    await act(async () => {
      clickNode(starterBtn2);
      await Promise.resolve();
    });
    expect(dom.container.textContent).toContain('New optimistic chat');

    // Reconcile with canonical server list
    await act(async () => {
      resolveRefresh({ sessions: [makeSummary('sess-new', 'New optimistic chat (canonical)'), s1] });
      await Promise.resolve();
    });
    expect(dom.container.textContent).toContain('New optimistic chat (canonical)');
    mounted.unmount();
  });

  it('rolls back deleted session on network error (TypeError) and on non-404 4xx (403)', async () => {
    const s1 = makeSummary('sess-1', 'Alpha chat');
    const s2 = makeSummary('sess-2', 'Beta chat');
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1, s2] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockImplementation((id) =>
      Promise.resolve(makeDetail(id, id === 'sess-1' ? 'Alpha chat' : 'Beta chat'))
    );

    const deleteSpy = vi
      .spyOn(assistantLib, 'deleteAssistantSession')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new assistantLib.AssistantApiError('Forbidden', 403, 'Check permissions'));

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    // 1. Select Alpha chat and fail with network error (TypeError) -> rolls back deleted row
    const sess1Item = findNodes(
      dom.container,
      (el) =>
        el.tagName === 'DIV' &&
        (el.textContent?.includes('Alpha chat') ?? false) &&
        (el.textContent?.includes('2026-11-30') ?? false)
    ).pop();
    act(() => {
      clickNode(sess1Item);
    });
    await flushMicrotasks();

    const delBtn1 = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
    )[0];
    expect(delBtn1).toBeDefined();
    await act(async () => {
      clickNode(delBtn1);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(dom.container.textContent).toContain('Alpha chat');
    expect(dom.container.textContent).toContain('Failed to fetch');

    // 2. Select Beta chat and fail with non-404 4xx (403) -> rolls back deleted row
    const sess2Item = findNodes(
      dom.container,
      (el) =>
        el.tagName === 'DIV' &&
        (el.textContent?.includes('Beta chat') ?? false) &&
        (el.textContent?.includes('2026-11-30') ?? false)
    ).pop();
    act(() => {
      clickNode(sess2Item);
    });
    await flushMicrotasks();

    const delBtn2 = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
    )[0];
    expect(delBtn2).toBeDefined();
    await act(async () => {
      clickNode(delBtn2);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deleteSpy).toHaveBeenCalledTimes(2);
    expect(dom.container.textContent).toContain('Beta chat');
    expect(dom.container.textContent).toContain('Forbidden');
    mounted.unmount();
  });

  it('treats 404 on delete as success without rolling back or showing error banner', async () => {
    const s1 = makeSummary('sess-1', 'Already gone chat');
    const s2 = makeSummary('sess-2', 'Remaining chat');
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1, s2] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockResolvedValue(makeDetail('sess-1', 'Already gone chat'));
    vi.spyOn(assistantLib, 'deleteAssistantSession').mockRejectedValue(
      new assistantLib.AssistantApiError('Session not found', 404)
    );

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    const sess1Item = findNodes(
      dom.container,
      (el) =>
        el.tagName === 'DIV' &&
        (el.textContent?.includes('Already gone chat') ?? false) &&
        (el.textContent?.includes('2026-11-30') ?? false)
    ).pop();
    act(() => {
      clickNode(sess1Item);
    });
    await flushMicrotasks();

    const delBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
    )[0];
    expect(delBtn).toBeDefined();
    await act(async () => {
      clickNode(delBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dom.container.textContent).not.toContain('Already gone chat');
    expect(dom.container.textContent).toContain('Remaining chat');
    const alerts = findNodes(dom.container, (el) => el.getAttribute?.('role') === 'alert');
    expect(alerts).toHaveLength(0);
    mounted.unmount();
  });

  it('restores exact pre-upsert state on failure under React StrictMode', async () => {
    const s1 = makeSummary('sess-1', 'Existing chat');
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1] });
    vi.spyOn(assistantLib, 'streamAssistantChat').mockImplementation((params) => {
      params.onEvent({
        type: 'session',
        sessionId: 'sess-strict',
        title: 'StrictMode chat',
        createdAt: '2026-11-30T01:00:00Z',
        expiresAt: '2026-12-07T01:00:00Z',
      });
      return Promise.reject(new assistantLib.AssistantApiError('StrictMode stream failure', 500));
    });

    const mounted = mountReact(
      <StrictMode>
        <MemoryRouter>
          <AssistantDrawer open onOpenChange={vi.fn()} />
        </MemoryRouter>
      </StrictMode>,
      dom.container
    );
    await flushMicrotasks();

    const starterBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && (el.textContent?.includes('Check kit install status') ?? false)
    )[0];
    await act(async () => {
      clickNode(starterBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dom.container.textContent).not.toContain('StrictMode chat');
    expect(dom.container.textContent).toContain('Existing chat');
    expect(dom.container.textContent).toContain('StrictMode stream failure');
    mounted.unmount();
  });

  it('handles two quick back-to-back deletes without stale-closure resurrection (#1 fails, #2 succeeds and vice versa)', async () => {
    const s1 = makeSummary('sess-1', 'First quick');
    const s2 = makeSummary('sess-2', 'Second quick');
    const s3 = makeSummary('sess-3', 'Third quick');
    const listSpy = vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1, s2, s3] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockImplementation((id) =>
      Promise.resolve(makeDetail(id, id === 'sess-1' ? 'First quick' : 'Second quick'))
    );

    const pending: Record<string, { resolve: () => void; reject: (e: Error) => void }> = {};
    vi.spyOn(assistantLib, 'deleteAssistantSession').mockImplementation(
      (id) =>
        new Promise<void>((resolve, reject) => {
          pending[id] = { resolve, reject };
        })
    );

    const selectAndDelete = async (title: string) => {
      const item = findNodes(
        dom.container,
        (el) =>
          el.tagName === 'DIV' &&
          (el.textContent?.includes(title) ?? false) &&
          (el.textContent?.includes('2026-11-30') ?? false)
      ).pop();
      act(() => {
        clickNode(item);
      });
      await flushMicrotasks();
      const delBtn = findNodes(
        dom.container,
        (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
      )[0];
      act(() => {
        clickNode(delBtn);
      });
    };

    // Case A: delete #1 fails, delete #2 succeeds -> #1 rolls back, #2 stays deleted
    const mountedA = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    await selectAndDelete('First quick');
    await selectAndDelete('Second quick');
    expect(dom.container.textContent).not.toContain('First quick');
    expect(dom.container.textContent).not.toContain('Second quick');
    expect(dom.container.textContent).toContain('Third quick');

    await act(async () => {
      pending['sess-1'].reject(new assistantLib.AssistantApiError('Delete 1 failed', 500));
      pending['sess-2'].resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dom.container.textContent).toContain('First quick');
    expect(dom.container.textContent).not.toContain('Second quick');
    expect(dom.container.textContent).toContain('Third quick');
    mountedA.unmount();

    // Case B: delete #1 succeeds, delete #2 fails -> #1 stays deleted, #2 rolls back
    listSpy.mockResolvedValue({ sessions: [s1, s2, s3] });
    const mountedB = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    await selectAndDelete('First quick');
    await selectAndDelete('Second quick');

    await act(async () => {
      pending['sess-1'].resolve();
      pending['sess-2'].reject(new assistantLib.AssistantApiError('Delete 2 failed', 500));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dom.container.textContent).not.toContain('First quick');
    expect(dom.container.textContent).toContain('Second quick');
    expect(dom.container.textContent).toContain('Third quick');
    mountedB.unmount();
  });

  it('O5: clears pendingDeletes in finally on both success and failure so re-created IDs are not stuck', async () => {
    const s1 = makeSummary('sess-1', 'Recreated chat');
    const s2 = makeSummary('sess-2', 'Other chat');
    const listSpy = vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1, s2] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockResolvedValue(makeDetail('sess-1', 'Recreated chat'));

    let rejectOrResolve!: { resolve: () => void; reject: (e: Error) => void };
    vi.spyOn(assistantLib, 'deleteAssistantSession').mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          rejectOrResolve = { resolve, reject };
        })
    );

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    const triggerDeleteSess1 = async () => {
      const item = findNodes(
        dom.container,
        (el) =>
          el.tagName === 'DIV' &&
          (el.textContent?.includes('Recreated chat') ?? false) &&
          (el.textContent?.includes('2026-11-30') ?? false)
      ).pop();
      act(() => {
        clickNode(item);
      });
      await flushMicrotasks();
      const delBtn = findNodes(
        dom.container,
        (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
      )[0];
      act(() => {
        clickNode(delBtn);
      });
    };

    const triggerRefreshViaReopen = async () => {
      mounted.rerender(
        <MemoryRouter>
          <AssistantDrawer open={false} onOpenChange={vi.fn()} />
        </MemoryRouter>
      );
      mounted.rerender(
        <MemoryRouter>
          <AssistantDrawer open={true} onOpenChange={vi.fn()} />
        </MemoryRouter>
      );
      await flushMicrotasks();
    };

    // Success path: delete sess-1, settle, then refresh returns sess-1 -> must NOT be filtered out
    await triggerDeleteSess1();
    await act(async () => {
      rejectOrResolve.resolve();
      await Promise.resolve();
    });
    await triggerRefreshViaReopen();
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(dom.container.textContent).toContain('Recreated chat');

    // Failure path: delete sess-1 fails, then refresh returns sess-1 -> must NOT be filtered out
    await triggerDeleteSess1();
    await act(async () => {
      rejectOrResolve.reject(new assistantLib.AssistantApiError('Delete failed', 500));
      await Promise.resolve();
    });
    await triggerRefreshViaReopen();
    expect(listSpy).toHaveBeenCalledTimes(3);
    expect(dom.container.textContent).toContain('Recreated chat');
    mounted.unmount();
  });

  it('O9: does not roll back committed session if stream rejects after done event', async () => {
    const s1 = makeSummary('sess-1', 'Existing chat');
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1] });
    vi.spyOn(assistantLib, 'streamAssistantChat').mockImplementation((params) => {
      params.onEvent({
        type: 'session',
        sessionId: 'sess-committed',
        title: 'Committed chat',
        createdAt: '2026-11-30T01:00:00Z',
        expiresAt: '2026-12-07T01:00:00Z',
      });
      params.onEvent({
        type: 'done',
        sessionId: 'sess-committed',
        message: { id: 'a1', role: 'assistant', text: 'Committed reply', createdAt: '2026-11-30T01:00:02Z' },
        usage: EMPTY_USAGE,
      });
      return Promise.reject(new assistantLib.AssistantApiError('Late trailing error', 500));
    });

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    const starterBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && (el.textContent?.includes('Check kit install status') ?? false)
    )[0];
    await act(async () => {
      clickNode(starterBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dom.container.textContent).toContain('Committed chat');
    expect(dom.container.textContent).toContain('Committed reply');
    mounted.unmount();
  });

  it('O9 (active selection rollback): restores active chat selection, title, delete button, and messages when active delete fails', async () => {
    const s1 = makeSummary('sess-1', 'Alpha chat');
    const s2 = makeSummary('sess-2', 'Beta active chat');
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1, s2] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockResolvedValue({
      ...makeDetail('sess-2', 'Beta active chat'),
      messages: [
        { id: 'u1', role: 'user', text: 'Unique active question', createdAt: '2026-11-30T00:00:00Z' },
        { id: 'a1', role: 'assistant', text: 'Unique active answer', createdAt: '2026-11-30T00:00:05Z' },
      ],
    });

    let rejectDelete!: (err: Error) => void;
    vi.spyOn(assistantLib, 'deleteAssistantSession').mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectDelete = reject;
        })
    );

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    // Select sess-2 as the currently active chat
    const sess2Item = findNodes(
      dom.container,
      (el) =>
        el.tagName === 'DIV' &&
        (el.textContent?.includes('Beta active chat') ?? false) &&
        (el.textContent?.includes('2026-11-30') ?? false)
    ).pop();
    act(() => {
      clickNode(sess2Item);
    });
    await flushMicrotasks();
    expect(dom.container.textContent).toContain('Unique active question');
    expect(dom.container.textContent).toContain('Unique active answer');

    // Trigger delete of the active chat
    const deleteBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
    )[0];
    expect(deleteBtn).toBeDefined();
    act(() => {
      clickNode(deleteBtn);
    });

    // While pending: active selection is cleared (Delete button gone, active messages gone)
    expect(
      findNodes(
        dom.container,
        (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
      )
    ).toHaveLength(0);
    expect(dom.container.textContent).not.toContain('Unique active question');
    expect(dom.container.textContent).not.toContain('Unique active answer');

    // Reject delete -> active chat selection (title, delete button, and messages) is restored
    await act(async () => {
      rejectDelete(new assistantLib.AssistantApiError('Delete failed', 500));
      await Promise.resolve();
    });

    expect(
      findNodes(
        dom.container,
        (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
      )
    ).toHaveLength(1);
    const historyTriggerBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && (el.textContent?.includes('Beta active chat') ?? false)
    )[0];
    expect(historyTriggerBtn).toBeDefined();
    expect(dom.container.textContent).toContain('Unique active question');
    expect(dom.container.textContent).toContain('Unique active answer');
    mounted.unmount();
  });

  it('S4: handleDeleteSession preserves concurrent session additions rather than reading a stale sessions closure', async () => {
    const s1 = makeSummary('sess-1', 'First chat');
    const s2 = makeSummary('sess-2', 'Concurrent chat');
    const listSpy = vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockResolvedValue(makeDetail('sess-1', 'First chat'));

    let rejectDelete!: (err: Error) => void;
    vi.spyOn(assistantLib, 'deleteAssistantSession').mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectDelete = reject;
        })
    );

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    // Select sess-1 and start deleting it (leave delete pending)
    const sess1Item = findNodes(
      dom.container,
      (el) =>
        el.tagName === 'DIV' &&
        (el.textContent?.includes('First chat') ?? false) &&
        (el.textContent?.includes('2026-11-30') ?? false)
    ).pop();
    act(() => {
      clickNode(sess1Item);
    });
    await flushMicrotasks();

    const deleteBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
    )[0];
    act(() => {
      clickNode(deleteBtn);
    });
    expect(dom.container.textContent).not.toContain('First chat');

    // While sess-1 delete is still pending, a refresh adds sess-2 to live sessions state
    listSpy.mockResolvedValue({ sessions: [s1, s2] });
    mounted.rerender(
      <MemoryRouter>
        <AssistantDrawer open={false} onOpenChange={vi.fn()} />
      </MemoryRouter>
    );
    mounted.rerender(
      <MemoryRouter>
        <AssistantDrawer open={true} onOpenChange={vi.fn()} />
      </MemoryRouter>
    );
    await flushMicrotasks();
    expect(dom.container.textContent).toContain('Concurrent chat');
    expect(dom.container.textContent).not.toContain('First chat');

    // Now sess-1 delete fails -> rollback must restore First chat WITHOUT clobbering Concurrent chat
    await act(async () => {
      rejectDelete(new assistantLib.AssistantApiError('Delete failed', 500));
      await Promise.resolve();
    });

    const text = dom.container.textContent ?? '';
    const listText = text.slice(text.indexOf('Recent sessions'));
    expect(listText).toContain('First chat');
    expect(listText).toContain('Concurrent chat');
    mounted.unmount();
  });
});
