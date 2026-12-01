import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router';
import { describe, expect, it, vi } from 'vitest';

const FULL_APPLIED_DIGEST = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90';
const FULL_BASE_DIGEST = '1111111122222222333333334444444455555555666666667777777788888888';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button') => {
    function MockUi({ children }: { children?: ReactNode; [k: string]: unknown }) {
      if (tag === 'button') return <button type="button">{children}</button>;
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
    Skeleton: passthrough('div'),
  };
});

vi.mock('@/lib/kit', () => ({
  useJson: () => ({
    data: {
      user: 'alice@example.com',
      jobRelease: 'f'.repeat(64),
      active: [],
      can: { plan: 'already applied', approve: 'already applied', apply: 'already applied' },
      record: {
        release: 'f'.repeat(64),
        inputsDigest: FULL_APPLIED_DIGEST,
        status: 'ok',
        appliedChange: 'chg-01',
        appliedAt: '2026-12-01T00:00:00Z',
      },
      change: {
        id: 'chg-01',
        status: 'applied',
        upgrade: false,
        detail: 'Applied',
        note: 'Add skill v1',
        base: { release: 'f'.repeat(64), inputs: FULL_BASE_DIGEST },
        tree: { release: 'f'.repeat(64), inputs: FULL_APPLIED_DIGEST },
      },
      plan: {
        run: 42,
        url: null,
        state: 'TERMINATED',
        result: 'SUCCESS',
        endedAt: 1700000000000,
        approveBy: null,
        envelopeSha: 'e'.repeat(64),
        flags: ['skills changed'],
        stages: {},
        approvers: ['alice@example.com'],
        approversProblem: null,
        problem: null,
      },
      approvals: [],
    },
    loading: false,
    error: null,
    nextAction: null,
  }),
}));

import { ChangeSetPage } from './ChangeSet';

describe('ChangeSetPage full applied inputs digest', () => {
  it('renders full 64-hex applied inputs digest and Copy full digest button', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/change-sets/chg-01']}>
        <Routes>
          <Route path="/change-sets/:id" element={<ChangeSetPage />} />
        </Routes>
      </MemoryRouter>
    );
    expect(html).toContain('Applied inputs digest:');
    expect(html).toContain(FULL_APPLIED_DIGEST);
    expect(html).toContain('Copy full digest');
    expect(html).not.toMatch(/\bgap\s+\d+/i);
  });
});
