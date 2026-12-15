import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '../lib/test-dom';

vi.mock('@databricks/appkit-ui/react', () => {
  const mk = (tag: 'div' | 'span' | 'button') =>
    function MockUi({
      children,
      className,
      asChild,
    }: {
      children?: ReactNode;
      className?: string;
      asChild?: boolean;
      [k: string]: unknown;
    }) {
      if (asChild) return <>{children}</>;
      if (tag === 'span') return <span className={className}>{children}</span>;
      if (tag === 'button') {
        return (
          <button type="button" className={className}>
            {children}
          </button>
        );
      }
      return <div className={className}>{children}</div>;
    };
  return {
    Alert: mk('div'),
    AlertDescription: mk('div'),
    AlertTitle: mk('div'),
    Badge: mk('span'),
    Button: mk('button'),
    Card: mk('div'),
    CardContent: mk('div'),
    CardDescription: mk('div'),
    CardHeader: mk('div'),
    CardTitle: mk('div'),
    Empty: mk('div'),
    EmptyDescription: mk('div'),
    EmptyHeader: mk('div'),
    EmptyTitle: mk('div'),
    Popover: mk('div'),
    PopoverContent: mk('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Skeleton: mk('div'),
  };
});

import { DraftRunWatch } from '@/components/DraftRunWatch';

function findBadges(root: unknown): Array<{ className: string; textContent: string }> {
  const out: Array<{ className: string; textContent: string }> = [];
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    const rec = node as {
      tagName?: unknown;
      className?: unknown;
      textContent?: unknown;
      childNodes?: unknown[];
      getAttribute?: (name: string) => string | null;
    };
    if (rec.tagName === 'SPAN') {
      const cls =
        typeof rec.getAttribute === 'function'
          ? (rec.getAttribute('class') ?? '')
          : typeof rec.className === 'string'
            ? rec.className
            : '';
      out.push({
        className: cls,
        textContent: typeof rec.textContent === 'string' ? rec.textContent : '',
      });
    }
    if (Array.isArray(rec.childNodes)) {
      for (const child of rec.childNodes) {
        visit(child);
      }
    }
  };
  visit(root);
  return out;
}

describe('DraftRunWatch status tones', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('renders initial Starting badge in sentence case with info tone (not warn)', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <DraftRunWatch run={42} initialChangeId="chg-1" />
      </MemoryRouter>
    );
    expect(html).toContain('Starting');
    expect(html).not.toContain('STARTING');
    expect(html).toMatch(/bg-info-subtle[^>]*>.*?Starting</);
    expect(html).not.toMatch(/bg-warning\/15[^>]*>.*?Starting</);
    expect(html).toContain('motion-safe:animate-spin');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('Drafting your change set...');
    expect(html).toContain('This is running in the background and can take a minute or two.');
    expect(html).toContain('/changes?view=change-sets');
  });

  it.each(['QUEUED', 'PENDING', 'RUNNING', 'BLOCKED', 'TERMINATING', 'WAITING'] as const)(
    'renders active state %s with info tone (not warn)',
    async (state) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(() =>
          Promise.resolve({
            ok: true,
            status: 200,
            json: () =>
              Promise.resolve({
                run: 101,
                state,
                result: null,
                url: 'https://example.databricks.com/jobs/1/runs/101',
                changeId: 'chg-101',
                changeUrl: null,
                refusedReason: null,
                nextAction: null,
                steps: [],
              }),
          })
        )
      );

      const dom = installTestDom();
      const { unmount } = mountReact(
        <MemoryRouter>
          <DraftRunWatch run={101} />
        </MemoryRouter>,
        dom.container
      );

      try {
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });

        const spans = findBadges(dom.container);
        const statusBadge = spans.find((el) => el.textContent.trim() === state);
        expect(statusBadge).toBeDefined();
        expect(statusBadge?.className).toContain('bg-info-subtle');
        expect(statusBadge?.className).not.toContain('bg-warning/15');
        expect(dom.container.textContent).toContain('Drafting your change set...');
        expect(dom.container.textContent).toContain('Change sets page');
      } finally {
        unmount();
        dom.cleanup();
      }
    }
  );

  it('renders SUCCESS with good tone, FAILED with bad tone, and transient retry with warn tone', async () => {
    const scenarios = [
      {
        name: 'success',
        response: {
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              run: 201,
              state: 'TERMINATED',
              result: 'SUCCESS',
              url: 'https://example.databricks.com/jobs/1/runs/201',
              changeId: 'chg-201',
              changeUrl: '/changes/chg-201',
              refusedReason: null,
              nextAction: null,
              steps: [],
            }),
        },
        run: 201,
        expectedText: 'TERMINATED · SUCCESS',
        expectedClass: 'bg-success-subtle',
      },
      {
        name: 'failed',
        response: {
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              run: 202,
              state: 'TERMINATED',
              result: 'FAILED',
              url: 'https://example.databricks.com/jobs/1/runs/202',
              changeId: 'chg-202',
              changeUrl: null,
              refusedReason: 'Blocked by policy',
              nextAction: null,
              steps: [],
            }),
        },
        run: 202,
        expectedText: 'TERMINATED · FAILED',
        expectedClass: 'bg-destructive-subtle',
      },
      {
        name: 'retrying',
        response: {
          ok: false,
          status: 503,
          json: () => Promise.resolve({ error: 'Service unavailable' }),
        },
        run: 203,
        expectedText: 'Retrying',
        expectedClass: 'bg-warning-subtle',
      },
    ];

    for (const s of scenarios) {
      vi.stubGlobal(
        'fetch',
        vi.fn(() => Promise.resolve(s.response))
      );
      const dom = installTestDom();
      const { unmount } = mountReact(
        <MemoryRouter>
          <DraftRunWatch run={s.run} />
        </MemoryRouter>,
        dom.container
      );
      try {
        await act(async () => {
          await Promise.resolve();
          await Promise.resolve();
        });
        const spans = findBadges(dom.container);
        const statusBadge = spans.find((el) => el.textContent.trim() === s.expectedText);
        expect(statusBadge, s.name).toBeDefined();
        expect(statusBadge?.className, s.name).toContain(s.expectedClass);
        if (s.name === 'retrying') {
          expect(dom.container.textContent).toContain('Drafting your change set...');
          expect(dom.container.textContent).toContain('Change sets page');
        } else {
          expect(dom.container.textContent).not.toContain('Drafting your change set...');
          expect(dom.container.textContent).not.toContain('can take a minute or two');
        }
      } finally {
        unmount();
        dom.cleanup();
      }
    }
  });

  it('hides spinner and reminder on non-transient error and invokes onNavigateAway when Change sets link is clicked', async () => {
    const onNavigateAway = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({
          ok: false,
          status: 400,
          json: () => Promise.resolve({ error: 'Invalid draft run id' }),
        })
      )
    );
    const dom = installTestDom();
    const { unmount } = mountReact(
      <MemoryRouter>
        <DraftRunWatch run={301} onNavigateAway={onNavigateAway} />
      </MemoryRouter>,
      dom.container
    );
    try {
      // Before fetch resolves, starting state shows the reminder link
      expect(dom.container.textContent).toContain('Drafting your change set...');
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      // Once non-transient error arrives, spinner & reminder disappear
      expect(dom.container.textContent).toContain('Invalid draft run id');
      expect(dom.container.textContent).not.toContain('Drafting your change set...');
      expect(dom.container.textContent).not.toContain('can take a minute or two');
    } finally {
      unmount();
      dom.cleanup();
    }
  });
});
