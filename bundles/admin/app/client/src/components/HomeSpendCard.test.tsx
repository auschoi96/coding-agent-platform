import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { installTestDom, mountReact } from '@/lib/test-dom';

vi.mock('@databricks/appkit-ui/react', () => {
  const mk = (tag: 'div' | 'span' | 'button') =>
    function MockUi({ children, className }: { children?: ReactNode; className?: string; [k: string]: unknown }) {
      if (tag === 'span') return <span className={className}>{children}</span>;
      if (tag === 'button')
        return (
          <button type="button" className={className}>
            {children}
          </button>
        );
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

import { HomeSpendCard, type DailyServiceActivityRow } from './HomeSpendCard';

const DAILY_FIXTURE: DailyServiceActivityRow[] = [
  {
    event_date: '2026-12-01',
    service_name: 'cat.cap_gateway.svc_a',
    requests: 1000,
    throttled: 12,
    denied: 2,
    server_errors: 1,
    list_cost: 120.5,
    currency_code: 'USD',
  },
  {
    event_date: '2026-12-01',
    service_name: 'cat.cap_gateway.svc_b',
    requests: 500,
    throttled: 0,
    denied: 0,
    server_errors: 0,
    list_cost: 80.25,
    currency_code: 'USD',
  },
  {
    event_date: '2026-12-02',
    service_name: 'cat.cap_gateway.svc_a',
    requests: 800,
    throttled: 5,
    denied: 0,
    server_errors: 0,
    list_cost: 90.0,
    currency_code: 'USD',
  },
  {
    event_date: '2026-12-02',
    service_name: 'cat.cap_gateway.svc_c',
    requests: 300,
    throttled: 0,
    denied: 0,
    server_errors: 0,
    list_cost: 40.0,
    currency_code: 'USD',
  },
  {
    event_date: '2026-12-02',
    service_name: 'cat.cap_gateway.svc_d',
    requests: 200,
    throttled: 0,
    denied: 0,
    server_errors: 0,
    list_cost: 20.0,
    currency_code: 'USD',
  },
  {
    event_date: '2026-12-02',
    service_name: 'cat.cap_gateway.svc_e',
    requests: 100,
    throttled: 0,
    denied: 0,
    server_errors: 0,
    list_cost: 10.0,
    currency_code: 'USD',
  },
  {
    event_date: '2026-12-02',
    service_name: 'cat.cap_gateway.svc_f',
    requests: 50,
    throttled: 0,
    denied: 0,
    server_errors: 0,
    list_cost: 5.0,
    currency_code: 'USD',
  },
];

describe('HomeSpendCard', () => {
  it('renders daily stacked bars with top 4 services + others, ordered chart vars, and change markers', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard
          dailyRows={DAILY_FIXTURE}
          aggregateRows={null}
          changeDates={['2026-12-02T09:00:00Z', '2026-12-02T14:00:00Z']}
          loading={false}
          error={null}
        />
      </MemoryRouter>
    );

    expect(html).toContain('$365.75');
    expect(html).toContain('last 7 days, list price');
    expect(html).toContain('data-testid="home-spend-daily-bars"');
    expect(html).toContain('var(--chart-ordered-1)');
    expect(html).toContain('svc_a');
    expect(html).toContain('2 others');
    expect(html).toContain('data-testid="home-change-marker-2026-12-02"');
    expect(html).toContain('Changes applied');
  });

  it('switches cleanly between Spend, Requests, and Errors via toggle buttons', () => {
    const dom = installTestDom();
    const { unmount } = mountReact(
      <MemoryRouter>
        <HomeSpendCard dailyRows={DAILY_FIXTURE} aggregateRows={null} changeDates={[]} loading={false} error={null} />
      </MemoryRouter>,
      dom.container
    );

    const findByTestId = (
      root: unknown,
      id: string
    ): { textContent?: string; dispatchEvent?: (e: Event) => boolean } | null => {
      if (!root || typeof root !== 'object') return null;
      const rec = root as {
        getAttribute?: (n: string) => string | null;
        childNodes?: unknown[];
        textContent?: string;
        dispatchEvent?: (e: Event) => boolean;
      };
      if (rec.getAttribute?.('data-testid') === id) return rec;
      for (const c of rec.childNodes ?? []) {
        const hit = findByTestId(c, id);
        if (hit) return hit;
      }
      return null;
    };

    const reactPropsOf = (el: unknown): { onClick?: () => void } => {
      if (!el || typeof el !== 'object') return {};
      const entry = Object.entries(el).find(([k]) => k.startsWith('__reactProps$'));
      return entry ? (entry[1] as { onClick?: () => void }) : {};
    };

    try {
      expect(findByTestId(dom.container, 'home-spend-total')?.textContent).toBe('$365.75');

      const reqBtn = findByTestId(dom.container, 'home-spend-toggle-requests');
      act(() => {
        reactPropsOf(reqBtn).onClick?.();
      });
      expect(findByTestId(dom.container, 'home-spend-total')?.textContent).toBe('2,950');

      const errBtn = findByTestId(dom.container, 'home-spend-toggle-errors');
      act(() => {
        reactPropsOf(errBtn).onClick?.();
      });
      expect(findByTestId(dom.container, 'home-spend-total')?.textContent).toBe('20');
    } finally {
      unmount();
      dom.cleanup();
    }
  });

  it('renders Unknown (never $0) when cost rows are unpriced, and handles loading/empty/error states', () => {
    const unpricedHtml = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard
          dailyRows={null}
          aggregateRows={[
            {
              service_name: 'cat.cap_gateway.unpriced',
              requests: 400,
              throttled: 0,
              denied: 0,
              server_errors: 0,
              list_cost: null,
              currency_code: null,
            },
          ]}
          changeDates={[]}
          loading={false}
          error={null}
        />
      </MemoryRouter>
    );
    expect(unpricedHtml).toContain('>Unknown<');
    expect(unpricedHtml).not.toContain('$0');

    const loadingHtml = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard dailyRows={null} aggregateRows={null} changeDates={[]} loading error={null} />
      </MemoryRouter>
    );
    expect(loadingHtml).toContain('Loading daily activity');
    expect(loadingHtml).not.toContain('$0');

    const emptyHtml = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard dailyRows={[]} aggregateRows={[]} changeDates={[]} loading={false} error={null} />
      </MemoryRouter>
    );
    expect(emptyHtml).toContain('data-testid="home-spend-empty"');

    const errorHtml = renderToStaticMarkup(
      <MemoryRouter>
        <HomeSpendCard dailyRows={null} aggregateRows={null} changeDates={[]} loading={false} error="Query failed" />
      </MemoryRouter>
    );
    expect(errorHtml).toContain('Query failed');
  });
});
