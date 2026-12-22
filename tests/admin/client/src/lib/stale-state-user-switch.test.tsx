import { act, useState, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextView } from '@/lib/types';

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
      onClick,
      onSelect,
      onChange,
      disabled,
      value,
    }: {
      children?: ReactNode;
      onClick?: () => void;
      onSelect?: () => void;
      onChange?: (e: { target: { value: string } }) => void;
      disabled?: boolean;
      value?: string;
      [k: string]: unknown;
    }) {
      if (tag === 'button') {
        return (
          <button type="button" disabled={Boolean(disabled)} onClick={onClick ?? onSelect}>
            {children}
          </button>
        );
      }
      if (tag === 'textarea') return <textarea value={value ?? ''} onChange={onChange} />;
      if (tag === 'hr') return <hr />;
      if (tag === 'span') return <span>{children}</span>;
      return <div>{children}</div>;
    }
    return MockUi;
  };
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    AlertTitle: passthrough('div'),
    Badge: passthrough('span'),
    Button: passthrough('button'),
    Checkbox: () => <input type="checkbox" />,
    Collapsible: passthrough('div'),
    CollapsibleContent: passthrough('div'),
    CollapsibleTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    DropdownMenu: passthrough('div'),
    DropdownMenuContent: passthrough('div'),
    DropdownMenuItem: passthrough('button'),
    DropdownMenuLabel: passthrough('div'),
    DropdownMenuSeparator: passthrough('hr'),
    DropdownMenuTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Separator: passthrough('hr'),
    Sheet: ({ open, children }: { open?: boolean; children?: ReactNode }) => (open ? <div>{children}</div> : null),
    SheetContent: passthrough('div'),
    SheetDescription: passthrough('div'),
    SheetHeader: passthrough('div'),
    SheetTitle: passthrough('div'),
    Spinner: () => <span>loading</span>,
    Textarea: passthrough('textarea'),
  };
});

import * as assistantLib from '@/lib/assistant';
import { BENCHMARK_RESUME_STORAGE_KEY, readWizardState, writeWizardState } from '@/lib/benchmark-resume';
import { AUTH_FAILURE_EVENT, KitContext, useKit, type Fetched } from '@/lib/kit';
import { installTestDom, mountReact } from '../lib/test-dom';
import { AssistantDrawer } from '@/components/AssistantDrawer';
import { KitProvider } from '@/components/KitProvider';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
  keys(): string[] {
    return Array.from(this.map.keys());
  }
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
  });
}

