import { deflateRawSync } from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { Application, Request, Response } from 'express';
import {
  SKILL_UC_PUBLISH_NOTICE,
  buildSkillPublishCommands,
  type PendingDraftProposal,
} from '../shared/assistant-types';
import { DraftConfirmStore } from './assistant/draft-confirm';
import { registerDraftRoutes } from './draft';
import {
  MAX_SKILL_EDITS_BYTES,
  MAX_SKILL_MD_BYTES,
  SKILL_MODES,
  SKILL_SCHEMAS,
  applyDraftSkillVersionAndDiff,
  sha256Hex,
  validateSkillMarkdownBytes,
} from './input-edits';
import {
  SkillStagingRefused,
  StagedSkillStore,
  computeSkillVersionUnifiedDiff,
  extractZipEntries,
  normalizeSkillUploadFiles,
  registerSkillStagingRoutes,
  skillStagingVolumePath,
  stagingUserHashOf,
} from './skills-staging';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../..');

/** Minimal pure-Buffer ZIP builder supporting store (0) and deflate (8), plus custom externalAttr for symlink tests. */
function buildTestZip(
  entries: ReadonlyArray<{
    name: string;
    data: Buffer;
    method?: 0 | 8;
    unixMode?: number;
  }>
): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let localOffset = 0;

  for (const entry of entries) {
    const method = entry.method ?? 8;
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const compBuf = method === 8 ? deflateRawSync(entry.data) : Buffer.from(entry.data);
    const unixMode = entry.unixMode ?? 0o100644;
    const externalAttr = (unixMode << 16) >>> 0;

    const loc = Buffer.alloc(30 + nameBuf.byteLength);
    loc.writeUInt32LE(0x04034b50, 0);
    loc.writeUInt16LE(20, 4);
    loc.writeUInt16LE(0, 6);
    loc.writeUInt16LE(method, 8);
    loc.writeUInt16LE(0, 10);
    loc.writeUInt16LE(0, 12);
    loc.writeUInt32LE(0, 14);
    loc.writeUInt32LE(compBuf.byteLength, 18);
    loc.writeUInt32LE(entry.data.byteLength, 22);
    loc.writeUInt16LE(nameBuf.byteLength, 26);
    loc.writeUInt16LE(0, 28);
    nameBuf.copy(loc, 30);

    const cen = Buffer.alloc(46 + nameBuf.byteLength);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(0x031e, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0, 14);
    cen.writeUInt32LE(0, 16);
    cen.writeUInt32LE(compBuf.byteLength, 20);
    cen.writeUInt32LE(entry.data.byteLength, 24);
    cen.writeUInt16LE(nameBuf.byteLength, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(externalAttr, 38);
    cen.writeUInt32LE(localOffset, 42);
    nameBuf.copy(cen, 46);

    localChunks.push(loc, compBuf);
    centralChunks.push(cen);
    localOffset += loc.byteLength + compBuf.byteLength;
  }

  const centralBuf = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.byteLength, 12);
  eocd.writeUInt32LE(localOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralBuf, eocd]);
}

const SAMPLE_KIT_YAML = [
  'catalog: "cap_cat"',
  'workspace_host: "https://workspace.example.invalid"',
  'workspace_id: "7474655965767547"',
  'account_id: "0d26daa6-5e44-4c97-a497-ef015f91254a"',
  'warehouse_id: "wh-1"',
  'kit_folder: "/Workspace/Users/admin/kit"',
  'ci_client_id: "ci-1"',
  'probe_client_id: "probe-1"',
  'eval_client_id: "eval-1"',
  'trial_client_id: "trial-1"',
  'terraform:',
  '  eval_job_deployers: ["users/alice@example.com"]',
  '  obs_readers: ["alice@example.com"]',
  '  eval_readers: ["alice@example.com"]',
  '  model_service_users: ["alice@example.com"]',
  '  trace_table: "cap_cat.default.otel_spans"',
  '',
].join('\n');

