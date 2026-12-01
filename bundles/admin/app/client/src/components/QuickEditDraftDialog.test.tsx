import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import type { PendingDraftProposal } from '../../../shared/assistant-types';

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

import { QUICK_EDIT_ACCESS_WARNING, QuickEditDraftDialog } from './QuickEditDraftDialog';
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
});
