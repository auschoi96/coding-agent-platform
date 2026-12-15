import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import {
  SKILL_ROLLOUT_CAVEATS,
  SKILL_UC_PUBLISH_NOTICE,
  buildSkillPublishCommands,
  type PendingDraftProposal,
} from '@app/shared/assistant-types';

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
    Card: passthrough('div'),
    CardContent: passthrough('div'),
    CardDescription: passthrough('div'),
    CardFooter: passthrough('div'),
    CardHeader: passthrough('div'),
    CardTitle: passthrough('div'),
    Checkbox: passthrough('input'),
    Collapsible: passthrough('div'),
    CollapsibleContent: passthrough('div'),
    CollapsibleTrigger: passthrough('div'),
    Dialog: passthrough('div'),
    DialogContent: passthrough('div'),
    DialogDescription: passthrough('div'),
    DialogFooter: passthrough('div'),
    DialogHeader: passthrough('div'),
    DialogTitle: passthrough('div'),
    Input: passthrough('input'),
    Label: passthrough('label'),
    Popover: passthrough('div'),
    PopoverContent: passthrough('div'),
    PopoverTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
    Select: passthrough('div'),
    SelectContent: passthrough('div'),
    SelectItem: passthrough('div'),
    SelectTrigger: passthrough('div'),
    SelectValue: passthrough('span'),
    Sheet: passthrough('div'),
    SheetContent: passthrough('div'),
    SheetDescription: passthrough('div'),
    SheetHeader: passthrough('div'),
    SheetTitle: passthrough('div'),
    Spinner: passthrough('span'),
    Textarea: passthrough('textarea'),
  };
});

import { DraftProposalCard } from '@/components/AssistantDrawer';
import { QuickEditDraftDialog } from '@/components/QuickEditDraftDialog';
import { SkillProposalDetails } from '@/components/SkillProposalDetails';
import { SkillsUploadCard } from '@/components/SkillsUploadCard';
import {
  buildQuickConfirmPayload,
  buildSkillDraftPreviewPayload,
  buildStageSkillFilesPayload,
  buildStageSkillZipPayload,
} from '@/lib/quick-edit-payloads';

