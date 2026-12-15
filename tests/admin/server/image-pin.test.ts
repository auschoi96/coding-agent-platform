import { describe, expect, it } from 'vitest';
import type { PendingDraftProposal } from '@app/shared/assistant-types';
import { DraftConfirmStore } from '@app/server/assistant/draft-confirm';
import { ASSISTANT_DRAFT_TOOL_NAMES, ASSISTANT_SUBAGENTS, createAssistantTools } from '@app/server/assistant/tools';
import { validateDraftEnvironmentImagePayload } from '@app/server/image-pin';

const DIGEST_A = 'a'.repeat(64);
const DIGEST_B = 'b'.repeat(64);
const DIGEST_REL = 'c'.repeat(64);
const DIGEST_INST = 'd'.repeat(64);

const VALID_PAYLOAD = {
  mode: 'set_image' as const,
  slug: 'python-data',
  base_image: `ubuntu:24.04@sha256:${DIGEST_A}`,
  uc_volume_wheels: [
    {
      path: '/Volumes/test_cat/cap_evals/upload_inbox/custom_sdk-1.0.0-py3-none-any.whl',
      sha256: DIGEST_B,
    },
  ],
  apt_packages: ['git', 'jq'],
  allowed_cli_executables: ['custom-cli'],
  artifact_registry_tag: 'registry.example.invalid/cap/sandbox:python-data-v1',
  description: 'Custom data sandbox image',
};

describe('P2-2 governed environment image pin overlay & assistant tool', () => {
  it('validates digest-pinned base_image, wheel SHA-256, allowlisted apt, non-banned CLI, and immutable tag', () => {
    expect(validateDraftEnvironmentImagePayload(VALID_PAYLOAD).ok).toBe(true);
    expect(validateDraftEnvironmentImagePayload({ mode: 'remove_image', slug: 'python-data' }).ok).toBe(true);

    const badCases: Array<[Record<string, unknown>, RegExp]> = [
      [{ ...VALID_PAYLOAD, base_image: 'ubuntu:24.04' }, /@sha256:/i],
      [{ ...VALID_PAYLOAD, artifact_registry_tag: 'registry.example.invalid/cap/sandbox:latest' }, /immutable/i],
      [{ ...VALID_PAYLOAD, artifact_registry_tag: 'registry.example.invalid/cap/sandbox:main' }, /immutable/i],
      [{ ...VALID_PAYLOAD, apt_packages: ['netcat-openbsd'] }, /apt_packages/i],
      [{ ...VALID_PAYLOAD, allowed_cli_executables: ['python3'] }, /banned/i],
      [{ ...VALID_PAYLOAD, allowed_cli_executables: ['python3.12'] }, /banned/i],
      [{ ...VALID_PAYLOAD, allowed_cli_executables: ['bash'] }, /banned/i],
      [{ ...VALID_PAYLOAD, allowed_cli_executables: ['env'] }, /banned/i],
      [
        {
          ...VALID_PAYLOAD,
          uc_volume_wheels: [{ path: '/tmp/outside.whl', sha256: DIGEST_B }],
        },
        /\/Volumes\//i,
      ],
      [
        {
          ...VALID_PAYLOAD,
          uc_volume_wheels: [{ path: '/Volumes/c/s/v/../evil.whl', sha256: DIGEST_B }],
        },
        /traversal|invalid/i,
      ],
      [
        {
          ...VALID_PAYLOAD,
          uc_volume_wheels: [{ path: '/Volumes/c/s/v/a.whl', sha256: 'deadbeef' }],
        },
        /sha256/i,
      ],
    ];
    for (const [payload, match] of badCases) {
      const res = validateDraftEnvironmentImagePayload(payload);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(match);
    }
  });

  it('registers propose_draft_environment_image via DraftConfirmStore, strips from subagents, and never approves/applies/pushes', async () => {
    expect(ASSISTANT_DRAFT_TOOL_NAMES).toContain('mcp__cap-kit__propose_draft_environment_image');
    for (const sa of Object.values(ASSISTANT_SUBAGENTS)) {
      expect(sa.tools).not.toContain('mcp__cap-kit__propose_draft_environment_image');
    }

    const store = new DraftConfirmStore();
    const apiCalls: Array<{ method: string; path: string }> = [];
    const proposed: PendingDraftProposal[] = [];

    const tools = createAssistantTools({
      catalog: 'test_cat',
      target: 'dev',
      kitFolder: '/Workspace/Users/kit-ci',
      warehouse: 'wh-1234',
      apiCall: (method, path) => {
        apiCalls.push({ method, path });
        if (method === 'GET' && path === '/api/2.0/workspace/export') {
          const payload = JSON.stringify({
            schema: 1,
            env: 'dev',
            status: 'applied',
            release: DIGEST_REL,
            inputs_digest: DIGEST_INST,
            kit_commit: 'e'.repeat(40),
            updated_at: '2026-12-12T00:00:00Z',
          });
          return Promise.resolve({ content: Buffer.from(payload, 'utf8').toString('base64') });
        }
        return Promise.resolve({});
      },
      runSql: () => Promise.resolve([]),
      proposeDraft: (input) => {
        const p = store.signDraftProposal({
          ...input,
          userId: 'alice@example.com',
          sessionId: 'sess-p2-2',
        });
        proposed.push(p);
        return Promise.resolve(p);
      },
    });

    const imgTool = tools.find((t) => t.name === 'propose_draft_environment_image');
    expect(imgTool).toBeDefined();

    // Invalid unpinned image fails closed with zero proposeDraft calls
    const badRes = await imgTool!.handler(
      {
        changeId: 'img-bad-01',
        mode: 'set_image',
        slug: 'python-data',
        baseImage: 'ubuntu:24.04',
        ucVolumeWheels: [],
        aptPackages: ['git'],
        allowedCliExecutables: ['custom-cli'],
        artifactRegistryTag: 'registry.example.invalid/cap/sandbox:python-data-v1',
      },
      {}
    );
    expect(badRes.isError).toBe(true);
    expect(proposed).toHaveLength(0);

    // Valid image emits signed DraftConfirmStore proposal with adopter-CI push caveat
    const okRes = await imgTool!.handler(
      {
        changeId: 'img-pin-01',
        mode: 'set_image',
        slug: 'python-data',
        baseImage: VALID_PAYLOAD.base_image,
        ucVolumeWheels: VALID_PAYLOAD.uc_volume_wheels,
        aptPackages: VALID_PAYLOAD.apt_packages,
        allowedCliExecutables: VALID_PAYLOAD.allowed_cli_executables,
        artifactRegistryTag: VALID_PAYLOAD.artifact_registry_tag,
        description: VALID_PAYLOAD.description,
        note: 'Pin governed sandbox image',
      },
      {}
    );
    expect(okRes.isError).toBeUndefined();
    expect(proposed).toHaveLength(1);
    const prop = proposed[0];
    expect(prop.action).toBe('draft_environment_image');
    expect(prop.touchesAccess).toBe(false);
    expect(prop.caveats?.some((c) => /adopter CI|Colima/i.test(c) && /never.*Databricks Job/i.test(c))).toBe(true);

    // Verify DraftConfirmStore accepts the signed proposal cleanly for the same user
    const verified = store.verifyDraftProposal(prop.proposalToken, 'alice@example.com', 'sess-p2-2');
    expect(verified.ok).toBe(true);

    // Zero approve, apply, jobs/run-now, or push calls happened during tool invocation
    expect(apiCalls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });
});