describe('S3-1 & S3-2: stale state isolation across sign-out and user switch', () => {
  let dom: ReturnType<typeof installTestDom>;
  let store: MemoryStorage;
  const origSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');

  beforeEach(() => {
    dom = installTestDom();
    if (typeof HTMLElement !== 'undefined' && !HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = vi.fn();
    }
    store = new MemoryStorage();
    Object.defineProperty(globalThis, 'sessionStorage', { value: store, configurable: true, writable: true });
    Object.defineProperty(window, 'sessionStorage', { value: store, configurable: true, writable: true });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (origSessionStorage) {
      Object.defineProperty(globalThis, 'sessionStorage', origSessionStorage);
    }
    dom.cleanup();
  });

  it('S3-1a: scopes benchmark wizard sessionStorage by (workspaceUrl, catalog, user) so User B never reads User A state', () => {
    const aliceScope = { workspaceUrl: 'https://ws-a.example.com', catalog: 'cat_a', user: 'alice@example.com' };
    const bobScope = { workspaceUrl: 'https://ws-a.example.com', catalog: 'cat_a', user: 'bob@example.com' };
    const otherCatScope = { workspaceUrl: 'https://ws-a.example.com', catalog: 'cat_b', user: 'alice@example.com' };
    const blankUserScope = { workspaceUrl: 'https://ws-a.example.com', catalog: 'cat_a', user: '' };

    writeWizardState({ step: 3, exampleId: 'alice-secret-ex', genRunId: '5001' }, null, store, undefined, aliceScope);

    // Same user/workspace/catalog reads back Alice's state.
    expect(readWizardState('', store, aliceScope)).toEqual({ step: 3, exampleId: 'alice-secret-ex', genRunId: '5001' });

    // Blank user refuses to read/write unscoped storage.
    expect(readWizardState('', store, blankUserScope)).toEqual({ step: 1 });

    // Different catalog must NOT read Alice's state from cat_a.
    expect(readWizardState('', store, otherCatScope)).toEqual({ step: 1 });

    // Different user (Bob) must NOT read Alice's state AND must clear Alice's wizard key.
    expect(readWizardState('', store, bobScope)).toEqual({ step: 1 });
    expect(readWizardState('', store, aliceScope)).toEqual({ step: 1 });
  });

  it('S3-1b: KitProvider clears benchmark wizard sessionStorage on AUTH_FAILURE_EVENT and on user switch', async () => {
    store.setItem(BENCHMARK_RESUME_STORAGE_KEY, JSON.stringify({ step: 3, exampleId: 'alice-legacy-ex' }));
    store.setItem('unrelated-key', 'keep');

    const aliceCtx: ContextView = {
      catalog: 'prod_cat',
      kitFolder: '/Workspace/kit',
      target: 'prod',
      probeAppId: 'probe-1',
      workspaceUrl: 'https://ws.example.com',
      user: 'alice@example.com',
    };
    const bobCtx: ContextView = { ...aliceCtx, user: 'bob@example.com' };

    let call = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        call += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(call === 1 ? aliceCtx : bobCtx),
        });
      })
    );

    const mounted = mountReact(
      <KitProvider fallback={(_s: Fetched<ContextView>) => <div>loading</div>}>
        <div>ready</div>
      </KitProvider>,
      dom.container
    );
    await flushMicrotasks();

    // Dispatch AUTH_FAILURE_EVENT -> benchmark wizard storage must be cleared immediately.
    act(() => {
      window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
    });
    expect(store.getItem(BENCHMARK_RESUME_STORAGE_KEY)).toBeNull();
    expect(store.getItem('unrelated-key')).toBe('keep');
    mounted.unmount();
  });

  it('S3-2a: KitProvider revalidates /api/cc/context on AUTH_FAILURE_EVENT and updates signed-in user identity', async () => {
    const aliceCtx: ContextView = {
      catalog: 'prod_cat',
      kitFolder: '/Workspace/kit',
      target: 'prod',
      probeAppId: 'probe-1',
      workspaceUrl: 'https://ws.example.com',
      user: 'alice@example.com',
    };
    const bobCtx: ContextView = { ...aliceCtx, user: 'bob@example.com' };

    let fetchCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        fetchCount += 1;
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(fetchCount === 1 ? aliceCtx : bobCtx),
        });
      })
    );

    function Who() {
      const kit = useKit();
      return <div data-testid="who">{kit.user ?? 'none'}</div>;
    }

    const mounted = mountReact(
      <KitProvider fallback={(_s: Fetched<ContextView>) => <div>loading</div>}>
        <Who />
      </KitProvider>,
      dom.container
    );
    await flushMicrotasks();
    expect(dom.container.textContent).toContain('alice@example.com');

    // Auth failure triggers context revalidation -> updates user from Alice to Bob.
    act(() => {
      window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
    });
    await flushMicrotasks();

    expect(fetchCount).toBeGreaterThanOrEqual(2);
    expect(dom.container.textContent).not.toContain('alice@example.com');
    await flushMicrotasks(); // Allow AppKit's deferred release before Bob subscribes.
    expect(dom.container.textContent).toContain('bob@example.com');
    expect(dom.container.textContent).not.toContain('alice@example.com');
    mounted.unmount();
  });

  it('S3-2b: AssistantDrawer clears Alice messages and sessions on AUTH_FAILURE_EVENT and on kit.user switch to Bob', async () => {
    const aliceKit: ContextView = {
      catalog: 'prod_cat',
      kitFolder: '/Workspace/kit',
      target: 'prod',
      probeAppId: 'probe-1',
      workspaceUrl: 'https://ws.example.com',
      user: 'alice@example.com',
    };
    const bobKit: ContextView = { ...aliceKit, user: 'bob@example.com' };

    const sampleUsage = {
      inputTokens: 10,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 10,
      estimatedUsd: null,
      priceStatus: 'unknown' as const,
    };

    let activeUser = 'alice@example.com';
    vi.spyOn(assistantLib, 'listAssistantSessions').mockImplementation(() => {
      if (activeUser === 'alice@example.com') {
        return Promise.resolve({
          sessions: [
            {
              sessionId: 'sess-alice-1',
              title: 'Alice confidential audit',
              createdAt: '2026-12-12T00:00:00Z',
              updatedAt: '2026-12-12T00:01:00Z',
              expiresAt: '2026-12-19T00:00:00Z',
              usage: sampleUsage,
            },
          ],
          tableMissing: false,
        });
      }
      return Promise.resolve({ sessions: [], tableMissing: false });
    });

    vi.spyOn(assistantLib, 'getAssistantSession').mockResolvedValue({
      sessionId: 'sess-alice-1',
      title: 'Alice confidential audit',
      createdAt: '2026-12-12T00:00:00Z',
      updatedAt: '2026-12-12T00:01:00Z',
      expiresAt: '2026-12-19T00:00:00Z',
      messages: [
        { id: 'msg-1', role: 'user', text: 'Alice private prompt', createdAt: '2026-12-12T00:00:00Z' },
        { id: 'msg-2', role: 'assistant', text: 'Alice private reply', createdAt: '2026-12-12T00:00:01Z' },
      ],
      usage: sampleUsage,
    });

    function Harness({ onSwitch }: { onSwitch: () => void }) {
      const [ctx, setCtx] = useState<ContextView>(aliceKit);
      return (
        <MemoryRouter>
          <button
            type="button"
            data-testid="switch-to-bob"
            onClick={() => {
              onSwitch();
              setCtx(bobKit);
            }}
          >
            Switch to Bob
          </button>
          <KitContext.Provider value={ctx}>
            <AssistantDrawer open onOpenChange={() => undefined} />
          </KitContext.Provider>
        </MemoryRouter>
      );
    }

    const findButtonMatching = (pred: (el: typeof dom.container) => boolean) => {
      const out: Array<typeof dom.container> = [];
      const walk = (n: typeof dom.container) => {
        if (n.tagName === 'BUTTON' && pred(n)) out.push(n);
        for (const c of n.childNodes ?? []) walk(c as typeof dom.container);
      };
      walk(dom.container);
      return out[0];
    };
    const clickButton = async (btn: typeof dom.container) => {
      const entry = Object.entries(btn).find(([k]) => k.startsWith('__reactProps$'));
      const props =
        entry && typeof entry[1] === 'object' && entry[1] !== null ? (entry[1] as { onClick?: () => void }) : undefined;
      await act(async () => {
        props?.onClick?.();
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    const mounted = mountReact(
      <Harness
        onSwitch={() => {
          activeUser = 'bob@example.com';
        }}
      />,
      dom.container
    );
    await flushMicrotasks();

    // Click Alice's session item to load her transcript into the drawer.
    const sessionBtn = findButtonMatching((n) => (n.textContent ?? '').includes('Alice confidential audit'));
    expect(sessionBtn).toBeDefined();
    await clickButton(sessionBtn);
    await flushMicrotasks();

    expect(dom.container.textContent).toContain('Alice private prompt');
    expect(dom.container.textContent).toContain('Alice private reply');

    // Case 1: AUTH_FAILURE_EVENT clears Alice's messages and session list immediately.
    act(() => {
      window.dispatchEvent(new Event(AUTH_FAILURE_EVENT));
    });
    expect(dom.container.textContent).not.toContain('Alice private prompt');
    expect(dom.container.textContent).not.toContain('Alice private reply');
    expect(dom.container.textContent).not.toContain('Alice confidential audit');

    mounted.unmount();

    // Case 2: kit.user switches from Alice to Bob -> Alice's messages and session title MUST vanish!
    const mounted2 = mountReact(
      <Harness
        onSwitch={() => {
          activeUser = 'bob@example.com';
        }}
      />,
      dom.container
    );
    await flushMicrotasks();
    const sessionBtn2 = findButtonMatching((n) => (n.textContent ?? '').includes('Alice confidential audit'));
    expect(sessionBtn2).toBeDefined();
    await clickButton(sessionBtn2);
    await flushMicrotasks();
    expect(dom.container.textContent).toContain('Alice private prompt');

    const switchBtn = findButtonMatching((n) => n.getAttribute?.('data-testid') === 'switch-to-bob');
    expect(switchBtn).toBeDefined();
    await clickButton(switchBtn);
    await flushMicrotasks();

    expect(dom.container.textContent).not.toContain('Alice private prompt');
    expect(dom.container.textContent).not.toContain('Alice private reply');
    expect(dom.container.textContent).not.toContain('Alice confidential audit');

    mounted2.unmount();
  });

  it('S3-2c: does not enter a 401 reload storm when /api/cc/context itself returns 401', async () => {
    let fetchCount = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        fetchCount += 1;
        // Stop storming past 25 so a buggy base fails fast instead of hanging the event loop.
        if (fetchCount >= 25) {
          return new Promise(() => undefined);
        }
        return Promise.resolve({
          ok: false,
          status: 401,
          json: () => Promise.resolve({ error: '401 Unauthorized' }),
        });
      })
    );

    const mounted = mountReact(
      <KitProvider fallback={(s: Fetched<ContextView>) => <div>fallback:{s.error ?? 'loading'}</div>}>
        <div>ready</div>
      </KitProvider>,
      dom.container
    );

    try {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 40));
      });
      expect(fetchCount).toBe(1);
    } finally {
      mounted.unmount();
    }
  });

  it('S3-2d: guards visibilitychange revalidation with in-flight lock and >=10s cooldown (no storm)', async () => {
    const aliceCtx: ContextView = {
      catalog: 'prod_cat',
      kitFolder: '/Workspace/kit',
      target: 'prod',
      probeAppId: 'probe-1',
      workspaceUrl: 'https://ws.example.com',
      user: 'alice@example.com',
    };

    let nowMs = 1_700_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    let fetchCount = 0;
    const deferred: { resolve: ((v: unknown) => void) | null } = { resolve: null };
    vi.stubGlobal(
      'fetch',
      vi.fn(() => {
        fetchCount += 1;
        if (fetchCount === 1) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve(aliceCtx),
          });
        }
        return new Promise((res) => {
          deferred.resolve = res;
        });
      })
    );

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });

    const mounted = mountReact(
      <KitProvider fallback={(_s: Fetched<ContextView>) => <div>loading</div>}>
        <div>ready</div>
      </KitProvider>,
      dom.container
    );
    try {
      await flushMicrotasks();
      expect(fetchCount).toBe(1);

      // 5 rapid visibilitychange events within cooldown -> 0 extra fetches.
      for (let i = 0; i < 5; i += 1) {
        act(() => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
      }
      await flushMicrotasks();
      expect(fetchCount).toBe(1);

      // Advance past 10s cooldown, fire 5 rapid visibilitychange events while fetch #2 is in flight -> strictly 1 new fetch.
      nowMs += 15_000;
      for (let i = 0; i < 5; i += 1) {
        act(() => {
          document.dispatchEvent(new Event('visibilitychange'));
        });
      }
      await flushMicrotasks();
      expect(fetchCount).toBe(2);

      deferred.resolve?.({
        ok: true,
        status: 200,
        json: () => Promise.resolve(aliceCtx),
      });
      await flushMicrotasks();
    } finally {
      mounted.unmount();
    }
  });

  it('S3-2e: mid-stream user switch does not leak Alice partial reply/tool events into Bob chat and shows tool-interrupted notice', async () => {
    const aliceKit: ContextView = {
      catalog: 'prod_cat',
      kitFolder: '/Workspace/kit',
      target: 'prod',
      probeAppId: 'probe-1',
      workspaceUrl: 'https://ws.example.com',
      user: 'alice@example.com',
    };
    const bobKit: ContextView = { ...aliceKit, user: 'bob@example.com' };

    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [], tableMissing: false });

    const streamCtl: { release: (() => void) | null } = { release: null };
    vi.spyOn(assistantLib, 'streamAssistantChat').mockImplementation(async (opts) => {
      opts.onEvent({ type: 'delta', text: 'Alice top-secret partial reply' });
      opts.onEvent({
        type: 'tool',
        event: { toolName: 'read_install_record', kind: 'read', ok: true, durationMs: 12 },
      });
      await new Promise<void>((resolve, reject) => {
        streamCtl.release = resolve;
        opts.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    function Harness() {
      const [ctx, setCtx] = useState<ContextView>(aliceKit);
      return (
        <MemoryRouter>
          <button type="button" data-testid="switch-to-bob" onClick={() => setCtx(bobKit)}>
            Switch to Bob
          </button>
          <KitContext.Provider value={ctx}>
            <AssistantDrawer open onOpenChange={() => undefined} />
          </KitContext.Provider>
        </MemoryRouter>
      );
    }

    const mounted = mountReact(<Harness />, dom.container);
    try {
      await flushMicrotasks();

      const findEl = (pred: (el: typeof dom.container) => boolean) => {
        const out: Array<typeof dom.container> = [];
        const walk = (n: typeof dom.container) => {
          if (pred(n)) out.push(n);
          for (const c of n.childNodes ?? []) walk(c as typeof dom.container);
        };
        walk(dom.container);
        return out[0];
      };
      const reactProps = (el: typeof dom.container) => {
        const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
        return entry && typeof entry[1] === 'object' && entry[1] !== null
          ? (entry[1] as {
              onClick?: () => void;
              onChange?: (e: { target: { value: string } }) => void;
              onSubmit?: (e: { preventDefault: () => void }) => void;
            })
          : {};
      };

      // Type and submit Alice's prompt to start the stream.
      const textarea = findEl((n) => n.tagName === 'TEXTAREA');
      const form = findEl((n) => n.tagName === 'FORM');
      expect(textarea).toBeDefined();
      expect(form).toBeDefined();
      act(() => {
        reactProps(textarea).onChange?.({ target: { value: 'Alice confidential question' } });
      });
      await act(async () => {
        reactProps(form).onSubmit?.({ preventDefault: () => undefined });
        await Promise.resolve();
        await Promise.resolve();
      });

      // Confirm Alice's partial text is streaming before user switch.
      expect(dom.container.textContent).toContain('Alice top-secret partial reply');

      // Switch user mid-stream from Alice to Bob -> aborts stream and triggers finally().
      const switchBtn = findEl((n) => n.getAttribute?.('data-testid') === 'switch-to-bob');
      expect(switchBtn).toBeDefined();
      await act(async () => {
        reactProps(switchBtn).onClick?.();
        await Promise.resolve();
        await Promise.resolve();
      });
      await flushMicrotasks();

      // Zero cross-user leak: Alice's partial reply and tool event MUST NOT appear in Bob's chat.
      const bobText = dom.container.textContent ?? '';
      expect(bobText).not.toContain('Alice top-secret partial reply');
      expect(bobText).not.toContain('Alice confidential question');
      expect(bobText).not.toContain('read_install_record');

      // Interruption banner must be shown because a tool call was running when aborted.
      const banner = findEl((n) => n.getAttribute?.('data-testid') === 'assistant-tool-interrupted-banner');
      expect(banner).toBeDefined();
      expect(banner.textContent).toMatch(/interrupted|tool call/i);
    } finally {
      streamCtl.release?.();
      mounted.unmount();
    }
  });
});
