import { compileStudyDesign } from '@app/server/assistant/study-design';
import { computeHarborTaskChecksum, taskStagingDirectory } from '@app/server/tasks-staging';
import { stagedDispatch, studioDispatch } from '@app/server/studio-proof';
import { stagingUserHashOf } from '@app/server/skills-staging';
import { legacyStudioTaskRepo } from '@app/shared/studio-task-repo';
import { proofId as fixtureProof } from './studio-operation-fixture';
import { protectedMatrix } from './protected-reader-fixture';
import { CONTROLLED_QUERY_NOTICE, RESTRICTED_SANDBOX_NOTICE } from '@app/shared/studio-readers';
import * as studioDiscovery from '@app/server/assistant/studio-discovery';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Application, Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStudyReadout, studyResultsV1 } from '@app/shared/study-results';
import {
  buildCanonicalByoStudyArmsPlan,
  canonicalJsonStringify,
  findProductivityClaimViolations,
  projectStudyArmsPlanToBrokerArms,
  scanTextForSensitiveTerms,
  studyModeError,
  STUDY_CALIBRATION_TABLE,
  STUDY_CONFIG_VOLUME_SUBPATH,
  STUDY_SPECS_EXPLICIT_COLUMNS,
  STUDY_SPECS_LOCKED_VIEW,
  STUDY_SPECS_TABLE,
  validateByoRequirementsLock,
  validateStudyCardInput,
  type StudyArmsPlan,
  type StudyClaimsMatrix,
  type StudyEnvironmentSpec,
  type StudyValueCard,
} from '@app/shared/study-types';
import {
  buildJobParameters,
  parseGovernedOverlayPath,
  validatePrepareRequest,
  validateSubagentsDirPath,
} from '@app/server/actions/broker';
import type { ApiCall, AsUser, SqlRunner } from '@app/server/install-record';
import * as installRecord from '@app/server/install-record';
import * as volume from '@app/server/volume-stream';
import { matchesInstalledScoring } from '@app/server/assistant/installed-metrics';
import type { KitEnv } from '@app/server/kit';
import {
  computeStudyLockDigest,
  validateArmsPlan,
  validateClaimsMatrix,
  computeValueCardDigest,
  registerStudyRoutes,
  rowToStudyRevision,
  validateAndPrepareByoStudyConfigStage,
} from '@app/server/studies';
import { compileMetricTemplatesToTaskArtifacts, type MetricTemplateSpec } from '@app/server/metric-template';
import type { BenchmarkSuitesResponse } from '@app/shared/benchmark-types';
import type { StudioExperienceResponse } from '@app/shared/studio-operations';
import { plannedMetrics } from '@app/shared/studio-metrics';
import { env as journalEnv, fixture, id as journalId, latch, prepare, ref } from './studio-operation-fixture';

const STUDIES_REPO_ROOT = path.resolve(process.cwd(), '../../..');

const SYNTHETIC_WORKSPACE_ID = '1234567890123456';

const BASE_ENV: KitEnv & { warehouse: string } = {
  catalog: 'test_cat',
  kitFolder: '/Users/cap/kit',
  target: 'prod',
  probeAppId: 'probe-1',
  workspaceUrl: 'https://example.databricks.com',
  warehouse: '0000111122223333',
  workspaceId: SYNTHETIC_WORKSPACE_ID,
};

type RouteHandler = (req: Request, res: Response) => void | Promise<void>;

interface RegisteredRoute {
  method: string;
  pattern: RegExp;
  paramKeys: string[];
  handler: RouteHandler;
}

function createFakeApp() {
  const routes: RegisteredRoute[] = [];
  const register = (method: string) => (routePath: string, handler: RouteHandler) => {
    const paramKeys: string[] = [];
    const regexStr = routePath.replace(/:([a-zA-Z0-9_]+)/g, (_, key: string) => {
      paramKeys.push(key);
      return '([^/]+)';
    });
    routes.push({ method, pattern: new RegExp(`^${regexStr}$`), paramKeys, handler });
  };

  const appPartial: Partial<Application> = {};
  const app = appPartial as Application;
  Object.defineProperty(appPartial, 'get', { value: register('GET') });
  Object.defineProperty(appPartial, 'post', { value: register('POST') });

  async function dispatch(
    method: string,
    reqPath: string,
    opts: { headers?: Record<string, string>; body?: unknown; query?: Record<string, string> } = {}
  ): Promise<{ status: number; body: unknown; cacheControl?: string }> {
    const route = routes.find((r) => r.method === method && r.pattern.test(reqPath));
    if (!route) throw new Error(`Route not found: ${method} ${reqPath}`);
    const match = route.pattern.exec(reqPath);
    const params: Record<string, string> = {};
    if (match) {
      route.paramKeys.forEach((k, idx) => {
        params[k] = decodeURIComponent(match[idx + 1]);
      });
    }
    const lowerHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(opts.headers ?? {})) {
      lowerHeaders[k.toLowerCase()] = v;
    }
    const reqPartial: Partial<Request> = {
      params,
      query: opts.query,
      body: opts.body,
      headers: lowerHeaders,
      header: ((name: string) => lowerHeaders[name.toLowerCase()]) as Request['header'],
      is: ((type: string) => ((lowerHeaders['content-type'] ?? '').includes(type) ? type : false)) as Request['is'],
    };
    let statusCode = 200;
    let body: unknown = null;
    const resPartial: Partial<Response> = {};
    const res = resPartial as Response;
    resPartial.status = (code: number) => {
      statusCode = code;
      return res;
    };
    let cacheControl: string | undefined;
    resPartial.setHeader = (name, value) => {
      if (name.toLowerCase() === 'cache-control') cacheControl = String(value);
      return res;
    };
    resPartial.json = (payload: unknown) => {
      body = payload;
      return res;
    };
    await route.handler(reqPartial as Request, res);
    return { status: statusCode, body, cacheControl };
  }

  return { app, dispatch };
}

function makeValidCard(overrides: Partial<StudyValueCard> = {}): StudyValueCard {
  return {
    claims: [
      {
        claim_id: 'C1',
        claim_text: 'Guided bundle skill passes external schema and CLI validation gates more often than raw model.',
        estimand: 'fixed_suite',
        pre_registered_claim: 'better',
        ground_truth_source: 'external_cli_grader',
        ground_truth_ref: 'External validator CLI v1.2.0 + maintainer merged PR pytests',
        falsifier_rule: 'Candidate ci_low <= 0 vs current OR A/A calibration false-flags Better',
        sequence_order: 1,
      },
    ],
    non_productivity_caveat: 'Measured strictly on deterministic task pass rates; no developer hours assumed.',
    planned_attempts: 4,
    ...overrides,
  };
}

function makeValidMetrics(): MetricTemplateSpec[] {
  return [
    {
      schema_version: 1,
      template_id: 'external_json_gate_fraction',
      name: 'schema_gates',
      description: 'Fraction of external schema validator gates passing',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      unit: null,
      gating_threshold: 1.0,
      source: 'collector',
      provenance: 'parent-process',
      command: { argv: ['ruff', 'check', '--output-format', 'json', '.'], cwd: '/app', timeout_sec: 120 },
      parse: {
        mode: 'json_path_ratio',
        passed_expr: '$.passed',
        total_expr: '$.total',
        on_parse_error: 'fail_closed',
      },
    },
  ];
}

function makeValidMatrix(): StudyClaimsMatrix {
  return {
    suite_name: 'envs/prod/suites/sdk-study.yaml',
    rows: [
      {
        claim_id: 'C1',
        task_slug: 'fix-bundle-schema',
        origin: 'from_pr',
        work_type: 'bug-fix',
        claims_covered: ['C1'],
        prompt_goal: 'Fix invalid schema field types in the target bundle without breaking unit tests.',
        gating_reward_rule: 'tests_pass == 1 && schema_gates >= 1.0',
        report_only_metrics: [],
      },
    ],
  };
}

it('validates and normalizes managed service names before locking the environment', () => {
  const review = (servers: string) =>
    validateArmsPlan({
      job_key: 'cap_harbor_codex',
      attempts: 1,
      shipped_components: 'none',
      arms: [{ name: 'tools', mcp_servers: servers }],
    });
  expect(review('kit.tools.search, ').arms[0].mcp_servers).toBe('kit.tools.search');
  expect(() => review('kit.tools.search,kit.tools.search')).toThrow(/only once/);
  expect(() => review('kit.tools.search,https://wrong')).toThrow(/MCP/);
  expect(() => review(Array.from({ length: 33 }, (_, i) => 'kit.tools.t' + i).join(','))).toThrow(/32/);
});

function makeValidEnv(): StudyEnvironmentSpec {
  return { mode: 'default_ubuntu', base_image: 'ubuntu:24.04', allowed_cli_executables: [] };
}

// Exercise the real seal verifier against a local, manifest-bound manual task.
afterEach(() => vi.restoreAllMocks());
function installManualCase(metrics: unknown, suite: string, slug: string) {
  const result = compileMetricTemplatesToTaskArtifacts(metrics);
  if (!result.ok || !result.value.collectorsJsonText) throw new Error('Bad manual fixture.');
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const task = 'tasks/custom/' + slug;
  const files = new Map([
    ['evals/harbor/' + suite, 'tasks:\n- path: ' + task + '\n'],
    [
      'evals/harbor/' + task + '/task.toml',
      '[task]\nname = "custom/' + slug + '"\n[metadata]\nproof_status = "proven"\n',
    ],
    ...['instruction.md', 'environment/Dockerfile', 'tests/test.sh', 'solution/solve.sh'].map(
      (path) => ['evals/harbor/' + task + '/' + path, 'fixture'] as const
    ),
    ['evals/harbor/' + task + '/tests/metrics.json', result.value.metricsJsonText],
    ['evals/harbor/' + task + '/tests/collectors.json', result.value.collectorsJsonText],
  ]);
  const prefix = 'evals/harbor/' + task + '/';
  const task_checksum = computeHarborTaskChecksum(
    new Map(
      [...files]
        .filter(([name]) => name.startsWith(prefix))
        .map(([name, content]) => [name.slice(prefix.length), hash(content)])
    )
  );
  files.set(
    'evals/harbor/envs/prod/proofs/custom/' + slug + '.json',
    JSON.stringify({
      schema_version: 1,
      task_repo: 'custom',
      task_slug: slug,
      task_checksum,
      proof_id: fixtureProof,
      oracle_passed: true,
      nop_failed: true,
      proven_at: '2025-01-01T00:00:00Z',
    })
  );
  const manifest = [...files.keys()]
    .sort()
    .map((name) => '100644 ' + hash(files.get(name)!) + ' ' + name + '\n')
    .join('');
  files.set('INPUTS', manifest);
  const record = { status: 'finished', environment: 'prod', release: hash('release'), inputs_digest: hash(manifest) };
  const root = '/Volumes/test_cat/cap_ops/inputs/prod/' + record.inputs_digest + '/';
  vi.spyOn(installRecord, 'databricksRequest').mockImplementation((method, path) => {
    if (method !== 'GET' || path !== '/api/2.0/workspace/export') throw new Error('Unexpected request');
    return Promise.resolve({ content: Buffer.from(JSON.stringify(record)).toString('base64') });
  });
  vi.spyOn(volume, 'readVolumeStreamBounded').mockImplementation((path) => {
    if (!path.startsWith(root)) throw new Error('Unexpected volume path');
    return Promise.resolve(Buffer.from(files.get(path.slice(root.length))!));
  });
  return hash(task_checksum);
}

function makeValidArms(): StudyArmsPlan {
  return {
    job_key: 'cap_harbor_regression',
    attempts: 4,
    n_concurrent: 4,
    current_model: 'anthropic/test_cat.cap_gateway.coding_default',
    arms: [{ name: 'with-skill', skills: 'skills/bundle-hygiene/v1' }],
  };
}