describe('SkillsUploadCard & SkillProposalDetails', () => {
  it('renders full untruncated SKILL.md + companion files verbatim, exact byte sizes, previous-version diff, and exact UC publish notice + 3 CLI lines on confirm cards', () => {
    const repeatedRules = Array.from(
      { length: 90 },
      (_, idx) => `- Rule ${idx + 1}: enforce deterministic plain-YAML convention across modules.`
    ).join('\n');
    const fullSkillMd = [
      '---',
      'name: team-linter',
      'description: "Enforce repository lint conventions."',
      '---',
      '',
      '# Team Linter',
      repeatedRules,
      'VERBATIM_END_OF_SKILL_MD_SENTINEL_LINE_420',
      '',
    ].join('\n');
    const companionMd = '# Companion Checklist\n- COMPANION_VERBATIM_SENTINEL_ITEM\n';
    const mdBytes = new TextEncoder().encode(fullSkillMd).byteLength;
    const compBytes = new TextEncoder().encode(companionMd).byteLength;
    expect(mdBytes).toBeGreaterThan(4500);

    const digest = 'a'.repeat(64);
    const publishCommands = buildSkillPublishCommands('cap_cat', 'cap_skills_stable', 'team-linter', 2, 'dev', digest);

    const proposal: PendingDraftProposal = {
      proposalToken: 'tok_skill.sig_skill',
      action: 'draft_skill_version',
      displayAction: 'draft_skill_version',
      changeId: 'chg-skill-team-linter-v2',
      summary: `Draft skill 'team-linter' v2 (2 files, ${mdBytes + compBytes} bytes) in change set 'chg-skill-team-linter-v2'`,
      touchesAccess: false,
      params: {
        changeId: 'chg-skill-team-linter-v2',
        stagingId: 'stg-0123456789abcdef01234567',
        skillName: 'team-linter',
        version: 2,
      },
      diffLines: [
        {
          file: 'skills/team-linter/v2/team-linter/SKILL.md',
          path: 'SKILL.md',
          op: 'add',
          oldValue: null,
          newValue: `team-linter-v2 (${mdBytes} bytes)`,
          accessImpact: false,
        },
      ],
      overlayFiles: [
        {
          path: 'skills/team-linter/v2/team-linter/SKILL.md',
          bytes: mdBytes,
          sha256: 'a'.repeat(64),
          content: fullSkillMd,
        },
        {
          path: 'skills/team-linter/v2/team-linter/references/checklist.md',
          bytes: compBytes,
          sha256: 'b'.repeat(64),
          content: companionMd,
        },
      ],
      previousVersionDiff: {
        baseVersion: 1,
        unifiedDiff:
          '--- skills/team-linter/v1/team-linter/SKILL.md\n+++ skills/team-linter/v2/team-linter/SKILL.md\n@@ -1,3 +1,4 @@\n+# Added v2 rule',
      },
      publishNotice: SKILL_UC_PUBLISH_NOTICE,
      publishCommands,
      caveats: [...SKILL_ROLLOUT_CAVEATS],
      kitYamlHasComments: false,
      installedDigest: 'c'.repeat(64),
      baseRelease: 'd'.repeat(64),
      expiresAt: '2026-12-01T00:00:00Z',
    };

    const drawerHtml = renderToStaticMarkup(
      <MemoryRouter>
        <DraftProposalCard
          proposal={proposal}
          state={{ status: 'idle' }}
          onConfirm={vi.fn()}
          onRequestRepropose={vi.fn()}
          onNavigate={vi.fn()}
        />
      </MemoryRouter>
    )
      .replace(/&#x27;/g, "'")
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"');

    // Exact required sentence & 3 CLI lines (dbfs:/Volumes/... + no Release L copy)
    expect(drawerHtml).toContain(SKILL_UC_PUBLISH_NOTICE);
    expect(drawerHtml).toContain('cap-deploy');
    expect(drawerHtml).not.toContain('Release L');
    expect(drawerHtml).not.toContain('run as cap-ci');
    expect(drawerHtml).toContain('databricks ai-gateway create-skill schemas/cap_cat.cap_skills_stable team-linter-v2');
    expect(drawerHtml).toContain(
      `databricks fs cp -r --overwrite dbfs:/Volumes/cap_cat/cap_ops/inputs/dev/${digest}/skills/team-linter/v2/team-linter dbfs:/Skills/cap_cat/cap_skills_stable/team-linter-v2`
    );
    expect(drawerHtml).toContain(
      'databricks ai-gateway finalize-skill skills/cap_cat.cap_skills_stable.team-linter-v2'
    );
    expect(drawerHtml).toContain('Default Storage catalogs:');
    expect(drawerHtml).not.toMatch(/\bgap\s+\d+/i);
    expect(drawerHtml).toContain('MDM-managed machines');

    // Previous version unified diff rendered
    expect(drawerHtml).toContain('Diff against latest existing version (v1)');
    expect(drawerHtml).toContain('+--- skills/team-linter/v1/team-linter/SKILL.md'.slice(1));
    expect(drawerHtml).toContain('+# Added v2 rule');

    // Full verbatim >4.5 KB SKILL.md AND companion file rendered without truncation + exact byte sizes
    expect(drawerHtml).toContain(`${mdBytes} bytes`);
    expect(drawerHtml).toContain(`${compBytes} bytes`);
    expect(drawerHtml).toContain('VERBATIM_END_OF_SKILL_MD_SENTINEL_LINE_420');
    expect(drawerHtml).toContain('COMPANION_VERBATIM_SENTINEL_ITEM');
    expect(drawerHtml).not.toContain('...[truncated]');

    // Also renders cleanly inside QuickEditDraftDialog and standalone SkillsUploadCard dropzone
    const dialogHtml = renderToStaticMarkup(
      <MemoryRouter>
        <QuickEditDraftDialog
          open
          onOpenChange={vi.fn()}
          initial={{ kind: 'set_enabled_skills', enabledSkills: ['cap_cat.cap_skills_stable.team-linter-v1'] }}
          initialProposal={proposal}
        />
      </MemoryRouter>
    );
    expect(dialogHtml).toContain('VERBATIM_END_OF_SKILL_MD_SENTINEL_LINE_420');
    expect(dialogHtml.replace(/&#x27;/g, "'").replace(/&#39;/g, "'")).toContain(SKILL_UC_PUBLISH_NOTICE);

    const uploadCardHtml = renderToStaticMarkup(
      <MemoryRouter>
        <SkillsUploadCard onOpenManageSkills={vi.fn()} />
      </MemoryRouter>
    );
    expect(uploadCardHtml).toContain('Drop a skill folder, SKILL.md + files, or .zip archive here');
    expect(uploadCardHtml).toContain('256 KiB per file');
    expect(uploadCardHtml).toContain('2 MiB total');

    // Visible red <U+XXXX> escapes for Default_Ignorable_Code_Point chars (ZWNJ, ZWJ, VS16, CGJ, Hangul filler) + registerInConfig warning
    const cfMd =
      '---\nname: persian-skill\ndescription: "Persian ZWNJ"\n---\n\nمی\u200cخواهم \ud83d\udc69\u200d\ud83d\udcbb \u2764\ufe0f a\u034fb \u3164 \ufff9\n';
    const cfHtml = renderToStaticMarkup(
      <SkillProposalDetails
        proposal={{
          ...proposal,
          params: {
            ...proposal.params,
            registerInConfig: true,
            skillFqn: 'cap_cat.cap_skills_stable.persian-skill-v1',
          },
          overlayFiles: [
            {
              path: 'skills/persian-skill/v1/persian-skill/SKILL.md',
              bytes: Buffer.byteLength(cfMd, 'utf8'),
              sha256: 'c'.repeat(64),
              content: cfMd,
            },
          ],
          previousVersionDiff: null,
        }}
      />
    );
    expect(cfHtml).toContain('data-testid="invisible-chars-warning"');
    expect(cfHtml).toContain('data-testid="invisible-char-escape"');
    expect(cfHtml).toContain('text-destructive');
    expect(cfHtml).toContain('&lt;U+200C&gt;');
    expect(cfHtml).toContain('&lt;U+200D&gt;');
    expect(cfHtml).toContain('&lt;U+FE0F&gt;');
    expect(cfHtml).toContain('&lt;U+034F&gt;');
    expect(cfHtml).toContain('&lt;U+3164&gt;');
    expect(cfHtml).toContain('&lt;U+FFF9&gt;');
    expect(cfHtml).not.toMatch(/\bgap\s+\d+/i);
    expect(cfHtml).toContain('will reference');
    expect(cfHtml).toContain('unpublished skill');
    expect(cfHtml).toContain('ug configure');

    const detailsNullHtml = renderToStaticMarkup(
      <SkillProposalDetails proposal={{ ...proposal, action: 'edit_inputs' }} />
    );
    expect(detailsNullHtml).toBe('');
  });

  it('builds stage, quick-preview, and quick-confirm payloads without ever embedding raw markdown or editsJson in preview/confirm requests', () => {
    const stageFiles = buildStageSkillFilesPayload([
      {
        path: 'my-skill/SKILL.md',
        bytes: new TextEncoder().encode('---\nname: my-skill\ndescription: "hi"\n---\n\n# Hi\n'),
      },
    ]);
    expect(stageFiles.format).toBe('files');
    expect(stageFiles.files).toHaveLength(1);

    const stageZip = buildStageSkillZipPayload(new Uint8Array([0x50, 0x4b, 0x05, 0x06]));
    expect(stageZip).toEqual({ format: 'zip', zipBase64: 'UEsFBg==' });

    const previewPayload = buildSkillDraftPreviewPayload({
      changeId: ' chg-skill-1 ',
      stagingId: ' stg-0123456789abcdef01234567 ',
      version: 3,
      registerInConfig: true,
      skillsSchema: 'cap_skills_beta',
      note: ' Stage v3 ',
    });
    expect(previewPayload).toEqual({
      kind: 'draft_skill_version',
      changeId: 'chg-skill-1',
      stagingId: 'stg-0123456789abcdef01234567',
      version: 3,
      registerInConfig: true,
      skillsSchema: 'cap_skills_beta',
      note: 'Stage v3',
    });
    expect('editsJson' in previewPayload).toBe(false);
    expect('body' in previewPayload).toBe(false);
    expect('description' in previewPayload).toBe(false);

    expect(buildQuickConfirmPayload('tok.sig')).toEqual({ proposalToken: 'tok.sig' });
  });
});
