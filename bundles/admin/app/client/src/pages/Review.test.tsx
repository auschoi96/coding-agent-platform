import type { ReactNode } from 'react';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '@/lib/test-dom';
import { ReviewDiffViewer } from '@/components/ReviewDiffViewer';
import { DEFAULT_REVIEW_QUEUE, type BlindReviewItem, type ReviewSittingResponse } from '../../../shared/review-types';

vi.mock('@databricks/appkit-ui/react', () => ({
  Alert: ({ children, className, ...rest }: { children?: ReactNode; className?: string; [k: string]: unknown }) => (
    <div className={className} {...rest}>
      {children}
    </div>
  ),
  AlertDescription: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  AlertTitle: ({ children, className }: { children?: ReactNode; className?: string }) => (
    <div className={className}>{children}</div>
  ),
  Button: ({
    children,
    onClick,
    disabled,
    variant,
    className,
    ...rest
  }: {
    children?: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
    variant?: string;
    className?: string;
    [k: string]: unknown;
  }) => (
    <button
      type="button"
      data-variant={variant ?? 'default'}
      disabled={disabled}
      onClick={onClick}
      className={className}
      {...rest}
    >
      {children}
    </button>
  ),
  Skeleton: ({ className }: { className?: string }) => <div data-testid="skeleton" className={className} />,
}));

import { ReviewPage } from './Review';

interface TestNode {
  tagName?: string;
  textContent?: string;
  childNodes?: unknown[];
  getAttribute?: (name: string) => string | null;
}

function findByTestId(node: unknown, id: string): TestNode | null {
  if (!node || typeof node !== 'object') return null;
  const el = node as TestNode;
  if (el.getAttribute?.('data-testid') === id) return el;
  for (const ch of el.childNodes ?? []) {
    const hit = findByTestId(ch, id);
    if (hit) return hit;
  }
  return null;
}

function clickNode(el: TestNode | null): void {
  expect(el).not.toBeNull();
  const entry = Object.entries(el as Record<string, unknown>).find(([k]) => k.startsWith('__reactProps$'));
  const props = entry?.[1] as { onClick?: () => void } | undefined;
  expect(typeof props?.onClick).toBe('function');
  act(() => {
    props!.onClick!();
  });
}

function makeSitting(items: BlindReviewItem[], overrides: Partial<ReviewSittingResponse> = {}): ReviewSittingResponse {
  return {
    sittingId: 'sit_test_001',
    queue: DEFAULT_REVIEW_QUEUE,
    suiteLabel: 'own work',
    question: {
      id: 'faithfulness_verdict',
      text: 'Does this change do what was asked, to your standard?',
    },
    items,
    pendingCount: items.length + 5,
    estimateMinutes: 15,
    estimateBasis: 'seeded',
    week: { done: 7, target: 30 },
    nextSampleNote: 'The next sample arrives after the next measurement.',
    ...overrides,
  };
}

function makeSampleItems(countNum = 5): BlindReviewItem[] {
  return Array.from({ length: countNum }, (_, idx) => ({
    itemId: `rev-item-${idx + 1}`,
    repo: `repo-${idx + 1}`,
    request: `Implement requirement #${idx + 1}\nwith clear error handling.`,
    change: {
      files: [
        {
          path: `src/file_${idx + 1}.py`,
          status: 'M',
          added: 3,
          removed: 1,
          binary: false,
          sizeBytes: 400,
          patch: '@@ -1,2 +1,4 @@\n-old_call()\n+new_call()\n+handle_err()',
          truncated: false,
          totalLines: 4,
        },
      ],
      totalChanged: 4,
      tooLarge: false,
      scrubbedLines: 0,
    },
  }));
}

