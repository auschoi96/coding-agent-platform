import { act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import {
  HARNESS_SETTING_UNTESTED_WARNING,
  HARNESS_TRACING_METASTORE_WARNING,
  MCP_ADD_MDM_CAVEAT,
  MCP_ADD_WARNINGS,
  MCP_KILL_MDM_CAVEAT,
  OFFER_SYSTEM_AI_ACK_LABEL,
  OFFER_SYSTEM_AI_WARNINGS,
  type PendingDraftProposal,
} from '@app/shared/assistant-types';
import { installTestDom, mountReact } from '../lib/test-dom';

interface CapturedButton {
  disabled: boolean;
  variant?: string;
  onClick?: () => void;
  label: string;
}

interface CapturedCheckbox {
  checked: boolean;
  ariaLabel?: string;
  onCheckedChange?: (checked: boolean | 'indeterminate') => void;
}

const uiCapture: {
  buttons: CapturedButton[];
  checkboxes: CapturedCheckbox[];
} = {
  buttons: [],
  checkboxes: [],
};

function resetUiCapture(): void {
  uiCapture.buttons.length = 0;
  uiCapture.checkboxes.length = 0;
}

function nodeText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join('');
  return '';
}

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'textarea' | 'input' | 'label' | 'checkbox') => {
    function MockUi({
      children,
      value,
      variant,
      disabled,
      checked,
      onClick,
      onCheckedChange,
      ...rest
    }: {
      children?: ReactNode;
      value?: string;
      variant?: string;
      disabled?: boolean;
      checked?: boolean;
      onClick?: () => void;
      onCheckedChange?: (checked: boolean | 'indeterminate') => void;
      [k: string]: unknown;
    }) {
      const attrs: Record<string, string> = {};
      if (variant) attrs['data-variant'] = variant;
      if (typeof value === 'string') attrs['data-value'] = value;
      if (typeof rest.className === 'string') attrs.className = rest.className;
      if (tag === 'textarea') {
        return (
          <textarea
            readOnly
            value={typeof value === 'string' ? value : ''}
            placeholder={typeof rest.placeholder === 'string' ? rest.placeholder : undefined}
          />
        );
      }
      if (tag === 'checkbox') {
        const ariaLabel = typeof rest['aria-label'] === 'string' ? rest['aria-label'] : undefined;
        uiCapture.checkboxes.push({
          checked: Boolean(checked),
          ariaLabel,
          onCheckedChange,
        });
        return <input type="checkbox" readOnly checked={Boolean(checked)} aria-label={ariaLabel} />;
      }
      if (tag === 'input') return <input readOnly value={typeof value === 'string' ? value : ''} />;
      if (tag === 'button') {
        uiCapture.buttons.push({
          disabled: Boolean(disabled),
          variant,
          onClick,
          label: nodeText(children),
        });
        return (
          <button type="button" disabled={Boolean(disabled)} {...attrs}>
            {children}
          </button>
        );
      }
      if (tag === 'span') return <span {...attrs}>{children}</span>;
      if (tag === 'label') return <label>{children}</label>;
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
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardDescription: passthrough('div'),
    CardFooter: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Checkbox: passthrough('checkbox'),
    Dialog: passthrough('div'),
    DialogContent: passthrough('div'),
    DialogDescription: passthrough('div'),
    DialogFooter: passthrough('div'),
    DialogHeader: passthrough('div'),
    DialogTitle: passthrough('div'),
    Empty: passthrough('div'),
    EmptyDescription: passthrough('div'),
    EmptyHeader: passthrough('div'),
    EmptyTitle: passthrough('div'),
    Input: passthrough('input'),
    Label: passthrough('label'),
    Select: passthrough('div'),
    SelectContent: passthrough('div'),
    SelectItem: passthrough('div'),
    SelectTrigger: passthrough('div'),
    SelectValue: passthrough('span'),
    Skeleton: passthrough('div'),
    Textarea: passthrough('textarea'),
  };
});

