import { act, type ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../lib/test-dom';
import {
  DEFAULT_QUESTION_PROMPT,
  HIDDEN_CONFIG_FILE_LABEL,
  REVIEW_ANSWER_ACTION,
  REVIEW_SKIP_ACTION,
  type ReviewSittingResponse,
} from '@app/shared/review-types';
import { REVIEW_ANSWER_BUTTON_CLASS, ReviewPage, classifyUnshowableItem } from '@/pages/Review';

interface TestNode {
  nodeType?: number;
  childNodes?: TestNode[];
  textContent?: string;
  getAttribute?: (name: string) => string | null;
}

function findByTestId(root: TestNode, testId: string): TestNode | null {
  if (root.getAttribute?.('data-testid') === testId) return root;
  for (const child of root.childNodes ?? []) {
    const found = findByTestId(child, testId);
    if (found) return found;
  }
  return null;
}

function clickNode(node: TestNode | null): void {
  if (!node) throw new Error('clickNode: target node was null');
  const entry = Object.entries(node).find(([k]) => k.startsWith('__reactProps$'));
  const props = entry?.[1] as { onClick?: () => void } | undefined;
  if (!props?.onClick) throw new Error('clickNode: node has no React onClick handler');
  act(() => {
    props.onClick?.();
  });
}

vi.mock('@databricks/appkit-ui/react', async () => {
  const { forwardRef } = await import('react');
  const Button = forwardRef<
    HTMLButtonElement,
    {
      children?: ReactNode;
      variant?: string;
      size?: string;
      type?: 'button' | 'submit' | 'reset';
      disabled?: boolean;
      className?: string;
      onClick?: () => void;
      'aria-pressed'?: boolean;
      'data-testid'?: string;
      'data-review-option'?: string;
    }
  >(function MockButton({ children, variant, size, ...rest }, ref) {
    return (
      <button
        ref={ref}
        type={rest.type ?? 'button'}
        disabled={Boolean(rest.disabled)}
        data-variant={variant}
        data-size={size}
        data-testid={rest['data-testid']}
        data-review-option={rest['data-review-option']}
        aria-pressed={rest['aria-pressed']}
        className={rest.className}
        onClick={rest.onClick}
      >
        {children}
      </button>
    );
  });
  return {
    Alert: ({ children, ...rest }: { children?: ReactNode; role?: string; 'data-testid'?: string }) => (
      <div role={rest.role} data-testid={rest['data-testid']}>
        {children}
      </div>
    ),
    AlertTitle: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    AlertDescription: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
    Button,
    Skeleton: ({ className }: { className?: string }) => <div data-testid="skeleton" className={className} />,
  };
});

function makeSitting(overrides: Partial<ReviewSittingResponse> = {}): ReviewSittingResponse {
  return {
    sittingId: 'sit_test_001',
    queue: 'faithfulness-review',
    suiteLabel: 'own work',
    question: {
      id: 'faithfulness_verdict',
      text: DEFAULT_QUESTION_PROMPT,
    },
    items: [
      {
        itemId: 'rev-111',
        repo: 'sample-repo',
        request: 'Add retry with backoff to uploader',
        change: {
          files: [
            {
              path: 'src/uploader.py',
              status: 'M',
              added: 12,
              removed: 2,
              binary: false,
              sizeBytes: 420,
              patch: '@@ -1,2 +1,4 @@\n def upload():\n+    for attempt in range(5):\n+        pass',
              truncated: false,
              totalLines: 4,
            },
            {
              path: HIDDEN_CONFIG_FILE_LABEL,
              status: 'A',
              added: 5,
              removed: 0,
              binary: false,
              sizeBytes: 0,
              patch: '',
              truncated: false,
              totalLines: 0,
            },
          ],
          totalChanged: 19,
          tooLarge: false,
          scrubbedLines: 1,
        },
      },
      {
        itemId: 'rev-222',
        repo: 'sample-repo',
        request: 'Fix pagination off-by-one error',
        change: {
          files: [
            {
              path: 'src/page.py',
              status: 'M',
              added: 1,
              removed: 1,
              binary: false,
              sizeBytes: 120,
              patch: '@@ -5,2 +5,2 @@\n-return offset\n+return offset + 1',
              truncated: false,
              totalLines: 3,
            },
          ],
          totalChanged: 2,
          tooLarge: false,
          scrubbedLines: 0,
        },
      },
      {
        itemId: 'rev-333',
        repo: 'sample-repo',
        request: 'Handle empty CSV header gracefully',
        change: {
          files: [
            {
              path: 'src/csv.py',
              status: 'M',
              added: 2,
              removed: 0,
              binary: false,
              sizeBytes: 110,
              patch: '@@ -1,1 +1,3 @@\n+if not rows:\n+    return []',
              truncated: false,
              totalLines: 3,
            },
          ],
          totalChanged: 2,
          tooLarge: false,
          scrubbedLines: 0,
        },
      },
    ],
    estimateMinutes: 15,
    estimateBasis: 'seeded',
    week: { done: 7, target: 30 },
    pendingCount: 8,
    ...overrides,
  };
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function makeJsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function dispatchKey(
  key: string,
  opts: { code?: string; repeat?: boolean; targetTag?: string; metaKey?: boolean; ctrlKey?: boolean } = {}
) {
  const ev = new Event('keydown', { cancelable: true }) as KeyboardEvent;
  Object.defineProperty(ev, 'key', { value: key });
  Object.defineProperty(ev, 'code', { value: opts.code ?? '' });
  Object.defineProperty(ev, 'repeat', { value: Boolean(opts.repeat) });
  Object.defineProperty(ev, 'metaKey', { value: Boolean(opts.metaKey) });
  Object.defineProperty(ev, 'ctrlKey', { value: Boolean(opts.ctrlKey) });
  Object.defineProperty(ev, 'altKey', { value: false });
  Object.defineProperty(ev, 'target', { value: { tagName: opts.targetTag ?? 'BODY' } });
  act(() => {
    window.dispatchEvent(ev);
  });
}

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function findAllByAttr(root: TestNode, attr: string, value: string): TestNode[] {
  const out: TestNode[] = [];
  const walk = (n: TestNode) => {
    if (n.getAttribute?.(attr) === value) out.push(n);
    for (const c of n.childNodes ?? []) walk(c);
  };
  walk(root);
  return out;
}

describe('ReviewPage (4-level scale, K1, S2, S3, S4, §4.2, §4.3, §5)', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('K1 + full keyboard-only 4-level flow: focuses Start on load, 1 saves immediately, 2-4 open optional reasons (a-f) & save on Enter/repeat-digit, U saves immediately, equal button styles, zero cutoff hints, S4 Done focus + live region', async () => {
    const sitting = makeSitting();
    const postedBodies: Array<Record<string, unknown>> = [];
    const postedHeaders: Array<Record<string, string>> = [];

    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input);
      if (url.startsWith('/api/cc/review/sitting')) {
        return Promise.resolve(makeJsonResponse(200, sitting));
      }
      if (url === '/api/cc/review/answer') {
        const raw = typeof init?.body === 'string' ? init.body : '{}';
        postedBodies.push(JSON.parse(raw) as Record<string, unknown>);
        postedHeaders.push((init?.headers ?? {}) as Record<string, string>);
        return Promise.resolve(makeJsonResponse(200, { saved: true }));
      }
      return Promise.resolve(makeJsonResponse(404, { error: 'not found' }));
    }) as typeof fetch;

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter initialEntries={['/review?queue=faithfulness-review']}>
        <ReviewPage />
      </MemoryRouter>,
      dom.container
    );

    try {
      await flushMicrotasks();

      // Start screen: K1 Start button is focused immediately on load!
      expect(findByTestId(dom.container, 'review-start')).not.toBeNull();
      const startBtn = findByTestId(dom.container, 'review-start-btn');
      expect(dom.document.activeElement).toBe(startBtn);
      expect(dom.container.textContent).toContain('Would you accept each change?');
      expect(dom.container.textContent).toContain('3 reviews, about 15 minutes');
      expect(dom.container.textContent).toContain('This week: 7 of 30 done (team)');
      // 4c S1 (10:13Z): never print <...> placeholder text or admin-role blinding hints on the reviewer Start screen
      expect(dom.container.textContent).not.toContain('<');
      expect(dom.container.textContent).not.toContain('eval readers');
      expect(dom.container.textContent).not.toContain('secret owner');

      // Start sitting
      clickNode(startBtn);
      await flushMicrotasks();

      // S6: Request heading is sentence-case "Request", never uppercase
      const reqHeading = findByTestId(dom.container, 'review-request-heading');
      expect(reqHeading?.textContent).toBe('Request');
      expect(reqHeading?.getAttribute?.('class') ?? '').not.toContain('uppercase');

      // Hidden harness config file renders cleanly without making item unshowable
      expect(dom.container.textContent).toContain(HIDDEN_CONFIG_FILE_LABEL);

      // §5 / §7: All 5 answer buttons are equal outline buttons with identical base styles, zero navy, zero cutoff hints
      const optionButtons = findAllByAttr(dom.container, 'data-review-option', 'true');
      expect(optionButtons).toHaveLength(5);
      for (const btn of optionButtons) {
        expect(btn.getAttribute?.('data-variant')).toBe('outline');
        expect(btn.getAttribute?.('aria-pressed')).toBe('false');
        expect(btn.getAttribute?.('class') ?? '').toContain(REVIEW_ANSWER_BUTTON_CLASS);
      }
      expect(dom.container.textContent).not.toMatch(/\bstrict\b|\bcutoff\b|counts as yes/i);
      expect(findByTestId(dom.container, 'review-reason-row')).toBeNull();

      // Item 1: press `1` -> saves `as_is` in one keystroke with NO reasons key
      dispatchKey('1', { code: 'Digit1' });
      // S2: held repeat key right after MUST NOT send a second POST
      dispatchKey('1', { code: 'Digit1', repeat: true });
      await flushMicrotasks();
      expect(postedBodies).toHaveLength(1);
      expect(postedBodies[0]).toMatchObject({ itemId: 'rev-111', value: 'as_is' });
      expect(postedBodies[0]).not.toHaveProperty('reasons');
      expect(postedHeaders[0]).toMatchObject({
        'Content-Type': 'application/json',
        'X-CC-Action': REVIEW_ANSWER_ACTION,
      });

      // Advance after 150ms
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(findByTestId(dom.container, 'review-progress-text')?.textContent).toBe('2 of 3');

      // Item 2: press `2` (small_fixes) -> opens reason row, NOTHING saved yet!
      dispatchKey('2', { code: 'Digit2' });
      await flushMicrotasks();
      expect(postedBodies).toHaveLength(1);
      expect(findByTestId(dom.container, 'review-reason-row')).not.toBeNull();
      expect(dom.container.textContent).toContain('Reasons (optional)');
      expect(dom.container.textContent).not.toContain('Why?');

      // Toggle reasons `a` (wrong_behavior) and `d` (ignores_standards)
      dispatchKey('a');
      dispatchKey('d');
      // Switch to `3` (rework) -> reasons kept, still unsaved
      dispatchKey('3', { code: 'Digit3' });
      expect(postedBodies).toHaveLength(1);

      // Press `Enter` -> saves `rework` with both toggled reasons
      dispatchKey('Enter');
      await flushMicrotasks();
      expect(postedBodies).toHaveLength(2);
      expect(postedBodies[1]).toMatchObject({
        itemId: 'rev-222',
        value: 'rework',
        reasons: ['wrong_behavior', 'ignores_standards'],
      });

      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(findByTestId(dom.container, 'review-progress-text')?.textContent).toBe('3 of 3');

      // Item 3: press `U` -> saves `unsure` in one keystroke
      dispatchKey('u');
      await flushMicrotasks();
      expect(postedBodies).toHaveLength(3);
      expect(postedBodies[2]).toMatchObject({ itemId: 'rev-333', value: 'unsure' });
      expect(postedBodies[2]).not.toHaveProperty('reasons');

      act(() => {
        vi.advanceTimersByTime(200);
      });

      // Done screen: S4 focus moves to Done headline (not <body>) and live region announces Done
      expect(findByTestId(dom.container, 'review-done')).not.toBeNull();
      const doneHeading = findByTestId(dom.container, 'review-done-headline');
      expect(dom.document.activeElement).toBe(doneHeading);
      expect(doneHeading?.textContent).toContain('Done: 3 reviewed');
      expect(findByTestId(dom.container, 'review-live-region')?.textContent).toContain('Done: 3 reviewed');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('S3: keeps 409 notice readable (>150ms) and ends an all-409 sitting with honest copy (never "Done: 0 reviewed")', async () => {
    const sitting = makeSitting({ items: [makeSitting().items[0]], pendingCount: 1 });
    globalThis.fetch = vi.fn((input: RequestInfo | URL) => {
      if (requestUrl(input).startsWith('/api/cc/review/sitting'))
        return Promise.resolve(makeJsonResponse(200, sitting));
      return Promise.resolve(makeJsonResponse(409, { reason: 'already_answered' }));
    }) as typeof fetch;

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter initialEntries={['/review']}>
        <ReviewPage />
      </MemoryRouter>,
      dom.container
    );

    try {
      await flushMicrotasks();
      clickNode(findByTestId(dom.container, 'review-start-btn'));
      await flushMicrotasks();

      dispatchKey('1', { code: 'Digit1' });
      await flushMicrotasks();

      // Notice is STILL readable well past 150ms (at 500ms)
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(findByTestId(dom.container, 'review-inline-notice')?.textContent).toContain(
        'Someone else just answered this one'
      );

      // Advances after readable delay (1800ms)
      act(() => {
        vi.advanceTimersByTime(1400);
      });

      const doneHeading = findByTestId(dom.container, 'review-done-headline');
      expect(doneHeading?.textContent).toBe('Others answered these first. Nothing from this sitting was needed.');
      expect(dom.container.textContent).not.toContain('Done: 0 reviewed');
      expect(findByTestId(dom.container, 'review-done-subline')).toBeNull();
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('S4 + §4.3: stays on item on save failure, focuses Retry (never <body>), shows pause hint after 3 failures, and saves unsaved 2-4 choice when leaving via Pause', async () => {
    let failCount = 0;
    const posted: Array<Record<string, unknown>> = [];
    const sitting = makeSitting();
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (requestUrl(input).startsWith('/api/cc/review/sitting'))
        return Promise.resolve(makeJsonResponse(200, sitting));
      failCount += 1;
      if (failCount <= 3) {
        return Promise.resolve(makeJsonResponse(503, { error: 'warehouse busy' }));
      }
      posted.push(JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>);
      return Promise.resolve(makeJsonResponse(200, { saved: true }));
    }) as typeof fetch;

    const dom = installTestDom();
    const mounted = mountReact(
      <MemoryRouter initialEntries={['/review']}>
        <ReviewPage />
      </MemoryRouter>,
      dom.container
    );

    try {
      await flushMicrotasks();
      clickNode(findByTestId(dom.container, 'review-start-btn'));
      await flushMicrotasks();

      // Choose `4` (wrong), then press `4` again to save -> fails 3 times
      dispatchKey('4', { code: 'Digit4' });
      dispatchKey('4', { code: 'Digit4' });
      await flushMicrotasks();
      expect(findByTestId(dom.container, 'review-save-error')?.textContent).toContain(
        "Not saved: the review service didn't answer"
      );
      expect(dom.document.activeElement).toBe(findByTestId(dom.container, 'review-retry-save'));

      // Retry #2 and #3 -> pause hint appears
      dispatchKey('Enter');
      await flushMicrotasks();
      dispatchKey('Enter');
      await flushMicrotasks();
      expect(findByTestId(dom.container, 'review-save-pause-hint')?.textContent).toContain(
        'Pause and come back later. Your earlier answers are saved.'
      );

      // Now Pause saves the chosen unsaved `4` (4th request succeeds) before ending the sitting!
      clickNode(findByTestId(dom.container, 'review-pause-btn'));
      await flushMicrotasks();
      expect(posted).toHaveLength(1);
      expect(posted[0]).toMatchObject({ itemId: 'rev-111', value: 'wrong' });
      expect(findByTestId(dom.container, 'review-done')).not.toBeNull();
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('renders Loading (no 0 of 5), Not a reviewer (no raw 403), Load error + Show details, Empty, and Unshowable Skip states', async () => {
    // 1. Not a reviewer
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(makeJsonResponse(403, { reason: 'not_reviewer', ask: 'ops-admin@example.invalid' }))
    ) as typeof fetch;
    const dom1 = installTestDom();
    const m1 = mountReact(
      <MemoryRouter initialEntries={['/review']}>
        <ReviewPage />
      </MemoryRouter>,
      dom1.container
    );
    try {
      // Loading state before fetch resolves never says "0 of 5"
      expect(findByTestId(dom1.container, 'review-loading')).not.toBeNull();
      expect(dom1.container.textContent).not.toContain('0 of 5');
      await flushMicrotasks();
      const notRevText1 = findByTestId(dom1.container, 'review-not-reviewer')?.textContent ?? '';
      expect(notRevText1).toContain("You aren't a reviewer for this kit. Ask ops-admin@example.invalid to add you.");
      // 4c S1 (10:13Z): show only the first sentence on not_reviewer; omit group name when server didn't send one; zero <...> placeholders
      expect(notRevText1).not.toContain('cap-reviewers');
      expect(notRevText1).not.toContain('<');
      expect(notRevText1).not.toContain('eval readers');
      expect(dom1.container.textContent).not.toContain('403');
    } finally {
      m1.unmount();
      dom1.cleanup();
    }

    // 1b. Not a reviewer with explicit reviewersGroup names cap-reviewers-<ws>-<env> in the single sentence, with zero <...> placeholders
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        makeJsonResponse(403, {
          reason: 'not_reviewer',
          ask: 'your Command Center admin',
          reviewersGroup: 'cap-reviewers-123456-kit',
        })
      )
    ) as typeof fetch;
    const dom1b = installTestDom();
    const m1b = mountReact(
      <MemoryRouter initialEntries={['/review']}>
        <ReviewPage />
      </MemoryRouter>,
      dom1b.container
    );
    try {
      await flushMicrotasks();
      const notRevText1b = findByTestId(dom1b.container, 'review-not-reviewer')?.textContent ?? '';
      expect(notRevText1b).toContain(
        "You aren't a reviewer for this kit. Ask your Command Center admin to add you to cap-reviewers-123456-kit."
      );
      expect(notRevText1b).not.toContain('<');
      expect(notRevText1b).not.toContain('eval readers');
      expect(notRevText1b).not.toContain('secret owner');
    } finally {
      m1b.unmount();
      dom1b.cleanup();
    }

    // 2. Load error with Show details
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(makeJsonResponse(503, { error: 'SQL warehouse warming' }))
    ) as typeof fetch;
    const dom2 = installTestDom();
    const m2 = mountReact(
      <MemoryRouter initialEntries={['/review']}>
        <ReviewPage />
      </MemoryRouter>,
      dom2.container
    );
    try {
      await flushMicrotasks();
      expect(findByTestId(dom2.container, 'review-load-error')?.textContent).toContain("Couldn't load reviews");
      expect(dom2.container.textContent).toContain('Show details');
      expect(dom2.container.textContent).toContain('SQL warehouse warming');
    } finally {
      m2.unmount();
      dom2.cleanup();
    }

    // 3. Empty state
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        makeJsonResponse(200, makeSitting({ items: [], estimateMinutes: null, nextSampleNote: 'Next sample Friday.' }))
      )
    ) as typeof fetch;
    const dom3 = installTestDom();
    const m3 = mountReact(
      <MemoryRouter initialEntries={['/review']}>
        <ReviewPage />
      </MemoryRouter>,
      dom3.container
    );
    try {
      await flushMicrotasks();
      expect(findByTestId(dom3.container, 'review-empty')?.textContent).toContain('Nothing to review right now.');
      expect(dom3.container.textContent).toContain('Next sample Friday.');
    } finally {
      m3.unmount();
      dom3.cleanup();
    }

    // 4. Fail-closed meta_unavailable (4c 10:46Z) renders "Reviews aren't available right now"
    globalThis.fetch = vi.fn(() =>
      Promise.resolve(
        makeJsonResponse(503, { reason: 'meta_unavailable', error: "Reviews aren't available right now" })
      )
    ) as typeof fetch;
    const domMeta = installTestDom();
    const mMeta = mountReact(
      <MemoryRouter initialEntries={['/review']}>
        <ReviewPage />
      </MemoryRouter>,
      domMeta.container
    );
    try {
      await flushMicrotasks();
      expect(findByTestId(domMeta.container, 'review-load-error')?.textContent).toContain(
        "Reviews aren't available right now"
      );
    } finally {
      mMeta.unmount();
      domMeta.cleanup();
    }

    // 5. Unshowable skip sends X-CC-Action: review-skip + Content-Type: application/json
    const skipHeaders: Array<Record<string, string>> = [];
    const baseItem = makeSitting().items[0];
    const unshowableSitting = makeSitting({
      items: [{ ...baseItem, change: { ...baseItem.change, tooLarge: true, totalChanged: 3400 } }],
    });
    globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input);
      if (url.startsWith('/api/cc/review/sitting')) return Promise.resolve(makeJsonResponse(200, unshowableSitting));
      if (url === '/api/cc/review/skip') {
        skipHeaders.push((init?.headers ?? {}) as Record<string, string>);
        return Promise.resolve(makeJsonResponse(200, { skipped: true }));
      }
      return Promise.resolve(makeJsonResponse(404, { error: 'not found' }));
    }) as typeof fetch;
    const domSkip = installTestDom();
    const mSkip = mountReact(
      <MemoryRouter initialEntries={['/review']}>
        <ReviewPage />
      </MemoryRouter>,
      domSkip.container
    );
    try {
      await flushMicrotasks();
      clickNode(findByTestId(domSkip.container, 'review-start-btn'));
      await flushMicrotasks();
      clickNode(findByTestId(domSkip.container, 'review-skip-btn'));
      await flushMicrotasks();
      expect(skipHeaders).toHaveLength(1);
      expect(skipHeaders[0]).toMatchObject({
        'Content-Type': 'application/json',
        'X-CC-Action': REVIEW_SKIP_ACTION,
      });
    } finally {
      mSkip.unmount();
      domSkip.cleanup();
    }

    // 6. classifyUnshowableItem helper
    expect(classifyUnshowableItem(baseItem)).toBeNull();
    expect(
      classifyUnshowableItem({ ...baseItem, change: { ...baseItem.change, tooLarge: true, totalChanged: 3400 } })
    ).toMatchObject({ skipReason: 'too_large' });
    expect(classifyUnshowableItem({ ...baseItem, change: { ...baseItem.change, files: [] } })).toMatchObject({
      skipReason: 'missing',
    });
  });
});
