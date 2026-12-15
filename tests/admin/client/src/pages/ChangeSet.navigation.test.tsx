import { act, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChangeDetail } from '@/lib/types';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button') => {
    function MockUi({
      children,
      disabled,
      onClick,
      variant,
      title,
      'aria-describedby': ariaDescribedBy,
    }: {
      children?: ReactNode;
      disabled?: boolean;
      onClick?: () => void;
      variant?: string;
      title?: string;
      'aria-describedby'?: string;
      [k: string]: unknown;
    }) {
      if (tag === 'button')
        return (
          <button
            type="button"
            disabled={Boolean(disabled)}
            onClick={onClick}
            data-variant={variant}
            title={title}
            aria-describedby={ariaDescribedBy}
          >
            {children}
          </button>
        );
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
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardDescription: passthrough('div'),
    CardFooter: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Empty: passthrough('div'),
    EmptyDescription: passthrough('div'),
    EmptyHeader: passthrough('div'),
    EmptyTitle: passthrough('div'),
    Popover: passthrough('div'),
    PopoverContent: passthrough('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Skeleton: () => <div data-testid="loading-skeleton">Loading…</div>,
  };
});

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }),
}));

// IMPORTANT: Do NOT mock `@/lib/kit` here. This suite exercises the REAL `useJson` hook
// across route param transitions (`/change-sets/ch-A` -> `/change-sets/ch-B`).
import { installTestDom, mountReact } from '../lib/test-dom';
import { ChangeSetPage } from '@/pages/ChangeSet';

const ANCHOR = 'a'.repeat(64);
const BASE_IN = 'b'.repeat(64);
const TREE_IN = 'c'.repeat(64);
const ENVELOPE_SHA = 'f'.repeat(64);

function makeChangeDetail(id: string, note: string): ChangeDetail {
  return {
    user: 'approver@example.invalid',
    change: {
      id,
      base: { release: ANCHOR, inputs: BASE_IN },
      tree: { release: ANCHOR, inputs: TREE_IN },
      note,
      upgrade: false,
      status: 'planned',
      detail: 'planned by run 101',
    },
    plan: {
      run: 101,
      url: 'https://example.invalid/jobs/1/runs/101',
      state: 'TERMINATED',
      result: 'SUCCESS',
      endedAt: Date.now() - 60_000,
      approveBy: Date.now() + 3600_000,
      envelopeSha: ENVELOPE_SHA,
      flags: [],
      stages: {
        evals: { counts: { update: 1 }, deletes_and_replaces: [], access: [] },
      },
      envelopeStages: {
        evals: ['update resources.jobs.cap_evals_regression'],
      },
      approvers: ['approver@example.invalid', 'peer@example.invalid'],
      approversProblem: null,
      problem: null,
    },
    approvals: [],
    record: {
      release: ANCHOR,
      status: 'finished',
      inputsDigest: BASE_IN,
      appliedChange: null,
      appliedAt: null,
    },
    jobRelease: ANCHOR,
    active: [],
    can: { plan: null, approve: null, apply: 'approve the latest plan first' },
  };
}

function okResponse(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
  } as Response;
}