describe('Family C Skills Overlay — Python parity, byte/ZIP validation, OBO staging & confirm routes', () => {
  it('stays in exact constant parity with evals/harbor/cap_harbor/draft_change.py and real repo SKILL.md files', () => {
    const pySrc = fs.readFileSync(path.join(REPO_ROOT, 'evals/harbor/cap_harbor/draft_change.py'), 'utf8');
    expect(pySrc).toContain(`MAX_SKILL_EDITS_BYTES = ${MAX_SKILL_EDITS_BYTES}`);
    expect(pySrc).toContain(`MAX_SKILL_MD_BYTES = ${MAX_SKILL_MD_BYTES}`);
    for (const schema of SKILL_SCHEMAS) {
      expect(pySrc).toContain(`"${schema}"`);
    }
    expect([...SKILL_SCHEMAS].sort()).toEqual(['cap_skills_beta', 'cap_skills_stable']);
    expect([...SKILL_MODES]).toEqual(['stage_version', 'set_enabled_skills']);
    for (const mode of SKILL_MODES) {
      expect(pySrc).toContain(`"${mode}"`);
    }

    const rnV1 = fs.readFileSync(path.join(REPO_ROOT, 'skills/release-notes/v1/release-notes/SKILL.md'));
    const rnV2 = fs.readFileSync(path.join(REPO_ROOT, 'skills/release-notes/v2/release-notes/SKILL.md'));
    expect(validateSkillMarkdownBytes(rnV1).name).toBe('release-notes');
    expect(validateSkillMarkdownBytes(rnV2).name).toBe('release-notes');
  });

  it('normalizes folder and .zip uploads, stripping wrapper folders & OS noise while refusing binary, non-UTF-8, symlinks, bad frontmatter, and >6144 bytes', () => {
    const validMd = Buffer.from(
      '---\nname: team-linter\ndescription: "Run team lint rules cleanly."\n---\n\n# Team linter\n\nCheck every module.\n',
      'utf8'
    );
    const companion = Buffer.from('# Checklist\n- item 1\n', 'utf8');

    const zip = buildTestZip([
      { name: '__MACOSX/._SKILL.md', data: Buffer.from([0x00, 0x05, 0x16, 0x07]) },
      { name: 'team-linter/.DS_Store', data: Buffer.from([0x00, 0x00, 0x00, 0x01]) },
      { name: 'team-linter/SKILL.md', data: validMd, method: 8 },
      { name: 'team-linter/references/checklist.md', data: companion, method: 0 },
    ]);
    const extracted = extractZipEntries(zip);
    const normalized = normalizeSkillUploadFiles(extracted);
    expect(normalized.skillName).toBe('team-linter');
    expect(normalized.description).toBe('Run team lint rules cleanly.');
    expect(normalized.files.map((f) => f.relPath)).toEqual(['SKILL.md', 'references/checklist.md']);
    expect(normalized.totalBytes).toBe(validMd.byteLength + companion.byteLength);

    // Binary NUL byte rejected
    expect(() =>
      normalizeSkillUploadFiles([{ path: 'SKILL.md', bytes: Buffer.concat([validMd, Buffer.from([0x00])]) }])
    ).toThrow(/binary NUL bytes are forbidden/i);

    // Invalid UTF-8 rejected
    expect(() =>
      normalizeSkillUploadFiles([
        { path: 'SKILL.md', bytes: validMd },
        { path: 'references/bad.bin', bytes: Buffer.from([0xff, 0xfe, 0xfd]) },
      ])
    ).toThrow(/binary or non-UTF-8 content is forbidden/i);

    // CRLF and UTF-8 BOM rejected
    expect(() =>
      normalizeSkillUploadFiles([
        { path: 'SKILL.md', bytes: Buffer.from('---\r\nname: bad\r\ndescription: "x"\r\n---\r\n\r\n# Hi\r\n') },
      ])
    ).toThrow(/CR, BOM, and control characters/i);

    // Symlink in .zip rejected
    const symlinkZip = buildTestZip([
      { name: 'SKILL.md', data: validMd },
      { name: 'references/secret.md', data: Buffer.from('/etc/passwd'), unixMode: 0o120777 },
    ]);
    expect(() => extractZipEntries(symlinkZip)).toThrow(/symbolic link entry/i);

    // Unquoted ': ' and YAML anchors in frontmatter rejected
    expect(() =>
      normalizeSkillUploadFiles([
        {
          path: 'SKILL.md',
          bytes: Buffer.from('---\nname: team-linter\ndescription: Step 1: check logs\n---\n\n# Body\n'),
        },
      ])
    ).toThrow(/not plain YAML/i);

    expect(() =>
      normalizeSkillUploadFiles([
        {
          path: 'SKILL.md',
          bytes: Buffer.from('---\nname: &a team-linter\ndescription: "ok"\n---\n\n# Body\n'),
        },
      ])
    ).toThrow(/not plain YAML/i);

    // Oversize > MAX_SKILL_MD_BYTES (6144 bytes) rejected
    const hugeBody = Buffer.from(
      `---\nname: team-linter\ndescription: "oversize"\n---\n\n${'x'.repeat(MAX_SKILL_MD_BYTES)}`,
      'utf8'
    );
    expect(() => normalizeSkillUploadFiles([{ path: 'SKILL.md', bytes: hugeBody }])).toThrow(/6144 bytes/);
  });

  it('enforces release-version shadowing refusal, applied-version immutability, SHA-256 tamper detection, and UC publishNotice signing guard', () => {
    const md = '---\nname: release-notes\ndescription: "Updated conventions."\n---\n\n# Release notes v3\n';
    const sha = sha256Hex(md);
    const snapshot = {
      kitDoc: { catalog: 'cap_cat' },
      codingAgentConfigDoc: {
        default_agent: 'CODING_AGENT_CLAUDE_CODE',
        enabled_agents: [],
        skills: { names: ['cap_cat.cap_skills_stable.release-notes-v2'] },
      },
      installedPaths: ['skills/custom-skill/v1/custom-skill/SKILL.md'],
      releasePaths: [
        'skills/release-notes/v1/release-notes/SKILL.md',
        'skills/release-notes/v2/release-notes/SKILL.md',
      ],
    };

    // Shadowing release skill v2 refused
    expect(() =>
      applyDraftSkillVersionAndDiff(
        snapshot,
        {
          mode: 'stage_version',
          staging_user_hash: stagingUserHashOf('alice@example.com'),
          staging_id: 'stg-0123456789abcdef01234567',
          skill_name: 'release-notes',
          version: 2,
          files_manifest: { 'SKILL.md': sha },
          register_in_config: false,
          skills_schema: 'cap_skills_stable',
        },
        [{ relPath: 'SKILL.md', bytes: Buffer.byteLength(md, 'utf8'), sha256: sha, content: md }]
      )
    ).toThrow(/cannot shadow or overwrite release skill version/i);

    // Mutating existing applied skill v1 refused
    const customMd = '---\nname: custom-skill\ndescription: "Mutate v1"\n---\n\n# Mutated\n';
    const customSha = sha256Hex(customMd);
    expect(() =>
      applyDraftSkillVersionAndDiff(
        snapshot,
        {
          mode: 'stage_version',
          staging_user_hash: stagingUserHashOf('alice@example.com'),
          staging_id: 'stg-0123456789abcdef01234567',
          skill_name: 'custom-skill',
          version: 1,
          files_manifest: { 'SKILL.md': customSha },
          register_in_config: false,
          skills_schema: 'cap_skills_stable',
        },
        [{ relPath: 'SKILL.md', bytes: Buffer.byteLength(customMd, 'utf8'), sha256: customSha, content: customMd }]
      )
    ).toThrow(/cannot mutate existing applied skill version/i);

    // SHA-256 tamper refused
    expect(() =>
      applyDraftSkillVersionAndDiff(
        snapshot,
        {
          mode: 'stage_version',
          staging_user_hash: stagingUserHashOf('alice@example.com'),
          staging_id: 'stg-0123456789abcdef01234567',
          skill_name: 'release-notes',
          version: 3,
          files_manifest: { 'SKILL.md': 'f'.repeat(64) },
          register_in_config: false,
          skills_schema: 'cap_skills_stable',
        },
        [{ relPath: 'SKILL.md', bytes: Buffer.byteLength(md, 'utf8'), sha256: sha, content: md }]
      )
    ).toThrow(/SHA-256 mismatch/i);

    // DraftConfirmStore refuses minting a draft_skill_version token without SKILL_UC_PUBLISH_NOTICE & 3 CLI commands
    const confirmStore = new DraftConfirmStore();
    expect(() =>
      confirmStore.signDraftProposal({
        userId: 'alice@example.com',
        sessionId: 'sess-1',
        action: 'draft_skill_version',
        displayAction: 'draft_skill_version',
        changeId: 'chg-rn-v3',
        summary: 'Draft skill',
        touchesAccess: false,
        params: { changeId: 'chg-rn-v3' },
        editsJson: JSON.stringify({ mode: 'stage_version' }),
        installedDigest: 'b'.repeat(64),
        baseRelease: 'a'.repeat(64),
        diffLines: [
          {
            file: 'skills/release-notes/v3/release-notes/SKILL.md',
            path: 'SKILL.md',
            op: 'add',
            oldValue: null,
            newValue: '80 bytes',
            accessImpact: false,
          },
        ],
        overlayFiles: [
          {
            path: 'skills/release-notes/v3/release-notes/SKILL.md',
            bytes: Buffer.byteLength(md, 'utf8'),
            sha256: sha,
            content: md,
          },
        ],
        kitYamlHasComments: false,
      })
    ).toThrow(/publishNotice is required/);
  });

  it('stages files via OBO putVolumeFileAsUser, computes v1->v2 unified diff, enforces cross-user StagedSkillStore isolation, and confirms quick-draft end-to-end', async () => {
    type RouteHandler = (req: Request, res: Response) => Promise<void> | void;
    const routes = new Map<string, RouteHandler>();
    const appStub: Partial<Application> = {
      get: ((p: string, h: RouteHandler) => {
        routes.set(`GET ${p}`, h);
        return appStub as Application;
      }) as Application['get'],
      post: ((p: string, h: RouteHandler) => {
        routes.set(`POST ${p}`, h);
        return appStub as Application;
      }) as Application['post'],
    };
    const app = appStub as Application;

    let currentOboUser = 'alice@example.com';
    let inAsUser = false;
    const putCalls: Array<{ volumePath: string; body: string; inObo: boolean }> = [];
    const runNowPayloads: Array<Record<string, unknown>> = [];

    const stagedSkillStore = new StagedSkillStore();
    const draftConfirmStore = new DraftConfirmStore();

    const env = {
      catalog: 'cap_cat',
      kitFolder: '/Workspace/Users/admin/kit',
      target: 'prod',
      probeAppId: '',
      workspaceUrl: 'https://workspace.example.invalid',
      warehouse: 'wh-1',
    };

    const oldV1SkillMd = '---\nname: team-linter\ndescription: "Old v1 rule."\n---\n\n# Team linter\nOld body line.\n';
    const newV2SkillMd = '---\nname: team-linter\ndescription: "New v2 rule."\n---\n\n# Team linter\nNew body line.\n';

    const apiCall = vi.fn((method: string, urlPath: string, _q?: Record<string, string>, payload?: unknown) => {
      if (urlPath === '/api/2.0/workspace/export') {
        expect(inAsUser).toBe(true);
        return Promise.resolve({
          content: Buffer.from(
            JSON.stringify({ release: 'a'.repeat(64), status: 'finished', inputs_digest: 'b'.repeat(64) }),
            'utf8'
          ).toString('base64'),
        });
      }
      if (urlPath === '/api/2.2/jobs/list') {
        return Promise.resolve({ jobs: [{ job_id: 777, settings: { name: 'cap-draft-change' } }] });
      }
      if (urlPath === '/api/2.2/jobs/run-now' && method === 'POST') {
        runNowPayloads.push(payload as Record<string, unknown>);
        return Promise.resolve({ run_id: 4242, run_page_url: 'https://workspace.example.invalid/#job/777/run/4242' });
      }
      return Promise.resolve({});
    });

    const runSql = vi.fn((stmt: string) => {
      expect(inAsUser).toBe(true);
      if (stmt === 'SELECT current_user()') return Promise.resolve([[currentOboUser]]);
      if (stmt.includes('/kit.yaml')) return Promise.resolve([[SAMPLE_KIT_YAML]]);
      if (stmt.includes('/coding-agent-config.json')) {
        return Promise.resolve([
          [
            JSON.stringify({
              default_agent: 'CODING_AGENT_CLAUDE_CODE',
              enabled_agents: [],
              skills: { names: ['cap_cat.cap_skills_stable.team-linter-v1'] },
            }),
          ],
        ]);
      }
      if (stmt.includes('/INPUTS')) {
        return Promise.resolve([[`100644 ${sha256Hex(oldV1SkillMd)} skills/team-linter/v1/team-linter/SKILL.md\n`]]);
      }
      if (stmt.includes('skills/team-linter/v1/team-linter/SKILL.md')) {
        return Promise.resolve([[oldV1SkillMd]]);
      }
      return Promise.resolve([]);
    });

    const asUser = async <T>(_req: Request, fn: () => Promise<T>): Promise<T> => {
      inAsUser = true;
      try {
        return await fn();
      } finally {
        inAsUser = false;
      }
    };

    registerSkillStagingRoutes(app, asUser, env, {
      stagedSkillStore,
      apiCall,
      runSql,
      getAuthenticate: () => (headers: Headers) => {
        headers.set('Authorization', 'Bearer obo-alice');
      },
      putVolumeFile: async (opts) => {
        putCalls.push({
          volumePath: opts.volumePath,
          body: opts.body.toString('utf8'),
          inObo: inAsUser,
        });
        await Promise.resolve();
      },
    });

    registerDraftRoutes(app, asUser, env, {
      draftConfirmStore,
      stagedSkillStore,
      apiCall,
      runSql,
    });

    const invoke = async (
      method: 'GET' | 'POST',
      routePath: string,
      opts: { headers?: Record<string, string>; body?: unknown } = {}
    ): Promise<{ status: number; json: Record<string, unknown> }> => {
      const handler = routes.get(`${method} ${routePath}`);
      if (!handler) throw new Error(`Missing route ${method} ${routePath}`);
      const hdrs = Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      let statusCode = 200;
      let jsonBody: Record<string, unknown> = {};
      let settledResolve!: () => void;
      const settled = new Promise<void>((r) => {
        settledResolve = r;
      });
      const reqStub: Partial<Request> = {
        header: ((name: string) => hdrs[name.toLowerCase()]) as Request['header'],
        is: ((mime: string) => (hdrs['content-type'] ?? '').includes(mime)) as Request['is'],
        body: opts.body,
        params: {},
        query: {},
      };
      const resStub: Partial<Response> = {
        status(c: number) {
          statusCode = c;
          return resStub as Response;
        },
        json(b: Record<string, unknown>) {
          jsonBody = b;
          settledResolve();
          return resStub as Response;
        },
      };
      await handler(reqStub as Request, resStub as Response);
      await settled;
      return { status: statusCode, json: jsonBody };
    };

    // Missing CSRF header rejected
    const badCsrf = await invoke('POST', '/api/cc/skills/stage', {
      headers: { 'content-type': 'application/json', 'x-forwarded-email': 'alice@example.com' },
      body: { format: 'files', files: [] },
    });
    expect(badCsrf.status).toBe(400);

    // Valid OBO stage by Alice
    const stageRes = await invoke('POST', '/api/cc/skills/stage', {
      headers: {
        'content-type': 'application/json',
        'x-cc-action': 'stage-skill',
        'x-forwarded-email': 'alice@example.com',
      },
      body: {
        format: 'files',
        files: [
          {
            path: 'team-linter/SKILL.md',
            contentBase64: Buffer.from(newV2SkillMd, 'utf8').toString('base64'),
          },
        ],
      },
    });
    expect(stageRes.status).toBe(201);
    const stagedSummary = stageRes.json.staged as {
      stagingId: string;
      skillName: string;
      latestExistingVersion: number;
      suggestedVersion: number;
    };
    expect(stagedSummary.skillName).toBe('team-linter');
    expect(stagedSummary.latestExistingVersion).toBe(1);
    expect(stagedSummary.suggestedVersion).toBe(2);

    const prevDiff = stageRes.json.previousVersionDiff as { baseVersion: number; unifiedDiff: string };
    expect(prevDiff.baseVersion).toBe(1);
    expect(prevDiff.unifiedDiff).toContain('-Old body line.');
    expect(prevDiff.unifiedDiff).toContain('+New body line.');

    expect(putCalls).toHaveLength(1);
    expect(putCalls[0].inObo).toBe(true);
    expect(putCalls[0].volumePath).toBe(
      skillStagingVolumePath('cap_cat', stagingUserHashOf('alice@example.com'), stagedSummary.stagingId, 'SKILL.md')
    );

    // Cross-user isolation: Bob cannot list or preview Alice's staged skill
    currentOboUser = 'bob@example.com';
    const bobList = await invoke('GET', '/api/cc/skills/staged', {
      headers: { 'x-forwarded-email': 'bob@example.com' },
    });
    expect(bobList.status).toBe(200);
    expect(bobList.json.staged).toEqual([]);

    const bobPreview = await invoke('POST', '/api/cc/draft/quick-preview', {
      headers: {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-preview',
        'x-forwarded-email': 'bob@example.com',
      },
      body: {
        kind: 'draft_skill_version',
        changeId: 'chg-steal-1',
        stagingId: stagedSummary.stagingId,
        version: 2,
      },
    });
    expect(bobPreview.status).toBe(403);
    expect(String(bobPreview.json.error)).toContain('different signed-in user');

    // Alice previews & confirms cleanly
    currentOboUser = 'alice@example.com';
    const previewRes = await invoke('POST', '/api/cc/draft/quick-preview', {
      headers: {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-preview',
        'x-forwarded-email': 'alice@example.com',
      },
      body: {
        kind: 'draft_skill_version',
        changeId: 'chg-team-linter-v2',
        stagingId: stagedSummary.stagingId,
        version: 2,
        registerInConfig: true,
        skillsSchema: 'cap_skills_beta',
      },
    });
    expect(previewRes.status).toBe(200);
    const isProposal = (v: unknown): v is PendingDraftProposal =>
      typeof v === 'object' && v !== null && 'proposalToken' in v;
    if (!isProposal(previewRes.json)) {
      throw new Error('expected PendingDraftProposal');
    }
    const proposal = previewRes.json;
    expect(proposal.publishNotice).toBe(SKILL_UC_PUBLISH_NOTICE);
    expect(proposal.publishCommands).toEqual(buildSkillPublishCommands('cap_cat', 'cap_skills_beta', 'team-linter', 2));
    expect(proposal.overlayFiles).toHaveLength(1);
    expect(proposal.overlayFiles![0].content).toBe(newV2SkillMd);

    const confirmRes = await invoke('POST', '/api/cc/draft/quick-confirm', {
      headers: {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-confirm',
        'x-forwarded-email': 'alice@example.com',
      },
      body: { proposalToken: proposal.proposalToken },
    });
    expect(confirmRes.status).toBe(202);
    expect(runNowPayloads).toHaveLength(1);
    const jobParams = (runNowPayloads[0] as { job_parameters: Record<string, string> }).job_parameters;
    expect(jobParams.action).toBe('draft_skill_version');
    expect(jobParams.by).toBe('alice@example.com');
    expect(JSON.parse(jobParams.edits_json)).toMatchObject({
      mode: 'stage_version',
      staging_id: stagedSummary.stagingId,
      skill_name: 'team-linter',
      version: 2,
      register_in_config: true,
      skills_schema: 'cap_skills_beta',
    });

    // Helper sanity check
    expect(
      computeSkillVersionUnifiedDiff(
        { 'SKILL.md': oldV1SkillMd },
        [{ relPath: 'SKILL.md', content: oldV1SkillMd }],
        'team-linter',
        1,
        2
      )
    ).toBe('');
    expect(() => skillStagingVolumePath('bad;cat', '0'.repeat(16), stagedSummary.stagingId, 'SKILL.md')).toThrow(
      SkillStagingRefused
    );
  });
});
