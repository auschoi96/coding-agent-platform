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
  type ReviewSittingResponse,
  type ReviewSummaryResponse,
} from '../shared/review-types';
import type { AsUser } from './install-record';
import { kitEnv, type KitEnv } from './kit';
import {
  computeGraderAgreement,
  computeReviewEstimate,
  projectBlindReviewItem,
  registerReviewRoutes,
  type InternalReviewItem,
} from './review';
import { InMemoryReviewStore } from './review/in-memory-store';
import {
  AGENT_SIGNATURE_REMOVED,
  SETUP_DETAIL_REMOVED,
  isHarnessConfigPath,
  lintQuestionPrompt,
  scrubBlindPatch,
  scrubBlindText,
} from './review/redact';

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
  ...kitEnv({ CAP_CATALOG: 'test_catalog', CAP_KIT_FOLDER: '/Workspace/kit', CAP_BUNDLE_TARGET: 'kit' }),
  warehouse: 'wh_test_123',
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
  it('server.ts and server/review.ts NEVER reference InMemoryReviewStore or synthetic fixture seeds', () => {
    const serverTs = fs.readFileSync(path.resolve(__dirname, 'server.ts'), 'utf8');
    const reviewTs = fs.readFileSync(path.resolve(__dirname, 'review.ts'), 'utf8');

    expect(serverTs).toContain('registerReviewRoutes(app, asUser, { ...env, warehouse })');
    expect(serverTs).not.toContain('InMemoryReviewStore');
    expect(serverTs).not.toContain('buildDefaultFixtureData');

    expect(reviewTs).not.toContain('InMemoryReviewStore');
    expect(reviewTs).not.toContain('buildDefaultFixtureData');
    expect(reviewTs).toContain('new OboSqlReviewStore');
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
        if (stmt === 'SELECT current_user()') return Promise.resolve([['alice@example.invalid']]);
        return Promise.reject(
          new Error('TABLE_OR_VIEW_NOT_FOUND: test_catalog.cap_evals.faithfulness_answers cannot be found')
        );
      },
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

    // Legacy binary values rejected with 400
    const badBinary = await invoke('POST', '/api/cc/review/answer', {
      body: { sittingId: sitting.sittingId, itemId: item.itemId, value: 'yes', secondsOnItem: 10 },
    });
    expect(badBinary.status).toBe(400);

    // HTTP 400 when reasons sent with as_is or unsure
    const badAsIsReasons = await invoke('POST', '/api/cc/review/answer', {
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