describe('Study saves and revision-bound packages', () => {
  const headers = { 'content-type': 'application/json', 'x-cap-request': '1' };
  const path = 'envs/prod/suites/' + journalId + '.yaml';
  const setup = { job_key: 'cap_harbor_codex', attempts: 5, baseline_only: true, arms: [] };

  it.each(['sealed', 'stale'])('reuses a %s reader benchmark without inheriting its plan or approval', async (kind) => {
    const api = createFakeApp();
    const pair = 'b'.repeat(64);
    const matrix = makeValidMatrix();
    const metrics = makeValidMetrics();
    const reader = {
      name: 'modeled-data',
      reader_pair: pair,
      mcp_servers: 'system.ai.genie_one_mcp',
      mcp_tools: 'ontology_get_asset_info,ontology_list_domains,ontology_search',
    };
    const source: Record<string, string> = {
      study_id: 'original',
      revision_num: '4',
      status: kind === 'sealed' ? 'study_locked' : 'draft',
      owner_user: 'owner@example.invalid',
      subject_json: JSON.stringify({ example_ids: [] }),
      purpose_brief_json: JSON.stringify({
        summary: 'Compare two data sources.',
        execution: { kind: 'data', verification: 'live_workspace', harness: 'claude-code' },
      }),
      value_card_json: JSON.stringify(makeValidCard()),
      claims_matrix_json: JSON.stringify(matrix),
      metrics_json: JSON.stringify(metrics),
      arms_plan_json: JSON.stringify({
        ...makeValidArms(),
        shipped_components: 'none',
        arms: kind === 'sealed' ? [reader] : [{ name: 'other' }, reader],
      }),
      study_lock_digest: kind === 'sealed' ? 'c'.repeat(64) : '',
    };
    const writes: Record<string, string>[] = [];
    const readReaderFile = vi.fn();
    const putVolumeFile = vi.fn();
    registerStudyRoutes(api.app, (_req, fn) => fn(), BASE_ENV, {
      readDenylistObo: () => Promise.resolve([]),
      readReaderFile,
      putVolumeFile,
      oboRunSql: (sql, params = {}) => {
        if (sql === 'SELECT current_user()') return Promise.resolve([[source.owner_user]]);
        if (sql.includes('is_account_group_member')) return Promise.resolve([['true']]);
        if (sql.startsWith('INSERT INTO')) writes.push(params);
        return Promise.resolve(
          params.study_id === source.study_id ? [STUDY_SPECS_EXPLICIT_COLUMNS.map((key) => source[key] ?? '')] : []
        );
      },
    });
    const copy = await api.dispatch('POST', '/api/cc/studies', {
      headers,
      body: { study_id: 'copy', reuse_from: { study_id: source.study_id, revision_num: 4 } },
    });
    expect(copy.status).toBe(201);
    expect(copy.body).toMatchObject({
      study: {
        study_id: 'copy',
        revision_num: 1,
        status: 'draft',
        arms_plan: null,
        study_lock_digest: null,
        claims_matrix: { suite_name: matrix.suite_name, reused_suite: matrix.suite_name, rows: matrix.rows },
        metrics,
      },
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ study_id: 'copy', arms_plan_json: '', study_lock_digest: '' });
    expect(JSON.stringify([copy.body, writes])).not.toContain(pair);
    expect(readReaderFile).not.toHaveBeenCalled();
    expect(putVolumeFile).not.toHaveBeenCalled();
  });

  it('protects an unstamped pre-upgrade copy on direct saves and lock requests', async () => {
    const card = makeValidCard();
    const original = makeValidMatrix();
    const row: Record<string, string> = {
      study_id: 'copy',
      revision_num: '7',
      status: 'draft',
      current_step: '3',
      owner_user: 'owner@example.com',
      subject_json: JSON.stringify({ example_ids: [] }),
      claims_matrix_json: JSON.stringify(original),
      metrics_json: JSON.stringify(makeValidMetrics()),
      value_card_json: JSON.stringify(card),
    };
    const writes: Record<string, string>[] = [];
    const api = createFakeApp();
    registerStudyRoutes(api.app, (_req, fn) => fn(), BASE_ENV, {
      readDenylistObo: () => Promise.resolve([]),
      oboRunSql: (sql, params = {}) => {
        if (sql === 'SELECT current_user()') return Promise.resolve([[row.owner_user]]);
        if (sql.includes('is_account_group_member')) return Promise.resolve([['true']]);
        if (sql.startsWith('INSERT INTO')) {
          writes.push(params);
          return Promise.resolve([]);
        }
        return Promise.resolve([STUDY_SPECS_EXPLICIT_COLUMNS.map((key) => row[key] ?? '')]);
      },
    });
    const post = (body: Record<string, unknown>, route = 'revisions') =>
      api.dispatch('POST', '/api/cc/studies/copy/' + route, {
        headers,
        body: { expected_revision: 7, ...body },
      });
    const edited = { ...original, rows: [{ ...original.rows[0], prompt_goal: 'A different public task.' }] };
    const changedCard = { ...card, claims: [{ ...card.claims[0], falsifier_rule: 'A missing field passes.' }] };
    expect((await post({ claims_matrix: edited })).status).toBe(409);
    expect((await post({ metrics: [{ ...makeValidMetrics()[0], description: 'Different scoring.' }] })).status).toBe(
      409
    );
    expect((await post({ value_card: changedCard }, 'lock-card')).status).toBe(409);
    expect((await post({ claims_matrix: null })).status).toBe(409);
    expect((await post({ claims_matrix: { ...edited, suite_name: 'envs/prod/suites/other.yaml' } })).status).toBe(409);
    expect(writes).toHaveLength(0);
    expect((await post({ arms_plan: makeValidArms() })).status).toBe(200);
    expect(JSON.parse(writes[0].claims_matrix_json)).toEqual(original);
    const fork = {
      ...edited,
      suite_name: 'envs/prod/suites/copy.yaml',
      reused_suite: 'envs/prod/suites/forged.yaml',
      sealed_suite_digest: '0'.repeat(64),
      rows: [{ ...edited.rows[0], proof_status: { good: true, weak: true, nop: true, integrity: true } }],
    };
    expect((await post({ claims_matrix: fork })).status).toBe(200);
    expect(JSON.parse(writes[1].claims_matrix_json)).toEqual({
      rows: edited.rows,
      suite_name: fork.suite_name,
      reused_suite: original.suite_name,
    });
    row.claims_matrix_json = writes[1].claims_matrix_json;
    expect((await post({ claims_matrix: original })).status).toBe(409);
    expect(writes).toHaveLength(2);
  });

  async function revisionFixture(options: { fork?: boolean; onInsert?: () => Promise<void>; name?: string } = {}) {
    const f = fixture(true);
    const id = options.name ?? journalId;
    f.state.slugs = ['one'];
    const writes: Record<string, string>[] = [];
    const sql = f.deps.oboRunSql!;
    f.deps.oboRunSql = async (statement, params) => {
      if (statement.startsWith('INSERT INTO')) {
        f.access();
        if (options.onInsert) {
          await options.onInsert();
          f.state.revision++;
        }
        writes.push(params!);
        return [];
      }
      const rows = await sql(statement, params);
      if (statement.includes('WHERE study_id = :study_id')) {
        const col = STUDY_SPECS_EXPLICIT_COLUMNS.indexOf('claims_matrix_json');
        for (const row of rows) {
          row[STUDY_SPECS_EXPLICIT_COLUMNS.indexOf('study_id')] = id;
          row[col] = JSON.stringify({
            ...JSON.parse(row[col]),
            suite_name: 'envs/prod/suites/' + id + '.yaml',
            ...(options.fork && { reused_suite: 'envs/prod/suites/original.yaml' }),
          });
        }
      }
      return rows;
    };
    const operate = f.register();
    const { study } = (await operate<StudioExperienceResponse>('experience', undefined, { id })).body;
    const listing: BenchmarkSuitesResponse = {
      activeEvalSuite: 'suites/calibrated.yaml',
      studioInventory: id,
      installInputsDigest: 'c'.repeat(64),
      installRelease: 'a'.repeat(64),
      problem: null,
      proofQueryError: null,
      suites: [],
      customTasks: [],
    };
    const install = (repo = 'studio-' + journalId) => {
      const member = 'tasks/' + repo + '/one';
      listing.suites = [
        {
          suiteName: journalId,
          suitePath: path,
          tasks: [member],
          group: 'targeted',
          isEditable: true,
          isActiveDefault: false,
          unprovenTasks: [],
        },
      ];
      listing.customTasks = [
        {
          taskRepo: repo,
          taskSlug: 'one',
          taskName: repo + '/one',
          taskRelPath: member,
          taskChecksum: 'b'.repeat(64),
          studioAdoptionDigest: createHash('sha256')
            .update(JSON.stringify([fixtureProof, ref('one').taskChecksum, 'b'.repeat(64)]))
            .digest('hex'),
          proofStatus: 'proven',
          oraclePassed: true,
          nopFailed: true,
          lastOracleAt: null,
          lastNopAt: null,
          suites: [path],
          studioMetricsDigest: plannedMetrics(study.claims_matrix!.rows[0], study.metrics),
        },
      ];
    };
    const installedSuites = vi.fn(() => {
      f.access();
      return Promise.resolve(listing);
    });
    f.deps.installedSuites = installedSuites;
    const api = createFakeApp();
    registerStudyRoutes(api.app, (_req, fn) => f.context.run(true, fn), journalEnv, {
      oboRunSql: f.deps.oboRunSql,
      readDenylistObo: () => Promise.resolve([]),
      taskVolumeReader: f.deps.taskVolumeReader,
      installedSuites,
      nowIso: () => new Date(f.state.now).toISOString(),
    });
    const save = (patch: Record<string, unknown> = { arms_plan: setup }) =>
      api.dispatch('POST', '/api/cc/studies/' + journalId + '/revisions', {
        headers,
        body: { expected_revision: 4, ...patch },
      });
    const seal = () =>
      api.dispatch('POST', '/api/cc/studies/' + journalId + '/lock-study', {
        headers,
        body: { expected_revision: 4, expected_suite_digest: 'd'.repeat(64), arms_plan: setup },
      });
    return { ...f, operate, install, installedSuites, save, writes, study, listing, seal };
  }

  it('rejects a direct seal of a detached copy pointing at the original files, even without a journal', async () => {
    const f = await revisionFixture({ fork: true });
    vi.spyOn(studioDiscovery, 'assertCurrentInstallation').mockResolvedValue(undefined);
    vi.spyOn(studioDiscovery, 'verifyInstalledLookups').mockResolvedValue({
      inputs: 'c'.repeat(64),
      release: 'a'.repeat(64),
      suiteDigest: 'd'.repeat(64),
    });
    f.install('studio-original');
    expect((await f.seal()).status).toBe(409);
    expect(f.installedSuites).toHaveBeenCalledOnce();
    f.install();
    f.listing.installInputsDigest = 'e'.repeat(64);
    expect((await f.seal()).status).toBe(409);
    expect(f.writes).toHaveLength(0);
    f.listing.installInputsDigest = 'c'.repeat(64);
    expect((await f.seal()).status).toBe(200);
    expect(f.writes).toHaveLength(1);
  });

  it('rechecks a queued operation after a save wins the study lock', async () => {
    const entered = latch();
    const release = latch();
    const f = await revisionFixture({
      onInsert: () => {
        entered.release();
        return release.wait;
      },
    });
    const saved = f.save();
    await entered.wait;
    const listed = vi.spyOn(f.deps.taskVolumeReader!, 'listDir');
    const claim = f.operate('operations', prepare);
    try {
      await vi.waitFor(() => expect(listed).toHaveBeenCalled());
      expect(f.files.size).toBe(0);
    } finally {
      release.release();
    }
    expect((await saved).status).toBe(200);
    expect((await claim).code).toBe(409);
    expect(f.files.size).toBe(0);
    expect(f.execute).not.toHaveBeenCalled();
  });

  it('blocks browser and CLI edits after preparation and proof until the original revision is installed', async () => {
    const f = await revisionFixture();
    expect((await f.operate('operations', prepare)).body.operation.status).toBe('ready');
    const before = await f.save({ current_step: 7, operations: [], installed: true });
    expect(before.status).toBe(409);
    expect(before.body).toHaveProperty('nextAction', expect.stringContaining('eval install ' + journalId));
    const prove = { revision: 4, command: { kind: 'prove', tasks: [ref('one')] } };
    expect((await f.operate('operations', prove)).body.operation.status).toBe('submitted');
    const after = await f.save();
    expect(after.status).toBe(409);
    expect(after.body).toHaveProperty('error', expect.stringContaining('revision 4'));
    expect((await f.save({ purpose_brief: { summary: 'Revised purpose' } })).status).toBe(409);
    expect(f.writes).toEqual([]);
    f.install();
    const expectedAdoption = f.listing.customTasks[0].studioAdoptionDigest;
    for (const [proof, source, checksum] of [
      [fixtureProof, '0'.repeat(64), 'b'.repeat(64)],
      ['proof-other', ref('one').taskChecksum, 'b'.repeat(64)],
      [fixtureProof, ref('one').taskChecksum, 'd'.repeat(64)],
    ]) {
      f.listing.customTasks[0].studioAdoptionDigest = createHash('sha256')
        .update(JSON.stringify([proof, source, checksum]))
        .digest('hex');
      expect((await f.save()).status).toBe(409);
    }
    f.listing.customTasks[0].studioAdoptionDigest = expectedAdoption;
    const stillInstalled = vi
      .spyOn(studioDiscovery, 'assertCurrentInstallation')
      .mockRejectedValueOnce(new Error('installation changed'))
      .mockResolvedValue(undefined);
    const changed = { ...f.study.metrics![0], description: 'A newly defined calculation.' };
    expect((await f.save({ metrics: [changed] })).status).toBe(409);
    expect((await f.save()).status).toBe(503);
    expect(stillInstalled).toHaveBeenCalledTimes(1);
    expect(f.writes).toHaveLength(0);
    expect((await f.save()).status).toBe(200);
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0]).toMatchObject({ revision_num: '5', status: 'card_locked' });
  });

  it('rechecks the actual proof before spending on a named suite and preserves an earlier receipt', async () => {
    const f = await revisionFixture();
    f.install();
    f.listing.customTasks[0].proofStatus = 'not_proven';
    expect((await f.operate('operations', prepare)).code).toBe(409);
    expect(f.installedSuites).toHaveBeenCalledWith(expect.objectContaining({ studioInventory: journalId }));
    expect(f.files.size).toBe(0);
    expect(f.execute).not.toHaveBeenCalled();
    f.listing.customTasks = [];
    f.listing.suites = [];
    expect((await f.operate('operations', prepare)).body.operation.status).toBe('ready');
    f.install();
    expect((await f.operate('operations', prepare)).body.replayed).toBe(true);
    expect(f.execute).toHaveBeenCalledOnce();
    expect(f.installedSuites).toHaveBeenCalledTimes(2);
  });

  it.each(['shipped', 'default', 'other suite', 'missing scope'])(
    'rejects a %s collision before any claim or paid turn',
    async (conflict) => {
      const id = 'smoke';
      const f = await revisionFixture({ name: id });
      if (conflict === 'shipped') {
        f.listing.suites.push({
          suiteName: id,
          suitePath: 'suites/smoke.yaml',
          tasks: [],
          group: 'shipped',
          isEditable: false,
          isActiveDefault: false,
          unprovenTasks: [],
        });
      } else if (conflict === 'other suite') {
        f.install('studio-smoke');
      } else if (conflict === 'default') f.listing.activeEvalSuite = 'suites/smoke.yaml';
      else delete f.listing.studioInventory;
      const response = await f.operate('operations', prepare, { id });
      expect(response.code).toBe(409);
      expect(f.installedSuites).toHaveBeenCalledWith(expect.objectContaining({ studioInventory: id }));
      expect(f.files.size).toBe(0);
      expect(f.execute).not.toHaveBeenCalled();
    }
  );

  it.each(['reserved', 'installed', 'resumed'])(
    'rechecks a %s destination before claiming a proof',
    async (scenario) => {
      const f = await revisionFixture({ name: 'smoke' });
      const options = { id: 'smoke' };
      const proof = { revision: 4, command: { kind: 'prove', tasks: [ref('one')] } };
      expect((await f.operate('operations', prepare, options)).body.operation.status).toBe('ready');
      let resumeFrom: string | undefined;
      if (scenario === 'resumed') {
        f.execute.mockImplementationOnce(async ({ emit }) => {
          await emit({ phase: 'proving', taskSlug: 'one' });
          await emit({ phase: 'failed', taskSlug: 'one' });
          return { status: 'failed' };
        });
        const stopped = (await f.operate('operations', proof, options)).body.operation;
        expect(stopped.status).toBe('failed');
        resumeFrom = stopped.operationId;
      }
      const saved = new Map(f.files);
      const before = f.execute.mock.calls.length;
      f.install('studio-smoke');
      const suite = f.listing.suites[0];
      suite.suiteName = 'smoke';
      if (scenario === 'installed') {
        suite.suitePath = 'envs/prod/suites/smoke.yaml';
      } else {
        suite.suitePath = 'suites/smoke.yaml';
        suite.isEditable = false;
        suite.group = 'shipped';
        suite.tasks = [];
        f.listing.customTasks = [];
      }
      const dispatch = f.register();
      const result = await dispatch('operations', { ...proof, resumeFrom }, options);
      expect(result.code).toBe(409);
      if (scenario !== 'installed') expect(result.body).toHaveProperty('code', 'STUDIO_DESTINATION_CONFLICT');
      expect(f.installedSuites).toHaveBeenLastCalledWith(expect.objectContaining({ studioInventory: 'smoke' }));
      expect(f.files).toEqual(saved);
      expect(f.execute).toHaveBeenCalledTimes(before);
      expect((await dispatch('operations', prepare, options)).body.replayed).toBe(true);
      f.listing.customTasks = [];
      f.listing.suites = [];
      const accepted = await dispatch('operations', { ...proof, resumeFrom }, options);
      expect(accepted.body.operation.status).toBe('submitted');
      f.install('studio-smoke');
      expect((await dispatch('operations', { ...proof, resumeFrom }, options)).body.replayed).toBe(true);
      expect(f.execute).toHaveBeenCalledTimes(before + 1);
    }
  );

  it.each(['current', 'legacy'])('binds the lost final %s submission to its exact installed receipt', async (kind) => {
    const f = await revisionFixture();
    vi.spyOn(studioDiscovery, 'assertCurrentInstallation').mockResolvedValue(undefined);
    vi.spyOn(studioDiscovery, 'verifyInstalledLookups').mockResolvedValue({
      inputs: 'c'.repeat(64),
      release: 'a'.repeat(64),
      suiteDigest: 'd'.repeat(64),
    });
    const item = ref('one');
    await f.operate('operations', prepare);
    f.execute.mockImplementationOnce(async ({ emit }) => {
      await emit({ phase: 'proving', taskSlug: item.taskSlug });
      return { status: 'reconcile' };
    });
    const request = {
      revision: 4,
      command: { kind: 'prove', tasks: [item] },
    };
    const op = (await f.operate('operations', request)).body.operation;
    expect(op).toMatchObject({ status: 'reconcile', tasks: [] });
    const directory = taskStagingDirectory(journalEnv.catalog, stagingUserHashOf(f.study.owner_user), item.stagingId);
    const proofId =
      kind === 'legacy'
        ? studioDispatch({ ...item, operationId: op.operationId }, directory, journalEnv.target).proofId
        : stagedDispatch(item, directory, journalEnv.target).proofId;
    const size = f.files.size;
    f.findStudioProof.mockResolvedValueOnce({
      proofId,
      run: 919,
      taskSlug: item.taskSlug,
    });
    const view = (await f.operate<StudioExperienceResponse>('experience')).body;
    expect(view.operations[0].tasks).toEqual([{ ...item, run: 919, proofId }]);
    expect(f.files.size).toBe(size);
    f.install(
      kind === 'legacy' ? legacyStudioTaskRepo(createHash('sha256').update(journalId).digest('hex')) : undefined
    );
    // Staging is consumed, and the original response cannot be recovered from Jobs again.
    const task = f.listing.customTasks[0];
    const adopt = (id: string) => {
      task.studioAdoptionDigest = createHash('sha256')
        .update(JSON.stringify([id, item.taskChecksum, task.taskChecksum]))
        .digest('hex');
    };
    adopt(stagedDispatch(item, directory + '-different', journalEnv.target).proofId);
    expect((await f.seal()).status).toBe(409);
    expect(f.writes).toHaveLength(0);
    adopt(proofId);
    expect((await f.seal()).status).toBe(200);
    expect(f.writes[0]).toMatchObject({
      revision_num: '5',
      status: 'study_locked',
    });
    expect(f.findStudioProof).toHaveBeenCalledOnce();
    expect(f.files.size).toBe(size);
    expect(f.execute).toHaveBeenCalledTimes(2);
  });

  it('never releases a prepared package just because a plausible dispatch ID was installed', async () => {
    const f = await revisionFixture();
    const item = ref('one');
    await f.operate('operations', prepare);
    f.install();
    const dir = taskStagingDirectory(journalEnv.catalog, stagingUserHashOf(f.study.owner_user), item.stagingId);
    const { proofId } = stagedDispatch(item, dir, journalEnv.target);
    const task = f.listing.customTasks[0];
    task.studioAdoptionDigest = createHash('sha256')
      .update(JSON.stringify([proofId, item.taskChecksum, task.taskChecksum]))
      .digest('hex');
    expect((await f.save()).status).toBe(409);
    expect(f.writes).toHaveLength(0);
  });

  it('seals after a cancelled pre-dispatch proof is explicitly resumed on a new process', async () => {
    const f = await revisionFixture();
    vi.spyOn(studioDiscovery, 'assertCurrentInstallation').mockResolvedValue(undefined);
    vi.spyOn(studioDiscovery, 'verifyInstalledLookups').mockResolvedValue({
      inputs: 'c'.repeat(64),
      release: 'a'.repeat(64),
      suiteDigest: 'd'.repeat(64),
    });
    await f.operate('operations', prepare);
    const proof = { revision: 4, command: { kind: 'prove', tasks: [ref('one')] } };
    f.execute.mockImplementationOnce(async ({ emit, operationId }) => {
      await emit({ phase: 'proving', taskSlug: 'one' });
      await f.operate('operations/:op/cancel', { revision: 4, version: 2 }, { op: operationId });
      await emit({ phase: 'failed', taskSlug: 'one' });
      return { status: 'failed' };
    });
    const stop = (await f.operate('operations', proof)).body.operation;
    expect(stop.status).toBe('cancelled');
    const restart = f.register();
    expect((await restart<StudioExperienceResponse>('experience')).body.resumableProofs).toEqual(proof.command.tasks);
    const retry = { ...proof, resumeFrom: stop.operationId };
    expect((await restart('operations', retry)).body.operation.status).toBe('submitted');
    f.install();
    expect((await f.seal()).status).toBe(200);
    expect(f.writes[0].status).toBe('study_locked');
    expect(f.findStudioProof).not.toHaveBeenCalled();
  });

  it('refuses an active worker even with a full installation and rejects stale clients', async () => {
    const f = await revisionFixture();
    const started = latch();
    const resume = latch();
    f.execute.mockImplementationOnce(async () => {
      started.release();
      await resume.wait;
      return { status: 'failed' };
    });
    const operation = f.operate('operations', prepare);
    await started.wait;
    f.install();
    f.installedSuites.mockClear();
    try {
      expect((await f.save()).status).toBe(409);
      expect((await f.save({ expected_revision: 3 })).status).toBe(409);
      expect(f.installedSuites).not.toHaveBeenCalled();
      expect(f.writes).toEqual([]);
    } finally {
      resume.release();
      await operation;
    }
  });

  it('keeps an idle revision editable, refusing another actor or an unverifiable activity history', async () => {
    const f = await revisionFixture();
    expect((await f.save()).status).toBe(200);
    f.state.user = 'other@example.org';
    expect((await f.save()).status).toBe(403);
    f.state.user = f.study.owner_user;
    vi.spyOn(f.deps.taskVolumeReader!, 'listDir').mockRejectedValueOnce(new Error('private-marker'));
    const result = await f.save();
    expect(result.status).toBe(503);
    expect(JSON.stringify(result.body)).not.toContain('private-marker');
    expect(f.writes).toHaveLength(1);
  });
});