function errorResponse(status: number, error: string): Response {
  return {
    ok: false,
    status,
    json: () => Promise.resolve({ error }),
  } as Response;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor<T>(
  check: () => T | null | undefined | false,
  label = 'condition',
  timeoutMs = 2000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  for (;;) {
    try {
      const value = check();
      if (value !== false && value !== null && value !== undefined) return value;
      lastErr = undefined;
    } catch (err) {
      lastErr = err;
    }
    if (Date.now() >= deadline) {
      if (lastErr instanceof Error) throw lastErr;
      throw new Error(`Timed out waiting for ${label}`);
    }
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  }
}

function NavHarness({ onReady }: { onReady: (go: (to: string) => void) => void }) {
  const navigate = useNavigate();
  onReady((to) => {
    void navigate(to);
  });
  return (
    <Routes>
      <Route path="/change-sets/:id" element={<ChangeSetPage />} />
    </Routes>
  );
}

describe('ChangeSetPage navigation with real useJson (CS-1 regression)', () => {
  const origFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = origFetch;
  });

  async function mountAndNavigateToChB(chBMode: 'pending' | '404' | '500') {
    const dom = installTestDom();
    const chADetail = makeChangeDetail('ch-A', 'Secret change A note');
    const chBDeferred = createDeferred<Response>();

    globalThis.fetch = vi.fn((input: unknown) => {
      const url = typeof input === 'string' ? input : String(input);
      if (url.startsWith('/api/cc/change-sets/ch-A')) {
        return Promise.resolve(okResponse(chADetail));
      }
      if (url.startsWith('/api/cc/changes/ch-A/files')) {
        return Promise.resolve(okResponse({ changeId: 'ch-A', totalBytes: 0, truncatedFileList: false, files: [] }));
      }
      if (url.startsWith('/api/cc/change-sets/ch-B')) {
        if (chBMode === 'pending') return chBDeferred.promise;
        if (chBMode === '404') return Promise.resolve(errorResponse(404, 'Change set ch-B not found'));
        return Promise.resolve(errorResponse(500, 'Internal server error for ch-B'));
      }
      if (url.startsWith('/api/cc/changes/ch-B/files')) {
        if (chBMode === 'pending') return createDeferred<Response>().promise;
        return Promise.resolve(errorResponse(chBMode === '404' ? 404 : 500, 'files unavailable'));
      }
      if (url.startsWith('/api/cc/assistant/availability')) {
        return Promise.resolve(okResponse({ available: false }));
      }
      return Promise.resolve(errorResponse(404, `Unexpected URL: ${url}`));
    }) as typeof fetch;

    let go: ((to: string) => void) | null = null;
    const mounted = mountReact(
      <MemoryRouter initialEntries={['/change-sets/ch-A']}>
        <NavHarness
          onReady={(fn) => {
            go = fn;
          }}
        />
      </MemoryRouter>,
      dom.container
    );

    // Wait for ch-A to load completely via real useJson.
    await waitFor(
      () =>
        (dom.container.textContent ?? '').includes('Secret change A note') &&
        (dom.container.textContent ?? '').includes('Approve plan'),
      'ch-A rendered with Approve plan'
    );

    // Navigate from /change-sets/ch-A to /change-sets/ch-B without unmounting ChangeSetPage.
    await act(async () => {
      go?.('/change-sets/ch-B');
      await Promise.resolve();
      await Promise.resolve();
    });

    return { dom, mounted, chBDeferred };
  }

  it('does not show ch-A data or Approve button while ch-B is loading', async () => {
    const { dom, mounted, chBDeferred } = await mountAndNavigateToChB('pending');
    try {
      const text = dom.container.textContent ?? '';
      expect(text).not.toContain('Secret change A note');
      expect(text).not.toContain('ch-A');
      expect(text).not.toContain('Approve plan');
      expect(text).toContain('Loading…');

      // Now let ch-B resolve and confirm ch-B renders cleanly.
      await act(async () => {
        chBDeferred.resolve(okResponse(makeChangeDetail('ch-B', 'Change B payload')));
        await Promise.resolve();
        await Promise.resolve();
      });
      await waitFor(() => (dom.container.textContent ?? '').includes('Change B payload'), 'ch-B rendered');
      expect(dom.container.textContent ?? '').not.toContain('Secret change A note');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('does not show ch-A data or Approve button under a Refresh failed banner when ch-B returns 404', async () => {
    const { dom, mounted } = await mountAndNavigateToChB('404');
    try {
      await waitFor(
        () => (dom.container.textContent ?? '').includes('Change set ch-B not found'),
        '404 error rendered'
      );
      const text = dom.container.textContent ?? '';
      expect(text).not.toContain('Secret change A note');
      expect(text).not.toContain('ch-A');
      expect(text).not.toContain('Approve plan');
      expect(text).not.toContain('Refresh failed');
      expect(text).toContain('All change sets');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });

  it('does not show ch-A data or Approve button under a Refresh failed banner when ch-B returns 500', async () => {
    const { dom, mounted } = await mountAndNavigateToChB('500');
    try {
      await waitFor(
        () => (dom.container.textContent ?? '').includes('Internal server error for ch-B'),
        '500 error rendered'
      );
      const text = dom.container.textContent ?? '';
      expect(text).not.toContain('Secret change A note');
      expect(text).not.toContain('ch-A');
      expect(text).not.toContain('Approve plan');
      expect(text).not.toContain('Refresh failed');
      expect(text).toContain('All change sets');
    } finally {
      mounted.unmount();
      dom.cleanup();
    }
  });
});
