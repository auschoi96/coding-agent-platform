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

describe('I-6 edit_prices & I-7 edit_eval_suite confirm card escaping', () => {
  it('renders invisible Unicode as visible red <U+XXXX> and shows unpriced-unknown note on edit_prices', () => {
    const html = renderCard({
      proposalToken: 'tok-prices',
      action: 'edit_prices',
      changeId: 'prices-1',
      summary: 'Update 1 model price',
      touchesAccess: false,
      params: { changeId: 'prices-1' },
      diffLines: [
        {
          file: 'evals/harbor/envs/prod/prices.yaml',
          path: 'claude-sonnet-5-5',
          op: 'set',
          oldValue: null,
          newValue: {
            input: 3,
            cache_read: 0.3,
            output: 15,
            kind: 'list',
            source: 'rate\u200b\ue000\u{F0001}\u{E0001}',
          },
          accessImpact: false,
        },
      ],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });

    expect(html).toContain('Unpriced models remain unknown (never $0).');
    expect(html).toContain('&lt;U+200B&gt;');
    expect(html).toContain('&lt;U+E000&gt;');
    expect(html).toContain('&lt;U+F0001&gt;');
    expect(html).toContain('&lt;U+E0001&gt;');
    expect(html).toContain('text-destructive');
  });

  it('renders full suite/profile YAML diff with visible red <U+XXXX> escaping on edit_eval_suite', () => {
    const html = renderCard({
      proposalToken: 'tok-suite',
      action: 'edit_eval_suite',
      changeId: 'suite-1',
      summary: "Update own-work eval suite 'own-work-1'",
      touchesAccess: false,
      params: { changeId: 'suite-1', suiteName: 'own-work-1' },
      diffLines: [
        {
          file: 'evals/harbor/envs/prod/suites/own-work-1.yaml',
          path: 'own-work-1.yaml',
          op: 'set',
          oldValue: null,
          newValue: 'tasks:\n  - path: "tasks/cap-fix-median\u200b"\n',
          accessImpact: false,
        },
      ],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });

    expect(html).toContain('evals/harbor/envs/prod/suites/own-work-1.yaml');
    expect(html).toContain('&lt;U+200B&gt;');
    expect(html).toContain('text-destructive');
  });

  it('calls out all 3 gate-weakening profile edits in red on the card and omits warning when tightening margin', () => {
    const weakeningHtml = renderCard({
      proposalToken: 'tok-suite-weaken',
      action: 'edit_eval_suite',
      changeId: 'suite-weaken-1',
      summary: "Update own-work eval profile 'own-work-1'",
      touchesAccess: false,
      gateWeakeningWarnings: [
        'This weakens the gate: margin 0.05 → 0.1',
        'This weakens the gate: margin 0.05 → none',
        "This weakens the gate: kind capability → regression — Safe and Better can't be shown; regression suites only catch Worse and Broken",
      ],
      params: { changeId: 'suite-weaken-1', suiteName: 'own-work-1' },
      diffLines: [
        {
          file: 'evals/harbor/envs/prod/suites/own-work-1.profile.yaml',
          path: 'own-work-1.profile.yaml',
          op: 'set',
          oldValue: 'margin: 0.05\nkind: "capability"\n',
          newValue: 'kind: "regression"\n',
          accessImpact: false,
        },
      ],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });

    const normalizedWeakeningHtml = weakeningHtml.replace(/&#x27;/g, "'").replace(/&#39;/g, "'");
    expect(weakeningHtml).toContain('data-variant="destructive"');
    expect(weakeningHtml).toContain('border-destructive/50');
    expect(weakeningHtml).toContain('bg-destructive/10');
    expect(weakeningHtml).toContain('Weakens eval quality gate (3)');
    expect(normalizedWeakeningHtml).toContain('This weakens the gate: margin 0.05 → 0.1');
    expect(normalizedWeakeningHtml).toContain('This weakens the gate: margin 0.05 → none');
    expect(normalizedWeakeningHtml).toContain(
      "This weakens the gate: kind capability → regression — Safe and Better can't be shown; regression suites only catch Worse and Broken"
    );

    const tightenedHtml = renderCard({
      proposalToken: 'tok-suite-tighten',
      action: 'edit_eval_suite',
      changeId: 'suite-tighten-1',
      summary: "Update own-work eval profile 'own-work-1'",
      touchesAccess: false,
      params: { changeId: 'suite-tighten-1', suiteName: 'own-work-1' },
      diffLines: [
        {
          file: 'evals/harbor/envs/prod/suites/own-work-1.profile.yaml',
          path: 'own-work-1.profile.yaml',
          op: 'set',
          oldValue: 'margin: 0.1\n',
          newValue: 'margin: 0.05\n',
          accessImpact: false,
        },
      ],
      expiresAt: '2099-01-01T00:00:00.000Z',
    });

    expect(tightenedHtml).not.toContain('This weakens the gate');
    expect(tightenedHtml).not.toContain('Weakens eval quality gate');
  });
});
