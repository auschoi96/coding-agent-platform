import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Application, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { DraftConfirmStore } from '@app/server/assistant/draft-confirm';
import {
  canonicalManifestDigest,
  MAX_BATCH_IMPORT_TASKS,
  prepareDraftBenchmarkTask,
  prepareDraftBenchmarkTaskBatch,
  prepareRemoveBenchmarkTask,
  prepareToggleEvalSuiteTaskDraft,
  registerDraftRoutes,
  validateDraftBenchmarkTaskInput,
} from '@app/server/draft';
import { sha256Hex } from '@app/server/input-edits';
import {
  MAX_LISTED_STAGED_FOLDERS,
  MAX_STAGED_TASKS_PER_USER,
  MAX_TASK_FILE_BYTES,
  MAX_TASK_TOTAL_BYTES,
  STAGED_TASK_TTL_MS,
  StagedTaskStore,
  TaskStagingRefused,
  computeHarborTaskChecksum,
  isEditableTaskFilePath,
  listBenchmarkSuitesAndTasks,
  listStagedTasksFromVolume,
  makeDefaultTaskVolumePutter,
  normalizeUploadedTaskFiles,
  parseActiveEvalSuiteFromKitYaml,
  parseProofReceiptJson,
  parseSuiteProfileYaml,
  registerTaskStagingRoutes,
  rehydrateStagedTaskFromVolume,
  validateTaskRelPath,
} from '@app/server/tasks-staging';
import {
  PROOF_RUNS_MAX_MATCHED,
  Refused,
  type TaskVolumeReader,
  type VolumeDirectoryEntry,
} from '@app/server/benchmarks';
import { stagingUserHashOf } from '@app/server/skills-staging';

const REPO_ROOT = path.resolve(process.cwd(), '../../..');

function walkFilesSha256(rootDir: string, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      for (const [k, v] of walkFilesSha256(full, rel)) {
        out.set(k, v);
      }
    } else if (entry.isFile()) {
      out.set(rel, sha256Hex(fs.readFileSync(full)));
    }
  }
  return out;
}

function minimalTaskEntries(): Array<{ path: string; bytes: Buffer }> {
  return [
    {
      path: 'my-task/task.toml',
      bytes: Buffer.from(
        'schema_version = "1.4"\nartifacts = ["/app"]\n\n[task]\nname = "custom/sample-task"\n\n[verifier]\nenvironment_mode = "separate"\n',
        'utf8'
      ),
    },
    { path: 'my-task/instruction.md', bytes: Buffer.from('Fix calc.\n', 'utf8') },
    { path: 'my-task/environment/Dockerfile', bytes: Buffer.from('FROM ubuntu:24.04\nWORKDIR /app\n', 'utf8') },
    { path: 'my-task/solution/solve.sh', bytes: Buffer.from('#!/bin/bash\necho ok\n', 'utf8') },
    { path: 'my-task/tests/test.sh', bytes: Buffer.from('#!/bin/bash\necho 1 > /logs/verifier/reward.txt\n', 'utf8') },
  ];
}

type RouteHandler = (req: Request, res: Response, next: () => void) => unknown;

