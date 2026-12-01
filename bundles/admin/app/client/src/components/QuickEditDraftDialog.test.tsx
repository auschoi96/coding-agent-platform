import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import {
  HARNESS_SETTING_UNTESTED_WARNING,
  HARNESS_TRACING_METASTORE_WARNING,
  MCP_ADD_MDM_CAVEAT,
  MCP_ADD_WARNINGS,
  MCP_KILL_MDM_CAVEAT,
  type PendingDraftProposal,
} from '../../../shared/assistant-types';

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'textarea' | 'input' | 'label') => {
    function MockUi({ children, value }: { children?: ReactNode; value?: string; [k: string]: unknown }) {
      if (tag === 'textarea') return <textarea readOnly value={typeof value === 'string' ? value : ''} />;
      if (tag === 'input') return <input readOnly value={typeof value === 'string' ? value : ''} />;
      if (tag === 'button') return <button type="button">{children}</button>;
      if (tag === 'span') return <span>{children}</span>;
      if (tag === 'label') return <label>{children}</label>;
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
    Checkbox: passthrough('input'),
    Dialog: passthrough('div'),
    DialogContent: passthrough('div'),
    DialogDescription: passthrough('div'),
    DialogFooter: passthrough('div'),
    DialogHeader: passthrough('div'),
    DialogTitle: passthrough('div'),
    Input: passthrough('input'),
    Label: passthrough('label'),
    Select: passthrough('div'),
    SelectContent: passthrough('div'),
    SelectItem: passthrough('div'),
    SelectTrigger: passthrough('div'),
    SelectValue: passthrough('span'),
    Textarea: passthrough('textarea'),
  };
});

import { QUICK_EDIT_ACCESS_WARNING, QuickEditDraftDialog, parseMcpServicesResponse } from './QuickEditDraftDialog';
import { buildQuickConfirmPayload, buildQuickPreviewPayload } from '@/lib/quick-edit-payloads';

