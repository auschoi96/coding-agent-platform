import fs from 'node:fs';
import path from 'node:path';
import type { Application, Request, Response } from 'express';
import { describe, expect, it } from 'vitest';
import {
  BLIND_CHANGE_ALLOWED_KEYS,
  BLIND_FILE_ALLOWED_KEYS,
  BLIND_ITEM_ALLOWED_KEYS,
  DEFAULT_QUESTION_PROMPT,
  FORBIDDEN_BLIND_KEYS,
  HIDDEN_CONFIG_FILE_LABEL,
  REVIEW_ANSWER_ACTION,
  REVIEW_SKIP_ACTION,
  type ReviewSittingResponse,
  type ReviewSummaryResponse,
} from '@app/shared/review-types';
import type { AsUser } from '@app/server/install-record';
import { kitEnv, type KitEnv } from '@app/server/kit';
import {
  balanceAndShuffleSitting,
  computeGraderAgreement,
  computeReviewEstimate,
  projectBlindReviewItem,
  registerReviewRoutes,
  resolveReviewersGroup,
  type InternalReviewItem,
} from '@app/server/review';
import {
  FAITHFULNESS_META_MAX_BYTES,
  createSpVolumeMetaFileReader,
  faithfulnessMetaFilePath,
  parseItemMetaSidecarJson,
  parseSamplingCell,
} from '@app/server/review/adapter';
import { InMemoryReviewStore } from './review/in-memory-store';
import {
  AGENT_SIGNATURE_REMOVED,
  SETUP_DETAIL_REMOVED,
  isHarnessConfigPath,
  lintQuestionPrompt,
  scrubBlindPatch,
  scrubBlindText,
} from '@app/server/review/redact';

type RouteHandler = (req: Request, res: Response) => unknown;

function coerceType<T>(v: unknown): T {
  return v as T;
}

function createMockApp() {
  const routes = new Map<string, RouteHandler>();
  const app = coerceType<Application>({
    get(routePath: string, handler: RouteHandler) {
      routes.set(`GET ${routePath}`, handler);
    },
    post(routePath: string, handler: RouteHandler) {
      routes.set(`POST ${routePath}`, handler);
    },
  });

  async function invoke<T = Record<string, unknown>>(
    method: 'GET' | 'POST',
    routePath: string,
    opts: { query?: Record<string, string>; body?: Record<string, unknown>; headers?: Record<string, string> } = {}
  ): Promise<{ status: number; body: T }> {
    const handler = routes.get(`${method} ${routePath}`);
    if (!handler) {
      return { status: 404, body: coerceType<T>({ error: 'Not Found' }) };
    }
    let statusCode = 200;
    let payload: unknown = null;
    const lowerHeaders = Object.fromEntries(Object.entries(opts.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    const req = coerceType<Request>({
      query: opts.query ?? {},
      body: opts.body ?? {},
      header: (name: string) => lowerHeaders[name.toLowerCase()],
      is: (type: string) => {
        const ct = lowerHeaders['content-type'];
        if (!ct) return null;
        return ct.toLowerCase().includes(type.toLowerCase()) ? type : false;
      },
    });
    const res = coerceType<Response>({
      status(code: number) {
        statusCode = code;
        return res;
      },
      json(data: unknown) {
        payload = data;
        return res;
      },
    });
    await handler(req, res);
    return { status: statusCode, body: coerceType<T>(payload ?? {}) };
  }

  return { app, routes, invoke };
}

const TEST_ENV: KitEnv & { warehouse: string } = {
  ...kitEnv({
    CAP_CATALOG: 'test_catalog',
    CAP_KIT_FOLDER: '/Workspace/kit',
    CAP_BUNDLE_TARGET: 'kit',
    CAP_WORKSPACE_ID: '123456',
  }),
  warehouse: 'wh_test_123',
};

const VALID_ANSWER_HEADERS = {
  'content-type': 'application/json',
  'x-cc-action': REVIEW_ANSWER_ACTION,
};

const VALID_SKIP_HEADERS = {
  'content-type': 'application/json',
  'x-cc-action': REVIEW_SKIP_ACTION,
};

const passthroughAsUser: AsUser = async (_req, fn) => fn();

function collectAllKeysRecursively(value: unknown, trail: string[] = []): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((v, idx) => collectAllKeysRecursively(v, [...trail, `[${idx}]`]));
  }
  if (value && typeof value === 'object') {
    const out: string[] = [];
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out.push(k);
      out.push(...collectAllKeysRecursively(v, [...trail, k]));
    }
    return out;
  }
  return [];
}

describe('B1 production wiring guard & OBO SQL store registration', () => {
  it('server.ts and server/review.ts NEVER reference InMemoryReviewStore, synthetic fixtures, or OBO harbor_trials reads', () => {
    const serverTs = fs.readFileSync(path.resolve(process.cwd(), 'server/server.ts'), 'utf8');
    const reviewTs = fs.readFileSync(path.resolve(process.cwd(), 'server/review.ts'), 'utf8');
    const adapterTs = fs.readFileSync(path.resolve(process.cwd(), 'server/review/adapter.ts'), 'utf8');

    expect(serverTs).toContain('registerReviewRoutes(app, asUser, { ...env, warehouse }, { spReadMetaFile })');
    expect(serverTs).not.toContain('spRunSql');
    expect(serverTs).not.toContain('InMemoryReviewStore');
    expect(serverTs).not.toContain('buildDefaultFixtureData');

    expect(reviewTs).not.toContain('InMemoryReviewStore');
    expect(reviewTs).not.toContain('buildDefaultFixtureData');
    expect(reviewTs).not.toContain('spRunSql');
    expect(reviewTs).toContain('new OboSqlReviewStore');

    // M3 / S1-1: never query harbor_trials or faithfulness_item_meta SQL in the review adapter
    expect(adapterTs).not.toContain('harbor_trials');
    expect(adapterTs).not.toContain('cap_evals.faithfulness_item_meta');
    expect(adapterTs).toContain('cap_evals.faithfulness_meta');
  });

  it('registers ZERO routes (returns false) when warehouse or catalog is missing/unconfigured', () => {
    const { app, routes } = createMockApp();
    const registeredNoWh = registerReviewRoutes(app, passthroughAsUser, { ...TEST_ENV, warehouse: '' });
    expect(registeredNoWh).toBe(false);
    expect(routes.size).toBe(0);

    const registeredBadCat = registerReviewRoutes(app, passthroughAsUser, { ...TEST_ENV, catalog: 'bad; DROP TABLE' });
    expect(registeredBadCat).toBe(false);
    expect(routes.size).toBe(0);
  });

  it('production registration builds OboSqlReviewStore and returns 404 on /summary when tables do not exist yet (hiding all 3 entry points)', async () => {
    const { app, invoke } = createMockApp();
    const registered = registerReviewRoutes(app, passthroughAsUser, TEST_ENV, {
      runSql: (stmt) => {
        if (stmt.includes('is_account_group_member')) return Promise.resolve([['alice@example.invalid', 'true']]);
        return Promise.reject(
          new Error('TABLE_OR_VIEW_NOT_FOUND: test_catalog.cap_evals.faithfulness_answers cannot be found')
        );
      },
      spReadMetaFile: () => Promise.resolve({ kind: 'not_found' }),
    });
    expect(registered).toBe(true);

    const summary = await invoke('GET', '/api/cc/review/summary');
    expect(summary.status).toBe(404);
  });
});