describe('Isolated candidate study plans', () => {
  const artifact = 'test_cat.cap_images.sample-sdk';
  const digest = 'sha256:' + 'a'.repeat(64);
  const sdk = { name: 'with-sdk', runtime_image: artifact + '@' + digest, sdk_package: 'sample-sdk==0.12.0' };
  const tools = {
    name: 'with-ontology',
    mcp_servers: 'system.ai.genie_one_mcp',
    mcp_tools: 'ontology_get_asset_info,ontology_list_domains,ontology_search',
  };
  const plan = { ...makeValidArms(), shipped_components: 'none' as const, arms: [sdk] };

  it.each([1, 2, 3, 4, 5])('binds one reader decision to the owner and seal (v%s)', async (version) => {
    const grading = version >= 2;
    const synthetic = version === 3;
    const restricted = version >= 4;
    const controlled = version === 5;
    const optIn = {
      ...(synthetic && { allowSyntheticNames: true }),
      ...(restricted && { restrictedSandbox: true }),
      ...(controlled && { controlledQuery: true }),
    };
    const { app, dispatch } = createFakeApp();
    const owner = 'owner@example.invalid';
    const url = '/api/cc/studies/data-study/reader-access';
    const headers = { 'content-type': 'application/json', 'x-cap-request': '1' };
    const profile = {
      version: 1,
      workspace_id: BASE_ENV.workspaceId,
      study_id: 'data-study',
      warehouse_id: BASE_ENV.warehouse,
      suite: makeValidMatrix().suite_name,
      model: 'openai/test_cat.cap_gateway.coding_astra',
      expires_at: Math.floor(Date.now() / 1000) + 7200,
      minutes: 60,
      readers: [
        {
          label: 'Left',
          application_id: '12345678-1234-4321-8765-000000000001',
          domain: 'tools',
          tables: ['left.sales.t1'],
        },
        {
          label: 'Right',
          ...(synthetic || restricted
            ? { application_id: '12345678-1234-4321-8765-000000000003' }
            : { temporary_group_id: '911' }),
          domain: 'tools',
          tables: ['right.sales.t1'],
        },
      ],
      protected: ['private.answers.expected'],
      ...(grading && { grading: { table_id: '12345678-1234-4321-8765-000000000002' } }),
      ...(synthetic && { allow_synthetic_names: true }),
      ...(restricted && { restricted_sandbox: true }),
      ...(controlled && { controlled_query: true }),
    };
    const raw = Buffer.from(controlled ? canonicalJsonStringify(profile) : JSON.stringify(profile));
    const pair = createHash('sha256').update(raw).digest('hex');
    const arms_plan = validateArmsPlan(
      {
        job_key: 'cap_harbor_codex',
        shipped_components: 'none',
        current_model: profile.model,
        reasoning_effort: 'high',
        attempts: grading ? 2 : 4,
        n_concurrent: 2,
        arms: [{ ...tools, name: 'modeled-data', reader_pair: pair }],
      },
      BASE_ENV.catalog
    );
    const card = makeValidCard({ planned_attempts: arms_plan.attempts });
    const shape = {
      value_card_digest: computeValueCardDigest(card),
      metrics: makeValidMetrics(),
      claims_matrix: grading ? protectedMatrix(profile.suite!, 'C1') : makeValidMatrix(),
      environment: makeValidEnv(),
      arms_plan,
    };
    const lock = computeStudyLockDigest(shape);
    const brief = { execution: { kind: 'data', verification: 'live_workspace', harness: 'codex' } };
    const fields = [
      profile.study_id,
      '3',
      'study_locked',
      '8',
      owner,
      '',
      '{}',
      JSON.stringify(brief),
      JSON.stringify(card),
      shape.value_card_digest,
      '',
      owner,
      JSON.stringify(shape.metrics),
      JSON.stringify(shape.claims_matrix),
      JSON.stringify(shape.environment),
      JSON.stringify(arms_plan),
      lock,
      '',
      owner,
      '',
    ];
    const root = '/Volumes/test_cat/cap_ops/inputs/_studio_readers/prod';
    const policyPath = root + '/profiles/data-study.json';
    const prefix = '/Volumes/test_cat/cap_evals/study_config/reader-approval-';
    const legacyPath = prefix + lock + '-' + pair + '.json';
    const consentPath = grading ? prefix + 'v' + version + '-' + lock + '-' + pair + '.json' : legacyPath;
    const checkPath = root + '/status/check-' + lock + '-' + pair + '.json';
    const files = new Map<string, Uint8Array>();
    if (grading) files.set(legacyPath, Buffer.from('previous measurement-only decision'));
    if (synthetic || restricted)
      files.set(prefix + 'v2-' + lock + '-' + pair + '.json', Buffer.from('previous strict decision'));
    if (restricted) files.set(prefix + 'v3-' + lock + '-' + pair + '.json', Buffer.from('previous synthetic decision'));
    if (controlled)
      files.set(prefix + 'v4-' + lock + '-' + pair + '.json', Buffer.from('previous restricted decision'));
    let actor = owner;
    let enabled = true;
    let now = Date.now();
    let audited = false;
    const sql: SqlRunner = (st, params) => {
      if (st.includes('INSERT INTO')) {
        expect(st).toContain("'approve_reader_access'");
        const expected = grading ? 'verify access before launch and one measurement' : 'one measurement';
        expect(params?.summary).toBe(expected + (controlled ? ' restricted_sandbox=true controlled_query=true' : ''));
        expect(params?.table).toBe('test_cat.cap_obs.app_actions_v1');
        expect(params?.digest).toMatch(/^[a-f0-9]{64}$/);
        audited = true;
        return Promise.resolve([]);
      }
      return Promise.resolve(
        st.includes('current_user()') ? [[actor]] : st.includes('is_account_group_member') ? [['true']] : [fields]
      );
    };
    const put = vi.fn(
      ({
        volumePath,
        body,
        overwrite,
        principalKind,
      }: Parameters<typeof import('@app/server/benchmarks').putVolumeFileAsUser>[0]) => {
        expect([volumePath, overwrite, principalKind]).toEqual([consentPath, false, 'user']);
        expect(files.has(volumePath)).toBe(false);
        expect(audited).toBe(true);
        files.set(volumePath, body);
        return Promise.resolve();
      }
    );
    const service = vi.fn().mockResolvedValue({});
    registerStudyRoutes(app, (_req, fn) => fn(), BASE_ENV, {
      oboRunSql: sql,
      getAuthenticate: () => () => {},
      putVolumeFile: put,
      registryApiCall: service,
      readerModelEnabled: () => Promise.resolve(enabled),
      nowIso: () => new Date(now).toISOString(),
      readReaderFile: (path) => {
        const bytes = files.get(path);
        if (!bytes) return Promise.reject(new volume.VolumeReadError('missing_file', 404, '', ''));
        return Promise.resolve(bytes);
      },
    });
    const get = () => dispatch('GET', url);
    const consent = { pair, revision: 3, approve: true };
    const standard = { ...consent, ...(grading && { protectedGrading: true, verifyBeforeLaunch: true }) };
    const body = { ...standard, ...optIn };
    const approve = (overrides = {}) => dispatch('POST', url, { headers, body: { ...body, ...overrides } });
    expect((await get()).body).toMatchObject({ state: 'missing' });
    if (controlled) {
      files.set(policyPath, Buffer.from(canonicalJsonStringify(profile) + '\n'));
      expect((await get()).body).toMatchObject({ state: 'unavailable' });
      expect((await approve()).status).toBe(409);
    }
    files.set(policyPath, raw);
    service.mockClear();
    actor = 'other@example.invalid';
    expect((await get()).status).toBe(403);
    expect((await approve()).status).toBe(403);
    expect(service).not.toHaveBeenCalled();
    actor = owner;
    service.mockResolvedValue({ owner: 'ACCOUNT USERS', id: 'private metadata' });
    if (restricted) {
      expect((await get()).body).toMatchObject({
        state: 'available',
        restrictedSandbox: true,
        broadMetastoreOwner: true,
      });
    } else {
      expect((await get()).body).toMatchObject({
        studyId: 'data-study',
        revision: 3,
        state: 'blocked',
        issue: 'metastore',
      });
      expect((await approve()).status).toBe(409);
    }
    expect(audited).toBe(false);
    expect(put).not.toHaveBeenCalled();
    service.mockResolvedValue({});
    const review = (await get()).body;
    enabled = false;
    expect((await get()).body).toMatchObject({ state: 'unavailable', issue: 'model' });
    expect((await approve()).status).toBe(409);
    enabled = true;
    expect(review).toMatchObject({
      state: 'available',
      pair,
      plan: arms_plan,
      readers: [{ mode: 'existing' }, { mode: synthetic || restricted ? 'existing' : 'temporary' }],
      ...optIn,
    });
    expect(JSON.stringify(review)).not.toMatch(/private|application_id|temporary_group_id|\.t1/);
    expect((await dispatch('POST', url, { body })).status).toBe(400);
    expect((await dispatch('POST', url, { headers, body: { ...consent, protectedGrading: true } })).status).toBe(409);
    expect((await approve({ verifyBeforeLaunch: false })).status).toBe(409);
    if (synthetic || restricted) expect((await dispatch('POST', url, { headers, body: standard })).status).toBe(409);
    if (!synthetic) expect((await approve({ allowSyntheticNames: true })).status).toBe(409);
    if (!restricted) expect((await approve({ restrictedSandbox: true })).status).toBe(409);
    if (controlled) {
      for (const stale of [
        { ...standard, restrictedSandbox: true },
        { ...standard, controlledQuery: true },
      ])
        expect((await dispatch('POST', url, { headers, body: stale })).status).toBe(409);
    } else expect((await approve({ controlledQuery: true })).status).toBe(409);
    for (const controlledQuery of [false, null, 1, 'true'])
      expect((await approve({ controlledQuery })).status).toBe(409);
    expect((await approve({ controlled_query: true })).status).toBe(409);
    for (const restrictedSandbox of [false, null, 1, 'true'])
      expect((await approve({ restrictedSandbox })).status).toBe(409);
    expect((await approve({ restricted_sandbox: true })).status).toBe(409);
    for (const allowSyntheticNames of [false, null, 1, 'true'])
      expect((await approve({ allowSyntheticNames })).status).toBe(409);
    for (const invalid of [{ approve: false }, { revision: 2 }, { pair: 'e'.repeat(64) }, { principal: 'someone' }])
      expect((await approve(invalid)).status).toBe(409);
    files.set(policyPath, Buffer.from(JSON.stringify({ ...profile, minutes: 30 })));
    expect((await approve()).status).toBe(409);
    files.set(policyPath, raw);
    expect(put).not.toHaveBeenCalled();
    if (restricted) {
      files.set(
        checkPath,
        Buffer.from(
          JSON.stringify({ version: 1, revision: 3, pair, lock, run: '234', seconds: 2, state: 'cleaning', ...optIn })
        )
      );
      expect((await approve()).status).toBe(409);
      files.delete(checkPath);
      expect(audited).toBe(false);
    }
    if (restricted) service.mockResolvedValue({ owner: 'account users' });
    expect((await approve()).body).toMatchObject({ state: 'approved', ...optIn });
    service.mockResolvedValue({ owner: 'account users' });
    if (restricted) {
      now = (profile.expires_at - profile.minutes * 60) * 1000;
      expect((await get()).body).toMatchObject({ state: 'expired', ...optIn });
      expect((await approve()).status).toBe(409);
      now -= 1;
      expect((await get()).body).toMatchObject({ state: 'approved', ...optIn });
      const preview = await dispatch('GET', '/api/cc/studies/data-study', { query: { launch: 'known_answer' } });
      expect(preview.status).toBe(200);
      expect(preview.body).toHaveProperty(
        'launch.caution',
        expect.stringContaining(controlled ? CONTROLLED_QUERY_NOTICE : RESTRICTED_SANDBOX_NOTICE)
      );
    } else
      for (const launch of ['known_answer', 'measurement']) {
        const stopped = await dispatch('GET', '/api/cc/studies/data-study', { query: { launch } });
        expect(stopped.status).toBe(409);
        expect(stopped.body).toHaveProperty('error', expect.stringMatching(/metastore/));
      }
    service.mockClear();
    expect((await dispatch('GET', '/api/cc/studies/data-study')).status).toBe(200);
    expect(service).not.toHaveBeenCalled();
    service.mockResolvedValue({});
    if (grading) expect(files.get(legacyPath)?.toString()).toBe('previous measurement-only decision');
    expect(put).toHaveBeenCalledTimes(1);
    expect((await approve()).status).toBe(409);
    expect(put).toHaveBeenCalledTimes(1);
    expect(Buffer.from(files.get(consentPath)!).toString()).toBe(
      canonicalJsonStringify({
        version,
        ...(grading && { verifyBeforeLaunch: true }),
        ...optIn,
        study_id: 'data-study',
        revision: 3,
        lock,
        pair,
        owner: createHash('sha256').update(owner).digest('hex'),
      })
    );
    const progress = { run: '234', seconds: 3, issue: 'identity', state: 'blocked', side: 'current' };
    const status = { version: 1, revision: 3, pair, lock, ...progress, ...optIn };
    files.set(checkPath, Buffer.from(JSON.stringify(status)));
    const checked = (await get()).body;
    expect(checked).toMatchObject({ state: 'approved' });
    if (grading) {
      expect(checked).toHaveProperty('preflight', progress);
      if (synthetic || restricted) {
        expect(checked).toMatchObject(optIn);
        const released = { version: 1, revision: 3, pair, lock, seconds: 2, state: 'released', ...optIn };
        const measurement = root + '/status/' + lock + '-' + pair + '.json';
        if (restricted) {
          const stale = { ...released, controlledQuery: controlled ? undefined : true, visibility: 'hidden' };
          files.set(checkPath, Buffer.from(JSON.stringify({ ...stale, run: '234' })));
          expect((await get()).body).toMatchObject({ state: 'changed', issue: 'approval' });
          expect(
            (await dispatch('GET', '/api/cc/studies/data-study', { query: { launch: 'known_answer' } })).status
          ).toBe(409);
          files.set(measurement, Buffer.from(JSON.stringify(stale)));
          expect((await get()).body).toMatchObject({ state: 'changed', issue: 'approval' });
          files.delete(measurement);
        }
        for (const visibility of restricted ? ['hidden'] : ['hidden', 'names_only']) {
          files.set(checkPath, Buffer.from(JSON.stringify({ ...released, run: '234', visibility })));
          const result = (await get()).body;
          expect(result).toMatchObject({ ...optIn, state: 'approved', preflight: { visibility } });
          expect(result).not.toHaveProperty('visibility');
          files.set(measurement, Buffer.from(JSON.stringify({ ...released, visibility })));
          expect((await get()).body).toMatchObject({ ...optIn, state: 'released', visibility });
          files.delete(measurement);
        }
        for (const issue of restricted
          ? ['sandbox_scope', 'definition', 'sql_definition', 'sql_columns', 'mcp_definition']
          : ['metadata', 'definition']) {
          files.set(checkPath, Buffer.from(JSON.stringify({ ...status, issue })));
          expect((await get()).body).toMatchObject({ ...optIn, preflight: { issue, state: 'blocked' } });
        }
        files.set(measurement, Buffer.from(JSON.stringify(released)));
        expect((await get()).body).toMatchObject({ state: 'unavailable' });
        files.delete(measurement);
      }
      for (const invalid of [
        { run: 234 },
        { side: 'private' },
        { needed: [[], []] },
        { seconds: -1 },
        { issue: 'private' },
        { visibility: 'data' },
        { allowSyntheticNames: false },
        { restrictedSandbox: false },
        { controlledQuery: false },
        { controlledQuery: 'true' },
        { controlled_query: true },
        { controlledQuery: true, restrictedSandbox: undefined },
        ...(restricted ? [{ allowSyntheticNames: true }] : []),
        ...(!synthetic ? [{ visibility: 'names_only' }] : []),
        ...(synthetic || restricted ? [{ state: 'released', issue: undefined, side: undefined }] : []),
      ]) {
        files.set(checkPath, Buffer.from(JSON.stringify({ ...status, ...invalid })));
        expect((await get()).body).toEqual({ studyId: 'data-study', revision: 3, state: 'unavailable' });
      }
      files.delete(checkPath);
      const approved = files.get(consentPath)!;
      const { verifyBeforeLaunch: _verify, ...record } = JSON.parse(Buffer.from(approved).toString()) as Record<
        string,
        unknown
      >;
      files.set(consentPath, Buffer.from(canonicalJsonStringify({ ...record, version: 1 })));
      expect((await get()).body).toMatchObject({ state: 'changed' });
      files.set(consentPath, approved);
    } else expect(checked).not.toHaveProperty('preflight');
    files.set(
      root + '/status/' + lock + '-' + pair + '.json',
      Buffer.from(
        JSON.stringify({ version: 1, revision: 3, pair, lock, state: 'attention', issue: 'cleanup', ...optIn })
      )
    );
    expect((await get()).body).toMatchObject({ ...optIn, state: 'attention', issue: 'cleanup' });
    expect((await approve()).status).toBe(409);
    files.set(policyPath, Buffer.from(JSON.stringify({ ...profile, secret_name: null })));
    expect((await get()).body).toMatchObject({ ...optIn, state: 'attention', issue: 'cleanup' });
    files.delete(root + '/status/' + lock + '-' + pair + '.json');
    expect((await get()).body).toMatchObject({ state: 'unavailable' });
  });

  it('keeps explicit high effort on Codex plans only, including native Ontology', () => {
    for (const arms of [[tools], makeValidArms().arms, []]) {
      const codex = {
        ...plan,
        job_key: 'cap_harbor_codex',
        current_model: 'openai/test_cat.cap_gateway.coding_codex',
        ...(arms.length ? {} : { baseline_only: true }),
        arms,
      };
      expect(validateArmsPlan(codex)).toStrictEqual(codex);
      const high = { ...codex, reasoning_effort: 'high' };
      expect(validateArmsPlan(high)).toStrictEqual(high);
      expect(() => validateArmsPlan({ ...high, job_key: 'cap_harbor_regression' })).toThrow(/reasoning_effort/);
      for (const reasoning_effort of ['low', 'medium', 'high ', '', null, false])
        expect(() => validateArmsPlan({ ...codex, reasoning_effort })).toThrow(/reasoning_effort/);
    }
    expect(() => validateArmsPlan({ ...plan, arms: [{ ...tools, reasoning_effort: 'high' }] })).toThrow();
    expect(() =>
      validateArmsPlan({
        job_key: 'cap_harbor_codex',
        attempts: 1,
        reasoning_effort: 'high',
        arms: [{ name: 'driver', agent: 'command', command_argv_json: '["python","driver.py"]' }],
      })
    ).toThrow(/reasoning_effort/);
  });

  it('preserves the exact pins and refuses mixed or malformed input before projection', () => {
    for (const arm of [sdk, tools]) {
      const checked = validateArmsPlan({ ...plan, arms: [{ ...arm, kind: 'harness' }] }, BASE_ENV.catalog);
      expect(projectStudyArmsPlanToBrokerArms(checked)).toStrictEqual([arm]);
    }
    const onControl = { ...sdk, name: 'current' };
    expect(projectStudyArmsPlanToBrokerArms({ ...plan, arms: [onControl] })).toStrictEqual([onControl]);
    for (const invalid of [
      { ...plan, arms: [onControl] },
      { ...plan, variant: 'other' },
      { ...plan, shipped_components: undefined },
      { ...plan, arms: [tools, sdk] },
      { ...makeValidArms(), sdk_package: sdk.sdk_package },
    ])
      expect(() => validateArmsPlan(invalid)).toThrow();
    const check = (arm: unknown) => validateArmsPlan({ ...plan, arms: [arm] }, BASE_ENV.catalog);
    for (const arm of [
      { ...sdk, kind: 'command' },
      { ...sdk, agent: '' },
      { ...sdk, model: 'other' },
      { ...sdk, variant: '' },
      { ...sdk, skills: null },
      { ...sdk, command_argv_json: [] },
      { ...sdk, instructions_file: ' ' },
      { ...sdk, unknown: true },
      { ...sdk, mcp_tools: null },
      { ...tools, mcp_tools: '' },
      { ...tools, mcp_servers: ' ' + tools.mcp_servers },
      { ...tools, mcp_tools: tools.mcp_tools + ',other' },
      { ...tools, runtime_image: null },
      { ...tools, sdk_package: sdk.sdk_package },
      { name: 'unpaired', sdk_package: sdk.sdk_package },
      { name: 'unpaired', runtime_image: sdk.runtime_image },
    ])
      expect(() => check(arm), JSON.stringify(arm)).toThrow();
    for (const sdk_package of [
      null,
      false,
      'SDK==1.0',
      'a_b==1.0',
      'a--b==1.0',
      'a==1',
      'a==1.2.3.4.5',
      'a>=1.0',
      'a==1.2rc1',
      sdk.sdk_package + ' ',
    ])
      expect(() => check({ ...sdk, sdk_package })).toThrow();
    for (const runtime_image of [
      null,
      'other.cap_images.sample-sdk@' + digest,
      artifact + ':latest',
      artifact + '@' + digest.slice(1),
      artifact + '@' + digest.slice(0, -1),
      sdk.runtime_image + ' ',
      sdk.runtime_image.replace('cap_images', 'other'),
      sdk.runtime_image.replace(/a$/, 'A'),
    ])
      expect(() => check({ ...sdk, runtime_image })).toThrow();
  });

  it('seals only after OBO checks and a separate SP lookup of the exact accelerated image', async () => {
    const expected_suite_digest = installManualCase(
      makeValidMetrics(),
      makeValidMatrix().suite_name!,
      makeValidMatrix().rows[0].task_slug
    );
    const card = makeValidCard();
    const row: Record<string, string> = {
      study_id: 'sample',
      status: 'card_locked',
      revision_num: '2',
      value_card_json: JSON.stringify(card),
      value_card_digest: computeValueCardDigest(card),
      subject_json: JSON.stringify({ example_ids: [] }),
      purpose_brief_json: JSON.stringify({
        execution: { kind: 'sdk', target: 'sample-sdk', harness: 'claude-code', verification: 'offline' },
      }),
    };
    let obo = false;
    let approver = false;
    const asUser: AsUser = async (_req, fn) => {
      obo = true;
      try {
        return await fn();
      } finally {
        obo = false;
      }
    };
    const writes: Record<string, string>[] = [];
    const oboRunSql: SqlRunner = (statement, params = {}) => {
      expect(obo).toBe(true);
      if (statement.includes('current_user()')) return Promise.resolve([['tester@example.com']]);
      if (statement.includes('is_account_group_member')) return Promise.resolve([[String(approver)]]);
      if (statement.includes('INSERT INTO')) {
        writes.push(params);
        return Promise.resolve([]);
      }
      return Promise.resolve([STUDY_SPECS_EXPLICIT_COLUMNS.map((key) => row[key] ?? '')]);
    };
    const registry = vi
      .fn<ApiCall>()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockImplementation(() => {
        expect(obo).toBe(false);
        return Promise.resolve({
          name: 'software-artifacts/' + artifact + '/versions/' + digest,
          digest,
          image_acceleration_details: { status: 'SUCCESS' },
        });
      });
    const seal = (registryApiCall?: ApiCall, environment = makeValidEnv()) => {
      const { app, dispatch } = createFakeApp();
      registerStudyRoutes(app, asUser, BASE_ENV, {
        oboRunSql,
        registryApiCall,
        readDenylistObo: () => Promise.resolve([]),
      });
      return dispatch('POST', '/api/cc/studies/sample/lock-study', {
        headers: { 'content-type': 'application/json', 'x-cap-request': '1' },
        body: {
          expected_suite_digest,
          metrics: makeValidMetrics(),
          claims_matrix: makeValidMatrix(),
          environment,
          arms_plan: plan,
        },
      });
    };
    expect((await seal(registry)).status).toBe(403);
    approver = true;
    expect((await seal(registry, { mode: 'custom_image', image_slug: 'other' })).status).toBe(400);
    expect(registry).not.toHaveBeenCalled();
    expect((await seal()).status).toBe(503);
    expect((await seal(registry)).status).toBe(409);
    expect(writes).toHaveLength(0);
    expect((await seal(registry)).status).toBe(200);
    expect(registry).toHaveBeenCalledWith(
      'GET',
      '/api/2.1/unity-catalog/software-artifacts/' + artifact + '/versions/' + digest
    );
    expect(writes).toHaveLength(1);
    expect(JSON.parse(writes[0].arms_plan_json)).toStrictEqual(plan);
  });
});

