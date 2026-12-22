import { StrictMode, act, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AssistantSessionDetail,
  AssistantSessionSummary,
  AssistantSseEvent,
  AssistantUsageTotals,
  PendingDraftProposal,
} from '@app/shared/assistant-types';
import {
  KIT_YAML_COMMENTS_DROP_NOTICE,
  OFFER_SYSTEM_AI_ACK_LABEL,
  OFFER_SYSTEM_AI_WARNINGS,
} from '@app/shared/assistant-types';
import { FIRST_TIMER_STARTER_PROMPTS, OPERATIONAL_STARTER_PROMPTS } from '@app/shared/tour-content';
import * as assistantLib from '@/lib/assistant';
import * as optimistic from '@/lib/assistant-optimistic';
import { installTestDom, mountReact } from '../lib/test-dom';

const { confirmAssistantDraft, escapeInvisibleChars, formatDiffValue } = assistantLib;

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

vi.mock('lucide-react', () => {
  const icon = (name: string) =>
    function MockIcon() {
      return <span data-icon={name} />;
    };
  return {
    AlertTriangle: icon('AlertTriangle'),
    ArrowRight: icon('ArrowRight'),
    Bot: icon('Bot'),
    CheckCircle2: icon('CheckCircle2'),
    ChevronDown: icon('ChevronDown'),
    ChevronRight: icon('ChevronRight'),
    Clock: icon('Clock'),
    Eye: icon('Eye'),
    FileDiff: icon('FileDiff'),
    FilePlus2: icon('FilePlus2'),
    History: icon('History'),
    MessageSquarePlus: icon('MessageSquarePlus'),
    Send: icon('Send'),
    ShieldAlert: icon('ShieldAlert'),
    Sparkles: icon('Sparkles'),
    Square: icon('Square'),
    Trash2: icon('Trash2'),
    Wrench: icon('Wrench'),
    XCircle: icon('XCircle'),
  };
});

