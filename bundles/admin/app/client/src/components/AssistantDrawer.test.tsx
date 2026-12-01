import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PendingDraftProposal } from '../../../shared/assistant-types';
import { KIT_YAML_COMMENTS_DROP_NOTICE } from '../../../shared/assistant-types';
import { FIRST_TIMER_STARTER_PROMPTS, OPERATIONAL_STARTER_PROMPTS } from '../../../shared/tour-content';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'textarea' | 'hr') => {
    function MockUi({
      children,
      variant,
      value,
    }: {
      children?: ReactNode;
      variant?: string;
      value?: string;
      [k: string]: unknown;
    }) {
      const attrs = variant ? { 'data-variant': variant } : {};
      if (tag === 'hr') return <hr {...attrs} />;
      if (tag === 'textarea') return <textarea readOnly value={typeof value === 'string' ? value : ''} />;
      if (tag === 'button') return <button type="button">{children}</button>;
      if (tag === 'span') return <span {...attrs}>{children}</span>;
      return <div {...attrs}>{children}</div>;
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
