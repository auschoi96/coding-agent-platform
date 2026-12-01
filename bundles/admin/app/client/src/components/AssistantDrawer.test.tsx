import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PendingDraftProposal } from '../../../shared/assistant-types';
import { KIT_YAML_COMMENTS_DROP_NOTICE } from '../../../shared/assistant-types';
import { FIRST_TIMER_STARTER_PROMPTS, OPERATIONAL_STARTER_PROMPTS } from '../../../shared/tour-content';
import { escapeInvisibleChars, formatDiffValue } from '../lib/assistant';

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
    expect(normalized).not.toContain('High-priority safety control');
    expect(normalized).not.toContain('data-safety-control="true"');
  });

  it('B8: renders red safety-control banner when isSafetyControl=true and escapes invisible Unicode in diff & warnings', () => {
    const html = renderCard({
      proposalToken: 'tok.safety',
      action: 'edit_coding_agent_config',
      displayAction: 'remove_mcp_server',
      changeId: 'kill-mcp-1',
      summary: "MCP kill: remove system.ai.genie_one_mcp in change set 'kill-mcp-1'",
      touchesAccess: false,
      isSafetyControl: true,
      warnings: ['Warning with invisible\u200B and tag\u{E0001} and PUA\uE000'],
      params: { changeId: 'kill-mcp-1', fqn: 'system.ai.genie_one_mcp' },
      diffLines: [
        {
          file: 'coding-agent-config.json',
          path: 'mcp_servers.names',
          op: 'remove',
          oldValue: ['system.ai.genie_one_mcp\u200B'],
          newValue: [],
          accessImpact: false,
        },
      ],
      kitYamlHasComments: false,
      installedDigest: 'b'.repeat(64),
      baseRelease: 'a'.repeat(64),
      expiresAt: '2026-11-30T01:00:00Z',
    });

    const normalized = html
      .replace(/&#x27;/g, "'")
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
    expect(normalized).toContain('data-safety-control="true"');
    expect(normalized).toContain('High-priority safety control');
    expect(normalized).toContain('<span data-variant="destructive">remove_mcp_server</span>');
    expect(normalized).toContain('<U+200B>');
    expect(normalized).toContain('<U+E0001>');
    expect(normalized).toContain('<U+E000>');
  });
});

describe('escapeInvisibleChars Cf coverage (U+FFF9)', () => {
  it('escapes Cf characters outside Default_Ignorable_Code_Point such as U+FFF9', () => {
    expect(escapeInvisibleChars('Ruby\ufff9text')).toBe('Ruby<U+FFF9>text');
  });
});

describe('Family B v4 card pins (U5, U6, U7, B8)', () => {
  it('U5 + U6/U7: escapes Hangul filler U+3164, C1 CSI U+009B, and invisible chars in formatDiffValue and rendered diff rows', () => {
    expect(escapeInvisibleChars('a\u3164b')).toBe('a<U+3164>b');
    expect(escapeInvisibleChars('a\u009bb')).toBe('a<U+009B>b');
    expect(formatDiffValue('val\u202e\u3164\ufff9', 'new')).toContain('<U+202E><U+3164><U+FFF9>');
    expect(formatDiffValue({ note: 'a\u3164b' }, 'new')).toContain('<U+3164>');
    const html = renderCard({
      proposalToken: 'tok-v4',
      action: 'edit_coding_agent_config',
      displayAction: 'remove_mcp_server',
      changeId: 'kill-mcp-v4',
      summary: 'MCP kill test',
      touchesAccess: false,
      isSafetyControl: true,
      warnings: ['Plain warning with zero invisible chars.'],
      params: { changeId: 'kill-mcp-v4', fqn: 'system.ai.genie_one_mcp' },
      installedDigest: 'a'.repeat(64),
      baseRelease: 'b'.repeat(64),
      diffLines: [
        {
          file: 'coding-agent-config.json',
          path: 'http_headers.X-Test',
          op: 'set',
          oldValue: 'old\u202e',
          newValue: 'new\u3164\ufff9',
          accessImpact: false,
        },
      ],
      expiresAt: '2026-12-01T09:00:00Z',
    });
    // B8: red destructive border for isSafetyControl
    expect(html).toContain('border-destructive');
    // U6/U7: invisible chars inside diffLines (NOT warning text) are visibly escaped
    expect(html).toContain('&lt;U+202E&gt;');
    expect(html).toContain('&lt;U+3164&gt;');
    expect(html).toContain('&lt;U+FFF9&gt;');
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