describe('QuickEditDraftDialog', () => {
  it('renders access-impacting warning without mentioning kill-switch rules', () => {
    const proposal: PendingDraftProposal = {
      proposalToken: 'tok.sig',
      action: 'edit_inputs',
      displayAction: 'set_model_service_users',
      changeId: 'chg-users-1',
      summary: "Update model_service_users (+1 / -0) in change set 'chg-users-1'",
      touchesAccess: true,
      params: { changeId: 'chg-users-1', add: ['bob@example.com'] },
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
      kitYamlHasComments: false,
      installedDigest: 'b'.repeat(64),
      baseRelease: 'a'.repeat(64),
      expiresAt: '2026-12-01T00:00:00Z',
    };

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{ kind: 'set_model_service_users' }}
          initialProposal={proposal}
        />
      </MemoryRouter>
    );

    const normalized = html.replace(/&#x27;/g, "'").replace(/&#39;/g, "'");
    expect(normalized).toContain('Access-impacting change');
    expect(normalized).toContain(QUICK_EDIT_ACCESS_WARNING);
    expect(normalized).toContain('This edit changes model access grants');
    expect(normalized.toLowerCase()).not.toContain('kill-switch');
  });

  it('builds quick-preview and quick-confirm payloads with only user choices and proposalToken (never editsJson)', () => {
    const killPayload = buildQuickPreviewPayload({
      kind: 'kill_model_service',
      changeId: ' chg-kill-1 ',
      note: ' Incident ',
      service: ' coding_fast ',
      addPrincipalsText: '',
      removePrincipals: [],
      manualRemoveText: '',
      agent: '',
      modelServicesText: '',
      defaultModelsText: '',
    });
    expect(killPayload).toEqual({
      kind: 'kill_model_service',
      changeId: 'chg-kill-1',
      note: 'Incident',
      service: 'coding_fast',
    });
    expect('editsJson' in killPayload).toBe(false);

    const usersPayload = buildQuickPreviewPayload({
      kind: 'set_model_service_users',
      changeId: 'chg-users-1',
      note: '',
      service: '',
      addPrincipalsText: 'bob@example.com, carol@example.com',
      removePrincipals: ['old-group'],
      manualRemoveText: 'extra-group',
      agent: '',
      modelServicesText: '',
      defaultModelsText: '',
    });
    expect(usersPayload).toEqual({
      kind: 'set_model_service_users',
      changeId: 'chg-users-1',
      add: ['bob@example.com', 'carol@example.com'],
      remove: ['old-group', 'extra-group'],
    });
    expect('editsJson' in usersPayload).toBe(false);

    const harnessPayload = buildQuickPreviewPayload({
      kind: 'set_harness_models',
      changeId: 'chg-harness-1',
      note: '',
      service: '',
      addPrincipalsText: '',
      removePrincipals: [],
      manualRemoveText: '',
      agent: 'CODING_AGENT_CLAUDE_CODE',
      modelServicesText: 'cat.cap_gateway.coding_default\ncat.cap_gateway.coding_fast',
      defaultModelsText: 'default_model=cat.cap_gateway.coding_fast',
    });
    expect(harnessPayload).toEqual({
      kind: 'set_harness_models',
      changeId: 'chg-harness-1',
      agent: 'CODING_AGENT_CLAUDE_CODE',
      modelServices: ['cat.cap_gateway.coding_default', 'cat.cap_gateway.coding_fast'],
      defaultModels: { default_model: 'cat.cap_gateway.coding_fast' },
    });
    expect('editsJson' in harnessPayload).toBe(false);

    const confirmPayload = buildQuickConfirmPayload('tok.sig');
    expect(confirmPayload).toEqual({ proposalToken: 'tok.sig' });
    expect('editsJson' in confirmPayload).toBe(false);

    const mcpPayload = buildQuickPreviewPayload({
      kind: 'add_mcp_server',
      changeId: 'chg-mcp-1',
      note: '',
      service: '',
      addPrincipalsText: '',
      removePrincipals: [],
      manualRemoveText: '',
      agent: '',
      modelServicesText: '',
      defaultModelsText: '',
      mcpFqn: 'system.ai.genie_one_mcp',
    });
    expect(mcpPayload).toEqual({
      kind: 'add_mcp_server',
      changeId: 'chg-mcp-1',
      fqn: 'system.ai.genie_one_mcp',
    });
    expect('editsJson' in mcpPayload).toBe(false);

    const addPilotPayload = buildQuickPreviewPayload({
      kind: 'add_model_service',
      changeId: 'chg-add-pilot',
      note: '',
      service: '',
      addPrincipalsText: '',
      removePrincipals: [],
      manualRemoveText: '',
      agent: '',
      modelServicesText: '',
      defaultModelsText: '',
      serviceName: 'coding_opus',
      primaryModel: 'system.ai.databricks-claude-opus-5-5',
      pilotPrincipalsText: 'austin@example.com',
    });
    expect(addPilotPayload).toEqual({
      kind: 'add_model_service',
      changeId: 'chg-add-pilot',
      serviceName: 'coding_opus',
      primaryModel: 'system.ai.databricks-claude-opus-5-5',
      pilotPrincipals: ['austin@example.com'],
      addToExtraModelServices: true,
      addToClaudeModels: false,
      addToCodexModels: false,
    });
  });

  it('renders RED safety-control card for MCP kill, 3 warnings + dashed form for MCP add, and untested + tracing metastore note', () => {
    const killProposal: PendingDraftProposal = {
      proposalToken: 'tok.kill',
      action: 'edit_coding_agent_config',
      displayAction: 'remove_mcp_server',
      changeId: 'chg-kill-mcp-1',
      summary:
        "MCP kill: remove system.ai.genie_one_mcp from every developer's agent config in change set 'chg-kill-mcp-1'",
      touchesAccess: false,
      isSafetyControl: true,
      warnings: ["MCP kill: remove system.ai.genie_one_mcp from every developer's agent config."],
      params: { changeId: 'chg-kill-mcp-1', fqn: 'system.ai.genie_one_mcp' },
      expiresAt: '2026-12-01T00:00:00Z',
    };
    const killHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{ kind: 'remove_mcp_server' }}
          initialProposal={killProposal}
        />
      </MemoryRouter>
    ).replace(/&#x27;|&#39;/g, "'");
    expect(killHtml).toContain('data-safety-control="true"');
    expect(killHtml).toContain('High-priority safety control');
    expect(killHtml).toContain("MCP kill: remove system.ai.genie_one_mcp from every developer's agent config");

    const addHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{ kind: 'add_mcp_server', mcpFqn: 'system.ai.genie_one_mcp' }}
        />
      </MemoryRouter>
    )
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
    for (const w of MCP_ADD_WARNINGS) {
      expect(addHtml).toContain(w);
    }
    expect(addHtml).toContain(MCP_ADD_MDM_CAVEAT);
    expect(addHtml).toContain('[mcp_servers.system-ai-genie_one_mcp.identity]');

    const settingsHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{ kind: 'set_harness_settings', agent: 'CODING_AGENT_CLAUDE_CODE', settingKey: 'tracing' }}
        />
      </MemoryRouter>
    ).replace(/&#x27;|&#39;/g, "'");
    expect(settingsHtml).toContain(HARNESS_SETTING_UNTESTED_WARNING);
    expect(settingsHtml).toContain(HARNESS_TRACING_METASTORE_WARNING);
  });
});

