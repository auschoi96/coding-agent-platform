import { server as appkitServer } from '@databricks/appkit';
import { deflateRawSync } from 'node:zlib';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { Application, NextFunction, Request, Response } from 'express';
import {
  SKILL_UC_PUBLISH_NOTICE,
  buildSkillPublishCommands,
  type PendingDraftProposal,
} from '../shared/assistant-types';
import { DraftConfirmStore } from './assistant/draft-confirm';
import { MAX_STAGE_JSON_BODY } from './skills-staging';
import { registerDraftRoutes } from './draft';
import {
  MAX_SKILL_EDITS_BYTES,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_TOTAL_BYTES,
  SKILL_FILE_SEGMENT_RE,
  SKILL_MODES,
  SKILL_SCHEMAS,
  applyDraftSkillVersionAndDiff,
  sha256Hex,
  validateSkillExtraRelPath,
  validateSkillMarkdownBytes,
} from './input-edits';
import {
  STAGED_SKILL_TTL_MS,
  SkillStagingRefused,
  StagedSkillStore,
  cleanupStagedSkillFilesObo,
  computeSkillVersionUnifiedDiff,
  extractZipEntries,
  normalizeSkillUploadFiles,
  registerSkillStagingRoutes,
  skillStagingVolumePath,
  stagingUserHashOf,
  sweepOrphanedStagedSkillsObo,
} from './skills-staging';
import { MAX_TASK_JSON_BODY } from './tasks-staging';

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
    expect(pySrc).toContain(`MAX_SKILL_FILE_BYTES = ${MAX_SKILL_FILE_BYTES}`);
    expect(pySrc).toContain(`MAX_SKILL_TOTAL_BYTES = ${MAX_SKILL_TOTAL_BYTES}`);
    expect(MAX_SKILL_FILE_BYTES).toBe(262144);
    expect(MAX_SKILL_TOTAL_BYTES).toBe(2097152);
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

    // CRLF and UTF-8 BOM rejected with exact U+XXXX and 1-based line number
    expect(() =>
      normalizeSkillUploadFiles([
        { path: 'SKILL.md', bytes: Buffer.from('---\r\nname: bad\r\ndescription: "x"\r\n---\r\n\r\n# Hi\r\n') },
      ])
    ).toThrow(/U\+000D on line 1/i);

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

    // Z2: Oversize > MAX_SKILL_FILE_BYTES (262144 bytes) rejected
    const hugeBody = Buffer.from(
      `---\nname: team-linter\ndescription: "oversize"\n---\n\n${'x'.repeat(MAX_SKILL_FILE_BYTES)}`,
      'utf8'
    );
    expect(() => normalizeSkillUploadFiles([{ path: 'SKILL.md', bytes: hugeBody }])).toThrow(/262144 bytes/);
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
      get: ((p: string, ...handlers: RouteHandler[]) => {
        routes.set(`GET ${p}`, handlers[handlers.length - 1]);
        return appStub as Application;
      }) as Application['get'],
      post: ((p: string, ...handlers: RouteHandler[]) => {
        routes.set(`POST ${p}`, handlers[handlers.length - 1]);
        return appStub as Application;
      }) as Application['post'],
    };
    const app = appStub as Application;

    let currentOboUser = 'alice@example.com';
    let inAsUser = false;
    const putCalls: Array<{ volumePath: string; body: string; inObo: boolean; overwrite?: boolean }> = [];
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
          overwrite: opts.overwrite,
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
    expect(putCalls[0].overwrite).toBe(true);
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
    expect(proposal.publishNotice).not.toContain('Release L');
    expect(proposal.publishCommands).toEqual(
      buildSkillPublishCommands('cap_cat', 'cap_skills_beta', 'team-linter', 2, 'prod')
    );
    expect(proposal.publishCommands?.[1]).toContain(
      'dbfs:/Volumes/cap_cat/cap_ops/inputs/prod/<applied_digest>/skills/team-linter/v2/team-linter'
    );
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

  it('matches shared Python/TS invisible-character parity fixture (allows Persian ZWNJ/ZWJ, refuses tag/bidi/PUA with U+XXXX & line)', () => {
    const fixturePath = path.join(REPO_ROOT, 'evals/harbor/tests/fixtures/skill-text-invisible-cases.json');
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
      allowed: Array<{ id: string; text: string }>;
      refused: Array<{ id: string; text: string; expected_codepoint: string; expected_line: number }>;
    };

    for (const c of fixture.allowed) {
      const fm = validateSkillMarkdownBytes(Buffer.from(c.text, 'utf8'));
      expect(fm.name).toBeTruthy();
    }

    for (const c of fixture.refused) {
      let caught = '';
      try {
        validateSkillMarkdownBytes(Buffer.from(c.text, 'utf8'));
      } catch (e) {
        caught = e instanceof Error ? e.message : String(e);
      }
      expect(caught).toContain(c.expected_codepoint);
      expect(caught).toContain(`line ${c.expected_line}`);
    }
  });

  it('pins all 12 app-side test survivors: Z2-Z6, P1-P4, B3-B4, S2, U3, T1-T2', async () => {
    const validMd = Buffer.from('---\nname: zip-guard\ndescription: "Zip guard"\n---\n\n# Body\n', 'utf8');

    // Z3: Zip inflate bomb where central-directory uncompSize lies (declares 10 bytes, inflates > MAX_SKILL_FILE_BYTES)
    const bombPayload = Buffer.alloc(MAX_SKILL_FILE_BYTES + 2048, 0x61);
    const bombZip = buildTestZip([{ name: 'SKILL.md', data: bombPayload, method: 8 }]);
    // Overwrite uncompSize in central directory header (offset 24 from CEN_SIG) to lie as 10 bytes
    const cenIdx = bombZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(cenIdx).toBeGreaterThan(-1);
    bombZip.writeUInt32LE(10, cenIdx + 24);
    expect(() => extractZipEntries(bombZip)).toThrow(/deflate decompression failed or exceeded/i);

    // Z4: Declared vs actual inflated size mismatch rejected (declares 100 bytes, actual is validMd.byteLength)
    const mismatchZip = buildTestZip([{ name: 'SKILL.md', data: validMd, method: 8 }]);
    const cenIdx4 = mismatchZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    mismatchZip.writeUInt32LE(100, cenIdx4 + 24);
    expect(() => extractZipEntries(mismatchZip)).toThrow(/uncompressed size mismatch/i);

    // Z5: >64 entries in zip rejected
    const tooManyEntries = Array.from({ length: 65 }, (_, i) => ({
      name: `refs/f${i}.md`,
      data: Buffer.from(`# File ${i}\n`, 'utf8'),
    }));
    const zip65 = buildTestZip(tooManyEntries);
    expect(() => extractZipEntries(zip65)).toThrow(/65 entries; maximum allowed is 64/i);

    // Z6: Encrypted zip entry (bit 0 of general purpose flag) rejected
    const encZip = buildTestZip([{ name: 'SKILL.md', data: validMd, method: 0 }]);
    const cenIdx6 = encZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    encZip.writeUInt16LE(0x01, cenIdx6 + 8);
    expect(() => extractZipEntries(encZip)).toThrow(/encrypted \.zip entries are forbidden/i);

    // P1-P4 & B4: absolute paths, .. traversal, backslashes, duplicate normalized paths, missing SKILL.md, bad segments
    expect(() => normalizeSkillUploadFiles([{ path: '/etc/passwd', bytes: validMd }])).toThrow(
      /invalid uploaded file path/i
    );
    expect(() =>
      normalizeSkillUploadFiles([
        { path: 'SKILL.md', bytes: validMd },
        { path: '../secret.md', bytes: Buffer.from('hi\n') },
      ])
    ).toThrow(/path traversal or empty segment/i);
    expect(() =>
      normalizeSkillUploadFiles([
        { path: 'SKILL.md', bytes: validMd },
        { path: 'refs\\win.md', bytes: Buffer.from('hi\n') },
      ])
    ).toThrow(/invalid uploaded file path/i);
    expect(() =>
      normalizeSkillUploadFiles([
        { path: 'SKILL.md', bytes: validMd },
        { path: 'refs/dup.md', bytes: Buffer.from('a\n') },
        { path: 'refs/DUP.md', bytes: Buffer.from('b\n') },
      ])
    ).toThrow(/case-colliding path/i);
    expect(() => normalizeSkillUploadFiles([{ path: 'README.md', bytes: validMd }])).toThrow(
      /missing required 'SKILL\.md'/i
    );
    expect(() =>
      normalizeSkillUploadFiles([
        { path: 'SKILL.md', bytes: validMd },
        { path: '.git/config', bytes: Buffer.from('x\n') },
      ])
    ).toThrow(/forbidden path segment/i);

    // B3: unknown YAML frontmatter fields in SKILL.md rejected on app side
    expect(() =>
      normalizeSkillUploadFiles([
        {
          path: 'SKILL.md',
          bytes: Buffer.from('---\nname: zip-guard\ndescription: "ok"\nextra: true\n---\n\n# Body\n'),
        },
      ])
    ).toThrow(/unknown field\(s\): extra/i);

    // S2: POST /api/cc/skills/stage CSRF header check
    const s2Routes = new Map<string, (req: Request, res: Response) => unknown>();
    const s2AppStub = {
      get: (p: string, ...handlers: Array<(req: Request, res: Response) => unknown>) => {
        s2Routes.set(`GET ${p}`, handlers[handlers.length - 1]);
        return s2AppStub;
      },
      post: (p: string, ...handlers: Array<(req: Request, res: Response) => unknown>) => {
        s2Routes.set(`POST ${p}`, handlers[handlers.length - 1]);
        return s2AppStub;
      },
    };
    const store = new StagedSkillStore();
    registerSkillStagingRoutes(
      s2AppStub as Application,
      async (_req, fn) => fn(),
      {
        target: 'dev',
        catalog: 'cap_cat',
        kitFolder: '/Workspace/Users/alice@example.com/kit',
        workspaceUrl: 'https://adb-123.azuredatabricks.net',
        warehouse: 'wh-1',
        probeAppId: 'probe-1',
      },
      { stagedSkillStore: store }
    );
    let s2Status = 0;
    let s2Json: unknown = null;
    const s2Req: Partial<Request> = {
      header: (() => undefined) as Request['header'],
      is: () => 'application/json',
      body: { format: 'files', files: [] },
    };
    const s2Res: Partial<Response> = {
      status: ((code: number) => {
        s2Status = code;
        return {
          json: (body: unknown) => {
            s2Json = body;
          },
        };
      }) as Response['status'],
    };
    await s2Routes.get('POST /api/cc/skills/stage')!(s2Req as Request, s2Res as Response);
    expect(s2Status).toBe(400);
    expect(String((s2Json as { error: string }).error)).toContain('X-CC-Action: stage-skill');

    // U3: StagedSkillStore TTL pruning expires old entries
    let nowMs = 1_000_000;
    const ttlStore = new StagedSkillStore({ ttlMs: 5_000, now: () => nowMs });
    ttlStore.save({
      stagingId: 'stg-000000000000000000000099',
      userId: 'alice@example.com',
      stagingUserHash: stagingUserHashOf('alice@example.com'),
      catalog: 'cap_cat',
      target: 'dev',
      skillName: 'zip-guard',
      description: 'Zip guard',
      latestExistingVersion: null,
      suggestedVersion: 1,
      previousVersionDiff: null,
      files: [
        {
          relPath: 'SKILL.md',
          bytes: validMd.byteLength,
          sha256: sha256Hex(validMd),
          content: validMd.toString('utf8'),
        },
      ],
      filesManifest: { 'SKILL.md': sha256Hex(validMd) },
      totalBytes: validMd.byteLength,
      volumePrefix: '/Volumes/cap_cat/cap_evals/upload_inbox/_skills_staging/h/s',
    });
    expect(ttlStore.getForUser('stg-000000000000000000000099', 'alice@example.com').ok).toBe(true);
    nowMs += 6_000;
    expect(ttlStore.getForUser('stg-000000000000000000000099', 'alice@example.com')).toMatchObject({
      ok: false,
      status: 404,
    });
    expect(ttlStore.listForUser('alice@example.com')).toEqual([]);

    // T1 & T2: confirm token hash verification + rule that draft_skill_version proposal carries overlayFiles
    const confirmStore = new DraftConfirmStore({ secret: Buffer.from('test-secret-key') });
    expect(() =>
      confirmStore.signDraftProposal({
        userId: 'alice@example.com',
        sessionId: 'sess-1',
        action: 'draft_skill_version',
        displayAction: 'draft_skill_version',
        changeId: 'chg-no-overlay',
        summary: 'Missing overlay',
        touchesAccess: false,
        params: {},
        editsJson: JSON.stringify({ mode: 'stage_version' }),
        installedDigest: 'a'.repeat(64),
        baseRelease: 'b'.repeat(64),
        diffLines: [
          {
            file: 'skills/x/v1/x/SKILL.md',
            path: 'SKILL.md',
            op: 'add',
            oldValue: null,
            newValue: 'x',
            accessImpact: false,
          },
        ],
        kitYamlHasComments: false,
      })
    ).toThrow(/non-empty verbatim overlayFiles are required/i);

    const signed = confirmStore.signDraftProposal({
      userId: 'alice@example.com',
      sessionId: 'sess-1',
      action: 'draft_skill_version',
      displayAction: 'draft_skill_version',
      changeId: 'chg-with-overlay',
      summary: 'With overlay',
      touchesAccess: false,
      params: {},
      editsJson: JSON.stringify({ mode: 'stage_version' }),
      installedDigest: 'a'.repeat(64),
      baseRelease: 'b'.repeat(64),
      diffLines: [
        {
          file: 'skills/x/v1/x/SKILL.md',
          path: 'SKILL.md',
          op: 'add',
          oldValue: null,
          newValue: 'x',
          accessImpact: false,
        },
      ],
      overlayFiles: [
        {
          path: 'skills/zip-guard/v1/zip-guard/SKILL.md',
          bytes: validMd.byteLength,
          sha256: sha256Hex(validMd),
          content: validMd.toString('utf8'),
        },
      ],
      publishNotice: SKILL_UC_PUBLISH_NOTICE,
      publishCommands: buildSkillPublishCommands('cap_cat', 'cap_skills_stable', 'zip-guard', 1, 'dev', 'a'.repeat(64)),
      kitYamlHasComments: false,
    });
    const tamperedToken = `${signed.proposalToken.slice(0, -4)}AAAA`;
    expect(confirmStore.verifyDraftProposal(tamperedToken, 'alice@example.com').ok).toBe(false);
    const verifiedSigned = confirmStore.verifyDraftProposal(signed.proposalToken, 'alice@example.com');
    expect(verifiedSigned.ok).toBe(true);
    if (verifiedSigned.ok) {
      expect(verifiedSigned.proposal.overlayFiles).toHaveLength(1);
    }
  });

  it('cleans up staged files via OBO after drafting succeeds (best-effort) and sweeps expired in-memory records without READ_VOLUME', async () => {
    const deletedPaths: string[] = [];
    const apiCall = vi.fn((method: string, reqPath: string) => {
      if (method === 'DELETE') {
        if (reqPath.includes('fail-me')) {
          return Promise.reject(new Error('transient delete 503'));
        }
        deletedPaths.push(reqPath);
        return Promise.resolve({});
      }
      throw new Error(`unexpected ${method} ${reqPath} (READ_VOLUME directory listing must not be called)`);
    });

    // 1. Best-effort cleanup tolerates a single delete failure without throwing
    const warnings: string[] = [];
    const cleanupRes = await cleanupStagedSkillFilesObo({
      catalog: 'cap_cat',
      stagingUserHash: '0123456789abcdef',
      stagingId: 'stg-aaaaaaaaaaaaaaaaaaaaaaaa',
      files: [{ relPath: 'SKILL.md' }, { relPath: 'refs/fail-me.md' }],
      apiCall,
      log: (m) => warnings.push(m),
    });
    expect(cleanupRes).toEqual({ deleted: 1, failed: 1 });
    expect(deletedPaths).toContain(
      '/api/2.0/fs/files/Volumes/cap_cat/cap_evals/upload_inbox/_skills_staging/0123456789abcdef/stg-aaaaaaaaaaaaaaaaaaaaaaaa/SKILL.md'
    );
    expect(warnings).toHaveLength(1);

    // 2. TTL sweep cleans expired in-memory records for this user without calling directory listing APIs
    let nowMs = 1_000_000;
    const sweepStore = new StagedSkillStore({ ttlMs: STAGED_SKILL_TTL_MS, now: () => nowMs });
    sweepStore.save({
      stagingId: 'stg-bbbbbbbbbbbbbbbbbbbbbbbb',
      userId: 'alice@example.com',
      stagingUserHash: '0123456789abcdef',
      catalog: 'cap_cat',
      target: 'dev',
      skillName: 'old-skill',
      description: 'Old',
      latestExistingVersion: null,
      suggestedVersion: 1,
      previousVersionDiff: null,
      files: [{ relPath: 'SKILL.md', bytes: 10, sha256: 'a'.repeat(64), content: 'x' }],
      filesManifest: { 'SKILL.md': 'a'.repeat(64) },
      totalBytes: 10,
      volumePrefix:
        '/Volumes/cap_cat/cap_evals/upload_inbox/_skills_staging/0123456789abcdef/stg-bbbbbbbbbbbbbbbbbbbbbbbb',
    });
    nowMs = 100_000_000;
    const sweepRes = await sweepOrphanedStagedSkillsObo({
      catalog: 'cap_cat',
      userId: 'alice@example.com',
      stagingUserHash: '0123456789abcdef',
      stagedSkillStore: sweepStore,
      apiCall,
      nowMs,
      log: (m) => warnings.push(m),
    });
    expect(sweepRes).toEqual({ expiredRecordsCleaned: 1 });
    expect(deletedPaths).toContain(
      '/api/2.0/fs/files/Volumes/cap_cat/cap_evals/upload_inbox/_skills_staging/0123456789abcdef/stg-bbbbbbbbbbbbbbbbbbbbbbbb/SKILL.md'
    );
  });

  it('enforces takeRunCleanup caller check (N9) so another user cannot steal or trigger cleanup', () => {
    const store = new StagedSkillStore();
    store.registerRunCleanup({
      runId: '9001',
      stagingId: 'stg-900190019001900190019001',
      userId: 'Alice@Example.com',
      stagingUserHash: stagingUserHashOf('alice@example.com'),
      catalog: 'cap_cat',
      files: [
        {
          relPath: 'SKILL.md',
          bytes: 12,
          sha256: 'a'.repeat(64),
          content: 'hello',
        },
      ],
    });

    // Different user polling runId MUST NOT steal or delete Alice's pending cleanup
    expect(store.takeRunCleanup('9001', 'bob@example.com')).toBeNull();
    expect(store.takeRunCleanup('9001', '')).toBeNull();

    // Alice's entry is still intact and consumed once by Alice
    const taken = store.takeRunCleanup('9001', 'alice@example.com');
    expect(taken?.stagingId).toBe('stg-900190019001900190019001');
    expect(store.takeRunCleanup('9001', 'alice@example.com')).toBeNull();
  });

  it('HTTP integration: POST /api/cc/skills/stage accepts a real 2 MiB skill (~2.8 MB JSON), refuses just over 2 MiB (400), and refuses > 4 MB (413)', async () => {
    type ChainHandler = (req: Request, res: Response, next: NextFunction) => unknown;
    let stageChain: ChainHandler[] = [];
    const appStub: Partial<Application> = {
      get: (() => appStub as Application) as Application['get'],
      post: ((p: string, ...handlers: ChainHandler[]) => {
        if (p === '/api/cc/skills/stage') stageChain = handlers;
        return appStub as Application;
      }) as Application['post'],
    };

    const store = new StagedSkillStore();
    registerSkillStagingRoutes(
      appStub as Application,
      async (_req, fn) => fn(),
      {
        catalog: 'cap_cat',
        kitFolder: '/Workspace/Users/admin/kit',
        target: 'prod',
        probeAppId: '',
        workspaceUrl: 'https://workspace.example.invalid',
        warehouse: 'wh-1',
      },
      {
        stagedSkillStore: store,
        apiCall: vi.fn((_m: string, urlPath: string) => {
          if (urlPath === '/api/2.0/workspace/export') {
            return Promise.resolve({
              content: Buffer.from(
                JSON.stringify({ release: 'a'.repeat(64), status: 'finished', inputs_digest: 'b'.repeat(64) }),
                'utf8'
              ).toString('base64'),
            });
          }
          return Promise.resolve({});
        }),
        runSql: vi.fn((stmt: string) => {
          if (stmt === 'SELECT current_user()') return Promise.resolve([['alice@example.com']]);
          if (stmt.includes('/kit.yaml')) return Promise.resolve([[SAMPLE_KIT_YAML]]);
          if (stmt.includes('/coding-agent-config.json')) {
            return Promise.resolve([
              [JSON.stringify({ default_agent: 'CODING_AGENT_CLAUDE_CODE', enabled_agents: [] })],
            ]);
          }
          if (stmt.includes('/INPUTS')) {
            return Promise.resolve([['100644 ' + 'c'.repeat(64) + ' config/prod/kit.yaml\n']]);
          }
          return Promise.resolve([]);
        }),
        putVolumeFile: vi.fn(async () => {}),
        getAuthenticate: () => async () => {},
        releasePaths: ['config/prod/kit.yaml'],
      }
    );

    const server = http.createServer((nodeReq, nodeRes) => {
      const req = Object.assign(nodeReq, {
        header: (name: string) => {
          const v = nodeReq.headers[name.toLowerCase()];
          return Array.isArray(v) ? v[0] : v;
        },
        is: (type: string) => (String(nodeReq.headers['content-type'] ?? '').includes(type) ? type : false),
        body: undefined as unknown,
      }) as Partial<Request>;
      const res: Partial<Response> = {
        status: ((code: number) => {
          nodeRes.statusCode = code;
          return res as Response;
        }) as Response['status'],
        json: ((payload: unknown) => {
          nodeRes.setHeader('Content-Type', 'application/json');
          nodeRes.end(JSON.stringify(payload));
          return res as Response;
        }) as Response['json'],
      };

      let idx = 0;
      const next: NextFunction = () => {
        const fn = stageChain[idx++];
        if (fn) {
          void Promise.resolve(fn(req as Request, res as Response, next));
        }
      };
      next();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    try {
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('expected TCP address');
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const header = Buffer.from('---\nname: big-skill\ndescription: "2 MiB HTTP test"\n---\n\n', 'utf8');
      const skillMd256k = Buffer.concat([header, Buffer.alloc(MAX_SKILL_FILE_BYTES - header.byteLength, 0x78)]);
      const part256k = Buffer.alloc(MAX_SKILL_FILE_BYTES, 0x79);
      const files2MiB: Array<{ path: string; contentBase64: string }> = [
        { path: 'SKILL.md', contentBase64: skillMd256k.toString('base64') },
      ];
      for (let i = 1; i <= 7; i++) {
        files2MiB.push({ path: `refs/part-${i}.txt`, contentBase64: part256k.toString('base64') });
      }

      const json2MiB = JSON.stringify({ format: 'files', files: files2MiB });
      expect(Buffer.byteLength(json2MiB, 'utf8')).toBeGreaterThan(2_500_000);

      const okRes = await fetch(`${baseUrl}/api/cc/skills/stage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CC-Action': 'stage-skill' },
        body: json2MiB,
      });
      expect(okRes.status).toBe(201);
      const okJson = (await okRes.json()) as { staged: { totalBytes: number } };
      expect(okJson.staged.totalBytes).toBe(MAX_SKILL_TOTAL_BYTES);

      // Just over 2 MiB (2,097,153 bytes) is refused with 400
      const overRes = await fetch(`${baseUrl}/api/cc/skills/stage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CC-Action': 'stage-skill' },
        body: JSON.stringify({
          format: 'files',
          files: [...files2MiB, { path: 'refs/extra-1b.txt', contentBase64: Buffer.from('z').toString('base64') }],
        }),
      });
      expect(overRes.status).toBe(400);
      const overJson = (await overRes.json()) as { error: string };
      expect(overJson.error).toContain(String(MAX_SKILL_TOTAL_BYTES));

      // Over 4 MiB JSON body is refused with 413
      const tooBigRes = await fetch(`${baseUrl}/api/cc/skills/stage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CC-Action': 'stage-skill' },
        body: JSON.stringify({
          format: 'files',
          files: [{ path: 'SKILL.md', contentBase64: 'A'.repeat(4 * 1024 * 1024 + 64) }],
        }),
      });
      expect(tooBigRes.status).toBe(413);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it('B4 + P4 parity: SKILL_FILE_SEGMENT_RE and MAX_SKILL_TOTAL_BYTES (2 MiB exact vs +1) match Python', () => {
    expect(SKILL_FILE_SEGMENT_RE.source).toBe('^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');
    for (const okSeg of ['SKILL.md', 'a', 'ref_1-b.md', 'a'.repeat(64)]) {
      expect(SKILL_FILE_SEGMENT_RE.test(okSeg)).toBe(true);
    }
    for (const badSeg of ['', '.hidden', '-dash', 'a'.repeat(65), 'bad space', 'bad:colon', 'a\u00e9']) {
      expect(SKILL_FILE_SEGMENT_RE.test(badSeg)).toBe(false);
      expect(() => validateSkillExtraRelPath(`refs/${badSeg}`, 'parity_b4')).toThrow();
    }

    expect(MAX_SKILL_TOTAL_BYTES).toBe(2 * 1024 * 1024);
    expect(MAX_SKILL_TOTAL_BYTES).toBe(2097152);
    const header = Buffer.from('---\nname: big-skill\ndescription: "2 MiB parity"\n---\n\n', 'utf8');
    const skillMd256k = Buffer.concat([header, Buffer.alloc(MAX_SKILL_FILE_BYTES - header.byteLength, 0x78)]);
    const part256k = Buffer.alloc(MAX_SKILL_FILE_BYTES, 0x79);
    const exact2MiB: Array<{ path: string; bytes: Buffer }> = [{ path: 'SKILL.md', bytes: skillMd256k }];
    for (let i = 1; i <= 7; i++) {
      exact2MiB.push({ path: `refs/part-${i}.txt`, bytes: part256k });
    }
    expect(normalizeSkillUploadFiles(exact2MiB).totalBytes).toBe(MAX_SKILL_TOTAL_BYTES);
    expect(() =>
      normalizeSkillUploadFiles([...exact2MiB, { path: 'refs/extra-1b.txt', bytes: Buffer.from('z') }])
    ).toThrow(/exceeds maximum allowed size of 2097152 bytes/);
  });

  it('fresh install, no data: stages and previews the very first v1 skill when zero skills exist in applied inputs or UC', () => {
    const firstMd =
      '---\nname: first-skill\ndescription: "First skill on a fresh install"\n---\n\n# First Skill\n\nBody.\n';
    const normalized = normalizeSkillUploadFiles([{ path: 'SKILL.md', bytes: Buffer.from(firstMd, 'utf8') }]);
    const freshSnapshot = {
      kitDoc: { catalog: 'cap_cat' },
      codingAgentConfigDoc: { default_agent: 'CODING_AGENT_CLAUDE_CODE', enabled_agents: [] },
      installedPaths: ['config/dev/kit.yaml', 'config/dev/coding-agent-config.json'],
      releasePaths: ['config/dev/kit.yaml'],
      installedDigest: 'c'.repeat(64),
      baseRelease: 'd'.repeat(64),
      kitYamlRaw: 'catalog: cap_cat\n',
      codingAgentConfigRaw: '{"default_agent":"CODING_AGENT_CLAUDE_CODE","enabled_agents":[]}\n',
      killSwitchDoc: null,
      killSwitchRaw: null,
    };
    const evaluated = applyDraftSkillVersionAndDiff(
      freshSnapshot,
      {
        mode: 'stage_version',
        staging_user_hash: stagingUserHashOf('alice@example.com'),
        staging_id: 'stg-000000000000000000000001',
        skill_name: 'first-skill',
        version: 1,
        files_manifest: normalized.filesManifest,
        register_in_config: true,
        skills_schema: 'cap_skills_stable',
      },
      normalized.files
    );
    expect(evaluated.skillsConfigChanged).toBe(true);
    expect(evaluated.skillFqn).toBe('cap_cat.cap_skills_stable.first-skill-v1');
    expect(evaluated.overlayFiles.map((f) => f.path)).toEqual(['skills/first-skill/v1/first-skill/SKILL.md']);
  });

  it('pins server({ bodyLimit: MAX_TASK_JSON_BODY }) = 6mb and rejects non-stage JSON routes >6 MB with 413 (V11)', async () => {
    const serverSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'server.ts'), 'utf8');
    expect(MAX_STAGE_JSON_BODY).toBe('4mb');
    expect(MAX_TASK_JSON_BODY).toBe('6mb');
    expect(serverSrc).toMatch(/server\(\s*\{\s*bodyLimit:\s*MAX_TASK_JSON_BODY\s*\}\s*\)/);

    const spec = appkitServer({ bodyLimit: MAX_TASK_JSON_BODY, host: '127.0.0.1', port: 0 });
    const pluginInstance = new spec.plugin(spec.config);
    pluginInstance.extend((app) => {
      app.post('/api/cc/non-stage-echo', (req, res) => {
        res.status(200).json({ ok: true, size: JSON.stringify(req.body).length });
      });
    });
    await pluginInstance.start();
    const srv = pluginInstance.getServer();
    if (!srv.listening) {
      await new Promise<void>((resolve) => srv.once('listening', () => resolve()));
    }
    const addr = srv.address();
    if (!addr || typeof addr === 'string') {
      srv.close();
      throw new Error('Failed to bind AppKit test server');
    }
    try {
      const smallRes = await fetch(`http://127.0.0.1:${addr.port}/api/cc/non-stage-echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ok: true }),
      });
      expect(smallRes.status).toBe(200);

      const over6Mb = JSON.stringify({ data: 'x'.repeat(6 * 1024 * 1024 + 4096) });
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/cc/non-stage-echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: over6Mb,
      });
      expect(res.status).toBe(413);
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('guides authors to choose the folder that directly contains SKILL.md when SKILL.md is missing (§3d)', () => {
    expect(() => normalizeSkillUploadFiles([])).toThrow(/choose the folder that directly contains SKILL\.md/);
    expect(() =>
      normalizeSkillUploadFiles([
        { path: 'skills/sub-a/SKILL.md', bytes: Buffer.from('---\nname: a\ndescription: a\n---\n', 'utf8') },
        { path: 'skills/sub-b/SKILL.md', bytes: Buffer.from('---\nname: b\ndescription: b\n---\n', 'utf8') },
      ])
    ).toThrow(/choose the folder that directly contains SKILL\.md/);
  });
});