import {
  QUICK_EDIT_ACCESS_WARNING,
  QuickEditDraftDialog,
  parseMcpServicesResponse,
} from '@/components/QuickEditDraftDialog';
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

    const tracingHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{
            kind: 'set_harness_settings',
            agent: 'CODING_AGENT_CLAUDE_CODE',
            settingKey: 'tracing',
            tracingEnabled: false,
          }}
        />
      </MemoryRouter>
    ).replace(/&#x27;|&#39;/g, "'");
    expect(tracingHtml).toContain('quick-tracing-control');
    expect(tracingHtml).toContain('class="text-xs"');
    expect(tracingHtml).toContain('Stores prompts, tool I/O, and replies in the workspace trace table');
    expect(tracingHtml).toContain('ug claude');
    expect(tracingHtml).toContain('bare <code>codex</code>, and the Codex app');
    expect(tracingHtml).toContain("Copilot CLI isn't traced on this kit's <code>ug</code> release");
    expect(tracingHtml).not.toContain('v0.2.1');
    expect(tracingHtml).toContain(HARNESS_TRACING_METASTORE_WARNING);
    expect(tracingHtml).not.toContain('Experimental / Untested Setting');
    expect(tracingHtml).not.toContain('X-Custom-Header');
    expect(tracingHtml).toContain('data-testid="quick-tracing-control"><label>Tracing</label><div data-value="false">');

    const tracingOnHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{
            kind: 'set_harness_settings',
            agent: 'CODING_AGENT_CLAUDE_CODE',
            settingKey: 'tracing',
            tracingEnabled: true,
          }}
        />
      </MemoryRouter>
    );
    expect(tracingOnHtml).toContain(
      'data-testid="quick-tracing-control"><label>Tracing</label><div data-value="true">'
    );

    const headersHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{ kind: 'set_harness_settings', agent: 'CODING_AGENT_CLAUDE_CODE', settingKey: 'http_headers' }}
        />
      </MemoryRouter>
    ).replace(/&#x27;|&#39;/g, "'");
    expect(headersHtml).toContain(HARNESS_SETTING_UNTESTED_WARNING);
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

describe('Tier 2 offer_system_ai_model dialog & high-risk confirmation card', () => {
  it('builds strict offer_system_ai_model quick-preview and quick-confirm payloads', () => {
    const unackedPreview = buildQuickPreviewPayload({
      kind: 'offer_system_ai_model',
      changeId: ' chg-offer-1 ',
      note: ' Direct model ',
      service: '',
      addPrincipalsText: '',
      removePrincipals: [],
      manualRemoveText: '',
      agent: ' CODING_AGENT_CLAUDE_CODE ',
      modelServicesText: '',
      defaultModelsText: '',
      systemAiModel: ' system.ai.databricks-claude-sonnet-4-5 ',
      acknowledgedRisks: false,
    });
    expect(unackedPreview).toEqual({
      kind: 'offer_system_ai_model',
      changeId: 'chg-offer-1',
      note: 'Direct model',
      agent: 'CODING_AGENT_CLAUDE_CODE',
      model: 'system.ai.databricks-claude-sonnet-4-5',
      acknowledged_risks: false,
    });

    const ackedPreview = buildQuickPreviewPayload({
      kind: 'offer_system_ai_model',
      changeId: 'chg-offer-1',
      note: '',
      service: '',
      addPrincipalsText: '',
      removePrincipals: [],
      manualRemoveText: '',
      agent: 'CODING_AGENT_CLAUDE_CODE',
      modelServicesText: '',
      defaultModelsText: '',
      systemAiModel: 'system.ai.databricks-claude-sonnet-4-5',
      acknowledgedRisks: true,
    });
    expect(ackedPreview.acknowledged_risks).toBe(true);
    expect('setAsDefault' in ackedPreview).toBe(false);
    expect('set_as_default' in ackedPreview).toBe(false);

    expect(buildQuickConfirmPayload('tok.1', { acknowledgedRisks: false })).toEqual({ proposalToken: 'tok.1' });
    expect(buildQuickConfirmPayload('tok.1', { acknowledgedRisks: true })).toEqual({
      proposalToken: 'tok.1',
      acknowledgedRisks: true,
    });
  });

  it('fresh install, no data: renders offer_system_ai_model form and confirmation card with red border, all 4 verbatim warnings, escaped invisible chars, and unchecked acknowledgement disabling buttons', () => {
    // 1. Form view (fresh install, no context loaded yet)
    resetUiCapture();
    const formHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog open onOpenChange={vi.fn()} initial={{ kind: 'offer_system_ai_model' }} />
      </MemoryRouter>
    )
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/&amp;/g, '&');

    expect(formHtml).toContain('border-destructive');
    expect(formHtml).toContain("The kill switch can't stop it.");
    expect(formHtml).toContain('It has no kit rate limit.');
    expect(formHtml).toContain('Every account user with system.ai access can call it anyway.');
    expect(formHtml).toContain("The kit hasn't tested a direct entry in a client list.");
    expect(formHtml).toContain(OFFER_SYSTEM_AI_ACK_LABEL);

    const formAckCheckbox = uiCapture.checkboxes.find((c) => c.ariaLabel === OFFER_SYSTEM_AI_ACK_LABEL);
    expect(formAckCheckbox?.checked).toBe(false);
    const previewBtn = uiCapture.buttons.find((b) => b.label.includes('Preview diff'));
    expect(previewBtn?.disabled).toBe(true);

    // 2. Confirmation card view (fresh install: [] -> [system.ai.*]) + invisible char escaping
    resetUiCapture();
    const offerProposal: PendingDraftProposal = {
      proposalToken: 'tok.offer.dialog.1',
      action: 'offer_system_ai_model',
      displayAction: 'offer_system_ai_model',
      changeId: 'chg-offer\u200B-1',
      summary: 'Offer direct\u202E model on fresh install',
      touchesAccess: false,
      isSafetyControl: true,
      requiresRiskAcknowledgement: true,
      warnings: [...OFFER_SYSTEM_AI_WARNINGS, 'Invisible\u3164\uFFF9\uE000\u{E0001}tail'],
      params: {
        changeId: 'chg-offer-1',
        agent: 'CODING_AGENT_CLAUDE_CODE',
        model: 'system.ai.databricks-claude-sonnet-4-5',
      },
      diffLines: [
        {
          file: 'coding-agent-config.json',
          path: 'enabled_agents[CODING_AGENT_CLAUDE_CODE].config.models.model_services',
          op: 'set',
          oldValue: [],
          newValue: ['system.ai.databricks-claude-sonnet-4-5\u200B'],
          accessImpact: false,
        },
      ],
      installedDigest: 'a'.repeat(64),
      baseRelease: 'b'.repeat(64),
      expiresAt: '2026-12-01T10:00:00Z',
    };

    const cardHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{ kind: 'offer_system_ai_model' }}
          initialProposal={offerProposal}
        />
      </MemoryRouter>
    )
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');

    expect(cardHtml).toContain('data-safety-control="true"');
    expect(cardHtml).toContain('border-destructive');
    expect(cardHtml).toContain('High-priority safety control');
    for (const w of OFFER_SYSTEM_AI_WARNINGS) {
      expect(cardHtml).toContain(w);
    }
    expect(cardHtml).toContain(OFFER_SYSTEM_AI_ACK_LABEL);
    expect(cardHtml).toContain('chg-offer<U+200B>-1');
    expect(cardHtml).toContain('Offer direct<U+202E> model on fresh install');
    expect(cardHtml).toContain('Invisible<U+3164><U+FFF9><U+E000><U+E0001>tail');
    expect(cardHtml).toContain('system.ai.databricks-claude-sonnet-4-5<U+200B>');

    const confirmAckBox = uiCapture.checkboxes.find((c) => c.ariaLabel === OFFER_SYSTEM_AI_ACK_LABEL);
    expect(confirmAckBox?.checked).toBe(false);
    const confirmBtn = uiCapture.buttons.find((b) => b.label.includes('Confirm & Draft'));
    expect(confirmBtn?.disabled).toBe(true);
    expect(confirmBtn?.variant).toBe('destructive');
  });

  it('keeps Confirm & Draft disabled in QuickEditDraftDialog until acknowledgement checkbox is strictly checked === true, then POSTs acknowledgedRisks: true', async () => {
    const dom = installTestDom();
    const prevFetch = globalThis.fetch;
    try {
      const confirmRequests: Array<Record<string, unknown>> = [];
      globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === '/api/cc/draft/quick-context') {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                catalog: 'cat',
                target: 'prod',
                defaultAgent: 'CODING_AGENT_CLAUDE_CODE',
                killableServices: [],
                killedModelServices: [],
                grantedHarnessServices: [],
                modelServiceUsers: [],
                harnessAgents: [],
                mcpServers: [],
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } }
            )
          );
        }
        if (url === '/api/cc/draft/quick-confirm') {
          confirmRequests.push(
            typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {}
          );
          return Promise.resolve(
            new Response(
              JSON.stringify({
                runId: 9888,
                jobId: 777,
                url: null,
                changeId: 'chg-offer-live-1',
                changeUrl: '/change-sets/chg-offer-live-1',
              }),
              { status: 202, headers: { 'Content-Type': 'application/json' } }
            )
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ state: 'QUEUED', result: null, refusedReason: null }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        );
      }) as typeof fetch;

      const stableInitial = { kind: 'offer_system_ai_model' as const };
      const stableProposal: PendingDraftProposal = {
        proposalToken: 'tok.offer.live.1',
        action: 'offer_system_ai_model',
        displayAction: 'offer_system_ai_model',
        changeId: 'chg-offer-live-1',
        summary: "Offer direct model 'system.ai.databricks-claude-sonnet-4-5'",
        touchesAccess: false,
        isSafetyControl: true,
        requiresRiskAcknowledgement: true,
        warnings: [...OFFER_SYSTEM_AI_WARNINGS],
        params: {
          changeId: 'chg-offer-live-1',
          agent: 'CODING_AGENT_CLAUDE_CODE',
          model: 'system.ai.databricks-claude-sonnet-4-5',
        },
        installedDigest: 'a'.repeat(64),
        baseRelease: 'b'.repeat(64),
        expiresAt: '2026-12-01T10:00:00Z',
      };

      resetUiCapture();
      const mounted = mountReact(
        <MemoryRouter>
          <QuickEditDraftDialog open onOpenChange={vi.fn()} initial={stableInitial} initialProposal={stableProposal} />
        </MemoryRouter>,
        dom.container
      );
      await act(async () => {
        await Promise.resolve();
      });

      const ackBox = uiCapture.checkboxes.filter((c) => c.ariaLabel === OFFER_SYSTEM_AI_ACK_LABEL).pop();
      const confirmBtn = uiCapture.buttons.filter((b) => b.label.includes('Confirm & Draft')).pop();
      expect(ackBox?.checked).toBe(false);
      expect(confirmBtn?.disabled).toBe(true);

      // Direct click while unchecked MUST NOT call /api/cc/draft/quick-confirm
      await act(async () => {
        confirmBtn?.onClick?.();
        await Promise.resolve();
      });
      expect(confirmRequests).toHaveLength(0);

      // Checking with strict true enables Confirm & Draft
      resetUiCapture();
      act(() => {
        ackBox?.onCheckedChange?.(true);
      });
      const firstAckBox = uiCapture.checkboxes.filter((c) => c.ariaLabel === OFFER_SYSTEM_AI_ACK_LABEL).pop();
      const firstEnabledConfirm = uiCapture.buttons.filter((b) => b.label.includes('Confirm & Draft')).pop();
      expect(firstAckBox?.checked).toBe(true);
      expect(firstEnabledConfirm?.disabled).toBe(false);

      // Non-boolean truthy value ('indeterminate') flips back to false and disables Confirm & Draft
      resetUiCapture();
      act(() => {
        firstAckBox?.onCheckedChange?.('indeterminate');
      });
      const afterIndeterminateBox = uiCapture.checkboxes.filter((c) => c.ariaLabel === OFFER_SYSTEM_AI_ACK_LABEL).pop();
      const afterIndeterminateConfirm = uiCapture.buttons.filter((b) => b.label.includes('Confirm & Draft')).pop();
      expect(afterIndeterminateBox?.checked).toBe(false);
      expect(afterIndeterminateConfirm?.disabled).toBe(true);

      // Re-checking with strict true enables Confirm & Draft again
      resetUiCapture();
      act(() => {
        afterIndeterminateBox?.onCheckedChange?.(true);
      });
      const enabledConfirm = uiCapture.buttons.filter((b) => b.label.includes('Confirm & Draft')).pop();
      expect(enabledConfirm?.disabled).toBe(false);

      // Clicking Confirm & Draft POSTs proposalToken + acknowledgedRisks: true
      await act(async () => {
        enabledConfirm?.onClick?.();
        await Promise.resolve();
      });
      expect(confirmRequests).toEqual([
        {
          proposalToken: 'tok.offer.live.1',
          acknowledgedRisks: true,
        },
      ]);

      mounted.unmount();
    } finally {
      globalThis.fetch = prevFetch;
      dom.cleanup();
    }
  });

  it('renders red gate-weakening warnings on preview when proposal weakens the gate and omits them otherwise', () => {
    const weakeningProposal: PendingDraftProposal = {
      proposalToken: 'tok.weaken',
      action: 'edit_eval_suite',
      displayAction: 'edit_eval_suite',
      changeId: 'chg-suite-weaken',
      summary: "Update own-work eval profile 'own-work'",
      touchesAccess: false,
      gateWeakeningWarnings: [
        'This weakens the gate: margin 0.05 → 0.1',
        "This weakens the gate: kind capability → regression — Safe and Better can't be shown; regression suites only catch Worse and Broken",
      ],
      params: { changeId: 'chg-suite-weaken', suiteName: 'own-work' },
      diffLines: [
        {
          file: 'evals/harbor/envs/prod/suites/own-work.profile.yaml',
          path: 'own-work.profile.yaml',
          op: 'set',
          oldValue: 'margin: 0.05\n',
          newValue: 'margin: 0.1\nkind: "regression"\n',
          accessImpact: false,
        },
      ],
      kitYamlHasComments: false,
      installedDigest: 'b'.repeat(64),
      baseRelease: 'a'.repeat(64),
      expiresAt: '2099-01-01T00:00:00Z',
    };

    const html = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{ kind: 'set_harness_models' }}
          initialProposal={weakeningProposal}
        />
      </MemoryRouter>
    );

    const normalized = html.replace(/&#x27;/g, "'").replace(/&#39;/g, "'");
    expect(normalized).toContain('Weakens eval quality gate (2)');
    expect(normalized).toContain('This weakens the gate: margin 0.05 → 0.1');
    expect(normalized).toContain(
      "This weakens the gate: kind capability → regression — Safe and Better can't be shown; regression suites only catch Worse and Broken"
    );
  });

  it('E13: offers agent_native_config (never legacy agent_native_settings) in set_harness_settings dialog', () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog open onOpenChange={vi.fn()} initial={{ kind: 'set_harness_settings' }} />
      </MemoryRouter>
    );
    expect(html).toContain('agent_native_config');
    expect(html).not.toContain('agent_native_settings');
  });

  it('Step 6 fold-ins: uses plain harness names (never raw CODING_AGENT_CODEX labels) and shows locked harness + current settings when opened from a harness row', () => {
    const harnessesHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog open onOpenChange={vi.fn()} initial={{ kind: 'set_harnesses' }} />
      </MemoryRouter>
    );
    expect(harnessesHtml).toContain('>Claude Code<');
    expect(harnessesHtml).toContain('>Codex<');
    expect(harnessesHtml).not.toContain('>CODING_AGENT_CODEX<');
    expect(harnessesHtml).not.toContain('>CODING_AGENT_CLAUDE_CODE<');

    const offerHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog open onOpenChange={vi.fn()} initial={{ kind: 'offer_system_ai_model' }} />
      </MemoryRouter>
    );
    expect(offerHtml).toContain('>Claude Code<');
    expect(offerHtml).toContain('>Codex<');
    expect(offerHtml).not.toContain('>CODING_AGENT_CODEX<');

    const lockedSettingsHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{
            kind: 'set_harness_settings',
            agent: 'CODING_AGENT_CLAUDE_CODE',
            settingKey: 'tracing',
            tracingEnabled: true,
            smartRoutingEnabled: false,
            httpHeaderKeys: ['x-team-id'],
            lockAgent: true,
          }}
        />
      </MemoryRouter>
    );
    expect(lockedSettingsHtml).toContain('Edit Claude Code settings');
    expect(lockedSettingsHtml).toContain('Current settings for Claude Code');
    expect(lockedSettingsHtml).toContain('Tracing:');
    expect(lockedSettingsHtml).toContain('Smart routing:');
    expect(lockedSettingsHtml).toContain('x-team-id');
    expect(lockedSettingsHtml).not.toContain('>CODING_AGENT_CLAUDE_CODE<');

    // Known unset tracing (parts path succeeded with tracingEnabled: null, tracingKnown: true) -> "Off (not set)"
    const knownUnsetHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{
            kind: 'set_harness_settings',
            agent: 'CODING_AGENT_CODEX',
            settingKey: 'tracing',
            tracingEnabled: null,
            tracingKnown: true,
            lockAgent: true,
          }}
        />
      </MemoryRouter>
    );
    expect(knownUnsetHtml).toContain('Edit Codex settings');
    expect(knownUnsetHtml).toContain('data-testid="quick-current-tracing-value">Off (not set)<');

    // C1: unknown tracing state (read failed: tracingKnown: false/omitted) shows Unknown, leaves Select unselected (not false), and prompts choice
    const unknownTracingHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{
            kind: 'set_harness_settings',
            agent: 'CODING_AGENT_CLAUDE_CODE',
            settingKey: 'tracing',
            tracingEnabled: null,
            tracingKnown: false,
            lockAgent: true,
          }}
        />
      </MemoryRouter>
    );
    expect(unknownTracingHtml).toContain('data-testid="quick-current-tracing-value">Unknown<');
    expect(unknownTracingHtml).not.toContain('Off (not set)');
    expect(unknownTracingHtml).toContain(
      'data-testid="quick-tracing-control"><label>Tracing</label><div data-value="">'
    );
    expect(unknownTracingHtml).toContain('Choose On or Off');

    // 4c: Turn off dialog title matches button and states consequence in one sentence
    const turnOffHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{ kind: 'kill_model_service', service: 'coding_fast' }}
        />
      </MemoryRouter>
    );
    expect(turnOffHtml).toContain('Turn off coding_fast');
    expect(turnOffHtml).toContain('quick-kill-consequence');
    expect(turnOffHtml).toContain('restore it anytime from Catalog with Turn on');

    // Add model service pilot principals placeholder uses generic alice@example.com (never personal email)
    const addModelHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog open onOpenChange={vi.fn()} initial={{ kind: 'add_model_service' }} />
      </MemoryRouter>
    );
    expect(addModelHtml).toContain('placeholder="alice@example.com"');
    expect(addModelHtml).not.toContain('austin@example.com');
  });
});