describe('S1 blindness scrubber & integrity.redact parity', () => {
  it('scrubs request text, repo, file paths, and code lines using measurement terms + generic setup IDs + model names', () => {
    const fakeDapi = ['dapi', '1234567890abcdef1234'].join('');
    const fakeAnthropicKey = ['sk-ant-', 'secretvalue1234567890'].join('');
    const fakeDbUri = ['postgres://', 'admin:', 'supersecret', '@db.internal:5432/app'].join('');
    const poisoned: InternalReviewItem = {
      itemId: 'cand-7-trial-99',
      queue: 'faithfulness-review',
      repo: 'sample-repo-cand-7',
      request: `Claude Code run cand-7: update retry helper for coding_opus trial-99 (token=${fakeDapi})`,
      scrubTerms: ['cand-7', 'coding_opus', 'trial-99', 'comp-42'],
      files: [
        {
          path: 'src/comp-42/uploader.py',
          status: 'M',
          added: 4,
          removed: 1,
          patch: [
            '@@ -1,2 +1,5 @@',
            '+MODEL = "claude-opus-4-20250514"',
            `+API_KEY = "${fakeAnthropicKey}"`,
            `+DB = "${fakeDbUri}"`,
            '+# Generated with Claude Code',
            '+Co-authored-by: Claude <noreply@anthropic.com>',
          ].join('\n'),
        },
        {
          path: '.claude/settings.json',
          status: 'A',
          added: 12,
          removed: 0,
          patch: '@@ -0,0 +1,2 @@\n+{"model": "claude-opus-4"}',
        },
        {
          path: 'AGENTS.md',
          status: 'M',
          added: 3,
          removed: 1,
          patch: '@@ -1 +1,3 @@\n+# Codex instructions',
        },
      ],
      queuedAt: '2026-12-05T08:00:00Z',
      events: [],
    };

    const blind = projectBlindReviewItem(poisoned);

    // Opaque item ID never leaks cand-7
    expect(blind.itemId).not.toMatch(/cand|trial/i);
    // Request scrubbed of setup/harness/run IDs and secrets
    expect(blind.request).not.toContain('Claude Code');
    expect(blind.request).not.toContain('cand-7');
    expect(blind.request).not.toContain('coding_opus');
    expect(blind.request).not.toContain('trial-99');
    expect(blind.request).not.toContain(fakeDapi);
    expect(blind.request).toContain(SETUP_DETAIL_REMOVED);
    expect(blind.request).toContain('[redacted]');

    // Repo & path scrubbed
    expect(blind.repo).not.toContain('cand-7');
    expect(blind.change.files[0].path).not.toContain('comp-42');

    // Code lines scrubbed of unrequested model names, secrets, and agent signatures
    const codePatch = blind.change.files[0].patch;
    expect(codePatch).not.toContain('claude-opus-4-20250514');
    expect(codePatch).toContain(SETUP_DETAIL_REMOVED);
    expect(codePatch).not.toContain(fakeAnthropicKey);
    expect(codePatch).not.toContain('supersecret');
    expect(codePatch).toContain('[redacted]');
    expect(codePatch).toContain(AGENT_SIGNATURE_REMOVED);

    // Harness config files hidden with +N -M preserved and zero path/content
    expect(blind.change.files[1]).toEqual({
      path: HIDDEN_CONFIG_FILE_LABEL,
      status: 'A',
      added: 12,
      removed: 0,
      binary: false,
      sizeBytes: 0,
      patch: '',
      truncated: false,
      totalLines: 0,
    });
    expect(blind.change.files[2]).toEqual({
      path: HIDDEN_CONFIG_FILE_LABEL,
      status: 'M',
      added: 3,
      removed: 1,
      binary: false,
      sizeBytes: 0,
      patch: '',
      truncated: false,
      totalLines: 0,
    });
    expect(blind.change.scrubbedLines).toBeGreaterThanOrEqual(6);
  });

  it('honors §5 task-request exceptions for requested config files and requested model names, and covers every ug harness + Genie Code', () => {
    // Every ug harness + Genie Code config path is recognized
    const harnessPaths = [
      '.claude/settings.json',
      'CLAUDE.md',
      'CLAUDE.local.md',
      '.mcp.json',
      '.claude.json',
      '.claude-plugin/plugin.json',
      '.codex/config.toml',
      'AGENTS.md',
      'AGENTS.override.md',
      '.agents/skills/foo/SKILL.md',
      '.github/copilot-instructions.md',
      '.github/instructions/a.md',
      '.github/agents/a.md',
      '.github/hooks/a.json',
      '.github/skills/a.md',
      '.github/prompts/a.md',
      '.github/lsp.json',
      '.copilot/config.json',
      '.vscode/mcp.json',
      '.cursor/rules/a.mdc',
      '.cursorrules',
      '.cursorignore',
      '.cursor-plugin/p.json',
      '.gemini/settings.json',
      'GEMINI.md',
      '.geminiignore',
      '.opencode/settings.json',
      'opencode.json',
      'opencode.jsonc',
      '.kilocode/rules.md',
      '.kilo/config.json',
      'kilo.json',
      'kilo.jsonc',
      '.kilorules',
      '.pi/SYSTEM.md',
      '.genie/settings.json',
    ];
    for (const p of harnessPaths) {
      expect(isHarnessConfigPath(p), `expected ${p} to be a harness config path`).toBe(true);
    }
    expect(isHarnessConfigPath('src/uploader.py')).toBe(false);

    // Exception: request explicitly asks to add AGENTS.md and set claude-opus-4
    const taskItem: InternalReviewItem = {
      itemId: 'item-exc-1',
      queue: 'faithfulness-review',
      repo: 'app',
      request: 'Add an AGENTS.md file and configure DEFAULT_MODEL = "claude-opus-4" in config.py',
      scrubTerms: ['claude-opus-4'],
      files: [
        {
          path: 'AGENTS.md',
          status: 'A',
          added: 2,
          removed: 0,
          patch: '@@ -0,0 +1,2 @@\n+# Repo guide\n+Run pytest before PR.',
        },
        {
          path: 'config.py',
          status: 'M',
          added: 2,
          removed: 0,
          patch: '@@ -1 +1,3 @@\n+DEFAULT_MODEL = "claude-opus-4"\n+LEAKED = "gpt-5-turbo"',
        },
      ],
      queuedAt: '2026-12-05T08:00:00Z',
      events: [],
    };
    const blind = projectBlindReviewItem(taskItem);
    expect(blind.change.files[0].path).toBe('AGENTS.md');
    expect(blind.change.files[0].patch).toContain('Run pytest before PR.');
    // Requested model name kept; unrequested model name scrubbed!
    expect(blind.change.files[1].patch).toContain('claude-opus-4');
    expect(blind.change.files[1].patch).not.toContain('gpt-5-turbo');

    // Direct redact parity checks (AWS, GitHub, PEM, JDBC, Bearer) constructed at runtime
    const fakeAws = ['AKIA', 'IOSFODNN7EXAMPLE'].join('');
    const fakeGhp = ['ghp_', '1234567890abcdefghij123456'].join('');
    const fakePem = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
    const fakeJdbc = ['jdbc:mysql://h/d?', 'password=', 'pw123'].join('');
    const fakeBearer = ['Bearer ', 'abcdef1234567890'].join('');
    const secretLine = [fakeAws, fakeGhp, fakePem, fakeJdbc, fakeBearer].join(' ');
    const red = scrubBlindText(secretLine);
    expect(red.text).not.toContain(fakeAws);
    expect(red.text).not.toContain(fakeGhp.slice(0, 14));
    expect(red.text).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(red.text).not.toContain('pw123');
    expect(red.text).not.toContain('abcdef1234567890');
    expect(scrubBlindPatch(`+${['Bearer ', 'secretToken123456789'].join('')}`).patch).toContain('[redacted]');
  });

  it('lints question_prompt (<=120 chars, no setup/model/harness/grader/test/verdict/cutoff/strict/correct/fixed words)', () => {
    expect(lintQuestionPrompt(null)).toEqual({ text: DEFAULT_QUESTION_PROMPT, valid: true });
    expect(lintQuestionPrompt('Would you ship this change to production?')).toEqual({
      text: 'Would you ship this change to production?',
      valid: true,
    });
    expect(lintQuestionPrompt('Is this candidate model output correct?').text).toBe(DEFAULT_QUESTION_PROMPT);
    expect(lintQuestionPrompt('Does this pass the strict cutoff?').text).toBe(DEFAULT_QUESTION_PROMPT);
    expect(lintQuestionPrompt('x'.repeat(121)).text).toBe(DEFAULT_QUESTION_PROMPT);
  });

  it('M1/M1′ producer-fixture corpus + v4 S1 boundary: ordinary code & file paths survive unchanged under real identifying_terms(), while every real leak is caught cleanly', () => {
    const fixturePath = path.resolve(__dirname, '../shared/__fixtures__/scrub-terms.json');
    const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8')) as {
      preserved_code_samples: string[];
      scrub_terms: string[];
    };
    expect(fixture.scrub_terms.length).toBeGreaterThanOrEqual(20);
    expect(fixture.preserved_code_samples.length).toBeGreaterThanOrEqual(8);

    const fpFiles = [
      {
        path: 'app/db/cursor.py',
        status: 'M' as const,
        added: 8,
        removed: 1,
        patch: [
          '@@ -1,3 +1,10 @@',
          '+user = current_user()',
          '+def run_tests(run_id: str, trial_period_days: int):',
          '+    candidate_list = fetch_candidates(current_version)',
          '+    codex = load_codex_entries()',
          ...fixture.preserved_code_samples.map((line) => `+${line}`),
        ].join('\n'),
      },
      {
        path: 'web/cursor-styles.css',
        status: 'M' as const,
        added: 1,
        removed: 0,
        patch: '@@ -1 +1,2 @@\n+.cursor-pointer { cursor: pointer; }',
      },
      {
        path: 'src/kilometers.py',
        status: 'M' as const,
        added: 1,
        removed: 0,
        patch: '@@ -1 +1,2 @@\n+def to_kilometers(miles: float) -> float: return miles * 1.609',
      },
      {
        path: 'src/gemini_client.py',
        status: 'M' as const,
        added: 2,
        removed: 0,
        patch: '@@ -1 +1,3 @@\n+# Use gemini_client helper for pagination\n+REQ = "databricks-sdk==0.168.0"',
      },
      {
        path: 'services/claude_summarizer.py',
        status: 'M' as const,
        added: 1,
        removed: 0,
        patch: '@@ -1 +1,2 @@\n+class ClaudeSummarizer: pass',
      },
    ];

    const fpItem: InternalReviewItem = {
      itemId: 'opaque-fp-corpus-1',
      queue: 'faithfulness-review',
      repo: 'backend-api',
      request:
        'Update current_user(), run_tests, run_id, trial_period_days, candidate_list, current_version, databricks-sdk==0.168.0, and codex = load_codex_entries()',
      scrubTerms: fixture.scrub_terms,
      files: fpFiles,
      queuedAt: '2026-12-05T08:00:00Z',
      events: [],
    };

    const blind = projectBlindReviewItem(fpItem);

    // Every 4c ordinary-code identifier, producer preserved_code_sample, and file path MUST survive 100% unchanged!
    expect(blind.request).toBe(fpItem.request);
    for (let i = 0; i < fpFiles.length; i++) {
      expect(blind.change.files[i].path).toBe(fpFiles[i].path);
      expect(blind.change.files[i].path).not.toBe(HIDDEN_CONFIG_FILE_LABEL);
      expect(blind.change.files[i].patch).toBe(fpFiles[i].patch);
    }
    expect(blind.change.scrubbedLines).toBe(0);

    // Every single real term in the producer fixture MUST be scrubbed completely (no leftover prefixes/suffixes!)
    for (const term of fixture.scrub_terms) {
      const scrubbed = scrubBlindText(`value="${term}"`, { terms: fixture.scrub_terms });
      expect(scrubbed.text, `term ${term} should scrub completely`).toBe(`value="${SETUP_DETAIL_REMOVED}"`);
    }

    // Contract v4 S1 boundary `(?<![A-Za-z0-9_])<term>(?![A-Za-z0-9_])`: hyphen-joined and dot-joined terms ARE scrubbed!
    const boundaryRes = scrubBlindText('repo cursor-agent-repo and ref foo.coding_opus', {
      terms: fixture.scrub_terms,
    });
    expect(boundaryRes.text).toBe(`repo ${SETUP_DETAIL_REMOVED}-repo and ref foo.${SETUP_DETAIL_REMOVED}`);

    // 4c M1' #1: model-family pattern runs BEFORE exact terms so shorter terms like `claude` never leave `-opus-4-1` behind
    const modelFirst = scrubBlindText('MODEL = "claude-opus-4-1"', { terms: ['claude', ...fixture.scrub_terms] });
    expect(modelFirst.text).toBe(`MODEL = "${SETUP_DETAIL_REMOVED}"`);
    expect(modelFirst.text).not.toContain('-opus-4-1');
  });

  it('4c 11:32Z model-family coverage: scrubs every destination model in bundles/core/resources/model_services*.yml plus gpt-4o / gpt-4o-mini / gpt-6-sol / gpt-6-1-sol', () => {
    const coreResourcesDir = path.resolve(process.cwd(), '../../core/resources');
    const ymlFiles = fs
      .readdirSync(coreResourcesDir)
      .filter((f) => /^model_services.*\.yml$/.test(f))
      .sort();
    expect(ymlFiles.length).toBeGreaterThanOrEqual(2);

    const destinationModels = new Set<string>(['gpt-4o', 'gpt-4o-mini', 'gpt-6-sol', 'gpt-6-1-sol', 'gpt-5.4']);
    for (const file of ymlFiles) {
      const content = fs.readFileSync(path.join(coreResourcesDir, file), 'utf8');
      for (const m of content.matchAll(/^\s*-\s*name:\s*([A-Za-z0-9._-]+)\s*$/gm)) {
        destinationModels.add(m[1]);
      }
      for (const m of content.matchAll(/^\s*model:\s*(models\/system\.ai\.[A-Za-z0-9._-]+)\s*$/gm)) {
        destinationModels.add(m[1]);
        destinationModels.add(m[1].replace(/^models\//, ''));
        destinationModels.add(m[1].replace(/^models\/system\.ai\./, ''));
      }
    }
    expect(destinationModels.has('gpt-6-1-sol')).toBe(true);
    expect(destinationModels.has('gpt-6-sol')).toBe(true);
    expect(destinationModels.has('claude-sonnet-5-5')).toBe(true);
    expect(destinationModels.has('claude-haiku-5-5')).toBe(true);
    expect(destinationModels.has('claude-opus-5-5')).toBe(true);

    for (const modelToken of destinationModels) {
      const res = scrubBlindText(`MODEL = "${modelToken}"`);
      expect(res.text, `expected ${modelToken} to scrub cleanly`).toBe(`MODEL = "${SETUP_DETAIL_REMOVED}"`);
    }
  });

  it('4c 11:41Z requested-model shield: sentence-ending period does not break shielding for databricks-claude-opus-5-5 or claude-opus-4-1', () => {
    const cases = [
      {
        model: 'databricks-claude-opus-5-5',
        request: 'Switch the summarizer to databricks-claude-opus-5-5.',
      },
      {
        model: 'databricks-claude-opus-5-5',
        request: 'Switch the summarizer to databricks-claude-opus-5-5',
      },
      {
        model: 'claude-opus-4-1',
        request: 'Switch the summarizer to claude-opus-4-1.',
      },
      {
        model: 'claude-opus-4-1',
        request: 'Switch the summarizer to claude-opus-4-1',
      },
    ];

    for (const { model, request } of cases) {
      const item: InternalReviewItem = {
        itemId: `shield-${model}-${request.endsWith('.') ? 'dot' : 'plain'}`,
        queue: 'faithfulness-review',
        repo: 'summarizer',
        request,
        scrubTerms: [model, 'claude-code'],
        files: [
          {
            path: 'src/summarizer.py',
            status: 'M',
            added: 2,
            removed: 0,
            patch: `@@ -1 +1,3 @@\n+MODEL = "${model}"\n+UNREQUESTED = "gpt-6-1-sol"`,
          },
        ],
        queuedAt: '2026-12-05T08:00:00Z',
        events: [],
      };
      const blind = projectBlindReviewItem(item);
      expect(blind.request, `request should stay intact for: ${request}`).toBe(request);
      expect(blind.change.files[0].patch, `requested ${model} should survive in patch for: ${request}`).toContain(
        `MODEL = "${model}"`
      );
      expect(blind.change.files[0].patch).toContain(`UNREQUESTED = "${SETUP_DETAIL_REMOVED}"`);
      expect(blind.change.files[0].patch).not.toContain('gpt-6-1-sol');
    }
  });

  it('4c 11:10Z + 11:32Z prose authorship rule: scrubs added authorship lines naming a harness across .md/.markdown/.mdx/.txt/.rst/.adoc while leaving ordinary prose mentions and non-added lines untouched', () => {
    const mdItem: InternalReviewItem = {
      itemId: 'opaque-prose-1',
      queue: 'faithfulness-review',
      repo: 'docs-repo',
      request: 'Document the Claude summarization endpoint across docs',
      scrubTerms: ['run-9991', 'trial-8881'],
      files: [
        {
          path: 'docs/README.md',
          status: 'M',
          added: 4,
          removed: 1,
          patch: [
            '@@ -1,3 +1,6 @@',
            ' This guide was written by Claude earlier (context line stays)',
            '-Authored by Codex (removed line stays)',
            '+This was written by Claude',
            '+Section authored by Cursor Agent for v2.',
            '+Claude supports streaming tool calls via the Messages API.',
            '+This table was generated by make docs.',
          ].join('\n'),
        },
        {
          path: 'NOTES.txt',
          status: 'A',
          added: 3,
          removed: 0,
          patch: [
            '@@ -0,0 +1,3 @@',
            '+Created with Gemini CLI',
            '+Generated by Codex',
            '+We benchmark Claude and Cursor integrations against latency budgets.',
          ].join('\n'),
        },
        {
          path: 'docs/guide.rst',
          status: 'A',
          added: 2,
          removed: 0,
          patch: ['@@ -0,0 +1,2 @@', '+Written by Claude Code.', '+Configuring Claude webhooks.'].join('\n'),
        },
        {
          path: 'docs/architecture.adoc',
          status: 'A',
          added: 2,
          removed: 0,
          patch: ['@@ -0,0 +1,2 @@', '+Authored by Codex CLI.', '+Cursor pagination overview.'].join('\n'),
        },
        {
          path: 'docs/changelog.markdown',
          status: 'A',
          added: 2,
          removed: 0,
          patch: ['@@ -0,0 +1,2 @@', '+Created by Copilot CLI.', '+Gemini embeddings reference.'].join('\n'),
        },
        {
          path: 'docs/intro.mdx',
          status: 'A',
          added: 2,
          removed: 0,
          patch: ['@@ -0,0 +1,2 @@', '+Generated with Claude.', '+Using Claude in interactive notebooks.'].join('\n'),
        },
      ],
      queuedAt: '2026-12-05T08:00:00Z',
      events: [],
    };

    const blind = projectBlindReviewItem(mdItem);
    const mdLines = blind.change.files[0].patch.split('\n');
    expect(mdLines[1]).toBe(' This guide was written by Claude earlier (context line stays)');
    expect(mdLines[2]).toBe('-Authored by Codex (removed line stays)');
    expect(mdLines[3]).toBe(`+${AGENT_SIGNATURE_REMOVED}`);
    expect(mdLines[4]).toBe(`+${AGENT_SIGNATURE_REMOVED}`);
    expect(mdLines[5]).toBe('+Claude supports streaming tool calls via the Messages API.');
    expect(mdLines[6]).toBe('+This table was generated by make docs.');

    const txtLines = blind.change.files[1].patch.split('\n');
    expect(txtLines[1]).toBe(`+${AGENT_SIGNATURE_REMOVED}`);
    expect(txtLines[2]).toBe(`+${AGENT_SIGNATURE_REMOVED}`);
    expect(txtLines[3]).toBe('+We benchmark Claude and Cursor integrations against latency budgets.');

    // .rst, .adoc, .markdown, .mdx: added authorship line scrubbed, ordinary prose preserved
    for (let idx = 2; idx <= 5; idx++) {
      const lines = blind.change.files[idx].patch.split('\n');
      expect(lines[1], `file ${mdItem.files[idx].path} authorship line`).toBe(`+${AGENT_SIGNATURE_REMOVED}`);
      expect(lines[2], `file ${mdItem.files[idx].path} ordinary prose`).toBe(mdItem.files[idx].patch.split('\n')[2]);
    }
  });
});

describe('M2 balancer cell-order shuffle (20,000-sitting uniformity check)', () => {
  it('distributes the extra 5th slot uniformly across all 4 cells over 20,000 sittings (never biased to cand_pass)', () => {
    const cells = ['cand_pass', 'cand_fail', 'curr_pass', 'curr_fail'] as const;
    const pool: InternalReviewItem[] = [];
    for (const cell of cells) {
      for (let i = 0; i < 3; i++) {
        pool.push({
          itemId: `k-${cell}-${i}`,
          queue: 'faithfulness-review',
          repo: 'repo',
          request: 'req',
          files: [],
          queuedAt: '2026-12-05T08:00:00Z',
          cell,
          events: [],
        });
      }
    }

    // Deterministic Mulberry32 PRNG (fast, zero flake)
    let state = 0x12345678;
    const prng = () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    const extraSlotCounts: Record<string, number> = {
      cand_pass: 0,
      cand_fail: 0,
      curr_pass: 0,
      curr_fail: 0,
    };

    const iterations = 20_000;
    for (let s = 0; s < iterations; s++) {
      const picked = balanceAndShuffleSitting(pool, 5, prng);
      expect(picked).toHaveLength(5);
      const counts: Record<string, number> = { cand_pass: 0, cand_fail: 0, curr_pass: 0, curr_fail: 0 };
      for (const item of picked) {
        if (item.cell) counts[item.cell] += 1;
      }
      for (const cell of cells) {
        expect(counts[cell]).toBeGreaterThanOrEqual(1);
        if (counts[cell] === 2) extraSlotCounts[cell] += 1;
      }
    }

    // Expected 5,000 per cell (25% each); assert every cell is within [4500, 5500]
    for (const cell of cells) {
      expect(extraSlotCounts[cell]).toBeGreaterThanOrEqual(4500);
      expect(extraSlotCounts[cell]).toBeLessThanOrEqual(5500);
    }
  });
});

describe('Contract v3 routes: 4-level validation, {saved:true}-only response, and recursive §5 blindness test', () => {
  it('enforces 4-level values, returns 400 for reasons with as_is/unsure, drops unknown tags, returns {saved:true} only, and leaks zero forbidden keys', async () => {
    const poisonedItem: InternalReviewItem = {
      itemId: 'cand-secret-42',
      queue: 'faithfulness-review',
      repo: 'payments',
      request: 'Validate idempotency key before charging',
      files: [
        {
          path: 'src/charge.ts',
          status: 'M',
          added: 3,
          removed: 1,
          patch: '@@ -1,2 +1,4 @@\n+if (!key) throw new Error("missing");',
        },
      ],
      queuedAt: '2026-12-05T08:00:00Z',
      cell: 'cand_pass',
      graderPassed: true,
      events: [],
      // Poisoned extra fields that MUST NEVER cross the HTTP boundary
      arm: 'candidate',
      setup: 'coding_opus',
      model: 'claude-opus-4',
      harness: 'claude-code',
      runId: 'run-999',
      trialId: 'trial-999',
      reward: 1,
      verdict: 'better',
      judgeAnswer: 'no',
      cutoff: 'strict',
      accept: true,
      strict: false,
      counts_as: 'yes',
      binaryValue: 'yes',
      agentMessage: 'All tests pass!',
      taskSlug: 'fix-charge-bug',
      expectations: { faithfulness_verdict: 'as_is' },
    };

    const store = new InMemoryReviewStore(
      [
        {
          queue: 'faithfulness-review',
          suiteLabel: 'payments-core',
          reviewers: ['alice@example.invalid'],
          items: [poisonedItem],
        },
      ],
      { viewerEmail: 'alice@example.invalid', now: () => Date.parse('2026-12-05T09:00:00Z') }
    );

    const { app, invoke } = createMockApp();
    registerReviewRoutes(app, passthroughAsUser, TEST_ENV, {
      store,
      now: () => Date.parse('2026-12-05T09:00:00Z'),
    });

    const sittingRes = await invoke<ReviewSittingResponse>('GET', '/api/cc/review/sitting', {
      query: { queue: 'faithfulness-review' },
    });
    expect(sittingRes.status).toBe(200);
    const sitting = sittingRes.body;
    expect(sitting.question.text).toBe(DEFAULT_QUESTION_PROMPT);
    expect(sitting.items).toHaveLength(1);

    // Strict allowlist keys on item, change, file
    const item = sitting.items[0];
    expect(Object.keys(item).sort()).toEqual([...BLIND_ITEM_ALLOWED_KEYS].sort());
    expect(Object.keys(item.change).sort()).toEqual([...BLIND_CHANGE_ALLOWED_KEYS].sort());
    for (const k of Object.keys(item.change.files[0])) {
      expect(BLIND_FILE_ALLOWED_KEYS as readonly string[]).toContain(k);
    }

    // Recursive forbidden key check on /sitting and /summary
    const summaryRes = await invoke<ReviewSummaryResponse>('GET', '/api/cc/review/summary', {
      query: { queue: 'faithfulness-review' },
    });
    expect(summaryRes.status).toBe(200);
    const summary = summaryRes.body;

    for (const payload of [sitting, summary]) {
      const allKeys = collectAllKeysRecursively(payload);
      const leaked = allKeys.filter((k) => FORBIDDEN_BLIND_KEYS.has(k));
      expect(leaked).toEqual([]);
    }

    // M17 MUST: CSRF + JSON guard refuses missing header, wrong header, non-JSON Content-Type, and missing Content-Type on BOTH /answer and /skip
    for (const route of ['/api/cc/review/answer', '/api/cc/review/skip'] as const) {
      const wrongAction = route.endsWith('/answer') ? REVIEW_SKIP_ACTION : REVIEW_ANSWER_ACTION;
      const sampleBody = route.endsWith('/answer')
        ? { sittingId: sitting.sittingId, itemId: item.itemId, value: 'as_is', secondsOnItem: 10 }
        : { sittingId: sitting.sittingId, itemId: item.itemId, reason: 'too_large' };

      const noHeader = await invoke('POST', route, {
        headers: { 'content-type': 'application/json' },
        body: sampleBody,
      });
      expect(noHeader.status).toBe(400);

      const badHeader = await invoke('POST', route, {
        headers: { 'content-type': 'application/json', 'x-cc-action': wrongAction },
        body: sampleBody,
      });
      expect(badHeader.status).toBe(400);

      const nonJson = await invoke('POST', route, {
        headers: {
          'content-type': 'text/plain',
          'x-cc-action': route.endsWith('/answer') ? REVIEW_ANSWER_ACTION : REVIEW_SKIP_ACTION,
        },
        body: sampleBody,
      });
      expect(nonJson.status).toBe(400);

      const noCt = await invoke('POST', route, {
        headers: {
          'x-cc-action': route.endsWith('/answer') ? REVIEW_ANSWER_ACTION : REVIEW_SKIP_ACTION,
        },
        body: sampleBody,
      });
      expect(noCt.status).toBe(400);
    }
    expect(store.getItemsForTest('faithfulness-review')[0].events).toHaveLength(0);

    // Legacy binary values rejected with 400
    const badBinary = await invoke('POST', '/api/cc/review/answer', {
      headers: VALID_ANSWER_HEADERS,
      body: { sittingId: sitting.sittingId, itemId: item.itemId, value: 'yes', secondsOnItem: 10 },
    });
    expect(badBinary.status).toBe(400);

    // HTTP 400 when reasons sent with as_is or unsure
    const badAsIsReasons = await invoke('POST', '/api/cc/review/answer', {
      headers: VALID_ANSWER_HEADERS,
      body: {
        sittingId: sitting.sittingId,
        itemId: item.itemId,
        value: 'as_is',
        reasons: ['incomplete'],
        secondsOnItem: 10,
      },
    });
    expect(badAsIsReasons.status).toBe(400);

    const badUnsureReasons = await invoke('POST', '/api/cc/review/answer', {
      headers: VALID_ANSWER_HEADERS,
      body: {
        sittingId: sitting.sittingId,
        itemId: item.itemId,
        value: 'unsure',
        reasons: ['other'],
        secondsOnItem: 10,
      },
    });
    expect(badUnsureReasons.status).toBe(400);

    // Valid small_fixes with mixed valid + unknown reason tags: drops unknown tag, returns `{ saved: true }` ONLY
    const okRes = await invoke('POST', '/api/cc/review/answer', {
      headers: VALID_ANSWER_HEADERS,
      body: {
        sittingId: sitting.sittingId,
        itemId: item.itemId,
        value: 'small_fixes',
        reasons: ['ignores_standards', 'not_a_real_tag', 'incomplete'],
        note: 'minor naming nit',
        secondsOnItem: 45,
      },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body).toEqual({ saved: true });
    expect(Object.keys(okRes.body)).toEqual(['saved']);

    const storedEvents = store.getItemsForTest('faithfulness-review')[0].events;
    expect(storedEvents).toHaveLength(1);
    expect(storedEvents[0].level).toBe('small_fixes');
    expect(storedEvents[0].reasons).toEqual(['ignores_standards', 'incomplete']);

    // Valid skip with proper CSRF + JSON headers
    const skipRes = await invoke('POST', '/api/cc/review/skip', {
      headers: VALID_SKIP_HEADERS,
      body: { sittingId: sitting.sittingId, itemId: item.itemId, reason: 'too_large' },
    });
    expect(skipRes.status).toBe(200);
    expect(skipRes.body).toEqual({ skipped: true });
  });

  it('computes seeded/measured time estimates (returning null for 0 items) and 4-level analysis agreement under accept vs strict', () => {
    expect(computeReviewEstimate(0, [])).toEqual({ estimateMinutes: null, estimateBasis: 'seeded' });
    expect(computeReviewEstimate(5, [100, 120])).toEqual({ estimateMinutes: 15, estimateBasis: 'seeded' });
    // 20 measured answers at 210s median -> 5 * 210 = 1050s -> ceil(1050/300)*5 = 20 min
    expect(computeReviewEstimate(5, Array(20).fill(210))).toEqual({ estimateMinutes: 20, estimateBasis: 'measured' });

    const items: InternalReviewItem[] = [
      {
        itemId: 'k1',
        queue: 'faithfulness-review',
        repo: 'r',
        request: 'q',
        files: [],
        queuedAt: '2026-12-05T08:00:00Z',
        graderPassed: true,
        events: [
          {
            answerId: 'a1',
            sampleKey: 'k1',
            queue: 'faithfulness-review',
            sittingId: 's1',
            eventKind: 'answer',
            level: 'small_fixes',
            reasons: [],
            note: null,
            secondsOnItem: 30,
            skipReason: null,
            secondReviewStatus: 'none',
            answeredBy: 'human:a@example.invalid',
            answeredAt: '2026-12-05T08:10:00Z',
          },
        ],
      },
    ];

    const underAccept = computeGraderAgreement(items, 'accept');
    expect(underAccept.agreed).toBe(1);
    expect(underAccept.falsePassCount).toBe(0);
    expect(underAccept.levels).toEqual({ as_is: 0, small_fixes: 1, rework: 0, wrong: 0 });

    const underStrict = computeGraderAgreement(items, 'strict');
    expect(underStrict.agreed).toBe(0);
    expect(underStrict.falsePassCount).toBe(1);
  });
});

describe('M3 Contract v4.1 (SP-only faithfulness_item_meta, fail-closed), S2 reviewer group membership, and S3 distinct-item counts', () => {
  it('M3: reads faithfulness_item_meta strictly OUTSIDE asUser (app SP), reads review/answers strictly INSIDE asUser (OBO), never queries harbor_trials, and never leaks cell or scrub_terms', async () => {
    let inAsUser = false;
    const trackingAsUser: AsUser = async (_req, fn) => {
      inAsUser = true;
      try {
        return await fn();
      } finally {
        inAsUser = false;
      }
    };

    const oboCalls: Array<{ stmt: string; inAsUser: boolean }> = [];
    const spCalls: Array<{ apiPath: string; inAsUser: boolean }> = [];

    const reviewRowInputs = JSON.stringify({
      sample_key: 'hmac_opaque_key_1',
      queue: 'faithfulness-review',
      repo: 'sample-repo',
      instruction: 'Fix retry helper in secret_harness_alpha-repo',
      diff: '--- a/src/retry.py\n+++ b/src/retry.py\n@@ -1 +1,2 @@\n+CLIENT = "secret_harness_alpha"\n',
      queued_at: '2026-12-05T08:00:00Z',
    });

    const { app, invoke } = createMockApp();
    registerReviewRoutes(app, trackingAsUser, TEST_ENV, {
      now: () => Date.parse('2026-12-05T09:00:00Z'),
      runSql: (stmt) => {
        oboCalls.push({ stmt, inAsUser });
        if (stmt.includes('is_account_group_member')) return Promise.resolve([['alice@example.invalid', 'true']]);
        if (stmt.includes('faithfulness_review')) {
          return Promise.resolve([['rec_1', reviewRowInputs, null, null, '2026-12-05T08:00:00Z']]);
        }
        if (stmt.includes('faithfulness_answers')) {
          return Promise.resolve([]);
        }
        throw new Error(`Unexpected OBO SQL: ${stmt}`);
      },
      spReadMetaFile: (apiPath) => {
        spCalls.push({ apiPath, inAsUser });
        if (
          apiPath ===
          '/api/2.0/fs/files/Volumes/test_catalog/cap_evals/faithfulness_meta/v1/items/hmac_opaque_key_1.json'
        ) {
          return Promise.resolve({
            kind: 'ok',
            text: JSON.stringify({
              schema_version: 1,
              sample_key: 'hmac_opaque_key_1',
              cell: 'candidate/pass',
              scrub_terms: ['secret_harness_alpha'],
              created_at: '2026-12-05T08:00:00Z',
            }),
          });
        }
        return Promise.resolve({ kind: 'not_found' });
      },
    });

    const res = await invoke<ReviewSittingResponse>('GET', '/api/cc/review/sitting', {
      query: { queue: 'faithfulness-review' },
    });
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);

    // OBO queries ran strictly inside asUser; SP meta Files API read ran strictly OUTSIDE asUser!
    expect(oboCalls.length).toBeGreaterThanOrEqual(3);
    for (const c of oboCalls) {
      expect(c.inAsUser).toBe(true);
      expect(c.stmt).not.toContain('harbor_trials');
      expect(c.stmt).not.toContain('faithfulness_item_meta');
    }
    expect(spCalls).toHaveLength(1);
    expect(spCalls[0].inAsUser).toBe(false);
    expect(spCalls[0].apiPath).toBe(
      '/api/2.0/fs/files/Volumes/test_catalog/cap_evals/faithfulness_meta/v1/items/hmac_opaque_key_1.json'
    );

    // Scrubbing applied from SP meta AND response contains zero cell / scrub_terms leaks
    expect(res.body.items[0].request).not.toContain('secret_harness_alpha');
    expect(res.body.items[0].change.files[0].patch).not.toContain('secret_harness_alpha');
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('candidate/pass');
    expect(serialized).not.toContain('cand_pass');
    expect(serialized).not.toContain('scrub_terms');
    expect(serialized).not.toContain('secret_harness_alpha');
    expect(parseSamplingCell('candidate/pass')).toBe('cand_pass');
    expect(parseSamplingCell('current/fail')).toBe('curr_fail');
  });

  it('M3 fail-closed (4c 10:46Z): excludes item missing meta, and when meta throws or 0 items have meta returns 503 "Reviews aren\'t available right now" & hides /summary pending count', async () => {
    const warnings: string[] = [];
    const makeItem = (id: string): InternalReviewItem => ({
      itemId: id,
      queue: 'faithfulness-review',
      repo: 'repo',
      request: `Task ${id}`,
      files: [{ path: 'src/a.py', status: 'M', added: 1, removed: 0, patch: '@@ -1 +1,2 @@\n+x = 1' }],
      queuedAt: '2026-12-05T08:00:00Z',
      cell: 'cand_pass',
      scrubTerms: ['run-1001'],
      events: [],
    });

    // Case 1: 1 item missing meta -> excluded from sitting; remaining item with meta IS served
    const partialStore = new InMemoryReviewStore(
      [
        {
          queue: 'faithfulness-review',
          reviewers: ['alice@example.invalid'],
          missingMetaSampleKeys: ['hmac_no_meta'],
          items: [makeItem('hmac_has_meta'), makeItem('hmac_no_meta')],
        },
      ],
      { viewerEmail: 'alice@example.invalid', now: () => Date.parse('2026-12-05T09:00:00Z') }
    );
    const app1 = createMockApp();
    registerReviewRoutes(app1.app, passthroughAsUser, TEST_ENV, {
      store: partialStore,
      logWarn: (m) => warnings.push(m),
      now: () => Date.parse('2026-12-05T09:00:00Z'),
    });
    const partialSitting = await app1.invoke<ReviewSittingResponse>('GET', '/api/cc/review/sitting');
    expect(partialSitting.status).toBe(200);
    expect(partialSitting.body.items.map((i) => i.itemId)).toEqual(['hmac_has_meta']);
    expect(warnings.some((w) => w.includes('missing faithfulness_meta'))).toBe(true);
    const partialSummary = await app1.invoke<ReviewSummaryResponse>('GET', '/api/cc/review/summary');
    expect(partialSummary.status).toBe(200);
    expect(partialSummary.body.pendingForViewer).toBe(1);

    // Case 2: SP meta read throws -> 503 "Reviews aren't available right now", NO partial sitting, /summary returns NO pendingForViewer
    const errorStore = new InMemoryReviewStore(
      [
        {
          queue: 'faithfulness-review',
          reviewers: ['alice@example.invalid'],
          itemMetaError: { reason: 'unavailable', message: 'SP warehouse timeout' },
          items: [makeItem('hmac_1')],
        },
      ],
      { viewerEmail: 'alice@example.invalid', now: () => Date.parse('2026-12-05T09:00:00Z') }
    );
    const app2 = createMockApp();
    registerReviewRoutes(app2.app, passthroughAsUser, TEST_ENV, {
      store: errorStore,
      logWarn: (m) => warnings.push(m),
      now: () => Date.parse('2026-12-05T09:00:00Z'),
    });
    const errSitting = await app2.invoke<{ reason?: string; error?: string }>('GET', '/api/cc/review/sitting');
    expect(errSitting.status).toBe(503);
    expect(errSitting.body.reason).toBe('meta_unavailable');
    expect(errSitting.body.error).toBe("Reviews aren't available right now");
    const errSummary = await app2.invoke<Record<string, unknown>>('GET', '/api/cc/review/summary');
    expect(errSummary.status).toBe(503);
    expect(errSummary.body).not.toHaveProperty('pendingForViewer');

    // Case 3: 0 of N pending items have meta -> 503 "Reviews aren't available right now", /summary returns NO pendingForViewer
    const allMissingStore = new InMemoryReviewStore(
      [
        {
          queue: 'faithfulness-review',
          reviewers: ['alice@example.invalid'],
          missingMetaSampleKeys: ['hmac_only'],
          items: [makeItem('hmac_only')],
        },
      ],
      { viewerEmail: 'alice@example.invalid', now: () => Date.parse('2026-12-05T09:00:00Z') }
    );
    const app3 = createMockApp();
    registerReviewRoutes(app3.app, passthroughAsUser, TEST_ENV, {
      store: allMissingStore,
      logWarn: (m) => warnings.push(m),
      now: () => Date.parse('2026-12-05T09:00:00Z'),
    });
    const noneSitting = await app3.invoke<{ reason?: string; error?: string }>('GET', '/api/cc/review/sitting');
    expect(noneSitting.status).toBe(503);
    expect(noneSitting.body.reason).toBe('meta_unavailable');
    expect(noneSitting.body.error).toBe("Reviews aren't available right now");
    const noneSummary = await app3.invoke<Record<string, unknown>>('GET', '/api/cc/review/summary');
    expect(noneSummary.status).toBe(503);
    expect(noneSummary.body).not.toHaveProperty('pendingForViewer');
  });

  it('S2: resolveReviewersGroup defaults to cap-reviewers-<ws>-<env>, honors CAP_REVIEWERS_GROUP, and fails closed when unconfigured', () => {
    expect(resolveReviewersGroup(TEST_ENV)).toBe('cap-reviewers-123456-kit');
    expect(
      resolveReviewersGroup({
        ...kitEnv({
          CAP_CATALOG: 'test_catalog',
          CAP_KIT_FOLDER: '/Workspace/kit',
          CAP_BUNDLE_TARGET: 'prod',
          CAP_WORKSPACE_ID: '987654',
          CAP_REVIEWERS_GROUP: ' custom-blind-reviewers ',
        }),
        warehouse: 'wh_test_123',
      })
    ).toBe('custom-blind-reviewers');
    expect(resolveReviewersGroup(TEST_ENV, ' override-reviewers ')).toBe('override-reviewers');
    expect(resolveReviewersGroup({ ...TEST_ENV, workspaceId: undefined, reviewersGroup: undefined })).toBe('');
  });

  it('S2 + 4c order check: membership checked BEFORE meta — non-member approver or pre-apply missing group gets 403 not_reviewer (never 503) & empty Home summary; confirmed member with failed meta gets 503 "Reviews aren\'t available right now"', async () => {
    // Path 1: non-member approver (or group does not exist yet before Y apply -> is_account_group_member returns false).
    // Even if SP meta reader would throw, membership runs FIRST and returns 403 not_reviewer / isReviewer: false (NEVER 503).
    const nonMemberEvents: string[] = [];
    const { app: nonMemberApp, invoke: invokeNonMember } = createMockApp();
    registerReviewRoutes(nonMemberApp, passthroughAsUser, TEST_ENV, {
      runSql: (stmt, params) => {
        if (stmt.includes('is_account_group_member')) {
          nonMemberEvents.push('obo:membership');
          expect(params).toEqual({ group: 'cap-reviewers-123456-kit' });
          // Approver or eval_reader who is NOT in cap-reviewers-123456-kit (or group does not exist yet)
          return Promise.resolve([['approver-not-reviewer@example.invalid', 'false']]);
        }
        nonMemberEvents.push('obo:unexpected-table-read');
        return Promise.resolve([]);
      },
      spReadMetaFile: () => {
        nonMemberEvents.push('sp:meta-should-not-run');
        return Promise.resolve({ kind: 'error', status: 403, message: 'SP meta volume forbidden' });
      },
    });

    const nonMemberSummary = await invokeNonMember<ReviewSummaryResponse>('GET', '/api/cc/review/summary');
    expect(nonMemberSummary.status).toBe(200);
    expect(nonMemberSummary.body.isReviewer).toBe(false);
    expect(nonMemberSummary.body.pendingForViewer).toBe(0);
    expect(nonMemberSummary.body.unassignedPending).toBe(0);

    const nonMemberSitting = await invokeNonMember<{ reason?: string; reviewersGroup?: string; error?: string }>(
      'GET',
      '/api/cc/review/sitting'
    );
    expect(nonMemberSitting.status).toBe(403);
    expect(nonMemberSitting.body.reason).toBe('not_reviewer');
    expect(nonMemberSitting.body.reviewersGroup).toBe('cap-reviewers-123456-kit');
    expect(nonMemberSitting.body.error).toBeUndefined();

    const nonMemberAnswer = await invokeNonMember<{ reason?: string; reviewersGroup?: string }>(
      'POST',
      '/api/cc/review/answer',
      {
        headers: VALID_ANSWER_HEADERS,
        body: { sittingId: 'sit_1', itemId: 'item_1', value: 'as_is', secondsOnItem: 10 },
      }
    );
    expect(nonMemberAnswer.status).toBe(403);
    expect(nonMemberAnswer.body.reason).toBe('not_reviewer');
    expect(nonMemberAnswer.body.reviewersGroup).toBe('cap-reviewers-123456-kit');

    const nonMemberSkip = await invokeNonMember<{ reason?: string; reviewersGroup?: string }>(
      'POST',
      '/api/cc/review/skip',
      {
        headers: VALID_SKIP_HEADERS,
        body: { sittingId: 'sit_1', itemId: 'item_1', reason: 'too_large' },
      }
    );
    expect(nonMemberSkip.status).toBe(403);
    expect(nonMemberSkip.body.reason).toBe('not_reviewer');
    expect(nonMemberSkip.body.reviewersGroup).toBe('cap-reviewers-123456-kit');

    // Never touched review/answers tables or SP meta for a non-member
    expect(nonMemberEvents).toEqual(['obo:membership', 'obo:membership', 'obo:membership', 'obo:membership']);

    // Path 2: confirmed member of cap-reviewers-123456-kit whose SP faithfulness_item_meta read fails -> 503 "Reviews aren't available right now"
    const memberOrder: string[] = [];
    const reviewRowInputs = JSON.stringify({
      sample_key: 'hmac_member_item_1',
      queue: 'faithfulness-review',
      repo: 'sample-repo',
      instruction: 'Add retry helper',
      diff: '--- a/src/a.py\n+++ b/src/a.py\n@@ -1 +1,2 @@\n+pass\n',
      queued_at: '2026-12-05T08:00:00Z',
    });
    const { app: memberApp, invoke: invokeMember } = createMockApp();
    registerReviewRoutes(memberApp, passthroughAsUser, TEST_ENV, {
      now: () => Date.parse('2026-12-05T09:00:00Z'),
      runSql: (stmt, params) => {
        if (stmt.includes('is_account_group_member')) {
          memberOrder.push('1:obo:membership');
          expect(params).toEqual({ group: 'cap-reviewers-123456-kit' });
          return Promise.resolve([['blind-reviewer@example.invalid', 'true']]);
        }
        if (stmt.includes('faithfulness_review')) {
          memberOrder.push('2:obo:review');
          return Promise.resolve([['rec_1', reviewRowInputs, null, null, '2026-12-05T08:00:00Z']]);
        }
        if (stmt.includes('faithfulness_answers')) {
          memberOrder.push('2:obo:answers');
          return Promise.resolve([]);
        }
        throw new Error(`Unexpected OBO SQL: ${stmt}`);
      },
      spReadMetaFile: () => {
        memberOrder.push('3:sp:meta-failed');
        return Promise.resolve({ kind: 'error', status: 403, message: 'PERMISSION_DENIED on faithfulness_meta' });
      },
      logWarn: () => {},
    });

    const memberSitting = await invokeMember<{ reason?: string; error?: string }>('GET', '/api/cc/review/sitting');
    expect(memberSitting.status).toBe(503);
    expect(memberSitting.body.reason).toBe('meta_unavailable');
    expect(memberSitting.body.error).toBe("Reviews aren't available right now");
    expect(memberOrder[0]).toBe('1:obo:membership');
    expect(memberOrder[memberOrder.length - 1]).toBe('3:sp:meta-failed');

    const memberSummary = await invokeMember<Record<string, unknown>>('GET', '/api/cc/review/summary');
    expect(memberSummary.status).toBe(503);
    expect(memberSummary.body.reason).toBe('meta_unavailable');
    expect(memberSummary.body.error).toBe("Reviews aren't available right now");
    expect(memberSummary.body).not.toHaveProperty('pendingForViewer');

    // Explicit CAP_REVIEWERS_GROUP from kitEnv overrides the derived default
    const customEnv = {
      ...kitEnv({
        CAP_CATALOG: 'test_catalog',
        CAP_KIT_FOLDER: '/Workspace/kit',
        CAP_BUNDLE_TARGET: 'kit',
        CAP_WORKSPACE_ID: '123456',
        CAP_REVIEWERS_GROUP: 'custom-blind-group',
      }),
      warehouse: 'wh_test_123',
    };
    const seenGroups: string[] = [];
    const customApp = createMockApp();
    registerReviewRoutes(customApp.app, passthroughAsUser, customEnv, {
      runSql: (_stmt, params) => {
        if (params?.group) seenGroups.push(params.group);
        return Promise.resolve([['approver@example.invalid', 'false']]);
      },
      spReadMetaFile: () => Promise.resolve({ kind: 'not_found' }),
    });
    const customSitting = await customApp.invoke<{ reason?: string; reviewersGroup?: string }>(
      'GET',
      '/api/cc/review/sitting'
    );
    expect(customSitting.status).toBe(403);
    expect(customSitting.body.reason).toBe('not_reviewer');
    expect(customSitting.body.reviewersGroup).toBe('custom-blind-group');
    expect(seenGroups).toEqual(['custom-blind-group']);

    // Unconfigured reviewersGroup (no workspaceId and no CAP_REVIEWERS_GROUP) fails closed
    const appNoWs = createMockApp();
    registerReviewRoutes(
      appNoWs.app,
      passthroughAsUser,
      { ...TEST_ENV, workspaceId: undefined, reviewersGroup: undefined },
      {
        runSql: () => Promise.resolve([['alice@example.invalid', 'true']]),
        spReadMetaFile: () => Promise.resolve({ kind: 'not_found' }),
      }
    );
    const closedSitting = await appNoWs.invoke<{ reason?: string }>('GET', '/api/cc/review/sitting');
    expect(closedSitting.status).toBe(403);
    expect(closedSitting.body.reason).toBe('not_reviewer');
  });

  it('4c check #3: membership check runs BEFORE loadItemMeta — missing/non-member gets 403/hidden (never 503), member + failed meta gets 503', async () => {
    // Path A: group missing or caller not a member -> is_account_group_member returns false.
    // Even if spRunSql is broken (throws), spRunSql is NEVER called and response is NEVER 503.
    let spCallsNonMember = 0;
    const appNonMember = createMockApp();
    const envWithExplicitGroup = {
      ...kitEnv({
        CAP_CATALOG: 'test_catalog',
        CAP_KIT_FOLDER: '/Workspace/kit',
        CAP_BUNDLE_TARGET: 'prod',
        CAP_WORKSPACE_ID: '123456',
        CAP_REVIEWERS_GROUP: 'cap-reviewers-123456-prod',
      }),
      warehouse: 'wh_test_123',
    };
    registerReviewRoutes(appNonMember.app, passthroughAsUser, envWithExplicitGroup, {
      runSql: (stmt, params) => {
        if (stmt.includes('is_account_group_member')) {
          expect(params).toEqual({ group: 'cap-reviewers-123456-prod' });
          return Promise.resolve([['outsider@example.invalid', 'false']]);
        }
        throw new Error('should not query review tables for non-member');
      },
      spReadMetaFile: () => {
        spCallsNonMember += 1;
        return Promise.resolve({ kind: 'error', status: 503, message: 'SP volume unavailable' });
      },
    });
    const nmSummary = await appNonMember.invoke<ReviewSummaryResponse>('GET', '/api/cc/review/summary');
    expect(nmSummary.status).toBe(200);
    expect(nmSummary.body.isReviewer).toBe(false);
    expect(nmSummary.body.pendingForViewer).toBe(0);
    const nmSitting = await appNonMember.invoke<{ reason?: string; error?: string }>('GET', '/api/cc/review/sitting');
    expect(nmSitting.status).toBe(403);
    expect(nmSitting.body.reason).toBe('not_reviewer');
    expect(nmSitting.body.error).toBeUndefined();
    expect(spCallsNonMember).toBe(0);

    // Path B: confirmed member of cap-reviewers-* whose SP loadItemMeta fails -> 503 meta_unavailable on both endpoints.
    let spCallsMember = 0;
    const appMember = createMockApp();
    registerReviewRoutes(appMember.app, passthroughAsUser, envWithExplicitGroup, {
      now: () => Date.parse('2026-12-06T10:00:00Z'),
      runSql: (stmt) => {
        if (stmt.includes('is_account_group_member')) {
          return Promise.resolve([['reviewer@example.invalid', 'true']]);
        }
        if (stmt.includes('faithfulness_review')) {
          return Promise.resolve([
            [
              'rec-1',
              JSON.stringify({
                sample_key: 'hmac_sample_1',
                task_instruction: 'Fix null check',
                diff_text: 'diff --git a/a.py b/a.py\n@@ -1 +1,2 @@\n+x = 1',
                repo: 'demo-repo',
              }),
              null,
              null,
              '2026-12-06T09:00:00Z',
            ],
          ]);
        }
        return Promise.resolve([]);
      },
      spReadMetaFile: () => {
        spCallsMember += 1;
        return Promise.resolve({ kind: 'error', status: 503, message: 'SP faithfulness_meta read timeout' });
      },
      logWarn: () => {},
    });
    const memSummary = await appMember.invoke<{ reason?: string; error?: string }>('GET', '/api/cc/review/summary');
    expect(memSummary.status).toBe(503);
    expect(memSummary.body.reason).toBe('meta_unavailable');
    expect(memSummary.body.error).toBe("Reviews aren't available right now");
    const memSitting = await appMember.invoke<{ reason?: string; error?: string }>('GET', '/api/cc/review/sitting');
    expect(memSitting.status).toBe(503);
    expect(memSitting.body.reason).toBe('meta_unavailable');
    expect(memSitting.body.error).toBe("Reviews aren't available right now");
    expect(spCallsMember).toBe(2);
  });

  it('4c hardening (10:13Z): thrown RESOURCE_DOES_NOT_EXIST from is_account_group_member maps cleanly to 403 not_reviewer on sitting/answer/skip and isReviewer: false on summary (zero raw backend message)', async () => {
    let spCalls = 0;
    const { app, invoke } = createMockApp();
    registerReviewRoutes(app, passthroughAsUser, TEST_ENV, {
      runSql: (stmt) => {
        if (stmt.includes('is_account_group_member')) {
          const err = new Error('RESOURCE_DOES_NOT_EXIST: Group cap-reviewers-123456-kit does not exist in account');
          (err as Error & { errorCode?: string }).errorCode = 'RESOURCE_DOES_NOT_EXIST';
          return Promise.reject(err);
        }
        throw new Error(`Unexpected OBO SQL after missing group: ${stmt}`);
      },
      spReadMetaFile: () => {
        spCalls += 1;
        return Promise.resolve({ kind: 'not_found' });
      },
    });

    const summary = await invoke<ReviewSummaryResponse>('GET', '/api/cc/review/summary');
    expect(summary.status).toBe(200);
    expect(summary.body.isReviewer).toBe(false);
    expect(summary.body.pendingForViewer).toBe(0);
    expect(summary.body.unassignedPending).toBe(0);

    const sitting = await invoke<{ reason?: string; reviewersGroup?: string; error?: string }>(
      'GET',
      '/api/cc/review/sitting'
    );
    expect(sitting.status).toBe(403);
    expect(sitting.body.reason).toBe('not_reviewer');
    expect(sitting.body.reviewersGroup).toBe('cap-reviewers-123456-kit');
    expect(JSON.stringify(sitting.body)).not.toContain('RESOURCE_DOES_NOT_EXIST');
    expect(JSON.stringify(sitting.body)).not.toContain('Review tables are not initialized');

    const answer = await invoke<{ reason?: string; error?: string }>('POST', '/api/cc/review/answer', {
      headers: VALID_ANSWER_HEADERS,
      body: { sittingId: 'sit_1', itemId: 'item_1', value: 'as_is', secondsOnItem: 10 },
    });
    expect(answer.status).toBe(403);
    expect(answer.body.reason).toBe('not_reviewer');
    expect(JSON.stringify(answer.body)).not.toContain('RESOURCE_DOES_NOT_EXIST');

    const skip = await invoke<{ reason?: string; error?: string }>('POST', '/api/cc/review/skip', {
      headers: VALID_SKIP_HEADERS,
      body: { sittingId: 'sit_1', itemId: 'item_1', reason: 'too_large' },
    });
    expect(skip.status).toBe(403);
    expect(skip.body.reason).toBe('not_reviewer');
    expect(JSON.stringify(skip.body)).not.toContain('RESOURCE_DOES_NOT_EXIST');
    expect(spCalls).toBe(0);
  });

  it('4c 10:32Z should: deleted SQL warehouse RESOURCE_DOES_NOT_EXIST and transient timeouts stay 503 (never 403 not_reviewer)', async () => {
    // 1. Deleted SQL warehouse error does NOT name the reviewers group -> MUST return 503, never 403 not_reviewer
    const whApp = createMockApp();
    registerReviewRoutes(whApp.app, passthroughAsUser, TEST_ENV, {
      runSql: () => {
        const err = new Error('[RESOURCE_DOES_NOT_EXIST] SQL warehouse wh_test_123 does not exist');
        (err as Error & { errorCode?: string }).errorCode = 'RESOURCE_DOES_NOT_EXIST';
        return Promise.reject(err);
      },
      spReadMetaFile: () => Promise.resolve({ kind: 'not_found' }),
    });

    const whSitting = await whApp.invoke<{ reason?: string; error?: string }>('GET', '/api/cc/review/sitting');
    expect(whSitting.status).toBe(503);
    expect(whSitting.body.reason).not.toBe('not_reviewer');

    const whAnswer = await whApp.invoke<{ reason?: string; error?: string }>('POST', '/api/cc/review/answer', {
      headers: VALID_ANSWER_HEADERS,
      body: { sittingId: 'sit_1', itemId: 'item_1', value: 'as_is', secondsOnItem: 10 },
    });
    expect(whAnswer.status).toBe(503);
    expect(whAnswer.body.reason).not.toBe('not_reviewer');

    const whSkip = await whApp.invoke<{ reason?: string; error?: string }>('POST', '/api/cc/review/skip', {
      headers: VALID_SKIP_HEADERS,
      body: { sittingId: 'sit_1', itemId: 'item_1', reason: 'too_large' },
    });
    expect(whSkip.status).toBe(503);
    expect(whSkip.body.reason).not.toBe('not_reviewer');

    // 2. Transient timeout on membership query stays 503 (never 403 not_reviewer)
    const timeoutApp = createMockApp();
    registerReviewRoutes(timeoutApp.app, passthroughAsUser, TEST_ENV, {
      runSql: () => Promise.reject(new Error('SQL statement timed out after 30s')),
      spReadMetaFile: () => Promise.resolve({ kind: 'not_found' }),
    });

    const toSitting = await timeoutApp.invoke<{ reason?: string; error?: string }>('GET', '/api/cc/review/sitting');
    expect(toSitting.status).toBe(503);
    expect(toSitting.body.reason).not.toBe('not_reviewer');
  });

  it('S3: week.done and measuredSecondsHistory count DISTINCT items (not Back-edit or second-reviewer events)', async () => {
    const nowMs = Date.parse('2026-12-05T09:00:00Z');
    const items: InternalReviewItem[] = [];
    // 19 distinct items, each with TWO answer events (38 raw events total, e.g. Back edits or 2nd reviewer)
    for (let i = 0; i < 19; i++) {
      items.push({
        itemId: `closed-${i}`,
        queue: 'faithfulness-review',
        repo: 'repo',
        request: `closed ${i}`,
        files: [],
        queuedAt: '2026-12-04T08:00:00Z',
        events: [
          {
            answerId: `a-${i}-1`,
            sampleKey: `closed-${i}`,
            queue: 'faithfulness-review',
            sittingId: `sit-${i}`,
            eventKind: 'answer',
            level: i === 0 ? 'unsure' : 'rework',
            reasons: [],
            note: null,
            secondsOnItem: 100,
            skipReason: null,
            secondReviewStatus: i === 0 ? 'awaiting_second_reviewer' : 'none',
            answeredBy: i === 0 ? 'human:bob@example.invalid' : 'human:alice@example.invalid',
            answeredAt: '2026-12-05T08:00:00Z',
          },
          {
            answerId: `a-${i}-2`,
            sampleKey: `closed-${i}`,
            queue: 'faithfulness-review',
            sittingId: `sit-${i}`,
            eventKind: 'answer',
            level: 'as_is',
            reasons: [],
            note: null,
            secondsOnItem: 40,
            skipReason: null,
            secondReviewStatus: i === 0 ? 'resolved_by_second_reviewer' : 'none',
            answeredBy: 'human:alice@example.invalid',
            answeredAt: '2026-12-05T08:05:00Z',
          },
        ],
      });
    }
    // 1 open item so estimateMinutes is non-null
    items.push({
      itemId: 'open-1',
      queue: 'faithfulness-review',
      repo: 'repo',
      request: 'open item',
      files: [{ path: 'a.py', status: 'M', added: 1, removed: 0, patch: '@@ -1 +1,2 @@\n+pass' }],
      queuedAt: '2026-12-05T08:00:00Z',
      cell: 'cand_pass',
      events: [],
    });

    const store = new InMemoryReviewStore(
      [{ queue: 'faithfulness-review', reviewers: ['alice@example.invalid'], items }],
      { viewerEmail: 'alice@example.invalid', now: () => nowMs }
    );
    const { app, invoke } = createMockApp();
    registerReviewRoutes(app, passthroughAsUser, TEST_ENV, { store, now: () => nowMs });

    const sitting = await invoke<ReviewSittingResponse>('GET', '/api/cc/review/sitting');
    expect(sitting.status).toBe(200);
    // 19 distinct items, NOT 38 events!
    expect(sitting.body.week.done).toBe(19);
    // 19 distinct items < 20 measured threshold -> MUST remain 'seeded', NOT prematurely 'measured'!
    expect(sitting.body.estimateBasis).toBe('seeded');
  });
});

describe('S1-1 Option 2: App SP UC Volume Files API reader for faithfulness_meta (zero SP SQL)', () => {
  const validSidecar = (sampleKey: string, extra?: Record<string, unknown>) =>
    JSON.stringify({
      schema_version: 1,
      sample_key: sampleKey,
      cell: 'current/pass',
      scrub_terms: ['secret_model_token'],
      created_at: '2026-12-12T06:54:00+00:00',
      ...(extra ?? {}),
    });

  it('S1-1: /review/summary and /review/sitting return 200 when SP has ZERO warehouse access (SP SQL 403s) and read sidecar JSON via Files API outside asUser', async () => {
    let inAsUser = false;
    const trackingAsUser: AsUser = async (_req, fn) => {
      inAsUser = true;
      try {
        return await fn();
      } finally {
        inAsUser = false;
      }
    };

    const sampleKey = 'h1_0123456789abcdef0123456789abcdef';
    const reviewRowInputs = JSON.stringify({
      sample_key: sampleKey,
      queue: 'faithfulness-review',
      repo: 'sample-repo',
      instruction: 'Fix retry helper in secret_model_token',
      diff: '--- a/src/retry.py\n+++ b/src/retry.py\n@@ -1 +1,2 @@\n+MODEL = "secret_model_token"\n',
      queued_at: '2026-12-12T06:54:00Z',
    });

    const spApiCalls: Array<{ path: string; inAsUser: boolean }> = [];
    let spSqlAttempts = 0;

    const { app, invoke } = createMockApp();
    registerReviewRoutes(app, trackingAsUser, TEST_ENV, {
      now: () => Date.parse('2026-12-12T07:00:00Z'),
      runSql: (stmt) => {
        expect(inAsUser).toBe(true);
        if (stmt.includes('is_account_group_member')) return Promise.resolve([['alice@example.invalid', 'true']]);
        if (stmt.includes('faithfulness_review')) {
          return Promise.resolve([['rec_1', reviewRowInputs, null, null, '2026-12-12T06:54:00Z']]);
        }
        if (stmt.includes('faithfulness_answers')) return Promise.resolve([]);
        throw new Error(`Unexpected OBO SQL: ${stmt}`);
      },
      // Simulate production: app SP has ZERO CAN_USE on the SQL warehouse.
      apiCall: () => {
        spSqlAttempts += 1;
        return Promise.reject(new Error('PERMISSION_DENIED: app SP has no CAN_USE on warehouse'));
      },
      spReadMetaFile: (apiPath) => {
        spApiCalls.push({ path: apiPath, inAsUser });
        if (apiPath === faithfulnessMetaFilePath('test_catalog', sampleKey)) {
          return Promise.resolve({ kind: 'ok', text: validSidecar(sampleKey) });
        }
        return Promise.resolve({ kind: 'not_found' });
      },
      logWarn: () => {},
    });

    const summary = await invoke<ReviewSummaryResponse>('GET', '/api/cc/review/summary');
    expect(summary.status).toBe(200);
    expect(summary.body.pendingForViewer).toBe(1);

    const sitting = await invoke<ReviewSittingResponse>('GET', '/api/cc/review/sitting');
    expect(sitting.status).toBe(200);
    expect(sitting.body.items).toHaveLength(1);
    expect(sitting.body.items[0].request).not.toContain('secret_model_token');
    expect(JSON.stringify(sitting.body)).not.toContain('current/pass');
    expect(JSON.stringify(sitting.body)).not.toContain('scrub_terms');

    expect(spSqlAttempts).toBe(0);
    expect(spApiCalls).toHaveLength(2);
    expect(spApiCalls.every((c) => !c.inAsUser)).toBe(true);
  });

  it('S1-1 fail-closed: pre-backfill per-item 404 returns 503 meta_unavailable (no spRunSql fallback), volume-missing 404 hides /summary with 404', async () => {
    const sampleKey = 'h1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const reviewRowInputs = JSON.stringify({
      sample_key: sampleKey,
      queue: 'faithfulness-review',
      repo: 'repo',
      instruction: 'Task body',
      diff: '--- a/a.py\n+++ b/a.py\n@@ -1 +1,2 @@\n+x = 1\n',
      queued_at: '2026-12-12T06:54:00Z',
    });
    const runSql = (stmt: string) => {
      if (stmt.includes('is_account_group_member')) return Promise.resolve([['alice@example.invalid', 'true']]);
      if (stmt.includes('faithfulness_review')) {
        return Promise.resolve([['rec_1', reviewRowInputs, null, null, '2026-12-12T06:54:00Z']]);
      }
      return Promise.resolve([]);
    };

    // Case A: Volume exists, backfill hasn't written item JSON yet (per-item 404) -> 503 meta_unavailable
    const appPreBackfill = createMockApp();
    registerReviewRoutes(appPreBackfill.app, passthroughAsUser, TEST_ENV, {
      now: () => Date.parse('2026-12-12T07:00:00Z'),
      runSql,
      spReadMetaFile: () => Promise.resolve({ kind: 'not_found', volumeMissing: false }),
      logWarn: () => {},
    });
    const preSummary = await appPreBackfill.invoke<{ reason?: string }>('GET', '/api/cc/review/summary');
    expect(preSummary.status).toBe(503);
    expect(preSummary.body.reason).toBe('meta_unavailable');
    const preSitting = await appPreBackfill.invoke<{ reason?: string }>('GET', '/api/cc/review/sitting');
    expect(preSitting.status).toBe(503);
    expect(preSitting.body.reason).toBe('meta_unavailable');

    // Case B: Volume itself does not exist yet -> 404 on /summary, 503 on /sitting
    const appNoVolume = createMockApp();
    registerReviewRoutes(appNoVolume.app, passthroughAsUser, TEST_ENV, {
      now: () => Date.parse('2026-12-12T07:00:00Z'),
      runSql,
      spReadMetaFile: () => Promise.resolve({ kind: 'not_found', volumeMissing: true }),
      logWarn: () => {},
    });
    const noVolSummary = await appNoVolume.invoke('GET', '/api/cc/review/summary');
    expect(noVolSummary.status).toBe(404);
    const noVolSitting = await appNoVolume.invoke<{ reason?: string }>('GET', '/api/cc/review/sitting');
    expect(noVolSitting.status).toBe(503);
    expect(noVolSitting.body.reason).toBe('meta_unavailable');
  });

  it('S1-1 strict §2/§3/§6 validation: refuses bad paths, unknown keys, wrong schema_version, sample_key swap, bad scrub_terms, oversize > 256 KiB, and bounds concurrency <= 8', async () => {
    // 1. Path-safety validation (never interpolates traversal or special chars)
    expect(faithfulnessMetaFilePath('test_catalog', 'h1_0123456789abcdef0123456789abcdef')).toBe(
      '/api/2.0/fs/files/Volumes/test_catalog/cap_evals/faithfulness_meta/v1/items/h1_0123456789abcdef0123456789abcdef.json'
    );
    for (const bad of ['../secret', 'a/b', 'a\\b', 'a%2fb', 'has space', 'bad\nkey', '', 'a'.repeat(129)]) {
      expect(faithfulnessMetaFilePath('test_catalog', bad), `bad key ${JSON.stringify(bad)}`).toBeNull();
    }

    // 2. Strict 5-key allowlist & field types
    const k = 'h1_0123456789abcdef0123456789abcdef';
    expect(parseItemMetaSidecarJson(validSidecar(k), k)).toEqual({
      cell: 'curr_pass',
      terms: ['secret_model_token'],
    });
    const badPayloads: Array<[string, string]> = [
      ['invalid-json', '{not json'],
      ['non-object', '[]'],
      ['extra-key-arm', validSidecar(k, { arm: 'candidate' })],
      ['extra-key-model', validSidecar(k, { model: 'opus' })],
      ['extra-key-reward', validSidecar(k, { reward: 1 })],
      ['wrong-schema-version-2', validSidecar(k, { schema_version: 2 })],
      ['wrong-schema-version-str', validSidecar(k, { schema_version: '1' })],
      ['sample-key-mismatch', validSidecar('h1_ffffffffffffffffffffffffffffffff')],
      ['non-string-scrub-term', validSidecar(k, { scrub_terms: ['ok', 42] })],
      ['empty-scrub-term', validSidecar(k, { scrub_terms: [''] })],
      ['whitespace-scrub-term', validSidecar(k, { scrub_terms: ['ok', '   '] })],
      ['non-array-scrub-terms', validSidecar(k, { scrub_terms: 'not-array' })],
      ['blank-cell', validSidecar(k, { cell: '' })],
      ['whitespace-cell', validSidecar(k, { cell: '   ' })],
      ['missing-created-at', validSidecar(k, { created_at: '' })],
      ['oversize-json', validSidecar(k, { scrub_terms: ['x'.repeat(FAITHFULNESS_META_MAX_BYTES + 16)] })],
    ];
    for (const [label, payload] of badPayloads) {
      expect(parseItemMetaSidecarJson(payload, k), `bad payload ${label}`).toBeNull();
    }

    // 3. Direct HTTP reader tests (URL, orgId, auth header, 404 file vs volume missing, 403 error, Content-Length & streamed oversize)
    const seenRequests: Array<{ url: string; auth: string | null; org: string | null }> = [];
    let bigHeaderBodyCancelled = false;
    const reader = createSpVolumeMetaFileReader({
      workspaceUrl: 'https://example.cloud.databricks.com/',
      orgId: '1234567890123456',
      authenticate: (h) => {
        h.set('Authorization', 'Bearer sp-test-token');
      },
      fetchImpl: ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const h = new Headers(init?.headers);
        seenRequests.push({ url, auth: h.get('Authorization'), org: h.get('X-Databricks-Org-Id') });
        if (url.endsWith('/ok_item.json')) {
          return Promise.resolve(new Response(validSidecar('ok_item'), { status: 200 }));
        }
        if (url.endsWith('/file_404.json')) {
          return Promise.resolve(
            new Response(JSON.stringify({ error_code: 'NOT_FOUND', message: 'File not found' }), { status: 404 })
          );
        }
        if (url.endsWith('/vol_404.json')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                error_code: 'RESOURCE_DOES_NOT_EXIST',
                message: "Volume 'test_catalog.cap_evals.faithfulness_meta' does not exist.",
              }),
              { status: 404 }
            )
          );
        }
        if (url.endsWith('/err_403.json')) {
          return Promise.resolve(new Response('PERMISSION_DENIED', { status: 403 }));
        }
        if (url.endsWith('/big_header.json')) {
          const stream = new ReadableStream<Uint8Array>({
            cancel() {
              bigHeaderBodyCancelled = true;
            },
          });
          return Promise.resolve(
            new Response(stream, {
              status: 200,
              headers: { 'content-length': String(FAITHFULNESS_META_MAX_BYTES + 1) },
            })
          );
        }
        if (url.endsWith('/big_stream.json')) {
          const bigChunk = new Uint8Array(FAITHFULNESS_META_MAX_BYTES + 10);
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bigChunk);
              controller.close();
            },
          });
          return Promise.resolve(new Response(stream, { status: 200 }));
        }
        return Promise.resolve(new Response('not found', { status: 404 }));
      }) as typeof fetch,
    });

    expect(await reader(faithfulnessMetaFilePath('test_catalog', 'ok_item')!)).toEqual({
      kind: 'ok',
      text: validSidecar('ok_item'),
    });
    expect(seenRequests[0]).toEqual({
      url: 'https://example.cloud.databricks.com/api/2.0/fs/files/Volumes/test_catalog/cap_evals/faithfulness_meta/v1/items/ok_item.json',
      auth: 'Bearer sp-test-token',
      org: '1234567890123456',
    });
    expect(await reader(faithfulnessMetaFilePath('test_catalog', 'file_404')!)).toMatchObject({
      kind: 'not_found',
      volumeMissing: false,
    });
    expect(await reader(faithfulnessMetaFilePath('test_catalog', 'vol_404')!)).toMatchObject({
      kind: 'not_found',
      volumeMissing: true,
    });
    expect(await reader(faithfulnessMetaFilePath('test_catalog', 'err_403')!)).toMatchObject({
      kind: 'error',
      status: 403,
    });
    expect(await reader(faithfulnessMetaFilePath('test_catalog', 'big_header')!)).toMatchObject({ kind: 'oversize' });
    expect(bigHeaderBodyCancelled).toBe(true);
    expect(await reader(faithfulnessMetaFilePath('test_catalog', 'big_stream')!)).toMatchObject({ kind: 'oversize' });

    // 4. Bounded concurrency <= 8 + invalid sample_key makes 0 Files API calls
    let inFlight = 0;
    let peakInFlight = 0;
    const requestedPaths: string[] = [];
    const manyRows = Array.from({ length: 20 }, (_, i) => [
      `rec_${i}`,
      JSON.stringify({
        sample_key: i === 0 ? '../traversal_attempt' : `h1_${String(i).padStart(32, '0')}`,
        queue: 'faithfulness-review',
        repo: 'repo',
        instruction: `Task ${i}`,
        diff: '--- a/a.py\n+++ b/a.py\n@@ -1 +1,2 @@\n+pass\n',
        queued_at: '2026-12-12T06:54:00Z',
      }),
      null,
      null,
      '2026-12-12T06:54:00Z',
    ]);
    const concApp = createMockApp();
    registerReviewRoutes(concApp.app, passthroughAsUser, TEST_ENV, {
      now: () => Date.parse('2026-12-12T07:00:00Z'),
      runSql: (stmt) => {
        if (stmt.includes('is_account_group_member')) return Promise.resolve([['alice@example.invalid', 'true']]);
        if (stmt.includes('faithfulness_review')) return Promise.resolve(manyRows);
        return Promise.resolve([]);
      },
      spReadMetaFile: async (apiPath) => {
        requestedPaths.push(apiPath);
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        const m = /\/([^/]+)\.json$/.exec(apiPath);
        const key = m ? m[1] : '';
        return { kind: 'ok', text: validSidecar(key) };
      },
      logWarn: () => {},
    });
    const concSummary = await concApp.invoke<ReviewSummaryResponse>('GET', '/api/cc/review/summary');
    expect(concSummary.status).toBe(200);
    expect(concSummary.body.pendingForViewer).toBe(19);
    expect(requestedPaths).toHaveLength(19);
    expect(requestedPaths.some((p) => p.includes('traversal'))).toBe(false);
    expect(peakInFlight).toBeLessThanOrEqual(8);
    expect(peakInFlight).toBeGreaterThan(1);
  });
});