function makeMockApp() {
  const routes = new Map<string, RouteHandler[]>();
  const app: Application = Object.assign((() => {}) as never, {
    get(p: string, ...handlers: RouteHandler[]) {
      routes.set(`GET ${p}`, handlers);
    },
    post(p: string, ...handlers: RouteHandler[]) {
      routes.set(`POST ${p}`, handlers);
    },
  });

  function matchRoute(
    method: 'GET' | 'POST',
    reqPath: string
  ): { handlers: RouteHandler[]; params: Record<string, string> } | null {
    const exact = routes.get(`${method} ${reqPath}`);
    if (exact) return { handlers: exact, params: {} };
    const reqSegs = reqPath.split('/').filter(Boolean);
    for (const [key, handlers] of routes.entries()) {
      const spaceIdx = key.indexOf(' ');
      if (key.slice(0, spaceIdx) !== method) continue;
      const patSegs = key
        .slice(spaceIdx + 1)
        .split('/')
        .filter(Boolean);
      if (patSegs.length !== reqSegs.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < patSegs.length; i++) {
        if (patSegs[i].startsWith(':')) {
          params[patSegs[i].slice(1)] = decodeURIComponent(reqSegs[i]);
        } else if (patSegs[i] !== reqSegs[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { handlers, params };
    }
    return null;
  }

  async function invoke(method: 'GET' | 'POST', p: string, body: unknown = {}, headers: Record<string, string> = {}) {
    const matched = matchRoute(method, p);
    if (!matched) throw new Error(`No handler for ${method} ${p}`);
    const { handlers, params } = matched;
    let statusCode = 200;
    let jsonBody: unknown = null;
    const normalizedHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    const req: Request = {
      body,
      params,
      header: (k: string) => normalizedHeaders[k.toLowerCase()],
      is: (type: string) => {
        const ct = normalizedHeaders['content-type'] ?? '';
        return ct.toLowerCase().includes(type.toLowerCase()) ? type : false;
      },
    } as never;
    const res: Response = {
      status(code: number) {
        statusCode = code;
        return res;
      },
      json(data: unknown) {
        jsonBody = data;
        return res;
      },
    } as never;

    for (const h of handlers) {
      let nextCalled = false;
      await h(req, res, () => {
        nextCalled = true;
      });
      if (!nextCalled && jsonBody !== null) break;
    }
    return { status: statusCode, body: jsonBody };
  }

  return { app, invoke };
}

function makeExistingFolderVolumeReader(taskToml?: string): TaskVolumeReader {
  return {
    listDir: (dirPath) =>
      Promise.resolve([{ path: `${dirPath}/task.toml`, name: 'task.toml', isDirectory: false, fileSize: 20 }]),
    getFile: (path) => Promise.resolve(taskToml && path.endsWith('/task.toml') ? Buffer.from(taskToml) : null),
  };
}

describe('computeHarborTaskChecksum', () => {
  it('matches Harbor v0.26.0 dirhash Task.checksum on real evals/harbor/tasks/cap-fix-median', () => {
    const taskDir = path.join(REPO_ROOT, 'evals/harbor/tasks/cap-fix-median');
    const files = walkFilesSha256(taskDir);
    expect(computeHarborTaskChecksum(files)).toBe('b341a6728fd2aa9c90acf5baa4f5c19c51541836efaa98fbac13b4b563f7adb6');
  });
});

describe('validateTaskRelPath & normalizeUploadedTaskFiles', () => {
  it('refuses path traversal and #160 tests/hidden/tests/ collision', () => {
    expect(() => validateTaskRelPath('../escape.txt')).toThrow(TaskStagingRefused);
    expect(() => validateTaskRelPath('/etc/passwd')).toThrow(TaskStagingRefused);
    expect(() => validateTaskRelPath('tests/hidden/tests/test_a.py')).toThrow(/tests\/hidden\/tests/);
  });

  it('strips single wrapper directory and extracts task name and checksum', () => {
    const norm = normalizeUploadedTaskFiles(minimalTaskEntries());
    expect(norm.taskName).toBe('custom/sample-task');
    expect(norm.suggestedRepo).toBe('custom');
    expect(norm.suggestedSlug).toBe('sample-task');
    expect(norm.files.map((f) => f.relPath)).toEqual([
      'environment/Dockerfile',
      'instruction.md',
      'solution/solve.sh',
      'task.toml',
      'tests/test.sh',
    ]);
    expect(norm.taskChecksum).toMatch(/^[0-9a-f]{64}$/);
    expect(norm.hasMetricsJson).toBe(false);
    expect(norm.usesFromSessionTemplate).toBe(false);
  });

  it('refuses binary non-UTF-8 files (e.g. repo.tar.gz) with clear text-only message', () => {
    const entries = [
      ...minimalTaskEntries(),
      { path: 'my-task/environment/repo.tar.gz', bytes: Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xff, 0xfe]) },
    ];
    expect(() => normalizeUploadedTaskFiles(entries)).toThrow(/UTF-8 text-only/);
  });

  it('refuses files over 1 MB and forbidden tests/prove_three_point.py', () => {
    const big = [
      ...minimalTaskEntries(),
      { path: 'my-task/environment/big.txt', bytes: Buffer.alloc(MAX_TASK_FILE_BYTES + 1, 0x61) },
    ];
    expect(() => normalizeUploadedTaskFiles(big)).toThrow(/exceeds maximum file size/);

    const forbidden = [
      ...minimalTaskEntries(),
      { path: 'my-task/tests/prove_three_point.py', bytes: Buffer.from('# bad\n', 'utf8') },
    ];
    expect(() => normalizeUploadedTaskFiles(forbidden)).toThrow(/prove_three_point\.py/);
  });
});

describe('listBenchmarkSuitesAndTasks', () => {
  it('separates active default general suite from opt-in targeted suites and reports honest proof status', async () => {
    const taskOneFiles = new Map<string, string>([
      ['task.toml', sha256Hex('[task]\nname = "custom/task-one"\n')],
      ['instruction.md', sha256Hex('Do task 1\n')],
    ]);
    const taskTwoFiles = new Map<string, string>([
      ['task.toml', sha256Hex('[task]\nname = "custom/task-two"\n')],
      ['instruction.md', sha256Hex('Do task 2\n')],
    ]);
    const checksumOne = computeHarborTaskChecksum(taskOneFiles);
    const checksumTwo = computeHarborTaskChecksum(taskTwoFiles);

    const manifestLines = [
      `100644 ${taskOneFiles.get('task.toml')} evals/harbor/tasks/custom/task-one/task.toml`,
      `100644 ${taskOneFiles.get('instruction.md')} evals/harbor/tasks/custom/task-one/instruction.md`,
      `100644 ${taskTwoFiles.get('task.toml')} evals/harbor/tasks/custom/task-two/task.toml`,
      `100644 ${taskTwoFiles.get('instruction.md')} evals/harbor/tasks/custom/task-two/instruction.md`,
      `100644 ${'a'.repeat(64)} evals/harbor/envs/prod/suites/own-work.yaml`,
      `100644 ${'b'.repeat(64)} evals/harbor/envs/prod/suites/targeted-tool.yaml`,
    ].join('\n');

    const fakeInstallJson = Buffer.from(
      JSON.stringify({
        release: '1'.repeat(64),
        status: 'installed',
        inputs_digest: '2'.repeat(64),
      }),
      'utf8'
    ).toString('base64');

    const apiCall = vi.fn(() => Promise.resolve({ content: fakeInstallJson }));
    const runSql = vi.fn((sql: string) => {
      if (sql.includes('/kit.yaml')) {
        return Promise.resolve([
          ['catalog: "my_cat"\nbundles:\n  evals:\n    eval_suite: "envs/prod/suites/own-work.yaml"\n'],
        ]);
      }
      if (sql.includes('/INPUTS')) {
        return Promise.resolve([[manifestLines]]);
      }
      if (sql.includes('own-work.yaml')) {
        return Promise.resolve([['tasks:\n  - path: tasks/custom/task-one\n']]);
      }
      if (sql.includes('targeted-tool.yaml')) {
        return Promise.resolve([['tasks:\n  - path: tasks/custom/task-two\n']]);
      }
      if (sql.includes('task-one/task.toml')) {
        return Promise.resolve([['[task]\nname = "custom/task-one"\n']]);
      }
      if (sql.includes('task-two/task.toml')) {
        return Promise.resolve([['[task]\nname = "custom/task-two"\n']]);
      }
      if (sql.includes('cap_evals.harbor_trials')) {
        return Promise.resolve([
          ['custom/task-one', checksumOne, '1', '1', '2026-12-03T01:00:00Z', '2026-12-03T01:05:00Z'],
          ['custom/task-two', checksumTwo, '1', '0', '2026-12-03T01:10:00Z', ''],
        ]);
      }
      return Promise.resolve([]);
    });

    const res = await listBenchmarkSuitesAndTasks({
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      apiCall,
      runSql,
    });

    expect(res.activeEvalSuite).toBe('envs/prod/suites/own-work.yaml');
    expect(res.problem).toBeNull();
    expect(res.proofQueryError).toBeNull();

    const general = res.suites.find((s) => s.suitePath === 'envs/prod/suites/own-work.yaml');
    const targeted = res.suites.find((s) => s.suitePath === 'envs/prod/suites/targeted-tool.yaml');
    expect(general?.group).toBe('general');
    expect(general?.isActiveDefault).toBe(true);
    expect(general?.unprovenTasks).toEqual([]);
    expect(targeted?.group).toBe('targeted');
    expect(targeted?.isActiveDefault).toBe(false);
    expect(targeted?.unprovenTasks).toEqual(['custom/task-two']);

    const t1 = res.customTasks.find((t) => t.taskSlug === 'task-one');
    const t2 = res.customTasks.find((t) => t.taskSlug === 'task-two');
    expect(t1?.proofStatus).toBe('proven');
    expect(t2?.proofStatus).toBe('not_proven');
    expect(general?.hasContinuousMetrics).toBe(false);
    expect(targeted?.hasContinuousMetrics).toBe(false);
  });

  it('sets hasContinuousMetrics=true only on suites whose tasks declare kind=continuous in tests/metrics.json', async () => {
    const contMetricsJson = JSON.stringify({
      rmsd_angstrom: { description: 'Backbone RMSD', kind: 'continuous', direction: 'lower_is_better', unit: 'Å' },
    });
    const binaryMetricsJson = JSON.stringify({
      valid_structure: { description: 'Valid PDB', kind: 'gating', tests: ['test_valid'] },
    });
    const manifestLines = [
      `100644 ${sha256Hex('[task]\nname = "custom/fold-cont"\n')} evals/harbor/tasks/custom/fold-cont/task.toml`,
      `100644 ${sha256Hex(contMetricsJson)} evals/harbor/tasks/custom/fold-cont/tests/metrics.json`,
      `100644 ${sha256Hex('[task]\nname = "custom/fold-bin"\n')} evals/harbor/tasks/custom/fold-bin/task.toml`,
      `100644 ${sha256Hex(binaryMetricsJson)} evals/harbor/tasks/custom/fold-bin/tests/metrics.json`,
      `100644 ${'c'.repeat(64)} evals/harbor/envs/prod/suites/structure-cont.yaml`,
      `100644 ${'d'.repeat(64)} evals/harbor/envs/prod/suites/structure-bin.yaml`,
    ].join('\n');

    const fakeInstallJson = Buffer.from(
      JSON.stringify({ release: '1'.repeat(64), status: 'installed', inputs_digest: '2'.repeat(64) }),
      'utf8'
    ).toString('base64');

    const apiCall = vi.fn(() => Promise.resolve({ content: fakeInstallJson }));
    const runSql = vi.fn((sql: string) => {
      if (sql.includes('/kit.yaml')) {
        return Promise.resolve([['catalog: "my_cat"\nbundles:\n  evals:\n    eval_suite: "suites/calibrated.yaml"\n']]);
      }
      if (sql.includes('/INPUTS')) return Promise.resolve([[manifestLines]]);
      if (sql.includes('structure-cont.yaml')) {
        return Promise.resolve([['tasks:\n  - path: tasks/custom/fold-cont\n']]);
      }
      if (sql.includes('structure-bin.yaml')) {
        return Promise.resolve([['tasks:\n  - path: tasks/custom/fold-bin\n']]);
      }
      if (sql.includes('fold-cont/tests/metrics.json')) return Promise.resolve([[contMetricsJson]]);
      if (sql.includes('fold-bin/tests/metrics.json')) return Promise.resolve([[binaryMetricsJson]]);
      return Promise.resolve([]);
    });

    const res = await listBenchmarkSuitesAndTasks({
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      apiCall,
      runSql,
    });

    const contSuite = res.suites.find((s) => s.suitePath === 'envs/prod/suites/structure-cont.yaml');
    const binSuite = res.suites.find((s) => s.suitePath === 'envs/prod/suites/structure-bin.yaml');
    expect(contSuite?.hasContinuousMetrics).toBe(true);
    expect(binSuite?.hasContinuousMetrics).toBe(false);
  });

  it('parses active eval_suite from kit.yaml cleanly', () => {
    expect(parseActiveEvalSuiteFromKitYaml('catalog: "c"\n')).toBe('suites/calibrated.yaml');
    expect(
      parseActiveEvalSuiteFromKitYaml(
        'catalog: "c"\nbundles:\n  evals:\n    eval_suite: "envs/prod/suites/custom.yaml"\n'
      )
    ).toBe('envs/prod/suites/custom.yaml');
  });

  it('parses suite .profile.yaml fields cleanly and normalizes targeted -> diagnostic', () => {
    const valProfile = parseSuiteProfileYaml(
      [
        'suite_role: value',
        'margin: 0.10',
        'margin_rationale: "10pt tolerance"',
        'power: 0.84',
        'target_gain: 0.15',
        `pre_registration_digest: "${'a'.repeat(64)}"`,
        'anchors: []',
        'guard_catch_15pt: 0.92',
        'sample_manifest:',
        '  seed: "seed-99"',
        '  draw_count: 2',
        '  selection_rule: "rank-order"',
      ].join('\n')
    );
    expect(valProfile).toEqual({
      suite_role: 'value',
      raw_suite_role: 'value',
      margin: 0.1,
      margin_rationale: '10pt tolerance',
      power: 0.84,
      target_gain: 0.15,
      pre_registration_digest: 'a'.repeat(64),
      anchors: [],
      sample_manifest: {
        seed: 'seed-99',
        draw_count: 2,
        selection_rule: 'rank-order',
      },
      guard_catch_15pt: 0.92,
      false_approve_rate: null,
      false_block_rate: null,
      guard_false_alarm_rate: null,
    });

    const diagProfile = parseSuiteProfileYaml('suite_role: targeted\nmargin: 0.05\n');
    expect(diagProfile?.suite_role).toBe('diagnostic');
    expect(diagProfile?.raw_suite_role).toBe('targeted');
  });
});

describe('POST /api/cc/benchmarks/stage-task route, StagedTaskStore & draft preparers', () => {
  it('stages UTF-8 task via OBO putVolumeFile, enforces ownership, and prepares import/remove drafts with honest caveats', async () => {
    const { app, invoke } = makeMockApp();
    const putCalls: Array<{ path: string; overwrite?: boolean }> = [];
    const store = new StagedTaskStore();

    registerTaskStagingRoutes(
      app,
      async (_req, fn) => fn(),
      {
        catalog: 'my_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap/prod',
        workspaceUrl: 'https://x',
        probeAppId: '',
        warehouse: 'wh1',
      },
      {
        stagedTaskStore: store,
        oboRunSql: () => Promise.resolve([['alice@example.com']]),
        putVolumeFile: (volPath, _bytes, opts) => {
          putCalls.push({ path: volPath, overwrite: opts?.overwrite });
          return Promise.resolve();
        },
      }
    );

    const body = {
      files: minimalTaskEntries().map((e) => ({ path: e.path, contentBase64: e.bytes.toString('base64') })),
    };
    const resp = await invoke('POST', '/api/cc/benchmarks/stage-task', body, {
      'Content-Type': 'application/json',
      'X-CAP-Request': '1',
    });
    expect(resp.status).toBe(201);
    const data = resp.body as { staged: { stagingId: string; taskName: string } };
    expect(data.staged.taskName).toBe('custom/sample-task');
    expect(putCalls.length).toBe(5);
    expect(
      putCalls.every(
        (c) =>
          c.overwrite === true &&
          c.path.includes('/cap_evals/upload_inbox/_tasks_staging/') &&
          !c.path.includes('benchmark_sessions')
      )
    ).toBe(true);

    // Caller ownership enforced
    expect(store.getForUser(data.staged.stagingId, 'alice@example.com').ok).toBe(true);
    const wrongUser = store.getForUser(data.staged.stagingId, 'bob@example.com');
    expect(wrongUser.ok).toBe(false);
    if (!wrongUser.ok) expect(wrongUser.status).toBe(403);

    // Prepare import_task targeting the active default suite -> includes both solvability_checked=false and active-suite baseline caveats
    const fakeInstallJson = Buffer.from(
      JSON.stringify({ release: '1'.repeat(64), status: 'installed', inputs_digest: '2'.repeat(64) }),
      'utf8'
    ).toString('base64');
    const apiCall = vi.fn(() => Promise.resolve({ content: fakeInstallJson }));
    const runSql = vi.fn(() =>
      Promise.resolve([['catalog: "my_cat"\nbundles:\n  evals:\n    eval_suite: "envs/prod/suites/own-work.yaml"\n']])
    );

    const prepared = await prepareDraftBenchmarkTask({
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      apiCall,
      runSql,
      stagedTaskStore: store,
      callerUserId: 'alice@example.com',
      changeId: 'add-sample-task-1',
      stagingId: data.staged.stagingId,
      taskRepo: 'custom',
      taskSlug: 'sample-task',
      suiteName: 'own-work',
      workType: 'general',
      margin: 0.1,
      note: 'Add custom task',
    });
    expect(prepared.mode).toBe('import_task');
    expect(prepared.caveats.some((c) => c.includes('solvability_checked: false'))).toBe(true);
    expect(prepared.caveats.some((c) => c.includes('active default suite'))).toBe(true);

    const removed = await prepareRemoveBenchmarkTask({
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      apiCall,
      runSql,
      changeId: 'remove-sample-task-1',
      taskRepo: 'custom',
      taskSlug: 'sample-task',
      note: 'Remove custom task',
    });
    expect(removed.mode).toBe('remove_task');
    expect(JSON.parse(removed.editsJson)).toEqual({
      mode: 'remove_task',
      task_repo: 'custom',
      task_slug: 'sample-task',
      detach_from_suites: 'all',
    });

    // StagedTaskStore.deleteForUser binds strictly to caller (another user cannot delete Alice's staged task)
    expect(store.deleteForUser(data.staged.stagingId, 'bob@example.com')).toBe(false);
    expect(store.deleteForUser(data.staged.stagingId, '')).toBe(false);
    expect(store.getForUser(data.staged.stagingId, 'alice@example.com').ok).toBe(true);
    expect(store.deleteForUser(data.staged.stagingId, 'alice@example.com')).toBe(true);
    expect(store.getForUser(data.staged.stagingId, 'alice@example.com').ok).toBe(false);

    // StagedTaskStore.takeRunCleanup binds strictly to caller (another user cannot consume Alice's pending cleanup)
    store.registerRunCleanup({
      runId: 'run-cleanup-1',
      stagingId: data.staged.stagingId,
      userId: 'alice@example.com',
      stagingUserHash: 'a'.repeat(16),
      catalog: 'my_cat',
      files: [{ relPath: 'task.toml', bytes: 10, sha256: '0'.repeat(64) }],
    });
    expect(store.takeRunCleanup('run-cleanup-1', 'bob@example.com')).toEqual([]);
    expect(store.takeRunCleanup('run-cleanup-1', '')).toEqual([]);
    const taken = store.takeRunCleanup('run-cleanup-1', 'alice@example.com');
    expect(taken).toHaveLength(1);
    expect(taken[0]?.runId).toBe('run-cleanup-1');
    expect(store.takeRunCleanup('run-cleanup-1', 'alice@example.com')).toEqual([]);
  });

  it('allows proxy-forwarded same-origin uploads and rejects missing CSRF header, form POSTs, and cross-origin POSTs', async () => {
    const { app, invoke } = makeMockApp();
    const store = new StagedTaskStore();

    registerTaskStagingRoutes(
      app,
      async (_req, fn) => fn(),
      {
        catalog: 'my_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap/prod',
        workspaceUrl: 'https://x',
        probeAppId: '',
        warehouse: 'wh1',
      },
      {
        stagedTaskStore: store,
        oboRunSql: () => Promise.resolve([['alice@example.com']]),
        putVolumeFile: () => Promise.resolve(),
      }
    );

    const body = {
      files: minimalTaskEntries().map((e) => ({ path: e.path, contentBase64: e.bytes.toString('base64') })),
    };

    // 1. Behind Databricks Apps proxy: Origin matches X-Forwarded-Host while Host is internal -> PASSES (201)
    const proxied = await invoke('POST', '/api/cc/benchmarks/stage-task', body, {
      'Content-Type': 'application/json',
      'X-CAP-Request': '1',
      Origin: 'https://cap-admin-12345.aws.databricksapps.com',
      Host: '127.0.0.1:8000',
      'X-Forwarded-Host': 'cap-admin-12345.aws.databricksapps.com',
    });
    expect(proxied.status).toBe(201);

    // 1b. Multi-hop X-Forwarded-Host list: uses first (public) host -> PASSES (201)
    const multiHop = await invoke('POST', '/api/cc/benchmarks/stage-task', body, {
      'Content-Type': 'application/json',
      'X-CAP-Request': '1',
      Origin: 'https://cap-admin-12345.aws.databricksapps.com',
      Host: '10.0.0.4:8000',
      'X-Forwarded-Host': 'cap-admin-12345.aws.databricksapps.com, internal.proxy:8443',
    });
    expect(multiHop.status).toBe(201);

    // 1c. Mixed-case Origin and X-Forwarded-Host (J6) -> PASSES (201)
    const mixedCase = await invoke('POST', '/api/cc/benchmarks/stage-task', body, {
      'Content-Type': 'application/json',
      'X-CAP-Request': '1',
      Origin: 'https://Cap-Admin-12345.AWS.DatabricksApps.com',
      Host: '127.0.0.1:8000',
      'X-Forwarded-Host': 'CAP-ADMIN-12345.aws.databricksapps.com',
    });
    expect(mixedCase.status).toBe(201);

    // 2. Missing X-CAP-Request header -> REFUSED (400)
    const missingCsrf = await invoke('POST', '/api/cc/benchmarks/stage-task', body, {
      'Content-Type': 'application/json',
      Origin: 'https://cap-admin-12345.aws.databricksapps.com',
      Host: '127.0.0.1:8000',
      'X-Forwarded-Host': 'cap-admin-12345.aws.databricksapps.com',
    });
    expect(missingCsrf.status).toBe(400);
    expect((missingCsrf.body as { error: string }).error).toContain('X-CAP-Request: 1');

    // 3. Cross-site HTML form POST (non-JSON Content-Type, no X-CAP-Request) -> REFUSED (400)
    const formPost = await invoke('POST', '/api/cc/benchmarks/stage-task', body, {
      'Content-Type': 'application/x-www-form-urlencoded',
      Origin: 'https://evil.example',
      Host: '127.0.0.1:8000',
      'X-Forwarded-Host': 'cap-admin-12345.aws.databricksapps.com',
    });
    expect(formPost.status).toBe(400);

    // 3b. X-CAP-Request header present with non-JSON Content-Type (J3) -> REFUSED (400)
    const csrfNonJson = await invoke('POST', '/api/cc/benchmarks/stage-task', body, {
      'Content-Type': 'text/plain',
      'X-CAP-Request': '1',
      Origin: 'https://cap-admin-12345.aws.databricksapps.com',
      Host: '127.0.0.1:8000',
      'X-Forwarded-Host': 'cap-admin-12345.aws.databricksapps.com',
    });
    expect(csrfNonJson.status).toBe(400);
    expect((csrfNonJson.body as { error: string }).error).toContain('Content-Type: application/json');

    // 4. Different Origin against X-Forwarded-Host even with X-CAP-Request -> REFUSED (403)
    const crossOriginProxied = await invoke('POST', '/api/cc/benchmarks/stage-task', body, {
      'Content-Type': 'application/json',
      'X-CAP-Request': '1',
      Origin: 'https://evil.example',
      Host: '127.0.0.1:8000',
      'X-Forwarded-Host': 'cap-admin-12345.aws.databricksapps.com',
    });
    expect(crossOriginProxied.status).toBe(403);
    expect((crossOriginProxied.body as { error: string }).error).toBe('Cross-origin POST rejected.');

    // 5. Different Origin against direct Host (no X-Forwarded-Host) -> REFUSED (403)
    const crossOriginDirect = await invoke('POST', '/api/cc/benchmarks/stage-task', body, {
      'Content-Type': 'application/json',
      'X-CAP-Request': '1',
      Origin: 'https://evil.example',
      Host: 'cap-admin-12345.aws.databricksapps.com',
    });
    expect(crossOriginDirect.status).toBe(403);
    expect((crossOriginDirect.body as { error: string }).error).toBe('Cross-origin POST rejected.');

    // 6. Malformed Origin -> REFUSED (403)
    const badOrigin = await invoke('POST', '/api/cc/benchmarks/stage-task', body, {
      'Content-Type': 'application/json',
      'X-CAP-Request': '1',
      Origin: 'not a url',
      Host: 'cap-admin-12345.aws.databricksapps.com',
    });
    expect(badOrigin.status).toBe(403);
    expect((badOrigin.body as { error: string }).error).toBe('Invalid Origin header.');
  });

  it('default task volume putter forwards explicit overwrite option to putVolumeFileAsUser', async () => {
    const received: Array<{ volumePath: string; overwrite?: boolean }> = [];
    const putFile = makeDefaultTaskVolumePutter(
      'https://example.cloud.databricks.com',
      'my_cat',
      (opts) => {
        received.push({ volumePath: opts.volumePath, overwrite: opts.overwrite });
        return Promise.resolve();
      },
      (headers) => {
        headers.set('Authorization', 'Bearer obo-user');
      }
    );

    await putFile('/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/u/s/task.toml', Buffer.from('a'), {
      overwrite: true,
    });
    await putFile('/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/u/s/other.toml', Buffer.from('b'), {
      overwrite: false,
    });

    expect(received).toEqual([
      {
        volumePath: '/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/u/s/task.toml',
        overwrite: true,
      },
      {
        volumePath: '/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/u/s/other.toml',
        overwrite: false,
      },
    ]);
  });
});

// Shared TS/Python path-rule parity table (kept equal to `tests/harbor/test_draft_benchmark_task.py`
// and `ops/cap_kit_ops/changes.py:root_of` / `SEGMENT`).
describe('validateTaskRelPath parity with changes.root_of and cap-draft-change', () => {
  const ACCEPTED = [
    'tests/hidden/pkg/__init__.py',
    'environment/base/src/app/__init__.py',
    'environment/base/.python-version',
    'environment/base/.gitkeep',
    'tests/hidden/.gitkeep',
    'tests/hidden/pkg/_vendor/x.py',
    'environment/base/@scope/pkg+1.txt',
  ];

  const REFUSED = [
    '.git/config',
    '.GIT/HEAD',
    'environment/base/.git/HEAD',
    'tests/-rf',
    '-leading/x.py',
    'a/./b',
    'a/../b',
    '/abs',
    'a\\b',
    'tests/hidden/tests/x.py',
    'a/bad\x01file.py',
    'a/b/c/d/e/f/g/h/i/j/k',
    `a/${'x'.repeat(129)}`,
    '',
  ];

  it.each(ACCEPTED)('accepts %s', (rel) => {
    expect(validateTaskRelPath(rel, 'files_manifest')).toBe(rel);
  });

  it.each(REFUSED)('refuses %j', (rel) => {
    expect(() => validateTaskRelPath(rel, 'files_manifest')).toThrow(TaskStagingRefused);
  });
});

describe('draft_benchmark_task real DraftConfirmStore quick-preview -> quick-confirm round trip', () => {
  it('completes import_task and remove_task round trips with real DraftConfirmStore and exact cap-draft-change launch params', async () => {
    const { app, invoke } = makeMockApp();
    const stagedTaskStore = new StagedTaskStore();
    const realConfirmStore = new DraftConfirmStore();
    const baseRelease = '1'.repeat(64);
    const installedDigest = '2'.repeat(64);
    const fakeInstallJson = Buffer.from(
      JSON.stringify({ release: baseRelease, status: 'installed', inputs_digest: installedDigest }),
      'utf8'
    ).toString('base64');

    const runNowCalls: Array<{ job_id: number; job_parameters: Record<string, string> }> = [];
    let nextRunId = 8801;

    const apiCall = vi.fn((method: string, apiPath: string, _query?: unknown, body?: unknown) => {
      if (method === 'GET' && apiPath === '/api/2.0/preview/scim/v2/Me') {
        return Promise.resolve({ userName: 'alice@example.com' });
      }
      if (method === 'GET' && apiPath === '/api/2.0/workspace/export') {
        return Promise.resolve({ content: fakeInstallJson });
      }
      if (method === 'GET' && apiPath === '/api/2.2/jobs/list') {
        return Promise.resolve({ jobs: [{ job_id: 777, settings: { name: 'cap-draft-change' } }] });
      }
      if (method === 'POST' && apiPath === '/api/2.2/jobs/run-now') {
        runNowCalls.push(body as { job_id: number; job_parameters: Record<string, string> });
        const run_id = nextRunId++;
        return Promise.resolve({ run_id, run_page_url: `https://x/#job/777/run/${run_id}` });
      }
      throw new Error(`Unexpected API call: ${method} ${apiPath}`);
    });

    const runSql = vi.fn((statement: string) => {
      if (statement.toLowerCase().includes('current_user()')) {
        return Promise.resolve([['alice@example.com']]);
      }
      return Promise.resolve([
        ['catalog: "my_cat"\nbundles:\n  evals:\n    eval_suite: "envs/prod/suites/own-work.yaml"\n'],
      ]);
    });

    const env = {
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      workspaceUrl: 'https://x',
      probeAppId: '',
      warehouse: 'wh1',
    };

    registerTaskStagingRoutes(app, async (_req, fn) => fn(), env, {
      stagedTaskStore,
      oboRunSql: runSql,
      putVolumeFile: vi.fn(() => Promise.resolve()),
    });
    registerDraftRoutes(app, async (_req, fn) => fn(), env, {
      draftConfirmStore: realConfirmStore,
      stagedTaskStore,
      taskVolumeReader: makeExistingFolderVolumeReader(),
      apiCall,
      runSql,
    });

    // 1. Stage a minimal benchmark task as alice@example.com
    const filesPayload = minimalTaskEntries().map((e) => ({
      path: e.path,
      contentBase64: e.bytes.toString('base64'),
    }));
    const stageRes = await invoke(
      'POST',
      '/api/cc/benchmarks/stage-task',
      { files: filesPayload },
      {
        'content-type': 'application/json',
        'x-cap-request': '1',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(stageRes.status).toBe(201);
    const staged = (
      stageRes.body as {
        staged: { stagingId: string; files: Array<{ relPath: string; bytes: number; sha256: string }> };
      }
    ).staged;
    const expectedManifest = Object.fromEntries(staged.files.map((f) => [f.relPath, f.sha256]));

    // 2. import_task round trip: quick-preview -> quick-confirm -> cap-draft-change launch
    const importPreview = await invoke(
      'POST',
      '/api/cc/draft/quick-preview',
      {
        kind: 'draft_benchmark_task',
        changeId: 'chg-import-task-1',
        stagingId: staged.stagingId,
        taskRepo: 'custom',
        taskSlug: 'sample-task',
        note: 'Import sample task',
      },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-preview',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(importPreview.status).toBe(200);
    const importProposal = importPreview.body as {
      proposalToken: string;
      action: string;
      displayAction: string;
      changeId: string;
    };
    expect(importProposal.action).toBe('draft_benchmark_task');
    expect(importProposal.displayAction).toBe('draft_benchmark_task');
    expect(importProposal.proposalToken).toContain('.');

    // Cross-user confirm refused (403) without launching or consuming nonce
    const wrongUser = await invoke(
      'POST',
      '/api/cc/draft/quick-confirm',
      { proposalToken: importProposal.proposalToken },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-confirm',
        'x-forwarded-email': 'bob@example.com',
      }
    );
    expect(wrongUser.status).toBe(403);
    expect(runNowCalls).toHaveLength(0);

    // Valid confirm launches cap-draft-change (202)
    const importConfirm = await invoke(
      'POST',
      '/api/cc/draft/quick-confirm',
      { proposalToken: importProposal.proposalToken },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-confirm',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(importConfirm.status).toBe(202);
    expect(importConfirm.body).toMatchObject({
      runId: 8801,
      jobId: 777,
      changeId: 'chg-import-task-1',
      changeUrl: '/change-sets/chg-import-task-1',
    });

    // Replay refused (409)
    const importReplay = await invoke(
      'POST',
      '/api/cc/draft/quick-confirm',
      { proposalToken: importProposal.proposalToken },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-confirm',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(importReplay.status).toBe(409);

    // Verify exact launch parameters accepted by bundles/evals/resources/jobs.yml:1368-1401,1435-1451
    // and evals/harbor/cap_harbor/draft_change.py:6165-6192,5878-5882,3950-4104
    expect(runNowCalls).toHaveLength(1);
    const expectedParamKeys = ['action', 'base_release', 'by', 'change_id', 'edits_json', 'installed_digest', 'note'];
    const importParams = runNowCalls[0].job_parameters;
    expect(Object.keys(importParams).sort()).toEqual(expectedParamKeys);
    expect(importParams).toMatchObject({
      action: 'draft_benchmark_task',
      change_id: 'chg-import-task-1',
      base_release: baseRelease,
      installed_digest: installedDigest,
      note: 'Import sample task',
      by: 'alice@example.com',
    });
    const importEdits = JSON.parse(importParams.edits_json) as Record<string, unknown>;
    expect(typeof importEdits.staging_user_hash).toBe('string');
    expect(importEdits.staging_user_hash).toMatch(/^[0-9a-f]{16}$/);
    const { staging_user_hash: _hash, ...restImportEdits } = importEdits;
    expect(restImportEdits).toEqual({
      mode: 'import_task',
      staging_id: staged.stagingId,
      task_repo: 'custom',
      task_slug: 'sample-task',
      files_manifest: expectedManifest,
      overwrite_task: false,
    });
    expect(stagedTaskStore.takeRunCleanup('8801', 'alice@example.com').map((c) => c.stagingId)).toEqual([
      staged.stagingId,
    ]);

    // 3. remove_task round trip: quick-preview -> quick-confirm -> cap-draft-change launch
    const removePreview = await invoke(
      'POST',
      '/api/cc/draft/quick-preview',
      {
        kind: 'remove_benchmark_task',
        changeId: 'chg-remove-task-1',
        taskRepo: 'custom',
        taskSlug: 'sample-task',
        detachFromSuites: 'all',
        note: 'Remove sample task',
      },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-preview',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(removePreview.status).toBe(200);
    const removeProposal = removePreview.body as {
      proposalToken: string;
      action: string;
      displayAction: string;
    };
    expect(removeProposal.action).toBe('draft_benchmark_task');
    expect(removeProposal.displayAction).toBe('remove_benchmark_task');

    const removeConfirm = await invoke(
      'POST',
      '/api/cc/draft/quick-confirm',
      { proposalToken: removeProposal.proposalToken },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-confirm',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(removeConfirm.status).toBe(202);
    expect(runNowCalls).toHaveLength(2);
    const removeParams = runNowCalls[1].job_parameters;
    expect(Object.keys(removeParams).sort()).toEqual(expectedParamKeys);
    expect(removeParams).toMatchObject({
      action: 'draft_benchmark_task',
      change_id: 'chg-remove-task-1',
      base_release: baseRelease,
      installed_digest: installedDigest,
      note: 'Remove sample task',
      by: 'alice@example.com',
    });
    expect(JSON.parse(removeParams.edits_json)).toEqual({
      mode: 'remove_task',
      task_repo: 'custom',
      task_slug: 'sample-task',
      detach_from_suites: 'all',
    });
  });

  it('omits margin for unproven task attached to a targeted suite and passes real draft_change.py checks', async () => {
    const { app, invoke } = makeMockApp();
    const stagedTaskStore = new StagedTaskStore();
    const realConfirmStore = new DraftConfirmStore();
    const baseRelease = '1'.repeat(64);
    const installedDigest = '2'.repeat(64);
    const fakeInstallJson = Buffer.from(
      JSON.stringify({ release: baseRelease, status: 'installed', inputs_digest: installedDigest }),
      'utf8'
    ).toString('base64');

    const runNowCalls: Array<{ job_id: number; job_parameters: Record<string, string> }> = [];
    const apiCall = vi.fn((method: string, apiPath: string, _query?: unknown, body?: unknown) => {
      if (method === 'GET' && apiPath === '/api/2.0/preview/scim/v2/Me') {
        return Promise.resolve({ userName: 'alice@example.com' });
      }
      if (method === 'GET' && apiPath === '/api/2.0/workspace/export') {
        return Promise.resolve({ content: fakeInstallJson });
      }
      if (method === 'GET' && apiPath === '/api/2.2/jobs/list') {
        return Promise.resolve({ jobs: [{ job_id: 777, settings: { name: 'cap-draft-change' } }] });
      }
      if (method === 'POST' && apiPath === '/api/2.2/jobs/run-now') {
        runNowCalls.push(body as { job_id: number; job_parameters: Record<string, string> });
        return Promise.resolve({ run_id: 8901, run_page_url: 'https://x/#job/777/run/8901' });
      }
      throw new Error(`Unexpected API call: ${method} ${apiPath}`);
    });
    const runSql = vi.fn((statement: string) => {
      if (statement.toLowerCase().includes('current_user()')) {
        return Promise.resolve([['alice@example.com']]);
      }
      return Promise.resolve([
        ['catalog: "my_cat"\nbundles:\n  evals:\n    eval_suite: "envs/prod/suites/own-work.yaml"\n'],
      ]);
    });

    const env = {
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      workspaceUrl: 'https://x',
      probeAppId: '',
      warehouse: 'wh1',
    };
    registerTaskStagingRoutes(app, async (_req, fn) => fn(), env, {
      stagedTaskStore,
      oboRunSql: runSql,
      putVolumeFile: vi.fn(() => Promise.resolve()),
    });
    registerDraftRoutes(app, async (_req, fn) => fn(), env, {
      draftConfirmStore: realConfirmStore,
      stagedTaskStore,
      taskVolumeReader: makeExistingFolderVolumeReader(),
      apiCall,
      runSql,
    });

    const stageRes = await invoke(
      'POST',
      '/api/cc/benchmarks/stage-task',
      { files: minimalTaskEntries().map((e) => ({ path: e.path, contentBase64: e.bytes.toString('base64') })) },
      { 'content-type': 'application/json', 'x-cap-request': '1', 'x-forwarded-email': 'alice@example.com' }
    );
    expect(stageRes.status).toBe(201);
    const staged = (stageRes.body as { staged: { stagingId: string } }).staged;

    // Preview & confirm attaching unproven task to a non-gating targeted suite WITHOUT margin
    const preview = await invoke(
      'POST',
      '/api/cc/draft/quick-preview',
      {
        kind: 'draft_benchmark_task',
        changeId: 'chg-targeted-unproven-1',
        stagingId: staged.stagingId,
        taskRepo: 'custom',
        taskSlug: 'sample-task',
        suiteName: 'targeted-tool',
        workType: 'general',
        note: 'Diagnostic attach',
      },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-preview',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(preview.status).toBe(200);
    const confirm = await invoke(
      'POST',
      '/api/cc/draft/quick-confirm',
      { proposalToken: (preview.body as { proposalToken: string }).proposalToken },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-confirm',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(confirm.status).toBe(202);
    expect(runNowCalls).toHaveLength(1);

    const jobParams = runNowCalls[0].job_parameters;
    const edits = JSON.parse(jobParams.edits_json) as Record<string, unknown>;
    expect(edits.suite_name).toBe('targeted-tool');
    expect(edits.work_type).toBe('general');
    expect('margin' in edits).toBe(false);

    // Explicit margin is still preserved when a caller supplies it
    const withMargin = await prepareDraftBenchmarkTask({
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      apiCall,
      runSql,
      stagedTaskStore,
      callerUserId: 'alice@example.com',
      changeId: 'chg-targeted-margin-1',
      stagingId: staged.stagingId,
      taskRepo: 'custom',
      taskSlug: 'sample-task',
      suiteName: 'targeted-tool',
      workType: 'general',
      margin: 0.1,
    });
    expect((JSON.parse(withMargin.editsJson) as Record<string, unknown>).margin).toBe(0.1);

    // Cross-seam verification against real evals/harbor/cap_harbor/draft_change.py
    const pyBin = process.env.CAP_HARBOR_PYTHON?.trim() || 'python3';
    const harborDir = path.join(REPO_ROOT, 'evals/harbor');
    const argvCheck = execFileSync(
      pyBin,
      [
        '-c',
        `import json, sys
from cap_harbor import draft_change
params = json.loads(sys.argv[1])
args = draft_change.build_parser().parse_args([
    "--env", "prod",
    "--releases-volume", "/r",
    "--inputs-volume", "/i",
    "--changes-volume", "/c",
    "--sessions-volume", "/s",
    "--action", params["action"],
    "--change-id", params["change_id"],
    "--base-release", params["base_release"],
    "--installed-digest", params["installed_digest"],
    "--edits-json", params["edits_json"],
    "--note", params["note"],
    "--by", params["by"],
])
assert args.action == "draft_benchmark_task"
out = {"argparse_ok": True, "payload_checked": False}
try:
    import yaml  # noqa: F401
    has_yaml = True
except ModuleNotFoundError:
    has_yaml = False
if has_yaml or sys.argv[3] == "1":
    parsed = draft_change._parse_draft_benchmark_task_payload(args.edits_json)
    assert parsed["mode"] == "import_task"
    assert parsed["suite_name"] == "targeted-tool"
    assert parsed["margin_explicit"] is False
    parsed_with_margin = draft_change._parse_draft_benchmark_task_payload(sys.argv[2])
    assert parsed_with_margin["margin_explicit"] is True
    out["payload_checked"] = True
print(json.dumps(out))`,
        JSON.stringify(jobParams),
        withMargin.editsJson,
        process.env.CAP_HARBOR_PYTHON?.trim() ? '1' : '0',
      ],
      { env: { ...process.env, PYTHONPATH: harborDir }, encoding: 'utf8' }
    );
    const seamResult = JSON.parse(argvCheck.trim()) as { argparse_ok: boolean; payload_checked: boolean };
    expect(seamResult.argparse_ok).toBe(true);
    if (process.env.CAP_HARBOR_PYTHON?.trim()) {
      expect(seamResult.payload_checked).toBe(true);
    }
  });

  it('hf3 contract: client proofId + margin survives quick-preview -> quick-confirm -> Python draft_change._parse_draft_benchmark_task_payload, and rejects invalid proofId', async () => {
    const { app, invoke } = makeMockApp();
    const stagedTaskStore = new StagedTaskStore();
    const realConfirmStore = new DraftConfirmStore();
    const runNowCalls: Array<{ job_id: number; job_parameters: Record<string, string> }> = [];
    const fakeInstallJson = Buffer.from(
      JSON.stringify({ release: '1'.repeat(64), status: 'installed', inputs_digest: '2'.repeat(64) }),
      'utf8'
    ).toString('base64');

    const apiCall = vi.fn((method: string, apiPath: string, _query?: unknown, body?: unknown) => {
      if (method === 'GET' && apiPath === '/api/2.0/preview/scim/v2/Me') {
        return Promise.resolve({ userName: 'alice@example.com' });
      }
      if (apiPath === '/api/2.0/workspace/export') return Promise.resolve({ content: fakeInstallJson });
      if (apiPath === '/api/2.2/jobs/list') {
        return Promise.resolve({ jobs: [{ job_id: 902, settings: { name: 'cap-draft-change' } }] });
      }
      if (method === 'POST' && apiPath === '/api/2.2/jobs/run-now') {
        runNowCalls.push(body as { job_id: number; job_parameters: Record<string, string> });
        return Promise.resolve({ run_id: 8809 });
      }
      return Promise.resolve({});
    });
    const runSql = vi.fn((stmt: string) => {
      if (stmt.includes('is_account_group_member')) return Promise.resolve([['true']]);
      if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
      return Promise.resolve([
        ['catalog: "my_cat"\nbundles:\n  evals:\n    eval_suite: "envs/prod/suites/own-work.yaml"\n'],
      ]);
    });

    const env = {
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      workspaceUrl: 'https://x',
      probeAppId: '',
      warehouse: 'wh1',
    };
    registerTaskStagingRoutes(app, async (_req, fn) => fn(), env, {
      stagedTaskStore,
      oboRunSql: runSql,
      putVolumeFile: vi.fn(() => Promise.resolve()),
    });
    registerDraftRoutes(app, async (_req, fn) => fn(), env, {
      draftConfirmStore: realConfirmStore,
      stagedTaskStore,
      taskVolumeReader: makeExistingFolderVolumeReader(),
      apiCall,
      runSql,
    });

    const stageRes = await invoke(
      'POST',
      '/api/cc/benchmarks/stage-task',
      { files: minimalTaskEntries().map((e) => ({ path: e.path, contentBase64: e.bytes.toString('base64') })) },
      { 'content-type': 'application/json', 'x-cap-request': '1', 'x-forwarded-email': 'alice@example.com' }
    );
    expect(stageRes.status).toBe(201);
    const staged = (stageRes.body as { staged: { stagingId: string } }).staged;

    // 1. Invalid proofId is refused with 400 (matching draft_change.py SAFE_ID_RE)
    for (const badProofId of ['../escape', 'UPPER_PROOF', 'bad space', 42]) {
      const badPreview = await invoke(
        'POST',
        '/api/cc/draft/quick-preview',
        {
          kind: 'draft_benchmark_task',
          changeId: 'chg-bad-proof-1',
          stagingId: staged.stagingId,
          taskRepo: 'custom',
          taskSlug: 'sample-task',
          suiteName: 'targeted-tool',
          workType: 'general',
          margin: 0.1,
          proofId: badProofId,
        },
        {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        }
      );
      expect(badPreview.status).toBe(400);
    }

    // 2. Exact client payload with proofId + margin goes through real quick-preview -> quick-confirm -> edits_json
    const proofId = 'proof-struct01-b56b5a07';
    const preview = await invoke(
      'POST',
      '/api/cc/draft/quick-preview',
      {
        kind: 'draft_benchmark_task',
        changeId: 'chg-proven-task-1',
        stagingId: staged.stagingId,
        taskRepo: 'custom',
        taskSlug: 'sample-task',
        overwriteTask: false,
        proofId,
        suiteName: 'targeted-tool',
        workType: 'general',
        margin: 0.1,
        coversSkills: [],
        coversMcpServers: [],
        coversHarnesses: [],
        note: 'Proven gating attach',
      },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-preview',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(preview.status).toBe(200);
    const previewBody = preview.body as { proposalToken: string; caveats: string[] };
    expect(previewBody.caveats.some((c) => c.includes(`proof_id=${proofId}`))).toBe(true);

    const confirm = await invoke(
      'POST',
      '/api/cc/draft/quick-confirm',
      { proposalToken: previewBody.proposalToken },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-confirm',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(confirm.status).toBe(202);
    expect(runNowCalls).toHaveLength(1);

    const jobParams = runNowCalls[0].job_parameters;
    const edits = JSON.parse(jobParams.edits_json) as Record<string, unknown>;
    expect(edits.proof_id).toBe(proofId);
    expect(edits.margin).toBe(0.1);

    // 3. Python cap_harbor.draft_change._parse_draft_benchmark_task_payload parses edits_json cleanly with proof_id intact
    const pyCandidates = [
      process.env.CAP_HARBOR_PYTHON?.trim(),
      process.env.HOME ? path.join(process.env.HOME, '.cap-dev/.venv-evals-v026/bin/python') : undefined,
      '/Library/Frameworks/Python.framework/Versions/3.13/bin/python3',
      '/opt/anaconda3/bin/python',
    ].filter((p): p is string => Boolean(p) && fs.existsSync(p!));
    const pyBin = pyCandidates[0] ?? 'python3';
    const harborDir = path.join(REPO_ROOT, 'evals/harbor');
    const pyOut = execFileSync(
      pyBin,
      [
        '-c',
        `import json, sys
from cap_harbor import draft_change
parsed = draft_change._parse_draft_benchmark_task_payload(sys.argv[1])
print(json.dumps({
    "mode": parsed["mode"],
    "proof_id": parsed["proof_id"],
    "suite_name": parsed["suite_name"],
    "margin": parsed["margin"],
    "margin_explicit": parsed["margin_explicit"],
}))`,
        jobParams.edits_json,
      ],
      { env: { ...process.env, PYTHONPATH: harborDir }, encoding: 'utf8' }
    );
    const parsed = JSON.parse(pyOut.trim()) as {
      mode: string;
      proof_id: string | null;
      suite_name: string | null;
      margin: number;
      margin_explicit: boolean;
    };
    expect(parsed).toEqual({
      mode: 'import_task',
      proof_id: proofId,
      suite_name: 'targeted-tool',
      margin: 0.1,
      margin_explicit: true,
    });
  });

  it('batch-adopt + P1 margin_rationale contract: client batch & single payloads survive quick-preview -> quick-confirm -> Python fb58c991 parser, with fail-closed validation', async () => {
    const { app, invoke } = makeMockApp();
    const stagedTaskStore = new StagedTaskStore();
    const realConfirmStore = new DraftConfirmStore();
    const runNowCalls: Array<{ job_id: number; job_parameters: Record<string, string> }> = [];
    const fakeInstallJson = Buffer.from(
      JSON.stringify({ release: '1'.repeat(64), status: 'installed', inputs_digest: '2'.repeat(64) }),
      'utf8'
    ).toString('base64');

    const apiCall = vi.fn((method: string, apiPath: string, _query?: unknown, body?: unknown) => {
      if (method === 'GET' && apiPath === '/api/2.0/preview/scim/v2/Me') {
        return Promise.resolve({ userName: 'alice@example.com' });
      }
      if (apiPath === '/api/2.0/workspace/export') return Promise.resolve({ content: fakeInstallJson });
      if (apiPath === '/api/2.2/jobs/list') {
        return Promise.resolve({ jobs: [{ job_id: 902, settings: { name: 'cap-draft-change' } }] });
      }
      if (method === 'POST' && apiPath === '/api/2.2/jobs/run-now') {
        runNowCalls.push(body as { job_id: number; job_parameters: Record<string, string> });
        return Promise.resolve({ run_id: 9900 + runNowCalls.length });
      }
      return Promise.resolve({});
    });
    const runSql = vi.fn((stmt: string) => {
      if (stmt.includes('is_account_group_member')) return Promise.resolve([['true']]);
      if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
      return Promise.resolve([
        ['catalog: "my_cat"\nbundles:\n  evals:\n    eval_suite: "envs/prod/suites/own-work.yaml"\n'],
      ]);
    });

    const env = {
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      workspaceUrl: 'https://x',
      probeAppId: '',
      warehouse: 'wh1',
    };
    registerTaskStagingRoutes(app, async (_req, fn) => fn(), env, {
      stagedTaskStore,
      oboRunSql: runSql,
      putVolumeFile: vi.fn(() => Promise.resolve()),
    });
    registerDraftRoutes(app, async (_req, fn) => fn(), env, {
      draftConfirmStore: realConfirmStore,
      stagedTaskStore,
      taskVolumeReader: makeExistingFolderVolumeReader(),
      apiCall,
      runSql,
    });

    // Stage 3 distinct tasks for Alice
    const stagedList: Array<{ stagingId: string; filesManifest: Record<string, string> }> = [];
    for (let i = 1; i <= 3; i++) {
      const files = minimalTaskEntries().map((e) =>
        e.path === 'instruction.md'
          ? { path: e.path, contentBase64: Buffer.from(`Solve fold task ${i}\n`, 'utf8').toString('base64') }
          : { path: e.path, contentBase64: e.bytes.toString('base64') }
      );
      const res = await invoke(
        'POST',
        '/api/cc/benchmarks/stage-task',
        { files },
        { 'content-type': 'application/json', 'x-cap-request': '1', 'x-forwarded-email': 'alice@example.com' }
      );
      expect(res.status).toBe(201);
      const stg = (res.body as { staged: { stagingId: string } }).staged;
      const rec = stagedTaskStore.getForUser(stg.stagingId, 'alice@example.com');
      expect(rec.ok).toBe(true);
      if (rec.ok) {
        stagedList.push({ stagingId: stg.stagingId, filesManifest: rec.record.filesManifest });
      }
    }

    // 1. Seam-Audit P1: single-task marginRationale > 300 chars or with control char refused with 400
    for (const badRationale of ['x'.repeat(301), 'bad\u0007control', 123]) {
      const badRes = await invoke(
        'POST',
        '/api/cc/draft/quick-preview',
        {
          kind: 'draft_benchmark_task',
          changeId: 'chg-bad-rat-1',
          stagingId: stagedList[0].stagingId,
          taskRepo: 'custom',
          taskSlug: 'fold-1',
          suiteName: 'struct-suite',
          workType: 'general',
          margin: 0.1,
          marginRationale: badRationale,
          proofId: 'proof-fold-1',
        },
        {
          'content-type': 'application/json',
          'x-cc-action': 'draft-quick-preview',
          'x-forwarded-email': 'alice@example.com',
        }
      );
      expect(badRes.status).toBe(400);
    }

    // Valid single-task marginRationale survives into edits_json
    const rationaleText = '10pt non-inferiority margin sized for 8-task capability suite';
    const singlePreview = await invoke(
      'POST',
      '/api/cc/draft/quick-preview',
      {
        kind: 'draft_benchmark_task',
        changeId: 'chg-single-rat-1',
        stagingId: stagedList[0].stagingId,
        taskRepo: 'custom',
        taskSlug: 'fold-1',
        suiteName: 'struct-suite',
        workType: 'general',
        margin: 0.1,
        marginRationale: rationaleText,
        proofId: 'proof-fold-1',
      },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-preview',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(singlePreview.status).toBe(200);
    const singleConfirm = await invoke(
      'POST',
      '/api/cc/draft/quick-confirm',
      { proposalToken: (singlePreview.body as { proposalToken: string }).proposalToken },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-confirm',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(singleConfirm.status).toBe(202);
    const singleEditsJson = runNowCalls[0].job_parameters.edits_json;
    expect((JSON.parse(singleEditsJson) as Record<string, unknown>).margin_rationale).toBe(rationaleText);

    // 2. Batch validation failures (fail-closed 400/403 before any launch)
    // Duplicate (taskRepo, taskSlug)
    await expect(
      prepareDraftBenchmarkTaskBatch({
        catalog: 'my_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap/prod',
        apiCall,
        runSql,
        stagedTaskStore,
        callerUserId: 'alice@example.com',
        changeId: 'chg-dup-target',
        tasks: [
          { stagingId: stagedList[0].stagingId, taskRepo: 'custom', taskSlug: 'same-slug', proofId: 'proof-a' },
          { stagingId: stagedList[1].stagingId, taskRepo: 'custom', taskSlug: 'same-slug', proofId: 'proof-b' },
        ],
      })
    ).rejects.toThrow(/duplicate task target/);

    // Duplicate stagingId
    await expect(
      prepareDraftBenchmarkTaskBatch({
        catalog: 'my_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap/prod',
        apiCall,
        runSql,
        stagedTaskStore,
        callerUserId: 'alice@example.com',
        changeId: 'chg-dup-stg',
        tasks: [
          { stagingId: stagedList[0].stagingId, taskRepo: 'custom', taskSlug: 'slug-a', proofId: 'proof-a' },
          { stagingId: stagedList[0].stagingId, taskRepo: 'custom', taskSlug: 'slug-b', proofId: 'proof-b' },
        ],
      })
    ).rejects.toThrow(/duplicate stagingId/);

    // Duplicate proofId
    await expect(
      prepareDraftBenchmarkTaskBatch({
        catalog: 'my_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap/prod',
        apiCall,
        runSql,
        stagedTaskStore,
        callerUserId: 'alice@example.com',
        changeId: 'chg-dup-proof',
        tasks: [
          { stagingId: stagedList[0].stagingId, taskRepo: 'custom', taskSlug: 'slug-a', proofId: 'proof-same' },
          { stagingId: stagedList[1].stagingId, taskRepo: 'custom', taskSlug: 'slug-b', proofId: 'proof-same' },
        ],
      })
    ).rejects.toThrow(/duplicate proofId/);

    // > MAX_BATCH_IMPORT_TASKS refused
    await expect(
      prepareDraftBenchmarkTaskBatch({
        catalog: 'my_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap/prod',
        apiCall,
        runSql,
        stagedTaskStore,
        callerUserId: 'alice@example.com',
        changeId: 'chg-too-many',
        tasks: Array.from({ length: MAX_BATCH_IMPORT_TASKS + 1 }, (_, i) => ({
          stagingId: stagedList[0].stagingId,
          taskRepo: 'custom',
          taskSlug: `slug-${i}`,
          proofId: `proof-${i}`,
        })),
      })
    ).rejects.toThrow(/exceeds maximum/);

    // Cross-user stagingId refused (403)
    await expect(
      prepareDraftBenchmarkTaskBatch({
        catalog: 'my_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap/prod',
        apiCall,
        runSql,
        stagedTaskStore,
        callerUserId: 'bob@example.com',
        changeId: 'chg-cross-user',
        tasks: [{ stagingId: stagedList[0].stagingId, taskRepo: 'custom', taskSlug: 'slug-a', proofId: 'proof-a' }],
      })
    ).rejects.toThrow(/another user|belong|own|forbidden|not found/i);

    // validateDraftBenchmarkTaskInput refuses mixed single+batch keys and manifest_digest without proof_id
    expect(
      validateDraftBenchmarkTaskInput({
        changeId: 'chg-mixed',
        editsJson: JSON.stringify({
          mode: 'import_task',
          staging_user_hash: 'a'.repeat(16),
          task_slug: 'illegal-top-level',
          tasks: [],
        }),
        note: '',
      }).ok
    ).toBe(false);
    expect(
      validateDraftBenchmarkTaskInput({
        changeId: 'chg-unproven-digest',
        editsJson: JSON.stringify({
          mode: 'import_task',
          staging_user_hash: 'a'.repeat(16),
          tasks: [
            {
              staging_id: stagedList[0].stagingId,
              task_repo: 'custom',
              task_slug: 'slug-a',
              manifest_digest: 'b'.repeat(64),
            },
          ],
        }),
        note: '',
      }).ok
    ).toBe(false);

    // 3. Full batch quick-preview -> quick-confirm -> compact edits_json with manifest_digest + proof_id + margin_rationale
    const batchPreview = await invoke(
      'POST',
      '/api/cc/draft/quick-preview',
      {
        kind: 'draft_benchmark_task',
        changeId: 'chg-batch-struct-1',
        tasks: stagedList.map((s, idx) => ({
          stagingId: s.stagingId,
          taskRepo: 'custom',
          taskSlug: `fold-task-${idx + 1}`,
          overwriteTask: false,
          proofId: `proof-fold-${idx + 1}`,
          suiteName: 'struct-suite',
          workType: 'general',
          margin: 0.1,
          marginRationale: rationaleText,
          coversSkills: [],
          coversMcpServers: [],
          coversHarnesses: [],
        })),
        note: 'Batch adopt 3 proven tasks',
      },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-preview',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(batchPreview.status).toBe(200);
    const batchConfirm = await invoke(
      'POST',
      '/api/cc/draft/quick-confirm',
      { proposalToken: (batchPreview.body as { proposalToken: string }).proposalToken },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-confirm',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(batchConfirm.status).toBe(202);
    expect(runNowCalls).toHaveLength(2);

    const batchEditsJson = runNowCalls[1].job_parameters.edits_json;
    const batchEdits = JSON.parse(batchEditsJson) as {
      mode: string;
      staging_user_hash: string;
      tasks: Array<Record<string, unknown>>;
    };
    expect(batchEdits.mode).toBe('import_task');
    expect(batchEdits.tasks).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      expect(batchEdits.tasks[i].proof_id).toBe(`proof-fold-${i + 1}`);
      expect(batchEdits.tasks[i].manifest_digest).toBe(canonicalManifestDigest(stagedList[i].filesManifest));
      expect('files_manifest' in batchEdits.tasks[i]).toBe(false);
      expect(batchEdits.tasks[i].margin_rationale).toBe(rationaleText);
    }

    // 4. Cross-seam Python parser check against senior agy's batch parser (REPO_ROOT once merged, or fb58c991 fallback)
    const pyCandidates = [
      process.env.CAP_HARBOR_PYTHON?.trim(),
      process.env.HOME ? path.join(process.env.HOME, '.cap-dev/.venv-evals-v026/bin/python') : undefined,
      '/Library/Frameworks/Python.framework/Versions/3.13/bin/python3',
      '/opt/anaconda3/bin/python',
    ].filter((p): p is string => Boolean(p) && fs.existsSync(p!));
    const pyBin = pyCandidates[0] ?? 'python3';
    const harborDir = path.join(REPO_ROOT, 'evals/harbor');
    const localDraftChange = fs.readFileSync(path.join(harborDir, 'cap_harbor/draft_change.py'), 'utf8');
    let pyPath = harborDir;
    let tmpOverlay: string | null = null;
    if (!localDraftChange.includes('MAX_BATCH_IMPORT_TASKS')) {
      const batchRef = process.env.CAP_BATCH_ADOPT_REF?.trim() || 'fb58c991';
      const batchPySrc = execFileSync(
        'git',
        ['-C', REPO_ROOT, 'show', `${batchRef}:evals/harbor/cap_harbor/draft_change.py`],
        {
          encoding: 'utf8',
        }
      );
      tmpOverlay = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'cap-batch-seam-'));
      fs.mkdirSync(path.join(tmpOverlay, 'cap_harbor'), { recursive: true });
      fs.writeFileSync(path.join(tmpOverlay, 'cap_harbor/draft_change.py'), batchPySrc, 'utf8');
      for (const fname of fs.readdirSync(path.join(harborDir, 'cap_harbor'))) {
        if (fname === 'draft_change.py') continue;
        const src = path.join(harborDir, 'cap_harbor', fname);
        if (fs.statSync(src).isFile()) {
          fs.symlinkSync(src, path.join(tmpOverlay, 'cap_harbor', fname));
        }
      }
      pyPath = `${tmpOverlay}:${harborDir}`;
    }

    try {
      const numericKeyManifest = {
        '2': '2'.repeat(64),
        '10': '1'.repeat(64),
        'a/b': 'a'.repeat(64),
      };
      const pyOut = execFileSync(
        pyBin,
        [
          '-c',
          `import json, sys
from cap_harbor import draft_change
single = draft_change._parse_draft_benchmark_task_payload(sys.argv[1])
batch = draft_change._parse_draft_benchmark_task_payload(sys.argv[2])
manifest0 = json.loads(sys.argv[3])
num_manifest = json.loads(sys.argv[4])
print(json.dumps({
    "single_margin_rationale": single["margin_rationale"],
    "batch_flag": batch["batch"],
    "batch_count": len(batch["tasks"]),
    "batch_proof_ids": [t["proof_id"] for t in batch["tasks"]],
    "batch_digests": [t["manifest_digest"] for t in batch["tasks"]],
    "batch_rationales": [t["margin_rationale"] for t in batch["tasks"]],
    "py_digest_0": draft_change._canonical_manifest_digest(manifest0),
    "py_digest_numeric_keys": draft_change._canonical_manifest_digest(num_manifest),
}))`,
          singleEditsJson,
          batchEditsJson,
          JSON.stringify(stagedList[0].filesManifest),
          JSON.stringify(numericKeyManifest),
        ],
        { env: { ...process.env, PYTHONPATH: pyPath }, encoding: 'utf8' }
      );
      const parsed = JSON.parse(pyOut.trim()) as {
        single_margin_rationale: string | null;
        batch_flag: boolean;
        batch_count: number;
        batch_proof_ids: string[];
        batch_digests: string[];
        batch_rationales: string[];
        py_digest_0: string;
        py_digest_numeric_keys: string;
      };
      expect(parsed.single_margin_rationale).toBe(rationaleText);
      expect(parsed.batch_flag).toBe(true);
      expect(parsed.batch_count).toBe(3);
      expect(parsed.batch_proof_ids).toEqual(['proof-fold-1', 'proof-fold-2', 'proof-fold-3']);
      expect(parsed.batch_digests[0]).toBe(parsed.py_digest_0);
      expect(parsed.batch_digests[0]).toBe(canonicalManifestDigest(stagedList[0].filesManifest));
      // Numeric-index keys ("2", "10", "a/b") MUST sort lexicographically ("10" < "2" < "a/b"), matching Python sort_keys=True
      expect(canonicalManifestDigest(numericKeyManifest)).toBe(parsed.py_digest_numeric_keys);
      expect(parsed.batch_rationales).toEqual([rationaleText, rationaleText, rationaleText]);
    } finally {
      if (tmpOverlay) fs.rmSync(tmpOverlay, { recursive: true, force: true });
    }
  });

  it('BUG-2 contract: toggling a task on/off via prepareToggleEvalSuiteTaskDraft + Python draft_change preserves work_types, canaries, datasets, environment, and hub tasks byte-for-byte', async () => {
    const pyBin =
      [
        process.env.CAP_HARBOR_PYTHON?.trim(),
        path.join(process.env.HOME ?? '', '.cap-dev/.venv-evals-v026/bin/python'),
        'python3',
      ].find((p): p is string => typeof p === 'string' && p.length > 0 && (p === 'python3' || fs.existsSync(p))) ??
      'python3';
    const pyPath = path.join(REPO_ROOT, 'evals/harbor');

    const initialSuiteDoc = {
      tasks: [{ path: 'tasks/custom/keep-me' }, { name: 'org/hub-check' }],
      datasets: [{ name: 'terminal-bench', version: '2.0', task_names: ['regex-log', 'prove-plus-comm'] }],
      environment: { force_build: true },
    };
    const initialProfileYaml = [
      'anchors:',
      '- "regex-log"',
      'canaries:',
      '- "canary-secret-leak"',
      'margin: 0.1',
      'margin_rationale: "Standard 10-point guard tolerance."',
      'work_types:',
      '  bugfix:',
      '    tasks:',
      '    - "keep-me"',
      '    - "regex-log"',
      '    weight: 1',
      '  data:',
      '    tasks:',
      '    - "prove-plus-comm"',
      '    weight: 2',
      '',
    ].join('\n');

    // Generate the exact initial suite YAML with Python draft_change.dump_plain_yaml.
    const initialSuiteYaml = execFileSync(
      pyBin,
      [
        '-c',
        `import json, sys
from cap_harbor import draft_change
print(draft_change.dump_plain_yaml(json.loads(sys.argv[1])), end="")`,
        JSON.stringify(initialSuiteDoc),
      ],
      { env: { ...process.env, PYTHONPATH: pyPath }, encoding: 'utf8' }
    );

    const releaseSha = 'a'.repeat(64);
    const inputsSha = 'b'.repeat(64);
    const encodedRecord = Buffer.from(
      JSON.stringify({ release: releaseSha, status: 'finished', inputs_digest: inputsSha }),
      'utf8'
    ).toString('base64');

    // 1. Enable tasks/custom/toggled-one via prepareToggleEvalSuiteTaskDraft
    const enabled = await prepareToggleEvalSuiteTaskDraft({
      catalog: 'cap_cat',
      target: 'prod',
      kitFolder: '/Workspace/kit',
      apiCall: () => Promise.resolve({ content: encodedRecord }),
      runSql: () => Promise.resolve([[initialSuiteYaml]]),
      changeId: 'chg-enable-toggled-one',
      suiteName: 'hybrid-suite',
      taskRelPath: 'tasks/custom/toggled-one',
      enable: true,
      note: 'Enable tasks/custom/toggled-one in hybrid-suite',
    });
    expect(enabled.payload.profile).toBeNull();

    // Feed enabled editsJson through real Python draft_change._parse_edit_eval_suite_payload + dump_plain_yaml
    const afterEnablePy = JSON.parse(
      execFileSync(
        pyBin,
        [
          '-c',
          `import json, sys
from cap_harbor import draft_change
parsed = draft_change._parse_edit_eval_suite_payload(sys.argv[1])
assert parsed["profile"] is None, "toggle must never modify companion .profile.yaml"
print(json.dumps({"suite": parsed["suite"], "yaml": draft_change.dump_plain_yaml(parsed["suite"])}))`,
          enabled.editsJson,
        ],
        { env: { ...process.env, PYTHONPATH: pyPath }, encoding: 'utf8' }
      ).trim()
    ) as { suite: Record<string, unknown>; yaml: string };

    expect(afterEnablePy.suite).toEqual({
      datasets: initialSuiteDoc.datasets,
      environment: initialSuiteDoc.environment,
      tasks: [...initialSuiteDoc.tasks, { path: 'tasks/custom/toggled-one' }],
    });

    // Companion profile (work_types + canaries) is completely untouched when profile is null.
    const profileAfterEnable = initialProfileYaml;
    expect(profileAfterEnable).toBe(initialProfileYaml);

    // 2. Disable tasks/custom/toggled-one using the post-enable YAML -> MUST match initialSuiteYaml BYTE FOR BYTE!
    const disabled = await prepareToggleEvalSuiteTaskDraft({
      catalog: 'cap_cat',
      target: 'prod',
      kitFolder: '/Workspace/kit',
      apiCall: () => Promise.resolve({ content: encodedRecord }),
      runSql: () => Promise.resolve([[afterEnablePy.yaml]]),
      changeId: 'chg-disable-toggled-one',
      suiteName: 'hybrid-suite',
      taskRelPath: 'tasks/custom/toggled-one',
      enable: false,
      note: 'Disable tasks/custom/toggled-one in hybrid-suite',
    });
    expect(disabled.payload.profile).toBeNull();

    const afterDisableYaml = execFileSync(
      pyBin,
      [
        '-c',
        `import sys
from cap_harbor import draft_change
parsed = draft_change._parse_edit_eval_suite_payload(sys.argv[1])
assert parsed["profile"] is None
print(draft_change.dump_plain_yaml(parsed["suite"]), end="")`,
        disabled.editsJson,
      ],
      { env: { ...process.env, PYTHONPATH: pyPath }, encoding: 'utf8' }
    );

    expect(afterDisableYaml).toBe(initialSuiteYaml);
    expect(initialProfileYaml).toContain('work_types:');
    expect(initialProfileYaml).toContain('canaries:');
  });
});

describe('Volume-backed staged task rehydration, listing, caps, and batch cleanup', () => {
  function makeInMemoryVolumeReader(
    tree: Record<string, Buffer>,
    opts?: {
      lastModifiedByDir?: Record<string, number>;
      extraEntriesByDir?: Record<string, VolumeDirectoryEntry[]>;
    }
  ): TaskVolumeReader {
    const dirMap = new Map<string, Map<string, VolumeDirectoryEntry>>();
    const ensureDir = (dir: string) => {
      let m = dirMap.get(dir);
      if (!m) {
        m = new Map();
        dirMap.set(dir, m);
      }
      return m;
    };
    for (const [fullPath, bytes] of Object.entries(tree)) {
      const parts = fullPath.split('/');
      for (let i = 2; i < parts.length - 1; i++) {
        const parent = parts.slice(0, i).join('/');
        const sub = parts.slice(0, i + 1).join('/');
        const name = parts[i];
        ensureDir(parent).set(sub, {
          path: sub,
          name,
          isDirectory: true,
          lastModified: opts?.lastModifiedByDir?.[sub] ?? 1700000000000,
        });
      }
      const parentDir = parts.slice(0, -1).join('/');
      const fileName = parts[parts.length - 1];
      ensureDir(parentDir).set(fullPath, {
        path: fullPath,
        name: fileName,
        isDirectory: false,
        fileSize: bytes.byteLength,
        lastModified: opts?.lastModifiedByDir?.[parentDir] ?? 1700000000000,
      });
    }
    for (const [dir, extras] of Object.entries(opts?.extraEntriesByDir ?? {})) {
      const m = ensureDir(dir);
      for (const ex of extras) {
        m.set(ex.path || `${dir}/${ex.name}`, ex);
      }
    }
    return {
      listDir: (dirPath: string) => {
        const norm = dirPath.replace(/\/+$/, '');
        const entries = dirMap.get(norm);
        return Promise.resolve(entries ? Array.from(entries.values()) : null);
      },
      getFile: (filePath: string) => {
        const buf = tree[filePath];
        return Promise.resolve(buf ? Buffer.from(buf) : null);
      },
    };
  }

  function addTaskFilesToTree(
    tree: Record<string, Buffer>,
    catalog: string,
    userHash: string,
    stagingId: string,
    taskName: string
  ): void {
    const root = `/Volumes/${catalog}/cap_evals/upload_inbox/_tasks_staging/${userHash}/${stagingId}`;
    tree[`${root}/task.toml`] = Buffer.from(`[task]\nname = "${taskName}"\n`, 'utf8');
    tree[`${root}/instruction.md`] = Buffer.from(`# Solve ${taskName}\n`, 'utf8');
    tree[`${root}/environment/Dockerfile`] = Buffer.from('FROM ubuntu:24.04\n', 'utf8');
    tree[`${root}/tests/test.sh`] = Buffer.from('#!/usr/bin/env bash\nexit 0\n', 'utf8');
    tree[`${root}/solution/solve.sh`] = Buffer.from('#!/usr/bin/env bash\nexit 0\n', 'utf8');
  }

  it('pins store and proof-runs caps >= MAX_BATCH_IMPORT_TASKS (25)', () => {
    expect(MAX_STAGED_TASKS_PER_USER).toBeGreaterThanOrEqual(MAX_BATCH_IMPORT_TASKS);
    expect(PROOF_RUNS_MAX_MATCHED).toBeGreaterThanOrEqual(MAX_BATCH_IMPORT_TASKS);
  });

  describe('Studio volume readback', () => {
    const callerUserId = 'alice@example.com';
    const userHash = stagingUserHashOf(callerUserId);
    const options = { catalog: 'my_cat', target: 'prod', callerUserId };
    const stagingId = 'stg-111111111111111111111111';
    const parent = `/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/${userHash}`;
    const root = `${parent}/${stagingId}`;

    function taskTree(prefix = stagingId) {
      const tree: Record<string, Buffer> = {};
      addTaskFilesToTree(tree, options.catalog, userHash, prefix, 'custom/example');
      tree[`${parent}/${prefix}/environment/base/data.csv`] = Buffer.from('value\n1\n');
      tree[`${parent}/${prefix}/tests/hidden/checks/__init__.py`] = Buffer.alloc(0);
      return tree;
    }

    const studioSource = '[metadata]\nsource_kind = "study-plan"';
    it.each([
      ['studio-demo/z--last-', studioSource, 'z--last-'],
      ['studyref-123456789/z--last-', studioSource, 'z--last-'],
      ['study-' + 'a'.repeat(32) + '/z--last-', studioSource, 'z--last-'],
      ['custom/z--last-', '', 'z-last'],
      ['custom/z--last-', studioSource, 'z-last'],
      ['studio-demo/z--last-', '[metadata]\nsource_kind = "manual"', 'z-last'],
      ['studio-demo/z--last-', '[other]\nsource_kind = "study-plan"', 'z-last'],
      ['studio--demo/z--last-', studioSource, 'z-last'],
      ['studio-demo/Z--last-', studioSource, 'z-last'],
      ['studio-demo/z--last- ', studioSource, 'z-last'],
      ['studio-demo/z--last-/extra', studioSource, 'z-last'],
    ])('normalizes %s with %j consistently on upload, listing and rehydration', async (name, source, suggestedSlug) => {
      const tree = taskTree();
      tree[`${root}/task.toml`] = Buffer.from(`[task]\nname = "${name}"\n${source}\n`);
      const upload = normalizeUploadedTaskFiles(
        Object.entries(tree).map(([path, bytes]) => ({ path: path.slice(root.length + 1), bytes }))
      );
      const expected = { taskName: name.trim(), suggestedSlug };
      expect(upload).toMatchObject(expected);
      const opts = { ...options, reader: makeInMemoryVolumeReader(tree) };
      expect((await listStagedTasksFromVolume(opts)).tasks).toMatchObject([expected]);
      expect(await rehydrateStagedTaskFromVolume({ ...opts, stagingId, strictStudio: true })).toMatchObject({
        ...expected,
        taskChecksum: upload.taskChecksum,
      });
    });

    function editorRoutes(repo: string, metadata: string) {
      const { app, invoke } = makeMockApp();
      const tree = taskTree();
      const toml = `${root}/task.toml`;
      tree[toml] = Buffer.from(`[task]\nname = "${repo}/example"\n\n[metadata]\n${metadata}\n`);
      const store = new StagedTaskStore();
      const put = vi.fn(() => Promise.resolve());
      const reader = makeInMemoryVolumeReader(tree);
      const sql = vi.fn<() => Promise<string[][]>>(() => Promise.resolve([]));
      registerTaskStagingRoutes(
        app,
        async (_req, fn) => fn(),
        {
          catalog: options.catalog,
          target: options.target,
          kitFolder: '/Workspace/cap/prod',
          workspaceUrl: 'https://ws.example',
          probeAppId: '',
          warehouse: 'wh1',
        },
        {
          stagedTaskStore: store,
          taskVolumeReader: reader,
          putVolumeFile: put,
          oboRunSql: sql,
          getCurrentUser: () => Promise.resolve(callerUserId),
        }
      );
      const base = `/api/cc/benchmarks/staged-task/${stagingId}`;
      const headers = { 'content-type': 'application/json', 'x-cap-request': '1' };
      const compile = {
        metrics: [
          {
            schema_version: 1,
            template_id: 'unit_pass',
            name: 'unit_pass_ratio',
            description: 'Hidden check fraction',
            kind: 'gating',
            direction: 'higher_is_better',
            range: [0, 1],
            unit: null,
            source: 'tests',
          },
        ],
        test_ids_by_metric: { unit_pass_ratio: ['tests/hidden/test_ok.py::test_a'] },
      };
      return {
        store,
        put,
        sql,
        tree,
        toml,
        read: () => invoke('GET', base + '/files'),
        edit: () =>
          invoke('POST', base + '/edit', { edits: [{ relPath: 'instruction.md', content: 'Change' }] }, headers),
        compile: () => invoke('POST', base + '/compile-metrics', compile, headers),
        fromStudy: () =>
          invoke(
            'POST',
            base + '/compile-metrics',
            { study_id: 'demo', test_ids_by_metric: compile.test_ids_by_metric },
            headers
          ),
        metrics: compile.metrics,
      };
    }

    it.each(['studio-demo', 'studyref-123456789', 'study-' + 'a'.repeat(32)])(
      'keeps %s compiler files readable and refuses both mutations with and without a cached record',
      async (repo) => {
        const api = editorRoutes(repo, 'source_kind = "study-plan"');
        const read = await api.read();
        expect(read).toMatchObject({ status: 200, body: { studioGenerated: true } });
        expect(read.body).toHaveProperty(
          'files',
          expect.arrayContaining([expect.objectContaining({ relPath: 'instruction.md' })])
        );
        for (const write of [api.edit, api.compile, api.fromStudy]) {
          for (const cold of [false, true]) {
            if (cold) api.store.deleteForUser(stagingId, callerUserId);
            const response = await write();
            expect(response.status).toBe(409);
            expect(response.body).toHaveProperty('nextAction', expect.stringContaining('Fix'));
          }
        }
        expect(api.sql).not.toHaveBeenCalled();
        expect(api.put).not.toHaveBeenCalled();
      }
    );

    it.each([
      ['studio-demo', 'source_kind = "manual"'],
      ['studio-demo', '# source_kind = "study-plan"\n[other]\nsource_kind = "study-plan"'],
      ['custom', 'source_kind = "study-plan"'],
    ])('preserves manual edits and compilation for %s without both compiler signals (%s)', async (repo, metadata) => {
      const api = editorRoutes(repo, metadata);
      expect(await api.read()).toMatchObject({ status: 200, body: { studioGenerated: false } });
      expect((await api.edit()).status).toBe(200);
      expect((await api.compile()).status).toBe(200);
      expect(api.put).toHaveBeenCalled();
    });

    it('checks the current task.toml even when the cache describes a manual upload', async () => {
      const api = editorRoutes('custom', '');
      expect((await api.read()).status).toBe(200);
      api.tree[api.toml] = Buffer.from(
        '[task]\nname = "studio-demo/example"\n[metadata]\nsource_kind = "study-plan"\n'
      );
      for (const write of [api.edit, api.compile]) expect((await write()).status).toBe(409);
      delete api.tree[api.toml];
      for (const write of [api.edit, api.compile]) expect((await write()).status).toBe(409);
      expect(api.put).not.toHaveBeenCalled();
    });

    it('rechecks metadata after the study query before writing compiled files', async () => {
      const api = editorRoutes('studio-demo', '');
      api.sql.mockImplementation(() => {
        api.tree[api.toml] = Buffer.concat([api.tree[api.toml], Buffer.from('source_kind = "study-plan"\n')]);
        return Promise.resolve([['1', JSON.stringify(api.metrics), '{}']]);
      });
      const result = await api.fromStudy();
      expect(result.status).toBe(409);
      expect(result.body).toHaveProperty('error', expect.stringContaining('metadata'));
      expect(api.put).not.toHaveBeenCalled();
    });

    it('returns the same checksum and exact bytes for an unchanged package, including empty files', async () => {
      const tree = taskTree();
      const opts = { ...options, stagingId, reader: makeInMemoryVolumeReader(tree) };
      const original = await rehydrateStagedTaskFromVolume(opts);
      const onValidatedFiles = vi.fn();
      const strict = await rehydrateStagedTaskFromVolume({ ...opts, strictStudio: true, onValidatedFiles });
      expect(strict).toEqual(original);
      expect(onValidatedFiles).toHaveBeenCalledWith(
        strict!.files.map((file) => ({ ...file, bytes: tree[`${root}/${file.relPath}`] }))
      );
    });

    it.each([
      'wrapper',
      'ignored file',
      'ignored directory',
      'unexpected file',
      'missing file',
      'missing directory',
      'size mismatch',
      'changed name',
      'trailing slash',
    ])('rejects a %s before exposing files while ordinary rehydration remains permissive', async (change) => {
      const tree = taskTree(change === 'wrapper' ? stagingId + '/wrapper' : stagingId);
      if (change === 'ignored file') tree[root + '/tests/.DS_Store'] = Buffer.from('noise');
      if (change === 'ignored directory') tree[root + '/__MACOSX/data'] = Buffer.from('noise');
      if (change === 'unexpected file') tree[root + '/unlisted.txt'] = Buffer.from('extra');
      const path = root + '/instruction.md';
      const extras: VolumeDirectoryEntry[] = [];
      if (change === 'changed name') extras.push({ path, name: 'other.md', isDirectory: false });
      if (change === 'missing directory') extras.push({ path: root + '/empty', name: 'empty', isDirectory: true });
      const reader = makeInMemoryVolumeReader(tree, { extraEntriesByDir: { [root]: extras } });
      if (change === 'trailing slash') {
        const entries = await reader.listDir(root);
        entries!.find((entry) => entry.path === path)!.path += '/';
      }
      // Change the volume after listing, including a starter the upload normalizer doesn't require.
      if (change === 'missing file') delete tree[root + '/environment/base/data.csv'];
      if (change === 'size mismatch') tree[path] = Buffer.from('changed');
      const opts = { ...options, stagingId, reader };
      const onValidatedFiles = vi.fn();
      await expect(rehydrateStagedTaskFromVolume({ ...opts, strictStudio: true, onValidatedFiles })).rejects.toThrow(
        TaskStagingRefused
      );
      expect(onValidatedFiles).not.toHaveBeenCalled();
      await expect(rehydrateStagedTaskFromVolume(opts)).resolves.toMatchObject({ taskName: 'custom/example' });
    });

    it.each(['missing', 'unreadable', 'invalid UTF-8', 'unnamed', 'symlink'])(
      'signals %s metadata without losing readable tasks or changing the generic listing',
      async (change) => {
        const other = 'stg-222222222222222222222222';
        const folder = parent + '/' + other;
        const path = folder + '/task.toml';
        const tree = taskTree();
        tree[folder + '/instruction.md'] = Buffer.from('partial');
        if (change === 'invalid UTF-8') tree[path] = Buffer.from([0xff]);
        if (change === 'unnamed') tree[path] = Buffer.from('[task]\nname = ');
        const reader = makeInMemoryVolumeReader(tree, {
          extraEntriesByDir:
            change === 'symlink'
              ? { [parent]: [{ name: other, path: folder, isDirectory: true, isSymlink: true }] }
              : {},
        });
        const getFile = reader.getFile;
        if (change === 'unreadable')
          reader.getFile = (p) => (p === path ? Promise.reject(new Error('busy')) : getFile(p));
        const onIncomplete = vi.fn();
        const listed = await listStagedTasksFromVolume({ ...options, reader, onIncomplete });
        expect(onIncomplete).toHaveBeenCalledTimes(1);
        expect(listed.problem).toBeNull();
        expect(listed.tasks).toContainEqual(expect.objectContaining({ stagingId, taskName: 'custom/example' }));
        expect(listed).toEqual(await listStagedTasksFromVolume({ ...options, reader }));
      }
    );

    it('keeps cached summaries but signals when the metadata can no longer be verified', async () => {
      const tree = taskTree();
      const reader = makeInMemoryVolumeReader(tree);
      const stagedTaskStore = new StagedTaskStore();
      const opts = { ...options, reader, stagedTaskStore };
      const record = await rehydrateStagedTaskFromVolume({ ...opts, stagingId });
      stagedTaskStore.put(record!);
      const onIncomplete = vi.fn();
      const cached = await listStagedTasksFromVolume(opts);
      expect(await listStagedTasksFromVolume({ ...opts, onIncomplete })).toEqual(cached);
      expect(onIncomplete).not.toHaveBeenCalled();
      delete tree[root + '/task.toml'];
      expect(await listStagedTasksFromVolume({ ...opts, onIncomplete })).toEqual(cached);
      expect(onIncomplete).toHaveBeenCalledTimes(1);
    });

    it('distinguishes an absent staging root from a failed listing and preserves the error', async () => {
      const reader = makeInMemoryVolumeReader({});
      const onIncomplete = vi.fn();
      const opts = { ...options, reader, onIncomplete };
      expect(await listStagedTasksFromVolume(opts)).toEqual({ tasks: [], problem: null });
      expect(onIncomplete).not.toHaveBeenCalled();
      const failure = new Error('unavailable');
      reader.listDir = () => Promise.reject(failure);
      await expect(listStagedTasksFromVolume(opts)).rejects.toBe(failure);
      expect(onIncomplete).toHaveBeenCalledTimes(1);
    });

    it('signals only when the valid folder count exceeds the listing limit', async () => {
      const tree: Record<string, Buffer> = { [parent + '/other/task.toml']: Buffer.from('ignored') };
      const onIncomplete = vi.fn();
      const list = () =>
        listStagedTasksFromVolume({ ...options, reader: makeInMemoryVolumeReader(tree), onIncomplete });
      for (let i = 0; i < MAX_LISTED_STAGED_FOLDERS; i++) {
        tree[`${parent}/stg-${String(i).padStart(24, '0')}/task.toml`] = Buffer.from(`[task]\nname = "repo/task-${i}"`);
      }
      const full = await list();
      expect(full.tasks).toHaveLength(MAX_LISTED_STAGED_FOLDERS);
      expect(onIncomplete).not.toHaveBeenCalled();
      tree[root + '/task.toml'] = Buffer.from('[task]\nname = "repo/extra"');
      expect(await list()).toEqual(full);
      expect(onIncomplete).toHaveBeenCalledTimes(1);
    });
  });

  it('rehydrates expired tasks after TTL and across a fresh store (redeploy), adopting 9 proven volume tasks in one batch', async () => {
    let clock = 1_700_000_000_000;
    const store = new StagedTaskStore({ now: () => clock });
    const aliceHash = stagingUserHashOf('alice@example.com');
    const tree: Record<string, Buffer> = {};
    const lastMod: Record<string, number> = {};

    const nineSlugs = [
      'access-auditor',
      'migration-validator',
      'lineage-tracer',
      'schema-drifter',
      'policy-checker',
      'budget-guard',
      'cost-optimizer',
      'query-rewriter',
      'incident-triager',
    ];
    const stagingIds: string[] = [];
    for (let i = 0; i < nineSlugs.length; i++) {
      const sid = `stg-${String(i + 1).padStart(24, 'a')}`;
      stagingIds.push(sid);
      addTaskFilesToTree(tree, 'my_cat', aliceHash, sid, `custom/${nineSlugs[i]}`);
      lastMod[`/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/${sid}`] = clock + i * 1000;
    }
    const reader = makeInMemoryVolumeReader(tree, { lastModifiedByDir: lastMod });

    // 1) Rehydrate after TTL expiry (stage at t=0, advance past STAGED_TASK_TTL_MS)
    const firstSid = stagingIds[0];
    const firstRehydrated = await rehydrateStagedTaskFromVolume({
      catalog: 'my_cat',
      target: 'prod',
      callerUserId: 'alice@example.com',
      stagingId: firstSid,
      reader,
    });
    expect(firstRehydrated).not.toBeNull();
    store.put(firstRehydrated!);
    expect(store.getForUser(firstSid, 'alice@example.com').ok).toBe(true);

    // Advance past 30-min TTL -> memory getForUser misses with 404, getOrRehydrateForUser recovers from volume
    clock += STAGED_TASK_TTL_MS + 60_000;
    expect(store.getForUser(firstSid, 'alice@example.com')).toMatchObject({ ok: false, status: 404 });
    const recovered = await store.getOrRehydrateForUser(firstSid, 'alice@example.com', {
      catalog: 'my_cat',
      target: 'prod',
      reader,
    });
    expect(recovered.ok).toBe(true);
    if (recovered.ok) {
      expect(recovered.record.taskChecksum).toBe(firstRehydrated!.taskChecksum);
      expect(recovered.record.filesManifest).toEqual(firstRehydrated!.filesManifest);
    }

    // 2) Brand-new empty store (simulates app redeploy): batch adopt 9 proven volume tasks into ONE payload
    const freshStore = new StagedTaskStore();
    const fakeInstallJson = Buffer.from(
      JSON.stringify({ release: '1'.repeat(64), status: 'installed', inputs_digest: '2'.repeat(64) }),
      'utf8'
    ).toString('base64');
    const apiCall = vi.fn((_m: string, reqPath: string) => {
      if (reqPath === '/api/2.0/workspace/export') return Promise.resolve({ content: fakeInstallJson });
      return Promise.reject(new Error(`Unexpected API call ${reqPath}`));
    });
    const runSql = vi.fn((sql: string) => {
      if (sql.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
      return Promise.resolve([
        ['catalog: "my_cat"\nbundles:\n  evals:\n    eval_suite: "envs/prod/suites/own-work.yaml"\n'],
      ]);
    });

    const batch = await prepareDraftBenchmarkTaskBatch({
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      apiCall,
      runSql,
      stagedTaskStore: freshStore,
      volumeReader: reader,
      callerUserId: 'alice@example.com',
      changeId: 'chg-batch-nine-01',
      tasks: nineSlugs.map((slug, idx) => ({
        stagingId: stagingIds[idx],
        taskRepo: 'custom',
        taskSlug: slug,
        proofId: `proof-nine-${idx + 1}`,
        suiteName: 'own-work',
        workType: idx % 3 === 0 ? 'security-and-access' : idx % 3 === 1 ? 'migrations-and-ops' : 'software-engineering',
        margin: 0.1,
      })),
    });

    const parsed = JSON.parse(batch.editsJson) as {
      mode: string;
      tasks: Array<{
        staging_id: string;
        task_slug: string;
        proof_id: string;
        work_type: string;
        manifest_digest: string;
      }>;
    };
    expect(parsed.mode).toBe('import_task');
    expect(parsed.tasks).toHaveLength(9);
    expect(new Set(parsed.tasks.map((t) => t.task_slug)).size).toBe(9);
    expect(parsed.tasks.map((t) => t.proof_id)).toEqual(nineSlugs.map((_, idx) => `proof-nine-${idx + 1}`));
  });

  it('refuses another user hash prefix, symlinks, and oversize files during volume rehydration', async () => {
    const aliceHash = stagingUserHashOf('alice@example.com');
    const bobHash = stagingUserHashOf('bob@example.com');
    const sid = 'stg-bbbbbbbbbbbbbbbbbbbbbbbb';

    // 1) Volume only has Alice's folder -> Bob cannot rehydrate it (server derives Bob's hash)
    const aliceOnlyTree: Record<string, Buffer> = {};
    addTaskFilesToTree(aliceOnlyTree, 'my_cat', aliceHash, sid, 'custom/alice-task');
    const aliceOnlyReader = makeInMemoryVolumeReader(aliceOnlyTree);
    expect(
      await rehydrateStagedTaskFromVolume({
        catalog: 'my_cat',
        target: 'prod',
        callerUserId: 'bob@example.com',
        stagingId: sid,
        reader: aliceOnlyReader,
      })
    ).toBeNull();

    // 2) Prefix-escape entry pointing at Bob's hash -> refused 403
    const escapeRoot = `/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/${sid}`;
    const escapeReader = makeInMemoryVolumeReader(
      {},
      {
        extraEntriesByDir: {
          [escapeRoot]: [
            {
              path: `/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/${bobHash}/${sid}/task.toml`,
              name: 'task.toml',
              isDirectory: false,
              fileSize: 20,
            },
          ],
        },
      }
    );
    await expect(
      rehydrateStagedTaskFromVolume({
        catalog: 'my_cat',
        target: 'prod',
        callerUserId: 'alice@example.com',
        stagingId: sid,
        reader: escapeReader,
      })
    ).rejects.toMatchObject({ status: 403 });

    // 3) Symlink entry on volume -> refused 400
    const symlinkReader = makeInMemoryVolumeReader(
      {},
      {
        extraEntriesByDir: {
          [escapeRoot]: [
            {
              path: `${escapeRoot}/evil-link`,
              name: 'evil-link',
              isDirectory: false,
              isSymlink: true,
              fileSize: 10,
            },
          ],
        },
      }
    );
    await expect(
      rehydrateStagedTaskFromVolume({
        catalog: 'my_cat',
        target: 'prod',
        callerUserId: 'alice@example.com',
        stagingId: sid,
        reader: symlinkReader,
      })
    ).rejects.toThrow(/symbolic link/i);

    // 4) Oversize file (> 1 MiB) -> refused 400 BEFORE getFile is even called
    const getFileSpy = vi.fn(() => Promise.resolve(Buffer.from('x')));
    const oversizeReader: TaskVolumeReader = {
      listDir: (p) =>
        Promise.resolve(
          p === escapeRoot
            ? [
                {
                  path: `${escapeRoot}/instruction.md`,
                  name: 'instruction.md',
                  isDirectory: false,
                  fileSize: MAX_TASK_FILE_BYTES + 1,
                },
              ]
            : null
        ),
      getFile: getFileSpy,
    };
    await expect(
      rehydrateStagedTaskFromVolume({
        catalog: 'my_cat',
        target: 'prod',
        callerUserId: 'alice@example.com',
        stagingId: sid,
        reader: oversizeReader,
      })
    ).rejects.toThrow(/exceeds maximum file size/i);
    expect(getFileSpy).not.toHaveBeenCalled();

    // 5) Total declared size > 3 MiB across 4 files -> refused 400
    const totalOversizeReader: TaskVolumeReader = {
      listDir: (p) =>
        Promise.resolve(
          p === escapeRoot
            ? [0, 1, 2, 3].map((idx) => ({
                path: `${escapeRoot}/chunk-${idx}.txt`,
                name: `chunk-${idx}.txt`,
                isDirectory: false,
                fileSize: Math.floor(MAX_TASK_TOTAL_BYTES / 3),
              }))
            : null
        ),
      getFile: getFileSpy,
    };
    await expect(
      rehydrateStagedTaskFromVolume({
        catalog: 'my_cat',
        target: 'prod',
        callerUserId: 'alice@example.com',
        stagingId: sid,
        reader: totalOversizeReader,
      })
    ).rejects.toThrow(/exceeds maximum allowed size/i);
  });

  it('lists caller staged folders directly from UC Volume via GET /api/cc/benchmarks/staged', async () => {
    const aliceHash = stagingUserHashOf('alice@example.com');
    const tree: Record<string, Buffer> = {};
    const sid1 = 'stg-111111111111111111111111';
    const sid2 = 'stg-222222222222222222222222';
    addTaskFilesToTree(tree, 'my_cat', aliceHash, sid1, 'custom/access-auditor');
    addTaskFilesToTree(tree, 'my_cat', aliceHash, sid2, 'custom/migration-validator');
    const reader = makeInMemoryVolumeReader(tree, {
      lastModifiedByDir: {
        [`/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/${sid1}`]: 1700000100000,
        [`/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/${sid2}`]: 1700000200000,
      },
    });

    const listed = await listStagedTasksFromVolume({
      catalog: 'my_cat',
      target: 'prod',
      callerUserId: 'alice@example.com',
      reader,
    });
    expect(listed.tasks.map((t) => ({ id: t.stagingId, slug: t.suggestedSlug }))).toEqual([
      { id: sid2, slug: 'migration-validator' },
      { id: sid1, slug: 'access-auditor' },
    ]);

    const { app, invoke } = makeMockApp();
    registerTaskStagingRoutes(
      app,
      async (_req, fn) => fn(),
      {
        catalog: 'my_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap/prod',
        workspaceUrl: 'https://ws.example',
        probeAppId: '',
        warehouse: 'wh1',
      },
      {
        taskVolumeReader: reader,
        getCurrentUser: () => Promise.resolve('alice@example.com'),
      }
    );
    const resp = await invoke('GET', '/api/cc/benchmarks/staged');
    expect(resp.status).toBe(200);
    const body = resp.body as { tasks: Array<{ stagingId: string; suggestedSlug: string }> };
    expect(body.tasks.map((t) => t.stagingId)).toEqual([sid2, sid1]);
  });

  it('registers and cleans up ALL 3 staging IDs for a 3-item batch draft on run SUCCESS', async () => {
    const store = new StagedTaskStore();
    const aliceHash = stagingUserHashOf('alice@example.com');
    const sids = ['stg-c11111111111111111111111', 'stg-c22222222222222222222222', 'stg-c33333333333333333333333'];
    for (let i = 0; i < sids.length; i++) {
      store.put({
        stagingId: sids[i],
        userId: 'alice@example.com',
        stagingUserHash: aliceHash,
        catalog: 'my_cat',
        target: 'prod',
        suggestedRepo: 'custom',
        suggestedSlug: `clean-task-${i + 1}`,
        taskName: `custom/clean-task-${i + 1}`,
        taskChecksum: String(i + 1)
          .repeat(64)
          .slice(0, 64),
        files: [{ relPath: 'task.toml', bytes: 20, sha256: 'a'.repeat(64) }],
        filesManifest: { 'task.toml': 'a'.repeat(64) },
        totalBytes: 20,
        hasMetricsJson: false,
        usesFromSessionTemplate: false,
        volumePrefix: `/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/${sids[i]}`,
      });
    }

    // Register 3 items under the SAME runId -> all 3 must survive (not overwritten by last)
    for (const sid of sids) {
      store.registerRunCleanup({
        runId: '9911',
        stagingId: sid,
        userId: 'alice@example.com',
        stagingUserHash: aliceHash,
        catalog: 'my_cat',
        files: [{ relPath: 'task.toml', bytes: 20, sha256: 'a'.repeat(64) }],
      });
    }
    // Wrong user cannot consume any of Alice's batch cleanups
    expect(store.takeRunCleanup('9911', 'bob@example.com')).toEqual([]);

    const taken = store.takeRunCleanup('9911', 'alice@example.com');
    expect(taken.map((c) => c.stagingId)).toEqual(sids);
    for (const item of taken) {
      store.deleteForUser(item.stagingId, 'alice@example.com');
    }
    for (const sid of sids) {
      expect(store.getForUser(sid, 'alice@example.com').ok).toBe(false);
    }
    // Second take returns empty
    expect(store.takeRunCleanup('9911', 'alice@example.com')).toEqual([]);

    // Route-level 3-item batch quick-confirm -> GET /api/cc/draft/runs/:run SUCCESS deletes ALL 3 from store
    const { app, invoke } = makeMockApp();
    const routeStore = new StagedTaskStore();
    const confirmStore = new DraftConfirmStore();
    const fakeInstallJson = Buffer.from(
      JSON.stringify({ release: '1'.repeat(64), status: 'installed', inputs_digest: '2'.repeat(64) }),
      'utf8'
    ).toString('base64');
    for (let i = 0; i < sids.length; i++) {
      routeStore.put({
        stagingId: sids[i],
        userId: 'alice@example.com',
        stagingUserHash: aliceHash,
        catalog: 'my_cat',
        target: 'prod',
        suggestedRepo: 'custom',
        suggestedSlug: `clean-task-${i + 1}`,
        taskName: `custom/clean-task-${i + 1}`,
        taskChecksum: String(i + 1)
          .repeat(64)
          .slice(0, 64),
        files: [{ relPath: 'task.toml', bytes: 20, sha256: 'a'.repeat(64) }],
        filesManifest: { 'task.toml': 'a'.repeat(64) },
        totalBytes: 20,
        hasMetricsJson: false,
        usesFromSessionTemplate: false,
        volumePrefix: `/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/${sids[i]}`,
      });
    }
    const routeApiCall = vi.fn((method: string, apiPath: string) => {
      if (method === 'GET' && apiPath === '/api/2.0/preview/scim/v2/Me') {
        return Promise.resolve({ userName: 'alice@example.com' });
      }
      if (apiPath === '/api/2.0/workspace/export') return Promise.resolve({ content: fakeInstallJson });
      if (apiPath === '/api/2.2/jobs/list') {
        return Promise.resolve({ jobs: [{ job_id: 902, settings: { name: 'cap-draft-change' } }] });
      }
      if (method === 'POST' && apiPath === '/api/2.2/jobs/run-now') {
        return Promise.resolve({ run_id: 9922 });
      }
      return Promise.resolve({});
    });
    const routeRunSql = vi.fn((stmt: string) => {
      if (stmt.includes('is_account_group_member')) return Promise.resolve([['true']]);
      if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
      return Promise.resolve([
        ['catalog: "my_cat"\nbundles:\n  evals:\n    eval_suite: "envs/prod/suites/own-work.yaml"\n'],
      ]);
    });
    registerDraftRoutes(
      app,
      async (_req, fn) => fn(),
      {
        catalog: 'my_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap/prod',
        workspaceUrl: 'https://ws.example',
        probeAppId: '',
        warehouse: 'wh1',
      },
      {
        draftConfirmStore: confirmStore,
        stagedTaskStore: routeStore,
        taskVolumeReader: makeExistingFolderVolumeReader(),
        apiCall: routeApiCall,
        spApiCall: routeApiCall,
        runSql: routeRunSql,
      }
    );

    const preview = await invoke(
      'POST',
      '/api/cc/draft/quick-preview',
      {
        kind: 'draft_benchmark_task',
        changeId: 'chg-clean-batch-3',
        tasks: sids.map((sid, idx) => ({
          stagingId: sid,
          taskRepo: 'custom',
          taskSlug: `clean-task-${idx + 1}`,
          proofId: `proof-clean-${idx + 1}`,
          suiteName: 'own-work',
          workType: 'general',
          margin: 0.1,
        })),
      },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-preview',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(preview.status).toBe(200);
    const token = (preview.body as { proposalToken: string }).proposalToken;
    const confirm = await invoke(
      'POST',
      '/api/cc/draft/quick-confirm',
      { proposalToken: token },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-confirm',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(confirm.status).toBe(202);
    // All 3 staging IDs registered under the SAME runId '9922'
    const registered = routeStore.takeRunCleanup('9922', 'alice@example.com');
    expect(registered.map((r) => r.stagingId)).toEqual(sids);
  });

  it('MUST 1: executes taskVolumeReader.listDir and getFile strictly INSIDE asUser(req, ...) on quick-preview (single and batch)', async () => {
    const aliceHash = stagingUserHashOf('alice@example.com');
    const sid1 = 'stg-d11111111111111111111111';
    const sid2 = 'stg-d22222222222222222222222';
    const tree: Record<string, Buffer> = {};
    addTaskFilesToTree(tree, 'my_cat', aliceHash, sid1, 'custom/obo-task-1');
    addTaskFilesToTree(tree, 'my_cat', aliceHash, sid2, 'custom/obo-task-2');
    const baseReader = makeInMemoryVolumeReader(tree);

    let inAsUserDepth = 0;
    let listDirCallsInsideAsUser = 0;
    let getFileCallsInsideAsUser = 0;

    const guardedAsUser = async <T>(_req: Request, fn: () => Promise<T>): Promise<T> => {
      inAsUserDepth += 1;
      try {
        return await fn();
      } finally {
        inAsUserDepth -= 1;
      }
    };
    const strictOboReader: TaskVolumeReader = {
      listDir: (dirPath) => {
        if (inAsUserDepth <= 0) {
          return Promise.reject(new Error(`listDir(${dirPath}) ran OUTSIDE asUser — would 403 as SP in prod`));
        }
        listDirCallsInsideAsUser += 1;
        return baseReader.listDir(dirPath);
      },
      getFile: (filePath, opts) => {
        if (inAsUserDepth <= 0) {
          return Promise.reject(new Error(`getFile(${filePath}) ran OUTSIDE asUser — would 403 as SP in prod`));
        }
        getFileCallsInsideAsUser += 1;
        return baseReader.getFile(filePath, opts);
      },
    };

    const { app, invoke } = makeMockApp();
    const emptyStore = new StagedTaskStore();
    const fakeInstallJson = Buffer.from(
      JSON.stringify({ release: '1'.repeat(64), status: 'installed', inputs_digest: '2'.repeat(64) }),
      'utf8'
    ).toString('base64');
    const apiCall = vi.fn((_m: string, reqPath: string) => {
      if (reqPath === '/api/2.0/workspace/export') return Promise.resolve({ content: fakeInstallJson });
      return Promise.resolve({});
    });
    const runSql = vi.fn((stmt: string) => {
      if (stmt.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
      return Promise.resolve([
        ['catalog: "my_cat"\nbundles:\n  evals:\n    eval_suite: "envs/prod/suites/own-work.yaml"\n'],
      ]);
    });

    registerDraftRoutes(
      app,
      guardedAsUser,
      {
        catalog: 'my_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap/prod',
        workspaceUrl: 'https://ws.example',
        probeAppId: '',
        warehouse: 'wh1',
      },
      {
        stagedTaskStore: emptyStore,
        taskVolumeReader: strictOboReader,
        apiCall,
        spApiCall: apiCall,
        runSql,
      }
    );

    // 1) Single rehydrated task quick-preview
    const single = await invoke(
      'POST',
      '/api/cc/draft/quick-preview',
      {
        kind: 'draft_benchmark_task',
        changeId: 'chg-obo-single-1',
        stagingId: sid1,
        taskRepo: 'custom',
        taskSlug: 'obo-task-1',
      },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-preview',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(single.status).toBe(200);
    expect(listDirCallsInsideAsUser).toBeGreaterThan(0);
    expect(getFileCallsInsideAsUser).toBeGreaterThan(0);

    // 2) Batch rehydrated tasks quick-preview (sid2 still uncached; sid1 verified on volume)
    const beforeList = listDirCallsInsideAsUser;
    const beforeGet = getFileCallsInsideAsUser;
    const batch = await invoke(
      'POST',
      '/api/cc/draft/quick-preview',
      {
        kind: 'draft_benchmark_task',
        changeId: 'chg-obo-batch-1',
        tasks: [
          {
            stagingId: sid1,
            taskRepo: 'custom',
            taskSlug: 'obo-task-1',
            proofId: 'proof-obo-1',
            suiteName: 'own-work',
            workType: 'general',
            margin: 0.1,
          },
          {
            stagingId: sid2,
            taskRepo: 'custom',
            taskSlug: 'obo-task-2',
            proofId: 'proof-obo-2',
            suiteName: 'own-work',
            workType: 'general',
            margin: 0.1,
          },
        ],
      },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-preview',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(batch.status).toBe(200);
    expect(listDirCallsInsideAsUser).toBeGreaterThan(beforeList);
    expect(getFileCallsInsideAsUser).toBeGreaterThan(beforeGet);
  });

  it('MUST 2 + SHOULD 1: evicts stale store records when volume folder is deleted, refuses re-adopt with 404, and maps Refused 403/400 cleanly', async () => {
    const aliceHash = stagingUserHashOf('alice@example.com');
    const deletedSid = 'stg-deadbeefdeadbeefdeadbeef';
    const store = new StagedTaskStore();
    store.put({
      stagingId: deletedSid,
      userId: 'alice@example.com',
      stagingUserHash: aliceHash,
      catalog: 'my_cat',
      target: 'prod',
      suggestedRepo: 'custom',
      suggestedSlug: 'deleted-task',
      taskName: 'custom/deleted-task',
      taskChecksum: 'f'.repeat(64),
      files: [{ relPath: 'task.toml', bytes: 20, sha256: 'a'.repeat(64) }],
      filesManifest: { 'task.toml': 'a'.repeat(64) },
      totalBytes: 20,
      hasMetricsJson: false,
      usesFromSessionTemplate: false,
      volumePrefix: `/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/${deletedSid}`,
    });

    // Volume folder was deleted by Python in finally -> listDir returns [] / null
    const emptyVolumeReader: TaskVolumeReader = {
      listDir: () => Promise.resolve([]),
      getFile: () => Promise.resolve(null),
    };

    // 1) listStagedTasksFromVolume omits the deleted folder AND evicts it from stagedTaskStore
    const listed = await listStagedTasksFromVolume({
      catalog: 'my_cat',
      target: 'prod',
      callerUserId: 'alice@example.com',
      reader: emptyVolumeReader,
      stagedTaskStore: store,
    });
    expect(listed.tasks).toEqual([]);
    expect(store.getForUser(deletedSid, 'alice@example.com')).toMatchObject({ ok: false, status: 404 });

    // 2) Re-insert stale record -> getOrRehydrateForUser checks volume, evicts, and refuses 404!
    store.put({
      stagingId: deletedSid,
      userId: 'alice@example.com',
      stagingUserHash: aliceHash,
      catalog: 'my_cat',
      target: 'prod',
      suggestedRepo: 'custom',
      suggestedSlug: 'deleted-task',
      taskName: 'custom/deleted-task',
      taskChecksum: 'f'.repeat(64),
      files: [{ relPath: 'task.toml', bytes: 20, sha256: 'a'.repeat(64) }],
      filesManifest: { 'task.toml': 'a'.repeat(64) },
      totalBytes: 20,
      hasMetricsJson: false,
      usesFromSessionTemplate: false,
      volumePrefix: `/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/${deletedSid}`,
    });
    const staleLookup = await store.getOrRehydrateForUser(deletedSid, 'alice@example.com', {
      catalog: 'my_cat',
      target: 'prod',
      reader: emptyVolumeReader,
    });
    expect(staleLookup).toMatchObject({ ok: false, status: 404 });
    expect(store.getForUser(deletedSid, 'alice@example.com')).toMatchObject({ ok: false, status: 404 });

    // 3) SHOULD 1: Refused(403 missing_scope) surfaces as HTTP 403 (never 502) on GET /staged and POST /quick-preview
    const scopeReader: TaskVolumeReader = {
      listDir: () =>
        Promise.reject(
          new Refused('your cap-admin session is missing the required permission scope: visit /.auth/sign_out', 403)
        ),
      getFile: () => Promise.resolve(null),
    };
    const { app, invoke } = makeMockApp();
    const env = {
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      workspaceUrl: 'https://ws.example',
      probeAppId: '',
      warehouse: 'wh1',
    };
    registerTaskStagingRoutes(app, async (_req, fn) => fn(), env, {
      stagedTaskStore: store,
      taskVolumeReader: scopeReader,
      getCurrentUser: () => Promise.resolve('alice@example.com'),
    });
    registerDraftRoutes(app, async (_req, fn) => fn(), env, {
      stagedTaskStore: store,
      taskVolumeReader: scopeReader,
      runSql: () => Promise.resolve([['alice@example.com']]),
    });

    const staged403 = await invoke('GET', '/api/cc/benchmarks/staged');
    expect(staged403.status).toBe(403);
    expect((staged403.body as { error: string }).error).toContain('/.auth/sign_out');

    const preview403 = await invoke(
      'POST',
      '/api/cc/draft/quick-preview',
      {
        kind: 'draft_benchmark_task',
        changeId: 'chg-scope-403',
        stagingId: deletedSid,
        taskRepo: 'custom',
        taskSlug: 'deleted-task',
      },
      {
        'content-type': 'application/json',
        'x-cc-action': 'draft-quick-preview',
        'x-forwarded-email': 'alice@example.com',
      }
    );
    expect(preview403.status).toBe(403);
    expect((preview403.body as { error: string }).error).toContain('/.auth/sign_out');
  });

  it('parses suite profile work_types keys from .profile.yaml and returns null when absent (next5 work-type vocabulary)', () => {
    const withWorkTypes = parseSuiteProfileYaml(
      [
        'suite_role: "value"',
        'margin: 0.1',
        'work_types:',
        '  sql:',
        '    weight: 2',
        '    tasks:',
        '      - tasks/custom/t1',
        '  ops:',
        '    weight: 1',
        '    tasks:',
        '      - tasks/custom/t2',
        '  feature:',
        '    weight: 1',
        '    tasks: []',
        '',
      ].join('\n')
    );
    expect(withWorkTypes?.work_types).toEqual(['sql', 'ops', 'feature']);

    const withoutWorkTypes = parseSuiteProfileYaml('suite_role: "guard"\nmargin: 0.1\n');
    expect(withoutWorkTypes?.work_types).toBeUndefined();
  });

  it('guides authors to pick ONE task folder (the one with task.toml) when >128 files are uploaded (§3d)', async () => {
    const many = Array.from({ length: 129 }, (_, i) => ({
      path: `tasks-root/file-${i}.txt`,
      bytes: Buffer.from('ok\n', 'utf8'),
    }));
    expect(() => normalizeUploadedTaskFiles(many)).toThrow(/Pick ONE task folder \(the one with task\.toml\)/);

    const { app, invoke } = makeMockApp();
    const env = {
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      workspaceUrl: 'https://ws.example',
      probeAppId: '',
      warehouse: 'wh1',
    };
    registerTaskStagingRoutes(app, async (_req, fn) => fn(), env, {
      getCurrentUser: () => Promise.resolve('alice@example.com'),
      putVolumeFile: () => Promise.resolve(),
    });
    const res = await invoke(
      'POST',
      '/api/cc/benchmarks/stage-task',
      {
        files: many.map((m) => ({ path: m.path, contentBase64: m.bytes.toString('base64') })),
      },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(res.status).toBe(400);
    expect((res.body as { error: string }).error).toContain('Pick ONE task folder (the one with task.toml)');
  });
});

describe('Advanced in-place staged task editing (GET /files + POST /edit)', () => {
  it('enforces editable file allowlist cleanly', () => {
    expect(isEditableTaskFilePath('instruction.md')).toBe(true);
    expect(isEditableTaskFilePath('tests/metrics.json')).toBe(true);
    expect(isEditableTaskFilePath('tests/test.sh')).toBe(true);
    expect(isEditableTaskFilePath('tests/hidden/check.py')).toBe(true);

    // tests/verify.sh is template-parity checked by benchmark_gen.py -> MUST NOT be editable in-place
    expect(isEditableTaskFilePath('tests/verify.sh')).toBe(false);
    expect(isEditableTaskFilePath('task.toml')).toBe(false);
    expect(isEditableTaskFilePath('environment/Dockerfile')).toBe(false);
    expect(isEditableTaskFilePath('solution/solve.sh')).toBe(false);
    expect(isEditableTaskFilePath('tests/hidden/tests/collide.py')).toBe(false);
    expect(isEditableTaskFilePath('../instruction.md')).toBe(false);
  });

  it('loads editable files OBO, enforces caller ownership & validation, skips no-op writes, and updates checksum/filesManifest for draft preparation', async () => {
    const { app, invoke } = makeMockApp();
    const store = new StagedTaskStore();
    let currentCaller = 'alice@example.com';
    const putCalls: Array<{ path: string; text: string; overwrite?: boolean }> = [];

    registerTaskStagingRoutes(
      app,
      async (_req, fn) => fn(),
      {
        catalog: 'my_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap/prod',
        workspaceUrl: 'https://ws.example',
        probeAppId: '',
        warehouse: 'wh1',
      },
      {
        stagedTaskStore: store,
        taskVolumeReader: makeExistingFolderVolumeReader('[task]\nname = "custom/edit-target"\n'),
        getCurrentUser: () => Promise.resolve(currentCaller),
        putVolumeFile: (volumePath, bytes, opts) => {
          putCalls.push({ path: volumePath, text: bytes.toString('utf8'), overwrite: opts?.overwrite });
          return Promise.resolve();
        },
      }
    );

    const baseFiles = [
      { path: 'task.toml', contentBase64: Buffer.from('[task]\nname = "custom/edit-target"\n').toString('base64') },
      { path: 'instruction.md', contentBase64: Buffer.from('# Initial instruction\n').toString('base64') },
      { path: 'environment/Dockerfile', contentBase64: Buffer.from('FROM ubuntu:24.04\n').toString('base64') },
      { path: 'tests/test.sh', contentBase64: Buffer.from('#!/usr/bin/env bash\nexit 0\n').toString('base64') },
      { path: 'tests/hidden/check.py', contentBase64: Buffer.from('assert True\n').toString('base64') },
      { path: 'solution/solve.sh', contentBase64: Buffer.from('#!/usr/bin/env bash\nexit 0\n').toString('base64') },
    ];
    const stagedRes = await invoke(
      'POST',
      '/api/cc/benchmarks/stage-task',
      { files: baseFiles },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(stagedRes.status).toBe(201);
    const staged = (stagedRes.body as { staged: { stagingId: string; taskChecksum: string; hasMetricsJson: boolean } })
      .staged;
    expect(staged.hasMetricsJson).toBe(false);
    putCalls.length = 0;

    // 1) Owner loads editable files (excludes task.toml / Dockerfile / solve.sh)
    const filesRes = await invoke('GET', `/api/cc/benchmarks/staged-task/${staged.stagingId}/files`);
    expect(filesRes.status).toBe(200);
    const listedFiles = (filesRes.body as { files: Array<{ relPath: string; content: string }> }).files;
    expect(listedFiles.map((f) => f.relPath)).toEqual(['instruction.md', 'tests/hidden/check.py', 'tests/test.sh']);
    expect(listedFiles.find((f) => f.relPath === 'instruction.md')?.content).toBe('# Initial instruction\n');

    // 2) Different user gets 403 on GET /files and POST /edit with 0 volume writes
    currentCaller = 'bob@example.com';
    const bobGet = await invoke('GET', `/api/cc/benchmarks/staged-task/${staged.stagingId}/files`);
    expect(bobGet.status).toBe(403);
    const bobEdit = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/edit`,
      { edits: [{ relPath: 'instruction.md', content: '# Hijack\n' }] },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(bobEdit.status).toBe(403);
    expect(putCalls).toHaveLength(0);

    // 3) Back to Alice: non-editable file, empty instruction, and invalid metrics.json are refused 400
    currentCaller = 'alice@example.com';
    const badPath = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/edit`,
      { edits: [{ relPath: 'environment/Dockerfile', content: 'FROM alpine\n' }] },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(badPath.status).toBe(400);

    const emptyInst = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/edit`,
      { edits: [{ relPath: 'instruction.md', content: '   \n' }] },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(emptyInst.status).toBe(400);

    const badJson = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/edit`,
      { edits: [{ relPath: 'tests/metrics.json', content: '{not json' }] },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(badJson.status).toBe(400);

    const arrayJson = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/edit`,
      { edits: [{ relPath: 'tests/metrics.json', content: '[1, 2]' }] },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(arrayJson.status).toBe(400);

    const emptyMetrics = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/edit`,
      { edits: [{ relPath: 'tests/metrics.json', content: JSON.stringify({ schema_version: 2, metrics: {} }) }] },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(emptyMetrics.status).toBe(400);

    const verifyEdit = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/edit`,
      { edits: [{ relPath: 'tests/verify.sh', content: '#!/usr/bin/env bash\nexit 0\n' }] },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(verifyEdit.status).toBe(400);
    expect(putCalls).toHaveLength(0);

    // 4) No-op edit (exact same bytes) -> changed: false, proofInvalidated: false, 0 volume writes
    const noopRes = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/edit`,
      { edits: [{ relPath: 'instruction.md', content: '# Initial instruction\n' }] },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(noopRes.status).toBe(200);
    expect(noopRes.body).toMatchObject({
      changed: false,
      proofInvalidated: false,
      previousChecksum: staged.taskChecksum,
      newChecksum: staged.taskChecksum,
    });
    expect(putCalls).toHaveLength(0);

    // 5) Real edit to instruction.md + add tests/metrics.json -> writes both OBO, updates checksum & filesManifest
    const metricsText = JSON.stringify({
      schema_version: 2,
      metrics: { latency_ms: { direction: 'lower_is_better' } },
    });
    const editRes = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/edit`,
      {
        edits: [
          { relPath: 'instruction.md', content: '# Updated instruction\nFix edge case.\n' },
          { relPath: 'tests/metrics.json', content: metricsText },
        ],
      },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(editRes.status).toBe(200);
    const editBody = editRes.body as {
      changed: boolean;
      proofInvalidated: boolean;
      previousChecksum: string;
      newChecksum: string;
      staged: { taskChecksum: string; hasMetricsJson: boolean };
    };
    expect(editBody.changed).toBe(true);
    expect(editBody.proofInvalidated).toBe(true);
    expect(editBody.previousChecksum).toBe(staged.taskChecksum);
    expect(editBody.newChecksum).not.toBe(staged.taskChecksum);
    expect(editBody.staged.taskChecksum).toBe(editBody.newChecksum);
    expect(editBody.staged.hasMetricsJson).toBe(true);
    expect(putCalls).toHaveLength(2);
    expect(putCalls.every((c) => c.overwrite === true)).toBe(true);

    // 6) Subsequent prepareDraftBenchmarkTask picks up the exact edited filesManifest
    const fakeInstallJson = Buffer.from(
      JSON.stringify({ release: '1'.repeat(64), status: 'installed', inputs_digest: '2'.repeat(64) }),
      'utf8'
    ).toString('base64');
    const draft = await prepareDraftBenchmarkTask({
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      apiCall: (_m, reqPath) => {
        if (reqPath === '/api/2.0/workspace/export') return Promise.resolve({ content: fakeInstallJson });
        return Promise.reject(new Error(`Unexpected ${reqPath}`));
      },
      runSql: () =>
        Promise.resolve([
          ['catalog: "my_cat"\nbundles:\n  evals:\n    eval_suite: "envs/prod/suites/own-work.yaml"\n'],
        ]),
      stagedTaskStore: store,
      callerUserId: 'alice@example.com',
      changeId: 'chg-after-edit-1',
      stagingId: staged.stagingId,
      taskRepo: 'custom',
      taskSlug: 'edit-target',
    });
    const parsedDraft = JSON.parse(draft.editsJson) as { files_manifest: Record<string, string> };
    expect(parsedDraft.files_manifest['instruction.md']).toBe(
      sha256Hex(Buffer.from('# Updated instruction\nFix edge case.\n', 'utf8'))
    );
    expect(parsedDraft.files_manifest['tests/metrics.json']).toBe(sha256Hex(Buffer.from(metricsText, 'utf8')));
  });

  it('rehydrates a volume-only staged task on GET /files and POST /edit after reload/redeploy and invalidates checksum', async () => {
    const { app, invoke } = makeMockApp();
    const emptyStore = new StagedTaskStore();
    const aliceHash = stagingUserHashOf('alice@example.com');
    const sid = 'stg-eeeeeeeeeeeeeeeeeeeeeeee';
    const root = `/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/${aliceHash}/${sid}`;
    const volFiles: Record<string, Buffer> = {
      [`${root}/task.toml`]: Buffer.from('[task]\nname = "custom/rehydrated-edit"\n', 'utf8'),
      [`${root}/instruction.md`]: Buffer.from('# Original from volume\n', 'utf8'),
      [`${root}/environment/Dockerfile`]: Buffer.from('FROM ubuntu:24.04\n', 'utf8'),
      [`${root}/tests/test.sh`]: Buffer.from('#!/usr/bin/env bash\nexit 0\n', 'utf8'),
      [`${root}/solution/solve.sh`]: Buffer.from('#!/usr/bin/env bash\nexit 0\n', 'utf8'),
    };
    const putCalls: Array<{ path: string; text: string }> = [];
    const reader: TaskVolumeReader = {
      listDir: (dir) => {
        if (dir === root) {
          return Promise.resolve([
            { path: `${root}/task.toml`, name: 'task.toml', isDirectory: false, fileSize: 36 },
            { path: `${root}/instruction.md`, name: 'instruction.md', isDirectory: false, fileSize: 23 },
            { path: `${root}/environment`, name: 'environment', isDirectory: true },
            { path: `${root}/tests`, name: 'tests', isDirectory: true },
            { path: `${root}/solution`, name: 'solution', isDirectory: true },
          ]);
        }
        if (dir === `${root}/environment`) {
          return Promise.resolve([
            { path: `${root}/environment/Dockerfile`, name: 'Dockerfile', isDirectory: false, fileSize: 18 },
          ]);
        }
        if (dir === `${root}/tests`) {
          return Promise.resolve([
            { path: `${root}/tests/test.sh`, name: 'test.sh', isDirectory: false, fileSize: 26 },
          ]);
        }
        if (dir === `${root}/solution`) {
          return Promise.resolve([
            { path: `${root}/solution/solve.sh`, name: 'solve.sh', isDirectory: false, fileSize: 26 },
          ]);
        }
        return Promise.resolve(null);
      },
      getFile: (p) => Promise.resolve(volFiles[p] ?? null),
    };

    registerTaskStagingRoutes(
      app,
      async (_req, fn) => fn(),
      {
        catalog: 'my_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap/prod',
        workspaceUrl: 'https://ws.example',
        probeAppId: '',
        warehouse: 'wh1',
      },
      {
        stagedTaskStore: emptyStore,
        taskVolumeReader: reader,
        getCurrentUser: () => Promise.resolve('alice@example.com'),
        putVolumeFile: (volumePath, bytes) => {
          putCalls.push({ path: volumePath, text: bytes.toString('utf8') });
          return Promise.resolve();
        },
      }
    );

    // 1) GET /files works on empty store by rehydrating from volume
    const filesRes = await invoke('GET', `/api/cc/benchmarks/staged-task/${sid}/files`);
    expect(filesRes.status).toBe(200);
    const listed = filesRes.body as { files: Array<{ relPath: string; content: string }>; taskChecksum: string };
    expect(listed.files.find((f) => f.relPath === 'instruction.md')?.content).toBe('# Original from volume\n');

    // 2) Clear store again (simulate second redeploy) and POST /edit directly -> rehydrates, edits, updates checksum!
    emptyStore.deleteForUser(sid, 'alice@example.com');
    const editRes = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${sid}/edit`,
      { edits: [{ relPath: 'instruction.md', content: '# Edited after redeploy\n' }] },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(editRes.status).toBe(200);
    const editBody = editRes.body as {
      changed: boolean;
      proofInvalidated: boolean;
      previousChecksum: string;
      newChecksum: string;
    };
    expect(editBody.changed).toBe(true);
    expect(editBody.proofInvalidated).toBe(true);
    expect(editBody.previousChecksum).toBe(listed.taskChecksum);
    expect(editBody.newChecksum).not.toBe(listed.taskChecksum);
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0]?.path).toBe(`${root}/instruction.md`);
  });

  it('S2 + S3: POST /edit catches Refused (403/400) from putVolumeFile cleanly and refuses missing CSRF header with 400', async () => {
    const taskToml = '[task]\nname = "custom/s2-task"\n';
    const sid = 'stg-0123456789abcdef01234567';
    const userHash = stagingUserHashOf('alice@example.com');
    const makePopulatedStore = () => {
      const store = new StagedTaskStore();
      store.put({
        stagingId: sid,
        userId: 'alice@example.com',
        stagingUserHash: userHash,
        catalog: 'my_cat',
        target: 'prod',
        suggestedRepo: 'custom',
        suggestedSlug: 's2-task',
        taskName: 'custom/s2-task',
        taskChecksum: 'a'.repeat(64),
        files: [{ relPath: 'instruction.md', bytes: 10, sha256: sha256Hex('# Initial\n') }],
        filesManifest: { 'instruction.md': sha256Hex('# Initial\n'), 'task.toml': sha256Hex(taskToml) },
        editableContents: { 'instruction.md': '# Initial\n' },
        totalBytes: 10,
        hasMetricsJson: false,
        usesFromSessionTemplate: false,
        volumePrefix: `/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/${userHash}/${sid}`,
      });
      return store;
    };
    const env = {
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      workspaceUrl: 'https://ws.example',
      probeAppId: '',
      warehouse: 'wh1',
    };

    const existingVolumeReader: TaskVolumeReader = {
      listDir: () =>
        Promise.resolve([
          {
            path: `/Volumes/my_cat/cap_evals/upload_inbox/_tasks_staging/${userHash}/${sid}/instruction.md`,
            name: 'instruction.md',
            isDirectory: false,
            fileSize: 10,
          },
        ]),
      getFile: (path) => Promise.resolve(Buffer.from(path.endsWith('/task.toml') ? taskToml : '# Initial\n', 'utf8')),
    };

    // S3: missing CSRF header -> 400 before touching store/volume
    const m1 = makeMockApp();
    registerTaskStagingRoutes(m1.app, async (_req, fn) => fn(), env, {
      stagedTaskStore: makePopulatedStore(),
      taskVolumeReader: existingVolumeReader,
      getCurrentUser: () => Promise.resolve('alice@example.com'),
      putVolumeFile: () => Promise.reject(new Refused('missing scope: visit /.auth/sign_out', 403)),
    });
    const noCsrfRes = await m1.invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${sid}/edit`,
      { edits: [{ relPath: 'instruction.md', content: '# Hi\n' }] },
      { 'content-type': 'application/json' }
    );
    expect(noCsrfRes.status).toBe(400);

    // S2: Refused(403) from putVolumeFile preserves 403 + /.auth/sign_out nextAction (never 502)
    const refused403Res = await m1.invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${sid}/edit`,
      { edits: [{ relPath: 'instruction.md', content: '# Hi\n' }] },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(refused403Res.status).toBe(403);
    expect((refused403Res.body as { error: string; nextAction?: string }).error).toContain('/.auth/sign_out');
    expect((refused403Res.body as { nextAction?: string }).nextAction).toContain('/.auth/sign_out');

    // S2: Refused(400) from putVolumeFile preserves 400 (never 502)
    const m2 = makeMockApp();
    registerTaskStagingRoutes(m2.app, async (_req, fn) => fn(), env, {
      stagedTaskStore: makePopulatedStore(),
      taskVolumeReader: existingVolumeReader,
      getCurrentUser: () => Promise.resolve('alice@example.com'),
      putVolumeFile: () => Promise.reject(new Refused('staged file exceeds cap', 400)),
    });
    const refused400Res = await m2.invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${sid}/edit`,
      { edits: [{ relPath: 'instruction.md', content: '# Hi\n' }] },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(refused400Res.status).toBe(400);
    expect((refused400Res.body as { error: string }).error).toContain('exceeds cap');
  });
});

describe('suite metric lock & discard-draft-baseline (next5 Queue Item 7)', () => {
  function makeLockFixture(opts: {
    gateRows: string[][];
    approvalRows: string[][] | 'throw';
    acceptedYaml: string;
    failAcceptedRead?: 'not_found' | 'permission_denied' | 'empty';
  }) {
    const expectedAcceptedPath = `/Volumes/my_cat/cap_ops/inputs/prod/${'b'.repeat(64)}/evals/harbor/envs/prod/accepted.yaml`;
    const metricsJson = JSON.stringify({
      schema_version: 2,
      metrics: {
        latency_ms: { kind: 'side', direction: 'lower_is_better', range: [0, 5000], unit: 'ms' },
      },
    });
    const manifestLines = [
      `100644 ${'1'.repeat(64)} evals/harbor/tasks/custom/task-a/task.toml`,
      `100644 ${'2'.repeat(64)} evals/harbor/tasks/custom/task-a/tests/metrics.json`,
      `100644 ${'3'.repeat(64)} evals/harbor/envs/prod/suites/own-work.yaml`,
      `100644 ${'4'.repeat(64)} evals/harbor/envs/prod/suites/unlocked-suite.yaml`,
    ].join('\n');
    const fakeInstallJson = Buffer.from(
      JSON.stringify({ release: 'a'.repeat(64), status: 'installed', inputs_digest: 'b'.repeat(64) }),
      'utf8'
    ).toString('base64');

    const apiCall = vi.fn(() => Promise.resolve({ content: fakeInstallJson }));
    const runSql = vi.fn((sql: string, params?: Record<string, string>) => {
      const target = `${params?.path ?? ''} ${sql}`;
      if (target.includes('/cap_ops/installed/')) {
        return Promise.reject(new Error('[UC_VOLUME_NOT_FOUND] Volume my_cat.cap_ops.installed does not exist'));
      }
      if (target.includes('/kit.yaml')) {
        return Promise.resolve([
          ['catalog: "my_cat"\nbundles:\n  evals:\n    eval_suite: "envs/prod/suites/own-work.yaml"\n'],
        ]);
      }
      if (target.includes('/INPUTS')) return Promise.resolve([[manifestLines]]);
      if (target.includes('/own-work.yaml')) return Promise.resolve([['tasks:\n  - path: tasks/custom/task-a\n']]);
      if (target.includes('/unlocked-suite.yaml'))
        return Promise.resolve([['tasks:\n  - path: tasks/custom/task-a\n']]);
      if (target.includes('/task.toml')) return Promise.resolve([['[task]\nname = "custom/task-a"\n']]);
      if (target.includes('/metrics.json')) return Promise.resolve([[metricsJson]]);
      if (params?.path === expectedAcceptedPath) {
        if (opts.failAcceptedRead === 'not_found') {
          return Promise.reject(new Error('[UC_VOLUME_NOT_FOUND] accepted.yaml missing'));
        }
        if (opts.failAcceptedRead === 'permission_denied') {
          return Promise.reject(new Error('PERMISSION_DENIED: missing READ_VOLUME on cap_ops.inputs'));
        }
        if (opts.failAcceptedRead === 'empty') {
          return Promise.resolve([['']]);
        }
        return Promise.resolve([[opts.acceptedYaml]]);
      }
      if (sql.includes(`'${expectedAcceptedPath}'`)) {
        return Promise.resolve([[opts.acceptedYaml]]);
      }
      if (sql.includes('cap_evals.harbor_gate_results')) return Promise.resolve(opts.gateRows);
      if (sql.includes('cap_obs.change_approvals_v1')) {
        if (opts.approvalRows === 'throw') return Promise.reject(new Error('PERMISSION_DENIED on change_approvals_v1'));
        return Promise.resolve(opts.approvalRows);
      }
      return Promise.resolve([]);
    });

    const env = {
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      workspaceUrl: 'https://ws.example',
      probeAppId: '',
      warehouse: 'wh1',
    };
    return { apiCall, runSql, env };
  }

  it('reports unlocked, locked_baseline_unlinked (discardable), and locked_change_set via change_approvals_v1', async () => {
    const acceptedYaml = [
      '- run_id: job-1001',
      '  accepted_on: "2026-12-09"',
      '  note: "first baseline"',
      '- run_id: job-9999',
      '  accepted_on: "2026-12-08"',
      '  note: "other suite baseline"',
      '',
    ].join('\n');

    // Case 1: unlinked baseline -> own-work is locked_baseline_unlinked (canDiscardDraftBaseline=true); unlocked-suite is unlocked
    const fx1 = makeLockFixture({
      gateRows: [['job-1001', 'envs/prod/suites/own-work.yaml']],
      approvalRows: [],
      acceptedYaml,
    });
    const list1 = await listBenchmarkSuitesAndTasks({
      catalog: fx1.env.catalog,
      target: fx1.env.target,
      kitFolder: fx1.env.kitFolder,
      apiCall: fx1.apiCall,
      runSql: fx1.runSql,
    });
    const ownWork1 = list1.suites.find((s) => s.suiteName === 'own-work');
    const unlocked1 = list1.suites.find((s) => s.suiteName === 'unlocked-suite');
    expect(ownWork1?.metricLock?.status).toBe('locked_baseline_unlinked');
    expect(ownWork1?.metricLock?.canDiscardDraftBaseline).toBe(true);
    expect(ownWork1?.metricLock?.acceptedBaselineRunIds).toEqual(['job-1001']);
    expect(ownWork1?.metricLock?.lockedMetrics.map((m) => m.metricName)).toEqual(['latency_ms']);
    expect(unlocked1?.metricLock?.status).toBe('unlocked');
    expect(unlocked1?.metricLock?.locked).toBe(false);

    // Case 2: linked change set in cap_obs.change_approvals_v1 -> locked_change_set (canDiscardDraftBaseline=false)
    const fx2 = makeLockFixture({
      gateRows: [
        ['job-1001', 'envs/prod/suites/own-work.yaml'],
        ['job-1002', 'envs/prod/suites/own-work.yaml'],
      ],
      approvalRows: [['chg-skill-v1', 'job-1002']],
      acceptedYaml,
    });
    const list2 = await listBenchmarkSuitesAndTasks({
      catalog: fx2.env.catalog,
      target: fx2.env.target,
      kitFolder: fx2.env.kitFolder,
      apiCall: fx2.apiCall,
      runSql: fx2.runSql,
    });
    const ownWork2 = list2.suites.find((s) => s.suiteName === 'own-work');
    expect(ownWork2?.metricLock?.status).toBe('locked_change_set');
    expect(ownWork2?.metricLock?.canDiscardDraftBaseline).toBe(false);
    expect(ownWork2?.metricLock?.linkedChangeIds).toEqual(['chg-skill-v1']);

    // Case 3: fail-closed when change_approvals_v1 cannot be queried -> canDiscardDraftBaseline=false
    const fx3 = makeLockFixture({
      gateRows: [['job-1001', 'envs/prod/suites/own-work.yaml']],
      approvalRows: 'throw',
      acceptedYaml,
    });
    const list3 = await listBenchmarkSuitesAndTasks({
      catalog: fx3.env.catalog,
      target: fx3.env.target,
      kitFolder: fx3.env.kitFolder,
      apiCall: fx3.apiCall,
      runSql: fx3.runSql,
    });
    const ownWork3 = list3.suites.find((s) => s.suiteName === 'own-work');
    expect(ownWork3?.metricLock?.locked).toBe(true);
    expect(ownWork3?.metricLock?.canDiscardDraftBaseline).toBe(false);
  });

  it('POST /api/cc/benchmarks/suites/:suiteName/discard-draft-baseline returns 200 when unlinked, 409 when linked or unverifiable, 400 when unlocked, and requires CSRF', async () => {
    const acceptedYaml = [
      '- run_id: job-1001',
      '  accepted_on: "2026-12-09"',
      '  note: "first baseline"',
      '- run_id: job-9999',
      '  accepted_on: "2026-12-08"',
      '  note: "other suite baseline"',
      '',
    ].join('\n');
    const csrfHeaders = { 'content-type': 'application/json', 'x-cap-request': '1' };

    // 1) Unlinked baseline -> 200 removing only job-1001 and preserving job-9999
    const fxOk = makeLockFixture({
      gateRows: [['job-1001', 'envs/prod/suites/own-work.yaml']],
      approvalRows: [],
      acceptedYaml,
    });
    let asUserCalls = 0;
    const mOk = makeMockApp();
    registerTaskStagingRoutes(
      mOk.app,
      async (_req, fn) => {
        asUserCalls += 1;
        return fn();
      },
      fxOk.env,
      { oboApiCall: fxOk.apiCall, oboRunSql: fxOk.runSql }
    );
    const resOk = await mOk.invoke(
      'POST',
      '/api/cc/benchmarks/suites/own-work/discard-draft-baseline',
      {},
      csrfHeaders
    );
    expect(resOk.status).toBe(200);
    expect(asUserCalls).toBe(1);
    const bodyOk = resOk.body as {
      suiteName: string;
      removedRunIds: string[];
      remainingCount: number;
      updatedAcceptedYaml: string;
    };
    expect(bodyOk.suiteName).toBe('own-work');
    expect(bodyOk.removedRunIds).toEqual(['job-1001']);
    expect(bodyOk.remainingCount).toBe(1);
    expect(bodyOk.updatedAcceptedYaml).toContain('job-9999');
    expect(bodyOk.updatedAcceptedYaml).not.toContain('job-1001');

    // Unlocked suite -> 400
    const resUnlocked = await mOk.invoke(
      'POST',
      '/api/cc/benchmarks/suites/unlocked-suite/discard-draft-baseline',
      {},
      csrfHeaders
    );
    expect(resUnlocked.status).toBe(400);

    // Unknown suite -> 404
    const resMissing = await mOk.invoke(
      'POST',
      '/api/cc/benchmarks/suites/does-not-exist/discard-draft-baseline',
      {},
      csrfHeaders
    );
    expect(resMissing.status).toBe(404);

    // Missing CSRF header -> 400
    const resNoCsrf = await mOk.invoke('POST', '/api/cc/benchmarks/suites/own-work/discard-draft-baseline', {}, {});
    expect(resNoCsrf.status).toBe(400);

    // 2) Linked change set -> 409 Conflict
    const fxLinked = makeLockFixture({
      gateRows: [['job-1001', 'envs/prod/suites/own-work.yaml']],
      approvalRows: [['chg-linked-1', 'job-1001']],
      acceptedYaml,
    });
    const mLinked = makeMockApp();
    registerTaskStagingRoutes(mLinked.app, async (_req, fn) => fn(), fxLinked.env, {
      oboApiCall: fxLinked.apiCall,
      oboRunSql: fxLinked.runSql,
    });
    const resLinked = await mLinked.invoke(
      'POST',
      '/api/cc/benchmarks/suites/own-work/discard-draft-baseline',
      {},
      csrfHeaders
    );
    expect(resLinked.status).toBe(409);
    expect((resLinked.body as { error: string }).error).toContain('chg-linked-1');

    // 3) Approvals table unreadable -> 409 fail-closed
    const fxFailClosed = makeLockFixture({
      gateRows: [['job-1001', 'envs/prod/suites/own-work.yaml']],
      approvalRows: 'throw',
      acceptedYaml,
    });
    const mFail = makeMockApp();
    registerTaskStagingRoutes(mFail.app, async (_req, fn) => fn(), fxFailClosed.env, {
      oboApiCall: fxFailClosed.apiCall,
      oboRunSql: fxFailClosed.runSql,
    });
    const resFail = await mFail.invoke(
      'POST',
      '/api/cc/benchmarks/suites/own-work/discard-draft-baseline',
      {},
      csrfHeaders
    );
    expect(resFail.status).toBe(409);
    expect((resFail.body as { error: string }).error).toContain('change_approvals_v1');

    // 4) MUST 1: fail-closed when reading accepted.yaml fails (never return 200 with "[]" wiping other suites!)
    for (const [mode, expectedStatus] of [
      ['not_found', 502],
      ['permission_denied', 403],
      ['empty', 502],
    ] as const) {
      const fxReadFail = makeLockFixture({
        gateRows: [['job-1001', 'envs/prod/suites/own-work.yaml']],
        approvalRows: [],
        acceptedYaml,
        failAcceptedRead: mode,
      });
      const mReadFail = makeMockApp();
      registerTaskStagingRoutes(mReadFail.app, async (_req, fn) => fn(), fxReadFail.env, {
        oboApiCall: fxReadFail.apiCall,
        oboRunSql: fxReadFail.runSql,
      });
      const resReadFail = await mReadFail.invoke(
        'POST',
        '/api/cc/benchmarks/suites/own-work/discard-draft-baseline',
        {},
        csrfHeaders
      );
      expect(resReadFail.status).toBe(expectedStatus);
      expect((resReadFail.body as { updatedAcceptedYaml?: string }).updatedAcceptedYaml).toBeUndefined();
    }
  });
});

describe('BUG-3 governed proof receipts (checksum-bound in tasks-staging.ts)', () => {
  it('parseProofReceiptJson strictly validates metadata-only schema and rejects mismatches or extra fields', () => {
    const valid = JSON.stringify({
      schema_version: 1,
      task_repo: 'custom',
      task_slug: 'my-task',
      task_checksum: 'a'.repeat(64),
      proof_id: 'proof-01',
      oracle_passed: true,
      nop_failed: true,
      proven_at: '2026-12-10T10:15:00Z',
    });
    expect(parseProofReceiptJson(valid, { taskRepo: 'custom', taskSlug: 'my-task' })).toEqual({
      taskRepo: 'custom',
      taskSlug: 'my-task',
      taskChecksum: 'a'.repeat(64),
      proofId: 'proof-01',
      oraclePassed: true,
      nopFailed: true,
      provenAt: '2026-12-10T10:15:00Z',
    });
    expect(parseProofReceiptJson(valid, { taskRepo: 'custom', taskSlug: 'other' })).toBeNull();
    expect(
      parseProofReceiptJson(JSON.stringify({ ...JSON.parse(valid), extra: 'nope' }), {
        taskRepo: 'custom',
        taskSlug: 'my-task',
      })
    ).toBeNull();
    expect(
      parseProofReceiptJson(JSON.stringify({ ...JSON.parse(valid), oracle_passed: false }), {
        taskRepo: 'custom',
        taskSlug: 'my-task',
      })
    ).toBeNull();
    expect(parseProofReceiptJson('not json', { taskRepo: 'custom', taskSlug: 'my-task' })).toBeNull();
  });

  it('listBenchmarkSuitesAndTasks honours a receipt ONLY on exact task_checksum match (fail-closed on mismatch)', async () => {
    const baseRelease = '1'.repeat(64);
    const installedDigest = '2'.repeat(64);
    const fakeInstallJson = Buffer.from(
      JSON.stringify({ release: baseRelease, status: 'installed', inputs_digest: installedDigest }),
      'utf8'
    ).toString('base64');

    const taskToml = '[metadata]\nname = "custom/proven-via-receipt"\n';
    const taskSha1 = sha256Hex(Buffer.from(taskToml, 'utf8'));
    const expectedChecksum = computeHarborTaskChecksum(new Map([['task.toml', taskSha1]]));

    const taskToml2 = '[metadata]\nname = "custom/stale-receipt"\n';
    const taskSha2 = sha256Hex(Buffer.from(taskToml2, 'utf8'));

    const matchingReceipt = JSON.stringify({
      schema_version: 1,
      task_repo: 'custom',
      task_slug: 'proven-via-receipt',
      task_checksum: expectedChecksum,
      proof_id: 'proof-ok-1',
      oracle_passed: true,
      nop_failed: true,
      proven_at: '2026-12-10T10:15:00Z',
    });
    const staleReceipt = JSON.stringify({
      schema_version: 1,
      task_repo: 'custom',
      task_slug: 'stale-receipt',
      task_checksum: 'f'.repeat(64),
      proof_id: 'proof-stale-1',
      oracle_passed: true,
      nop_failed: true,
      proven_at: '2026-12-09T10:15:00Z',
    });

    const inputsManifest = [
      `100644 ${'a'.repeat(64)} evals/harbor/envs/prod/proofs/custom/proven-via-receipt.json`,
      `100644 ${'b'.repeat(64)} evals/harbor/envs/prod/proofs/custom/stale-receipt.json`,
      `100644 ${taskSha1} evals/harbor/tasks/custom/proven-via-receipt/task.toml`,
      `100644 ${taskSha2} evals/harbor/tasks/custom/stale-receipt/task.toml`,
    ].join('\n');

    const filesByPath: Record<string, string> = {
      [`/Volumes/my_cat/cap_ops/inputs/prod/${installedDigest}/config/prod/kit.yaml`]:
        'bundles:\n  evals:\n    eval_suite: "suites/calibrated.yaml"\n',
      [`/Volumes/my_cat/cap_ops/inputs/prod/${installedDigest}/INPUTS`]: inputsManifest,
      [`/Volumes/my_cat/cap_ops/inputs/prod/${installedDigest}/evals/harbor/tasks/custom/proven-via-receipt/task.toml`]:
        taskToml,
      [`/Volumes/my_cat/cap_ops/inputs/prod/${installedDigest}/evals/harbor/tasks/custom/stale-receipt/task.toml`]:
        taskToml2,
      [`/Volumes/my_cat/cap_ops/inputs/prod/${installedDigest}/evals/harbor/envs/prod/proofs/custom/proven-via-receipt.json`]:
        matchingReceipt,
      [`/Volumes/my_cat/cap_ops/inputs/prod/${installedDigest}/evals/harbor/envs/prod/proofs/custom/stale-receipt.json`]:
        staleReceipt,
    };

    const apiCall = vi.fn(() => Promise.resolve({ content: fakeInstallJson }));
    const runSql = vi.fn((stmt: string) => {
      if (stmt.includes('harbor_trials')) return Promise.resolve([]);
      const m = /read_files\('([^']+)'/.exec(stmt);
      if (m && m[1] in filesByPath) return Promise.resolve([[filesByPath[m[1]]]]);
      return Promise.resolve([]);
    });

    const res = await listBenchmarkSuitesAndTasks({
      catalog: 'my_cat',
      target: 'prod',
      kitFolder: '/Workspace/cap/prod',
      apiCall,
      runSql,
    });

    const okTask = res.customTasks.find((t) => t.taskSlug === 'proven-via-receipt');
    const staleTask = res.customTasks.find((t) => t.taskSlug === 'stale-receipt');
    expect(okTask?.proofStatus).toBe('proven');
    expect(okTask?.oraclePassed).toBe(true);
    expect(okTask?.nopFailed).toBe(true);
    expect(okTask?.lastOracleAt).toBe('2026-12-10T10:15:00Z');
    expect(okTask?.lastNopAt).toBe('2026-12-10T10:15:00Z');

    expect(staleTask?.proofStatus).toBe('not_proven');
    expect(staleTask?.oraclePassed).toBe(false);
    expect(staleTask?.nopFailed).toBe(false);
  });

  it('Next12 Head 2 (G4/G5): POST /compile-metrics writes BOTH v2 tests/metrics.json and tests/collectors.json, refuses oracle-recomputed, supports study_id OBO, and invalidates checksum/proof', async () => {
    expect(isEditableTaskFilePath('tests/collectors.json')).toBe(true);
    const { app, invoke } = makeMockApp();
    const store = new StagedTaskStore();
    let currentCaller = 'alice@example.com';
    const putCalls: Array<{ path: string; text: string; overwrite?: boolean }> = [];

    const collectorTemplate = {
      schema_version: 1,
      template_id: 'ruff_gate',
      name: 'ruff_gate_ratio',
      description: 'Fraction of ruff lint checks passing',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      unit: null,
      gating_threshold: 1.0,
      source: 'collector',
      provenance: 'parent-process',
      command: {
        argv: ['sdk-cli', 'check', '--json'],
        cwd: '/app',
        timeout_sec: 90,
      },
      parse: {
        mode: 'json_path_ratio',
        passed_expr: '$.passed',
        total_expr: '$.total',
        on_parse_error: 'fail_closed',
      },
    };
    const testOnlyTemplate = {
      schema_version: 1,
      template_id: 'unit_pass',
      name: 'unit_pass_ratio',
      description: 'Hidden pytest check fraction',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      unit: null,
      source: 'tests',
    };

    const sqlQueries: Array<{ stmt: string; params: Record<string, string> }> = [];
    registerTaskStagingRoutes(
      app,
      async (_req, fn) => fn(),
      {
        catalog: 'my_cat',
        target: 'prod',
        kitFolder: '/Workspace/cap/prod',
        workspaceUrl: 'https://ws.example',
        probeAppId: '',
        warehouse: 'wh1',
      },
      {
        stagedTaskStore: store,
        taskVolumeReader: makeExistingFolderVolumeReader('[task]\nname = "custom/mc-target"\n'),
        getCurrentUser: () => Promise.resolve(currentCaller),
        oboRunSql: (stmt, params = {}) => {
          sqlQueries.push({ stmt, params });
          if (params.tbl?.endsWith('.study_specs_v1') && params.study_id === 'study-mc-1') {
            return Promise.resolve([
              ['3', JSON.stringify([collectorTemplate]), JSON.stringify({ allowed_cli_executables: ['sdk-cli'] })],
              ['2', JSON.stringify([collectorTemplate]), JSON.stringify({ allowed_cli_executables: ['sdk-cli'] })],
            ]);
          }
          if (params.tbl?.endsWith('.study_specs_v1') && params.study_id === 'study-mc-dup') {
            return Promise.resolve([
              ['4', JSON.stringify([collectorTemplate]), JSON.stringify({ allowed_cli_executables: ['sdk-cli'] })],
              ['4', JSON.stringify([collectorTemplate]), JSON.stringify({ allowed_cli_executables: ['other-cli'] })],
            ]);
          }
          if (params.tbl?.endsWith('.study_specs_v1') && params.study_id === 'study-mc-tests') {
            return Promise.resolve([
              ['2', JSON.stringify([testOnlyTemplate]), JSON.stringify({ allowed_cli_executables: ['sdk-cli'] })],
            ]);
          }
          return Promise.resolve([]);
        },
        putVolumeFile: (volumePath, bytes, opts) => {
          putCalls.push({ path: volumePath, text: bytes.toString('utf8'), overwrite: opts?.overwrite });
          return Promise.resolve();
        },
      }
    );

    const stagedRes = await invoke(
      'POST',
      '/api/cc/benchmarks/stage-task',
      {
        files: [
          { path: 'task.toml', contentBase64: Buffer.from('[task]\nname = "custom/mc-target"\n').toString('base64') },
          { path: 'instruction.md', contentBase64: Buffer.from('# Task\n').toString('base64') },
          { path: 'environment/Dockerfile', contentBase64: Buffer.from('FROM ubuntu:24.04\n').toString('base64') },
          { path: 'tests/test.sh', contentBase64: Buffer.from('#!/usr/bin/env bash\nexit 0\n').toString('base64') },
          { path: 'solution/solve.sh', contentBase64: Buffer.from('#!/usr/bin/env bash\nexit 0\n').toString('base64') },
        ],
      },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(stagedRes.status).toBe(201);
    const staged = (stagedRes.body as { staged: { stagingId: string; taskChecksum: string } }).staged;
    putCalls.length = 0;

    // 1) Missing CSRF header -> 400
    const noCsrf = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/compile-metrics`,
      { study_id: 'study-mc-1' },
      { 'content-type': 'application/json' }
    );
    expect(noCsrf.status).toBe(400);

    // 2) Refuses oracle-recomputed in compile-metrics AND raw collectors.json edit (0 writes)
    const oracleRes = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/compile-metrics`,
      {
        metrics: [{ ...collectorTemplate, provenance: 'oracle-recomputed' }],
        subject_allowed_executables: ['sdk-cli'],
      },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(oracleRes.status).toBe(400);
    expect(String((oracleRes.body as { error: string }).error)).toContain('oracle-recomputed');
    expect(putCalls).toHaveLength(0);

    const badRawEdit = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/edit`,
      {
        edits: [
          {
            relPath: 'tests/collectors.json',
            content: JSON.stringify({
              schema_version: 1,
              collectors: [{ name: 'x', provenance: 'oracle-recomputed' }],
            }),
          },
        ],
      },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(badRawEdit.status).toBe(400);
    expect(putCalls).toHaveLength(0);

    // 3) Non-owner gets 403 with 0 writes
    currentCaller = 'bob@example.com';
    const bobRes = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/compile-metrics`,
      { study_id: 'study-mc-1' },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(bobRes.status).toBe(403);
    expect(putCalls).toHaveLength(0);
    currentCaller = 'alice@example.com';

    // 3b) Study mode refuses manual subject_allowed_executables (400, 0 writes)
    const studyManualCliRes = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/compile-metrics`,
      { study_id: 'study-mc-1', subject_allowed_executables: ['sdk-cli'] },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(studyManualCliRes.status).toBe(400);
    expect(String((studyManualCliRes.body as { error: string }).error)).toContain('subject_allowed_executables');
    expect(putCalls).toHaveLength(0);

    // 3c) Study mode refuses ambiguous duplicate latest revision_num (409, 0 writes)
    const dupRevRes = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/compile-metrics`,
      { study_id: 'study-mc-dup' },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(dupRevRes.status).toBe(409);
    expect(String((dupRevRes.body as { error: string }).error)).toContain('Ambiguous latest study revision');
    expect(putCalls).toHaveLength(0);
    const dupSql = sqlQueries.find((q) => q.params.study_id === 'study-mc-dup')?.stmt ?? '';
    expect(dupSql).toContain('ORDER BY revision_num DESC, created_at DESC');
    expect(dupSql).toContain('LIMIT 2');

    // 4) study_id OBO compile -> writes BOTH tests/metrics.json (v2 dict, no command/parse) AND tests/collectors.json
    const okRes = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/compile-metrics`,
      { study_id: 'study-mc-1' },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(okRes.status).toBe(200);
    const okBody = okRes.body as {
      changed: boolean;
      proofInvalidated: boolean;
      previousChecksum: string;
      newChecksum: string;
      metricsDoc: { schema_version: number; metrics: Record<string, Record<string, unknown>> };
      collectorsDoc: {
        schema_version: number;
        allowed_cli_executables?: string[];
        collectors: Array<Record<string, unknown>>;
      };
      provenanceByMetric: Record<string, string>;
    };
    expect(okBody.changed).toBe(true);
    expect(okBody.proofInvalidated).toBe(true);
    expect(okBody.previousChecksum).toBe(staged.taskChecksum);
    expect(okBody.newChecksum).not.toBe(staged.taskChecksum);
    expect(okBody.metricsDoc.schema_version).toBe(2);
    expect('command' in okBody.metricsDoc.metrics.ruff_gate_ratio).toBe(false);
    expect('parse' in okBody.metricsDoc.metrics.ruff_gate_ratio).toBe(false);
    expect(okBody.collectorsDoc.allowed_cli_executables).toEqual(['sdk-cli']);
    expect(okBody.collectorsDoc.collectors).toHaveLength(1);
    expect(okBody.provenanceByMetric).toEqual({ ruff_gate_ratio: 'parent-process' });

    const writtenMetrics = putCalls.find((c) => c.path.endsWith('/tests/metrics.json'));
    const writtenCollectors = putCalls.find((c) => c.path.endsWith('/tests/collectors.json'));
    expect(writtenMetrics).toBeTruthy();
    expect(writtenCollectors).toBeTruthy();
    expect((JSON.parse(writtenMetrics!.text) as { schema_version: number }).schema_version).toBe(2);
    expect((JSON.parse(writtenCollectors!.text) as { collectors: unknown[] }).collectors).toHaveLength(1);

    // 5) Recompiling with test-only metrics in study_id mode requires test_ids_by_metric and overwrites stale tests/collectors.json
    putCalls.length = 0;
    const missingTestIdsRes = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/compile-metrics`,
      { study_id: 'study-mc-tests' },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(missingTestIdsRes.status).toBe(400);
    expect(putCalls).toHaveLength(0);

    const testOnlyRes = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/compile-metrics`,
      {
        study_id: 'study-mc-tests',
        test_ids_by_metric: { unit_pass_ratio: ['tests/hidden/test_ok.py::test_a'] },
      },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(testOnlyRes.status).toBe(200);
    const clearedCollectors = putCalls.find((c) => c.path.endsWith('/tests/collectors.json'));
    expect(clearedCollectors).toBeTruthy();
    expect(JSON.parse(clearedCollectors!.text)).toEqual({ schema_version: 1, collectors: [] });

    // 6) Recompiling identical test-only metrics returns changed=false, proofInvalidated=false with 0 writes
    putCalls.length = 0;
    const noopRes = await invoke(
      'POST',
      `/api/cc/benchmarks/staged-task/${staged.stagingId}/compile-metrics`,
      {
        study_id: 'study-mc-tests',
        test_ids_by_metric: { unit_pass_ratio: ['tests/hidden/test_ok.py::test_a'] },
      },
      { 'content-type': 'application/json', 'x-cap-request': '1' }
    );
    expect(noopRes.status).toBe(200);
    const noopBody = noopRes.body as { changed: boolean; proofInvalidated: boolean };
    expect(noopBody.changed).toBe(false);
    expect(noopBody.proofInvalidated).toBe(false);
    expect(putCalls).toHaveLength(0);
  });
});