describe('Family B v4 dialog pins (K1, U9)', () => {
  it('K1 + U9: renders MCP kill MDM caveat in form alert and escapes invisible chars in dialog warnings', () => {
    const htmlKill = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{ kind: 'remove_mcp_server', mcpFqn: 'system.ai.genie_one_mcp' }}
        />
      </MemoryRouter>
    )
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
    expect(htmlKill).toContain(MCP_KILL_MDM_CAVEAT);
    expect(htmlKill).toContain(
      'MDM machines keep allowing this server until the package is rebuilt from policies/codex/<env>/requirements.toml.'
    );

    const warnHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{ kind: 'remove_mcp_server', mcpFqn: 'system.ai.genie_one_mcp' }}
          initialProposal={{
            proposalToken: 'tok.kill.u9',
            action: 'edit_coding_agent_config',
            displayAction: 'remove_mcp_server',
            changeId: 'chg-kill-u9',
            summary: 'MCP kill test',
            touchesAccess: false,
            isSafetyControl: true,
            warnings: ['Hidden\u202e\u3164\ufff9warning'],
            params: { changeId: 'chg-kill-u9', fqn: 'system.ai.genie_one_mcp' },
            expiresAt: '2026-12-01T09:00:00Z',
          }}
        />
      </MemoryRouter>
    );
    expect(warnHtml).toContain('border-destructive');
    expect(warnHtml).toContain('Hidden&lt;U+202E&gt;&lt;U+3164&gt;&lt;U+FFF9&gt;warning');
  });

  it('displays truncation warning when /api/cc/mcp-services returns truncated: true', () => {
    const parsed = parseMcpServicesResponse({
      services: [{ name: 'cat.cap_mcp.docs', dashedName: 'cat-cap_mcp-docs', connectionType: 'HTTP' }],
      truncated: true,
      warning: 'Showing the first 200 MCP services; enter a full FQN manually if yours is missing.',
    });
    expect(parsed.warning).toBe('Showing the first 200 MCP services; enter a full FQN manually if yours is missing.');
    expect(parseMcpServicesResponse({ services: [], truncated: false, warning: 'ignored' }).warning).toBeNull();

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{ kind: 'add_mcp_server' }}
          initialMcpServices={parsed.services}
          initialMcpServicesWarning={parsed.warning}
        />
      </MemoryRouter>
    )
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');
    expect(html).toContain('Showing the first 200 MCP services; enter a full FQN manually if yours is missing.');
  });
});