async function flushAsync() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('ReviewPage & ReviewDiffViewer (spec §1–§7, §8.2 states)', () => {
  let dom: ReturnType<typeof installTestDom>;
  let keyListeners: Array<(e: KeyboardEvent) => void>;

  beforeEach(() => {
    dom = installTestDom();
    keyListeners = [];
    const origWin = globalThis.window;
    const origAdd = origWin.addEventListener?.bind(origWin);
    const origRemove = origWin.removeEventListener?.bind(origWin);
    Reflect.set(origWin, 'addEventListener', (t: string, cb: (e: KeyboardEvent) => void) => {
      if (t === 'keydown') keyListeners.push(cb);
      origAdd?.(t, cb as EventListener);
    });
    Reflect.set(origWin, 'removeEventListener', (t: string, cb: (e: KeyboardEvent) => void) => {
      if (t === 'keydown') {
        const i = keyListeners.indexOf(cb);
        if (i >= 0) keyListeners.splice(i, 1);
      }
      origRemove?.(t, cb as EventListener);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    dom.cleanup();
  });

  function dispatchKey(key: string, targetTag?: string) {
    const ev = new Event('keydown');
    Object.defineProperty(ev, 'key', { value: key });
    Object.defineProperty(ev, 'metaKey', { value: false });
    Object.defineProperty(ev, 'ctrlKey', { value: false });
    Object.defineProperty(ev, 'altKey', { value: false });
    Object.defineProperty(ev, 'target', { value: { tagName: targetTag ?? 'BODY' } });
    act(() => {
      for (const fn of [...keyListeners]) fn(ev as KeyboardEvent);
    });
  }

  it('completes a 5-item sitting via keyboard only (Y/N/U), enforces equal outline buttons, guards shortcuts in note input, and shows Done with no grader score', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T07:00:00Z'));

    const sitting = makeSitting(makeSampleItems(5));
    const postedAnswers: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url.startsWith('/api/cc/review/sitting')) {
          return Promise.resolve(
            new Response(JSON.stringify(sitting), { status: 200, headers: { 'Content-Type': 'application/json' } })
          );
        }
        if (url === '/api/cc/review/answer') {
          postedAnswers.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>);
          return Promise.resolve(
            new Response(JSON.stringify({ saved: true }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          );
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/review?queue=faithfulness-review']}>
        <ReviewPage />
      </MemoryRouter>,
      dom.container
    );

    // Loading state renders shaped skeletons, never "0 of 5"
    expect(findByTestId(dom.container, 'review-loading')).not.toBeNull();
    expect(dom.container.textContent).not.toContain('0 of 5');

    await flushAsync();

    // §2.1 Start screen
    expect(findByTestId(dom.container, 'review-start')).not.toBeNull();
    expect(dom.container.textContent).toContain('5 reviews, about 15 minutes');
    expect(dom.container.textContent).toContain('Seeded at about 3 minutes per review');
    expect(dom.container.textContent).toContain(
      "You'll see the request and the change. You won't see which setup made it or how it was graded."
    );
    expect(dom.container.textContent).toContain('This week: 7 of 30 done (team)');
    expect(findByTestId(dom.container, 'review-start-btn')?.getAttribute?.('data-variant')).toBe('default');

    // Start sitting
    clickNode(findByTestId(dom.container, 'review-start-btn'));
    expect(findByTestId(dom.container, 'review-progress-text')?.textContent).toBe('1 of 5');
    expect(findByTestId(dom.container, 'review-live-region')?.textContent).toBe('Item 1 of 5');

    // §2.2 Three equal outline buttons, none navy, none preselected
    for (const key of ['yes', 'no', 'unsure']) {
      const btn = findByTestId(dom.container, `review-answer-${key}`);
      expect(btn?.getAttribute?.('data-variant')).toBe('outline');
      expect(btn?.getAttribute?.('aria-pressed')).toBe('false');
    }

    // Typing 'y' inside note input MUST NOT submit an answer (§2.3)
    dispatchKey('y', 'INPUT');
    await flushAsync();
    expect(postedAnswers).toHaveLength(0);

    // '?' toggles shortcut legend
    dispatchKey('?');
    expect(findByTestId(dom.container, 'review-shortcuts-legend')).not.toBeNull();

    // Answer all 5 items using Y, N, U, Y, N keys only
    const keys = ['y', 'n', 'u', 'y', 'n'];
    for (let i = 0; i < keys.length; i += 1) {
      expect(findByTestId(dom.container, 'review-progress-text')?.textContent).toBe(`${i + 1} of 5`);
      dispatchKey(keys[i]);
      await flushAsync();
      expect(postedAnswers).toHaveLength(i + 1);
      act(() => {
        vi.advanceTimersByTime(160);
      });
    }

    expect(postedAnswers.map((a) => a.value)).toEqual(['yes', 'no', 'unsure', 'yes', 'no']);

    // §2.5 Done screen: no navy buttons, no agreement score, outline "Start another 5"
    expect(findByTestId(dom.container, 'review-done')).not.toBeNull();
    expect(findByTestId(dom.container, 'review-done-headline')?.textContent).toContain('Done: 5 reviewed in ');
    expect(findByTestId(dom.container, 'review-start-another')?.getAttribute?.('data-variant')).toBe('outline');
    expect(dom.container.textContent).not.toContain('agreed');

    mounted.unmount();
  });

  it('§4.3 save failure stays on item with Retry (no auto-advance), shows pause hint after 3 failures, and handles 409 already_answered cleanly', async () => {
    vi.useFakeTimers();
    const sitting = makeSitting(makeSampleItems(2));
    let answerMode: 'fail' | 'conflict' = 'fail';
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url.startsWith('/api/cc/review/sitting')) {
          return Promise.resolve(
            new Response(JSON.stringify(sitting), { status: 200, headers: { 'Content-Type': 'application/json' } })
          );
        }
        if (url === '/api/cc/review/answer') {
          if (answerMode === 'fail') {
            return Promise.resolve(new Response(JSON.stringify({ error: 'Down' }), { status: 502 }));
          }
          return Promise.resolve(new Response(JSON.stringify({ reason: 'already_answered' }), { status: 409 }));
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );

    const mounted = mountReact(
      <MemoryRouter initialEntries={['/review']}>
        <ReviewPage />
      </MemoryRouter>,
      dom.container
    );
    await flushAsync();
    clickNode(findByTestId(dom.container, 'review-start-btn'));

    // 3 consecutive failures stay on item 1 of 2 and show the pause hint
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt === 0) clickNode(findByTestId(dom.container, 'review-answer-yes'));
      else clickNode(findByTestId(dom.container, 'review-retry-save-btn'));
      await flushAsync();
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(findByTestId(dom.container, 'review-progress-text')?.textContent).toBe('1 of 2');
      expect(findByTestId(dom.container, 'review-save-error')?.textContent).toContain(
        "Not saved: the review service didn't answer"
      );
    }
    expect(findByTestId(dom.container, 'review-save-pause-hint')?.textContent).toContain(
      'Pause and come back later. Your earlier answers are saved.'
    );

    // 409 already_answered shows notice and advances to item 2 of 2 (never an error page)
    answerMode = 'conflict';
    clickNode(findByTestId(dom.container, 'review-retry-save-btn'));
    await flushAsync();
    expect(findByTestId(dom.container, 'review-inline-notice')?.textContent).toBe(
      'Someone else just answered this one'
    );
    act(() => {
      vi.advanceTimersByTime(160);
    });
    expect(findByTestId(dom.container, 'review-progress-text')?.textContent).toBe('2 of 2');

    mounted.unmount();
  });

  it('§4.2 / §8.2 renders Not-a-reviewer (no raw 403), Load error (Show details, no 0), Empty, and Unshowable too-large item with Skip', async () => {
    vi.useFakeTimers();

    // 1. Not a reviewer (403)
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ reason: 'not_reviewer', ask: 'admin@example.com' }), { status: 403 })
        )
      )
    );
    let mounted = mountReact(
      <MemoryRouter initialEntries={['/review']}>
        <ReviewPage />
      </MemoryRouter>,
      dom.container
    );
    await flushAsync();
    expect(findByTestId(dom.container, 'review-not-reviewer')?.textContent).toContain(
      "You aren't a reviewer for this kit. Ask admin@example.com to add you."
    );
    expect(dom.container.textContent).not.toContain('403');
    mounted.unmount();

    // 2. Load error (502)
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(JSON.stringify({ error: 'Warehouse unreachable' }), { status: 502 })))
    );
    mounted = mountReact(
      <MemoryRouter initialEntries={['/review']}>
        <ReviewPage />
      </MemoryRouter>,
      dom.container
    );
    await flushAsync();
    expect(findByTestId(dom.container, 'review-load-error')?.textContent).toContain("Couldn't load reviews");
    expect(findByTestId(dom.container, 'review-load-error')?.textContent).toContain('Show details');
    expect(findByTestId(dom.container, 'review-load-error')?.textContent).toContain('Retry');
    mounted.unmount();

    // 3. Empty
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(JSON.stringify(makeSitting([])), { status: 200 })))
    );
    mounted = mountReact(
      <MemoryRouter initialEntries={['/review']}>
        <ReviewPage />
      </MemoryRouter>,
      dom.container
    );
    await flushAsync();
    expect(findByTestId(dom.container, 'review-empty')?.textContent).toContain('Nothing to review right now.');
    expect(findByTestId(dom.container, 'review-empty')?.textContent).toContain(
      'The next sample arrives after the next measurement.'
    );
    mounted.unmount();

    // 4. Unshowable too-large item -> Skip posts /api/cc/review/skip (never Unsure)
    const bigItem: BlindReviewItem = {
      itemId: 'rev-big-1',
      repo: 'monorepo',
      request: 'Refactor entire module.',
      change: { files: [], totalChanged: 3400, tooLarge: true, scrubbedLines: 0 },
    };
    const skipBodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string, init?: RequestInit) => {
        if (url.startsWith('/api/cc/review/sitting')) {
          return Promise.resolve(new Response(JSON.stringify(makeSitting([bigItem])), { status: 200 }));
        }
        if (url === '/api/cc/review/skip') {
          skipBodies.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>);
          return Promise.resolve(new Response(JSON.stringify({ skipped: true }), { status: 200 }));
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      })
    );
    mounted = mountReact(
      <MemoryRouter initialEntries={['/review']}>
        <ReviewPage />
      </MemoryRouter>,
      dom.container
    );
    await flushAsync();
    clickNode(findByTestId(dom.container, 'review-start-btn'));
    expect(findByTestId(dom.container, 'review-unshowable-card')?.textContent).toContain(
      "This change can't be shown here (too large: 3,400 lines)."
    );
    clickNode(findByTestId(dom.container, 'review-skip-btn'));
    await flushAsync();
    expect(skipBodies).toHaveLength(1);
    expect(skipBodies[0]?.reason).toBe('too_large');
    mounted.unmount();
  });

  it('§2.4 ReviewDiffViewer uses neutral Blue/Oat tints (never green/red), collapses files beyond 5, caps at 400 lines with Show all, and displays binary size', () => {
    const longPatch = Array.from({ length: 420 }, (_, i) => `+line ${i + 1}`).join('\n');
    const files = [
      {
        path: 'src/long.py',
        status: 'M' as const,
        added: 420,
        removed: 0,
        binary: false,
        sizeBytes: 5000,
        patch: `@@ -1,0 +1,420 @@\n${longPatch}`,
        truncated: true,
        totalLines: 421,
      },
      {
        path: 'assets/logo.png',
        status: 'A' as const,
        added: 0,
        removed: 0,
        binary: true,
        sizeBytes: 18432,
        patch: '',
        truncated: false,
        totalLines: 0,
      },
      ...Array.from({ length: 4 }, (_, i) => ({
        path: `src/f${i + 3}.py`,
        status: 'M' as const,
        added: 1,
        removed: 1,
        binary: false,
        sizeBytes: 100,
        patch: '@@ -1,1 +1,1 @@\n-a\n+b',
        truncated: false,
        totalLines: 3,
      })),
    ];

    const html = renderToStaticMarkup(<ReviewDiffViewer files={files} totalChanged={428} />);
    // Neutral diff tints only: pale Blue (bg-info-subtle) and pale Oat (bg-muted/75); NEVER green or red
    expect(html).toContain('bg-info-subtle');
    expect(html).toContain('bg-muted/75');
    expect(html).not.toContain('bg-success');
    expect(html).not.toContain('bg-destructive');
    expect(html).not.toContain('bg-green');
    expect(html).not.toContain('bg-red');
    expect(html).toContain('Show all 421 lines');
    expect(html).toContain('binary file, 18 KB');
    // 6th file (index 5) collapsed by default
    expect(html).toContain('data-testid="review-diff-toggle-5"');
    expect(html).not.toContain('data-testid="review-diff-body-5"');
  });
});