vi.mock('@databricks/appkit-ui/react', () => {
  const passthrough = (tag: 'div' | 'span' | 'button' | 'textarea' | 'hr' | 'checkbox') => {
    function MockUi({
      children,
      variant,
      value,
      disabled,
      checked,
      onClick,
      onCheckedChange,
      onSelect,
      onChange,
      role,
      type,
      'aria-label': ariaLabel,
    }: {
      children?: ReactNode;
      variant?: string;
      value?: string;
      disabled?: boolean;
      checked?: boolean;
      onClick?: () => void;
      onCheckedChange?: (checked: boolean | 'indeterminate') => void;
      onSelect?: () => void;
      onChange?: (e: { target: { value: string } }) => void;
      role?: string;
      type?: 'button' | 'submit' | 'reset';
      'aria-label'?: string;
      [k: string]: unknown;
    }) {
      const attrs = {
        ...(variant ? { 'data-variant': variant } : {}),
        ...(role ? { role } : {}),
        ...(ariaLabel ? { 'aria-label': ariaLabel } : {}),
      };
      if (tag === 'hr') return <hr {...attrs} />;
      if (tag === 'textarea') {
        return (
          <textarea
            {...attrs}
            value={typeof value === 'string' ? value : ''}
            onChange={onChange ?? (() => {})}
            disabled={disabled}
          />
        );
      }
      if (tag === 'checkbox') {
        uiCapture.checkboxes.push({
          checked: Boolean(checked),
          ariaLabel,
          onCheckedChange,
        });
        return <input type="checkbox" readOnly checked={Boolean(checked)} aria-label={ariaLabel} />;
      }
      if (tag === 'button') {
        uiCapture.buttons.push({
          disabled: Boolean(disabled),
          variant,
          onClick,
          label: nodeText(children),
        });
        return (
          <button type={type ?? 'button'} onClick={onClick} disabled={Boolean(disabled)} {...attrs}>
            {children}
          </button>
        );
      }
      if (tag === 'span') return <span {...attrs}>{children}</span>;
      return (
        <div {...attrs} onClick={onSelect ?? onClick}>
          {children}
        </div>
      );
    }
    return MockUi;
  };
  return {
    Alert: passthrough('div'),
    AlertDescription: passthrough('div'),
    AlertTitle: passthrough('div'),
    Badge: passthrough('span'),
    Button: passthrough('button'),
    Checkbox: passthrough('checkbox'),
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
import { MemoryStorage } from '../lib/test-dom';
import type { ContextView } from '@/lib/types';
import { AssistantDrawer, DraftProposalCard } from '@/components/AssistantDrawer';
import { markGettingStartedCompleted } from '@/components/GettingStartedCard';

function renderCard(
  proposal: PendingDraftProposal,
  state: React.ComponentProps<typeof DraftProposalCard>['state'] = { status: 'idle' }
): string {
  return renderToStaticMarkup(
    <MemoryRouter>
      <DraftProposalCard
        proposal={proposal}
        state={state}
        onConfirm={vi.fn()}
        onRequestRepropose={vi.fn()}
        onNavigate={vi.fn()}
      />
    </MemoryRouter>
  );
}

describe('DraftProposalCard (server-rendered diff table, comment-drop notice, and access alert)', () => {
  const staging: PendingDraftProposal = {
    proposalToken: 'tok.sig',
    action: 'stage_byo_study_config',
    changeId: 'study-1',
    summary: 'Stage study files',
    touchesAccess: false,
    params: {},
    installedDigest: 'b'.repeat(64),
    baseRelease: 'a'.repeat(64),
    expiresAt: '2026-11-30T01:00:00Z',
  };
  const confirmation = {
    runId: 0,
    jobId: 0,
    url: null,
    changeId: staging.changeId,
    action: staging.action,
    changeUrl: '/evals?view=studio&study=study-1',
  };

  it('distinguishes staging study files from starting a draft or measurement', () => {
    const html = renderCard(staging);
    expect(html).toContain('Confirm &amp; Stage');
    expect(html).toContain('No measurement will start.');
    expect(html).not.toContain('Confirm &amp; Draft');
  });

  it('shows the actual staging receipt without watching a nonexistent job', () => {
    const root = '/Volumes/catalog/schema/config/study-1';
    const html = renderCard(staging, {
      status: 'confirmed',
      result: {
        ...confirmation,
        staged: {
          study_id: 'study-1',
          bundle_slug: 'bundle',
          combined_slug: 'study-1-bundle',
          root_volume_path: root,
          command_config_dir: null,
          command_setup_requirements: null,
          claude_dropins_dir: null,
          subagents_dir: null,
          instructions_file: null,
          files: [{ relPath: 'config.json', volumePath: `${root}/config.json`, bytes: 2, sha256: 'c'.repeat(64) }],
        },
      },
    });
    expect(html).toContain('Staged 1 file for study study-1');
    expect(html).toContain(root);
    expect(html).toContain('href="/evals?view=studio"');
    expect(html).not.toMatch(/approval|run #?0/i);
  });

  it('does not claim success when a staging receipt is missing', () => {
    const html = renderCard(staging, { status: 'confirmed', result: confirmation });
    expect(html).toContain('Staging receipt unavailable');
    expect(html).not.toMatch(/approval|run #?0/i);
  });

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

  function renderDrawer(setup: 'fresh' | 'completed') {
    const store = new MemoryStorage();
    vi.stubGlobal('localStorage', store);
    if (setup === 'completed') {
      markGettingStartedCompleted('prod_cat', 'alice@example.com', store);
    }

    return renderToStaticMarkup(
      <KitContext.Provider value={ctx}>
        <MemoryRouter initialEntries={['/']}>
          <AssistantDrawer open={true} onOpenChange={vi.fn()} />
        </MemoryRouter>
      </KitContext.Provider>
    );
  }

  it('renders FIRST_TIMER_STARTER_PROMPTS first ahead of operational prompts when setup is not yet complete', () => {
    const html = renderDrawer('fresh');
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
    const html = renderDrawer('completed');

    for (const firstTimerPrompt of FIRST_TIMER_STARTER_PROMPTS) {
      expect(html).not.toContain(firstTimerPrompt);
    }
    for (const opPrompt of OPERATIONAL_STARTER_PROMPTS) {
      expect(html).toContain(opPrompt);
    }
  });
});

describe('Tier 2 offer_system_ai_model high-risk confirmation card', () => {
  it('fresh install, no data: DraftProposalCard renders minimal empty model_services -> [system.ai.*] diff with red high-risk card, all 4 verbatim warnings, and unchecked acknowledgement disabling Confirm', () => {
    resetUiCapture();
    const proposal: PendingDraftProposal = {
      proposalToken: 'tok.offer.fresh',
      action: 'offer_system_ai_model',
      displayAction: 'offer_system_ai_model',
      changeId: 'offer-sysai-fresh-1',
      summary:
        "Offer direct model 'system.ai.databricks-claude-sonnet-4-5' on CODING_AGENT_CLAUDE_CODE in change set 'offer-sysai-fresh-1'",
      touchesAccess: false,
      isSafetyControl: true,
      requiresRiskAcknowledgement: true,
      warnings: [...OFFER_SYSTEM_AI_WARNINGS],
      params: {
        changeId: 'offer-sysai-fresh-1',
        agent: 'CODING_AGENT_CLAUDE_CODE',
        model: 'system.ai.databricks-claude-sonnet-4-5',
      },
      diffLines: [
        {
          file: 'coding-agent-config.json',
          path: 'enabled_agents[CODING_AGENT_CLAUDE_CODE].config.models.model_services',
          op: 'set',
          oldValue: [],
          newValue: ['system.ai.databricks-claude-sonnet-4-5'],
          accessImpact: false,
        },
      ],
      kitYamlHasComments: false,
      installedDigest: 'a'.repeat(64),
      baseRelease: 'b'.repeat(64),
      expiresAt: '2026-12-01T10:00:00Z',
    };

    const html = renderCard(proposal)
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/&amp;/g, '&');

    expect(html).toContain('data-safety-control="true"');
    expect(html).toContain('border-destructive');
    expect(html).toContain('High-priority safety control');
    expect(html).toContain('<span data-variant="destructive">offer_system_ai_model</span>');
    expect(html).toContain("The kill switch can't stop it.");
    expect(html).toContain('It has no kit rate limit.');
    expect(html).toContain('Every account user with system.ai access can call it anyway.');
    expect(html).toContain("The kit hasn't tested a direct entry in a client list.");
    expect(html).toContain(OFFER_SYSTEM_AI_ACK_LABEL);

    // Checkbox MUST render unchecked by default and Confirm & Draft MUST render disabled
    expect(html).not.toContain('checked=""');
    expect(uiCapture.checkboxes).toHaveLength(1);
    expect(uiCapture.checkboxes[0]?.checked).toBe(false);
    const confirmBtn = uiCapture.buttons.find((b) => b.label.includes('Confirm & Draft'));
    expect(confirmBtn).toBeDefined();
    expect(confirmBtn?.disabled).toBe(true);
    expect(confirmBtn?.variant).toBe('destructive');
  });

  it('escapes invisible Unicode across summary, changeId, params, diffLines, and warnings on offer_system_ai_model cards', () => {
    const htmlWithParams = renderCard({
      proposalToken: 'tok.offer.inv',
      action: 'offer_system_ai_model',
      displayAction: 'offer_system_ai_model\u200B',
      changeId: 'chg\u202E-1',
      summary: 'Offer model\u3164summary',
      touchesAccess: false,
      isSafetyControl: true,
      requiresRiskAcknowledgement: true,
      warnings: [...OFFER_SYSTEM_AI_WARNINGS, 'Extra\uFFF9\uE000\u{E0001}warn'],
      params: {
        'model\u200Bkey': 'system.ai.model\u202E',
      },
      installedDigest: 'a'.repeat(64),
      baseRelease: 'b'.repeat(64),
      expiresAt: '2026-12-01T10:00:00Z',
    })
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>');

    expect(htmlWithParams).toContain('offer_system_ai_model<U+200B>');
    expect(htmlWithParams).toContain('chg<U+202E>-1');
    expect(htmlWithParams).toContain('Offer model<U+3164>summary');
    expect(htmlWithParams).toContain('Extra<U+FFF9><U+E000><U+E0001>warn');
    expect(htmlWithParams).toContain('model<U+200B>key');
    expect(htmlWithParams).toContain('system.ai.model<U+202E>');
  });

  it('keeps Confirm & Draft disabled until checkbox is strictly checked === true, then passes { acknowledgedRisks: true } to onConfirm and POST /api/cc/assistant/confirm-draft', async () => {
    const dom = installTestDom();
    const prevFetch = globalThis.fetch;
    try {
      const proposal: PendingDraftProposal = {
        proposalToken: 'tok.offer.interactive',
        action: 'offer_system_ai_model',
        displayAction: 'offer_system_ai_model',
        changeId: 'offer-sysai-int-1',
        summary: "Offer direct model 'system.ai.databricks-claude-sonnet-4-5'",
        touchesAccess: false,
        isSafetyControl: true,
        requiresRiskAcknowledgement: true,
        warnings: [...OFFER_SYSTEM_AI_WARNINGS],
        params: {
          changeId: 'offer-sysai-int-1',
          agent: 'CODING_AGENT_CLAUDE_CODE',
          model: 'system.ai.databricks-claude-sonnet-4-5',
        },
        installedDigest: 'a'.repeat(64),
        baseRelease: 'b'.repeat(64),
        expiresAt: '2026-12-01T10:00:00Z',
      };

      const onConfirm = vi.fn();
      resetUiCapture();
      const mounted = mountReact(
        <MemoryRouter>
          <DraftProposalCard
            proposal={proposal}
            state={{ status: 'idle' }}
            onConfirm={onConfirm}
            onRequestRepropose={vi.fn()}
            onNavigate={vi.fn()}
          />
        </MemoryRouter>,
        dom.container
      );

      // 1. Initial render: unchecked checkbox + disabled Confirm button
      const initialCheckbox = uiCapture.checkboxes[uiCapture.checkboxes.length - 1];
      const initialConfirm = uiCapture.buttons.filter((b) => b.label.includes('Confirm & Draft')).pop();
      expect(initialCheckbox?.checked).toBe(false);
      expect(initialConfirm?.disabled).toBe(true);

      // Even if a caller triggers onClick directly while unchecked, onConfirm MUST NOT fire
      act(() => {
        initialConfirm?.onClick?.();
      });
      expect(onConfirm).not.toHaveBeenCalled();

      // 2. Checking with strict boolean true enables Confirm & Draft
      resetUiCapture();
      act(() => {
        initialCheckbox?.onCheckedChange?.(true);
      });
      const firstCheckedBox = uiCapture.checkboxes[uiCapture.checkboxes.length - 1];
      const firstEnabledConfirm = uiCapture.buttons.filter((b) => b.label.includes('Confirm & Draft')).pop();
      expect(firstCheckedBox?.checked).toBe(true);
      expect(firstEnabledConfirm?.disabled).toBe(false);

      // 3. Non-boolean truthy value ('indeterminate') flips back to unchecked (false) and disables Confirm!
      resetUiCapture();
      act(() => {
        firstCheckedBox?.onCheckedChange?.('indeterminate');
      });
      const afterIndeterminateCheckbox = uiCapture.checkboxes[uiCapture.checkboxes.length - 1];
      const afterIndeterminateConfirm = uiCapture.buttons.filter((b) => b.label.includes('Confirm & Draft')).pop();
      expect(afterIndeterminateCheckbox?.checked).toBe(false);
      expect(afterIndeterminateConfirm?.disabled).toBe(true);

      // 4. Re-checking with strict boolean true enables Confirm & Draft again
      resetUiCapture();
      act(() => {
        afterIndeterminateCheckbox?.onCheckedChange?.(true);
      });
      const checkedBox = uiCapture.checkboxes[uiCapture.checkboxes.length - 1];
      const enabledConfirm = uiCapture.buttons.filter((b) => b.label.includes('Confirm & Draft')).pop();
      expect(checkedBox?.checked).toBe(true);
      expect(enabledConfirm?.disabled).toBe(false);

      // 5. Clicking Confirm & Draft calls onConfirm with { acknowledgedRisks: true }
      act(() => {
        enabledConfirm?.onClick?.();
      });
      expect(onConfirm).toHaveBeenCalledTimes(1);
      expect(onConfirm).toHaveBeenCalledWith(proposal, { acknowledgedRisks: true });

      mounted.unmount();

      // 5. Verify confirmAssistantDraft sends acknowledgedRisks: true over HTTP
      const fetchCalls: Array<{ url: string; body: unknown }> = [];
      globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        fetchCalls.push({
          url,
          body: typeof init?.body === 'string' ? JSON.parse(init.body) : null,
        });
        return Promise.resolve(
          new Response(
            JSON.stringify({
              runId: 9901,
              jobId: 777,
              url: null,
              changeId: 'offer-sysai-int-1',
              changeUrl: '/change-sets/offer-sysai-int-1',
              action: 'offer_system_ai_model',
            }),
            { status: 202, headers: { 'Content-Type': 'application/json' } }
          )
        );
      }) as typeof fetch;

      await confirmAssistantDraft('tok.offer.interactive', { acknowledgedRisks: true });
      expect(fetchCalls).toEqual([
        {
          url: '/api/cc/assistant/confirm-draft',
          body: { proposalToken: 'tok.offer.interactive', acknowledgedRisks: true },
        },
      ]);
    } finally {
      globalThis.fetch = prevFetch;
      dom.cleanup();
    }
  });
});

const EMPTY_USAGE: AssistantUsageTotals = {
  inputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  outputTokens: 0,
  estimatedUsd: null,
  priceStatus: 'unknown',
};

function makeSummary(id: string, title: string): AssistantSessionSummary {
  return {
    sessionId: id,
    title,
    createdAt: '2026-11-30T00:00:00Z',
    updatedAt: '2026-11-30T00:01:00Z',
    expiresAt: '2026-12-07T00:00:00Z',
    usage: EMPTY_USAGE,
  };
}

function makeDetail(id: string, title: string): AssistantSessionDetail {
  return {
    ...makeSummary(id, title),
    messages: [
      { id: 'm1', role: 'user', text: 'Check status', createdAt: '2026-11-30T00:00:00Z' },
      { id: 'm2', role: 'assistant', text: 'All green.', createdAt: '2026-11-30T00:00:05Z' },
    ],
  };
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

type DomNode = {
  tagName?: string;
  textContent?: string | null;
  childNodes?: readonly object[];
  getAttribute?: (name: string) => string | null;
  [k: string]: unknown;
};

function findNodes(root: object, predicate: (node: DomNode) => boolean): DomNode[] {
  const out: DomNode[] = [];
  const visit = (raw: object) => {
    const node = raw as DomNode;
    if (predicate(node)) out.push(node);
    for (const child of node.childNodes ?? []) {
      visit(child);
    }
  };
  visit(root);
  return out;
}

function clickNode(node: DomNode | undefined): void {
  if (!node) throw new Error('clickNode called with undefined node');
  const propsKey = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
  const props = propsKey ? (node[propsKey] as { onClick?: (e: unknown) => void } | undefined) : undefined;
  if (!props?.onClick) throw new Error(`No React onClick handler on ${node.tagName ?? 'node'}`);
  props.onClick({ preventDefault: () => {}, stopPropagation: () => {} });
}

describe('AssistantDrawer optimistic writes (II-2)', () => {
  let dom: ReturnType<typeof installTestDom>;

  beforeEach(() => {
    dom = installTestDom();
    if (typeof HTMLElement !== 'undefined' && !HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = vi.fn();
    }
  });

  afterEach(() => {
    dom.cleanup();
    vi.restoreAllMocks();
  });

  it('optimistically removes deleted session before fetch resolves and keeps it removed on 200', async () => {
    const s1 = makeSummary('sess-1', 'First chat');
    const s2 = makeSummary('sess-2', 'Second chat');
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1, s2] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockResolvedValue(makeDetail('sess-1', 'First chat'));

    let resolveDelete!: () => void;
    const deleteSpy = vi.spyOn(assistantLib, 'deleteAssistantSession').mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveDelete = resolve;
        })
    );

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    // Select sess-1 from dropdown (innermost DIV with onClick)
    const sess1Item = findNodes(
      dom.container,
      (el) =>
        el.tagName === 'DIV' &&
        (el.textContent?.includes('First chat') ?? false) &&
        (el.textContent?.includes('2026-11-30') ?? false)
    ).pop();
    expect(sess1Item).toBeDefined();
    act(() => {
      clickNode(sess1Item);
    });
    await flushMicrotasks();

    expect(dom.container.textContent).toContain('All green.');

    // Click Delete conversation
    const deleteBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
    )[0];
    expect(deleteBtn).toBeDefined();
    act(() => {
      clickNode(deleteBtn);
    });

    // BEFORE delete resolves: sess-1 is immediately removed from list & active view reset
    expect(deleteSpy).toHaveBeenCalledWith('sess-1');
    expect(dom.container.textContent).not.toContain('First chat');
    expect(dom.container.textContent).toContain('Second chat');
    expect(dom.container.textContent).not.toContain('All green.');

    // Resolve 200 OK -> stays removed
    await act(async () => {
      resolveDelete();
      await Promise.resolve();
    });
    expect(dom.container.textContent).not.toContain('First chat');
    expect(dom.container.textContent).toContain('Second chat');
    mounted.unmount();
  });

  it('rolls back deleted session in exact position, restores selection, and shows error banner on 500', async () => {
    const s1 = makeSummary('sess-1', 'Alpha chat');
    const s2 = makeSummary('sess-2', 'Beta chat');
    const s3 = makeSummary('sess-3', 'Gamma chat');
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1, s2, s3] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockResolvedValue(makeDetail('sess-2', 'Beta chat'));

    let rejectDelete!: (err: Error) => void;
    vi.spyOn(assistantLib, 'deleteAssistantSession').mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectDelete = reject;
        })
    );

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    // Load middle session sess-2 (innermost DIV with onClick)
    const sess2Item = findNodes(
      dom.container,
      (el) =>
        el.tagName === 'DIV' &&
        (el.textContent?.includes('Beta chat') ?? false) &&
        (el.textContent?.includes('2026-11-30') ?? false)
    ).pop();
    act(() => {
      clickNode(sess2Item);
    });
    await flushMicrotasks();
    expect(dom.container.textContent).toContain('All green.');

    // Trigger delete
    const deleteBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
    )[0];
    act(() => {
      clickNode(deleteBtn);
    });
    expect(dom.container.textContent).not.toContain('Beta chat');

    // Reject with 500 error -> rolls back exact item, order, active selection, and shows alert banner
    await act(async () => {
      rejectDelete(new assistantLib.AssistantApiError('Warehouse unavailable (500)', 500, 'Retry later'));
      await Promise.resolve();
    });

    const text = dom.container.textContent ?? '';
    const listText = text.slice(text.indexOf('Recent sessions'));
    expect(listText).toContain('Alpha chat');
    expect(listText).toContain('Beta chat');
    expect(listText).toContain('Gamma chat');
    expect(listText.indexOf('Alpha chat')).toBeLessThan(listText.indexOf('Beta chat'));
    expect(listText.indexOf('Beta chat')).toBeLessThan(listText.indexOf('Gamma chat'));
    expect(text).toContain('All green.');

    const alert = findNodes(dom.container, (el) => el.getAttribute?.('role') === 'alert')[0];
    expect(alert?.textContent).toContain('Could not update conversation');
    expect(alert?.textContent).toContain('Warehouse unavailable (500)');
    mounted.unmount();
  });

  it('optimistically upserts session on stream and rolls back if stream fails before done', async () => {
    const s1 = makeSummary('sess-1', 'Existing chat');
    const listSpy = vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1] });

    let failNextStream = false;
    vi.spyOn(assistantLib, 'streamAssistantChat').mockImplementation((params) => {
      const emit = (evt: AssistantSseEvent) => params.onEvent(evt);
      emit({
        type: 'session',
        sessionId: 'sess-new',
        title: 'New optimistic chat',
        createdAt: '2026-11-30T01:00:00Z',
        expiresAt: '2026-12-07T01:00:00Z',
      });
      if (failNextStream) {
        return Promise.reject(new assistantLib.AssistantApiError('Stream failed', 500));
      }
      emit({
        type: 'done',
        sessionId: 'sess-new',
        message: { id: 'a1', role: 'assistant', text: 'Done reply', createdAt: '2026-11-30T01:00:02Z' },
        usage: EMPTY_USAGE,
      });
      return Promise.resolve();
    });

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    // 1. Failing stream rolls back optimistic upsert
    failNextStream = true;
    const starterBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && (el.textContent?.includes('Check kit install status') ?? false)
    )[0];
    await act(async () => {
      clickNode(starterBtn);
      await Promise.resolve();
    });
    expect(dom.container.textContent).not.toContain('New optimistic chat');
    expect(dom.container.textContent).toContain('Stream failed');

    // 2. Successful stream upserts immediately even before refreshSessions resolves
    const newChatItem = findNodes(dom.container, (el) => el.tagName === 'DIV' && el.textContent === 'New chat').pop();
    act(() => {
      clickNode(newChatItem);
    });
    failNextStream = false;
    let resolveRefresh!: (v: assistantLib.SessionsListResponse) => void;
    listSpy.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        })
    );

    const starterBtn2 = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && (el.textContent?.includes('Check kit install status') ?? false)
    )[0];
    await act(async () => {
      clickNode(starterBtn2);
      await Promise.resolve();
    });
    expect(dom.container.textContent).toContain('New optimistic chat');

    // Reconcile with canonical server list
    await act(async () => {
      resolveRefresh({ sessions: [makeSummary('sess-new', 'New optimistic chat (canonical)'), s1] });
      await Promise.resolve();
    });
    expect(dom.container.textContent).toContain('New optimistic chat (canonical)');
    mounted.unmount();
  });

  it('replaces unfinished text with the limit notice and shows each access card once for human review', async () => {
    const summary = makeSummary('access', 'Access review');
    const proposals: PendingDraftProposal[] = ['models', 'readers'].map((changeId) => ({
      changeId,
      proposalToken: `synthetic-${changeId}`,
      action: 'edit_inputs',
      touchesAccess: true,
      summary: `Review ${changeId}`,
      expiresAt: summary.expiresAt,
      params: {},
    }));
    const text = 'I reached the limit for this reply. I made no changes.';
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [summary] });
    const confirm = vi.spyOn(assistantLib, 'confirmAssistantDraft');
    const chat = vi.spyOn(assistantLib, 'streamAssistantChat').mockImplementation(({ onEvent }) => {
      onEvent({ type: 'session', ...summary });
      onEvent({ type: 'delta', text: 'I will prepare review cards.' });
      for (const proposal of proposals) onEvent({ type: 'draft_proposal', proposal });
      onEvent({
        type: 'done',
        sessionId: summary.sessionId,
        usage: EMPTY_USAGE,
        message: { id: 'reply', role: 'assistant', text, createdAt: summary.updatedAt, pendingDrafts: proposals },
      });
      return Promise.resolve();
    });
    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();
    const starter = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && !!el.textContent?.includes('Check kit install status')
    )[0];
    act(() => clickNode(starter));
    await flushMicrotasks();
    expect(dom.container.textContent).toContain(text);
    expect(dom.container.textContent).not.toMatch(/Assistant error|I will prepare/);
    expect(dom.container.textContent?.match(/Access-impacting change/g)).toHaveLength(2);
    expect(dom.container.textContent?.match(/Confirm & Draft/g)).toHaveLength(2);
    expect(chat).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
    mounted.unmount();
  });

  it.each(['error', 'abort', 'disconnect', 'EOF', 'new chat', 'done'])('waits for done (%s)', async (end) => {
    const summary = makeSummary('pending', 'Unfinished session');
    const usage = { ...EMPTY_USAGE, outputTokens: 25 };
    const upsert = vi.spyOn(optimistic, 'beginOptimisticUpsert');
    const claim = 'Both users now have access.';
    const draft: PendingDraftProposal = {
      proposalToken: 'synthetic-access',
      changeId: 'access',
      action: 'edit_inputs',
      summary: 'Review access',
      touchesAccess: true,
      params: {},
      expiresAt: summary.expiresAt,
    };
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        stream = controller;
      },
    });
    const emit = (event: AssistantSseEvent) =>
      stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [] });
    const requests = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));
    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    const button = (label: string) =>
      findNodes(
        dom.container,
        (el) => el.tagName === 'BUTTON' && (el.getAttribute?.('aria-label') ?? el.textContent ?? '').includes(label)
      )[0];
    await flushMicrotasks();
    act(() => clickNode(button('Check kit install status')));
    emit({ type: 'session', ...summary });
    emit({ type: 'delta', text: claim });
    emit({ type: 'tool', event: { toolName: 'propose_draft_edit_inputs', kind: 'draft_proposal', ok: true } });
    emit({ type: 'usage', usage });
    emit({ type: 'draft_proposal', proposal: draft });
    emit({
      type: 'study_step_proposal',
      proposal: {
        proposalKind: 'study_step_proposal',
        studyId: 'example',
        expectedRevision: 1,
        persisted: false,
        step: 2,
        field: 'purpose_brief',
        before: null,
        payload: { summary: 'Check totals', citations: [], pillars: [], out_of_scope: [] },
        guardrailsChecked: [],
      },
    });
    await flushMicrotasks();
    expect(dom.container.textContent).toContain(claim);
    expect(dom.container.textContent).toContain('1 tool call');
    expect(dom.container.textContent).not.toMatch(/Confirm & Draft|Review in Studio|Reject/);

    if (end === 'abort') act(() => clickNode(button('Stop response')));
    if (end === 'error') emit({ type: 'error', error: 'Stream failed' });
    if (end === 'new chat') {
      const item = findNodes(dom.container, (el) => el.tagName === 'DIV' && el.textContent === 'New chat').pop();
      act(() => clickNode(item));
    }
    if (end !== 'disconnect' && end !== 'EOF') {
      const message = {
        ...makeDetail('pending', summary.title).messages[1],
        text: 'Review below.',
        pendingDrafts: [draft],
      };
      emit({ type: 'done', sessionId: summary.sessionId, usage, message });
    }
    if (end === 'done') {
      emit({ type: 'error', error: 'Late error' });
      await flushMicrotasks();
      expect(dom.container.textContent).toContain('Review below.');
      expect(dom.container.textContent).not.toContain('Late error');
      expect(button('Send message')).toBeUndefined();
      expect(upsert.mock.calls.at(-1)?.[1].usage).toEqual(usage);
    }
    if (end === 'disconnect') stream.error(new TypeError('Connection lost'));
    else stream.close();
    await flushMicrotasks();
    expect(dom.container.textContent).not.toContain(claim);
    if (end === 'done') {
      expect(button('Confirm & Draft')).toBeDefined();
      expect(button('Review in Studio')).toBeDefined();
    } else {
      expect(dom.container.textContent).not.toMatch(
        /Confirm & Draft|Review in Studio|Reject|Unfinished session|Review below/
      );
      expect(button('Delete conversation')).toBeUndefined();
      if (end === 'new chat') expect(dom.container.textContent).not.toMatch(/interrupt|tool call/i);
      else {
        expect(dom.container.textContent).toMatch(/interrupt|stopped/i);
        expect(dom.container.textContent).toContain('1 tool call');
      }
    }
    expect(button('Send message')).toBeDefined();
    expect(requests).toHaveBeenCalledOnce();
    mounted.unmount();
  });

  it('rolls back deleted session on network error (TypeError) and on non-404 4xx (403)', async () => {
    const s1 = makeSummary('sess-1', 'Alpha chat');
    const s2 = makeSummary('sess-2', 'Beta chat');
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1, s2] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockImplementation((id) =>
      Promise.resolve(makeDetail(id, id === 'sess-1' ? 'Alpha chat' : 'Beta chat'))
    );

    const deleteSpy = vi
      .spyOn(assistantLib, 'deleteAssistantSession')
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new assistantLib.AssistantApiError('Forbidden', 403, 'Check permissions'));

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    // 1. Select Alpha chat and fail with network error (TypeError) -> rolls back deleted row
    const sess1Item = findNodes(
      dom.container,
      (el) =>
        el.tagName === 'DIV' &&
        (el.textContent?.includes('Alpha chat') ?? false) &&
        (el.textContent?.includes('2026-11-30') ?? false)
    ).pop();
    act(() => {
      clickNode(sess1Item);
    });
    await flushMicrotasks();

    const delBtn1 = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
    )[0];
    expect(delBtn1).toBeDefined();
    await act(async () => {
      clickNode(delBtn1);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deleteSpy).toHaveBeenCalledTimes(1);
    expect(dom.container.textContent).toContain('Alpha chat');
    expect(dom.container.textContent).toContain('Failed to fetch');

    // 2. Select Beta chat and fail with non-404 4xx (403) -> rolls back deleted row
    const sess2Item = findNodes(
      dom.container,
      (el) =>
        el.tagName === 'DIV' &&
        (el.textContent?.includes('Beta chat') ?? false) &&
        (el.textContent?.includes('2026-11-30') ?? false)
    ).pop();
    act(() => {
      clickNode(sess2Item);
    });
    await flushMicrotasks();

    const delBtn2 = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
    )[0];
    expect(delBtn2).toBeDefined();
    await act(async () => {
      clickNode(delBtn2);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deleteSpy).toHaveBeenCalledTimes(2);
    expect(dom.container.textContent).toContain('Beta chat');
    expect(dom.container.textContent).toContain('Forbidden');
    mounted.unmount();
  });

  it('treats 404 on delete as success without rolling back or showing error banner', async () => {
    const s1 = makeSummary('sess-1', 'Already gone chat');
    const s2 = makeSummary('sess-2', 'Remaining chat');
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1, s2] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockResolvedValue(makeDetail('sess-1', 'Already gone chat'));
    vi.spyOn(assistantLib, 'deleteAssistantSession').mockRejectedValue(
      new assistantLib.AssistantApiError('Session not found', 404)
    );

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    const sess1Item = findNodes(
      dom.container,
      (el) =>
        el.tagName === 'DIV' &&
        (el.textContent?.includes('Already gone chat') ?? false) &&
        (el.textContent?.includes('2026-11-30') ?? false)
    ).pop();
    act(() => {
      clickNode(sess1Item);
    });
    await flushMicrotasks();

    const delBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
    )[0];
    expect(delBtn).toBeDefined();
    await act(async () => {
      clickNode(delBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dom.container.textContent).not.toContain('Already gone chat');
    expect(dom.container.textContent).toContain('Remaining chat');
    const alerts = findNodes(dom.container, (el) => el.getAttribute?.('role') === 'alert');
    expect(alerts).toHaveLength(0);
    mounted.unmount();
  });

  it('restores exact pre-upsert state on failure under React StrictMode', async () => {
    const s1 = makeSummary('sess-1', 'Existing chat');
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1] });
    vi.spyOn(assistantLib, 'streamAssistantChat').mockImplementation((params) => {
      params.onEvent({
        type: 'session',
        sessionId: 'sess-strict',
        title: 'StrictMode chat',
        createdAt: '2026-11-30T01:00:00Z',
        expiresAt: '2026-12-07T01:00:00Z',
      });
      return Promise.reject(new assistantLib.AssistantApiError('StrictMode stream failure', 500));
    });

    const mounted = mountReact(
      <StrictMode>
        <MemoryRouter>
          <AssistantDrawer open onOpenChange={vi.fn()} />
        </MemoryRouter>
      </StrictMode>,
      dom.container
    );
    await flushMicrotasks();

    const starterBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && (el.textContent?.includes('Check kit install status') ?? false)
    )[0];
    await act(async () => {
      clickNode(starterBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dom.container.textContent).not.toContain('StrictMode chat');
    expect(dom.container.textContent).toContain('Existing chat');
    expect(dom.container.textContent).toContain('StrictMode stream failure');
    mounted.unmount();
  });

  it('handles two quick back-to-back deletes without stale-closure resurrection (#1 fails, #2 succeeds and vice versa)', async () => {
    const s1 = makeSummary('sess-1', 'First quick');
    const s2 = makeSummary('sess-2', 'Second quick');
    const s3 = makeSummary('sess-3', 'Third quick');
    const listSpy = vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1, s2, s3] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockImplementation((id) =>
      Promise.resolve(makeDetail(id, id === 'sess-1' ? 'First quick' : 'Second quick'))
    );

    const pending: Record<string, { resolve: () => void; reject: (e: Error) => void }> = {};
    vi.spyOn(assistantLib, 'deleteAssistantSession').mockImplementation(
      (id) =>
        new Promise<void>((resolve, reject) => {
          pending[id] = { resolve, reject };
        })
    );

    const selectAndDelete = async (title: string) => {
      const item = findNodes(
        dom.container,
        (el) =>
          el.tagName === 'DIV' &&
          (el.textContent?.includes(title) ?? false) &&
          (el.textContent?.includes('2026-11-30') ?? false)
      ).pop();
      act(() => {
        clickNode(item);
      });
      await flushMicrotasks();
      const delBtn = findNodes(
        dom.container,
        (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
      )[0];
      act(() => {
        clickNode(delBtn);
      });
    };

    // Case A: delete #1 fails, delete #2 succeeds -> #1 rolls back, #2 stays deleted
    const mountedA = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    await selectAndDelete('First quick');
    await selectAndDelete('Second quick');
    expect(dom.container.textContent).not.toContain('First quick');
    expect(dom.container.textContent).not.toContain('Second quick');
    expect(dom.container.textContent).toContain('Third quick');

    await act(async () => {
      pending['sess-1'].reject(new assistantLib.AssistantApiError('Delete 1 failed', 500));
      pending['sess-2'].resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dom.container.textContent).toContain('First quick');
    expect(dom.container.textContent).not.toContain('Second quick');
    expect(dom.container.textContent).toContain('Third quick');
    mountedA.unmount();

    // Case B: delete #1 succeeds, delete #2 fails -> #1 stays deleted, #2 rolls back
    listSpy.mockResolvedValue({ sessions: [s1, s2, s3] });
    const mountedB = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    await selectAndDelete('First quick');
    await selectAndDelete('Second quick');

    await act(async () => {
      pending['sess-1'].resolve();
      pending['sess-2'].reject(new assistantLib.AssistantApiError('Delete 2 failed', 500));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dom.container.textContent).not.toContain('First quick');
    expect(dom.container.textContent).toContain('Second quick');
    expect(dom.container.textContent).toContain('Third quick');
    mountedB.unmount();
  });

  it('O5: clears pendingDeletes in finally on both success and failure so re-created IDs are not stuck', async () => {
    const s1 = makeSummary('sess-1', 'Recreated chat');
    const s2 = makeSummary('sess-2', 'Other chat');
    const listSpy = vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1, s2] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockResolvedValue(makeDetail('sess-1', 'Recreated chat'));

    let rejectOrResolve!: { resolve: () => void; reject: (e: Error) => void };
    vi.spyOn(assistantLib, 'deleteAssistantSession').mockImplementation(
      () =>
        new Promise<void>((resolve, reject) => {
          rejectOrResolve = { resolve, reject };
        })
    );

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    const triggerDeleteSess1 = async () => {
      const item = findNodes(
        dom.container,
        (el) =>
          el.tagName === 'DIV' &&
          (el.textContent?.includes('Recreated chat') ?? false) &&
          (el.textContent?.includes('2026-11-30') ?? false)
      ).pop();
      act(() => {
        clickNode(item);
      });
      await flushMicrotasks();
      const delBtn = findNodes(
        dom.container,
        (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
      )[0];
      act(() => {
        clickNode(delBtn);
      });
    };

    const triggerRefreshViaReopen = async () => {
      mounted.rerender(
        <MemoryRouter>
          <AssistantDrawer open={false} onOpenChange={vi.fn()} />
        </MemoryRouter>
      );
      mounted.rerender(
        <MemoryRouter>
          <AssistantDrawer open={true} onOpenChange={vi.fn()} />
        </MemoryRouter>
      );
      await flushMicrotasks();
    };

    // Success path: delete sess-1, settle, then refresh returns sess-1 -> must NOT be filtered out
    await triggerDeleteSess1();
    await act(async () => {
      rejectOrResolve.resolve();
      await Promise.resolve();
    });
    await triggerRefreshViaReopen();
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(dom.container.textContent).toContain('Recreated chat');

    // Failure path: delete sess-1 fails, then refresh returns sess-1 -> must NOT be filtered out
    await triggerDeleteSess1();
    await act(async () => {
      rejectOrResolve.reject(new assistantLib.AssistantApiError('Delete failed', 500));
      await Promise.resolve();
    });
    await triggerRefreshViaReopen();
    expect(listSpy).toHaveBeenCalledTimes(3);
    expect(dom.container.textContent).toContain('Recreated chat');
    mounted.unmount();
  });

  it('O9: does not roll back committed session if stream rejects after done event', async () => {
    const s1 = makeSummary('sess-1', 'Existing chat');
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1] });
    vi.spyOn(assistantLib, 'streamAssistantChat').mockImplementation((params) => {
      params.onEvent({
        type: 'session',
        sessionId: 'sess-committed',
        title: 'Committed chat',
        createdAt: '2026-11-30T01:00:00Z',
        expiresAt: '2026-12-07T01:00:00Z',
      });
      params.onEvent({
        type: 'done',
        sessionId: 'sess-committed',
        message: { id: 'a1', role: 'assistant', text: 'Committed reply', createdAt: '2026-11-30T01:00:02Z' },
        usage: EMPTY_USAGE,
      });
      return Promise.reject(new assistantLib.AssistantApiError('Late trailing error', 500));
    });

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    const starterBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && (el.textContent?.includes('Check kit install status') ?? false)
    )[0];
    await act(async () => {
      clickNode(starterBtn);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dom.container.textContent).toContain('Committed chat');
    expect(dom.container.textContent).toContain('Committed reply');
    expect(assistantLib.listAssistantSessions).toHaveBeenCalledOnce();
    expect(dom.container.textContent).not.toContain('Late trailing error');
    mounted.unmount();
  });

  it('O9 (active selection rollback): restores active chat selection, title, delete button, and messages when active delete fails', async () => {
    const s1 = makeSummary('sess-1', 'Alpha chat');
    const s2 = makeSummary('sess-2', 'Beta active chat');
    vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1, s2] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockResolvedValue({
      ...makeDetail('sess-2', 'Beta active chat'),
      messages: [
        { id: 'u1', role: 'user', text: 'Unique active question', createdAt: '2026-11-30T00:00:00Z' },
        { id: 'a1', role: 'assistant', text: 'Unique active answer', createdAt: '2026-11-30T00:00:05Z' },
      ],
    });

    let rejectDelete!: (err: Error) => void;
    vi.spyOn(assistantLib, 'deleteAssistantSession').mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectDelete = reject;
        })
    );

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    // Select sess-2 as the currently active chat
    const sess2Item = findNodes(
      dom.container,
      (el) =>
        el.tagName === 'DIV' &&
        (el.textContent?.includes('Beta active chat') ?? false) &&
        (el.textContent?.includes('2026-11-30') ?? false)
    ).pop();
    act(() => {
      clickNode(sess2Item);
    });
    await flushMicrotasks();
    expect(dom.container.textContent).toContain('Unique active question');
    expect(dom.container.textContent).toContain('Unique active answer');

    // Trigger delete of the active chat
    const deleteBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
    )[0];
    expect(deleteBtn).toBeDefined();
    act(() => {
      clickNode(deleteBtn);
    });

    // While pending: active selection is cleared (Delete button gone, active messages gone)
    expect(
      findNodes(
        dom.container,
        (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
      )
    ).toHaveLength(0);
    expect(dom.container.textContent).not.toContain('Unique active question');
    expect(dom.container.textContent).not.toContain('Unique active answer');

    // Reject delete -> active chat selection (title, delete button, and messages) is restored
    await act(async () => {
      rejectDelete(new assistantLib.AssistantApiError('Delete failed', 500));
      await Promise.resolve();
    });

    expect(
      findNodes(
        dom.container,
        (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
      )
    ).toHaveLength(1);
    const historyTriggerBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && (el.textContent?.includes('Beta active chat') ?? false)
    )[0];
    expect(historyTriggerBtn).toBeDefined();
    expect(dom.container.textContent).toContain('Unique active question');
    expect(dom.container.textContent).toContain('Unique active answer');
    mounted.unmount();
  });

  it('S4: handleDeleteSession preserves concurrent session additions rather than reading a stale sessions closure', async () => {
    const s1 = makeSummary('sess-1', 'First chat');
    const s2 = makeSummary('sess-2', 'Concurrent chat');
    const listSpy = vi.spyOn(assistantLib, 'listAssistantSessions').mockResolvedValue({ sessions: [s1] });
    vi.spyOn(assistantLib, 'getAssistantSession').mockResolvedValue(makeDetail('sess-1', 'First chat'));

    let rejectDelete!: (err: Error) => void;
    vi.spyOn(assistantLib, 'deleteAssistantSession').mockImplementation(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectDelete = reject;
        })
    );

    const mounted = mountReact(
      <MemoryRouter>
        <AssistantDrawer open onOpenChange={vi.fn()} />
      </MemoryRouter>,
      dom.container
    );
    await flushMicrotasks();

    // Select sess-1 and start deleting it (leave delete pending)
    const sess1Item = findNodes(
      dom.container,
      (el) =>
        el.tagName === 'DIV' &&
        (el.textContent?.includes('First chat') ?? false) &&
        (el.textContent?.includes('2026-11-30') ?? false)
    ).pop();
    act(() => {
      clickNode(sess1Item);
    });
    await flushMicrotasks();

    const deleteBtn = findNodes(
      dom.container,
      (el) => el.tagName === 'BUTTON' && el.getAttribute?.('aria-label') === 'Delete conversation'
    )[0];
    act(() => {
      clickNode(deleteBtn);
    });
    expect(dom.container.textContent).not.toContain('First chat');

    // While sess-1 delete is still pending, a refresh adds sess-2 to live sessions state
    listSpy.mockResolvedValue({ sessions: [s1, s2] });
    mounted.rerender(
      <MemoryRouter>
        <AssistantDrawer open={false} onOpenChange={vi.fn()} />
      </MemoryRouter>
    );
    mounted.rerender(
      <MemoryRouter>
        <AssistantDrawer open={true} onOpenChange={vi.fn()} />
      </MemoryRouter>
    );
    await flushMicrotasks();
    expect(dom.container.textContent).toContain('Concurrent chat');
    expect(dom.container.textContent).not.toContain('First chat');

    // Now sess-1 delete fails -> rollback must restore First chat WITHOUT clobbering Concurrent chat
    await act(async () => {
      rejectDelete(new assistantLib.AssistantApiError('Delete failed', 500));
      await Promise.resolve();
    });

    const text = dom.container.textContent ?? '';
    const listText = text.slice(text.indexOf('Recent sessions'));
    expect(listText).toContain('First chat');
    expect(listText).toContain('Concurrent chat');
    mounted.unmount();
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

  it('06:43Z copy: add_model_service confirm card plainly states that eval baselines/arms must be listed and cannot be pilot-only', () => {
    const html = renderCard({
      proposalToken: 'tok-add-model-eval-rule',
      action: 'add_model_service',
      changeId: 'add-cand-model-1',
      summary: "Add org model service 'coding_cand' (system.ai.databricks-claude-opus-5-5)",
      touchesAccess: true,
      params: {
        changeId: 'add-cand-model-1',
        serviceName: 'coding_cand',
        primaryModel: 'system.ai.databricks-claude-opus-5-5',
      },
      expiresAt: '2099-01-01T00:00:00.000Z',
    });
    const normalized = html.replace(/&#x27;/g, "'").replace(/&#39;/g, "'");
    expect(html).toContain('data-testid="add-model-service-eval-listed-note"');
    expect(normalized).toContain(
      "A service you'll use as an eval baseline or arm must be listed (addToClaudeModels/addToCodexModels), so it can't be pilot-only."
    );
  });
});
