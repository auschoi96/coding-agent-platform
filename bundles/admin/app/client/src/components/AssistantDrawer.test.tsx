import { escapeInvisibleChars as _escapeInvisibleCharsCf } from '../lib/assistant';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import type { PendingDraftProposal } from '../../../shared/assistant-types';
import { KIT_YAML_COMMENTS_DROP_NOTICE } from '../../../shared/assistant-types';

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

import { DraftProposalCard } from './AssistantDrawer';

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
    expect(_escapeInvisibleCharsCf('Ruby\ufff9text')).toBe('Ruby<U+FFF9>text');
  });
});
