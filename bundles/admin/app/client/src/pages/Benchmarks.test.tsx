import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

const jsonState = new Map<string, Record<string, unknown>>();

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
    Tabs: passthrough('div'),
    TabsContent: passthrough('div'),
    TabsList: passthrough('div'),
    TabsTrigger: passthrough('button'),
  };
});

vi.mock('@/lib/kit', () => ({
  useKit: () => ({ workspaceUrl: 'https://example.databricks.com', catalog: 'test_cat', target: 'dev' }),
  useJson: (url: string) => {
    if (url.startsWith('/api/cc/benchmarks/sessions')) {
      return (
        jsonState.get('sessions') ?? {
          data: { sessions: [], notes: [] },
          loading: false,
          error: null,
        }
      );
    }
    return (
      jsonState.get('examples') ?? {
        data: {
          user: 'admin',
          examples: [],
          runs: [],
          installBaseRelease: null,
          installInputsDigest: null,
          problem: null,
        },
        loading: false,
        error: null,
      }
    );
  },
}));

import { parseClusterFilterParams } from '@/lib/format';
import { BenchmarksPage } from './Benchmarks';

describe('BenchmarksPage (III-6 cluster deep-link)', () => {
  it('sanitizes and validates ?rule= and ?harness= query parameters', () => {
    expect(parseClusterFilterParams('?rule=looped&harness=claude-code')).toEqual({
      rule: 'looped',
      harness: 'claude-code',
    });
    expect(parseClusterFilterParams('?rule=<script>alert(1)</script>&harness=codex;DROP')).toEqual({
      rule: null,
      harness: null,
    });
    expect(parseClusterFilterParams('')).toEqual({ rule: null, harness: null });
  });

  it('pre-filters Step 1 sessions by ?rule= and ?harness= from window.location.search', () => {
    vi.stubGlobal('window', {
      location: {
        search: '?rule=looped&harness=claude-code',
        href: 'https://app.local/benchmarks?rule=looped&harness=claude-code',
      },
      history: { replaceState: vi.fn() },
      sessionStorage: undefined,
    });
    jsonState.set('sessions', {
      data: {
        sessions: [
          {
            sourceKind: 'session_review',
            sessionId: 'sess-claude-1',
            codingAgent: 'claude-code',
            model: 'm1',
            turns: 5,
            lastTime: null,
          },
          {
            sourceKind: 'session_review',
            sessionId: 'sess-codex-2',
            codingAgent: 'codex',
            model: 'm2',
            turns: 4,
            lastTime: null,
          },
        ],
        notes: [],
      },
      loading: false,
      error: null,
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage />
      </MemoryRouter>
    );

    expect(html).toContain('rule=looped');
    expect(html).toContain('harness=claude-code');
    expect(html).toContain('sess-claude-1');
    expect(html).not.toContain('sess-codex-2');
    vi.unstubAllGlobals();
  });

  it('fresh install, no data: renders clean empty state with no sessions or examples', () => {
    jsonState.set('sessions', {
      data: { sessions: [], notes: [] },
      loading: false,
      error: null,
    });
    jsonState.set('examples', {
      data: {
        user: 'admin',
        examples: [],
        runs: [],
        installBaseRelease: null,
        installInputsDigest: null,
        problem: null,
      },
      loading: false,
      error: null,
    });

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <BenchmarksPage />
      </MemoryRouter>
    );

    expect(html).toContain('Choose a session source');
  });
});