describe('P1-1 Study Studio store and G1/G2/G3/G6 validators', () => {
  it.each([true, false])(
    'checks the reviewed ratio threshold against the installed gate before sealing (linked %s)',
    async (linked) => {
      const metrics = [{ ...makeValidMetrics()[0], gating_threshold: 0.5 }];
      const compiled = compileMetricTemplatesToTaskArtifacts(metrics);
      if (!compiled.ok || !compiled.value.collectorsJsonText) throw new Error('Invalid ratio fixture');
      const { metricsJsonText, collectorsJsonText } = compiled.value;
      const matrix = makeValidMatrix();
      const row = matrix.rows[0];
      if (linked) row.required_metrics = ['schema_gates'];
      const expected_suite_digest = installManualCase(metrics, matrix.suite_name!, row.task_slug);
      const card = makeValidCard();
      const record: Record<string, string> = {
        study_id: 'sample',
        status: 'card_locked',
        revision_num: '2',
        value_card_json: JSON.stringify(card),
        value_card_digest: computeValueCardDigest(card),
        subject_json: JSON.stringify({ example_ids: [] }),
      };
      const writes: Record<string, string>[] = [];
      const { app, dispatch } = createFakeApp();
      registerStudyRoutes(app, (_req, fn) => fn(), BASE_ENV, {
        readDenylistObo: () => Promise.resolve([]),
        oboRunSql: (statement, params = {}) => {
          if (statement.includes('current_user()')) return Promise.resolve([['tester@example.com']]);
          if (statement.includes('is_account_group_member')) return Promise.resolve([['true']]);
          if (statement.includes('INSERT INTO')) {
            writes.push(params);
            return Promise.resolve([]);
          }
          return Promise.resolve([STUDY_SPECS_EXPLICIT_COLUMNS.map((key) => record[key] ?? '')]);
        },
      });
      const seal = (reviewed: string | null = expected_suite_digest) =>
        dispatch('POST', '/api/cc/studies/sample/lock-study', {
          headers: { 'content-type': 'application/json', 'x-cap-request': '1' },
          body: {
            expected_suite_digest: reviewed ?? undefined,
            metrics,
            claims_matrix: matrix,
            environment: makeValidEnv(),
            arms_plan: makeValidArms(),
          },
        });
      for (const rule of ['schema_gates >= 1', 'schema_gates <= 0.5', 'all required checks pass']) {
        row.gating_reward_rule = rule;
        expect(matchesInstalledScoring(row, metrics, metricsJsonText, collectorsJsonText)).toBe(false);
        const refused = await seal();
        expect(refused.status).toBe(409);
        expect(refused.body).toHaveProperty('error', expect.stringMatching(/pass rule/));
        expect(row.gating_reward_rule).toBe(rule);
        expect(writes).toHaveLength(0);
      }
      row.gating_reward_rule = 'schema_gates >= 0.5';
      expect(matchesInstalledScoring(row, metrics, metricsJsonText, collectorsJsonText)).toBe(true);
      expect((await seal(null)).status).toBe(409);
      expect((await seal('a'.repeat(64))).status).toBe(409);
      vi.spyOn(studioDiscovery, 'assertCurrentInstallation').mockRejectedValueOnce(new Error('changed during review'));
      expect((await seal()).status).toBe(409);
      expect(writes).toHaveLength(0);
      expect((await seal()).status).toBe(200);
      expect(writes).toHaveLength(1);
      const saved = JSON.parse(writes[0].claims_matrix_json) as StudyClaimsMatrix;
      expect(saved.sealed_suite_digest).toMatch(/^[a-f0-9]{64}$/);
      expect(saved).toEqual({ ...matrix, sealed_suite_digest: saved.sealed_suite_digest });
      const shortCard = { ...card, planned_attempts: 2 };
      record.value_card_json = JSON.stringify(shortCard);
      record.value_card_digest = computeValueCardDigest(shortCard);
      const first = (mode: string, attempts: number) =>
        dispatch('POST', '/api/cc/studies/sample/lock-study', {
          headers: { 'content-type': 'application/json', 'x-cap-request': '1' },
          body: {
            expected_revision: 2,
            expected_suite_digest,
            measurement_mode: mode,
            metrics,
            claims_matrix: matrix,
            environment: makeValidEnv(),
            arms_plan: { ...makeValidArms(), attempts },
          },
        });
      expect((await first('other', 2)).status).not.toBe(200);
      expect((await first('pilot', 3)).status).not.toBe(200);
      const short = await first('pilot', 2);
      expect(short.status, JSON.stringify(short.body)).toBe(200);
      const quick = JSON.parse(writes[writes.length - 1].claims_matrix_json) as StudyClaimsMatrix;
      expect(quick).toEqual({ ...saved, measurement_mode: 'pilot' });
      expect(validateClaimsMatrix(quick)).not.toHaveProperty('measurement_mode');
    }
  );

  it('round-trips explicit gates in order and preserves legacy rows without adding a field', () => {
    const matrix = makeValidMatrix();
    expect(validateClaimsMatrix(matrix)).toStrictEqual(matrix);
    matrix.rows[0].required_metrics = ['schema_gates', '1_other'];
    const saved = validateClaimsMatrix(matrix);
    expect(validateClaimsMatrix(JSON.parse(JSON.stringify(saved)))).toStrictEqual(matrix);
  });

  it('derives linked rules in task order from the current catalog and preserves unlinked free text', () => {
    const matrix = makeValidMatrix();
    const collector = makeValidMetrics()[0];
    const test: MetricTemplateSpec = {
      schema_version: 1,
      template_id: 'rows',
      name: 'rows',
      description: 'Every row appears.',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      source: 'tests',
      unit: null,
    };
    const catalog = [collector, test];
    expect(validateClaimsMatrix(matrix, undefined, catalog)).toStrictEqual(matrix);
    const row = matrix.rows[0];
    row.required_metrics = ['rows', 'schema_gates'];
    const saved = validateClaimsMatrix(matrix, undefined, catalog);
    expect(saved.rows[0].gating_reward_rule).toBe('rows == 1 && schema_gates >= 1');
    saved.rows[0].required_metrics = ['rows'];
    expect(validateClaimsMatrix(saved, undefined, catalog).rows[0].gating_reward_rule).toBe('rows == 1');
    row.gating_reward_rule = '';
    expect(validateClaimsMatrix(matrix, undefined, catalog).rows[0].gating_reward_rule).toBe(
      'rows == 1 && schema_gates >= 1'
    );
  });

  it.each([
    { required_metrics: null },
    { required_metrics: [] },
    { required_metrics: 'schema_gates' },
    { required_metrics: ['schema_gates', ''] },
    { required_metrics: [42] },
    { required_metrics: ['bad-name'] },
    { required_metrics: ['a'.repeat(65)] },
    { required_metrics: ['schema_gates', 'schema_gates'] },
    { required_metrics: ['schema_gates'], report_only_metrics: ['schema_gates'] },
  ])('rejects malformed required_metrics instead of discarding them (#%#)', (links) => {
    const row = { ...makeValidMatrix().rows[0], ...links };
    expect(() => validateClaimsMatrix({ rows: [row] })).toThrow(/required_metrics/);
  });

  it('requires explicit current-only intent and keeps locks for comparison studies unchanged', () => {
    const plan = { ...makeValidArms(), arms: [] };
    expect(() => validateArmsPlan(plan)).toThrow(/candidate arms/);
    expect(validateArmsPlan({ ...plan, baseline_only: true })).toEqual({ ...plan, baseline_only: true });
    expect(() => validateArmsPlan({ ...makeValidArms(), baseline_only: true })).toThrow(/empty candidate list/);
    expect(() =>
      validateArmsPlan({ ...plan, baseline_only: true, report_pair: { reference: 'a', candidate: 'b' } })
    ).toThrow();
    const criterion = { ...makeValidCard().claims[0], pre_registered_claim: 'baseline', margin: null };
    expect(validateStudyCardInput({ claims: [criterion] }).ok).toBe(true);
    expect(
      validateStudyCardInput({
        claims: [criterion, { ...criterion, claim_id: 'C2', pre_registered_claim: 'better', sequence_order: 2 }],
      }).ok
    ).toBe(false);
  });

  it('locks the ordered candidate pair without changing the job arm payload', () => {
    const plan = {
      ...makeValidArms(),
      arms: [
        { name: 'old', skills: 'skills/docs/v1' },
        { name: 'new', skills: 'skills/docs/v2' },
      ],
    };
    const pair = (reference: string, candidate: string) =>
      validateArmsPlan({ ...plan, report_pair: { reference, candidate } });
    const lock = (arms_plan: StudyArmsPlan) =>
      computeStudyLockDigest({
        arms_plan,
        metrics: makeValidMetrics(),
        claims_matrix: makeValidMatrix(),
        environment: makeValidEnv(),
        value_card_digest: 'b'.repeat(64),
      });
    expect(lock(pair('old', 'new'))).not.toBe(lock(pair('new', 'old')));
    expect(lock(pair('old', 'new'))).not.toBe(lock(validateArmsPlan(plan)));
    expect(projectStudyArmsPlanToBrokerArms(pair('old', 'new'))).toEqual(projectStudyArmsPlanToBrokerArms(plan));
    for (const name of ['old', 'missing', 'current'])
      expect(() => pair('old', name)).toThrow(/different named candidates/);
  });

  it('preserves the explicit component policy in the lock and leaves legacy plans unchanged', () => {
    const plan = makeValidArms();
    const explicit = { ...plan, shipped_components: 'none' as const };
    expect(validateArmsPlan(plan)).toStrictEqual(plan);
    expect(validateArmsPlan(explicit)).toStrictEqual(explicit);
    const lock = (arms_plan: StudyArmsPlan) =>
      computeStudyLockDigest({
        arms_plan,
        metrics: makeValidMetrics(),
        claims_matrix: makeValidMatrix(),
        environment: makeValidEnv(),
        value_card_digest: 'b'.repeat(64),
      });
    expect(lock(validateArmsPlan(explicit))).not.toBe(lock(plan));
    for (const shipped_components of ['config', 'NONE', ' none ', '', false, null, 0, ['none'], {}]) {
      expect(() => validateArmsPlan({ ...plan, shipped_components })).toThrow(/shipped_components/);
    }
    expect(() => validateArmsPlan({ ...plan, arms: [{ ...plan.arms[0], shipped_components: 'none' }] })).toThrow(
      /shipped_components/
    );
  });

  it('overlaps only the two caller checks and reads fresh receipts after a visible revision for each user', async () => {
    const { app, dispatch } = createFakeApp();
    const caller = new AsyncLocalStorage<string>();
    const events: string[] = [];
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let receipt = 'old';
    registerStudyRoutes(app, (req, fn) => caller.run(req.header('actor')!, fn), BASE_ENV, {
      oboRunSql: async (statement, params = {}) => {
        const actor = caller.getStore();
        if (statement === 'SELECT current_user()') {
          events.push(actor + ':identity');
          if (actor === 'reader') await hold;
          return [[actor + '@example.invalid']];
        }
        if (statement.includes('is_account_group_member')) {
          events.push(actor + ':membership');
          expect(params.group).toBe(`cap-approvers-${SYNTHETIC_WORKSPACE_ID}-prod`);
          if (actor === 'editor') await hold;
          return [[String(actor === 'editor')]];
        }
        events.push(actor + ':' + params.table);
        expect(params.study_id).toBe('study-test');
        if (params.table === 'test_cat.' + STUDY_CALIBRATION_TABLE) {
          expect(statement).toContain('ORDER BY recorded_at DESC');
          return [[receipt, 'study-test']];
        }
        expect(statement).toContain('ORDER BY revision_num DESC, created_at DESC LIMIT 2');
        expect(params.table).toBe('test_cat.' + (actor === 'editor' ? STUDY_SPECS_TABLE : STUDY_SPECS_LOCKED_VIEW));
        return [['study-test', '2', actor === 'editor' ? 'draft' : 'study_locked']];
      },
    });
    const read = (actor: string) => dispatch('GET', '/api/cc/studies/study-test', { headers: { actor } });
    const both = Promise.all([read('reader'), read('editor')]);
    await new Promise<void>((done) => setImmediate(done));
    expect(events.sort()).toEqual(['editor:identity', 'editor:membership', 'reader:identity', 'reader:membership']);
    release();
    const [reader, editor] = await both;
    expect(reader).toMatchObject({
      status: 200,
      body: { canEdit: false, study: { status: 'study_locked' }, calibrations: [{ calibration_id: 'old' }] },
    });
    expect(editor).toMatchObject({ status: 200, body: { canEdit: true, study: { status: 'draft' } } });
    receipt = 'fresh';
    expect(await read('reader')).toMatchObject({ body: { calibrations: [{ calibration_id: 'fresh' }] } });
  });

  it.each([
    ['', 'false', 401],
    ['00000000-0000-0000-0000-000000000001', 'true', 403],
    ['reader@example.invalid', 'invalid', 503],
  ] as const)(
    'never treats identity or membership errors as locked-view access (%s, %s)',
    async (actor, member, status) => {
      const { app, dispatch } = createFakeApp();
      const sql = vi.fn<SqlRunner>((statement) =>
        Promise.resolve([[statement === 'SELECT current_user()' ? actor : member]])
      );
      registerStudyRoutes(app, (_req, fn) => fn(), BASE_ENV, { oboRunSql: sql });
      expect((await dispatch('GET', '/api/cc/studies/study-test')).status).toBe(status);
      expect(sql).toHaveBeenCalledTimes(2);
      expect((await dispatch('GET', '/api/cc/studies/study-test/results')).status).toBe(status);
      expect(sql).toHaveBeenCalledTimes(4);
      expect(sql.mock.calls.some(([, params]) => params?.table)).toBe(false);
    }
  );

  it.each(['', '/revisions', '/lock-card', '/lock-study', '/byo-config-stage', '/reader-access'])(
    'keeps protected reads and writes behind both caller checks on POST studies%s',
    async (suffix) => {
      const { app, dispatch } = createFakeApp();
      const path = '/api/cc/studies' + (suffix ? '/study-test' + suffix : '');
      let release!: () => void;
      const membership = new Promise<string[][]>((resolve) => {
        release = () => resolve([['false']]);
      });
      const sql = vi.fn<SqlRunner>(async (statement) => {
        if (statement === 'SELECT current_user()') return [['editor@example.invalid']];
        if (statement.includes('is_account_group_member')) return membership;
        throw new Error('Protected SQL before authorization');
      });
      const readDenylistObo = vi.fn(() => Promise.resolve([]));
      registerStudyRoutes(app, (_req, fn) => fn(), BASE_ENV, { oboRunSql: sql, readDenylistObo });
      const post = dispatch('POST', path, {
        headers: { 'content-type': 'application/json', 'x-cap-request': '1' },
        body: { study_id: 'study-test', expected_revision: 1 },
      });
      await new Promise<void>((done) => setImmediate(done));
      expect(sql).toHaveBeenCalledTimes(2);
      expect(readDenylistObo).not.toHaveBeenCalled();
      release();
      expect((await post).status).toBe(403);
      expect(sql).toHaveBeenCalledTimes(2);
      expect(readDenylistObo).not.toHaveBeenCalled();
    }
  );

  it.each([404, 409])('skips receipts for absent or ambiguous visible revisions (%s)', async (status) => {
    const { app, dispatch } = createFakeApp();
    const sql = vi.fn<SqlRunner>((statement, params) => {
      if (statement === 'SELECT current_user()') return Promise.resolve([['reader@example.invalid']]);
      if (statement.includes('is_account_group_member')) return Promise.resolve([['false']]);
      expect(params?.table).toBe('test_cat.' + STUDY_SPECS_LOCKED_VIEW);
      return Promise.resolve(
        status === 404
          ? []
          : [
              ['study-test', '2'],
              ['study-test', '2'],
            ]
      );
    });
    registerStudyRoutes(app, (_req, fn) => fn(), BASE_ENV, { oboRunSql: sql });
    expect((await dispatch('GET', '/api/cc/studies/study-test')).status).toBe(status);
    expect(sql).toHaveBeenCalledTimes(3);
    expect((await dispatch('GET', '/api/cc/studies/study-test/results')).status).toBe(status);
    expect(sql).toHaveBeenCalledTimes(6);
  });

  function step10Snapshot(arms_plan = makeValidArms()) {
    const value_card = makeValidCard();
    if (arms_plan.baseline_only) value_card.claims[0].pre_registered_claim = 'baseline';
    const plan = {
      value_card_digest: computeValueCardDigest(value_card),
      metrics: makeValidMetrics(),
      claims_matrix: makeValidMatrix(),
      environment: makeValidEnv(),
      arms_plan,
    };
    const snapshot: Record<string, string> = {
      study_id: 'study-test',
      revision_num: '5',
      status: 'study_locked',
      value_card_json: JSON.stringify(value_card),
      value_card_digest: plan.value_card_digest,
      metrics_json: JSON.stringify(plan.metrics),
      claims_matrix_json: JSON.stringify(plan.claims_matrix),
      environment_json: JSON.stringify(plan.environment),
      arms_plan_json: JSON.stringify(plan.arms_plan),
      study_lock_digest: computeStudyLockDigest(plan),
    };
    return snapshot;
  }

  it('serves exactly the Step 10 first measurement and rechecks the caller and integrity on every read', async () => {
    const { app, dispatch } = createFakeApp();
    const snapshot = step10Snapshot({ ...makeValidArms(), baseline_only: true, arms: [] });
    const row = STUDY_SPECS_EXPLICIT_COLUMNS.map((col) => snapshot[col] ?? '');
    const study = rowToStudyRevision(row);
    const gate = Array<string>(30).fill('');
    Object.assign(gate, {
      0: 'job-42',
      1: 'job-42',
      2: 'no_baseline',
      3: 'incomplete',
      4: 'false',
      7: 'current',
      8: '0',
      9: '1',
      10: '-1',
      11: '-1',
      12: '0',
      13: JSON.stringify([{ name: 'private-task', checksum: 'private-hash', metrics: ['metric.schema_gates'] }]),
      14: '1',
      15: 'e'.repeat(64),
      16: 'e'.repeat(64),
      26: 'no_baseline',
      27: '2026-12-24',
      28: '0',
      29: '2026-12-25',
    });
    const caller = new AsyncLocalStorage<string>();
    const calls: string[] = [];
    const sql: SqlRunner = (statement, params = {}) => {
      const actor = caller.getStore();
      if (!actor || !/^(SELECT|WITH)\b/.test(statement.trim())) throw new Error('Expected an OBO read.');
      calls.push(actor);
      if (statement === 'SELECT current_user()') return Promise.resolve([[actor + '@example.invalid']]);
      if (statement.includes('is_account_group_member')) return Promise.resolve([['false']]);
      if (params.table === 'test_cat.' + STUDY_SPECS_LOCKED_VIEW) return Promise.resolve([row]);
      if (params.receipts) return Promise.resolve([['f'.repeat(64), 'pass', '2026-12-24']]);
      if (params.metrics) return Promise.resolve([]); // Optional metric unobserved. Keep the independent zero.
      if (actor === 'denied') throw new Error('PERMISSION_DENIED private warehouse details');
      if (params.gates && params.revision === '5' && params.lock_digest === study.study_lock_digest)
        return Promise.resolve([gate]);
      throw new Error('Unexpected SQL');
    };
    registerStudyRoutes(app, (req, fn) => caller.run(req.header('actor')!, fn), BASE_ENV, { oboRunSql: sql });
    const get = (route: string, actor = 'viewer') =>
      dispatch('GET', '/api/cc/studies/study-test/' + route, { headers: { actor } });
    const readout = await get('readout');
    const browser = studyResultsV1(study, resolveStudyReadout(readout.body, study));
    expect(browser?.runs).toEqual([
      {
        runId: 'job-42',
        currentRunId: 'job-42',
        verdict: 'no_baseline',
        costUsd: null,
        originalReference: true,
        referenceAfterExclusion: false,
        evidence: { observedTasks: 1, passRate: 0, baselineRate: null, delta: null, low: null, high: null },
        referenceMetrics: [{ name: 'schema_gates', mean: null, observed: null, eligible: null }],
        comparisonMetrics: null,
        pair: null,
      },
    ]);
    calls.length = 0;
    const ready = await get('results');
    expect(ready.status).toBe(200);
    expect(ready.body).toEqual({
      version: 1,
      studyId: 'study-test',
      revision: 5,
      state: 'ready',
      summary:
        'Your current setup averaged a 0.0% pass rate across 1 observed task. This is the original reference. The accepted baseline is separate.',
      results: browser,
    });
    expect(JSON.stringify(ready.body)).not.toMatch(/private|digest|@example/i);
    expect(calls).toEqual(Array<string>(6).fill('viewer'));
    const denied = await get('results', 'denied');
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).not.toMatch(/private|job-42|passRate/);
    gate[28] = '1'; // A later integrity finding withdraws the score.
    const withheld = await get('results');
    expect(withheld.body).toMatchObject({ state: 'withheld', results: null });
    expect(JSON.stringify(withheld.body)).not.toMatch(/job-42|%|passRate/);
  });

  it('loads Step 10 strictly as the caller and distinguishes unreadable, unsealed and empty evidence', async () => {
    const snapshot = step10Snapshot();
    const { app, dispatch } = createFakeApp();
    let inside = false;
    let failure = '';
    let runs: string[][] = [];
    const calls: string[] = [];
    registerStudyRoutes(
      app,
      async (_req, fn) => {
        inside = true;
        try {
          return await fn();
        } finally {
          inside = false;
        }
      },
      BASE_ENV,
      {
        oboRunSql: (statement, params = {}) => {
          if (!inside) throw new Error('OBO context missing');
          const source = params.table ?? params.receipts ?? params.gates ?? statement;
          calls.push(source);
          if (failure && source.includes(failure)) throw new Error('private warehouse details');
          if (statement.includes('current_user()')) return Promise.resolve([['reader@example.com']]);
          if (statement.includes('is_account_group_member')) return Promise.resolve([['false']]);
          if (params.table === 'test_cat.cap_evals.study_specs_locked_v1') {
            return Promise.resolve([STUDY_SPECS_EXPLICIT_COLUMNS.map((col) => snapshot[col] ?? '')]);
          }
          if (params.receipts) return Promise.resolve([['f'.repeat(64), 'pass', '2026-12-13']]);
          if (params.gates && params.revision === '5') return Promise.resolve(runs);
          throw new Error('Unexpected SQL');
        },
      }
    );
    const read = async () => (await dispatch('GET', '/api/cc/studies/study-test/readout')).body;
    const results = () => dispatch('GET', '/api/cc/studies/study-test/results');
    const empty = { version: 1, studyId: 'study-test', revision: 5, results: null };
    expect(await read()).toEqual({ state: 'confirmed_empty', studyId: 'study-test' });
    expect(calls).toHaveLength(5);
    const pending = await results();
    expect(pending.body).toMatchObject({ ...empty, state: 'pending' });
    expect(pending.body).toHaveProperty('summary', expect.stringContaining('No measurement results'));
    expect(pending.cacheControl).toBe('private, no-store');
    expect(calls.slice(5)).toEqual(calls.slice(0, 5));
    runs = [['run-a', 'run', 'no_detectable_change', 'inconclusive', 'false', '', '']];
    expect(await read()).toMatchObject({
      state: 'partial',
      runs: [{ runId: 'run-a', verdict: 'inconclusive', costUsd: null }],
    });
    expect((await results()).body).toMatchObject({ ...empty, state: 'withheld' });
    for (failure of [
      'current_user',
      'is_account_group_member',
      'study_specs_locked',
      'study_calibration',
      'harbor_gate_results',
    ]) {
      const result = await read();
      expect(result).toMatchObject({ state: 'query_failed' });
      expect(JSON.stringify(result)).not.toContain('private warehouse details');
      const response = await results();
      expect(JSON.stringify(response)).not.toContain('private warehouse details');
      if (failure === 'study_calibration' || failure === 'harbor_gate_results') {
        expect(response.body).toMatchObject({ ...empty, state: 'unavailable' });
      } else {
        expect(response.status).toBeGreaterThanOrEqual(500);
        expect(response.body).not.toHaveProperty('revision');
      }
    }
    failure = '';
    runs = [['malformed']];
    expect(await read()).toMatchObject({ state: 'query_failed' });
    expect((await results()).body).toMatchObject({ ...empty, state: 'unavailable' });
    snapshot.metrics_json = '[]';
    calls.length = 0;
    expect(await read()).toMatchObject({ state: 'unavailable' });
    expect(calls).toHaveLength(3);
    expect((await results()).body).toMatchObject({ ...empty, state: 'unavailable' });
    expect(calls).toHaveLength(6);
  });

  it('pins Phase 0 table/view/volume names and explicit 20-column schema (zero updated_at)', () => {
    expect(STUDY_SPECS_TABLE).toBe('cap_evals.study_specs_v1');
    expect(STUDY_SPECS_LOCKED_VIEW).toBe('cap_evals.study_specs_locked_v1');
    expect(STUDY_CALIBRATION_TABLE).toBe('cap_evals.study_calibration_v1');
    expect(STUDY_CONFIG_VOLUME_SUBPATH).toBe('cap_evals/study_config/scrub_denylist.txt');
    expect(STUDY_SPECS_EXPLICIT_COLUMNS).toHaveLength(20);
    expect(STUDY_SPECS_EXPLICIT_COLUMNS).not.toContain('updated_at');
  });

  it('enforces G1 (ground_truth + falsifier required), G2 (non-productivity linter), and G6 (denylist + PII scan)', () => {
    // G1: missing ground_truth_ref or falsifier_rule refused
    const noGt = makeValidCard();
    noGt.claims[0].ground_truth_ref = '   ';
    expect(validateStudyCardInput(noGt).ok).toBe(false);

    const noFalsifier = makeValidCard();
    noFalsifier.claims[0].falsifier_rule = '';
    expect(validateStudyCardInput(noFalsifier).ok).toBe(false);

    // G2: productivity multipliers blocked
    expect(findProductivityClaimViolations('Saves 4.5 hours per developer each week')).not.toEqual([]);
    expect(findProductivityClaimViolations('Delivers 35% faster developers and ROI = $120,000')).not.toEqual([]);
    expect(findProductivityClaimViolations('Passes 18% more deterministic schema validation gates')).toEqual([]);

    const prodCard = makeValidCard();
    prodCard.claims[0].claim_text = 'Skill makes engineers 40% faster and saves 3 hours per PR.';
    const prodRes = validateStudyCardInput(prodCard);
    expect(prodRes.ok).toBe(false);

    // G6: runtime UC Volume denylist + corporate email + secret token refused
    const g6Hits = scanTextForSensitiveTerms('Study for ContosoGlobal by bob@contoso.com', ['ContosoGlobal']);
    expect(g6Hits.length).toBeGreaterThanOrEqual(2);
    expect(scanTextForSensitiveTerms('Clean study notes for example@example.com', ['ContosoGlobal'])).toEqual([]);

    // Canonical digest determinism across key orders
    expect(canonicalJsonStringify({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
  });

  it('checks typed plan attempts against explicit card counts while accepting legacy cards', () => {
    const plan = makeValidArms();
    expect(studyModeError(makeValidCard({ planned_attempts: 2 }), plan)).toMatch(/arms_plan.attempts to 2/);
    expect(studyModeError(makeValidCard({ planned_attempts: null }), plan)).toBeNull();
    expect(studyModeError(makeValidCard(), { ...plan, mde_note: '2 attempts each.' })).toMatch(/Set attempts/);
    expect(studyModeError({ claims: makeValidCard().claims }, plan)).toBeNull();
  });

  it('saves one combined design in one draft revision without granting proof or locking anything', async () => {
    const { app, dispatch } = createFakeApp();
    const writes: string[] = [];
    const oboRunSql: SqlRunner = (statement) => {
      if (statement.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
      if (statement.includes('is_account_group_member')) return Promise.resolve([['true']]);
      if (statement.includes('INSERT INTO')) writes.push(statement);
      return Promise.resolve([]);
    };
    registerStudyRoutes(app, async (_req, fn) => fn(), BASE_ENV, {
      oboRunSql,
      readDenylistObo: () => Promise.resolve(['restricted-example']),
    });
    const subject = {
      subject_kind: 'workflow' as const,
      example_ids: [],
      subject_ref: 'Daily inventory',
      redaction_checked: true,
    };
    const design = compileStudyDesign(
      {
        mode: 'current',
        harness: 'codex',
        attempts: 4,
        execution: { kind: 'tool', target: 'Inventory API', verification: 'live_workspace' },
        evidence: 'Daily report request',
        business_outcome: {
          decision: 'Is the inventory report ready for purchasing?',
          unit: 'inventory report',
          measure: 'Reports with complete item totals',
          guardrail: 'Do not exclude back orders.',
          evidence_needed: 'Actual shortages require purchase and fulfillment records.',
          primary_cases: ['check-totals'],
        },
        checks: [
          {
            name: 'check_rows',
            description: 'All rows appear.',
            required: true,
            verify: 'Compare to independent fixture.',
            fail: 'A row is missing.',
          },
        ],
        tasks: [{ slug: 'check-totals', work: 'Inventory', goal: 'Report all rows', checks: ['check_rows'] }],
      },
      subject
    );
    const save = (data: unknown, checked = true) =>
      dispatch('POST', '/api/cc/studies', {
        headers: { 'content-type': 'application/json', 'x-cap-request': '1' },
        body: { study_id: 'daily', subject: { ...subject, redaction_checked: checked }, design: data },
      });
    expect((await save(design, false)).status).toBe(400);
    const outcome = design.value_card.business_outcome!;
    for (const change of [{ primary_cases: ['other'] }, { target_percent: 107 }, { decision: 'restricted-example' }]) {
      const rejected = await save({
        ...design,
        value_card: { ...design.value_card, business_outcome: { ...outcome, ...change } },
      });
      expect(rejected.status).toBe(400);
    }
    const mismatch = await save({ ...design, arms_plan: { ...design.arms_plan, attempts: 2 } });
    expect(mismatch.status).toBe(400);
    expect((mismatch.body as { error: string }).error).toMatch(/arms_plan.attempts to 4/);
    const brief = design.purpose_brief;
    for (const change of [
      { execution: { ...brief.execution, proof: true } },
      { execution: { ...brief.execution, harness: 'claude-code' } },
      { citations: [{ source: 'Study intake', ref: 'Run 2 attempts per task.' }] },
    ]) {
      expect((await save({ ...design, purpose_brief: { ...brief, ...change } })).status).toBe(400);
    }
    expect((await save({ ...design, metrics: [] })).status).toBe(400);
    expect((await save({ ...design, arms_plan: { ...design.arms_plan, shipped_components: 'config' } })).status).toBe(
      400
    );
    const missing = { ...design.claims_matrix.rows[0], required_metrics: ['unknown'] };
    expect((await save({ ...design, claims_matrix: { rows: [missing] } })).status).toBe(400);
    expect(
      (
        await save({
          ...design,
          claims_matrix: { rows: [{ ...design.claims_matrix.rows[0], proof_status: { good: true } }] },
        })
      ).status
    ).toBe(400);
    expect(
      (await save({ ...design, purpose_brief: { ...design.purpose_brief, summary: 'restricted-example' } })).status
    ).toBe(400);
    expect(writes).toHaveLength(0);
    const arms_plan = { ...design.arms_plan, shipped_components: 'none' };
    const saved = await save({ ...design, arms_plan });
    expect(saved.status).toBe(201);
    expect(saved.body).toMatchObject({
      study: {
        revision_num: 1,
        current_step: 3,
        status: 'draft',
        value_card_digest: null,
        study_lock_digest: null,
        metrics: design.metrics,
        purpose_brief: design.purpose_brief,
        value_card: design.value_card,
        claims_matrix: { suite_name: 'envs/prod/suites/daily.yaml', rows: design.claims_matrix.rows },
        environment: design.environment,
        arms_plan,
      },
    });
    expect(writes).toHaveLength(1);
  });

  it('runs strictly append-only OBO SQL (0 UPDATE/DELETE), enforces two-stage lock immutability, and blocks G6 runtime denylist', async () => {
    const executedSql: string[] = [];
    const storedRows: Array<Record<string, string | number | null>> = [];
    let isApprover = true;
    let currentUser = 'alice@example.com';

    const oboRunSql: SqlRunner = (statement, params = {}) => {
      executedSql.push(statement);
      // Hard invariant: ZERO UPDATE or DELETE SQL ever executed!
      expect(/\b(UPDATE|DELETE|MERGE|DROP|TRUNCATE)\b/i.test(statement)).toBe(false);

      if (statement.includes('SELECT current_user()')) return Promise.resolve([[currentUser]]);
      if (statement.includes('is_account_group_member')) return Promise.resolve([[isApprover ? 'true' : 'false']]);

      if (statement.includes('INSERT INTO IDENTIFIER(:table)')) {
        const row: Record<string, string | number | null> = {
          study_id: params.study_id,
          revision_num: Number(params.revision_num),
          status: params.status,
          current_step: Number(params.current_step),
          owner_user: params.owner_user,
          assistant_session_id: params.assistant_session_id || null,
          subject_json: params.subject_json,
          purpose_brief_json: params.purpose_brief_json || null,
          value_card_json: params.value_card_json || null,
          value_card_digest: params.value_card_digest || null,
          card_locked_at: params.card_locked_at || null,
          card_locked_by: params.card_locked_by || null,
          metrics_json: params.metrics_json || null,
          claims_matrix_json: params.claims_matrix_json || null,
          environment_json: params.environment_json || null,
          arms_plan_json: params.arms_plan_json || null,
          study_lock_digest: params.study_lock_digest || null,
          study_locked_at: params.study_locked_at || null,
          study_locked_by: params.study_locked_by || null,
          created_at: '2026-12-12T09:30:00Z',
        };
        storedRows.push(row);
        return Promise.resolve([]);
      }

      const tableName = String(params.table ?? '');
      if (tableName.includes('study_calibration_v1')) {
        return Promise.resolve([]);
      }

      if (tableName.includes('study_specs_locked_v1') || tableName.includes('study_specs_v1')) {
        const lockedOnly = tableName.includes('study_specs_locked_v1');
        let rows = storedRows.filter((r) => (!lockedOnly ? true : r.status !== 'draft'));
        if (params.study_id) {
          rows = rows.filter((r) => r.study_id === params.study_id);
        }
        if (statement.includes('LIMIT 2')) {
          expect(statement).toMatch(/ORDER BY revision_num DESC,\s*created_at DESC/i);
          rows = rows.sort((a, b) => Number(b.revision_num) - Number(a.revision_num)).slice(0, 2);
        }
        // Latest revision per study_id if QUALIFY is used
        if (statement.includes('QUALIFY')) {
          const byId = new Map<string, Record<string, string | number | null>>();
          for (const r of rows) {
            const id = String(r.study_id);
            const prev = byId.get(id);
            if (!prev || Number(r.revision_num) > Number(prev.revision_num)) {
              byId.set(id, r);
            }
          }
          rows = [...byId.values()];
        }
        return Promise.resolve(
          rows.map((r) =>
            STUDY_SPECS_EXPLICIT_COLUMNS.map((col) => (r[col] === undefined || r[col] === null ? '' : String(r[col])))
          )
        );
      }

      return Promise.resolve([]);
    };

    const asUser: AsUser = async (_req, fn) => fn();
    const { app, dispatch } = createFakeApp();
    registerStudyRoutes(app, asUser, BASE_ENV, {
      oboRunSql,
      readDenylistObo: () => Promise.resolve(['AcmeSecretCorp']),
      nowIso: () => '2026-12-12T09:30:00Z',
    });

    const csrfHeaders = { 'content-type': 'application/json', 'x-cap-request': '1' };

    // 1. G6 blocks creating a draft containing a runtime UC Volume denylist term
    const g6Blocked = await dispatch('POST', '/api/cc/studies', {
      headers: csrfHeaders,
      body: {
        study_id: 'sdk-value-study',
        subject: { example_ids: ['ex-1'], subject_kind: 'sessions_only', subject_ref: 'AcmeSecretCorp internal repo' },
      },
    });
    expect(g6Blocked.status).toBe(400);
    expect(storedRows).toHaveLength(0);

    // 2. Create draft rev 1 cleanly
    const created = await dispatch('POST', '/api/cc/studies', {
      headers: csrfHeaders,
      body: {
        study_id: 'sdk-value-study',
        subject: {
          example_ids: ['ex-1', 'ex-2'],
          subject_kind: 'workspace_git_folder',
          subject_ref: '/Workspace/Users/alice/repo',
        },
      },
    });
    expect(created.status).toBe(201);
    expect(storedRows).toHaveLength(1);
    expect(storedRows[0].revision_num).toBe(1);
    expect(storedRows[0].status).toBe('draft');
    const readout = await dispatch('GET', '/api/cc/studies/sdk-value-study/readout');
    expect(readout.status).toBe(200);
    expect(readout.body).toMatchObject({ state: 'unavailable', studyId: 'sdk-value-study' });
    expect((await dispatch('GET', '/api/cc/studies/sdk-value-study/results')).body).toMatchObject({
      state: 'unavailable',
      revision: 1,
      results: null,
    });

    // Non-approver eval_readers MUST NOT see draft studies (reads study_specs_locked_v1)
    isApprover = false;
    currentUser = 'viewer@example.com';
    const viewerListDraft = await dispatch('GET', '/api/cc/studies');
    expect(viewerListDraft.status).toBe(200);
    expect((viewerListDraft.body as { studies: unknown[] }).studies).toHaveLength(0);
    const viewerGetDraft = await dispatch('GET', '/api/cc/studies/sdk-value-study');
    expect(viewerGetDraft.status).toBe(404);
    expect((await dispatch('GET', '/api/cc/studies/sdk-value-study/readout')).status).toBe(404);
    expect((await dispatch('GET', '/api/cc/studies/sdk-value-study/results')).status).toBe(404);

    // Switch back to approver
    isApprover = true;
    currentUser = 'alice@example.com';

    for (const expected_revision of [undefined, null, 0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = await dispatch('POST', '/api/cc/studies/sdk-value-study/revisions', {
        headers: csrfHeaders,
        body: { expected_revision, title: 'Invalid revision' },
      });
      expect(invalid.status).toBe(400);
    }
    const stale = await dispatch('POST', '/api/cc/studies/sdk-value-study/revisions', {
      headers: csrfHeaders,
      body: { expected_revision: 2, title: 'Stale revision' },
    });
    expect(stale.status).toBe(409);
    expect(storedRows).toHaveLength(1);

    // 3. Stage 1 Lock (Step 3) refuses incomplete card (missing falsifier)
    const badCard = makeValidCard();
    badCard.claims[0].falsifier_rule = '';
    const badLock = await dispatch('POST', '/api/cc/studies/sdk-value-study/lock-card', {
      headers: csrfHeaders,
      body: { value_card: badCard },
    });
    expect(badLock.status).toBe(400);
    expect(storedRows).toHaveLength(1);

    // 4. Stage 1 Lock (Step 3) appends rev 2 with deterministic value_card_digest
    const validCard = makeValidCard();
    for (const expected_revision of [null, 0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = await dispatch('POST', '/api/cc/studies/sdk-value-study/lock-card', {
        headers: csrfHeaders,
        body: { value_card: validCard, expected_revision },
      });
      expect(invalid.status).toBe(400);
    }
    expect(storedRows).toHaveLength(1);
    const lockedCardRes = await dispatch('POST', '/api/cc/studies/sdk-value-study/lock-card', {
      headers: csrfHeaders,
      body: { value_card: validCard, expected_revision: 1 },
    });
    expect(lockedCardRes.status).toBe(200);
    expect(storedRows).toHaveLength(2);
    expect(storedRows[1].revision_num).toBe(2);
    expect(storedRows[1].status).toBe('card_locked');
    const expectedCardDigest = computeValueCardDigest(validCard);
    expect(storedRows[1].value_card_digest).toBe(expectedCardDigest);
    expect(storedRows[1].study_lock_digest).toBeNull();

    // 5. Attempting to mutate value_card after Stage 1 lock is refused with 409
    const mutatedCard = makeValidCard({ planned_attempts: 9 });
    const mutateCardAttempt = await dispatch('POST', '/api/cc/studies/sdk-value-study/revisions', {
      headers: csrfHeaders,
      body: { expected_revision: 2, current_step: 4, value_card: mutatedCard },
    });
    expect(mutateCardAttempt.status).toBe(409);

    // 6. Stage 2 Seal (Step 7) appends rev 3 with study_lock_digest while preserving value_card_digest
    const metrics = makeValidMetrics();
    const matrix = makeValidMatrix();
    matrix.rows[0].required_metrics = ['schema_gates'];
    matrix.rows[0].proof_status = { good: true, weak: true, nop: true, integrity: true, proof_id: 'proof-source' };
    const environment = makeValidEnv();
    const armsPlan: StudyArmsPlan = { ...makeValidArms(), shipped_components: 'none' };
    for (const [suite, plan, reason] of [
      [undefined, armsPlan, /suite/i],
      [matrix.suite_name, { ...armsPlan, attempts: 3 }, /arms_plan.attempts to 4/],
      [matrix.suite_name, { ...armsPlan, mde_note: 'Run 2 attempts per task.' }, /Set attempts/],
      [matrix.suite_name, { ...armsPlan, shipped_components: null }, /shipped_components/i],
      [matrix.suite_name, { ...armsPlan, arms: [{ name: 'long', variant: 'v'.repeat(80) }] }, /variant/i],
      [matrix.suite_name, { ...armsPlan, arms: [], baseline_only: true }, /measurement type/i],
      ['sql-migration-v1', armsPlan, /suite/i],
      ['suites/../suites/demo.yaml', armsPlan, /shortest/i],
      [matrix.suite_name, { ...armsPlan, current_model: 'coding_default' }, /model/i],
      [
        matrix.suite_name,
        { ...armsPlan, arms: [{ name: 'alternate', model: 'openai/test_cat.cap_gateway.other' }] },
        /provider/i,
      ],
    ] as const) {
      const refused = await dispatch('POST', '/api/cc/studies/sdk-value-study/lock-study', {
        headers: csrfHeaders,
        body: { metrics, claims_matrix: { ...matrix, suite_name: suite }, environment, arms_plan: plan },
      });
      expect(refused.status).toBe(400);
      expect((refused.body as { error: string }).error).toMatch(reason);
      expect(storedRows).toHaveLength(2);
      expect(storedRows[1].status).toBe('card_locked');
    }
    // A manual collector-only plan can still seal below. Neither the same
    // proof checkboxes nor omitting explicit links can exempt test-backed cases.
    const gate: MetricTemplateSpec = {
      schema_version: 1,
      template_id: 'rows',
      name: 'rows',
      description: 'Every row appears.',
      kind: 'gating',
      direction: 'higher_is_better',
      range: [0, 1],
      source: 'tests',
      unit: null,
    };
    const installed = vi.spyOn(installRecord, 'databricksRequest').mockRejectedValue(new Error('Unavailable'));
    try {
      for (const origin of ['from_session', 'from_pr', 'uploaded'] as const) {
        const row = { ...matrix.rows[0], origin, required_metrics: undefined, gating_reward_rule: 'rows == 1' };
        for (const mixed of [false, true]) {
          const result = await dispatch('POST', '/api/cc/studies/sdk-value-study/lock-study', {
            headers: csrfHeaders,
            body: {
              metrics: mixed ? [gate, ...metrics] : [gate],
              claims_matrix: {
                ...matrix,
                rows: [
                  mixed
                    ? {
                        ...row,
                        required_metrics: ['rows', 'schema_gates'],
                        gating_reward_rule: 'rows == 1 && schema_gates >= 1',
                      }
                    : row,
                ],
              },
              environment,
              arms_plan: armsPlan,
            },
          });
          expect(result.status).toBe(409);
          expect(result.body).toHaveProperty('error', expect.stringMatching(/reviewed scoring rules/));
          expect(storedRows).toHaveLength(2);
        }
      }
      expect(installed).toHaveBeenCalledTimes(6);
    } finally {
      installed.mockRestore();
    }
    const expected_suite_digest = installManualCase(metrics, matrix.suite_name!, matrix.rows[0].task_slug);
    const changedThreshold = await dispatch('POST', '/api/cc/studies/sdk-value-study/lock-study', {
      headers: csrfHeaders,
      body: {
        metrics: [{ ...metrics[0], gating_threshold: 0.5 }],
        claims_matrix: matrix,
        environment,
        arms_plan: armsPlan,
      },
    });
    expect(changedThreshold.status).toBe(409);
    expect(storedRows).toHaveLength(2);
    const lockedStudyRes = await dispatch('POST', '/api/cc/studies/sdk-value-study/lock-study', {
      headers: csrfHeaders,
      body: { expected_suite_digest, metrics, claims_matrix: matrix, environment, arms_plan: armsPlan },
    });
    expect(lockedStudyRes.status).toBe(200);
    expect(storedRows).toHaveLength(3);
    expect(storedRows[2].revision_num).toBe(3);
    expect(storedRows[2].status).toBe('study_locked');
    expect(JSON.parse(String(storedRows[2].arms_plan_json))).toEqual(armsPlan);
    expect(storedRows[2].value_card_digest).toBe(expectedCardDigest);
    const canonicalMatrix = makeValidMatrix();
    canonicalMatrix.sealed_suite_digest = (
      JSON.parse(String(storedRows[2].claims_matrix_json)) as StudyClaimsMatrix
    ).sealed_suite_digest;
    expect(canonicalMatrix.sealed_suite_digest).toMatch(/^[a-f0-9]{64}$/);
    canonicalMatrix.rows[0] = { ...matrix.rows[0], gating_reward_rule: 'schema_gates >= 1' };
    const expectedStudyDigest = computeStudyLockDigest({
      value_card_digest: expectedCardDigest,
      metrics,
      claims_matrix: canonicalMatrix,
      environment,
      arms_plan: armsPlan,
    });
    expect(storedRows[2].study_lock_digest).toBe(expectedStudyDigest);

    // 7. Non-approver eval_readers CAN now audit the locked study via study_specs_locked_v1
    isApprover = false;
    currentUser = 'viewer@example.com';
    const viewerListLocked = await dispatch('GET', '/api/cc/studies');
    expect(viewerListLocked.status).toBe(200);
    expect((viewerListLocked.body as { studies: unknown[] }).studies).toHaveLength(1);

    currentUser = 'alice@example.com';
    isApprover = true;
    // A copied recipe is a new editable plan. The original locks, proof and assistant conversation stay behind.
    const source = { study_id: 'sdk-value-study', revision_num: 3 };
    const reuse = (body: Record<string, unknown>) =>
      dispatch('POST', '/api/cc/studies', { headers: csrfHeaders, body: { study_id: 'next-release', ...body } });
    expect((await reuse({ reuse_from: { ...source, revision_num: 2 } })).status).toBe(409);
    expect((await reuse({ reuse_from: source, subject: { example_ids: [] } })).status).toBe(400);
    expect((await reuse({ reuse_from: { ...source, study_id: 'missing' } })).status).toBe(404);
    isApprover = false;
    expect((await reuse({ reuse_from: source })).status).toBe(403);
    isApprover = true;
    expect(storedRows).toHaveLength(3);
    const original = JSON.stringify(storedRows[2]);
    const copy = await reuse({ reuse_from: source });
    expect(copy.status).toBe(201);
    expect(copy.body).toMatchObject({
      study: {
        study_id: 'next-release',
        revision_num: 1,
        status: 'draft',
        current_step: 1,
        assistant_session_id: null,
        subject: { redaction_checked: false },
        metrics,
        environment,
        arms_plan: armsPlan,
        value_card: validCard,
        value_card_digest: null,
        card_locked_at: null,
        card_locked_by: null,
        study_lock_digest: null,
        study_locked_at: null,
        study_locked_by: null,
      },
    });
    expect(storedRows).toHaveLength(4);
    expect(storedRows[3].claims_matrix_json).not.toContain('proof_status');
    expect(storedRows[3].claims_matrix_json).not.toContain('sealed_suite_digest');
    expect(storedRows[3].claims_matrix_json).toContain('"required_metrics":["schema_gates"]');
    expect(storedRows[2].claims_matrix_json).toContain('proof_status');
    expect(JSON.stringify(storedRows[2])).toBe(original);
    expect((await reuse({ reuse_from: source })).status).toBe(409);
    expect(storedRows).toHaveLength(4);

    const copied = JSON.parse(String(storedRows[3].claims_matrix_json)) as StudyClaimsMatrix;
    expect(copied.reused_suite).toBe(copied.suite_name);
    const revised = {
      rows: copied.rows.map((row) => ({ ...row, prompt_goal: 'Repair a different constraint.' })),
      suite_name: copied.suite_name,
    };
    const revise = (matrix: StudyClaimsMatrix, revision: number) =>
      dispatch('POST', '/api/cc/studies/next-release/revisions', {
        headers: csrfHeaders,
        body: { expected_revision: revision, claims_matrix: matrix },
      });
    expect((await revise(revised, 1)).status).toBe(409);
    const changed = await revise({ ...revised, suite_name: 'envs/prod/suites/next-release.yaml' }, 1);
    expect(changed.status).toBe(200);
    expect(changed.body).toHaveProperty('study.claims_matrix.reused_suite', copied.suite_name);
    expect((await revise(revised, 2)).status).toBe(409);
    expect(JSON.stringify(storedRows[2])).toBe(original);

    // Confirm zero UPDATE/DELETE SQL anywhere in executedSql
    expect(executedSql.length).toBeGreaterThan(0);
    for (const stmt of executedSql) {
      expect(/\b(UPDATE|DELETE|MERGE)\b/i.test(stmt)).toBe(false);
    }
  });

  it('serializes competing creates, saves and card locks, refuses ambiguous revisions, and revalidates metrics after environment edits', async () => {
    const stored: Array<Record<string, string>> = [];
    let insertGate: { entered: () => void; wait: Promise<void> } | null = null;
    const oboRunSql: SqlRunner = async (statement, params = {}) => {
      expect(statement).not.toMatch(/\b(UPDATE|DELETE|MERGE|DROP|TRUNCATE)\b/i);
      if (statement.includes('SELECT current_user()')) return [['alice@example.com']];
      if (statement.includes('is_account_group_member')) return [['true']];
      if (statement.includes('INSERT INTO')) {
        const gate = insertGate;
        insertGate = null;
        if (gate) {
          gate.entered();
          await gate.wait;
        }
        stored.push({ ...params });
        return [];
      }
      if (String(params.table).endsWith('.study_specs_v1')) {
        expect(statement).toMatch(/ORDER BY revision_num DESC,\s*created_at DESC LIMIT 2/);
        return stored
          .filter((r) => r.study_id === params.study_id)
          .sort((a, b) => Number(b.revision_num) - Number(a.revision_num) || b.created_at.localeCompare(a.created_at))
          .slice(0, 2)
          .map((r) => STUDY_SPECS_EXPLICIT_COLUMNS.map((column) => r[column] ?? ''));
      }
      return [];
    };
    const { app, dispatch } = createFakeApp();
    registerStudyRoutes(app, async (_req, fn) => fn(), BASE_ENV, {
      oboRunSql,
      readDenylistObo: () => Promise.resolve([]),
      nowIso: () => '2026-12-12T09:30:00Z',
    });
    const headers = { 'content-type': 'application/json', 'x-cap-request': '1' };
    const create = (id: string) =>
      dispatch('POST', '/api/cc/studies', {
        headers,
        body: { study_id: id, subject: { example_ids: ['ex-1'] } },
      });
    const save = (id: string, body: unknown) => dispatch('POST', `/api/cc/studies/${id}/revisions`, { headers, body });

    const creates = await Promise.all([create('concurrent-study'), create('concurrent-study')]);
    expect(creates.map((result) => result.status).sort()).toEqual([201, 409]);
    expect(stored).toHaveLength(1);
    expect((await save('missing-study', { expected_revision: 1, current_step: 2 })).status).toBe(404);

    let entered!: () => void;
    let release!: () => void;
    const firstInsertStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    insertGate = { entered, wait };
    const first = save('concurrent-study', { expected_revision: 1, current_step: 2 });
    await firstInsertStarted;
    const second = save('concurrent-study', { expected_revision: 1, current_step: 3 });
    const pendingLock = dispatch('POST', '/api/cc/studies/concurrent-study/lock-card', {
      headers,
      body: { expected_revision: 1, value_card: makeValidCard() },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    const countWhileFirstPending = stored.length;
    release();
    const results = await Promise.all([first, second, pendingLock]);
    expect(countWhileFirstPending).toBe(1);
    expect(results.map((result) => result.status)).toEqual([200, 409, 409]);
    expect(stored).toHaveLength(2);
    expect(stored[1]).toMatchObject({ revision_num: '2', current_step: '2' });

    stored.push({ ...stored[1], created_at: '2026-12-12T09:31:00Z' });
    expect((await dispatch('GET', '/api/cc/studies/concurrent-study')).status).toBe(409);
    expect((await save('concurrent-study', { expected_revision: 2, current_step: 4 })).status).toBe(409);
    expect(stored).toHaveLength(3);

    expect((await create('environment-study')).status).toBe(201);
    const metrics = makeValidMetrics();
    metrics[0].command!.argv = ['subject-check', 'verify'];
    const environment = { ...makeValidEnv(), allowed_cli_executables: ['subject-check'] };
    const metricSave = await save('environment-study', { expected_revision: 1, environment, metrics });
    expect(metricSave.status).toBe(200);
    const beforeInvalidEnvironment = stored.length;
    for (const nextEnvironment of [makeValidEnv(), null]) {
      const invalid = await save('environment-study', { expected_revision: 2, environment: nextEnvironment });
      expect(invalid.status).toBe(400);
      expect(invalid.body).toHaveProperty('error', expect.stringMatching(/G3|allowlist|executable/i));
      expect(stored).toHaveLength(beforeInvalidEnvironment);
    }
    // A refused save must release the lock, and explicit clearing must remain possible.
    const cleared = await save('environment-study', { expected_revision: 2, environment: null, metrics: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({ study: { revision_num: 3, environment: null, metrics: null } });

    const matrix = makeValidMatrix();
    matrix.suite_name = 'envs/prod/suites/environment-study.yaml';
    matrix.rows[0].required_metrics = ['schema_gates'];
    const linked = await save('environment-study', {
      expected_revision: 3,
      metrics: makeValidMetrics(),
      claims_matrix: matrix,
    });
    expect(linked.status).toBe(200);
    expect(linked.body).toMatchObject({
      study: { claims_matrix: { rows: [{ gating_reward_rule: 'schema_gates >= 1' }] } },
    });
    const changed = await save('environment-study', {
      expected_revision: 4,
      metrics: [{ ...makeValidMetrics()[0], direction: 'lower_is_better', gating_threshold: 0 }],
    });
    expect(changed.status).toBe(200);
    expect(changed.body).toMatchObject({
      study: { claims_matrix: { rows: [{ gating_reward_rule: 'schema_gates <= 0' }] } },
    });
    const beforeRemoval = stored.length;
    const orphan = await save('environment-study', { expected_revision: 5, metrics: [] });
    expect(orphan.status).toBe(400);
    expect(orphan.body).toHaveProperty('error', expect.stringMatching(/required_metrics/));
    expect(stored).toHaveLength(beforeRemoval);
    const clearBoth = await save('environment-study', { expected_revision: 5, metrics: [], claims_matrix: null });
    expect(clearBoth.status).toBe(200);
  });

  it('enforces CSRF, approver-only writes, G6 fail-closed on denylist read error, and zero UPDATE/DELETE in studies.ts source', async () => {
    const src = readFileSync(new URL('../../../bundles/admin/app/server/studies.ts', import.meta.url), 'utf8');
    expect(/\b(UPDATE\s+IDENTIFIER|DELETE\s+FROM|MERGE\s+INTO)\b/i.test(src)).toBe(false);
    expect(src).not.toContain('cap_ops/config');

    const oboRunSql: SqlRunner = (statement) => {
      if (statement.includes('SELECT current_user()')) return Promise.resolve([['viewer@example.com']]);
      if (statement.includes('is_account_group_member')) return Promise.resolve([['false']]);
      return Promise.resolve([]);
    };

    const asUser: AsUser = async (_req, fn) => fn();
    const { app, dispatch } = createFakeApp();
    registerStudyRoutes(app, asUser, BASE_ENV, {
      oboRunSql,
      readDenylistObo: () => Promise.reject(new Error('Volume read error')),
    });

    // Missing CSRF header -> 400
    const noCsrf = await dispatch('POST', '/api/cc/studies', {
      headers: { 'content-type': 'application/json' },
      body: { study_id: 's1', subject: { example_ids: ['ex-1'] } },
    });
    expect(noCsrf.status).toBe(400);

    // Non-approver write attempt -> 403
    const nonApprover = await dispatch('POST', '/api/cc/studies', {
      headers: { 'content-type': 'application/json', 'x-cap-request': '1' },
      body: { study_id: 's1', subject: { example_ids: ['ex-1'] } },
    });
    expect(nonApprover.status).toBe(403);

    // Approver write when G6 denylist read errors -> fails closed (502, never silently bypasses G6)
    const approverApp = createFakeApp();
    registerStudyRoutes(approverApp.app, asUser, BASE_ENV, {
      oboRunSql: (statement) => {
        if (statement.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
        if (statement.includes('is_account_group_member')) return Promise.resolve([['true']]);
        return Promise.resolve([]);
      },
      readDenylistObo: () => Promise.reject(new Error('UC Volume unavailable')),
    });
    const failedG6Read = await approverApp.dispatch('POST', '/api/cc/studies', {
      headers: { 'content-type': 'application/json', 'x-cap-request': '1' },
      body: { study_id: 's2', subject: { example_ids: ['ex-1'] } },
    });
    expect(failedG6Read.status).toBe(502);
  });

  it('fails closed with 503 on missing Phase 0 Volume (never []) and does not swallow study_calibration_v1 errors', async () => {
    const { createDefaultReadDenylistObo } = await import('@app/server/studies');
    const asUser: AsUser = async (_req, fn) => fn();

    // Missing Phase 0 Volume -> 503 with Phase 0 nextAction (never returns [])
    const missingVolErr = Object.assign(new Error("Volume 'cat.cap_evals.study_config' does not exist."), {
      statusCode: 404,
      errorCode: 'RESOURCE_DOES_NOT_EXIST',
    });
    const readDenylistMissingVol = createDefaultReadDenylistObo(asUser, {
      requestRaw: () => Promise.reject(missingVolErr),
    });
    await expect(
      readDenylistMissingVol({} as Request, '/Volumes/cat/cap_evals/study_config/scrub_denylist.txt')
    ).rejects.toMatchObject({ status: 503 });

    // Missing optional file inside existing Volume -> returns []
    const missingFileErr = Object.assign(
      new Error("File '/Volumes/cat/cap_evals/study_config/scrub_denylist.txt' does not exist."),
      { statusCode: 404, errorCode: 'FILE_NOT_FOUND' }
    );
    const readDenylistMissingFile = createDefaultReadDenylistObo(asUser, {
      requestRaw: () => Promise.reject(missingFileErr),
    });
    await expect(
      readDenylistMissingFile({} as Request, '/Volumes/cat/cap_evals/study_config/scrub_denylist.txt')
    ).resolves.toEqual([]);

    // GET /api/cc/studies/:id MUST NOT swallow study_calibration_v1 PERMISSION_DENIED errors
    const fakeApp = createFakeApp();
    registerStudyRoutes(fakeApp.app, asUser, BASE_ENV, {
      oboRunSql: (statement, params) => {
        if (statement.includes('SELECT current_user()')) return Promise.resolve([['alice@example.com']]);
        if (statement.includes('is_account_group_member')) return Promise.resolve([['true']]);
        if (params?.table?.includes('study_calibration_v1')) {
          return Promise.reject(
            Object.assign(new Error('PERMISSION_DENIED on study_calibration_v1'), {
              statusCode: 403,
              errorCode: 'PERMISSION_DENIED',
            })
          );
        }
        return Promise.resolve([
          [
            'cal-err-study',
            '1',
            'draft',
            '1',
            'alice@example.com',
            '',
            JSON.stringify({ example_ids: ['ex-1'] }),
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '',
            '2026-12-12T10:00:00.000Z',
          ],
        ]);
      },
      readDenylistObo: () => Promise.resolve([]),
    });
    const detailRes = await fakeApp.dispatch('GET', '/api/cc/studies/cal-err-study');
    expect(detailRes.status).toBe(403);
  });

  it.each([false, true])('stages and seals a pinned SDK as the caller (declared target %s)', async (declared) => {
    const validSha = 'a'.repeat(64);
    const validLock = `custom-agent-sdk==1.2.3 --hash=sha256:${validSha}\n`;
    const driverContent = 'import json\nprint(json.dumps({"ok": True}))\n';
    const subagentMd = '# Reviewer subagent\nCheck invariants.\n';
    const dropinJson = JSON.stringify({ permissions: { allow: ['Read'] } });
    const instrMd = '# Project coding standards\nRun tests before finishing.\n';

    const store = new Map<string, Array<Record<string, string>>>();
    const putCalls: Array<{ volumePath: string; bytes: number; principalKind?: string }> = [];
    const sqlLog: string[] = [];

    const makeSql =
      (isApprover: boolean): SqlRunner =>
      (statement, params = {}) => {
        sqlLog.push(statement);
        if (/SELECT\s+current_user\(\)/i.test(statement)) {
          return Promise.resolve([[isApprover ? 'approver@example.com' : 'viewer@example.com']]);
        }
        if (/is_account_group_member/i.test(statement)) {
          return Promise.resolve([[isApprover ? 'true' : 'false']]);
        }
        if (/INSERT\s+INTO/i.test(statement)) {
          const sid = params.study_id;
          const list = store.get(sid) ?? [];
          list.push({ ...params });
          store.set(sid, list);
          return Promise.resolve([]);
        }
        if (/SELECT/i.test(statement) && params.study_id) {
          const list = store.get(params.study_id) ?? [];
          if (list.length === 0) return Promise.resolve([]);
          const top = list[list.length - 1];
          return Promise.resolve([
            [
              String(top.study_id ?? ''),
              String(top.revision_num ?? '1'),
              String(top.status ?? 'draft'),
              String(top.current_step ?? '1'),
              String(top.owner_user ?? ''),
              String(top.assistant_session_id ?? ''),
              String(top.subject_json ?? '{}'),
              String(top.purpose_brief_json ?? ''),
              String(top.value_card_json ?? ''),
              String(top.value_card_digest ?? ''),
              String(top.card_locked_at ?? ''),
              String(top.card_locked_by ?? ''),
              String(top.metrics_json ?? ''),
              String(top.claims_matrix_json ?? ''),
              String(top.environment_json ?? ''),
              String(top.arms_plan_json ?? ''),
              String(top.study_lock_digest ?? ''),
              String(top.study_locked_at ?? ''),
              String(top.study_locked_by ?? ''),
              String(top.created_at ?? ''),
            ],
          ]);
        }
        return Promise.resolve([]);
      };

    // 1. Non-approver trying to stage into study_config MUST receive HTTP 403 with zero putVolumeFile calls (zero SP fallback).
    const nonApproverApp = createFakeApp();
    registerStudyRoutes(nonApproverApp.app, (_req, fn) => fn(), BASE_ENV, {
      oboRunSql: makeSql(false),
      readDenylistObo: () => Promise.resolve(['SecretCustomer']),
      getAuthenticate: () => () => undefined,
      putVolumeFile: (opts) => {
        putCalls.push({
          volumePath: opts.volumePath,
          bytes: opts.body.byteLength,
          principalKind: opts.principalKind,
        });
        return Promise.resolve();
      },
    });
    const deniedStage = await nonApproverApp.dispatch('POST', '/api/cc/studies/byo-study-1/byo-config-stage', {
      headers: { 'x-cap-request': '1', 'content-type': 'application/json' },
      body: { bundle_slug: 'factory-v1', files: [{ relPath: 'config/driver.py', content: driverContent }] },
    });
    expect(deniedStage.status).toBe(403);
    expect(putCalls).toHaveLength(0);

    // 2. Approver full journey + refusals
    const app = createFakeApp();
    registerStudyRoutes(app.app, (_req, fn) => fn(), BASE_ENV, {
      oboRunSql: makeSql(true),
      readDenylistObo: () => Promise.resolve(['SecretCustomer']),
      getAuthenticate: () => () => undefined,
      putVolumeFile: (opts) => {
        putCalls.push({
          volumePath: opts.volumePath,
          bytes: opts.body.byteLength,
          principalKind: opts.principalKind,
        });
        return Promise.resolve();
      },
      nowIso: () => '2026-12-12T22:55:00.000Z',
    });

    const csrfHeaders = { 'x-cap-request': '1', 'content-type': 'application/json' };

    // Step 1 blocks unpinned SDK (range >=), shell command (/bin/bash), and inline secret env var
    const badSdkRes = await app.dispatch('POST', '/api/cc/studies', {
      headers: csrfHeaders,
      body: {
        study_id: 'byo-study-1',
        subject: {
          example_ids: ['ex-byo-1'],
          subject_kind: 'byo_agent_runtime',
          subject_ref: 'custom-factory',
          byo_runtime: {
            runtime_kind: 'python_sdk',
            sdk_package: 'custom-agent-sdk>=1.0.0',
            sdk_wheel_sha256: validSha,
            agent_dir_ref: '/Volumes/test_cat/cap_evals/study_config/byo/byo-study-1/factory-v1/config',
            driver_argv_json: '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
          },
        },
      },
    });
    expect(badSdkRes.status).toBe(400);
    expect(String((badSdkRes.body as { error: string }).error)).toContain('exact');

    const badShellRes = await app.dispatch('POST', '/api/cc/studies', {
      headers: csrfHeaders,
      body: {
        study_id: 'byo-study-1',
        subject: {
          example_ids: ['ex-byo-1'],
          subject_kind: 'byo_agent_runtime',
          subject_ref: 'custom-factory',
          byo_runtime: {
            runtime_kind: 'python_sdk',
            sdk_package: 'custom-agent-sdk==1.2.3',
            sdk_wheel_sha256: validSha,
            agent_dir_ref: '/Volumes/test_cat/cap_evals/study_config/byo/byo-study-1/factory-v1/config',
            driver_argv_json: '["/bin/bash","-c","python driver.py"]',
          },
        },
      },
    });
    expect(badShellRes.status).toBe(400);
    expect(String((badShellRes.body as { error: string }).error)).toContain('/opt/');

    const badEnvSecretRes = await app.dispatch('POST', '/api/cc/studies', {
      headers: csrfHeaders,
      body: {
        study_id: 'byo-study-1',
        subject: {
          example_ids: ['ex-byo-1'],
          subject_kind: 'byo_agent_runtime',
          subject_ref: 'custom-factory',
          byo_runtime: {
            runtime_kind: 'python_sdk',
            sdk_package: 'custom-agent-sdk==1.2.3',
            sdk_wheel_sha256: validSha,
            agent_dir_ref: '/Volumes/test_cat/cap_evals/study_config/byo/byo-study-1/factory-v1/config',
            driver_argv_json: '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
            env_allowlist: ['MY_API_TOKEN=never-allowed'],
          },
        },
      },
    });
    expect(badEnvSecretRes.status).toBe(400);
    expect(String((badEnvSecretRes.body as { error: string }).error)).toContain('MY_API_TOKEN');

    // Condition 3: full-file secret & denylist scan reports 1-based line number and NEVER echoes the secret/denylist match
    const syntheticApiMarker = ['sk-', 'SyntheticValue987654321'].join('');
    const secretFileRes = await app.dispatch('POST', '/api/cc/studies/byo-study-1/byo-config-stage', {
      headers: csrfHeaders,
      body: {
        bundle_slug: 'factory-v1',
        files: [{ relPath: 'config/driver.py', content: `line1\nline2\nline3\nkey = "${syntheticApiMarker}"\n` }],
      },
    });
    expect(secretFileRes.status).toBe(400);
    const secretErr = String((secretFileRes.body as { error: string }).error);
    expect(secretErr).toContain('line 4');
    expect(secretErr).not.toContain(syntheticApiMarker);

    const denyFileRes = await app.dispatch('POST', '/api/cc/studies/byo-study-1/byo-config-stage', {
      headers: csrfHeaders,
      body: {
        bundle_slug: 'factory-v1',
        files: [{ relPath: 'config/driver.py', content: 'ok1\nok2\n# built for SecretCustomer\n' }],
      },
    });
    expect(denyFileRes.status).toBe(400);
    const denyErr = String((denyFileRes.body as { error: string }).error);
    expect(denyErr).toContain('line 3');
    expect(denyErr).not.toContain('SecretCustomer');

    // Reserved 56-trial-attribution.json & unpinned requirements.lock refused before staging
    const reservedDropinRes = await app.dispatch('POST', '/api/cc/studies/byo-study-1/byo-config-stage', {
      headers: csrfHeaders,
      body: {
        bundle_slug: 'factory-v1',
        files: [{ relPath: 'dropins/56-trial-attribution.json', content: '{}' }],
      },
    });
    expect(reservedDropinRes.status).toBe(400);
    expect(String((reservedDropinRes.body as { error: string }).error)).toContain('56-trial-attribution.json');

    // Over-length combined slug (<study_id>-<bundle_slug> > 64 chars) refused before staging
    const tooLongSlugRes = await app.dispatch('POST', `/api/cc/studies/${'a'.repeat(40)}/byo-config-stage`, {
      headers: csrfHeaders,
      body: {
        bundle_slug: 'b'.repeat(30),
        files: [{ relPath: 'config/driver.py', content: driverContent }],
      },
    });
    expect(tooLongSlugRes.status).toBe(400);
    expect(String((tooLongSlugRes.body as { error: string }).error)).toContain('Combined study_config slug');

    const unpinnedLockStageRes = await app.dispatch('POST', '/api/cc/studies/byo-study-1/byo-config-stage', {
      headers: csrfHeaders,
      body: {
        bundle_slug: 'factory-v1',
        files: [{ relPath: 'requirements.lock', content: 'custom-agent-sdk==1.2.3\n' }],
      },
    });
    expect(unpinnedLockStageRes.status).toBe(400);
    expect(String((unpinnedLockStageRes.body as { error: string }).error)).toContain('--hash=sha256:');
    expect(putCalls).toHaveLength(0);

    // Valid OBO staging into P3-3 flat 1-slug layout (combinedSlug = byo-study-1-factory-v1)
    const stageOk = await app.dispatch('POST', '/api/cc/studies/byo-study-1/byo-config-stage', {
      headers: csrfHeaders,
      body: {
        bundle_slug: 'factory-v1',
        files: [
          { relPath: 'config/driver.py', content: driverContent },
          { relPath: 'requirements.lock', content: validLock },
          { relPath: 'dropins/57-tools.json', content: dropinJson },
          { relPath: 'subagents/reviewer.md', content: subagentMd },
          { relPath: 'instructions/CLAUDE.md', content: instrMd },
        ],
      },
    });
    expect(stageOk.status).toBe(200);
    const staged = (stageOk.body as { staged: Record<string, unknown> }).staged;
    expect(staged.combined_slug).toBe('byo-study-1-factory-v1');
    expect(staged.command_config_dir).toBe(
      '/Volumes/test_cat/cap_evals/study_config/byo/byo-study-1-factory-v1/config'
    );
    expect(staged.command_setup_requirements).toBe(
      '/Volumes/test_cat/cap_evals/study_config/byo/byo-study-1-factory-v1/requirements.lock'
    );
    expect(staged.claude_dropins_dir).toBe(
      '/Volumes/test_cat/cap_evals/study_config/byo/byo-study-1-factory-v1/dropins'
    );
    expect(staged.subagents_dir).toBe('/Volumes/test_cat/cap_evals/study_config/subagents/byo-study-1-factory-v1');
    expect(staged.instructions_file).toBe(
      '/Volumes/test_cat/cap_evals/study_config/instructions/byo-study-1-factory-v1/CLAUDE.md'
    );
    expect(putCalls).toHaveLength(5);
    expect(putCalls.every((c) => c.principalKind === 'user')).toBe(true);
    const stagedFiles = staged.files as Array<{ relPath: string; sha256: string }>;
    const driverRec = stagedFiles.find((f) => f.relPath === 'config/driver.py');
    expect(driverRec?.sha256).toBe(createHash('sha256').update(driverContent, 'utf8').digest('hex'));

    // Create valid BYO study (Step 1), save Step 2 brief, lock Step 3 card, save Step 6 pin, seal Step 7 canonical 4 arms
    const createOk = await app.dispatch('POST', '/api/cc/studies', {
      headers: csrfHeaders,
      body: {
        study_id: 'byo-study-1',
        subject: {
          example_ids: ['ex-byo-1'],
          subject_kind: 'byo_agent_runtime',
          subject_ref: 'custom-factory',
          byo_runtime: {
            runtime_kind: 'python_sdk',
            sdk_package: 'custom-agent-sdk==1.2.3',
            sdk_wheel_sha256: validSha,
            agent_dir_ref: String(staged.command_config_dir),
            driver_argv_json: '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
            env_allowlist: ['CAP_ARM_LABEL=byo-factory'],
          },
        },
      },
    });
    expect(createOk.status).toBe(201);

    const step2Ok = await app.dispatch('POST', '/api/cc/studies/byo-study-1/revisions', {
      headers: csrfHeaders,
      body: {
        expected_revision: 1,
        current_step: 2,
        purpose_brief: {
          summary: 'Evaluate customer BYO runtime against Claude Code native subagents and base harness.',
          ...(declared
            ? {
                execution: {
                  kind: 'factory',
                  target: 'Custom Agent SDK',
                  harness: 'claude-code',
                  verification: 'offline',
                },
              }
            : {}),
          citations: [{ source: 'benchmark_examples', ref: 'ex-byo-1' }],
          pillars: [{ id: 'P1', title: 'Task completion', description: 'Deterministic verifier pass rate.' }],
          out_of_scope: ['Live network access'],
          byo_execution_brief: {
            invocation_summary: 'Direct execve driver authenticating via SANDBOX_TOKEN_COMMAND.',
            gateway_auth_mode: 'sandbox_token_command',
            trajectory_source: '/logs/agent/events.jsonl',
            usage_source: '/logs/agent/usage.json',
            governed_config_volume_root: '/Volumes/test_cat/cap_evals/study_config/byo/byo-study-1/factory-v1',
          },
        },
      },
    });
    expect(step2Ok.status).toBe(200);

    const lockCardRes = await app.dispatch('POST', '/api/cc/studies/byo-study-1/lock-card', {
      headers: csrfHeaders,
      body: {
        value_card: {
          claims: [
            {
              claim_id: 'C1',
              claim_text: 'Customer BYO factory improves deterministic task pass rate over bare harness.',
              estimand: 'fixed_suite',
              pre_registered_claim: 'better',
              ground_truth_source: 'independent_test_suite',
              ground_truth_ref: 'Hidden pytest suite v1',
              falsifier_rule: 'ci_low <= 0 vs current',
              sequence_order: 1,
            },
          ],
          non_productivity_caveat: 'Measures task pass rate and settled gateway cost only.',
          planned_attempts: 5,
        },
      },
    });
    expect(lockCardRes.status).toBe(200);

    const canonicalArms = buildCanonicalByoStudyArmsPlan({
      attempts: 5,
      n_concurrent: 2,
      instructions_file: String(staged.instructions_file),
      subagents_dir: String(staged.subagents_dir),
      command_argv_json: '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]',
      command_config_dir: String(staged.command_config_dir),
      command_setup_requirements: String(staged.command_setup_requirements),
      claude_dropins_dir: String(staged.claude_dropins_dir),
      command_env_allowlist: ['CAP_ARM_LABEL=byo-factory'],
    });
    expect(canonicalArms.arms.map((a) => a.name)).toEqual(['u-knowledge', 'generic-factory', 'byo-factory']);

    const sealBody = {
      metrics: [
        {
          schema_version: 1,
          template_id: 'pytest_gate',
          name: 'pytest_pass_rate',
          description: 'Independent pytest pass rate',
          kind: 'gating',
          direction: 'higher_is_better',
          range: [0, 1],
          unit: null,
          gating_threshold: 1,
          source: 'collector',
          provenance: 'parent-process',
          command: { argv: ['pytest', '-q', '/tests/test_outputs.py'], cwd: '/app', timeout_sec: 120 },
          parse: { mode: 'exit_code_binary', on_parse_error: 'fail_closed' },
        },
      ],
      claims_matrix: {
        suite_name: 'envs/prod/suites/byo-study-1.yaml',
        rows: [
          {
            claim_id: 'C1',
            task_slug: 'task-byo-1',
            origin: 'from_pr',
            work_type: 'bug-fix',
            claims_covered: ['C1'],
            prompt_goal: 'Fix the failing module tests.',
            gating_reward_rule: 'pytest_pass_rate >= 1.0',
            report_only_metrics: [],
          },
        ],
      },
      environment: {
        mode: 'default_ubuntu',
        allowed_cli_executables: [],
        byo_runtime_pin: {
          strategy: 'hash_pinned_requirements',
          setup_requirements_path: String(staged.command_setup_requirements),
          setup_requirements_lock: validLock,
          config_dir: String(staged.command_config_dir),
          claude_dropins_dir: String(staged.claude_dropins_dir),
          subagents_dir: String(staged.subagents_dir),
          instructions_file: String(staged.instructions_file),
        },
      },
      arms_plan: canonicalArms,
    };
    const expected_suite_digest = installManualCase(
      sealBody.metrics,
      sealBody.claims_matrix.suite_name,
      sealBody.claims_matrix.rows[0].task_slug
    );
    const seal = (arms_plan: StudyArmsPlan) =>
      app.dispatch('POST', '/api/cc/studies/byo-study-1/lock-study', {
        headers: csrfHeaders,
        body: { ...sealBody, arms_plan, expected_suite_digest },
      });
    for (const arms of [
      canonicalArms.arms.slice(0, 2),
      [{ ...canonicalArms.arms[2], command_argv_json: '["/opt/other/driver"]' }],
      [{ ...canonicalArms.arms[2], command_config_dir: String(staged.command_config_dir) + '-other' }],
    ]) {
      const refused = await seal({ ...canonicalArms, arms });
      expect(refused.status).toBe(400);
      expect((refused.body as { error: string }).error).toContain(declared ? 'Custom Agent SDK' : 'the requested SDK');
      expect(store.get('byo-study-1')).toHaveLength(3);
    }
    const sealRes = await seal(canonicalArms);
    expect(sealRes.status).toBe(200);
    const sealedStudy = (sealRes.body as { study: { status: string; study_lock_digest: string } }).study;
    expect(sealedStudy.status).toBe('study_locked');
    expect(sealedStudy.study_lock_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(sqlLog.some((s) => /\b(?:UPDATE|DELETE)\b/i.test(s))).toBe(false);
  });

  it('P3-4 Condition 2 parity: validateByoRequirementsLock mirrors live cap_harbor.command_agent.validate_requirements_lock via CAP_HARBOR_PYTHON', () => {
    const sha = 'b'.repeat(64);
    const samples = [
      { name: 'valid_single', text: `custom-sdk==1.2.3 --hash=sha256:${sha}\n` },
      { name: 'valid_multiline', text: `# pinned\ncustom-sdk==1.2.3 \\\n  --hash=sha256:${sha}\n` },
      { name: 'empty', text: '   \n# only comments\n' },
      { name: 'missing_hash', text: 'custom-sdk==1.2.3\n' },
      { name: 'editable', text: `-e ./local --hash=sha256:${sha}\n` },
      {
        name: 'extra_index',
        text: `--extra-index-url https://pypi.example.com/simple\ncustom-sdk==1.2.3 --hash=sha256:${sha}\n`,
      },
      { name: 'vcs_git', text: `git+https://example.com/repo.git --hash=sha256:${sha}\n` },
      { name: 'pip_option', text: `-r other.txt\ncustom-sdk==1.2.3 --hash=sha256:${sha}\n` },
    ];

    const pyScript = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(path.join(STUDIES_REPO_ROOT, 'evals/harbor'))})`,
      'from cap_harbor import command_agent',
      'samples = json.loads(sys.stdin.read())',
      'out = {}',
      'for s in samples:',
      '    try:',
      '        command_agent.validate_requirements_lock(s["text"])',
      '        out[s["name"]] = True',
      '    except ValueError:',
      '        out[s["name"]] = False',
      'print(json.dumps(out))',
    ].join('\n');

    const override = process.env.CAP_HARBOR_PYTHON?.trim();
    const venvPy = path.join(os.homedir(), '.cap-dev', '.venv-evals-v026', 'bin', 'python');
    const candidates = override ? [override] : [...(fs.existsSync(venvPy) ? [venvPy] : []), 'python3'];
    let rawOut: string | null = null;
    const errors: string[] = [];
    for (const bin of candidates) {
      try {
        rawOut = execFileSync(bin, ['-I', '-c', pyScript], {
          input: JSON.stringify(samples),
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        break;
      } catch (err) {
        errors.push(`${JSON.stringify(bin)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (rawOut === null) {
      throw new Error(
        `cap_harbor.command_agent.validate_requirements_lock is required for P3-4 lockfile parity (tried ${candidates.map((c) => JSON.stringify(c)).join(', ')}; set CAP_HARBOR_PYTHON): ${errors.join(' | ')}`
      );
    }

    const pyChecks = JSON.parse(rawOut) as Record<string, boolean>;
    for (const sample of samples) {
      const tsOk = validateByoRequirementsLock(sample.text).length === 0;
      expect(tsOk, `lockfile parity mismatch on ${sample.name}`).toBe(pyChecks[sample.name]);
    }

    // TS additionally blocks range specifiers (>=) and short non-64-hex hashes
    expect(validateByoRequirementsLock(`custom-sdk>=1.2.3 --hash=sha256:${sha}\n`).length).toBeGreaterThan(0);
    expect(validateByoRequirementsLock('custom-sdk==1.2.3 --hash=sha256:abcd\n').length).toBeGreaterThan(0);
  }, 20_000);

  it('P3-4 MUST-FIX round-trip: all 5 staged study_config paths pass P3-3 broker validators + projectStudyArmsPlanToBrokerArms strips kind + live Python arms.parse accepts all 4 arms via CAP_HARBOR_PYTHON', () => {
    const sha = 'f'.repeat(64);
    const prepared = validateAndPrepareByoStudyConfigStage({
      catalog: 'test_cat',
      studyId: 'byo-rt',
      bundleSlug: 'v1',
      files: [
        { relPath: 'config/driver.py', content: 'print("driver")\n' },
        { relPath: 'requirements.lock', content: `custom-agent-sdk==1.2.3 --hash=sha256:${sha}\n` },
        { relPath: 'dropins/57-tools.json', content: JSON.stringify({ permissions: { allow: ['Read'] } }) },
        { relPath: 'subagents/reviewer.md', content: '# Reviewer\nCheck tests.\n' },
        { relPath: 'instructions/CLAUDE.md', content: '# Standards\nRun pytest.\n' },
      ],
    });
    const preview = prepared.resultPreview;
    expect(preview.combined_slug).toBe('byo-rt-v1');
    expect(preview.command_config_dir).toBe('/Volumes/test_cat/cap_evals/study_config/byo/byo-rt-v1/config');
    expect(preview.command_setup_requirements).toBe(
      '/Volumes/test_cat/cap_evals/study_config/byo/byo-rt-v1/requirements.lock'
    );
    expect(preview.claude_dropins_dir).toBe('/Volumes/test_cat/cap_evals/study_config/byo/byo-rt-v1/dropins');
    expect(preview.subagents_dir).toBe('/Volumes/test_cat/cap_evals/study_config/subagents/byo-rt-v1');
    expect(preview.instructions_file).toBe('/Volumes/test_cat/cap_evals/study_config/instructions/byo-rt-v1/CLAUDE.md');

    // 1. Every staged path MUST pass P3-3 broker.ts parseGovernedOverlayPath & validateSubagentsDirPath verbatim.
    expect(
      parseGovernedOverlayPath(preview.command_config_dir!, 'test_cat', 'prod', 'command_config_dir')
    ).not.toBeNull();
    expect(
      parseGovernedOverlayPath(preview.command_setup_requirements!, 'test_cat', 'prod', 'command_setup_requirements')
    ).not.toBeNull();
    expect(
      parseGovernedOverlayPath(preview.claude_dropins_dir!, 'test_cat', 'prod', 'claude_dropins_dir')
    ).not.toBeNull();
    expect(
      parseGovernedOverlayPath(preview.instructions_file!, 'test_cat', 'prod', 'instructions_file')
    ).not.toBeNull();
    expect(validateSubagentsDirPath(preview.subagents_dir!, 'test_cat', 'prod', 'subagents_dir')).toBe(
      preview.subagents_dir
    );

    // 2. Canonical 4-arm plan projected through projectStudyArmsPlanToBrokerArms strips `kind` before broker.
    const argvJson = '["/opt/cap-byo-venv/bin/python","-I","/etc/cap-byo-agent/config/driver.py"]';
    const canonicalPlan = buildCanonicalByoStudyArmsPlan({
      attempts: 5,
      n_concurrent: 2,
      instructions_file: preview.instructions_file!,
      subagents_dir: preview.subagents_dir!,
      command_argv_json: argvJson,
      command_config_dir: preview.command_config_dir!,
      command_setup_requirements: preview.command_setup_requirements!,
      claude_dropins_dir: preview.claude_dropins_dir!,
      command_env_allowlist: ['CAP_ARM_LABEL=byo-rt'],
    });
    expect(canonicalPlan.arms.some((a) => 'kind' in a)).toBe(true);
    const brokerArms = projectStudyArmsPlanToBrokerArms(canonicalPlan);
    expect(brokerArms).toHaveLength(3);
    for (const arm of brokerArms) {
      expect('kind' in arm).toBe(false);
    }

    // 3. validatePrepareRequest accepts all 5 paths + projected arms without error.
    const validated = validatePrepareRequest(
      {
        action_name: 'launch_eval_run',
        params: {
          job_key: 'cap_harbor_regression',
          suite: 'suites/smoke.yaml',
          attempts: 5,
          n_concurrent: 2,
          arms: brokerArms,
          reason: 'P3-4 round-trip parity verification',
        },
      },
      'test_cat',
      'prod'
    );
    const jobParams = buildJobParameters(validated.params);

    // 4. Live Python cap_harbor.arms.parse (cd9d6e0e) accepts all 4 interleaved arms with exact 5 paths.
    const pyScript = [
      'import json, sys',
      `sys.path.insert(0, ${JSON.stringify(path.join(STUDIES_REPO_ROOT, 'evals/harbor'))})`,
      'import harbor_job',
      'from cap_harbor import arms',
      'payload = json.loads(sys.stdin.read())',
      'parsed = arms.parse(',
      '    payload["arms"],',
      '    run_id="job-p3-4-rt",',
      '    model="anthropic/test_cat.cap_gateway.coding_default",',
      '    skills=[],',
      '    mcp_servers=[],',
      '    variant="",',
      '    n_concurrent=2,',
      '    variant_pattern=harbor_job.VARIANT,',
      '    agent="claude-code",',
      ')',
      'print(json.dumps([{',
      '    "name": a.name,',
      '    "agent": a.agent,',
      '    "subagents_dir": a.subagents_dir,',
      '    "instructions_file": a.instructions_file,',
      '    "claude_dropins_dir": a.claude_dropins_dir,',
      '    "command_argv_json": a.command_argv_json,',
      '    "command_setup_requirements": a.command_setup_requirements,',
      '    "command_config_dir": a.command_config_dir,',
      '    "command_env_allowlist": list(a.command_env_allowlist),',
      '} for a in parsed]))',
    ].join('\n');

    const override = process.env.CAP_HARBOR_PYTHON?.trim();
    const venvPy = path.join(os.homedir(), '.cap-dev', '.venv-evals-v026', 'bin', 'python');
    const candidates = override ? [override] : [...(fs.existsSync(venvPy) ? [venvPy] : []), 'python3'];
    let rawOut: string | null = null;
    const errors: string[] = [];
    for (const bin of candidates) {
      try {
        rawOut = execFileSync(bin, ['-I', '-c', pyScript], {
          input: JSON.stringify({ arms: jobParams.arms }),
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        break;
      } catch (err) {
        errors.push(`${JSON.stringify(bin)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (rawOut === null) {
      throw new Error(
        `cap_harbor.arms.parse is required for P3-4 round-trip parity (tried ${candidates.map((c) => JSON.stringify(c)).join(', ')}; set CAP_HARBOR_PYTHON): ${errors.join(' | ')}`
      );
    }
    const parsedArms = JSON.parse(rawOut) as Array<Record<string, unknown>>;
    expect(parsedArms).toEqual([
      {
        name: 'current',
        agent: 'claude-code',
        subagents_dir: '',
        instructions_file: '',
        claude_dropins_dir: '',
        command_argv_json: '',
        command_setup_requirements: '',
        command_config_dir: '',
        command_env_allowlist: [],
      },
      {
        name: 'u-knowledge',
        agent: 'claude-code',
        subagents_dir: '',
        instructions_file: preview.instructions_file,
        claude_dropins_dir: '',
        command_argv_json: '',
        command_setup_requirements: '',
        command_config_dir: '',
        command_env_allowlist: [],
      },
      {
        name: 'generic-factory',
        agent: 'claude-code',
        subagents_dir: preview.subagents_dir,
        instructions_file: preview.instructions_file,
        claude_dropins_dir: '',
        command_argv_json: '',
        command_setup_requirements: '',
        command_config_dir: '',
        command_env_allowlist: [],
      },
      {
        name: 'byo-factory',
        agent: 'command',
        subagents_dir: '',
        instructions_file: '',
        claude_dropins_dir: preview.claude_dropins_dir,
        command_argv_json: argvJson,
        command_setup_requirements: preview.command_setup_requirements,
        command_config_dir: preview.command_config_dir,
        command_env_allowlist: ['CAP_ARM_LABEL=byo-rt'],
      },
    ]);
  }, 20_000);
});
