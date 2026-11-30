import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

const queryState = new Map<string, Record<string, unknown>>();

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'table' | 'thead' | 'tbody' | 'tr' | 'th' | 'td') => {
    function MockUi({ children }: { children?: ReactNode; [k: string]: unknown }) {
      if (tag === 'button') return <button type="button">{children}</button>;
      if (tag === 'span') return <span>{children}</span>;
      if (tag === 'table') return <table>{children}</table>;
      if (tag === 'thead') return <thead>{children}</thead>;
      if (tag === 'tbody') return <tbody>{children}</tbody>;
      if (tag === 'tr') return <tr>{children}</tr>;
      if (tag === 'th') return <th>{children}</th>;
      if (tag === 'td') return <td>{children}</td>;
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
    Skeleton: passthrough('div'),
    Table: passthrough('table'),
    TableBody: passthrough('tbody'),
    TableCell: passthrough('td'),
    TableHead: passthrough('th'),
    TableHeader: passthrough('thead'),
    TableRow: passthrough('tr'),
  };
});

vi.mock('next-themes', () => ({
  useTheme: () => ({ resolvedTheme: 'light', setTheme: vi.fn() }),
}));

vi.mock('@/lib/kit', () => ({
  useCatalogParams: () => ({ catalog: { __sqlType: 'STRING', value: 'test_cat' } }),
}));

vi.mock('@/lib/swr-query', () => ({
  useSwrAnalyticsQuery: (queryKey: string) =>
    queryState.get(queryKey) ?? {
      data: null,
      loading: true,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    },
}));

import { FleetPage } from './Fleet';

const EXPECTED_SESSIONS_LOADING = 'Reading 7 days of sessions. The first load can take up to 30 seconds.';

describe('FleetPage', () => {
  it('shows the Fleet sessions loading copy while sessions_7d is loading', () => {
    queryState.set('harness_versions', {
      data: null,
      loading: true,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });
    queryState.set('sessions_7d', {
      data: null,
      loading: true,
      warming: false,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const html = renderToStaticMarkup(<FleetPage />);
    expect(html).toContain(EXPECTED_SESSIONS_LOADING);
    expect(html).toContain('Loading…');
  });

  it('keeps the Fleet sessions loading copy even after warming triggers', () => {
    queryState.set('harness_versions', {
      data: null,
      loading: true,
      warming: true,
      refreshing: false,
      asOf: null,
      error: null,
    });
    queryState.set('sessions_7d', {
      data: null,
      loading: true,
      warming: true,
      refreshing: false,
      asOf: null,
      error: null,
    });

    const html = renderToStaticMarkup(<FleetPage />);
    expect(html).toContain(EXPECTED_SESSIONS_LOADING);
    expect(html).toContain('Warming the SQL warehouse…');
  });
});
